import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import path from "node:path";
import { createSecureContext } from "node:tls";
import { z } from "zod";
import { routesSchema } from "../client-protocol/routes.js";
import { hubConfigSchema, managedRelayProfileSchema } from "../hub/config.js";
import { inspectHubService } from "../hub/service.js";
import { withFileMutex } from "../state/file-mutex.js";
import { JsonStore } from "../state/json-store.js";
import { configuredRelays, namedRelayTunnelSchema } from "../relay/tunnels.js";
import { managedRelayDigest, verifyManagedRelayEntries } from "../relay/managed-config.js";
import { probeManagedRelay } from "./managed-relay-probe.js";

const tlsExtendedUsage = [1, 3, 6, 1, 5, 5, 7, 3].join(".");
const dns = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
const file = z.string().min(1);
const port = z.int().min(1).max(65535);
const settings = z.strictObject({
  apiOrigin: z.url(), relayBaseDomain: dns, hostId: z.uuid(), hostTokenFile: file, tunnelCaFile: file,
  tunnelCertFile: file, tunnelKeyFile: file, targetHost: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
  targetPort: port, hubCaFile: file.optional(),
});
const role = z.enum(["primary", "backup"]);
const assignedRoute = z.object({
  city: z.string().min(1), nodeId: z.uuid(), origin: z.url(), tunnelName: dns, tunnelPort: port,
});
const serviceRoutes = z.object({
  id: z.uuid(), hubPublicKey: z.string(), routes: z.array(assignedRoute.extend({ role })).min(1).max(2),
});
const replacementState = z.object({
  host: serviceRoutes,
  replacement: z.object({
    id: z.uuid(), replaces: role, verificationEpoch: z.uuid(), route: assignedRoute.extend({ tunnelOnline: z.boolean() }),
  }).nullable(),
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
async function cloudRequest(fetcher: typeof fetch, origin: URL, token: string, path: string, signal?: AbortSignal, epoch?: string) {
  const deadline = AbortSignal.timeout(8_000);
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (epoch) headers.set("Content-Type", "application/json");
  const result = await fetcher(new URL(path, origin), { headers,
    ...(epoch ? { method: "POST", body: JSON.stringify({ epoch }) } : {}),
    redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline, cache: "no-store" });
  if (epoch && result.status === 204) return;
  if (epoch || !result.ok || !result.body) {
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

async function fetchAssignments(fetcher: typeof fetch, api: URL, token: string, signal?: AbortSignal) {
  try {
    return replacementState.parse(await cloudRequest(fetcher, api, token, "/v1/host/route-replacement", signal));
  } catch (error) {
    if (!(error instanceof Error && error.message === "managed_relay_cloud_http_404")) throw error;
    return { host: serviceRoutes.parse(await cloudRequest(fetcher, api, token, "/v1/host/routes", signal)), replacement: null };
  }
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
export async function stopManagedRelayWatch(directory: string) {
  return withFileMutex(path.join(directory, "desktop-start"), async () => {
    const store = new JsonStore<Record<string, unknown>>(path.join(directory, "config.json"));
    const { managedRelayProfile, ...rest } = await store.read({});
    if (managedRelayProfile !== undefined) await store.write(rest);
    return { watch: false, changed: managedRelayProfile !== undefined };
  });
}

type ManagedRelayOptions = {
  mode?: "preview" | "apply" | "verify" | "background";
  watch?: boolean;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
};

function managedState(value: Record<string, unknown>) {
  return JSON.stringify([value.managedRelayOwner, value.managedRelayPublicRoutes, value.managedRelayProfile]);
}

/** Bind an already enrolled cloud Host to the existing local Hub runtime. */
export async function managedRelay(directory: string, inputFile: string, {
  mode = "preview", watch = false, fetcher = fetch, signal,
}: ManagedRelayOptions = {}) {
  const apply = mode === "apply" || mode === "background";
  const verifyReplacement = mode === "verify";
  const configFile = path.resolve(inputFile);
  const filePath = path.join(directory, "config.json");
  const store = new JsonStore<Record<string, unknown>>(filePath);
  const before = apply ? await store.read({}) : undefined;
  signal?.throwIfAborted();
  const config = settings.parse(JSON.parse(await readFile(configFile, "utf8")));
  const relative = (name: string) => path.resolve(path.dirname(configFile), name);
  const api = httpsOrigin(config.apiOrigin);
  const profile = { configFile, apiOrigin: api.origin, hostId: config.hostId };
  if (mode === "background") {
    const pinned = managedRelayProfileSchema.safeParse(before?.managedRelayProfile);
    if (!pinned.success || JSON.stringify(pinned.data) !== JSON.stringify(profile)) throw new Error("managed_relay_watch_profile_changed");
  }
  const token = await credential(relative(config.hostTokenFile));
  const tls = { ca: relative(config.tunnelCaFile), cert: relative(config.tunnelCertFile), key: relative(config.tunnelKeyFile) };
  const [{ host: cloud, replacement }, status, identityText, cert, key, ca] = await Promise.all([
    fetchAssignments(fetcher, api, token, signal),
    cloudRequest(fetcher, api, token, "/v1/host/certificate", signal).then(value => binding.parse(value)),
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
  if (new Set(ordered.map(route => route.role)).size !== ordered.length) {
    throw new Error("managed_relay_invalid_node_pair");
  }
  if (verifyReplacement && !replacement) throw new Error("managed_relay_replacement_missing");
  const all = replacement ? [...ordered, replacement.route] : ordered;
  if (new Set(all.map(route => route.nodeId)).size !== all.length) throw new Error("managed_relay_duplicate_node");
  const targets = routesSchema.parse(all.map(route => {
    const origin = httpsOrigin(route.origin);
    if (origin.port || !origin.hostname.endsWith("." + config.relayBaseDomain) ||
      !dns.safeParse(origin.hostname).success) throw new Error("managed_relay_route_domain_mismatch");
    return { name: "VPS", url: origin.origin, label: route.city.slice(0, 40),
      ...(hubCa ? { certificateAuthority: hubCa.raw.toString("base64") } : {}) };
  }));
  const hostLabel = new URL(targets[0].url).hostname.split(".")[0];
  if (!targets.every(route => new URL(route.url).hostname.split(".")[0] === hostLabel)) {
    throw new Error("managed_relay_route_host_mismatch");
  }
  const count = ordered.length;
  const routes = targets.slice(0, count);
  async function merge() {
    signal?.throwIfAborted();
    if (!(await lstat(filePath)).isFile()) throw new Error("managed_relay_existing_config_required");
    const raw = await store.read({});
    const hub = hubConfigSchema.parse(raw);
    if (mode === "background" && hub.managedRelayProfile?.configFile !== configFile) {
      throw new Error("managed_relay_watch_disabled");
    }
    if (before && managedState(before) !== managedState(raw)) throw new Error("managed_relay_config_changed");
    const target = hub.tlsListeners.find(listener => listener.host === config.targetHost && listener.port === config.targetPort)?.tls ??
      (hub.host === config.targetHost && hub.port === config.targetPort ? hub.tls : undefined);
    if (!target) throw new Error("managed_relay_existing_loopback_tls_required");
    const businessFingerprints = [];
    for (const route of targets) {
      const name = new URL(route.url).hostname;
      const pair = target.sni && Object.keys(target.sni).length
        ? Object.entries(target.sni).find(([dnsName]) => dnsName.toLowerCase() === name)?.[1] : target;
      if (!pair) throw new Error("managed_relay_hub_tls_name_mismatch");
      const pem = await readFile(pair.cert, "utf8");
      createSecureContext({ cert: pem, key: await readFile(pair.key) });
      const chain = certChain(pem);
      checkBusinessCert(name, chain, hubCa);
      businessFingerprints.push(chain[0].fingerprint256);
    }
    const existing = configuredRelays(hub);
    const owner = hub.managedRelayOwner;
    if (owner && owner.hostId !== config.hostId) throw new Error("managed_relay_local_config_conflict");
    const prior = verifyManagedRelayEntries(owner, existing);
    const entries = all.map(route => {
      const existingId = prior.find(entry => entry.host === route.tunnelName && entry.port === route.tunnelPort &&
        entry.servername === route.tunnelName)?.id;
      return namedRelayTunnelSchema.parse({
        id: existingId ?? `cloud-${config.hostId}-${route.nodeId}`,
        label: route.city.slice(0, 40), host: route.tunnelName, port: route.tunnelPort,
        servername: route.tunnelName, targetHost: config.targetHost, targetPort: config.targetPort, tls,
      });
    });
    const custom = existing.filter(entry => !prior.includes(entry));
    const digest = managedRelayDigest(entries);
    const transportsChanged = !owner || managedRelayDigest(prior) !== digest;
    const changed = transportsChanged || watch && JSON.stringify(hub.managedRelayProfile) !== JSON.stringify(profile) ||
      JSON.stringify(hub.managedRelayPublicRoutes) !== JSON.stringify(routes);
    const { relay: _legacy, ...rest } = raw;
    const merged = { ...rest, relays: [...custom, ...entries],
      managedRelayOwner: { hostId: config.hostId, digest }, managedRelayPublicRoutes: routes,
      ...(watch ? { managedRelayProfile: profile } : {}) };
    configuredRelays(hubConfigSchema.parse(merged));
    signal?.throwIfAborted();
    if (apply && changed) await store.write(merged);
    if (verifyReplacement && changed) throw new Error("managed_relay_apply_replacement_first");
    return { hostId: config.hostId, applied: apply, changed, restartRequired: apply && transportsChanged, routes,
      tunnelIds: entries.slice(0, count).map(entry => entry.id),
      ...(replacement ? { replacement: { id: replacement.id, replaces: replacement.replaces,
        route: targets[count], tunnelId: entries[count].id, verified: false } } : {}),
      pendingFingerprint: businessFingerprints[count],
    };
  }
  const { pendingFingerprint, ...result } = apply
    ? await withFileMutex(path.join(directory, "desktop-start"), merge) : await merge();
  if (replacement && result.replacement && (verifyReplacement || mode === "background" && !result.changed)) {
    await probeManagedRelay(new URL(targets[count].url), identity.publicKey, pendingFingerprint, hubCa?.toString(), signal);
    await cloudRequest(fetcher, api, token, `/v1/host/route-replacement/${replacement.id}/verify`, signal, replacement.verificationEpoch);
    result.replacement.verified = true;
  }
  if (mode === "background") return result;
  if (!result.restartRequired) return result;
  const service = await inspectHubService(directory).catch(() => undefined);
  return service?.running && service.relay?.managedReload
    ? { ...result, restartRequired: false, liveReload: true } : result;
}
