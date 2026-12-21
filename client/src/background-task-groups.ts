import type { Message, Block } from "../../src/client-protocol/index.js";
import { isRunActive, nativeRun, runSummarySchema, type RunSummary } from "../../src/client-protocol/run.js";
import { backgroundTaskNotice } from "../../src/client-protocol/background-task.js";
import { backgroundTaskGroupSchema } from "../../src/client-protocol/background-task-group.js";
import { scopedTaskLabelSchema } from "../../src/client-protocol/engine-tasks.js";

export type BackgroundTaskRow = { message: Message; block: Extract<Block, { type: "card" }>; run: RunSummary; scopeId: string };
export type BackgroundTaskGroup = { key: string; anchor: Message; tasks: BackgroundTaskRow[] };
export type FoldedTask = { message: Message; block: Extract<Block, { type: "card" }>; run?: RunSummary; parentId?: string };

export function foldedTaskBlock(message: Message) {
  if (message.authorType !== "bot" || message.status === "deleted" || message.forwardedFrom || message.botSource || message.blocks.length !== 1) return;
  const block = message.blocks[0];
  const scoped = block?.type === "card" && block.extra?.scopedRun;
  if (!(block?.type === "card" && scoped && typeof scoped === "object" && "foldIntoParent" in scoped && scoped.foldIntoParent === true)) return;
  // Only settled results fold into the parent reply. Live, waiting or uncertain
  // sub-tasks keep their task row (progress, stop, approvals) until they finish.
  if (message.status !== "complete") return;
  // Grouped tasks already have a compact, foldable group card; folding one
  // member out would change the group's counts and controls.
  if (block.extra?.backgroundTaskGroup !== undefined) return;
  const { foldIntoParent: _fold, ...summary } = scoped as Record<string, unknown>;
  const run = runSummarySchema.safeParse(summary).data;
  if (!run || isRunActive(run.phase) || run.phase !== "done") return;
  const notice = backgroundTaskNotice(block);
  if (notice?.delivery || (notice?.status && notice.status !== "done")) return;
  return block;
}

function projectFoldedTasks(messages: Message[], turnKey: (message: Message) => string) {
  const tasks: FoldedTask[] = [], byParent = new Map<string, FoldedTask[]>(), ids = new Set<string>();
  const parents = new Map<string, Message>(), turns = new Map<string, Message | null>();
  for (const message of messages) {
    const block = foldedTaskBlock(message);
    if (block) {
      const { foldIntoParent: _foldIntoParent, ...summary } = block.extra!.scopedRun as Record<string, unknown>;
      const run = runSummarySchema.safeParse(summary).data;
      const direct = message.replyTo && parents.get(message.replyTo);
      const parent = direct && direct.conversationId === message.conversationId && direct.authorId === message.authorId
        ? direct : message.replyTo ? turns.get(turnKey(message)) : undefined;
      const task = { message, block, run, parentId: parent?.id };
      tasks.push(task);
      ids.add(message.id);
      if (parent) {
        const siblings = byParent.get(parent.id) ?? [];
        siblings.push(task);
        byParent.set(parent.id, siblings);
      }
    } else if (message.authorType === "bot" && message.status !== "deleted" && !message.forwardedFrom && !message.botSource &&
      message.blocks.some(block => block.type === "card" && block.extra?.scopedRun === undefined && nativeRun(block))) {
      parents.set(message.id, message);
      if (message.replyTo) {
        const key = turnKey(message);
        turns.set(key, turns.has(key) ? null : message);
      }
    }
  }
  return { tasks, byParent, ids };
}

export function taskPhase(task: BackgroundTaskRow): RunSummary["phase"] {
  const notice = backgroundTaskNotice(task.block);
  if (notice?.status === "error" || notice?.status === "stopped") return notice.status;
  if (notice?.delivery === "unconfirmed" || notice?.status === "unknown" || (notice?.status === "running" && task.run.phase === "done")) return "partial";
  if (task.message.status === "error") return isRunActive(task.run.phase) ? "interrupted" : "error";
  return task.run.phase;
}
export function taskGroupDisplay(group: BackgroundTaskGroup) {
  let live = false;
  for (const task of group.tasks) {
    const phase = taskPhase(task);
    if (phase === "waiting_answer" || phase === "waiting_approval" || (!isRunActive(phase) && phase !== "done")) return "attention";
    if (isRunActive(phase) || task.message.status !== "complete") live = true;
  }
  return live ? "live" : "done";
}
export function taskCounts(group: BackgroundTaskGroup) {
  const result = { running: 0, done: 0, error: 0, interrupted: 0, unknown: 0 };
  for (const task of group.tasks) {
    const phase = taskPhase(task);
    if (isRunActive(phase)) result.running++;
    else if (phase === "done") result.done++;
    else if (phase === "error") result.error++;
    else if (phase === "stopped" || phase === "interrupted") result.interrupted++;
    else result.unknown++;
  }
  return result;
}
/** A view over the original records, never a second source of execution state.
 * Rich/forwarded messages and unknown metadata retain their complete old view. */
