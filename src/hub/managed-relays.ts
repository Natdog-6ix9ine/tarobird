import { verifyManagedRelayEntries } from "../relay/managed-config.js";
import { configuredRelays, type RelayTunnels } from "../relay/tunnels.js";
import type { HubConfig } from "./config.js";

/** Tunnel changes may only target TLS listeners created by this Hub process.
 * Re-reading config cannot grant a path to a different local service. */
export function managedRelayRefresh(fleet: RelayTunnels, listenerUrls: () => readonly string[], stopped: () => boolean) {
  let hostId: string | undefined;

  return async (next: HubConfig) => {
    const owner = next.managedRelayOwner;
    const desired = verifyManagedRelayEntries(owner, configuredRelays(next));
    if (hostId && hostId !== owner?.hostId) throw new Error("managed_relay_local_config_conflict");
    const listening = new Set(listenerUrls().map(origin => {
      const url = new URL(origin);
      return url.protocol === "https:" ? `${url.hostname.replace(/^\[|\]$/g, "")}:${url.port || 443}` : null;
    }));
    if (desired.some(entry => !listening.has(`${entry.targetHost}:${entry.targetPort}`))) {
      throw new Error("managed_relay_restart_required_for_listener");
    }
    if (desired.length && !stopped()) {
      await fleet.reconcileManaged(desired, stopped);
      hostId = owner!.hostId;
    }
  };
}
