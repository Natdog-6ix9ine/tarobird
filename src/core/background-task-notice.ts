import { randomUUID } from "node:crypto";
import type { EngineStreamEvent } from "../codex/adapter.js";
import type { RunScope } from "../client-protocol/run.js";
import type { Locale } from "../runtime/locale.js";
import { hostT } from "../locales/index.js";
import { channelProfile, type ChannelProfile } from "./channel-profile.js";
import { splitMessageContext } from "./message-normalizer.js";

type Notification = Extract<EngineStreamEvent, { type: "task_notification" }>;
const NOTE_KEYS: Record<NonNullable<Notification["note"]>, string> = {
  review_timeout: "引擎没有在限定时间内完成对这个后台结果的复核。",
  review_failed: "引擎复核这个后台结果时失败了。",
  review_interrupted: "引擎对这个后台结果的复核被中断了。",
};
export function backgroundTaskBody(event: Notification, locale: Locale): string {
  const note = event.note ? hostT(locale, NOTE_KEYS[event.note]) : undefined;
  // The task's name, when the engine gave one, says which task this is about. A note already says why there
  // is nothing more, so it stands in for the general line.
  if (event.reason === "no_result") return [event.summary?.trim(), note ?? hostT(locale, "引擎没有提供更多结果。")].filter(Boolean).join("\n\n");
  if (event.reason === "engine_exit") return [event.summary?.trim(), hostT(locale, "引擎进程已退出，未收到此任务的完成结果。")].filter(Boolean).join("\n\n");
  return [event.text, note].filter(Boolean).join("\n\n");
}
export function backgroundTaskReplyTo(event: Notification, replyTo?: string, profile: ChannelProfile = channelProfile()): string | undefined {
  // A recovered task may be delivered through the new turn's callback. That
  // callback is not evidence that the new prompt started the old task.
  return profile === "gateway" && event.origin === "unattributed" ? undefined : replyTo;
}
export function backgroundTaskContext(event: Pick<Notification, "origin">, locale: Locale): string | undefined {
  if (!event.origin) return;
  if (event.origin === "unattributed") {
    return hostT(locale, "后台任务结果 · 暂时无法确认关联的原请求。这是独立通知，不是当前提问的回答。");
  }
  return hostT(locale, "后台任务结果 · 这是关联请求的后续通知。");
}

export const SUBAGENT_WAKE_GRACE_MS = 10 * 60_000;
export const MAX_SUBAGENT_WAKE_DEPTH = 2;
export const SUBAGENT_WAKE_INSTRUCTION = "Summarise these results for the user, state what's done, what failed and the next step. Don't repeat raw logs.";
const MAX_RESULT_CHARS_PER_TASK = 4_000;
const MAX_TOTAL_RESULTS_CHARS = 16_000;

export interface CollectedSubagentResult {
  id: string;
  label: string;
  status: "completed" | "failed" | "interrupted" | "unknown";
  text: string;
  at: number;
}

export function normalizeSubagentResultStatus(
  status?: string,
  reason?: Notification["reason"],
): CollectedSubagentResult["status"] {
  if (reason === "engine_exit") return "interrupted";
  const raw = status?.trim().toLowerCase() ?? "";
  if (["done", "completed", "success", "succeeded"].includes(raw)) return "completed";
  if (["failed", "error"].includes(raw)) return "failed";
  if (["stopped", "interrupted", "cancelled", "canceled", "aborted", "killed"].includes(raw)) return "interrupted";
  return "unknown";
}

function safeSliceHead(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let end = maxChars;
  if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1] ?? "")) end -= 1;
  return value.slice(0, end);
}

function safeSliceTail(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let start = value.length - maxChars;
  if (start < value.length && /[\uDC00-\uDFFF]/.test(value[start] ?? "")) start += 1;
  return value.slice(start);
}

export function truncateSubagentResultText(text: string, maxChars = MAX_RESULT_CHARS_PER_TASK): string {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length <= maxChars) return cleaned;
  const marker = "\n…[truncated]…\n";
  const budget = Math.max(64, maxChars - marker.length);
  const headBudget = Math.max(32, Math.floor(budget * 0.65));
  const tailBudget = Math.max(32, budget - headBudget);
  return `${safeSliceHead(cleaned, headBudget).trimEnd()}${marker}${safeSliceTail(cleaned, tailBudget).trimStart()}`;
}

