import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { z } from "zod";
import { isLocalDesktopControllerInTransaction } from "./local-controller.js";
import {
  PRIVATE_NETWORK_RECOVERY_CAPABILITY, manifestUsesGenerations, unreadyRecoveryHosts, hasValidManifestDeviceProvenance,
  networkCanonical, networkCommandSchema, networkPublishedEnrollmentSchema, networkManifestProof, networkManifestSchema, networkGenesisText, networkMemberText, networkBindingKey, networkDeviceRetiredByHosts,
  networkPeerProof, networkProposalProof, workspaceAdmissionProof, workspaceRouteChallengeProof, workspaceRouteProof, workspaceRouteChallengeInputSchema, signedWorkspaceRouteChallengeSchema, sharedRoutesSchema, signedNetworkManifestSchema, signedNetworkPeerRequestSchema,
  signedNetworkProposalSchema, type NetworkCommand, type NetworkCommandResult, type NetworkDevice, type NetworkEnrollment, type NetworkPublishedEnrollment, type NetworkHost, type NetworkHostCapabilities, type NetworkPeerCapability,
  type NetworkManifest, type NetworkPeerRequest, type NetworkView, type NetworkHostDescriptor, type SignedNetworkManifest, type SignedNetworkPeerRequest,
  type SignedNetworkProposal,
} from "../client-protocol/private-network.js";
import type { BotPassport, SignedBotPassport } from "../client-protocol/bot-messages.js";
import { deviceActionProofText, type DeviceActionProof } from "../client-protocol/device-actions.js";
import { sameWorkspacePairingScope, type WorkspaceAccess, type WorkspacePairingReview, type WorkspacePairingScope } from "../client-protocol/pairing-invites.js";
import { workspaceRoutesSchema, type Route } from "../client-protocol/routes.js";
import { isLoopbackOrUnspecified } from "../client-protocol/loopback-address.js";
import { hashSecret, HubAuth, parsePublicKey, type AuthSession } from "./auth.js";
import { HubError, type Device, type HubStore } from "./store.js";
import type { HostProfile } from "./host-profile.js";
import { syncImportedDeviceName } from "./network-device-name.js";

const STATE_KEY = "private-network:v1";
const REQUEST_MS = 5 * 60_000;
const memoSchema = z.object({ nonce: z.string(), digest: z.string(), expiresAt: z.number() }).strict();
const admissionKeySchema = z.object({ nonce: z.string(), publicKey: z.string(), signingKey: z.string() }).strict();
const stateSchema = z.object({
  v: z.literal(1), routes: sharedRoutesSchema, membership: signedNetworkManifestSchema.optional(), proposal: signedNetworkProposalSchema.optional(),
  accepted: z.object({ nonce: z.string(), networkId: z.string(), authorityKey: z.string(), controller: z.object({ id: z.string(), publicKey: z.string() }).strict().optional() }).strict().optional(),
  workspaceProposalKey: admissionKeySchema.optional(), workspaceAdmissionKey: admissionKeySchema.optional(),
  workspaceSharing: z.object({ networkId: z.string(), admissionNonce: z.string().optional(), enabled: z.boolean(), revision: z.number().int().positive().safe() }).strict().optional(),
  workspaceRevocation: z.object({ revision: z.number().int().positive().safe(), pending: z.array(z.string()).max(32) }).strict().optional(),
  imported: z.record(z.string(), z.object({ publicKey: z.string(), memberId: z.string(), networkId: z.string() }).strict()),
  revokedMembers: z.array(z.string()), revokedHosts: z.array(z.string()), retiredNetworks: z.array(z.string()), retiredAccessNetworks: z.array(z.string()).default([]), upgradedHosts: z.array(z.string()).default([]), generationAwareHosts: z.array(z.string()).default([]),
  admissions: z.array(memoSchema), peers: z.array(memoSchema), proofs: z.array(memoSchema), lastSyncedAt: z.number(), waiting: z.boolean(),
  lastSyncError: z.object({ code: z.string(), status: z.number().int(), at: z.number(), nonce: z.string().optional() }).strict().optional(),
  intents: z.record(z.string(), z.object({ networkId: z.string(), authorityKey: z.string(), deviceId: z.string(), devicePublicKey: z.string(), memberId: z.string(), commandHash: z.string(), expiresAt: z.number() }).strict()),
}).strict();
type NetworkState = z.infer<typeof stateSchema>;
export type NetworkExchange = (host: NetworkHost, request: SignedNetworkPeerRequest) => Promise<SignedNetworkManifest>;
export type PrivateNetworkOptions = { exchange?: NetworkExchange; now?: () => number; workspaceRoutes?: (shared: readonly Route[]) => Route[]; sharingChanged?: (affected: ReadonlySet<string>) => void };
export const hostGeneration = (host: { generation?: number }) => host.generation ?? 1;
export const deviceGeneration = (device: { generation?: number }) => device.generation ?? 1;
export const deviceOriginGeneration = (device: { originGeneration?: number }) => device.originGeneration ?? 1;
export const deviceAttestedGeneration = (device: { attestedGeneration?: number }) => device.attestedGeneration ?? 1;
export const revokedHostKey = (network: string, host: string, generation = 1) => generation > 1 ? `${network}:${host}:${generation}` : `${network}:${host}`;
function maxRevokedHostGeneration(revokedHosts: readonly string[], network: string, host: string): number {
  const base = `${network}:${host}`, prefix = `${base}:`;
  let max = 0;
  for (const entry of revokedHosts) {
    if (entry === base) max = Math.max(max, 1);
    else if (entry.startsWith(prefix)) {
      const gen = Number(entry.slice(prefix.length));
      if (Number.isSafeInteger(gen) && gen >= 2) max = Math.max(max, gen);
    }
  }
  return max;
}
export const networkMemberId = (host: string, deviceId: string, generation = 1): string => `pm_${createHash("sha256").update(networkMemberText(host, deviceId, generation)).digest("base64url")}`;
export const networkId = (authority: string, nonce: string): string => `net_${hashSecret(networkGenesisText(authority, nonce))}`;
const same = (a: unknown, b: unknown) => networkCanonical(a) === networkCanonical(b);
const admissionSlot = (host: NetworkHost) => host.workspaceAdmission ? networkBindingKey(host.publicKey, host.workspaceAdmission.nonce) : undefined;
const deviceBoundToHost = (device: NetworkDevice, host: NetworkHost) => device.workspaceHost === host.publicKey
  || !!device.workspaceInvite && device.id === host.workspaceAdmission?.deviceId && device.publicKey === host.workspaceAdmission.deviceKey;
const retiredAccess = (manifest: NetworkManifest, host: NetworkHost) => host.workspaceAdmission ? `${manifest.id}:${host.workspaceAdmission.nonce}` : manifest.id;
const ownsAdmission = (state: NetworkState, host: NetworkHost) => !host.workspaceAdmission?.admissionKey
  || state.workspaceAdmissionKey?.nonce === host.workspaceAdmission.nonce && state.workspaceAdmissionKey.publicKey === host.workspaceAdmission.admissionKey;
const signAdmission = (key: z.infer<typeof admissionKeySchema>, proof: string) =>
  sign(null, Buffer.from(proof), createPrivateKey({ key: Buffer.from(key.signingKey, "base64"), type: "pkcs8", format: "der" })).toString("base64");
const verifyAdmission = (publicKey: string, proof: string, signature: string) =>
  verify(null, Buffer.from(proof), parsePublicKey(publicKey), Buffer.from(signature, "base64"));
const peerAdmissionText = ({ admissionProof, ...request }: NetworkPeerRequest, nonce: string) => workspaceAdmissionProof("peer", { nonce, request });

/** A signed member's original enrollment owns its name. A relay binding, host
 * label, platform, or a matching human-readable name is never identity proof. */
function originNames(manifest: NetworkManifest): Map<string, NetworkDevice> {
  const activeHosts = new Set(manifest.hosts.filter(h => h.state === "active" && !h.revoked).map(h => h.publicKey));
  const revoked = new Set(manifest.revokedMembers), blocked = new Set(manifest.blockedBindings.map(b => networkBindingKey(b.host, b.id)));
  const blockedKeys = new Set(manifest.blockedKeys ?? []);
  return new Map(manifest.devices.filter(d => !d.revoked && !revoked.has(d.memberId) && activeHosts.has(d.host)
    && !blocked.has(networkBindingKey(d.host, d.id)) && !blockedKeys.has(hashSecret(d.publicKey))
    && d.originHost === d.host && d.attestedBy === d.host
    && deviceOriginGeneration(d) === deviceGeneration(d) && deviceAttestedGeneration(d) === deviceGeneration(d)
    && d.memberId === networkMemberId(d.host, d.id, deviceOriginGeneration(d))).map(d => [d.memberId, d]));
}

/** Pure two-phase union: additions survive restores, revocations never reverse,
 * and a conflicting binding slot becomes permanently blocked. */
export function mergeNetworkManifests(a: NetworkManifest, b: NetworkManifest): NetworkManifest {
  if (a.id !== b.id || a.authorityKey !== b.authorityKey || a.genesisNonce !== b.genesisNonce) throw new HubError("network_identity_mismatch", 403);
  const pick = <T>(x: T, y: T): T => structuredClone(networkCanonical(x) < networkCanonical(y) ? x : y);
  const merged = structuredClone(a); merged.v = a.v > b.v ? a.v : b.v; merged.revision = Math.max(a.revision, b.revision); merged.name = a.name < b.name ? a.name : b.name;
  const retired = new Map<string, NonNullable<NetworkManifest["retiredAdmissions"]>[number]>();
  for (const entry of [...a.retiredAdmissions ?? [], ...b.retiredAdmissions ?? []]) {
    const slot = networkBindingKey(entry.host, entry.nonce), previous = retired.get(slot);
    if (!previous || entry.revision < previous.revision) retired.set(slot, entry);
  }
  if (retired.size) merged.retiredAdmissions = [...retired.values()].sort((x, y) => networkBindingKey(x.host, x.nonce).localeCompare(networkBindingKey(y.host, y.nonce)));
  const hosts = new Map(a.hosts.map(host => [host.publicKey, structuredClone(host)]));
  for (const host of b.hosts) {
    const old = hosts.get(host.publicKey);
    if (!old) { hosts.set(host.publicKey, structuredClone(host)); continue; }
    const oldGen = hostGeneration(old), nextGen = hostGeneration(host);
    if (oldGen !== nextGen) { hosts.set(host.publicKey, structuredClone(nextGen > oldGen ? host : old)); continue; }
    const oldSlot = admissionSlot(old), nextSlot = admissionSlot(host);
    if (oldSlot !== nextSlot && oldSlot && nextSlot && (retired.has(oldSlot) || retired.has(nextSlot))) {
      const selected = retired.has(oldSlot) && retired.has(nextSlot)
        ? (retired.get(oldSlot)!.revision === retired.get(nextSlot)!.revision ? pick(old, host) : retired.get(oldSlot)!.revision > retired.get(nextSlot)!.revision ? old : host)
        : retired.has(oldSlot) ? host : old;
      hosts.set(host.publicKey, { ...structuredClone(selected), revoked: selected.revoked || retired.has(admissionSlot(selected)!) });
      continue;
    }
    if (oldSlot && nextSlot && oldSlot !== nextSlot && old.state === "active" && host.state === "active")
      throw new HubError("network_revocation_rollback", 409);
    const routeDescriptor = (entry: NetworkHost) => ({ name: entry.name, routes: entry.routes, ...(entry.workspaceRoutes ? { workspaceRoutes: entry.workspaceRoutes } : {}), ...(entry.edgeRoutes ? { edgeRoutes: entry.edgeRoutes } : {}) });
    const descriptor = pick(routeDescriptor(old), routeDescriptor(host));
    const revoked = old.revoked || host.revoked;
    const reinstated = revoked ? Math.max(old.reinstated ?? 0, host.reinstated ?? 0) : 0;
    const base = { publicKey: host.publicKey, ...descriptor, ...(oldGen > 1 ? { generation: oldGen } : {}), ...(revoked && reinstated === oldGen + 1 ? { reinstated } : {}), ...(old.protocol === 2 || host.protocol === 2 ? { protocol: 2 as const } : {}), revoked: old.revoked || host.revoked };
    if (old.state === "active" || host.state === "active") {
      const active = old.state !== "active" ? host : host.state !== "active" ? old
        : a.revision !== b.revision ? (a.revision > b.revision ? old : host) : pick(old, host);
      const oldSharing = old.workspaceSharingRevision ?? 0, incomingSharing = host.workspaceSharingRevision ?? 0;
      const sameAdmission = old.workspaceAdmission?.nonce === host.workspaceAdmission?.nonce;
      const forkPaused = sameAdmission && oldSharing === incomingSharing && (a.revision === b.revision || oldSharing > 0)
        && old.state === "active" && host.state === "active" && (old.workspaceSharing === false || host.workspaceSharing === false);
      const sharingHost = sameAdmission && oldSharing !== incomingSharing
        ? oldSharing > incomingSharing ? old : host : active;
      const oldEdits = old.workspaceRouteEdits, newEdits = host.workspaceRouteEdits;
      const routeEdits = !sameAdmission ? active.workspaceRouteEdits
        : !oldEdits ? newEdits : !newEdits ? oldEdits
          : oldEdits.revision === newEdits.revision ? pick(oldEdits, newEdits) : oldEdits.revision > newEdits.revision ? oldEdits : newEdits;
      hosts.set(host.publicKey, { ...base, state: "active", ...(merged.v === 3 ? { workspaceSharing: forkPaused ? false : sharingHost.workspaceSharing,
        workspaceSharingRevision: sharingHost.workspaceSharingRevision, workspaceAdmission: active.workspaceAdmission, workspaceRouteEdits: routeEdits } : {}) });
    }
    else if (old.proposalNonce === host.proposalNonce) hosts.set(host.publicKey, { ...base, state: "pending", proposalNonce: host.proposalNonce!, expiresAt: Math.min(old.expiresAt!, host.expiresAt!) });
    else { const pending = (old.expiresAt! > host.expiresAt! || old.expiresAt === host.expiresAt && old.proposalNonce! > host.proposalNonce!) ? old : host; hosts.set(host.publicKey, { ...base, state: "pending", proposalNonce: pending.proposalNonce!, expiresAt: pending.expiresAt! }); }
  }
  const pending = new Map<string, { host: string; nonce: string; expiresAt: number; generation?: number }>();
  const cancelled = new Map([...a.cancelledProposals ?? [], ...b.cancelledProposals ?? []].map(proposal => [networkBindingKey(proposal.host, proposal.nonce), proposal]));
  for (const manifest of [a, b]) {
    const history = [...manifest.pendingProposals ?? []];
    // Existing signed snapshots without the new fields remain verifiable.
    // Their current pending descriptor is the initial history entry.
    for (const host of manifest.hosts) if (host.state === "pending" && !history.some(p => p.host === host.publicKey && p.nonce === host.proposalNonce)) history.push({ host: host.publicKey, nonce: host.proposalNonce!, expiresAt: host.expiresAt!, ...(hostGeneration(host) > 1 ? { generation: hostGeneration(host) } : {}) });
    for (const proposal of history) {
      const slot = networkBindingKey(proposal.host, proposal.nonce), old = pending.get(slot);
      const oldGen = old ? (old.generation ?? 1) : undefined, nextGen = proposal.generation ?? 1;
      if (old && (old.expiresAt !== proposal.expiresAt || oldGen !== nextGen) || proposal.expiresAt === 1) cancelled.set(slot, { host: proposal.host, nonce: proposal.nonce });
      const chosenGen = Math.max(oldGen ?? 1, nextGen);
      pending.set(slot, { host: proposal.host, nonce: proposal.nonce, expiresAt: Math.max(old?.expiresAt ?? 0, proposal.expiresAt), ...(chosenGen > 1 ? { generation: chosenGen } : {}) });
    }
  }
  for (const host of hosts.values()) if (host.state === "pending" && (a.v < 3 || !host.revoked)) {
    const gen = hostGeneration(host);
    const all = [...pending.values()].filter(proposal => proposal.host === host.publicKey && (proposal.generation ?? 1) === gen && !retired.has(networkBindingKey(proposal.host, proposal.nonce))).sort((x, y) => y.expiresAt - x.expiresAt || (x.nonce < y.nonce ? 1 : -1));
    const usable = all.find(proposal => !cancelled.has(networkBindingKey(proposal.host, proposal.nonce))), selected = usable ?? all[0]!;
    host.proposalNonce = selected.nonce; host.expiresAt = usable ? selected.expiresAt : 1;
    if (merged.v === 3) {
      const grants = [a, b].flatMap(manifest => manifest.hosts.filter(item => item.publicKey === host.publicKey && item.workspaceAdmission?.nonce === selected.nonce));
      host.workspaceSharing = false;
      if (grants.length) host.workspaceAdmission = grants.length === 2 ? pick(grants[0]!.workspaceAdmission, grants[1]!.workspaceAdmission) : grants[0]!.workspaceAdmission;
      else delete host.workspaceAdmission;
    }
  }
  merged.pendingProposals = [...pending.values()].sort((x, y) => networkBindingKey(x.host, x.nonce).localeCompare(networkBindingKey(y.host, y.nonce)));
  merged.cancelledProposals = [...cancelled.values()].sort((x, y) => networkBindingKey(x.host, x.nonce).localeCompare(networkBindingKey(y.host, y.nonce)));
  const blocked = new Map([...a.blockedBindings, ...b.blockedBindings].map(binding => [networkBindingKey(binding.host, binding.id), binding]));
  const conflictMembers = new Set<string>(), blockedKeys = new Set([...(a.blockedKeys ?? []), ...(b.blockedKeys ?? [])]);
  const devices = new Map(a.devices.map(device => [networkBindingKey(device.host, device.id), structuredClone(device)]));
  for (const device of b.devices) {
    const slot = networkBindingKey(device.host, device.id), old = devices.get(slot);
    if (!old) { devices.set(slot, structuredClone(device)); continue; }
    const oldGen = deviceGeneration(old), nextGen = deviceGeneration(device);
    const conflict = old.publicKey !== device.publicKey || old.originHost !== device.originHost || old.attestedBy !== device.attestedBy
      || (oldGen === nextGen
        ? (old.memberId !== device.memberId || deviceOriginGeneration(old) !== deviceOriginGeneration(device) || deviceAttestedGeneration(old) !== deviceAttestedGeneration(device))
        : (old.originHost !== old.host || old.attestedBy !== old.host || deviceOriginGeneration(old) !== oldGen || deviceAttestedGeneration(old) !== oldGen || deviceOriginGeneration(device) !== nextGen || deviceAttestedGeneration(device) !== nextGen)) || !!old.workspaceHost && !!device.workspaceHost && old.workspaceHost !== device.workspaceHost;
    if (conflict) { blocked.set(slot, { host: device.host, id: device.id }); conflictMembers.add(old.memberId); conflictMembers.add(device.memberId); blockedKeys.add(hashSecret(old.publicKey)); blockedKeys.add(hashSecret(device.publicKey)); }
    if (oldGen !== nextGen && !conflict) {
      devices.set(slot, structuredClone(nextGen > oldGen ? device : old));
    } else {
      const preferred = pick({ ...old, scope: undefined, revoked: false }, { ...device, scope: undefined, revoked: false });
      devices.set(slot, { ...preferred, ...(!conflict && (old.workspaceInvite || device.workspaceInvite) ? { workspaceInvite: true as const, workspaceHost: old.workspaceHost ?? device.workspaceHost } : {}), revoked: old.revoked || device.revoked || conflict });
    }
  }
  const scopes = new Map<string, Set<"host" | "network">>();
  for (const device of [...a.devices, ...b.devices]) if (device.scope) {
    const values = scopes.get(device.memberId) ?? new Set(); values.add(device.scope); scopes.set(device.memberId, values);
  }
  for (const device of devices.values()) {
    const values = scopes.get(device.memberId);
    if (values?.size) device.scope = values.has("host") ? "host" : "network";
    if (device.scope !== "network") { delete device.workspaceInvite; delete device.workspaceHost; }
    if (values?.size === 2) conflictMembers.add(device.memberId);
  }
  const keys = new Map<string, NetworkDevice[]>();
  for (const device of devices.values()) { const list = keys.get(device.publicKey) ?? []; list.push(device); keys.set(device.publicKey, list); }
  for (const [key, bindings] of keys) if (hosts.has(key) || bindings.length > 1 || blockedKeys.has(hashSecret(key))) for (const binding of bindings) { blockedKeys.add(hashSecret(key)); binding.revoked = true; blocked.set(networkBindingKey(binding.host, binding.id), { host: binding.host, id: binding.id }); }
  merged.blockedKeys = [...blockedKeys].sort();
  merged.hosts = [...hosts.values()].sort((x, y) => x.publicKey.localeCompare(y.publicKey));
  merged.devices = [...devices.values()].sort((x, y) => networkBindingKey(x.host, x.id).localeCompare(networkBindingKey(y.host, y.id)));
  merged.revokedMembers = [...new Set([...a.revokedMembers, ...b.revokedMembers, ...conflictMembers])].sort();
  merged.blockedBindings = [...blocked.values()].sort((x, y) => networkBindingKey(x.host, x.id).localeCompare(networkBindingKey(y.host, y.id)));
  const hostGens = new Map(merged.hosts.map(host => [host.publicKey, hostGeneration(host)]));
  const removed = new Set(merged.hosts.filter(host => host.revoked).map(host => host.publicKey));
  for (const binding of merged.devices) {
    if (binding.scope !== "network" && (removed.has(binding.originHost) || deviceOriginGeneration(binding) < (hostGens.get(binding.originHost) ?? 1))) merged.revokedMembers.push(binding.memberId);
  }
  merged.revokedMembers = [...new Set(merged.revokedMembers)].sort();
  const revokedMembers = new Set(merged.revokedMembers);
  for (const binding of merged.devices) {
    if (networkDeviceRetiredByHosts(binding, removed)
      || deviceGeneration(binding) < (hostGens.get(binding.host) ?? 1)
      || (binding.scope !== "network" && (deviceOriginGeneration(binding) < (hostGens.get(binding.originHost) ?? 1) || deviceAttestedGeneration(binding) < (hostGens.get(binding.attestedBy) ?? 1)))
      || revokedMembers.has(binding.memberId) || blocked.has(networkBindingKey(binding.host, binding.id))) binding.revoked = true;
  }
  return networkManifestSchema.parse(merged);
}

