import { createHash, verify } from "node:crypto";
import { workspaceRouteProbeCandidates, signedWorkspaceRouteChallengeSchema, signedWorkspaceRouteSchema, WORKSPACE_ROUTE_CHALLENGE_PATH, WORKSPACE_ROUTE_PROOF_PATH, WORKSPACE_REJOIN_CAPABILITY, PRIVATE_NETWORK_RECOVERY_CAPABILITY, networkCanonical, networkCommandSchema, networkCommandResultSchema, networkGenesisText, networkManifestProof, networkMemberText, networkProposalProof, networkViewSchema, signedNetworkManifestSchema, signedNetworkProposalSchema, workspaceDissolutionProof, WORKSPACE_SHARING_CAPABILITY, WORKSPACE_SHARING_CONTROL_CAPABILITY, type NetworkCommand, type NetworkCommandResult, type NetworkView, type SignedNetworkManifest, type SignedNetworkProposal } from "../client-protocol/private-network.js";
import { HOST_ROUTES_CAPABILITY, HOST_ROUTES_PATH, HOST_LAN_SELECTION_CAPABILITY, HOST_LAN_SELECTION_PATH, managedLanSelectionSchema, hostRoutesViewSchema, type HostRoutesView } from "../client-protocol/host-routes.js";
import { hashSecret, parsePublicKey } from "../hub/auth.js";
import { HostCliError, LocalHostClient } from "./client.js";
import { WORKSPACE_INVITATIONS_CAPABILITY } from "../client-protocol/pairing-invites.js";
import { routeUrlSchema, type Route } from "../client-protocol/routes.js";

export type CliNetworkCommand = Exclude<NetworkCommand, { operation: "attest" }>;
const CLI_OPERATIONS = new Set(["create", "create-workspace", "routes", "propose", "propose-workspace", "admit", "join", "reinstate", "join-workspace", "set-workspace-sharing", "leave", "remove", "dissolve-workspace", "edit-workspace-route"]);

/** Signed public transfer documents are verified before being displayed or
 * used. No device or host private key belongs in an offer/proposal/receipt. */
export function verifyCliNetworkMembership(raw: unknown, expectedHostKey?: string, pin?: { id: string; authorityKey: string }): SignedNetworkManifest {
  const signed = signedNetworkManifestSchema.parse(raw), manifest = signed.manifest;
  const blocked = new Set(manifest.blockedKeys ?? []);
  const origins = new Map(manifest.devices.filter(device => device.memberId === `pm_${createHash("sha256").update(networkMemberText(device.host, device.id, device.originGeneration ?? 1)).digest("base64url")}`
    && device.originHost === device.host && device.attestedBy === device.host
    && (device.originGeneration ?? 1) === (device.generation ?? 1) && (device.attestedGeneration ?? 1) === (device.generation ?? 1))
    .map(device => [device.memberId, { host: device.host, generation: device.originGeneration ?? 1 }]));
  for (const host of manifest.hosts) parsePublicKey(host.publicKey);
  for (const device of manifest.devices) parsePublicKey(device.publicKey);
  if (networkCanonical(raw) !== networkCanonical(signed)
    || manifest.id !== `net_${hashSecret(networkGenesisText(manifest.authorityKey, manifest.genesisNonce))}`
    || pin && (manifest.id !== pin.id || manifest.authorityKey !== pin.authorityKey)
    || !verify(null, Buffer.from(networkManifestProof(manifest)), parsePublicKey(manifest.authorityKey), Buffer.from(signed.signature, "base64"))
    || manifest.devices.some(device => {
      if (device.revoked) return false;
      const origin = origins.get(device.memberId);
      return !origin || origin.host !== device.originHost || origin.generation !== (device.originGeneration ?? 1) || blocked.has(hashSecret(device.publicKey));
    })
    || expectedHostKey && !manifest.hosts.some(host => host.publicKey === expectedHostKey)) throw new HostCliError("network_membership_invalid");
  return signed;
}

export function verifyCliNetworkProposal(raw: unknown): SignedNetworkProposal {
  const signed = signedNetworkProposalSchema.parse(raw);
  if (networkCanonical(raw) !== networkCanonical(signed)
    || !verify(null, Buffer.from(networkProposalProof(signed.proposal)), parsePublicKey(signed.proposal.host.publicKey), Buffer.from(signed.signature, "base64"))) throw new HostCliError("network_proposal_invalid");
  return signed;
}

