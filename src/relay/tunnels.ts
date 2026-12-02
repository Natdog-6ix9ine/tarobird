import { z } from "zod";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createSecureContext } from "node:tls";
import { idSchema } from "../client-protocol/index.js";
import { MAX_VPS_ROUTES, routeLabelSchema } from "../client-protocol/routes.js";
import { loadRelayTls, relayTunnelSchema } from "./config.js";
import { RelayTunnel, type ScreenUdpLease } from "./tunnel.js";
import type { ScreenUdpRelayFailure, ScreenUdpRelayMode } from "../client-protocol/screen-metrics.js";
import { isLoopback } from "../hub/network.js";
import type { RelaySources } from "./sources.js";

export const namedRelayTunnelSchema = relayTunnelSchema.extend({
  id: idSchema,
  label: routeLabelSchema.optional(),
  screenUdpFallbackRelayId: idSchema.optional(),
});
export type NamedRelayTunnel = z.infer<typeof namedRelayTunnelSchema>;
export const relayTunnelsSchema = z.array(namedRelayTunnelSchema).min(1).max(MAX_VPS_ROUTES).superRefine((relays, ctx) => {
  if (new Set(relays.map((r) => r.id)).size !== relays.length) ctx.addIssue({ code: "custom", message: "Duplicate relay ID" });
  if (new Set(relays.map((r) => `${r.host.toLowerCase()}:${r.port}`)).size !== relays.length) ctx.addIssue({ code: "custom", message: "Duplicate relay tunnel endpoint" });
});
type Config = { relay?: z.infer<typeof relayTunnelSchema>; relays?: z.infer<typeof relayTunnelsSchema>; host: string; port: number; tls?: unknown; tlsListeners: { host: string; port: number }[] };
export function configuredRelays(config: Config): z.infer<typeof relayTunnelsSchema> {
  if (config.relay && config.relays) throw new Error("Use relays or legacy relay, not both");
  const values = config.relays ?? (config.relay ? [{ ...config.relay, id: "primary" }] : []);
  for (const relay of values) if (!config.tlsListeners.some((l) => isLoopback(l.host) && l.host === relay.targetHost && l.port === relay.targetPort) && !(config.tls && isLoopback(config.host) && config.host === relay.targetHost && config.port === relay.targetPort)) throw new Error(`Relay ${relay.id} target must match a configured loopback TLS listener`);
  return values;
}
type LoadedRelay = Omit<NamedRelayTunnel, "tls"> & { tls: Awaited<ReturnType<typeof loadRelayTls>> };
type RelayEntry = {
  id: string;
  label?: string;
  tunnel: RelayTunnel;
  screenUdpFallbackRelayId?: string;
  trustedAlternates: readonly string[];
  spec: NamedRelayTunnel;
  managed?: boolean;
};
type ScreenUdpSelection = { entry: RelayEntry; mode: ScreenUdpRelayMode } | { reason: ScreenUdpRelayFailure };

/** All tunnels stay connected. Losing one VPS never closes another VPS's sockets. */
export class RelayTunnels {
  private started = false;
  private managedRevision = 0;

  private constructor(
    readonly entries: RelayEntry[],
    private readonly warning: (code: string) => void,
    private readonly sources?: RelaySources,
  ) {}

  static async load(config: Config, warning: (code: string) => void = () => undefined, sources?: RelaySources): Promise<RelayTunnels> {
    const specs = configuredRelays(config);
    const loaded = await Promise.all(specs.map(async ({ tls, ...relay }) => ({ ...relay, tls: await loadRelayTls(tls) })));
    const fleet = new RelayTunnels([], warning, sources);
    fleet.entries.push(...loaded.map((relay, index) => {
      // A candidate has the same configured VPS, Hub listener, CA and Host
      // certificate. Its own server name is still verified on its mTLS socket.
      const trustedAlternates = loaded.filter(candidate => candidate.id !== relay.id && candidate.host.toLowerCase() === relay.host.toLowerCase()
        && candidate.targetHost === relay.targetHost && candidate.targetPort === relay.targetPort
        && candidate.tls.ca.equals(relay.tls.ca) && candidate.tls.cert.equals(relay.tls.cert)).map(candidate => candidate.id);
      if (relay.screenUdpFallbackRelayId && !trustedAlternates.includes(relay.screenUdpFallbackRelayId)) warning(`${relay.id}: screen_udp_fallback_unverified`);
      return fleet.createEntry(specs[index]!, relay, trustedAlternates);
    }));
    return fleet;
  }

  private createEntry(spec: NamedRelayTunnel, { id, label, screenUdpFallbackRelayId, ...relay }: LoadedRelay,
    trustedAlternates: readonly string[], managed = false): RelayEntry {
    return { id, label, screenUdpFallbackRelayId, trustedAlternates, spec, managed,
      tunnel: new RelayTunnel({ ...relay, onWarning: code => this.warning(`${id}: ${code}`),
        onSource: (socket, source) => this.sources?.register(socket, id, source) }),
    };
  }

