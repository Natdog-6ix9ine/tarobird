import { botPassportProof, botChallengeProof, botReplyProof, type BotPassport } from "../client-protocol/bot-messages.js";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomInt, sign, verify, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import { pairingSchema } from "../client-protocol/index.js";
import { authDeniedProof, authDeniedSchema, type AuthDenied } from "../client-protocol/auth-status.js";
import { edgeIdentityProof, edgeOriginSchema, tlsIdentityNonceSchema, tlsIdentityProof, type EdgeIdentity, type EdgeIdentityUnsigned, type TlsIdentity, type TlsIdentityUnsigned } from "../client-protocol/tls-identity.js";
import { workspacePairingProofText, type WorkspacePairingProof } from "../client-protocol/workspace-pairing-transport.js";
import { JsonStore } from "../state/json-store.js";
import { withFileMutex } from "../state/file-mutex.js";
import { isLoopback } from "./network.js";
import { sourceAddress } from "../relay/sources.js";
import { HubError, HubStore, type Device } from "./store.js";
import { deviceActionSchema, deviceActionStatementSchema, deviceActionProofText, type DeviceAction, type DeviceActionStatement, type DeviceActionProof } from "../client-protocol/device-actions.js";
import { networkManifestProof, networkProposalProof, networkPeerProof, signedNetworkProposalSchema, workspaceDissolutionProof, workspaceRouteChallengeProof, workspaceRouteProof, type WorkspaceRouteChallenge, type NetworkManifest, type NetworkProposal, type NetworkPeerRequest, type SignedNetworkProposal, type WorkspaceRouteAttestation } from "../client-protocol/private-network.js";
import { desktopControllerChallengeSchema, desktopControllerProofSchema, desktopControllerProofText, hasInteractiveDecisionCapabilityInTransaction, localDesktopControllersInTransaction, migrateLegacyDeviceCapabilitiesInTransaction, readDeviceCapabilitiesInTransaction, resolveInteractiveDecisionDeviceInTransaction, writeDeviceCapabilitiesInTransaction, type DesktopControllerChallenge } from "./local-controller.js";
import { pairRequestSchema, pairingInviteCreateSchema, pairingInviteRevokeSchema, pairingRequestIdSchema, sameWorkspacePairingScope, workspacePairingReviewSchema, workspacePairingScopeSchema, workspaceSharingRequestSchema, type PairResponse, type PairingInviteIssued, type PairingInviteList, type PairingInviteStatus, type WorkspaceAccess, type WorkspacePairingReview, type WorkspacePairingScope } from "../client-protocol/pairing-invites.js";
import { PairingInviteRegistry, pairingFingerprint, type InviteCreator, type InviteRecord } from "./pairing-invites.js";
import type { PairRequest, WorkspaceJoined } from "../client-protocol/pairing-invites.js";

const PAIRING_MS = 5 * 60_000;
const INVITE_ERA_KEY = "pairing-invites:v1";
const TOKEN_MS = 15 * 60_000;
const CHALLENGE_MS = 30_000;
/** Rejected canvas bridge requests one source may make per limiter window. */
const CANVAS_BRIDGE_REJECTIONS = 60;
const identitySchema = z.object({ publicKey: z.string(), privateKey: z.string() });
export const hashSecret = (value: string): string => createHash("sha256").update(value).digest("hex");
export const deviceProof = (deviceId: string, nonce: string, clientNonce: string): Buffer => Buffer.from(`tarocub/device/v1\0${deviceId}\0${nonce}\0${clientNonce}`);
export const serverProof = (deviceId: string, nonce: string, clientNonce: string): Buffer => Buffer.from(`tarocub/server/v1\0${deviceId}\0${nonce}\0${clientNonce}`);
export function parsePublicKey(value: string): KeyObject {
  try {
    const key = createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("wrong_key_type");
    return key;
  } catch { throw new HubError("invalid_device_key"); }
}
export type AuthSession = { deviceId: string; userId: string; expiresAt: number; capabilities?: readonly string[] };
type Challenge = { deviceId: string; nonce: string; clientNonce: string; expiresAt: number; source: string };
type PairingRow = { code_hash: string; device_id: string; name: string; platform: string; public_key: string; expires_at: number; status: string };
type PendingPairingRow = PairingRow & { context_json: string | null };
const workspaceRequestContextSchema = z.object({ workspace: workspacePairingScopeSchema, requestId: pairingRequestIdSchema,
  creator: z.object({ deviceId: z.string(), publicKey: z.string() }).strict(), sharing: signedNetworkProposalSchema.optional(), existingDevice: z.literal(true).optional(), inviteRevision: z.number().int().nonnegative().safe().optional() }).strict();
type WorkspaceRequestContext = z.infer<typeof workspaceRequestContextSchema>;
type WorkspacePairing = {
  access: (actor: InviteCreator) => Promise<WorkspaceAccess>;
  revision: () => Promise<number>;
  localInviteEpoch: () => Promise<string | undefined>;
  approve: (review: Omit<WorkspacePairingReview, "targetDigest" | "expiresAt">, inviteRevision?: number) => Promise<string[]>;
  verifySharing: (workspace: WorkspacePairingScope, device: InviteCreator, requestId: string, sharing: SignedNetworkProposal, inviteRevision?: number, existingDevice?: boolean) => Promise<void>;
};
/** Rate-limit key for a caller; never an authorization input. Addresses are
 * canonicalized like relay sources (dotted or hex IPv4-mapped forms become
 * IPv4); one IPv6 /64, which a single host usually controls, is one source.
 * Relay (`relay:<id>:<address>`) and edge-proxy (`edge-proxy:<address>`)
 * namespaces are kept; other labels are as-is. */