export class HostNetwork {
  constructor(readonly client: Pick<LocalHostClient, "publicKey" | "supports" | "request" | "deviceAction">,
    private readonly workspace?: { id: string; authorityKey: string }) {}
  private verifyView(raw: unknown): NetworkView {
    const view = networkViewSchema.parse(raw);
    if (view.host.publicKey !== this.client.publicKey) throw new HostCliError("network_host_mismatch");
    if (view.membership) verifyCliNetworkMembership(view.membership, this.client.publicKey, this.workspace);
    return view;
  }
  async view(): Promise<NetworkView> {
    const route = this.client.supports(PRIVATE_NETWORK_RECOVERY_CAPABILITY) ? "/api/network?capabilities=1" : "/api/network";
    return this.verifyView(await this.client.request(route));
  }
  /** Read-only: the same owner-scoped endpoint the App uses for self-route sync. */
  async localRoutes(): Promise<HostRoutesView> {
    if (!this.client.supports(HOST_ROUTES_CAPABILITY)) throw new HostCliError("host_routes_update_required");
    const view = hostRoutesViewSchema.parse(await this.client.request(HOST_ROUTES_PATH));
    if (view.hostPublicKey !== this.client.publicKey) throw new HostCliError("network_host_mismatch");
    return view;
  }
  /** Explicitly select an already-listening LAN without replacing shared Tailscale. */
  async selectLan(raw: unknown): Promise<HostRoutesView> {
    if (!this.client.supports(HOST_LAN_SELECTION_CAPABILITY)) throw new HostCliError("host_routes_update_required");
    const input = managedLanSelectionSchema.parse({ route: raw });
    const view = hostRoutesViewSchema.parse(await this.client.request(HOST_LAN_SELECTION_PATH, "POST", input));
    if (view.hostPublicKey !== this.client.publicKey) throw new HostCliError("network_host_mismatch");
    return view;
  }
  membershipCommand(view: NetworkView, operation: "remove" | "dissolve-workspace", hostKey?: string): CliNetworkCommand {
    const manifest = view.membership?.manifest;
    if (operation === "dissolve-workspace") {
      if (manifest?.v !== 3) throw new Error("没有可解散的工作室网络。");
      return { operation, networkId: manifest.id };
    }
    const target = manifest?.hosts.find(host => host.publicKey === hostKey && !host.revoked);
    if (!manifest || !target) throw new Error("没有找到此网络中的目标主机公钥。");
    return { operation, networkId: manifest.id, publicKey: target.publicKey, expectedState: target.state,
      ...(target.workspaceAdmission && this.client.supports(WORKSPACE_REJOIN_CAPABILITY) ? { expectedAdmissionNonce: target.workspaceAdmission.nonce } : {}) };
  }

  async proveWorkspaceRoute(url: string) {
    const { membership } = await this.view();
    if (membership?.manifest.v !== 3) throw new HostCliError("network_not_joined");
    return signedWorkspaceRouteSchema.parse(await this.client.request(WORKSPACE_ROUTE_PROOF_PATH, "POST", {
      networkId: membership.manifest.id, url: routeUrlSchema.parse(url),
    }));
  }

  async workspaceRouteCommand(hostKey: string, options: { address?: string; remove?: string; proof?: unknown },
    attest: (route: Route, key: string, challenge: unknown) => Promise<unknown>): Promise<CliNetworkCommand> {
    const view = await this.view(), manifest = view.membership?.manifest;
    if (manifest?.v !== 3 || manifest.authorityKey !== this.client.publicKey) throw new HostCliError("network_not_authority");
    const host = manifest.hosts.find(item => item.publicKey === hostKey && item.state === "active" && !item.revoked);
    if (!host) throw new HostCliError("network_host_missing", 404);
    const remove = options.remove === undefined ? undefined : routeUrlSchema.parse(options.remove);
    let add = options.proof === undefined ? undefined : signedWorkspaceRouteSchema.parse(options.proof);
    if (options.address !== undefined) {
      const url = routeUrlSchema.parse(options.address);
      const challenge = signedWorkspaceRouteChallengeSchema.parse(await this.client.request(WORKSPACE_ROUTE_CHALLENGE_PATH, "POST", {
        networkId: manifest.id, host: hostKey, url,
      }));
      add = await Promise.any(workspaceRouteProbeCandidates(host, url).map(async route =>
        signedWorkspaceRouteSchema.parse(await attest(route, hostKey, challenge))))
        .catch(() => { throw new HostCliError("workspace_route_unavailable"); });
      if (add.attestation.route.url !== url) throw new HostCliError("workspace_route_proof_invalid");
    }
    if (add && (add.attestation.host !== hostKey || add.attestation.networkId !== manifest.id)) throw new HostCliError("workspace_route_proof_invalid");
    if (!add && !remove) throw new HostCliError("workspace_route_edit_required");
    return { operation: "edit-workspace-route", networkId: manifest.id, host: hostKey, revision: manifest.revision,
      ...(add ? { add } : {}), ...(remove ? { remove } : {}) };
  }