  /** The caller validates local ownership and the running target listener.
   * Resolve and parse all TLS files before applying any changes. */
  async reconcileManaged(desired: readonly NamedRelayTunnel[], stopped: () => boolean = () => false): Promise<void> {
    const revision = ++this.managedRevision;
    const custom = this.entries.filter(entry => !entry.managed);
    const current = this.entries.filter(entry => entry.managed);
    if (custom.length || desired.length) relayTunnelsSchema.parse([...custom.map(entry => entry.spec), ...desired]);

    const updated = await Promise.all(desired.map(async spec => {
      const [ca, cert, key] = await Promise.all([
        readManagedTlsFile(spec.tls.ca), readManagedTlsFile(spec.tls.cert), readManagedTlsFile(spec.tls.key),
      ]);
      const tls = { ca, cert, key };
      const existing = current.find(entry => entry.id === spec.id);
      if (existing && sameTransport(existing, spec, tls)) return { ...existing, label: spec.label, spec };
      createSecureContext({ ...tls, minVersion: "TLSv1.3" });
      return this.createEntry(spec, { ...spec, tls }, [], true);
    }));
    if (this.managedRevision !== revision || stopped()) return;

    const retainedTunnels = new Set(updated.map(entry => entry.tunnel));
    const priorTunnels = new Set(current.map(entry => entry.tunnel));
    this.entries.splice(0, this.entries.length, ...custom, ...updated);
    for (const entry of current) if (!retainedTunnels.has(entry.tunnel)) entry.tunnel.stop();
    if (this.started) {
      for (const entry of updated) if (!priorTunnels.has(entry.tunnel)) entry.tunnel.start();
    }
  }
  private selectScreenUdp(routeId?: string): ScreenUdpSelection {
    const ready = (entry: RelayEntry) => entry.tunnel.online && !!entry.tunnel.screenUdpEndpoint;
    if (!routeId) {
      // Existing STUN/TURN route for views without a relay ingress.
      const entry = this.entries.find(ready);
      return entry ? { entry, mode: "configured" } : { reason: "unavailable" };
    }
    const ingress = this.entries.find(entry => entry.id === routeId);
    if (!ingress?.tunnel.online) return { reason: "unavailable" };
    if (ready(ingress)) return { entry: ingress, mode: "ingress" };
    // A known UDP ingress stays authoritative through reconnects or outages.
    // A lease refusal is final for the selected tunnel.
    if (ingress.tunnel.hasAdvertisedScreenUdp) return { reason: "unavailable" };
    const alternatives = this.entries.filter(entry => ingress.trustedAlternates.includes(entry.id) && ready(entry));
    if (ingress.screenUdpFallbackRelayId) {
      const entry = alternatives.find(entry => entry.id === ingress.screenUdpFallbackRelayId);
      return entry ? { entry, mode: "explicit" } : { reason: "explicit_unavailable" };
    }
    if (alternatives.length === 1) return { entry: alternatives[0]!, mode: "auto" };
    return { reason: alternatives.length > 1 ? "ambiguous" : "unavailable" };
  }
  screenUdpTunnel(routeId?: string): RelayTunnel | undefined {
    const selected = this.selectScreenUdp(routeId);
    return "entry" in selected ? selected.entry.tunnel : undefined;
  }
  /** Called after an allocation failed, including refusal on an online relay. */
  screenUdpFailure(routeId?: string): ScreenUdpRelayFailure {
    const selected = this.selectScreenUdp(routeId);
    if ("reason" in selected) return selected.reason;
    return selected.mode === "explicit" ? "explicit_unavailable" : "unavailable";
  }
  hasScreenUdpFallback(routeId: string): boolean {
    const selected = this.selectScreenUdp(routeId);
    return "entry" in selected && (selected.mode === "auto" || selected.mode === "explicit");
  }
  async screenUdpLease(routeId?: string): Promise<ScreenUdpLease | undefined> {
    const selected = this.selectScreenUdp(routeId);
    if (!("entry" in selected)) return;
    const lease = await selected.entry.tunnel.screenUdpLease();
    if (lease) return { ...lease, selection: { relayId: selected.entry.id, mode: selected.mode } };
  }
  start(): void { this.started = true; this.entries.forEach(({ tunnel }) => tunnel.start()); }
  stop(): void {
    this.started = false;
    this.managedRevision++;
    this.entries.forEach(({ tunnel }) => tunnel.stop());
  }
  get status() { const servers = this.entries.map(({ id, label, tunnel }) => ({ id, ...(label ? { label } : {}), online: tunnel.online })); return { configured: !!servers.length, online: servers.some((r) => r.online), allOnline: !!servers.length && servers.every((r) => r.online), servers }; }
}

function sameTransport(entry: RelayEntry, spec: NamedRelayTunnel, tls: LoadedRelay["tls"]): boolean {
  const prior = entry.tunnel.options;
  return prior.host === spec.host && prior.port === spec.port && prior.servername === spec.servername
    && prior.targetHost === spec.targetHost && prior.targetPort === spec.targetPort
    && tls.ca.equals(prior.tls.ca as Buffer) && tls.cert.equals(prior.tls.cert as Buffer) && tls.key.equals(prior.tls.key as Buffer);
}

async function readManagedTlsFile(file: string): Promise<Buffer> {
  // This path also runs during shutdown. Opening a FIFO must not leave a
  // periodic configuration refresh waiting on another process to write it.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error("managed_relay_tls_file_required");
    return await handle.readFile();
  } finally { await handle.close(); }
}
