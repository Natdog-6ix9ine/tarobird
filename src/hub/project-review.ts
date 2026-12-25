import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { parseApprovalInput } from "../client-protocol/approval-input.js";
import { createBotSchema } from "../client-protocol/bots.js";
import type { CardElement, Json, Message } from "../client-protocol/index.js";
import { projectSchema } from "../client-protocol/projects.js";
import { projectApprovalCommand } from "../core/project-command.js";
import { readBotPersona, replaceBotPersona, withBotInstructions, writeBotInstructions } from "../runtime/bot-instructions.js";
import { redactSecrets } from "../runtime/secret-redaction.js";
import {
  inspectReviewerToolEntries,
  LEGACY_REVIEWER_BOT_PERSONA,
  REVIEWER_BOT_PERSONA,
  truncateValueWithGuardianMarkers,
  type RiskLevel,
  type UserAuthorization,
} from "./guardian-policy.js";
import { readValidatedConfigFile } from "../state/instance-config.js";
import { currentPermission, defaultPermission, type PermissionChoice, type PermissionEngine } from "../state/permission-options.js";
import type { BotMessages } from "./bot-messages.js";
import type { HubDatabase } from "./database.js";
import type { HubStore } from "./store.js";
import { resolveInteractiveDecisionDeviceInTransaction } from "./local-controller.js";
import { HubError } from "./errors.js";

type TaskCardBinding = { id: string; attempt: number; inputMessageId: string; worktree: string };

export type DurableCardDecision = ({ runId: string; nodeIndex: number; round: number; task?: never }
  | { task: TaskCardBinding; runId?: never; nodeIndex?: never; round?: never }) & {
  projectId: string;
  ownerId: string;
  conversationId: string;
  botId: string;
  logicalRequestId: string;
  evidenceDigest: string;
  messageId: string;
  messageVersion: number;
  policyGeneration: number;
  reviewerId: string;
  bot: string;
  approvalMode: "suggest" | "auto";
  workerDigest?: string;
  state: "pending_review" | "allow_queued" | "allow_delivered" | "deny" | "escalate" | "reconciling" | "human_decided";
  automaticRecord?: unknown;
  terminalRecord?: unknown;
  reason?: string;
  riskLevel?: RiskLevel;
  userAuthorization?: UserAuthorization;
  clientActionId?: string;
  actionDeliveryId?: string;
  reviewRequestId: string;
  /** The reviewer was asked a second time because its first answer had no usable form. */
  reviewRepeated?: boolean;
  startedAt: number;
  submittedAt?: number;
  updatedAt: number;
};

const SECRET_PATTERN =
  /password|passwd|passphrase|secret|token|authorization|credential|private.key|bearer|api.?key|cookie|密码|令牌|密钥|凭据|:\/\/[^\s/]+@|[a-z\d+_-]{36,}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[\w.+/-]{6,}|\s(?:-u|--user|--key)\b|-----BEGIN [\w ]*KEY-----/i;

export function hasSecretLikeContent(text: string): boolean {
  return redactSecrets(text) !== text || SECRET_PATTERN.test(text);
}

const SECRET_VALUE_PATTERN =
  /(?:passw(?:or)?d|passphrase|密码|密钥|令牌|凭据)\\?["']?\s*[=:：]\s*\\?["']?(?=[^\s"',;，。]*\d)[\x21-\x7e]{6,}|:\/\/[^\s/]+@|[a-z\d+_-]{36,}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[\w.+/-]{6,}|-----BEGIN [\w ]*KEY-----/i;

/** For the owner's own task text, where "add a password field" is ordinary work: only an actual value counts, not the word or a Host id. */
export function hasSecretValue(text: string): boolean {
  const checked = text.replace(/\b(?:prj|req|sa2_task|client|gw)_[\da-f]{24,32}\b/g, "<id>");
  return redactSecrets(checked) !== checked || SECRET_VALUE_PATTERN.test(checked);
}

export const sha256 = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");