  async command(raw: CliNetworkCommand): Promise<NetworkCommandResult> {
    if (!this.client.supports("private-network.v2")) throw new HostCliError("network_host_update_required");
    const command = networkCommandSchema.parse(raw);
    if (!CLI_OPERATIONS.has(command.operation)) throw new HostCliError("cli_network_host_controller_only");
    if (command.operation === "create-workspace" && !this.client.supports(WORKSPACE_INVITATIONS_CAPABILITY)) throw new HostCliError("network_host_update_required");
    if ((command.operation === "propose-workspace" || command.operation === "join-workspace" || command.operation === "create-workspace" && command.shareHost !== undefined)
      && !this.client.supports(WORKSPACE_SHARING_CAPABILITY)) throw new HostCliError("network_host_update_required");
    if (command.operation === "set-workspace-sharing" && !this.client.supports(WORKSPACE_SHARING_CONTROL_CAPABILITY)) throw new HostCliError("network_host_update_required");
    if (networkCanonical(raw) !== networkCanonical(command)) throw new HostCliError("network_command_invalid");
    if ((command.operation === "reinstate" || (command.operation === "propose" && command.recover)) && !this.client.supports(PRIVATE_NETWORK_RECOVERY_CAPABILITY)) {
      throw new HostCliError("network_recovery_upgrade_required");
    }
    if (command.operation === "admit") verifyCliNetworkProposal(command.proposal);
    if (command.operation === "join" || command.operation === "join-workspace") verifyCliNetworkMembership(command.membership, this.client.publicKey);
    const proof = await this.client.deviceAction({ operation: "network", target: hashSecret(networkCanonical(command)) });
    // Mutations are intentionally never retried automatically. The caller
    // retains the signed proposal and its original nonce across lost replies.
    const manageRoute = this.client.supports(PRIVATE_NETWORK_RECOVERY_CAPABILITY) ? "/api/network/manage?capabilities=1" : "/api/network/manage";
    const result = networkCommandResultSchema.parse(await this.client.request(manageRoute, "POST", { command, proof }));
    this.verifyView(result.view);
    if (command.operation === "dissolve-workspace") {
      const receipt = result.dissolution, value = receipt?.dissolution;
      if (!receipt || !value || value.authorityKey !== this.client.publicKey || value.networkId !== command.networkId
        || value.nonce !== proof.nonce || result.view.sync !== "standalone" || result.view.membership
        || !verify(null, Buffer.from(workspaceDissolutionProof(value)), parsePublicKey(this.client.publicKey), Buffer.from(receipt.signature, "base64")))
        throw new HostCliError("network_departure_unconfirmed");
    }
    if (command.operation === "create-workspace" && (result.membership?.manifest.v !== 3 || result.membership.manifest.authorityKey !== this.client.publicKey || result.membership.manifest.name !== command.name)) throw new HostCliError("network_membership_invalid");
    if (result.membership) verifyCliNetworkMembership(result.membership);
    if (result.proposal) {
      const proposal = verifyCliNetworkProposal(result.proposal).proposal;
      if (proposal.host.publicKey !== this.client.publicKey || (command.operation !== "propose" && command.operation !== "propose-workspace")
        || proposal.networkId !== command.networkId || proposal.authorityKey !== command.authorityKey
        || (command.operation === "propose" ? proposal.v !== 1 || proposal.seenManifestHash !== command.seenManifestHash
          : proposal.v !== 2 || networkCanonical(proposal.workspaceSharing) !== networkCanonical(command.sharing))) throw new HostCliError("network_proposal_mismatch");
    }
    if ((command.operation === "propose" || command.operation === "propose-workspace") && !result.proposal) throw new HostCliError("network_proposal_missing");
    if (command.operation === "admit") {
      if (!result.membership) throw new HostCliError("network_membership_missing");
      verifyCliNetworkMembership(result.membership, command.proposal.proposal.host.publicKey, { id: command.proposal.proposal.networkId, authorityKey: this.client.publicKey });
    }
    return result;
  }
}
