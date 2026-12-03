import type { NetworkDevice, NetworkManifest } from "../../src/client-protocol/private-network.js";
import type { ConnectedHost } from "./host-connections.js";
import type { ManagedNetworkDevice } from "./PreferencesPanel.js";

export type NetworkDeviceRow = ManagedNetworkDevice & { key: string; hostPublicKey?: string; current: boolean; hostController?: boolean };

/** A signed member can have different device IDs on different hosts. Keep the
 * chosen binding with its issuing host for device management. */
export function networkDeviceDirectory(manifest: NetworkManifest, entries: ConnectedHost[]): NetworkDeviceRow[] {
  const members = new Map<string, NetworkDevice[]>();
  for (const device of manifest.devices) {
    const bindings = members.get(device.memberId) ?? [];
    bindings.push(device);
    members.set(device.memberId, bindings);
  }
  const rows: NetworkDeviceRow[] = [];
  for (const [key, bindings] of members) {
    const origin = bindings.find(device => device.host === device.originHost);
    const revoked = manifest.revokedMembers.includes(key) || bindings.every(device => device.revoked);
    const candidates = revoked ? bindings : bindings.filter(device => !device.revoked);
    const current = candidates.find(binding => entries.some(({ host, connection }) => host.publicKey === binding.host
      && connection?.identity.deviceId === binding.id && connection.identity.publicKey === binding.publicKey));
    const usable = (binding: NetworkDevice) => entries.some(({ host, connection }) => host.publicKey === binding.host && !host.networkBlocked
      && connection?.state.status === "online" && connection.state.user?.role === "owner");
    const target = current ?? (origin && candidates.includes(origin) && usable(origin) ? origin : undefined)
      ?? candidates.find(usable) ?? (origin && candidates.includes(origin) ? origin : candidates[0]!);
    const proof = origin ?? target;
    // Host-scoped enrollment and workspace admission are the documented links.
    // A name, a platform or a coincidentally matching device ID is insufficient.
    const hostPublicKey = manifest.hosts.find(host => !host.revoked && (
      proof.scope === "host" && proof.originHost === host.publicKey
      || bindings.some(binding => binding.workspaceHost === host.publicKey
        || host.workspaceAdmission?.deviceId === binding.id && host.workspaceAdmission.deviceKey === binding.publicKey)
    ))?.publicKey;
    rows.push({
      key, hostPublicKey, hostKey: target.host, current: !!current, hostController: proof.scope === "host",
      device: { id: target.id, name: target.name, platform: target.platform, revoked: Number(revoked) },
    });
  }
  return rows;
}