export const durableCardDecisionKey = (conversationId: string, logicalRequestId: string) =>
  `project-card-decision:v1:${conversationId}:${logicalRequestId}`;

export const PROJECT_CARD_DELIVERY_TIMEOUT_MS = 15_000;

export async function readDurableCardDecisionInTransaction(
  db: HubDatabase,
  conversationId: string,
  logicalRequestId: string,
): Promise<DurableCardDecision | undefined> {
  const row = await db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [durableCardDecisionKey(conversationId, logicalRequestId)]);
  if (!row) return undefined;
  try {
    const parsed: unknown = JSON.parse(row.value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as DurableCardDecision : undefined;
  } catch {
    return undefined;
  }
}

export async function writeDurableCardDecisionInTransaction(
  db: HubDatabase,
  decision: DurableCardDecision,
): Promise<void> {
  await db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [durableCardDecisionKey(decision.conversationId, decision.logicalRequestId), JSON.stringify(decision)],
  );
}

const approval = z.object({
  cctb_lark: z.literal("approval"),
  requestId: z.string().min(1),
  decision: z.literal("allow_once"),
  projectCommand: z.string().optional(),
});
const anyApprovalButton = z.union([z.object({
  cctb_lark: z.literal("approval"),
  requestId: z.string().min(1),
  decision: z.string().min(1),
}), z.object({ cctb_lark: z.literal("ask_user_question"), action: z.literal("form_submit"), requestId: z.string().min(1) })]);

const oneTimeAction = (message: Pick<Message, "blocks">) => {
  const visit = (elements: CardElement[]): CardElement[] =>
    elements.flatMap(element =>
      element.disabled
        ? []
        : element.type === "button" && element.actionId && !element.url && approval.safeParse(element.value).success
          ? [element]
          : visit(element.children ?? []),
    );
  const actions = message.blocks.flatMap(block =>
    block.type === "card" ? visit(block.elements).map(action => ({ action, block })) : [],
  );
  return actions.length === 1 ? actions[0] : undefined;
};

export function extractLogicalApprovalRequestId(message: Message): string | undefined {
  const visit = (elements: CardElement[]): string[] =>
    elements.flatMap(element => {
      if (element.disabled) return [];
      const parsed = element.type === "button" ? anyApprovalButton.safeParse(element.value) : undefined;
      return parsed?.success ? [parsed.data.requestId] : visit(element.children ?? []);
    });
  for (const block of message.blocks) {
    if (block.type !== "card") continue;
    const ids = visit(block.elements);
    if (ids[0]) return ids[0];
  }
  return undefined;
}

const IGNORED_CARD_INPUT_KEYS = new Set([
  "method",
  "raw",
  "itemId",
  "turnId",
  "threadId",
  "approvalId",
  "sessionId",
  "requestId",
  "callId",
  "toolUseId",
  "toolCallId",
  "description",
  "justification",
  "reason",
  "timeout",
  "timeoutMs",
]);

/** A task's worktree path contains long generated ids that look like a key. The Host made that path itself. */
export function withoutOwnPath(json: string, ownPath: string | undefined) {
  if (!ownPath) return json;
  const escaped = (value: string) => JSON.stringify(value).slice(1, -1);
  return json.replaceAll(escaped(ownPath), "<worktree>").replaceAll(escaped(ownPath.replaceAll("\\", "/")), "<worktree>");
}

const ENGINE_ID_KEYS = new Set(["threadId", "turnId", "itemId", "approvalId", "sessionId", "requestId", "callId", "toolUseId", "toolCallId"]);
const ENGINE_ID = /^(?:[a-z]+_)?(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-z]{8,64})$/i;

/** The engine adds its own session and call ids to a card. They look like a key but the Bot does not write them. */
const withoutEngineIds = (key: string, value: unknown) => ENGINE_ID_KEYS.has(key) && typeof value === "string" && ENGINE_ID.test(value) ? "<id>" : value;

/** The Bot's own explanation. A password form needs the word "password" there; only an actual value matters. */
const EXPLANATION_KEYS = new Set(["description", "justification", "reason"]);
const withoutExplanation = (key: string, value: unknown) => EXPLANATION_KEYS.has(key) && typeof value === "string" ? "" : withoutEngineIds(key, value);

