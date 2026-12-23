import { setTimeout as delay } from "node:timers/promises";
import { EngineTurnCancelledError } from "./adapter.js";
import { KimiContinuationPlanReader, parseKimiWireRecord } from "./kimi-plan-wire.js";
import { wholeFilePatch } from "../core/recorded-diff.js";
import { KimiHistoryError, KimiHistoryReplay, kimiHistoryRejection } from "./kimi-history.js";
import { isLogicalSessionId as isHostLogicalSessionId } from "../runtime/logical-session.js";
import { withFileMutex } from "../state/file-mutex.js";
import { raceAbort } from "../runtime/abort-race.js";
import { hostT } from "../locales/index.js";
import { spawnEngine } from "../runtime/engine-process.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { StringDecoder } from "node:string_decoder";

import {
  client as acpClient,
  methods as acpMethods,
  type ClientConnection,
  CreateElicitationRequest as CreateElicitationRequestGuard,
  PROTOCOL_VERSION,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type CreateTerminalRequest,
  type CreateTerminalResponse,
  type ElicitationContentValue,
  type ElicitationPropertySchema,
  type InitializeResponse,
  type KillTerminalRequest,
  type KillTerminalResponse,
  type LoadSessionResponse,
  type ListSessionsResponse,
  type McpServer,
  type NewSessionResponse,
  type PromptResponse,
  type ReleaseTerminalRequest,
  type ReleaseTerminalResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SessionConfigOption,
  type Stream,
  type TerminalOutputRequest,
  type TerminalOutputResponse,
  type ToolCallContent,
  type WaitForTerminalExitRequest,
  type WaitForTerminalExitResponse,
} from "@agentclientprotocol/sdk/unstable";

import type {
  AdapterUsage,
  CodexAdapter,
  CodexAdapterResponse,
  CodexSessionHandle,
  CodexUserMessageInput,
  EngineApprovalDecision,
  EngineApprovalRequest,
  EngineSideSession,
  EngineStreamEvent,
  ExternalSessionInfo,
  SideCapability,
  NativeHistoryAnchor,
  NativeHistoryResult,
  NativeHistoryState,
  EngineTask,
  EngineTaskSnapshot,
} from "./adapter.js";
import {
  ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS,
  ENGINE_DEFAULT_TURN_TIMEOUT_MS,
} from "./engine-timeouts.js";
import { appendSavedArtifactDeliveryTags } from "./generated-files.js";
import { sideAttachmentPrompt } from "./side-attachments.js";
import { prependPrivateTurnInstructions } from "./turn-instructions.js";
import { skillPrompt } from "./skill-prompt.js";
import {
  isKimiHookRelayVersionSupported,
  KIMI_HOOK_RELAY_URL_ENV,
  startKimiHookRelay,
  type KimiHookEvent,
  type KimiHookRelayRuntime,
} from "./kimi-hook-relay.js";
import { killProcessTree } from "./process-tree.js";
import { syncKimiWorkspaceInstructions } from "./kimi-workspace.js";
import {
  resolveApprovalModeForEngine,
  type ApprovalMode,
} from "../state/approval-mode.js";
import { readValidatedConfigFile, resolveEngineOverride, type EngineOverride } from "../state/instance-config.js";
import { readKimiModelConfig } from "./kimi-models.js";
import { AdapterQuotaCache, type EngineQuotaReadOptions, type EngineQuotaReadResult } from "./adapter-account-quota.js";
import { cancelOwnedKimiQuotaReads, readOwnedKimiQuota, type KimiQuotaSpawn } from "./kimi-account-quota.js";
import { resolveSearchRoutingSync, SEARCH_CREDENTIAL_KEYS } from "../runtime/search-routing.js";
import { KIMI_PROMPT_NOT_PROCESSED_MESSAGE } from "../runtime/error-classification.js";
import { resolveSearchMcpServerInvocation } from "../../deepseek-harness-plugin/src/search-mcp-server.js";

type SpawnOptions = {
  stdio: ["pipe", "pipe", "pipe"];
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  windowsHide?: boolean;
};

type KimiReadable = NodeJS.ReadableStream & {
  on(event: "data", listener: (chunk: Uint8Array | { toString(): string } | string) => void): KimiReadable;
  on(event: "end", listener: () => void): KimiReadable;
  on(event: "error", listener: (error: Error) => void): KimiReadable;
};

type KimiWritable = NodeJS.WritableStream & {
  write(chunk: string, callback?: (error?: Error | null) => void): boolean;
  end?(callback?: () => void): void;
  destroy?(error?: Error): void;
};

export type KimiChildProcess = {
  pid?: number;
  stdin?: KimiWritable;
  stdout?: KimiReadable;
  stderr?: KimiReadable;
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "close", listener: (code: number | null, signal?: NodeJS.Signals | null) => void): void;
};

export type SpawnKimi = (command: string, args: string[], options: SpawnOptions) => KimiChildProcess;

type PendingKimiTurn = {
  compactionId?: string;
  turnId: number;
  /** Exact ACP prompt text; Kimi hooks echo it for a queued or started turn. */
  promptText: string;
  /** A turn-content ACP update was routed to this turn. */
  engineActivity: boolean;
  /** The ACP session/prompt request itself has settled. */
  promptReturned: boolean;
  /** UserPromptQueued carried this prompt: Kimi queued it behind its own turn. */
  queuedPromptId?: string;
  /** TurnStarted(origin user) carried this prompt. */
  kimiTurnId?: string;
  /** End of the Kimi turn `kimiTurnId` (hook, next TurnStarted or wire). */
  kimiTurnTerminal?: KimiHookTerminal;
  /** ACP returned at once and Kimi runs this prompt later, without an ACP driver. */
  awaitingQueuedTurn?: boolean;
  notifyKimiTurn?: () => void;
  assistantText: string;
  assistantBoundaryPending: boolean;
  onProgress?: (partialText: string) => void;
  onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
  onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
  approvalAbortController: AbortController;
  abortSignal?: AbortSignal;
  abortHandler?: () => void;
  totalTimeout?: ReturnType<typeof setTimeout>;
  inactivityTimeout?: ReturnType<typeof setTimeout>;
  cancelGraceTimeout?: ReturnType<typeof setTimeout>;
  timeoutsDisabled: boolean;
  stopError?: Error;
  failurePromise: Promise<never>;
  rejectFailure: (error: Error) => void;
  interruptionPromise: Promise<never>;
  rejectInterruption: (error: Error) => void;
  eventChain: Promise<void>;
};

type KimiToolState = {
  toolCallId: string;
  toolName: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  latestContentText?: string;
  /** The newest content text that arrived while the call's input was not known yet: the arguments being written. */
  argumentText?: string;
  content?: ToolCallContent[];
  terminalIds?: Set<string>;
  emittedInput?: unknown;
  emittedName?: string;
  progressText?: string;
  terminalEvidence?: Pick<Extract<EngineStreamEvent, { type: "tool_result" }>, "output" | "exitCode" | "truncated">;
  emittedUse: boolean;
  emittedResult: boolean;
};

type KimiElicitationOption = {
  label: string;
  value: string;
  description?: string;
};

type KimiElicitationField = {
  key: string;
  answerKey: string;
  multiSelect: boolean;
  required: boolean;
  minItems?: number;
  maxItems?: number;
  options: KimiElicitationOption[];
};

type KimiElicitationForm = {
  toolInput: unknown;
  fields: KimiElicitationField[];
};

type KimiDetachedQuestion = {
  state: KimiToolState;
  startedInTurnId?: number;
  taskId?: string;
  ownerTurnId?: number;
  onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
  onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
  lastSeenAt: number;
};

type KimiDetachedApproval = {
  controller: AbortController;
  taskId?: string;
  startedAt: number;
};

type KimiTaskNotification = Extract<KimiHookEvent, { hookEventName: "Notification" }>;

type KimiBackgroundTask = {
  taskId: string;
  workflowId: string;
  sessionId?: string;
  description?: string;
  kind?: string;
  status?: string;
  ownerAgentId?: string;
  subagentId?: string;
  subagentName?: string;
  subagentResponse?: string;
  ownerTurnId?: number;
  /** Confirmed launch provenance for the App. Notification receipt alone may occur in an unrelated turn. */
  startedInTurnId?: number;
  onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
  onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
  continuationTaskId?: string;
  internalContinuationStage?: boolean;
  suppressUserDelivery?: boolean;
  startEmitted: boolean;
  lastSeenAt: number;
  pendingNotification?: KimiTaskNotification;
  notificationTimer?: ReturnType<typeof setTimeout>;
  terminalObserved?: boolean;
};

type KimiBackgroundContinuation = {
  taskId: string;
  workflowId: string;
  sessionId?: string;
  status?: string;
  summary?: string;
  rawText?: string;
  lastSeenAt: number;
  onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
  onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
  approvalAbortController: AbortController;
  assistantText: string;
  assistantBoundaryPending: boolean;
  activeTurnId?: string;
  reviewTurnId?: string;
  fallbackTimer?: ReturnType<typeof setTimeout>;
  terminalTimer?: ReturnType<typeof setTimeout>;
  pendingTerminal?: KimiHookTerminal;
  taskOriginReviewStarted?: boolean;
  lateAfterFallback?: boolean;
  suppressUserDelivery?: boolean;
  startedInTurnId?: number;
};

type KimiHookTurn = {
  // A terminal hook can be observed before its ACP TaskStop result drains.
  terminalObserved?: boolean;
  turnId: string;
  originKind: string;
  continuationTaskId?: string;
};

type IgnoredKimiHookTurn = {
  turnId: string;
  startedAt: number;
  /** Its terminal already arrived: drop its late updates, never hold prompts. */
  endedAt?: number;
};

type KimiHookTerminal = {
  status: "completed" | "failed";
  /** What Kimi itself said about the failure. */
  errorText?: string;
  /** Why the review did not end normally when Kimi said nothing: the App writes that line. */
  note?: "review_timeout" | "review_failed" | "review_interrupted";
  safetyExpiry?: boolean;
};

type PendingKimiHookTerminal = {
  terminal: KimiHookTerminal;
  receivedAt: number;
};

type KimiTerminalBackgroundTask = {
  terminalAt: number;
  startedInTurnId?: number;
  workflowId: string;
  sessionId?: string;
  status?: string;
  summary?: string;
  onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
  onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
  taskOriginReviewStarted: boolean;
  suppressUserDelivery?: boolean;
};

type KimiDeferredSettingsNotice = {
  taskCount: number;
};

type KimiAcpTerminalExitStatus = {
  exitCode?: number | null;
  signal?: string | null;
};

type KimiAcpTerminal = {
  terminalId: string;
  sessionId: string;
  child: ChildProcess;
  outputChunks: Array<{ text: string; byteLength: number }>;
  outputByteLength: number;
  outputByteLimit: number;
  truncated: boolean;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  exitStatus?: KimiAcpTerminalExitStatus;
  exitPromise: Promise<KimiAcpTerminalExitStatus>;
  resolveExit: (status: KimiAcpTerminalExitStatus) => void;
};

type KimiBackgroundContinuationWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
  abortSignal?: AbortSignal;
  abortHandler?: () => void;
};

type KimiPlanOwner = {
  reader: KimiContinuationPlanReader;
  onEngineEvent: NonNullable<PendingKimiTurn["onEngineEvent"]>;
  abortSignal?: AbortSignal;
  planRetries: Map<string, { taskId: string; controller: AbortController }>;
  publishedPlan?: { review: number; snapshots: number };
};

type KimiWorker = {
  initialized?: InitializeResponse;
  configOptions?: SessionConfigOption[];
  historySettingsUncertain?: boolean;
  child: KimiChildProcess;
  connection: ClientConnection;
  requestedSessionId: string;
  currentSessionId: string | null;
  workspacePath: string;
  settingsKey: string;
  runtimeMode: NonNullable<KimiRuntimeOptions["mode"]>;
  deferredSettingsKey?: string;
  /** Set when a settings change was deferred; rendered in the request locale
   *  and appended once after a successful turn. */
  deferredSettingsNotice?: KimiDeferredSettingsNotice;
  hookRelayActive: boolean;
  stderrDecoder: TextDecoder;
  stderrTail: string;
  pendingTurn: PendingKimiTurn | null;
  foregroundPlanOwner?: KimiPlanOwner;
  /** Foreground turns that obtained this worker and have not finished. Covers
   *  the gap before pendingTurn is installed, so no idle release kills it. */
  turnReservations: number;
  sessionUpdateChain: Promise<void>;
  onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
  tools: Map<string, KimiToolState>;
  backgroundTasks: Map<string, KimiBackgroundTask>;
  backgroundContinuations: Map<string, KimiBackgroundContinuation>;
  backgroundContinuationWaiters: Set<KimiBackgroundContinuationWaiter>;
  /** Prompt texts of queued prompts whose wait ended before their turn started: Kimi still runs them. */
  abandonedQueuedPrompts: string[];
  detachedQuestions: Map<string, KimiDetachedQuestion>;
  detachedApprovalControllers: Map<string, KimiDetachedApproval>;
  terminalBackgroundTasks: Map<string, KimiTerminalBackgroundTask>;
  /** What the App task list shows for detached work, kept while its tombstone lives. */
  taskListEntries: Map<string, { label: string; kind?: string; startedAt: number }>;
  terminals: Map<string, KimiAcpTerminal>;
  activeHookTurn?: KimiHookTurn;
  ignoredHookTurn?: IgnoredKimiHookTurn;
  pendingHookTerminal?: PendingKimiHookTerminal;
  ignoredHookTerminalStarts: number[];
  /** Polls the wire for Kimi-owned turns whose end produced no hook. */
  kimiTurnWatchTimer?: ReturnType<typeof setTimeout>;
  humanApprovalWaits?: number;
  lastActivityAt: number;
  removed: boolean;
  failureError?: Error;
  failurePromise: Promise<never>;
  rejectFailure: (error: Error) => void;
};

type KimiSessionResult = NewSessionResponse | LoadSessionResponse;
type KimiHistoryContext = {
  connection: ClientConnection; workspace: string; assertCurrent: () => void;
  worker?: KimiWorker;
  call: <T>(request: () => Promise<T>) => Promise<T>;
  pending: Set<Promise<unknown>>; drain: () => Promise<void>;
};

type KimiRuntimeOptions = {
  model?: string;
  effort?: string;
  mode?: "default" | "yolo" | "auto";
};

export const KIMI_ACP_TURN_TIMEOUT_MS = ENGINE_DEFAULT_TURN_TIMEOUT_MS;
export const KIMI_ACP_INACTIVITY_TIMEOUT_MS = ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS;
export const KIMI_ACP_INITIALIZE_TIMEOUT_MS = 30_000;
export const KIMI_ACP_CANCEL_GRACE_MS = 5_000;

const DEFAULT_IDLE_WORKER_TTL_MS = 2 * 60 * 60_000;
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60_000;
const MAX_ACP_LINE_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_TAIL_CHARS = 20_000;
const MAX_ERROR_LINE_PREVIEW_CHARS = 240;
const MAX_INSTRUCTIONS_CHARS = 100_000;
const MAX_LISTED_SESSIONS = 200;
const DEFAULT_BACKGROUND_TASK_MAX_AGE_MS = 6 * 60 * 60_000;
const DEFAULT_BACKGROUND_TASK_TOMBSTONE_TTL_MS = 6 * 60 * 60_000;
const MAX_BACKGROUND_TASK_OUTPUT_BYTES = 64 * 1024;
const MAX_KIMI_WIRE_TAIL_BYTES = 256 * 1024;
const KIMI_PLAN_RETRY_DELAYS_MS = [0, 50, 150, 300, 500, 1_000] as const;
const DEFAULT_ACP_TERMINAL_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_ACP_TERMINAL_OUTPUT_BYTES = 64 * 1024 * 1024;
const SUBAGENT_NOTIFICATION_GRACE_MS = 250;

function renderDeferredSettingsNotice(
  notice: KimiDeferredSettingsNotice,
  locale: NonNullable<CodexUserMessageInput["locale"]>,
): string {
  return notice.taskCount === 1
    ? hostT(locale, "⏳ 新的引擎设置已记录，但本会话还有 1 个后台任务在跑，会在它结束后的下一轮生效（本轮仍用当前设置）。想立刻生效可发 /reset 开新会话。")
    : hostT(locale, "⏳ 新的引擎设置已记录，但本会话还有 {0} 个后台任务在跑，会在它们结束后的下一轮生效（本轮仍用当前设置）。想立刻生效可发 /reset 开新会话。", notice.taskCount);
}
const DEFAULT_BACKGROUND_CONTINUATION_GRACE_MS = 10_000;
const DEFAULT_HOOK_TERMINAL_GRACE_MS = 250;
const HOOK_RELAY_DRAIN_TIMEOUT_MS = 5_000;
const SESSION_UPDATE_HOOK_DRAIN_TIMEOUT_MS = 2_000;
const PENDING_HOOK_TERMINAL_TTL_MS = 5_000;
// A Kimi-owned turn normally ends with its own Stop/StopFailure/Interrupt hook
// or, when Kimi has more input waiting, with the next TurnStarted. This bound
// only covers lost hooks; a prompt sent after it is still caught as queued.
const DEFAULT_TASK_TURN_HOLD_SAFETY_MS = KIMI_ACP_TURN_TIMEOUT_MS;
const DEFAULT_QUEUED_PROMPT_RECEIPT_GRACE_MS = 3_000;
const QUEUED_REPLY_WIRE_READ_ATTEMPTS = 20;
const QUEUED_REPLY_WIRE_READ_INTERVAL_MS = 100;
const KIMI_VERSION_PROBE_TIMEOUT_MS = 5_000;
const MAX_ACP_ERROR_DETAILS_CHARS = 2_000;

type SyncWorkspaceInstructions = (workspacePath: string, instructions: string | null) => Promise<string>;
type StartKimiHookRelay = typeof startKimiHookRelay;
type ReadKimiBackgroundTaskOutput = typeof readKimiBackgroundTaskOutput;
type ReadKimiBackgroundTaskOwnership = typeof readKimiBackgroundTaskOwnership;
type ResolveKimiTaskOrigin = typeof resolveKimiTaskOriginFromWire;
type ReadKimiTaskReviewText = typeof readKimiTaskReviewTextFromWire;

function combineInstructions(agentInstructions: string | null, bridgeInstructions: string | null): string | null {
  const parts = [agentInstructions, bridgeInstructions]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  return parts.length > 0 ? parts.join("\n\n") : null;
}

function instructionFingerprint(instructions: string | null): string {
  return createHash("sha256").update(instructions ?? "").digest("hex");
}

export function resolveDefaultKimiMcpServers(env: NodeJS.ProcessEnv, resolveInvocation = resolveSearchMcpServerInvocation): McpServer[] {
  const routing = resolveSearchRoutingSync(env);
  if (!routing.enabled) return [];
  try {
    const invocation = resolveInvocation();
    return [{ name: "cctb_search", command: invocation.command, args: invocation.args,
      env: [...SEARCH_CREDENTIAL_KEYS, "TAROBOT_SEARCH_CREDENTIAL_FALLBACK", "HOME", "USERPROFILE", "CODEX_HOME"]
        .flatMap((name) => routing.env[name] === undefined ? [] : [{ name, value: routing.env[name]! }]),
    }];
  } catch {
    console.error("[search] Managed Search MCP entrypoint unavailable; keeping native search.");
    return [];
  }
}

function readAcpErrorDetails(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("data" in error)) {
    return undefined;
  }
  const data = error.data;
  if (typeof data !== "object" || data === null || !("details" in data) || typeof data.details !== "string") {
    return undefined;
  }
  const details = data.details.trim();
  return details ? details.slice(0, MAX_ACP_ERROR_DETAILS_CHARS) : undefined;
}

function normalizeKimiAcpError(error: unknown): Error {
  const normalized = error instanceof Error ? error : new Error(String(error));
  const details = readAcpErrorDetails(error);
  // Native ACP 2.5 returns only this bare error when its account is absent.
  // Preserve engine identity for Host/mobile guidance, without launching login
  // or executing the command/env advertised by terminal-auth automatically.
  if (normalized.message === "Authentication required" && !details) {
    return new Error("Kimi Code authentication required", { cause: normalized });
  }
  let enriched = normalized;
  if (details && !normalized.message.includes(details)) {
    enriched = new Error(`${normalized.message}: ${details}`, { cause: normalized });
    enriched.name = normalized.name;
  }

  if (/ACP stdio MCP|stdio MCP server.*runtime identity/i.test(enriched.message)
      && !enriched.message.includes("Kimi Code to >= 0.39.1")) {
    const actionable = new Error(
      `${enriched.message}\n\nUpgrade Kimi Code to >= 0.39.1 and retry; `
      + "TaroCub intentionally keeps configured MCP servers fail-closed.",
      { cause: enriched },
    );
    actionable.name = enriched.name;
    return actionable;
  }
  return enriched;
}

function isSlashCommand(text: string): boolean {
  return /^\/[A-Za-z0-9_-]+(?:(?::|\.)[A-Za-z0-9_.-]+)?(?:\s|$)/.test(text.trimStart());
}

function kimiModeForApprovalMode(mode: ApprovalMode): KimiRuntimeOptions["mode"] {
  if (mode === "full-auto") {
    return "yolo";
  }
  if (mode === "bypass") {
    return "auto";
  }
  return "default";
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function configOptionValues(option: SessionConfigOption): string[] {
  if (option.type !== "select") {
    return [];
  }
  const values: string[] = [];
  for (const item of option.options) {
    if ("value" in item) {
      values.push(item.value);
      continue;
    }
    for (const grouped of item.options) {
      values.push(grouped.value);
    }
  }
  return values;
}

function findConfigOption(
  options: SessionConfigOption[],
  category: "model" | "thought_level" | "mode",
  fallbackId: string,
): SessionConfigOption | undefined {
  return options.find((option) => option.category === category)
    ?? options.find((option) => option.id === fallbackId);
}

function isLogicalSessionId(sessionId: string): boolean {
  return isHostLogicalSessionId(sessionId);
}

function normalizeExecutableCommand(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function buildCommandInvocation(command: string, args: string[]): { command: string; args: string[]; shell?: boolean } {
  const normalizedCommand = normalizeExecutableCommand(command);
  if (process.platform === "win32") return { command: normalizedCommand, args, shell: false };
  if (/\.(cmd|bat)$/i.test(normalizedCommand)) {
    return {
      command: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", normalizedCommand, ...args],
    };
  }
  if (/\.ps1$/i.test(normalizedCommand)) {
    return {
      command: "pwsh",
      args: ["-NoProfile", "-File", normalizedCommand, ...args],
    };
  }
  return { command: normalizedCommand, args, shell: false };
}

async function probeKimiHookRelayCompatibility(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const invocation = buildCommandInvocation(command, ["--version"]);
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let output = "";
    const child = spawnEngine(invocation.command, invocation.args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: invocation.shell,
      env,
      windowsHide: true,
    });
    const finish = (supported: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      resolve(supported);
    };
    const append = (chunk: Uint8Array | string): void => {
      output = `${output}${typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")}`.slice(-4_096);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.once("error", () => finish(false));
    child.once("close", () => finish(isKimiHookRelayVersionSupported(output)));
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false);
    }, KIMI_VERSION_PROBE_TIMEOUT_MS);
    timeout.unref?.();
  });
}

function stringifyOutput(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return undefined;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseKimiTaskOutputFields(output: string | undefined): Map<string, string> {
  const fields = new Map<string, string>();
  if (!output) {
    return fields;
  }
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^([a-z_]+):\s*(.*)$/);
    if (match?.[1] && match[2] !== undefined) {
      fields.set(match[1], match[2].trim());
    }
  }
  return fields;
}

function parseKimiBackgroundTaskOutput(output: string | undefined): {
  taskId: string;
  description?: string;
  subagentId?: string;
  subagentName?: string;
} | null {
  const fields = parseKimiTaskOutputFields(output);
  const taskId = fields.get("task_id");
  if (!taskId || fields.get("automatic_notification") !== "true") {
    return null;
  }
  const description = fields.get("description") || undefined;
  const subagentId = fields.get("agent_id") || undefined;
  const subagentName = fields.get("actual_subagent_type") || undefined;
  return { taskId, description, subagentId, subagentName };
}

function parseKimiStoppedTaskOutput(toolName: string, output: string | undefined): {
  taskId: string;
  reason?: string;
} | null {
  if (toolName.replace(/[\s_-]+/g, "").toLowerCase() !== "taskstop") {
    return null;
  }
  const fields = parseKimiTaskOutputFields(output);
  const taskId = fields.get("task_id");
  const status = fields.get("status")?.toLowerCase();
  if (!taskId || !status || !["killed", "stopped", "cancelled", "canceled"].includes(status)) {
    return null;
  }
  return {
    taskId,
    ...(fields.get("reason") ? { reason: fields.get("reason") } : {}),
  };
}

type KimiWaitForTerminalTask = {
  taskId: string;
  status: string;
  description?: string;
  source: "finished" | "completed_during_wait";
};

const KIMI_WAIT_FOR_TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "killed",
  "lost",
  "timed_out",
  "cancelled",
  "canceled",
  "stopped",
]);

function parseKimiWaitForFields(block: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of block.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/);
    if (match?.[1] && match[2] !== undefined) {
      fields.set(match[1].replace(/_/g, "").toLowerCase(), match[2].trim());
    }
  }
  return fields;
}

type KimiWaitForSection = {
  name: string;
  start: number;
  contentStart: number;
};

function kimiWaitForSections(output: string, from = 0): KimiWaitForSection[] {
  const sections: KimiWaitForSection[] = [];
  const markerPattern = /^\[([a-z_]+)\]\r?$/gm;
  markerPattern.lastIndex = from;
  for (let match = markerPattern.exec(output); match; match = markerPattern.exec(output)) {
    let contentStart = match.index + match[0].length;
    if (output[contentStart] === "\n") {
      contentStart += 1;
    }
    sections.push({
      name: match[1],
      start: match.index,
      contentStart,
    });
  }
  return sections;
}

function parseKimiWaitForTaskBlock(
  block: string,
  source: KimiWaitForTerminalTask["source"],
): KimiWaitForTerminalTask | null {
  const fields = parseKimiWaitForFields(block);
  const taskId = fields.get("taskid");
  const status = (fields.get("status") ?? "").toLowerCase();
  if (!taskId || !KIMI_WAIT_FOR_TERMINAL_STATUSES.has(status)) {
    return null;
  }
  const description = fields.get("description");
  return {
    taskId,
    status,
    ...(description ? { description } : {}),
    source,
  };
}

function sliceAfterKimiWaitForOutput(
  output: string,
  outputSection: KimiWaitForSection,
  finishedFields: Map<string, string>,
): string | undefined {
  const rawPreviewBytes = finishedFields.get("outputpreviewbytes");
  if (!rawPreviewBytes || !/^\d+$/.test(rawPreviewBytes)) {
    return undefined;
  }
  const previewBytes = Number(rawPreviewBytes);
  if (!Number.isSafeInteger(previewBytes)) {
    return undefined;
  }

  let unconsumed = output.slice(outputSection.contentStart);
  if (previewBytes === 0 && unconsumed.startsWith("[no output available]")) {
    unconsumed = unconsumed.slice("[no output available]".length);
  } else {
    const bytes = Buffer.from(unconsumed, "utf8");
    if (bytes.length < previewBytes) {
      return undefined;
    }
    const preview = bytes.subarray(0, previewBytes).toString("utf8");
    if (Buffer.byteLength(preview, "utf8") !== previewBytes) {
      return undefined;
    }
    unconsumed = unconsumed.slice(preview.length);
  }
  if (unconsumed && !/^\r?\n/.test(unconsumed)) {
    return undefined;
  }
  return unconsumed.replace(/^(?:\r?\n)+/, "");
}

function parseKimiWaitForExtraTasks(output: string): KimiWaitForTerminalTask[] {
  const sections = kimiWaitForSections(output);
  const extrasIndex = sections.findIndex((section) => section.name === "completed_during_wait");
  if (extrasIndex < 0) {
    return [];
  }
  const extras = sections[extrasIndex];
  const next = sections[extrasIndex + 1];
  const block = output.slice(extras.contentStart, next?.start ?? output.length).trim();
  return block.split(/\r?\n---\r?\n/).flatMap((entry) => {
    const parsed = parseKimiWaitForTaskBlock(entry, "completed_during_wait");
    return parsed ? [parsed] : [];
  });
}

function parseKimiWaitForOutput(
  toolName: string,
  output: string | undefined,
): KimiWaitForTerminalTask[] | null {
  if (toolName.replace(/[\s_-]+/g, "").toLowerCase() !== "waitfor" || !output) {
    return null;
  }
  const sections = kimiWaitForSections(output);
  const firstSection = sections[0];
  const header = parseKimiWaitForFields(output.slice(0, firstSection?.start ?? output.length));
  if (header.get("waitstatus")?.toLowerCase() !== "completed") {
    return [];
  }
  const headerTaskId = header.get("taskid");
  if (!headerTaskId || firstSection?.name !== "finished") {
    return [];
  }

  const sectionAfterFinished = sections[1];
  const finishedEnd = sectionAfterFinished?.start ?? output.length;
  const finishedBlock = output.slice(firstSection.contentStart, finishedEnd).trim();
  const finished = parseKimiWaitForTaskBlock(finishedBlock, "finished");
  if (!finished || finished.taskId !== headerTaskId) {
    return [];
  }

  const tasks = new Map<string, KimiWaitForTerminalTask>([[finished.taskId, finished]]);
  let authenticatedTail: string | undefined;
  if (sectionAfterFinished?.name === "output") {
    authenticatedTail = sliceAfterKimiWaitForOutput(
      output,
      sectionAfterFinished,
      parseKimiWaitForFields(finishedBlock),
    );
  } else if (sectionAfterFinished) {
    authenticatedTail = output.slice(sectionAfterFinished.start);
  }
  if (authenticatedTail !== undefined) {
    for (const extra of parseKimiWaitForExtraTasks(authenticatedTail)) {
      if (!tasks.has(extra.taskId)) {
        tasks.set(extra.taskId, extra);
      }
    }
  }
  return [...tasks.values()];
}

function parseKimiTaskTurnPrompt(prompt: string | undefined): {
  taskId?: string;
  status?: string;
} {
  if (!prompt) {
    return {};
  }
  const sourceMatch = prompt.match(/\bsource_id=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/);
  const notificationMatch = prompt.match(/\bid=(?:"|')task:([^:"']+):([^"']+)(?:"|')/);
  const taskId = sourceMatch?.[1] ?? sourceMatch?.[2] ?? sourceMatch?.[3] ?? notificationMatch?.[1];
  const typeMatch = prompt.match(/\btype=(?:"|')task\.([^"']+)(?:"|')/);
  const status = typeMatch?.[1] ?? notificationMatch?.[2];
  return {
    ...(taskId ? { taskId } : {}),
    ...(status ? { status } : {}),
  };
}

/** Kimi hooks echo the exact prompt text; our turns carry a private
 * instruction prefix, so equality identifies this adapter's own input. */
function kimiPromptMatches(hookPrompt: string | undefined, sentPrompt: string): boolean {
  return hookPrompt !== undefined && hookPrompt.trim() === sentPrompt.trim();
}

function isSafeKimiPathSegment(value: string): boolean {
  return value !== "." && value !== ".." && /^[A-Za-z0-9._-]+$/.test(value);
}

async function listKimiSessionWirePaths(
  engineHomePath: string | undefined,
  sessionId: string,
): Promise<string[]> {
  if (!engineHomePath || !isSafeKimiPathSegment(sessionId)) {
    return [];
  }

  const sessionsRoot = path.join(engineHomePath, "sessions");
  let realSessionsRoot: string;
  let sessionParents: string[];
  try {
    realSessionsRoot = await realpath(sessionsRoot);
    const entries = await readdir(sessionsRoot, { withFileTypes: true });
    sessionParents = [sessionsRoot, ...entries
      .filter((entry) => entry.isDirectory() && isSafeKimiPathSegment(entry.name))
      .map((entry) => path.join(sessionsRoot, entry.name))];
  } catch {
    return [];
  }

  const sessionDirName = sessionId.startsWith("session_") ? sessionId : `session_${sessionId}`;
  const wirePaths: string[] = [];
  for (const parent of sessionParents) {
    const agentsDir = path.join(parent, sessionDirName, "agents");
    const agents = await readdir(agentsDir, { withFileTypes: true }).catch(() => null);
    if (!agents) {
      continue;
    }
    for (const agent of agents) {
      if (!agent.isDirectory() || !isSafeKimiPathSegment(agent.name)) {
        continue;
      }
      try {
        const resolved = await realpath(path.join(agentsDir, agent.name, "wire.jsonl"));
        const relative = path.relative(realSessionsRoot, resolved);
        if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
          continue;
        }
        wirePaths.push(resolved);
      } catch {
        // Kimi may rotate or replace a wire while a task-origin turn runs.
      }
    }
  }
  return wirePaths;
}

