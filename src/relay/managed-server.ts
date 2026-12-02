import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, type TLSSocket, type TlsOptions } from "node:tls";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { managedTenantSchema } from "./managed-manifest.js";
import { handshakeSource } from "./handshake-source.js";
import { forwardManaged, HostBandwidth } from "./managed-stream.js";
import { type RelayFrame, ClientHelloReader, CONTROL_ALPN, SOURCE_CONTROL_ALPN, DATA_ALPN, dataHelloSchema, readFrames, sendFrame } from "./protocol.js";
import { sourceAddress } from "./sources.js";

export type ManagedTenant = z.infer<typeof managedTenantSchema>;
export interface ManagedRelayOptions {
  tls: TlsOptions;
  publicHost?: string; publicPort?: number; tunnelHost?: string; tunnelPort?: number;
  /** Maximum concurrent device sockets across all routes, and for a single Host. */
  maxConnections?: number; maxConnectionsPerHost?: number;
  onBytes?: (hostId: string, bytesUp: number, bytesDown: number) => void;
  onWarning?: (code: string) => void;
}

type TenantState = {
  policy: ManagedTenant; deadline: number; control?: TLSSocket; lastPong: number;
  clients: Set<Socket>; tunnels: Set<TLSSocket>; bandwidth: HostBandwidth; expiry?: NodeJS.Timeout;
};
type Pending = { host: TenantState; control: TLSSocket; client: Socket; hello: Buffer; token: string; timeout: NodeJS.Timeout };

function port(server: Server) {
  const address = server.address();
  return address && typeof address !== "string" ? address.port : 0;
}
function listen(server: Server, port: number, address: string) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, address, () => { server.off("error", reject); resolve(); });
  });
}
function tunnelPeer(socket: Socket) {
  return JSON.stringify([socket.remoteAddress, socket.remotePort, socket.localAddress, socket.localPort]);
}
function sendControl(socket: TLSSocket, frame: RelayFrame) {
  if (socket.writableLength > 65_536) { socket.destroy(); return; }
  sendFrame(socket, frame);
}
function track<T extends Socket>(socket: T, collection: Set<T>) {
  collection.add(socket);
  socket.once("close", () => collection.delete(socket));
  socket.on("error", () => undefined);
}
function live(host: TenantState | undefined): host is TenantState {
  return Boolean(host && host.policy.validUntil * 1000 > Date.now() && host.deadline > performance.now());
}

/** Data plane only. The caller authenticates the node-scoped signed snapshot
 * and persists its generation floor before invoking applyManagedTenants. */
export class ManagedRelayServer {
  private readonly ingress: Server;
  private readonly tunnel: Server;
  private readonly publicSockets = new Set<Socket>();
  private readonly rawTunnels = new Set<Socket>();
  private readonly tlsHandshakes = new Map<string, () => void>();
  private readonly tlsSources = new Map<string, number>();
  private readonly sources = new Map<string, number>();
  private readonly pending = new Map<string, Pending>();
  private readonly states = new Map<string, TenantState>();
  private readonly names = new Map<string, TenantState>();
  private readonly fingerprints = new Map<string, TenantState>();
  private readonly maximum: number;
  private readonly perHost: number;
  private wallOffset = Date.now() - performance.now();
  private handshakes = 0;
  private closed = false;
  private keepAlive?: NodeJS.Timeout;

  private constructor(private readonly options: ManagedRelayOptions) {
    this.maximum = z.int().min(1).max(100_000).parse(options.maxConnections ?? 4096);
    this.perHost = z.int().min(1).max(100_000).parse(options.maxConnectionsPerHost ?? 128);
    this.ingress = createServer(socket => this.acceptClient(socket));
    this.tunnel = createTlsServer({ ...options.tls, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3",
      handshakeTimeout: 10_000, ALPNProtocols: [SOURCE_CONTROL_ALPN, CONTROL_ALPN, DATA_ALPN] },
      socket => this.acceptTunnel(socket));
    this.tunnel.on("connection", (raw: Socket) => {
      // Count unauthenticated TLS sockets as well as authenticated control/data streams.
      const source = handshakeSource(raw.remoteAddress);
      const key = tunnelPeer(raw);
      if (this.rawTunnels.size >= this.maximum + this.states.size + 32 || this.tlsHandshakes.size >= 128 ||
        (this.tlsSources.get(source) ?? 0) >= 32) { raw.destroy(); return; }
      track(raw, this.rawTunnels);
      this.tlsSources.set(source, (this.tlsSources.get(source) ?? 0) + 1);
      const done = () => {
        raw.off("close", done);
        this.tlsHandshakes.delete(key);
        const count = (this.tlsSources.get(source) ?? 1) - 1;
        if (count) this.tlsSources.set(source, count); else this.tlsSources.delete(source);
      };
      this.tlsHandshakes.set(key, done);
      raw.once("close", done);
    });
    this.tunnel.on("tlsClientError", (error, socket) => {
      socket.destroy();
      const code = (error as NodeJS.ErrnoException).code;
      options.onWarning?.(code && /^[A-Z0-9_]{1,55}$/.test(code) ? "tunnel_authentication_failed:" + code : "tunnel_authentication_failed");
    });
  }