export function rateSource(source: string): string {
  const namespaced = /^((?:relay:[A-Za-z0-9_-]{1,128}|edge-proxy):)(.+)$/.exec(source);
  const prefix = namespaced?.[1] ?? "";
  let address: string;
  try { address = sourceAddress(namespaced?.[2] ?? source); } catch { return source; }
  if (isIP(address) === 4) return prefix + address;
  const [head = "", tail = ""] = address.split("::"), left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const groups = address.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${prefix}${groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

export class HubAuth {
  readonly publicKey: string;
  private readonly privateKey: KeyObject;
  private challenges = new Map<string, Challenge>();
  private tokens = new Map<string, AuthSession>();
  private actions = new Map<string, { session: AuthSession; statement: DeviceActionStatement }>();
  private projectPresences = new Map<string, { session: AuthSession; sessionHash: string; deviceId: string; userId: string; actionDigest: string; expiresAt: number }>();
  private desktopControllers = new Map<string, DesktopControllerChallenge>();
  private limits = new Map<string, { count: number; until: number }>();
  private edgeLimits = new Map<string, { count: number; until: number }>();
  private knownLimits = new Map<string, { count: number; until: number }>();
  private trustedLimits = new Map<string, { count: number; until: number }>();
  private nextLimitExpiry = Infinity;
  private revocationListeners = new Set<(deviceId: string) => void>();
  private readonly invites: PairingInviteRegistry;
  private workspacePairing?: WorkspacePairing;
  private readonly workspaceSharingCodes = new Map<string, { code: string; expiresAt: number }>();
  private workspaceSharingQueue: Promise<unknown> = Promise.resolve();
  /** The coordinator directory owns access and signs the new grant inside the approval transaction. */
  configureWorkspacePairing(workspacePairing: WorkspacePairing): void { this.workspacePairing = workspacePairing; }
  private constructor(readonly store: HubStore, identity: z.infer<typeof identitySchema>, private readonly now: () => number, monotonic: () => number) {
    this.publicKey = identity.publicKey;
    this.privateKey = createPrivateKey(identity.privateKey);
    if (this.privateKey.asymmetricKeyType !== "ed25519" || createPublicKey(this.privateKey).export({ type: "spki", format: "der" }).toString("base64") !== identity.publicKey) throw new Error("invalid_hub_identity");
    this.invites = new PairingInviteRegistry(now, monotonic);
  }
  static async open(store: HubStore, directory: string, now = Date.now, monotonic: () => number = () => performance.now()): Promise<HubAuth> {
    const file = path.join(directory, "identity.json");
    const identity = await withFileMutex(file, async () => {
      const state = new JsonStore<z.infer<typeof identitySchema> | null>(file, (value) => identitySchema.parse(value));
      let value = await state.read(null);
      if (!value) {
        const keys = generateKeyPairSync("ed25519");
        value = { publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"), privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
        await state.write(value);
      }
      return value;
    });
    await store.db.transaction(() => migrateLegacyDeviceCapabilitiesInTransaction(store.db, now()));
    return new HubAuth(store, identity, now, monotonic);
  }
  signBotPassport(p: BotPassport): string { return sign(null, Buffer.from(botPassportProof(p)), this.privateKey).toString("base64"); }
  signBotChallenge(nonce: string): string { return sign(null, Buffer.from(botChallengeProof(this.publicKey, nonce)), this.privateKey).toString("base64"); }
  signBotReply(nonce: string, result: unknown): string { return sign(null, Buffer.from(botReplyProof(nonce, result)), this.privateKey).toString("base64"); }
  signScreenRtcAnswer(payload: string): string { return sign(null, Buffer.from(payload), this.privateKey).toString("base64"); }
  signGroupMail(payload: string): string { return sign(null, Buffer.from(payload), this.privateKey).toString("base64"); }
  private prune(): void {
    const now = this.now();
    for (const [id, c] of this.challenges) if (c.expiresAt < now) this.challenges.delete(id);
    for (const [id, t] of this.tokens) if (t.expiresAt < now) this.tokens.delete(id);
    if (now > this.nextLimitExpiry) {
      let next = Infinity;
      for (const limits of [this.limits, this.edgeLimits, this.knownLimits, this.trustedLimits]) {
        for (const [id, l] of limits) {
          if (l.until < now) limits.delete(id);
          else if (l.until < next) next = l.until;
        }
      }
      this.nextLimitExpiry = next;
    }
    for (const [id, a] of this.actions) if (a.statement.expiresAt <= now || a.session.expiresAt <= now) this.actions.delete(id);
    for (const [id, p] of this.projectPresences) if (p.expiresAt <= now || p.session.expiresAt <= now) this.projectPresences.delete(id);
    for (const [nonce, challenge] of this.desktopControllers) if (challenge.expiresAt <= now) this.desktopControllers.delete(nonce);
  }
  private rate(key: string, maximum: number, table: "anonymous" | "edge" | "device" | "trusted" = "anonymous"): void {
    this.prune();
    // Source-aware tunnels can introduce many distinct public addresses. Never
    // allocate unbounded buckets or evict an existing caller to admit a new one.
    // Remote callers citing an enrolled device get their own table; anonymous
    // edge-identity probes get their own bounded table separate from direct/VPS
    // anonymous limits; owner approvals and actual local callers use one remote
    // input can never fill. Relay/edge metadata is namespaced and can never
    // claim to be a local socket.
    // Per-source limits apply to tracked sources. When the `edge` table is full,
    // further callers are served untracked instead of rejected: the edge-identity
    // proof is a cheap public signature over an allowed origin with nothing to
    // brute-force, and current clients present no device id, so every real client
    // shares this table and ~4096 distinct addresses could otherwise lock all of
    // them out. The other tables still reject new keys when full.
    const limits = table === "trusted" ? this.trustedLimits : table === "device" ? this.knownLimits : table === "edge" ? this.edgeLimits : this.limits;
    if (!limits.has(key) && limits.size >= 4096) {
      if (table === "edge") return;
      throw new HubError("rate_limited", 429);
    }
    const old = limits.get(key) ?? { count: 0, until: this.now() + PAIRING_MS };
    if (old.until < this.nextLimitExpiry) this.nextLimitExpiry = old.until;
    old.count = Math.min(old.count + 1, maximum + 1); limits.set(key, old);
    if (old.count > maximum) throw new HubError("rate_limited", 429);
  }
  /** TRUSTED IN-PROCESS HELPER ONLY (tests and fixture bootstrap). It admits
   * a pending request without an invite, so production HTTP and every public
   * or relayed caller must use `pairInvited`; no configuration, environment
   * or source address may route public input here. */
  async pair(raw: unknown, source: string): Promise<{ code: string; expiresAt: number; hubPublicKey: string }> {
    this.rate(`pair:${rateSource(source)}`, 10, isLoopback(source) ? "trusted" : "anonymous");
    const input = pairingSchema.parse(raw);
    parsePublicKey(input.publicKey);
    const code = randomInt(10_000_000, 100_000_000).toString();
    const expiresAt = await this.store.db.transaction(() => this.insertPendingInTransaction(input, code));
    await this.store.audit("pairing.requested", input.deviceId);
    return { code, expiresAt, hubPublicKey: this.publicKey };
  }
  /** Caller holds the DB transaction. Returns the request's expiry. */
  private async insertPendingInTransaction(input: { deviceId: string; name: string; platform: string; publicKey: string }, code: string, context?: WorkspaceRequestContext): Promise<number> {
    // Never allow a pairing request to replace an enrolled or revoked key.
    if (!context?.existingDevice && await this.store.db.get("SELECT 1 FROM devices WHERE id=?", [input.deviceId])) throw new HubError("device_already_registered", 409);
    const existing = await this.store.db.get<PairingRow>("SELECT * FROM pairing_requests WHERE device_id=? AND status IN ('pending','workspace-pending')", [input.deviceId]);
    if (existing && existing.expires_at > this.now()) throw new HubError("pairing_already_pending", 409);
    const expiresAt = Math.min(this.now() + PAIRING_MS, context?.sharing?.proposal.expiresAt ?? Infinity);
    await this.store.db.run("DELETE FROM pairing_requests WHERE device_id=? OR expires_at<=?", [input.deviceId, this.now()]);
    const codeHash = hashSecret(code);
    // Older Hosts query only `pending`. A workspace claim requires the workspace review even after rollback.
    await this.store.db.run("INSERT INTO pairing_requests(code_hash,device_id,name,platform,public_key,expires_at,status) VALUES(?,?,?,?,?,?,?)", [codeHash, input.deviceId, input.name, input.platform, input.publicKey, expiresAt, context ? "workspace-pending" : "pending"]);
    if (context) await this.store.db.run("INSERT INTO workspace_pairing_requests(code_hash,context_json) VALUES(?,?)", [codeHash, JSON.stringify(context)]);
    return expiresAt;
  }
  pairInvited(raw: Omit<PairRequest, "directJoin"> & { directJoin?: never }, source: string): Promise<PairResponse>;
  pairInvited(raw: unknown, source: string): Promise<PairResponse | WorkspaceJoined>;
  async pairInvited(raw: unknown, _source: string): Promise<PairResponse | WorkspaceJoined> {
    const input = pairRequestSchema.parse(raw);
    const requestId = input.requestId;
    if (!requestId) throw new HubError(input.invite ? "pairing_request_id_required" : "pairing_invite_required", input.invite ? 400 : 403);
    const device = { deviceId: input.deviceId, name: input.name, platform: input.platform, publicKey: input.publicKey };
    if (input.sharing && !input.workspace) throw new HubError("workspace_sharing_scope_required", 403);
    const fingerprint = pairingFingerprint({ ...device, requestId, workspace: input.workspace, sharing: input.sharing, directJoin: input.directJoin });
    const admitted = this.invites.admitted(fingerprint);
    if (admitted) return this.invites.locked(admitted, () => this.retrieveAdmitted(admitted, fingerprint));
    if (!input.invite) throw new HubError("pairing_invite_required", 403);
    const record = this.invites.lookup(input.invite);
    if (!record) throw new HubError("pairing_invite_invalid", 403);
    return this.invites.locked(record, async () => {
      if (!sameWorkspacePairingScope(input.workspace, record.workspace)) throw new HubError("workspace_invitation_mismatch", 403);
      if (record.binding) return this.retrieveAdmitted(record, fingerprint);
      if (record.directJoin !== input.directJoin) throw new HubError("workspace_invitation_mismatch", 403);
      const refused = this.invites.admissionError(record);
      if (refused) throw refused;
      this.invites.countClaim(record);
      parsePublicKey(input.publicKey);
      const code = record.directJoin ? undefined : randomInt(10_000_000, 100_000_000).toString();
      // The invite is bound only after this commits; a rollback leaves it unused.
      const result = await this.store.db.transaction(async () => {
        if (!await this.inviteEpochValid(record)) throw new HubError("pairing_invite_invalid", 403);
        if (!await this.inviteCreatorValid(record.creator, record.workspace)) {
          if (record.workspace) this.invites.close(record.creator.deviceId, record.id);
          else this.invites.closeCreator(record.creator.deviceId);
          throw new HubError("pairing_invite_invalid", 403);
        }
        // Waiting for the database queue takes time; recheck the deadline.
        const late = this.invites.admissionError(record);
        if (late) throw late;
        if (record.workspace && workspacePairingReviewSchema.shape.name.parse(device.name) !== device.name) throw new HubError("invalid_request", 400);
        if (input.sharing && record.workspace) await this.workspacePairing!.verifySharing(record.workspace, device, requestId, input.sharing, record.workspaceRevision);
        if (code !== undefined) return { expiresAt: await this.insertPendingInTransaction(device, code, record.workspace ? { workspace: record.workspace, creator: record.creator, requestId, sharing: input.sharing, inviteRevision: record.workspaceRevision } : undefined) };
        if (!record.workspace) throw new HubError("workspace_invitation_mismatch", 403);
        if (await this.store.db.get("SELECT 1 FROM devices WHERE id=?", [device.deviceId])) throw new HubError("device_already_registered", 409);
        if (await this.store.db.get("SELECT 1 FROM pairing_requests WHERE device_id=? AND status IN ('pending','workspace-pending') AND expires_at>?", [device.deviceId, this.now()])) throw new HubError("pairing_already_pending", 409);
        const now = this.now();
        const creatorInteractive = await hasInteractiveDecisionCapabilityInTransaction(this.store.db, record.creator.deviceId);
        await this.store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen) VALUES(?,?,?,?,?,?,?)", [device.deviceId, "owner", device.name, device.platform, device.publicKey, now, now]);
        await this.writeNetworkDeviceMarker(device.deviceId, device.publicKey);
        await writeDeviceCapabilitiesInTransaction(this.store.db, {
          id: device.deviceId,
          publicKey: device.publicKey,
          pairing: true,
          controller: false,
          interactiveDecision: creatorInteractive && !device.deviceId.startsWith("cli_"),
          source: creatorInteractive ? "interactive-pairing" : "controller-pairing",
        });
        const revoked = await this.workspacePairing!.approve({ ...device, workspace: record.workspace, sharing: input.sharing }, record.workspaceRevision);
        return { revoked };
      });
      this.invites.bind(record, { fingerprint, deviceId: device.deviceId, name: device.name, platform: device.platform, code }, PAIRING_MS);
      if (result.revoked && record.workspace) {
        this.invites.approved(device.deviceId);
        this.notifyRevokedDevices(result.revoked);
        await this.store.audit("workspace.device.joined", device.deviceId, { invite: record.id });
        return { joined: true, hubPublicKey: this.publicKey, workspace: record.workspace };
      }
      await this.store.audit("pairing.requested", device.deviceId, { invite: record.id });
      return { code: code!, expiresAt: result.expiresAt!, hubPublicKey: this.publicKey, ...(record.workspace ? { workspace: record.workspace } : {}) };
    });
  }
  async admitWorkspaceSharing(session: AuthSession, raw: unknown): Promise<void> {
    const { workspace, sharing } = workspaceSharingRequestSchema.parse(raw);
    if (sharing.proposal.v !== 2) throw new HubError("workspace_sharing_mismatch", 403);
    const { deviceId, revoked } = await this.store.db.transaction(async () => {
      const row = await this.validateSessionInTransaction(session);
      await this.store.requireOwner(session.userId);
      const device = { deviceId: row.id, publicKey: row.public_key, name: row.name, platform: pairRequestSchema.shape.platform.parse(row.platform) };
      await this.requireWorkspaceApprover(device, workspace);
      this.rate(`workspace-self-share:${row.id}`, 5, "trusted");
      const inviteRevision = await this.workspacePairing!.revision();
      const revoked = await this.workspacePairing!.approve({ ...device, workspace, sharing, existingDevice: true }, inviteRevision);
      return { deviceId: row.id, revoked };
    });
    this.notifyRevokedDevices(revoked);
    await this.store.audit("workspace.sharing.admitted", deviceId);
  }
  async requestWorkspaceSharing(session: AuthSession, raw: unknown): Promise<PairResponse> {
    const { workspace, sharing } = workspaceSharingRequestSchema.parse(raw);
    const receipt = this.workspaceSharingQueue.then(async () => {
      const { fingerprint, code, expiresAt } = await this.store.db.transaction(async () => {
        const row = await this.validateSessionInTransaction(session);
        await this.store.requireOwner(session.userId);
        const device = { deviceId: row.id, publicKey: row.public_key, name: row.name, platform: row.platform };
        await this.requireWorkspaceApprover(device, workspace);
        const requestId = sharing.proposal.v === 2 ? sharing.proposal.workspaceSharing.requestId : "";
        const inviteRevision = await this.workspacePairing!.revision();
        await this.workspacePairing!.verifySharing(workspace, device, requestId, sharing, inviteRevision, true);
        const fingerprint = pairingFingerprint({ ...device, requestId, workspace, sharing });
        const now = this.now();
        for (const [id, earlier] of this.workspaceSharingCodes) if (earlier.expiresAt <= now) this.workspaceSharingCodes.delete(id);
        const prior = this.workspaceSharingCodes.get(fingerprint);
        if (prior) return { ...prior, fingerprint };
        this.rate(`workspace-sharing-request:${row.id}`, 5, "trusted");
        if (this.workspaceSharingCodes.size >= 256) throw new HubError("network_request_limit", 429);
        const code = randomInt(10_000_000, 100_000_000).toString();
        const expiresAt = await this.insertPendingInTransaction(device, code, { workspace, requestId, creator: { deviceId: row.id, publicKey: row.public_key }, sharing, inviteRevision, existingDevice: true });
        return { code, expiresAt, fingerprint };
      });
      // Publish the receipt after commit, before the next sharing request can
      // admit a duplicate. Rollbacks leave no reusable code.
      this.workspaceSharingCodes.set(fingerprint, { code, expiresAt });
      return { code, expiresAt, hubPublicKey: this.publicKey, workspace };
    });
    this.workspaceSharingQueue = receipt.catch(() => undefined);
    return receipt;
  }
  /** Caller holds the invite lock. Returns the bound request's code to its
   * exact body only; a different body cannot use or learn anything. */
  private async retrieveAdmitted(record: InviteRecord, fingerprint: string): Promise<PairResponse | WorkspaceJoined> {
    const binding = record.binding;
    if (!binding || binding.fingerprint !== fingerprint) throw new HubError("pairing_invite_used", 409);
    this.invites.countReplay(record);
    return this.store.db.serial(async () => {
      if (record.directJoin && record.workspace) {
        if (this.invites.bindingExpired(record) || !await this.inviteCreatorValid(record.creator, record.workspace) || !await this.inviteEpochValid(record)) throw new HubError("pairing_invite_invalid", 403);
        if (!await this.store.db.get("SELECT 1 FROM devices WHERE id=? AND revoked=0", [binding.deviceId])) throw new HubError("device_revoked", 403);
        return { joined: true, hubPublicKey: this.publicKey, workspace: record.workspace };
      }
      if (await this.store.db.get("SELECT 1 FROM devices WHERE id=?", [binding.deviceId])) throw new HubError("device_already_registered", 409);
      if ((record.workspace && !await this.inviteCreatorValid(record.creator, record.workspace)) || !await this.inviteEpochValid(record)) throw new HubError("pairing_invite_invalid", 403);
      if (!binding.code) throw new HubError("pairing_invite_invalid", 403);
      const row = await this.store.db.get<PairingRow>("SELECT * FROM pairing_requests WHERE device_id=? AND code_hash=? AND status=?", [binding.deviceId, hashSecret(binding.code), record.workspace ? "workspace-pending" : "pending"]);
      if (!row || row.expires_at <= this.now() || this.invites.bindingExpired(record)) throw new HubError("pairing_invite_expired", 403);
      return { code: binding.code, expiresAt: row.expires_at, hubPublicKey: this.publicKey, ...(record.workspace ? { workspace: record.workspace } : {}) };
    });
  }
  /** Owner session only. Issuing never touches listeners, routes or keys. */
  async issuePairingInvite(session: AuthSession, raw: unknown, validate?: (workspace?: WorkspacePairingScope) => Promise<void>): Promise<PairingInviteIssued> {
    const input = pairingInviteCreateSchema.parse(raw);
    if (input.directJoin && !input.workspace) throw new HubError("workspace_invitation_mismatch", 403);
    const issued = await this.store.db.serial(async () => {
      await validate?.(input.workspace);
      const device = await this.validateSessionInTransaction(session);
      await this.store.requireOwner(session.userId);
      const creator = { deviceId: device.id, publicKey: device.public_key };
      if (input.workspace) await this.requireWorkspaceApprover(creator, input.workspace);
      const workspaceRevision = input.workspace ? await this.workspacePairing!.revision() : undefined;
      const localAccessEpoch = await this.workspacePairing?.localInviteEpoch();
      const { record, token } = this.invites.issue(creator, input.requestId, input.replaces, input.workspace, workspaceRevision, localAccessEpoch, input.directJoin);
      return { id: record.id, invite: token, expiresAt: record.expires.wall, serverTime: this.now(), ...(record.workspace ? { workspace: record.workspace } : {}), ...(record.directJoin ? { directJoin: record.directJoin } : {}) };
    });
    await this.store.audit("pairing.invite.issued", session.deviceId, { invite: issued.id });
    return issued;
  }
  private async inviteEpochValid(record: InviteRecord): Promise<boolean> {
    return record.localAccessEpoch === await this.workspacePairing?.localInviteEpoch();
  }
  private async requireWorkspaceApprover(actor: InviteCreator, workspace: WorkspacePairingScope): Promise<void> {
    const access = await this.workspacePairing?.access(actor);
    if (!access?.canInvite || !sameWorkspacePairingScope(access.workspace, workspace)) throw new HubError("workspace_invitation_authority_required", 403);
  }
  private async inviteCreatorValid(actor: InviteCreator, workspace?: WorkspacePairingScope): Promise<boolean> {
    const row = await this.store.db.get<{ public_key: string; revoked: number; role: string }>("SELECT d.public_key,d.revoked,u.role FROM devices d JOIN users u ON u.id=d.user_id WHERE d.id=?", [actor.deviceId]);
    if (!row || row.revoked || row.public_key !== actor.publicKey || row.role !== "owner") return false;
    if (!workspace) return true;
    const access = await this.workspacePairing?.access(actor);
    return !!access?.canInvite && sameWorkspacePairingScope(access.workspace, workspace);
  }
  private pairingDevice(row: PairingRow) {
    return { deviceId: row.device_id, name: row.name, platform: row.platform, publicKey: row.public_key, expiresAt: row.expires_at };
  }
  private pairingContext(row: PendingPairingRow): WorkspaceRequestContext | undefined {
    return row.status === "workspace-pending" ? workspaceRequestContextSchema.parse(JSON.parse(row.context_json ?? "null")) : undefined;
  }
  private async pendingPairing(code: string): Promise<PendingPairingRow> {
    const row = await this.store.db.get<PendingPairingRow>(`SELECT r.*,w.context_json FROM pairing_requests r LEFT JOIN workspace_pairing_requests w USING(code_hash)
      WHERE r.code_hash=? AND r.status IN ('pending','workspace-pending','decision-pending')`, [hashSecret(code)]);
    if (!row || row.expires_at <= this.now()) throw new HubError("pairing_expired_or_invalid", 403);
    const context = this.pairingContext(row);
    if (context && this.workspacePairingWindowExpired(row, context)) throw new HubError("pairing_expired_or_invalid", 403);
    return row;
  }
  private workspacePairingWindowExpired(row: PendingPairingRow, context: WorkspaceRequestContext): boolean {
    const record = this.invites.admitted(pairingFingerprint({ ...this.pairingDevice(row), requestId: context.requestId, workspace: context.workspace, sharing: context.sharing }));
    return !!record && this.invites.bindingExpired(record);
  }
  private workspaceReview(row: PendingPairingRow, context: WorkspaceRequestContext): WorkspacePairingReview {
    const device = this.pairingDevice(row);
    const targetDigest = hashSecret(JSON.stringify(["tarobird/workspace-approval/v1", row.code_hash, device, context]));
    return workspacePairingReviewSchema.parse({ ...device, workspace: context.workspace, targetDigest, sharing: context.sharing, existingDevice: context.existingDevice });
  }
  private async requireWorkspacePairingReview(actor: InviteCreator, context: WorkspaceRequestContext): Promise<void> {
    await this.requireWorkspaceApprover(actor, context.workspace);
    if (!context.existingDevice && (actor.deviceId !== context.creator.deviceId || actor.publicKey !== context.creator.publicKey))
      throw new HubError("workspace_pairing_inviter_required", 403);
    if (!await this.inviteCreatorValid(context.creator, context.workspace)) throw new HubError("pairing_invite_invalid", 403);
  }
  /** Called with the database writer held so a scan and a dissolution are serialized. */
  async hasPendingWorkspaceHostInTransaction(workspace: WorkspacePairingScope): Promise<boolean> {
    const rows = await this.store.db.all<PendingPairingRow>(
      `SELECT r.*,w.context_json FROM pairing_requests r JOIN workspace_pairing_requests w USING(code_hash)
       WHERE r.status='workspace-pending' AND r.expires_at>?
         AND json_extract(w.context_json, '$.workspace.networkId')=?
         AND json_type(w.context_json, '$.sharing')='object'`, [this.now(), workspace.networkId]);
    for (const row of rows) {
      const context = this.pairingContext(row);
      if (!context?.sharing || !sameWorkspacePairingScope(context.workspace, workspace)
        || !await this.inviteCreatorValid(context.creator, workspace)) continue;
      if (this.workspacePairingWindowExpired(row, context)) continue;
      const device = this.pairingDevice(row);
      try {
        await this.workspacePairing!.verifySharing(workspace, device, context.requestId, context.sharing, context.inviteRevision, context.existingDevice);
        return true;
      } catch (error) {
        if (!(error instanceof HubError)) throw error;
      }
    }
    return false;
  }

  async reviewWorkspacePairing(code: string, session: AuthSession): Promise<WorkspacePairingReview> {
    return this.store.db.serial(async () => {
      const actor = await this.validateSessionInTransaction(session);
      await this.store.requireOwner(session.userId);
      this.rate(`workspace-pairing-review:${actor.id}`, 15, "trusted");
      const row = await this.pendingPairing(code), context = this.pairingContext(row);
      if (!context) throw new HubError("workspace_pairing_not_found", 404);
      await this.requireWorkspacePairingReview({ deviceId: actor.id, publicKey: actor.public_key }, context);
      return this.workspaceReview(row, context);
    });
  }
  async pendingPairings(session: AuthSession) {
    return this.store.db.serial(async () => {
      const actor = await this.validateSessionInTransaction(session);
      await this.store.requireOwner(session.userId);
      const access = await this.workspacePairing?.access({ deviceId: actor.id, publicKey: actor.public_key });
      const rows = await this.store.db.all<PendingPairingRow>(`SELECT r.*,w.context_json FROM pairing_requests r LEFT JOIN workspace_pairing_requests w USING(code_hash)
        WHERE r.status IN ('pending',?) AND r.expires_at>? ORDER BY r.expires_at LIMIT 256`, [access?.canInvite ? "workspace-pending" : "pending", this.now()]);
      return rows.flatMap(row => {
        const device = this.pairingDevice(row), context = this.pairingContext(row);
        if (!context) return [device];
        return sameWorkspacePairingScope(context.workspace, access?.workspace)
          && (context.existingDevice || context.creator.deviceId === actor.id && context.creator.publicKey === actor.public_key)
          ? [{ ...device, workspace: context.workspace, sharing: context.sharing, existingDevice: context.existingDevice }] : [];
      });
    });
  }
  /** The caller's own invites; never includes a token. */
  async listPairingInvites(session: AuthSession): Promise<PairingInviteList> {
    return this.store.db.serial(async () => {
      await this.validateSessionInTransaction(session);
      await this.store.requireOwner(session.userId);
      return { invites: this.invites.list(session.deviceId).map(record => this.invites.status(record)), serverTime: this.now() };
    });
  }
  /** Closes one of the caller's own invites to new admissions. A request it
   * already admitted keeps its approval window; this does not delete it. */
  async revokePairingInvite(session: AuthSession, raw: unknown): Promise<PairingInviteStatus> {
    const { id } = pairingInviteRevokeSchema.parse(raw);
    const status = await this.store.db.serial(async () => {
      await this.validateSessionInTransaction(session);
      await this.store.requireOwner(session.userId);
      return this.invites.status(this.invites.close(session.deviceId, id));
    });
    await this.store.audit("pairing.invite.revoked", session.deviceId, { invite: id });
    return status;
  }
  /** One-time upgrade step before the public listener opens: pending
   * requests created without an invite are removed once, then a marker
   * prevents repeats. Later restarts keep requests that were admitted. */
  async retireLegacyPendingPairings(): Promise<number> {
    return this.store.db.transaction(async () => {
      if (await this.store.db.get("SELECT 1 FROM meta WHERE key=?", [INVITE_ERA_KEY])) return 0;
      const removed = await this.store.db.run("DELETE FROM pairing_requests WHERE status='pending'");
      await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [INVITE_ERA_KEY, JSON.stringify({ since: this.now() })]);
      return removed.changes ?? 0;
    });
  }
  // `local-owner` is available only to the CLI, never selected from HTTP input.
  private async requireDecisionCandidate(device: Device) {
    const caps = await readDeviceCapabilitiesInTransaction(this.store.db, device);
    if (device.revoked || device.id.startsWith("cli_") || caps.controller || (caps.source && caps.source !== "migrated-network")
      || (await this.localDesktopControllersInTransaction()).has(device.id)) throw new HubError("project_human_decision_required", 403);
    return caps;
  }

  async requestDecisionPairing(session: AuthSession, validate?: () => Promise<void>) {
    return this.store.db.transaction(async () => {
      await validate?.();
      const device = await this.validateSessionInTransaction(session);
      if (await hasInteractiveDecisionCapabilityInTransaction(this.store.db, device.id, session.userId)) return { verified: true };
      await this.requireDecisionCandidate(device);
      this.rate(`decision-pairing:${device.id}`, 5, "trusted");
      const code = randomInt(10_000_000, 100_000_000).toString();
      const expiresAt = this.now() + PAIRING_MS;
      const prior = await this.store.db.get<{ status: string; expires_at: number }>(
        "SELECT status,expires_at FROM pairing_requests WHERE device_id=?", [device.id]);
      if (prior && prior.expires_at > this.now() && prior.status !== "approved" && prior.status !== "decision-pending") {
        throw new HubError("pairing_already_pending", 409);
      }
      if (prior) await this.store.db.run("DELETE FROM pairing_requests WHERE device_id=?", [device.id]);
      await this.store.db.run("INSERT INTO pairing_requests(code_hash,device_id,name,platform,public_key,expires_at,status) VALUES(?,?,?,?,?,?,'decision-pending')",
        [hashSecret(code), device.id, device.name, device.platform, device.public_key, expiresAt]);
      return { code, expiresAt };
    });
  }

  async approve(code: string, approver: string | "local-owner", userId = "owner", session?: AuthSession, proof?: DeviceActionProof, targetDigest?: string, validate?: () => Promise<void>): Promise<string> {
    return this.approvePairing(code, approver, userId, session, proof, false, targetDigest, validate);
  }
  async approveDecisionPairing(code: string, session: AuthSession, proof: DeviceActionProof, validate: () => Promise<void>) {
    return this.approvePairing(code, session.userId, session.userId, session, proof, false, undefined, validate, true);
  }
  /** Native desktop IPC only: caller owns the local Hub process. */
  async approveLocalDesktop(code: string): Promise<string> {
    return this.approvePairing(code, "local-owner", "owner", undefined, undefined, true);
  }
  private async approvePairing(code: string, approver: string, userId: string, session: AuthSession | undefined, proof: DeviceActionProof | undefined, localDesktop: boolean, targetDigest?: string, validate?: () => Promise<void>, decisionOnly = false): Promise<string> {
    try {
      const { id, revoked } = await this.store.db.transaction(async () => {
        await validate?.();
        if (session && session.userId !== approver) throw new HubError("device_revoked", 401);
        const actor = session ? await this.validateSessionInTransaction(session) : undefined;
        if (session || approver !== "local-owner") {
          await this.store.requireOwner(approver);
          await this.consumeDeviceAction(session, { operation: decisionOnly ? "decision-pairing" : "approve", target: code }, proof,
            () => this.rate(`approve:${session?.deviceId ?? approver}`, 5, "trusted"));
        } else this.rate(`approve:${approver}`, 5, "trusted");
        const row = await this.pendingPairing(code), context = this.pairingContext(row);
        if (decisionOnly !== (row.status === "decision-pending")) throw new HubError("pairing_expired_or_invalid", 403);
        const review = context ? this.workspaceReview(row, context) : undefined;
        if (context) {
          if (!actor || !this.workspacePairing || targetDigest !== review?.targetDigest) throw new HubError("workspace_pairing_review_required", 403);
          await this.requireWorkspacePairingReview({ deviceId: actor.id, publicKey: actor.public_key }, context);
        } else if (targetDigest !== undefined) throw new HubError("workspace_pairing_review_required", 403);
        if (row.expires_at <= this.now()) throw new HubError("pairing_expired_or_invalid", 403);
        const targetUser = await this.store.db.get<{ role: string }>("SELECT role FROM users WHERE id=?", [userId]);
        if (!targetUser) throw new HubError("user_not_found", 404);
        if (row.status === "decision-pending") {
          if (!actor || !session || actor.id === row.device_id
            || !await hasInteractiveDecisionCapabilityInTransaction(this.store.db, actor.id, session.userId)) throw new HubError("project_human_decision_required", 403);
          const device = await this.store.db.get<Device>("SELECT * FROM devices WHERE id=? AND public_key=? AND revoked=0", [row.device_id, row.public_key]);
          if (!device) throw new HubError("device_revoked", 403);
          const { pairing } = await this.requireDecisionCandidate(device);
          await writeDeviceCapabilitiesInTransaction(this.store.db, { id: device.id, publicKey: device.public_key,
            pairing, controller: false, interactiveDecision: true, source: "interactive-pairing" });
          await this.store.db.run("UPDATE pairing_requests SET status='approved' WHERE code_hash=?", [row.code_hash]);
          return { id: device.id, revoked: [] };
        }
        if (!context?.existingDevice) await this.store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen) VALUES(?,?,?,?,?,?,?)", [row.device_id, userId, row.name, row.platform, row.public_key, this.now(), this.now()]);
        await this.store.db.run("UPDATE pairing_requests SET status='approved' WHERE code_hash=?", [hashSecret(code)]);
        if (localDesktop) {
          await this.writeLocalDesktopMarker(row.device_id, row.public_key);
          await writeDeviceCapabilitiesInTransaction(this.store.db, {
            id: row.device_id,
            publicKey: row.public_key,
            pairing: targetUser.role === "owner",
            controller: true,
            interactiveDecision: !row.device_id.startsWith("cli_"),
            source: "native-desktop",
          });
        } else if (!context?.existingDevice) {
          await this.writeNetworkDeviceMarker(row.device_id, row.public_key);
          const approverInteractive = session
            ? await hasInteractiveDecisionCapabilityInTransaction(this.store.db, actor!.id, session.userId)
            : false;
          await writeDeviceCapabilitiesInTransaction(this.store.db, {
            id: row.device_id,
            publicKey: row.public_key,
            pairing: targetUser.role === "owner",
            controller: false,
            interactiveDecision: approverInteractive && !row.device_id.startsWith("cli_"),
            source: session ? (approverInteractive ? "interactive-pairing" : "controller-pairing") : "offline-cli",
          });
        }
        const revoked = review ? await this.workspacePairing!.approve(review, context?.inviteRevision) : [];
        return { id: row.device_id, revoked };
      });
      this.notifyRevokedDevices(revoked);
      this.invites.approved(id);
      await this.store.audit("pairing.approved", session?.deviceId ?? approver, { deviceId: id }); return id;
    } catch (error) { await this.store.audit("pairing.rejected", session?.deviceId ?? approver); throw error; }
  }
  private async writeLocalDesktopMarker(id: string, publicKey: string): Promise<void> {
    await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [`desktop-controller:v1:${hashSecret(id)}`, JSON.stringify({ id, publicKey })]);
  }
  private async writeNetworkDeviceMarker(id: string, publicKey: string): Promise<void> {
    await this.store.db.run("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)", [`network-device:v1:${hashSecret(id)}`, JSON.stringify({ id, publicKey })]);
  }
  /** Legacy identities stay unclassified until native migration or verified
   * device authentication. New approval writes its classification atomically. */
  async originalDeviceScopesInTransaction(): Promise<Map<string, "host" | "network">> {
    const trusted = await this.localDesktopControllersInTransaction(), scopes = new Map<string, "host" | "network">([...trusted.keys()].map(id => [id, "host"]));
    const markers = await this.store.db.all<{ value: string }>("SELECT value FROM meta WHERE key>='network-device:v1:' AND key<'network-device:v1;'");
    for (const { value } of markers) {
      try {
        const marker = JSON.parse(value);
        const row = await this.store.db.get<Device>("SELECT * FROM devices WHERE id=?", [marker.id]);
        if (row && !row.revoked && row.public_key === marker.publicKey && !scopes.has(row.id)) scopes.set(row.id, "network");
      } catch { /* Malformed local markers grant no classification. */ }
    }
    return scopes;
  }
  /** Native IPC migration. Never inferred from a device's claimed platform. */
  prepareDesktopController(raw: unknown): DesktopControllerChallenge {
    const device = pairingSchema.parse(raw); parsePublicKey(device.publicKey); this.prune();
    if (this.desktopControllers.size >= 32) throw new HubError("rate_limited", 429);
    const challenge = desktopControllerChallengeSchema.parse({ v: 1, hubPublicKey: this.publicKey, deviceId: device.deviceId, publicKey: device.publicKey,
      nonce: randomBytes(32).toString("base64url"), expiresAt: this.now() + CHALLENGE_MS });
    this.desktopControllers.set(challenge.nonce, challenge);
    return structuredClone(challenge);
  }
  /** The token-only native enrollment path consumes proof inside its DB transaction. */
  consumeDesktopController(raw: unknown, device: z.infer<typeof pairingSchema>): void {
    const proof = desktopControllerProofSchema.parse(raw), challenge = this.desktopControllers.get(proof.challenge.nonce);
    this.desktopControllers.delete(proof.challenge.nonce); // Failed proofs cannot be retried.
    if (!challenge || challenge.expiresAt <= this.now()) throw new HubError("desktop_controller_proof_expired", 403);
    if (challenge.deviceId !== device.deviceId || challenge.publicKey !== device.publicKey || desktopControllerProofText(challenge) !== desktopControllerProofText(proof.challenge)) throw new HubError("desktop_controller_proof_invalid", 403);
    if (!verify(null, Buffer.from(desktopControllerProofText(challenge)), parsePublicKey(device.publicKey), Buffer.from(proof.signature, "base64"))) throw new HubError("desktop_controller_proof_invalid", 403);
  }
  async markLocalDesktopController(raw: unknown): Promise<boolean> {
    const input = pairingSchema.parse(raw); parsePublicKey(input.publicKey);
    return this.store.db.transaction(async () => {
      const row = await this.store.db.get<Device & { role: string }>("SELECT d.*,u.role FROM devices d JOIN users u ON u.id=d.user_id WHERE d.id=?", [input.deviceId]);
      if (!row) return false;
      if (row.revoked || row.public_key !== input.publicKey || row.role !== "owner") throw new HubError("desktop_controller_identity_invalid", 403);
      const network = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key='private-network:v1'");
      if (network) {
        const bindings = JSON.parse(network.value)?.membership?.manifest?.devices;
        if (Array.isArray(bindings) && bindings.some((binding: { host?: string; id?: string; scope?: string; revoked?: boolean }) => binding.host === this.publicKey && binding.id === row.id && binding.scope === "network" && !binding.revoked)) throw new HubError("desktop_controller_scope_conflict", 409);
      }
      await this.writeLocalDesktopMarker(row.id, row.public_key);
      await writeDeviceCapabilitiesInTransaction(this.store.db, {
        id: row.id,
        publicKey: row.public_key,
        pairing: true,
        controller: true,
        interactiveDecision: false,
        source: "cli-controller",
      });
      return true;
    });
  }
  async prepareProjectDecisionPresence(rawDigest: unknown, token: string, session: AuthSession, botProvenance = false): Promise<{ presenceToken: string; actionDigest: string; expiresAt: number }> {
    if (botProvenance) throw new HubError("project_human_decision_required", 403);
    const actionDigest = z.string().regex(/^[a-f0-9]{64}$/).parse(rawDigest);
    const sessionHash = hashSecret(token);
    return this.store.db.serial(async () => {
      this.prune();
      if (this.tokens.get(sessionHash) !== session) throw new HubError("session_expired", 401);
      await this.validateSessionInTransaction(session);
      const actor = await resolveInteractiveDecisionDeviceInTransaction(this.store.db, session.deviceId, session.userId);
      if (!actor) throw new HubError("project_human_decision_required", 403);
      if (this.projectPresences.size >= 256 || [...this.projectPresences.values()].filter(entry => entry.deviceId === session.deviceId).length >= 16) {
        throw new HubError("rate_limited", 429);
      }
      const presenceToken = randomBytes(32).toString("base64url");
      const expiresAt = Math.min(session.expiresAt, this.now() + CHALLENGE_MS);
      this.projectPresences.set(presenceToken, { session, sessionHash, deviceId: session.deviceId, userId: session.userId, actionDigest, expiresAt });
      return { presenceToken, actionDigest, expiresAt };
    });
  }
  async consumeProjectDecisionPresenceInTransaction(session: AuthSession | undefined, actionDigest: string, presenceToken: string): Promise<string> {
    const permit = this.projectPresences.get(presenceToken);
    this.projectPresences.delete(presenceToken);
    if (!session || !permit || permit.expiresAt <= this.now()) throw new HubError("project_presence_expired", 403);
    if (permit.session !== session || this.tokens.get(permit.sessionHash) !== session || permit.deviceId !== session.deviceId || permit.userId !== session.userId || permit.actionDigest !== actionDigest) {
      throw new HubError("project_presence_invalid", 403);
    }
    const actor = await resolveInteractiveDecisionDeviceInTransaction(this.store.db, session.deviceId, session.userId);
    if (!actor) throw new HubError("project_human_decision_required", 403);
    return actor.deviceId;
  }
  /** Caller holds the DB queue; marker and current owner/key must both match. */
  localDesktopControllersInTransaction(hostNameOnly = false): Promise<Map<string, string>> {
    return localDesktopControllersInTransaction(this.store.db, hostNameOnly);
  }
  /** Caller holds the DB queue so the subject cannot change during verification. */
  private async actionTargetDigest(action: DeviceAction): Promise<string> {
    if (action.operation === "network" || action.operation === "bot-message-grant" || action.operation === "screen-grant" || action.operation === "cloudflare-tunnel" || action.operation === "terminal-grant") return action.target;
    if (action.operation === "approve" || action.operation === "decision-pairing") {
      const row = await this.pendingPairing(action.target), context = this.pairingContext(row);
      return context ? this.workspaceReview(row, context).targetDigest : hashSecret(JSON.stringify([row.device_id, row.public_key, row.expires_at]));
    }
    const row = await this.store.db.get<Device>("SELECT * FROM devices WHERE id=?", [action.target]);
    if (!row) throw new HubError("device_not_found", 404);
    return hashSecret(JSON.stringify([row.id, row.user_id, row.public_key, row.created_at, row.revoked]));
  }
  async prepareDeviceAction(raw: unknown, token: string, session: AuthSession): Promise<DeviceActionStatement> {
    const action = deviceActionSchema.parse(raw), sessionHash = hashSecret(token);
    return this.store.db.serial(async () => {
      this.prune();
      if (this.tokens.get(sessionHash) !== session) throw new HubError("session_expired", 401);
      const actor = await this.validateSessionInTransaction(session); await this.store.requireOwner(session.userId);
      if (action.operation === "approve") {
        const context = this.pairingContext(await this.pendingPairing(action.target));
        if (context) await this.requireWorkspacePairingReview({ deviceId: actor.id, publicKey: actor.public_key }, context);
      }
      if (this.actions.size >= 256 || [...this.actions.values()].filter((a) => a.session.deviceId === session.deviceId).length >= 8) throw new HubError("rate_limited", 429);
      const targetDigest = await this.actionTargetDigest(action);
      const statement = deviceActionStatementSchema.parse({ hubPublicKey: this.publicKey, deviceId: session.deviceId,
        sessionHash, action, targetDigest, nonce: randomBytes(32).toString("base64url"), expiresAt: Math.min(session.expiresAt, this.now() + CHALLENGE_MS) });
      this.actions.set(statement.nonce, { session, statement });
      return structuredClone(statement);
    });
  }
  /** Caller holds the membership mutation transaction. The target is the SHA256
   * of its canonical command body, computed independently by client and Hub. */
  async consumeNetworkAction(session: AuthSession, target: string, proof?: DeviceActionProof): Promise<DeviceActionStatement> {
    const action = deviceActionSchema.parse({ operation: "network", target });
    await this.validateSessionInTransaction(session);
    await this.store.requireOwner(session.userId);
    return this.consumeDeviceAction(session, action, proof);
  }
  async consumeBotMessageGrant(session: AuthSession, target: string, proof?: DeviceActionProof): Promise<void> {
    await this.validateSessionInTransaction(session); await this.store.requireOwner(session.userId);
    await this.consumeDeviceAction(session, { operation: "bot-message-grant", target }, proof);
  }
  /** Screen configuration has its own signed domain; pairing is not consent. */
  async consumeScreenGrant(session: AuthSession, target: string, proof?: DeviceActionProof): Promise<void> {
    await this.validateSessionInTransaction(session); await this.store.requireOwner(session.userId);
    if (!(await this.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("local_controller_required", 403);
    await this.consumeDeviceAction(session, { operation: "screen-grant", target }, proof);
  }
  /** Host terminal configuration has its own signed domain and requires a local desktop controller. */
  async consumeTerminalGrant(session: AuthSession, target: string, proof?: DeviceActionProof): Promise<void> {
    await this.validateSessionInTransaction(session); await this.store.requireOwner(session.userId);
    if (!(await this.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("local_controller_required", 403);
    await this.consumeDeviceAction(session, { operation: "terminal-grant", target }, proof);
  }
  /** Cloudflare Tunnel configuration widens the Host's external trust/ingress
   * surface and can spawn local cloudflared. Require an enrolled local owner
   * controller plus a fresh one-use device action proof bound to the command. */
  async consumeCloudflareAction(session: AuthSession, target: string, proof?: DeviceActionProof): Promise<void> {
    await this.validateSessionInTransaction(session); await this.store.requireOwner(session.userId);
    if (!(await this.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("local_controller_required", 403);
    await this.consumeDeviceAction(session, { operation: "cloudflare-tunnel", target }, proof);
  }
  /** Called only inside the mutation transaction, after current owner/trust checks. */
  private async consumeDeviceAction(session: AuthSession | undefined, action: DeviceAction, proof?: DeviceActionProof, admit?: () => void): Promise<DeviceActionStatement> {
    if (!session || !proof) throw new HubError("device_action_proof_required", 403);
    const permit = this.actions.get(proof.nonce);
    this.actions.delete(proof.nonce); // One use, including a failed signature or substituted target.
    if (!permit || permit.statement.expiresAt <= this.now()) throw new HubError("device_action_expired", 403);
    const s = permit.statement;
    if (permit.session !== session || this.tokens.get(s.sessionHash) !== session || s.action.operation !== action.operation || s.action.target !== action.target) throw new HubError("device_action_invalid", 403);
    if (s.targetDigest !== await this.actionTargetDigest(action)) throw new HubError("device_action_target_changed", 409);
    const device = await this.validateSessionInTransaction(session);
    let valid = false;
    try { valid = verify(null, Buffer.from(deviceActionProofText(s)), parsePublicKey(device.public_key), Buffer.from(proof.signature, "base64")); } catch { /* Fail closed for malformed keys/signatures. */ }
    if (!valid) throw new HubError("device_action_invalid", 403);
    if (s.expiresAt <= this.now()) throw new HubError("device_action_expired", 403);
    try { admit?.(); }
    catch (error) {
      // Only a fully validated proof survives quota rejection. Unsigned or
      // substituted attempts neither consume owner quota nor regain a proof.
      if (error instanceof HubError && error.code === "rate_limited") this.actions.set(proof.nonce, permit);
      throw error;
    }
    return structuredClone(s);
  }
  /** Canvas bridge routes (`/api/canvas-agent/state|activate|result`) are
   * authenticated only by a CanvasAgent token, before any session check. Only
   * REJECTED requests are counted per source, so a canvas posting state during a
   * busy Bot turn is never throttled. Once a source has too many rejections in
   * the window, `canvasBridgeRefused` turns its requests away before the token
   * is looked at. */
  canvasBridgeRefused(source: string): void {
    this.prune();
    const limits = isLoopback(source) ? this.trustedLimits : this.limits;
    const entry = limits.get(`canvas-bridge:${rateSource(source)}`);
    if (entry && entry.count > CANVAS_BRIDGE_REJECTIONS) throw new HubError("rate_limited", 429);
  }
  canvasBridgeRejected(source: string): void {
    // `rate` throws once the budget is spent; the caller reports its own 401.
    try { this.rate(`canvas-bridge:${rateSource(source)}`, CANVAS_BRIDGE_REJECTIONS, isLoopback(source) ? "trusted" : "anonymous"); } catch { /* counted */ }
  }
  tlsIdentity(nonce: string, certificate: Buffer, source: string): TlsIdentity {
    this.rate(`tls-identity:${rateSource(source)}`, 60, isLoopback(source) ? "trusted" : "anonymous");
    tlsIdentityNonceSchema.parse(nonce);
    if (!certificate.length) throw new HubError("tls_identity_unavailable", 503);
    const proof: TlsIdentityUnsigned = { v: 1, type: "tls.identity", publicKey: this.publicKey, nonce,
      certificateSha256: createHash("sha256").update(certificate).digest("hex") };
    return { ...proof, signature: sign(null, Buffer.from(tlsIdentityProof(proof)), this.privateKey).toString("base64") };
  }
  async workspacePairingProof(nonce: string, encryptionKey: string, source: string, confirmNetwork?: () => Promise<string | undefined>): Promise<WorkspacePairingProof> {
    this.rate(`workspace-pairing-proof:${rateSource(source)}`, 60, isLoopback(source) ? "trusted" : "anonymous");
    const networkId = await confirmNetwork?.();
    const proof = { nonce, hubPublicKey: this.publicKey, encryptionKey, ...(networkId ? { networkId } : {}) };
    return { ...proof, signature: sign(null, Buffer.from(workspacePairingProofText(proof)), this.privateKey).toString("base64") };
  }
  /** Signed proof for an explicitly authorized edge-terminated HTTPS route
   * (e.g. DIY Cloudflare Tunnel). Never granted loopback trusted quota:
   * unauthenticated callers are bucketed per (source, origin) in a dedicated
   * bounded edge table; when it is full, further callers are served untracked.
   * A caller presenting a session or an enrolled device id is counted in the
   * device table instead (current clients do not send one yet). */
  edgeIdentity(nonce: string, rawOrigin: string, source: string, knownDeviceId?: string): EdgeIdentity {
    const canonicalOrigin = edgeOriginSchema.safeParse(rawOrigin).data ?? "invalid";
    if (knownDeviceId) {
      this.rate(`edge-identity-known:${JSON.stringify([rateSource(source), knownDeviceId, canonicalOrigin])}`, 60, "device");
    } else {
      this.rate(`edge-identity:${JSON.stringify([rateSource(source), canonicalOrigin])}`, 60, "edge");
    }
    tlsIdentityNonceSchema.parse(nonce);
    const origin = edgeOriginSchema.parse(rawOrigin);
    const proof: EdgeIdentityUnsigned = { v: 1, type: "edge.identity", publicKey: this.publicKey, nonce, origin };
    return { ...proof, signature: sign(null, Buffer.from(edgeIdentityProof(proof)), this.privateKey).toString("base64") };
  }
  /** Quiet session lookup for rate-limit bucket isolation only; never authorizes
   * an operation and never emits rejection audits when absent or stale. */
  async activeSessionDeviceId(token: string | undefined): Promise<string | undefined> {
    if (!token) return undefined;
    this.prune();
    const session = this.tokens.get(hashSecret(token));
    if (!session || session.expiresAt <= this.now()) return undefined;
    const device = await this.store.device(session.deviceId);
    if (!device || device.revoked) { this.tokens.delete(hashSecret(token)); return undefined; }
    return session.deviceId;
  }
  async challenge(connectionId: string, deviceId: string, clientNonce: string, source: string): Promise<{ nonce: string; signature: string; publicKey: string }> {
    const device = await this.store.device(deviceId);
    if (!device || device.revoked) {
      this.rate(`challenge-unknown:${rateSource(source)}`, 60, isLoopback(source) ? "trusted" : "anonymous");
      await this.store.audit("auth.rejected", deviceId, { reason: "untrusted_device", source }); throw new HubError("untrusted_device", 401);
    }
    this.rate(`challenge-known:${JSON.stringify([rateSource(source), deviceId])}`, 60, isLoopback(source) ? "trusted" : "device");
    if (!this.challenges.has(connectionId) && this.challenges.size >= 2048) throw new HubError("rate_limited", 429);
    const nonce = randomBytes(32).toString("base64url");
    this.challenges.set(connectionId, { nonce, deviceId, clientNonce, expiresAt: this.now() + CHALLENGE_MS, source });
    return { nonce, publicKey: this.publicKey, signature: sign(null, serverProof(deviceId, nonce, clientNonce), this.privateKey).toString("base64") };
  }
  async authenticate(connectionId: string, signature: string, capabilities?: readonly string[]): Promise<AuthSession & { token: string }> {
    const challenge = this.challenges.get(connectionId);
    this.challenges.delete(connectionId); // Consume even on a failed signature.
    if (!challenge || challenge.expiresAt <= this.now()) { await this.store.audit("auth.rejected", challenge?.deviceId ?? null, { reason: "challenge_expired" }); throw new HubError("challenge_expired", 401); }
    const { deviceId, source, nonce, clientNonce } = challenge;
    const device = await this.store.device(deviceId);
    let valid = false;
    try { valid = !!device && !device.revoked && verify(null, deviceProof(deviceId, nonce, clientNonce), parsePublicKey(device.public_key), Buffer.from(signature, "base64")); } catch { /* Invalid signatures are authentication failures. */ }
    if (!valid || !device) { this.rate(`auth-failed:${JSON.stringify([rateSource(source), deviceId])}`, 5, isLoopback(source) ? "trusted" : "device"); await this.store.audit("auth.rejected", deviceId, { reason: "signature_invalid", source }); throw new HubError("signature_invalid", 401); }
    // A correct proof must not be locked out by another caller's bad signatures.
    const token = randomBytes(32).toString("base64url");
    const session: AuthSession = { deviceId, userId: device.user_id, expiresAt: this.now() + TOKEN_MS, ...(capabilities ? { capabilities: [...capabilities] } : {}) };
    await this.store.db.transaction(async () => {
      await this.validateSessionInTransaction(session);
      await this.store.db.run("UPDATE devices SET last_seen=? WHERE id=?", [this.now(), deviceId]);
      await this.writeNetworkDeviceMarker(deviceId, device.public_key);
    });
    this.tokens.set(hashSecret(token), session);
    await this.store.audit("auth.accepted", deviceId);
    return { ...session, token };
  }
  /** Called after rejection within the rate-checked handshake path, never to
   * bypass a rate-limit error. No session token,
   * profile or other private data is included, and unknown devices are not
   * labelled permanently revoked. The fresh client nonce prevents replay. */
  async revocationDenial(deviceId: string, clientNonce: string): Promise<AuthDenied | undefined> {
    const device = await this.store.device(deviceId);
    if (!device?.revoked) return undefined;
    return authDeniedSchema.parse({ v: 1, type: "auth.denied", code: "device_revoked", deviceId, clientNonce, publicKey: this.publicKey,
      signature: sign(null, Buffer.from(authDeniedProof(deviceId, clientNonce)), this.privateKey).toString("base64") });
  }
  async authorize(token: string | undefined, source = "unknown"): Promise<AuthSession> {
    this.prune();
    const session = token ? this.tokens.get(hashSecret(token)) : undefined;
    if (!session || session.expiresAt <= this.now()) { await this.store.audit("http.rejected", null, { reason: "token_expired_or_invalid", source }); throw new HubError("token_expired_or_invalid", 401); }
    const device = await this.store.device(session.deviceId);
    if (!device || device.revoked) { this.tokens.delete(hashSecret(token!)); throw new HubError("device_revoked", 401); }
    return session;
  }
  async validateSession(session: AuthSession): Promise<Device> {
    return this.store.db.serial(() => this.validateSessionInTransaction(session));
  }
  /** Caller already owns the database queue/transaction; never enqueue recursively. */
  async validateSessionInTransaction(session: AuthSession): Promise<Device> {
    if (session.expiresAt <= this.now()) throw new HubError("session_expired", 401);
    const device = await this.store.db.get<Device>("SELECT * FROM devices WHERE id=?", [session.deviceId]);
    if (!device || device.revoked || device.user_id !== session.userId) throw new HubError("device_revoked", 401);
    if (session.expiresAt <= this.now()) throw new HubError("session_expired", 401);
    return device;
  }
  onRevoke(listener: (deviceId: string) => void): () => void { this.revocationListeners.add(listener); return () => this.revocationListeners.delete(listener); }
  signNetworkManifest(value: NetworkManifest): string {
    if (value.authorityKey !== this.publicKey) throw new HubError("network_not_authority", 403);
    return sign(null, Buffer.from(networkManifestProof(value)), this.privateKey).toString("base64");
  }
  signWorkspaceDissolution(value: Parameters<typeof workspaceDissolutionProof>[0]): string {
    if (value.authorityKey !== this.publicKey) throw new HubError("network_identity_mismatch", 403);
    return sign(null, Buffer.from(workspaceDissolutionProof(value)), this.privateKey).toString("base64");
  }
  signWorkspaceRouteChallenge(value: WorkspaceRouteChallenge): string {
    return sign(null, Buffer.from(workspaceRouteChallengeProof(value)), this.privateKey).toString("base64");
  }
  signWorkspaceRoute(value: WorkspaceRouteAttestation): string {
    if (value.host !== this.publicKey) throw new HubError("network_identity_mismatch", 403);
    return sign(null, Buffer.from(workspaceRouteProof(value)), this.privateKey).toString("base64");
  }
  signNetworkProposal(value: NetworkProposal): string {
    if (value.host.publicKey !== this.publicKey) throw new HubError("network_host_mismatch", 403);
    return sign(null, Buffer.from(networkProposalProof(value)), this.privateKey).toString("base64");
  }
  signNetworkPeer(value: NetworkPeerRequest): string {
    if (value.publicKey !== this.publicKey || value.host.publicKey !== this.publicKey) throw new HubError("network_host_mismatch", 403);
    return sign(null, Buffer.from(networkPeerProof(value)), this.privateKey).toString("base64");
  }
  /** Membership callers have already revoked device rows in one transaction.
   * Notify only after commit, so sockets and bearer tokens observe durable state. */
  notifyRevokedDevices(deviceIds: string[]): void {
    for (const deviceId of new Set(deviceIds)) {
      this.invites.closeCreator(deviceId);
      for (const [hash, session] of this.tokens) if (session.deviceId === deviceId) this.tokens.delete(hash);
      for (const [id, c] of this.challenges) if (c.deviceId === deviceId) this.challenges.delete(id);
      for (const [id, a] of this.actions) if (a.session.deviceId === deviceId) this.actions.delete(id);
      for (const [id, p] of this.projectPresences) if (p.deviceId === deviceId) this.projectPresences.delete(id);
      for (const listener of this.revocationListeners) { try { listener(deviceId); } catch { /* A listener cannot undo committed revocation. */ } }
    }
  }
  async revoke(deviceId: string, approver: string, session?: AuthSession, proof?: DeviceActionProof, validate?: () => Promise<void>): Promise<void> {
    await this.store.db.transaction(async () => {
      await validate?.();
      if (session) {
        if (session.userId !== approver) throw new HubError("device_revoked", 401);
        await this.validateSessionInTransaction(session);
      }
      if (session || approver !== "local-owner") {
        await this.store.requireOwner(approver);
        await this.consumeDeviceAction(session, { operation: "revoke", target: deviceId }, proof);
        if ((await this.localDesktopControllersInTransaction()).has(deviceId)) throw new HubError("local_controller_protected", 403);
      }
      const result = await this.store.db.run("UPDATE devices SET revoked=1,push_json=NULL WHERE id=?", [deviceId]);
      if (!result.changes) throw new HubError("device_not_found", 404);
      await this.store.db.run("DELETE FROM push_bindings WHERE device_id=?", [deviceId]);
      await this.store.db.run("UPDATE push_outbox SET status='cancelled' WHERE device_id=? AND status='pending'", [deviceId]);
    });
    this.notifyRevokedDevices([deviceId]);
    await this.store.audit("device.revoked", session?.deviceId ?? approver, { deviceId });
  }
  forgetConnection(id: string): void { this.challenges.delete(id); }
}