export function formatCollectedSubagentResultsBlock(results: readonly CollectedSubagentResult[]): string {
  if (results.length === 0) return "";
  const perItemCap = Math.min(
    MAX_RESULT_CHARS_PER_TASK,
    Math.max(400, Math.floor(MAX_TOTAL_RESULTS_CHARS / results.length)),
  );
  const entries = results.map((item, index) => {
    const label = (item.label.trim() || item.id).replace(/[\r\n]+/g, " ").slice(0, 200);
    const body = truncateSubagentResultText(item.text, perItemCap);
    return body
      ? `[${index + 1}] ${label} (status: ${item.status})\n${body}`
      : `[${index + 1}] ${label} (status: ${item.status})`;
  });
  return `<background_results>\n${entries.join("\n\n")}\n</background_results>`;
}

export function buildSubagentWakePrompt(
  results: readonly CollectedSubagentResult[],
  options?: { timedOut?: boolean; pendingCount?: number },
): string {
  const lines = [
    "[System note: Background sub-task results collected after your previous turn]",
    `${SUBAGENT_WAKE_INSTRUCTION} Reply in the user's language.`,
    ...(options?.timedOut && (options.pendingCount ?? 0) > 0
      ? [`Note: ${options.pendingCount} background task(s) did not report before the 10-minute grace timeout.`]
      : []),
    "",
    formatCollectedSubagentResultsBlock(results),
  ];
  return lines.join("\n");
}

export function mergeSubagentResultsIntoUserPrompt(
  results: readonly CollectedSubagentResult[],
  userText: string,
): string {
  if (results.length === 0) return userText;
  const note = [
    "[System note: Background sub-task results finished before this user message. Prioritize answering the user's message below and incorporate these results where relevant. Don't repeat raw logs.]",
    formatCollectedSubagentResultsBlock(results),
  ].join("\n");
  const { envelope, body } = splitMessageContext(userText);
  const trimmedBody = body.trim();
  return [envelope, note, trimmedBody].filter((part) => part.length > 0).join("\n\n");
}

type CancelableQueue = { cancel(chatId: string | number, taskId: string): boolean };

interface InternalRound {
  readonly id: string;
  readonly conversationKey: string;
  readonly chatQueue: CancelableQueue;
  readonly depth: number;
  readonly wakeEligible: boolean;
  readonly enqueueWake: (info: { taskId: string; depth: number; timedOut: boolean; pendingCount: number }) => void;
  engineSettled: boolean;
  turnFinalized: boolean;
  promptDrained: boolean;
  stoppedByUser: boolean;
  supersededByUser: boolean;
  wakeFired: boolean;
  graceExpired: boolean;
  graceTimer?: ReturnType<typeof setTimeout>;
  wakeMicrotaskArmed: boolean;
  queuedWakeTaskId?: string;
  wakeStarted: boolean;
  outstandingIds: Set<string>;
  settledIds: Set<string>;
  scopeToCanonical: Map<string, string>;
  labels: Map<string, string>;
  postTurnResultsCount: number;
  adoptedBy?: InternalRound;
}

interface ConversationMailbox {
  pendingResults: Map<string, CollectedSubagentResult>;
  activeRound?: InternalRound;
}

const runtimeMailboxes = new WeakMap<object, Map<string, ConversationMailbox>>();

function getMailbox(runtime: object, conversationKey: string): ConversationMailbox {
  let map = runtimeMailboxes.get(runtime);
  if (!map) {
    map = new Map();
    runtimeMailboxes.set(runtime, map);
  }
  let mailbox = map.get(conversationKey);
  if (!mailbox) {
    mailbox = { pendingResults: new Map() };
    map.set(conversationKey, mailbox);
  }
  return mailbox;
}

function clearGraceTimer(round: InternalRound | undefined): void {
  if (round?.graceTimer) {
    clearTimeout(round.graceTimer);
    round.graceTimer = undefined;
  }
}

