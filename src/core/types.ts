import type { NativeInputAction, NativeInputCapability, NativeInputControlResult, NativeInputObserver } from "../client-protocol/native-input.js";
import type { ClaudeNativeGoalReceipt, ClaudeNativeGoalUpdate } from "../codex/claude-native-goal.js";
import type { SteeringApplication } from "../client-protocol/steering-outcome.js";
import type {
  CardActionEvent,
  CommentEvent,
  NormalizedMessage,
  RejectEvent,
} from "./channel-events.js";

import type {
  CodexThreadGoal,
  AppPlatformTools,
  EngineApprovalDecision,
  EngineApprovalRequest,
  EngineContextUsage,
  EngineStreamEvent,
} from "../codex/adapter.js";
import type { BridgeAccessDecision, BridgeConversationRestartInput, BridgeConversationRestartOutcome } from "../runtime/bridge.js";
import type { EngineTaskSnapshot, EngineTaskControlResult } from "../client-protocol/engine-tasks.js";
import type { Locale } from "../runtime/locale.js";
import type { PiSessionSnapshot, PiSessionResult, PiSessionChange } from "../client-protocol/pi-session.js";
import type { BridgeTurnLockWaitEvent } from "../runtime/turn-lock.js";
import type { TurnPoolWaitEvent } from "../runtime/turn-pool.js";
import type { CoreChatMode } from "./message-normalizer.js";
import type { AppDeliveryReceipt, AppDeliveryCache } from "./app-delivery.js";

export interface CoreSendOptions {
  replyTo?: string;
  replyInThread?: boolean;
}

export interface CoreStreamControllerLike {
  messageId: string;
  current: object;
  update(card: object | ((current: object) => object)): Promise<void>;
}

export type CoreMessageResourceType = "image" | "file";

export interface CoreMessageResourceResponseLike {
  getReadableStream(): NodeJS.ReadableStream;
}

export type CardUpdateOptions = { runPlanRefresh?: true };

export interface CoreChannelLike {
  /** Hub-verified project workflow binding for the currently executing Gateway turn. */
  currentProjectWorkflow?(): import("../client-protocol/decision-actor.js").ProjectWorkflowBinding | undefined;
  currentTicket?(): import("../client-protocol/index.js").Conversation["ticket"];
  currentTicketNotice?(): boolean;
  currentExecution?(): import("../client-protocol/index.js").Conversation["execution"];
  inConversation?<T>(conversationId: string, operation: () => T, execution?: import("../client-protocol/index.js").Conversation["execution"]): T;
  conversationOrigin?(chatId: string): import("../client-protocol/index.js").Conversation["origin"] | Promise<import("../client-protocol/index.js").Conversation["origin"]>;
  claimTextDecision?(messageId: string, requestId: string, choice: "once" | "session" | "deny"): Promise<boolean>;
  /** Optional App protocol feature; absent for non-Gateway channels. */
  supportsScopedRunPresentation?(): boolean;
  /** Release ordered ingress once a message has reserved its queue/batch slot. */
  releaseMessageAdmission?(): void;
  /** A Gateway pull may already own this exact message's execution slot. */
  ownsMessageQueueSlot?(chatId: string, messageId: string): boolean;
  /** Prepare the authenticated session inside the queue. A group routed to a
   * member's conversation can return that conversation for engine workspace selection. */
  prepareConversation?(chatId: string): Promise<void | { boundConversationId: string; workspacePath?: string }>;
  canSteerConversation?(chatId: string): Promise<boolean>;
  conversationWorkspace?(conversationId: string): Promise<string | undefined>;
  profile?: import("./channel-profile.js").ChannelProfile;
  send(to: string, input: unknown, opts?: CoreSendOptions): Promise<{ messageId: string }>;
  stream(to: string, input: {
    card: {
      initial: object;
      producer: (controller: CoreStreamControllerLike) => Promise<void>;
    };
  }, opts?: CoreSendOptions): Promise<{ messageId: string }>;
  updateCard?(messageId: string, card: object, options?: CardUpdateOptions): Promise<void>;
  recallMessage?(messageId: string): Promise<void>;
  addReaction?(messageId: string, emojiType: string): Promise<string>;
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  removeReactionByEmoji?(messageId: string, emojiType: string): Promise<boolean>;
  downloadResource(fileKey: string, type: "image" | "file"): Promise<Buffer>;
  /** Explicit transport ports. No SDK discovery or implicit network fallback. */
  uploadImage?(body: Buffer): Promise<string | undefined>;
  downloadMessageResource?(messageId: string, fileKey: string, type: CoreMessageResourceType): Promise<NodeJS.ReadableStream>;
  closeInactiveQuestion?(input: { chatId: string; messageId: string; requestId: string; card: object }): Promise<boolean>;
  fetchCardContent?(messageId: string): Promise<Record<string, unknown> | null>;
  resolveMentions?(chatId: string, text: string): Promise<string>;
  managedCards?: import("./managed-card.js").ManagedCardTransport;
  fetchMessage?(messageId: string): Promise<CoreFetchedMessage | null>;
  getChatMode?(chatId: string): Promise<CoreChatMode>;
  /**
   * Whether the chat is in topic-message form, i.e. each topic should be its own
   * isolated session. True for a native topic group (chat_mode='topic') and for
   * a conversation group switched to the topic message form
   * (group_message_type='thread'); false for the default conversation form
   * (group_message_type='chat'), whose topic replies share the one group session.
   */
  getChatTopicForm?(chatId: string): Promise<boolean>;
}