function reviewDetail(elements: CardElement[], ownPath?: string) {
  const markdown = elements.find(element => element.type === "markdown")?.text;
  const request = markdown && parseApprovalInput(markdown);
  if (!request) return;
  const { tool, input } = request;
  if (!tool.trim() || tool.length > 200) return;
  const operation = input.command ?? input.file_path ?? input.path;
  if (typeof operation === "string" && !operation.trim()) return;
  const fields = Object.entries(input).filter(([key, value]) => !IGNORED_CARD_INPUT_KEYS.has(key) && value !== undefined);
  if (!fields.length) return;
  const rawPayload = { toolRequest: { tool: tool.trim(), input } };
  const fullJson = JSON.stringify(rawPayload);
  const checked = withoutOwnPath(JSON.stringify(rawPayload, withoutEngineIds), ownPath);
  const secretValue = hasSecretValue(checked);
  if (secretValue || hasSecretLikeContent(withoutOwnPath(JSON.stringify(rawPayload, withoutExplanation), ownPath))) {
    return {
      secretDetected: true as const,
      secretValue,
      evidenceDigest: sha256(fullJson),
      command: projectApprovalCommand(tool, input),
    };
  }
  const truncatedPayload = truncateValueWithGuardianMarkers(rawPayload, 4000, 20);
  return {
    secretDetected: false as const,
    toolName: tool.trim(),
    input,
    untrustedEvidence: truncatedPayload.value,
    preTruncated: truncatedPayload.truncated,
    evidenceDigest: sha256(fullJson),
    command: projectApprovalCommand(tool, input),
  };
}

export async function ensureUpgradedReviewerPersona(stateDir: string | undefined, reviewerBotId: string): Promise<void> {
  if (!stateDir) return;
  await withBotInstructions(path.join(stateDir, "bots", reviewerBotId), async (file, document) => {
    if (readBotPersona(document).trim() === LEGACY_REVIEWER_BOT_PERSONA) {
      await writeBotInstructions(file, replaceBotPersona(document, REVIEWER_BOT_PERSONA));
    }
  }).catch(() => undefined);
}

export async function inspectHandoffActivity(
  store: HubStore,
  owner: string,
  projectConversationId: string,
  sourceBotId: string,
  reviewRequestId: string,
  messages: BotMessages,
  guard: () => Promise<void>,
  expectedReviewerId?: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const missing = expectedReviewerId ? { ok: false as const, reason: "The approval Bot's activity could not be verified." } : { ok: true as const };
  if (typeof messages.findHandoffReceipt !== "function") return missing;
  const receipt = await messages.findHandoffReceipt(owner, projectConversationId, sourceBotId, reviewRequestId, guard).catch(() => undefined);
  if (!receipt?.targetMessageId || !receipt.targetConversationId || !receipt.targetBotId) return missing;
  if (expectedReviewerId && receipt.targetBotId !== expectedReviewerId) return missing;
  if (typeof store.db?.all !== "function") return missing;
  const replies = await store.db.all<{ id: string; blocks_json: string }>(
    "SELECT m.id, m.blocks_json FROM messages m WHERE m.conversation_id=? AND m.reply_to=? AND m.author_id=?",
    [receipt.targetConversationId, receipt.targetMessageId, receipt.targetBotId],
  );
  if (!replies.length) return missing;
  for (const reply of replies) {
    const journalRows = await store.db.all<{ payload: string }>(
      "SELECT payload FROM run_journal WHERE message_id=? UNION ALL SELECT payload FROM run_journal_scoped WHERE message_id=?",
      [reply.id, reply.id],
    );
    let blocks: unknown[] = [];
    try {
      const parsed: unknown = JSON.parse(reply.blocks_json);
      if (Array.isArray(parsed)) blocks = parsed;
    } catch {
      return { ok: false, reason: "审批 Bot 回复结构异常，结果无效，已转交人工审批。" };
    }
    const check = inspectReviewerToolEntries(
      journalRows.map(r => r.payload),
      blocks,
    );
    if (!check.ok) return check;
  }
  return { ok: true };
}

