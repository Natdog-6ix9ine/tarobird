import { sameWorkspacePairingScope, type WorkspacePairingScope } from "../../src/client-protocol/pairing-invites.js";
import type { SignedNetworkManifest } from "../../src/client-protocol/private-network.js";
import type { HubConnection } from "./connection.js";

export async function workspaceDeviceReceipt(connection: HubConnection, scope: WorkspacePairingScope): Promise<SignedNetworkManifest> {
  const signed = (await connection.refreshNetwork())?.membership, manifest = signed?.manifest;
  if (!signed || !manifest || manifest.v !== 3 || !sameWorkspacePairingScope(scope, { networkId: manifest.id, networkName: manifest.name, authorityKey: manifest.authorityKey })
    || connection.identity.hubPublicKey !== manifest.authorityKey
    || !manifest.devices.some(device => device.workspaceInvite && !device.revoked && device.id === connection.identity.deviceId
      && device.publicKey === connection.identity.publicKey)) throw new Error("workspace_device_unverified");
  return signed;
}

export async function proposeWorkspaceSharing(local: HubConnection, scope: WorkspacePairingScope, device: { deviceId: string; publicKey: string }, requestId: string) {
  if (!local.state.workspaceSharingAvailable || !local.identity.hubPublicKey || local.identity.hubPublicKey === scope.authorityKey) throw new Error("workspace_sharing_unavailable");
  const result = await local.networkCommand({ operation: "propose-workspace", networkId: scope.networkId, authorityKey: scope.authorityKey,
    sharing: { workspaceName: scope.networkName, deviceId: device.deviceId, deviceKey: device.publicKey, requestId } });
  const signed = result.proposal, proposal = signed?.proposal;
  if (!signed || proposal?.v !== 2 || proposal.host.publicKey !== local.identity.hubPublicKey || proposal.networkId !== scope.networkId
    || proposal.authorityKey !== scope.authorityKey || proposal.workspaceSharing.workspaceName !== scope.networkName || proposal.workspaceSharing.deviceId !== device.deviceId
    || proposal.workspaceSharing.deviceKey !== device.publicKey || proposal.workspaceSharing.requestId !== requestId) throw new Error("workspace_sharing_mismatch");
  return signed;
}

export async function finishWorkspaceSharing(local: HubConnection, coordinator: HubConnection, signed: SignedNetworkManifest, nonce?: string) {
  const host = signed.manifest.hosts.find(item => item.publicKey === local.identity.hubPublicKey && !item.revoked);
  const grant = host?.workspaceAdmission;
  if (!grant || grant.deviceId !== coordinator.identity.deviceId || grant.deviceKey !== coordinator.identity.publicKey || nonce && grant.nonce !== nonce) return false;
  const current = await local.refreshNetwork();
  if (current?.membership?.manifest.id === signed.manifest.id && current.membership.manifest.authorityKey === signed.manifest.authorityKey
    && current.host.workspaceAdmission?.nonce === grant.nonce && current.host.state === "active" && current.host.workspaceSharing === true) return true;
  if (host.state !== "pending") return false;
  const result = await local.networkCommand({ operation: "join-workspace", membership: signed, nonce: grant.nonce });
  return result.view.host.state === "active" && result.view.host.workspaceSharing === true;
}