export interface CoreFetchedMessage {
  messageId: string;
  messageType?: string;
  content?: string;
  senderId?: string;
  senderName?: string;
  createTime?: string;
  children?: CoreFetchedMessage[];
}

export interface CoreRuntimeChannelLike extends CoreChannelLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  on(name: "message", handler: (message: NormalizedMessage) => void | Promise<void>): () => void;
  on(name: "reject", handler: (event: RejectEvent) => void): () => void;
  on(name: "cardAction", handler: (event: CardActionEvent) => void | Promise<void>): () => void;
  on(name: "comment", handler: (event: CommentEvent) => void | Promise<void>): () => void;
  on(name: "error", handler: (error: Error) => void): () => void;
}

export interface CoreBridgeLike {
  getConversationHistory?(input: import("../runtime/conversation-history.js").ConversationHistoryScope, options?: { turnPending?: boolean }): Promise<import("../runtime/conversation-history.js").ConversationHistoryRead>;
  applyConversationHistory?(input: import("../runtime/conversation-history.js").ConversationHistoryApply): Promise<import("../client-protocol/conversation-history.js").HistoryNativeResult>;
  finalizeConversationHistory?(input: import("../runtime/conversation-history.js").ConversationHistoryFinalize): Promise<{ revision: string }>;
  readAccountQuota?(options: import("../codex/adapter.js").EngineQuotaReadOptions): Promise<import("../codex/adapter.js").EngineQuotaReadResult | undefined>;
  sideCapability?(input?: { workspaceOverride?: string; tools?: "inherited" }): import("../codex/adapter.js").SideCapability;
  openSideSession?(input: { chatId: number; userId: number; chatType: string; conversationKey: string; workspaceOverride?: string; tools?: "inherited"; locale?: Locale; abortSignal?: AbortSignal }): Promise<import("../codex/adapter.js").EngineSideSession>;
  /** Shares the underlying engine/session state for an independently authenticated transport. */
  createAuthenticatedSurface?(): CoreBridgeLike;
  /** Native background work/reviews still owned by this worker, without polling the engine. */
  hasPendingNativeWork?(): boolean;
  destroy?(): void | Promise<void>;
  checkAccess?(input: {
    chatId: number;
    conversationChatId?: number;
    userId: number;
    chatType: string;
    messageThreadId?: number;
    conversationKey?: string;
    locale?: Locale;
  }): Promise<BridgeAccessDecision>;
  checkUserAuthorization?(input: {
    chatId: number;
    userId: number;
    chatType: string;
    messageThreadId?: number;
    conversationKey?: string;
    locale?: Locale;
  }): Promise<BridgeAccessDecision>;
  handleAuthorizedMessage(input: {
    chatId: number;
    userId: number;
    chatType: string;
    messageThreadId?: number;
    locale?: Locale;
    text: string;
    /** The owner's own typed text for this turn; see `CodexUserMessageInput.authoredText`. */
    authoredText?: string;
    historyInputMessageId?: string;
    onHistoryAnchor?: (evidence: Omit<import("../client-protocol/conversation-history.js").HistoryAnchorEvidence, "conversationId">) => Promise<void>;
    replyContext?: {
      messageId: string;
      text: string;
    };
    conversationKey?: string;
    files: string[];
    onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
    onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
    onNativeGoal?: (update: ClaudeNativeGoalUpdate) => void;
    requestOutputDir?: string;
    workspaceOverride?: string;
    instructions?: string;
    turnInstructions?: string;
    reviewAdmission?: "native";
    nativeInput?: NativeInputObserver;
    appPlatformTools?: AppPlatformTools;
    /** Host-owned receipts survive engine errors and automatic repair attempts. */
    onAppDelivery?: (receipt: AppDeliveryReceipt) => void;
    /** Muted jobs may generate local artifacts, but cannot publish them. */
    suppressAppDelivery?: boolean;
    appDeliveryReplyTo?: string;
    appDeliveryCache?: AppDeliveryCache;
    extraEnv?: Record<string, string>;
    engineOverride?: import("../state/instance-config.js").EngineOverride;
    sessionIdOverride?: string;
    abortSignal?: AbortSignal;
    disableRuntimeTimeout?: boolean;
    onTurnLockWait?: (event: BridgeTurnLockWaitEvent) => void | Promise<void>;
    onTurnLockAcquired?: (event: { waitedMs: number }) => void | Promise<void>;
    turnPoolWaitNotifyAfterMs?: number;
    onTurnPoolWait?: (event: TurnPoolWaitEvent) => void | Promise<void>;
  }): Promise<{ text: string; nativeGoal?: ClaudeNativeGoalReceipt; appDeliveries?: AppDeliveryReceipt[]; usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd?: number } }>;
  validateCodexThread?(
    threadId: string,
    input?: { workspaceOverride?: string },
  ): Promise<{
    sessionId: string;
    cwd: string;
    title?: string;
    updatedAt?: string;
  } | void>;
  listExternalSessions?(input?: { cwd?: string; limit?: number }): Promise<Array<{
    sessionId: string;
    cwd: string;
    title?: string;
    updatedAt?: string;
  }>>;
  supportsConversationRestart?(): boolean;
  restartConversationSession?(input: BridgeConversationRestartInput): Promise<BridgeConversationRestartOutcome>;
  getContextUsage?(input: {
    chatId: number;
    messageThreadId?: number;
    conversationKey?: string;
    workspaceOverride?: string;
    /** A reading for display: nothing is started, resumed or changed for it. */
    passive?: boolean;
  }): Promise<EngineContextUsage | null>;
  supportsSteering?(): boolean;
  canStartQueuedTurn?(input: { chatId: number; conversationKey: string }): Promise<boolean>;
  inFlightSendBehavior?(input: { chatId: number; conversationKey: string }): Promise<"steer" | undefined> | "steer" | undefined;
  nativeInputCapability?(input: { chatId: number; conversationKey: string }): Promise<NativeInputCapability | undefined>;
  backgroundInputTarget?(input: { chatId: number; conversationKey: string }): Promise<string | undefined>;
  controlNativeInput?(input: { chatId: number; conversationKey: string; inputId: string; action: NativeInputAction; isCurrentSession?: () => Promise<boolean> }): Promise<NativeInputControlResult>;
  listTasks?(input: { chatId: number; conversationKey: string }): Promise<EngineTaskSnapshot>;
  /** The engine's own slash commands for the command menu, when it advertises them. */
  advertisedCommands?(): Array<{ name: string; description: string }>;
  /** Whether the engine has delivered an authoritative advertised-command snapshot yet. */
  hasReceivedAdvertisedCommands?(): boolean;
  /** Stop background native work (such as an active Antigravity swarm) after its initiating turn ended. */
  stopBackgroundWork?(input: { chatId: number; conversationKey: string; locale?: "en" | "zh"; scope?: "swarm" | "all" }): Promise<{ stopped: boolean; summary?: string }>;
  getPiSession?(input: { chatId: number; conversationKey: string; isCurrentSession?: () => Promise<boolean> }): Promise<PiSessionSnapshot>;
  changePiSession?(input: { chatId: number; conversationKey: string; isCurrentSession?: () => Promise<boolean> } & Pick<PiSessionChange, "expectedSession" | "action" | "value">): Promise<PiSessionResult>;
  stopTask?(input: { chatId: number; conversationKey: string; taskId: string; isCurrentSession?: () => Promise<boolean> }): Promise<EngineTaskControlResult>;
  recoverSession?(input: { chatId: number; conversationKey: string; token: string; isCurrentSession?: () => Promise<boolean> }): Promise<EngineTaskControlResult>;
  steerActiveTurn?(input: {
    chatId: number;
    messageThreadId?: number;
    conversationKey?: string;
    text: string;
    isCurrentTurn?: () => boolean;
    throwOnError?: boolean;
    onOutcome?: (outcome: SteeringApplication) => void; nativeInput?: NativeInputObserver;
  }): Promise<boolean>;
  getThreadGoal?(input: {
    chatId: number;
    userId?: number;
    chatType?: string;
    conversationKey?: string;
    workspaceOverride?: string;
  }): Promise<{ goal: CodexThreadGoal | null }>;
  setThreadGoal?(input: {
    chatId: number;
    userId?: number;
    chatType?: string;
    conversationKey?: string;
    objective: string;
    tokenBudget?: number | null;
    workspaceOverride?: string;
  }): Promise<{ goal: CodexThreadGoal | null }>;
  updateThreadGoal?(input: {
    isCurrentSession?: () => boolean | Promise<boolean>;
    sessionId?: string;
    chatId: number;
    userId?: number;
    chatType?: string;
    conversationKey?: string;
    workspaceOverride?: string;
    objective?: string;
    status?: CodexThreadGoal["status"];
    tokenBudget?: number | null;
    origin?: "user" | "automatic";
  }): Promise<{ goal: CodexThreadGoal | null }>;
  watchThreadGoal?(input: {
    sessionId?: string;
    isCurrentSession?: () => boolean | Promise<boolean>;
    mode?: "replace" | "resume" | "observe";
    chatId: number;
    userId?: number;
    chatType?: string;
    conversationKey?: string;
    objective: string;
    tokenBudget?: number | null;
    workspaceOverride?: string;
    onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
    onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
    abortSignal?: AbortSignal;
  }): Promise<{ goal: CodexThreadGoal | null; sessionId?: string }>;
  clearThreadGoal?(input: {
    isCurrentSession?: () => boolean | Promise<boolean>;
    chatId: number;
    userId?: number;
    chatType?: string;
    conversationKey?: string;
    workspaceOverride?: string;
    sessionId?: string;
    origin?: "user" | "automatic";
  }): Promise<{ cleared: boolean }>;
}

export interface CoreServiceLogger {
  log(message?: unknown, ...optionalParams: unknown[]): void;
  error(message?: unknown, ...optionalParams: unknown[]): void;
}
