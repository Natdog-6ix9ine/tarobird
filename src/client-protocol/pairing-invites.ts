import { z } from "zod";
import { hostNameSchema } from "./host-profile.js";
import { deploymentMatchesRoutes, deploymentSchema, MAX_LOCAL_ROUTES, routeSchema, workspaceRoutesSchema } from "./routes.js";
import { signedNetworkProposalSchema } from "./private-network.js";

// Self-contained on purpose: index.ts may import the capability from here, so
// this module must not import index.ts (an import cycle would leave schemas in
// their temporal dead zone). The device fields mirror `pairingSchema`; a test
// keeps both in step.

export const PAIRING_INVITES_CAPABILITY = "pairing-invites.v1";
export const WORKSPACE_INVITATIONS_CAPABILITY = "workspace-invitations.v1";
export const WORKSPACE_DIRECT_JOIN_CAPABILITY = "workspace-direct-join.v1";
export const WORKSPACE_ROUTES_CAPABILITY = "workspace-routes.v1";
export const WORKSPACE_ROUTES_PATH = "/api/network/workspace-routes";
export const workspaceRoutesViewSchema = z.object({ routes: workspaceRoutesSchema }).strict();
export const WORKSPACE_ACCESS_PATH = "/api/network/workspace";
export const WORKSPACE_PAIRING_REVIEW_PATH = "/api/devices/pairing-review";
/** Owner session: POST issues, GET lists the caller's own invites. */
export const PAIRING_INVITES_PATH = "/api/devices/invites";
/** Owner session: closes one of the caller's own invites to new admissions. */
export const PAIRING_INVITE_REVOKE_PATH = "/api/devices/invites/revoke";
/** Query parameter beside `data` in `tarocub://pair?data=...&invite=...`.
 * The v1 `data` JSON is unchanged, so older Apps can still read routes. */
export const PAIRING_INVITE_LINK_PARAM = "invite";
export const PAIRING_INVITE_TTL_MS = 5 * 60_000;
export const MAX_PAIRING_INVITES_PER_CREATOR = 8;
export const MAX_PAIRING_INVITES = 64;

const base64url43 = /^[A-Za-z0-9_-]{43}$/;
/** 32 random bytes, base64url without padding. Shown once to its creator. */
export const pairingInviteTokenSchema = z.string().regex(base64url43);
/** 16 random bytes, base64url without padding. Not a credential. */
export const pairingInviteIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
/** Caller-chosen 32 random bytes (the client's `randomNonce()` format). */
export const pairingRequestIdSchema = z.string().regex(base64url43);
export const workspacePairingScopeSchema = z.object({ networkId: z.string().regex(/^net_[a-f0-9]{64}$/), networkName: hostNameSchema,
  authorityKey: z.string().regex(/^[A-Za-z0-9+/]{59}=$/) }).strict();
export type WorkspacePairingScope = z.infer<typeof workspacePairingScopeSchema>;
export const workspaceAccessSchema = z.object({ canCreate: z.boolean(), canInvite: z.boolean(), workspace: workspacePairingScopeSchema.optional() }).strict();
export type WorkspaceAccess = z.infer<typeof workspaceAccessSchema>;
export function sameWorkspacePairingScope(a: WorkspacePairingScope | undefined, b: WorkspacePairingScope | undefined): boolean {
  return a?.networkId === b?.networkId && a?.authorityKey === b?.authorityKey && a?.networkName === b?.networkName;
}
const workspacePairingFields = { v: z.literal(2), kind: z.literal("connect"), hubPublicKey: z.string(),
  deployment: deploymentSchema.optional(), workspace: workspacePairingScopeSchema, directJoin: z.literal(true).optional() };
const expandedWorkspacePairingSchema = z.object({ ...workspacePairingFields, routes: workspaceRoutesSchema }).strict()
  .refine(payload => payload.routes.length > 0 && payload.workspace.authorityKey === payload.hubPublicKey
    && deploymentMatchesRoutes(payload.deployment, payload.routes), "invalid_workspace_invitation_routes");