const deliveryValue = (params: Record<string, unknown>) => z.object({
  cctb_lark: z.enum(["approval", "ask_user_question"]), requestId: z.string().min(1), projectAuto: z.boolean().optional(),
}).safeParse(params.value).data;

type TaskDecision = Extract<DurableCardDecision, { task: TaskCardBinding }>;
type TaskCardOrigin = Pick<TaskDecision, "ownerId" | "botId" | "conversationId" | "messageId"> & { inputMessageId: string };

export async function readTaskToolCardInTransaction(store: HubStore, origin: TaskCardOrigin) {
  const row = await store.db.get<{ blocks_json: string; version: number }>(
    `SELECT blocks_json,version FROM messages m WHERE id=? AND conversation_id=? AND author_id=? AND reply_to=?
      AND author_type='bot' AND status NOT IN ('deleted','error') AND history_json IS NULL AND forwarded_json IS NULL
      AND NOT EXISTS (SELECT 1 FROM message_deletions d WHERE d.message_id=m.id AND d.user_id=?)`,
    [origin.messageId, origin.conversationId, origin.botId, origin.inputMessageId, origin.ownerId]);
  if (!row) return;
  const original = oneTimeAction({ blocks: JSON.parse(row.blocks_json) });
  if (!original) return;
  const { action, block } = original;
  const value = approval.parse(action.value);
  const task = await store.db.get<{ worktree: string | null }>(
    "SELECT worktree FROM sa2_tasks WHERE conversation_id=? AND input_message_id=? AND bot_id=?",
    [origin.conversationId, origin.inputMessageId, origin.botId]);
  const evidence = reviewDetail(block.elements, task?.worktree ?? undefined);
  return { action, value, evidence, version: row.version };
}

export async function liveTaskDecisionCardInTransaction(store: HubStore, decision: TaskDecision, stateDir?: string) {
  const task = await store.db.get(`SELECT 1 FROM sa2_tasks t JOIN sa2_projects p ON p.project_id=t.project_id
    JOIN conversations c ON c.id=t.conversation_id
    WHERE t.id=? AND t.project_id=? AND p.owner_id=? AND t.attempts=? AND t.bot_id=? AND t.conversation_id=?
    AND t.input_message_id=? AND t.worktree=? AND t.stop_requested=0 AND t.status IN ('working','waiting_owner')
    AND c.owner_id=p.owner_id AND c.archived=0 AND c.workspace_path=t.worktree`,
  [decision.task.id, decision.projectId, decision.ownerId, decision.task.attempt, decision.botId, decision.conversationId,
    decision.task.inputMessageId, decision.task.worktree]);
  if (!task) return;
  const projectRow = await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?",
    [`projects:v1:${sha256(JSON.stringify(decision.ownerId))}:${decision.projectId}`]);
  const project = projectRow && projectSchema.passthrough().safeParse(JSON.parse(projectRow.value)).data;
  if (!project || project.archived || project.approvalMode !== "auto" || project.approvalBotId !== decision.reviewerId
    || (project.policyGeneration ?? 0) !== decision.policyGeneration) return;
  const worker = await resolveWorkerSnapshot(store, decision.ownerId, decision.botId, stateDir);
  if (!worker || worker.digest !== decision.workerDigest) return;
  const card = await readTaskToolCardInTransaction(store, { ...decision, inputMessageId: decision.task.inputMessageId });
  if (!card || card.version !== decision.messageVersion || card.value.requestId !== decision.logicalRequestId
    || !card.evidence || card.evidence.secretDetected || card.evidence.preTruncated
    || card.evidence.evidenceDigest !== decision.evidenceDigest || !card.value.projectCommand
    || card.value.projectCommand !== card.evidence.command) return;
  const ownerAction = await store.db.get(`SELECT 1 FROM action_deliveries WHERE conversation_id=? AND bot_id=? AND status!='cancelled'
    AND COALESCE(json_extract(params_json,'$.value.projectAuto'),0)!=1
    AND (json_extract(params_json,'$.messageId')=? OR json_extract(params_json,'$.value.requestId')=?) LIMIT 1`,
  [decision.conversationId, decision.botId, decision.messageId, decision.logicalRequestId]);
  if (!ownerAction) return card;
}