export function groupBackgroundTasks(messages: Message[], supported = true) {
  const groups = new Map<string, BackgroundTaskGroup>();
  const turns = new Map<string, Message | null>();
  const turnKey = (message: Message) => JSON.stringify([message.conversationId, message.authorId, message.replyTo]);
  const folded = projectFoldedTasks(messages, turnKey);
  const reports: Message[] = [];
  const taskTargets = new Map<string, { messageId: string; taskId: string }>();
  if (supported) for (const message of messages) {
    if (folded.ids.has(message.id) || !message.replyTo || message.authorType !== "bot" || message.status === "deleted" || message.forwardedFrom || message.botSource || message.groupDiscussion) continue;
    for (const block of message.blocks) {
      if (block.type !== "card" || block.extra?.nativeRun === undefined) continue;
      const key = turnKey(message);
      turns.set(key, turns.has(key) || message.historyContext || !nativeRun(block) || block.extra.scopedRun !== undefined ? null : message);
    }
  }
  if (supported) for (const message of messages) {
    if (folded.ids.has(message.id) || message.authorType !== "bot" || message.status === "deleted" || message.historyContext || message.forwardedFrom || message.botSource || message.groupDiscussion || message.blocks.length !== 1) continue;
    const block = message.blocks[0]!;
    if (block.type !== "card" || block.extra?.nativeRun !== undefined || block.elements.some(element => element.type !== "markdown")) continue;
    if (block.extra?.promptQueue || block.extra?.botMessageError || block.extra?.runChanges) continue;
    const notice = backgroundTaskNotice(block);
    if (block.extra?.backgroundTask !== undefined && notice?.origin !== "bound") continue;
    const label = scopedTaskLabelSchema.safeParse(block.extra?.scopedTask);
    const meta = backgroundTaskGroupSchema.safeParse(block.extra?.backgroundTaskGroup), run = runSummarySchema.safeParse(block.extra?.scopedRun);
    if (block.extra?.backgroundTaskGroup === undefined && notice?.origin === "bound" && message.replyTo) {
      const turn = turns.get(turnKey(message));
      if (turn && run.success && label.data?.kind === "subagent") {
        const key = JSON.stringify([message.conversationId, message.authorId, turn.id, message.id, run.data.id]);
        const task = { message, block, run: run.data, scopeId: message.id };
        if (!isRunActive(taskPhase(task))) taskTargets.set(message.id, { messageId: turn.id, taskId: message.id });
        groups.set(key, { key, anchor: message, tasks: [task] });
      } else reports.push(message);
      continue;
    }
    if (!meta.success || !run.success || meta.data.runId !== run.data.id || label.data?.kind === "background") continue;
    const key = JSON.stringify([message.conversationId, message.authorId, message.replyTo ?? "", meta.data.groupId]);
    let group = groups.get(key);
    if (!group) { group = { key, anchor: message, tasks: [] }; groups.set(key, group); }
    group.tasks.push({ message, block, run: run.data, scopeId: meta.data.scopeId });
  }
  // Ambiguous duplicate scopes are shown independently; never hide evidence.
  for (const [key, group] of groups) {
    if (new Set(group.tasks.map(task => task.scopeId)).size !== group.tasks.length ||
        new Set(group.tasks.map(task => task.run.id)).size !== group.tasks.length) groups.delete(key);
  }
  const byAnchor = new Map<string, BackgroundTaskGroup>(), anchors = new Map<string, string>();
  const byTurn = new Map<string, BackgroundTaskGroup[]>();
  const related = new Map<string, BackgroundTaskGroup | null>();
  for (const group of groups.values()) {
    const key = turnKey(group.anchor), turn = turns.get(key);
    if (turn) {
      const list = byTurn.get(turn.id) ?? [];
      list.push(group);
      byTurn.set(turn.id, list);
    } else byAnchor.set(group.anchor.id, group);
    related.set(key, related.has(key) ? null : group);
    for (const task of group.tasks) {
      if (!taskTargets.has(task.message.id)) anchors.set(task.message.id, turn?.id ?? group.anchor.id);
    }
  }
  for (const message of reports) {
    const group = related.get(turnKey(message));
    if (!group || turns.get(turnKey(message)) === null) continue;
    const taskId = group.anchor.id;
    taskTargets.set(message.id, { messageId: anchors.get(taskId) ?? taskId, taskId });
  }
  for (const task of folded.tasks) if (task.parentId) anchors.set(task.message.id, task.parentId);
  return { groups: [...groups.values()], byAnchor, byTurn, taskTargets, anchors, folded,
    messages: messages.filter(message => !folded.ids.has(message.id) && (!anchors.has(message.id) || anchors.get(message.id) === message.id)) };
}
export function groupElapsed(group: BackgroundTaskGroup, now: number) {
  return Math.max(0, Math.max(...group.tasks.map(task => task.run.endedAt ?? (isRunActive(taskPhase(task)) ? Math.max(task.run.updatedAt, now) : task.run.updatedAt))) - Math.min(...group.tasks.map(task => task.run.startedAt)));
}
