import { CHAT_CREATE_BOT, TRUSTED_BOT_COLLABORATION } from "../../src/client-protocol/chat-create-bot.js";
import { PROJECTS_CAPABILITY } from "../../src/client-protocol/projects.js";
import { permanentHttpFailure } from "./retry-backoff.js";
import { AGENT_HANDOFF_CAPABILITY, UNIFIED_HANDOFF_CAPABILITY, AGENT_WORKFLOW_DIRECTORY_CAPABILITY } from "../../src/client-protocol/agent-handoff.js";
import canvasArtifact from "./infinite-canvas-artifact.json";
import { HOST_BALANCE_RESOURCES_CAPABILITY } from "../../src/client-protocol/host-balance-resources.js";
import { WORKSPACE_FILES_CAPABILITY, WORKSPACE_FILES_DISPLAY_PATH_CAPABILITY } from "../../src/client-protocol/workspace-files.js";
import { CONVERSATION_HISTORY_CAPABILITY, HISTORY_SIDE_REASON_QUERY, historyClientSnapshotSchema, historyAnchorPageSchema, historyChangeSchema, historyClientOperationSchema, type HistoryChange, type HistoryClientOperation } from "../../src/client-protocol/conversation-history.js";
import { GROUP_RECIPIENT_KEYS_CAPABILITY, GROUP_RECIPIENT_RETRY_CAPABILITY } from "../../src/client-protocol/group-recipients.js";
import { CROSS_HOST_GROUP_CREATE_CAPABILITY, CROSS_HOST_GROUPS_CAPABILITY } from "../../src/client-protocol/group-members.js";
import { CONVERSATION_BOT_COMMS_CAPABILITY } from "../../src/client-protocol/workspace-comms.js";
import {
  HOST_RESOURCES_CAPABILITY,
  HOST_RESOURCES_PATH,
  HOST_RESOURCES_STOP_PATH,
  hostResourcesSnapshotSchema,
  hostResourceStopRequestSchema,
  hostResourceStopResultSchema,
  type HostResourceStopRequest,
} from "../../src/client-protocol/host-resources.js";
import { historyPendingSchema, historyRecordKey } from "./conversation-history-state.js";
import { ENGINE_QUOTA_CAPABILITY, ENGINE_QUOTA_CURRENCY_CAPABILITY, quotaDirectorySchema, quotaScopeSchema, type QuotaScope } from "../../src/client-protocol/engine-quota.js";
import { CONTEXT_USAGE_CAPABILITY, contextUsageSchema } from "../../src/client-protocol/context-usage.js";
import { WORKBENCH_DESIGN_SHARE_CAPABILITY, designShareRequestFrameSchema, designShareResultFrameSchema, designShareEventFrameSchema, designShareDispatchFrameSchema, designShareCancelFrameSchema, type DesignShareRequest, type DesignShareServerFrame } from "../../src/client-protocol/workbench-design-sharing.js";
import { DesignShareClient, type DesignShareTransport } from "./workbench-design-collaboration.js";
import type { WorkbenchDraft } from "./workbench-draft.js";
import type { DesignCommentAcceptance } from "./design-comment-delivery.js";
import { WORKBENCH_DESIGN_CAPABILITY, WORKBENCH_DESIGN_OPEN_CAPABILITY, WORKBENCH_DESIGN_COMMENTS_CAPABILITY, WORKBENCH_DESIGN_HISTORY_CAPABILITY, WORKBENCH_SLIDES_CAPABILITY } from "../../src/client-protocol/workbench-design.js";
import { DISPATCH_CAPABILITY, DISPATCH_CROSS_HOST_CAPABILITY, dispatchWireRoute, crossHostDispatchGrantCommandSchema, crossHostDispatchGrantsSnapshotSchema, type CrossHostDispatchGrantCommand } from "../../src/client-protocol/dispatch.js";
import { notifiesWhileHidden } from "./dispatcher.js";
import { screenStatusSchema, screenJoinSchema, screenConfigureSchema, screenConfigureText, screenPolicySchema, REMOTE_SCREEN_FLIGHT_CAPABILITY, REMOTE_SCREEN_QHD_CAPABILITY, REMOTE_SCREEN_QUALITY_CAPABILITY, REMOTE_SCREEN_UDP_BOOST_CAPABILITY, type ScreenConfigure } from "../../src/client-protocol/remote-screen.js";
import { estimateServerTimeOffset } from "../../src/client-protocol/screen-metrics.js";
import {
  HOST_TERMINAL_CAPABILITY,
  HOST_TERMINAL_CONFIGURE_PATH,
  HOST_TERMINAL_STATUS_PATH,
  HOST_TERMINALS_PATH,
  terminalConfigureSchema,
  terminalConfigureText,
  terminalCreateSchema,
  terminalOutputSchema,
  terminalPolicySchema,
  terminalSessionInfoSchema,
  terminalStatusSchema,
  type TerminalConfigure,
  type TerminalCreate,
} from "../../src/client-protocol/host-terminal.js";
import type { ScreenQuality } from "../../src/client-protocol/screen-quality.js";
import { routeTrust } from "./route-trust.js";
import { PAIRING_INVITES_CAPABILITY, WORKSPACE_DIRECT_JOIN_CAPABILITY, WORKSPACE_INVITATIONS_CAPABILITY, WORKSPACE_ROUTES_CAPABILITY, pairingTargetDigestSchema } from "../../src/client-protocol/pairing-invites.js";
import { verifyWorkspaceRouteIdentity } from "./workspace-pairing.js";
import { SAVED_WORKSPACES_CAPABILITY } from "../../src/client-protocol/saved-workspaces.js";
import { WORKBENCH_MARKDOWN_CAPABILITY, WORKBENCH_CAPABILITY, workbenchCommandFrameSchema, workbenchCancelFrameSchema, type WorkbenchCommandFrame, type WorkbenchCancelFrame } from "../../src/client-protocol/workbench.js";
import { CANVAS_AGENT_HOST_CAPABILITY, canvasAgentEventFrameSchema, type CanvasAgentEventFrame } from "../../src/client-protocol/infinite-canvas.js";
import { CONVERSATION_BATCH_CAPABILITY, conversationBatchResultSchema, type ConversationBatch } from '../../src/client-protocol/conversation-batch.js';
import { groupReplyWireFrame, changedGroupReply } from "./group-reply-guard.js";
import { rememberGroupReplyCapabilities } from "./group-reply-mode-cache.js";
import { isObsoleteActionCode, UNAVAILABLE_CARD_ACTION, outboxFailureBlocks } from "./outbox-failure.js";
import { clearRememberedPendingPreviews } from "./pending-messages.js";
import { markSendTimingByClientMsgId } from "./send-timing.js";
import { clearMessagesPlanSchema, clearMessagesResultSchema, MESSAGE_CLEAR_CAPABILITY } from "../../src/client-protocol/message-clear.js";
import { deleteMessagesSchema, deleteMessagesResultSchema, MESSAGE_DELETE_CAPABILITY } from "../../src/client-protocol/message-deletion.js";
import { timeoutSignal, anySignal } from "./abort-signals.js";
import { addGlobalListener } from "./global-event-hub.js";
import { conversationFoldersSchema, emptyConversationFolders, type ConversationFoldersState, type FolderEdit } from "../../src/client-protocol/conversation-folders.js";
import { CONVERSATION_PINS_CAPABILITY, conversationPinsSchema, emptyConversationPins, type ConversationPinsState, type PinScope } from "../../src/client-protocol/conversation-pins.js";
import { CROSS_HOST_FOLDER_ORDER_CAPABILITY, crossHostFolderOrderSchema, type CrossHostFolderOrderState } from "../../src/client-protocol/cross-host-folder-order.js";
import { connectionTiming } from "./connection-timing.js";
import { RoutePerformance, ROUTE_OBSERVATION_MS, ROUTE_DWELL_MS, ROUTE_STABLE_PROBE_MS, ROUTE_CANDIDATE_PROBE_MS } from "./route-performance.js";
import { rememberRouteTrust } from "./route-trust.js";
import { connectionErrorMessage, connectionVerificationFailure, nativeLifecycleErrorCode } from "./connection-verification.js";
import { classifyRouteTransportFailure, diagnoseRouteFailures, type RouteDiagnosis } from "./route-diagnostics.js";
import { runtimeHostId } from "./host-registry.js";
import { isEdgeTlsRoute, isRelayRoute, orderedRoutes, localRoutesSchema, deploymentSchema, deploymentMatchesRoutes, type Deployment, type RouteHealth } from "../../src/client-protocol/routes.js";
import { HOST_CLOUDFLARE_CAPABILITY, HOST_CLOUDFLARE_PATH, HOST_CLOUDFLARE_QUICK_PATH, cloudflareQuickActionProofText, cloudflareQuickActionSchema, cloudflareUpdateProofText, cloudflareUpdateSchema, cloudflareViewSchema, type CloudflareQuickAction, type CloudflareUpdate, type CloudflareView } from "../../src/client-protocol/cloudflare.js";
import { avatarSchema, avatarKey, profileUserSchema, type ProfileAvatar, type ProfileCache, type AvatarTarget } from "../../src/client-protocol/avatars.js";
import type { CreateBotInput } from "../../src/client-protocol/bots.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { FrameReader } from "../../src/client-protocol/fragments.js";
import { messageStreamSchema } from "../../src/client-protocol/stream.js";
import { syncShareUploadLimit } from "./share-inbox.js";
import { getLocale, t } from "./i18n.js";
import type { DiffReviewScope } from "./diff-review-draft.js";
import { assertMessageTextSize } from "./message-validation.js";
import { quietNow } from "../../src/client-protocol/push.js";
import { BACKGROUND_TASK_GROUP_CAPABILITY } from "../../src/client-protocol/background-task-group.js";
import { RUN_SCOPES_CAPABILITY, RUN_TAIL_CAPABILITY } from "../../src/client-protocol/run.js";
import { desktopNotice, desktopNotificationLocale, notifiesInConversation } from "./message-notification.js";
import { desktopNotification, type NotificationState } from "./notifications.js";
import { isNativeAppActive, NATIVE_ACTIVE_EVENT, nativePlatform, verifyEd25519 } from "./native.js";
import { NETWORK_SYNC_DIAGNOSTICS_CAPABILITY, PRIVATE_NETWORK_CAPABILITY, PRIVATE_NETWORK_RECOVERY_CAPABILITY, WORKSPACE_REJOIN_CAPABILITY, WORKSPACE_SELF_SHARE_CAPABILITY, WORKSPACE_SHARING_CAPABILITY, WORKSPACE_SHARING_CONTROL_CAPABILITY, networkCanonical, networkCommandSchema, networkCommandResultSchema, networkViewSchema, workspaceDissolutionProof, type NetworkCommandResult, type NetworkCommandInput, type NetworkView, type SignedNetworkManifest, type SignedNetworkProposal } from "../../src/client-protocol/private-network.js";
import { hostProfileSchema, type HostProfileState } from "../../src/client-protocol/host-profile.js";
import { verifyNetworkMembership } from "./network-identity.js";
import { z } from "zod";
import { AUDIO_RECORDING_CAPABILITY, CAPABILITIES, REQUEST_LOCALES_CAPABILITY, MAX_FRAME_BYTES, MAX_FILE_BYTES, uploadLimitsSchema, clientFrameSchema, conversationSchema, eventSchema, type ClientFrame, type Conversation, type Json } from "../../src/client-protocol/index.js";
import { CONVERSATION_SYNC_CAPABILITY, SNAPSHOT_ACTIVITY_CAPABILITY, SYNC_LINEAGE_CAPABILITY, snapshotFrameSchema } from "../../src/client-protocol/snapshot.js";
import { cache as legacyCache, type ClientCache, type OutboxEntry, type Identity, type Route, type PendingPairing, type PendingPinChange } from "./storage.js";
import type { WatchEnqueue } from "./apple-watch-contract.js";
import { screenQualityProfile } from "../../src/client-protocol/screen-quality.js";
import { screenRtcOfferText } from "../../src/client-protocol/screen-rtc.js";
import { screenViewerRtcAvailable } from "./mobile-screen-viewer-transport.js";
import { canReceiveScreenRtc, type ScreenRtcSignaling } from "./screen-rtc-receiver.js";
import { randomNonce, signChallenge, signDeviceAction, verifyHub, verifyRevocation } from "./identity.js";
import { boundDeviceActionStatement, deviceActionSchema } from "../../src/client-protocol/device-actions.js";
import { botMessageGrantsCommandSchema, botMessageGrantsSnapshotSchema, type BotMessageGrantsCommand, crossHostMessageGrantsCommandSchema, crossHostMessageGrantsSnapshotSchema, type CrossHostMessageGrantsCommand } from "../../src/client-protocol/bot-message-grants.js";
import { botMessageSteeringCommandSchema, botMessageSteeringProofPayload, botMessageSteeringSnapshotSchema, type BotMessageSteeringCommand } from "../../src/client-protocol/bot-message-delivery.js";
import { HubHttpError } from "./http-error.js";
/** Bound for `screenStatus` / `screenOpen` / `screenStop` only. */
export const SCREEN_REQUEST_TIMEOUT_MS = 15_000;
import { hubFetch, hubSocket, isDocumentRetired, usesPinnedTransport, type HubSocket } from "./transport.js";
import { knownProjectNavigation, rememberProjectNavigation } from "./project-capability.js";
import type { DownloadOptions } from "./downloads.js";
import { PassiveAttachments, type AttachmentLease } from "./passive-attachments.js";
import type { StopReceipt } from "./run-stop.js";

import { memoryAttachment, sweepTemporaryDownloads, type AttachmentSource } from "./download-buffer.js";
import { DISK_CACHE_MIN_BYTES, diskCacheKey, forgetCachedAttachments, readCachedAttachment, storeCachedAttachment } from "./attachment-disk-cache.js";