async function automaticActionIsCurrent(store: HubStore, decision: DurableCardDecision, params: Record<string, unknown>, stateDir?: string) {
  if (!decision.task) return false;
  const card = await liveTaskDecisionCardInTransaction(store, decision, stateDir);
  const offered = approval.safeParse(params.value).data;
  return !!card && !!offered && offered.projectCommand === card.value.projectCommand && params.actionId === card.action.actionId;
}

async function deliveryIsCurrent(store: HubStore, deliveryId: string, conversationId: string, params: Record<string, unknown>, botId: string, stateDir?: string) {
  const value = deliveryValue(params);
  if (!value) return false;
  const decision = await readDurableCardDecisionInTransaction(store.db, conversationId, value.requestId);
  if (!value.projectAuto && decision?.actionDeliveryId !== deliveryId) {
    return humanActionIsCurrent(store, conversationId, params, botId);
  }
  if (decision && (decision.actionDeliveryId !== deliveryId || decision.botId !== botId
    || decision.messageId !== params.messageId || decision.messageVersion !== params.messageVersion)) return false;
  if (value.projectAuto) return !!decision?.task && await automaticActionIsCurrent(store, decision, params, stateDir);
  if (decision) return decision.task ? humanActionIsCurrent(store, conversationId, params, botId) : false;
  return humanActionIsCurrent(store, conversationId, params, botId);
}

async function humanActionIsCurrent(store: HubStore, conversationId: string, params: Record<string, unknown>, botId: string) {
  const actor = z.object({ deviceId: z.string(), userId: z.string(), role: z.string(), interactiveDecision: z.literal(true), botProvenance: z.literal(false).optional() }).safeParse(params.decisionActor).data;
  if (!actor || actor.userId !== params.userId || typeof params.messageId !== "string" || typeof params.messageVersion !== "number") return false;
  const device = await resolveInteractiveDecisionDeviceInTransaction(store.db, actor.deviceId, actor.userId);
  if (!device || device.role !== actor.role) return false;
  const row = await store.db.get<{ blocks_json: string }>(
    "SELECT blocks_json FROM messages WHERE id=? AND conversation_id=? AND author_id=? AND version=? AND status NOT IN ('deleted','error') AND history_json IS NULL",
    [params.messageId, conversationId, botId, params.messageVersion]);
  if (!row) return false;
  if (params.textReplyId) return extractLogicalApprovalRequestId({ blocks: JSON.parse(row.blocks_json) } as Message) === deliveryValue(params)?.requestId;
  const matches = (elements: CardElement[]): boolean => elements.some(element => !element.disabled && (
    (element.actionId === params.actionId && JSON.stringify(element.value) === JSON.stringify(params.value)) || matches(element.children ?? [])));
  return (JSON.parse(row.blocks_json) as Message["blocks"]).some(block => block.type === "card" && matches(block.elements));
}

async function reopenUndelivered(store: HubStore, decision: DurableCardDecision, reason: string) {
  await writeDurableCardDecisionInTransaction(store.db, { ...decision, state: "escalate", reason, updatedAt: Date.now() });
}