  static async start(options: ManagedRelayOptions) {
    const relay = new ManagedRelayServer(options);
    try {
      await listen(relay.tunnel, options.tunnelPort ?? 7443, options.tunnelHost ?? "0.0.0.0");
      await listen(relay.ingress, options.publicPort ?? 443, options.publicHost ?? "0.0.0.0");
      relay.keepAlive = setInterval(() => {
        for (const host of relay.states.values()) {
          if (!host.control) continue;
          if (!live(host) || Date.now() - host.lastPong > 45_000) host.control.destroy();
          else sendControl(host.control, { type: "ping" });
        }
      }, 15_000);
      relay.keepAlive.unref();
      return relay;
    } catch (error) { await relay.close(); throw error; }
  }

  applyManagedTenants(tenants: readonly ManagedTenant[]) {
    if (this.closed) throw new Error("relay_closed");
    const policies = z.array(managedTenantSchema).max(1000).parse(tenants);
    for (const field of ["hostId", "serverName", "tunnelFingerprint256"] as const) {
      if (new Set(policies.map(t => t[field])).size !== policies.length) throw new Error("duplicate_relay_tenant");
    }
    this.wallOffset = Math.max(this.wallOffset, Date.now() - performance.now());
    const current = new Set<string>();
    for (const policy of policies) {
      const deadline = policy.validUntil * 1000 - this.wallOffset;
      if (deadline <= performance.now()) continue;
      let host = this.states.get(policy.hostId);
      if (host && (!live(host) || policy.serverName !== host.policy.serverName ||
        policy.tunnelFingerprint256 !== host.policy.tunnelFingerprint256 || policy.grantEpoch !== host.policy.grantEpoch)) {
        this.remove(host); host = undefined;
      }
      if (!host) {
        host = { policy, deadline, clients: new Set(), tunnels: new Set(), bandwidth: new HostBandwidth(), lastPong: 0 };
        this.states.set(policy.hostId, host);
      }
      current.add(policy.hostId);
      host.policy = policy;
      host.deadline = deadline;
      host.bandwidth.setRate(policy.rateLimitBytesPerSecond);
      clearTimeout(host.expiry);
      const owner = host;
      const expire = () => {
        if (this.states.get(policy.hostId) !== owner) return;
        const remaining = Math.min(owner.deadline - performance.now(), owner.policy.validUntil * 1000 - Date.now());
        if (remaining <= 0) this.remove(owner);
        else { owner.expiry = setTimeout(expire, Math.min(remaining, 2_147_483_647)); owner.expiry.unref(); }
      };
      expire();
    }
    for (const [id, host] of this.states) if (!current.has(id)) this.remove(host);
    this.names.clear(); this.fingerprints.clear();
    for (const host of this.states.values()) {
      this.names.set(host.policy.serverName, host);
      this.fingerprints.set(host.policy.tunnelFingerprint256, host);
    }
  }

  private remove(host: TenantState) {
    clearTimeout(host.expiry);
    this.states.delete(host.policy.hostId);
    this.names.delete(host.policy.serverName);
    this.fingerprints.delete(host.policy.tunnelFingerprint256);
    for (const socket of host.clients) socket.destroy();
    for (const socket of host.tunnels) socket.destroy();
    this.clearPending(host);
  }

  private clearPending(host: TenantState, control?: TLSSocket) {
    for (const [id, p] of this.pending) {
      if (p.host !== host || (control && p.control !== control)) continue;
      clearTimeout(p.timeout); this.pending.delete(id); p.client.destroy();
    }
  }

