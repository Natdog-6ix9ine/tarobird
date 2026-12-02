import { execFileSync } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { hubConfigSchema } from "../src/hub/config.js";
import { managedRelayRefresh } from "../src/hub/managed-relays.js";
import { managedRelayDigest } from "../src/relay/managed-config.js";
import { startManaged, type ManagedTenant } from "../src/relay/managed-server.js";
import { CONTROL_ALPN, readFrames, type RelayFrame } from "../src/relay/protocol.js";
import { RelaySources } from "../src/relay/sources.js";
import { RelayTunnel } from "../src/relay/tunnel.js";
import { RelayTunnels, type NamedRelayTunnel } from "../src/relay/tunnels.js";

type Pair = { cert: Buffer; key: Buffer };
let root: string, ca: Buffer, relayPair: Pair, firstClient: Pair, secondClient: Pair, firstHub: Pair, secondHub: Pair;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "managed-relay-"));
  const pem = join(root, "pki");
  await mkdir(pem);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: pem, stdio: "ignore" });
  openssl("req", "-sha256", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key",
    "-out", "ca.pem", "-days", "1", "-subj", "/CN=Fixture CA", "-addext", "basicConstraints=critical,CA:TRUE");
  ca = await readFile(join(pem, "ca.pem"));
  async function pair(name: string, usage: string): Promise<Pair> {
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", name + ".key",
      "-out", name + ".csr", "-subj", "/CN=" + name);
    await writeFile(join(pem, name + ".ext"), `subjectAltName=DNS:${name}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=${usage}\n`);
    openssl("x509", "-sha256", "-req", "-in", name + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
      "-out", name + ".pem", "-extfile", name + ".ext", "-days", "1");
    return { cert: await readFile(join(pem, name + ".pem")), key: await readFile(join(pem, name + ".key")) };
  }
  relayPair = await pair("relay.test", "serverAuth");
  firstClient = await pair("first-client.test", "clientAuth");
  secondClient = await pair("second-client.test", "clientAuth");
  firstHub = await pair("first.test", "serverAuth");
  secondHub = await pair("second.test", "serverAuth");
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