export async function recordApprovalReceipt(store: HubStore, botId: string, raw: unknown, stateDir?: string) {
  const receipt = z.strictObject({ deliveryId: z.string(), requestId: z.string(), messageId: z.string(), outcome: z.enum(["resolving", "applied", "noop", "still_pending"]) }).parse(raw);
  return store.db.transaction(async () => {
    if (receipt.deliveryId.startsWith("text_")) {
      const text = await store.db.get<{ id: string }>(
        "SELECT id FROM action_deliveries WHERE bot_id=? AND client_action_id=? AND status='pending' AND json_extract(params_json,'$.textReplyId')=?",
        [botId, receipt.deliveryId, receipt.deliveryId.slice(5)]);
      if (!text) return false;
      receipt.deliveryId = text.id;
    }
    const row = await store.db.get<{ params_json: string; result_json: string; conversation_id: string }>(
      "SELECT params_json,result_json,conversation_id FROM action_deliveries WHERE bot_id=? AND id=? AND status='pending'", [botId, receipt.deliveryId]);
    if (!row) return false;
    const params = JSON.parse(row.params_json);
    const value = deliveryValue(params);
    if (!value || value.requestId !== receipt.requestId || params.messageId !== receipt.messageId) return false;
    const phase = row.result_json && JSON.parse(row.result_json).phase;
    if (receipt.outcome === "still_pending") {
      const decision = await readDurableCardDecisionInTransaction(store.db, row.conversation_id, value.requestId);
      if (phase !== "resolving" && !(params.textReplyId && phase === "offered") && !(decision?.task && decision.state === "reconciling" && decision.actionDeliveryId === receipt.deliveryId)) return false;
      const version = params.messageVersion ?? decision?.messageVersion;
      const live = await store.db.get("SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND author_id=? AND version=? AND status NOT IN ('deleted','error')", [receipt.messageId, row.conversation_id, botId, version]);
      if (!live) return false;
      await settleActionInTransaction(store, receipt.deliveryId, row.conversation_id, params, { ok: false, error: "not_applied" });
      return true;
    }
    if (receipt.outcome === "resolving") {
      if (phase !== "offered") return false;
      if (!await deliveryIsCurrent(store, receipt.deliveryId, row.conversation_id, params, botId, stateDir)) {
        await settleActionInTransaction(store, receipt.deliveryId, row.conversation_id, params, { ok: false, error: "not_applied" });
        return false;
      }
      await store.db.run("UPDATE action_deliveries SET result_json=? WHERE id=?", [JSON.stringify({ phase: "resolving" }), receipt.deliveryId]);
    } else {
      if (phase !== "resolving" && !(phase === "offered" && receipt.outcome === "noop")) return false;
      await settleActionInTransaction(store, receipt.deliveryId, row.conversation_id, params, { ok: true, result: receipt });
    }
    return true;
  });
}

export async function verifyProjectAutoActionBeforeDelivery(
  store: HubStore,
  actionId: string,
  conversationId: string,
  params: Record<string, unknown>,
  stateDir?: string,
): Promise<boolean> {
  const value = deliveryValue(params);
  if (!value && !(params.value as { projectAuto?: boolean } | undefined)?.projectAuto) return true;
  return store.db.transaction(async () => {
    const delivery = await store.db.get<{ status: string; bot_id: string; result_json?: string }>("SELECT status,bot_id,result_json FROM action_deliveries WHERE id=? AND conversation_id=?", [actionId, conversationId]);
    if (!delivery || delivery.status !== "pending") return false;
    if (!value) {
      await store.cancelPendingActionInTransaction(actionId);
      return false;
    }
    const decision = await readDurableCardDecisionInTransaction(store.db, conversationId, value.requestId);
    if (delivery.result_json) {
      const phase = JSON.parse(delivery.result_json).phase;
      if (phase === "offered") {
        if (typeof params.textReplyId === "string" && await store.db.get(
          "SELECT 1 FROM deliveries WHERE bot_id=? AND message_id=? AND dispatched=1 AND status='pending'",
          [delivery.bot_id, params.textReplyId])) return false;
        await settleActionInTransaction(store, actionId, conversationId, params, { ok: false, error: "not_applied" });
      }
      return false;
    }
    if (value.projectAuto && decision?.task && decision.state === "reconciling" && decision.actionDeliveryId === actionId) return false;
    if (value.projectAuto && (!decision?.task || decision.state !== "allow_queued")) {
      await store.cancelPendingActionInTransaction(actionId);
      if (decision?.actionDeliveryId === actionId) await reopenUndelivered(store, decision, "审批条件已变化，请重新确认。");
      return false;
    }
    if (!await deliveryIsCurrent(store, actionId, conversationId, params, delivery.bot_id, stateDir)) {
      await store.cancelPendingActionInTransaction(actionId);
      if (decision?.actionDeliveryId === actionId) await reopenUndelivered(store, decision, "审批条件已变化，请重新确认。");
      return false;
    }
    await store.db.run("UPDATE action_deliveries SET result_json=? WHERE id=? AND status='pending'", [JSON.stringify({ phase: "offered" }), actionId]);
    if (value.projectAuto && decision?.task) await writeDurableCardDecisionInTransaction(store.db, { ...decision, state: "reconciling", updatedAt: Date.now() });
    return true;
  });
}

