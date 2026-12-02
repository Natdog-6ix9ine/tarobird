import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ManagedManifestCache, runManagedControl } from "../src/relay/managed-control.js";
import { readManagedManifest } from "../src/relay/managed-manifest.js";
import type { ManagedTenant } from "../src/relay/managed-server.js";
import { ManagedUsage } from "../src/relay/managed-usage.js";
import type { ManagedUsageEntry } from "../src/relay/managed-usage.js";

function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signed(payload: unknown, key: KeyObject) {
  const bytes = Buffer.from(encode({ alg: "EdDSA", kid: "test-fixture", typ: "tarobird-relay-snapshot+jwt" }) + "." + encode(payload));
  return bytes.toString() + "." + sign(null, bytes, key).toString("base64url");
}

function fixture() {
  const keys = generateKeyPairSync("ed25519");
  const nodeId = randomUUID();
  const iat = Math.floor(Date.now() / 1000);
  const tenant: ManagedTenant = {
    hostId: randomUUID(), grantEpoch: randomUUID(), serverName: "host.relay.example.test",
    tunnelFingerprint256: randomBytes(32).toString("hex").toUpperCase().match(/../g)!.join(":"),
    validUntil: iat + 60, rateLimitBytesPerSecond: null,
  };
  const body = { v: 1, iss: "tarobird-cloud", aud: nodeId, iat, exp: iat + 120, generation: "1", tenants: [tenant] };
  const trust = { nodeId, keys: new Map([["test-fixture", keys.publicKey]]) };
  return { body, trust, tenant, keys, snapshot: signed(body, keys.privateKey) };
}

