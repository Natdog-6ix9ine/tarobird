import type { NetworkDevice, NetworkManifest } from "../../src/client-protocol/private-network.js";
import type { ConnectedHost } from "./host-connections.js";
import { comparableDeviceName, deviceDisplayName, deviceSystem, duplicateDeviceNames } from "./device-presentation.js";

/** `created_at`/`last_seen` come from the host; 0 or missing means never recorded. */
export type Device = { id: string; name: string; nameSource?: "host"; scope?: "host" | "network"; platform: string; revoked: number; created_at?: number | string | null; last_seen?: number | string | null };
export type ManagedNetworkDevice = { hostKey: string; device: Device; linkedHost?: boolean; networkMember?: boolean };
export type NetworkDeviceRow = ManagedNetworkDevice & { key: string; hostPublicKey?: string; current: boolean; hostController?: boolean };

export const isHostControllerDevice = (device: Pick<Device, "nameSource" | "scope">): boolean =>
  device.scope === "host" || device.nameSource === "host";

export function standaloneDeviceDirectory(hostKey: string, currentDeviceId: string | undefined, devices: readonly Device[]): NetworkDeviceRow[] {
  return devices.map(device => {
    const hostController = isHostControllerDevice(device);
    return {
      key: device.id,
      device,
      hostKey,
      hostPublicKey: hostController ? hostKey : undefined,
      current: currentDeviceId === device.id,
      hostController,
    };
  });
}

export const networkDeviceReceiptKey = (networkId: string | undefined, hostKey: string, deviceId: string) => `${networkId}:${hostKey}:${deviceId}`;

export function networkDeviceInventory(rows: readonly NetworkDeviceRow[], options: {
  networkId?: string;
  receipts: Readonly<Record<string, Device>>;
  localAccess?: { memberId: string; name: string };
}) {
  const { networkId, receipts, localAccess } = options;
  const hostPlatforms = new Map<string, string>();
  const accessByHost = new Map<string, NetworkDeviceRow[]>();
  const access: Array<{ row: NetworkDeviceRow; local: boolean; name: string }> = [];
  for (const row of rows) {
    const { hostPublicKey, hostController } = row;
    if (hostPublicKey && !row.device.revoked && deviceSystem(row.device.platform) && (hostController || !hostPlatforms.has(hostPublicKey))) {
      hostPlatforms.set(hostPublicKey, row.device.platform);
    }
    const receipt = receipts[networkDeviceReceiptKey(networkId, row.hostKey, row.device.id)];
    if (row.device.revoked || receipt?.revoked) continue;
    const effective = receipt ? { ...row, device: { ...receipt, revoked: 0 } } : row;
    if (hostPublicKey) {
      if (hostController || row.current) continue;
      const linked = accessByHost.get(hostPublicKey) ?? [];
      linked.push(effective);
      accessByHost.set(hostPublicKey, linked);
    } else {
      const local = localAccess?.memberId === row.key;
      access.push({ row: effective, local, name: local ? localAccess.name : deviceDisplayName(effective.device) });
    }
  }
  const duplicates = duplicateDeviceNames(access.map(({ name }) => name));
  return {
    hostPlatforms,
    accessByHost,
    access: access.map(item => ({ ...item, disambiguation: duplicates.has(comparableDeviceName(item.name)) ? "ID …" + item.row.device.id.slice(-8) : undefined })),
  };
}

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