export async function settleProjectAutoActionDelivery(
  store: HubStore,
  actionId: string,
  conversationId: string,
  params: Record<string, unknown>,
  result: Json,
): Promise<void> {
  await store.db.transaction(() => settleActionInTransaction(store, actionId, conversationId, params, result));
}

async function settleActionInTransaction(store: HubStore, actionId: string, conversationId: string, params: Record<string, unknown>, result: Json) {
  const row = await store.db.get<{ result_json?: string }>("SELECT result_json FROM action_deliveries WHERE id=? AND status='pending'", [actionId]);
  if (!row) return;
  const value = deliveryValue(params);
  const receipt = z.object({ ok: z.literal(true), result: z.object({ requestId: z.string(), deliveryId: z.string(), outcome: z.enum(["applied", "noop"]) }) }).safeParse(result).data?.result;
  const decision = value && await readDurableCardDecisionInTransaction(store.db, conversationId, value.requestId);
  const bound = receipt && receipt.requestId === value?.requestId && receipt.deliveryId === actionId
    && (!decision?.task || receipt.outcome !== "applied" || (row.result_json && JSON.parse(row.result_json).phase === "resolving"));
  const negative = z.object({ ok: z.literal(false), error: z.literal("not_applied").optional() }).safeParse(result).success;
  const outcome = bound ? (receipt.outcome === "applied" ? "confirmed" : "failed") : negative ? "failed" : "reconciling";
  if (!value || outcome !== "reconciling") {
    await store.db.run("UPDATE action_deliveries SET status='complete',result_json=? WHERE id=? AND status='pending'", [JSON.stringify(result), actionId]);
  }
  if (!value) return;
  if (!decision?.task || decision.actionDeliveryId !== actionId) return;
  if (outcome === "failed") {
    await reopenUndelivered(store, decision, "审批未生效，请重新核对当前请求。");
    return;
  }
  await writeDurableCardDecisionInTransaction(store.db, { ...decision,
    state: outcome === "reconciling" ? "reconciling" : value.projectAuto ? "allow_delivered" : "human_decided", updatedAt: Date.now() });
}

