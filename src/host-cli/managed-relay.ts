import { createHash, createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import path from "node:path";
import { createSecureContext } from "node:tls";
import { z } from "zod";
import { routesSchema } from "../client-protocol/routes.js";
import { hubConfigSchema } from "../hub/config.js";
import { withFileMutex } from "../state/file-mutex.js";
import { JsonStore } from "../state/json-store.js";
import { configuredRelays, namedRelayTunnelSchema } from "../relay/tunnels.js";

const tlsExtendedUsage = [1, 3, 6, 1, 5, 5, 7, 3].join(".");
const dns = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
const file = z.string().min(1);
const port = z.int().min(1).max(65535);
const settings = z.strictObject({
  apiOrigin: z.url(), relayBaseDomain: dns, hostId: z.uuid(), hostTokenFile: file, tunnelCaFile: file,
  tunnelCertFile: file, tunnelKeyFile: file, targetHost: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
  targetPort: port, hubCaFile: file.optional(),
});
const serviceRoutes = z.object({
  id: z.uuid(), hubPublicKey: z.string(), routes: z.array(z.object({
    role: z.enum(["primary", "backup"]), city: z.string().min(1), nodeId: z.uuid(), origin: z.url(),
    tunnelName: dns, tunnelPort: port,
  })).length(2),
});
const binding = z.object({ hostId: z.uuid(), tunnelFingerprint256: z.string(), expiresAt: z.iso.datetime() });

function httpsOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("managed_relay_https_origin_required");
  }
  return url;
}
async function credential(file: string) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 64 || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
      throw new Error("managed_relay_private_host_token_file_required");
    }
    const token = (await handle.readFile("utf8")).trim();
    if (!/^tb_host_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("managed_relay_invalid_host_token");
    return token;
  } finally { await handle.close(); }
}
async function cloudRead(fetcher: typeof fetch, origin: URL, token: string, path: string) {
  const result = await fetcher(new URL(path, origin), { headers: { Authorization: `Bearer ${token}` },
    redirect: "error", signal: AbortSignal.timeout(8000), cache: "no-store" });
  if (!result.ok || !result.body) {
    await result.body?.cancel().catch(() => undefined);
    throw new Error(`managed_relay_cloud_http_${result.status}`);
  }
  const reader = result.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 32_768) throw new Error("managed_relay_response_too_large");
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function certChain(pem: string) {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!blocks?.length) throw new Error("managed_relay_certificate_required");
  return blocks.map(block => new X509Certificate(block));
}
function valid(cert: X509Certificate) {
  if (!(Date.parse(cert.validFrom) <= Date.now() && Date.now() < Date.parse(cert.validTo))) throw new Error("managed_relay_certificate_expired");
}
function checkBusinessCert(name: string, chain: X509Certificate[], ca?: X509Certificate) {
  const leaf = chain[0];
  valid(leaf);
  if (leaf.keyUsage?.length && !leaf.keyUsage.includes(tlsExtendedUsage + ".1")) throw new Error("managed_relay_hub_server_auth_required");
  if (leaf.ca || !leaf.checkHost(name, { subject: "never" })) throw new Error("managed_relay_hub_tls_name_mismatch");
  if (!ca) return;
  let child = leaf;
  for (const parent of [...chain.slice(1), ca]) {
    if (child.fingerprint256 === ca.fingerprint256) return;
    valid(parent);
    if (!parent.ca || !child.checkIssued(parent) || !child.verify(parent.publicKey)) throw new Error("managed_relay_hub_ca_mismatch");
    child = parent;
  }
}
function entriesDigest(entries: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(entries.map(entry => namedRelayTunnelSchema.parse(entry)))).digest("hex");
}