function tenant(serverName: string, cert: Buffer): ManagedTenant {
  return { hostId: randomUUID(), grantEpoch: randomUUID(), validUntil: Math.floor(Date.now() / 1000) + 60, serverName,
    tunnelFingerprint256: new X509Certificate(cert).fingerprint256, rateLimitBytesPerSecond: null };
}
function get(port: number, servername: string, path = "/") {
  return new Promise<Buffer>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, servername, path, ca, agent: false, timeout: 4000 },
      res => { const chunks: Buffer[] = []; res.on("data", chunk => chunks.push(chunk)); res.on("error", reject);
        res.on("end", () => resolve(Buffer.concat(chunks))); });
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("request_timeout"))); req.end();
  });
}
async function backend(pair: Pair, marker: string) {
  const server = createServer(pair, (req, res) => {
    if (req.url === "/large") res.end(Buffer.alloc(48 * 1024, marker));
    else res.end(marker);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, close: () => new Promise<void>(resolve => {
    server.closeAllConnections(); server.close(() => resolve());
  }) };
}
const base = () => ({ tls: { ...relayPair, ca }, publicHost: "127.0.0.1", publicPort: 0, tunnelHost: "127.0.0.1", tunnelPort: 0 });
function downstream(port: number, servername: string) {
  const socket = connect({ host: "127.0.0.1", port, servername, ca });
  socket.on("error", () => undefined);
  return socket;
}
function closed(socket: TLSSocket) {
  return new Promise<void>(resolve => { if (socket.closed) resolve(); else socket.once("close", () => resolve()); });
}

test("the running Host stages and retires managed tunnels while a retained stream and custom tunnel stay live", async () => {
  const sources = new RelaySources();
  const local = createServer(firstHub, (request, response) => response.end(sources.source(request.socket)));
  await new Promise<void>(resolve => local.listen(0, "127.0.0.1", resolve));
  const targetPort = (local.address() as { port: number }).port;
  const assigned = tenant("first.test", firstClient.cert);
  const hostId = assigned.hostId;
  const nodes = await Promise.all(Array.from({ length: 4 }, () => startManaged(base())));
  const ids = ["manual", `cloud-${hostId}-primary`, `cloud-${hostId}-backup`, `cloud-${hostId}-${randomUUID()}`];
  const tls = { ca: join(root, "pki/ca.pem"), cert: join(root, "pki/first-client.test.pem"), key: join(root, "pki/first-client.test.key") };
  const [custom, primary, backup, candidate] = nodes.map((node, index): NamedRelayTunnel => ({
    id: ids[index]!, host: "127.0.0.1", port: node.status.tunnelPort, servername: "relay.test", targetHost: "127.0.0.1", targetPort, tls,
  })) as [NamedRelayTunnel, NamedRelayTunnel, NamedRelayTunnel, NamedRelayTunnel];
  const runtime = { port: targetPort, tls: { cert: join(root, "pki/first.test.pem"), key: join(root, "pki/first.test.key") } };
  const fleet = await RelayTunnels.load(hubConfigSchema.parse({ ...runtime, relays: [custom] }), undefined, sources);
  const apply = managedRelayRefresh(fleet, () => [`https://127.0.0.1:${targetPort}`], () => false);
  const config = (managed: NamedRelayTunnel[]) => hubConfigSchema.parse({
    ...runtime, relays: [custom, ...managed], managedRelayOwner: { hostId, digest: managedRelayDigest(managed) },
  });
  let surviving: TLSSocket | undefined;
  try {
    for (const node of nodes) node.applyManagedTenants([assigned]);
    fleet.start();
    await apply(config([primary, backup]));
    await expect.poll(() => nodes.slice(0, 3).every(node => node.presence.length === 1)).toBe(true);
    const retained = fleet.entries.find(entry => entry.id === backup.id)!.tunnel;
    const manual = fleet.entries.find(entry => entry.id === custom.id)!.tunnel;
    surviving = downstream(nodes[2]!.status.publicPort, assigned.serverName);
    await new Promise<void>((resolve, reject) => { surviving!.once("secureConnect", resolve); surviving!.once("error", reject); });
    expect((await get(nodes[2]!.status.publicPort, assigned.serverName)).toString()).toBe(`relay:${backup.id}:127.0.0.1`);

    const tampered = config([primary, backup, candidate]);
    tampered.managedRelayOwner!.digest = "0".repeat(64);
    await expect(apply(tampered)).rejects.toThrow("managed_relay_local_config_conflict");
    const brokenCandidate = { ...candidate, tls: { ...tls, key: join(root, "missing.key") } };
    await expect(apply(config([primary, backup, brokenCandidate]))).rejects.toThrow();
    expect(fleet.entries).toHaveLength(3);
    const wrongTarget = config([primary, backup, { ...candidate, targetPort: 65534 }]);
    wrongTarget.tlsListeners.push({ host: "127.0.0.1", port: 65534, exposure: "private", tls: runtime.tls });
    await expect(apply(wrongTarget)).rejects.toThrow("managed_relay_restart_required_for_listener");

    await apply(config([primary, backup, candidate]));
    await expect.poll(() => nodes[3]!.presence.length).toBe(1);
    expect((await get(nodes[3]!.status.publicPort, assigned.serverName)).toString()).toBe(`relay:${candidate.id}:127.0.0.1`);
    const staged = fleet.entries.find(entry => entry.id === candidate.id)!.tunnel;
    await apply(config([candidate, backup]));
    await expect.poll(() => nodes[1]!.presence.length).toBe(0);
    expect(fleet.entries.find(entry => entry.id === backup.id)!.tunnel).toBe(retained);
    expect(fleet.entries.find(entry => entry.id === candidate.id)!.tunnel).toBe(staged);
    expect(fleet.entries.find(entry => entry.id === custom.id)!.tunnel).toBe(manual);
    expect(surviving.closed).toBe(false);
    expect((await get(nodes[0]!.status.publicPort, assigned.serverName)).toString()).toBe(`relay:${custom.id}:127.0.0.1`);
    await expect(get(nodes[1]!.status.publicPort, assigned.serverName)).rejects.toThrow();
    await apply(config([backup]));
    expect(fleet.entries.find(entry => entry.id === backup.id)!.tunnel).toBe(retained);
    expect(surviving.closed).toBe(false);
  } finally {
    surviving?.destroy();
    fleet.stop();
    await Promise.all(nodes.map(node => node.close()));
    local.closeAllConnections();
    await new Promise<void>(resolve => local.close(() => resolve()));
  }
}, 15_000);

test("one shared port passes TLS to two independent Hubs, meters both directions, expires live routes and enforces Host rate", async () => {
  const bytes = new Map<string, { up: number; down: number }>();
  const relay = await startManaged({ ...base(), onBytes(id, up, down) {
    const counters = bytes.get(id) ?? { up: 0, down: 0 }; counters.up += up; counters.down += down; bytes.set(id, counters);
  } });
  const a = tenant("first.test", firstClient.cert), b = tenant("second.test", secondClient.cert);
  const first = await backend(firstHub, "a"), second = await backend(secondHub, "b");
  function tunnel(pair: Pair, targetPort: number) {
    return new RelayTunnel({ host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test", tls: { ...pair, ca },
      targetHost: "127.0.0.1", targetPort });
  }
  const ta = tunnel(firstClient, first.port), tb = tunnel(secondClient, second.port);
  try {
    relay.applyManagedTenants([a, b]);
    ta.start(); tb.start();
    await expect.poll(() => relay.presence.length).toBe(2);
    expect((await get(relay.status.publicPort, a.serverName)).toString()).toBe("a");
    expect((await get(relay.status.publicPort, b.serverName)).toString()).toBe("b");
    await expect(get(relay.status.publicPort, "missing.test")).rejects.toThrow();
    for (const tenant of [a, b]) {
      expect(bytes.get(tenant.hostId)?.up).toBeGreaterThan(0);
      expect(bytes.get(tenant.hostId)?.down).toBeGreaterThan(0);
    }
    expect(() => relay.applyManagedTenants([a, { ...b, serverName: a.serverName }])).toThrow();
    expect(relay.presence.length).toBe(2);
    relay.applyManagedTenants([{ ...a, rateLimitBytesPerSecond: 32_768 }, b]);
    const started = Date.now();
    const slow = get(relay.status.publicPort, a.serverName, "/large");
    expect((await get(relay.status.publicPort, b.serverName)).toString()).toBe("b");
    expect((await slow).length).toBe(48 * 1024);
    expect(Date.now() - started).toBeGreaterThan(800);
    const live = downstream(relay.status.publicPort, a.serverName);
    await new Promise<void>((resolve, reject) => { live.once("secureConnect", resolve); live.once("error", reject); });
    const ended = closed(live);
    relay.applyManagedTenants([{ ...a, validUntil: Math.floor(Date.now() / 1000) + 1 }, b]);
    const wallBeforeRollback = Date.now();
    const rollback = vi.spyOn(Date, "now").mockReturnValue(wallBeforeRollback - 60_000);
    try { await ended; } finally { rollback.mockRestore(); }
    await expect(get(relay.status.publicPort, a.serverName)).rejects.toThrow();
    expect(relay.presence).toEqual([{ hostId: b.hostId, grantEpoch: b.grantEpoch }]);
    expect((await get(relay.status.publicPort, b.serverName)).toString()).toBe("b");
  } finally { ta.stop(); tb.stop(); await relay.close(); await first.close(); await second.close(); }
}, 15_000);

test("pending streams belong to one control session and disappear on epoch, fingerprint and removal changes", async () => {
  const relay = await startManaged({ ...base(), maxConnections: 4, maxConnectionsPerHost: 1 });
  const a = tenant("first.test", firstClient.cert);
  relay.applyManagedTenants([a]);
  const control = connect({ host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test", ca,
    ...firstClient, ALPNProtocols: [CONTROL_ALPN] });
  control.on("error", () => undefined);
  const frames: RelayFrame[] = [];
  readFrames(control, frame => frames.push(frame));
  try {
    await expect.poll(() => frames.length).toBe(1);
    const waiting = downstream(relay.status.publicPort, a.serverName);
    const ended = closed(waiting);
    await expect.poll(() => relay.status.pending).toBe(1);
    await expect(get(relay.status.publicPort, a.serverName)).rejects.toThrow();
    const oldControl = closed(control);
    relay.applyManagedTenants([{ ...a, grantEpoch: randomUUID() }]);
    await Promise.all([ended, oldControl]);
    expect(relay.presence).toEqual([]);
    expect(relay.status.pending).toBe(0);
    relay.applyManagedTenants([{ ...a, tunnelFingerprint256: new X509Certificate(secondClient.cert).fingerprint256 }]);
    const oldLeaf = connect({ host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test", ca,
      ...firstClient, ALPNProtocols: [CONTROL_ALPN] });
    oldLeaf.on("error", () => undefined);
    await closed(oldLeaf);
    expect(relay.presence).toEqual([]);
    relay.applyManagedTenants([]);
    await expect(get(relay.status.publicPort, a.serverName)).rejects.toThrow();
  } finally { control.destroy(); await relay.close(); }
});