it("checks signature, audience, lifetime, unique tenants and the persisted generation", async () => {
  const f = fixture();
  const now = f.body.iat * 1000;
  const validate = (value: string) => readManagedManifest(value, { ...f.trust, now });
  expect(validate(f.snapshot).tenants).toEqual([f.tenant]);
  const otherKey = generateKeyPairSync("ed25519").privateKey;
  expect(() => validate(signed(f.body, otherKey))).toThrow("invalid_snapshot_signature");
  expect(() => validate(signed({ ...f.body, aud: randomUUID() }, f.keys.privateKey))).toThrow("stale_or_mismatched_snapshot");
  expect(() => validate(signed({ ...f.body, tenants: [f.tenant, { ...f.tenant, hostId: randomUUID() }] }, f.keys.privateKey)))
    .toThrow("duplicate_snapshot_tenant");
  expect(() => validate(signed({ ...f.body, exp: f.body.exp + 30 }, f.keys.privateKey))).toThrow("stale_or_mismatched_snapshot");

  const directory = await mkdtemp(path.join(tmpdir(), "managed-cache-"));
  try {
    const filename = path.join(directory, "snapshot.json");
    const writer = new ManagedManifestCache(filename, f.trust);
    expect(await writer.accept(f.snapshot, now)).toEqual([f.tenant]);
    const resumed = new ManagedManifestCache(filename, f.trust);
    expect(await resumed.restore(now + 121_000)).toEqual([]);
    const freshSameGeneration = signed({ ...f.body, iat: f.body.iat + 121, exp: f.body.exp + 121,
      tenants: [{ ...f.tenant, validUntil: f.body.iat + 180 }] }, f.keys.privateKey);
    await expect(resumed.accept(freshSameGeneration, now + 121_000)).rejects.toThrow("stale_or_mismatched_snapshot");
    const replacement = signed({ ...f.body, generation: "2", tenants: [] }, f.keys.privateKey);
    expect(await resumed.accept(replacement, now)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("resumes a checkpoint, seals a minute once, and retries byte-identical usage", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "managed-usage-"));
  try {
    const settled = new Date("2026-01-01T00:00:00.000Z").getTime();
    let now = settled + 1_000;
    const id = randomUUID();
    const source = new ManagedUsage(directory, () => now);
    await source.restore();
    source.count(id, 10, 30);
    await source.checkpointAndSeal();

    const survivor = new ManagedUsage(directory, () => now);
    await survivor.restore();
    survivor.count(id, 5, 15);
    now += 60_000;
    await survivor.checkpointAndSeal();
    // Temporarily regressing clocks cannot recreate a finalized rollup.
    now -= 60_000;
    survivor.count(id, 9_000, 9_000);
    now += 60_000;

    const attempts: ManagedUsageEntry[][] = [];
    await expect(survivor.report(async entries => {
      attempts.push(entries);
      throw new Error("fixture_offline");
    })).rejects.toThrow("fixture_offline");
    await survivor.report(async entries => { attempts.push(entries); });
    await survivor.report(async entries => { attempts.push(entries); });
    expect(attempts).toEqual([
      [{ hostId: id, bytesUp: "15", bytesDown: "45", minute: "2026-01-01T00:00:00Z" }],
      [{ hostId: id, bytesUp: "15", bytesDown: "45", minute: "2026-01-01T00:00:00Z" }],
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("downloads and caches a full 1,000-Host snapshot with maximum-length addresses", async () => {
  const f = fixture();
  const suffix = ["r".repeat(63), "s".repeat(63), "t".repeat(63), "d".repeat(26)].join(".");
  const tenants = Array.from({ length: 1000 }, (_, index) => ({
    hostId: randomUUID(),
    grantEpoch: randomUUID(),
    serverName: "h-" + index.toString(16).padStart(32, "0") + "." + suffix,
    tunnelFingerprint256: randomBytes(32).toString("hex").toUpperCase().match(/../g)!.join(":"),
    validUntil: f.body.exp,
    rateLimitBytesPerSecond: 2_147_483_647,
  }));
  expect(tenants[0]!.serverName).toHaveLength(253);
  const snapshot = signed({ ...f.body, tenants }, f.keys.privateKey);
  expect(snapshot.length).toBeGreaterThan(512_000);
  const directory = await mkdtemp(path.join(tmpdir(), "managed-node-"));
  const controller = new AbortController();
  const fallback = setTimeout(() => controller.abort(), 2500);
  try {
    const usage = new ManagedUsage(path.join(directory, "usage"));
    await usage.restore();
    const installed: ManagedTenant[][] = [];
    const warnings: string[] = [];
    const token = "tb_node_" + randomBytes(32).toString("base64url");
    let heartbeat: unknown;
    await runManagedControl({
      origin: new URL("https://control.example.test"), token, ...f.trust, version: "managed-v1",
      stateDirectory: directory, signal: controller.signal, usage, onWarning: code => warnings.push(code),
      relay: {
        applyManagedTenants(tenants) {
          installed.push([...tenants]);
          if (tenants.length && heartbeat) controller.abort();
        },
        get presence() { return [{ hostId: tenants[0]!.hostId, grantEpoch: tenants[0]!.grantEpoch }]; },
        get status() { return { connections: 1 }; },
      },
      fetch: async (url, init) => {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
        expect(init?.redirect).toBe("error");
        switch (new URL(String(url)).pathname) {
          case "/v1/node/snapshot": return Response.json({ snapshot });
          case "/v1/node/state": return Response.json({ nodeId: f.trust.nodeId, lastHeartbeatSequence: "5" });
          case "/v1/node/heartbeat":
            heartbeat = JSON.parse(String(init?.body));
            if (installed.some(tenants => tenants.length)) controller.abort();
            return Response.json({ accepted: true });
          default: throw new Error("unexpected_fixture_url");
        }
      },
    });
    expect(warnings).toEqual([]);
    expect(heartbeat).toEqual({
      sequence: "6", version: "managed-v1", connections: 1,
      hosts: [{ hostId: tenants[0]!.hostId, grantEpoch: tenants[0]!.grantEpoch }],
    });
    expect(installed).toEqual([[], tenants, []]);
    const cache = new ManagedManifestCache(path.join(directory, "snapshot.json"), f.trust);
    expect(await cache.restore(f.body.iat * 1000)).toEqual(tenants);
  } finally {
    clearTimeout(fallback);
    await rm(directory, { recursive: true, force: true });
  }
});