async function readKimiWireTailLines(wirePath: string): Promise<string[]> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(wirePath, "r");
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size <= 0) {
      return [];
    }
    const bytesToRead = Math.min(stats.size, MAX_KIMI_WIRE_TAIL_BYTES);
    const start = stats.size - bytesToRead;
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, start);
    let tail = buffer.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const firstNewline = tail.indexOf("\n");
      tail = firstNewline >= 0 ? tail.slice(firstNewline + 1) : "";
    }
    return tail.split("\n");
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function resolveKimiTaskOriginFromWire(
  engineHomePath: string | undefined,
  sessionId: string,
  candidateTaskIds: readonly string[],
): Promise<string | undefined> {
  if (!engineHomePath || !isSafeKimiPathSegment(sessionId)) {
    return undefined;
  }
  const candidates = new Set(candidateTaskIds.filter(isSafeKimiPathSegment));
  if (candidates.size === 0) {
    return undefined;
  }

  let latest: { taskId: string; time: number } | undefined;
  const wirePaths = await listKimiSessionWirePaths(engineHomePath, sessionId);
  for (const wirePath of wirePaths) {
    const lines = await readKimiWireTailLines(wirePath);
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]?.trim();
      if (!line) {
        continue;
      }
      const record = parseKimiWireRecord(line);
      if (!record || record.type !== "turn.prompt") {
        continue;
      }
      const origin = typeof record.origin === "object" && record.origin !== null && !Array.isArray(record.origin)
        ? record.origin as Record<string, unknown>
        : undefined;
      const taskId = typeof origin?.taskId === "string" ? origin.taskId : undefined;
      if (origin?.kind !== "task" || !taskId || !candidates.has(taskId)) {
        continue;
      }
      const time = typeof record.time === "number" && Number.isFinite(record.time) ? record.time : 0;
      if (!latest || time >= latest.time) {
        latest = { taskId, time };
      }
      break;
    }
  }
  return latest?.taskId;
}

async function readKimiTaskReviewTextFromWire(
  engineHomePath: string | undefined,
  sessionId: string,
  taskId: string,
  turnId: string,
): Promise<string | undefined> {
  if (!isSafeKimiPathSegment(taskId)) {
    return undefined;
  }
  return readKimiTurnTextFromWire(engineHomePath, sessionId, turnId, { taskId });
}

/** The final text of one ended Kimi turn. A task id restricts it to that
 * task-origin review; without one only a non-task turn of the main agent
 * matches (a queued user prompt has no ACP driver, so the wire holds its reply). */
async function readKimiTurnTextFromWire(
  engineHomePath: string | undefined,
  sessionId: string,
  turnId: string,
  options: { taskId?: string; mainAgentOnly?: boolean; earlierText?: boolean } = {},
): Promise<string | undefined> {
  if (
    !engineHomePath
    || !isSafeKimiPathSegment(sessionId)
    || !isSafeKimiPathSegment(turnId)
  ) {
    return undefined;
  }
  const taskId = options.taskId;

  let latest: { text: string; time: number } | undefined;
  const wirePaths = await listKimiSessionWirePaths(engineHomePath, sessionId);
  for (const wirePath of wirePaths) {
    const lines = await readKimiWireTailLines(wirePath);
    let pendingOriginTaskId: string | undefined;
    let originCompatible = true;
    let sawTargetTurn = false;
    let completed = false;
    let latestTime = 0;
    let textParts: string[] = [];
    // What the turn last wrote before a tool step. A turn can end right after
    // a tool step (more input was steered in), leaving no text of its own.
    let earlierText = "";
    const startNextStep = () => {
      const written = textParts.join("").trim();
      if (written) earlierText = written;
      textParts = [];
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      const record = parseKimiWireRecord(line);
      if (!record || options.mainAgentOnly && typeof record.agentId === "string" && record.agentId !== "main") {
        continue;
      }
      if (record.type === "turn.prompt") {
        const origin = typeof record.origin === "object" && record.origin !== null && !Array.isArray(record.origin)
          ? record.origin as Record<string, unknown>
          : undefined;
        pendingOriginTaskId = origin?.kind === "task" && typeof origin.taskId === "string"
          ? origin.taskId
          : undefined;
        continue;
      }
      if (record.type === "turn.ended") {
        if (String(record.turnId ?? "") === turnId && originCompatible) {
          sawTargetTurn = true;
          completed = true;
          latestTime = typeof record.time === "number" && Number.isFinite(record.time)
            ? record.time
            : latestTime;
        }
        continue;
      }
      if (record.type !== "context.append_loop_event") {
        continue;
      }
      const event = typeof record.event === "object" && record.event !== null && !Array.isArray(record.event)
        ? record.event as Record<string, unknown>
        : undefined;
      if (!event || String(event.turnId ?? "") !== turnId) {
        continue;
      }
      if (!sawTargetTurn) {
        originCompatible = pendingOriginTaskId === undefined || pendingOriginTaskId === taskId;
      }
      sawTargetTurn = true;
      if (!originCompatible) {
        continue;
      }
      latestTime = typeof record.time === "number" && Number.isFinite(record.time)
        ? record.time
        : latestTime;

      if (event.type === "tool.call") {
        startNextStep();
        completed = false;
        continue;
      }
      if (event.type === "content.part") {
        const part = typeof event.part === "object" && event.part !== null && !Array.isArray(event.part)
          ? event.part as Record<string, unknown>
          : undefined;
        if (part?.type === "text" && typeof part.text === "string") {
          textParts.push(part.text);
        }
        continue;
      }
      if (event.type === "step.end") {
        completed = event.finishReason === "end_turn";
        if (!completed) {
          startNextStep();
        }
      }
    }

    const text = textParts.join("").trim() || (options.earlierText ? earlierText : "");
    // An empty completed turn is still a useful lifecycle signal. Callers can
    // fall back to the captured task result while using `undefined` to mean the
    // wire has not proved that this review ended yet.
    if (sawTargetTurn && completed && !text.includes("\0") && (!latest || latestTime >= latest.time)) {
      latest = { text, time: latestTime };
    }
  }
  return latest?.text;
}

/** The turn Kimi started for a queued prompt, from the `turn.prompt` record that names the prompt id. */
async function readKimiTurnIdForPromptFromWire(
  engineHomePath: string | undefined,
  sessionId: string,
  promptId: string,
): Promise<string | undefined> {
  if (!engineHomePath || !isSafeKimiPathSegment(sessionId) || !promptId) {
    return undefined;
  }
  for (const wirePath of await listKimiSessionWirePaths(engineHomePath, sessionId)) {
    const lines = await readKimiWireTailLines(wirePath);
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]?.trim();
      if (!line || !line.includes("turn.prompt")) {
        continue;
      }
      const record = parseKimiWireRecord(line);
      if (
        record?.type === "turn.prompt"
        && record.promptId === promptId
        && (typeof record.agentId !== "string" || record.agentId === "main")
        && (typeof record.turnId === "string" || typeof record.turnId === "number")
        && isSafeKimiPathSegment(String(record.turnId))
      ) {
        return String(record.turnId);
      }
    }
  }
  return undefined;
}

/** Kimi records every turn's end in its wire, including prompt_only turns and
 * turns that end while more input is queued, neither of which runs a Stop hook. */
async function readKimiTurnEndFromWire(
  engineHomePath: string | undefined,
  sessionId: string,
  turnId: string,
): Promise<{ reason?: string } | undefined> {
  if (!engineHomePath || !isSafeKimiPathSegment(sessionId) || !isSafeKimiPathSegment(turnId)) {
    return undefined;
  }
  for (const wirePath of await listKimiSessionWirePaths(engineHomePath, sessionId)) {
    const lines = await readKimiWireTailLines(wirePath);
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]?.trim();
      if (!line || !line.includes("turn.ended")) {
        continue;
      }
      const record = parseKimiWireRecord(line);
      if (
        record?.type === "turn.ended"
        && String(record.turnId ?? "") === turnId
        && (typeof record.agentId !== "string" || record.agentId === "main")
      ) {
        return typeof record.reason === "string" ? { reason: record.reason } : {};
      }
    }
  }
  return undefined;
}

async function resolveKimiBackgroundTaskOutputPath(
  engineHomePath: string,
  sessionId: string,
  taskId: string,
): Promise<string | undefined> {
  if (!isSafeKimiPathSegment(sessionId) || !isSafeKimiPathSegment(taskId)) {
    return undefined;
  }
  const sessionsRoot = path.join(engineHomePath, "sessions");
  let realSessionsRoot: string;
  let sessionParents: string[];
  try {
    realSessionsRoot = await realpath(sessionsRoot);
    const entries = await readdir(sessionsRoot, { withFileTypes: true });
    sessionParents = [sessionsRoot, ...entries
      .filter((entry) => entry.isDirectory() && isSafeKimiPathSegment(entry.name))
      .map((entry) => path.join(sessionsRoot, entry.name))];
  } catch {
    return undefined;
  }

  const sessionDirName = sessionId.startsWith("session_") ? sessionId : `session_${sessionId}`;
  for (const parent of sessionParents) {
    const agentsDir = path.join(parent, sessionDirName, "agents");
    const agents = await readdir(agentsDir, { withFileTypes: true }).catch(() => null);
    if (!agents) {
      continue;
    }
    for (const agent of agents) {
      if (!agent.isDirectory() || !isSafeKimiPathSegment(agent.name)) {
        continue;
      }
      const candidate = path.join(agentsDir, agent.name, "tasks", taskId, "output.log");
      try {
        const resolved = await realpath(candidate);
        const relative = path.relative(realSessionsRoot, resolved);
        if (relative && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) {
          return resolved;
        }
      } catch {
        // The task may belong to a different agent directory.
      }
    }
  }
  return undefined;
}

type KimiBackgroundTaskOwnership = {
  ownerAgentId?: string;
  subagentId?: string;
};

async function readKimiBackgroundTaskOwnership(
  engineHomePath: string | undefined,
  sessionId: string | undefined,
  taskId: string,
): Promise<KimiBackgroundTaskOwnership | undefined> {
  if (
    !engineHomePath
    || !sessionId
    || !isSafeKimiPathSegment(sessionId)
    || !isSafeKimiPathSegment(taskId)
  ) {
    return undefined;
  }

  const sessionsRoot = path.join(engineHomePath, "sessions");
  let realSessionsRoot: string;
  let sessionParents: string[];
  try {
    realSessionsRoot = await realpath(sessionsRoot);
    const entries = await readdir(sessionsRoot, { withFileTypes: true });
    sessionParents = [sessionsRoot, ...entries
      .filter((entry) => entry.isDirectory() && isSafeKimiPathSegment(entry.name))
      .map((entry) => path.join(sessionsRoot, entry.name))];
  } catch {
    return undefined;
  }

  const sessionDirName = sessionId.startsWith("session_") ? sessionId : `session_${sessionId}`;
  for (const parent of sessionParents) {
    const agentsDir = path.join(parent, sessionDirName, "agents");
    const agents = await readdir(agentsDir, { withFileTypes: true }).catch(() => null);
    if (!agents) {
      continue;
    }
    for (const agent of agents) {
      if (!agent.isDirectory() || !isSafeKimiPathSegment(agent.name)) {
        continue;
      }
      const tasksDir = path.join(agentsDir, agent.name, "tasks");
      const metadataPath = path.join(tasksDir, `${taskId}.json`);
      const taskDir = path.join(tasksDir, taskId);
      let resolvedTaskPath: string | undefined;
      for (const candidate of [metadataPath, taskDir]) {
        try {
          const resolved = await realpath(candidate);
          const relative = path.relative(realSessionsRoot, resolved);
          if (relative && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) {
            resolvedTaskPath = resolved;
            break;
          }
        } catch {
          // The task may belong to a different agent directory.
        }
      }
      if (!resolvedTaskPath) {
        continue;
      }

      let subagentId: string | undefined;
      try {
        const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as unknown;
        if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
          const agentId = (metadata as { agentId?: unknown }).agentId;
          if (typeof agentId === "string" && isSafeKimiPathSegment(agentId)) {
            subagentId = agentId;
          }
        }
      } catch {
        // The task directory alone still proves which Kimi agent owns it.
      }
      return {
        ownerAgentId: agent.name,
        ...(subagentId ? { subagentId } : {}),
      };
    }
  }
  return undefined;
}

async function readKimiBackgroundTaskOutput(
  engineHomePath: string | undefined,
  sessionId: string | undefined,
  taskId: string,
): Promise<string | undefined> {
  if (!engineHomePath || !sessionId) {
    return undefined;
  }
  const outputPath = await resolveKimiBackgroundTaskOutputPath(engineHomePath, sessionId, taskId);
  if (!outputPath) {
    return undefined;
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(outputPath, "r");
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size <= 0) {
      return undefined;
    }
    const bytesToRead = Math.min(stats.size, MAX_BACKGROUND_TASK_OUTPUT_BYTES);
    const start = Math.max(0, stats.size - bytesToRead);
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, start);
    let text = buffer.subarray(0, bytesRead).toString("utf8").replace(/^\uFFFD/, "").trim();
    if (!text || text.includes("\0")) {
      return undefined;
    }
    if (start > 0) {
      text = `[Earlier output omitted; showing the last ${MAX_BACKGROUND_TASK_OUTPUT_BYTES} bytes.]\n${text}`;
    }
    return text;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** What a notice shows of a command's output: the end, where a failing build or test run says why. */
const BACKGROUND_TASK_NOTICE_OUTPUT_CHARS = 4_000;
/** A task started by a background review inherits that review's route, even during another foreground turn. */
function kimiTaskStartTurn(pending: PendingKimiTurn | null, continuation: KimiBackgroundContinuation | undefined): number | undefined {
  if (continuation) return continuation.startedInTurnId;
  return pending?.onEngineEvent && !pending.awaitingQueuedTurn ? pending.turnId : undefined;
}

/** Like Claude, Codex and Antigravity: a result whose starting turn is known is "bound" to that request,
 * otherwise "unattributed". Either way the App shows it as the folded background-task report instead of
 * the whole output as a plain message. */
function kimiNotificationOrigin(startedInTurnId: number | undefined): "bound" | "unattributed" {
  return startedInTurnId !== undefined ? "bound" : "unattributed";
}

function kimiOutputTail(output: string | undefined): string {
  const text = output?.trim() ?? "";
  if (text.length <= BACKGROUND_TASK_NOTICE_OUTPUT_CHARS) return text;
  const tail = text.slice(-BACKGROUND_TASK_NOTICE_OUTPUT_CHARS), line = tail.indexOf("\n");
  return `…\n${(line >= 0 && line < 400 ? tail.slice(line + 1) : tail).trimStart()}`;
}

function taskStatusFromNotificationType(notificationType: string): string {
  const status = notificationType.startsWith("task.")
    ? notificationType.slice("task.".length)
    : notificationType;
  return status.trim() || "completed";
}

function terminalEvidence(terminal: KimiAcpTerminal | undefined): Pick<Extract<EngineStreamEvent, { type: "tool_result" }>, "output" | "exitCode" | "truncated"> {
  return terminal ? { output: terminal.outputChunks.map(chunk => chunk.text).join(""), ...(typeof terminal.exitStatus?.exitCode === "number" ? { exitCode: terminal.exitStatus.exitCode } : {}), ...(terminal.truncated ? { truncated: true } : {}) } : {};
}
function kimiToolEvidence(content: ToolCallContent[] | undefined, terminals: Map<string, KimiAcpTerminal>, linkedTerminals: Set<string> | undefined): Pick<Extract<EngineStreamEvent, { type: "tool_result" }>, "changes" | "exitCode" | "output" | "truncated"> {
  const changes = content?.flatMap(item => item.type === "diff" ? [{ path: item.path, diff: item.oldText === null ? wholeFilePatch(item.newText, "add") : (item.oldText ?? "").split("\n").map(line => `-${line}`).concat(item.newText.split("\n").map(line => `+${line}`)).join("\n") }] : []);
  const ids = [...(linkedTerminals ?? [])];
  return { ...(changes?.length ? { changes } : {}), ...(ids.length === 1 ? terminalEvidence(terminals.get(ids[0])) : {}) };
}

