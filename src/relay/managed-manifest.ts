import { verify, type KeyObject } from "node:crypto";
import { z } from "zod";

const maxLifetime = 120;
// Compact Ed25519 JWT with 1,000 maximum-length v1 tenants is under 746 kB.
export const maxSnapshotBytes = 768_000;
export const generation = z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/).refine(value => BigInt(value) < 2n ** 63n);
const dns = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
export const managedTenantSchema = z.strictObject({
  hostId: z.uuid(),
  serverName: dns,
  tunnelFingerprint256: z.string().regex(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/),
  grantEpoch: z.uuid(),
  validUntil: z.int().positive(),
  rateLimitBytesPerSecond: z.int().min(1).max(2147483647).nullable(),
});
const headerSchema = z.strictObject({
  alg: z.literal("EdDSA"),
  typ: z.literal("tarobird-relay-snapshot+jwt"),
  kid: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});
const signedSchema = z.strictObject({
  iss: z.literal("tarobird-cloud"),
  aud: z.uuid(),
  iat: z.int().positive(),
  exp: z.int().positive(),
  v: z.literal(1),
  generation: generation.refine(value => value !== "0"),
  tenants: z.array(managedTenantSchema).max(1000),
});

function decode(chunk: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(chunk)) throw new Error("invalid_snapshot");
  const decoded = Buffer.from(chunk, "base64url");
  if (decoded.toString("base64url") !== chunk) throw new Error("invalid_snapshot");
  return decoded;
}

export function readManagedManifest(wire: string, input: {
  nodeId: string;
  keys: ReadonlyMap<string, KeyObject>;
  after?: string;
  now?: number;
  cache?: boolean;
}) {
  if (wire.length > maxSnapshotBytes) throw new Error("invalid_snapshot");
  const parts = wire.split(".");
  if (parts.length !== 3) throw new Error("invalid_snapshot");
  const [protectedHeader, claims, proof] = parts;
  const header = headerSchema.parse(JSON.parse(decode(protectedHeader).toString("utf8")));
  const key = input.keys.get(header.kid);
  const signature = decode(proof);
  if (!key || key.type !== "public" || key.asymmetricKeyType !== "ed25519" || signature.length !== 64
    || !verify(null, Buffer.from(protectedHeader + "." + claims), key, signature)) throw new Error("invalid_snapshot_signature");

  const payload = signedSchema.parse(JSON.parse(decode(claims).toString("utf8")));
  const now = Math.floor((input.now ?? Date.now()) / 1000);
  if (payload.aud !== input.nodeId || payload.exp - payload.iat !== maxLifetime
    || payload.iat > now + 5 || (!input.cache && payload.exp <= now)
    || (input.after !== undefined && BigInt(payload.generation) <= BigInt(input.after))) {
    throw new Error("stale_or_mismatched_snapshot");
  }

  for (const field of ["hostId", "serverName", "tunnelFingerprint256"] as const) {
    if (new Set(payload.tenants.map(item => item[field])).size !== payload.tenants.length) throw new Error("duplicate_snapshot_tenant");
  }
  if (payload.tenants.some(item => item.validUntil <= payload.iat || item.validUntil > payload.exp)) {
    throw new Error("invalid_tenant_lease");
  }
  return payload;
}
