import { createHash } from "node:crypto";
import { namedRelayTunnelSchema, type NamedRelayTunnel } from "./tunnels.js";

type ManagedRelayOwner = { hostId: string; digest: string };

const uuid = "[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}";
const relayId = new RegExp(`^cloud-(${uuid})-(?:primary|backup|candidate|${uuid})$`);

export function isManagedRelayId(id: string): boolean {
  return relayId.test(id);
}

export function managedRelayEntries(hostId: string, entries: readonly NamedRelayTunnel[]): NamedRelayTunnel[] {
  return entries.filter(entry => relayId.exec(entry.id)?.[1] === hostId);
}

export function managedRelayDigest(entries: readonly NamedRelayTunnel[]): string {
  // Keep the digest written by the original two-route CLI compatible.
  return createHash("sha256").update(JSON.stringify(entries.map(entry => namedRelayTunnelSchema.parse(entry)))).digest("hex");
}

export function verifyManagedRelayEntries(owner: ManagedRelayOwner | undefined, entries: readonly NamedRelayTunnel[]): NamedRelayTunnel[] {
  const reserved = entries.filter(entry => isManagedRelayId(entry.id));
  if (!owner && !reserved.length) return [];
  const managed = owner ? managedRelayEntries(owner.hostId, reserved) : [];
  if (!owner || managed.length !== reserved.length || managed.length < 1 || managed.length > 3 ||
      managedRelayDigest(managed) !== owner.digest) {
    throw new Error("managed_relay_local_config_conflict");
  }
  return managed;
}