  private acceptClient(socket: Socket) {
    const source = handshakeSource(socket.remoteAddress);
    if (this.publicSockets.size >= this.maximum || this.handshakes >= Math.min(128, Math.max(1, Math.ceil(this.maximum / 2))) ||
      (this.sources.get(source) ?? 0) >= 16) { socket.destroy(); return; }
    track(socket, this.publicSockets);
    this.handshakes++; this.sources.set(source, (this.sources.get(source) ?? 0) + 1);
    const deadline = setTimeout(() => socket.destroy(), 10_000);
    deadline.unref();
    const done = () => {
      clearTimeout(deadline); socket.off("close", done); this.handshakes--;
      const count = (this.sources.get(source) ?? 1) - 1;
      if (count) this.sources.set(source, count); else this.sources.delete(source);
    };
    socket.once("close", done);
    const reader = new ClientHelloReader();
    const receive = (chunk: Buffer) => {
      try {
        const name = reader.push(chunk);
        if (name === undefined) return;
        done(); socket.pause(); socket.off("data", receive);
        const host = this.names.get(name);
        if (!live(host) || !host.control || host.control.destroyed || host.clients.size >= this.perHost) {
          socket.destroy(); return;
        }
        const control = host.control;
        track(socket, host.clients);
        const id = randomUUID(), token = randomBytes(32).toString("base64url");
        const timeout = setTimeout(() => socket.destroy(), 10_000);
        timeout.unref();
        this.pending.set(id, { host, control, client: socket, hello: reader.bytes(), token, timeout });
        socket.once("close", () => { clearTimeout(timeout); this.pending.delete(id); });
        sendControl(control, { type: "open", id, token,
          ...(control.alpnProtocol === SOURCE_CONTROL_ALPN ? { source: sourceAddress(socket.remoteAddress ?? "") } : {}) });
      } catch { socket.destroy(); }
    };
    socket.on("data", receive);
  }

  private acceptTunnel(socket: TLSSocket) {
    this.tlsHandshakes.get(tunnelPeer(socket))?.();
    socket.on("error", () => undefined);
    const leaf = socket.getPeerCertificate()?.fingerprint256;
    const host = socket.authorized && leaf ? this.fingerprints.get(leaf.toUpperCase()) : undefined;
    if (!live(host) || host.tunnels.size >= this.perHost + 1) { socket.destroy(); return; }
    track(socket, host.tunnels);
    if (socket.alpnProtocol === CONTROL_ALPN || socket.alpnProtocol === SOURCE_CONTROL_ALPN) {
      if (host.control && !host.control.destroyed) { socket.destroy(); return; }
      host.control = socket; host.lastPong = Date.now();
      readFrames(socket, frame => {
        if (!live(host) || host.control !== socket) { socket.destroy(); return; }
        if (frame.type === "pong") host.lastPong = Date.now();
        else if (frame.type === "ping") sendControl(socket, { type: "pong" });
        else socket.destroy();
      });
      socket.once("close", () => {
        if (host.control === socket) host.control = undefined;
        this.clearPending(host, socket);
      });
      sendControl(socket, { type: "ready" });
      return;
    }
    const control = host.control;
    if (socket.alpnProtocol !== DATA_ALPN || !control || control.destroyed) { socket.destroy(); return; }
    const deadline = setTimeout(() => socket.destroy(), 10_000);
    deadline.unref(); socket.once("close", () => clearTimeout(deadline));
    let header = Buffer.alloc(0);
    const receive = (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      const text = end < 0 ? chunk : chunk.subarray(0, end);
      if (header.length + text.length > 1024) { socket.destroy(); return; }
      header = Buffer.concat([header, text]);
      if (end < 0) return;
      try {
        const hello = dataHelloSchema.parse(JSON.parse(header.toString("utf8")));
        const p = this.pending.get(hello.id);
        if (!live(host) || !p || p.host !== host || p.control !== control || host.control !== control ||
          control.destroyed || p.client.destroyed || !timingSafeEqual(Buffer.from(p.token), Buffer.from(hello.token))) {
          socket.destroy(); return;
        }
        this.pending.delete(hello.id); clearTimeout(p.timeout); clearTimeout(deadline);
        socket.pause(); socket.off("data", receive);
        socket.setTimeout(600_000, () => socket.destroy());
        p.client.setTimeout(600_000, () => p.client.destroy());
        const id = host.policy.hostId;
        forwardManaged(p.client, socket, p.hello, host.bandwidth, () => live(host), up => this.options.onBytes?.(id, up, 0));
        forwardManaged(socket, p.client, chunk.subarray(end + 1), host.bandwidth, () => live(host), down => this.options.onBytes?.(id, 0, down));
      } catch { socket.destroy(); }
    };
    socket.on("data", receive);
  }

  get presence() {
    return [...this.states.values()].filter(host => live(host) && host.control && !host.control.destroyed)
      .map(host => ({ hostId: host.policy.hostId, grantEpoch: host.policy.grantEpoch }));
  }
  get status() {
    return { publicPort: port(this.ingress), tunnelPort: port(this.tunnel), connections: this.publicSockets.size, pending: this.pending.size };
  }
  async close() {
    this.closed = true; clearInterval(this.keepAlive);
    for (const host of this.states.values()) this.remove(host);
    for (const socket of this.publicSockets) socket.destroy();
    for (const socket of this.rawTunnels) socket.destroy();
    await Promise.all([this.ingress, this.tunnel].map(server => new Promise<void>(resolve => {
      if (server.listening) server.close(() => resolve()); else resolve();
    })));
  }
}
export const startManaged = ManagedRelayServer.start;