/** A signed directory is shared, while each Hub continues to own its runtime,
 * database and private key. Only the creating Hub signs directory revisions. */
export class PrivateNetwork {
  private static readonly LEGACY_AUTHORITY_TTL_MS = 60_000;
  private readonly now: () => number;
  private closed = false;
  private ticking?: Promise<void>;
  private commandTail: Promise<unknown> = Promise.resolve();
  private commandsPending = 0;
  private pendingExchanges = 0;
  private readonly legacyAuthorities = new Map<string, number>();
  constructor(private readonly store: HubStore, private readonly auth: HubAuth, private readonly profile: HostProfile, private readonly options: PrivateNetworkOptions = {}) {
    this.now = options.now ?? Date.now;
  }
  private authorityScope(manifest: NetworkManifest): string { return `${manifest.id}:${manifest.authorityKey}`; }
  private isLegacyAuthority(manifest: NetworkManifest): boolean {
    const until = this.legacyAuthorities.get(this.authorityScope(manifest));
    if (until === undefined) return false;
    if (until <= this.now()) { this.legacyAuthorities.delete(this.authorityScope(manifest)); return false; }
    return true;
  }
  private rememberLegacyAuthority(manifest: NetworkManifest): void {
    const scope = this.authorityScope(manifest);
    if (!this.legacyAuthorities.has(scope) && this.legacyAuthorities.size >= 64) {
      const oldest = this.legacyAuthorities.keys().next().value;
      if (oldest !== undefined) this.legacyAuthorities.delete(oldest);
    }
    this.legacyAuthorities.set(scope, this.now() + PrivateNetwork.LEGACY_AUTHORITY_TTL_MS);
  }
  private isLegacyPeerRequestRejection(error: unknown): boolean {
    return error instanceof z.ZodError || (error instanceof HubError && error.code === "network_peer_rejected" && error.status === 400);
  }
  private workspaceSessionSnapshot?: { value: string; state: NetworkState };
  private checkOpen() { if (this.closed) throw new HubError("network_closed", 503); }
  private storedState() {
    return this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [STATE_KEY]);
  }
  private async load(): Promise<NetworkState> {
    const row = await this.storedState();
    return row ? stateSchema.parse(JSON.parse(row.value)) : { v: 1, routes: [], imported: {}, revokedMembers: [], revokedHosts: [], retiredNetworks: [], retiredAccessNetworks: [], upgradedHosts: [], generationAwareHosts: [], admissions: [], peers: [], proofs: [], intents: {}, lastSyncedAt: 0, waiting: false };
  }
  private async save(state: NetworkState) {
    this.checkOpen();
    await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [STATE_KEY, JSON.stringify(stateSchema.parse(state))]);
  }
  private descriptor(state: NetworkState, name: string): NetworkHostDescriptor {
    const own = state.membership?.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
    const generation = own && !own.revoked ? hostGeneration(own) : 1;
    return { publicKey: this.auth.publicKey, name, routes: state.routes, protocol: 2, ...(generation > 1 ? { generation } : {}) };
  }
  private workspaceRoutes(state: NetworkState): Route[] { return this.options.workspaceRoutes?.(state.routes) ?? state.routes; }
  private host(state: NetworkState, name: string): NetworkHost { return { ...this.descriptor(state, name), state: "active", revoked: false }; }
  private hostCapabilities(state: NetworkState): NetworkHostCapabilities {
    const capabilities: NetworkHostCapabilities = { [this.auth.publicKey]: [PRIVATE_NETWORK_RECOVERY_CAPABILITY] };
    const manifest = state.membership?.manifest;
    if (manifest && manifest.authorityKey === this.auth.publicKey) {
      const confirmed = new Set(state.generationAwareHosts);
      for (const host of manifest.hosts) {
        if (!host.revoked && host.state === "active" && host.publicKey !== this.auth.publicKey && confirmed.has(`${manifest.id}:${host.publicKey}`)) {
          capabilities[host.publicKey] = [PRIVATE_NETWORK_RECOVERY_CAPABILITY];
        }
      }
    }
    return capabilities;
  }
  private sharingIntent(state: NetworkState, own?: NetworkHost) {
    const intent = state.workspaceSharing;
    return own?.state === "active" && !own.revoked && intent && intent.networkId === state.membership?.manifest.id
      && intent.admissionNonce === own.workspaceAdmission?.nonce ? intent : undefined;
  }
  private pendingSharing(state: NetworkState, own?: NetworkHost) {
    const intent = this.sharingIntent(state, own);
    return intent && (own?.workspaceSharingRevision !== intent.revision || own.workspaceSharing !== intent.enabled) ? intent : undefined;
  }
  private asView(state: NetworkState, name: string, includeCapabilities = false, includeSyncError = false): NetworkView {
    const syncError = (own?: NetworkHost, removed = false) => !state.membership || removed ? undefined
      : state.lastSyncError?.code ?? (own?.state === "pending" && (own.expiresAt ?? 0) <= this.now() ? "network_request_expired" : undefined);
    const own = state.membership?.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
    const removed = !!own && (own.revoked || !ownsAdmission(state, own));
    const pending = removed ? undefined : this.pendingSharing(state, own);
    const revocationPending = state.workspaceRevocation?.pending.filter(key =>
      state.membership?.manifest.hosts.some(host => host.publicKey === key && host.state === "active" && !host.revoked));
    return { host: own ? { ...own, name, routes: state.routes, ...(removed ? { revoked: true } : {}), ...(pending ? { workspaceSharing: false } : {}) } : this.host(state, name), ...(state.membership ? { membership: state.membership } : {}),
      ...(pending ? { workspaceSharingPending: pending.enabled ? "resume" : "pause" } : {}),
      ...(revocationPending?.length ? { workspaceRevocationPending: revocationPending } : {}),
      sync: !state.membership ? "standalone" : removed ? "removed" : state.waiting || pending || own?.state === "pending" ? "waiting" : "current", lastSyncedAt: state.lastSyncedAt,
      ...(includeSyncError && syncError(own, removed) ? { syncError: syncError(own, removed) } : {}),
      ...(includeCapabilities ? { hostCapabilities: this.hostCapabilities(state) } : {}) };
  }
  currentWorkspaceId(): Promise<string | undefined> {
    return this.store.db.serial(async () => {
      this.checkOpen();
      const manifest = (await this.load()).membership?.manifest;
      return manifest?.v === 3 && manifest.authorityKey === this.auth.publicKey ? manifest.id : undefined;
    });
  }
  async view(validate?: () => Promise<unknown>, options: { includeCapabilities?: boolean; includePendingHostApproval?: boolean; includeSyncError?: boolean } = {}): Promise<NetworkView> {
    this.checkOpen();
    const { name } = await this.profile.read();
    return this.store.db.serial(async () => {
      this.checkOpen(); await validate?.();
      const state = await this.load(), view = this.asView(state, name, options.includeCapabilities, options.includeSyncError);
      const manifest = state.membership?.manifest;
      if (options.includePendingHostApproval && manifest?.authorityKey === this.auth.publicKey && await this.hasPendingHostApproval(manifest)) {
        view.workspacePendingHostApproval = true;
      }
      return view;
    });
  }
  /** An unshared workspace Host can authenticate a valid workspace device for
   * coordination alone. Pending or removed membership never exposes resources. */
  async workspaceSessionInTransaction(actor: Pick<Device, "id" | "public_key">): Promise<{ scope: "full"; epoch: string } | { scope: "control" | "none"; epoch?: undefined }> {
    // Read SQLite for every authorization. Reuse the decoded state only for
    // identical bytes so other processes and rolled-back writes stay observable.
    const row = await this.storedState();
    if (!row) { this.workspaceSessionSnapshot = undefined; return { scope: "full", epoch: "unscoped" }; }
    if (this.workspaceSessionSnapshot?.value !== row.value) this.workspaceSessionSnapshot = { value: row.value, state: stateSchema.parse(JSON.parse(row.value)) };
    const state = this.workspaceSessionSnapshot.state, manifest = state.membership?.manifest;
    if (!manifest || manifest.v < 3) return { scope: "full", epoch: "unscoped" };
    const own = manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
    if (await isLocalDesktopControllerInTransaction(this.store.db, actor)) return { scope: "full", epoch: "unscoped" };
    if (own?.state !== "active" || own.revoked || !ownsAdmission(state, own)) return { scope: "none" };
    if (own.workspaceSharing !== false && !this.pendingSharing(state, own)) return { scope: "full", epoch: `${manifest.id}:${own.workspaceAdmission?.nonce ?? ""}:${own.workspaceSharingRevision ?? 0}` };
    const workspaceOwner = own.publicKey === manifest.authorityKey && manifest.devices.some(binding => binding.host === own.publicKey && binding.workspaceInvite
      && binding.id === actor.id && binding.publicKey === actor.public_key && !binding.revoked && !state.revokedMembers.includes(binding.memberId));
    return { scope: workspaceOwner ? "control" : "none" };
  }
  private async fenceWorkspacePush(): Promise<ReadonlySet<string>> {
    const controllers = await this.auth.localDesktopControllersInTransaction();
    const devices = await this.store.db.all<Pick<Device, "id" | "public_key">>("SELECT id,public_key FROM devices WHERE revoked=0");
    const affected = new Set(devices.filter(device => controllers.get(device.id) !== device.public_key).map(device => device.id));
    if (affected.size) await this.store.db.run("UPDATE push_outbox SET status='cancelled' WHERE status='pending' AND device_id IN (SELECT value FROM json_each(?))", [JSON.stringify([...affected])]);
    return affected;
  }
  /** The existing DB guard serializes grant checks with workspace and device changes. */
  async workspaceAccessInTransaction(actor: { deviceId: string; publicKey: string }): Promise<WorkspaceAccess> {
    this.checkOpen();
    const state = await this.load(), manifest = state.membership?.manifest;
    if (!manifest) {
      const local = await this.auth.localDesktopControllersInTransaction();
      return { canCreate: local.get(actor.deviceId) === actor.publicKey, canInvite: false };
    }
    if (manifest.v < 3 || manifest.authorityKey !== this.auth.publicKey || state.retiredNetworks.includes(manifest.id)) return { canCreate: false, canInvite: false };
    const workspace = { networkId: manifest.id, networkName: manifest.name, authorityKey: manifest.authorityKey };
    const removed = manifest.hosts.filter(host => host.revoked);
    const enrolled = manifest.devices.some(device => device.id === actor.deviceId && device.publicKey === actor.publicKey
      && device.workspaceInvite && !device.revoked
      && !manifest.revokedMembers.includes(device.memberId) && !state.revokedMembers.includes(device.memberId)
      && !removed.some(host => deviceBoundToHost(device, host)));
    const canInvite = enrolled || await isLocalDesktopControllerInTransaction(this.store.db, {
      id: actor.deviceId, public_key: actor.publicKey,
    });
    return { workspace, canCreate: false, canInvite };
  }
  /** Authorize one address for probing from another device. The coordinator
   * never dials the supplied URL or forwards any device credentials. */
  async workspaceRouteChallenge(session: AuthSession, raw: unknown, validate: () => Promise<void>) {
    const input = workspaceRouteChallengeInputSchema.parse(raw);
    return this.store.db.serial(async () => {
      await validate();
      const manifest = this.authority(await this.load());
      const actor = await this.auth.validateSessionInTransaction(session);
      if (manifest.id !== input.networkId || !(await this.workspaceAccessInTransaction({ deviceId: actor.id, publicKey: actor.public_key })).canInvite)
        throw new HubError("workspace_invitation_authority_required", 403);
      const host = manifest.hosts.find(item => item.publicKey === input.host && item.state === "active" && !item.revoked);
      const url = new URL(input.url);
      if (!host || url.protocol !== "https:" || isLoopbackOrUnspecified(url.hostname)) throw new HubError("workspace_route_unavailable", 409);
      const challenge = { ...input, expiresAt: this.now() + 2 * 60_000,
        ...(host.workspaceAdmission ? { admissionNonce: host.workspaceAdmission.nonce } : {}) };
      return { challenge, signature: this.auth.signWorkspaceRouteChallenge(challenge) };
    });
  }
  /** Return a proof only at the challenged HTTPS origin, for this admission. */
  async attestWorkspaceRoute(raw: unknown, route: Route) {
    const { challenge, signature } = signedWorkspaceRouteChallengeSchema.parse(raw);
    return this.store.db.serial(async () => {
      const manifest = this.active(await this.load());
      const own = manifest.hosts.find(host => host.publicKey === this.auth.publicKey)!;
      if (manifest.v !== 3 || challenge.networkId !== manifest.id || challenge.host !== own.publicKey
        || challenge.admissionNonce !== own.workspaceAdmission?.nonce || challenge.url !== route.url
        || challenge.expiresAt <= this.now() || challenge.expiresAt > this.now() + REQUEST_MS
        || !verifyAdmission(manifest.authorityKey, workspaceRouteChallengeProof(challenge), signature))
        throw new HubError("workspace_route_proof_invalid", 403);
      const attestation = { networkId: manifest.id, host: own.publicKey,
        route, expiresAt: challenge.expiresAt,
        ...(challenge.admissionNonce ? { admissionNonce: challenge.admissionNonce } : {}) };
      return { attestation, signature: this.auth.signWorkspaceRoute(attestation) };
    });
  }
  async workspaceRevisionInTransaction(): Promise<number> { return this.authority(await this.load()).revision; }
  async localInviteEpochInTransaction(): Promise<string | undefined> {
    const generations = (await this.load()).retiredAccessNetworks.filter(entry => entry.includes(":"));
    return generations.length ? hashSecret(networkCanonical(generations)) : undefined;
  }
  async verifyWorkspaceSharingInTransaction(workspace: WorkspacePairingScope, device: { deviceId: string; publicKey: string }, requestId: string, signed: SignedNetworkProposal, inviteRevision?: number, existingDevice = false): Promise<void> {
    const state = await this.load(), manifest = this.authority(state), proposal = signed.proposal;
    if (manifest.v !== 3 || proposal.v !== 2 || proposal.host.protocol !== 2 || proposal.host.publicKey === this.auth.publicKey
      || proposal.networkId !== manifest.id || proposal.authorityKey !== manifest.authorityKey || proposal.workspaceSharing.workspaceName !== manifest.name
      || !sameWorkspacePairingScope(workspace, { networkId: manifest.id, networkName: manifest.name, authorityKey: manifest.authorityKey })
      || proposal.workspaceSharing.deviceId !== device.deviceId || proposal.workspaceSharing.deviceKey !== device.publicKey || proposal.workspaceSharing.requestId !== requestId)
      throw new HubError("workspace_sharing_mismatch", 403);
    if (existingDevice) this.requireWorkspaceDeviceBinding(manifest, device, true, proposal.host.publicKey);
    this.validDeadline(proposal.expiresAt);
    if (!verify(null, Buffer.from(networkProposalProof(proposal)), parsePublicKey(proposal.host.publicKey), Buffer.from(signed.signature, "base64")))
      throw new HubError("network_signature_invalid", 403);
    if (!proposal.host.routes.length) throw new HubError("workspace_sharing_route_required", 409);
    const existing = manifest.hosts.find(host => host.publicKey === proposal.host.publicKey);
    const retired = manifest.retiredAdmissions?.filter(item => item.host === proposal.host.publicKey) ?? [];
    const removedRevision = Math.max(0, ...retired.map(item => item.revision));
    if (retired.some(item => item.nonce === proposal.nonce)) throw new HubError("network_host_removed", 403);
    if (existing?.revoked && !existing.workspaceAdmission || !existing && state.revokedHosts.includes(`${manifest.id}:${proposal.host.publicKey}`)) throw new HubError("network_host_removed", 403);
    if ((existing?.revoked || removedRevision > 0) && (!proposal.admissionKey || inviteRevision === undefined || inviteRevision < (removedRevision || manifest.revision)))
      throw new HubError("workspace_rejoin_invitation_required", 403);
    if (proposal.admissionKey) parsePublicKey(proposal.admissionKey);
    if (existing && !existing.revoked && (existing.state === "active" || existing.expiresAt! > this.now())) throw new HubError("network_already_joined", 409);
    if (manifest.cancelledProposals?.some(item => item.host === proposal.host.publicKey && item.nonce === proposal.nonce)) throw new HubError("network_proposal_cancelled", 409);
  }
  private requireWorkspaceDeviceBinding(manifest: NetworkManifest, device: { deviceId: string; publicKey: string }, existingDevice: boolean, sharingHost?: string): NetworkDevice {
    const binding = manifest.devices.find(item => item.id === device.deviceId && item.host === this.auth.publicKey);
    if (!binding || binding.revoked || binding.publicKey !== device.publicKey || existingDevice && !binding.workspaceInvite)
      throw new HubError("workspace_device_revoked", 403);
    if (sharingHost && binding.workspaceHost && binding.workspaceHost !== sharingHost)
      throw new HubError("workspace_sharing_mismatch", 403);
    return binding;
  }
  /** Called after inserting the enrolled device, inside the same approval transaction. */
  async approveWorkspaceDeviceInTransaction(review: Omit<WorkspacePairingReview, "targetDigest" | "expiresAt">, inviteRevision?: number): Promise<string[]> {
    const state = await this.load(), manifest = structuredClone(this.authority(state));
    const workspace = { networkId: manifest.id, networkName: manifest.name, authorityKey: manifest.authorityKey };
    if (manifest.v < 3 || !sameWorkspacePairingScope(workspace, review.workspace)) throw new HubError("workspace_invitation_mismatch", 403);
    const own = manifest.hosts.find(host => host.publicKey === this.auth.publicKey)!;
    if (!review.existingDevice) this.publish(manifest, own, [{ id: review.deviceId, name: review.name, platform: review.platform, publicKey: review.publicKey, host: own.publicKey, scope: "network" }]);
    const proposal = review.sharing?.proposal;
    const binding = this.requireWorkspaceDeviceBinding(manifest, review, !!review.existingDevice, proposal?.host.publicKey);
    binding.workspaceInvite = true;
    if (proposal?.v === 2) {
      await this.verifyWorkspaceSharingInTransaction(review.workspace, review, proposal.workspaceSharing.requestId, review.sharing!, inviteRevision, !!review.existingDevice);
      if (manifest.hosts.filter(host => host.state === "pending" && !host.revoked && host.expiresAt! > this.now()).length >= 16) throw new HubError("network_pending_limit", 409);
      const host: NetworkHost = { ...proposal.host, state: "pending", revoked: false, proposalNonce: proposal.nonce, expiresAt: proposal.expiresAt, workspaceSharing: false,
        workspaceAdmission: { deviceId: review.deviceId, deviceKey: review.publicKey, nonce: proposal.nonce, admissionKey: proposal.admissionKey } };
      const previous = manifest.hosts.findIndex(item => item.publicKey === host.publicKey);
      if (previous >= 0) {
        const expired = manifest.hosts[previous]!;
        if (expired.state === "pending") {
          this.rememberPending(manifest, expired.publicKey, expired.proposalNonce!, expired.expiresAt!);
          this.cancelPending(manifest, expired.publicKey, expired.proposalNonce!);
        } else if (expired.revoked) this.removeHost(manifest, expired);
        manifest.hosts[previous] = host;
      } else manifest.hosts.push(host);
      binding.workspaceHost = proposal.host.publicKey;
      this.rememberPending(manifest, host.publicKey, proposal.nonce, proposal.expiresAt);
    }
    this.applyTombstones(state, manifest);
    this.next(state, manifest);
    const revoked: string[] = [];
    await this.materialize(state, revoked);
    await this.save(state);
    return revoked;
  }
  /** This host's signed single-direct descriptor routes, for its own views. */
  async sharedRoutes(validate?: () => Promise<unknown>): Promise<Route[]> {
    this.checkOpen();
    return this.store.db.serial(async () => { await validate?.(); return this.sharedRoutesInTransaction(); });
  }
  /** Host-internal read; caller must hold the store DB queue. Keeps route
   * choice validation and its derived-state write under the same guard. */
  async sharedRoutesInTransaction(): Promise<Route[]> {
    this.checkOpen(); return structuredClone((await this.load()).routes);
  }
  async workspaceRouteEditsInTransaction(): Promise<Route[]> {
    const manifest = (await this.load()).membership?.manifest;
    return structuredClone(manifest?.hosts.find(host => host.publicKey === this.auth.publicKey)?.workspaceRouteEdits?.routes ?? []);
  }
  /** Host-internal maintenance of its own descriptor: no device proof, because
   * no other identity's data changes. Compare-and-swap in the same transaction
   * as owner `routes` commands, so a concurrent owner choice always wins. No
   * network I/O: an authority signs one revision, a peer publishes on tick. */
  async replaceManagedRoutes(expected: readonly Route[], next: readonly Route[]): Promise<boolean> {
    this.checkOpen();
    const routes = sharedRoutesSchema.parse(next), { name } = await this.profile.read(), revoked: string[] = [];
    const changed = await this.store.db.transaction(async () => {
      this.checkOpen();
      const state = await this.load(), own = state.membership?.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
      if (!same(state.routes, expected) || same(state.routes, routes) || state.membership && (!own || own.revoked)) return false;
      state.routes = routes;
      if (state.membership?.manifest.authorityKey === this.auth.publicKey) await this.refreshAuthority(state, name, revoked);
      else if (own?.state === "active") state.waiting = true;
      await this.save(state);
      return true;
    });
    this.auth.notifyRevokedDevices(revoked);
    return changed;
  }
  private isEligiblePeerInState(state: NetworkState, manifest: NetworkManifest, own: NetworkHost | undefined, peer: NetworkHost | undefined): peer is NetworkHost {
    return !!own && !!peer && peer.publicKey !== this.auth.publicKey && !state.retiredNetworks.includes(manifest.id)
      && own.state === "active" && !own.revoked && own.workspaceSharing !== false && !this.pendingSharing(state, own) && ownsAdmission(state, own)
      && peer.state === "active" && !peer.revoked && peer.workspaceSharing !== false
      && (!!peer.workspaceAdmission || hostGeneration(peer) > maxRevokedHostGeneration(state.revokedHosts, manifest.id, peer.publicKey));
  }
  eligiblePeers(): Promise<NetworkHost[]> {
    return this.store.db.serial(async () => {
      this.checkOpen();
      const state = await this.load(), manifest = state.membership?.manifest;
      if (!manifest) return [];
      const own = manifest.hosts.find(h => h.publicKey === this.auth.publicKey);
      return manifest.hosts.filter(peer => this.isEligiblePeerInState(state, manifest, own, peer));
    });
  }
  /** Caller holds the database writer/serial guard; never nests db.serial. */
  async requireMessagePeerInTransaction(publicKey: string, expectedEpoch?: string): Promise<string> {
    if (publicKey === this.auth.publicKey) return "local";
    const state = await this.load(), manifest = this.active(state);
    const own = manifest.hosts.find(h => h.publicKey === this.auth.publicKey)!, peer = manifest.hosts.find(h => h.publicKey === publicKey);
    if (!this.isEligiblePeerInState(state, manifest, own, peer)) throw new HubError("bot_message_peer_revoked", 403);
    const epoch = `${manifest.id}:${hostGeneration(own)}:${hostGeneration(peer)}:${own.workspaceAdmission?.nonce ?? ""}:${own.workspaceSharingRevision ?? 0}:${peer.workspaceAdmission?.nonce ?? ""}:${peer.workspaceSharingRevision ?? 0}`;
    if (expectedEpoch !== undefined && expectedEpoch !== epoch) throw new HubError("bot_message_peer_revoked", 403);
    return epoch;
  }
  /** Artifacts created after a removal are scoped to the current pair of
   * admissions. The first admission keeps compatible grants and receipts. */
  async messageAdmissionScopeInTransaction(publicKey: string): Promise<string | undefined> {
    if (publicKey === this.auth.publicKey) return undefined;
    const manifest = (await this.load()).membership?.manifest;
    if (!manifest?.retiredAdmissions?.some(entry => entry.host === publicKey || entry.host === this.auth.publicKey)) return undefined;
    const pair = manifest.hosts.filter(host => host.publicKey === publicKey || host.publicKey === this.auth.publicKey)
      .map(host => networkBindingKey(host.publicKey, host.workspaceAdmission?.nonce ?? "")).sort();
    return hashSecret(networkCanonical([manifest.id, pair]));
  }
  async messagePassportInTransaction(passport: BotPassport): Promise<SignedBotPassport> {
    const local = passport.sourceKey === passport.targetKey;
    const state = await this.load();
    const manifest = local ? undefined : this.active(state);
    const source = manifest?.hosts.find(host => host.publicKey === this.auth.publicKey), target = manifest?.hosts.find(host => host.publicKey === passport.targetKey);
    if (target?.workspaceAdmission?.admissionKey) passport = { ...passport, targetAdmission: target.workspaceAdmission.nonce };
    const admissionScope = await this.messageAdmissionScopeInTransaction(passport.targetKey);
    if (admissionScope) passport = { ...passport, admissionScope };
    const admissionSignature = source?.workspaceAdmission?.admissionKey
      ? signAdmission(state.workspaceAdmissionKey!, workspaceAdmissionProof("bot-passport", passport)) : undefined;
    return { passport, signature: this.auth.signBotPassport(passport), ...(admissionSignature ? { admissionSignature } : {}) };
  }
  async authorizeMessageAdmissionInTransaction(signed: SignedBotPassport): Promise<void> {
    const { passport, admissionSignature } = signed;
    if (passport.sourceKey === this.auth.publicKey) return;
    const manifest = this.active(await this.load());
    const source = manifest.hosts.find(host => host.publicKey === passport.sourceKey)?.workspaceAdmission;
    const target = manifest.hosts.find(host => host.publicKey === this.auth.publicKey)?.workspaceAdmission;
    if (passport.targetAdmission !== (target?.admissionKey ? target.nonce : undefined)
      || passport.admissionScope !== await this.messageAdmissionScopeInTransaction(passport.sourceKey)
      || (source?.admissionKey ? !admissionSignature || !verifyAdmission(source.admissionKey, workspaceAdmissionProof("bot-passport", passport), admissionSignature) : !!admissionSignature))
      throw new HubError("bot_message_peer_revoked", 403);
  }
  async signMessageAdmissionInTransaction(purpose: "bot-challenge" | "bot-reply", payload: unknown, expectedAdmission?: string): Promise<string | undefined> {
    if (!expectedAdmission) return undefined;
    const state = await this.load(), manifest = this.active(state);
    const own = manifest.hosts.find(host => host.publicKey === this.auth.publicKey)!;
    if (!own.workspaceAdmission?.admissionKey || own.workspaceAdmission.nonce !== expectedAdmission || own.workspaceSharing === false || this.pendingSharing(state, own))
      throw new HubError("bot_message_peer_revoked", 403);
    return signAdmission(state.workspaceAdmissionKey!, workspaceAdmissionProof(purpose, payload));
  }
  private active(state: NetworkState, allowPending = false): NetworkManifest {
    const manifest = state.membership?.manifest;
    if (!manifest) throw new HubError("network_not_joined", 409);
    if (!manifest.hosts.some(host => host.publicKey === this.auth.publicKey && !host.revoked && ownsAdmission(state, host) && (allowPending || host.state === "active"))) throw new HubError("network_host_removed", 403);
    return manifest;
  }
  private authority(state: NetworkState): NetworkManifest {
    const manifest = this.active(state);
    if (manifest.authorityKey !== this.auth.publicKey) throw new HubError("network_not_authority", 403);
    return manifest;
  }
  private verifyMembership(raw: unknown): SignedNetworkManifest {
    const signed = signedNetworkManifestSchema.parse(raw), manifest = signed.manifest;
    if (!same(signed, raw)) throw new HubError("network_noncanonical", 400);
    if (manifest.id !== networkId(manifest.authorityKey, manifest.genesisNonce)) throw new HubError("network_identity_mismatch", 403);
    if (!verify(null, Buffer.from(networkManifestProof(manifest)), parsePublicKey(manifest.authorityKey), Buffer.from(signed.signature, "base64"))) throw new HubError("network_signature_invalid", 403);
    for (const host of manifest.hosts) parsePublicKey(host.publicKey);
    for (const device of manifest.devices) parsePublicKey(device.publicKey);
    if (!hasValidManifestDeviceProvenance(manifest, networkMemberId, hashSecret)) throw new HubError("network_membership_invalid", 403);
    return signed;
  }
  private sign(manifest: NetworkManifest): SignedNetworkManifest {
    const parsed = networkManifestSchema.parse(manifest);
    return { manifest: parsed, signature: this.auth.signNetworkManifest(parsed) };
  }
  private next(state: NetworkState, manifest: NetworkManifest, force = false): void {
    const names = originNames(manifest);
    for (const binding of manifest.devices) {
      const source = names.get(binding.memberId);
      if (!binding.revoked && source?.host === binding.originHost) binding.name = source.name;
    }
    const current = state.membership?.manifest;
    if (!force && current && same(current, manifest)) return;
    const revision = Math.max(current?.revision ?? -1, manifest.revision);
    if (revision >= Number.MAX_SAFE_INTEGER) throw new HubError("network_revision_exhausted", 409);
    state.membership = this.sign({ ...manifest, revision: revision + 1 });
    if (manifest.v === 3 && manifest.authorityKey === this.auth.publicKey && current
      && (manifest.revokedMembers.some(id => !current.revokedMembers.includes(id))
        || manifest.hosts.some(host => host.revoked && current.hosts.some(previous => previous.publicKey === host.publicKey && !previous.revoked)))) {
      state.workspaceRevocation = { revision: revision + 1, pending: manifest.hosts
        .filter(host => host.publicKey !== manifest.authorityKey && host.state === "active" && !host.revoked).map(host => host.publicKey) };
    }
    state.lastSyncedAt = this.now(); state.waiting = false; delete state.lastSyncError;
  }
  /** Recovery still unions additions and irreversible tombstones. Mutable
   * descriptors follow the newer signed directory, with the authority's
   * trusted current state winning a same-revision fork. Direct signed peer
   * publications remain the normal descriptor update path. This policy belongs
   * at the authority boundary, not in the commutative membership CRDT. */
  private reconcile(current: NetworkManifest, incoming: NetworkManifest): NetworkManifest {
    const merged = mergeNetworkManifests(current, incoming);
    const preferred = incoming.revision > current.revision ? incoming : current;
    const descriptors = new Map(preferred.hosts.filter(host => host.state === "active").map(host => [host.publicKey, host]));
    for (const host of merged.hosts) {
      if (host.state !== "active") continue;
      const descriptor = descriptors.get(host.publicKey);
      if (descriptor && hostGeneration(descriptor) === hostGeneration(host) && descriptor.workspaceAdmission?.nonce === host.workspaceAdmission?.nonce) {
        host.name = descriptor.name; host.routes = structuredClone(descriptor.routes);
        if (descriptor.workspaceRoutes) host.workspaceRoutes = structuredClone(descriptor.workspaceRoutes);
        else delete host.workspaceRoutes;
      }
    }
    const devices = new Map(preferred.devices.map(device => [networkBindingKey(device.host, device.id), device]));
    for (const device of merged.devices) {
      const descriptor = devices.get(networkBindingKey(device.host, device.id));
      if (descriptor && !device.revoked && descriptor.publicKey === device.publicKey && descriptor.memberId === device.memberId
        && descriptor.originHost === device.originHost && descriptor.attestedBy === device.attestedBy) {
        device.name = descriptor.name; device.platform = descriptor.platform;
      }
    }
    return merged;
  }
  private async originals(state: NetworkState, manifest = state.membership?.manifest, generation?: number): Promise<NetworkPublishedEnrollment[]> {
    const gen = generation ?? (manifest ? hostGeneration(manifest.hosts.find(host => host.publicKey === this.auth.publicKey) ?? {}) : 1);
    const rows = await this.store.db.all<Device>("SELECT d.* FROM devices d JOIN users u ON u.id=d.user_id WHERE u.role='owner' ORDER BY d.id");
    const scopes = await this.auth.originalDeviceScopesInTransaction();
    return rows.filter(device => !device.revoked && !state.imported[device.id] && !state.revokedMembers.includes(networkMemberId(this.auth.publicKey, device.id, gen))
      && (manifest?.v !== 3 || scopes.get(device.id) === "host"
        || manifest.devices.some(binding => binding.workspaceInvite && binding.id === device.id && binding.publicKey === device.public_key))
      && !manifest?.devices.some(binding => binding.host === this.auth.publicKey && binding.id === device.id && (binding.publicKey !== device.public_key || deviceGeneration(binding) >= gen && (binding.memberId !== networkMemberId(this.auth.publicKey, device.id, gen) || binding.revoked))))
      .map(device => networkPublishedEnrollmentSchema.parse({ id: device.id, publicKey: device.public_key, host: this.auth.publicKey, name: device.name, platform: device.platform, ...(scopes.has(device.id) ? { scope: scopes.get(device.id) } : {}) }));
  }
  private async localRevocations(state: NetworkState, manifest?: NetworkManifest): Promise<string[]> {
    const bindings = state.membership?.manifest.devices.filter(device => device.host === this.auth.publicKey) ?? [];
    const revoked = new Set(state.revokedMembers);
    for (const binding of bindings) {
      const row = await this.store.db.get<Device>("SELECT * FROM devices WHERE id=?", [binding.id]);
      // A manifest may retire an old target key while the member remains active.
      // Only a newly revoked, previously active local binding revokes the member.
      if (!binding.revoked && row?.revoked && row.public_key === binding.publicKey) {
        revoked.add(binding.memberId);
        if (manifest) manifest.blockedKeys = [...new Set([...(manifest.blockedKeys ?? []), hashSecret(binding.publicKey)])].sort();
      }
    }
    state.revokedMembers = [...revoked];
    return bindings.filter(binding => revoked.has(binding.memberId)).map(binding => binding.id);
  }
  private rememberTombstones(state: NetworkState, manifest: NetworkManifest): void {
    state.revokedMembers = [...new Set([...state.revokedMembers, ...manifest.revokedMembers])];
    state.revokedHosts = [...new Set([...state.revokedHosts, ...manifest.hosts.filter(host => host.revoked && (manifest.v < 3 || !host.workspaceAdmission)).map(host => revokedHostKey(manifest.id, host.publicKey, hostGeneration(host)))])];
  }
  private applyTombstones(state: NetworkState, manifest: NetworkManifest): void {
    for (const host of manifest.hosts) if ((manifest.v < 3 || !host.workspaceAdmission) && hostGeneration(host) <= maxRevokedHostGeneration(state.revokedHosts, manifest.id, host.publicKey)) host.revoked = true;
    const hostGens = new Map(manifest.hosts.map(host => [host.publicKey, hostGeneration(host)]));
    const removed = new Set(manifest.hosts.filter(host => host.revoked).map(host => host.publicKey));
    const revoked = new Set([...state.revokedMembers, ...manifest.revokedMembers,
      ...manifest.devices.filter(device => device.scope !== "network" && (removed.has(device.originHost) || deviceOriginGeneration(device) < (hostGens.get(device.originHost) ?? 1))).map(device => device.memberId)]);
    const blocked = new Set(manifest.blockedBindings.map(binding => networkBindingKey(binding.host, binding.id))), blockedKeys = new Set(manifest.blockedKeys ?? []);
    manifest.revokedMembers = [...revoked].sort();
    for (const device of manifest.devices) {
      if (networkDeviceRetiredByHosts(device, removed)
        || deviceGeneration(device) < (hostGens.get(device.host) ?? 1)
        || (device.scope !== "network" && (deviceOriginGeneration(device) < (hostGens.get(device.originHost) ?? 1) || deviceAttestedGeneration(device) < (hostGens.get(device.attestedBy) ?? 1)))
        || revoked.has(device.memberId) || blocked.has(networkBindingKey(device.host, device.id)) || blockedKeys.has(hashSecret(device.publicKey))) device.revoked = true;
    }
    this.rememberTombstones(state, manifest);
  }
  private publish(manifest: NetworkManifest, host: NetworkHostDescriptor, devices: NetworkPublishedEnrollment[], workspaceRoutes?: Route[]): void {
    const target = manifest.hosts.find(item => item.publicKey === host.publicKey);
    if (!target || target.revoked || target.state !== "active") throw new HubError("network_host_removed", 403);
    const targetGen = hostGeneration(target);
    if ((host.generation ?? 1) !== targetGen) throw new HubError("network_host_state_changed", 409);
    Object.assign(target, manifest.v >= 2 ? host : { publicKey: host.publicKey, name: host.name, routes: host.routes });
    if (manifest.v === 3 && workspaceRoutes) target.workspaceRoutes = workspaceRoutes;
    if (new Set(devices.map(device => device.id)).size !== devices.length) throw new HubError("network_device_conflict", 409);
    for (const published of devices) {
      const { scope, ...legacy } = published;
      const device: NetworkPublishedEnrollment = manifest.v >= 2 ? published : legacy;
      if (device.host !== host.publicKey) throw new HubError("network_device_origin_invalid", 403);
      parsePublicKey(device.publicKey);
      if (manifest.blockedKeys?.includes(hashSecret(device.publicKey))) throw new HubError("network_device_key_blocked", 409);
      const memberId = networkMemberId(host.publicKey, device.id, targetGen), existing = manifest.devices.find(item => item.id === device.id && item.host === device.host);
      if (existing) {
        if (deviceGeneration(existing) < targetGen) {
          if (existing.publicKey !== device.publicKey || existing.originHost !== host.publicKey || existing.attestedBy !== host.publicKey
            || deviceOriginGeneration(existing) !== deviceGeneration(existing) || deviceAttestedGeneration(existing) !== deviceGeneration(existing)
            || manifest.blockedBindings.some(binding => binding.host === device.host && binding.id === device.id)
            || manifest.blockedKeys?.includes(hashSecret(device.publicKey))) throw new HubError("network_device_conflict", 409);
          existing.memberId = memberId;
          if (targetGen > 1) { existing.generation = targetGen; existing.originGeneration = targetGen; existing.attestedGeneration = targetGen; }
          else { delete existing.generation; delete existing.originGeneration; delete existing.attestedGeneration; }
          existing.revoked = manifest.revokedMembers.includes(memberId);
        } else {
          if (existing.publicKey !== device.publicKey || existing.memberId !== memberId || existing.originHost !== host.publicKey || existing.attestedBy !== host.publicKey
            || deviceOriginGeneration(existing) !== targetGen || deviceAttestedGeneration(existing) !== targetGen) throw new HubError("network_device_conflict", 409);
        }
        if (device.scope) {
          const member = manifest.devices.filter(binding => binding.memberId === memberId);
          if (member.some(binding => binding.scope && binding.scope !== device.scope)) throw new HubError("network_device_scope_conflict", 409);
          for (const binding of member) binding.scope = device.scope;
        }
        existing.name = device.name; existing.platform = device.platform;
      } else {
        if (manifest.hosts.some(item => item.publicKey === device.publicKey) || manifest.devices.some(item => item.publicKey === device.publicKey)) throw new HubError("network_device_key_reused", 409);
        manifest.devices.push({ ...device, ...(targetGen > 1 ? { generation: targetGen, originGeneration: targetGen, attestedGeneration: targetGen } : {}), memberId, originHost: host.publicKey, attestedBy: host.publicKey, revoked: manifest.revokedMembers.includes(memberId) || manifest.blockedBindings.some(binding => binding.host === device.host && binding.id === device.id) });
      }
    }
    networkManifestSchema.parse(manifest);
  }
  private attest(manifest: NetworkManifest, sourceHost: string, sourceDeviceId: string, device: NetworkEnrollment, expectedAdmissionNonce?: string): void {
    const source = manifest.devices.find(binding => binding.id === sourceDeviceId && binding.host === sourceHost && !binding.revoked && !manifest.revokedMembers.includes(binding.memberId));
    const sourceHostEntry = manifest.hosts.find(host => host.publicKey === sourceHost && !host.revoked && host.state === "active");
    if (!source || !sourceHostEntry) throw new HubError("network_source_device_invalid", 403);
    const targetHost = manifest.hosts.find(host => host.publicKey === device.host && !host.revoked && host.state === "active");
    if (!targetHost) throw new HubError("network_target_host_invalid", 403);
    const targetGen = hostGeneration(targetHost), originGen = deviceOriginGeneration(source), attestedGen = hostGeneration(sourceHostEntry);
    if (manifest.v === 3 && targetHost.workspaceAdmission?.nonce !== expectedAdmissionNonce) throw new HubError("network_host_state_changed", 409);
    if (targetHost.workspaceSharing === false && targetHost.publicKey !== manifest.authorityKey) throw new HubError("workspace_host_not_sharing", 403);
    parsePublicKey(device.publicKey);
    if (manifest.blockedKeys?.includes(hashSecret(device.publicKey))) throw new HubError("network_device_key_blocked", 409);
    if (manifest.blockedBindings.some(binding => binding.host === device.host && binding.id === device.id)) throw new HubError("network_device_conflict", 409);
    const existing = manifest.devices.find(binding => binding.id === device.id && binding.host === device.host);
    if (existing) {
      if (existing.revoked || existing.host !== device.host || existing.publicKey !== device.publicKey || existing.memberId !== source.memberId) throw new HubError("network_device_conflict", 409);
      return;
    }
    const byKey = manifest.devices.find(binding => binding.publicKey === device.publicKey);
    if (byKey && byKey.memberId === source.memberId && byKey.host === device.host && !byKey.revoked) return;
    if (byKey || manifest.hosts.some(host => host.publicKey === device.publicKey)) throw new HubError("network_device_key_reused", 409);
    for (const binding of manifest.devices) if (binding.host === device.host && binding.memberId === source.memberId && !binding.revoked) binding.revoked = true;
    manifest.devices.push({ ...device, ...(targetGen > 1 ? { generation: targetGen } : {}), ...(originGen > 1 ? { originGeneration: originGen } : {}), ...(attestedGen > 1 ? { attestedGeneration: attestedGen } : {}), memberId: source.memberId, originHost: source.originHost, attestedBy: sourceHost, ...(source.scope ? { scope: source.scope } : {}), revoked: false });
    networkManifestSchema.parse(manifest);
  }
  private async revokeRow(id: string, revoked: string[]): Promise<void> {
    const result = await this.store.db.run("UPDATE devices SET revoked=1,push_json=NULL WHERE id=? AND revoked=0", [id]);
    await this.store.db.run("DELETE FROM push_bindings WHERE device_id=?", [id]);
    await this.store.db.run("UPDATE push_outbox SET status='cancelled' WHERE device_id=? AND status='pending'", [id]);
    if (result.changes) revoked.push(id);
  }
  private async materialize(state: NetworkState, revoked: string[]): Promise<void> {
    const manifest = state.membership!.manifest;
    const names = originNames(manifest);
    const self = manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
    if (!self) throw new HubError("network_host_missing", 403);
    if (self.revoked) {
      await this.retireLocalAccess(state, retiredAccess(manifest, self), revoked);
      delete state.accepted; delete state.workspaceSharing; delete state.workspaceAdmissionKey; state.intents = {};
      return;
    }
    if (!ownsAdmission(state, self)) return;
    // A pending host has not committed this generation yet; do not materialize
    // new grants or revoke local controllers from prior-generation tombstones.
    if (self.state !== "active") return;
    const selfGen = hostGeneration(self), blockedKeys = new Set(manifest.blockedKeys ?? []);
    const nativeNames = await this.auth.localDesktopControllersInTransaction(true);
    const localControllers = manifest.v === 3 ? await this.auth.localDesktopControllersInTransaction() : undefined;
    for (const binding of manifest.devices.filter(device => device.host === this.auth.publicKey)) {
      if (binding.revoked && localControllers?.get(binding.id) === binding.publicKey) continue;
      const row = await this.store.db.get<Device & { role: string }>("SELECT d.*,u.role FROM devices d JOIN users u ON u.id=d.user_id WHERE d.id=?", [binding.id]);
      const origin = state.imported[binding.id];
      if (manifest.blockedBindings.some(slot => slot.host === binding.host && slot.id === binding.id)) {
        // A recovered fork cannot replace either identity occupying this slot.
        // Disable its old local row and preserve the key for an explicit repair.
        await this.revokeRow(binding.id, revoked);
        continue;
      }
      if (row && (row.public_key !== binding.publicKey || row.role !== "owner" || (origin ? origin.publicKey !== binding.publicKey || origin.memberId !== binding.memberId || origin.networkId !== manifest.id : binding.memberId !== networkMemberId(this.auth.publicKey, binding.id, deviceOriginGeneration(binding))))) throw new HubError("network_device_conflict", 409);
      const pending = await this.store.db.get<{ public_key: string }>("SELECT public_key FROM pairing_requests WHERE device_id=? AND status='pending' AND expires_at>?", [binding.id, this.now()]);
      if (pending && pending.public_key !== binding.publicKey) throw new HubError("network_device_conflict", 409);
      if (!row && !binding.revoked && !self.revoked && self.state === "active" && !state.revokedMembers.includes(binding.memberId)) {
        await this.store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen) VALUES(?,'owner',?,?,?,?,?)", [binding.id, binding.name, binding.platform, binding.publicKey, this.now(), this.now()]);
        state.imported[binding.id] = { publicKey: binding.publicKey, memberId: binding.memberId, networkId: manifest.id };
      }
      const source = names.get(binding.memberId), imported = state.imported[binding.id];
      if (imported && imported.networkId === manifest.id && imported.memberId === binding.memberId && imported.publicKey === binding.publicKey
        && self.state === "active" && !binding.revoked && !row?.revoked && !nativeNames.has(binding.id) && !state.revokedMembers.includes(binding.memberId)
        && source?.host === binding.originHost) {
        await syncImportedDeviceName(this.store.db, row ?? { id: binding.id, name: binding.name, public_key: binding.publicKey },
          { networkId: manifest.id, memberId: binding.memberId, name: source.name }, !row);
      }
      if ((binding.revoked || self.revoked || state.revokedMembers.includes(binding.memberId))
        && (deviceGeneration(binding) >= selfGen || !!origin || blockedKeys.has(hashSecret(binding.publicKey)))) await this.revokeRow(binding.id, revoked);
    }
  }
  private async importMembership(state: NetworkState, signed: SignedNetworkManifest, revoked: string[]): Promise<void> {
    const prior = state.membership?.manifest, manifest = signed.manifest;
    if (!prior || prior.id !== manifest.id || prior.authorityKey !== manifest.authorityKey) throw new HubError("network_identity_mismatch", 403);
    if (prior.v > manifest.v) throw new HubError("network_revocation_rollback", 409);
    if (manifest.revision < prior.revision) throw new HubError("network_manifest_stale", 409);
    if (manifest.revision === prior.revision && !same(manifest, prior)) throw new HubError("network_manifest_conflict", 409);
    if (manifest.v < 3) {
      const hostMap = new Map(manifest.hosts.map(host => [host.publicKey, host]));
      for (const old of prior.hosts) if (!manifest.hosts.some(host => host.publicKey === old.publicKey && (hostGeneration(host) > hostGeneration(old) || hostGeneration(host) === hostGeneration(old) && (!old.revoked || host.revoked) && (old.state !== "active" || host.state === "active")))) throw new HubError("network_revocation_rollback", 409);
      for (const old of prior.devices) {
        const nextHost = hostMap.get(old.host);
        if (!manifest.devices.some(device => device.id === old.id && device.host === old.host && (
          (deviceGeneration(device) > deviceGeneration(old) && old.originHost === old.host && old.attestedBy === old.host
            && !!nextHost && hostGeneration(nextHost) >= deviceGeneration(device)
            && deviceOriginGeneration(device) === deviceGeneration(device) && deviceAttestedGeneration(device) === deviceGeneration(device)
            && device.publicKey === old.publicKey && device.originHost === old.originHost && device.attestedBy === old.attestedBy)
          || (deviceGeneration(device) === deviceGeneration(old) && deviceOriginGeneration(device) === deviceOriginGeneration(old) && deviceAttestedGeneration(device) === deviceAttestedGeneration(old)
            && (!old.revoked || device.revoked) && (device.publicKey === old.publicKey && device.memberId === old.memberId && device.originHost === old.originHost && (device.attestedBy === old.attestedBy && (!old.scope || device.scope === old.scope || manifest.revokedMembers.includes(old.memberId)))))
          || manifest.blockedBindings.some(binding => binding.host === old.host && binding.id === old.id)
        ))) throw new HubError("network_revocation_rollback", 409);
      }
    } else {
      const retired = new Map((manifest.retiredAdmissions ?? []).map(item => [networkBindingKey(item.host, item.nonce), item.revision]));
      if (prior.retiredAdmissions?.some(item => !retired.has(networkBindingKey(item.host, item.nonce)))) throw new HubError("network_revocation_rollback", 409);
      for (const old of prior.hosts) {
        const next = manifest.hosts.find(host => host.publicKey === old.publicKey);
        if (!next) throw new HubError("network_revocation_rollback", 409);
        const oldSlot = admissionSlot(old), nextSlot = admissionSlot(next);
        if (oldSlot && nextSlot && oldSlot !== nextSlot) {
          if (!retired.has(oldSlot) && !(old.state === "pending" && manifest.cancelledProposals?.some(item => item.host === old.publicKey && item.nonce === old.proposalNonce)))
            throw new HubError("network_revocation_rollback", 409);
          continue;
        }
        if (old.revoked && !next.revoked || old.state === "active" && next.state !== "active" || oldSlot && !same(old.workspaceAdmission, next.workspaceAdmission))
          throw new HubError("network_revocation_rollback", 409);
        if (old.workspaceSharingRevision && !next.revoked && ((next.workspaceSharingRevision ?? 0) < old.workspaceSharingRevision
          || next.workspaceSharingRevision === old.workspaceSharingRevision && old.workspaceSharing === false && next.workspaceSharing === true))
          throw new HubError("workspace_sharing_rollback", 409);
      }
      for (const old of prior.devices) if (!manifest.devices.some(device => device.id === old.id && device.host === old.host && (!old.revoked || device.revoked) && (device.publicKey === old.publicKey && device.memberId === old.memberId && device.originHost === old.originHost && (device.attestedBy === old.attestedBy && (!old.scope || device.scope === old.scope || manifest.revokedMembers.includes(old.memberId))) || manifest.blockedBindings.some(binding => binding.host === old.host && binding.id === old.id)))) throw new HubError("network_revocation_rollback", 409);
    }
    if ((prior.cancelledProposals ?? []).some(old => !manifest.cancelledProposals?.some(item => item.host === old.host && item.nonce === old.nonce))
      || (prior.pendingProposals ?? []).some(old => !manifest.pendingProposals?.some(item => item.host === old.host && item.nonce === old.nonce && item.expiresAt >= old.expiresAt && (item.generation ?? 1) >= (old.generation ?? 1)))) throw new HubError("network_revocation_rollback", 409);
    if ((prior.blockedKeys ?? []).some(key => !manifest.blockedKeys?.includes(key))) throw new HubError("network_revocation_rollback", 409);
    if (prior.revokedMembers.some(memberId => !manifest.revokedMembers.includes(memberId)) || prior.blockedBindings.some(old => !manifest.blockedBindings.some(binding => binding.host === old.host && binding.id === old.id))) throw new HubError("network_revocation_rollback", 409);
    const priorOwn = prior.hosts.find(host => host.publicKey === this.auth.publicKey), pendingSharing = this.pendingSharing(state, priorOwn);
    const own = manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
    if (priorOwn && own && admissionSlot(priorOwn) !== admissionSlot(own)) {
      await this.retireSupersededAccess(state, manifest, own, revoked);
      delete state.accepted; delete state.workspaceSharing;
      if (!ownsAdmission(state, own)) delete state.workspaceAdmissionKey;
      state.intents = {};
    }
    if (manifest.v === 3 && pendingSharing?.enabled && !own?.revoked && own?.workspaceSharing === true
      && own.workspaceSharingRevision === pendingSharing.revision && own.workspaceAdmission?.nonce === pendingSharing.admissionNonce) await this.fenceWorkspacePush();
    state.membership = signed;
    this.rememberTombstones(state, manifest);
    await this.materialize(state, revoked);
    state.lastSyncedAt = this.now(); state.waiting = false; delete state.lastSyncError;
  }
  private upgradeProtocol(state: NetworkState, manifest: NetworkManifest, peer?: NetworkHostDescriptor): void {
    state.upgradedHosts = [...new Set([...state.upgradedHosts, `${manifest.id}:${this.auth.publicKey}`, ...(peer?.protocol === 2 ? [`${manifest.id}:${peer.publicKey}`] : [])])];
    if (manifest.v >= 2) return;
    const confirmed = new Set(state.upgradedHosts);
    if (manifest.hosts.some(host => !host.revoked && host.state === "active" && !confirmed.has(`${manifest.id}:${host.publicKey}`))) return;
    manifest.v = 2;
    for (const host of manifest.hosts) if (!host.revoked && host.state === "active") host.protocol = 2;
  }
  private recordPeerCapabilities(state: NetworkState, manifest: NetworkManifest, peer?: { publicKey: string; capabilities?: readonly NetworkPeerCapability[] }): void {
    const next = new Set(state.generationAwareHosts);
    next.add(`${manifest.id}:${this.auth.publicKey}`);
    if (peer && peer.publicKey !== this.auth.publicKey) {
      const entry = `${manifest.id}:${peer.publicKey}`;
      if (peer.capabilities?.includes(PRIVATE_NETWORK_RECOVERY_CAPABILITY)) next.add(entry);
      else next.delete(entry);
    }
    state.generationAwareHosts = [...next].sort();
  }
  private forgetPeerCapabilities(state: NetworkState, network: string, publicKey?: string): void {
    const prefix = publicKey ? `${network}:${publicKey}` : `${network}:`;
    state.generationAwareHosts = state.generationAwareHosts.filter(entry => publicKey ? entry !== prefix : !entry.startsWith(prefix));
  }
  private requireRecoveryPeersReady(state: NetworkState, manifest: NetworkManifest): void {
    if (manifest.v !== 2 || unreadyRecoveryHosts(manifest, this.hostCapabilities(state)).length > 0) {
      throw new HubError("network_recovery_upgrade_required", 409);
    }
  }
  private async refreshAuthority(state: NetworkState, name: string, revoked: string[]): Promise<void> {
    const manifest = structuredClone(this.authority(state));
    this.upgradeProtocol(state, manifest);
    this.recordPeerCapabilities(state, manifest);
    await this.localRevocations(state, manifest);
    if (manifest.v === 3) {
      for (const removed of manifest.hosts.filter(host => host.revoked)) this.removeHost(manifest, removed);
      this.applyTombstones(state, manifest);
    }
    this.publish(manifest, this.descriptor(state, name), await this.originals(state), manifest.v === 3 ? this.workspaceRoutes(state) : undefined);
    this.applyTombstones(state, manifest);
    this.next(state, manifest);
    await this.materialize(state, revoked);
  }
  private async request(state: NetworkState, name: string, attest?: NetworkPeerRequest["attest"], action?: "cancel" | "retire"): Promise<SignedNetworkPeerRequest> {
    const manifest = this.active(state, true), self = manifest.hosts.find(host => host.publicKey === this.auth.publicKey)!;
    if (manifest.v === 3 && self.state === "pending" && action !== "cancel") {
      const controller = state.accepted?.controller;
      if (!controller || (await this.auth.localDesktopControllersInTransaction()).get(controller.id) !== controller.publicKey) throw new HubError("local_controller_required", 403);
    }
    if (self.state === "pending" && (!state.accepted || state.accepted.nonce !== self.proposalNonce)) throw new HubError("network_proposal_missing", 409);
    // The first commit confirms exactly what the authority admitted. Local
    // route/name changes made while an exchange was offline publish on the
    // next active sync; they cannot silently rewrite the approved descriptor.
    const descriptor = self.state === "pending"
      ? { publicKey: self.publicKey, name: self.name, routes: self.routes, ...(self.protocol ? { protocol: self.protocol } : {}), ...(self.generation ? { generation: self.generation } : {}) }
      : this.descriptor(state, name);
    const advertiseCapabilities = manifest.v === 2 && !this.isLegacyAuthority(manifest);
    const sharing = action || attest ? undefined : this.pendingSharing(state, self);
    const request: NetworkPeerRequest = { v: 1, networkId: manifest.id, publicKey: this.auth.publicKey,
      nonce: randomBytes(32).toString("base64url"), expiresAt: this.now() + REQUEST_MS, host: descriptor, devices: await this.originals(state),
      ...(manifest.v === 3 && self.state === "active" ? { workspaceRoutes: this.workspaceRoutes(state) } : {}),
      ...(sharing?.admissionNonce ? { workspaceSharing: { enabled: sharing.enabled, revision: sharing.revision, admissionNonce: sharing.admissionNonce } } : {}),
      revoked: [...new Set(await this.localRevocations(state))], known: state.membership!, ...(advertiseCapabilities ? { capabilities: [PRIVATE_NETWORK_RECOVERY_CAPABILITY] } : {}), ...(attest ? { attest } : {}), ...(action === "retire" ? { retire: true as const } : self.state === "pending" ? action === "cancel" ? { cancel: self.proposalNonce! } : { commit: self.proposalNonce! } : {}) };
    const admission = state.workspaceAdmissionKey;
    if (self.workspaceAdmission?.admissionKey) {
      if (!admission || !ownsAdmission(state, self)) throw new HubError("workspace_host_admission_required", 403);
      request.admissionProof = { nonce: admission.nonce, signature: signAdmission(admission, peerAdmissionText(request, admission.nonce)) };
    }
    return { request, signature: this.auth.signNetworkPeer(request) };
  }
  private async exchange(state: NetworkState, request: SignedNetworkPeerRequest): Promise<SignedNetworkManifest> {
    this.checkOpen();
    const manifest = this.active(state, true), authority = manifest.hosts.find(host => host.publicKey === manifest.authorityKey)!;
    if (!this.options.exchange) throw new HubError("network_authority_unavailable", 503);
    if (request.request.commit) this.pendingExchanges++;
    try {
      let returned: SignedNetworkManifest;
      try {
        returned = await this.options.exchange(authority, request);
        if (request.request.capabilities?.length) this.legacyAuthorities.delete(this.authorityScope(manifest));
      } catch (error) {
        if (!request.request.capabilities?.length || !this.isLegacyPeerRequestRejection(error)) throw error;
        // 1.6.0 coordinators reject unknown fields on NetworkPeerRequest with
        // HTTP 400 before touching state. Fall back once to a 1.6.0-strict peer
        // request and retry advertising capabilities after LEGACY_AUTHORITY_TTL_MS.
        this.rememberLegacyAuthority(manifest);
        const { capabilities: _capabilities, ...legacyBody } = request.request;
        const retryBody: NetworkPeerRequest = { ...legacyBody, nonce: randomBytes(32).toString("base64url") };
        returned = await this.options.exchange(authority, { request: retryBody, signature: this.auth.signNetworkPeer(retryBody) });
      }
      this.checkOpen(); return this.verifyMembership(returned);
    }
    finally { if (request.request.commit) this.pendingExchanges--; }
  }
  command(raw: unknown, session: AuthSession, proof?: DeviceActionProof, options: { includeCapabilities?: boolean; validate?: () => Promise<void> } = {}): Promise<NetworkCommandResult> {
    const { validate, includeCapabilities } = options;
    const parsed = networkCommandSchema.safeParse(raw);
    if (!parsed.success) return Promise.reject(parsed.error);
    const command = parsed.data;
    if (!same(command, raw)) return Promise.reject(new HubError("network_noncanonical", 400));
    if (command.operation === "set-workspace-sharing") return this.changeWorkspaceSharing(command, session, proof, validate);
    // A sync must not import a command's receipt first: joining could then see
    // a stale revision, and departure could revoke the requesting phone before
    // its own authorized operation returns. Keep network I/O outside the DB
    // lock and leave all session/proof checks in the command transactions.
    this.commandsPending++;
    const work = this.commandTail.then(async () => {
      await this.ticking?.catch(() => undefined);
      return this.applyCommand(command, session, proof, validate, includeCapabilities);
    });
    this.commandTail = work.catch(() => undefined);
    return work.finally(() => { this.commandsPending--; });
  }
  private async changeWorkspaceSharing(command: Extract<NetworkCommand, { operation: "set-workspace-sharing" }>, session: AuthSession, proof?: DeviceActionProof, validate?: () => Promise<void>): Promise<NetworkCommandResult> {
    const { name } = await this.profile.read();
    const prepared = await this.store.db.transaction(async () => {
      this.checkOpen();
      await validate?.();
      await this.auth.consumeNetworkAction(session, hashSecret(networkCanonical(command)), proof);
      const actor = await this.auth.validateSessionInTransaction(session);
      if ((await this.auth.localDesktopControllersInTransaction()).get(actor.id) !== actor.public_key) throw new HubError("local_controller_required", 403);
      const state = await this.load(), manifest = structuredClone(this.active(state));
      if (manifest.v !== 3 || manifest.id !== command.networkId) throw new HubError("network_identity_mismatch", 403);
      const own = manifest.hosts.find(host => host.publicKey === this.auth.publicKey)!;
      const prior = this.sharingIntent(state, own), pending = this.pendingSharing(state, own);
      if (state.retiredNetworks.includes(manifest.id) || state.revokedHosts.includes(`${manifest.id}:${own.publicKey}`)) throw new HubError("network_host_removed", 403);
      if (manifest.authorityKey !== own.publicKey && !own.workspaceAdmission) throw new HubError("workspace_host_admission_required", 403);
      let affected: ReadonlySet<string> | undefined;
      if (pending ? pending.enabled !== command.enabled || (own.workspaceSharingRevision ?? 0) > pending.revision : (own.workspaceSharing !== false) !== command.enabled) {
        const revision = Math.max(prior?.revision ?? 0, own.workspaceSharingRevision ?? 0) + 1;
        if (!Number.isSafeInteger(revision)) throw new HubError("network_revision_exhausted", 409);
        state.workspaceSharing = { networkId: manifest.id, admissionNonce: own.workspaceAdmission?.nonce, enabled: command.enabled, revision };
        delete state.lastSyncError;
        affected = await this.fenceWorkspacePush();
        if (manifest.authorityKey === this.auth.publicKey) {
          own.workspaceSharing = command.enabled;
          own.workspaceSharingRevision = revision;
          this.next(state, manifest);
        }
      }
      await this.save(state);
      return { affected, publish: manifest.authorityKey !== this.auth.publicKey && !!this.pendingSharing(state, own) };
    });
    if (prepared.affected?.size) this.options.sharingChanged?.(prepared.affected);
    if (prepared.publish) await this.tick();
    const view = await this.view(() => this.auth.validateSessionInTransaction(session));
    return { view, membership: view.membership };
  }
  private async applyCommand(command: Exclude<NetworkCommand, { operation: "set-workspace-sharing" }>, session: AuthSession, proof?: DeviceActionProof, validate?: () => Promise<void>, includeCapabilities = false): Promise<NetworkCommandResult> {
    this.checkOpen();
    const { name } = await this.profile.read(), revoked: string[] = [];
    let outgoing: { state: NetworkState; request: SignedNetworkPeerRequest } | undefined, intentNonce: string | undefined;
    const result = await this.store.db.transaction(async (): Promise<NetworkCommandResult> => {
      this.checkOpen();
      await validate?.();
      const commandHash = hashSecret(networkCanonical(command));
      const statement = await this.auth.consumeNetworkAction(session, commandHash, proof);
      const state = await this.load();
      if (["routes", "attest", "reinstate", "remove", "leave"].includes(command.operation) && "networkId" in command && command.networkId !== (state.membership?.manifest.id ?? "")) throw new HubError("network_identity_mismatch", 403);
      let proposal: SignedNetworkProposal | undefined, departure: SignedNetworkManifest | undefined;
      let dissolution: NetworkCommandResult["dissolution"];
      if (command.operation === "create" || command.operation === "create-workspace") {
        const workspace = command.operation === "create-workspace";
        if (workspace && !(await this.auth.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("local_controller_required", 403);
        if (state.membership) throw new HubError("network_already_joined", 409);
        const genesisNonce = randomBytes(32).toString("base64url");
        const originals = (await this.originals(state)).filter(device => !workspace || device.scope === "host");
        const manifest: NetworkManifest = { v: workspace ? 3 : 2, id: networkId(this.auth.publicKey, genesisNonce), name: command.name, authorityKey: this.auth.publicKey, genesisNonce, revision: 0,
          hosts: [{ ...this.host(state, name), ...(workspace ? { workspaceRoutes: this.workspaceRoutes(state), workspaceSharing: command.shareHost ?? true } : {}) }], devices: originals.map(device => ({ ...device, memberId: networkMemberId(this.auth.publicKey, device.id), originHost: this.auth.publicKey, attestedBy: this.auth.publicKey, revoked: false })), revokedMembers: [], blockedBindings: [], blockedKeys: [], pendingProposals: [], cancelledProposals: [] };
        state.membership = this.sign(manifest); state.lastSyncedAt = this.now(); state.waiting = false; delete state.lastSyncError;
        this.recordPeerCapabilities(state, manifest);
        delete state.proposal; delete state.accepted;
      } else if (command.operation === "routes") {
        state.routes = command.routes;
        if (state.membership?.manifest.authorityKey === this.auth.publicKey) await this.refreshAuthority(state, name, revoked);
        else if (state.membership) state.waiting = true;
      } else if (command.operation === "propose-workspace") {
        if (!(await this.auth.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("local_controller_required", 403);
        if (command.authorityKey === this.auth.publicKey) throw new HubError("network_invalid_destination", 409);
        const current = state.membership?.manifest;
        if (current && (current.v !== 3 || current.id !== command.networkId || current.authorityKey !== command.authorityKey))
          throw new HubError("network_already_joined", 409);
        if (state.retiredNetworks.includes(command.networkId)) throw new HubError("network_retired", 403);
        parsePublicKey(command.authorityKey); parsePublicKey(command.sharing.deviceKey);
        const host = this.descriptor(state, name);
        if (!host.routes.length) throw new HubError("workspace_sharing_route_required", 409);
        const prior = state.proposal?.proposal;
        if (prior?.v === 2 && prior.expiresAt > this.now() && prior.networkId === command.networkId && prior.authorityKey === command.authorityKey
          && same(prior.workspaceSharing, command.sharing) && same(prior.host, host) && state.workspaceProposalKey?.nonce === prior.nonce) proposal = state.proposal;
        else {
          const nonce = randomBytes(32).toString("base64url");
          const keys = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" } });
          const admissionKey = keys.publicKey.toString("base64");
          const unsigned = { v: 2 as const, host, networkId: command.networkId, authorityKey: command.authorityKey,
            workspaceSharing: command.sharing, nonce, expiresAt: this.now() + REQUEST_MS, admissionKey };
          proposal = { proposal: unsigned, signature: this.auth.signNetworkProposal(unsigned) };
          state.proposal = proposal;
          state.workspaceProposalKey = { nonce, publicKey: admissionKey, signingKey: keys.privateKey.toString("base64") };
        }
      } else if (command.operation === "propose") {
        if (state.imported[session.deviceId]) throw new HubError("network_local_owner_required", 403);
        if (state.membership?.manifest.v === 3) throw new HubError("workspace_host_admission_required", 403);
        if (command.authorityKey === this.auth.publicKey) throw new HubError("network_invalid_destination", 409);
        const ownMember = state.membership?.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
        const recoveringRemoved = !!command.recover && state.membership?.manifest.id === command.networkId && !!ownMember?.revoked;
        if (state.membership && !recoveringRemoved && (state.membership.manifest.authorityKey !== this.auth.publicKey || state.membership.manifest.hosts.some(host => host.publicKey !== this.auth.publicKey && !host.revoked && (host.state === "active" || host.expiresAt! > this.now())))) throw new HubError("network_already_joined", 409);
        const targetGen = command.generation ?? 1;
        const minGen = Math.max(
          maxRevokedHostGeneration(state.revokedHosts, command.networkId, this.auth.publicKey),
          ownMember?.revoked && state.membership?.manifest.id === command.networkId ? hostGeneration(ownMember) : 0,
        );
        if ((state.retiredNetworks.includes(command.networkId) || minGen > 0) && !command.recover) throw new HubError("network_retired", 403);
        if (targetGen <= minGen) throw new HubError("network_retired", 403);
        if (recoveringRemoved) await this.leave(state, revoked);
        parsePublicKey(command.authorityKey);
        const descriptor = targetGen > 1 ? { ...this.descriptor(state, name), generation: targetGen } : this.descriptor(state, name);
        const unsigned = { v: 1 as const, host: descriptor, devices: await this.originals(state, undefined, targetGen), networkId: command.networkId,
          authorityKey: command.authorityKey, seenManifestHash: command.seenManifestHash, nonce: randomBytes(32).toString("base64url"), expiresAt: this.now() + REQUEST_MS };
        proposal = { proposal: unsigned, signature: this.auth.signNetworkProposal(unsigned) }; state.proposal = proposal;
      } else if (command.operation === "admit") {
        const manifest = structuredClone(this.authority(state)), signed = command.proposal, proposed = signed.proposal;
        if (manifest.v === 3 || proposed.v !== 1) throw new HubError("workspace_host_admission_required", 403);
        if (manifest.v < 2 || proposed.host.protocol !== 2) throw new HubError("network_upgrade_required", 409);
        if (proposed.networkId !== manifest.id || proposed.authorityKey !== this.auth.publicKey || proposed.host.publicKey === this.auth.publicKey) throw new HubError("network_identity_mismatch", 403);
        this.validDeadline(proposed.expiresAt);
        if (!verify(null, Buffer.from(networkProposalProof(proposed)), parsePublicKey(proposed.host.publicKey), Buffer.from(signed.signature, "base64"))) throw new HubError("network_signature_invalid", 403);
        const digest = hashSecret(networkCanonical(signed)), prior = state.admissions.find(item => item.nonce === proposed.nonce);
        if (prior && prior.digest !== digest) throw new HubError("network_request_replayed", 403);
        if (!prior) {
          if (proposed.seenManifestHash !== hashSecret(networkCanonical(manifest))) throw new HubError("network_review_changed", 409);
          if (manifest.cancelledProposals?.some(item => item.host === proposed.host.publicKey && item.nonce === proposed.nonce)) throw new HubError("network_proposal_cancelled", 409);
          const existing = manifest.hosts.find(host => host.publicKey === proposed.host.publicKey);
          if (existing?.state === "active" && !existing.revoked) throw new HubError("network_host_already_joined", 409);
          const existingGen = existing ? hostGeneration(existing) : 1, targetGen = proposed.host.generation ?? 1;
          const maxRevoked = maxRevokedHostGeneration(state.revokedHosts, manifest.id, proposed.host.publicKey);
          if (existing?.revoked) {
            if (existing.reinstated !== existingGen + 1 || targetGen !== existing.reinstated || targetGen <= maxRevoked) throw new HubError("network_host_removed", 403);
          } else if (existing?.state === "pending") {
            if (targetGen !== existingGen || targetGen <= maxRevoked) throw new HubError("network_host_removed", 403);
          } else {
            if (targetGen !== 1 || maxRevoked > 0) throw new HubError("network_host_removed", 403);
          }
          if (manifest.hosts.filter(host => host.state === "pending" && !host.revoked && host.expiresAt! > this.now() && host.publicKey !== proposed.host.publicKey).length >= 16) throw new HubError("network_pending_limit", 409);
          this.rememberPending(manifest, proposed.host.publicKey, proposed.nonce, proposed.expiresAt, targetGen);
          if (existing?.state === "pending" && !existing.revoked && existing.proposalNonce !== proposed.nonce) {
            this.rememberPending(manifest, existing.publicKey, existing.proposalNonce!, existing.expiresAt!, existingGen);
            this.cancelPending(manifest, existing.publicKey, existing.proposalNonce!);
          }
          const pending: NetworkHost = { ...proposed.host, state: "pending", revoked: false, proposalNonce: proposed.nonce, expiresAt: proposed.expiresAt };
          if (existing) { Object.assign(existing, pending); delete existing.reinstated; } else manifest.hosts.push(pending);
          // Validate the reviewed devices now, without making a pending host or
          // any of its devices usable before the host's signed commit arrives.
          const checked = structuredClone(manifest), checkedHost = checked.hosts.find(host => host.publicKey === pending.publicKey)!;
          checkedHost.state = "active"; delete checkedHost.proposalNonce; delete checkedHost.expiresAt;
          this.publish(checked, proposed.host, proposed.devices);
          this.applyTombstones(state, manifest); this.next(state, manifest);
          state.admissions = this.memo(state.admissions, { nonce: proposed.nonce, digest, expiresAt: proposed.expiresAt });
        }
      } else if (command.operation === "join" || command.operation === "join-workspace") {
        if (state.imported[session.deviceId]) throw new HubError("network_local_owner_required", 403);
        const signed = this.verifyMembership(command.membership), manifest = signed.manifest;
        const workspace = command.operation === "join-workspace";
        if (workspace !== (manifest.v === 3)) throw new HubError("workspace_host_admission_required", 403);
        if (workspace && !(await this.auth.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("local_controller_required", 403);
        const proposed = state.proposal?.proposal;
        if (!proposed) {
          this.active(state, true);
          if (!state.accepted || state.accepted.nonce !== command.nonce || state.accepted.networkId !== manifest.id || state.accepted.authorityKey !== manifest.authorityKey || state.membership?.manifest.id !== manifest.id) throw new HubError("network_proposal_missing", 409);
        } else {
          this.validDeadline(proposed.expiresAt);
          if (proposed.nonce !== command.nonce || proposed.networkId !== manifest.id || proposed.authorityKey !== manifest.authorityKey) throw new HubError("network_proposal_mismatch", 403);
          const own = manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
          if (!own || own.revoked || own.state !== "pending" || own.proposalNonce !== proposed.nonce || own.expiresAt !== proposed.expiresAt || !same({ publicKey: own.publicKey, name: own.name, routes: own.routes, ...(own.protocol ? { protocol: own.protocol } : {}), ...(own.generation ? { generation: own.generation } : {}) }, proposed.host)) throw new HubError("network_proposal_mismatch", 403);
          const minGen = maxRevokedHostGeneration(state.revokedHosts, manifest.id, this.auth.publicKey);
          const recovering = !workspace && (state.retiredNetworks.includes(manifest.id) || minGen > 0);
          if (recovering && !(hostGeneration(own) > Math.max(1, minGen) && (proposed.host.generation ?? 1) === hostGeneration(own))) throw new HubError("network_retired", 403);
          if (recovering) {
            state.retiredNetworks = state.retiredNetworks.filter(item => item !== manifest.id);
            state.retiredAccessNetworks = state.retiredAccessNetworks.filter(item => item !== manifest.id);
          }
          if (workspace && (proposed.v !== 2 || proposed.workspaceSharing.workspaceName !== manifest.name || !same(own.workspaceAdmission,
            { nonce: proposed.nonce, deviceId: proposed.workspaceSharing.deviceId, deviceKey: proposed.workspaceSharing.deviceKey, admissionKey: proposed.admissionKey }))) throw new HubError("workspace_sharing_mismatch", 403);
          if (!workspace && proposed.v !== 1) throw new HubError("workspace_sharing_mismatch", 403);
          if (workspace && state.retiredNetworks.includes(manifest.id)) throw new HubError("network_retired", 403);
          const actor = workspace ? await this.auth.validateSessionInTransaction(session) : undefined;
          if (proposed.v === 2 && proposed.admissionKey) {
            if (state.workspaceProposalKey?.nonce !== proposed.nonce || state.workspaceProposalKey.publicKey !== proposed.admissionKey) throw new HubError("workspace_host_admission_required", 403);
            state.workspaceAdmissionKey = state.workspaceProposalKey;
          }
          if (workspace && state.membership) await this.importMembership(state, signed, revoked);
          else {
            if (workspace) await this.retireSupersededAccess(state, manifest, own, revoked);
            state.revokedMembers = []; state.membership = signed; this.rememberTombstones(state, manifest);
          }
          state.accepted = { nonce: command.nonce, networkId: manifest.id, authorityKey: manifest.authorityKey,
            ...(actor ? { controller: { id: actor.id, publicKey: actor.public_key } } : {}) };
          delete state.proposal; delete state.workspaceProposalKey; delete state.lastSyncError; state.lastSyncedAt = this.now(); state.waiting = true;
        }
        if (state.membership!.manifest.hosts.find(host => host.publicKey === this.auth.publicKey)?.state === "pending") outgoing = { state: structuredClone(state), request: await this.request(state, name) };
      } else if (command.operation === "attest") {
        const manifest = this.active(state);
        if (manifest.authorityKey === this.auth.publicKey) {
          await this.refreshAuthority(state, name, revoked);
          const next = structuredClone(this.authority(state));
          this.attest(next, this.auth.publicKey, session.deviceId, command.device, command.expectedAdmissionNonce); this.applyTombstones(state, next); this.next(state, next);
          await this.materialize(state, revoked);
        } else outgoing = { state: structuredClone(state), request: await this.request(state, name, { sourceDeviceId: session.deviceId, device: command.device, expectedAdmissionNonce: command.expectedAdmissionNonce, statement, proof: proof! }) };
      } else if (command.operation === "reinstate") {
        const manifest = structuredClone(this.authority(state));
        if (manifest.v === 3) throw new HubError("workspace_host_admission_required", 403);
        if (command.publicKey === this.auth.publicKey) throw new HubError("network_cannot_reinstate_authority", 409);
        const host = manifest.hosts.find(item => item.publicKey === command.publicKey);
        if (!host) throw new HubError("network_host_missing", 404);
        if (!host.revoked) throw new HubError("network_host_not_revoked", 409);
        const currentGen = hostGeneration(host);
        if (command.expectedGeneration !== undefined && command.expectedGeneration !== currentGen) throw new HubError("network_host_state_changed", 409);
        if (command.seenManifestHash !== undefined && command.seenManifestHash !== hashSecret(networkCanonical(manifest))) throw new HubError("network_review_changed", 409);
        this.requireRecoveryPeersReady(state, manifest);
        if (host.reinstated !== currentGen + 1) {
          host.reinstated = currentGen + 1;
          const blockedKeys = new Set(manifest.blockedKeys ?? []);
          for (const device of manifest.devices) {
            if (device.revoked && (
              device.host === host.publicKey && (device.host !== device.originHost || device.scope !== "host")
              || (device.originHost === host.publicKey || device.attestedBy === host.publicKey) && device.host !== device.originHost
            )) {
              blockedKeys.add(hashSecret(device.publicKey));
            }
          }
          manifest.blockedKeys = [...blockedKeys].sort();
          this.applyTombstones(state, manifest); this.next(state, manifest); await this.materialize(state, revoked);
        }
      } else if (command.operation === "remove") {
        const manifest = structuredClone(this.authority(state));
        if (command.publicKey === this.auth.publicKey) throw new HubError("network_cannot_remove_authority", 409);
        const host = manifest.hosts.find(item => item.publicKey === command.publicKey);
        if (!host) throw new HubError("network_host_missing", 404);
        if (manifest.v < 2) throw new HubError("network_upgrade_required", 409);
        if (host.state !== command.expectedState) throw new HubError("network_host_state_changed", 409);
        if (host.state === "pending") throw new HubError("network_pending_requires_local_cancel", 409);
        if (manifest.v === 3) {
          const actor = await this.auth.validateSessionInTransaction(session);
          const controller = (await this.auth.localDesktopControllersInTransaction()).get(actor.id) === actor.public_key;
          if (!controller && !(await this.workspaceAccessInTransaction({ deviceId: actor.id, publicKey: actor.public_key })).canInvite)
            throw new HubError("workspace_invitation_authority_required", 403);
          if (host.workspaceAdmission?.nonce !== command.expectedAdmissionNonce) throw new HubError("network_host_state_changed", 409);
        }
        this.removeHost(manifest, host); this.forgetPeerCapabilities(state, manifest.id, host.publicKey); this.applyTombstones(state, manifest); this.next(state, manifest);
        await this.cacheRemoval(state.membership!, host); await this.materialize(state, revoked);
      } else if (command.operation === "edit-workspace-route") {
        const manifest = structuredClone(this.authority(state));
        if (manifest.v !== 3 || manifest.id !== command.networkId) throw new HubError("network_identity_mismatch", 403);
        const actor = await this.auth.validateSessionInTransaction(session);
        if (!(await this.workspaceAccessInTransaction({ deviceId: actor.id, publicKey: actor.public_key })).canInvite)
          throw new HubError("workspace_invitation_authority_required", 403);
        const host = manifest.hosts.find(candidate => candidate.publicKey === command.host && candidate.state === "active" && !candidate.revoked);
        if (!host || manifest.revision !== command.revision) throw new HubError("network_host_state_changed", 409);
        const old = host.workspaceRouteEdits?.routes ?? [];
        if (command.remove && !old.some(route => route.url === command.remove)) throw new HubError("workspace_route_not_editable", 409);
        const addition = command.add?.attestation;
        if (command.add && addition && (addition.host !== host.publicKey || addition.networkId !== manifest.id
          || addition.admissionNonce !== host.workspaceAdmission?.nonce
          || addition.expiresAt <= this.now() || addition.expiresAt > this.now() + REQUEST_MS
          || !verifyAdmission(host.publicKey, workspaceRouteProof(addition), command.add.signature)))
          throw new HubError("workspace_route_proof_invalid", 403);
        const routes = old.filter(route => route.url !== command.remove && route.url !== addition?.route.url);
        if (addition) routes.push(addition.route);
        const parsed = workspaceRoutesSchema.safeParse(routes);
        if (!parsed.success) throw new HubError("workspace_route_limit", 409);
        if (!same(old, parsed.data)) {
          host.workspaceRouteEdits = { routes: parsed.data, revision: manifest.revision + 1 };
          this.next(state, manifest);
        }
      } else if (command.operation === "dissolve-workspace") {
        const manifest = this.authority(state);
        if (manifest.v !== 3 || manifest.id !== command.networkId) throw new HubError("network_identity_mismatch", 403);
        const actor = await this.auth.validateSessionInTransaction(session);
        if (!(await this.workspaceAccessInTransaction({ deviceId: actor.id, publicKey: actor.public_key })).canInvite)
          throw new HubError("workspace_invitation_authority_required", 403);
        await this.requireSingletonDeparture(manifest);
        const receipt = { networkId: manifest.id, authorityKey: manifest.authorityKey, nonce: statement.nonce };
        dissolution = { dissolution: receipt, signature: this.auth.signWorkspaceDissolution(receipt) };
        await this.leave(state, revoked);
      } else {
        const own = state.membership?.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
        if (state.membership && state.membership.manifest.v < 2) throw new HubError("network_upgrade_required", 409);
        if ((own?.state ?? "standalone") !== command.expectedState) throw new HubError("network_host_state_changed", 409);
        if (own?.state === "pending" && this.pendingExchanges) throw new HubError("network_join_in_progress", 409);
        if (state.membership?.manifest.v === 3 && own?.state === "pending" && !(await this.auth.localDesktopControllersInTransaction()).has(session.deviceId))
          throw new HubError("local_controller_required", 403);
        if (state.imported[session.deviceId]) throw new HubError("network_local_owner_required", 403);
        if (state.membership?.manifest.authorityKey === this.auth.publicKey) await this.requireSingletonDeparture(state.membership.manifest);
        if (own?.state === "active" && state.membership!.manifest.authorityKey === this.auth.publicKey && !(await this.auth.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("network_local_desktop_required", 409);
        if (own?.state === "pending" && !own.revoked && ownsAdmission(state, own)) outgoing = { state: structuredClone(state), request: await this.request(state, name, undefined, "cancel") };
        else if (own?.state === "active" && !own.revoked && ownsAdmission(state, own) && state.membership!.manifest.authorityKey !== this.auth.publicKey) outgoing = { state: structuredClone(state), request: await this.request(state, name, undefined, "retire") };
        else { departure = own?.revoked ? state.membership : undefined; await this.leave(state, revoked); }

      }
      if (outgoing) {
        const row = await this.auth.validateSessionInTransaction(session), manifest = state.membership!.manifest;
        state.intents = Object.fromEntries(Object.entries(state.intents).filter(([, value]) => value.expiresAt > this.now()));
        if (Object.keys(state.intents).length >= 64) throw new HubError("network_request_limit", 429);
        intentNonce = statement.nonce;
        const ownHost = manifest.hosts.find(host => host.publicKey === this.auth.publicKey), ownGen = hostGeneration(ownHost ?? {});
        state.intents[intentNonce] = { networkId: manifest.id, authorityKey: manifest.authorityKey, deviceId: session.deviceId, devicePublicKey: row.public_key,
          memberId: manifest.devices.find(binding => binding.host === this.auth.publicKey && binding.id === session.deviceId && deviceGeneration(binding) >= ownGen)?.memberId ?? networkMemberId(this.auth.publicKey, session.deviceId, ownGen), commandHash, expiresAt: statement.expiresAt };
      }
      await this.save(state);
      return { view: this.asView(state, name, includeCapabilities), ...(proposal ? { proposal } : {}), ...(state.membership || departure ? { membership: state.membership ?? departure } : {}), ...(dissolution ? { dissolution } : {}) };
    });
    this.auth.notifyRevokedDevices(revoked);
    if (!outgoing) return result;
    const returned = await this.exchange(outgoing.state, outgoing.request);
    const afterRevoked: string[] = []; let denied = false;
    const final = await this.store.db.transaction(async () => {
      await validate?.();
      this.checkOpen(); const row = await this.auth.validateSessionInTransaction(session); await this.store.requireOwner(session.userId);
      const state = await this.load(), manifest = command.operation === "leave" ? state.membership?.manifest : this.active(state, true), intent = state.intents[intentNonce!];
      if (!manifest) throw new HubError("network_not_joined", 409);
      if (!intent || intent.expiresAt <= this.now() || intent.deviceId !== session.deviceId || intent.devicePublicKey !== row.public_key || intent.networkId !== manifest.id || intent.authorityKey !== manifest.authorityKey || intent.commandHash !== hashSecret(networkCanonical(command))) throw new HubError("network_intent_expired", 403);
      if (command.operation === "leave") {
        const own = returned.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
        const cancelled = command.expectedState === "pending" && own?.state === "pending" && own.proposalNonce === outgoing!.request.request.cancel
          && own.expiresAt === 1 && returned.manifest.cancelledProposals?.some(item => item.host === own.publicKey && item.nonce === own.proposalNonce);
        const retired = command.expectedState === "active" && own?.revoked;
        if (!(cancelled || retired) || returned.manifest.id !== manifest.id || returned.manifest.authorityKey !== manifest.authorityKey) throw new HubError("network_host_state_changed", 409);
        if (retired) this.rememberTombstones(state, returned.manifest);
        await this.leave(state, afterRevoked);
      } else {
        await this.importMembership(state, returned, afterRevoked);
        const binding = state.membership!.manifest.devices.find(device => device.host === this.auth.publicKey && device.id === session.deviceId);
        denied = command.operation === "join-workspace"
          ? (await this.auth.localDesktopControllersInTransaction()).get(session.deviceId) !== row.public_key
          : !binding || binding.revoked || binding.memberId !== intent.memberId || !!(await this.store.db.get<Device>("SELECT * FROM devices WHERE id=?", [session.deviceId]))?.revoked;
      }
      delete state.intents[intentNonce!];
      await this.save(state);
      return { view: this.asView(state, name, includeCapabilities), ...(state.membership ? { membership: state.membership } : command.operation === "leave" && command.expectedState === "active" ? { membership: returned } : {}) };
    });
    this.auth.notifyRevokedDevices(afterRevoked);
    if (denied) throw new HubError("device_revoked", 401);
    return final;
  }
  /** A removal is applied once. A later local pairing is a new grant and must
   * survive re-reading the same receipt or clearing the removed network. */
  private async retireLocalAccess(state: NetworkState, generation: string, revoked: string[]): Promise<void> {
    if (state.retiredAccessNetworks.includes(generation)) return;
    const trusted = await this.auth.localDesktopControllersInTransaction();
    const rows = await this.store.db.all<Device>("SELECT * FROM devices WHERE revoked=0");
    for (const row of rows) if (trusted.get(row.id) !== row.public_key) await this.revokeRow(row.id, revoked);
    await this.store.db.run("DELETE FROM pairing_requests WHERE status IN ('pending','workspace-pending')");
    state.retiredAccessNetworks.push(generation);
  }
  private async retireSupersededAccess(state: NetworkState, manifest: NetworkManifest, own: NetworkHost, revoked: string[]): Promise<void> {
    for (const { host, nonce } of manifest.retiredAdmissions ?? []) {
      if (host === own.publicKey && nonce !== own.workspaceAdmission?.nonce) await this.retireLocalAccess(state, `${manifest.id}:${nonce}`, revoked);
    }
  }
  private requireDepartureReady(manifest: NetworkManifest, departing: string): void {
    const remaining = new Set(manifest.hosts.filter(host => host.publicKey !== departing && host.state === "active" && !host.revoked).map(host => host.publicKey));
    if (!remaining.size) return; // Explicitly dissolving a singleton network.
    const continued = new Set(manifest.devices.filter(device => !device.revoked && remaining.has(device.host)).map(device => device.memberId));
    for (const device of manifest.devices) if (device.host === departing && !device.revoked && (device.scope === undefined || device.scope === "network" && !continued.has(device.memberId))) throw new HubError("network_devices_not_ready", 409);
  }
  private async hasPendingHostApproval(manifest: NetworkManifest): Promise<boolean> {
    return manifest.v === 3 && this.auth.hasPendingWorkspaceHostInTransaction({
      networkId: manifest.id, networkName: manifest.name, authorityKey: manifest.authorityKey,
    });
  }
  private async requireSingletonDeparture(manifest: NetworkManifest): Promise<void> {
    if (manifest.hosts.some(host => host.publicKey !== this.auth.publicKey && !host.revoked && (host.state === "active" || (host.expiresAt ?? 0) > this.now())))
      throw new HubError("network_authority_has_peers", 409);
    if (await this.hasPendingHostApproval(manifest))
      throw new HubError("workspace_pending_host_approval", 409);
  }
  private async leave(state: NetworkState, revoked: string[]): Promise<void> {
    const manifest = state.membership?.manifest, own = manifest?.hosts.find(host => host.publicKey === this.auth.publicKey);
    if (manifest && own?.state === "active") {
      await this.retireLocalAccess(state, retiredAccess(manifest, own), revoked);
      if (manifest.v < 3 || !own.workspaceAdmission) state.retiredNetworks = [...new Set([...state.retiredNetworks, manifest.id])];
      if (manifest.v < 3 || !own.workspaceAdmission) state.revokedHosts = [...new Set([...state.revokedHosts, revokedHostKey(manifest.id, this.auth.publicKey, hostGeneration(own))])];
    }
    if (state.membership) this.forgetPeerCapabilities(state, state.membership.manifest.id);
    delete state.membership; delete state.proposal; delete state.accepted; delete state.workspaceSharing;
    delete state.workspaceRevocation;
    delete state.workspaceProposalKey; delete state.workspaceAdmissionKey;
    state.revokedMembers = []; state.admissions = []; state.peers = []; state.proofs = []; state.intents = {}; state.lastSyncedAt = 0; state.waiting = false; delete state.lastSyncError;
  }
  private rememberRetiredAdmission(manifest: NetworkManifest, host: NetworkHost, revision: number): void {
    const grant = host.workspaceAdmission;
    if (!grant) return;
    manifest.retiredAdmissions ??= [];
    if (!manifest.retiredAdmissions.some(item => item.host === host.publicKey && item.nonce === grant.nonce))
      manifest.retiredAdmissions.push({ host: host.publicKey, nonce: grant.nonce, revision });
  }
  private removeHost(manifest: NetworkManifest, host: NetworkHost): void {
    const retirementRevision = host.revoked ? manifest.revision : manifest.revision + 1;
    host.revoked = true;
    delete host.reinstated;
    if (manifest.v !== 3) return;
    this.rememberRetiredAdmission(manifest, host, retirementRevision);
    const revoked = new Set(manifest.revokedMembers);
    for (const device of manifest.devices) if (deviceBoundToHost(device, host)) revoked.add(device.memberId);
    manifest.revokedMembers = [...revoked];
  }
  private rememberPending(manifest: NetworkManifest, host: string, nonce: string, expiresAt: number, generation = 1): void {
    manifest.pendingProposals ??= [];
    const prior = manifest.pendingProposals.find(item => item.host === host && item.nonce === nonce);
    if (!prior) manifest.pendingProposals.push({ host, nonce, expiresAt, ...(generation > 1 ? { generation } : {}) });
    else if (expiresAt !== 1 && prior.expiresAt !== expiresAt || (prior.generation ?? 1) !== generation) throw new HubError("network_proposal_mismatch", 409);
  }
  private cancelPending(manifest: NetworkManifest, host: string, nonce: string): void {
    manifest.cancelledProposals ??= [];
    if (!manifest.cancelledProposals.some(item => item.host === host && item.nonce === nonce)) manifest.cancelledProposals.push({ host, nonce });
  }
  private validDeadline(expiresAt: number) {
    if (expiresAt <= this.now() || expiresAt > this.now() + REQUEST_MS + 60_000) throw new HubError("network_request_expired", 403);
  }
  private memo(items: NetworkState["peers"], item: NetworkState["peers"][number]) {
    const next = items.filter(value => value.expiresAt > this.now());
    // 32 hosts polling every five seconds need nearly 2,000 live peer nonces.
    if (next.length >= 4096) throw new HubError("network_request_limit", 429);
    return [...next, item];
  }
  private removalKey(network: string, host: string, identity?: string | number): string {
    return `private-network:removed:${network}:${hashSecret(host)}${identity && identity !== 1 ? `:${identity}` : ""}`;
  }
  private async cacheRemoval(signed: SignedNetworkManifest, host: NetworkHost): Promise<void> {
    await this.store.db.run("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)", [this.removalKey(signed.manifest.id, host.publicKey, host.workspaceAdmission?.nonce ?? hostGeneration(host)), JSON.stringify(signed)]);
  }
  private async removedResponse(current: SignedNetworkManifest, host: string, known?: SignedNetworkManifest, admissionNonce?: string): Promise<SignedNetworkManifest> {
    const currentHost = current.manifest.hosts.find(item => item.publicKey === host);
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [this.removalKey(current.manifest.id, host, admissionNonce ?? hostGeneration(currentHost ?? {}))]);
    const cached = row ? this.verifyMembership(JSON.parse(row.value)) : undefined;
    if (cached && cached.manifest.revision >= (known?.manifest.revision ?? 0)) return cached;
    if (!known || !known.manifest.hosts.some(item => item.publicKey === host)) throw new HubError("network_host_removed", 403);
    // After restoring a root, the historical receipt may be missing or older
    // than the peer's branch. Only reveal rows this peer already demonstrably
    // knew, plus their current revocations. Never reveal newly joined members.
    const safe = structuredClone(known.manifest), present = current.manifest;
    if (present.v >= 2) { safe.v = present.v; for (const item of safe.hosts) if (!item.revoked && item.state === "active") item.protocol = 2; }
    const hostMap = new Map(present.hosts.map(item => [item.publicKey, item]));
    const deviceMap = new Map(present.devices.map(item => [networkBindingKey(item.host, item.id), item]));
    const members = new Set(safe.devices.map(item => item.memberId)), keys = new Set(safe.devices.map(item => hashSecret(item.publicKey)));
    const slots = new Set(safe.devices.map(item => networkBindingKey(item.host, item.id)));
    safe.revokedMembers = [...new Set([...safe.revokedMembers, ...present.revokedMembers.filter(id => members.has(id))])].sort();
    safe.blockedKeys = [...new Set([...(safe.blockedKeys ?? []), ...(present.blockedKeys ?? []).filter(key => keys.has(key))])].sort();
    const blocked = new Map([...safe.blockedBindings, ...present.blockedBindings.filter(item => slots.has(networkBindingKey(item.host, item.id)))].map(item => [networkBindingKey(item.host, item.id), item]));
    safe.blockedBindings = [...blocked.values()];
    for (const item of safe.hosts) if (hostMap.get(item.publicKey)?.revoked || item.publicKey === host) item.revoked = true;
    const removed = new Set(safe.hosts.filter(item => item.revoked).map(item => item.publicKey)), revokedMembers = new Set(safe.revokedMembers), blockedKeys = new Set(safe.blockedKeys);
    for (const item of safe.devices) { const currentScope = deviceMap.get(networkBindingKey(item.host, item.id))?.scope; if (!item.scope && currentScope) item.scope = currentScope; }
    for (const item of safe.devices) if (deviceMap.get(networkBindingKey(item.host, item.id))?.revoked || revokedMembers.has(item.memberId)
      || networkDeviceRetiredByHosts(item, removed) || blocked.has(networkBindingKey(item.host, item.id)) || blockedKeys.has(hashSecret(item.publicKey))) item.revoked = true;
    const retired = present.retiredAdmissions?.find(item => item.host === host && item.nonce === admissionNonce);
    if (retired) {
      const history = safe.retiredAdmissions ??= [];
      if (!history.some(item => item.host === host && item.nonce === admissionNonce)) history.push(retired);
    }
    safe.revision = Math.max(safe.revision + (admissionNonce ? 1 : 0), retired?.revision ?? present.revision);
    return this.sign(safe);
  }
  private forwardedProof(state: NetworkState, manifest: NetworkManifest, request: NetworkPeerRequest): void {
    const { sourceDeviceId, device, expectedAdmissionNonce, statement, proof } = request.attest!;
    const source = manifest.devices.find(binding => binding.host === request.publicKey && binding.id === sourceDeviceId && !binding.revoked);
    const target = hashSecret(networkCanonical({ operation: "attest", networkId: manifest.id, device, expectedAdmissionNonce }));
    if (!source || statement.hubPublicKey !== request.publicKey || statement.deviceId !== sourceDeviceId || statement.action.operation !== "network"
      || statement.action.target !== target || statement.targetDigest !== target || proof.nonce !== statement.nonce
      || statement.hubPublicKey.length !== 60 || statement.sessionHash.length !== 64 || statement.nonce.length !== 43 || proof.signature.length !== 88
      || statement.expiresAt <= this.now() || statement.expiresAt > this.now() + 90_000
      || !verify(null, Buffer.from(deviceActionProofText(statement)), parsePublicKey(source.publicKey), Buffer.from(proof.signature, "base64"))) throw new HubError("network_source_proof_invalid", 403);
    const nonce = networkBindingKey(request.publicKey, statement.nonce);
    if (state.proofs.some(item => item.nonce === nonce)) throw new HubError("network_request_replayed", 403);
    state.proofs = this.memo(state.proofs, { nonce, digest: hashSecret(networkCanonical(request.attest)), expiresAt: statement.expiresAt });
  }
  private checkPeerAdmission(request: NetworkPeerRequest, host: NetworkHost): void {
    const grant = host.workspaceAdmission, proof = request.admissionProof;
    if (!grant?.admissionKey && !proof) return;
    if (!grant?.admissionKey || !proof || proof.nonce !== grant.nonce
      || !verifyAdmission(grant.admissionKey, peerAdmissionText(request, proof.nonce), proof.signature))
      throw new HubError("workspace_host_admission_required", 403);
  }
  async peer(raw: unknown, _source: string): Promise<SignedNetworkManifest> {
    this.checkOpen();
    const signed = signedNetworkPeerRequestSchema.parse(raw), request = signed.request, { name } = await this.profile.read(), revoked: string[] = [];
    if (!same(signed, raw)) throw new HubError("network_noncanonical", 400);
    this.validDeadline(request.expiresAt);
    if (request.host.publicKey !== request.publicKey || !verify(null, Buffer.from(networkPeerProof(request)), parsePublicKey(request.publicKey), Buffer.from(signed.signature, "base64"))) throw new HubError("network_signature_invalid", 403);
    const result = await this.store.db.transaction(async () => {
      this.checkOpen(); this.validDeadline(request.expiresAt);
      const state = await this.load(); let manifest = structuredClone(this.authority(state)), sameRevisionFork = false;
      let known: SignedNetworkManifest | undefined;
      if (request.networkId !== manifest.id) throw new HubError("network_identity_mismatch", 403);
      if (request.known) {
        known = this.verifyMembership(request.known);
        if (known.manifest.id !== manifest.id || known.manifest.authorityKey !== this.auth.publicKey) throw new HubError("network_identity_mismatch", 403);
      }
      const currentIssuer = manifest.hosts.find(host => host.publicKey === request.publicKey);
      const knownIssuer = known?.manifest.hosts.find(host => host.publicKey === request.publicKey);
      if (currentIssuer?.workspaceAdmission || knownIssuer?.workspaceAdmission || request.admissionProof) {
        if (!knownIssuer?.workspaceAdmission) throw new HubError("workspace_host_admission_required", 403);
        this.checkPeerAdmission(request, knownIssuer);
        const nonce = knownIssuer.workspaceAdmission.nonce;
        const retired = manifest.retiredAdmissions?.some(item => item.host === request.publicKey && item.nonce === nonce);
        if (retired || currentIssuer?.revoked && currentIssuer.workspaceAdmission?.nonce === nonce)
          return this.removedResponse(state.membership!, request.publicKey, known, nonce);
        if (currentIssuer?.workspaceAdmission && currentIssuer.workspaceAdmission.nonce !== nonce
          && !known?.manifest.retiredAdmissions?.some(item => item.host === request.publicKey && item.nonce === currentIssuer.workspaceAdmission!.nonce))
          throw new HubError("workspace_host_admission_required", 403);
      }
      if (known) {
        sameRevisionFork = known.manifest.revision === manifest.revision && !same(known.manifest, manifest);
        if (!same(known.manifest, manifest)) manifest = this.reconcile(manifest, known.manifest);
      }
      this.applyTombstones(state, manifest);
      const issuer = manifest.hosts.find(host => host.publicKey === request.publicKey);
      if (!issuer) throw new HubError("network_host_removed", 403);
      this.checkPeerAdmission(request, issuer);
      if (issuer.revoked) {
        this.next(state, manifest, sameRevisionFork); await this.materialize(state, revoked); await this.save(state);
        return this.removedResponse(state.membership!, issuer.publicKey, known, issuer.workspaceAdmission?.nonce);
      }
      if (manifest.v >= 2 && request.host.protocol !== 2) throw new HubError("network_upgrade_required", 409);
      if (manifestUsesGenerations(manifest) && !request.capabilities?.includes(PRIVATE_NETWORK_RECOVERY_CAPABILITY)) throw new HubError("network_recovery_upgrade_required", 409);
      const digest = hashSecret(networkCanonical(signed)), replayKey = networkBindingKey(request.publicKey, request.nonce), prior = state.peers.find(item => item.nonce === replayKey);
      if (prior) {
        if (prior.digest !== digest) throw new HubError("network_request_replayed", 403);
        return state.membership!;
      }
      // Device IDs are scoped to the signing Hub. Revoked bindings cannot be
      // presented as a new origin or used to revive their member.
      for (const id of request.revoked) {
        const binding = manifest.devices.find(device => device.host === request.publicKey && device.id === id);
        if (!binding) throw new HubError("network_revocation_invalid", 403);
        state.revokedMembers = [...new Set([...state.revokedMembers, binding.memberId])];
        if (!binding.revoked) manifest.blockedKeys = [...new Set([...(manifest.blockedKeys ?? []), hashSecret(binding.publicKey)])].sort();
      }
      this.upgradeProtocol(state, manifest, request.host);
      this.recordPeerCapabilities(state, manifest, { publicKey: request.publicKey, capabilities: request.capabilities });
      if (request.retire) {
        if (manifest.v < 2 || request.host.protocol !== 2) throw new HubError("network_upgrade_required", 409);
        if (issuer.publicKey === manifest.authorityKey || issuer.state !== "active") throw new HubError("network_host_state_changed", 409);
        this.publish(manifest, request.host, request.devices);
        this.applyTombstones(state, manifest);
        this.requireDepartureReady(manifest, issuer.publicKey);
        this.removeHost(manifest, issuer); this.forgetPeerCapabilities(state, manifest.id, issuer.publicKey); this.applyTombstones(state, manifest); this.next(state, manifest, sameRevisionFork);
        await this.cacheRemoval(state.membership!, issuer); await this.materialize(state, revoked);
        state.peers = this.memo(state.peers, { nonce: replayKey, digest, expiresAt: request.expiresAt });
        await this.save(state); return state.membership!;
      }
      if (request.cancel) {
        if (issuer.state !== "pending" || issuer.proposalNonce !== request.cancel) throw new HubError("network_host_state_changed", 409);
        this.rememberPending(manifest, issuer.publicKey, issuer.proposalNonce!, issuer.expiresAt!, hostGeneration(issuer));
        this.cancelPending(manifest, issuer.publicKey, issuer.proposalNonce!); issuer.expiresAt = 1;
        this.next(state, manifest, sameRevisionFork);
        state.peers = this.memo(state.peers, { nonce: replayKey, digest, expiresAt: request.expiresAt });
        await this.save(state); return state.membership!;
      }
      if (issuer.state === "pending") {
        if (!request.commit || request.commit !== issuer.proposalNonce || issuer.expiresAt! <= this.now() || manifest.cancelledProposals?.some(item => item.host === issuer.publicKey && item.nonce === request.commit) || request.attest
          || !same(request.host, { publicKey: issuer.publicKey, name: issuer.name, routes: issuer.routes, ...(issuer.protocol ? { protocol: issuer.protocol } : {}), ...(issuer.generation ? { generation: issuer.generation } : {}) })) throw new HubError("network_commit_invalid", 403);
        if (manifest.v === 3) {
          const grant = issuer.workspaceAdmission;
          if (!grant || grant.nonce !== request.commit || !manifest.devices.some(binding => binding.workspaceInvite && binding.id === grant.deviceId
            && binding.publicKey === grant.deviceKey && !binding.revoked && !state.revokedMembers.includes(binding.memberId))) throw new HubError("workspace_host_admission_required", 403);
          issuer.workspaceSharing = true;
        }
        this.rememberPending(manifest, issuer.publicKey, issuer.proposalNonce!, issuer.expiresAt!, hostGeneration(issuer));
        issuer.state = "active"; delete issuer.proposalNonce; delete issuer.expiresAt;
      }
      if (manifest.v === 3 && request.commit && issuer.workspaceAdmission?.nonce !== request.commit) throw new HubError("network_commit_invalid", 403);
      if (request.workspaceSharing) {
        const sharing = request.workspaceSharing, grant = issuer.workspaceAdmission;
        if (manifest.v !== 3 || !grant || grant.nonce !== sharing.admissionNonce) throw new HubError("workspace_sharing_mismatch", 403);
        if (sharing.revision > (issuer.workspaceSharingRevision ?? 0)) {
          if (sharing.enabled) await this.localRevocations(state, manifest);
          if (sharing.enabled && !manifest.devices.some(binding => binding.workspaceInvite && binding.id === grant.deviceId && binding.publicKey === grant.deviceKey
            && !binding.revoked && !state.revokedMembers.includes(binding.memberId))) throw new HubError("workspace_host_admission_required", 403);
          issuer.workspaceSharing = sharing.enabled;
          issuer.workspaceSharingRevision = sharing.revision;
        } else if (sharing.revision === issuer.workspaceSharingRevision && sharing.enabled !== issuer.workspaceSharing) throw new HubError("workspace_sharing_mismatch", 409);
      }
      this.publish(manifest, request.host, request.devices, request.workspaceRoutes);
      await this.localRevocations(state, manifest);
      this.publish(manifest, this.descriptor(state, name), await this.originals(state, manifest), manifest.v === 3 ? this.workspaceRoutes(state) : undefined);
      this.applyTombstones(state, manifest);
      if (request.attest) {
        const knownIssuer = known?.manifest.hosts.find(host => host.publicKey === issuer.publicKey);
        if (manifest.v === 3 && (issuer.workspaceSharing === false || knownIssuer?.workspaceAdmission?.nonce !== issuer.workspaceAdmission?.nonce
          || knownIssuer?.workspaceSharingRevision !== issuer.workspaceSharingRevision)) throw new HubError("workspace_host_not_sharing", 403);
        this.forwardedProof(state, manifest, request); this.attest(manifest, request.publicKey, request.attest.sourceDeviceId, request.attest.device, request.attest.expectedAdmissionNonce);
      }
      this.next(state, manifest, sameRevisionFork); await this.materialize(state, revoked);
      if (state.workspaceRevocation && known && known.manifest.revision >= state.workspaceRevocation.revision
        && state.membership!.manifest.revokedMembers.every(id => known.manifest.revokedMembers.includes(id))) {
        state.workspaceRevocation.pending = state.workspaceRevocation.pending.filter(key => key !== issuer.publicKey);
      }
      state.peers = this.memo(state.peers, { nonce: replayKey, digest, expiresAt: request.expiresAt });
      await this.save(state); return state.membership!;
    });
    this.auth.notifyRevokedDevices(revoked); return result;
  }
  async enroll(raw: unknown): Promise<NetworkView> {
    this.checkOpen(); const signed = this.verifyMembership(raw), { name } = await this.profile.read(), revoked: string[] = [];
    const result = await this.store.db.transaction(async () => {
      this.checkOpen(); const state = await this.load(), current = state.membership?.manifest;
      if (!current || current.id !== signed.manifest.id || current.authorityKey !== signed.manifest.authorityKey) throw new HubError("network_identity_mismatch", 403);
      if (current.authorityKey === this.auth.publicKey) {
        // Public, root-signed backups may repair a restored authority, but may
        // never erase a tombstone or addition already recorded locally.
        if (!same(current, signed.manifest)) {
          const merged = this.reconcile(current, signed.manifest);
          this.applyTombstones(state, merged); this.next(state, merged, signed.manifest.revision === current.revision);
          await this.materialize(state, revoked);
        }
      } else await this.importMembership(state, signed, revoked);
      await this.save(state);
      // This public endpoint acknowledges the submitted signed directory. It
      // must not reveal members learned since that snapshot. Current host
      // status still fences replacement of a removed target; authorized view
      // and signed peer synchronization expose the complete current directory.
      const view = this.asView(state, name);
      const own = signed.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
      return { view: { ...view, membership: signed }, unclaimed: own && !own.revoked && !ownsAdmission(state, own) };
    });
    this.auth.notifyRevokedDevices(revoked);
    if (result.unclaimed) throw new HubError("workspace_host_admission_required", 403);
    return result.view;
  }
  tick(): Promise<void> {
    if (this.closed || this.commandsPending) return Promise.resolve();
    if (!this.ticking) this.ticking = this.synchronize().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }
  private async synchronize(): Promise<void> {
    const { name } = await this.profile.read(), revoked: string[] = [];
    let outgoing: { state: NetworkState; request: SignedNetworkPeerRequest } | undefined;
    try {
      await this.store.db.transaction(async () => {
        this.checkOpen(); const state = await this.load();
        const own = state.membership?.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
        if (!state.membership || !own || own.revoked || !ownsAdmission(state, own)) return;
        if (own.state === "pending" && own.proposalNonce && state.lastSyncError?.nonce === own.proposalNonce && state.lastSyncError.status === 403) return;
        if (state.membership.manifest.authorityKey === this.auth.publicKey) await this.refreshAuthority(state, name, revoked);
        else outgoing = { state: structuredClone(state), request: await this.request(state, name) };
        await this.save(state);
      });
      this.auth.notifyRevokedDevices(revoked);
      if (!outgoing) return;
      const signed = await this.exchange(outgoing.state, outgoing.request), incomingRevoked: string[] = [];
      await this.store.db.transaction(async () => {
        this.checkOpen(); const state = await this.load();
        const current = state.membership?.manifest;
        const own = current?.hosts.find(host => host.publicKey === this.auth.publicKey);
        const requested = outgoing!.state.membership!.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
        if (!current || current.id !== outgoing!.state.membership!.manifest.id || own?.workspaceAdmission?.nonce !== requested?.workspaceAdmission?.nonce) return;
        await this.importMembership(state, signed, incomingRevoked); await this.save(state);
      });
      this.auth.notifyRevokedDevices(incomingRevoked);
    } catch (error) {
      if (this.closed) return;
      await this.store.db.transaction(async () => {
        const state = await this.load();
        if (state.membership && (!outgoing || state.membership.manifest.id === outgoing.state.membership!.manifest.id)) {
          const own = state.membership.manifest.hosts.find(host => host.publicKey === this.auth.publicKey);
          const rawCode = error instanceof HubError ? error.code : error instanceof Error ? error.message : "network_sync_failed";
          const code = /^[A-Za-z0-9_-]{1,128}$/.test(rawCode) ? rawCode : "network_sync_failed";
          state.waiting = true;
          state.lastSyncError = { code, status: error instanceof HubError ? error.status : 503, at: this.now(), ...(own?.state === "pending" && own.proposalNonce ? { nonce: own.proposalNonce } : {}) };
          await this.save(state);
        }
      });
    }
  }
  close(): void { this.closed = true; }
}