export async function retireCardDecisionForHumanInTransaction(
  store: HubStore,
  input: {
    ownerId: string;
    handoff?: { requestId: string; messageId: string };
    projectId: string;
    conversationId: string;
    messageId: string;
    messageVersion: number;
    logicalRequestId: string;
    deviceId: string;
    action: "approve" | "reject" | "answer";
    title?: string;
    detail?: string;
    at: number;
    deliveryId: string;
    clientActionId?: string;
  },
): Promise<{ reviewToInterrupt?: { sourceBotId: string; requestId: string } }> {
  if (!input.deliveryId) throw new HubError("project_approval_stale", 409);
  const existing = await readDurableCardDecisionInTransaction(store.db, input.conversationId, input.logicalRequestId);
  if (existing && ["reconciling", "allow_delivered", "human_decided"].includes(existing.state)) {
    throw new HubError("project_approval_stale", 409);
  }
  const ownerHash = sha256(JSON.stringify(input.ownerId));
  const projectRow = await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [`projects:v1:${ownerHash}:${input.projectId}`]);
  if (!projectRow) throw new HubError("project_approval_stale", 409);
  const message = await store.db.get<{ blocks_json: string }>(
    "SELECT blocks_json FROM messages WHERE id=? AND conversation_id=? AND author_type='bot' AND status NOT IN ('deleted','error')",
    [input.messageId, input.conversationId]);
  if (!message) throw new HubError("project_approval_stale", 409);
  let blocks: Message["blocks"];
  try {
    blocks = JSON.parse(message.blocks_json) as Message["blocks"];
  } catch {
    throw new HubError("project_approval_stale", 409);
  }
  if (extractLogicalApprovalRequestId({ blocks } as Message) !== input.logicalRequestId) {
    throw new HubError("project_approval_stale", 409);
  }
  if (existing?.task && (existing.projectId !== input.projectId || existing.ownerId !== input.ownerId
    || existing.conversationId !== input.conversationId || existing.messageId !== input.messageId
    || existing.messageVersion !== input.messageVersion)) {
    throw new HubError("project_approval_stale", 409);
  }
  if (existing?.actionDeliveryId) {
    await store.cancelPendingActionInTransaction(existing.actionDeliveryId);
  }
  await store.db.run(
    "UPDATE action_deliveries SET status='cancelled' WHERE conversation_id=? AND status='pending' AND json_extract(params_json,'$.messageId')=? AND json_extract(params_json,'$.value.projectAuto')=1",
    [input.conversationId, input.messageId],
  );
  if (existing?.task) {
    await writeDurableCardDecisionInTransaction(store.db, {
      ...existing,
      state: "reconciling",
      terminalRecord: undefined,
      messageId: input.messageId, messageVersion: input.messageVersion,
      actionDeliveryId: input.deliveryId,
      reason: "已由本人接管决定。",
      updatedAt: input.at,
    });
  } else if (existing) {
    await writeDurableCardDecisionInTransaction(store.db, {
      ...existing,
      state: "escalate",
      terminalRecord: undefined,
      actionDeliveryId: undefined,
      reason: "旧审批记录已失效，请由本人决定。",
      updatedAt: input.at,
    });
  }
  return {};
}

export { PROJECT_REVIEW_TIMEOUT_MS } from "./guardian-policy.js";

export async function resolveWorkerSnapshot(
  store: HubStore,
  owner: string,
  botId: string,
  stateDir?: string,
): Promise<{ permission: PermissionChoice; engine: PermissionEngine; digest: string } | undefined> {
  const row = await store.db.get<{
    id: string;
    engine: PermissionEngine;
    model: string;
    effort: string;
    workspace_path: string | null;
    specification_json: string;
  }>(
    "SELECT b.id,b.engine,b.model,b.effort,b.workspace_path,m.specification_json FROM bots b JOIN managed_bots m ON m.bot_id=b.id WHERE b.id=? AND m.owner_id=? AND b.deleted_at IS NULL",
    [botId, owner]);
  if (!row) return undefined;
  if (stateDir) {
    // V1-07: Fail closed when live config.json is unreadable or invalid; never fall back to a stale creation spec.
    const config = await readValidatedConfigFile(path.join(stateDir, "bots", botId, "config.json"), { forExecution: true }).catch(() => undefined);
    if (!config) return undefined;
    const engine = (config.engine ?? row.engine) as PermissionEngine;
    const permission = currentPermission(engine, config);
    const digest = sha256({
      id: row.id,
      engine,
      model: config.model ?? row.model,
      effort: config.effort ?? row.effort,
      workspacePath: config.workspacePath ?? row.workspace_path ?? "",
      permission,
      approvalMode: config.approvalMode ?? "",
    });
    return { permission, engine, digest };
  }
  try {
    const spec = createBotSchema.parse(JSON.parse(row.specification_json));
    const permission = spec.permission ?? defaultPermission(spec.engine);
    const digest = sha256({
      id: row.id,
      engine: row.engine,
      model: row.model,
      effort: row.effort,
      workspacePath: row.workspace_path ?? spec.workspace ?? "",
      permission,
    });
    return { permission, engine: row.engine, digest };
  } catch {
    return undefined;
  }
}