function toolContentText(content: ToolCallContent[] | null | undefined): string | undefined {
  if (!content) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of content) {
    if (item.type !== "content") {
      continue;
    }
    const block = item.content;
    if (block.type === "text" && block.text) {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * The content text that is what the call printed. Kimi (seen in 2.7.2) first writes a call's arguments as growing
 * content text, then repeats them together with `rawInput`; the output, if any, comes after. Until the input is
 * known the text is returned as it is, because an agent that never sends `rawInput` reports output this way.
 */
function kimiToolOutputText(state: KimiToolState): string | undefined {
  const text = state.latestContentText;
  if (text === undefined || state.rawInput === undefined) return text;
  return text === state.argumentText || isDeepStrictEqual(maybeParseJson(text), state.rawInput) ? undefined : text;
}

function maybeParseJson(value: string | undefined): unknown {
  if (!value) {
    return undefined;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function normalizeKimiQuestionInput(request: RequestPermissionRequest, toolInput: unknown): unknown {
  const firstQuestion = (() => {
    if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
      return undefined;
    }
    const questions = (toolInput as { questions?: unknown }).questions;
    const first = Array.isArray(questions) ? questions[0] : undefined;
    return first && typeof first === "object" && !Array.isArray(first)
      ? first as { question?: unknown; header?: unknown; options?: unknown }
      : undefined;
  })();
  const question = typeof firstQuestion?.question === "string" && firstQuestion.question.trim()
    ? firstQuestion.question.trim()
    : toolContentText(request.toolCall.content)?.trim() || "Choose an option.";
  const header = typeof firstQuestion?.header === "string" && firstQuestion.header.trim()
    ? firstQuestion.header.trim()
    : "Choice";
  const descriptions = new Map<string, string>();
  if (Array.isArray(firstQuestion?.options)) {
    for (const option of firstQuestion.options) {
      if (!option || typeof option !== "object" || Array.isArray(option)) {
        continue;
      }
      const label = (option as { label?: unknown }).label;
      const description = (option as { description?: unknown }).description;
      if (typeof label === "string" && typeof description === "string" && description.trim()) {
        descriptions.set(label.trim().toLocaleLowerCase(), description.trim());
      }
    }
  }
  const seen = new Set<string>();
  const options = request.options.flatMap((option) => {
    if (option.kind !== "allow_once" && option.kind !== "allow_always") {
      return [];
    }
    const label = option.name.trim();
    const key = label.toLocaleLowerCase();
    if (!label || key === "skip" || seen.has(key)) {
      return [];
    }
    seen.add(key);
    const description = descriptions.get(key);
    return [{ label, ...(description ? { description } : {}) }];
  });
  return {
    questions: [{
      question,
      header,
      multi_select: false,
      options,
    }],
  };
}

function elicitationOptions(schema: ElicitationPropertySchema): KimiElicitationOption[] | undefined {
  const rawOptions = (() => {
    if (schema.type === "string") {
      if (Array.isArray(schema.oneOf)) {
        return schema.oneOf.map((option) => ({
          label: option.title.trim() || option.const,
          value: option.const,
          ...(option.description?.trim() ? { description: option.description.trim() } : {}),
        }));
      }
      if (Array.isArray(schema.enum)) {
        return schema.enum.map((value) => ({ label: value, value }));
      }
      return undefined;
    }
    if (schema.type !== "array" || !schema.items || typeof schema.items !== "object") {
      return undefined;
    }
    if ("anyOf" in schema.items && Array.isArray(schema.items.anyOf)) {
      return schema.items.anyOf.map((option) => ({
        label: option.title.trim() || option.const,
        value: option.const,
        ...(option.description?.trim() ? { description: option.description.trim() } : {}),
      }));
    }
    if ("enum" in schema.items && Array.isArray(schema.items.enum)) {
      return schema.items.enum.map((value) => ({ label: value, value }));
    }
    return undefined;
  })();
  if (!rawOptions || rawOptions.length === 0 || rawOptions.some((option) => !option.label || !option.value)) {
    return undefined;
  }

  const labelCounts = new Map<string, number>();
  for (const option of rawOptions) {
    const key = option.label.toLocaleLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  return rawOptions.map((option) => (
    (labelCounts.get(option.label.toLocaleLowerCase()) ?? 0) > 1
      ? { ...option, label: `${option.label} (${option.value})` }
      : option
  ));
}

function normalizeKimiElicitationForm(
  request: CreateElicitationRequest,
  rawToolInput: unknown,
): KimiElicitationForm | undefined {
  if (!CreateElicitationRequestGuard.isForm(request) || !("sessionId" in request)) {
    return undefined;
  }
  const properties = request.requestedSchema.properties;
  const entries = properties ? Object.entries(properties) : [];
  if (entries.length === 0) {
    return undefined;
  }
  const required = new Set(request.requestedSchema.required ?? []);
  const answerKeys = new Set<string>();
  const rawQuestions = (() => {
    if (!rawToolInput || typeof rawToolInput !== "object" || Array.isArray(rawToolInput)) {
      return [];
    }
    const value = (rawToolInput as { questions?: unknown }).questions;
    return Array.isArray(value) ? value : [];
  })();
  const requestMessage = request.message.trim();
  const messageLines = requestMessage.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const questions: Array<{
    question: string;
    header: string;
    multi_select: boolean;
    required: boolean;
    options: Array<{ label: string; description?: string }>;
  }> = [];
  const fields: KimiElicitationField[] = [];

  for (const [index, [key, schema]] of entries.entries()) {
    const options = elicitationOptions(schema);
    if (!options) {
      return undefined;
    }
    const rawQuestion = rawQuestions[index];
    const rawQuestionRecord = rawQuestion && typeof rawQuestion === "object" && !Array.isArray(rawQuestion)
      ? rawQuestion as { question?: unknown; header?: unknown }
      : undefined;
    const rawQuestionText = typeof rawQuestionRecord?.question === "string"
      ? rawQuestionRecord.question.trim()
      : "";
    const rawHeader = typeof rawQuestionRecord?.header === "string"
      ? rawQuestionRecord.header.trim()
      : "";
    const schemaTitle = typeof schema.title === "string" ? schema.title.trim() : "";
    const schemaDescription = typeof schema.description === "string" ? schema.description.trim() : "";
    const header = rawHeader
      || schemaTitle
      || request.requestedSchema.title?.trim()
      || `Question ${index + 1}`;
    const baseQuestion = rawQuestionText
      || schemaDescription
      || (messageLines.length === entries.length ? messageLines[index] : "")
      || (requestMessage ? (entries.length === 1 ? requestMessage : `${requestMessage} (${header})`) : "")
      || header;
    let answerKey = baseQuestion;
    if (answerKeys.has(answerKey)) {
      answerKey = `${baseQuestion} (${index + 1})`;
    }
    answerKeys.add(answerKey);
    const multiSelect = schema.type === "array";
    questions.push({
      question: answerKey,
      header,
      multi_select: multiSelect,
      required: required.has(key),
      ...(multiSelect && typeof schema.minItems === "number" ? { min_selections: schema.minItems } : {}),
      ...(multiSelect && typeof schema.maxItems === "number" ? { max_selections: schema.maxItems } : {}),
      options: options.map((option) => ({
        label: option.label,
        ...(option.description ? { description: option.description } : {}),
      })),
    });
    fields.push({
      key,
      answerKey,
      multiSelect,
      required: required.has(key),
      ...(multiSelect && typeof schema.minItems === "number" ? { minItems: schema.minItems } : {}),
      ...(multiSelect && typeof schema.maxItems === "number" ? { maxItems: schema.maxItems } : {}),
      options,
    });
  }

  return {
    toolInput: {
      ...(isBackgroundQuestionInput("AskUserQuestion", rawToolInput) ? { background: true } : {}),
      questions,
    },
    fields,
  };
}

function approvalAnswers(updatedInput: unknown): Record<string, unknown> | undefined {
  if (!updatedInput || typeof updatedInput !== "object" || Array.isArray(updatedInput)) {
    return undefined;
  }
  const answers = (updatedInput as { answers?: unknown }).answers;
  return answers && typeof answers === "object" && !Array.isArray(answers)
    ? answers as Record<string, unknown>
    : undefined;
}

function optionForElicitationLabel(
  options: KimiElicitationOption[],
  label: string,
): KimiElicitationOption | undefined {
  const normalized = label.trim().toLocaleLowerCase();
  return options.find((option) => option.label.toLocaleLowerCase() === normalized);
}

function parseJoinedElicitationOptions(
  answer: string,
  options: KimiElicitationOption[],
): KimiElicitationOption[] | undefined {
  const text = answer.trim();
  if (!text) {
    return [];
  }
  const memo = new Map<string, KimiElicitationOption[] | undefined>();
  const visit = (offset: number): KimiElicitationOption[] | undefined => {
    if (offset === text.length) {
      return [];
    }
    const memoKey = String(offset);
    if (memo.has(memoKey)) {
      return memo.get(memoKey);
    }
    for (let index = 0; index < options.length; index += 1) {
      const option = options[index]!;
      const candidate = text.slice(offset, offset + option.label.length);
      if (candidate.toLocaleLowerCase() !== option.label.toLocaleLowerCase()) {
        continue;
      }
      const end = offset + option.label.length;
      if (end === text.length) {
        const result = [option];
        memo.set(memoKey, result);
        return result;
      }
      if (text.slice(end, end + 2) !== ", ") {
        continue;
      }
      const tail = visit(end + 2);
      if (tail) {
        const result = [option, ...tail];
        memo.set(memoKey, result);
        return result;
      }
    }
    memo.set(memoKey, undefined);
    return undefined;
  };
  return visit(0);
}

function renderElicitationResponse(
  form: KimiElicitationForm,
  decision: EngineApprovalDecision,
  aborted = false,
): CreateElicitationResponse {
  if (aborted) {
    return { action: "cancel" };
  }
  if (decision.behavior !== "allow") {
    return { action: "decline" };
  }
  const answers = approvalAnswers(decision.updatedInput);
  if (!answers) {
    return { action: "decline" };
  }
  const content: Record<string, ElicitationContentValue> = {};
  for (const field of form.fields) {
    const rawAnswer = answers[field.answerKey] ?? answers[field.key];
    if (rawAnswer === undefined || rawAnswer === null || rawAnswer === "") {
      if (field.required) {
        return { action: "decline" };
      }
      continue;
    }
    if (!field.multiSelect) {
      if (typeof rawAnswer !== "string") {
        return { action: "decline" };
      }
      const selected = optionForElicitationLabel(field.options, rawAnswer);
      if (!selected) {
        return { action: "decline" };
      }
      content[field.key] = selected.value;
      continue;
    }
    let selected: KimiElicitationOption[] | undefined;
    if (Array.isArray(rawAnswer)) {
      const mapped = rawAnswer.map((entry) => (
        typeof entry === "string" ? optionForElicitationLabel(field.options, entry) : undefined
      ));
      selected = mapped.every((option): option is KimiElicitationOption => option !== undefined)
        ? mapped
        : undefined;
    } else if (typeof rawAnswer === "string") {
      selected = parseJoinedElicitationOptions(rawAnswer, field.options);
    }
    if (!selected) {
      return { action: "decline" };
    }
    if (new Set(selected.map((option) => option.value)).size !== selected.length) {
      return { action: "decline" };
    }
    if ((field.required || (field.minItems ?? 0) > 0) && selected.length === 0) {
      return { action: "decline" };
    }
    if (field.minItems !== undefined && selected.length < field.minItems) {
      return { action: "decline" };
    }
    if (field.maxItems !== undefined && selected.length > field.maxItems) {
      return { action: "decline" };
    }
    content[field.key] = selected.map((option) => option.value);
  }
  return { action: "accept", content };
}

function requestToolName(request: RequestPermissionRequest, state?: KimiToolState): string {
  return state?.toolName || request.toolCall.title || "Unknown tool";
}

function optionForKind(request: RequestPermissionRequest, kind: string) {
  return request.options.find((option) => option.kind === kind);
}

function firstAnswer(updatedInput: unknown): string | undefined {
  if (!updatedInput || typeof updatedInput !== "object" || Array.isArray(updatedInput)) {
    return undefined;
  }
  const answers = (updatedInput as { answers?: unknown }).answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return undefined;
  }
  for (const value of Object.values(answers as Record<string, unknown>)) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function isBackgroundQuestionInput(toolName: string, input: unknown): boolean {
  return toolName === "AskUserQuestion"
    && typeof input === "object"
    && input !== null
    && !Array.isArray(input)
    && (input as { background?: unknown }).background === true;
}

function firstQuestionText(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return undefined;
  }
  const questions = (input as { questions?: unknown }).questions;
  const first = Array.isArray(questions) ? questions[0] : undefined;
  if (typeof first !== "object" || first === null || Array.isArray(first)) {
    return undefined;
  }
  const question = (first as { question?: unknown }).question;
  return typeof question === "string" && question.trim() ? question.trim() : undefined;
}

function renderPermissionResponse(
  request: RequestPermissionRequest,
  toolName: string,
  decision: EngineApprovalDecision,
): RequestPermissionResponse {
  if (decision.behavior === "allow") {
    if (toolName === "AskUserQuestion") {
      const answer = firstAnswer(decision.updatedInput);
      const selected = answer
        ? request.options.find((option) => option.name.trim().toLocaleLowerCase() === answer.toLocaleLowerCase())
        : undefined;
      if (selected) {
        return { outcome: { outcome: "selected", optionId: selected.optionId } };
      }
    } else {
      const selected = decision.scope === "session"
        ? optionForKind(request, "allow_always") ?? optionForKind(request, "allow_once")
        : optionForKind(request, "allow_once");
      if (selected) {
        return { outcome: { outcome: "selected", optionId: selected.optionId } };
      }
    }
  }

  const rejected = optionForKind(request, "reject_once")
    ?? optionForKind(request, "reject_always")
    ?? request.options.find((option) => option.name.toLocaleLowerCase() === "skip");
  return rejected
    ? { outcome: { outcome: "selected", optionId: rejected.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

function kimiApprovalScopes(request: RequestPermissionRequest): EngineApprovalRequest["approvalScopes"] {
  return {
    ...(optionForKind(request, "allow_once") ? { once: "once" as const } : {}),
    ...(optionForKind(request, "allow_always") ? { session: "always" as const } : {}),
  };
}

function usageFromPromptResult(result: PromptResponse): AdapterUsage | undefined {
  if (!result.usage) {
    return undefined;
  }
  return {
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    ...(typeof result.usage.cachedReadTokens === "number"
      ? { cachedTokens: result.usage.cachedReadTokens }
      : {}),
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function createBoundedAcpStream(
  stdout: KimiReadable,
  stdin: KimiWritable,
  onActivity: () => void,
): Stream {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let settled = false;

  const readable = new ReadableStream<unknown>({
    start(controller) {
      const fail = (error: Error) => {
        if (!settled) {
          settled = true;
          controller.error(error);
        }
      };
      const enqueueLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        if (Buffer.byteLength(trimmed, "utf8") > MAX_ACP_LINE_BYTES) {
          fail(new Error("Kimi ACP structured output exceeded maximum buffer size"));
          return;
        }
        try {
          controller.enqueue(JSON.parse(trimmed) as unknown);
        } catch {
          const preview = trimmed.slice(0, MAX_ERROR_LINE_PREVIEW_CHARS);
          fail(new Error(`Kimi ACP emitted invalid JSON: ${preview}`));
        }
      };

      stdout.on("data", (chunk) => {
        if (settled) {
          return;
        }
        onActivity();
        const bytes = typeof chunk === "string"
          ? encoder.encode(chunk)
          : chunk instanceof Uint8Array
            ? chunk
            : encoder.encode(chunk.toString());
        buffer += decoder.decode(bytes, { stream: true });
        if (Buffer.byteLength(buffer, "utf8") > MAX_ACP_LINE_BYTES) {
          fail(new Error("Kimi ACP structured output exceeded maximum buffer size"));
          return;
        }
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          enqueueLine(line);
          if (settled) {
            return;
          }
        }
      });
      stdout.on("error", fail);
      stdout.on("end", () => {
        if (settled) {
          return;
        }
        const tail = buffer + decoder.decode();
        buffer = "";
        enqueueLine(tail);
        if (!settled) {
          settled = true;
          try { controller.close(); } catch { /* the reader already cancelled */ }
        }
      });
    },
    // Same guard as the Antigravity ACP stream: after the protocol reader cancels,
    // these listeners must neither queue nor close, or the throw ends the Bot process.
    cancel() { settled = true; },
  });

  const writable = new WritableStream<unknown>({
    write(message) {
      onActivity();
      return new Promise<void>((resolve, reject) => {
        stdin.write(`${JSON.stringify(message)}\n`, (error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
    close() {
      stdin.end?.();
    },
    abort(reason) {
      stdin.destroy?.(reason instanceof Error ? reason : new Error(String(reason)));
    },
  });

  return { readable, writable } as Stream;
}

export class KimiAcpAdapter implements CodexAdapter {
  readonly bridgeInstructionMode = "generic-file-blocks" as const;
  readonly supportsTurnScopedEnv = false;

  private readonly childEnv: NodeJS.ProcessEnv;
  private readonly spawnKimi: SpawnKimi;
  private readonly workspacePath: string;
  private readonly instructionsPath: string | undefined;
  private readonly configPath: string | undefined;
  private readonly engineHomePath: string | undefined;
  private readonly turnTimeoutMs: number | null;
  private readonly inactivityTimeoutMs: number | null;
  private readonly initializeTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly idleWorkerTtlMs: number;
  private readonly backgroundTaskMaxAgeMs: number;
  private readonly backgroundContinuationGraceMs: number;
  private readonly hookTerminalGraceMs: number;
  private readonly taskTurnHoldSafetyMs: number;
  private readonly queuedPromptReceiptGraceMs: number;
  private readonly killProcessTreeFn: (pid: number | undefined) => void;
  private readonly mcpServers: McpServer[];
  private readonly syncWorkspaceInstructionsFn: SyncWorkspaceInstructions;
  private readonly hookRelayEnabled: boolean;
  private readonly hookRelayVersionProbeRequired: boolean;
  private readonly startHookRelayFn: StartKimiHookRelay;
  private readonly readBackgroundTaskOutputFn: ReadKimiBackgroundTaskOutput;
  private readonly readBackgroundTaskOwnershipFn: ReadKimiBackgroundTaskOwnership;
  private readonly resolveTaskOriginFn: ResolveKimiTaskOrigin;
  private readonly readTaskReviewTextFn: ReadKimiTaskReviewText;
  private readonly workers = new Map<string, KimiWorker>();
  private readonly pendingWorkers = new Map<string, Promise<KimiWorker>>();
  private readonly idleSweepTimer: ReturnType<typeof setInterval> | undefined;
  private hookRelayPromise: Promise<KimiHookRelayRuntime | null> | undefined;
  private hookRelayRuntime: KimiHookRelayRuntime | undefined;
  private hookRelayCompatibilityPromise: Promise<boolean> | undefined;
  private destroyPromise: Promise<void> | undefined;
  private nextTurnId = 1;
  private destroyed = false;
  // Dispose callbacks of open side forks; destroy() deletes them too.
  private readonly sideSessions = new Set<() => Promise<void>>();
  private readonly historySessions = new Set<string>();
  private readonly historyReadDrains = new Map<string, Promise<void>>();
  private readonly historyLifetime = new AbortController();
  private readonly historyWorkers = new Set<KimiWorker>();
  private readonly historyReaders = new Map<ClientConnection, KimiHistoryReplay>();
  private readonly historyControls = new Map<() => void, Promise<void>>();
  private readonly quotaCache: AdapterQuotaCache;
  private readonly quotaFetchFn?: typeof fetch;

  constructor(
    private readonly kimiExecutable: string,
    options?: {
      childEnv?: NodeJS.ProcessEnv;
      spawnFn?: SpawnKimi;
      workspacePath?: string;
      instructionsPath?: string;
      configPath?: string;
      engineHomePath?: string;
      turnTimeoutMs?: number | null;
      inactivityTimeoutMs?: number | null;
      initializeTimeoutMs?: number;
      cancelGraceMs?: number;
      idleWorkerTtlMs?: number;
      idleSweepIntervalMs?: number;
      backgroundTaskMaxAgeMs?: number;
      backgroundContinuationGraceMs?: number;
      hookTerminalGraceMs?: number;
      taskTurnHoldSafetyMs?: number;
      queuedPromptReceiptGraceMs?: number;
      killProcessTreeFn?: (pid: number | undefined) => void;
      mcpServers?: McpServer[];
      syncWorkspaceInstructionsFn?: SyncWorkspaceInstructions;
      hookRelayEnabled?: boolean;
      startHookRelayFn?: StartKimiHookRelay;
      readBackgroundTaskOutputFn?: ReadKimiBackgroundTaskOutput;
      readBackgroundTaskOwnershipFn?: ReadKimiBackgroundTaskOwnership;
      resolveTaskOriginFn?: ResolveKimiTaskOrigin;
      readTaskReviewTextFn?: ReadKimiTaskReviewText;
      quotaFetchFn?: typeof fetch;
    },
  ) {
    this.childEnv = options?.childEnv ?? (() => {
      const env = { ...process.env };
      delete env.TELEGRAM_BOT_TOKEN;
      if (options?.engineHomePath) {
        env.KIMI_CODE_HOME = options.engineHomePath;
      }
      return env;
    })();
    this.spawnKimi = options?.spawnFn ?? (spawnEngine as unknown as SpawnKimi);
    this.workspacePath = path.resolve(options?.workspacePath ?? process.cwd());
    this.instructionsPath = options?.instructionsPath;
    this.configPath = options?.configPath;
    const homeDir = this.childEnv.HOME ?? this.childEnv.USERPROFILE;
    this.engineHomePath = options?.engineHomePath
      ?? this.childEnv.KIMI_CODE_HOME
      ?? (homeDir ? path.join(homeDir, ".kimi-code") : undefined);
    this.turnTimeoutMs = options?.turnTimeoutMs === undefined ? KIMI_ACP_TURN_TIMEOUT_MS : options.turnTimeoutMs;
    this.inactivityTimeoutMs = options?.inactivityTimeoutMs === undefined
      ? KIMI_ACP_INACTIVITY_TIMEOUT_MS
      : options.inactivityTimeoutMs;
    this.initializeTimeoutMs = options?.initializeTimeoutMs ?? KIMI_ACP_INITIALIZE_TIMEOUT_MS;
    this.cancelGraceMs = options?.cancelGraceMs ?? KIMI_ACP_CANCEL_GRACE_MS;
    this.idleWorkerTtlMs = options?.idleWorkerTtlMs ?? DEFAULT_IDLE_WORKER_TTL_MS;
    this.backgroundTaskMaxAgeMs = options?.backgroundTaskMaxAgeMs ?? DEFAULT_BACKGROUND_TASK_MAX_AGE_MS;
    this.backgroundContinuationGraceMs = options?.backgroundContinuationGraceMs
      ?? DEFAULT_BACKGROUND_CONTINUATION_GRACE_MS;
    this.hookTerminalGraceMs = options?.hookTerminalGraceMs ?? DEFAULT_HOOK_TERMINAL_GRACE_MS;
    this.taskTurnHoldSafetyMs = options?.taskTurnHoldSafetyMs ?? DEFAULT_TASK_TURN_HOLD_SAFETY_MS;
    this.queuedPromptReceiptGraceMs = options?.queuedPromptReceiptGraceMs ?? DEFAULT_QUEUED_PROMPT_RECEIPT_GRACE_MS;
    this.killProcessTreeFn = options?.killProcessTreeFn ?? killProcessTree;
    this.mcpServers = options?.mcpServers ?? resolveDefaultKimiMcpServers(this.childEnv);
    this.syncWorkspaceInstructionsFn = options?.syncWorkspaceInstructionsFn ?? syncKimiWorkspaceInstructions;
    this.quotaCache = new AdapterQuotaCache("kimi", kimiExecutable, this.childEnv, this.workspacePath, this.configPath);
    this.quotaFetchFn = options?.quotaFetchFn;
    // Unit/fake spawners stay hermetic unless a test explicitly opts in. Real
    // service adapters enable the Kimi 0.32+ hook relay by default.
    this.hookRelayEnabled = options?.hookRelayEnabled ?? options?.spawnFn === undefined;
    this.hookRelayVersionProbeRequired = options?.hookRelayEnabled === undefined;
    this.startHookRelayFn = options?.startHookRelayFn ?? startKimiHookRelay;
    this.readBackgroundTaskOutputFn = options?.readBackgroundTaskOutputFn ?? readKimiBackgroundTaskOutput;
    this.readBackgroundTaskOwnershipFn = options?.readBackgroundTaskOwnershipFn
      ?? readKimiBackgroundTaskOwnership;
    this.resolveTaskOriginFn = options?.resolveTaskOriginFn ?? resolveKimiTaskOriginFromWire;
    this.readTaskReviewTextFn = options?.readTaskReviewTextFn ?? readKimiTaskReviewTextFromWire;

    const sweepIntervalMs = options?.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS;
    if (this.idleWorkerTtlMs > 0 && sweepIntervalMs > 0) {
      this.idleSweepTimer = setInterval(() => this.reapIdleWorkers(), sweepIntervalMs);
      this.idleSweepTimer.unref?.();
    }
  }

  async createSession(chatId: number): Promise<CodexSessionHandle> {
    return { sessionId: `tarobot-${chatId}` };
  }

  hasPendingNativeWork(): boolean { return this.historySessions.size > 0 || this.historyControls.size > 0; }

  async getHistoryState(sessionId: string, input: { workspaceOverride?: string; signal?: AbortSignal } = {}): Promise<NativeHistoryState> {
    if (isLogicalSessionId(sessionId)) return { head: null, blocked: "not_ready" };
    try {
      return await this.withHistorySession(sessionId, input, async context => ({
        head: await this.readHistoryReplay(context, sessionId), fork: { whole: true, anchored: false },
      }), true);
    } catch (error) {
      const reason = kimiHistoryRejection(error);
      return reason === "unsupported" ? { head: null } : { head: null, blocked: reason === "busy" || reason === "background_work" || reason === "source_missing" ? reason : "not_ready" };
    }
  }

  async forkHistory(sessionId: string, input: { anchor?: NativeHistoryAnchor; expectedHead?: string | null; workspaceOverride?: string; signal?: AbortSignal } = {}): Promise<NativeHistoryResult> {
    if (input.anchor) return { outcome: "rejected", reason: "unsupported" };
    if (isLogicalSessionId(sessionId)) return { outcome: "rejected", reason: "not_ready" };
    let submitted = false, candidateSessionId: string | undefined;
    try {
      return await this.withHistorySession(sessionId, input, async context => {
        const head = await this.readHistoryReplay(context, sessionId);
        if (input.expectedHead !== undefined && input.expectedHead !== head) throw new KimiHistoryError("source_changed");
        context.assertCurrent(); input.signal?.throwIfAborted();
        // There is no await between the last ownership check and this write.
        submitted = true;
        const fork = await context.call(() => context.connection.agent.request(acpMethods.agent.session.fork, { sessionId, cwd: context.workspace, mcpServers: [] }));
        if (typeof fork.sessionId !== "string" || !fork.sessionId || fork.sessionId === sessionId) throw new Error("Kimi returned no distinct fork");
        candidateSessionId = fork.sessionId;
        // A list entry and a replayable identical context prove persistence;
        // no prompt is sent, and the source worker is never rekeyed or killed.
        await this.findHistorySession(context, candidateSessionId);
        const forkHead = await this.readHistoryReplay(context, candidateSessionId);
        await context.call(() => context.connection.agent.request(acpMethods.agent.session.close, { sessionId: candidateSessionId! }));
        if (forkHead !== head) throw new Error("Kimi fork context did not match the source");
        return { outcome: "applied", sessionId: candidateSessionId, head: forkHead, boundary: "whole" };
      });
    } catch (error) {
      if (submitted) return { outcome: "unknown", ...(candidateSessionId ? { candidateSessionId } : {}) };
      return { outcome: "rejected", reason: input.signal?.aborted ? "cancelled" : kimiHistoryRejection(error) };
    }
  }

  private historyBusy(worker: KimiWorker): "busy" | "background_work" | undefined {
    if (worker.historySettingsUncertain) return "busy";
    if (worker.pendingTurn || worker.turnReservations > (this.historyWorkers.has(worker) ? 1 : 0)) return "busy";
    if (worker.backgroundTasks.size || worker.backgroundContinuations.size || worker.detachedQuestions.size
      || worker.detachedApprovalControllers.size || worker.activeHookTurn?.originKind === "task" || worker.terminals.size) return "background_work";
    return undefined;
  }

  private async withHistorySession<T>(sessionId: string, input: { workspaceOverride?: string; signal?: AbortSignal }, operation: (context: KimiHistoryContext) => Promise<T>, readOnly = false): Promise<T> {
    if (this.destroyed) throw new KimiHistoryError("not_ready");
    if (input.signal?.aborted) throw new KimiHistoryError("cancelled");
    if (this.historySessions.has(sessionId) || this.pendingWorkers.has(sessionId)) throw new KimiHistoryError("busy");
    const worker = this.findWorkerForHook(sessionId);
    if (worker) { const busy = this.historyBusy(worker); if (busy) throw new KimiHistoryError(busy); }
    this.historySessions.add(sessionId);
    let finishRead: (() => void) | undefined;
    const readDrained = readOnly ? new Promise<void>(resolve => { finishRead = resolve; }) : undefined;
    if (readDrained) this.historyReadDrains.set(sessionId, readDrained);
    if (worker) { this.historyWorkers.add(worker); worker.turnReservations++; }
    const pending = new Set<Promise<unknown>>();
    let helperExit: Promise<void> | undefined;
    const release = () => {
      this.historySessions.delete(sessionId);
      if (worker && this.historyWorkers.delete(worker)) worker.turnReservations--;
      if (readDrained && this.historyReadDrains.get(sessionId) === readDrained) this.historyReadDrains.delete(sessionId);
      finishRead?.();
    };
    const run = async (connection: ClientConnection, initialized: InitializeResponse, active: () => boolean): Promise<T> => {
      const caps = initialized.agentCapabilities;
      if (!caps?.loadSession || !caps.sessionCapabilities?.list || !caps.sessionCapabilities.fork || !caps.sessionCapabilities.close) throw new KimiHistoryError("unsupported");
      const assertCurrent = () => {
        if (this.destroyed || !active() || worker?.removed) throw new KimiHistoryError("not_ready");
        if (worker) { const busy = this.historyBusy(worker); if (busy) throw new KimiHistoryError(busy); }
      };
      const call = async <R>(request: () => Promise<R>): Promise<R> => {
        assertCurrent();
        const native = worker ? Promise.race([request(), worker.failurePromise]) : request();
        pending.add(native); void native.finally(() => pending.delete(native)).catch(() => undefined);
        return withTimeout(native, this.initializeTimeoutMs, "Kimi history request timed out");
      };
      const context: KimiHistoryContext = { connection, worker, workspace: path.resolve(input.workspaceOverride ?? worker?.workspacePath ?? this.workspacePath), call, assertCurrent, pending,
        drain: worker ? () => this.drainKimiSessionUpdates(worker) : async () => undefined };
      if (worker && input.workspaceOverride && !await this.sameHistoryWorkspace(context.workspace, worker.workspacePath)) throw new KimiHistoryError("source_changed");
      if (worker?.hookRelayActive && this.hookRelayRuntime) await withTimeout(this.hookRelayRuntime.drainAcceptedEvents(), HOOK_RELAY_DRAIN_TIMEOUT_MS, "Kimi history hook relay busy");
      assertCurrent();
      await this.findHistorySession(context, sessionId);
      return operation(context);
    };
    try {
      if (worker) {
        if (!worker.initialized) throw new KimiHistoryError("not_ready");
        return await run(worker.connection, worker.initialized, () => this.findWorkerForHook(sessionId) === worker);
      }
      return await this.withControlConnection((connection, initialized, active) => run(connection, initialized, active!), { history: true, workspacePath: input.workspaceOverride, onHistoryExit: exited => { helperExit = exited; } });
    } finally {
      // A timed-out live load can still replay later. Keep both its capture and
      // reservation until native settles; never leak that replay into a turn.
      if (worker && pending.size) void Promise.allSettled([...pending]).then(release);
      else if (helperExit) void helperExit.then(release);
      else release();
    }
  }

  private async findHistorySession(context: KimiHistoryContext, sessionId: string): Promise<void> {
    let cursor: string | null = null; const cursors = new Set<string>();
    for (let page = 0; page < 100; page++) {
      const list: ListSessionsResponse = await context.call(() => context.connection.agent.request(acpMethods.agent.session.list, { cwd: null, cursor }));
      const source = list.sessions.find(session => session.sessionId === sessionId);
      if (source) {
        if (!await this.sameHistoryWorkspace(source.cwd, context.workspace)) throw new KimiHistoryError("source_changed");
        return;
      }
      cursor = list.nextCursor ?? null; if (!cursor) throw new KimiHistoryError("source_missing");
      if (cursors.has(cursor)) break; cursors.add(cursor);
    }
    throw new KimiHistoryError("not_ready");
  }

  private async readHistoryReplay(context: KimiHistoryContext, sessionId: string): Promise<string> {
    const reader = new KimiHistoryReplay(sessionId); this.historyReaders.set(context.connection, reader);
    const clear = () => { if (this.historyReaders.get(context.connection) === reader) this.historyReaders.delete(context.connection); };
    try {
      const source = context.worker?.currentSessionId === sessionId ? context.worker : undefined;
      const saved = source?.configOptions;
      if (source && !saved) throw new KimiHistoryError("not_ready");
      // Kimi 2.7 reconstructs runtime preferences on load. Keep the complete
      // acknowledged settings and MCP list, and restore before releasing the
      // claim. The tracked promise includes late restoration after a timeout.
      await context.call(async () => {
        if (source) source.historySettingsUncertain = true;
        const loaded = await context.connection.agent.request(acpMethods.agent.session.load, {
          sessionId, cwd: context.workspace, mcpServers: source ? [...this.mcpServers] : [],
        });
        if (source && saved) {
          let current = loaded.configOptions ?? [];
          for (const wanted of saved) {
            if (this.destroyed || source.removed) throw new KimiHistoryError("not_ready");
            const option = current.find(option => option.id === wanted.id);
            if (!option || option.type !== "select" || wanted.type !== "select"
              || !configOptionValues(option).includes(wanted.currentValue)) throw new KimiHistoryError("not_ready");
            if (option.currentValue !== wanted.currentValue) {
              const result = await context.connection.agent.request(acpMethods.agent.session.setConfigOption, {
                sessionId, configId: wanted.id, value: wanted.currentValue,
              });
              current = result.configOptions;
            }
          }
          if (saved.some(wanted => !current.some(option => option.id === wanted.id && option.currentValue === wanted.currentValue))) throw new KimiHistoryError("not_ready");
          source.configOptions = current;
          source.historySettingsUncertain = false;
        }
      });
      await context.drain(); context.assertCurrent();
      return reader.digest();
    } finally {
      if (context.pending.size) void Promise.allSettled([...context.pending]).then(clear);
      else clear();
    }
  }

  private async sameHistoryWorkspace(left: string, right: string): Promise<boolean> {
    const physical = (value: string) => realpath(path.resolve(value)).catch(() => path.resolve(value));
    const [a, b] = await Promise.all([physical(left), physical(right)]);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  async syncDefaultWorkspaceInstructions(bridgeInstructions: string | null): Promise<void> {
    const agentInstructions = await this.loadInstructions();
    const instructions = combineInstructions(agentInstructions, bridgeInstructions);
    await withFileMutex(await this.startupLockPath(this.workspacePath),
      () => this.prepareInstructions(this.workspacePath, instructions));
  }

  private async startupLockPath(workspace: string): Promise<string> {
    const canonical = await realpath(workspace).catch(() => path.resolve(workspace));
    // Shared by default sync and turn startup, stable across TMPDIR changes,
    // private to this OS user, and never creates metadata in a user project.
    return path.join(os.homedir(), ".tarobot", "locks", "kimi-startup", createHash("sha256").update(canonical).digest("hex"));
  }

  async validateExternalSession(
    sessionId: string,
    input?: { workspaceOverride?: string },
  ): Promise<ExternalSessionInfo> {
    if (isLogicalSessionId(sessionId)) {
      throw new Error("A logical Kimi chat session cannot be resumed as an external session");
    }
    return await this.withControlConnection(async (connection, initialized) => {
      if (!initialized.agentCapabilities?.sessionCapabilities?.list) {
        throw new Error("This Kimi ACP version does not support session/list");
      }
      if (!initialized.agentCapabilities.loadSession) {
        throw new Error("This Kimi ACP version does not support session/load");
      }
      let cursor: string | null = null;
      let found: ExternalSessionInfo | undefined;
      do {
        const response: ListSessionsResponse = await connection.agent.request(acpMethods.agent.session.list, { cwd: null, cursor });
        const matched = response.sessions.find((session) => session.sessionId === sessionId);
        if (matched) {
          found = {
            sessionId: matched.sessionId,
            cwd: matched.cwd,
            ...(matched.title ? { title: matched.title } : {}),
            ...(matched.updatedAt ? { updatedAt: matched.updatedAt } : {}),
          };
          break;
        }
        cursor = response.nextCursor ?? null;
      } while (cursor);
      if (!found) {
        throw new Error(`Kimi session not found: ${sessionId}`);
      }
      const workspacePath = path.resolve(input?.workspaceOverride ?? found.cwd);
      if (input?.workspaceOverride && path.resolve(found.cwd) !== workspacePath) {
        throw new Error(`Kimi session workspace mismatch: expected ${found.cwd}`);
      }
      await connection.agent.request(acpMethods.agent.session.load, {
        sessionId,
        cwd: workspacePath,
        mcpServers: [...this.mcpServers],
      });
      return found;
    });
  }

  async listExternalSessions(input?: { cwd?: string; limit?: number }): Promise<ExternalSessionInfo[]> {
    const requestedLimit = input?.limit;
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(Math.trunc(requestedLimit!), MAX_LISTED_SESSIONS))
      : MAX_LISTED_SESSIONS;
    return await this.withControlConnection(async (connection, initialized) => {
      if (!initialized.agentCapabilities?.sessionCapabilities?.list) {
        throw new Error("This Kimi ACP version does not support session/list");
      }
      const sessions: ExternalSessionInfo[] = [];
      let cursor: string | null = null;
      do {
        const response: ListSessionsResponse = await connection.agent.request(acpMethods.agent.session.list, {
          cwd: input?.cwd ? path.resolve(input.cwd) : null,
          cursor,
        });
        for (const session of response.sessions) {
          sessions.push({
            sessionId: session.sessionId,
            cwd: session.cwd,
            ...(session.title ? { title: session.title } : {}),
            ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
          });
          if (sessions.length >= limit) {
            return sessions;
          }
        }
        cursor = response.nextCursor ?? null;
      } while (cursor);
      return sessions;
    });
  }

  private async waitForHistoryRead(sessionId: string, signal?: AbortSignal): Promise<void> {
    // A timed-out read still owns its native replay and preference restoration.
    // Preserve ordinary queued input until that exact read drains; mutations
    // have no such gate and continue to fail closed through historySessions.
    const lifetime = signal ? AbortSignal.any([signal, this.historyLifetime.signal]) : this.historyLifetime.signal;
    lifetime.throwIfAborted();
    let drained: Promise<void> | undefined;
    while ((drained = this.historyReadDrains.get(sessionId))) {
      await new Promise<void>((resolve, reject) => {
        const abort = () => { lifetime.removeEventListener("abort", abort); reject(lifetime.reason); };
        lifetime.addEventListener("abort", abort, { once: true });
        void drained!.then(() => { lifetime.removeEventListener("abort", abort); resolve(); });
        if (lifetime.aborted) abort();
      });
      lifetime.throwIfAborted();
    }
  }

  async sendUserMessage(sessionId: string, input: CodexUserMessageInput): Promise<CodexAdapterResponse> {
    if (this.destroyed) {
      throw new Error("Adapter destroyed");
    }
    await this.waitForHistoryRead(sessionId, input.abortSignal);
    if (this.historySessions.has(sessionId)) throw new KimiHistoryError("busy");
    const workspacePath = path.resolve(input.workspaceOverride ?? this.workspacePath);
    const agentInstructions = await this.loadInstructions();
    const instructions = combineInstructions(agentInstructions, input.instructions ?? null);
    const runtimeOptions = await this.loadRuntimeOptions(input.engineOverride);
    // Kimi loads workspace instructions while constructing/loading the ACP
    // session. Keep the selected file unchanged until that startup completes,
    // including concurrent chat/cron workers in the same workspace.
    const startupLock = await this.startupLockPath(workspacePath);
    // getOrCreateWorker claims the worker for this turn; the claim lasts until
    // the turn settles. The lock release and hook drain happen before runTurn
    // installs pendingTurn, and a side-conversation open, the idle reaper or a
    // reconfiguration must not kill the worker in that gap.
    const reservation: { worker?: KimiWorker } = {};
    try {
      const { preparedInstructions, worker } = await withFileMutex(
        startupLock, async () => {
          input.abortSignal?.throwIfAborted();
          const preparedInstructions = await this.prepareInstructions(workspacePath, instructions);
          const worker = await this.getOrCreateWorker(sessionId, workspacePath, runtimeOptions, preparedInstructions.settingsKey, input.abortSignal);
          reservation.worker = worker;
          return { preparedInstructions, worker };
        }, { signal: input.abortSignal });
      if (this.destroyed) {
        throw new Error("Adapter destroyed");
      }
      if (worker.pendingTurn) {
        throw new Error("Kimi session already has an in-flight turn");
      }

      const actualSessionId = worker.currentSessionId;
      if (!actualSessionId) {
        throw new Error("Kimi ACP did not provide a session id");
      }
      const result = await this.runTurn(
        worker,
        actualSessionId,
        this.buildPrompt(input, preparedInstructions.promptInstructions, await skillPrompt("kimi", input, {
          workspacePath, childEnv: this.childEnv, configPath: this.configPath,
        })),
        input,
      );
      this.rekeyWorker(worker, actualSessionId);
      const deferredNotice = worker.deferredSettingsNotice;
      worker.deferredSettingsNotice = undefined;
      return {
        text: deferredNotice
          ? [
              result.text.trim(),
              renderDeferredSettingsNotice(deferredNotice, input.locale ?? "en"),
            ].filter(Boolean).join("\n\n")
          : result.text,
        ...(actualSessionId !== sessionId ? { sessionId: actualSessionId } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      };
    } finally {
      if (reservation.worker) reservation.worker.turnReservations -= 1;
    }
  }

  private buildPrompt(input: CodexUserMessageInput, instructions: string | null, skill?: string): string {
    const slashCommand = !skill && isSlashCommand(input.text);
    const turnText = slashCommand
      ? input.text
      : prependPrivateTurnInstructions(skill ? "" : input.text, input.turnInstructions);
    const text = instructions && !slashCommand
      ? [
          "[Bridge Instructions]",
          instructions,
          "[/Bridge Instructions]",
          "",
          ...(skill ? [] : ["[User Message]"]),
          turnText,
        ].join("\n")
      : turnText;
    const parts = skill ? [skill, text.trim()].filter(Boolean) : [text];
    for (const file of input.files) {
      parts.push(`Attachment: ${file}`);
    }
    return parts.join("\n");
  }

  private async prepareInstructions(
    workspacePath: string,
    instructions: string | null,
  ): Promise<{ promptInstructions: string | null; settingsKey: string }> {
    if (workspacePath === this.workspacePath) {
      const synchronizedInstructions = await this.syncWorkspaceInstructionsFn(workspacePath, instructions);
      return {
        promptInstructions: null,
        settingsKey: `workspace-instructions:${instructionFingerprint(synchronizedInstructions)}`,
      };
    }
    return {
      promptInstructions: instructions,
      settingsKey: `prompt-instructions:${instructionFingerprint(instructions)}`,
    };
  }

  private async loadInstructions(): Promise<string | null> {
    if (!this.instructionsPath) {
      return null;
    }
    try {
      const trimmed = (await readFile(this.instructionsPath, "utf8")).trim();
      if (!trimmed) {
        return null;
      }
      return trimmed.length <= MAX_INSTRUCTIONS_CHARS
        ? trimmed
        : `${trimmed.slice(0, MAX_INSTRUCTIONS_CHARS)}\n\n[Instructions truncated at ${MAX_INSTRUCTIONS_CHARS} characters]`;
    } catch {
      return null;
    }
  }

  private async loadRuntimeOptions(override?: EngineOverride): Promise<KimiRuntimeOptions> {
    if (!this.configPath) {
      return resolveEngineOverride("kimi", {}, override);
    }
    const parsed = await readValidatedConfigFile(this.configPath, { forExecution: true });
    const native = await readKimiModelConfig(this.childEnv, this.engineHomePath);
    // The override joins the worker settings key, so only that session is reconfigured.
    const { model, effort } = resolveEngineOverride("kimi", { model: parsed.model?.trim() || native.defaultModel, effort: parsed.effort }, override);
    const approvalMode = resolveApprovalModeForEngine(
      "kimi",
      parsed.approvalMode,
      parsed.kimiAutoNeverAskAcknowledged,
    );
    return {
      model,
      // ACP load/model switching can retain a previous session's effort. Apply
      // the selected model's native default when the Bot has no explicit override.
      effort: effort ?? native.models.find(entry => entry.id === model)?.defaultThinking,
      mode: kimiModeForApprovalMode(approvalMode),
    };
  }

  private async resolveWorkerChildEnv(): Promise<NodeJS.ProcessEnv> {
    if (!this.hookRelayEnabled || !this.engineHomePath) {
      return this.childEnv;
    }
    if (this.hookRelayVersionProbeRequired) {
      this.hookRelayCompatibilityPromise ??= probeKimiHookRelayCompatibility(
        this.kimiExecutable,
        this.childEnv,
      ).then((compatible) => {
        if (!compatible) {
          console.error(
            "Kimi background-task hooks require Kimi Code 0.32 or newer; continuing with ACP only.",
          );
        }
        return compatible;
      });
      if (!await this.hookRelayCompatibilityPromise) {
        return this.childEnv;
      }
    }
    this.hookRelayPromise ??= this.startHookRelayFn({
      engineHomePath: this.engineHomePath,
      onEvent: async (event) => await this.handleKimiHookEvent(event),
    }).then(async (runtime) => {
      if (this.destroyed) {
        await runtime.close().catch(() => undefined);
        return null;
      }
      this.hookRelayRuntime = runtime;
      return runtime;
    }).catch((error: unknown) => {
      console.error(
        "Kimi background-task hook relay is unavailable; continuing without out-of-band task notifications:",
        error instanceof Error ? error.message : String(error),
      );
      return null;
    });
    const runtime = await this.hookRelayPromise;
    return runtime ? { ...this.childEnv, ...runtime.env } : this.childEnv;
  }

  /** Returns the worker already claimed for the calling foreground turn
   *  (turnReservations), with no await between selection and claim. The
   *  caller releases the claim when its turn settles. */
  private async getOrCreateWorker(
    sessionId: string,
    workspacePath: string,
    runtimeOptions: KimiRuntimeOptions,
    instructionSettingsKey = "",
    signal?: AbortSignal,
  ): Promise<KimiWorker> {
    await this.waitForHistoryRead(sessionId, signal);
    if (this.historySessions.has(sessionId)) throw new KimiHistoryError("busy");
    const claim = (worker: KimiWorker): KimiWorker => { worker.turnReservations += 1; return worker; };
    const settingsKey = JSON.stringify({ runtimeOptions, instructionSettingsKey });
    const existing = this.workers.get(sessionId);
    if (existing) {
      if (existing.historySettingsUncertain) throw new KimiHistoryError("not_ready");
      if (existing.workspacePath === workspacePath && existing.settingsKey === settingsKey) {
        existing.deferredSettingsKey = undefined;
        existing.deferredSettingsNotice = undefined;
        return claim(existing);
      }
      if (existing.pendingTurn || existing.turnReservations > 0) {
        throw new Error("Cannot reconfigure Kimi session while a turn is in flight");
      }
      // The relay replies 202 before its async event handler finishes. A late
      // task-origin TurnStarted can therefore be accepted while ownership is
      // still being recovered from wire/tombstone state and before it appears
      // in either background map. Killing the worker in that window orphans the
      // review and lets its ACP text leak into the replacement worker's turn.
      if (existing.hookRelayActive && this.hookRelayRuntime) {
        await withTimeout(
          this.hookRelayRuntime.drainAcceptedEvents(),
          HOOK_RELAY_DRAIN_TIMEOUT_MS,
          "Kimi Hook relay did not settle before reconfiguring the session",
        );
        const refreshed = this.workers.get(sessionId);
        if (existing.removed || (refreshed && refreshed !== existing)) {
          return await this.getOrCreateWorker(
            sessionId,
            workspacePath,
            runtimeOptions,
            instructionSettingsKey,
            signal,
          );
        }
      }
      const now = Date.now();
      this.pruneExpiredBackgroundTasks(existing, now);
      const count = new Set([
        ...existing.backgroundTasks.keys(),
        ...existing.backgroundContinuations.keys(),
      ]).size;
      if (count > 0) {
        if (existing.workspacePath !== workspacePath) {
          throw new Error(
            `Kimi session has ${count} background task${count === 1 ? "" : "s"} still running or being reviewed, so its workspace cannot be changed yet. `
            + `Retry once ${count === 1 ? "it finishes" : "they finish"}, or send /reset to start a fresh session.`,
          );
        }
        const requestedMode = runtimeOptions.mode ?? "default";
        if (existing.runtimeMode !== requestedMode) {
          throw new Error(
            `Kimi session has ${count} background task${count === 1 ? "" : "s"} still running or being reviewed, so its approval mode cannot be changed yet. `
            + `Retry once ${count === 1 ? "it finishes" : "they finish"}, or send /reset to start a fresh session.`,
          );
        }
        if (existing.deferredSettingsKey !== settingsKey) {
          existing.deferredSettingsKey = settingsKey;
          console.warn(
            `Deferring Kimi engine settings for session ${existing.currentSessionId ?? sessionId} until ${count} background task${count === 1 ? "" : "s"} finish.`,
          );
          // Deferring keeps the session usable (the previous behavior failed
          // every later turn), but a silent defer reads as "my /model did
          // nothing". Tell the operator once, on the reply they are already
          // waiting for.
          existing.deferredSettingsNotice = { taskCount: count };
        }
        return claim(existing);
      }
      const resumedSessionId = existing.currentSessionId ?? sessionId;
      this.killProcessTreeFn(existing.child.pid);
      this.removeWorker(existing);
      sessionId = resumedSessionId;
    }

    const pending = this.pendingWorkers.get(sessionId);
    if (pending) {
      return claim(await pending);
    }

    const creation = this.createWorker(sessionId, workspacePath, runtimeOptions, settingsKey);
    this.pendingWorkers.set(sessionId, creation);
    try {
      return claim(await creation);
    } finally {
      if (this.pendingWorkers.get(sessionId) === creation) {
        this.pendingWorkers.delete(sessionId);
      }
    }
  }

  private async createWorker(
    sessionId: string,
    workspacePath: string,
    runtimeOptions: KimiRuntimeOptions,
    settingsKey: string,
  ): Promise<KimiWorker> {
    const childEnv = await this.resolveWorkerChildEnv();
    if (this.destroyed) {
      throw new Error("Adapter destroyed");
    }
    const invocation = buildCommandInvocation(this.kimiExecutable, ["acp"]);
    const child = this.spawnKimi(invocation.command, invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: invocation.shell,
      env: childEnv,
      cwd: workspacePath,
      windowsHide: true,
    });
    if (!child.stdin || !child.stdout || !child.stderr) {
      this.killProcessTreeFn(child.pid);
      throw new Error("Kimi ACP subprocess did not expose stdio pipes");
    }

    let rejectFailure!: (error: Error) => void;
    const failurePromise = new Promise<never>((_resolve, reject) => {
      rejectFailure = reject;
    });
    void failurePromise.catch(() => undefined);

    let worker!: KimiWorker;
    const stream = createBoundedAcpStream(child.stdout, child.stdin, () => {
      if (worker) {
        this.markActivity(worker);
      }
    });
    const withHumanWait = async <T>(fn: () => Promise<T>): Promise<T> => {
      worker.humanApprovalWaits = (worker.humanApprovalWaits ?? 0) + 1;
      try {
        return await fn();
      } finally {
        worker.humanApprovalWaits = Math.max(0, (worker.humanApprovalWaits ?? 1) - 1);
        if (worker.pendingTurn) this.armInactivityTimeout(worker, worker.pendingTurn);
      }
    };
    const connection = acpClient()
      .onRequest(acpMethods.client.session.requestPermission, ({ params }) => withHumanWait(() => this.handlePermissionRequest(worker, params)))
      .onRequest(acpMethods.client.elicitation.create, ({ params }) => withHumanWait(() => this.handleElicitationRequest(worker, params)))
      .onNotification(acpMethods.client.session.update, ({ params }) => this.queueKimiSessionUpdate(worker, params))
      .onRequest(acpMethods.client.terminal.create, ({ params }) => this.createAcpTerminal(worker, params))
      .onRequest(acpMethods.client.terminal.output, ({ params }) => this.readAcpTerminal(worker, params))
      .onRequest(acpMethods.client.terminal.waitForExit, ({ params }) => this.waitForAcpTerminal(worker, params))
      .onRequest(acpMethods.client.terminal.kill, ({ params }) => this.killAcpTerminal(worker, params))
      .onRequest(acpMethods.client.terminal.release, ({ params }) => this.releaseAcpTerminal(worker, params))
      .connect(stream);
    worker = {
      child,
      connection,
      requestedSessionId: sessionId,
      currentSessionId: null,
      workspacePath,
      settingsKey,
      runtimeMode: runtimeOptions.mode ?? "default",
      hookRelayActive: Boolean(childEnv[KIMI_HOOK_RELAY_URL_ENV]),
      stderrDecoder: new TextDecoder(),
      stderrTail: "",
      pendingTurn: null,
      turnReservations: 0,
      sessionUpdateChain: Promise.resolve(),
      onEngineEvent: undefined,
      tools: new Map(),
      backgroundTasks: new Map(),
      backgroundContinuations: new Map(),
      backgroundContinuationWaiters: new Set(),
      abandonedQueuedPrompts: [],
      detachedQuestions: new Map(),
      detachedApprovalControllers: new Map(),
      terminalBackgroundTasks: new Map(),
      taskListEntries: new Map(),
      terminals: new Map(),
      ignoredHookTerminalStarts: [],
      lastActivityAt: Date.now(),
      removed: false,
      failurePromise,
      rejectFailure,
    };
    this.workers.set(sessionId, worker);

    child.stderr.on("data", (chunk) => {
      this.markActivity(worker);
      const bytes = typeof chunk === "string"
        ? new TextEncoder().encode(chunk)
        : chunk instanceof Uint8Array
          ? chunk
          : new TextEncoder().encode(chunk.toString());
      worker.stderrTail = `${worker.stderrTail}${worker.stderrDecoder.decode(bytes, { stream: true })}`.slice(-MAX_STDERR_TAIL_CHARS);
    });
    if (typeof child.stdin.on === "function") {
      child.stdin.on("error", (error) => {
        this.failWorker(worker, this.withDiagnostics(worker, error));
        this.killProcessTreeFn(worker.child.pid);
        this.removeWorker(worker);
      });
    }
    child.once("error", (error) => {
      this.failWorker(worker, this.withDiagnostics(worker, error));
      this.killProcessTreeFn(worker.child.pid);
      this.removeWorker(worker);
    });
    child.once("close", (code, signal) => {
      worker.stderrTail = `${worker.stderrTail}${worker.stderrDecoder.decode()}`.slice(-MAX_STDERR_TAIL_CHARS);
      const suffix = signal ? ` (signal ${signal})` : "";
      this.failWorker(worker, this.withDiagnostics(worker, new Error(`Kimi ACP exited with code ${code}${suffix}`)));
      this.removeWorker(worker);
    });
    void connection.closed.then(() => {
      if (!worker.removed) {
        const reason = connection.signal.reason;
        const error = reason instanceof Error ? reason : new Error("Kimi ACP connection closed");
        if (worker.pendingTurn) {
          this.failWorker(worker, this.withDiagnostics(worker, error));
        }
        this.killProcessTreeFn(worker.child.pid);
        this.removeWorker(worker);
      }
    });

    try {
      const initialized = await withTimeout(
        Promise.race([
          connection.agent.request(acpMethods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "tarocub", version: "0.1.0" },
            clientCapabilities: { terminal: true, elicitation: { form: {} } },
          }),
          worker.failurePromise,
        ]),
        this.initializeTimeoutMs,
        `Kimi ACP initialize timed out after ${this.initializeTimeoutMs}ms`,
      );
      this.validateInitializeResponse(initialized);
      worker.initialized = initialized;

      let sessionResult: KimiSessionResult;
      if (isLogicalSessionId(sessionId)) {
        sessionResult = await withTimeout(
          Promise.race([
            connection.agent.request(acpMethods.agent.session.new, { cwd: workspacePath, mcpServers: [...this.mcpServers] }),
            worker.failurePromise,
          ]),
          this.initializeTimeoutMs,
          `Kimi ACP session/new timed out after ${this.initializeTimeoutMs}ms`,
        );
        worker.currentSessionId = (sessionResult as NewSessionResponse).sessionId;
      } else {
        if (initialized.agentCapabilities?.loadSession !== true) {
          throw new Error("This Kimi ACP version does not support session/load");
        }
        sessionResult = await withTimeout(
          Promise.race([
            connection.agent.request(acpMethods.agent.session.load, {
              sessionId,
              cwd: workspacePath,
              mcpServers: [...this.mcpServers],
            }),
            worker.failurePromise,
          ]),
          this.initializeTimeoutMs,
          `Kimi ACP session/load timed out after ${this.initializeTimeoutMs}ms`,
        );
        worker.currentSessionId = sessionId;
      }
      if (!worker.currentSessionId) {
        throw new Error("Kimi ACP session/new returned no session id");
      }
      worker.configOptions = await this.applySessionConfigOptions(worker, sessionResult.configOptions ?? [], runtimeOptions);
      this.rekeyWorker(worker, worker.currentSessionId);
      return worker;
    } catch (error) {
      this.killProcessTreeFn(child.pid);
      this.removeWorker(worker);
      throw this.withDiagnostics(worker, normalizeKimiAcpError(error));
    }
  }

  /**
   * Detached Kimi work of this session's live worker, for the App task list:
   * running tasks first by start, then those that ended within the tombstone
   * window. Kimi's ACP has no per-task stop, so nothing is stoppable here.
   * Ids are digests scoped to the worker, never Kimi task ids or paths.
   */
  async listTasks(sessionId: string): Promise<EngineTaskSnapshot> {
    const worker = this.findWorkerForHook(sessionId);
    if (!worker) return { supported: true, tasks: [] };
    const now = Date.now();
    const handle = (taskId: string) => `kt_${createHash("sha256").update(`${worker.requestedSessionId}\0${taskId}`).digest("hex").slice(0, 32)}`;
    const kindOf = (kind?: string): EngineTask["kind"] => kind === "agent" ? "subagent" : kind && /^(process|bash|shell)$/.test(kind) ? "shell" : "unknown";
    const labelOf = (taskId: string, kind?: string) => (worker.taskListEntries.get(taskId)?.label || (kind === "agent" ? "Kimi subagent" : "Kimi background task")).slice(0, 500);
    const statusOf = (status?: string): EngineTask["status"] => {
      const value = (status ?? "").toLowerCase();
      if (!value || value === "running" || value === "started" || value === "pending") return "running";
      if (/^(completed|done|succeeded|success)$/.test(value)) return "done";
      if (/^(failed|error|errored|timeout|timed_out)$/.test(value)) return "error";
      if (/^(stopped|cancelled|canceled|killed|terminated|interrupted)$/.test(value)) return "stopped";
      return "unknown";
    };
    const ended: EngineTask[] = [];
    for (const [taskId, terminal] of worker.terminalBackgroundTasks) {
      if (worker.backgroundTasks.has(taskId) || now - terminal.terminalAt >= DEFAULT_BACKGROUND_TASK_TOMBSTONE_TTL_MS) continue;
      const entry = worker.taskListEntries.get(taskId);
      const status = statusOf(terminal.status ?? "completed");
      ended.push({ id: handle(taskId), label: labelOf(taskId, entry?.kind), kind: kindOf(entry?.kind), mode: "background",
        status: status === "running" ? "unknown" : status, canStop: false, ...(entry ? { startedAt: entry.startedAt } : {}), updatedAt: terminal.terminalAt,
        owner: terminal.onEngineEvent ? "bound" : "unattributed" });
    }
    const live = [...worker.backgroundTasks.values()].filter(task => !task.internalContinuationStage).map((task): EngineTask => {
      const entry = worker.taskListEntries.get(task.taskId);
      const parent = task.ownerAgentId ? [...worker.backgroundTasks.values()].find(other => other !== task && other.subagentId === task.ownerAgentId) : undefined;
      return { id: handle(task.taskId), label: labelOf(task.taskId, task.kind), kind: kindOf(task.kind), mode: "background", status: statusOf(task.status),
        canStop: false, ...(entry ? { startedAt: entry.startedAt } : {}), updatedAt: task.lastSeenAt,
        ...(parent ? { parentId: handle(parent.taskId) } : {}), owner: task.onEngineEvent ? "bound" : "unattributed" };
    });
    this.forgetEndedTaskListEntries(worker);
    const tasks = [...ended.sort((a, b) => a.updatedAt - b.updatedAt), ...live];
    return { supported: true, tasks: tasks.slice(-128) };
  }

  sideCapability(): SideCapability {
    // Images and text use ACP image/embedded-resource blocks when the runtime
    // advertises them. The fork refuses shell permission, so binary documents
    // cannot be decoded (verified with Kimi 2.3.0); ReadFile can still open text.
    return { context: "native", concurrent: false, readOnly: "enforced", residue: "deleted-on-close", seesInProgressTurn: false, attachments: { images: true, files: "text", paths: true } };
  }

  /** Kimi locks a session to the process holding it, even while idle, and a
   * running parent turn is not yet fully persisted. A busy parent refuses the
   * side conversation; an idle parent worker is released exactly as the idle
   * reaper would release it, and its next turn reloads the same session. */
  private async releaseIdleKimiParent(sessionId: string): Promise<void> {
    if (this.historySessions.has(sessionId)) throw new Error("busy");
    if (this.pendingWorkers.has(sessionId)) throw new Error("busy");
    let worker = this.findWorkerForHook(sessionId);
    if (!worker) return;
    if (worker.hookRelayActive && this.hookRelayRuntime) {
      // As before a reconfiguration: an accepted relay event (for example a
      // task-origin TurnStarted) may still be recording work on this worker.
      // Judge idleness only after it settles; an unsettled relay is busy.
      await withTimeout(
        this.hookRelayRuntime.drainAcceptedEvents(),
        HOOK_RELAY_DRAIN_TIMEOUT_MS,
        "Kimi Hook relay did not settle before releasing the parent",
      ).catch(() => { throw new Error("busy"); });
      if (this.pendingWorkers.has(sessionId)) throw new Error("busy");
      worker = this.findWorkerForHook(sessionId);
      if (!worker) return;
    }
    // Synchronous from here to the kill, so no turn can claim it in between.
    this.pruneExpiredBackgroundTasks(worker, Date.now());
    if (
      worker.pendingTurn
      || worker.turnReservations > 0
      || worker.backgroundTasks.size > 0
      || worker.backgroundContinuations.size > 0
      || worker.detachedQuestions.size > 0
      || worker.detachedApprovalControllers.size > 0
      || worker.activeHookTurn?.originKind === "task"
      || worker.terminals.size > 0
    ) throw new Error("busy");
    const idle = worker;
    const exited = new Promise<void>((resolve) => { idle.child.once("close", () => resolve()); });
    this.killProcessTreeFn(idle.child.pid);
    this.removeWorker(idle);
    await withTimeout(exited, this.initializeTimeoutMs, "Kimi parent worker did not exit").catch(() => undefined);
  }

  /**
   * Native side conversation: ACP `session/fork` of an idle parent in a
   * dedicated `kimi acp` process. The fork runs in default mode and refuses
   * every permission request, so mutating tools never run. dispose() cancels,
   * closes and deletes the fork; the parent worker and session are untouched.
   */
  async openSideSession(input: { sourceSessionId: string; workspaceOverride?: string; abortSignal?: AbortSignal }): Promise<EngineSideSession> {
    const sourceSessionId = input.sourceSessionId;
    if (!sourceSessionId || isHostLogicalSessionId(sourceSessionId)) throw new Error("no_main_session");
    if (this.destroyed) throw new Error("expired");
    input.abortSignal?.throwIfAborted();
    await this.releaseIdleKimiParent(sourceSessionId);
    const workspacePath = path.resolve(input.workspaceOverride ?? this.workspacePath);
    const runtimeOptions = await this.loadRuntimeOptions();
    const invocation = buildCommandInvocation(this.kimiExecutable, ["acp"]);
    const child = this.spawnKimi(invocation.command, invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: invocation.shell,
      env: this.childEnv,
      cwd: workspacePath,
      windowsHide: true,
    });
    if (!child.stdin || !child.stdout || !child.stderr) {
      this.killProcessTreeFn(child.pid);
      throw new Error("Kimi ACP subprocess did not expose stdio pipes");
    }
    let exited = false, disposed = false, sessionId: string | undefined;
    let promptCapabilities: { image?: boolean; embeddedContext?: boolean } | undefined;
    let rejectFailure!: (error: Error) => void;
    const failurePromise = new Promise<never>((_resolve, reject) => { rejectFailure = reject; });
    void failurePromise.catch(() => undefined);
    let markClosed!: () => void;
    const closed = new Promise<void>((resolve) => { markClosed = resolve; });
    child.stderr.on("data", () => undefined);
    child.once("error", (error) => { exited = true; rejectFailure(error); });
    child.once("close", (code, signal) => {
      exited = true;
      markClosed();
      rejectFailure(new Error(`Kimi ACP exited with code ${code}${signal ? ` (signal ${signal})` : ""}`));
    });
    // Settles with the native prompt itself, even after a local stop.
    let nativePrompt: Promise<void> | undefined;
    let turn: { text: string; boundary: boolean; emit: (event: EngineStreamEvent) => void | Promise<void> } | undefined;
    const connection = acpClient()
      .onRequest(acpMethods.client.session.requestPermission, async () => ({ outcome: { outcome: "cancelled" } }))
      .onNotification(acpMethods.client.session.update, async ({ params: notification }) => {
        const current = turn;
        if (!current || notification.sessionId !== sessionId) return;
        const update = notification.update;
        if (update.sessionUpdate === "tool_call") {
          current.boundary = true;
        } else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text) {
          const text = current.boundary && current.text && !current.text.endsWith("\n") ? `\n\n${update.content.text.trimStart()}` : update.content.text;
          current.boundary = false;
          current.text += text;
          try { await current.emit({ type: "assistant_text", text, delta: true }); } catch { /* Progress delivery is best-effort. */ }
        }
      })
      .connect(createBoundedAcpStream(child.stdout, child.stdin, () => undefined));
    const call = <T>(promise: Promise<T>, label: string, timeoutMs = this.initializeTimeoutMs): Promise<T> =>
      withTimeout(Promise.race([promise, failurePromise]), timeoutMs, `Kimi ACP ${label} timed out after ${timeoutMs}ms`);
    const deleteFork = async (forkId: string): Promise<void> => {
      if (!exited) {
        if (nativePrompt) await call(connection.agent.notify(acpMethods.agent.session.cancel, { sessionId: forkId }), "side cancel", 5_000).catch(() => undefined);
        await call(connection.agent.request(acpMethods.agent.session.close, { sessionId: forkId }), "side close", 10_000).catch(() => undefined);
        if (await call(connection.agent.request(acpMethods.agent.session.delete, { sessionId: forkId }), "side delete", 10_000).then(() => true, () => false)) return;
      }
      // A crashed or wedged side process: release its session lock, then
      // delete exactly this generated fork from a fresh ACP process.
      this.killProcessTreeFn(child.pid);
      await withTimeout(closed, this.initializeTimeoutMs, "Kimi side process did not exit").catch(() => undefined);
      await this.withControlConnection(async (control) => {
        try {
          await control.agent.request(acpMethods.agent.session.delete, { sessionId: forkId });
        } catch (error) {
          if (!/not found|no such session|does not exist/i.test(normalizeKimiAcpError(error).message)) throw error;
        }
      });
    };
    let disposal: Promise<void> | undefined;
    // Rejects when the fork could not be removed, so callers never report a
    // retained native transcript as deleted.
    const dispose = (): Promise<void> => disposal ??= (async () => {
      disposed = true;
      try {
        if (sessionId) await deleteFork(sessionId);
      } finally {
        this.killProcessTreeFn(child.pid);
        this.sideSessions.delete(dispose);
      }
    })();
    this.sideSessions.add(dispose);
    try {
      const initialized = await call(connection.agent.request(acpMethods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "tarobot", version: "0.1.0" },
        clientCapabilities: {},
      }), "initialize");
      this.validateInitializeResponse(initialized);
      const capabilities = initialized.agentCapabilities?.sessionCapabilities;
      if (!capabilities?.fork || !capabilities.delete) throw new Error("unsupported");
      promptCapabilities = initialized.agentCapabilities?.promptCapabilities ?? undefined;
      await this.releaseIdleKimiParent(sourceSessionId);
      input.abortSignal?.throwIfAborted();
      const forked = await call(connection.agent.request(acpMethods.agent.session.fork, { sessionId: sourceSessionId, cwd: workspacePath, mcpServers: [] }), "session/fork");
      // Cleanup deletes this ID; it must never be empty or the parent's.
      if (typeof forked.sessionId !== "string" || !forked.sessionId || forked.sessionId === sourceSessionId) {
        throw new Error("Kimi ACP did not return a distinct side session id");
      }
      sessionId = forked.sessionId;
      // Same model and effort as the Bot; never inherit full-auto approvals.
      await this.applySessionConfigOptions({ connection, currentSessionId: sessionId, failurePromise }, forked.configOptions ?? [], { ...runtimeOptions, mode: "default" });
      input.abortSignal?.throwIfAborted();
    } catch (error) {
      // Keep the open failure as the reported cause; a fork that could not be
      // removed is still logged without any conversation content.
      await dispose().catch((cleanup: unknown) => console.error(`Kimi side fork cleanup failed: ${normalizeKimiAcpError(cleanup).message}`));
      if (error instanceof Error && ["unsupported", "busy", "no_main_session"].includes(error.message)) throw error;
      // ACP RequestErrors carry Kimi's reason in data.details.
      const normalized = normalizeKimiAcpError(error);
      if (/fork_active_turn|active turn|in use by another/i.test(normalized.message)) throw new Error("busy");
      if (/session.*not found|not.found.*session|no such session/i.test(normalized.message)) throw new Error("no_main_session");
      throw normalized;
    }
    const forkSessionId = sessionId;
    return {
      nativeId: forkSessionId,
      send: async (request) => {
        if (disposed || exited) throw new Error("expired");
        if (turn) throw new Error("busy");
        request.abortSignal.throwIfAborted();
        // A stopped turn can still be finishing natively. Never overlap a new
        // prompt with it or let its late chunks reach the next answer.
        if (nativePrompt) {
          const settled = await withTimeout(nativePrompt.then(() => true), this.cancelGraceMs, "Kimi side stop not confirmed").catch(() => false);
          if (!settled) throw new Error("busy");
          request.abortSignal.throwIfAborted();
          if (disposed || exited) throw new Error("expired");
          if (turn) throw new Error("busy");
        }
        const files = request.attachments ?? [];
        if (files.some((file) => file.kind === "image") && !promptCapabilities?.image) throw new Error("attachment_unsupported");
        const embedded = promptCapabilities?.embeddedContext === true;
        const blocks: ContentBlock[] = [{ type: "text", text: prependPrivateTurnInstructions(sideAttachmentPrompt(request.text, files, { paths: true, native: embedded ? ["image", "text"] : ["image"] }), request.turnInstructions) }];
        for (const file of files) {
          if (file.kind === "image") blocks.push({ type: "image", mimeType: file.mime, data: (await readFile(file.path)).toString("base64"), uri: pathToFileURL(file.path).href });
          else if (file.kind === "text" && embedded) blocks.push({ type: "resource", resource: { uri: pathToFileURL(file.path).href, mimeType: file.mime === "application/octet-stream" ? "text/plain" : file.mime, text: file.text ?? "" } });
        }
        request.abortSignal.throwIfAborted();
        if (disposed || exited) throw new Error("expired");
        if (turn) throw new Error("busy");
        const current = { text: "", boundary: false, emit: request.onEngineEvent };
        turn = current;
        let rejectAbort!: (error: Error) => void;
        const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
        void aborted.catch(() => undefined);
        const onAbort = () => {
          void connection.agent.notify(acpMethods.agent.session.cancel, { sessionId: forkSessionId }).catch(() => undefined);
          rejectAbort(new Error("cancelled"));
        };
        request.abortSignal.addEventListener("abort", onAbort, { once: true });
        try {
          const native = connection.agent.request(acpMethods.agent.session.prompt, { sessionId: forkSessionId, prompt: blocks });
          const settled = native.then(() => undefined, () => undefined);
          nativePrompt = settled;
          void settled.then(() => { if (nativePrompt === settled) nativePrompt = undefined; });
          const prompt = Promise.race([native, failurePromise, aborted]);
          const result = this.turnTimeoutMs === null ? await prompt : await withTimeout(prompt, this.turnTimeoutMs, "Kimi side turn timed out");
          if (result.stopReason === "cancelled") throw new Error("cancelled");
          if (result.stopReason !== "end_turn") throw new Error(`Kimi ACP stopped the side turn with reason ${result.stopReason}`);
          const usage = usageFromPromptResult(result);
          return { text: current.text.trim(), ...(usage ? { usage } : {}) };
        } catch (error) {
          if (disposed || (exited && !request.abortSignal.aborted)) throw new Error("expired");
          throw error instanceof Error && error.message === "cancelled" ? error : normalizeKimiAcpError(error);
        } finally {
          request.abortSignal.removeEventListener("abort", onAbort);
          if (turn === current) turn = undefined;
        }
      },
      dispose,
    };
  }

  private async withControlConnection<T>(
    operation: (connection: ClientConnection, initialized: InitializeResponse, active?: () => boolean) => Promise<T>,
    options: { history?: boolean; workspacePath?: string; onHistoryExit?: (exited: Promise<void>) => void } = {},
  ): Promise<T> {
    if (options.history && this.destroyed) throw new KimiHistoryError("not_ready");
    const invocation = buildCommandInvocation(this.kimiExecutable, ["acp"]);
    const child = this.spawnKimi(invocation.command, invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: invocation.shell,
      env: this.childEnv,
      cwd: options.workspacePath ?? this.workspacePath,
      windowsHide: true,
    });
    if (!child.stdin || !child.stdout || !child.stderr) {
      this.killProcessTreeFn(child.pid);
      throw new Error("Kimi ACP subprocess did not expose stdio pipes");
    }

    let stderrTail = "";
    let rejectFailure!: (error: Error) => void;
    const failurePromise = new Promise<never>((_resolve, reject) => {
      rejectFailure = reject;
    });
    void failurePromise.catch(() => undefined);
    let active = true;
    let finishControl!: () => void, failControl!: (error: Error) => void;
    const controlFinished = new Promise<void>((resolve, reject) => { finishControl = resolve; failControl = reject; });
    void controlFinished.catch(() => undefined);
    let markExited!: () => void;
    const exited = new Promise<void>(resolve => { markExited = resolve; });
    let termination: Promise<void> | undefined;
    const terminate = () => termination ??= Promise.resolve().then(() => this.killProcessTreeFn(child.pid));
    const stop = () => { active = false; rejectFailure(new Error("Kimi history control stopped")); void terminate().catch(() => undefined); };
    // The caller keeps this source reserved if cleanup reaches its bound while
    // the actual process is still alive. Requesting termination is not exit.
    if (options.history) options.onHistoryExit?.(exited);
    if (options.history) this.historyControls.set(stop, controlFinished);
    child.stderr.on("data", (chunk) => {
      stderrTail = `${stderrTail}${chunk.toString()}`.slice(-MAX_STDERR_TAIL_CHARS);
    });
    child.once("error", (error) => rejectFailure(error));
    child.once("close", (code, signal) => {
      markExited();
      const suffix = signal ? ` (signal ${signal})` : "";
      rejectFailure(new Error(`Kimi ACP exited with code ${code}${suffix}`));
    });

    const stream = createBoundedAcpStream(child.stdout, child.stdin, () => undefined);
    const connection = acpClient()
      .onRequest(acpMethods.client.session.requestPermission, async () => ({ outcome: { outcome: "cancelled" } }))
      .onNotification(acpMethods.client.session.update, async ({ params }) => {
        const reader = this.historyReaders.get(connection);
        if (reader?.sessionId === params.sessionId) reader.add(params.update);
      })
      .connect(stream);
    try {
      const initialized = await withTimeout(
        Promise.race([
          connection.agent.request(acpMethods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "tarocub", version: "0.1.0" },
            clientCapabilities: {},
          }),
          failurePromise,
        ]),
        this.initializeTimeoutMs,
        `Kimi ACP initialize timed out after ${this.initializeTimeoutMs}ms`,
      );
      this.validateInitializeResponse(initialized);
      return await withTimeout(
        Promise.race([operation(connection, initialized, () => active), failurePromise]),
        this.initializeTimeoutMs,
        `Kimi ACP control request timed out after ${this.initializeTimeoutMs}ms`,
      );
    } catch (error) {
      const normalized = normalizeKimiAcpError(error);
      const stderr = stderrTail.trim();
      if (!stderr || normalized.message.includes(stderr)) {
        throw normalized;
      }
      throw new Error(`${normalized.message}\n\nKimi stderr:\n${stderr}`);
    } finally {
      active = false; this.historyReaders.delete(connection);
      if (options.history) {
        const stopped = Promise.all([exited, terminate()]);
        // Keep the control visible until real exit, including after a bounded
        // cleanup failure. A submitted fork then remains unknown to its caller.
        void stopped.then(() => this.historyControls.delete(stop), () => { void exited.then(() => this.historyControls.delete(stop)); });
        try {
          await withTimeout(stopped, 10_000, "Kimi history helper did not exit");
          finishControl();
        } catch {
          const error = new KimiHistoryError("not_ready");
          failControl(error);
          throw error;
        }
        if (this.destroyed) throw new KimiHistoryError("not_ready");
      } else {
        this.killProcessTreeFn(child.pid);
        finishControl();
      }
    }
  }

  private async createAcpTerminal(
    worker: KimiWorker,
    request: CreateTerminalRequest,
  ): Promise<CreateTerminalResponse> {
    this.assertAcpTerminalSession(worker, request.sessionId);
    const cwd = request.cwd ?? worker.workspacePath;
    if (!path.isAbsolute(cwd)) {
      throw new Error(`ACP terminal cwd must be absolute: ${cwd}`);
    }
    let spawnCwd = cwd;
    if (worker.runtimeMode === "yolo") {
      const [realWorkspace, realCwd] = await Promise.all([
        realpath(worker.workspacePath),
        realpath(cwd),
      ]);
      if (!isPathInside(realWorkspace, realCwd)) {
        throw new Error(
          `Kimi full-auto terminal cwd must stay inside the workspace: ${worker.workspacePath}`,
        );
      }
      spawnCwd = realCwd;
    }
    const outputByteLimit = Math.min(
      MAX_ACP_TERMINAL_OUTPUT_BYTES,
      Math.max(0, Math.floor(request.outputByteLimit ?? DEFAULT_ACP_TERMINAL_OUTPUT_BYTES)),
    );
    const env = { ...this.childEnv };
    for (const variable of request.env ?? []) {
      env[variable.name] = variable.value;
    }

    const child = spawnEngine(request.command, request.args ?? [], {
      cwd: spawnCwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!child.stdout || !child.stderr) {
      this.killProcessTreeFn(child.pid);
      throw new Error("ACP terminal subprocess did not expose output pipes");
    }

    let resolveExit!: (status: KimiAcpTerminalExitStatus) => void;
    const exitPromise = new Promise<KimiAcpTerminalExitStatus>((resolve) => {
      resolveExit = resolve;
    });
    const terminal: KimiAcpTerminal = {
      terminalId: randomUUID(),
      sessionId: request.sessionId,
      child,
      outputChunks: [],
      outputByteLength: 0,
      outputByteLimit,
      truncated: false,
      stdoutDecoder: new StringDecoder("utf8"),
      stderrDecoder: new StringDecoder("utf8"),
      exitPromise,
      resolveExit,
    };
    worker.terminals.set(terminal.terminalId, terminal);

    child.stdout.on("data", (chunk: Buffer | Uint8Array | string) => {
      this.appendAcpTerminalOutput(
        terminal,
        terminal.stdoutDecoder.write(Buffer.from(chunk)),
      );
    });
    child.stderr.on("data", (chunk: Buffer | Uint8Array | string) => {
      this.appendAcpTerminalOutput(
        terminal,
        terminal.stderrDecoder.write(Buffer.from(chunk)),
      );
    });
    child.once("error", (error) => {
      const lastChunk = terminal.outputChunks.at(-1)?.text ?? "";
      const separator = terminal.outputByteLength > 0 && !lastChunk.endsWith("\n") ? "\n" : "";
      this.appendAcpTerminalOutput(terminal, `${separator}${error.message}`);
    });
    child.once("close", (code, signal) => {
      this.appendAcpTerminalOutput(terminal, terminal.stdoutDecoder.end());
      this.appendAcpTerminalOutput(terminal, terminal.stderrDecoder.end());
      if (terminal.exitStatus) {
        return;
      }
      const exitStatus: KimiAcpTerminalExitStatus = {};
      if (code !== null) {
        exitStatus.exitCode = code;
      }
      if (signal) {
        exitStatus.signal = signal;
      }
      terminal.exitStatus = exitStatus;
      terminal.resolveExit(exitStatus);
      if (!worker.removed) {
        this.markActivity(worker);
      }
    });
    this.markActivity(worker);
    return { terminalId: terminal.terminalId };
  }

  private appendAcpTerminalOutput(
    terminal: KimiAcpTerminal,
    text: string,
  ): void {
    if (!text) {
      return;
    }
    const byteLength = Buffer.byteLength(text, "utf8");
    terminal.outputChunks.push({ text, byteLength });
    terminal.outputByteLength += byteLength;
    if (terminal.outputByteLength > terminal.outputByteLimit) {
      terminal.truncated = true;
    }
    while (terminal.outputByteLength > terminal.outputByteLimit) {
      const first = terminal.outputChunks[0];
      if (!first) {
        terminal.outputByteLength = 0;
        break;
      }
      const excess = terminal.outputByteLength - terminal.outputByteLimit;
      if (first.byteLength <= excess) {
        terminal.outputChunks.shift();
        terminal.outputByteLength -= first.byteLength;
        continue;
      }
      const bytes = Buffer.from(first.text, "utf8");
      let start = excess;
      while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) {
        start += 1;
      }
      first.text = bytes.subarray(start).toString("utf8");
      first.byteLength = bytes.length - start;
      terminal.outputByteLength -= start;
      break;
    }
  }

  private assertAcpTerminalSession(worker: KimiWorker, sessionId: string): void {
    if (!worker.currentSessionId || worker.currentSessionId !== sessionId) {
      throw new Error(`ACP terminal request does not belong to active session ${worker.currentSessionId ?? "unknown"}`);
    }
  }

  private getAcpTerminal(
    worker: KimiWorker,
    request: TerminalOutputRequest | WaitForTerminalExitRequest | KillTerminalRequest | ReleaseTerminalRequest,
  ): KimiAcpTerminal {
    this.assertAcpTerminalSession(worker, request.sessionId);
    const terminal = worker.terminals.get(request.terminalId);
    if (!terminal || terminal.sessionId !== request.sessionId) {
      throw new Error(`Unknown ACP terminal ${request.terminalId}`);
    }
    return terminal;
  }

  private readAcpTerminal(
    worker: KimiWorker,
    request: TerminalOutputRequest,
  ): TerminalOutputResponse {
    const terminal = this.getAcpTerminal(worker, request);
    this.markActivity(worker);
    return {
      output: terminal.outputChunks.map((chunk) => chunk.text).join(""),
      truncated: terminal.truncated,
      ...(terminal.exitStatus ? { exitStatus: terminal.exitStatus } : {}),
    };
  }

  private async waitForAcpTerminal(
    worker: KimiWorker,
    request: WaitForTerminalExitRequest,
  ): Promise<WaitForTerminalExitResponse> {
    const terminal = this.getAcpTerminal(worker, request);
    this.markActivity(worker);
    const status = await terminal.exitPromise;
    if (!worker.removed) {
      this.markActivity(worker);
    }
    return status;
  }

  private killAcpTerminal(
    worker: KimiWorker,
    request: KillTerminalRequest,
  ): KillTerminalResponse {
    const terminal = this.getAcpTerminal(worker, request);
    if (!terminal.exitStatus) {
      this.killProcessTreeFn(terminal.child.pid);
    }
    this.markActivity(worker);
    return {};
  }

  private releaseAcpTerminal(
    worker: KimiWorker,
    request: ReleaseTerminalRequest,
  ): ReleaseTerminalResponse {
    const terminal = this.getAcpTerminal(worker, request);
    if (!terminal.exitStatus) {
      this.killProcessTreeFn(terminal.child.pid);
    }
    // ACP permits terminal/release before the final tool_call_update. Keep
    // only its bounded public output and exact exit receipt, never the process.
    for (const state of worker.tools.values()) {
      const ids = [...(state.terminalIds ?? [])];
      if (ids.length === 1 && ids[0] === terminal.terminalId) state.terminalEvidence = terminalEvidence(terminal);
    }
    worker.terminals.delete(terminal.terminalId);
    this.markActivity(worker);
    return {};
  }

  private releaseAllAcpTerminals(worker: KimiWorker): void {
    for (const terminal of worker.terminals.values()) {
      if (!terminal.exitStatus) {
        this.killProcessTreeFn(terminal.child.pid);
      }
    }
    worker.terminals.clear();
  }

  private async applySessionConfigOptions(
    worker: Pick<KimiWorker, "connection" | "currentSessionId" | "failurePromise">,
    initialOptions: SessionConfigOption[],
    requested: KimiRuntimeOptions,
  ): Promise<SessionConfigOption[]> {
    const sessionId = worker.currentSessionId;
    if (!sessionId) {
      throw new Error("Kimi ACP did not provide a session id before configuration");
    }

    let options = initialOptions;
    const selections: Array<{
      label: string;
      category: "model" | "thought_level" | "mode";
      fallbackId: string;
      value: string | undefined;
    }> = [
      { label: "model", category: "model", fallbackId: "model", value: requested.model },
      { label: "effort", category: "thought_level", fallbackId: "thinking", value: requested.effort },
      { label: "approval mode", category: "mode", fallbackId: "mode", value: requested.mode },
    ];

    for (const selection of selections) {
      if (selection.value === undefined) {
        continue;
      }
      const option = findConfigOption(options, selection.category, selection.fallbackId);
      if (!option || option.type !== "select") {
        throw new Error(
          `Kimi ACP did not advertise a configurable ${selection.label}; update Kimi Code CLI or reset that override.`,
        );
      }
      const available = configOptionValues(option);
      if (!available.includes(selection.value)) {
        throw new Error(
          `Kimi does not advertise ${selection.label} ${selection.value}. Available values: ${available.join(", ") || "none"}.`,
        );
      }
      if (option.currentValue === selection.value) {
        continue;
      }
      const response = await withTimeout(
        Promise.race([
          worker.connection.agent.request(acpMethods.agent.session.setConfigOption, {
            sessionId,
            configId: option.id,
            value: selection.value,
          }),
          worker.failurePromise,
        ]),
        this.initializeTimeoutMs,
        `Kimi ACP ${selection.label} configuration timed out after ${this.initializeTimeoutMs}ms`,
      );
      options = response.configOptions;
    }
    return options;
  }

  private validateInitializeResponse(response: InitializeResponse): void {
    if (response.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(
        `Kimi ACP negotiated unsupported protocol version ${String(response.protocolVersion)} (expected ${PROTOCOL_VERSION})`,
      );
    }
  }

  private async runTurn(
    worker: KimiWorker,
    sessionId: string,
    prompt: string,
    input: CodexUserMessageInput,
  ): Promise<{ text: string; usage?: AdapterUsage }> {
    if (worker.hookRelayActive && this.hookRelayRuntime) {
      await withTimeout(
        this.hookRelayRuntime.drainAcceptedEvents(),
        HOOK_RELAY_DRAIN_TIMEOUT_MS,
        "Kimi Hook relay did not settle before the foreground turn",
      );
    }
    // Kimi can start a synthetic task-origin review independently of ACP
    // prompt calls. Sending a foreground prompt while that continuation exists
    // makes both turns share one update stream, so one answer can consume the
    // other's text.
    await this.waitForKimiOwnedTurns(worker, input);
    let rejectFailure!: (error: Error) => void;
    const failurePromise = new Promise<never>((_resolve, reject) => {
      rejectFailure = reject;
    });
    // A transport failure can race with the prompt's own rejection. Attach a
    // handler immediately so the losing branch never becomes unhandled.
    void failurePromise.catch(() => undefined);
    let rejectInterruption!: (error: Error) => void;
    const interruptionPromise = new Promise<never>((_resolve, reject) => {
      rejectInterruption = reject;
    });
    void interruptionPromise.catch(() => undefined);
    const pending: PendingKimiTurn = {
      turnId: this.nextTurnId++,
      promptText: prompt,
      engineActivity: false,
      promptReturned: false,
      assistantText: "",
      assistantBoundaryPending: false,
      onProgress: input.onProgress,
      onApprovalRequest: input.onApprovalRequest,
      onEngineEvent: input.onEngineEvent,
      approvalAbortController: new AbortController(),
      timeoutsDisabled: input.disableRuntimeTimeout === true,
      failurePromise,
      rejectFailure,
      interruptionPromise,
      rejectInterruption,
      eventChain: Promise.resolve(),
    };
    // Synchronous re-check immediately before the assignment. The friendly
    // guard in sendUserMessage runs BEFORE an awaited engine event (Lark card
    // creation — a real network round-trip), and the bridge turn lock does not
    // fully close that window: during a chat's first turn the lock still keys
    // on the logical id while the kimi session id is already bound, so a
    // message arriving under the kimi-id key runs concurrently. Without this
    // check the second turn overwrites pendingTurn and the two turns' chunks
    // interleave on one ACP session.
    if (worker.pendingTurn) {
      throw new Error("Kimi session already has an in-flight turn");
    }
    if (worker.removed) {
      throw worker.failureError ?? new Error("Kimi ACP worker closed before the turn started");
    }
    const autonomousTurnActive = Boolean(this.backgroundContinuationForUpdate(worker));
    worker.pendingTurn = pending;
    // An ignored turn whose end is already known must not drop this turn's updates.
    if (worker.ignoredHookTurn?.endedAt !== undefined) worker.ignoredHookTurn = undefined;
    worker.onEngineEvent = input.onEngineEvent;
    if (!autonomousTurnActive) {
      worker.tools.clear();
    }
    worker.stderrTail = "";
    this.armTurnTimeouts(worker, pending);

    if (input.abortSignal) {
      const onAbort = () => this.requestStop(worker, pending, new Error("Task was stopped by user"));
      pending.abortSignal = input.abortSignal;
      pending.abortHandler = onAbort;
      if (input.abortSignal.aborted) {
        this.finishPendingTurn(worker, pending);
        throw new Error("Task was stopped by user");
      }
      input.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      // Register the pending turn before delivering the session event. Lark may
      // perform network I/O in this callback; racing both failure channels
      // keeps /stop and runtime watchdogs effective even if that I/O wedges.
      await Promise.race([
        this.emitEngineEvent(pending.onEngineEvent, { type: "session", sessionId }),
        pending.failurePromise,
        pending.interruptionPromise,
      ]);
      const result = await Promise.race([
        worker.connection.agent.request(acpMethods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: prompt }],
        }),
        pending.failurePromise,
      ]);
      pending.promptReturned = true;
      // ACP can deliver a confirmed plan immediately before any terminal
      // response. Drain accepted updates before retiring this turn.
      await Promise.race([
        this.drainKimiSessionUpdates(worker),
        pending.failurePromise,
        pending.interruptionPromise,
      ]);
      // Raced against the failure promise: eventChain delivery is best-effort,
      // and with runtime timeouts disabled a hung onEngineEvent (e.g. a Lark
      // API call that never settles) would otherwise pin pendingTurn forever —
      // every later message then bounces off "already has an in-flight turn".
      await Promise.race([
        pending.eventChain,
        pending.failurePromise,
        pending.interruptionPromise,
      ]);
      if (result.stopReason === "cancelled") {
        throw pending.stopError ?? new EngineTurnCancelledError("Kimi ACP turn was cancelled");
      }
      if (result.stopReason !== "end_turn") {
        throw new Error(`Kimi ACP stopped the turn with reason ${result.stopReason}`);
      }
      let text = pending.assistantText.trim();
      if (!text && !pending.engineActivity && (pending.kimiTurnId === undefined || pending.queuedPromptId !== undefined)) {
        // No update and no started turn: Kimi either queued this prompt behind
        // its own turn (Kimi 2.7 answers that ACP request at once) or did not
        // process it. Never report an unprocessed prompt as completed.
        // A queue receipt says it was queued even when the queued turn has
        // already started by now: its reply is still owed.
        text = await this.resolveQueuedKimiPrompt(worker, pending, sessionId);
      }
      // This line is the whole answer of a turn that wrote none, so it is in the conversation's language.
      text ||= hostT(input.locale ?? "en", "Kimi 已完成这次请求，没有文字回复。");
      await Promise.race([
        this.emitEngineEvent(pending.onEngineEvent, { type: "result", text, sessionId }),
        pending.failurePromise,
        pending.interruptionPromise,
      ]);
      return { text, usage: usageFromPromptResult(result) };
    } catch (error) {
      const effectiveError = pending.stopError ?? (error instanceof Error ? error : new Error(String(error)));
      throw this.withDiagnostics(worker, effectiveError);
    } finally {
      this.finishPendingTurn(worker, pending);
    }
  }

  /** Wait for a hook-driven change of this turn; false only when timed out. */
  private async waitForKimiTurnChange(
    pending: PendingKimiTurn,
    ready: () => boolean,
    timeoutMs?: number,
  ): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = timeoutMs === undefined
      ? undefined
      : new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), Math.max(0, timeoutMs));
        });
    try {
      while (!ready()) {
        const changed = new Promise<"changed">((resolve) => {
          pending.notifyKimiTurn = () => resolve("changed");
        });
        const outcome = await Promise.race([
          changed,
          ...(deadline ? [deadline] : []),
          pending.failurePromise,
          pending.interruptionPromise,
        ]);
        if (outcome === "timeout") {
          return ready();
        }
      }
      return true;
    } finally {
      if (timer) clearTimeout(timer);
      pending.notifyKimiTurn = undefined;
    }
  }

  private endQueuedKimiTurn(pending: PendingKimiTurn, terminal: KimiHookTerminal): void {
    if (pending.kimiTurnTerminal) {
      return;
    }
    pending.kimiTurnTerminal = terminal;
    pending.notifyKimiTurn?.();
  }

  /** Follow a prompt Kimi queued behind its own turn to the reply of the
   * user-origin turn that later runs it. */
  private async resolveQueuedKimiPrompt(worker: KimiWorker, pending: PendingKimiTurn, sessionId: string): Promise<string> {
    const receipt = worker.hookRelayActive && this.hookRelayRuntime
      ? await this.waitForKimiTurnChange(
          pending,
          () => pending.queuedPromptId !== undefined || pending.kimiTurnId !== undefined,
          this.queuedPromptReceiptGraceMs,
        )
      : false;
    if (!receipt) {
      throw new Error(KIMI_PROMPT_NOT_PROCESSED_MESSAGE);
    }
    pending.awaitingQueuedTurn = true;
    const report = (status: "started" | "finished" | "cancelled") => Promise.race([
      this.emitEngineEvent(pending.onEngineEvent, { type: "native_input_wait", status, sessionId, engine: "kimi" }),
      pending.failurePromise,
      pending.interruptionPromise,
    ]);
    // The wait covers the queued prompt until its turn ends, not only until Kimi
    // starts it: ACP can neither withdraw the prompt nor stop that turn, so the
    // App keeps saying that stopping only ends the wait here.
    await report("started");
    try {
      this.armKimiTurnWatch(worker);
      await this.waitForKimiTurnChange(pending, () => pending.kimiTurnId !== undefined);
      this.armKimiTurnWatch(worker);
      await this.waitForKimiTurnChange(pending, () => pending.kimiTurnTerminal !== undefined);
    } catch (error) {
      // Kimi keeps the prompt queued and later starts a turn with the same text;
      // that turn must not become the answer of a later message with that text.
      if (pending.kimiTurnId === undefined) worker.abandonedQueuedPrompts.push(pending.promptText);
      await report("cancelled").catch(() => undefined);
      throw error;
    }
    await report("finished");
    await Promise.race([this.drainKimiSessionUpdates(worker), pending.failurePromise, pending.interruptionPromise]);
    await Promise.race([pending.eventChain, pending.failurePromise, pending.interruptionPromise]);
    const terminal = pending.kimiTurnTerminal!;
    if (terminal.status === "failed") {
      throw new Error(terminal.errorText?.trim() || "Kimi failed while answering the queued message.");
    }
    const streamed = pending.assistantText.trim();
    if (streamed) {
      return streamed;
    }
    // Kimi 2.7 forwards ACP updates only for the turn an ACP request drives,
    // so the queued turn's reply is read from its session wire.
    for (let attempt = 0; attempt < QUEUED_REPLY_WIRE_READ_ATTEMPTS; attempt++) {
      const recovered = await readKimiTurnTextFromWire(this.engineHomePath, sessionId, pending.kimiTurnId!, { mainAgentOnly: true, earlierText: true })
        .catch(() => undefined);
      if (recovered !== undefined) {
        return recovered.trim();
      }
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, QUEUED_REPLY_WIRE_READ_INTERVAL_MS)),
        pending.failurePromise,
        pending.interruptionPromise,
      ]);
    }
    throw new Error("Kimi answered the queued message, but its reply could not be read from the Kimi session.");
  }

  private queueKimiSessionUpdate(worker: KimiWorker, notification: SessionNotification): Promise<void> {
    const reader = this.historyReaders.get(worker.connection);
    if (reader?.sessionId === notification.sessionId) { reader.add(notification.update); return Promise.resolve(); }
    if (notification.sessionId === worker.currentSessionId && notification.update.sessionUpdate === "config_option_update") {
      worker.configOptions = notification.update.configOptions;
    }
    const delivery = worker.sessionUpdateChain.then(async () => {
      await this.handleSessionUpdate(worker, notification);
    });
    worker.sessionUpdateChain = delivery.catch((error: unknown) => {
      console.error(`Kimi ACP session update failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return delivery;
  }

  private async drainKimiSessionUpdates(worker: KimiWorker): Promise<void> {
    while (true) {
      const acceptedThrough = worker.sessionUpdateChain;
      await acceptedThrough;
      if (acceptedThrough === worker.sessionUpdateChain) {
        return;
      }
    }
  }

  private async handleSessionUpdate(worker: KimiWorker, notification: SessionNotification): Promise<void> {
    // The pipe is worker-owned, but ACP still carries an explicit session ID.
    // Child/late/foreign notifications cannot update this conversation merely
    // by arriving on the same transport.
    if (worker.removed || !worker.currentSessionId || notification.sessionId !== worker.currentSessionId) return;
    this.markActivity(worker);
    if (worker.hookRelayActive && this.hookRelayRuntime) {
      await withTimeout(
        this.hookRelayRuntime.drainAcceptedEvents(),
        SESSION_UPDATE_HOOK_DRAIN_TIMEOUT_MS,
        "Kimi Hook relay drain before ACP update timed out",
      ).catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
      });
    }
    if (worker.removed) {
      return;
    }
    if (this.isIgnoredKimiHookTurnActive(worker, Date.now())) {
      return;
    }
    const continuation = this.backgroundContinuationForUpdate(worker);
    if (continuation) {
      continuation.lastSeenAt = Date.now();
    }
    // Kimi forwards no ACP update for the turn that runs a queued prompt (its
    // reply is read from the wire): an update now belongs to another turn,
    // for example a review whose hold bound has passed.
    const pending = continuation || worker.pendingTurn?.awaitingQueuedTurn ? null : worker.pendingTurn;
    // Replayed history arrives with neither a foreground turn nor a retained
    // task-origin continuation, so it remains ignored. Kimi 0.33 can start a
    // synthetic task-origin turn after the foreground ACP prompt has returned;
    // those updates must be captured by the continuation instead of dropped.
    if (!pending && !continuation) {
      return;
    }
    const update = notification.update;
    const sessionId = worker.currentSessionId ?? notification.sessionId;
    if (pending && ["agent_message_chunk", "agent_thought_chunk", "plan", "tool_call", "tool_call_update"].includes(update.sessionUpdate)) {
      pending.engineActivity = true;
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      if (update.content.type !== "text" || !update.content.text) {
        return;
      }
      let text = update.content.text;
      if (continuation) {
        if (continuation.assistantBoundaryPending) {
          continuation.assistantBoundaryPending = false;
          const trailingNewlines = continuation.assistantText.match(/\n*$/)?.[0].length ?? 0;
          const normalizedText = text.startsWith(" ") ? text.slice(1) : text;
          text = `${"\n".repeat(Math.max(0, 2 - trailingNewlines))}${normalizedText}`;
        }
        continuation.assistantText += text;
        return;
      }
      if (!pending) {
        return;
      }
      if (pending.assistantBoundaryPending) {
        pending.assistantBoundaryPending = false;
        const trailingNewlines = pending.assistantText.match(/\n*$/)?.[0].length ?? 0;
        const normalizedText = text.startsWith(" ") ? text.slice(1) : text;
        text = `${"\n".repeat(Math.max(0, 2 - trailingNewlines))}${normalizedText}`;
      }
      pending.assistantText += text;
      pending.onProgress?.(pending.assistantText);
      this.queueEngineEvent(pending, {
        type: "assistant_text",
        text,
        delta: true,
        sessionId,
      });
      return;
    }

    if (update.sessionUpdate === "agent_thought_chunk") {
      if (pending && update.content.type === "text" && update.content.text) {
        this.queueEngineEvent(pending, {
          type: "thinking",
          text: update.content.text,
          sessionId,
        });
      }
      return;
    }

    if (update.sessionUpdate === "plan") {
      // Kimi publishes the committed checklist separately from the TodoList
      // call. Its arguments, tool receipt and turn end never imply item completion.
      if (pending) this.queueEngineEvent(pending, {
        type: "plan_update",
        todos: update.entries.map(({ content, status }) => ({ content, status })),
        sessionId,
      });
      return;
    }

    if (update.sessionUpdate === "tool_call") {
      if (continuation?.assistantText) {
        continuation.assistantBoundaryPending = true;
      } else if (pending?.assistantText) {
        pending.assistantBoundaryPending = true;
      }
      const existing = worker.tools.get(update.toolCallId);
      if (existing?.emittedResult) return;
      const state: KimiToolState = {
        ...existing,
        toolCallId: update.toolCallId,
        toolName: update.title || "Unknown tool",
        rawInput: update.rawInput ?? existing?.rawInput,
        rawOutput: update.rawOutput ?? existing?.rawOutput,
        latestContentText: toolContentText(update.content) ?? existing?.latestContentText,
        argumentText: (update.rawInput ?? existing?.rawInput) === undefined ? toolContentText(update.content) ?? existing?.argumentText : existing?.argumentText,
        content: update.content ?? existing?.content,
        terminalIds: new Set([...(existing?.terminalIds ?? []), ...(update.content?.flatMap(item => item.type === "terminal" ? [item.terminalId] : []) ?? [])]),
        emittedUse: existing?.emittedUse ?? false,
        emittedResult: false,
      };
      worker.tools.set(update.toolCallId, state);
      this.rememberDetachedQuestion(worker, state, pending, continuation);
      this.maybeEmitToolUse(worker, state);
      if (update.status !== "completed" && update.status !== "failed") this.emitToolProgress(worker, state);
      if (update.status === "completed" || update.status === "failed") {
        await this.emitToolResult(worker, state, update.status === "failed");
        worker.detachedQuestions.delete(update.toolCallId);
      }
      return;
    }

    if (update.sessionUpdate === "tool_call_update") {
      if (continuation?.assistantText) {
        continuation.assistantBoundaryPending = true;
      } else if (pending?.assistantText) {
        pending.assistantBoundaryPending = true;
      }
      const state = worker.tools.get(update.toolCallId)
        ?? worker.detachedQuestions.get(update.toolCallId)?.state
        ?? {
        toolCallId: update.toolCallId,
        toolName: update.title || "Unknown tool",
        emittedUse: false,
        emittedResult: false,
      };
      if (update.title) {
        state.toolName = state.toolName === "Unknown tool" ? update.title : state.toolName;
      }
      if (update.rawInput !== undefined) {
        state.rawInput = update.rawInput;
      }
      if (update.rawOutput !== undefined) {
        state.rawOutput = update.rawOutput;
      }
      if (update.content) {
        state.content = update.content;
        state.terminalIds ??= new Set();
        for (const item of update.content) if (item.type === "terminal") state.terminalIds.add(item.terminalId);
      }
      const contentText = toolContentText(update.content);
      if (contentText !== undefined) {
        state.latestContentText = contentText;
        if (state.rawInput === undefined) state.argumentText = contentText;
      }
      worker.tools.set(update.toolCallId, state);
      this.rememberDetachedQuestion(worker, state, pending, continuation);
      this.maybeEmitToolUse(worker, state);
      if (update.status !== "completed" && update.status !== "failed") this.emitToolProgress(worker, state);
      if (update.status === "completed" || update.status === "failed") {
        await this.emitToolResult(worker, state, update.status === "failed");
        worker.detachedQuestions.delete(update.toolCallId);
      }
    }
  }

  private backgroundContinuationForUpdate(worker: KimiWorker): KimiBackgroundContinuation | undefined {
    const activeTaskId = worker.activeHookTurn?.originKind === "task"
      ? worker.activeHookTurn.continuationTaskId
      : undefined;
    if (activeTaskId) {
      return worker.backgroundContinuations.get(activeTaskId);
    }
    if (worker.pendingTurn) {
      return undefined;
    }
    const candidates = [...worker.backgroundContinuations.values()].filter((entry) => !entry.activeTurnId);
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private rememberDetachedQuestion(
    worker: KimiWorker,
    state: KimiToolState,
    pending: PendingKimiTurn | null,
    continuation: KimiBackgroundContinuation | undefined,
  ): void {
    const rawInput = state.rawInput ?? maybeParseJson(state.latestContentText);
    if (!isBackgroundQuestionInput(state.toolName, rawInput)) {
      return;
    }
    state.rawInput ??= rawInput;
    const existing = worker.detachedQuestions.get(state.toolCallId);
    worker.detachedQuestions.set(state.toolCallId, {
      state,
      taskId: existing?.taskId,
      ownerTurnId: existing?.ownerTurnId ?? pending?.turnId,
      startedInTurnId: existing ? existing.startedInTurnId : kimiTaskStartTurn(pending, continuation),
      onEngineEvent: existing?.onEngineEvent
        ?? continuation?.onEngineEvent
        ?? pending?.onEngineEvent
        ?? worker.onEngineEvent,
      onApprovalRequest: existing?.onApprovalRequest
        ?? continuation?.onApprovalRequest
        ?? pending?.onApprovalRequest,
      lastSeenAt: Date.now(),
    });
  }

  private nestedTasksForContinuation(worker: KimiWorker, continuationTaskId: string): KimiBackgroundTask[] {
    return [...worker.backgroundTasks.values()].filter((task) => (
      task.taskId !== continuationTaskId && task.continuationTaskId === continuationTaskId
    ));
  }

  private hasInternalStageForContinuation(worker: KimiWorker, continuationTaskId: string): boolean {
    const nestedTasks = this.nestedTasksForContinuation(worker, continuationTaskId);
    return nestedTasks.length === 1 && nestedTasks[0]?.internalContinuationStage === true;
  }

  private attachNestedTaskToContinuation(
    worker: KimiWorker,
    task: KimiBackgroundTask,
    continuation: KimiBackgroundContinuation,
  ): void {
    if (task.taskId === continuation.taskId) {
      return;
    }
    const newlyAttached = task.continuationTaskId !== continuation.taskId;
    task.continuationTaskId = continuation.taskId;
    const nestedTasks = this.nestedTasksForContinuation(worker, continuation.taskId);
    if (!nestedTasks.includes(task)) {
      nestedTasks.push(task);
    }
    const wasInternalStage = task.internalContinuationStage === true;
    const isInternalStage = continuation.status === "completed" && nestedTasks.length === 1;
    if (isInternalStage) {
      task.internalContinuationStage = true;
      task.suppressUserDelivery = true;
    } else {
      // Failed-task retries and fan-out branches replace the current review;
      // they need their own later review and must not inherit internal-stage
      // suppression from the first child observed.
      for (const candidate of nestedTasks) {
        if (!candidate.internalContinuationStage) {
          continue;
        }
        candidate.internalContinuationStage = false;
        if (!candidate.ownerAgentId || candidate.ownerAgentId === "main") {
          candidate.suppressUserDelivery = undefined;
        }
      }
    }
    continuation.lastSeenAt = Date.now();

    // Text emitted before a nested detached stage is an intermediate status,
    // not the reviewed result that should eventually reach the user.
    if ((newlyAttached || !wasInternalStage) && isInternalStage) {
      continuation.assistantText = "";
      continuation.assistantBoundaryPending = false;
    }

    // A Stop hook can race the TaskStarted hook. Once a nested stage is known,
    // cancel only a successful terminal candidate; failures remain terminal.
    if (isInternalStage && continuation.pendingTerminal?.status === "completed") {
      continuation.pendingTerminal = undefined;
      if (continuation.terminalTimer) {
        clearTimeout(continuation.terminalTimer);
        continuation.terminalTimer = undefined;
      }
      const active = worker.activeHookTurn;
      if (active?.originKind === "task" && active.continuationTaskId === continuation.taskId) {
        continuation.activeTurnId = active.turnId;
      }
    }
    this.armKimiContinuationFallback(worker, continuation);
  }

  private backgroundContinuationTurnBusy(worker: KimiWorker): boolean {
    // An ignored duplicate review is still a turn Kimi runs: a prompt sent now
    // would be queued behind it and answered at once with an empty end_turn.
    return worker.backgroundContinuations.size > 0 || this.isIgnoredKimiHookTurnRunning(worker, Date.now());
  }

  /** Hold a foreground prompt until no Kimi-owned turn is running, and show
   * the hold as the existing background-review admission wait. */
  private async waitForKimiOwnedTurns(worker: KimiWorker, input: CodexUserMessageInput): Promise<void> {
    await this.refreshIgnoredKimiHookTurnFromWire(worker);
    // The worker can be removed during any await here. Nothing would release a
    // waiter added afterwards, so stop holding and let the turn report why the
    // worker is gone.
    if (worker.removed || !this.backgroundContinuationTurnBusy(worker)) {
      return;
    }
    // No turn is registered yet, so a stop reaches this hold only here: a
    // hung event delivery must not outlast it.
    const signal = input.abortSignal;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      if (!signal) return;
      onAbort = () => reject(new Error("Task was stopped by user"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    stopped.catch(() => undefined);
    const report = (status: "started" | "finished" | "cancelled") => Promise.race([this.emitEngineEvent(input.onEngineEvent, {
      type: "background_review_wait",
      status,
      sessionId: worker.currentSessionId ?? undefined,
      engine: "kimi",
    }), stopped]);
    try {
      try {
        await report("started");
        // Re-check after every wake-up: another review can start in the same
        // relay batch that completed the previous one.
        while (!worker.removed && this.backgroundContinuationTurnBusy(worker)) {
          await this.waitForBackgroundContinuation(worker, input.abortSignal);
        }
      } catch (error) {
        await report("cancelled").catch(() => undefined);
        throw error;
      }
      await report(worker.removed ? "cancelled" : "finished");
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  private async waitForBackgroundContinuation(worker: KimiWorker, abortSignal?: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const waiter: KimiBackgroundContinuationWaiter = { resolve, reject, abortSignal };
      if (abortSignal) {
        waiter.abortHandler = () => {
          worker.backgroundContinuationWaiters.delete(waiter);
          abortSignal.removeEventListener("abort", waiter.abortHandler!);
          reject(new Error("Task was stopped by user"));
        };
        if (abortSignal.aborted) {
          waiter.abortHandler();
          return;
        }
        abortSignal.addEventListener("abort", waiter.abortHandler, { once: true });
      }
      worker.backgroundContinuationWaiters.add(waiter);
      this.resolveBackgroundContinuationWaiters(worker);
    });
  }

  private resolveBackgroundContinuationWaiters(worker: KimiWorker): void {
    if (this.backgroundContinuationTurnBusy(worker)) {
      return;
    }
    for (const waiter of worker.backgroundContinuationWaiters) {
      if (waiter.abortSignal && waiter.abortHandler) {
        waiter.abortSignal.removeEventListener("abort", waiter.abortHandler);
      }
      waiter.resolve();
    }
    worker.backgroundContinuationWaiters.clear();
  }

  private rejectBackgroundContinuationWaiters(worker: KimiWorker, error: Error): void {
    for (const waiter of worker.backgroundContinuationWaiters) {
      if (waiter.abortSignal && waiter.abortHandler) {
        waiter.abortSignal.removeEventListener("abort", waiter.abortHandler);
      }
      waiter.reject(error);
    }
    worker.backgroundContinuationWaiters.clear();
  }

  private adoptKimiWorkflow(worker: KimiWorker, currentWorkflowId: string, workflowId: string): void {
    if (currentWorkflowId === workflowId) {
      return;
    }
    for (const task of worker.backgroundTasks.values()) {
      if (task.workflowId === currentWorkflowId) {
        task.workflowId = workflowId;
      }
    }
    for (const continuation of worker.backgroundContinuations.values()) {
      if (continuation.workflowId === currentWorkflowId) {
        continuation.workflowId = workflowId;
      }
    }
    for (const terminal of worker.terminalBackgroundTasks.values()) {
      if (terminal.workflowId === currentWorkflowId) {
        terminal.workflowId = workflowId;
      }
    }
  }

  private async hydrateKimiTaskOwnership(task: KimiBackgroundTask): Promise<void> {
    const ownership = await this.readBackgroundTaskOwnershipFn(
      this.engineHomePath,
      task.sessionId,
      task.taskId,
    ).catch(() => undefined);
    task.ownerAgentId ??= ownership?.ownerAgentId;
    task.subagentId ??= ownership?.subagentId;
  }

  private async promoteNestedMainTaskReview(
    task: KimiBackgroundTask,
    continuation?: KimiBackgroundContinuation,
  ): Promise<void> {
    if (!task.internalContinuationStage) {
      return;
    }
    await this.hydrateKimiTaskOwnership(task);
    if (task.ownerAgentId && task.ownerAgentId !== "main") {
      return;
    }

    // A nested process becomes the workflow successor when Kimi gives it its
    // own task-origin review. It must no longer inherit the parent's internal
    // delivery suppression.
    task.internalContinuationStage = false;
    task.continuationTaskId = undefined;
    task.suppressUserDelivery = undefined;
    if (continuation) {
      continuation.suppressUserDelivery = undefined;
    }
  }

  private async adoptNestedKimiTaskWorkflow(worker: KimiWorker, task: KimiBackgroundTask): Promise<void> {
    if (task.kind !== "process" && !task.taskId.startsWith("bash-")) {
      return;
    }
    await this.hydrateKimiTaskOwnership(task);
    if (!task.ownerAgentId || task.ownerAgentId === "main") {
      return;
    }

    // Process tasks spawned inside a subagent are implementation stages. The
    // owning agent's reviewed response is the user-facing result, regardless
    // of whether that agent itself runs in the foreground or background.
    task.suppressUserDelivery = true;

    const parentCandidates = [...worker.backgroundTasks.values()].filter((candidate) => (
      candidate !== task && candidate.kind === "agent"
    ));
    for (const candidate of parentCandidates) {
      if (!candidate.subagentId) {
        await this.hydrateKimiTaskOwnership(candidate);
      }
    }
    const parent = parentCandidates.find((candidate) => candidate.subagentId === task.ownerAgentId);
    if (!parent) {
      return;
    }

    this.adoptKimiWorkflow(worker, task.workflowId, parent.workflowId);
    task.workflowId = parent.workflowId;
    task.ownerTurnId = parent.ownerTurnId;
    task.startedInTurnId = parent.startedInTurnId;
    task.onEngineEvent = parent.onEngineEvent ?? task.onEngineEvent;
    task.onApprovalRequest = parent.onApprovalRequest ?? task.onApprovalRequest;
    task.continuationTaskId = parent.continuationTaskId;
  }

  private maybeEmitToolUse(worker: KimiWorker, state: KimiToolState): void {
    if (state.emittedResult || (state.emittedUse && state.emittedInput === state.rawInput && state.emittedName === state.toolName)) return;
    if (state.rawInput === undefined && state.toolName === "AskUserQuestion") {
      state.rawInput = maybeParseJson(state.latestContentText);
    }
    state.emittedUse = true;
    state.emittedInput = state.rawInput;
    state.emittedName = state.toolName;
    if (this.backgroundContinuationForUpdate(worker)) {
      return;
    }
    const pending = worker.pendingTurn;
    if (!pending) {
      return;
    }
    this.queueEngineEvent(pending, {
      type: "tool_use",
      toolName: state.toolName,
      toolInput: state.rawInput,
      toolUseId: state.toolCallId,
      sessionId: worker.currentSessionId ?? undefined,
    });
  }

  private emitToolProgress(worker: KimiWorker, state: KimiToolState): void {
    if (state.emittedResult || this.backgroundContinuationForUpdate(worker)) return;
    const pending = worker.pendingTurn;
    // Text that begins like a JSON object before the input is known may be the arguments being written; it is
    // not shown as progress. If it was output after all, the result still carries it.
    const text = typeof state.rawOutput === "string" ? state.rawOutput
      : state.rawInput === undefined && /^\s*\{/.test(state.latestContentText ?? "") ? undefined : kimiToolOutputText(state);
    if (!pending || !text || !text.startsWith(state.progressText ?? "")) return;
    const delta = text.slice(state.progressText?.length ?? 0);
    state.progressText = text;
    if (delta) this.queueEngineEvent(pending, { type: "tool_progress", toolUseId: state.toolCallId, text: delta, sessionId: worker.currentSessionId ?? undefined });
  }

  private async emitToolResult(worker: KimiWorker, state: KimiToolState, isError: boolean): Promise<void> {
    if (state.emittedResult) {
      return;
    }
    this.maybeEmitToolUse(worker, state);
    state.emittedResult = true;
    const evidence = { ...(state.terminalIds?.size === 1 ? state.terminalEvidence : {}), ...kimiToolEvidence(state.content, worker.terminals, state.terminalIds) };
    const output = stringifyOutput(state.rawOutput) ?? kimiToolOutputText(state) ?? evidence.output;
    await this.captureBackgroundTaskToolOutput(worker, state.toolName, output, isError);
    if (this.backgroundContinuationForUpdate(worker)) {
      return;
    }
    const pending = worker.pendingTurn;
    if (!pending) {
      return;
    }
    this.queueEngineEvent(pending, {
      type: "tool_result",
      toolUseId: state.toolCallId,
      toolName: state.toolName,
      ...evidence,
      output,
      isError: isError || evidence.exitCode !== undefined && evidence.exitCode !== 0,
      sessionId: worker.currentSessionId ?? undefined,
    });
  }

  private async captureBackgroundTaskToolOutput(
    worker: KimiWorker,
    toolName: string,
    output: string | undefined,
    isError = false,
  ): Promise<void> {
    // TaskStop and a successful WaitFor are authoritative terminal signals.
    // Other tool output is only a start fallback and still relies on the hook
    // relay for completion.
    if (!worker.hookRelayActive) {
      return;
    }
    const waitedTasks = isError ? null : parseKimiWaitForOutput(toolName, output);
    if (waitedTasks) {
      for (const waitedTask of waitedTasks) {
        await this.settleWaitForBackgroundTask(worker, waitedTask);
      }
      return;
    }
    const stopped = parseKimiStoppedTaskOutput(toolName, output);
    if (stopped) {
      await this.settleStoppedBackgroundTask(worker, stopped);
      return;
    }
    const metadata = parseKimiBackgroundTaskOutput(output);
    if (!metadata) {
      return;
    }
    const now = Date.now();
    if (this.isTerminalBackgroundTask(worker, metadata.taskId, now)) {
      return;
    }
    const continuation = this.backgroundContinuationForUpdate(worker);
    if (continuation) {
      continuation.lastSeenAt = now;
    }
    const existing = worker.backgroundTasks.get(metadata.taskId);
    if (existing?.terminalObserved) {
      return;
    }
    const task: KimiBackgroundTask = existing ?? {
      taskId: metadata.taskId,
      workflowId: continuation?.workflowId ?? metadata.taskId,
      sessionId: worker.currentSessionId ?? undefined,
      ownerTurnId: worker.pendingTurn?.turnId,
      startedInTurnId: kimiTaskStartTurn(worker.pendingTurn, continuation),
      onEngineEvent: continuation?.onEngineEvent ?? worker.pendingTurn?.onEngineEvent ?? worker.onEngineEvent,
      onApprovalRequest: continuation?.onApprovalRequest ?? worker.pendingTurn?.onApprovalRequest,
      startEmitted: false,
      lastSeenAt: now,
    };
    if (continuation) {
      this.adoptKimiWorkflow(worker, task.workflowId, continuation.workflowId);
    }
    task.description = metadata.description ?? task.description;
    task.subagentId = metadata.subagentId ?? task.subagentId;
    task.subagentName = metadata.subagentName ?? task.subagentName;
    task.kind = metadata.subagentName ? "agent" : task.kind;
    task.status = "running";
    task.lastSeenAt = now;
    task.onEngineEvent ??= continuation?.onEngineEvent ?? worker.pendingTurn?.onEngineEvent ?? worker.onEngineEvent;
    task.onApprovalRequest ??= continuation?.onApprovalRequest ?? worker.pendingTurn?.onApprovalRequest;
    task.workflowId = continuation?.workflowId ?? task.workflowId;
    task.ownerTurnId ??= worker.pendingTurn?.turnId;
    if (continuation) {
      this.attachNestedTaskToContinuation(worker, task, continuation);
    }
    worker.backgroundTasks.set(task.taskId, task);
    this.emitBackgroundTaskStarted(worker, task);
  }

  private async settleWaitForBackgroundTask(
    worker: KimiWorker,
    waitedTask: KimiWaitForTerminalTask,
  ): Promise<void> {
    const now = Date.now();
    const active = worker.activeHookTurn;
    if (active?.originKind === "task" && active.continuationTaskId === waitedTask.taskId) {
      const activeTask = worker.backgroundTasks.get(waitedTask.taskId);
      const activeContinuation = worker.backgroundContinuations.get(waitedTask.taskId);
      if (activeTask || activeContinuation) {
        if (activeTask) {
          activeTask.status = waitedTask.status;
          activeTask.description ??= waitedTask.description;
          activeTask.lastSeenAt = now;
        }
        if (activeContinuation) {
          activeContinuation.status = waitedTask.status;
          activeContinuation.summary ??= waitedTask.description;
          activeContinuation.lastSeenAt = now;
          this.armKimiContinuationFallback(worker, activeContinuation);
        }
        return;
      }
    }
    const existingTerminal = this.getTerminalBackgroundTask(worker, waitedTask.taskId, now);
    if (existingTerminal) {
      this.rememberTerminalBackgroundTask(worker, waitedTask.taskId, {
        startedInTurnId: existingTerminal.startedInTurnId,
        workflowId: existingTerminal.workflowId,
        sessionId: existingTerminal.sessionId,
        status: waitedTask.status,
        summary: waitedTask.description ?? existingTerminal.summary,
        onEngineEvent: existingTerminal.onEngineEvent,
        onApprovalRequest: existingTerminal.onApprovalRequest,
        taskOriginReviewStarted: true,
        suppressUserDelivery: true,
      });
      return;
    }
    const task = worker.backgroundTasks.get(waitedTask.taskId);
    const continuation = worker.backgroundContinuations.get(waitedTask.taskId);
    if (waitedTask.source === "completed_during_wait" && !task && !continuation) {
      return;
    }
    if (task?.notificationTimer) {
      clearTimeout(task.notificationTimer);
    }
    if (continuation?.fallbackTimer) {
      clearTimeout(continuation.fallbackTimer);
    }
    if (continuation?.terminalTimer) {
      clearTimeout(continuation.terminalTimer);
    }
    continuation?.approvalAbortController.abort();
    worker.backgroundTasks.delete(waitedTask.taskId);
    worker.backgroundContinuations.delete(waitedTask.taskId);
    if (active?.originKind === "task" && active.continuationTaskId === waitedTask.taskId) {
      this.markIgnoredKimiHookTurn(worker, active.turnId, now, active.terminalObserved);
      worker.activeHookTurn = undefined;
    }
    this.resolveBackgroundContinuationWaiters(worker);

    const sessionId = continuation?.sessionId ?? task?.sessionId ?? worker.currentSessionId ?? undefined;
    const summary = waitedTask.description ?? continuation?.summary ?? task?.description;
    const handler = continuation?.onEngineEvent
      ?? task?.onEngineEvent
      ?? worker.pendingTurn?.onEngineEvent
      ?? worker.onEngineEvent;
    const approvalHandler = continuation?.onApprovalRequest
      ?? task?.onApprovalRequest
      ?? worker.pendingTurn?.onApprovalRequest;
    this.rememberTerminalBackgroundTask(worker, waitedTask.taskId, {
      startedInTurnId: continuation?.startedInTurnId ?? task?.startedInTurnId,
      workflowId: continuation?.workflowId ?? task?.workflowId ?? waitedTask.taskId,
      sessionId,
      status: waitedTask.status,
      summary,
      onEngineEvent: handler,
      onApprovalRequest: approvalHandler,
      // WaitFor already delivered the terminal result to the active model turn;
      // a late synthetic task-origin turn would duplicate that delivery.
      taskOriginReviewStarted: true,
      suppressUserDelivery: true,
    });
    await this.emitEngineEvent(handler, {
      type: "task_notification",
      text: `${summary ?? "Kimi background task"}: ${waitedTask.status}; result collected by WaitFor in the active turn.`,
      sessionId,
      taskId: waitedTask.taskId,
      status: waitedTask.status,
      ...(summary ? { summary } : {}),
      suppressUserDelivery: true,
    });
  }

  private async settleStoppedBackgroundTask(
    worker: KimiWorker,
    stopped: { taskId: string; reason?: string },
  ): Promise<void> {
    for (const retry of worker.foregroundPlanOwner?.planRetries.values() ?? []) {
      if (retry.taskId === stopped.taskId) retry.controller.abort();
    }
    const task = worker.backgroundTasks.get(stopped.taskId);
    const continuation = worker.backgroundContinuations.get(stopped.taskId);
    if (
      !task
      && !continuation
      && this.isTerminalBackgroundTask(worker, stopped.taskId, Date.now())
    ) {
      return;
    }
    if (task?.notificationTimer) {
      clearTimeout(task.notificationTimer);
    }
    if (continuation?.fallbackTimer) {
      clearTimeout(continuation.fallbackTimer);
    }
    if (continuation?.terminalTimer) {
      clearTimeout(continuation.terminalTimer);
    }
    continuation?.approvalAbortController.abort();
    worker.backgroundTasks.delete(stopped.taskId);
    worker.backgroundContinuations.delete(stopped.taskId);
    if (worker.activeHookTurn?.continuationTaskId === stopped.taskId) {
      this.markIgnoredKimiHookTurn(worker, worker.activeHookTurn.turnId, Date.now(), worker.activeHookTurn.terminalObserved);
      worker.activeHookTurn = undefined;
    }
    this.resolveBackgroundContinuationWaiters(worker);

    const sessionId = continuation?.sessionId ?? task?.sessionId ?? worker.currentSessionId ?? undefined;
    const summary = continuation?.summary ?? task?.description;
    const handler = continuation?.onEngineEvent ?? task?.onEngineEvent ?? worker.onEngineEvent;
    const approvalHandler = continuation?.onApprovalRequest ?? task?.onApprovalRequest;
    this.rememberTerminalBackgroundTask(worker, stopped.taskId, {
      startedInTurnId: continuation?.startedInTurnId ?? task?.startedInTurnId,
      workflowId: continuation?.workflowId ?? task?.workflowId ?? stopped.taskId,
      sessionId,
      status: "cancelled",
      summary,
      onEngineEvent: handler,
      onApprovalRequest: approvalHandler,
      taskOriginReviewStarted: continuation?.taskOriginReviewStarted === true,
      suppressUserDelivery: continuation?.suppressUserDelivery ?? task?.suppressUserDelivery,
    });
    await this.emitEngineEvent(handler, {
      type: "task_notification",
      text: stopped.reason
        ? `${summary ?? "Kimi background task"} was stopped: ${stopped.reason}`
        : `${summary ?? "Kimi background task"} was stopped.`,
      sessionId,
      taskId: stopped.taskId,
      status: "cancelled",
      ...(summary ? { summary } : {}),
      suppressUserDelivery: true,
    });
  }

  private findWorkerForHook(sessionId: string): KimiWorker | undefined {
    const direct = this.workers.get(sessionId);
    if (direct?.currentSessionId === sessionId && !direct.removed) {
      return direct;
    }
    const seen = new Set<KimiWorker>();
    for (const worker of this.workers.values()) {
      if (seen.has(worker)) {
        continue;
      }
      seen.add(worker);
      if (!worker.removed && worker.currentSessionId === sessionId) {
        return worker;
      }
    }
    return undefined;
  }

  private async handleKimiTurnStarted(
    worker: KimiWorker,
    event: Extract<KimiHookEvent, { hookEventName: "TurnStarted" }>,
  ): Promise<void> {
    const pending = worker.pendingTurn;
    const queuedTurn = this.queuedKimiTurnOpen(worker);
    if (queuedTurn && queuedTurn.kimiTurnId !== event.turnId) {
      // While more input is queued Kimi runs no Stop hook; the next turn's
      // start is the end of the queued prompt's turn.
      this.endQueuedKimiTurn(queuedTurn, { status: "completed" });
    }
    if (event.originKind !== "task") {
      // Kimi runs its queue in order: the first turn with an abandoned prompt's
      // text is that prompt's, even when a waiting message has the same text.
      const abandoned = worker.abandonedQueuedPrompts.findIndex((text) => kimiPromptMatches(event.prompt, text));
      if (abandoned >= 0) worker.abandonedQueuedPrompts.splice(abandoned, 1);
      const ownPrompt = Boolean(abandoned < 0 && pending && pending.kimiTurnId === undefined
        && kimiPromptMatches(event.prompt, pending.promptText));
      this.clearIgnoredKimiHookTurn(worker);
      if (worker.activeHookTurn?.originKind === "task") {
        const previous = worker.activeHookTurn.continuationTaskId
          ? worker.backgroundContinuations.get(worker.activeHookTurn.continuationTaskId)
          : undefined;
        if (previous) {
          await this.finishKimiBackgroundContinuation(worker, previous, { status: "completed" });
        }
      }
      const terminalAlreadyArrived = Boolean(this.takePendingKimiHookTerminal(worker));
      worker.activeHookTurn = terminalAlreadyArrived
        ? undefined
        : { turnId: event.turnId, originKind: event.originKind };
      if (pending && ownPrompt) {
        pending.kimiTurnId = event.turnId;
        if (event.originKind === "user") {
          worker.foregroundPlanOwner = pending.onEngineEvent
            ? {
                reader: new KimiContinuationPlanReader(event.turnId), onEngineEvent: pending.onEngineEvent,
                abortSignal: pending.abortSignal, planRetries: new Map(),
              }
            : undefined;
        }
        pending.notifyKimiTurn?.();
      }
      worker.tools.clear();
      return;
    }

    const promptMetadata = parseKimiTaskTurnPrompt(event.prompt);
    const explicitTaskIds = [...new Set(
      [promptMetadata.taskId, event.originTaskId, event.originName].filter((id): id is string => Boolean(id)),
    )];
    const unmatchedContinuations = [...worker.backgroundContinuations.values()]
      .filter((entry) => !entry.activeTurnId);
    const matchedOriginName = event.originName && (
      worker.backgroundTasks.has(event.originName)
      || worker.backgroundContinuations.has(event.originName)
    ) ? event.originName : undefined;
    const wireCandidateIds = [...new Set([
      ...worker.backgroundTasks.keys(),
      ...worker.backgroundContinuations.keys(),
      ...worker.terminalBackgroundTasks.keys(),
    ])];
    const recoveredTaskId = promptMetadata.taskId || event.originTaskId || matchedOriginName
      ? undefined
      : await this.resolveTaskOriginFn(this.engineHomePath, event.sessionId, wireCandidateIds)
        .catch(() => undefined);
    const unmatchedTasks = [...worker.backgroundTasks.values()].filter((entry) => (
      !worker.backgroundContinuations.has(entry.taskId)
    ));
    const taskId = promptMetadata.taskId
      ?? event.originTaskId
      ?? matchedOriginName
      ?? recoveredTaskId
      ?? (unmatchedContinuations.length === 1 ? unmatchedContinuations[0].taskId : undefined)
      ?? (unmatchedTasks.length === 1 ? unmatchedTasks[0].taskId : undefined)
      ?? `kimi-task-turn-${event.turnId}`;
    const now = Date.now();
    const resurrectionProbe = [...new Set([...explicitTaskIds, taskId])];
    const lateTerminal = resurrectionProbe
      .map((id) => ({ id, terminal: this.getTerminalBackgroundTask(worker, id, now) }))
      .find(({ id, terminal }) => terminal && !worker.backgroundContinuations.has(id));
    if (lateTerminal?.terminal) {
      const activeTaskId = worker.activeHookTurn?.originKind === "task"
        ? worker.activeHookTurn.continuationTaskId
        : undefined;
      if (
        lateTerminal.terminal.status === "cancelled"
        || lateTerminal.terminal.taskOriginReviewStarted
        || (activeTaskId && activeTaskId !== lateTerminal.id)
      ) {
        this.markIgnoredKimiHookTurn(worker, event.turnId, now);
        return;
      }

      // The raw Notification fallback may have already been delivered, but a
      // later synthetic review still owns its ACP text. Restore only the
      // continuation route (not the completed task entry), so the final review
      // is delivered as a follow-up without emitting another start event.
      lateTerminal.terminal.taskOriginReviewStarted = true;
      lateTerminal.terminal.terminalAt = now;
      const continuation: KimiBackgroundContinuation = {
        taskId: lateTerminal.id,
        workflowId: lateTerminal.terminal.workflowId,
        sessionId: event.sessionId ?? lateTerminal.terminal.sessionId,
        status: promptMetadata.status ?? lateTerminal.terminal.status,
        summary: lateTerminal.terminal.summary,
        lastSeenAt: now,
        onEngineEvent: lateTerminal.terminal.onEngineEvent ?? worker.onEngineEvent,
        onApprovalRequest: lateTerminal.terminal.onApprovalRequest,
        approvalAbortController: new AbortController(),
        assistantText: "",
        assistantBoundaryPending: false,
        activeTurnId: event.turnId,
        reviewTurnId: event.turnId,
        taskOriginReviewStarted: true,
        lateAfterFallback: true,
        startedInTurnId: lateTerminal.terminal.startedInTurnId,
        suppressUserDelivery: lateTerminal.terminal.suppressUserDelivery,
      };
      worker.backgroundContinuations.set(lateTerminal.id, continuation);
      this.clearIgnoredKimiHookTurn(worker);
      worker.activeHookTurn = {
        turnId: event.turnId,
        originKind: event.originKind,
        continuationTaskId: lateTerminal.id,
      };
      worker.tools.clear();
      const pendingTerminal = this.takePendingKimiHookTerminal(worker);
      if (pendingTerminal) {
        this.scheduleKimiContinuationFinish(worker, continuation, pendingTerminal);
      } else {
        this.armKimiContinuationFallback(worker, continuation);
      }
      return;
    }

    const existingContinuation = worker.backgroundContinuations.get(taskId);
    if (worker.activeHookTurn?.originKind === "task") {
      const activeTaskId = worker.activeHookTurn.continuationTaskId;
      const previous = activeTaskId
        ? worker.backgroundContinuations.get(activeTaskId)
        : undefined;
      if (worker.activeHookTurn.turnId === event.turnId || (previous && activeTaskId === taskId)) {
        if (previous) {
          previous.lastSeenAt = now;
          this.armKimiContinuationFallback(worker, previous);
        }
        return;
      }
      if (previous) {
        await this.finishKimiBackgroundContinuation(worker, previous, { status: "completed" });
      }
    }
    const sourceTask = worker.backgroundTasks.get(taskId) ?? {
      taskId,
      workflowId: taskId,
      sessionId: event.sessionId,
      onEngineEvent: worker.onEngineEvent,
      startEmitted: false,
      lastSeenAt: Date.now(),
    };
    sourceTask.sessionId ??= event.sessionId;
    sourceTask.status = promptMetadata.status ?? sourceTask.status;
    sourceTask.lastSeenAt = Date.now();
    sourceTask.onEngineEvent ??= worker.onEngineEvent;
    worker.backgroundTasks.set(taskId, sourceTask);
    this.emitBackgroundTaskStarted(worker, sourceTask);
    await this.promoteNestedMainTaskReview(sourceTask, existingContinuation);

    const continuation = existingContinuation ?? worker.backgroundContinuations.get(taskId) ?? {
      taskId,
      workflowId: sourceTask.workflowId,
      sessionId: event.sessionId,
      status: promptMetadata.status,
      summary: sourceTask.description,
      lastSeenAt: Date.now(),
      onEngineEvent: sourceTask.onEngineEvent ?? worker.onEngineEvent,
      onApprovalRequest: sourceTask.onApprovalRequest,
      approvalAbortController: new AbortController(),
      assistantText: "",
      assistantBoundaryPending: false,
    };
    this.adoptKimiWorkflow(worker, continuation.workflowId, sourceTask.workflowId);
    continuation.workflowId = sourceTask.workflowId;
    continuation.sessionId ??= event.sessionId;
    continuation.status ??= promptMetadata.status;
    continuation.summary ??= sourceTask.description;
    continuation.lastSeenAt = Date.now();
    continuation.onEngineEvent ??= sourceTask.onEngineEvent ?? worker.onEngineEvent;
    continuation.onApprovalRequest ??= sourceTask.onApprovalRequest;
    continuation.startedInTurnId ??= sourceTask.startedInTurnId;
    continuation.activeTurnId = event.turnId;
    continuation.reviewTurnId = event.turnId;
    continuation.taskOriginReviewStarted = true;
    continuation.suppressUserDelivery ||= sourceTask.suppressUserDelivery;
    if (continuation.fallbackTimer) {
      clearTimeout(continuation.fallbackTimer);
      continuation.fallbackTimer = undefined;
    }
    worker.backgroundContinuations.set(taskId, continuation);
    this.clearIgnoredKimiHookTurn(worker);
    worker.activeHookTurn = {
      turnId: event.turnId,
      originKind: event.originKind,
      continuationTaskId: taskId,
    };
    worker.tools.clear();

    const pendingTerminal = this.takePendingKimiHookTerminal(worker);
    if (pendingTerminal) {
      this.scheduleKimiContinuationFinish(worker, continuation, pendingTerminal);
    } else {
      this.armKimiContinuationFallback(worker, continuation);
    }
  }

  private takePendingKimiHookTerminal(worker: KimiWorker): KimiHookTerminal | undefined {
    const pending = worker.pendingHookTerminal;
    worker.pendingHookTerminal = undefined;
    if (!pending || Date.now() - pending.receivedAt > PENDING_HOOK_TERMINAL_TTL_MS) {
      return undefined;
    }
    return pending.terminal;
  }

  private pruneIgnoredKimiHookTerminals(worker: KimiWorker, now: number): void {
    while (
      worker.ignoredHookTerminalStarts.length > 0
      && now - worker.ignoredHookTerminalStarts[0] > PENDING_HOOK_TERMINAL_TTL_MS
    ) {
      worker.ignoredHookTerminalStarts.shift();
    }
  }

  private markIgnoredKimiHookTurn(worker: KimiWorker, turnId: string, now: number, terminalObserved = false): void {
    this.pruneIgnoredKimiHookTerminals(worker, now);
    // An already handled terminal must not leave a second expectation that
    // would consume the next live turn's Stop, including an internal stage.
    // Stop/StopFailure can also arrive before TurnStarted. If one is already
    // buffered, it belongs to this ignored tombstoned turn and must not be
    // inherited by the next live continuation. Either way this turn is over.
    if (terminalObserved || this.takePendingKimiHookTerminal(worker)) {
      worker.ignoredHookTurn = { turnId, startedAt: now, endedAt: now };
      this.resolveBackgroundContinuationWaiters(worker);
      return;
    }
    worker.ignoredHookTurn = { turnId, startedAt: now };
    worker.ignoredHookTerminalStarts.push(now);
    // A prompt_only turn ends at once without any Stop hook; only the wire
    // records it, so check soon instead of after the full fallback grace.
    this.armKimiTurnWatch(worker, this.hookTerminalGraceMs);
  }

  private clearIgnoredKimiHookTurn(worker: KimiWorker): void {
    worker.ignoredHookTurn = undefined;
    this.resolveBackgroundContinuationWaiters(worker);
  }

  private consumeIgnoredKimiHookTerminal(worker: KimiWorker): boolean {
    this.pruneIgnoredKimiHookTerminals(worker, Date.now());
    if (worker.ignoredHookTerminalStarts.length === 0) {
      return false;
    }
    worker.ignoredHookTerminalStarts.shift();
    if (worker.ignoredHookTerminalStarts.length === 0) {
      this.clearIgnoredKimiHookTurn(worker);
    }
    return true;
  }

  /** The ignored turn still owns ACP updates: it runs, or ended moments ago. */
  private isIgnoredKimiHookTurnActive(worker: KimiWorker, now: number): boolean {
    const ignored = worker.ignoredHookTurn;
    if (!ignored) {
      return false;
    }
    // A running turn ends with its own terminal hook, the next TurnStarted or
    // its wire record, not after a fixed few seconds; the bound covers lost hooks.
    const expired = ignored.endedAt !== undefined
      ? now - ignored.endedAt > PENDING_HOOK_TERMINAL_TTL_MS
      : now - ignored.startedAt > this.taskTurnHoldSafetyMs;
    if (expired) {
      this.clearIgnoredKimiHookTurn(worker);
      return false;
    }
    return true;
  }

  private isIgnoredKimiHookTurnRunning(worker: KimiWorker, now: number): boolean {
    return this.isIgnoredKimiHookTurnActive(worker, now) && worker.ignoredHookTurn?.endedAt === undefined;
  }

  private async refreshIgnoredKimiHookTurnFromWire(worker: KimiWorker): Promise<void> {
    const ignored = worker.ignoredHookTurn;
    const sessionId = worker.currentSessionId;
    if (!ignored || !sessionId || !this.isIgnoredKimiHookTurnRunning(worker, Date.now())) {
      return;
    }
    const ended = await readKimiTurnEndFromWire(this.engineHomePath, sessionId, ignored.turnId).catch(() => undefined);
    if (ended && worker.ignoredHookTurn === ignored) {
      this.clearIgnoredKimiHookTurn(worker);
    }
  }

  /** A queued prompt's started turn that has not been seen to end yet. */
  private queuedKimiTurnOpen(worker: KimiWorker): PendingKimiTurn | undefined {
    const pending = worker.pendingTurn;
    return pending?.awaitingQueuedTurn && pending.kimiTurnId !== undefined && !pending.kimiTurnTerminal
      ? pending
      : undefined;
  }

  /** A queued prompt with a real prompt id whose turn has not been seen to start yet. */
  private queuedKimiPromptUnstarted(worker: KimiWorker): PendingKimiTurn | undefined {
    const pending = worker.pendingTurn;
    return pending?.awaitingQueuedTurn && pending.kimiTurnId === undefined && pending.queuedPromptId !== undefined && pending.queuedPromptId !== "queued"
      ? pending
      : undefined;
  }

  /** Poll the wire for Kimi-owned turns that can end without any hook. */
  private armKimiTurnWatch(worker: KimiWorker, delayMs = this.backgroundContinuationGraceMs): void {
    if (worker.kimiTurnWatchTimer || worker.removed || this.backgroundContinuationGraceMs <= 0) {
      return;
    }
    worker.kimiTurnWatchTimer = setTimeout(() => {
      worker.kimiTurnWatchTimer = undefined;
      void this.checkKimiTurnWatch(worker).catch((error: unknown) => {
        console.error(`Kimi turn watch failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, Math.max(0, delayMs));
    worker.kimiTurnWatchTimer.unref?.();
  }

  private async checkKimiTurnWatch(worker: KimiWorker): Promise<void> {
    if (worker.removed) {
      return;
    }
    await this.refreshIgnoredKimiHookTurnFromWire(worker);
    const sessionId = worker.currentSessionId;
    // A lost or unmatched TurnStarted hook must not leave the queued prompt
    // waiting: Kimi's own record names the turn that runs this prompt id.
    const unstarted = this.queuedKimiPromptUnstarted(worker);
    if (unstarted && sessionId) {
      const turnId = await readKimiTurnIdForPromptFromWire(this.engineHomePath, sessionId, unstarted.queuedPromptId!).catch(() => undefined);
      if (turnId !== undefined && this.queuedKimiPromptUnstarted(worker) === unstarted) {
        unstarted.kimiTurnId = turnId;
        unstarted.notifyKimiTurn?.();
      }
    }
    const pending = this.queuedKimiTurnOpen(worker);
    if (pending && sessionId) {
      const ended = await readKimiTurnEndFromWire(this.engineHomePath, sessionId, pending.kimiTurnId!).catch(() => undefined);
      if (ended && this.queuedKimiTurnOpen(worker) === pending) {
        this.endQueuedKimiTurn(pending, ended.reason === undefined || ended.reason === "completed"
          ? { status: "completed" }
          : { status: "failed", errorText: `Kimi ended the queued message's turn: ${ended.reason}.` });
      }
    }
    if (this.isIgnoredKimiHookTurnRunning(worker, Date.now()) || this.queuedKimiTurnOpen(worker) || this.queuedKimiPromptUnstarted(worker)) {
      this.armKimiTurnWatch(worker);
    }
  }

  private async handleKimiHookTerminal(worker: KimiWorker, terminal: KimiHookTerminal): Promise<void> {
    const pending = worker.pendingTurn;
    if (
      pending?.promptReturned
      && pending.kimiTurnId !== undefined
      && !pending.kimiTurnTerminal
      && worker.activeHookTurn?.turnId === pending.kimiTurnId
    ) {
      // The prompt's own turn ended after its ACP request had already returned.
      worker.activeHookTurn = undefined;
      this.endQueuedKimiTurn(pending, terminal);
      return;
    }
    if (this.consumeIgnoredKimiHookTerminal(worker)) {
      return;
    }
    const active = worker.activeHookTurn;
    if (!active) {
      if (this.isIgnoredKimiHookTurnRunning(worker, Date.now())) {
        // No other turn can own this terminal: it ends the running ignored turn.
        worker.ignoredHookTerminalStarts.length = 0;
        this.clearIgnoredKimiHookTurn(worker);
        return;
      }
      worker.pendingHookTerminal = { terminal, receivedAt: Date.now() };
      return;
    }
    active.terminalObserved = true;
    if (active.originKind !== "task" || !active.continuationTaskId) {
      worker.activeHookTurn = undefined;
      return;
    }
    const continuation = worker.backgroundContinuations.get(active.continuationTaskId);
    if (continuation) {
      if (terminal.status === "completed" && this.hasInternalStageForContinuation(worker, continuation.taskId)) {
        continuation.lastSeenAt = Date.now();
        continuation.activeTurnId = active.turnId;
        this.armKimiContinuationFallback(worker, continuation);
        return;
      }
      this.scheduleKimiContinuationFinish(worker, continuation, terminal);
    } else {
      worker.activeHookTurn = undefined;
    }
  }

  private scheduleKimiContinuationFinish(
    worker: KimiWorker,
    continuation: KimiBackgroundContinuation,
    terminal: KimiHookTerminal,
  ): void {
    if (worker.activeHookTurn?.continuationTaskId === continuation.taskId) {
      worker.activeHookTurn.terminalObserved = true;
    }
    continuation.activeTurnId = undefined;
    continuation.lastSeenAt = Date.now();
    continuation.pendingTerminal = terminal;
    if (continuation.terminalTimer) {
      clearTimeout(continuation.terminalTimer);
    }
    if (this.hookTerminalGraceMs <= 0) {
      continuation.terminalTimer = undefined;
      this.finishKimiContinuationAfterSessionUpdates(worker, continuation, terminal);
      return;
    }
    continuation.terminalTimer = setTimeout(() => {
      continuation.terminalTimer = undefined;
      const pendingTerminal = continuation.pendingTerminal;
      if (!pendingTerminal) {
        return;
      }
      this.finishKimiContinuationAfterSessionUpdates(worker, continuation, pendingTerminal);
    }, this.hookTerminalGraceMs);
    continuation.terminalTimer.unref?.();
  }

  private finishKimiContinuationAfterSessionUpdates(
    worker: KimiWorker,
    continuation: KimiBackgroundContinuation,
    terminal: KimiHookTerminal,
  ): void {
    // ACP text and the independent Stop Hook can arrive in either order. Queue
    // terminal delivery behind every accepted ACP update so finishing cannot
    // clear the continuation route while its final text is being dispatched.
    void this.drainKimiSessionUpdates(worker).then(async () => {
      if (
        worker.backgroundContinuations.get(continuation.taskId) !== continuation
        || continuation.pendingTerminal !== terminal
      ) {
        return;
      }
      continuation.pendingTerminal = undefined;
      await this.finishKimiBackgroundContinuation(worker, continuation, terminal);
    }).catch((error: unknown) => {
      console.error(`Kimi continuation drain failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private armKimiContinuationFallback(worker: KimiWorker, continuation: KimiBackgroundContinuation): void {
    if (continuation.fallbackTimer || this.backgroundContinuationGraceMs <= 0) {
      return;
    }
    continuation.fallbackTimer = setTimeout(() => {
      continuation.fallbackTimer = undefined;
      void this.finishKimiContinuationAfterRelayDrain(worker, continuation);
    }, this.backgroundContinuationGraceMs);
    continuation.fallbackTimer.unref?.();
  }

  private async finishKimiContinuationAfterRelayDrain(
    worker: KimiWorker,
    continuation: KimiBackgroundContinuation,
  ): Promise<void> {
    if (this.hookRelayRuntime) {
      await withTimeout(
        this.hookRelayRuntime.drainAcceptedEvents(),
        HOOK_RELAY_DRAIN_TIMEOUT_MS,
        "Kimi Hook relay drain timed out",
      ).catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
      });
    }
    if (!worker.backgroundContinuations.has(continuation.taskId)) {
      return;
    }
    if (worker.pendingTurn) {
      this.armKimiContinuationFallback(worker, continuation);
      return;
    }
    const activeHookTurn = worker.activeHookTurn;
    if (activeHookTurn) {
      const ownsActiveReview = activeHookTurn.originKind === "task"
        && activeHookTurn.continuationTaskId === continuation.taskId;
      if (!ownsActiveReview) {
        this.armKimiContinuationFallback(worker, continuation);
        return;
      }
      // The native store can commit progress while this review is still open.
      // Reuse this continuation's existing wire check to surface those writes.
      void this.publishKimiContinuationPlans(worker, continuation, true).catch(() => undefined);
      if (this.hasInternalStageForContinuation(worker, continuation.taskId)) {
        this.armKimiContinuationFallback(worker, continuation);
        return;
      }

      const reviewSessionId = continuation.sessionId ?? worker.currentSessionId;
      const reviewTurnId = continuation.reviewTurnId ?? continuation.activeTurnId;
      const recoveredReview = reviewSessionId && reviewTurnId
        ? await this.readTaskReviewTextFn(
            this.engineHomePath,
            reviewSessionId,
            continuation.taskId,
            reviewTurnId,
          ).catch(() => undefined)
        : undefined;
      if (recoveredReview === undefined) {
        // The review may be in a long silent tool call. Keep waiting until the
        // wire itself records turn.ended; elapsed time alone is not terminal.
        this.armKimiContinuationFallback(worker, continuation);
        return;
      }
      if (!continuation.assistantText.trim() && recoveredReview.trim()) {
        continuation.assistantText = recoveredReview;
      }
      await this.finishKimiBackgroundContinuation(worker, continuation, {
        status: continuation.status === "failed" ? "failed" : "completed",
      });
      return;
    }
    const pendingTerminal = this.takePendingKimiHookTerminal(worker);
    await this.finishKimiBackgroundContinuation(worker, continuation, pendingTerminal ?? {
      status: continuation.status === "failed" ? "failed" : "completed",
    });
  }

  private async publishKimiContinuationPlans(
    worker: KimiWorker,
    continuation: KimiBackgroundContinuation,
    activeReview = false,
  ): Promise<void> {
    const owner = worker.foregroundPlanOwner;
    const sessionId = worker.currentSessionId;
    const reviewId = continuation.reviewTurnId;
    const order = Number(reviewId);
    if (!owner || !sessionId || !reviewId || !Number.isSafeInteger(order) || order <= 0
      || (continuation.sessionId && continuation.sessionId !== sessionId)) return;
    const retry = activeReview ? undefined : new AbortController();
    if (retry && owner.planRetries.has(reviewId)) return;
    const stillOwned = () => !worker.removed && worker.currentSessionId === sessionId && worker.foregroundPlanOwner === owner
      && !owner.abortSignal?.aborted && !retry?.signal.aborted && order >= (owner.publishedPlan?.review ?? 0)
      && (!activeReview || (worker.activeHookTurn?.turnId === reviewId && worker.activeHookTurn.continuationTaskId === continuation.taskId
        && !worker.activeHookTurn.terminalObserved && worker.backgroundContinuations.get(continuation.taskId) === continuation));
    if (!stillOwned()) return;
    if (retry) owner.planRetries.set(reviewId, { taskId: continuation.taskId, controller: retry });
    try {
      for (const ms of activeReview ? [0] : KIMI_PLAN_RETRY_DELAYS_MS) {
        if (!stillOwned()) return;
        if (ms) await delay(ms, undefined, { ref: false, signal: retry?.signal });
        if (!stillOwned()) return;
        const wirePaths = await listKimiSessionWirePaths(this.engineHomePath, sessionId);
        if (!stillOwned()) return;
        const observed = await owner.reader.read(wirePaths, reviewId, continuation.taskId, activeReview);
        for (const [index, todos] of observed.snapshots.entries()) {
          if (!stillOwned()) return;
          const published = owner.publishedPlan;
          if (published?.review === order && index < published.snapshots) continue;
          // The periodic read and terminal read can overlap. Claim each
          // committed snapshot before awaiting delivery.
          owner.publishedPlan = { review: order, snapshots: index + 1 };
          await this.emitEngineEvent(owner.onEngineEvent, { type: "plan_update", continuation: true, todos, sessionId });
        }
        if (observed.state !== "pending") return;
      }
    } finally {
      if (retry) owner.planRetries.delete(reviewId);
    }
  }

  private async finishKimiBackgroundContinuation(
    worker: KimiWorker,
    continuation: KimiBackgroundContinuation,
    terminal: KimiHookTerminal,
  ): Promise<void> {
    if (worker.backgroundContinuations.get(continuation.taskId) !== continuation) {
      return;
    }
    if (continuation.fallbackTimer) {
      clearTimeout(continuation.fallbackTimer);
      continuation.fallbackTimer = undefined;
    }
    if (continuation.terminalTimer) {
      clearTimeout(continuation.terminalTimer);
      continuation.terminalTimer = undefined;
    }
    continuation.pendingTerminal = undefined;
    continuation.approvalAbortController.abort();
    worker.backgroundContinuations.delete(continuation.taskId);
    if (worker.activeHookTurn?.continuationTaskId === continuation.taskId) {
      worker.activeHookTurn = undefined;
    }
    this.resolveBackgroundContinuationWaiters(worker);

    const sourceTask = worker.backgroundTasks.get(continuation.taskId);
    if (sourceTask?.notificationTimer) {
      clearTimeout(sourceTask.notificationTimer);
    }
    worker.backgroundTasks.delete(continuation.taskId);

    const intermediate = [...worker.backgroundTasks.values()].some((task) => (
      task.workflowId === continuation.workflowId
    )) || [...worker.backgroundContinuations.values()].some((candidate) => (
      candidate.workflowId === continuation.workflowId
    ));
    // The underlying task's own completion survives a failed or timed-out
    // REVIEW turn: the result was already captured (continuation.rawText), so
    // a lost Stop hook or the safety timeout degrades to "deliver what we
    // have, with a note" — never to "failed" with the real output dropped.
    const finalStatus = continuation.status === "failed"
      ? "failed"
      : terminal.status === "failed" && !(terminal.safetyExpiry && continuation.status === "completed")
        ? "failed"
        : "completed";
    const streamedAssistantText = continuation.assistantText.trim();
    let capturedText = continuation.rawText?.trim() || "";
    const deliverySessionId = continuation.sessionId ?? sourceTask?.sessionId ?? worker.currentSessionId ?? undefined;
    const deliveryHandler = continuation.onEngineEvent ?? sourceTask?.onEngineEvent ?? worker.onEngineEvent;
    const deliveryApprovalHandler = continuation.onApprovalRequest ?? sourceTask?.onApprovalRequest;
    const deliverySummary = continuation.summary ?? sourceTask?.description;
    const suppressUserDelivery = continuation.suppressUserDelivery || sourceTask?.suppressUserDelivery;
    this.rememberTerminalBackgroundTask(worker, continuation.taskId, {
      startedInTurnId: continuation.startedInTurnId ?? sourceTask?.startedInTurnId,
      workflowId: continuation.workflowId,
      sessionId: deliverySessionId,
      status: finalStatus,
      summary: deliverySummary,
      onEngineEvent: deliveryHandler,
      onApprovalRequest: deliveryApprovalHandler,
      taskOriginReviewStarted: continuation.taskOriginReviewStarted === true,
      suppressUserDelivery,
    });
    // Stop can arrive before the wire commits the final snapshot. Retry in
    // the background; completing it must never hold report or file delivery.
    if (terminal.status === "completed" && continuation.status !== "cancelled" && sourceTask?.status !== "cancelled") {
      void this.publishKimiContinuationPlans(worker, continuation).catch(() => undefined);
    }
    const recoveredAssistantText = continuation.taskOriginReviewStarted
      && deliverySessionId
      && continuation.reviewTurnId
      ? await this.readTaskReviewTextFn(
        this.engineHomePath,
        deliverySessionId,
        continuation.taskId,
        continuation.reviewTurnId,
      ).catch(() => undefined)
      : undefined;
    const assistantText = recoveredAssistantText?.trim() || streamedAssistantText;
    if (continuation.lateAfterFallback && !assistantText && !capturedText && !terminal.errorText?.trim() && !terminal.note) {
      return;
    }
    // Kimi can start the review of a command without ever sending that task's own Notification hook (seen with
    // 2.7.2 when the command ends while another turn runs), and the review can end on a tool call when the next
    // notification takes over. Then nothing was read and nothing was said, while what the command printed is
    // on disk. A person is about to read this notice: give them the end of that output.
    if (!capturedText && !assistantText && !intermediate && !suppressUserDelivery
      && (sourceTask?.kind === "process" || continuation.taskId.startsWith("bash-"))) {
      capturedText = kimiOutputTail(await this.readBackgroundTaskOutputFn(this.engineHomePath, deliverySessionId, continuation.taskId).catch(() => undefined));
    }
    const bodyText = terminal.status === "failed"
      ? [...new Set([capturedText, assistantText].filter(Boolean))].join("\n\n")
      : assistantText || capturedText;
    const content = [bodyText, terminal.errorText?.trim()]
      .filter(Boolean)
      .join("\n\n");
    // With nothing to show, the App writes the line itself in the reader's language (reason "no_result",
    // next to the task's name). The text is only the name: engine-side English is never put before a person.
    const text = !content ? deliverySummary ?? "Kimi background task"
      : finalStatus === "completed" ? await appendSavedArtifactDeliveryTags(content, worker.workspacePath) : content;
    await this.emitEngineEvent(deliveryHandler, {
      type: "task_notification",
      text,
      ...(content ? {} : { reason: "no_result" as const }),
      ...(terminal.note ? { note: terminal.note } : {}),
      sessionId: deliverySessionId,
      taskId: continuation.taskId,
      status: finalStatus,
      origin: kimiNotificationOrigin(continuation.startedInTurnId ?? sourceTask?.startedInTurnId),
      ...(deliverySummary ? { summary: deliverySummary } : {}),
      ...(intermediate || suppressUserDelivery ? { suppressUserDelivery: true } : {}),
    });
  }

  private async handleKimiHookEvent(event: KimiHookEvent): Promise<void> {
    const worker = this.findWorkerForHook(event.sessionId);
    if (!worker) {
      return;
    }
    this.markActivity(worker);
    if (event.hookEventName === "PreCompact" || event.hookEventName === "PostCompact") {
      // Hooks include an exact native session. Without a live foreground owner
      // (or during a task-origin continuation), never update a newer request.
      const pending = worker.pendingTurn;
      if (!pending || worker.activeHookTurn?.originKind === "task" || this.isIgnoredKimiHookTurnActive(worker, Date.now())
        || event.turnId && worker.activeHookTurn?.turnId !== event.turnId) return;
      if (event.hookEventName === "PreCompact" && !pending.compactionId) {
        pending.compactionId = randomUUID();
        this.queueEngineEvent(pending, { type: "context_compaction", id: pending.compactionId, status: "started", sessionId: event.sessionId });
      } else if (event.hookEventName === "PostCompact" && pending.compactionId) {
        this.queueEngineEvent(pending, { type: "context_compaction", id: pending.compactionId, status: "completed", sessionId: event.sessionId });
        pending.compactionId = undefined;
      }
      return;
    }
    if (event.hookEventName === "TurnStarted") {
      await this.handleKimiTurnStarted(worker, event);
      return;
    }
    if (event.hookEventName === "Stop") {
      await this.handleKimiHookTerminal(worker, { status: "completed" });
      return;
    }
    if (event.hookEventName === "UserPromptQueued") {
      // Kimi 2.7 queues a prompt that arrives during its own turn and answers
      // the ACP request at once; this receipt keeps the foreground turn open.
      const pending = worker.pendingTurn;
      if (pending && pending.queuedPromptId === undefined && kimiPromptMatches(event.prompt, pending.promptText)) {
        pending.queuedPromptId = event.promptId ?? "queued";
        pending.notifyKimiTurn?.();
      }
      return;
    }
    if (event.hookEventName === "StopFailure") {
      await this.handleKimiHookTerminal(worker, {
        status: "failed",
        ...(event.errorMessage ?? event.errorType ? { errorText: event.errorMessage ?? event.errorType } : { note: "review_failed" as const }),
      });
      return;
    }
    if (event.hookEventName === "Interrupt") {
      const retry = event.turnId && worker.foregroundPlanOwner?.planRetries.get(event.turnId);
      if (retry) {
        retry.controller.abort();
        if (worker.activeHookTurn?.turnId !== event.turnId) return;
      }
      await this.handleKimiHookTerminal(worker, {
        status: "failed",
        ...(event.reason ? { errorText: event.reason } : { note: "review_interrupted" as const }),
      });
      return;
    }
    if (event.hookEventName === "TaskStarted") {
      // Foreground tools also use Kimi's task service. Only detached work can
      // outlive the foreground turn and therefore belongs in restart guards.
      if (event.detached === false) {
        return;
      }
      const now = Date.now();
      if (this.isTerminalBackgroundTask(worker, event.taskId, now)) {
        return;
      }
      const continuation = this.backgroundContinuationForUpdate(worker);
      const existing = worker.backgroundTasks.get(event.taskId);
      if (existing?.terminalObserved) {
        return;
      }
      const task: KimiBackgroundTask = existing ?? {
        taskId: event.taskId,
        workflowId: continuation?.workflowId ?? event.taskId,
        sessionId: event.sessionId,
        ownerTurnId: worker.pendingTurn?.turnId,
        startedInTurnId: kimiTaskStartTurn(worker.pendingTurn, continuation),
        onEngineEvent: continuation?.onEngineEvent ?? worker.pendingTurn?.onEngineEvent ?? worker.onEngineEvent,
        onApprovalRequest: continuation?.onApprovalRequest ?? worker.pendingTurn?.onApprovalRequest,
        startEmitted: false,
        lastSeenAt: now,
      };
      if (continuation) {
        this.adoptKimiWorkflow(worker, task.workflowId, continuation.workflowId);
      }
      task.sessionId = event.sessionId;
      task.description = event.description ?? task.description;
      task.kind = event.kind ?? task.kind;
      task.status = event.status ?? "running";
      task.lastSeenAt = now;
      task.onEngineEvent ??= continuation?.onEngineEvent ?? worker.pendingTurn?.onEngineEvent ?? worker.onEngineEvent;
      task.onApprovalRequest ??= continuation?.onApprovalRequest ?? worker.pendingTurn?.onApprovalRequest;
      task.workflowId = continuation?.workflowId ?? task.workflowId;
      task.ownerTurnId ??= worker.pendingTurn?.turnId;
      if (continuation) {
        this.attachNestedTaskToContinuation(worker, task, continuation);
      }
      worker.backgroundTasks.set(task.taskId, task);
      this.bindDetachedQuestionTask(worker, task);
      await this.adoptNestedKimiTaskWorkflow(worker, task);
      this.emitBackgroundTaskStarted(worker, task);
      return;
    }

    if (event.hookEventName === "SubagentStop") {
      const candidates = [...worker.backgroundTasks.values()].filter((task) => (
        task.kind === "agent" && !task.subagentResponse
      ));
      const nameMatches = event.agentName
        ? candidates.filter((task) => task.subagentName === event.agentName)
        : [];
      const task = nameMatches.length === 1
        ? nameMatches[0]
        : candidates.length === 1
          ? candidates[0]
          : undefined;
      if (!task || !event.response) {
        return;
      }
      task.subagentResponse = event.response;
      task.lastSeenAt = Date.now();
      if (task.pendingNotification) {
        await this.flushKimiTaskNotification(worker, task);
      }
      return;
    }

    if (event.sourceKind && event.sourceKind !== "background_task") {
      return;
    }
    const now = Date.now();
    if (this.isTerminalBackgroundTask(worker, event.sourceId, now)) {
      return;
    }
    const existing = worker.backgroundTasks.get(event.sourceId);
    if (existing?.terminalObserved) {
      return;
    }
    const task: KimiBackgroundTask = existing ?? {
      taskId: event.sourceId,
      workflowId: event.sourceId,
      sessionId: event.sessionId,
      ownerTurnId: worker.pendingTurn?.turnId,
      onEngineEvent: worker.pendingTurn?.onEngineEvent ?? worker.onEngineEvent,
      onApprovalRequest: worker.pendingTurn?.onApprovalRequest,
      startEmitted: false,
      lastSeenAt: now,
    };
    task.status = taskStatusFromNotificationType(event.notificationType);
    task.lastSeenAt = now;
    task.pendingNotification = event;
    worker.backgroundTasks.set(task.taskId, task);
    // Finishing an internal stage resumes its parent review, which then owes
    // another terminal hook after the intermediate Stop already observed.
    if (
      task.internalContinuationStage
      && task.continuationTaskId
      && worker.activeHookTurn?.continuationTaskId === task.continuationTaskId
    ) {
      worker.activeHookTurn.terminalObserved = false;
    }
    const continuation = worker.backgroundContinuations.get(task.taskId);
    if (continuation) {
      continuation.status = task.status;
      continuation.lastSeenAt = now;
      for (const nestedTask of this.nestedTasksForContinuation(worker, continuation.taskId)) {
        this.attachNestedTaskToContinuation(worker, nestedTask, continuation);
      }
    }
    if (task.subagentResponse) {
      await this.flushKimiTaskNotification(worker, task);
      return;
    }
    if (task.notificationTimer) {
      clearTimeout(task.notificationTimer);
    }
    task.notificationTimer = setTimeout(() => {
      void this.flushKimiTaskNotification(worker, task);
    }, SUBAGENT_NOTIFICATION_GRACE_MS);
    task.notificationTimer.unref?.();
  }

  private emitBackgroundTaskStarted(worker: KimiWorker, task: KimiBackgroundTask): void {
    const listed = worker.taskListEntries.get(task.taskId);
    const label = (task.description || task.subagentName || listed?.label || "").trim();
    worker.taskListEntries.set(task.taskId, { label, kind: task.kind ?? listed?.kind, startedAt: listed?.startedAt ?? Date.now() });
    if (task.startEmitted) {
      return;
    }
    task.startEmitted = true;
    void this.emitEngineEvent(task.onEngineEvent ?? worker.onEngineEvent, {
      type: "background_task_started",
      taskId: task.taskId,
      sessionId: task.sessionId ?? worker.currentSessionId ?? undefined,
      ...(task.description ? { description: task.description } : {}),
    });
  }

  private async flushKimiTaskNotification(worker: KimiWorker, task: KimiBackgroundTask): Promise<void> {
    const notification = task.pendingNotification;
    if (!notification || task.terminalObserved) {
      return;
    }
    task.terminalObserved = true;
    task.pendingNotification = undefined;
    if (task.notificationTimer) {
      clearTimeout(task.notificationTimer);
      task.notificationTimer = undefined;
    }
    // Mark terminal observation synchronously before output I/O yields. The
    // task remains in the active ledger until Kimi's synthetic task-origin turn
    // reviews the result; this keeps restart protection continuous while also
    // rejecting duplicate or late lifecycle hooks.
    const status = taskStatusFromNotificationType(notification.notificationType);
    const sessionId = task.sessionId ?? worker.currentSessionId ?? undefined;
    task.sessionId ??= sessionId;
    await this.adoptNestedKimiTaskWorkflow(worker, task);
    const processOutput = task.kind === "process" || task.taskId.startsWith("bash-")
      ? await this.readBackgroundTaskOutputFn(this.engineHomePath, sessionId, task.taskId)
      : undefined;
    const content = task.subagentResponse?.trim()
      || processOutput
      || notification.body?.trim()
      || notification.title?.trim()
      || "";
    // Nothing to show: only the task's name, and the App adds its own line (see the review's finish).
    const noResult = content ? {} : { reason: "no_result" as const };
    const text = !content ? task.description ?? "Kimi background task"
      : status === "completed" ? await appendSavedArtifactDeliveryTags(content, worker.workspacePath) : content;
    // TaskStop can race this output read. Once another terminal path removes
    // the task or installs a tombstone, this stale flush must not resurrect it.
    if (
      worker.backgroundTasks.get(task.taskId) !== task
      || this.isTerminalBackgroundTask(worker, task.taskId, Date.now())
    ) {
      return;
    }
    const parentContinuation = task.continuationTaskId && task.continuationTaskId !== task.taskId
      ? worker.backgroundContinuations.get(task.continuationTaskId)
      : undefined;
    if (parentContinuation && task.internalContinuationStage) {
      worker.backgroundTasks.delete(task.taskId);
      parentContinuation.lastSeenAt = Date.now();
      this.armKimiContinuationFallback(worker, parentContinuation);
      this.rememberTerminalBackgroundTask(worker, task.taskId, {
        startedInTurnId: task.startedInTurnId,
        workflowId: task.workflowId,
        sessionId,
        status,
        summary: task.description,
        onEngineEvent: task.onEngineEvent ?? worker.onEngineEvent,
        onApprovalRequest: task.onApprovalRequest,
        taskOriginReviewStarted: true,
        suppressUserDelivery: true,
      });
      await this.emitEngineEvent(task.onEngineEvent ?? worker.onEngineEvent, {
        type: "task_notification",
        text,
        ...noResult,
        sessionId,
        taskId: task.taskId,
        status,
        ...(task.description ? { summary: task.description } : {}),
        suppressUserDelivery: true,
      });
      return;
    }
    const settlesCurrentTurn = task.ownerTurnId !== undefined
      && worker.pendingTurn?.turnId === task.ownerTurnId;
    if (settlesCurrentTurn) {
      if (worker.pendingTurn?.assistantText) {
        worker.pendingTurn.assistantBoundaryPending = true;
      }
      worker.backgroundTasks.delete(task.taskId);
      this.rememberTerminalBackgroundTask(worker, task.taskId, {
        startedInTurnId: task.startedInTurnId,
        workflowId: task.workflowId,
        sessionId,
        status,
        summary: task.description,
        onEngineEvent: task.onEngineEvent ?? worker.onEngineEvent,
        onApprovalRequest: task.onApprovalRequest,
        taskOriginReviewStarted: false,
        suppressUserDelivery: task.suppressUserDelivery,
      });
      await this.emitEngineEvent(task.onEngineEvent ?? worker.onEngineEvent, {
        type: "task_notification",
        text,
        ...noResult,
        sessionId,
        taskId: task.taskId,
        status,
        ...(task.description ? { summary: task.description } : {}),
        settlesCurrentTurn: true,
        suppressUserDelivery: true,
      });
      return;
    }
    const continuation = worker.backgroundContinuations.get(task.taskId) ?? {
      taskId: task.taskId,
      workflowId: task.workflowId,
      sessionId,
      lastSeenAt: Date.now(),
      onEngineEvent: task.onEngineEvent ?? worker.onEngineEvent,
      onApprovalRequest: task.onApprovalRequest,
      approvalAbortController: new AbortController(),
      assistantText: "",
      assistantBoundaryPending: false,
      suppressUserDelivery: task.suppressUserDelivery,
      startedInTurnId: task.startedInTurnId,
    };
    this.adoptKimiWorkflow(worker, continuation.workflowId, task.workflowId);
    continuation.workflowId = task.workflowId;
    continuation.sessionId ??= sessionId;
    continuation.status = status;
    continuation.summary ??= task.description;
    // Only what the task itself gave: the review's finish decides what to say when there is nothing.
    continuation.rawText = content ? text : undefined;
    continuation.lastSeenAt = Date.now();
    continuation.onEngineEvent ??= task.onEngineEvent ?? worker.onEngineEvent;
    continuation.onApprovalRequest ??= task.onApprovalRequest;
    continuation.suppressUserDelivery ||= task.suppressUserDelivery;
    continuation.startedInTurnId ??= task.startedInTurnId;
    worker.backgroundContinuations.set(task.taskId, continuation);
    worker.backgroundTasks.set(task.taskId, task);
    this.emitBackgroundTaskStarted(worker, task);
    if (!continuation.activeTurnId) {
      this.armKimiContinuationFallback(worker, continuation);
    }
  }

  private rememberTerminalBackgroundTask(
    worker: KimiWorker,
    taskId: string,
    context: Omit<KimiTerminalBackgroundTask, "terminalAt">,
  ): void {
    this.clearDetachedQuestionTask(worker, taskId, "Kimi background question task settled");
    const existing = worker.terminalBackgroundTasks.get(taskId);
    worker.terminalBackgroundTasks.set(taskId, {
      terminalAt: Date.now(),
      startedInTurnId: context.startedInTurnId ?? existing?.startedInTurnId,
      workflowId: context.workflowId ?? existing?.workflowId ?? taskId,
      sessionId: context.sessionId ?? existing?.sessionId,
      status: context.status ?? existing?.status,
      summary: context.summary ?? existing?.summary,
      onEngineEvent: context.onEngineEvent ?? existing?.onEngineEvent,
      onApprovalRequest: context.onApprovalRequest ?? existing?.onApprovalRequest,
      taskOriginReviewStarted: context.taskOriginReviewStarted || existing?.taskOriginReviewStarted === true,
      suppressUserDelivery: context.suppressUserDelivery ?? existing?.suppressUserDelivery,
    });
  }

  private getTerminalBackgroundTask(
    worker: KimiWorker,
    taskId: string,
    now: number,
  ): KimiTerminalBackgroundTask | undefined {
    const terminal = worker.terminalBackgroundTasks.get(taskId);
    if (!terminal) {
      return undefined;
    }
    if (now - terminal.terminalAt >= DEFAULT_BACKGROUND_TASK_TOMBSTONE_TTL_MS) {
      worker.terminalBackgroundTasks.delete(taskId);
      return undefined;
    }
    return terminal;
  }

  private isTerminalBackgroundTask(worker: KimiWorker, taskId: string, now: number): boolean {
    return this.getTerminalBackgroundTask(worker, taskId, now) !== undefined;
  }

  private async handleElicitationRequest(
    worker: KimiWorker,
    request: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> {
    if (!CreateElicitationRequestGuard.isForm(request) || !("sessionId" in request)) {
      return { action: "cancel" };
    }
    if (worker.removed || !worker.currentSessionId || request.sessionId !== worker.currentSessionId) {
      return { action: "cancel" };
    }
    this.markActivity(worker);
    const pendingAtRequest = worker.pendingTurn;
    // ACP 1.x can dispatch this request before the preceding tool_call update
    // finishes processing. Drain it so background ownership and raw input are
    // available before the form is handed to a channel.
    await this.drainKimiSessionUpdates(worker);
    const pending = pendingAtRequest ?? worker.pendingTurn;
    const continuation = pending ? undefined : this.backgroundContinuationForUpdate(worker);
    const toolCallId = request.toolCallId ?? undefined;
    const detachedQuestionState = toolCallId ? worker.detachedQuestions.get(toolCallId) : undefined;
    const state = toolCallId
      ? worker.tools.get(toolCallId) ?? detachedQuestionState?.state
      : undefined;
    if (state) {
      this.maybeEmitToolUse(worker, state);
    }
    const rawToolInput = state?.rawInput ?? maybeParseJson(state?.latestContentText) ?? {};
    const form = normalizeKimiElicitationForm(request, rawToolInput);
    if (!form) {
      return { action: "cancel" };
    }
    const detachedQuestion = Boolean(toolCallId)
      && isBackgroundQuestionInput(state?.toolName ?? "AskUserQuestion", rawToolInput);
    const backgroundQuestionTask = detachedQuestion
      ? (detachedQuestionState?.taskId
          ? worker.backgroundTasks.get(detachedQuestionState.taskId)
          : undefined)
        ?? this.findBackgroundQuestionTask(worker, rawToolInput)
      : undefined;
    const event: EngineStreamEvent = {
      type: "permission_request",
      toolName: "AskUserQuestion",
      toolInput: form.toolInput,
      ...(toolCallId ? { toolUseId: toolCallId } : {}),
      sessionId: worker.currentSessionId ?? request.sessionId,
    };

    if (detachedQuestion && toolCallId && (backgroundQuestionTask || detachedQuestionState)) {
      if (detachedQuestionState && backgroundQuestionTask) {
        detachedQuestionState.taskId ??= backgroundQuestionTask.taskId;
        detachedQuestionState.lastSeenAt = Date.now();
      }
      const ownerTurnId = backgroundQuestionTask?.ownerTurnId ?? detachedQuestionState?.ownerTurnId;
      const onEngineEvent = backgroundQuestionTask?.onEngineEvent
        ?? detachedQuestionState?.onEngineEvent
        ?? worker.onEngineEvent;
      const onApprovalRequest = backgroundQuestionTask?.onApprovalRequest
        ?? detachedQuestionState?.onApprovalRequest;
      if (pending && ownerTurnId === pending.turnId) {
        this.queueEngineEvent(pending, event);
        await Promise.race([
          pending.eventChain,
          pending.failurePromise.catch(() => undefined),
          pending.interruptionPromise.catch(() => undefined),
        ]);
      } else {
        await this.emitEngineEvent(onEngineEvent, event);
      }
      return await this.handleDetachedElicitationRequest(
        worker,
        request.sessionId,
        form,
        onApprovalRequest,
        toolCallId,
        backgroundQuestionTask?.taskId ?? detachedQuestionState?.taskId,
      );
    }

    if (!pending && !continuation) {
      return { action: "cancel" };
    }
    if (continuation) {
      await this.emitEngineEvent(continuation.onEngineEvent ?? worker.onEngineEvent, event);
      const approvalRequest: EngineApprovalRequest = {
        engine: "kimi",
        toolName: "AskUserQuestion",
        toolInput: form.toolInput,
        cwd: worker.workspacePath,
        sessionId: worker.currentSessionId ?? request.sessionId,
        abortSignal: continuation.approvalAbortController.signal,
      };
      const denyOnFailure = (): EngineApprovalDecision => ({ behavior: "deny" });
      const decision = continuation.onApprovalRequest
        ? await raceAbort(() => Promise.race([
            Promise.resolve().then(() => continuation.onApprovalRequest!(approvalRequest)).catch(denyOnFailure),
            worker.failurePromise.catch(denyOnFailure),
          ]), continuation.approvalAbortController.signal, denyOnFailure)
        : denyOnFailure();
      return renderElicitationResponse(
        form,
        decision,
        continuation.approvalAbortController.signal.aborted,
      );
    }
    if (!pending) {
      return { action: "cancel" };
    }

    await Promise.race([
      pending.eventChain,
      pending.failurePromise.catch(() => undefined),
      pending.interruptionPromise.catch(() => undefined),
    ]);
    this.queueEngineEvent(pending, event);
    await Promise.race([
      pending.eventChain,
      pending.failurePromise.catch(() => undefined),
      pending.interruptionPromise.catch(() => undefined),
    ]);

    const approvalRequest: EngineApprovalRequest = {
      engine: "kimi",
      toolName: "AskUserQuestion",
      toolInput: form.toolInput,
      cwd: worker.workspacePath,
      sessionId: worker.currentSessionId ?? request.sessionId,
      abortSignal: pending.approvalAbortController.signal,
    };
    const denyOnFailure = (): EngineApprovalDecision => ({ behavior: "deny" });
    const decision = pending.onApprovalRequest
      ? await Promise.race([
          Promise.resolve().then(() => pending.onApprovalRequest!(approvalRequest)).catch(denyOnFailure),
          pending.failurePromise.catch(denyOnFailure),
          pending.interruptionPromise.catch(denyOnFailure),
        ])
      : denyOnFailure();
    return renderElicitationResponse(form, decision, pending.approvalAbortController.signal.aborted);
  }

  private async handlePermissionRequest(
    worker: KimiWorker,
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    if (worker.removed || !worker.currentSessionId || request.sessionId !== worker.currentSessionId) {
      return { outcome: { outcome: "cancelled" } };
    }
    this.markActivity(worker);
    const pendingAtRequest = worker.pendingTurn;
    // ACP SDK 1.x dispatches notifications and reverse requests concurrently.
    // Drain earlier tool_call updates before resolving the matching permission
    // request so raw input and detached-question ownership are available.
    await this.drainKimiSessionUpdates(worker);
    // Keep the originating turn long enough to answer deny if /stop settles it
    // while the preceding update chain is draining.
    const pending = pendingAtRequest ?? worker.pendingTurn;
    const continuation = pending ? undefined : this.backgroundContinuationForUpdate(worker);
    const detachedQuestionState = worker.detachedQuestions.get(request.toolCall.toolCallId);
    const state = worker.tools.get(request.toolCall.toolCallId) ?? detachedQuestionState?.state;
    if (state) {
      this.maybeEmitToolUse(worker, state);
    }
    const toolName = requestToolName(request, state);
    const rawToolInput = state?.rawInput ?? maybeParseJson(state?.latestContentText) ?? {};
    const detachedQuestion = isBackgroundQuestionInput(toolName, rawToolInput);
    const toolInput = toolName === "AskUserQuestion"
      ? normalizeKimiQuestionInput(request, rawToolInput)
      : rawToolInput;
    const backgroundQuestionTask = detachedQuestion
      ? (detachedQuestionState?.taskId
          ? worker.backgroundTasks.get(detachedQuestionState.taskId)
          : undefined)
        ?? this.findBackgroundQuestionTask(worker, rawToolInput)
      : undefined;
    if (detachedQuestion && (backgroundQuestionTask || detachedQuestionState)) {
      if (detachedQuestionState && backgroundQuestionTask) {
        detachedQuestionState.taskId ??= backgroundQuestionTask.taskId;
        detachedQuestionState.lastSeenAt = Date.now();
      }
      const ownerTurnId = backgroundQuestionTask?.ownerTurnId ?? detachedQuestionState?.ownerTurnId;
      const onEngineEvent = backgroundQuestionTask?.onEngineEvent
        ?? detachedQuestionState?.onEngineEvent
        ?? worker.onEngineEvent;
      const onApprovalRequest = backgroundQuestionTask?.onApprovalRequest
        ?? detachedQuestionState?.onApprovalRequest;
      const event: EngineStreamEvent = {
        type: "permission_request",
        toolName,
        toolInput,
        toolUseId: request.toolCall.toolCallId,
        sessionId: worker.currentSessionId ?? request.sessionId,
      };
      if (pending && ownerTurnId === pending.turnId) {
        this.queueEngineEvent(pending, event);
        await Promise.race([
          pending.eventChain,
          pending.failurePromise.catch(() => undefined),
          pending.interruptionPromise.catch(() => undefined),
        ]);
      } else {
        await this.emitEngineEvent(onEngineEvent, event);
      }
      return await this.handleDetachedPermissionRequest(
        worker,
        request,
        toolName,
        toolInput,
        onApprovalRequest,
        request.toolCall.toolCallId,
        backgroundQuestionTask?.taskId ?? detachedQuestionState?.taskId,
      );
    }
    if (!pending && !continuation) {
      return { outcome: { outcome: "cancelled" } };
    }
    if (continuation) {
      await this.emitEngineEvent(continuation.onEngineEvent ?? worker.onEngineEvent, {
        type: "permission_request",
        toolName,
        toolInput,
        toolUseId: request.toolCall.toolCallId,
        sessionId: worker.currentSessionId ?? request.sessionId,
      });
      const approvalRequest: EngineApprovalRequest = {
        engine: "kimi",
        toolName,
        toolInput,
        cwd: worker.workspacePath,
        sessionId: worker.currentSessionId ?? request.sessionId,
        abortSignal: continuation.approvalAbortController.signal,
        permissionSuggestions: request.options,
        approvalScopes: kimiApprovalScopes(request),
      };
      const denyOnFailure = (): EngineApprovalDecision => ({ behavior: "deny" });
      const decision = continuation.onApprovalRequest
        ? await raceAbort(() => Promise.race([
            Promise.resolve().then(() => continuation.onApprovalRequest!(approvalRequest)).catch(denyOnFailure),
            worker.failurePromise.catch(denyOnFailure),
          ]), continuation.approvalAbortController.signal, denyOnFailure)
        : { behavior: "deny" as const };
      return renderPermissionResponse(request, toolName, decision);
    }
    if (!pending) {
      return { outcome: { outcome: "cancelled" } };
    }
    // Both awaits below race the failure promise: an unanswered ACP
    // session/request_permission wedges the CLI, so eviction (stop/timeout/
    // destroy) must be able to unblock this handler and let it answer.
    await Promise.race([
      pending.eventChain,
      pending.failurePromise.catch(() => undefined),
      pending.interruptionPromise.catch(() => undefined),
    ]);
    this.queueEngineEvent(pending, {
      type: "permission_request",
      toolName,
      toolInput,
      toolUseId: request.toolCall.toolCallId,
      sessionId: worker.currentSessionId ?? request.sessionId,
    });
    await Promise.race([
      pending.eventChain,
      pending.failurePromise.catch(() => undefined),
      pending.interruptionPromise.catch(() => undefined),
    ]);

    if (detachedQuestion) {
      return await this.handleDetachedPermissionRequest(
        worker,
        request,
        toolName,
        toolInput,
        pending.onApprovalRequest,
        request.toolCall.toolCallId,
      );
    }
    const approvalRequest: EngineApprovalRequest = {
      engine: "kimi",
      toolName,
      toolInput,
      cwd: worker.workspacePath,
      sessionId: worker.currentSessionId ?? request.sessionId,
      abortSignal: pending.approvalAbortController.signal,
      permissionSuggestions: request.options,
      approvalScopes: kimiApprovalScopes(request),
    };
    let decision: EngineApprovalDecision = { behavior: "deny" };
    if (pending.onApprovalRequest) {
      const denyOnFailure = (): EngineApprovalDecision => ({ behavior: "deny" });
      const onApprovalRequest = pending.onApprovalRequest;
      decision = await Promise.race([
        // Promise.resolve().then(...) also catches a SYNCHRONOUS throw from the
        // handler — a bare call would escape the .catch and turn into a raw
        // JSON-RPC error response instead of a graceful deny selection.
        Promise.resolve().then(() => onApprovalRequest(approvalRequest)).catch(denyOnFailure),
        pending.failurePromise.catch(denyOnFailure),
        pending.interruptionPromise.catch(denyOnFailure),
      ]);
    }
    return renderPermissionResponse(request, toolName, decision);
  }

  private findBackgroundQuestionTask(worker: KimiWorker, rawToolInput: unknown): KimiBackgroundTask | undefined {
    const candidates = [...worker.backgroundTasks.values()].filter((task) => (
      task.kind === "question"
      && task.terminalObserved !== true
      && task.onApprovalRequest !== undefined
    ));
    const question = firstQuestionText(rawToolInput);
    if (question) {
      const exact = candidates.filter((task) => task.description?.trim() === question);
      if (exact.length === 1) {
        return exact[0];
      }
    }
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private bindDetachedQuestionTask(worker: KimiWorker, task: KimiBackgroundTask): void {
    if (task.kind !== "question") {
      return;
    }
    const unbound = [...worker.detachedQuestions.values()].filter((question) => question.taskId === undefined);
    const description = task.description?.trim();
    const exact = description
      ? unbound.filter((question) => firstQuestionText(question.state.rawInput)?.trim() === description)
      : [];
    const question = exact.length === 1 ? exact[0] : unbound.length === 1 ? unbound[0] : undefined;
    if (!question) {
      return;
    }
    question.taskId = task.taskId;
    question.lastSeenAt = Date.now();
    task.ownerTurnId = question.ownerTurnId ?? task.ownerTurnId;
    if (question.onEngineEvent) {
      task.startedInTurnId = question.startedInTurnId;
      task.onEngineEvent = question.onEngineEvent;
    }
    task.onApprovalRequest = question.onApprovalRequest ?? task.onApprovalRequest;
  }

  private clearDetachedQuestionTask(worker: KimiWorker, taskId: string, reason: string): void {
    for (const [toolCallId, approval] of worker.detachedApprovalControllers.entries()) {
      if (approval.taskId !== taskId) {
        continue;
      }
      approval.controller.abort(new Error(reason));
      worker.detachedApprovalControllers.delete(toolCallId);
      worker.detachedQuestions.delete(toolCallId);
    }
    for (const [toolCallId, question] of worker.detachedQuestions.entries()) {
      if (question.taskId !== taskId) {
        continue;
      }
      const approval = worker.detachedApprovalControllers.get(toolCallId);
      approval?.controller.abort(new Error(reason));
      worker.detachedApprovalControllers.delete(toolCallId);
      worker.detachedQuestions.delete(toolCallId);
    }
  }

  private async handleDetachedElicitationRequest(
    worker: KimiWorker,
    sessionId: string,
    form: KimiElicitationForm,
    onApprovalRequest: ((request: EngineApprovalRequest) => Promise<EngineApprovalDecision>) | undefined,
    toolCallId: string,
    taskId?: string,
  ): Promise<CreateElicitationResponse> {
    const controller = new AbortController();
    worker.detachedApprovalControllers.get(toolCallId)?.controller.abort(
      new Error("Kimi replaced an outstanding background question approval"),
    );
    worker.detachedApprovalControllers.set(toolCallId, {
      controller,
      taskId,
      startedAt: Date.now(),
    });
    const approvalRequest: EngineApprovalRequest = {
      engine: "kimi",
      toolName: "AskUserQuestion",
      toolInput: form.toolInput,
      cwd: worker.workspacePath,
      sessionId: worker.currentSessionId ?? sessionId,
      abortSignal: controller.signal,
    };
    const denyOnFailure = (): EngineApprovalDecision => ({ behavior: "deny" });
    const aborted = new Promise<EngineApprovalDecision>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(denyOnFailure()), { once: true });
    });
    try {
      const decision = onApprovalRequest
        ? await Promise.race([
            Promise.resolve().then(() => onApprovalRequest(approvalRequest)).catch(denyOnFailure),
            worker.failurePromise.catch((error) => {
              controller.abort(error);
              return denyOnFailure();
            }),
            aborted,
          ])
        : denyOnFailure();
      return renderElicitationResponse(form, decision, controller.signal.aborted);
    } finally {
      if (worker.detachedApprovalControllers.get(toolCallId)?.controller === controller) {
        worker.detachedApprovalControllers.delete(toolCallId);
      }
      worker.detachedQuestions.delete(toolCallId);
    }
  }

  private async handleDetachedPermissionRequest(
    worker: KimiWorker,
    request: RequestPermissionRequest,
    toolName: string,
    toolInput: unknown,
    onApprovalRequest: ((request: EngineApprovalRequest) => Promise<EngineApprovalDecision>) | undefined,
    toolCallId: string,
    taskId?: string,
  ): Promise<RequestPermissionResponse> {
    const controller = new AbortController();
    worker.detachedApprovalControllers.get(toolCallId)?.controller.abort(
      new Error("Kimi replaced an outstanding background question approval"),
    );
    worker.detachedApprovalControllers.set(toolCallId, {
      controller,
      taskId,
      startedAt: Date.now(),
    });
    const approvalRequest: EngineApprovalRequest = {
      engine: "kimi",
      toolName,
      toolInput,
      cwd: worker.workspacePath,
      sessionId: worker.currentSessionId ?? request.sessionId,
      abortSignal: controller.signal,
      permissionSuggestions: request.options,
      approvalScopes: kimiApprovalScopes(request),
    };
    const denyOnFailure = (): EngineApprovalDecision => ({ behavior: "deny" });
    const aborted = new Promise<EngineApprovalDecision>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(denyOnFailure()), { once: true });
    });
    try {
      const decision = onApprovalRequest
        ? await Promise.race([
            Promise.resolve().then(() => onApprovalRequest(approvalRequest)).catch(denyOnFailure),
            worker.failurePromise.catch((error) => {
              controller.abort(error);
              return denyOnFailure();
            }),
            aborted,
          ])
        : denyOnFailure();
      return renderPermissionResponse(request, toolName, decision);
    } finally {
      if (worker.detachedApprovalControllers.get(toolCallId)?.controller === controller) {
        worker.detachedApprovalControllers.delete(toolCallId);
      }
      worker.detachedQuestions.delete(toolCallId);
    }
  }

  private armTurnTimeouts(worker: KimiWorker, pending: PendingKimiTurn): void {
    if (pending.timeoutsDisabled) {
      return;
    }
    if (this.turnTimeoutMs !== null && this.turnTimeoutMs > 0) {
      const armTotal = (delayMs: number) => {
        pending.totalTimeout = setTimeout(() => {
          if ((worker.humanApprovalWaits ?? 0) > 0) {
            armTotal(Math.min(this.turnTimeoutMs!, 60_000));
            return;
          }
          const minutes = Math.max(1, Math.round(this.turnTimeoutMs! / 60_000));
          this.requestStop(worker, pending, new Error(`Kimi ACP turn timed out after ${minutes} minutes`));
        }, delayMs);
        pending.totalTimeout.unref?.();
      };
      armTotal(this.turnTimeoutMs);
    }
    this.armInactivityTimeout(worker, pending);
  }

  private armInactivityTimeout(worker: KimiWorker, pending: PendingKimiTurn): void {
    if (
      pending.stopError
      || pending.timeoutsDisabled
      || this.inactivityTimeoutMs === null
      || this.inactivityTimeoutMs <= 0
    ) {
      return;
    }
    if (pending.inactivityTimeout) {
      clearTimeout(pending.inactivityTimeout);
    }
    pending.inactivityTimeout = setTimeout(() => {
      if ((worker.humanApprovalWaits ?? 0) > 0) {
        this.armInactivityTimeout(worker, pending);
        return;
      }
      // An outstanding tool call IS activity, even with a silent session
      // stream. Kimi 0.31.1 does not forward AgentSwarm subagents' progress to
      // the parent session: a turn that fanned out into a swarm produced zero
      // session/update for 30+ minutes while demonstrably working, and the
      // watchdog killed it ONE SECOND before the swarm's tool_result landed —
      // executing exactly the long multi-agent tasks Kimi is best at. While any
      // tool call is still unresolved, re-arm quietly; a genuinely wedged tool
      // is still bounded by the total turn timeout.
      for (const state of worker.tools.values()) {
        if (!state.emittedResult) {
          this.armInactivityTimeout(worker, pending);
          return;
        }
      }
      // Kimi forwards no ACP update for a queued prompt's turn; the total
      // turn timeout still bounds it.
      if (pending.awaitingQueuedTurn) {
        this.armInactivityTimeout(worker, pending);
        return;
      }
      const minutes = Math.max(1, Math.round(this.inactivityTimeoutMs! / 60_000));
      this.requestStop(
        worker,
        pending,
        new Error(
          `Kimi ACP turn became inactive after ${minutes} minutes with no engine output; `
          + "the stalled turn was stopped. Send /timeout off before a genuinely long silent task.",
        ),
      );
    }, this.inactivityTimeoutMs);
    pending.inactivityTimeout.unref?.();
  }

  private requestStop(worker: KimiWorker, pending: PendingKimiTurn, error: Error): void {
    if (worker.pendingTurn !== pending || pending.stopError) {
      return;
    }
    pending.stopError = error;
    pending.rejectInterruption(error);
    pending.approvalAbortController.abort(error);
    if (pending.promptReturned) {
      // The ACP request has settled. Kimi owns any queued turn now; ACP cancel
      // would reach only whatever turn Kimi is running, never this prompt.
      return;
    }
    const sessionId = worker.currentSessionId;
    if (!sessionId) {
      this.hardStopWorker(worker, pending, error);
      return;
    }
    void worker.connection.agent.notify(acpMethods.agent.session.cancel, { sessionId }).catch(() => {
      this.hardStopWorker(worker, pending, error);
    });
    pending.cancelGraceTimeout = setTimeout(() => {
      this.hardStopWorker(worker, pending, error);
    }, this.cancelGraceMs);
    pending.cancelGraceTimeout.unref?.();
  }

  private hardStopWorker(worker: KimiWorker, pending: PendingKimiTurn, error: Error): void {
    if (worker.pendingTurn !== pending) {
      return;
    }
    pending.stopError = error;
    pending.rejectFailure(error);
    worker.rejectFailure(error);
    this.killProcessTreeFn(worker.child.pid);
    this.finishPendingTurn(worker, pending);
    this.removeWorker(worker);
  }

  private markActivity(worker: KimiWorker): void {
    worker.lastActivityAt = Date.now();
    if (worker.pendingTurn) {
      this.armInactivityTimeout(worker, worker.pendingTurn);
    }
  }

  private finishPendingTurn(worker: KimiWorker, pending: PendingKimiTurn): void {
    if (worker.pendingTurn === pending) {
      worker.pendingTurn = null;
    }
    pending.approvalAbortController.abort();
    if (pending.abortSignal && pending.abortHandler) {
      pending.abortSignal.removeEventListener("abort", pending.abortHandler);
    }
    if (pending.totalTimeout) {
      clearTimeout(pending.totalTimeout);
    }
    if (pending.inactivityTimeout) {
      clearTimeout(pending.inactivityTimeout);
    }
    if (pending.cancelGraceTimeout) {
      clearTimeout(pending.cancelGraceTimeout);
    }
  }

  private failWorker(worker: KimiWorker, error: Error): void {
    worker.failureError ??= error;
    worker.rejectFailure(error);
    this.rejectBackgroundContinuationWaiters(worker, error);
    this.failBackgroundTasks(worker);
    const pending = worker.pendingTurn;
    if (!pending) {
      return;
    }
    pending.stopError = pending.stopError ?? error;
    pending.rejectFailure(pending.stopError);
    this.finishPendingTurn(worker, pending);
  }

  private withDiagnostics(worker: KimiWorker, error: Error): Error {
    if (error instanceof EngineTurnCancelledError) return error;
    const normalized = normalizeKimiAcpError(error);
    const stderr = worker.stderrTail.trim();
    if (!stderr || normalized.message.includes(stderr)) {
      return normalized;
    }
    return new Error(`${normalized.message}\n\nKimi stderr:\n${stderr}`);
  }

  private async emitEngineEvent(
    handler: ((event: EngineStreamEvent) => void | Promise<void>) | undefined,
    event: EngineStreamEvent,
  ): Promise<void> {
    if (!handler) {
      return;
    }
    try {
      await handler(event);
    } catch {
      // Engine event rendering is best-effort and must not break the turn.
    }
  }

  private queueEngineEvent(pending: PendingKimiTurn, event: EngineStreamEvent): void {
    pending.eventChain = pending.eventChain.then(async () => {
      await this.emitEngineEvent(pending.onEngineEvent, event);
    });
  }

  private rekeyWorker(worker: KimiWorker, sessionId: string): void {
    for (const [key, candidate] of this.workers.entries()) {
      if (candidate === worker && key !== sessionId) {
        this.workers.delete(key);
      }
    }
    this.workers.set(sessionId, worker);
  }

  private reapIdleWorkers(): void {
    const now = Date.now();
    const seen = new Set<KimiWorker>();
    for (const worker of this.workers.values()) {
      if (seen.has(worker)) {
        continue;
      }
      seen.add(worker);
      this.pruneExpiredBackgroundTasks(worker, now);
      if (
        worker.pendingTurn
        || worker.turnReservations > 0
        || worker.backgroundTasks.size > 0
        || worker.backgroundContinuations.size > 0
        || worker.detachedQuestions.size > 0
        || worker.detachedApprovalControllers.size > 0
        || worker.activeHookTurn?.originKind === "task"
        || now - worker.lastActivityAt < this.idleWorkerTtlMs
      ) {
        continue;
      }
      this.killProcessTreeFn(worker.child.pid);
      this.removeWorker(worker);
    }
  }

  /** Drops task-list labels of work that is neither running nor within its tombstone window. */
  private forgetEndedTaskListEntries(worker: KimiWorker): void {
    for (const taskId of worker.taskListEntries.keys()) {
      if (!worker.backgroundTasks.has(taskId) && !worker.terminalBackgroundTasks.has(taskId)) worker.taskListEntries.delete(taskId);
    }
  }

  private pruneExpiredBackgroundTasks(worker: KimiWorker, now: number): void {
    if (this.backgroundTaskMaxAgeMs > 0) {
      for (const [taskId, task] of worker.backgroundTasks.entries()) {
        if (now - task.lastSeenAt < this.backgroundTaskMaxAgeMs) {
          continue;
        }
        if (task.notificationTimer) {
          clearTimeout(task.notificationTimer);
        }
        worker.backgroundTasks.delete(taskId);
        if (!worker.backgroundContinuations.has(taskId)) {
          const sessionId = task.sessionId ?? worker.currentSessionId ?? undefined;
          this.rememberTerminalBackgroundTask(worker, taskId, {
            startedInTurnId: task.startedInTurnId,
            workflowId: task.workflowId,
            sessionId,
            status: "failed",
            summary: task.description,
            onEngineEvent: task.onEngineEvent ?? worker.onEngineEvent,
            onApprovalRequest: task.onApprovalRequest,
            taskOriginReviewStarted: false,
            suppressUserDelivery: task.suppressUserDelivery,
          });
          void this.emitEngineEvent(task.onEngineEvent ?? worker.onEngineEvent, {
            type: "task_notification",
            // The text is the fallback for logs; a person reads the App's own line (reason).
            text: `${task.description ?? "Kimi background task"} produced no terminal notification before the safety timeout and was settled quietly.`,
            reason: "no_result",
            sessionId,
            taskId,
            status: "failed",
            suppressUserDelivery: true,
            ...(task.description ? { summary: task.description } : {}),
          });
        }
      }
      for (const continuation of worker.backgroundContinuations.values()) {
        if (now - continuation.lastSeenAt < this.backgroundTaskMaxAgeMs) {
          continue;
        }
        void this.finishKimiBackgroundContinuation(worker, continuation, {
          status: "failed",
          note: "review_timeout",
          safetyExpiry: true,
        });
      }
    }
    for (const [taskId, terminal] of worker.terminalBackgroundTasks.entries()) {
      if (now - terminal.terminalAt >= DEFAULT_BACKGROUND_TASK_TOMBSTONE_TTL_MS) {
        worker.terminalBackgroundTasks.delete(taskId);
      }
    }
    // The task list is read only while its panel is open; forget its labels here too.
    this.forgetEndedTaskListEntries(worker);
    if (this.backgroundTaskMaxAgeMs > 0) {
      for (const [toolCallId, question] of worker.detachedQuestions.entries()) {
        if (now - question.lastSeenAt < this.backgroundTaskMaxAgeMs) {
          continue;
        }
        worker.detachedApprovalControllers.get(toolCallId)?.controller.abort(
          new Error("Kimi background question expired before it was answered"),
        );
        worker.detachedApprovalControllers.delete(toolCallId);
        worker.detachedQuestions.delete(toolCallId);
      }
      for (const [toolCallId, approval] of worker.detachedApprovalControllers.entries()) {
        if (now - approval.startedAt < this.backgroundTaskMaxAgeMs) {
          continue;
        }
        approval.controller.abort(new Error("Kimi background question expired before it was answered"));
        worker.detachedApprovalControllers.delete(toolCallId);
      }
    }
    this.pruneIgnoredKimiHookTerminals(worker, now);
    this.isIgnoredKimiHookTurnActive(worker, now);
  }

  private async failBackgroundTasks(worker: KimiWorker): Promise<void> {
    if (worker.removed || (worker.backgroundTasks.size === 0 && worker.backgroundContinuations.size === 0)) {
      return;
    }
    const deliveries: Array<Promise<void>> = [];
    for (const continuation of worker.backgroundContinuations.values()) {
      if (continuation.fallbackTimer) {
        clearTimeout(continuation.fallbackTimer);
      }
      if (continuation.terminalTimer) {
        clearTimeout(continuation.terminalTimer);
      }
      continuation.approvalAbortController.abort();
      const task = worker.backgroundTasks.get(continuation.taskId);
      if (task?.notificationTimer) {
        clearTimeout(task.notificationTimer);
      }
      worker.backgroundTasks.delete(continuation.taskId);
      this.rememberTerminalBackgroundTask(worker, continuation.taskId, {
        startedInTurnId: continuation.startedInTurnId ?? task?.startedInTurnId,
        workflowId: continuation.workflowId,
        sessionId: continuation.sessionId ?? task?.sessionId ?? worker.currentSessionId ?? undefined,
        status: "failed",
        summary: continuation.summary ?? task?.description,
        onEngineEvent: continuation.onEngineEvent ?? task?.onEngineEvent ?? worker.onEngineEvent,
        onApprovalRequest: continuation.onApprovalRequest ?? task?.onApprovalRequest,
        taskOriginReviewStarted: continuation.taskOriginReviewStarted === true,
        suppressUserDelivery: continuation.suppressUserDelivery ?? task?.suppressUserDelivery,
      });
      const hasLinkedReplacement = [...worker.backgroundTasks.values()].some((candidate) => (
        candidate.workflowId === continuation.workflowId
      ));
      deliveries.push(this.emitEngineEvent(continuation.onEngineEvent ?? task?.onEngineEvent ?? worker.onEngineEvent, {
        type: "task_notification",
        text: `${continuation.summary ?? task?.description ?? "Kimi background task"} stopped because the Kimi engine process exited before its result review completed.`,
        reason: "engine_exit",
        sessionId: continuation.sessionId ?? task?.sessionId ?? worker.currentSessionId ?? undefined,
        taskId: continuation.taskId,
        status: "failed",
        origin: kimiNotificationOrigin(continuation.startedInTurnId ?? task?.startedInTurnId),
        ...(continuation.summary || task?.description
          ? { summary: continuation.summary ?? task?.description }
          : {}),
        ...(hasLinkedReplacement || continuation.suppressUserDelivery || task?.suppressUserDelivery
          ? { suppressUserDelivery: true }
          : {}),
      }));
    }
    worker.backgroundContinuations.clear();
    for (const task of worker.backgroundTasks.values()) {
      if (task.notificationTimer) {
        clearTimeout(task.notificationTimer);
      }
      this.rememberTerminalBackgroundTask(worker, task.taskId, {
        startedInTurnId: task.startedInTurnId,
        workflowId: task.workflowId,
        sessionId: task.sessionId ?? worker.currentSessionId ?? undefined,
        status: "failed",
        summary: task.description,
        onEngineEvent: task.onEngineEvent ?? worker.onEngineEvent,
        onApprovalRequest: task.onApprovalRequest,
        taskOriginReviewStarted: false,
        suppressUserDelivery: task.suppressUserDelivery,
      });
      deliveries.push(this.emitEngineEvent(task.onEngineEvent ?? worker.onEngineEvent, {
        type: "task_notification",
        text: `${task.description ?? "Kimi background task"} stopped because the Kimi engine process exited before completion.`,
        reason: "engine_exit",
        sessionId: task.sessionId ?? worker.currentSessionId ?? undefined,
        taskId: task.taskId,
        status: "failed",
        origin: kimiNotificationOrigin(task.startedInTurnId),
        ...(task.description ? { summary: task.description } : {}),
        ...(task.suppressUserDelivery ? { suppressUserDelivery: true } : {}),
      }));
    }
    worker.backgroundTasks.clear();
    worker.activeHookTurn = undefined;
    worker.ignoredHookTurn = undefined;
    worker.pendingHookTerminal = undefined;
    worker.ignoredHookTerminalStarts.length = 0;
    await Promise.allSettled(deliveries);
  }

  private removeWorker(worker: KimiWorker): void {
    // Any path that removes the worker also ends its detached work. Emit a
    // terminal event before marking it removed so timeline restart guards do
    // not retain dead tasks until the six-hour stale cutoff.
    void this.failBackgroundTasks(worker);
    this.releaseAllAcpTerminals(worker);
    worker.removed = true;
    this.rejectBackgroundContinuationWaiters(worker, new Error("Kimi ACP worker was removed"));
    for (const task of worker.backgroundTasks.values()) {
      if (task.notificationTimer) {
        clearTimeout(task.notificationTimer);
      }
    }
    worker.backgroundTasks.clear();
    for (const continuation of worker.backgroundContinuations.values()) {
      if (continuation.fallbackTimer) {
        clearTimeout(continuation.fallbackTimer);
      }
      if (continuation.terminalTimer) {
        clearTimeout(continuation.terminalTimer);
      }
      continuation.approvalAbortController.abort();
    }
    worker.backgroundContinuations.clear();
    worker.detachedQuestions.clear();
    for (const approval of worker.detachedApprovalControllers.values()) {
      approval.controller.abort(new Error("Kimi ACP worker was removed"));
    }
    worker.detachedApprovalControllers.clear();
    worker.terminalBackgroundTasks.clear();
    worker.activeHookTurn = undefined;
    worker.pendingHookTerminal = undefined;
    worker.ignoredHookTerminalStarts.length = 0;
    if (worker.kimiTurnWatchTimer) {
      clearTimeout(worker.kimiTurnWatchTimer);
      worker.kimiTurnWatchTimer = undefined;
    }
    for (const [key, candidate] of this.workers.entries()) {
      if (candidate === worker) {
        this.workers.delete(key);
      }
    }
  }

  async getAccountQuota(options: EngineQuotaReadOptions): Promise<EngineQuotaReadResult> {
    const captureScope = () => this.quotaCache.capture("process");
    const scope = captureScope();
    if (this.destroyed || this.destroyPromise) return this.quotaCache.failure(scope, "cancelled");
    const cached = this.quotaCache.response(scope, options);
    if (cached) return cached;
    return readOwnedKimiQuota({
      executable: this.kimiExecutable,
      cwd: this.workspacePath,
      env: this.childEnv,
      spawn: this.spawnKimi as unknown as KimiQuotaSpawn,
      cache: this.quotaCache,
      scope,
      options,
      captureScope,
      fetchFn: this.quotaFetchFn,
    });
  }

  destroy(): Promise<void> {
    if (!this.destroyPromise) {
      this.destroyed = true;
      this.historyLifetime.abort(new Error("Adapter destroyed"));
      this.destroyPromise = this.destroyInternal();
    }
    return this.destroyPromise;
  }

  private async destroyInternal(): Promise<void> {
    await cancelOwnedKimiQuotaReads(this.quotaCache).catch(() => undefined);
    this.quotaCache.invalidate();
    const controls = [...this.historyControls];
    for (const [stop] of controls) stop();
    const controlResults = await Promise.allSettled(controls.map(([, finished]) => finished));
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
    }
    await Promise.allSettled([...this.sideSessions].map((dispose) => dispose()));
    const hookRelayPromise = this.hookRelayPromise;
    let hookRelayRuntime = this.hookRelayRuntime;
    this.hookRelayRuntime = undefined;
    if (!hookRelayRuntime && hookRelayPromise) {
      // Startup installs the relay plugin before publishing the runtime. Wait
      // for that work so destroy cannot return while files are still changing
      // or let createWorker continue after shutdown.
      hookRelayRuntime = await hookRelayPromise.catch(() => null) ?? undefined;
    }
    if (hookRelayRuntime) {
      await hookRelayRuntime.close().catch(() => undefined);
    }
    const seen = new Set<KimiWorker>();
    for (const worker of this.workers.values()) {
      if (seen.has(worker)) {
        continue;
      }
      seen.add(worker);
      const pending = worker.pendingTurn;
      if (pending) {
        pending.stopError = new Error("Adapter destroyed");
        pending.rejectFailure(pending.stopError);
        this.finishPendingTurn(worker, pending);
      }
      worker.rejectFailure(pending?.stopError ?? new Error("Adapter destroyed"));
      await this.failBackgroundTasks(worker);
      this.killProcessTreeFn(worker.child.pid);
      this.removeWorker(worker);
    }
    this.workers.clear();
    this.pendingWorkers.clear();
    if (controlResults.some(result => result.status === "rejected")) throw new KimiHistoryError("not_ready");
  }
}