export type Bot = { id: string; name: string; engine: string; model: string; effort: string; online: number; managed?: number; deletedAt?: number; defaultAvatar?: string; role?: string; workspacePath?: string };
// `role` is open-ended so a newer Host role cannot reject the whole directory; only "dispatcher" has meaning here.
const botSchema = z.object({ id: z.string(), name: z.string(), engine: z.string(), model: z.string(), effort: z.string(), online: z.number(), managed: z.number().optional(), deletedAt: z.number().optional(), defaultAvatar: z.string().max(64).optional(), role: z.string().max(32).optional(), workspacePath: z.string().max(4096).optional() });
const readySchema = z.object({ workspaceControl: z.literal(true).optional(), serverCapabilities: z.array(z.string()).default([]), conversationFolders: conversationFoldersSchema.optional(), conversationPins: conversationPinsSchema.optional(), crossHostFolderOrder: crossHostFolderOrderSchema.optional(), uploadLimits: uploadLimitsSchema.optional(), user: profileUserSchema, avatars: z.array(avatarSchema).default([]), sessionToken: z.string(), expiresAt: z.number(), serverTime: z.number().optional(), bots: z.array(botSchema), conversations: z.array(conversationSchema) });
export type RouteSyncSource = "host" | "network";
export type RouteSyncResult = { limited: boolean };
export type ConnectionState = ProfileCache & { canvasAgentAvailable?: boolean; /** Host accepts UI locales other than "zh"/"en" in requests. */ requestLocalesAvailable?: boolean; hostResourcesAvailable?: boolean;hostTerminalAvailable?: boolean; savedWorkspacesAvailable?: boolean; audioRecordingMarkerAvailable?: boolean; chatCreateBotAvailable?: boolean; trustedBotCollaboration?: boolean; projectsAvailable?: boolean; /** Last confirmed owner role for project navigation until the profile loads. */ projectsOwnerHint?: boolean; agentHandoffAvailable?: boolean; unifiedHandoffAvailable?: boolean; dispatchAvailable?: boolean; crossHostDispatchAvailable?: boolean; screenAvailable?: boolean; /** Host accepts `screenOpen({ flight })` and an `ack` with `heldMs`. */ screenFlightAvailable?: boolean; /** Host accepts `screenOpen({ quality })`; the target may still refuse (`screen_quality_unsupported`). */ screenQualityAvailable?: boolean; screenQhdAvailable?: boolean; /** Host accepts `screenConfigure({ udpBoost })` and `includeUdpStatus=1`. */ screenUdpBoostAvailable?: boolean; workbenchAvailable?: boolean; workbenchMarkdownAvailable?: boolean; workbenchDesignAvailable?: boolean; workbenchDesignOpenAvailable?: boolean; workbenchSlidesAvailable?: boolean; workbenchDesignCommentsAvailable?: boolean; workbenchDesignHistoryAvailable?: boolean; workbenchDesignShareAvailable?:boolean; pairingInvitesAvailable?: boolean; workspaceInvitationsAvailable?: boolean; workspaceSharingAvailable?: boolean; workspaceControl?: boolean; workspaceRoutesAvailable?: boolean; conversationBatchAvailable?: boolean; routeSync?: Partial<Record<RouteSyncSource, RouteSyncResult>>; engineTasksAvailable?: boolean; botCommsAvailable?: boolean; historyAvailable?: boolean; piSessionAvailable?: boolean; sideAvailable?: boolean; syncProgress?: { completed: number; total: number; indeterminate?: boolean }; groupDiscussionAvailable?: boolean; groupDiscussionComposerAvailable?: boolean; groupDiscussionRecoveryAvailable?: boolean; groupReplyGuardAvailable?: boolean; groupParallelAvailable?: boolean; crossHostGroupsAvailable?: boolean; crossHostGroupCreateAvailable?: boolean; groupRecipientKeysAvailable?: boolean; groupRecipientRetryAvailable?: boolean; voiceSettingsAvailable?: boolean; widgetSettingsAvailable?: boolean; engineSettingsAvailable?: boolean; engineQuotaAvailable?: boolean; engineQuotaCurrencyAvailable?: boolean; /** Host serves a conversation's context usage. */ contextUsageAvailable?: boolean; backupSettingsAvailable?: boolean; routeSelection?: { reason: "initial" | "reconnected" | "failover" | "quality"; changedAt: number }; hostRoutesAvailable?: boolean; hostBalanceResourcesAvailable?: boolean; hostLanSelectionAvailable?: boolean; cloudflareRoutesAvailable?: boolean; /** Host serves owner File Center › 附件管理 (`attachments.admin.v1`). */ attachmentAdminAvailable?: boolean; /** Bumped when this device deleted host attachments. */ attachmentDeletions?: number; workspaceDiffAvailable?: boolean; workspaceFilesAvailable?: boolean; workspaceFilesDisplayPathAvailable?: boolean; runChangesAvailable?: boolean; asrSetupAvailable?: boolean; navigationGraceUntil?: number; serverTimeOffset?: number; network?: NetworkView; networkChange?: NetworkView; networkAvailable?: boolean; networkRecoveryAvailable?: boolean; hostProfile?: HostProfileState; conversationFolders?: ConversationFoldersState; foldersAvailable?: boolean; conversationPins?: ConversationPinsState; pinsAvailable?: boolean; crossHostFolderOrder?: CrossHostFolderOrderState; crossHostFolderOrderAvailable?: boolean; runScopesAvailable?: boolean; runGroupsAvailable?: boolean; runTailAvailable?: boolean; folderReorderAvailable?: boolean; folderPinAvailable?: boolean; conversationAvatarsAvailable?: boolean; cacheRevision: number; notifications?: NotificationState; routeHealth?: RouteHealth[]; routeDiagnosis?: RouteDiagnosis; maxFileBytes?: number; status: "offline" | "connecting" | "online"; route?: Route; latency?: number; error?: string; awaitingApproval?: boolean; bots: Bot[]; deletedBots?: Bot[]; /** A dispatcher's hidden engine workers: named in their ticket chats, never listed. */ dispatchWorkers?: Bot[]; botDeletionAvailable?: boolean; promptQueueAvailable?: boolean; messageDeletionAvailable?: boolean; messageClearAvailable?: boolean; outbox: number };
class RouteDiagnosisError extends Error {
  constructor(readonly diagnosis: RouteDiagnosis) {
    super(diagnosis.message);
  }
}
export type OutboxSettlement = { entry: OutboxEntry; revision: number; queueRevision: number; messageAccepted: boolean };
function isPermanentPinRejection(error: unknown): boolean {
  if (!(error instanceof HubHttpError)) return false;
  if (error.status === 400 && (error.code === "invalid_request" || error.code === "invalid_json")) return true;
  if (error.status === 404 && error.code === "conversation_not_available") return true;
  if (error.status === 409 && error.code === "pin_limit") return true;
  if (error.status === 413 && error.code === "body_too_large") return true;
  return false;
}
export class HubConnection {
  workflowDirectoryAvailable = false;
  state: ConnectionState = { cacheRevision: 0, status: "offline", bots: [], outbox: 0, avatars: [] };
  private navigationGraceTimer?: ReturnType<typeof setTimeout>;
  private outboxVersion = 0;
  /** Invalidates discussion views without treating every streamed text token as a change. */
  groupDiscussionRevision = 0;
  get outboxRevision(): number { return this.outboxVersion; }
  private invalidateCachedMessages(conversationId?: string): void {
    (this.cache as { invalidateMessages?: (id?: string) => void }).invalidateMessages?.(conversationId);
  }
  /** Request fresh local views without reconnecting or sending application data. */
  refreshCache(): void { this.invalidateCachedMessages(); this.update({}, true); }
  async pinConversation(id: string, pinned: boolean, scope: PinScope = "group"): Promise<void> {
    const synced = await this.cache.conversationPins?.();
    const isOnline = this.state.status === "online" && !!this.state.pinsAvailable && !this.closed;
    const queuePending = !!synced || isOnline;
    const liveEpoch = isOnline ? this.authenticatedSessionEpoch : undefined;
    const offset = this.state.serverTimeOffset ?? await this.cache.serverTimeOffset?.() ?? 0;
    const at = Math.max(0, Math.round(Date.now() + offset));
    const seq = await this.cache.setPinned(id, pinned, scope, queuePending ? { at, identity: this.identity, queuePending: true } : undefined);
    const key = `${scope}:${id}`;
    if (typeof seq === "number" && liveEpoch !== undefined && !this.closed && this.state.status === "online" && this.state.pinsAvailable && this.authenticatedSessionEpoch === liveEpoch) {
      this.livePinChanges.set(key, { seq, epoch: liveEpoch });
    } else {
      this.livePinChanges.delete(key);
    }
    this.refreshCache();
    if (this.state.status === "online" && this.state.pinsAvailable && !this.closed) {
      void this.syncPinsWithHost(this.generation);
    }
  }
  async syncPins(): Promise<void> {
    if (this.state.status === "online" && this.state.pinsAvailable && !this.closed) {
      await this.syncPinsWithHost(this.generation);
    } else {
      await this.pinSyncQueue;
    }
  }
  /** Request fresh local views of one conversation (pending rows, history fences). */
  refreshConversation(id: string): void { this.invalidateCachedMessages(id); this.changedConversations.add(id); this.update({}, true, true); }
  /** Outbox writes change only the durable queue, not cached message history.
   * Notify outbox observers via `outboxRevision` without marking any
   * conversation's message history dirty or advancing `cacheRevision`. */
  private outboxChanged(): void {
    this.outboxVersion++;
    this.update();
  }
  private outboxSettlements = new Set<(receipt: OutboxSettlement) => void>();
  private outboxQueued = new Set<(frame: ClientFrame) => void>();
  private avatarLoads = new Map<string, Promise<Blob>>();
  private readonly passiveAttachments = new PassiveAttachments(
    id => this.cache.attachment(id).catch(() => undefined),
    (id, signal) => {
      if (this.closed || this.state.status !== "online" || !this.token || !this.state.route) return Promise.reject(new Error(t("当前离线，附件尚未缓存")));
      return this.downloadBlob(id, { signal });
    },
  );
  private listeners = new Set<() => void>(); private ws?: HubSocket; private closed = false; private generation = 0; private stopFailures = 0;
  private globalCleanups: (() => void)[] = [];
  private signing?: Promise<string>;
  private closingReceive?: { generation: number; resume: boolean };
  private userId?: string; private notificationRequest = 0;
  private token?: string; private renewal?: ReturnType<typeof setTimeout>; private reconnect?: ReturnType<typeof setTimeout>; private heartbeat?: ReturnType<typeof setInterval>; private lastPong = 0;
  private syncing = true; private inflight?: string; private inflightEntry?: OutboxEntry; private retry = 0;
  private independentSync = false;
  private pendingSync = new Set<string>();
  private syncProgressPublishedAt = -Infinity;
  private cacheFull = false;
  private replayEvents = 0;
  private eventRefresh?: ReturnType<typeof setTimeout>;
  private globalConversationRevision = 0;
  private readonly conversationRevisions = new Map<string, number>();
  private readonly changedConversations = new Set<string>();
  private readonly urgentConversationRevisions = new Map<string, number>();
  private readonly urgentConversations = new Set<string>();
  /** A board pane only rereads history touched by an event. Global invalidations
   * (snapshot, reconnect, local outbox reconciliation) still refresh every pane. */
  conversationRevision(id: string): number { return Math.max(this.globalConversationRevision, this.conversationRevisions.get(id) ?? 0); }
  /** Monotonic per-conversation revision bumped on urgent user-message arrivals
   * so active views bypass streaming read-gap throttling immediately. */
  conversationImmediateRevision(id: string): number { return this.urgentConversationRevisions.get(id) ?? 0; }
  private outboxRetry?: ReturnType<typeof setTimeout>;
  private probeTimer?: ReturnType<typeof setInterval>; private handshake?: ReturnType<typeof setTimeout>; private probing = false;
  private preferredProbeAt = 0; private preferredProbeMisses = 0; private preferredProbeStarted = -Infinity;
  private activeMessages = new Set<string>(); private failedRoutes = new Map<string, { until: number; attempts: number }>(); private preferred?: { url: string; count: number; since: number }; private lastTraffic = 0;
  private routeHandoff?: { route: Route; latency: number; generation: number; routes: Route[]; expiresAt: number };
  private httpEpoch = new AbortController(); private fileTransfers = 0;
  private routeWrites: Promise<void> = Promise.resolve();
  private httpMutations = 0;
  private readonly routePerformance = new RoutePerformance();
  private probeBatch = 0;
  private probeAbort?: AbortController;
  private probeCompletion?: Promise<void>;
  private lastConnectedUrl?: string;
  private lastRouteChange = 0;
  private started = false;
  private starting?: Promise<void>;
  private lifecycle = 0;
  private folderUpdates: Promise<void> = Promise.resolve();
  private folderVersion = 0;
  private pinUpdates: Promise<void> = Promise.resolve();
  private pinVersion = 0;
  private pinSyncQueue: Promise<void> = Promise.resolve();
  private pinSyncPending = false;
  private pinSyncTargetGeneration = -1;
  private readonly livePinChanges = new Map<string, { seq: number; epoch: number }>();
  private crossHostFolderOrderUpdates: Promise<void> = Promise.resolve();
  private crossHostFolderOrderVersion = 0;
  networkKnown?: SignedNetworkManifest;
  networkRemote?: SignedNetworkManifest;
  networkDeparture?: SignedNetworkManifest;
  private departureRequest?: AbortController;
  private networkPin?: {id:string;authorityKey:string};
  private networkBlocked = false;
  private deviceRevoked = false;
  private pairingRequired = false;
  private networkRevision = 0;
  private lastHostProfileRefreshAt = 0;
  pinNetwork(id:string, authorityKey:string): void { this.networkPin = {id, authorityKey}; }
  suspendNetwork(): void { if (this.deviceRevoked) return; this.networkBlocked = true; this.close(true); this.update({error:t("网络授权已失效"), routeDiagnosis: undefined}); }
  get isNetworkBlocked(): boolean { return this.networkBlocked; }
  get isRevoked(): boolean { return this.deviceRevoked; }
  get isReadOnly(): boolean { return this.networkBlocked || this.deviceRevoked || this.pairingRequired || !!this.workspaceDepartureComplete; }
  get isClosed(): boolean { return this.closed; }
  /** start() has run and close() has not: a first `ready` may still arrive. */
  get isStarted(): boolean { return this.started && !this.closed; }
  workspaceSharingControlAvailable = false;
  workspaceSelfShareAvailable = false;
  workspaceRejoinAvailable = false;
  workspaceDirectJoinAvailable = false;
  networkSyncDiagnosticsAvailable = false;
  beginFileTransfer(): () => void { this.fileTransfers++; let released = false; return () => { if (!released) { released = true; this.fileTransfers--; this.lastTraffic = Date.now(); } }; }
  private readonly presence = (event?: Event) => {
    const active = isNativeAppActive();
    if (!this.state.workspaceControl) void this.send({ v: 1, type: "presence", foreground: document.visibilityState === "visible" && document.hasFocus() && active }).catch(() => undefined);
    if (document.hidden || !active) {
      this.preferred = undefined;
      // A new foreground after a real background transition gets a fresh probe;
      // an earlier wake's timer must not consume that opportunity to answer.
      if (nativePlatform() === "ios") { this.clearForegroundProbe(); this.awaitingForegroundProbe = false; }
    }
    else if (event?.type === "visibilitychange" || event?.type === "focus") this.resume();
  };
  onCommands?: (values: Json, botId?: string, query?: string) => void;
  private readonly commandListeners = new Set<(values: Json, botId?: string, query?: string, conversationId?: string) => void>();
  subscribeCommands(listener: (values: Json, botId?: string, query?: string, conversationId?: string) => void): () => void {
    this.commandListeners.add(listener); return () => { this.commandListeners.delete(listener); };
  }
  private readonly inboxListeners = new Set<() => void>();
  subscribeInboxChanged(listener: () => void): () => void {
    this.inboxListeners.add(listener); return () => { this.inboxListeners.delete(listener); };
  }
  // Design sharing (Opus-owned section): one raw transport, one correlator.
  private readonly designShareFrameListeners = new Set<(frame: DesignShareServerFrame) => void>();
  private readonly designShareStatusListeners = new Set<(online: boolean) => void>();
  private designShareOnline = false;
  /** Raw, live socket transport for one DesignShareClient per connection.
   * Sharing requests must never enter the durable chat outbox. */
  readonly designShareTransport: DesignShareTransport = {
    send: input => {
      if (!this.state.workbenchDesignShareAvailable || this.state.status !== "online" || this.closed || this.isReadOnly || !this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error("design_share_app_unavailable");
      const frame = designShareRequestFrameSchema.parse(input);
      this.ws.send(JSON.stringify(frame));
    },
    onFrame: listener => { this.designShareFrameListeners.add(listener); return () => { this.designShareFrameListeners.delete(listener); }; },
    /** Sharing sessions retire at once when the socket leaves `online`; recovery is an explicit attach/join. */
    onStatus: listener => { this.designShareStatusListeners.add(listener); return () => { this.designShareStatusListeners.delete(listener); }; },
  };
  private designShareClient?: DesignShareClient;
  /** The App's only design-share correlator for this connection. */
  get designShares(): DesignShareClient { return this.designShareClient ??= new DesignShareClient(this.designShareTransport); }
  private designShareStatus(online: boolean): void {
    if (online === this.designShareOnline) return;
    this.designShareOnline = online;
    // Requests already written to the old socket may have reached the Host: unknown, never "not executed".
    if (!online) this.designShareClient?.abortPending("design_share_outcome_unknown");
    for (const listener of [...this.designShareStatusListeners]) { try { listener(online); } catch { /* A retired window cannot block the connection. */ } }
  }
  private emitDesignShareFrame(frame: DesignShareServerFrame): void {
    for (const listener of this.designShareFrameListeners) { try { listener(frame); } catch { /* A retired window cannot block the socket reader. */ } }
  }
  /** Compatibility: non-result frames, through the same single correlator. */
  subscribeDesignShares(listener: (frame: Exclude<DesignShareServerFrame, { type: "design.share.result" }>) => void) { return this.designShares.on(frame => { if (frame.type !== "design.share.result") listener(frame); }); }
  /** Compatibility promise API; the request is correlated by `designShares`, not a second map. */
  designShare(request: DesignShareRequest, requestId = crypto.randomUUID().replaceAll("-", "")): Promise<unknown> { return this.designShares.request(request, requestId); }
  private readonly workbenchListeners = new Set<(frame: WorkbenchCommandFrame | WorkbenchCancelFrame) => void>();
  subscribeWorkbench(listener: (frame: WorkbenchCommandFrame | WorkbenchCancelFrame) => void): () => void {
    this.workbenchListeners.add(listener); return () => { this.workbenchListeners.delete(listener); };
  }
  private readonly canvasAgentSessions = new Map<string, {
    conversationId: string;
    windowId: string;
    tabId: string;
    clientId: string;
    token: string;
    expiresAt: number;
    protocolVersion: number;
    onEvent: (event: CanvasAgentEventFrame) => void;
    renewTimer?: ReturnType<typeof setTimeout>;
    closed: boolean;
    renewing?: boolean;
  }>();
  private readonly canvasAgentStarts = new Map<string, { cancelled: boolean }>();
  private readonly canvasAgentHelloWaiters = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(readonly identity: Identity, readonly cache: ClientCache = legacyCache, private readonly hostName?: () => string | undefined,
    private readonly workspaceDepartureComplete?: () => Promise<void>) {
    rememberRouteTrust(identity.routes, identity.hubPublicKey);
    // Sticky navigation: start with the last ready-confirmed capability, not the legacy layout.
    const known = knownProjectNavigation(identity);
    if (known) this.state = { ...this.state, projectsAvailable: known.projects, projectsOwnerHint: known.owner };
  }
  private authenticatedSessionEpoch = 0;
  /** Monotonic local identity for each successfully authenticated WS session.
   * Session-scoped registrations must renew even when their content is unchanged. */
  get sessionEpoch(): number { return this.authenticatedSessionEpoch; }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  subscribeOutboxSettlement(listener: (receipt: OutboxSettlement) => void): () => void { this.outboxSettlements.add(listener); return () => this.outboxSettlements.delete(listener); }
  subscribeOutboxQueued(listener: (frame: ClientFrame) => void): () => void { this.outboxQueued.add(listener); return () => this.outboxQueued.delete(listener); }
  private settleOutbox(entry: OutboxEntry | undefined, messageAccepted: boolean): void {
    if (!entry || this.closed) return;
    const receipt = { entry, revision: this.state.cacheRevision, queueRevision: this.outboxVersion, messageAccepted };
    this.outboxSettlements.forEach(listener => listener(receipt));
  }
  private update(changes: Partial<ConnectionState> = {}, cacheChanged = false, scoped = false): void {
    if (changes.status) this.designShareStatus(changes.status === "online");
    clearTimeout(this.eventRefresh); this.eventRefresh = undefined;
    // A display-only grace period for an established host that loses its link.
    // Retry/handshake transitions never renew it; transport authority stays offline.
    let navigationGraceUntil = this.state.navigationGraceUntil;
    if ((changes.status ?? this.state.status) === "online" || this.closed || this.isReadOnly) navigationGraceUntil = undefined;
    else if (this.state.status === "online" && changes.status) navigationGraceUntil = Date.now() + 5 * 60_000;
    else if (navigationGraceUntil !== undefined && Date.now() >= navigationGraceUntil) navigationGraceUntil = undefined;
    if (navigationGraceUntil !== this.state.navigationGraceUntil) {
      clearTimeout(this.navigationGraceTimer); this.navigationGraceTimer = undefined;
      if (navigationGraceUntil !== undefined) this.navigationGraceTimer = setTimeout(() => this.update(), Math.max(0, navigationGraceUntil - Date.now()));
    }
    changes = { ...changes, navigationGraceUntil };
    // Any state transition also publishes a committed replay prefix, including
    // disconnect/error before a batch fills. Cache writes and cursors still
    // commit per event; only redundant UI/history reads are coalesced.
    const changed = cacheChanged || this.replayEvents > 0; this.replayEvents = 0;
    if (changed) {
      const revision = this.state.cacheRevision + 1;
      if (cacheChanged && !scoped) { this.globalConversationRevision = revision; this.conversationRevisions.clear(); }
      else for (const id of this.changedConversations) this.conversationRevisions.set(id, revision);
      this.changedConversations.clear();
      for (const id of this.urgentConversations) this.urgentConversationRevisions.set(id, revision);
      this.urgentConversations.clear();
    }
    this.state = { ...this.state, ...changes, cacheRevision: this.state.cacheRevision + Number(changed) }; this.listeners.forEach((f) => f());
  }
  private eventApplied(conversationId: string, coalesce = false, receiving: () => boolean = () => false, urgent = false): void {
    this.changedConversations.add(conversationId);
    if (urgent) this.urgentConversations.add(conversationId);
    const replaying = this.syncing && this.state.status === "online" && (!this.independentSync || this.pendingSync.has(conversationId));
    // History clears and plain-text streams can contain many small updates.
    // Keep every cache write/cursor durable, but avoid rereading the entire
    // conversation after each one. Flush a short tail even with no next event;
    // ordinary events, receipts and connection transitions flush immediately.
    if ((replaying || coalesce && !this.closed && this.state.status === "online") && ++this.replayEvents < 32) {
      if (!replaying && !this.eventRefresh) {
        // Do not insert a full history read between every slow cache write in
        // an already-received burst. The 32-event cap still publishes progress;
        // once the receive queue drains, this timer publishes its final tail.
        const flush = () => {
          if (receiving()) this.eventRefresh = setTimeout(flush, 60);
          else this.update({}, true, true);
        };
        this.eventRefresh = setTimeout(flush, 60);
      }
      return;
    }
    this.update({}, true, true);
  }
  start(): Promise<void> {
    if (this.pairingRequired) return Promise.resolve();
    if (this.cache.isClosed) {
      this.cacheUnavailable();
      return Promise.reject(new Error(connectionErrorMessage("local_cache_unavailable")));
    }
    if (this.started) return this.starting ?? Promise.resolve();
    this.started = true; this.closed = false; const lifecycle = ++this.lifecycle;
    if (this.httpEpoch.signal.aborted) this.httpEpoch = new AbortController();
    this.globalCleanups.forEach(fn => fn());
    this.globalCleanups = [
      addGlobalListener(window, "online", this.networkOnline),
      addGlobalListener(document, "visibilitychange", this.presence),
      addGlobalListener(window, "focus", this.presence),
      addGlobalListener(window, "blur", this.presence),
    ];
    window.addEventListener(NATIVE_ACTIVE_EVENT, this.presence);
    const work = (async () => {
      const [active, profiles, revoked, stored, outbox, conversationFolders, conversationPins, crossHostFolderOrder, membership] = await Promise.all([this.cache.activeMessages(), this.cache.profiles(), this.cache.identityRevoked(this.identity), this.cache.identity(), this.cache.outbox(), this.cache.conversationFolders(), this.cache.conversationPins?.(), this.cache.crossHostFolderOrder?.(), this.cache.networkMembership()]);
      if (this.closed || lifecycle !== this.lifecycle) return;
      if (!stored || stored.deviceId !== this.identity.deviceId || stored.hubPublicKey !== this.identity.hubPublicKey) throw new Error("host_cache_identity_mismatch");
      if (await this.cache.pendingReset()) throw new Error("local_reset_in_progress");
      if (this.closed || lifecycle !== this.lifecycle) return;
      let cachedNetwork: NetworkView | undefined;
      if (membership) {
        this.networkKnown = verifyNetworkMembership(membership, this.identity.hubPublicKey); this.networkPin = membership.manifest;
        const host = membership.manifest.hosts.find(value => value.publicKey === this.identity.hubPublicKey)!;
        cachedNetwork = { host, membership, sync: host.revoked ? "removed" : "waiting", lastSyncedAt: 0 };
      }
      this.activeMessages = new Set(active); this.update({ ...profiles, conversationFolders, conversationPins, crossHostFolderOrder, outbox: outbox.length, ...(cachedNetwork ? { network: cachedNetwork } : {}) }, true);
      if (revoked) {
        this.deviceRevoked = true; if (this.networkPin) this.networkBlocked = true; this.close();
        this.update({ error: t("此设备已被吊销，请重新配对"), routeDiagnosis: undefined });
        await this.workspaceDepartureComplete?.();
        return;
      }
      if (this.networkBlocked) { this.suspendNetwork(); return; }
      void this.downloadCheckpoints.sweep().catch(() => undefined);
      void sweepTemporaryDownloads().catch(() => undefined);
      await this.connect();
    })();
    this.starting = work.catch((error: unknown) => {
      if (lifecycle === this.lifecycle) {
        if (this.cache.isClosed) { this.cacheUnavailable(); throw new Error(connectionErrorMessage("local_cache_unavailable")); }
        else { this.close(); this.update({ error: error instanceof Error ? error.message : t("连接失败"), routeDiagnosis: undefined }); }
      }
      throw error;
    }).finally(() => { if (lifecycle === this.lifecycle) this.starting = undefined; });
    return this.starting;
  }
  private readonly networkOnline = () => this.resume();
  private awaitingForegroundProbe = false;
  private foregroundProbe?: ReturnType<typeof setTimeout>;
  private clearForegroundProbe(): void { clearTimeout(this.foregroundProbe); this.foregroundProbe = undefined; }
  resume(force = false): void {
    // Background timers may be suspended. Expire the display grace on wake-up
    // even when an existing handshake is still in progress.
    if (this.state.navigationGraceUntil !== undefined && Date.now() >= this.state.navigationGraceUntil) this.update();
    if (this.closed || this.starting) return;
    if (this.cache.isClosed) { this.cacheUnavailable(); return; }
    this.cacheFull = false; // A foreground/manual retry may follow storage cleanup.
    // Native close and foreground events can arrive together after suspension.
    // Preserve frames already received (including receipts and signed denials)
    // before changing the socket generation, even for an explicit retry.
    if (this.closingReceive?.generation === this.generation) {
      this.closingReceive.resume = true; return;
    }
    // Route probing and authentication already have bounded timeouts. Repeated
    // wake-up signals must not tear down a slow handshake before it can finish.
    if (!force && this.state.status === "connecting") return;
    if (!force && this.state.status === "online" && this.ws?.readyState === WebSocket.OPEN) {
      // Foregrounding a healthy app must not cancel its requests. The heartbeat
      // retires a stale socket if this fresh liveness probe goes unanswered.
      // Grant one wake-up grace period, not a new lease for every duplicate
      // foreground/online signal. Only incoming traffic proves this link alive.
      if (!this.awaitingForegroundProbe) {
        this.lastPong = performance.now(); this.awaitingForegroundProbe = true;
        if (nativePlatform() === "ios") {
          const ws = this.ws, generation = this.generation, started = performance.now();
          const probe = setTimeout(() => {
            if (this.foregroundProbe !== probe) return;
            this.foregroundProbe = undefined;
            if (this.closed || generation !== this.generation || this.ws !== ws || !this.awaitingForegroundProbe) return;
            if (document.hidden || document.visibilityState !== "visible") { this.awaitingForegroundProbe = false; return; }
            // A suspended/busy WebView can deliver a late timer before queued
            // native frames. Leave that case to the existing steady heartbeat.
            if (performance.now() - started > 8000) return;
            // Refresh this socket without marking its route unhealthy solely
            // because iOS suspended the client. Authentication still runs anew.
            this.abandon(ws, generation, false);
          }, 5000);
          this.foregroundProbe = probe;
        }
      }
      this.ws.send('{"v":1,"type":"ping"}');
      void this.pollPreferredRoute(this.generation, true); return;
    }
    this.retry = 0;
    if (this.reconnect) clearTimeout(this.reconnect);
    if (this.ws) this.abandon(this.ws, this.generation, false); else void this.connect();
  }
  private failRoute(): void {
    const url = this.state.route?.url; if (!url) return;
    this.routePerformance.failed(url, Date.now());
    const attempts = (this.failedRoutes.get(url)?.attempts ?? 0) + 1;
    this.failedRoutes.set(url, { attempts, until: Date.now() + Math.min(60_000, 5000 * 2 ** Math.min(attempts - 1, 4)) }); this.preferred = undefined; this.routeHandoff = undefined;
  }
  /** A retired IndexedDB handle cannot recover by probing a healthy Hub again.
   * Keep identity/outbox/drafts untouched. This connection never reuses a retired handle. */
  private cacheUnavailable(): void {
    if (this.closed) return;
    this.close(true);
    this.update({ error: connectionErrorMessage("local_cache_unavailable"), routeDiagnosis: undefined });
  }
  private async selectRoute(allowCooldown = false, generation = this.generation): Promise<{ route: Route; latency: number }> {
    rememberRouteTrust(this.identity.routes, this.identity.hubPublicKey);
    const configuredRoutes = this.identity.routes, prioritized = orderedRoutes(configuredRoutes);
    // Keep the last working path first unless it is cooling down. Give two
    // relays a slot in the initial four so stale LAN addresses cannot make the
    // backup relay wait for the first pass of probe deadlines.
    const last = prioritized.findIndex(route => route.url === this.lastConnectedUrl);
    if (last > 0) prioritized.unshift(...prioritized.splice(last, 1));
    const now = Date.now();
    const cooling = (route: Route) => (this.failedRoutes.get(route.url)?.until ?? 0) > now;
    prioritized.sort((a, b) => Number(cooling(a)) - Number(cooling(b)));
    const parallel = 4;
    const firstRelays = prioritized.filter(route => isRelayRoute(route) && !cooling(route)).slice(0, 2);
    const firstBatch = new Set([...firstRelays, ...prioritized.filter(route => !firstRelays.includes(route)).slice(0, parallel - firstRelays.length)]);
    const routes = [...prioritized.filter(route => firstBatch.has(route)), ...prioritized.filter(route => !firstBatch.has(route))];
    const batch = ++this.probeBatch;
    const current = () => !this.closed && generation === this.generation && configuredRoutes === this.identity.routes && batch === this.probeBatch;
    // Drain canceled work before another batch enters the queue. Cold-start
    // early selection must not allow background/reconnect batches to overlap.
    if (this.probeCompletion) { this.probeAbort?.abort(); await this.probeCompletion; }
    if (!current()) throw new Error("route_probe_superseded");
    const controller = new AbortController(); this.probeAbort = controller;
    const settled: (RouteHealth | undefined)[] = [];
    const attemptErrors = new Map<string, unknown>();
    let localFailure: string | undefined, cursor = 0;
    let release: (() => void) | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined, fallbackGrace: ReturnType<typeof setTimeout> | undefined;
    const early = allowCooldown ? new Promise<void>(resolve => { release = resolve; }) : undefined;
    const probe = async (route: Route): Promise<RouteHealth> => {
      const started = performance.now();
      try {
        const signal = anySignal([controller.signal, timeoutSignal(connectionTiming(route, usesPinnedTransport()).probeMs)]);
        const response = await hubFetch(route.url, "/health", this.identity.hubPublicKey, { signal, cache: "no-store" });
        const result = z.object({ publicKey: z.string(), ok: z.literal(true) }).parse(await response.json());
        if (!response.ok) throw new Error("route_unavailable");
        if (result.publicKey !== this.identity.hubPublicKey) {
          attemptErrors.set(route.url, "tls_identity_mismatch");
          return { url: route.url, status: "wrong-hub", failure: "identity-mismatch" };
        }
        if (!usesPinnedTransport() && this.identity.hubPublicKey && (this.identity.pendingPairing?.request?.workspace || this.networkKnown?.manifest.v === 3)) {
          await verifyWorkspaceRouteIdentity(route, this.identity.hubPublicKey, signal);
        }
        return { url: route.url, status: (this.failedRoutes.get(route.url)?.until ?? 0) > Date.now() ? "cooldown" : "reachable", latency: Math.round(performance.now() - started) };
      } catch (error) {
        attemptErrors.set(route.url, error);
        const localCode = nativeLifecycleErrorCode(error);
        if (localCode) localFailure = connectionErrorMessage(localCode);
        const failure = connectionVerificationFailure(error);
        const reason = failure ? undefined : classifyRouteTransportFailure(error, route);
        return { url: route.url, status: failure === "identity-mismatch" ? "wrong-hub" : "unreachable", ...(failure ? { failure } : {}), ...(reason ? { reason } : {}) };
      }
    };
    const worker = async () => {
      while (cursor < routes.length && current()) {
        const index = cursor++, result = await probe(routes[index]!);
        settled[index] = result;
        if (!current()) return;
        this.routePerformance.observe(result, Date.now());
        this.update({ routeHealth: settled.filter((value): value is RouteHealth => !!value) });
        // A blackholed route must not delay a reachable alternative. Late
        // health results are informational; only the authenticated WS is live.
        if (release && !grace && (result.status === "reachable" || result.status === "cooldown")) {
          // HTTP health alone has not cleared a past WebSocket failure, even
          // after the cooldown expires. Currently unfailed routes get first
          // choice, with a deadline if every other route is a black hole.
          if (result.status === "reachable" && !this.failedRoutes.has(result.url)) grace = setTimeout(release, 200);
          else if (!fallbackGrace) fallbackGrace = setTimeout(release, 1000);
        }
      }
    };
    const all = Promise.all(Array.from({ length: Math.min(parallel, routes.length) }, worker));
    const completion = all.then(() => undefined); this.probeCompletion = completion;
    void completion.finally(() => { if (this.probeCompletion === completion) this.probeCompletion = undefined; controller.abort(); }).catch(() => undefined);
    await (early ? Promise.race([all, early]) : all); clearTimeout(grace); clearTimeout(fallbackGrace); release = undefined;
    if (!current()) throw new Error("route_probe_superseded");
    const probes = this.routePerformance.rank(settled.filter((value): value is RouteHealth => !!value), Date.now());
    const candidate = (allowCooldown ? probes.find(probe => probe.status === "reachable" && !this.failedRoutes.has(probe.url)) : undefined)
      ?? probes.find(probe => probe.status === "reachable")
      ?? (allowCooldown ? probes.filter(probe => probe.status === "cooldown")
        .sort((a, b) => (this.failedRoutes.get(a.url)?.until ?? 0) - (this.failedRoutes.get(b.url)?.until ?? 0))[0] : undefined);
    if (!candidate) {
      if (localFailure) throw new Error(localFailure);
      const name = this.hostName?.()?.trim() || this.state.hostProfile?.name || this.state.network?.host.name || undefined;
      const diagnosis = diagnoseRouteFailures(
        probes.map(probe => ({ route: routes.find(route => route.url === probe.url)!, error: attemptErrors.get(probe.url) ?? probe.failure ?? probe.reason ?? "unreachable" })),
        { context: "paired", hostName: name, configuredRoutes },
      );
      throw new RouteDiagnosisError(diagnosis);
    }
    return { route: routes.find(route => route.url === candidate.url)!, latency: candidate.latency! };
  }
  private async connect(): Promise<void> {
    if (this.closed) return;
    if (this.cache.isClosed) { this.cacheUnavailable(); return; }
    this.clearForegroundProbe();
    const handoff = this.routeHandoff?.generation === this.generation ? this.routeHandoff : undefined; this.routeHandoff = undefined;
    const generation = ++this.generation; this.update({ status: "connecting", syncProgress: undefined }); this.syncing = true; this.inflight = undefined;
    this.independentSync = false; this.pendingSync.clear();
    this.preferredProbeAt = 0; this.preferredProbeMisses = 0; this.preferredProbeStarted = -Infinity;
    if (this.reconnect) clearTimeout(this.reconnect); this.reconnect = undefined;
    // Supersede the socket before probing. Its late callbacks carry the old
    // generation and cannot tear down a newer authenticated transport.
    this.ws?.close(); this.ws = undefined;
    try {
      // A system credential prompt can outlive its socket. Wait for that one
      // operation instead of issuing another native read on every reconnect.
      if (this.signing) {
        this.update({ error: connectionErrorMessage("device_signature_pending"), routeDiagnosis: undefined });
        await this.signing.catch(() => undefined);
        if (generation !== this.generation || this.closed) return;
      }
      // An idle switchback already verified this route three times. Repeating
      // the cold-start race can select the faster relay forever. Consume the
      // verified target once; edits, expiry and failures restore normal probing.
      // The new socket still performs the full TLS/Hub identity handshake.
      let chosen: { route: Route; latency: number } | undefined;
      do {
        const routes = this.identity.routes;
        try {
          chosen = handoff && handoff.routes === routes && handoff.expiresAt > Date.now()
            && (this.failedRoutes.get(handoff.route.url)?.until ?? 0) <= Date.now()
            ? { route: handoff.route, latency: handoff.latency } : await this.selectRoute(true, generation);
        } catch (error) {
          if (routes === this.identity.routes) throw error;
        }
        if (generation !== this.generation || this.closed) return;
        // Before the first connect returns, resume() is still blocked by
        // bootstrap. A save during that interval needs a fresh selection here.
        if (routes !== this.identity.routes) chosen = undefined;
      } while (!chosen);
      const handshakeStarted = performance.now();
      this.update({ ...chosen, routeDiagnosis: undefined, ...(this.state.routeDiagnosis ? { error: undefined } : {}) }); const ws = hubSocket(chosen.route.url, this.identity.hubPublicKey); this.ws = ws;
      let preparation: "socket" | "cache" | "host" | "signature" = "socket";
      this.handshake = setTimeout(() => {
        if (generation !== this.generation || this.closed) return;
        if (this.cache.isClosed) { this.cacheUnavailable(); return; }
        this.update({ error: connectionErrorMessage(preparation === "signature" ? "device_signature_pending" : preparation === "cache" ? "local_cache_preparation_timeout" : "connection_handshake_timeout"), routeDiagnosis: undefined });
        this.abandon(ws, generation, preparation !== "signature" && preparation !== "cache");
      }, connectionTiming(chosen.route, usesPinnedTransport()).handshakeMs);
      const nonce = randomNonce(); let chain = Promise.resolve(), renewing = false, receiveFailed = false, localFailure = false, signingWait = 0, pendingFrames = 0;
      let handshakeState: "hello" | "auth-sent" | "ready" = "hello";
      // Socket-local tokens fence an old connection's queued cache writes after
      // another window has committed a restored timeline. Reconnects own new maps.
      const receivedLineages: Record<string, string> = {};
      let lineageCapable = false, snapshotLineage: { conversationId: string; lineage?: string } | undefined;
      const reader = new FrameReader(() => { const hash = sha256.create(); return { update: (bytes) => hash.update(bytes), hex: () => bytesToHex(hash.digest()) }; });
      ws.onopen = () => { preparation = "cache"; void this.cache.discardSnapshot().then(() => Promise.all([this.cache.syncResume(), this.cache.selectedConversation()])).then(([{ cursors, syncLineages }, preferredConversationId]) => {
        Object.assign(receivedLineages, syncLineages);
        preparation = "host";
        if (generation === this.generation && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: this.identity.deviceId, nonce, protocolVersions: [1], capabilities: [...CAPABILITIES, SNAPSHOT_ACTIVITY_CAPABILITY, WORKSPACE_SHARING_CAPABILITY], cursors, syncLineages, ...(preferredConversationId ? { preferredConversationId } : {}) }));
      }).catch((error: unknown) => {
        if (generation !== this.generation || this.closed) return;
        if (this.cache.isClosed) { this.cacheUnavailable(); return; }
        // Cache preparation can fail before hello is sent. Surface that failure
        // instead of presenting an endless, unexplained network reconnect.
        this.cacheFull = error instanceof Error && error.name === "QuotaExceededError";
        this.update({ error: connectionErrorMessage(error), routeDiagnosis: undefined });
        this.abandon(ws, generation, preparation !== "cache");
      }); };
      ws.onmessage = (event) => {
        if (generation !== this.generation) return;
        // Incoming traffic is observed before IndexedDB/render work; a busy
        // catch-up queue must not be mistaken for a blackholed transport.
        const receivedAt = Date.now();
        this.lastPong = performance.now();
        this.awaitingForegroundProbe = false;
        this.clearForegroundProbe();
        pendingFrames++;
        chain = chain.then(async () => {
        if (generation !== this.generation) return;
        const raw = String(event.data);
        if (new TextEncoder().encode(raw).byteLength > MAX_FRAME_BYTES) throw new Error("frame_too_large");
        const decoded = reader.read(raw); if (decoded === undefined) return;
        const frame = z.object({ v: z.literal(1), type: z.string() }).passthrough().parse(decoded);
        if (frame.type === "auth.denied") {
          if (handshakeState === "ready") throw new Error(t("Hub 身份验证顺序异常，已断开连接。"));
          verifyRevocation(this.identity, nonce, frame);
          await this.acceptRevocation(); await this.workspaceDepartureComplete?.(); return;
        }
        if (frame.type === "challenge") {
          if (handshakeState !== "hello") throw new Error(t("Hub 身份验证顺序异常，已断开连接。"));
          if (ws.readyState !== WebSocket.OPEN) return;
          this.update({ awaitingApproval: false });
          const c = z.object({ nonce: z.string(), signature: z.string(), publicKey: z.string() }).parse(frame);
          await verifyHub(this.identity, c.nonce, nonce, c.signature, c.publicKey);
          preparation = "signature";
          const signingStarted = performance.now(), signing = signChallenge(this.identity, c.nonce, nonce); this.signing = signing;
          let signature: string;
          try { signature = await signing; } finally { signingWait += performance.now() - signingStarted; if (this.signing === signing) this.signing = undefined; }
          preparation = "host";
          if (generation !== this.generation || this.closed || ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify({ v: 1, type: "auth", signature })); handshakeState = "auth-sent"; return;
        }
        if (frame.type === "ready") {
          if (handshakeState !== "auth-sent") throw new Error(t("Hub 身份验证顺序异常，已断开连接。"));
          if (ws.readyState !== WebSocket.OPEN) return;
          if (this.handshake) clearTimeout(this.handshake);
          const ready = readySchema.parse(frame);
          if (this.workspaceDepartureComplete) {
            handshakeState = "ready";
            this.token = ready.sessionToken;
            await this.leaveWorkspaceDevice();
            await this.workspaceDepartureComplete();
            return;
          }
          const canvasAgentAvailable = ready.serverCapabilities.includes(CANVAS_AGENT_HOST_CAPABILITY);
          this.update({ canvasAgentAvailable });
          if (!canvasAgentAvailable) this.closeCanvasAgentSessions("canvas_agent_unavailable");
          this.independentSync = ready.serverCapabilities.includes(CONVERSATION_SYNC_CAPABILITY);
          this.workflowDirectoryAvailable = ready.serverCapabilities.includes(AGENT_WORKFLOW_DIRECTORY_CAPABILITY);
          lineageCapable = ready.serverCapabilities.includes(SYNC_LINEAGE_CAPABILITY);
          this.update({ savedWorkspacesAvailable: ready.serverCapabilities.includes(SAVED_WORKSPACES_CAPABILITY), screenFlightAvailable: ready.serverCapabilities.includes(REMOTE_SCREEN_FLIGHT_CAPABILITY), workbenchDesignShareAvailable:ready.serverCapabilities.includes(WORKBENCH_DESIGN_SHARE_CAPABILITY), workbenchDesignCommentsAvailable: ready.serverCapabilities.includes(WORKBENCH_DESIGN_COMMENTS_CAPABILITY), workbenchDesignHistoryAvailable: ready.serverCapabilities.includes(WORKBENCH_DESIGN_HISTORY_CAPABILITY), workbenchSlidesAvailable: ready.serverCapabilities.includes(WORKBENCH_SLIDES_CAPABILITY), screenQualityAvailable: ready.serverCapabilities.includes(REMOTE_SCREEN_QUALITY_CAPABILITY), workbenchDesignOpenAvailable: ready.serverCapabilities.includes(WORKBENCH_DESIGN_OPEN_CAPABILITY), workbenchDesignAvailable: ready.serverCapabilities.includes(WORKBENCH_DESIGN_CAPABILITY), workbenchAvailable: ready.serverCapabilities.includes(WORKBENCH_CAPABILITY), workbenchMarkdownAvailable: ready.serverCapabilities.includes(WORKBENCH_MARKDOWN_CAPABILITY), historyAvailable: ready.serverCapabilities.includes(CONVERSATION_HISTORY_CAPABILITY), sideAvailable: ready.serverCapabilities.includes("conversations.side.v1"), engineTasksAvailable: ready.serverCapabilities.includes("conversations.tasks.v1"), botCommsAvailable: ready.serverCapabilities.includes(CONVERSATION_BOT_COMMS_CAPABILITY), piSessionAvailable: ready.serverCapabilities.includes("pi.session.v1"),
            crossHostGroupCreateAvailable: ready.serverCapabilities.includes(CROSS_HOST_GROUP_CREATE_CAPABILITY),
            agentHandoffAvailable: ready.serverCapabilities.includes(AGENT_HANDOFF_CAPABILITY),
            projectsAvailable: ready.serverCapabilities.includes(PROJECTS_CAPABILITY),
            unifiedHandoffAvailable: ready.serverCapabilities.includes(UNIFIED_HANDOFF_CAPABILITY),
            screenQhdAvailable: ready.serverCapabilities.includes(REMOTE_SCREEN_QHD_CAPABILITY),
            screenUdpBoostAvailable: ready.serverCapabilities.includes(REMOTE_SCREEN_UDP_BOOST_CAPABILITY) });
          this.pendingSync = new Set(ready.conversations.map(c => c.id));
          rememberProjectNavigation(this.identity, { projects: ready.serverCapabilities.includes(PROJECTS_CAPABILITY), owner: ready.user.role === "owner" });
          this.update({ projectsOwnerHint: ready.user.role === "owner" });
          this.update({ syncProgress: { completed: 0, total: ready.conversations.length, indeterminate: !this.independentSync } }); handshakeState = "ready";
          // Identity metadata is also needed while draining received read events
          // after a close; only transport activation waits for the cache writes.
          this.userId = ready.user.id; await this.cache.saveConversations(ready.conversations);
          const serverTimeOffset = ready.serverTime !== undefined ? ready.serverTime - receivedAt : 0;
          if (ready.conversationFolders) await this.acceptConversationFolders(ready.conversationFolders, generation, true);
          if (ready.conversationPins) await this.acceptConversationPins(ready.conversationPins, generation, true);
          if (ready.crossHostFolderOrder) await this.acceptCrossHostFolderOrder(ready.crossHostFolderOrder, generation, true);
          if (ready.serverTime !== undefined && this.cache.saveServerTimeOffset) {
            void this.cache.saveServerTimeOffset(serverTimeOffset, this.identity).catch(() => undefined);
          }
          await this.cache.saveProfiles({ user: ready.user, avatars: ready.avatars }, this.identity);
          // Close can race either cache write. Draining accepted frames must not
          // restore a dead socket's token, timers, route health or online state.
          if (generation !== this.generation || this.closed || ws.readyState !== WebSocket.OPEN) return;
          this.token = ready.sessionToken; this.authenticatedSessionEpoch++; this.retry = 0; this.failedRoutes.delete(chosen.route.url);
          this.routePerformance.connected(chosen.route.url, performance.now() - handshakeStarted - signingWait);
          const reason = !this.lastConnectedUrl ? "initial" : this.lastConnectedUrl === chosen.route.url ? "reconnected" : handoff?.route.url === chosen.route.url ? "quality" : "failover";
          if (this.lastConnectedUrl !== chosen.route.url) this.lastRouteChange = Date.now();
          this.lastConnectedUrl = chosen.route.url;
          this.workspaceSharingControlAvailable = ready.serverCapabilities.includes(WORKSPACE_SHARING_CONTROL_CAPABILITY);
          this.workspaceSelfShareAvailable = ready.serverCapabilities.includes(WORKSPACE_SELF_SHARE_CAPABILITY);
          this.workspaceRejoinAvailable = ready.serverCapabilities.includes(WORKSPACE_REJOIN_CAPABILITY);
          this.workspaceDirectJoinAvailable = ready.serverCapabilities.includes(WORKSPACE_DIRECT_JOIN_CAPABILITY);
          this.networkSyncDiagnosticsAvailable = ready.serverCapabilities.includes(NETWORK_SYNC_DIAGNOSTICS_CAPABILITY);
          this.update({ routeSelection: { reason, changedAt: Date.now() } });
          this.update({ requestLocalesAvailable: ready.serverCapabilities.includes(REQUEST_LOCALES_CAPABILITY), hostResourcesAvailable: ready.serverCapabilities.includes(HOST_RESOURCES_CAPABILITY),hostTerminalAvailable: ready.serverCapabilities.includes(HOST_TERMINAL_CAPABILITY), audioRecordingMarkerAvailable: ready.serverCapabilities.includes(AUDIO_RECORDING_CAPABILITY), chatCreateBotAvailable: ready.serverCapabilities.includes(CHAT_CREATE_BOT), trustedBotCollaboration: ready.serverCapabilities.includes(TRUSTED_BOT_COLLABORATION), dispatchAvailable: ready.serverCapabilities.includes(DISPATCH_CAPABILITY), crossHostDispatchAvailable: ready.serverCapabilities.includes(DISPATCH_CROSS_HOST_CAPABILITY), screenAvailable: ready.serverCapabilities.includes("desktop.screen.v1"), pairingInvitesAvailable: ready.serverCapabilities.includes(PAIRING_INVITES_CAPABILITY), workspaceInvitationsAvailable: ready.serverCapabilities.includes(WORKSPACE_INVITATIONS_CAPABILITY), workspaceSharingAvailable: ready.serverCapabilities.includes(WORKSPACE_SHARING_CAPABILITY), workspaceControl: ready.workspaceControl, workspaceRoutesAvailable: ready.serverCapabilities.includes(WORKSPACE_ROUTES_CAPABILITY), conversationBatchAvailable: ready.serverCapabilities.includes(CONVERSATION_BATCH_CAPABILITY), groupReplyGuardAvailable: ready.serverCapabilities.includes("groups.reply-guard.v1"), groupDiscussionAvailable: ready.serverCapabilities.includes("groups.discussion.v1"), groupDiscussionComposerAvailable: ready.serverCapabilities.includes("groups.discussion.composer.v1"), groupDiscussionRecoveryAvailable: ready.serverCapabilities.includes("groups.discussion.recovery.v1"), groupParallelAvailable: ready.serverCapabilities.includes("groups.parallel.v1"), crossHostGroupsAvailable: ready.serverCapabilities.includes(CROSS_HOST_GROUPS_CAPABILITY), groupRecipientKeysAvailable: ready.serverCapabilities.includes(GROUP_RECIPIENT_KEYS_CAPABILITY), groupRecipientRetryAvailable: ready.serverCapabilities.includes(GROUP_RECIPIENT_RETRY_CAPABILITY), voiceSettingsAvailable: ready.serverCapabilities.includes("integrations.voice.v2"), widgetSettingsAvailable: ready.serverCapabilities.includes("widgets.settings.v1"), engineSettingsAvailable: ready.serverCapabilities.includes("engines.settings.v1"), engineQuotaAvailable: ready.serverCapabilities.includes(ENGINE_QUOTA_CAPABILITY), engineQuotaCurrencyAvailable: ready.serverCapabilities.includes(ENGINE_QUOTA_CURRENCY_CAPABILITY), contextUsageAvailable: ready.serverCapabilities.includes(CONTEXT_USAGE_CAPABILITY), backupSettingsAvailable: ready.serverCapabilities.includes("backups.settings.v1"), hostRoutesAvailable: ready.serverCapabilities.includes("host-routes.v1"), hostBalanceResourcesAvailable: ready.serverCapabilities.includes(HOST_BALANCE_RESOURCES_CAPABILITY), hostLanSelectionAvailable: ready.serverCapabilities.includes("host-routes.select-lan.v1"), cloudflareRoutesAvailable: ready.serverCapabilities.includes(HOST_CLOUDFLARE_CAPABILITY), attachmentAdminAvailable: ready.serverCapabilities.includes("attachments.admin.v1"), asrSetupAvailable: ready.serverCapabilities.includes("integrations.asr.v1"), workspaceDiffAvailable: ready.serverCapabilities.includes("workspace.diff.v1"), workspaceFilesAvailable: ready.serverCapabilities.includes(WORKSPACE_FILES_CAPABILITY), workspaceFilesDisplayPathAvailable: ready.serverCapabilities.includes(WORKSPACE_FILES_DISPLAY_PATH_CAPABILITY), runChangesAvailable: ready.serverCapabilities.includes("runs.changes.v1"), runScopesAvailable: ready.serverCapabilities.includes(RUN_SCOPES_CAPABILITY), runGroupsAvailable: ready.serverCapabilities.includes(BACKGROUND_TASK_GROUP_CAPABILITY), runTailAvailable: ready.serverCapabilities.includes(RUN_TAIL_CAPABILITY), serverTimeOffset, networkAvailable: ready.serverCapabilities.includes(PRIVATE_NETWORK_CAPABILITY), networkRecoveryAvailable: ready.serverCapabilities.includes(PRIVATE_NETWORK_RECOVERY_CAPABILITY), folderReorderAvailable: ready.serverCapabilities.includes("conversation-folders.reorder.v1"), folderPinAvailable: ready.serverCapabilities.includes("conversation-folders.pin.v1"), conversationAvatarsAvailable: ready.serverCapabilities.includes("conversation-avatars.v1"), foldersAvailable: !!ready.conversationFolders, pinsAvailable: ready.serverCapabilities.includes(CONVERSATION_PINS_CAPABILITY) && !!ready.conversationPins, crossHostFolderOrderAvailable: ready.serverCapabilities.includes(CROSS_HOST_FOLDER_ORDER_CAPABILITY) && !!ready.crossHostFolderOrder, user: ready.user, avatars: ready.avatars, status: "online", bots: ready.bots.filter(bot => !bot.deletedAt && bot.role !== "worker"), deletedBots: ready.bots.filter(bot => !!bot.deletedAt && bot.role !== "worker"), dispatchWorkers: ready.bots.filter(bot => !bot.deletedAt && bot.role === "worker"), botDeletionAvailable: ready.serverCapabilities.includes("bots.delete.v1"), promptQueueAvailable: ready.serverCapabilities.includes("prompt-queue.v1"), messageDeletionAvailable: ready.serverCapabilities.includes(MESSAGE_DELETE_CAPABILITY), messageClearAvailable: ready.serverCapabilities.includes(MESSAGE_CLEAR_CAPABILITY), maxFileBytes: ready.uploadLimits?.maxFileBytes ?? MAX_FILE_BYTES, error: undefined, routeDiagnosis: undefined }, true); void rememberGroupReplyCapabilities(this).catch(() => undefined); void syncShareUploadLimit(this.state.maxFileBytes ?? MAX_FILE_BYTES).catch(() => console.warn("share_limit_cache_failed")); this.lastPong = performance.now(); this.presence(); void this.refreshNotificationPreferences().catch(() => undefined); if (canvasAgentAvailable && this.canvasAgentSessions.size > 0) void this.reattachCanvasAgentSessions();
          if (ready.conversationPins && ready.serverCapabilities.includes(CONVERSATION_PINS_CAPABILITY)) void this.syncPinsWithHost(generation);
          const timing = connectionTiming(chosen.route, usesPinnedTransport());
          let heartbeatAt = performance.now();
          this.heartbeat = setInterval(() => {
            if (generation !== this.generation || this.closed || ws.readyState !== WebSocket.OPEN) return;
            const now = performance.now();
            // A paused UI cannot receive socket events either. After missing
            // two ticks, send a fresh probe before treating queued replies as
            // network loss. Only the loopback desktop path uses a short deadline.
            if (now - heartbeatAt > timing.heartbeatMs * 2 && !this.awaitingForegroundProbe) this.lastPong = now;
            heartbeatAt = now;
            if (now - this.lastPong > timing.staleMs) this.abandon(ws, generation);
            else if (ws.readyState === WebSocket.OPEN) ws.send('{"v":1,"type":"ping"}');
          }, timing.heartbeatMs);
          this.probeTimer = setInterval(() => { void this.pollPreferredRoute(generation); }, 1500);
          this.renewal = setTimeout(() => { renewing = true; ws.close(1000, "session_renewal"); }, Math.max(1000, ready.expiresAt - (ready.serverTime ?? Date.now()) - 30_000)); return;
        }
        // The health key is public. Until its signed challenge and the ready
        // exchange finish, no application frame may alter cache/outbox or
        // publish presence. Only the separately signed, nonce-bound denial
        // above can persist a pre-ready revocation. Unknown frames stay ignorable.
        if (handshakeState !== "ready") {
          if (frame.type === "error" && frame.code === "untrusted_device" && this.identity.pendingPairing) { localFailure = true; this.update({ awaitingApproval: true }); ws.close(1000, "awaiting_approval"); return; }
          if (frame.type === "error") {
            if (handshakeState === "auth-sent" || frame.code === "rate_limited" || frame.code === "untrusted_device") localFailure = true;
            throw new Error(frame.code === "rate_limited" ? t("连接尝试过于频繁，稍后会自动重连。配对信息仍保留。") : t("Hub 未能确认设备身份，请检查配对授权。"));
          }
          return;
        }
        if (frame.type === "design.share.result") { this.emitDesignShareFrame(designShareResultFrameSchema.parse(frame)); return; }
        if (frame.type === "design.share.event" || frame.type === "design.share.dispatch" || frame.type === "design.share.cancel") {
          this.emitDesignShareFrame(frame.type === "design.share.event" ? designShareEventFrameSchema.parse(frame) : frame.type === "design.share.dispatch" ? designShareDispatchFrameSchema.parse(frame) : designShareCancelFrameSchema.parse(frame));
          return;
        }
        if (frame.type === "workbench.command" || frame.type === "workbench.cancel") {
          const incoming = frame.type === "workbench.command" ? workbenchCommandFrameSchema.parse(frame) : workbenchCancelFrameSchema.parse(frame);
          for (const listener of this.workbenchListeners) listener(incoming);
          return;
        }
        if (frame.type === "canvas.agent.event") {
          const incoming = canvasAgentEventFrameSchema.parse(frame);
          const session = this.canvasAgentSessions.get(incoming.clientId);
          if (incoming.event === "closed" && incoming.data?.reason === "CANVAS_TOKEN_REPLACED") return;
          const waiter = this.canvasAgentHelloWaiters.get(incoming.clientId);
          if (waiter) {
            if (incoming.event === "hello") {
              clearTimeout(waiter.timer);
              this.canvasAgentHelloWaiters.delete(incoming.clientId);
              waiter.resolve();
            } else if (incoming.event === "closed") {
              clearTimeout(waiter.timer);
              this.canvasAgentHelloWaiters.delete(incoming.clientId);
              waiter.reject(new Error("canvas_agent_closed"));
            }
          }
          if (session && !session.closed) {
            if (incoming.event === "closed") {
              session.closed = true;
              clearTimeout(session.renewTimer);
              this.canvasAgentSessions.delete(incoming.clientId);
            }
            session.onEvent(incoming);
          }
          return;
        }
        if (frame.type === "event") {
          const event = eventSchema.parse(frame); const message = await this.cache.apply(event, this.userId, { lineage: receivedLineages[event.conversationId] }); this.lastTraffic = Date.now();
          if (message) { if (message.status === "streaming" || message.status === "pending") this.activeMessages.add(message.id); else this.activeMessages.delete(message.id);
            const preferences = this.state.notifications?.preferences;
            // Topic and preview choices are the same device preferences the Hub applies to phone pushes.
            const notice = preferences?.enabled ? desktopNotice(message, preferences) : undefined;
            const conversation = preferences && notice ? await this.cache.conversation(message.conversationId).catch(() => undefined) : undefined;
            if ((!this.syncing || this.independentSync && !this.pendingSync.has(message.conversationId)) && preferences && notice && !quietNow(preferences, Date.now()) && !this.state.notifications?.mutedConversations?.includes(message.conversationId) && (document.visibilityState !== "visible" || !document.hasFocus()) && ["macos", "windows"].includes(nativePlatform()) && notifiesInConversation(conversation, notifiesWhileHidden(message)) && await this.cache.claimNotification(message.id)) {
              const title = notice.preview ? conversation?.title : undefined;
              const resolve = () => {
                const current = this.state.notifications;
                if (this.closed || generation !== this.generation || !current?.preferences.enabled || quietNow(current.preferences, Date.now()) || current.mutedConversations?.includes(message.conversationId) || document.visibilityState === "visible" && document.hasFocus()) return;
                // Re-check after cache reads and again after native queue waits.
                // A notice admitted without detail stays private if previews are
                // enabled while it waits, matching already-redacted phone pushes.
                const latest = desktopNotice(message, { ...current.preferences, showPreview: notice.preview && current.preferences.showPreview !== false });
                if (!latest) return;
                const body = latest.body({ title, botName: this.state.bots.find(bot => bot.id === message.authorId)?.name, locale: desktopNotificationLocale(document.documentElement?.lang, getLocale()) });
                return { hostId: runtimeHostId(this.identity.hubPublicKey!), id: message.id, title: "TaroCub" as const, body, conversationId: message.conversationId, messageId: message.id, kind: latest.kind, at: Date.now() };
              };
              const payload = resolve();
              if (payload) void desktopNotification(payload, resolve).catch(() => undefined);
            }
          }
          if (event.kind === "turn.state" && typeof event.payload === "object" && event.payload && !Array.isArray(event.payload) && "result" in event.payload) { const result = z.object({ ok: z.boolean() }).safeParse(event.payload.result); if (result.success && !result.data.ok) this.update({ error: t("卡片操作未完成，请检查结果后重试") }); }
          // Another window may already have committed this tombstone, so apply
          // can return undefined. This is only an invalidation hint; consumers
          // read the committed cache, never unvalidated event payload content.
          const payload = event.payload;
          const deleted = (event.kind === "message.created" || event.kind === "message.updated") && !!payload && typeof payload === "object" && !Array.isArray(payload) && payload.status === "deleted";
          const userMessage = !deleted && (event.kind === "message.created" || event.kind === "message.updated") && (message?.authorType === "user" || !!payload && typeof payload === "object" && !Array.isArray(payload) && payload.authorType === "user");
          const delta = event.kind === "message.stream" ? messageStreamSchema.safeParse(payload) : undefined;
          // Only plain text may wait for a short batch. First messages, terminal
          // status updates and every card/interactive operation stay immediate.
          const textStream = delta?.success && delta.data.ops.every(op =>
            op.op === "appendText" && !op.path || op.op === "replaceBlock" && op.value.type === "text");
          if (deleted) this.groupDiscussionRevision++;
          if (event.kind === "turn.state" && typeof event.payload === "object" && event.payload && !Array.isArray(event.payload) && ("groupDiscussion" in event.payload || "groupSettings" in event.payload)) this.groupDiscussionRevision++;
          this.eventApplied(event.conversationId, deleted || textStream, () => pendingFrames > 0, userMessage); return;
        }
        if (["snapshot.begin", "snapshot.message", "snapshot.end"].includes(frame.type)) {
          if (!this.syncing) throw new Error("unexpected_snapshot");
          const snapshot = snapshotFrameSchema.parse(frame);
          const expected = snapshot.type === "snapshot.begin" ? { lineage: receivedLineages[snapshot.conversation.id] } : undefined;
          // Older Hosts cannot advertise restore lineage. Retain the socket's
          // committed token while reading their existing snapshot protocol.
          if (snapshot.type === "snapshot.begin" && !lineageCapable) snapshot.lineage = expected?.lineage;
          if (await this.cache.acceptSnapshot(snapshot, expected)) {
            if (snapshotLineage) {
              if (snapshotLineage.lineage) receivedLineages[snapshotLineage.conversationId] = snapshotLineage.lineage;
              else delete receivedLineages[snapshotLineage.conversationId];
              snapshotLineage = undefined;
            }
            // Snapshots replace replayed turn.state invalidations too.
            this.groupDiscussionRevision++;
            this.activeMessages = new Set(await this.cache.activeMessages()); this.update({}, true);
          }
          if (snapshot.type === "snapshot.begin") snapshotLineage = { conversationId: snapshot.conversation.id, lineage: snapshot.lineage };
          if (snapshot.type === "snapshot.message" && generation === this.generation && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ v: 1, type: "snapshot.ack", id: snapshot.id, count: snapshot.index + 1 }));
          this.lastTraffic = Date.now(); return;
        }
        if (frame.type === "sync.conversation") {
          if (receiveFailed) return;
          if (!this.independentSync || !this.syncing || typeof frame.conversationId !== "string" || !this.pendingSync.delete(frame.conversationId)) throw new Error("unexpected_conversation_sync");
          const total = this.state.syncProgress?.total ?? 0;
          const completed = total - this.pendingSync.size, now = performance.now();
          // A completion marker changes queue eligibility, not cached history.
          // Publish committed replay immediately, but don't render every empty
          // conversation during reconnect. The final marker is always visible.
          if (completed === 1 || !this.pendingSync.size || now - this.syncProgressPublishedAt >= 100) {
            this.syncProgressPublishedAt = now;
            this.update({ syncProgress: { completed, total } }, false, true);
          } else if (this.replayEvents) this.update({}, false, true);
          await this.flush(); return;
        }
        if (frame.type === "sync.complete") { if (receiveFailed) return; this.syncing = false; this.pendingSync.clear(); this.update({ syncProgress: undefined }, false, true); await this.flush(); return; }
        if (frame.type === "conversation-folders.updated") { await this.acceptConversationFolders(conversationFoldersSchema.parse(frame.folders), generation); return; }
        if (frame.type === "conversation-pins.updated") { await this.acceptConversationPins(conversationPinsSchema.parse(frame.pins), generation); return; }
        if (frame.type === "cross-host-folder-order.updated") { await this.acceptCrossHostFolderOrder(crossHostFolderOrderSchema.parse(frame.order), generation); return; }
        if (frame.type === "conversation.updated") { this.groupDiscussionRevision++; await this.cache.saveConversations([conversationSchema.parse(frame.conversation)]); if (typeof frame.clientActionId === "string") await this.ack(frame.clientActionId); this.update({}, true); return; }
        if (frame.type === "message.ack" && typeof frame.clientMsgId === "string") {
          // An earlier event/parse/cache failure invalidates the local-history
          // watermark for this socket. Keep the durable item until reconnect
          // completes synchronization and safely resends the same idempotent ID.
          if (!receiveFailed) {
            await this.ack(frame.clientMsgId, true, {
              ...(typeof frame.messageId === "string" ? { messageId: frame.messageId } : {}),
              ...(typeof frame.workbenchContextOmitted === "string" ? { workbenchContextOmitted: frame.workbenchContextOmitted } : {}),
            });
            if (frame.workbenchContextOmitted === "history_limit") this.update({ error: t("消息已发送，但工作台历史容量已满；本轮无法操作工作台内容。") });
          }
          return;
        }
        if (frame.type === "interaction.ack" && typeof frame.clientActionId === "string") { if (!receiveFailed) await this.ack(frame.clientActionId, false, undefined, true); return; }
        if (frame.type === "notifications.changed") { void this.refreshNotificationPreferences().catch(() => undefined); return; }
        if (frame.type === "inbox.changed") { this.inboxListeners.forEach(listener => listener()); return; }
        if (frame.type === "avatar.updated") { this.acceptAvatar(avatarSchema.parse(frame.avatar)); return; }
        if (frame.type === "bot.status") { this.acceptBot(botSchema.parse(frame.bot)); return; }
        if (frame.type === "command.completions") {
          const values = z.json().parse(frame.result), botId = typeof frame.botId === "string" ? frame.botId : undefined, query = typeof frame.query === "string" ? frame.query : undefined;
          this.onCommands?.(values, botId, query);
          this.commandListeners.forEach(listener => listener(values, botId, query, typeof frame.conversationId === "string" ? frame.conversationId : undefined)); return;
        }
        // Liveness was recorded when onmessage received the frame. Processing
        // an old pong after slow cache work must not make a dead link fresh.
        if (frame.type === "pong") return;
        if (frame.type === "notice" && frame.code === "device_revoked") {
          // A notice is a transport hint, not a durable revocation proof. Stop
          // sending now and obtain a signed, fresh-nonce denial on reconnect.
          this.retry = 0; this.abandon(ws, generation, false); return;
        }
        if (frame.type === "error") {
          if (frame.code === "session_expired") {
            // The durable outbox still owns unacknowledged messages. Renew
            // authentication without turning them into permanent user errors.
            this.retry = 0; this.abandon(ws, generation, false); return;
          }
          await this.rejectOperation(frame);
        }
      }).catch((error: unknown) => {
        receiveFailed = true;
        if (generation === this.generation && !this.closed) {
          if ((typeof error === "string" ? error : error instanceof Error ? error.message : "") === "device_pairing_required") {
            // This is a local installation boundary, not a signed Host revocation
            // or network outage. Keep cached drafts/history, stop automatic retry
            // and never drain this identity's outbox into a fresh pairing.
            this.pairingRequired = true; this.close(); this.update({ error: connectionErrorMessage(error), routeDiagnosis: undefined }); return;
          }
          if (this.cache.isClosed) { this.cacheUnavailable(); return; }
          this.cacheFull = error instanceof Error && error.name === "QuotaExceededError";
          localFailure = localFailure || this.cacheFull || error instanceof Error && ["local_reset_in_progress", "sync_lineage_mismatch", "snapshot_lineage_mismatch"].includes(error.message)
            || preparation === "signature";
          this.update({ error: connectionErrorMessage(error), routeDiagnosis: undefined });
        }
        ws.close();
      }).finally(() => { pendingFrames--; }); };
      ws.onclose = (event) => {
        if (generation !== this.generation) { reader.clear(); return; }
        if (!this.closed && event.code !== 1000 && !localFailure) this.failRoute();
        // Stop sending immediately, but finish frames already received before
        // reconnecting. A queued, authenticated revocation must not be discarded
        // merely because its socket closed before IndexedDB finished a write.
        const preserveHttp = event.code === 1000 && (renewing || event.reason === "preferred_route_recovered" && this.routeHandoff?.generation === generation);
        const closing = { generation, resume: false }; this.closingReceive = closing;
        this.offline(false, preserveHttp);
        const drained = () => {
          reader.clear(); if (this.closingReceive === closing) this.closingReceive = undefined;
          if (generation !== this.generation || this.closed) return;
          // A wake that waited for the receive queue must not inherit an old
          // reconnect backoff once those frames have committed.
          if (closing.resume) this.retry = 0;
          this.offline(true, preserveHttp);
        };
        void chain.then(drained, drained);
      };
      ws.onerror = (event) => { if (generation === this.generation && !this.closed && !isDocumentRetired()) this.update({ error: connectionErrorMessage(event instanceof ErrorEvent ? event.message : undefined), routeDiagnosis: undefined }); this.abandon(ws, generation); };
    } catch (error) {
      if (generation !== this.generation || this.closed) return;
      if (error instanceof RouteDiagnosisError) this.update({ error: error.diagnosis.message, routeDiagnosis: error.diagnosis });
      else this.update({ error: connectionErrorMessage(error), routeDiagnosis: undefined });
      this.offline();
    }
  }
  private abandon(ws: HubSocket, generation: number, failed = true): void {
    if (generation !== this.generation) return;
    // A half-open TCP link may never finish a WebSocket close handshake.
    // Retire it immediately and ignore every late callback from that socket.
    // An unloading document retires its own sockets: that is not a route failure.
    if (failed && !isDocumentRetired()) this.failRoute(); ++this.generation; this.probeAbort?.abort(); ws.close(); this.offline();
  }
  private offline(scheduleReconnect = true, preserveHttp = false): void {
    this.lastHostProfileRefreshAt = 0;
    this.awaitingForegroundProbe = false;
    this.clearForegroundProbe();
    this.livePinChanges.clear();
    if (this.reconnect) clearTimeout(this.reconnect); this.reconnect = undefined;
    if (this.outboxRetry) clearTimeout(this.outboxRetry);
    if (!preserveHttp) { this.httpEpoch.abort(); this.httpEpoch = new AbortController(); }
    if (this.heartbeat) clearInterval(this.heartbeat); if (this.renewal) clearTimeout(this.renewal); if (this.probeTimer) clearInterval(this.probeTimer); if (this.handshake) clearTimeout(this.handshake); this.token = undefined;
    for (const session of this.canvasAgentSessions.values()) { clearTimeout(session.renewTimer); session.renewTimer = undefined; }
    for (const [cid, waiter] of this.canvasAgentHelloWaiters) { clearTimeout(waiter.timer); waiter.reject(new Error("canvas_agent_offline")); this.canvasAgentHelloWaiters.delete(cid); }
    // The page is unloading (quit, reload, transport retirement): keep its last
    // frame and never reconnect. Repainting here showed the offline layout on exit.
    if (isDocumentRetired()) return;
    this.update({ status: "offline", syncProgress: undefined });
    if (!this.closed && scheduleReconnect && !this.cacheFull) this.reconnect = setTimeout(() => { void this.connect(); }, this.identity.pendingPairing ? 5500 : this.retry++ === 0 ? 0 : Math.min(10_000, 250 * 2 ** Math.min(this.retry - 2, 5)));
  }
  private async pollPreferredRoute(generation: number, wake = false): Promise<void> {
    if (document.hidden) { this.preferred = undefined; return; }
    if (this.probing || this.closed || generation !== this.generation || this.state.status !== "online") return;
    const now = Date.now();
    if (wake) {
      if (now - this.preferredProbeStarted < 1500) return;
    } else if (now < this.preferredProbeAt) return;
    // Timers may be suspended without visibility events. Resume starts a fresh
    // observation window; old samples cannot establish continuous stability.
    if (now - this.preferredProbeStarted > ROUTE_STABLE_PROBE_MS + 30_000) this.preferred = undefined;
    const routes = this.identity.routes, ws = this.ws;
    this.preferredProbeStarted = now;
    await this.probePreferred(generation);
    if (document.hidden || this.closed || generation !== this.generation || this.state.status !== "online" || routes !== this.identity.routes || ws !== this.ws) return;
    this.preferredProbeAt = Date.now() + (this.preferred ? ROUTE_CANDIDATE_PROBE_MS : ROUTE_STABLE_PROBE_MS);
  }
  private async probePreferred(generation: number): Promise<void> {
    if (this.probing || this.closed || generation !== this.generation || this.state.status !== "online" || document.hidden) return; this.probing = true;
    const routes = this.identity.routes, ws = this.ws;
    const currentProbe = () => !document.hidden && generation === this.generation && !this.closed && this.state.status === "online" && routes === this.identity.routes && ws === this.ws;
    const idle = () => !this.syncing && !this.inflight && this.fileTransfers === 0 && this.httpMutations === 0 && this.activeMessages.size === 0 && Date.now() - this.lastTraffic > 1500;
    try {
      const chosen = await this.selectRoute(); if (!currentProbe()) return;
      const active = this.state.routeHealth?.find(probe => probe.url === this.state.route?.url);
      if (active?.latency !== undefined) this.update({ latency: active.latency });
      const candidate = this.state.routeHealth?.find(probe => probe.url === chosen.route.url);
      if (chosen.route.url === this.state.route?.url || !candidate || !this.routePerformance.promising(candidate, active, Date.now())) { this.preferred = undefined; return; }
      const previous = this.preferred;
      this.preferred = { url: chosen.route.url, count: previous?.url === chosen.route.url ? previous.count + 1 : 1,
        since: previous?.url === chosen.route.url ? previous.since : Date.now() };
      if (this.preferred.count < 3 || Date.now() - this.preferred.since < ROUTE_OBSERVATION_MS
        || Date.now() - this.lastRouteChange < ROUTE_DWELL_MS || !this.routePerformance.worthwhile(candidate, active, Date.now()) || !ws || !idle()) return;
      const outboxRevision = this.outboxRevision, outbox = await this.cache.outbox();
      if (!currentProbe() || !idle() || outboxRevision !== this.outboxRevision || outbox.some(m => !m.error)) return;
      this.routeHandoff = { ...chosen, generation, routes, expiresAt: Date.now() + 10_000 };
      ws.close(1000, "preferred_route_recovered");
    } catch { if (currentProbe()) this.preferred = undefined; /* Heartbeat owns failure recovery. */ }
    finally { this.probing = false; }
  }
  private acceptConversationFolders(value: ConversationFoldersState, generation: number, authoritative = false, observedVersion?: number): Promise<void> {
    // Serialize cache/state publication as well as checking the socket epoch.
    // Old HTTP/cache work must finish before a new ready snapshot replaces it.
    const work = this.folderUpdates.then(async () => {
      if (this.closed || generation !== this.generation) return;
      // A conflict GET is authoritative only if no newer update arrived while
      // it was in flight. Otherwise retain the usual monotonic revision check.
      const replace = authoritative && (observedVersion === undefined || observedVersion === this.folderVersion);
      if (!replace && value.revision < (this.state.conversationFolders?.revision ?? 0)) return;
      await this.cache.saveConversationFolders(value, this.identity, replace);
      if (this.closed || generation !== this.generation) return;
      this.folderVersion++; this.update({ conversationFolders: value });
    });
    this.folderUpdates = work.catch(() => undefined);
    return work;
  }
  private acceptCrossHostFolderOrder(
    value: CrossHostFolderOrderState,
    generation: number,
    authoritative = false,
    observedVersion?: number,
  ): Promise<void> {
    const work = this.crossHostFolderOrderUpdates.then(async () => {
      if (this.closed || generation !== this.generation) return;
      const replace = authoritative && (observedVersion === undefined || observedVersion === this.crossHostFolderOrderVersion);
      if (!replace && value.revision < (this.state.crossHostFolderOrder?.revision ?? 0)) return;
      if (this.cache.saveCrossHostFolderOrder) {
        const accepted = await this.cache.saveCrossHostFolderOrder(value, this.identity, replace);
        if (!accepted || this.closed || generation !== this.generation) return;
      }
      this.crossHostFolderOrderVersion++;
      this.update({ crossHostFolderOrder: value }, true);
    });
    this.crossHostFolderOrderUpdates = work.catch(() => undefined);
    return work;
  }
  async saveCrossHostFolderOrder(
    order: { updatedAt: number; pinned: readonly string[]; ordinary: readonly string[] },
    expectedRevision?: number,
  ): Promise<CrossHostFolderOrderState> {
    if (this.state.status !== "online" || !this.state.crossHostFolderOrderAvailable) {
      throw new Error("cross_host_folder_order_unavailable");
    }
    const generation = this.generation;
    const revision = expectedRevision ?? this.state.crossHostFolderOrder?.revision ?? 0;
    try {
      const next = crossHostFolderOrderSchema.parse(await this.http("/api/cross-host-folder-order", {
        method: "PATCH",
        body: JSON.stringify({
          revision,
          updatedAt: order.updatedAt,
          pinned: [...order.pinned],
          ordinary: [...order.ordinary],
        }),
        signal: timeoutSignal(20_000),
      }));
      await this.acceptCrossHostFolderOrder(next, generation);
      return next;
    } catch (error) {
      if (error instanceof HubHttpError && error.code === "cross_host_folder_order_changed" && !this.closed && generation === this.generation) {
        const observedVersion = this.crossHostFolderOrderVersion;
        try {
          const latest = crossHostFolderOrderSchema.parse(await this.http("/api/cross-host-folder-order", { signal: timeoutSignal(20_000) }));
          await this.acceptCrossHostFolderOrder(latest, generation, true, observedVersion);
        } catch { /* keep last confirmed view */ }
      }
      throw error;
    }
  }
  private acceptConversationPins(
    value: ConversationPinsState,
    generation: number,
    authoritative = false,
    observedVersion?: number,
    options?: { markMigrated?: boolean; clearPending?: readonly PendingPinChange[] },
  ): Promise<void> {
    const work = this.pinUpdates.then(async () => {
      if (this.closed || generation !== this.generation || !this.cache.acceptConversationPins) return;
      const replace = authoritative && (observedVersion === undefined || observedVersion === this.pinVersion);
      if (!replace && !options?.markMigrated && !options?.clearPending?.length && value.revision < (this.state.conversationPins?.revision ?? 0)) return;
      const outcome = await this.cache.acceptConversationPins(value, this.identity, replace, options);
      if (this.closed || generation !== this.generation) return;
      if (outcome.accepted) {
        this.pinVersion++;
        this.update({ conversationPins: value }, true);
      } else if (outcome.cacheChanged) {
        this.update({}, true);
      }
    });
    this.pinUpdates = work.catch(() => undefined);
    return work;
  }
  private syncPinsWithHost(generation: number): Promise<void> {
    if (generation !== this.generation) return this.pinSyncQueue;
    if (generation > this.pinSyncTargetGeneration) this.pinSyncTargetGeneration = generation;
    if (this.pinSyncPending) return this.pinSyncQueue;
    this.pinSyncPending = true;
    const work = this.pinSyncQueue.then(async () => {
      this.pinSyncPending = false;
      const targetGeneration = this.pinSyncTargetGeneration;
      await this.runPinSync(targetGeneration);
    });
    this.pinSyncQueue = work.catch(() => { this.pinSyncPending = false; });
    return work;
  }
  private async runPinSync(generation: number): Promise<void> {
    if (!this.cache.conversationPins || !this.cache.pendingPinChanges || !this.cache.acceptConversationPins) return;
    let conflicts = 0;
    let triedTrimmedMerge = false;
    let trimmedMergePayload: { pins: string[]; globalPins: string[] } | undefined;
    for (let step = 0; step < 256; step++) {
      if (this.closed || generation !== this.generation || this.state.status !== "online" || !this.state.pinsAvailable || !this.token) return;
      await this.pinUpdates;
      if (this.closed || generation !== this.generation || this.state.status !== "online" || !this.state.pinsAvailable || !this.token) return;
      const [synced, preUpgrade, pending] = await Promise.all([
        this.cache.conversationPins(),
        this.cache.preUpgradePins?.() ?? Promise.resolve(undefined),
        this.cache.pendingPinChanges(),
      ]);
      if (!synced || preUpgrade) {
        const base = synced ?? this.state.conversationPins ?? emptyConversationPins();
        const mergeSource = trimmedMergePayload ?? preUpgrade ?? {
          pins: await this.cache.pins("group"),
          globalPins: await this.cache.pins("global"),
        };
        if (!mergeSource.pins.length && !mergeSource.globalPins.length) {
          await this.acceptConversationPins(base, generation, false, undefined, { markMigrated: true });
          trimmedMergePayload = undefined;
          conflicts = 0;
          continue;
        }
        try {
          const next = conversationPinsSchema.parse(await this.http("/api/conversation-pins", {
            method: "PATCH",
            body: JSON.stringify({ type: "merge", revision: base.revision, pins: mergeSource.pins, globalPins: mergeSource.globalPins }),
            signal: timeoutSignal(20_000),
          }));
          await this.acceptConversationPins(next, generation, false, undefined, { markMigrated: true });
          trimmedMergePayload = undefined;
          conflicts = 0;
          continue;
        } catch (error) {
          if (error instanceof HubHttpError && error.code === "pins_changed" && !this.closed && generation === this.generation) {
            if (++conflicts > 8) return;
            const observedVersion = this.pinVersion;
            try {
              const latest = conversationPinsSchema.parse(await this.http("/api/conversation-pins", { signal: timeoutSignal(20_000) }));
              await this.acceptConversationPins(latest, generation, true, observedVersion);
              continue;
            } catch { return; }
          }
          if (isPermanentPinRejection(error) && !this.closed && generation === this.generation) {
            const observedVersion = this.pinVersion;
            let latest: ConversationPinsState | undefined;
            try {
              latest = conversationPinsSchema.parse(await this.http("/api/conversation-pins", { signal: timeoutSignal(20_000) }));
            } catch { /* fallback to base */ }
            if (error instanceof HubHttpError && error.code === "pin_limit" && !triedTrimmedMerge && latest) {
              triedTrimmedMerge = true;
              await this.acceptConversationPins(latest, generation, true, observedVersion);
              const existingPins = new Set(latest.pins);
              const existingGlobal = new Set(latest.globalPins);
              const trimmedPins = mergeSource.pins.filter(id => !existingPins.has(id)).slice(0, Math.max(0, 2048 - latest.pins.length));
              const trimmedGlobal = mergeSource.globalPins.filter(id => !existingGlobal.has(id)).slice(0, Math.max(0, 2048 - latest.globalPins.length));
              if (trimmedPins.length || trimmedGlobal.length) {
                trimmedMergePayload = { pins: trimmedPins, globalPins: trimmedGlobal };
                continue;
              }
            }
            if (latest) {
              await this.acceptConversationPins(latest, generation, true, observedVersion, { markMigrated: true });
            } else {
              await this.acceptConversationPins(base, generation, false, undefined, { markMigrated: true });
            }
            trimmedMergePayload = undefined;
            conflicts = 0;
            continue;
          }
          return;
        }
      }
      if (!pending.length) return;
      const epoch = this.authenticatedSessionEpoch;
      const isLiveItem = (item: PendingPinChange): boolean => {
        if (item.seq === undefined) return false;
        const live = this.livePinChanges.get(`${item.scope}:${item.conversationId}`);
        return !!live && live.seq === item.seq && live.epoch === epoch;
      };
      const offlineItems = pending.filter(item => !isLiveItem(item));
      const liveItems = pending.filter(isLiveItem);
      const batch: PendingPinChange[] = offlineItems.length ? offlineItems : [liveItems[0]!];
      const singleLive = !offlineItems.length ? liveItems[0]! : undefined;
      try {
        const body = singleLive
          ? { type: "set" as const, revision: synced.revision, scope: singleLive.scope, conversationId: singleLive.conversationId, pinned: singleLive.pinned }
          : { type: "reconcile" as const, revision: synced.revision, changes: offlineItems.map(({ scope, conversationId, pinned, at }) => ({ scope, conversationId, pinned, at })) };
        const next = conversationPinsSchema.parse(await this.http("/api/conversation-pins", {
          method: "PATCH",
          body: JSON.stringify(body),
          signal: timeoutSignal(20_000),
        }));
        if (singleLive) {
          const key = `${singleLive.scope}:${singleLive.conversationId}`;
          if (this.livePinChanges.get(key)?.seq === singleLive.seq) this.livePinChanges.delete(key);
        }
        await this.acceptConversationPins(next, generation, false, undefined, { clearPending: batch });
        conflicts = 0;
      } catch (error) {
        if (error instanceof HubHttpError && error.code === "pins_changed" && !this.closed && generation === this.generation) {
          if (++conflicts > 8) return;
          const observedVersion = this.pinVersion;
          try {
            const latest = conversationPinsSchema.parse(await this.http("/api/conversation-pins", { signal: timeoutSignal(20_000) }));
            await this.acceptConversationPins(latest, generation, true, observedVersion);
            continue;
          } catch { return; }
        }
        if (isPermanentPinRejection(error) && !this.closed && generation === this.generation) {
          if (singleLive) {
            const key = `${singleLive.scope}:${singleLive.conversationId}`;
            if (this.livePinChanges.get(key)?.seq === singleLive.seq) this.livePinChanges.delete(key);
          }
          await this.acceptConversationPins(synced, generation, false, undefined, { clearPending: batch });
          try {
            const observedVersion = this.pinVersion;
            const latest = conversationPinsSchema.parse(await this.http("/api/conversation-pins", { signal: timeoutSignal(20_000) }));
            await this.acceptConversationPins(latest, generation, true, observedVersion);
          } catch { /* keep synced snapshot */ }
          conflicts = 0;
          continue;
        }
        return;
      }
    }
  }
  async batchConversations(input: ConversationBatch) {
    if (this.state.status !== 'online' || !this.state.conversationBatchAvailable) throw new Error(t('连接恢复并升级此主机后可批量整理对话。'));
    const generation = this.generation;
    const result = conversationBatchResultSchema.parse(await this.http('/api/conversations/batch', { method: 'POST', body: JSON.stringify(input), signal: timeoutSignal(20_000) }));
    if (result.receipt.requestId !== input.requestId || result.receipt.action !== input.action) throw new Error(t('未能确认操作结果，请核对最新状态后再试。'));
    // Conversation updates arrive through the ordered socket. Applying an HTTP
    // snapshot could undo a newer restore received while the response was delayed.
    if (result.folders) await this.acceptConversationFolders(result.folders, generation);
    return result;
  }
  async refreshConversationFolders() {
    const generation = this.generation, observedVersion = this.folderVersion;
    await this.acceptConversationFolders(conversationFoldersSchema.parse(await this.http('/api/conversation-folders')), generation, true, observedVersion);
  }
  async changeConversationFolders(edit: FolderEdit, expectedRevision?: number): Promise<void> {
    if (this.state.status !== "online" || !this.state.foldersAvailable) throw new Error(t("连接恢复或主机升级后可编辑分组"));
    if (edit.type === "pin" && !this.state.folderPinAvailable) throw new Error(t("此主机尚未支持置顶分组，请更新运行 Bot 的电脑上的 TaroBird。"));
    const generation = this.generation;
    try {
      const value = conversationFoldersSchema.parse(await this.http("/api/conversation-folders", { method: "PATCH", body: JSON.stringify({ ...edit, revision: expectedRevision ?? (this.state.conversationFolders ?? emptyConversationFolders()).revision }), signal: timeoutSignal(20_000) }));
      await this.acceptConversationFolders(value, generation);
    } catch (error) {
      // Refresh after a conflict or uncertain receipt; don't replay an edit and
      // silently overwrite another device's move/rename.
      if (!this.closed && generation === this.generation) {
        const observedVersion = this.folderVersion;
        try { await this.acceptConversationFolders(conversationFoldersSchema.parse(await this.http("/api/conversation-folders")), generation, true, observedVersion); } catch { /* keep the last confirmed view */ }
      }
      const code = error instanceof HubHttpError ? error.code : "";
      throw new Error(code === "folder_name_exists" ? t("已有同名分组，请换一个名称") : code === "folders_changed" ? t("分组已在其他设备更新，请重试") : code === "folder_not_found" ? t("此分组已删除，请重新选择") : code === "conversation_not_available" ? t("此对话已不可用") : code === "folder_limit" ? t("分组数量已达上限") : code === "folder_assignment_limit" ? t("已分组对话数量已达上限，包含已归档对话。可先恢复部分归档对话，再将其移回“未分组”以释放额度。") : t("未能确认操作结果，请核对最新状态后再试。"));
    }
  }
  private acceptBot(bot: Bot): void {
    if (bot.role === "worker") { const others = (this.state.dispatchWorkers ?? []).filter(b => b.id !== bot.id); this.update({ dispatchWorkers: bot.deletedAt ? others : [...others, bot] }); return; }
    if (bot.deletedAt) this.update({ bots: this.state.bots.filter(b => b.id !== bot.id), deletedBots: [...(this.state.deletedBots ?? []).filter(b => b.id !== bot.id), bot] });
    else if (!this.state.deletedBots?.some(b => b.id === bot.id)) this.update({ bots: this.state.bots.some(b => b.id === bot.id) ? this.state.bots.map(b => b.id === bot.id ? bot : b) : [...this.state.bots, bot] });
  }
  async deleteMessages(conversationId: string, messageIds: string[]): Promise<{ deletedIds: string[] }> {
    if (!this.state.messageDeletionAvailable) throw new Error("message_deletion_unavailable");
    const input = deleteMessagesSchema.parse({ messageIds });
    const result = deleteMessagesResultSchema.parse(await this.http(`/api/conversations/${conversationId}/messages`, { method: "DELETE", body: JSON.stringify(input), signal: timeoutSignal(20_000) }));
    if (new Set(result.deletedIds).size !== new Set(messageIds).size || result.deletedIds.some(id => !messageIds.includes(id))) throw new Error("message_deletion_unconfirmed");
    this.invalidateCachedMessages(conversationId);
    return result;
  }
  async planClearMessages(conversationId: string) {
    if (!this.state.messageClearAvailable || this.isReadOnly) throw new Error("message_clear_unavailable");
    return clearMessagesPlanSchema.parse(await this.http(`/api/conversations/${conversationId}/messages/clear`, { signal: timeoutSignal(20_000) }));
  }
  async clearMessagesBatch(conversationId: string, throughId: string) {
    if (!this.state.messageClearAvailable || this.isReadOnly) throw new Error("message_clear_unavailable");
    const epoch = this.httpEpoch, timeout = timeoutSignal(20_000);
    const response = await this.http(`/api/conversations/${conversationId}/messages/clear`, {
      method: "POST", body: JSON.stringify({ throughId }), signal: timeout,
    }).catch(error => {
      // A transport reset aborts the old HTTP epoch before the reply arrives.
      // Only this idempotent operation can continue on the same reviewed cutoff.
      if (epoch?.signal.aborted && !timeout.aborted && !this.closed && !this.isReadOnly
        && error instanceof DOMException && error.name === "AbortError") {
        throw new HubHttpError(0, "message_clear_transport_interrupted");
      }
      throw error;
    });
    const result = clearMessagesResultSchema.parse(response);
    this.invalidateCachedMessages(conversationId);
    return result;
  }
  async confirmHistoryClear(conversationId: string, seq: number): Promise<void> {
    // An empty retry may follow a lost HTTP receipt. Confirm the committed
    // event cursor, not just this response's (possibly empty) list of IDs.
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      if (await this.cache.cursor(conversationId) >= seq) {
        this.invalidateCachedMessages(conversationId);
        if (this.replayEvents) this.update({}, true, true);
        return;
      }
      if (this.closed || this.cache.isClosed || this.isReadOnly) break;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw new Error("message_clear_sync_unconfirmed");
  }
  async deleteBot(bot: Bot): Promise<void> {
    const result = z.object({ bot: botSchema, conversations: z.array(conversationSchema) }).parse(await this.http(`/api/bots/${bot.id}`, { method: "DELETE", body: JSON.stringify({ expectedName: bot.name, confirm: true }), signal: timeoutSignal(20_000) }));
    if (!result.bot.deletedAt || result.bot.id !== bot.id) throw new Error("bot_delete_unconfirmed");
    this.acceptBot(result.bot);
    // Conversations also arrive on the socket; refresh persisted views after the receipt.
    this.refreshCache();
  }
  async readEngineQuotas(signal?: AbortSignal) {
    const query = this.state.engineQuotaCurrencyAvailable ? "?includeOmp=1&balances=currency" : "?includeOmp=1";
    return quotaDirectorySchema.parse(await this.http(`/api/engine-quotas${query}`, { signal }));
  }
  /** One Bot's quota as the Host holds it now; nothing is asked of the engine. */
  async readEngineQuota(botId: string, signal?: AbortSignal) {
    const query = this.state.engineQuotaCurrencyAvailable ? "?includeOmp=1&balances=currency" : "?includeOmp=1";
    const value = quotaScopeSchema.parse(await this.http(`/api/engine-quotas/${encodeURIComponent(botId)}${query}`, { signal }));
    if (value.id !== botId) throw new Error("quota_scope_mismatch");
    return value;
  }
  /** What the engine itself reports for this conversation's session. */
  async readContextUsage(conversationId: string, botId: string, signal?: AbortSignal) {
    return contextUsageSchema.parse(await this.http(`/api/conversations/${encodeURIComponent(conversationId)}/context-usage?botId=${encodeURIComponent(botId)}`, { signal }));
  }
  async refreshEngineQuota(scope: Pick<QuotaScope, "id" | "revision">, signal?: AbortSignal) {
    const query = new URLSearchParams({ refresh: "1", revision: scope.revision, includeOmp: "1" });
    if (this.state.engineQuotaCurrencyAvailable) query.set("balances", "currency");
    const value = quotaScopeSchema.parse(await this.http(`/api/engine-quotas/${encodeURIComponent(scope.id)}?${query}`, { signal }));
    if (value.id !== scope.id) throw new Error("quota_scope_mismatch");
    return value;
  }
  async createBot(input: CreateBotInput): Promise<Bot> {
    const bot = botSchema.parse(await this.http("/api/bots", { method: "POST", body: JSON.stringify(input), signal: timeoutSignal(20_000) }));
    // A newer online status may arrive before this HTTP response.
    if (!this.state.deletedBots?.some(b => b.id === bot.id) && !this.state.bots.some((b) => b.id === bot.id)) this.update({ bots: [...this.state.bots, bot] });
    return this.state.bots.find((b) => b.id === bot.id) ?? bot;
  }
  async createBotFromChat(conversationId: string, input: { requestId: string; text: string }): Promise<Bot> {
    const bot = botSchema.parse(await this.http("/api/conversations/" + encodeURIComponent(conversationId) + "/create-bot", {
      method: "POST", body: JSON.stringify(input), signal: timeoutSignal(30_000),
    }));
    if (!this.state.deletedBots?.some(value => value.id === bot.id) && !this.state.bots.some(value => value.id === bot.id)) this.update({ bots: [...this.state.bots, bot] });
    return bot;
  }
  async historySnapshot(conversationId: string, botId: string, signal?: AbortSignal) {
    if (!this.state.historyAvailable) throw new Error("history_unavailable");
    return historyClientSnapshotSchema.parse(await this.http(`/api/conversations/${encodeURIComponent(conversationId)}/history?botId=${encodeURIComponent(botId)}&${HISTORY_SIDE_REASON_QUERY}=1`, { signal: signal ?? timeoutSignal(15_000) }));
  }
  async historyAnchors(conversationId: string, botId: string, messageId: string, signal?: AbortSignal) {
    if (!this.state.historyAvailable) throw new Error("history_unavailable");
    return historyAnchorPageSchema.parse(await this.http(`/api/conversations/${encodeURIComponent(conversationId)}/history/anchors?${new URLSearchParams({ botId, messageId })}`, { signal: signal ?? timeoutSignal(15_000) }));
  }
  async changeHistory(conversationId: string, change: HistoryChange) {
    if (!this.state.historyAvailable || this.isReadOnly || this.state.status !== "online") throw new Error("history_unavailable");
    const body = historyChangeSchema.parse(change);
    return historyClientOperationSchema.parse(await this.http(`/api/conversations/${encodeURIComponent(conversationId)}/history/operations?${HISTORY_SIDE_REASON_QUERY}=1`, { method: "POST", body: JSON.stringify(body), signal: timeoutSignal(20_000) }));
  }
  /** Receipt lookup only: recovery must never repeat a native history operation. */
  async historyOperation(conversationId: string, botId: string, requestId: string) {
    if (!this.state.historyAvailable) throw new Error("history_unavailable");
    return historyClientOperationSchema.parse(await this.http(`/api/conversations/${encodeURIComponent(conversationId)}/history/operations/${encodeURIComponent(requestId)}?botId=${encodeURIComponent(botId)}&${HISTORY_SIDE_REASON_QUERY}=1`, { signal: timeoutSignal(15_000) }));
  }
  /** Explicit recovery may tombstone a never-admitted request. The Host only
   * reconciles this exact receipt and never reapplies a native history action. */
  async reconcileHistory(conversationId: string, change: HistoryChange) {
    if (!this.state.historyAvailable || this.isReadOnly || this.state.status !== "online") throw new Error("history_unavailable");
    const body = historyChangeSchema.parse(change);
    return historyClientOperationSchema.parse(await this.http(`/api/conversations/${encodeURIComponent(conversationId)}/history/operations/${encodeURIComponent(body.requestId)}/reconcile?${HISTORY_SIDE_REASON_QUERY}=1`, { method: "POST", body: JSON.stringify(body), signal: timeoutSignal(20_000) }));
  }
  async acceptHistoryOperation(conversationId: string, result: HistoryClientOperation): Promise<Conversation | undefined> {
    if (result.state !== "applied") return;
    const scope = historyRecordKey(this, conversationId);
    const assertScope = () => { if (historyRecordKey(this, conversationId) !== scope) throw new Error("history_owner_changed"); };
    if (result.sourceEventSeq !== undefined) await this.confirmHistoryClear(conversationId, result.sourceEventSeq);
    assertScope();
    if (!result.destinationConversationId) { this.refreshConversation(conversationId); return; }
    // Read the durable directory, not a locally invented fork. Events/snapshots
    // remain the source of message context exclusions.
    const values = z.array(conversationSchema).parse(await this.http("/api/conversations", { signal: timeoutSignal(15_000) }));
    assertScope();
    const destination = result.destinationConversationId ? values.find(value => value.id === result.destinationConversationId) : undefined;
    if (result.destinationConversationId && !destination) throw new Error("history_destination_not_synced");
    const saved = destination ? await this.cache.seedConversation(destination) : undefined;
    assertScope();
    this.refreshConversation(conversationId);
    return saved;
  }
  async assertHistorySettled(conversationId: string): Promise<void> {
    if (this.cache.isClosed) { this.cacheUnavailable(); throw new Error(connectionErrorMessage("local_cache_unavailable")); }
    const raw = await this.cache.operationRecord(historyRecordKey(this, conversationId));
    if (!raw) return;
    let record;
    try { record = historyPendingSchema.parse(JSON.parse(raw)); } catch { throw new Error(t("操作记录无法读取，请先核对会话状态。")); }
    if (!record.result || record.result.state === "pending" || record.result.state === "unknown") throw new Error(t("操作结果尚未确认，请先核对。"));
  }
  async createConversation(frame: Extract<ClientFrame, { type: "conversation.create" | "topic.create" }>): Promise<Conversation> {
    const conversation = conversationSchema.parse(await this.http("/api/conversations", { method: "POST", body: JSON.stringify(frame), signal: timeoutSignal(20_000) }));
    const current = await this.cache.seedConversation(conversation); this.update({}, true); return current;
  }
  async send(frame: ClientFrame, designComments?: WorkbenchDraft, watch?: WatchEnqueue): Promise<void> {
    if (this.pairingRequired) throw new Error(connectionErrorMessage("device_pairing_required"));
    if (this.deviceRevoked) throw new Error(t("此设备已被吊销，请重新配对"));
    if (this.networkBlocked) throw new Error(t("网络授权已失效"));
    if (this.state.workspaceControl) throw new Error(t("这台主机已暂停共享"));
    if (frame.type === "message.send" || frame.type === "message.forward" || frame.type === "interaction.submit" || frame.type === "conversation.bind") {
      const owner = this.state.user?.id;
      await this.assertHistorySettled(frame.conversationId);
      markSendTimingByClientMsgId(frame, "historySettledDoneAt");
      if (this.isReadOnly || this.state.workspaceControl || this.state.user?.id !== owner) throw new Error(t("连接状态已变化，请核对后重试。"));
    }
    if (frame.type === "message.send") assertMessageTextSize(frame.text);
    frame = clientFrameSchema.parse(frame);
    if (new TextEncoder().encode(JSON.stringify(frame)).byteLength > MAX_FRAME_BYTES) throw new Error(t("消息过大，请作为文件发送"));
    if ("clientMsgId" in frame || "clientActionId" in frame) {
      if (this.cache.isClosed) { this.cacheUnavailable(); throw new Error(connectionErrorMessage("local_cache_unavailable")); }
      if (watch && (watch.identity !== this.identity || watch.userId !== this.state.user?.id)) throw new Error("watch_identity_changed");
      await this.cache.enqueue(frame, designComments ? { identity: this.identity, userId: this.state.user?.id ?? "", draft: designComments } : undefined, watch); markSendTimingByClientMsgId(frame, "enqueueDoneAt"); this.outboxQueued.forEach(listener => listener(frame)); this.outboxChanged(); this.update({ outbox: (await this.cache.outbox()).length }); await this.flush();
    }
    else { if (this.ws?.readyState !== WebSocket.OPEN || this.state.status !== "online") throw new Error(t("连接恢复后即可操作")); this.ws.send(JSON.stringify(frame)); }
  }
  async queueDiffReview(scope: DiffReviewScope, expectedRevision?: string) {
    if (this.isReadOnly || this.state.user?.role !== "owner") throw new Error("diff_review_forbidden");
    const result = await this.cache.enqueueDiffReview(scope, this.identity, expectedRevision);
    if (!result.reused) this.outboxQueued.forEach(listener => listener(result.frame));
    this.outboxChanged(); this.update({ outbox: (await this.cache.outbox()).length }); await this.flush();
    return result;
  }
  async retryDiffReview(scope: DiffReviewScope, clientMsgId: string) {
    if (this.isReadOnly || this.state.user?.role !== "owner") throw new Error("diff_review_forbidden");
    const result = await this.cache.retryDiffReview(scope, this.identity, clientMsgId);
    this.outboxChanged(); await this.flush(); return result;
  }
  async abandonDiffReview(scope: DiffReviewScope, clientMsgId: string) {
    const draft = await this.cache.abandonDiffReview(scope, this.identity, clientMsgId);
    if (this.inflightEntry?.id === clientMsgId) this.inflightEntry = undefined;
    if (this.inflight === clientMsgId) this.inflight = undefined;
    this.outboxChanged(); await this.flush(); return draft;
  }
  /** Take before sending turn.stop: it is never queued or replayed, and the Hub
   * reports only stop_incomplete (without a request ID) to the sending socket. */
  stopReceipt(): StopReceipt { return { socket: this.generation, failures: this.stopFailures }; }
  private async rejectOperation(frame: Record<string, unknown>): Promise<void> {
    // Keep terminal card rejections next to the retained request, not in the
    // host-wide connection banner. Unknown/other requests retain normal errors.
    let expired = false;
    if (isObsoleteActionCode(frame.code) && frame.retryable === false && typeof frame.requestId === "string") {
      const entry = this.inflightEntry?.id === frame.requestId ? this.inflightEntry
        : (await this.cache.outbox()).find(item => item.id === frame.requestId);
      expired = !entry || entry.frame.type === "interaction.submit";
    }
    if (frame.code === "stop_incomplete") this.stopFailures++;
    const error = expired ? String(frame.code) : frame.code === "stop_incomplete" ? t("未能确认所有 Bot 已停止，请检查运行状态。")
      : frame.code === "group_discussion_active" ? t("群内已有进行中的讨论。请结束讨论后重试，或仅转发保存。")
      : frame.code === "group_discussion_start_required" ? t("此群按顺序讨论。请在输入框发起讨论，转发时只能选择一位 Bot 回复。")
      : frame.code === "group_retry_recipients_unknown" ? t("无法确认原消息的回复对象，请重新点名后发送。")
      : frame.code === "mention_forbidden" ? t("所选 Bot 不再可用或提及不明确，请重新选择回复的 Bot。")
      : frame.code === "group_reply_mode_changed" ? changedGroupReply()
      : frame.code === "group_parallel_client_update_required" ? t("此群已开启并行回复，请更新 App 后发送，或先指定回复的 Bot。")
      : frame.code === "group_designated_client_update_required" ? t("此群已开启指定 Bot 回复，请更新 App 后发送，或先 @ 指定回复的 Bot。")
      : frame.code === "attachment_unavailable" ? t("原附件已丢失或损坏，请重新上传后发送。")
      : frame.code === "binding_conflict" ? t("另一台设备已更改会话选择，请确认最新状态后重试。")
      : frame.retryable !== false && typeof frame.requestId === "string" ? t("暂时未能确认操作，正在稍后重试。")
      : frame.code === UNAVAILABLE_CARD_ACTION ? t("此卡片操作已失效，请查看最新卡片。")
      : typeof frame.message === "string" ? frame.message : t("请求失败");
    const groupMessageError = typeof frame.requestId === "string" && ["group_discussion_active", "group_discussion_start_required", "group_reply_mode_changed"].includes(String(frame.code));
    if (!expired && !groupMessageError) this.update({ error });
    if (typeof frame.requestId === "string") {
      if (frame.retryable === false) await this.cache.fail(frame.requestId, error);
      else await this.cache.retryableFailure(frame.requestId, t("多次发送未确认，请检查消息记录后重试或移除待发送项。"));
      this.outboxChanged();
      if (frame.retryable === false && this.inflightEntry?.id === frame.requestId) this.inflightEntry = undefined;
      if (this.inflight === frame.requestId) this.inflight = undefined;
      await this.flush();
    }
  }
  clearError(): void { this.update({ error: undefined, routeDiagnosis: undefined }); }
  async retryFailed(id: string): Promise<void> {
    if (await this.cache.retryFailed(id)) {
      this.outboxChanged(); await this.flush();
    } else this.refreshCache();
  }
  async discardFailed(id: string): Promise<void> {
    const removed = await this.cache.discardFailed(id);
    if (removed && this.inflightEntry?.id === removed.id && this.inflightEntry.order === removed.order) this.inflightEntry = undefined;
    this.settleOutbox(removed, false); if (removed) this.outboxChanged(); await this.flush();
  }
  private async ack(id: string, messageAccepted = false, acceptance?: DesignCommentAcceptance, watchAccepted = messageAccepted): Promise<void> {
    const settled = typeof this.cache.acknowledgeReceipt === "function"
      ? await this.cache.acknowledgeReceipt(id, messageAccepted, acceptance, watchAccepted)
      : { entry: await this.cache.acknowledge(id, messageAccepted, acceptance, watchAccepted), alreadyDeleted: false };
    // Another window sharing this cache may have committed the deletion first.
    // Our own sent entry still proves what this authenticated ACK confirms.
    // An already-committed deletion tombstone retires immediately without
    // bridging a phantom "sent" row into the outbox UI.
    const entry = settled.entry ?? (messageAccepted && this.inflightEntry?.id === id ? this.inflightEntry : undefined);
    this.settleOutbox(entry, messageAccepted && !settled.alreadyDeleted);
    this.outboxChanged();
    if (this.inflightEntry?.id === id) this.inflightEntry = undefined;
    if (this.inflight === id) this.inflight = undefined;
    await this.flush();
  }
  private async flush(): Promise<void> {
    const entries = await this.cache.outbox();
    // Older clients left this request error in the host banner even after
    // discard/ACK. Clearing exactly this legacy code preserves all other errors.
    // Reading/sending the queue changes no cached history; mutations already
    // refreshed their owning conversation. Publish only the queue count.
    if (this.state.outbox !== entries.length || this.state.error === UNAVAILABLE_CARD_ACTION)
      this.update({ outbox: entries.length, ...(this.state.error === UNAVAILABLE_CARD_ACTION ? { error: undefined } : {}) });
    if (this.outboxRetry) clearTimeout(this.outboxRetry);
    if (this.state.workspaceControl || this.syncing && !this.independentSync || this.inflight || this.state.status !== "online" || this.ws?.readyState !== WebSocket.OPEN) return;
    const blocked = new Set<string>(); let wakeAt = Infinity;
    for (const entry of entries) {
      // Local guard failures await durable storage below. Another flush or a
      // route change may have taken ownership while that write was pending.
      if (this.state.workspaceControl || this.inflight || this.state.status !== "online" || this.ws?.readyState !== WebSocket.OPEN) return;
      const conversation = ("conversationId" in entry.frame ? entry.frame.conversationId : "groupId" in entry.frame ? entry.frame.groupId : undefined) ?? entry.id;
      if (this.syncing && this.pendingSync.has(conversation)) continue;
      if (blocked.has(conversation)) continue;
      if (entry.error) { if (outboxFailureBlocks(entry)) blocked.add(conversation); continue; }
      if (entry.retryAt && entry.retryAt > Date.now()) { blocked.add(conversation); wakeAt = Math.min(wakeAt, entry.retryAt); continue; }
      let wire: ClientFrame;
      try { wire = groupReplyWireFrame(entry.frame, this.state); }
      catch (cause) {
        const error = cause instanceof Error ? cause.message : changedGroupReply();
        await this.cache.fail(entry.id, error); this.outboxChanged(); blocked.add(conversation); continue;
      }
      this.inflight = entry.id; this.inflightEntry = entry; markSendTimingByClientMsgId(entry.frame, "outboxFlushSentAt"); this.ws.send(JSON.stringify(wire)); return;
    }
    if (Number.isFinite(wakeAt)) this.outboxRetry = setTimeout(() => { void this.flush().catch(() => undefined); }, Math.max(1, wakeAt - Date.now()));
  }
  updateRoutes(input: Route[], options?: { deployment?: Deployment; expected?: Route[]; reason?: "user" | "host-sync"; pairing?: { next: PendingPairing; expected: { code: string; requestId?: string } } }): Promise<void> {
    const routes = localRoutesSchema.parse(input), expected = options?.expected ?? this.identity.routes;
    const work = this.routeWrites.then(async () => {
      if (this.identity.routes !== expected) throw new Error("routes_changed");
      const deployment = deploymentSchema.optional().parse(options && "deployment" in options ? options.deployment : this.identity.deployment);
      if (!deploymentMatchesRoutes(deployment, routes)) throw new Error("deployment_routes_mismatch");
      if (!options?.pairing && networkCanonical(routes) === networkCanonical(this.identity.routes) && deployment === this.identity.deployment) return;
      if (options?.pairing) {
        // A renewed invite and its fresh address commit together. A late
        // receipt, route edit or approval cannot overwrite either half.
        await this.cache.savePendingPairing({ ...this.identity }, options.pairing.next, options.pairing.expected, { routes, deployment });
        this.identity.pendingPairing = options.pairing.next;
      } else await this.cache.saveIdentityRoutes({ ...this.identity }, routes, deployment);
      this.identity.routes = routes; this.identity.deployment = deployment;
      // A replaced route can be stalled until the probe deadline. Release
      // its transport slot so the new configuration is checked promptly.
      this.probeAbort?.abort();
      rememberRouteTrust(routes, this.identity.hubPublicKey);
      this.routeHandoff = undefined;
      this.routePerformance.retain(routes.map(route => route.url));
      if (this.preferred && !routes.some(route => route.url === this.preferred!.url)) this.preferred = undefined;
      for (const url of this.failedRoutes.keys()) if (!routes.some(route => route.url === url)) this.failedRoutes.delete(url);
      this.preferredProbeAt = 0;
      const previous = this.state.route;
      const current = routes.find(route => route.url === previous?.url);
      const trustChanged = !!previous && !!current && (isEdgeTlsRoute(current) !== isEdgeTlsRoute(previous) || current.certificateAuthority !== previous.certificateAuthority);
      this.update({ routeSync: undefined, route: current ?? this.state.route, routeHealth: this.state.routeHealth?.filter(health => routes.some(route => route.url === health.url)), routeDiagnosis: undefined, ...(this.state.routeDiagnosis ? { error: undefined } : {}) });
      if (this.state.status !== "online" || !current || trustChanged) this.resume(true);
      else void this.pollPreferredRoute(this.generation, true);
    });
    this.routeWrites = work.catch(() => undefined);
    return work;
  }
  /** In-memory diagnosis from an actual provenance-aware merge, never an
   * estimate from the listener list. A late result cannot describe another
   * identity or a route configuration that has since been edited. */
  recordRouteSyncResult(source: RouteSyncSource, expected: Pick<Identity, "hubPublicKey" | "deviceId" | "publicKey" | "routes">, limited: boolean): void {
    if (this.closed || this.isReadOnly || expected.hubPublicKey !== this.identity.hubPublicKey || expected.deviceId !== this.identity.deviceId
      || expected.publicKey !== this.identity.publicKey || networkCanonical(expected.routes) !== networkCanonical(this.identity.routes)) return;
    if (this.state.routeSync?.[source]?.limited === limited) return;
    this.update({ routeSync: { ...this.state.routeSync, [source]: { limited } } });
  }
  /** Call only after a successful preferences write. Desktop notification policy
   * reads this same store, so it must not wait for a fallible follow-up GET. */
  acceptNotificationPreferences(preferences: NotificationState["preferences"]): void {
    if (this.closed || !this.state.notifications) return;
    ++this.notificationRequest;
    this.update({ notifications: { ...this.state.notifications, preferences } });
  }
  /** Acknowledged mute writes supersede earlier HTTP reads and WS refresh hints. */
  acceptConversationMute(conversationId: string, muted: boolean): void {
    ++this.notificationRequest;
    if (this.closed || !this.state.notifications) return;
    const ids = new Set(this.state.notifications.mutedConversations);
    if (muted) ids.add(conversationId); else ids.delete(conversationId);
    this.update({ notifications: { ...this.state.notifications, mutedConversations: [...ids] } });
  }
  async refreshNotificationPreferences(signal?: AbortSignal): Promise<NotificationState> {
    const request = ++this.notificationRequest, generation = this.generation;
    const state = await this.http<NotificationState>("/api/notifications", { signal });
    if (!this.closed && generation === this.generation && request === this.notificationRequest) this.update({ notifications: state });
    return state;
  }
  private async duringMutation<T>(work: () => Promise<T>): Promise<T> {
    this.httpMutations++;
    try { return await work(); } finally { this.httpMutations--; this.lastTraffic = Date.now(); }
  }
  async http<T = unknown>(route: string, init: RequestInit = {}): Promise<T> {
    if (this.workspaceDepartureComplete) throw new HubHttpError(409, "device_action_cancelled");
    if (init.method?.toUpperCase() === "POST" && ["/api/devices/approve", "/api/devices/decision-pairing/approve", "/api/devices/revoke"].includes(route)) return this.duringMutation(() => this.deviceAction<T>(route, init));
    const epoch = this.httpEpoch, generation = this.generation;
    const wireRoute = dispatchWireRoute(route, this.state.crossHostDispatchAvailable);
    const value = await this.httpRequest<T>(wireRoute, init);
    if (route === "/api/host-profile" && ["GET", "PATCH"].includes(init.method?.toUpperCase() ?? "GET")) {
      const profile = hostProfileSchema.parse(value);
      // An older in-flight refresh must not undo a confirmed rename. Publish
      // the receipt even when the independent network-directory read fails.
      if (!this.closed && epoch === this.httpEpoch && generation === this.generation
        && (!this.state.hostProfile || profile.revision > this.state.hostProfile.revision)) this.update({ hostProfile: profile });
    }
    return value;
  }
  /** Network metadata is optional: an old Hub or a failed directory must not
   * block chat. Every completion stays bound to the original authenticated epoch. */
  async refreshNetwork(options?: { background?: boolean }): Promise<NetworkView | undefined> {
    if (!this.state.networkAvailable || this.state.status !== "online" || this.state.user?.role !== "owner") return;
    const epoch = this.httpEpoch, generation = this.generation, networkRevision = this.networkRevision;
    const networkOptions = new URLSearchParams();
    if (this.state.networkRecoveryAvailable) networkOptions.set("capabilities", "1");
    if (this.state.workspaceInvitationsAvailable) networkOptions.set("pendingHostApproval", "1");
    if (this.networkSyncDiagnosticsAvailable) networkOptions.set("syncError", "1");
    const networkRoute = networkOptions.size ? "/api/network?" + networkOptions : "/api/network";
    const now = Date.now();
    const skipProfile = this.state.workspaceControl || (!!options?.background && !!this.state.hostProfile && now - this.lastHostProfileRefreshAt < 12_000);
    if (!skipProfile) this.lastHostProfileRefreshAt = now;
    const [view] = await Promise.all([
      this.httpRequest<NetworkView>(networkRoute).then(value => { if (value.membership) verifyNetworkMembership(value.membership, this.identity.hubPublicKey); return networkViewSchema.parse(value); }),
      skipProfile ? undefined : this.http("/api/host-profile"),
    ]);
    const current = () => !this.closed && epoch === this.httpEpoch && generation === this.generation && networkRevision === this.networkRevision;
    if (!current()) return;
    if (view.host.publicKey !== this.identity.hubPublicKey) throw new Error("network_host_mismatch");
    this.networkRemote = view.membership;
    try {
      if (this.networkPin && (!view.membership || view.membership.manifest.id !== this.networkPin.id || view.membership.manifest.authorityKey !== this.networkPin.authorityKey)) {
        throw new Error("network_membership_changed");
      }
      await this.acceptNetworkView(view, false, current);
    } catch (error) {
      if (!current()) return;
      if (error instanceof Error && error.message === "network_membership_changed") this.update({ networkChange: view });
      throw error;
    }
    if (!current()) return;
    // Periodic discovery usually returns the same verified view. Publishing an
    // identical copy re-rendered every subscriber every few seconds.
    if (JSON.stringify(view) !== JSON.stringify(this.state.network)) this.update({ network: view });
    return view;
  }
  async confirmNetworkChange(review: NetworkView): Promise<void> {
    const epoch = this.httpEpoch, revision = ++this.networkRevision;
    const networkOptions = new URLSearchParams();
    if (this.state.networkRecoveryAvailable) networkOptions.set("capabilities", "1");
    if (this.networkSyncDiagnosticsAvailable) networkOptions.set("syncError", "1");
    const networkRoute = networkOptions.size ? "/api/network?" + networkOptions : "/api/network";
    const value = await this.httpRequest<NetworkView>(networkRoute);
    if (value.membership) verifyNetworkMembership(value.membership, this.identity.hubPublicKey);
    const fresh = networkViewSchema.parse(value);
    if (fresh.host.publicKey !== this.identity.hubPublicKey || networkCanonical(fresh.membership ?? null) !== networkCanonical(review.membership ?? null)) throw new Error("network_review_changed");
    const current = () => !this.closed && epoch === this.httpEpoch && revision === this.networkRevision;
    if (!current()) throw new Error("device_action_cancelled");
    await this.acceptNetworkView(fresh, true, current);
    if (!current()) return;
    this.networkRemote = fresh.membership; this.update({network:fresh,networkChange:undefined});
  }
  private async acceptNetworkView(view: NetworkView, explicit = false, current = () => true): Promise<void> {
    if (view.membership) verifyNetworkMembership(view.membership, this.identity.hubPublicKey, explicit ? undefined : this.networkPin);
    await this.cache.saveNetworkMembership(this.identity, view.membership, explicit);
    if (current()) {
      const previous = this.networkPin, next = view.membership?.manifest;
      this.networkKnown = view.membership; this.networkPin = next;
      if (this.state.routeSync?.network && (previous?.id !== next?.id || previous?.authorityKey !== next?.authorityKey)) {
        this.update({ routeSync: this.state.routeSync.host ? { host: this.state.routeSync.host } : undefined });
      }
    }
  }
  async networkCommand(raw: NetworkCommandInput): Promise<NetworkCommandResult> {
    return this.duringMutation(() => this.performNetworkCommand(raw));
  }
  private async performNetworkCommand(raw: NetworkCommandInput): Promise<NetworkCommandResult> {
    const command = networkCommandSchema.parse(["routes", "attest", "reinstate", "remove", "leave"].includes(raw.operation) ? {networkId: this.networkPin?.id ?? "", ...(["remove", "leave"].includes(raw.operation) ? {expectedState: this.state.network?.membership?.manifest.hosts.find(h => h.publicKey === (raw.operation === "remove" ? raw.publicKey : this.identity.hubPublicKey))?.state ?? "standalone"} : {}), ...raw} : raw), token = this.token, epoch = this.httpEpoch;
    let revision = this.networkRevision;
    const explicit = ["create", "create-workspace", "join", "join-workspace", "dissolve-workspace", "leave"].includes(command.operation)
      || (command.operation === "propose" && command.recover === true);
    const current = () => { if (!token || this.closed || this.token !== token || epoch !== this.httpEpoch || epoch.signal.aborted || revision !== this.networkRevision) throw new HubHttpError(409, "device_action_cancelled"); };
    current();
    const creating = command.operation === "create" || command.operation === "create-workspace";
    const joining = command.operation === "join" || command.operation === "join-workspace";
    const dissolving = command.operation === "dissolve-workspace";
    if (explicit) revision = ++this.networkRevision;
    const action = deviceActionSchema.parse({ operation: "network", target: bytesToHex(sha256(new TextEncoder().encode(networkCanonical(command)))) });
    const statement = boundDeviceActionStatement(await this.httpRequest("/api/devices/challenge", { method: "POST", body: JSON.stringify(action) }), {
      action, hubPublicKey: this.identity.hubPublicKey ?? "", deviceId: this.identity.deviceId, sessionHash: bytesToHex(sha256(new TextEncoder().encode(token!))),
    });
    current(); const signature = await signDeviceAction(this.identity, statement); current();
    const expected = joining ? command.membership.manifest : this.networkPin;
    const departure = dissolving || command.operation === "leave" && command.expectedState === "active" && expected?.authorityKey !== this.identity.hubPublicKey ? new AbortController() : undefined;
    if (departure) { this.departureRequest?.abort(); this.departureRequest = departure; }
    const timer = departure ? setTimeout(() => departure.abort(), 30_000) : undefined;
    const stillCurrent = () => {
      if (!departure) { current(); return; }
      if (departure.signal.aborted || this.departureRequest !== departure || revision !== this.networkRevision) throw new HubHttpError(409, "device_action_cancelled");
    };
    try {
      const body = JSON.stringify({ command, proof: { nonce: statement.nonce, signature } });
      const manageRoute = this.state.networkRecoveryAvailable ? "/api/network/manage?capabilities=1" : "/api/network/manage";
      // Active leave can revoke this very session. Its one signed departure
      // receipt may finish across transport revocation; ordinary close/reset
      // still cancels it. No other action bypasses the authenticated epoch.
      const result = departure ? await (async () => {
        const response = await hubFetch(this.state.route!.url, manageRoute, this.identity.hubPublicKey, {method:"POST",body,headers:{Authorization:`Bearer ${token}`},signal:departure.signal});
        if (!response.ok) { const failure = await response.json().catch(() => ({})) as {error?:string}; throw new HubHttpError(response.status, failure.error ?? t("请求失败")); }
        return networkCommandResultSchema.parse(await response.json());
      })() : networkCommandResultSchema.parse(await this.httpRequest(manageRoute, {method:"POST",body}));
      stillCurrent();
      if (result.view.membership) {
        verifyNetworkMembership(result.view.membership, this.identity.hubPublicKey, creating ? undefined : expected);
        if (creating && result.view.membership.manifest.authorityKey !== this.identity.hubPublicKey) throw new Error("network_authority_mismatch");
      }
      if (result.membership) verifyNetworkMembership(result.membership, undefined, creating ? result.view.membership?.manifest : expected);
      const view = networkViewSchema.parse(result.view);
      if (view.host.publicKey !== this.identity.hubPublicKey) throw new Error("network_host_mismatch");
      if (dissolving) {
        const receipt = result.dissolution, value = receipt?.dissolution;
        if (!receipt || !value || value.authorityKey !== this.identity.hubPublicKey || value.networkId !== command.networkId
          || value.nonce !== statement.nonce || view.membership || view.sync !== "standalone"
          || !verifyEd25519(value.authorityKey, receipt.signature, new TextEncoder().encode(workspaceDissolutionProof(value)))) throw new Error("network_departure_unconfirmed");
      } else if (departure) {
        if (!expected || !result.membership?.manifest.hosts.some(host => host.publicKey === this.identity.hubPublicKey && host.revoked)
          || view.membership || view.sync !== "standalone") throw new Error("network_departure_unconfirmed");
      }
      await this.acceptNetworkView(view, explicit, () => {
        try { stillCurrent(); return true; } catch { return false; }
      });
      stillCurrent(); if (departure) this.networkDeparture = result.membership;
      this.networkRemote = view.membership;
      this.update({ network: view, networkChange: undefined });
      return { ...result, view };
    } finally { if (timer) clearTimeout(timer); if (this.departureRequest === departure) this.departureRequest = undefined; }
  }

  /** Remote-screen calls are interactive and serialise the viewer's open/stop
   * chain, so they get a short bound instead of the general 5-minute one. A
   * timed-out call is reported as `screen_request_timeout` and never retried
   * here: an open whose answer was lost may still have created a session the
   * client cannot name, which the Host retires when nobody attaches to it. */
  private screenRequest<T>(route: string, init: RequestInit = {}): Promise<T> {
    return this.httpRequest<T>(route, init, { ms: SCREEN_REQUEST_TIMEOUT_MS, code: "screen_request_timeout" });
  }
  async hostResources(options?: { force?: boolean; signal?: AbortSignal }) {
    const query = options?.force ? "?force=1" : "";
    return hostResourcesSnapshotSchema.parse(await this.httpRequest(HOST_RESOURCES_PATH + query, { signal: options?.signal }, { ms: 10_000, code: "host_resources_timeout" }));
  }
  async stopHostResource(raw: HostResourceStopRequest) {
    const body = JSON.stringify(hostResourceStopRequestSchema.parse(raw));
    return hostResourceStopResultSchema.parse(await this.httpRequest(HOST_RESOURCES_STOP_PATH, { method: "POST", body }, { ms: 15_000, code: "host_resources_stop_timeout" }));
  }
  /** `includeWindows=1` tells the Host this App can read a Windows desktop. A
   * Host shows one only to such a request (an App from before Windows targets
   * parses the reply as a Mac's and would fail on all of it); a Host from
   * before Windows targets ignores the query. `includeUdpStatus=1` is added
   * only when the Host advertises `REMOTE_SCREEN_UDP_BOOST_CAPABILITY`. */
  // Older clients parse terminal session replies strictly. Request the
  // interrupt capability explicitly and accept replies from older Hosts.
  async terminalStatus(signal?: AbortSignal) {
    return terminalStatusSchema.parse(await this.httpRequest(`${HOST_TERMINAL_STATUS_PATH}?includeInterrupt=1`, { signal }, { ms: 10_000, code: "terminal_request_timeout" }));
  }
  async terminalConfigure(raw: TerminalConfigure) {
    return this.duringMutation(async () => {
      const command = terminalConfigureSchema.parse(raw), token = this.token, epoch = this.httpEpoch;
      const current = () => { if (!token || this.closed || this.token !== token || this.httpEpoch !== epoch || epoch.signal.aborted) throw new HubHttpError(409, "device_action_cancelled"); };
      current();
      const action = deviceActionSchema.parse({ operation: "terminal-grant", target: bytesToHex(sha256(new TextEncoder().encode(terminalConfigureText(command)))) });
      const statement = boundDeviceActionStatement(await this.httpRequest("/api/devices/challenge", { method: "POST", body: JSON.stringify(action) }),
        { action, hubPublicKey: this.identity.hubPublicKey ?? "", deviceId: this.identity.deviceId, sessionHash: bytesToHex(sha256(new TextEncoder().encode(token!))) });
      current(); const signature = await signDeviceAction(this.identity, statement); current();
      const result = await this.httpRequest(HOST_TERMINAL_CONFIGURE_PATH, { method: "POST", body: JSON.stringify({ command, proof: { nonce: statement.nonce, signature } }) });
      current(); return terminalPolicySchema.parse(result);
    });
  }
  async terminalList(conversationId: string, signal?: AbortSignal) {
    const res = await this.httpRequest<{ sessions: unknown[] }>(`${HOST_TERMINALS_PATH}?conversationId=${encodeURIComponent(conversationId)}&includeInterrupt=1`, { signal }, { ms: 10_000, code: "terminal_request_timeout" });
    return z.array(terminalSessionInfoSchema).parse(res.sessions);
  }
  async terminalCreate(input: TerminalCreate, signal?: AbortSignal) {
    const body = JSON.stringify(terminalCreateSchema.parse(input));
    const res = await this.httpRequest<{ terminal: unknown }>(`${HOST_TERMINALS_PATH}?includeInterrupt=1`, { method: "POST", body, signal }, { ms: 15_000, code: "terminal_request_timeout" });
    return terminalSessionInfoSchema.parse(res.terminal);
  }
  async terminalReadOutput(id: string, after: number, wait = 0, signal?: AbortSignal) {
    const res = await this.httpRequest(`${HOST_TERMINALS_PATH}/${encodeURIComponent(id)}/output?after=${after}&wait=${wait}`, { signal }, { ms: wait + 10_000, code: "terminal_request_timeout" });
    return terminalOutputSchema.parse(res);
  }
  async terminalWriteInput(id: string, data: string) {
    await this.httpRequest(`${HOST_TERMINALS_PATH}/${encodeURIComponent(id)}/input`, { method: "POST", body: JSON.stringify({ data }) }, { ms: 10_000, code: "terminal_request_timeout" });
  }
  async terminalResize(id: string, cols: number, rows: number) {
    await this.httpRequest(`${HOST_TERMINALS_PATH}/${encodeURIComponent(id)}/resize`, { method: "POST", body: JSON.stringify({ cols, rows }) }, { ms: 10_000, code: "terminal_request_timeout" });
  }
  async terminalClose(id: string) {
    await this.httpRequest(`${HOST_TERMINALS_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" }, { ms: 10_000, code: "terminal_request_timeout" });
  }
  async screenStatus() {
    return screenStatusSchema.parse(await this.screenRequest(this.state.screenUdpBoostAvailable ? "/api/screens/status?includeWindows=1&includeUdpStatus=1&screenRtc=1&includeScreenUdpRoute=1" : "/api/screens/status?includeWindows=1"));
  }
  async screenConfigure(raw: ScreenConfigure) {
    return this.duringMutation(async () => {
      const command = screenConfigureSchema.parse(raw), token = this.token, epoch = this.httpEpoch;
      const current = () => { if (!token || this.closed || this.token !== token || this.httpEpoch !== epoch || epoch.signal.aborted) throw new HubHttpError(409, "device_action_cancelled"); };
      current();
      const action = deviceActionSchema.parse({ operation: "screen-grant", target: bytesToHex(sha256(new TextEncoder().encode(screenConfigureText(command)))) });
      const statement = boundDeviceActionStatement(await this.httpRequest("/api/devices/challenge", { method: "POST", body: JSON.stringify(action) }),
        { action, hubPublicKey: this.identity.hubPublicKey ?? "", deviceId: this.identity.deviceId, sessionHash: bytesToHex(sha256(new TextEncoder().encode(token!))) });
      current(); const signature = await signDeviceAction(this.identity, statement); current();
      const result = await this.httpRequest(this.state.screenUdpBoostAvailable ? "/api/screens/configure?includeUdpStatus=1" : "/api/screens/configure", { method: "POST", body: JSON.stringify({ command, proof: { nonce: statement.nonce, signature } }) });
      current(); return screenPolicySchema.parse(result);
    });
  }
  /** Send `quality` only when `screenQualityAvailable` and `flight` only when `screenFlightAvailable`; an older Host rejects either field. */
  async screenOpen(input: { desktopId: string; displayId: string; displayRevision: number; requestId: string; codecs: ("h264" | "vp8")[]; quality?: ScreenQuality; flight?: number }) {
    const route = this.state.route, epoch = this.httpEpoch;
    if (!route || !this.identity.hubPublicKey) throw new Error("screen_host_offline");
    const openStartMs = Date.now(), openMonoStart = performance.now();
    const rtc = canReceiveScreenRtc() && await screenViewerRtcAvailable();
    const rtcHd = rtc && screenQualityProfile(input.quality).h264Only;
    // Announce support for the HD negotiation contract. The receiver probes
    // the actual dimensions after the first TCP picture, and only if the
    // Host enabled UDP for this session. Old Hosts ignore the query flag.
    const join = screenJoinSchema.parse(await this.screenRequest(
      `/api/screens/sessions?includeWindows=1${rtcHd ? "&screenRtcHd=1" : ""}${rtc ? "&screenRtc=1&screenRtcRelayFirst=1" : ""}`,
      { method: "POST", body: JSON.stringify(input) }));
    const openEndMs = Date.now(), openMonoRtt = Math.max(0, performance.now() - openMonoStart);
    const serverTimeOffsetMs = estimateServerTimeOffset(join.serverTime, openStartMs, openEndMs, openMonoRtt);
    if (this.closed || epoch !== this.httpEpoch || this.state.route?.url !== route.url) { void this.screenStop(join.session.id).catch(() => undefined); throw new Error("screen_route_changed"); }
    const identity = this.identity, hubKey = identity.hubPublicKey!;
    const current = () => { if (this.closed || epoch !== this.httpEpoch || this.state.route?.url !== route.url) throw new Error("screen_route_changed"); };
    const rtcSignaling: ScreenRtcSignaling | undefined = join.rtc && rtc ? {
      request: (request, signal) => { current(); return this.screenRequest("/api/screens/rtc", { method: "POST", body: JSON.stringify(request), signal }); },
      signOffer: async (scope, nonce, mode, sdp) => {
        current();
        const text = new TextEncoder().encode(screenRtcOfferText({ sessionId: scope.id, generation: scope.generation, deviceId: identity.deviceId, nonce, mode, sdp }));
        const bytes = sha256(text);
        const digest = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
        const sig = await signChallenge(identity, nonce, digest); current(); return sig;
      },
      verifyAnswer: (text, signature) => { current(); return verifyEd25519(hubKey, signature, new TextEncoder().encode(text)); },
    } : undefined;
    return { join, network: { url: route.url, publicKey: hubKey, ...routeTrust(route.url, hubKey) }, serverTimeOffsetMs, rtcSignaling };
  }
  async screenStop(sessionId?: string) { return this.screenRequest("/api/screens/stop", { method: "POST", body: JSON.stringify({ sessionId }) }); }

  async updateCloudflareSettings(raw: CloudflareUpdate): Promise<CloudflareView> {
    return this.duringMutation(async () => {
      const command = cloudflareUpdateSchema.parse(raw), token = this.token, epoch = this.httpEpoch;
      const current = () => { if (!token || this.closed || this.token !== token || this.httpEpoch !== epoch || epoch.signal.aborted) throw new HubHttpError(409, "device_action_cancelled"); };
      current();
      const action = deviceActionSchema.parse({ operation: "cloudflare-tunnel", target: bytesToHex(sha256(new TextEncoder().encode(cloudflareUpdateProofText(command)))) });
      const statement = boundDeviceActionStatement(await this.httpRequest("/api/devices/challenge", { method: "POST", body: JSON.stringify(action) }),
        { action, hubPublicKey: this.identity.hubPublicKey ?? "", deviceId: this.identity.deviceId, sessionHash: bytesToHex(sha256(new TextEncoder().encode(token!))) });
      current(); const signature = await signDeviceAction(this.identity, statement); current();
      const result = await this.httpRequest(HOST_CLOUDFLARE_PATH, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command, proof: { nonce: statement.nonce, signature } }) });
      current(); return cloudflareViewSchema.parse(result);
    });
  }

  async cloudflareQuickAction(raw: CloudflareQuickAction): Promise<CloudflareView> {
    return this.duringMutation(async () => {
      const command = cloudflareQuickActionSchema.parse(raw), token = this.token, epoch = this.httpEpoch;
      const current = () => { if (!token || this.closed || this.token !== token || this.httpEpoch !== epoch || epoch.signal.aborted) throw new HubHttpError(409, "device_action_cancelled"); };
      current();
      const action = deviceActionSchema.parse({ operation: "cloudflare-tunnel", target: bytesToHex(sha256(new TextEncoder().encode(cloudflareQuickActionProofText(command)))) });
      const statement = boundDeviceActionStatement(await this.httpRequest("/api/devices/challenge", { method: "POST", body: JSON.stringify(action) }),
        { action, hubPublicKey: this.identity.hubPublicKey ?? "", deviceId: this.identity.deviceId, sessionHash: bytesToHex(sha256(new TextEncoder().encode(token!))) });
      current(); const signature = await signDeviceAction(this.identity, statement); current();
      const result = await this.httpRequest(HOST_CLOUDFLARE_QUICK_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command, proof: { nonce: statement.nonce, signature } }) });
      current(); return cloudflareViewSchema.parse(result);
    });
  }

  async saveBotMessageGrants(raw: BotMessageGrantsCommand, signal?: AbortSignal, submitting?: () => void) {
    return this.duringMutation(async () => botMessageGrantsSnapshotSchema.parse(await this.performMessageGrantRequest("/api/bot-messages/grants", botMessageGrantsCommandSchema.parse(raw), signal, submitting)));
  }
  async saveCrossHostMessageGrants(raw: CrossHostMessageGrantsCommand, signal?: AbortSignal, submitting?: () => void) {
    return this.duringMutation(async () => crossHostMessageGrantsSnapshotSchema.parse(await this.performMessageGrantRequest("/api/bot-messages/cross-host-grants", crossHostMessageGrantsCommandSchema.parse(raw), signal, submitting)));
  }
  async saveCrossHostDispatchGrants(raw: CrossHostDispatchGrantCommand, signal?: AbortSignal, submitting?: () => void) {
    return this.duringMutation(async () => crossHostDispatchGrantsSnapshotSchema.parse(await this.performMessageGrantRequest("/api/dispatch/cross-host-grants", crossHostDispatchGrantCommandSchema.parse(raw), signal, submitting)));
  }
  /** Receiving owner's "allow other Bots to steer this Bot" switch (issue #62). */
  async saveBotMessageSteering(raw: BotMessageSteeringCommand, signal?: AbortSignal) {
    const command = botMessageSteeringCommandSchema.parse(raw);
    return this.duringMutation(async () => botMessageSteeringSnapshotSchema.parse(await this.performMessageGrantRequest("/api/bot-messages/steering", command, signal, undefined, botMessageSteeringProofPayload(command))));
  }
  private async performMessageGrantRequest(route: string, command: BotMessageGrantsCommand | CrossHostMessageGrantsCommand | CrossHostDispatchGrantCommand | BotMessageSteeringCommand, signal?: AbortSignal, submitting?: () => void, payload = networkCanonical(command)) {
    const token = this.token, epoch = this.httpEpoch;
    const current = () => { if (!token || this.closed || this.token !== token || this.httpEpoch !== epoch || epoch.signal.aborted || signal?.aborted) throw new HubHttpError(409, "device_action_cancelled"); };
    current();
    const action = deviceActionSchema.parse({ operation: "bot-message-grant", target: bytesToHex(sha256(new TextEncoder().encode(payload))) });
    const statement = boundDeviceActionStatement(await this.httpRequest("/api/devices/challenge", { method: "POST", body: JSON.stringify(action), signal }),
      { action, hubPublicKey: this.identity.hubPublicKey ?? "", deviceId: this.identity.deviceId, sessionHash: bytesToHex(sha256(new TextEncoder().encode(token!))) });
    current(); const signature = await signDeviceAction(this.identity, statement); current();
    submitting?.();
    const result = await this.httpRequest(route, { method: "POST", signal, body: JSON.stringify({ command, proof: { nonce: statement.nonce, signature } }) });
    current(); return result;
  }

  async leaveWorkspaceDevice(): Promise<void> {
    try {
      await this.duringMutation(() => this.deviceAction("/api/devices/revoke", {
        method: "POST", signal: timeoutSignal(20_000), body: JSON.stringify({ deviceId: this.identity.deviceId }),
      }));
    } catch (error) {
      // The committed revocation may reach the authenticated socket first.
      // A definite refusal (the Host no longer knows or accepts this device)
      // will not change on reconnect: finish leaving on this device instead
      // of reconnecting forever.
      const refused = permanentHttpFailure(error) && !(error instanceof HubHttpError && error.code === "device_action_cancelled");
      if (!this.isRevoked && !this.isNetworkBlocked && !refused) throw error;
    }
    if (!this.isRevoked) await this.acceptRevocation();
  }

  private async deviceAction<T>(route: string, init: RequestInit): Promise<T> {
    const token = this.token, epoch = this.httpEpoch;
    const current = () => {
      if (!token || this.closed || this.token !== token || this.httpEpoch !== epoch || epoch.signal.aborted || init.signal?.aborted) throw new HubHttpError(409, "device_action_cancelled");
    };
    current();
    const approving = route !== "/api/devices/revoke";
    const input = (approving ? z.object({ code: z.string(), targetDigest: pairingTargetDigestSchema.optional() }).strict() : z.object({ deviceId: z.string() }).strict()).parse(JSON.parse(String(init.body)));
    const operation = route === "/api/devices/decision-pairing/approve" ? "decision-pairing" : approving ? "approve" : "revoke";
    const action = deviceActionSchema.parse({ operation, target: "code" in input ? input.code : input.deviceId });
    let raw: unknown;
    try { raw = await this.httpRequest("/api/devices/challenge", { method: "POST", body: JSON.stringify(action), signal: init.signal }); }
    catch (error) { if (error instanceof HubHttpError && error.status === 404) throw new HubHttpError(409, "device_action_unavailable"); throw error; }
    current();
    let statement;
    try { statement = boundDeviceActionStatement(raw, { action, hubPublicKey: this.identity.hubPublicKey ?? "", deviceId: this.identity.deviceId, sessionHash: bytesToHex(sha256(new TextEncoder().encode(token!))) }); }
    catch { throw new HubHttpError(403, "device_action_invalid"); }
    if ("targetDigest" in input && input.targetDigest !== undefined && statement.targetDigest !== input.targetDigest) throw new HubHttpError(409, "device_action_target_changed");
    let signature: string;
    try { signature = await signDeviceAction(this.identity, statement); }
    catch { throw new HubHttpError(403, "device_action_signing_failed"); }
    current();
    const body = JSON.stringify({ ...input, proof: { nonce: statement.nonce, signature } });
    if ("deviceId" in input && input.deviceId === this.identity.deviceId && this.state.route) {
      // Revoking this device can close its authenticated socket before the
      // Host returns its committed acknowledgement. Keep that one request
      // independent of the socket epoch, bounded and cancelled on reset.
      const departure = new AbortController();
      this.departureRequest?.abort();
      this.departureRequest = departure;
      const signal = anySignal([departure.signal, init.signal ?? timeoutSignal(20_000)]);
      try {
        const response = await hubFetch(this.state.route.url, route, this.identity.hubPublicKey, {
          method: "POST", body, headers: { Authorization: "Bearer " + token }, signal,
        });
        if (signal.aborted || this.departureRequest !== departure) throw new HubHttpError(409, "device_action_cancelled");
        if (!response.ok) {
          const failure = await response.json().catch(() => ({})) as { error?: string };
          throw new HubHttpError(response.status, failure.error ?? t("请求失败"));
        }
        return z.object({ ok: z.literal(true) }).parse(await response.json()) as T;
      } finally {
        if (this.departureRequest === departure) this.departureRequest = undefined;
      }
    }
    // Never replay after token renewal, route replacement, cancellation or reset.
    return this.httpRequest<T>(route, { ...init, body });
  }
  /** `bound` (screen calls only): a shorter timeout whose expiry, like any
   * abort, also ends the transport and body awaits here, so this request's own
   * cleanup runs at once even if a transport ignores abort. Without it the
   * request keeps the general 5-minute bound and unchanged semantics. */
  private async httpRequest<T = unknown>(route: string, init: RequestInit = {}, bound?: { ms: number; code: string }): Promise<T> {
    if (!this.token || !this.state.route || this.closed) throw new HubHttpError(0, t("连接恢复后即可操作"));
    const controller = new AbortController(), signals = [this.httpEpoch.signal, init.signal].filter((s): s is AbortSignal => !!s);
    const abort = () => controller.abort(); for (const signal of signals) { signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort(); }
    let expired = false;
    const timer = setTimeout(() => { expired = true; abort(); }, bound?.ms ?? 300_000);
    let ended: Promise<never> | undefined;
    if (bound) {
      ended = new Promise<never>((_resolve, reject) => {
        const end = () => reject(expired ? new HubHttpError(408, bound.code) : new DOMException("The request was aborted.", "AbortError"));
        if (controller.signal.aborted) end(); else controller.signal.addEventListener("abort", end, { once: true });
      });
      ended.catch(() => undefined);
    }
    // A late answer after the end is dropped: nothing below runs for it.
    const settle = <V>(value: Promise<V>): Promise<V> => ended ? Promise.race([value, ended]) : value;
    const mutation = !["GET", "HEAD"].includes((init.method ?? "GET").toUpperCase());
    if (mutation) this.httpMutations++;
    try {
      const headers = new Headers(init.headers); headers.set("Authorization", `Bearer ${this.token}`);
      const response = await settle(hubFetch(this.state.route.url, route, this.identity.hubPublicKey, { ...init, signal: controller.signal, headers }));
      if (!response.ok) { const body = await settle(response.json().catch(() => ({}))) as { error?: string }; throw new HubHttpError(response.status, body.error ?? t("请求失败")); }
      return await settle(response.json()) as T;
    } catch (error) { if (bound && expired) throw new HubHttpError(408, bound.code); throw error; }
    finally { if (mutation) { this.httpMutations--; this.lastTraffic = Date.now(); } clearTimeout(timer); for (const signal of signals) signal.removeEventListener("abort", abort); }
  }
  private acceptAvatar(avatar: ProfileAvatar): void {
    if (this.closed) return;
    const old = this.state.avatars.find((v) => avatarKey(v) === avatarKey(avatar));
    if (old && old.revision >= avatar.revision) return;
    this.update({ avatars: [...this.state.avatars.filter((v) => avatarKey(v) !== avatarKey(avatar)), avatar] });
    void this.cache.saveProfiles({ user: this.state.user, avatars: this.state.avatars }, this.identity).catch(() => undefined);
  }
  async setAvatar(target: AvatarTarget, expectedRevision: number, dataUrl: string | null): Promise<void> {
    try { this.acceptAvatar(avatarSchema.parse(await this.http(`/api/avatars/${target.kind}/${target.id}`, { method: "PUT", body: JSON.stringify({ expectedRevision, dataUrl }) }))); }
    catch (error) { if (error instanceof HubHttpError && error.status === 409) { const list = z.array(avatarSchema).parse(await this.http("/api/avatars")); list.forEach((v) => this.acceptAvatar(v)); } throw error; }
  }
  avatarBlob(avatar: ProfileAvatar): Promise<Blob> {
    const key = `avatar:${this.identity.hubPublicKey}:${this.identity.deviceId}:${avatarKey(avatar)}:${avatar.revision}`;
    const existing = this.avatarLoads.get(key); if (existing) return existing;
    const load = (async () => {
      const cached = await this.cache.attachment(key).catch(() => undefined); if (cached) return cached;
      if (!this.token || !this.state.route || this.closed) throw new Error("avatar_offline");
      const response = await hubFetch(this.state.route.url, `/api/avatars/${avatar.kind}/${avatar.id}/${avatar.revision}`, this.identity.hubPublicKey, { headers: { Authorization: `Bearer ${this.token}` }, signal: this.httpEpoch.signal });
      if (!response.ok) { await response.body?.cancel(); throw new Error("avatar_unavailable"); } const blob = await response.blob();
      if (!this.closed) await this.cache.saveAttachment(key, blob).catch(() => undefined); return blob;
    })();
    this.avatarLoads.set(key, load); void load.finally(() => this.avatarLoads.delete(key)).catch(() => undefined); return load;
  }
  async readAttachment<T>(id: string, headers: Record<string, string>, consume: (response: Response) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!this.token || !this.state.route || this.closed) throw new HubHttpError(0, t("当前离线，附件尚未缓存"));
    const controller = new AbortController(), signals = [this.httpEpoch.signal, signal].filter((s): s is AbortSignal => !!s);
    const abort = () => controller.abort(); for (const item of signals) { item.addEventListener("abort", abort, { once: true }); if (item.aborted) abort(); }
    const timer = setTimeout(abort, 300_000);
    const route = this.state.route, started = performance.now();
    try {
      const response = await hubFetch(route.url, `/api/attachments/${encodeURIComponent(id)}`, this.identity.hubPublicKey, { headers: { ...headers, Authorization: `Bearer ${this.token}` }, signal: controller.signal, cache: "no-store" });
      try {
        const result = await consume(response);
        const bytes = Number(response.headers.get("Content-Length"));
        if (response.ok && Number.isFinite(bytes)) this.routePerformance.transferred(route.url, bytes, performance.now() - started);
        return result;
      } finally { if (!response.body?.locked) await response.body?.cancel().catch(() => undefined); }
    } finally { clearTimeout(timer); for (const item of signals) item.removeEventListener("abort", abort); }
  }
  blob(id: string, options?: DownloadOptions): Promise<Blob> {
    if (!options) {
      // Legacy consumers retain their lease until completion. Explicit actions
      // keep independent cancellation and never share the passive queue budget.
      const lease = this.acquireAttachment(id);
      void lease.promise.finally(lease.release).catch(() => undefined);
      return lease.promise;
    }
    return (async () => {
      const cached = await this.cache.attachment(id).catch(() => undefined); if (options?.signal?.aborted) throw new Error(t("下载已取消。"));
      if (cached) { options?.progress?.(1); return cached; }
      return this.downloadBlob(id, options);
    })();
  }
  acquireAttachment(id: string, interactive = false): AttachmentLease { return this.passiveAttachments.acquire(id, interactive); }
  private readonly deletedAttachments = new Set<string>();
  /** This device deleted these host attachments (File Center › 附件管理): drop its
   * own cached copies and let mounted messages show 附件已删除 at once. Other
   * devices keep any copy they already downloaded. */
  async forgetDeletedAttachments(ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    for (const id of ids) this.deletedAttachments.add(id);
    this.update({ attachmentDeletions: (this.state.attachmentDeletions ?? 0) + 1 });
    await this.cache.forgetAttachments(ids).catch(() => undefined);
    // Videos above 16 MiB are cached on disk, outside IndexedDB.
    await forgetCachedAttachments(ids.map(id => diskCacheKey(this.identity, id))).catch(() => undefined);
  }
  attachmentDeleted(id: string): boolean { return this.deletedAttachments.has(id); }
  private async downloadBlob(id: string, options: DownloadOptions): Promise<Blob> {
    if (this.closed) throw new Error(t("当前离线，附件尚未缓存"));
    const { downloadAttachment } = await import("./downloads.js");
    const blob = await downloadAttachment(this, id, options);
    await this.cache.saveAttachment(id, blob, () => !this.closed && !options.signal?.aborted && !this.deletedAttachments.has(id)).catch(() => undefined);
    return blob;
  }
  async file(id: string, options: DownloadOptions = {}): Promise<AttachmentSource> {
    const cached = await this.cache.attachment(id).catch(() => undefined);
    if (options.signal?.aborted) throw new Error(t("下载已取消。"));
    if (cached) { options.progress?.(1); return memoryAttachment(cached); }
    // Larger files (videos, mostly) are kept on disk instead: opening or saving
    // one again must not download it again.
    // An attachment this device deleted is never served from its own copy.
    const diskKey = diskCacheKey(this.identity, id), onDisk = this.deletedAttachments.has(id) ? undefined : await readCachedAttachment(diskKey);
    if (onDisk && options.signal?.aborted) { await onDisk.dispose(); throw new Error(t("下载已取消。")); }
    if (onDisk) { options.progress?.(1); return onDisk; }
    const { downloadAttachmentSource } = await import("./downloads.js");
    const preferDisk = nativePlatform() !== "web" || await (await import("./browser-download.js")).supportsBrowserDownload();
    const source = await downloadAttachmentSource(this, id, options, preferDisk);
    await this.cache.saveAttachment(id, source.blob, () => !this.closed && !options.signal?.aborted && !this.deletedAttachments.has(id)).catch(() => undefined);
    // Copied in the background; the copy holds its own lease on the download.
    if (!this.closed && source.blob.size > DISK_CACHE_MIN_BYTES) void storeCachedAttachment(diskKey, source.retain(), undefined, () => !this.closed && !this.deletedAttachments.has(id));
    return source;
  }
  get downloadCheckpoints() { return this.cache.downloadCheckpoints(this.identity); }
  async fetchInfiniteCanvasArtifact(): Promise<string> {
    const { route } = this.state;
    const token = this.token;
    if (!route || !token || this.closed) throw new Error("plugin_download_failed");
    if (!this.state.canvasAgentAvailable) throw new Error("canvas_agent_unavailable");
    const response = await hubFetch(route.url, "/api/plugins/artifacts/tarobird.infinite-canvas/1.0.0/bundle.html", this.identity.hubPublicKey, {
      headers: { Authorization: `Bearer ${token}` }, signal: this.httpEpoch.signal, cache: "no-store",
    });
    const reader = response.body?.getReader();
    if (!response.ok || !reader) {
      await reader?.cancel();
      throw new Error(response.status === 404 ? "canvas_agent_unavailable" : "plugin_download_failed");
    }
    const { size } = canvasArtifact;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const chunks: string[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > size) throw new Error("plugin_size_mismatch");
        chunks.push(decoder.decode(value, { stream: true }));
      }
      if (bytes !== size) throw new Error("plugin_size_mismatch");
      chunks.push(decoder.decode());
      return chunks.join("");
    } finally { await reader.cancel().catch(() => undefined); }
  }
  issueCanvasAgentToken(conversationId: string, windowId: string, tabId: string, clientId: string, renewToken?: string): Promise<{ token: string; expiresAt: number; protocolVersion: number; clientId: string; conversationId: string; windowId: string; tabId: string }> {
    return this.httpRequest("/api/canvas-agent/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId, windowId, tabId, clientId, ...(renewToken ? { renewToken } : {}) }),
    });
  }
  revokeCanvasAgentToken(conversationId: string, clientId: string, token: string): Promise<{ ok: boolean }> {
    return this.httpRequest("/api/canvas-agent/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId, clientId, token }),
    });
  }
  private scheduleCanvasAgentRenewal(clientId: string): void {
    const session = this.canvasAgentSessions.get(clientId);
    if (!session || session.closed) return;
    clearTimeout(session.renewTimer);
    const remaining = Math.max(0, session.expiresAt - Date.now());
    const delay = Math.max(5_000, Math.min(Math.max(5_000, remaining - 60_000), Math.floor(remaining * 0.75)));
    session.renewTimer = setTimeout(() => {
      void this.renewCanvasAgentSession(clientId);
    }, delay);
  }
  private async renewCanvasAgentSession(clientId: string): Promise<void> {
    const session = this.canvasAgentSessions.get(clientId), ws = this.ws;
    if (!session || session.closed || session.renewing || this.closed || !this.state.canvasAgentAvailable || this.state.status !== "online" || ws?.readyState !== WebSocket.OPEN) return;
    session.renewing = true;
    try {
      const issued = await this.issueCanvasAgentToken(session.conversationId, session.windowId, session.tabId, clientId, session.token);
      if (this.canvasAgentSessions.get(clientId) !== session || session.closed || this.closed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        await this.revokeCanvasAgentToken(session.conversationId, clientId, issued.token).catch(() => undefined);
        return;
      }
      session.token = issued.token;
      session.expiresAt = issued.expiresAt;
      session.protocolVersion = issued.protocolVersion;
      ws.send(JSON.stringify({ v: 1, type: "canvas.agent.attach", token: issued.token, clientId }));
      this.scheduleCanvasAgentRenewal(clientId);
    } catch (error) {
      if (this.canvasAgentSessions.get(clientId) === session && !session.closed && !this.closed && this.state.status === "online") {
        if (error instanceof HubHttpError && (error.status === 404 || error.code === "canvas_agent_unauthorized")) {
          session.closed = true;
          clearTimeout(session.renewTimer);
          this.canvasAgentSessions.delete(clientId);
          session.onEvent({ v: 1, type: "canvas.agent.event", clientId, event: "closed" });
        } else {
          session.renewTimer = setTimeout(() => { void this.renewCanvasAgentSession(clientId); }, 10_000);
        }
      }
    } finally { session.renewing = false; }
  }
  private async reattachCanvasAgentSessions(): Promise<void> {
    for (const clientId of [...this.canvasAgentSessions.keys()]) {
      await this.renewCanvasAgentSession(clientId);
    }
  }
  async canvasAgentAttach(
    conversationId: string,
    windowId: string,
    tabId: string,
    clientId: string,
    onEvent: (event: CanvasAgentEventFrame) => void,
  ): Promise<{ protocolVersion: number; conversationId: string; clientId: string }> {
    const ws = this.ws;
    if (this.closed || this.state.status !== "online" || !this.token || !this.state.route || ws?.readyState !== WebSocket.OPEN) {
      throw new Error("canvas_agent_offline");
    }
    if (!this.state.canvasAgentAvailable) throw new Error("canvas_agent_unavailable");
    if (this.canvasAgentStarts.has(clientId) || this.canvasAgentSessions.has(clientId)) throw new Error("canvas_agent_already_attached");
    const start = { cancelled: false };
    this.canvasAgentStarts.set(clientId, start);
    let issued: Awaited<ReturnType<HubConnection["issueCanvasAgentToken"]>>;
    try {
      issued = await this.issueCanvasAgentToken(conversationId, windowId, tabId, clientId);
      if (start.cancelled || this.closed || this.state.status !== "online" || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        await this.revokeCanvasAgentToken(conversationId, clientId, issued.token).catch(() => undefined);
        throw new Error("canvas_agent_offline");
      }
    } catch (error) {
      if (error instanceof HubHttpError && error.status === 404) throw new Error("canvas_agent_unavailable");
      throw error;
    } finally { this.canvasAgentStarts.delete(clientId); }
    const session = {
      conversationId,
      windowId,
      tabId,
      clientId,
      token: issued.token,
      expiresAt: issued.expiresAt,
      protocolVersion: issued.protocolVersion,
      onEvent,
      renewTimer: undefined as ReturnType<typeof setTimeout> | undefined,
      closed: false,
    };
    this.canvasAgentSessions.set(clientId, session);
    const oldWaiter = this.canvasAgentHelloWaiters.get(clientId);
    if (oldWaiter) {
      clearTimeout(oldWaiter.timer);
      oldWaiter.reject(new Error("canvas_agent_superseded"));
      this.canvasAgentHelloWaiters.delete(clientId);
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.canvasAgentHelloWaiters.delete(clientId);
          reject(new Error("canvas_agent_attach_timeout"));
        }, 10_000);
        this.canvasAgentHelloWaiters.set(clientId, { resolve, reject, timer });
        ws.send(JSON.stringify({ v: 1, type: "canvas.agent.attach", token: issued.token, clientId }));
      });
    } catch (error) {
      if (this.canvasAgentSessions.get(clientId) === session) {
        session.closed = true;
        clearTimeout(session.renewTimer);
        this.canvasAgentSessions.delete(clientId);
      }
      await this.revokeCanvasAgentToken(conversationId, clientId, issued.token).catch(() => undefined);
      throw error;
    }
    this.scheduleCanvasAgentRenewal(clientId);
    return { protocolVersion: issued.protocolVersion, conversationId, clientId };
  }
  async canvasAgentDetach(clientId: string, revoke = true): Promise<boolean> {
    const start = this.canvasAgentStarts.get(clientId);
    if (start) start.cancelled = true;
    const session = this.canvasAgentSessions.get(clientId);
    if (session) {
      session.closed = true;
      clearTimeout(session.renewTimer);
      this.canvasAgentSessions.delete(clientId);
    }
    const waiter = this.canvasAgentHelloWaiters.get(clientId);
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("canvas_agent_detached"));
      this.canvasAgentHelloWaiters.delete(clientId);
    }
    if (session && !this.closed && this.state.canvasAgentAvailable && this.ws?.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ v: 1, type: "canvas.agent.detach", clientId, token: session.token })); } catch { /* ignore */ }
    }
    if (revoke && session && !this.closed && this.state.canvasAgentAvailable && this.token && this.state.route) {
      await this.revokeCanvasAgentToken(session.conversationId, clientId, session.token).catch(() => undefined);
    }
    return true;
  }
  async canvasAgentRequest(clientId: string, operation: "state" | "activate" | "result", init: RequestInit = {}): Promise<Response> {
    if (!this.state.canvasAgentAvailable) throw new Error("canvas_agent_unavailable");
    const session = this.canvasAgentSessions.get(clientId);
    if (!session || session.closed || this.closed || !this.state.route) {
      throw new Error("canvas_agent_offline");
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `CanvasAgent ${session.token}`);
    const route = `/api/canvas-agent/${operation}?clientId=${encodeURIComponent(clientId)}`;
    return hubFetch(this.state.route.url, route, this.identity.hubPublicKey, {
      ...init,
      headers,
      signal: init.signal ?? this.httpEpoch.signal,
    });
  }
  private async acceptRevocation(): Promise<void> {
    this.deviceRevoked = true;
    if (this.networkPin) this.networkBlocked = true;
    this.close(true); this.update({ error: t("此设备已被吊销，请重新配对"), routeDiagnosis: undefined });
    await this.cache.markIdentityRevoked(this.identity).catch(() => console.warn("device_revocation_cache_failed"));
  }
  private closeCanvasAgentSessions(reason: string): void {
    for (const start of this.canvasAgentStarts.values()) start.cancelled = true;
    for (const [cid, waiter] of this.canvasAgentHelloWaiters) { clearTimeout(waiter.timer); waiter.reject(new Error(reason)); this.canvasAgentHelloWaiters.delete(cid); }
    const sessions = [...this.canvasAgentSessions.values()];
    this.canvasAgentSessions.clear();
    for (const session of sessions) {
      clearTimeout(session.renewTimer);
      session.closed = true;
      try { session.onEvent({ v: 1, type: "canvas.agent.event", clientId: session.clientId, event: "closed" }); } catch { /* ignore */ }
    }
  }
  close(preserveDeparture = false): void {
    this.closeCanvasAgentSessions("canvas_agent_closed");
    clearRememberedPendingPreviews(this); this.clearForegroundProbe(); this.livePinChanges.clear(); this.probeAbort?.abort(); if (!preserveDeparture) this.departureRequest?.abort(); this.inflightEntry = undefined; this.globalCleanups.forEach(fn => fn()); this.globalCleanups = []; window.removeEventListener(NATIVE_ACTIVE_EVENT, this.presence); this.started = false; this.starting = undefined; ++this.lifecycle; this.closed = true; this.passiveAttachments.cancelAll(new Error(t("连接已关闭，下载已停止。"))); if (this.outboxRetry) clearTimeout(this.outboxRetry); this.httpEpoch.abort(); this.update({ status: "offline", syncProgress: undefined, routeSync: undefined }); ++this.generation; if (this.reconnect) clearTimeout(this.reconnect); if (this.heartbeat) clearInterval(this.heartbeat); if (this.renewal) clearTimeout(this.renewal); if (this.probeTimer) clearInterval(this.probeTimer); if (this.handshake) clearTimeout(this.handshake); this.ws?.close();
  }
}