const compactWorkspacePairingSchema = z.object({
  ...workspacePairingFields,
  routes: z.array(z.strictObject({
    name: routeSchema.shape.name, url: routeSchema.shape.url, label: routeSchema.shape.label,
    ca: z.number().int().min(0).max(MAX_LOCAL_ROUTES - 1).optional(),
  })).min(1).max(MAX_LOCAL_ROUTES),
  authorities: z.array(routeSchema.shape.certificateAuthority.unwrap()).min(1).max(MAX_LOCAL_ROUTES),
}).strict().refine(({ routes, authorities }) => {
  const used = new Set(routes.flatMap(route => route.ca === undefined ? [] : [route.ca]));
  return used.size === authorities.length && [...used].every(i => i < authorities.length) && new Set(authorities).size === authorities.length;
}, "invalid_workspace_invitation_authorities");
export const workspacePairingPayloadSchema = z.preprocess(value => {
  if (!value || typeof value !== "object" || !("authorities" in value)) return value;
  const compact = compactWorkspacePairingSchema.safeParse(value);
  if (!compact.success) return value;
  const { authorities, routes, ...fields } = compact.data;
  return { ...fields, routes: routes.map(({ ca, ...route }) => ca === undefined ? route : { ...route, certificateAuthority: authorities[ca] }) };
}, expandedWorkspacePairingSchema);
export type WorkspacePairingPayload = z.infer<typeof workspacePairingPayloadSchema>;
/** Twelve separate maximum-size routes, including their own public CAs, fit in a pasteable link. */
export const MAX_WORKSPACE_PAIRING_LINK_LENGTH = 128 * 1024;
export function parsePairingLinkEnvelope(value: string): { data: unknown; invite: string | null } {
  if (value.length > MAX_WORKSPACE_PAIRING_LINK_LENGTH) throw new Error("invalid_pairing_link_length");
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("invalid_pairing_address"); }
  if (url.protocol !== "tarocub:" || url.hostname !== "pair" || url.pathname || url.hash || url.username || url.password || url.port)
    throw new Error("invalid_pairing_address");
  const query = url.searchParams;
  if ([...query.keys()].some(key => key !== "data" && key !== PAIRING_INVITE_LINK_PARAM)
    || query.getAll("data").length !== 1 || query.getAll(PAIRING_INVITE_LINK_PARAM).length > 1)
    throw new Error("invalid_pairing_query");
  return { data: JSON.parse(query.get("data")!), invite: query.get(PAIRING_INVITE_LINK_PARAM) };
}

export function parseWorkspacePairingEnvelope({ data, invite }: ReturnType<typeof parsePairingLinkEnvelope>) {
  return { payload: workspacePairingPayloadSchema.parse(data), invitation: pairingInviteTokenSchema.parse(invite) };
}

export function workspacePairingLink(payload: WorkspacePairingPayload, invite: string): string {
  const { routes, ...fields } = expandedWorkspacePairingSchema.parse(payload);
  const authorities = [...new Set(routes.flatMap(route => route.certificateAuthority ? [route.certificateAuthority] : []))];
  const data = authorities.length ? { ...fields, routes: routes.map(({ certificateAuthority, ...route }) => certificateAuthority ? { ...route, ca: authorities.indexOf(certificateAuthority) } : route), authorities }
    : { ...fields, routes };
  return `tarocub://pair?data=${encodeURIComponent(JSON.stringify(data))}&invite=${pairingInviteTokenSchema.parse(invite)}`;
}

/** A retry with the same `requestId` closes the unclaimed invite that request
 * produced before, so a lost response cannot exhaust the caller's capacity.
 * `replaces` closes one more of the caller's own invites; it never touches
 * another creator's invite. Neither option closes anything if issuance fails. */
export const pairingInviteCreateSchema = z.object({ requestId: pairingRequestIdSchema, replaces: pairingInviteIdSchema.optional(), workspace: workspacePairingScopeSchema.optional(), directJoin: z.literal(true).optional() }).strict();
export type PairingInviteCreate = z.infer<typeof pairingInviteCreateSchema>;
export const pairingInviteRevokeSchema = z.object({ id: pairingInviteIdSchema }).strict();
export type PairingInviteRevoke = z.infer<typeof pairingInviteRevokeSchema>;

const time = z.number().int().nonnegative().safe();
/** Issuance response; the only place the raw token ever appears. */
export const pairingInviteIssuedSchema = z.object({ id: pairingInviteIdSchema, invite: pairingInviteTokenSchema, expiresAt: time, serverTime: time, workspace: workspacePairingScopeSchema.optional(), directJoin: z.literal(true).optional() }).strict();
export type PairingInviteIssued = z.infer<typeof pairingInviteIssuedSchema>;

/**
 * available: may admit one new device until `expiresAt`.
 * claimed:   bound to one device; this never admits a second device. Its
 *            pending request lives until `requestExpiresAt`; approval is
 *            tracked separately (this label is not proof it is still pending).
 * closed:    revoked or replaced before any admission.
 * expired:   reached `expiresAt` before any admission, or its admitted request
 *            passed `requestExpiresAt` (then `device` is still reported).
 * Closing or expiry never deletes a pending request that was already admitted.
 */