function cancelUnstartedWakeTask(round: InternalRound | undefined): void {
  if (!round || !round.queuedWakeTaskId || round.wakeStarted) return;
  round.chatQueue.cancel(round.conversationKey, round.queuedWakeTaskId);
  round.queuedWakeTaskId = undefined;
}

/** Called when a user message enters the conversation: cancels any pending/queued
 * wake turn so the user's turn takes priority and merges collected results instead. */
export function supersedePendingSubagentWake(
  runtime: { chatQueue: CancelableQueue },
  conversationKey: string,
): void {
  const mailbox = runtimeMailboxes.get(runtime)?.get(conversationKey);
  const round = mailbox?.activeRound;
  if (!round) return;
  round.supersededByUser = true;
  clearGraceTimer(round);
  cancelUnstartedWakeTask(round);
}

/** Called on explicit /stop: cancels any pending/queued wake and drops unmerged results. */
export function cancelPendingSubagentWakeOnStop(
  runtime: { chatQueue: CancelableQueue },
  conversationKey: string,
): void {
  const mailbox = runtimeMailboxes.get(runtime)?.get(conversationKey);
  if (!mailbox) return;
  const round = mailbox.activeRound;
  if (round) {
    round.stoppedByUser = true;
    clearGraceTimer(round);
    cancelUnstartedWakeTask(round);
  }
  mailbox.pendingResults.clear();
}

/** Drain all pending collected background results for a conversation (for a wake turn or user turn). */
export function drainPendingSubagentResults(
  runtime: object,
  conversationKey: string,
  options?: { forWakeTaskId?: string },
): { results: CollectedSubagentResult[]; pendingCount: number } {
  const mailbox = runtimeMailboxes.get(runtime)?.get(conversationKey);
  if (!mailbox) return { results: [], pendingCount: 0 };
  const round = mailbox.activeRound;
  if (options?.forWakeTaskId) {
    if (!round || round.queuedWakeTaskId !== options.forWakeTaskId || round.supersededByUser || round.stoppedByUser) {
      return { results: [], pendingCount: 0 };
    }
    round.wakeStarted = true;
  }
  const results = [...mailbox.pendingResults.values()];
  mailbox.pendingResults.clear();
  const pendingCount = round?.outstandingIds.size ?? 0;
  if (round && !options?.forWakeTaskId) {
    round.promptDrained = true;
    round.postTurnResultsCount = 0;
  }
  return { results, pendingCount };
}

export interface SubagentTurnRoundController {
  onBackgroundTaskStarted(event: Extract<EngineStreamEvent, { type: "background_task_started" }>): void;
  onSubagentActivity(event: Extract<EngineStreamEvent, { type: "subagent_activity" }>): void;
  onScopeStarted(info: { scope: RunScope; taskId?: string; origin: "bound" | "unattributed"; attached: boolean; foregroundEnded: boolean }): void;
  onScopeSettled(report: { scope: RunScope; taskId?: string; origin: "bound" | "unattributed"; status: string; text: string; attached: boolean; foregroundEnded: boolean }): void;
  onTaskNotification(event: Notification, locale: Locale): void;
  markEngineSettled(): void;
  onTurnFinalized(options: { stoppedByUser: boolean }): void;
}