/** Bind an already enrolled cloud Host to the existing local Hub runtime. */
export async function managedRelay(directory: string, configFile: string, apply: boolean, fetcher = fetch) {
  const config = settings.parse(JSON.parse(await readFile(configFile, "utf8")));
  const relative = (name: string) => path.resolve(path.dirname(configFile), name);
  const api = httpsOrigin(config.apiOrigin);
  const token = await credential(relative(config.hostTokenFile));
  const tls = { ca: relative(config.tunnelCaFile), cert: relative(config.tunnelCertFile), key: relative(config.tunnelKeyFile) };
  const [cloud, status, identityText, cert, key, ca] = await Promise.all([
    cloudRead(fetcher, api, token, "/v1/host/routes").then(value => serviceRoutes.parse(value)),
    cloudRead(fetcher, api, token, "/v1/host/certificate").then(value => binding.parse(value)),
    readFile(path.join(directory, "identity.json"), "utf8"), readFile(tls.cert), readFile(tls.key), readFile(tls.ca),
  ]);
  const identity = z.object({ publicKey: z.string(), privateKey: z.string() }).parse(JSON.parse(identityText));
  const localKey = createPrivateKey(identity.privateKey);
  if (cloud.id !== config.hostId || status.hostId !== config.hostId || cloud.hubPublicKey !== identity.publicKey ||
    localKey.asymmetricKeyType !== "ed25519" ||
    createPublicKey(localKey).export({ format: "der", type: "spki" }).toString("base64") !== identity.publicKey) {
    throw new Error("managed_relay_host_identity_mismatch");
  }
  const localLeaf = new X509Certificate(cert);
  valid(localLeaf);
  if (localLeaf.keyUsage?.length && !localLeaf.keyUsage.includes(tlsExtendedUsage + ".2")) throw new Error("managed_relay_tunnel_client_auth_required");
  if (localLeaf.ca || localLeaf.fingerprint256 !== status.tunnelFingerprint256 ||
    Date.parse(localLeaf.validTo) !== Date.parse(status.expiresAt)) throw new Error("managed_relay_tunnel_certificate_mismatch");
  createSecureContext({ cert, key, ca });
  const hubCa = config.hubCaFile ? new X509Certificate(await readFile(relative(config.hubCaFile))) : undefined;
  if (hubCa && !hubCa.ca) throw new Error("managed_relay_hub_ca_required");
  const ordered = [...cloud.routes].sort((a, b) => Number(b.role === "primary") - Number(a.role === "primary"));
  if (ordered[0].role !== "primary" || ordered[1].role !== "backup" || ordered[0].nodeId === ordered[1].nodeId) {
    throw new Error("managed_relay_invalid_node_pair");
  }
  const routes = routesSchema.parse(ordered.map(route => {
    const origin = httpsOrigin(route.origin);
    if (origin.port || !origin.hostname.endsWith("." + config.relayBaseDomain) ||
      !dns.safeParse(origin.hostname).success) throw new Error("managed_relay_route_domain_mismatch");
    return { name: "VPS", url: origin.origin, label: route.city.slice(0, 40),
      ...(hubCa ? { certificateAuthority: hubCa.raw.toString("base64") } : {}) };
  }));
  const entries = ordered.map(route => namedRelayTunnelSchema.parse({
    id: `cloud-${config.hostId}-${route.role}`, label: route.city.slice(0, 40), host: route.tunnelName, port: route.tunnelPort,
    servername: route.tunnelName, targetHost: config.targetHost, targetPort: config.targetPort, tls,
  }));
  const filePath = path.join(directory, "config.json");
  async function merge() {
    if (!(await lstat(filePath)).isFile()) throw new Error("managed_relay_existing_config_required");
    const store = new JsonStore<Record<string, unknown>>(filePath);
    const raw = await store.read({});
    const hub = hubConfigSchema.parse(raw);
    const target = hub.tlsListeners.find(listener => listener.host === config.targetHost && listener.port === config.targetPort)?.tls ??
      (hub.host === config.targetHost && hub.port === config.targetPort ? hub.tls : undefined);
    if (!target) throw new Error("managed_relay_existing_loopback_tls_required");
    for (const route of routes) {
      const name = new URL(route.url).hostname;
      const pair = target.sni && Object.keys(target.sni).length
        ? Object.entries(target.sni).find(([dnsName]) => dnsName.toLowerCase() === name)?.[1] : target;
      if (!pair) throw new Error("managed_relay_hub_tls_name_mismatch");
      const pem = await readFile(pair.cert, "utf8");
      createSecureContext({ cert: pem, key: await readFile(pair.key) });
      checkBusinessCert(name, certChain(pem), hubCa);
    }
    const existing = configuredRelays(hub);
    const ownedIds = new Set(entries.map(e => e.id));
    const prior = existing.filter(e => ownedIds.has(e.id));
    const owner = hub.managedRelayOwner;
    if ((owner && (owner.hostId !== config.hostId || owner.digest !== entriesDigest(prior))) || (!owner && prior.length)) {
      throw new Error("managed_relay_local_config_conflict");
    }
    const custom = existing.filter(e => !ownedIds.has(e.id));
    const changed = !owner || entriesDigest(prior) !== entriesDigest(entries);
    const { relay: _legacy, ...rest } = raw;
    const merged = { ...rest, relays: [...custom, ...entries],
      managedRelayOwner: { hostId: config.hostId, digest: entriesDigest(entries) } };
    configuredRelays(hubConfigSchema.parse(merged));
    if (apply && changed) await store.write(merged);
    return { hostId: config.hostId, applied: apply, changed, restartRequired: apply && changed, routes,
      tunnelIds: entries.map(entry => entry.id) };
  }
  return apply ? withFileMutex(path.join(directory, "desktop-start"), merge) : merge();
}
