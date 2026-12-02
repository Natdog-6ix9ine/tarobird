import { z } from "zod";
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
type RelayEntry = { id: string; label?: string; tunnel: RelayTunnel; screenUdpFallbackRelayId?: string; trustedAlternates: readonly string[] };
type ScreenUdpSelection = { entry: RelayEntry; mode: ScreenUdpRelayMode } | { reason: ScreenUdpRelayFailure };

/** All tunnels stay connected. Losing one VPS never closes another VPS's sockets. */
export class RelayTunnels {
  constructor(readonly entries: RelayEntry[]) {}
  static async load(config: Config, warning: (code: string) => void = () => undefined, sources?: RelaySources): Promise<RelayTunnels> {
    const loaded = await Promise.all(configuredRelays(config).map(async ({ tls, ...relay }) => ({ ...relay, tls: await loadRelayTls(tls) })));
    return new RelayTunnels(loaded.map(({ id, label, screenUdpFallbackRelayId, ...relay }) => {
      // A candidate has the same configured VPS, Hub listener, CA and Host
      // certificate. Its own server name is still verified on its mTLS socket.
      const trustedAlternates = loaded.filter(candidate => candidate.id !== id && candidate.host.toLowerCase() === relay.host.toLowerCase()
        && candidate.targetHost === relay.targetHost && candidate.targetPort === relay.targetPort
        && candidate.tls.ca.equals(relay.tls.ca) && candidate.tls.cert.equals(relay.tls.cert)).map(candidate => candidate.id);
      if (screenUdpFallbackRelayId && !trustedAlternates.includes(screenUdpFallbackRelayId)) warning(`${id}: screen_udp_fallback_unverified`);
      return {
        id, label, screenUdpFallbackRelayId, trustedAlternates,
        tunnel: new RelayTunnel({ ...relay, onWarning: code => warning(`${id}: ${code}`),
          onSource: (socket, source) => sources?.register(socket, id, source) }),
      };
    }));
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
  start(): void { this.entries.forEach(({ tunnel }) => tunnel.start()); }
  stop(): void { this.entries.forEach(({ tunnel }) => tunnel.stop()); }
  get status() { const servers = this.entries.map(({ id, label, tunnel }) => ({ id, ...(label ? { label } : {}), online: tunnel.online })); return { configured: !!servers.length, online: servers.some((r) => r.online), allOnline: !!servers.length && servers.every((r) => r.online), servers }; }
}