export const pairingInviteStateSchema = z.enum(["available", "claimed", "closed", "expired"]);
export type PairingInviteState = z.infer<typeof pairingInviteStateSchema>;
export const pairingInviteStatusSchema = z.object({
  id: pairingInviteIdSchema, state: pairingInviteStateSchema, createdAt: time, expiresAt: time,
  requestExpiresAt: time.optional(),
  device: z.object({ deviceId: z.string(), name: z.string(), platform: z.string() }).strict().optional(),
}).strict();
export type PairingInviteStatus = z.infer<typeof pairingInviteStatusSchema>;
export const pairingInviteListSchema = z.object({ invites: z.array(pairingInviteStatusSchema).max(256), serverTime: time }).strict();
export type PairingInviteList = z.infer<typeof pairingInviteListSchema>;

/** Body of the public `/api/pair`. `invite` and `requestId` are optional only
 * so the Hub can answer `pairing_invite_required` (403) and
 * `pairing_request_id_required` (400) instead of a generic schema error.
 * The App creates `requestId` once per attempt and persists it with the new
 * identity, retaining the invite only until receipt or definitive rejection.
 * Repeating the identical device fields and requestId returns the same code
 * while the admitted request lives, including token-free receipt recovery. This
 * retrieval never admits a request; a Hub restart forgets it. */
const pairingDeviceSchema = z.object({
  deviceId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().min(1).max(100),
  platform: z.enum(["web", "macos", "windows", "ios", "android"]),
  publicKey: z.string().min(32).max(256),
}).strict();
export const pairRequestSchema = pairingDeviceSchema.extend({
  invite: pairingInviteTokenSchema.optional(),
  requestId: pairingRequestIdSchema.optional(),
  workspace: workspacePairingScopeSchema.optional(),
  sharing: signedNetworkProposalSchema.optional(),
  directJoin: z.literal(true).optional(),
}).strict();
export type PairRequest = z.infer<typeof pairRequestSchema>;
/** Unchanged response shape. A retry with the identical device fields and
 * requestId returns the identical code and expiry. */
export const pairingCodeSchema = z.string().regex(/^\d{8}$/);
export const pairingTargetDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const pairResponseSchema = z.object({ code: pairingCodeSchema, expiresAt: time, hubPublicKey: z.string(), workspace: workspacePairingScopeSchema.optional() }).strict();
export type PairResponse = z.infer<typeof pairResponseSchema>;
export const workspaceJoinedSchema = z.object({ joined: z.literal(true), hubPublicKey: z.string(), workspace: workspacePairingScopeSchema }).strict();
export type WorkspaceJoined = z.infer<typeof workspaceJoinedSchema>;
export const workspacePairingReviewSchema = pairingDeviceSchema.extend({ name: hostNameSchema, expiresAt: time, workspace: workspacePairingScopeSchema, targetDigest: pairingTargetDigestSchema,
  sharing: signedNetworkProposalSchema.optional(), existingDevice: z.literal(true).optional() }).strict();
export const workspaceSharingRequestSchema = z.object({ workspace: workspacePairingScopeSchema, sharing: signedNetworkProposalSchema }).strict();
export type WorkspacePairingReview = z.infer<typeof workspacePairingReviewSchema>;

/** Stable `error` codes of the strict path (HTTP status in brackets).
 * - pairing_invite_required [403]: no invite, and no live request admitted for this exact body.
 * - pairing_request_id_required [400]: invite without requestId.
 * - pairing_invite_invalid [403]: unknown, closed, or its creator lost owner trust.
 * - pairing_invite_expired [403]: the invite, or the admitted request, expired.
 * - pairing_invite_used [409]: bound to another device or a different request body.
 * - pairing_invites_full [429]: issuance would exceed a capacity limit.
 * - pairing_invite_not_found [404]: revoke/replaces of an id the caller did not create.
 * - rate_limited [429]: per-invite attempt limit reached.
 * Existing codes stay: device_already_registered [409] (approved: connect),
 * pairing_already_pending [409], invalid_device_key [400]. */
export const PAIRING_INVITE_ERRORS = ["pairing_invite_required", "pairing_request_id_required", "pairing_invite_invalid", "pairing_invite_expired",
  "pairing_invite_used", "pairing_invites_full", "pairing_invite_not_found"] as const;