export function beginSubagentTurnRound(options: {
  runtime: { chatQueue: CancelableQueue };
  conversationKey: string;
  depth: number;
  wakeEligible: boolean;
  graceMs?: number;
  enqueueWake: (info: { taskId: string; depth: number; timedOut: boolean; pendingCount: number }) => void;
}): SubagentTurnRoundController {
  const mailbox = getMailbox(options.runtime, options.conversationKey);
  const previous = mailbox.activeRound;
  const graceMs = options.graceMs ?? SUBAGENT_WAKE_GRACE_MS;
  const round: InternalRound = {
    id: randomUUID(),
    conversationKey: options.conversationKey,
    chatQueue: options.runtime.chatQueue,
    depth: options.depth,
    wakeEligible: options.wakeEligible,
    enqueueWake: options.enqueueWake,
    engineSettled: false,
    turnFinalized: false,
    promptDrained: false,
    stoppedByUser: false,
    supersededByUser: false,
    wakeFired: false,
    graceExpired: false,
    wakeMicrotaskArmed: false,
    wakeStarted: false,
    outstandingIds: new Set(),
    settledIds: new Set(),
    scopeToCanonical: new Map(),
    labels: new Map(),
    postTurnResultsCount: mailbox.pendingResults.size,
  };

  if (previous) {
    clearGraceTimer(previous);
    cancelUnstartedWakeTask(previous);
    if (options.depth === 0) {
      previous.supersededByUser = true;
      if (options.wakeEligible && previous.outstandingIds.size > 0 && !previous.stoppedByUser) {
        previous.adoptedBy = round;
        for (const id of previous.outstandingIds) round.outstandingIds.add(id);
        for (const [k, v] of previous.scopeToCanonical) round.scopeToCanonical.set(k, v);
        for (const [k, v] of previous.labels) round.labels.set(k, v);
      }
    }
  }
  mailbox.activeRound = round;

  const resolveOwner = (source: InternalRound): { target: InternalRound; inherited: boolean } => {
    let current = source;
    let inherited = false;
    const visited = new Set<InternalRound>();
    while (current.adoptedBy && !visited.has(current)) {
      visited.add(current);
      current = current.adoptedBy;
      inherited = true;
    }
    return { target: current, inherited };
  };

  const armGraceTimerIfNeeded = (target: InternalRound): void => {
    if (!target.wakeEligible || target.stoppedByUser || target.supersededByUser || target.wakeFired || target.graceExpired) return;
    if (!target.turnFinalized || target.outstandingIds.size === 0 || target.graceTimer) return;
    target.graceTimer = setTimeout(() => {
      target.graceTimer = undefined;
      target.graceExpired = true;
      maybeTriggerWake(target, true);
    }, graceMs);
    target.graceTimer.unref?.();
  };

  const maybeTriggerWake = (target: InternalRound, fromTimeout = false): void => {
    if (!target.wakeEligible || target.stoppedByUser || target.supersededByUser || target.wakeFired) return;
    if (!target.turnFinalized) return;
    if (target.postTurnResultsCount === 0 || mailbox.pendingResults.size === 0) return;
    const readyAllDone = target.outstandingIds.size === 0;
    const readyGrace = fromTimeout || target.graceExpired;
    if (!readyAllDone && !readyGrace) {
      armGraceTimerIfNeeded(target);
      return;
    }
    if (target.wakeMicrotaskArmed) return;
    target.wakeMicrotaskArmed = true;
    queueMicrotask(() => {
      target.wakeMicrotaskArmed = false;
      if (!target.wakeEligible || target.stoppedByUser || target.supersededByUser || target.wakeFired) return;
      if (target.postTurnResultsCount === 0 || mailbox.pendingResults.size === 0) return;
      if (target.outstandingIds.size > 0 && !target.graceExpired) {
        armGraceTimerIfNeeded(target);
        return;
      }
      target.wakeFired = true;
      clearGraceTimer(target);
      const timedOut = target.outstandingIds.size > 0 && target.graceExpired;
      const taskId = `wake_${randomUUID()}`;
      target.queuedWakeTaskId = taskId;
      target.enqueueWake({
        taskId,
        depth: target.depth + 1,
        timedOut,
        pendingCount: target.outstandingIds.size,
      });
    });
  };

  const canonicalId = (target: InternalRound, taskId?: string, scopeId?: string): string => {
    if (taskId && scopeId) {
      target.scopeToCanonical.set(scopeId, taskId);
      if (target.outstandingIds.delete(scopeId) && !target.settledIds.has(taskId)) {
        target.outstandingIds.add(taskId);
      }
      return taskId;
    }
    if (taskId) return taskId;
    if (scopeId) return target.scopeToCanonical.get(scopeId) ?? scopeId;
    return randomUUID();
  };

  const registerOutstanding = (target: InternalRound, id: string, label?: string): void => {
    if (label?.trim()) target.labels.set(id, label.trim());
    if (target.settledIds.has(id)) return;
    target.outstandingIds.add(id);
    armGraceTimerIfNeeded(target);
  };

  const markSettled = (target: InternalRound, taskId?: string, scopeId?: string): string => {
    const id = canonicalId(target, taskId, scopeId);
    target.settledIds.add(id);
    target.outstandingIds.delete(id);
    if (scopeId) {
      target.settledIds.add(scopeId);
      target.outstandingIds.delete(scopeId);
    }
    if (target.outstandingIds.size === 0) clearGraceTimer(target);
    return id;
  };

  const recordResult = (
    target: InternalRound,
    inherited: boolean,
    entry: { id: string; label?: string; status: CollectedSubagentResult["status"]; text: string },
    arrivedAfterEngine: boolean,
  ): void => {
    if (!target.wakeEligible || target.stoppedByUser) return;
    const shouldStore = arrivedAfterEngine || (inherited && !target.stoppedByUser);
    if (!shouldStore) return;
    const label = entry.label?.trim() || target.labels.get(entry.id) || entry.id;
    mailbox.pendingResults.set(entry.id, {
      id: entry.id,
      label,
      status: entry.status,
      text: entry.text,
      at: Date.now(),
    });
    if (arrivedAfterEngine || (inherited && target.promptDrained)) {
      target.postTurnResultsCount += 1;
    }
    maybeTriggerWake(target);
  };

  return {
    onBackgroundTaskStarted(event) {
      if (event.origin === "unattributed") return;
      const { target } = resolveOwner(round);
      registerOutstanding(target, event.taskId, event.description);
    },
    onSubagentActivity(event) {
      const { target, inherited } = resolveOwner(round);
      if (event.kind === "started") {
        registerOutstanding(target, event.agentId, event.label);
        return;
      }
      if (event.kind === "completed" || event.kind === "interrupted") {
        const id = markSettled(target, event.agentId);
        if (!mailbox.pendingResults.has(id)) {
          recordResult(
            target,
            inherited,
            {
              id,
              label: event.label,
              status: event.kind === "interrupted" ? "interrupted" : "completed",
              text: "",
            },
            target.engineSettled,
          );
        } else {
          maybeTriggerWake(target);
        }
      }
    },
    onScopeStarted(info) {
      if (info.origin === "unattributed") return;
      const { target } = resolveOwner(round);
      const id = canonicalId(target, info.taskId, info.scope.id);
      registerOutstanding(target, id, info.scope.label);
    },
    onScopeSettled(report) {
      if (report.origin === "unattributed") return;
      const { target, inherited } = resolveOwner(round);
      const id = markSettled(target, report.taskId, report.scope.id);
      if (report.attached) {
        maybeTriggerWake(target);
        return;
      }
      recordResult(
        target,
        inherited,
        {
          id,
          label: report.scope.label,
          status: normalizeSubagentResultStatus(report.status),
          text: report.text,
        },
        target.engineSettled || report.foregroundEnded,
      );
    },
    onTaskNotification(event, locale) {
      if (event.origin === "unattributed" || event.status === "update") return;
      const { target, inherited } = resolveOwner(round);
      if (event.settlesCurrentTurn) {
        markSettled(target, event.taskId, event.scopeId);
        maybeTriggerWake(target);
        return;
      }
      if (event.suppressUserDelivery) {
        if (!target.engineSettled || event.reason === "no_result" || event.reason === "engine_exit") {
          markSettled(target, event.taskId, event.scopeId);
          maybeTriggerWake(target);
        }
        return;
      }
      const id = markSettled(target, event.taskId, event.scopeId);
      const text = backgroundTaskBody(event, locale);
      recordResult(
        target,
        inherited,
        {
          id,
          label: event.summary,
          status: normalizeSubagentResultStatus(event.status, event.reason),
          text,
        },
        target.engineSettled,
      );
    },
    markEngineSettled() {
      round.engineSettled = true;
    },
    onTurnFinalized({ stoppedByUser }) {
      round.engineSettled = true;
      round.turnFinalized = true;
      if (stoppedByUser) {
        round.stoppedByUser = true;
        clearGraceTimer(round);
        cancelUnstartedWakeTask(round);
        if (mailbox.activeRound === round) mailbox.pendingResults.clear();
        return;
      }
      if (round.outstandingIds.size > 0) {
        armGraceTimerIfNeeded(round);
      }
      maybeTriggerWake(round);
    },
  };
}
