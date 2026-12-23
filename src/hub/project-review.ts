import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { parseApprovalInput } from "../client-protocol/approval-input.js";
import { createBotSchema } from "../client-protocol/bots.js";
import { projectWorkflowBindingSchema } from "../client-protocol/decision-actor.js";
import type { CardElement, Json, Message } from "../client-protocol/index.js";
import {
  effectiveProjectGateMode,
  projectSchema,
  type Project,
  type ProjectCardDecisionRecord,
  type ProjectExecutionEnvelope,
  type WorkflowAttention,
} from "../client-protocol/projects.js";
import { projectApprovalCommand } from "../core/project-command.js";
import { readBotPersona, replaceBotPersona, withBotInstructions, writeBotInstructions } from "../runtime/bot-instructions.js";
import { redactSecrets } from "../runtime/secret-redaction.js";
import {
  composeGuardianReviewPrompt,
  DEFAULT_PERSONAL_APPROVAL_POLICY,
  deriveGuardianOutcome,
  deriveGuardianTableOutcome,
  formatAutoApprovalAuditLine,
  GUARDIAN_MAX_PROMPT_BYTES,
  inspectReviewerToolEntries,
  isReadOnlyReviewerCommand,
  LEGACY_REVIEWER_BOT_PERSONA,
  parseProjectVerdict,
  parseStrictSingleJsonObject,
  PROJECT_REVIEW_TIMEOUT_MS,
  REVIEWER_BOT_PERSONA,
  riskLevelLabelZh,
  sanitizeOwnerContextMessage,
  truncateValueWithGuardianMarkers,
  truncateWithGuardianMarker,
  type ApprovalOutcome,
  type GuardianPlanContext,
  type ParsedProjectVerdict,
  type RiskLevel,
  type UserAuthorization,
} from "./guardian-policy.js";

export {
  composeGuardianReviewPrompt,
  DEFAULT_PERSONAL_APPROVAL_POLICY,
  deriveGuardianOutcome,
  deriveGuardianTableOutcome,
  formatAutoApprovalAuditLine,
  GUARDIAN_MAX_PROMPT_BYTES,
  inspectReviewerToolEntries,
  isReadOnlyReviewerCommand,
  LEGACY_REVIEWER_BOT_PERSONA,
  parseProjectVerdict,
  parseStrictSingleJsonObject,
  PROJECT_REVIEW_TIMEOUT_MS,
  REVIEWER_BOT_PERSONA,
  riskLevelLabelZh,
  sanitizeOwnerContextMessage,
  truncateValueWithGuardianMarkers,
  truncateWithGuardianMarker,
  type ApprovalOutcome,
  type GuardianPlanContext,
  type ParsedProjectVerdict,
  type RiskLevel,
  type UserAuthorization,
};
import { readValidatedConfigFile } from "../state/instance-config.js";
import { currentPermission, defaultPermission, type PermissionChoice, type PermissionEngine } from "../state/permission-options.js";
import type { BotMessages } from "./bot-messages.js";
import type { HubDatabase } from "./database.js";
import { nodeRequest, type NodeRun } from "./project-graph.js";
import { workflowProjects } from "./projects.js";
import type { HubStore } from "./store.js";
import { resolveInteractiveDecisionDeviceInTransaction } from "./local-controller.js";
import { HubError } from "./errors.js";

export type ReviewTask = {
  requestId: string;
  reviewer: string;
  messageId: string;
  version: number;
  started: number;
  result: NonNullable<WorkflowAttention["review"]>;
  submittedAt?: number;
  logicalRequestId?: string;
  evidenceDigest?: string;
  actionDeliveryId?: string;
  reconciling?: boolean;
  policyGeneration?: number;
  workerPermission?: PermissionChoice;
  workerDigest?: string;
  envelopeDigest?: string;
  gateMode?: "manual" | "suggest" | "auto";
};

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
  automaticRecord?: ProjectCardDecisionRecord;
  terminalRecord?: ProjectCardDecisionRecord;
  reason?: string;
  riskLevel?: RiskLevel;
  userAuthorization?: UserAuthorization;
  clientActionId?: string;
  actionDeliveryId?: string;
  reviewRequestId: string;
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

export const gateMessageId = (runId: string, nodeId: string, round: number) =>
  "gate_" + sha256([runId, nodeId, round]);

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
    return JSON.parse(row.value) as DurableCardDecision;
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

function reviewDetail(elements: CardElement[], bindFullInput = false, ownPath?: string) {
  const markdown = elements.find(element => element.type === "markdown")?.text;
  const request = markdown && parseApprovalInput(markdown);
  if (!request) return;
  const { tool, input } = request;
  if (!tool.trim() || tool.length > 200) return;
  const operation = input.command ?? input.file_path ?? input.path;
  if (typeof operation === "string" && !operation.trim()) return;
  const fields = Object.entries(input).filter(([key, value]) => !IGNORED_CARD_INPUT_KEYS.has(key) && value !== undefined);
  if (!fields.length) return;
  const rawPayload = { toolRequest: bindFullInput ? { tool: tool.trim(), input } : { tool: tool.trim(), ...Object.fromEntries(fields) } };
  const fullJson = JSON.stringify(rawPayload);
  if (hasSecretLikeContent(withoutOwnPath(fullJson, ownPath))) {
    return {
      secretDetected: true as const,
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

async function loadTrustedOwnerMessages(
  store: HubStore,
  projectConversationId: string,
  owner: string,
): Promise<{ messages: string[]; omitted: number }> {
  if (typeof store.db?.all !== "function") return { messages: [], omitted: 0 };
  try {
    const rows = await store.db.all<{ blocks_json: string }>(
      `SELECT m.blocks_json
       FROM messages m
       WHERE m.conversation_id = ?
         AND m.author_type = 'user'
         AND m.author_id = ?
         AND m.status != 'deleted'
         AND m.bot_source_json IS NULL
         AND (m.forwarded_json IS NULL OR m.forwarded_json = '')
         AND m.history_json IS NULL
         AND COALESCE(m.client_msg_id, '') NOT LIKE 'projectsa_%'
         AND NOT EXISTS (
           SELECT 1 FROM message_deletions d
           WHERE d.user_id = ? AND d.message_id = m.id
         )
       ORDER BY m.rowid DESC
       LIMIT 11`,
      [projectConversationId, owner, owner],
    );
    if (!Array.isArray(rows) || !rows.length) return { messages: [], omitted: 0 };
    const omitted = rows.length > 10 ? rows.length - 10 : 0;
    const recent = rows.slice(0, 10).reverse();
    const messages: string[] = [];
    for (const row of recent) {
      try {
        const blocks = JSON.parse(row.blocks_json) as Array<{ type?: string; text?: string }>;
        if (!Array.isArray(blocks)) continue;
        const text = blocks
          .filter(b => b && b.type === "text" && typeof b.text === "string")
          .map(b => b.text!)
          .join("\n")
          .trim();
        const cleaned = sanitizeOwnerContextMessage(text, hasSecretLikeContent);
        if (cleaned) messages.push(cleaned);
      } catch {
        // Skip malformed historical block JSON.
      }
    }
    return { messages, omitted };
  } catch {
    return { messages: [], omitted: 0 };
  }
}

async function resolveCardPlanContext(
  store: HubStore,
  projectConversationId: string,
  runId: string,
  index: number,
  provided?: GuardianPlanContext,
): Promise<GuardianPlanContext | undefined> {
  let source = provided;
  if (!source && typeof store.db?.get === "function") {
    try {
      const row = await store.db.get<{ value?: string }>(
        "SELECT value FROM meta WHERE key=?",
        [`agent-workflow:conversation:${projectConversationId}:${runId}`],
      );
      if (row && typeof row.value === "string") {
        const parsed = JSON.parse(row.value) as {
          run?: {
            text?: string;
            graph?: { nodes?: Array<{ id?: string; title?: string; acceptance?: string }> };
            config?: { steps?: Array<{ instruction?: string }> };
          };
        };
        const run = parsed.run;
        const graphNode = run?.graph?.nodes?.[index];
        const step = run?.config?.steps?.[index];
        if (run) {
          source = {
            goal: run.text,
            nodeId: graphNode?.id,
            nodeTitle: graphNode?.title,
            instruction: step?.instruction,
            acceptance: graphNode?.acceptance,
          };
        }
      }
    } catch {
      // Optional enrichment only.
    }
  }
  if (!source) return undefined;
  const clean = (val?: string | null) => (val ? sanitizeOwnerContextMessage(val, hasSecretLikeContent) : undefined);
  return {
    ...(source.nodeId ? { nodeId: source.nodeId } : {}),
    ...(source.nodeTitle ? { nodeTitle: clean(source.nodeTitle) } : {}),
    ...(source.goal ? { goal: clean(source.goal) } : {}),
    ...(source.instruction ? { instruction: clean(source.instruction) } : {}),
    ...(source.acceptance ? { acceptance: clean(source.acceptance) } : {}),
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

export function upsertCardDecisionRecord(
  existing: ProjectCardDecisionRecord[] | undefined,
  next: ProjectCardDecisionRecord,
): ProjectCardDecisionRecord[] {
  const list = [...(existing ?? [])];
  const idx = list.findIndex(item => item.requestId === next.requestId);
  if (idx >= 0 && list[idx]!.receiptOutcome === "confirmed") return existing!;
  if (idx >= 0) list[idx] = next;
  else list.push(next);
  return list;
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
  const evidence = reviewDetail(block.elements, true, task?.worktree ?? undefined);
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

async function liveDecisionNode(store: HubStore, decision: Extract<DurableCardDecision, { runId: string }>, project: Project | undefined) {
  if (!project) return false;
  const key = `agent-workflow:conversation:${project.conversationId}:${decision.runId}`;
  const row = await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
  const run = row && JSON.parse(row.value).run as {
    id: string; ownerId?: string; state: string; issue?: string; supersededBy?: string; progress?: NodeRun[]; sequential?: NodeRun[];
    reviewer?: { id: string; mode?: string; policyGeneration?: number }; config: { steps: { targetBotId: string }[] };
  };
  const node = (run?.progress ?? run?.sequential)?.[decision.nodeIndex];
  if (!run || run.id !== decision.runId || (run.ownerId && run.ownerId !== decision.ownerId) || run.supersededBy
    || !["ready", "queued"].includes(run.state) || (run.issue && run.issue !== "approval_rejected")
    || !node || node.state !== "queued" || node.stoppingAt !== undefined || node.round !== decision.round
    || node.conversationId !== decision.conversationId || run.config.steps[decision.nodeIndex]?.targetBotId !== decision.botId
    || (node.attention && (node.attention.messageId !== decision.messageId
      || (node.attention.version !== undefined && node.attention.version !== decision.messageVersion)))) return false;
  return run;
}

async function automaticActionIsCurrent(store: HubStore, decision: DurableCardDecision, params: Record<string, unknown>, stateDir?: string) {
  if (decision.task) {
    const card = await liveTaskDecisionCardInTransaction(store, decision, stateDir);
    const offered = approval.safeParse(params.value).data;
    return !!card && !!offered && offered.projectCommand === card.value.projectCommand && params.actionId === card.action.actionId;
  }
  const project = (await workflowProjects(store, decision.ownerId)).find(item => item.id === decision.projectId && !item.archived);
  const run = await liveDecisionNode(store, decision, project);
  if (!project || !run || project.approvalMode !== "auto" || project.approvalBotId !== decision.reviewerId
    || (project.policyGeneration ?? 0) !== decision.policyGeneration
    || run.reviewer?.id !== decision.reviewerId || run.reviewer.mode !== "auto"
    || run.reviewer.policyGeneration !== decision.policyGeneration) return false;
  const worker = await resolveWorkerSnapshot(store, decision.ownerId, decision.botId, stateDir);
  if (!worker || worker.digest !== decision.workerDigest) return false;
  const row = await store.db.get<{ blocks_json: string }>(
    "SELECT blocks_json FROM messages WHERE id=? AND conversation_id=? AND author_id=? AND version=? AND status NOT IN ('deleted','error') AND history_json IS NULL",
    [decision.messageId, decision.conversationId, decision.botId, decision.messageVersion]);
  if (!row) return false;
  const blocks = JSON.parse(row.blocks_json) as Message["blocks"];
  const card = blocks.find(block => block.type === "card");
  const detail = card ? reviewDetail(card.elements) : undefined;
  return !!card && extractLogicalApprovalRequestId({ blocks } as Message) === decision.logicalRequestId
    && !!detail && !detail.secretDetected && detail.evidenceDigest === decision.evidenceDigest;
}

async function deliveryIsCurrent(store: HubStore, deliveryId: string, conversationId: string, params: Record<string, unknown>, botId: string, stateDir?: string) {
  const value = deliveryValue(params);
  if (!value) return false;
  const decision = await readDurableCardDecisionInTransaction(store.db, conversationId, value.requestId);
  if (params.textReplyId && params.projectWorkflow) return false;
  if (!value.projectAuto && !params.projectWorkflow && decision?.actionDeliveryId !== deliveryId) {
    return humanActionIsCurrent(store, conversationId, params, botId);
  }
  if (params.projectWorkflow) {
    const binding = projectWorkflowBindingSchema.safeParse(params.projectWorkflow).data;
    if (!decision || !binding?.node || binding.ownerId !== decision.ownerId || binding.projectId !== decision.projectId
      || binding.node.runId !== decision.runId || binding.node.index !== decision.nodeIndex || binding.node.round !== decision.round) return false;
  }
  if (decision && (decision.actionDeliveryId !== deliveryId || decision.botId !== botId
    || decision.messageId !== params.messageId || decision.messageVersion !== params.messageVersion)) return false;
  if (value.projectAuto) return !!decision && await automaticActionIsCurrent(store, decision, params, stateDir);
  if (decision) {
    if (decision.task) return humanActionIsCurrent(store, conversationId, params, botId);
    const project = (await workflowProjects(store, decision.ownerId)).find(item => item.id === decision.projectId && !item.archived);
    if (!await liveDecisionNode(store, decision, project)) return false;
  } else if (params.projectWorkflow) return false;
  return humanActionIsCurrent(store, conversationId, params, botId);
}

async function humanActionIsCurrent(store: HubStore, conversationId: string, params: Record<string, unknown>, botId: string) {
  const actor = z.object({ deviceId: z.string(), userId: z.string(), role: z.string(), interactiveDecision: z.literal(true), botProvenance: z.literal(false).optional() }).safeParse(params.decisionActor).data;
  if (!actor || actor.userId !== params.userId || typeof params.messageId !== "string" || typeof params.messageVersion !== "number") return false;
  const device = await resolveInteractiveDecisionDeviceInTransaction(store.db, actor.deviceId, actor.userId);
  if (!device || device.role !== actor.role || (params.projectWorkflow && device.role !== "owner")) return false;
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
  await updateWorkflowCardDecisionOutcomeInTransaction(store.db, decision, "failed");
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
      if (phase !== "resolving" && !(params.textReplyId && phase === "offered") && !(decision?.state === "reconciling" && decision.actionDeliveryId === receipt.deliveryId)) return false;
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
        if (!params.projectWorkflow && typeof params.textReplyId === "string" && await store.db.get(
          "SELECT 1 FROM deliveries WHERE bot_id=? AND message_id=? AND dispatched=1 AND status='pending'",
          [delivery.bot_id, params.textReplyId])) return false;
        await settleActionInTransaction(store, actionId, conversationId, params, { ok: false, error: "not_applied" });
      }
      return false;
    }
    if (value.projectAuto && decision?.state === "reconciling" && decision.actionDeliveryId === actionId) return false;
    if ((value.projectAuto && decision?.state !== "allow_queued")
      || !await deliveryIsCurrent(store, actionId, conversationId, params, delivery.bot_id, stateDir)) {
      await store.cancelPendingActionInTransaction(actionId);
      if (decision?.actionDeliveryId === actionId) await reopenUndelivered(store, decision, "审批条件已变化，请重新确认。");
      return false;
    }
    await store.db.run("UPDATE action_deliveries SET result_json=? WHERE id=? AND status='pending'", [JSON.stringify({ phase: "offered" }), actionId]);
    if (value.projectAuto && decision) await writeDurableCardDecisionInTransaction(store.db, { ...decision, state: "reconciling", updatedAt: Date.now() });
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
  if (!decision || decision.actionDeliveryId !== actionId) return;
  if (outcome === "failed") {
    await reopenUndelivered(store, decision, "审批未生效，请重新核对当前请求。");
    return;
  }
  await writeDurableCardDecisionInTransaction(store.db, { ...decision,
    state: outcome === "reconciling" ? "reconciling" : value.projectAuto ? "allow_delivered" : "human_decided", updatedAt: Date.now() });
  await updateWorkflowCardDecisionOutcomeInTransaction(store.db, decision, outcome, value.projectAuto);
}

export async function updateWorkflowCardDecisionOutcomeInTransaction(
  db: HubDatabase,
  decision: DurableCardDecision,
  receiptOutcome: ProjectCardDecisionRecord["receiptOutcome"],
  automatic = false,
): Promise<void> {
  if (decision.task) return;
  const { projectId, ownerId, runId, nodeIndex, logicalRequestId } = decision;
  const ownerHash = sha256(JSON.stringify(ownerId));
  const projectRow = await db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [`projects:v1:${ownerHash}:${projectId}`]);
  if (!projectRow) return;
  const project = JSON.parse(projectRow.value) as Project;
  const workflowKey = `agent-workflow:conversation:${project.conversationId}:${runId}`;
  const workflowRow = await db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [workflowKey]);
  if (!workflowRow) return;
  const state = JSON.parse(workflowRow.value) as { run?: { id?: string; ownerId?: string; config?: { steps: { targetBotId: string }[] }; progress?: NodeRun[]; sequential?: NodeRun[]; revision: number } };
  const nodes = state.run?.progress ?? state.run?.sequential;
  const node = nodes?.[nodeIndex];
  if (!node || state.run?.id !== runId || (state.run.ownerId && state.run.ownerId !== ownerId)) return;
  const archived = node.history?.find(entry => entry.round === decision.round);
  const legacyFailure = receiptOutcome === "failed" && !archived && node.cardDecisions?.some(item =>
    item.requestId === logicalRequestId && item.messageId === decision.messageId && item.version === undefined);
  const target = node.round === decision.round || legacyFailure ? node : archived;
  if (!target || target.conversationId !== decision.conversationId) return;
  const saved = target.cardDecisions?.find(item => item.requestId === logicalRequestId);
  if (saved && (saved.messageId !== decision.messageId || (!legacyFailure && saved.version !== decision.messageVersion) || saved.receiptOutcome === "confirmed")) return;
  const confirmedAuto = automatic && receiptOutcome === "confirmed" ? decision : undefined;
  if (confirmedAuto && (state.run.config?.steps[nodeIndex]?.targetBotId !== decision.botId || (saved && saved.actor !== "reviewer-auto"))) return;
  const record = saved ?? confirmedAuto?.automaticRecord ?? (confirmedAuto && {
    requestId: logicalRequestId,
    messageId: confirmedAuto.messageId,
    version: confirmedAuto.messageVersion,
    actor: "reviewer-auto" as const,
    botId: confirmedAuto.reviewerId,
    bot: confirmedAuto.bot,
    action: "approve" as const,
    at: confirmedAuto.submittedAt ?? confirmedAuto.startedAt,
    reason: confirmedAuto.reason,
  });
  if (!record) return;
  target.cardDecisions = upsertCardDecisionRecord(target.cardDecisions, { ...record, version: decision.messageVersion, receiptOutcome });
  if (node.round === decision.round && receiptOutcome === "failed") {
    if (node.attention?.messageId === record.messageId && node.attention.version === decision.messageVersion) delete node.attention.reconciling;
    if (node.review?.logicalRequestId === logicalRequestId) {
      delete node.review.reconciling;
      delete node.review.submittedAt;
      node.review.result = { state: "escalate", bot: node.review.result.bot, reason: "审批未生效，请重新确认。" };
    }
  }
  state.run!.revision++;
  await db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(state), workflowKey]);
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
  if (existing?.actionDeliveryId) {
    await store.cancelPendingActionInTransaction(existing.actionDeliveryId);
  }
  await store.db.run(
    "UPDATE action_deliveries SET status='cancelled' WHERE conversation_id=? AND status='pending' AND json_extract(params_json,'$.messageId')=? AND json_extract(params_json,'$.value.projectAuto')=1",
    [input.conversationId, input.messageId],
  );
  if (existing) {
    await writeDurableCardDecisionInTransaction(store.db, {
      ...existing,
      state: "reconciling",
      terminalRecord: undefined,
      messageId: input.messageId, messageVersion: input.messageVersion,
      actionDeliveryId: input.deliveryId,
      reason: "已由本人接管决定。",
      updatedAt: input.at,
    });
  }
  const ownerHash = sha256(JSON.stringify(input.ownerId));
  const projectRow = await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [`projects:v1:${ownerHash}:${input.projectId}`]);
  if (!projectRow) throw new HubError("project_approval_stale", 409);
  const project = JSON.parse(projectRow.value) as Project;
  const origin = await store.db.get<{ reply_to: string; request_id: string; source_bot: string; author_id: string }>(
    `SELECT card.reply_to,card.author_id,json_extract(original.bot_source_json,'$.requestId') AS request_id,
      json_extract(original.bot_source_json,'$.botId') AS source_bot FROM messages card
      JOIN messages original ON original.id=card.reply_to AND original.conversation_id=card.conversation_id
      WHERE card.id=? AND card.conversation_id=? AND original.bot_source_json IS NOT NULL`, [input.messageId, input.conversationId]);
  if (input.handoff && (input.handoff.messageId !== origin?.reply_to || input.handoff.requestId !== origin.request_id)) {
    throw new HubError("project_approval_stale", 409);
  }
  const rows = await store.db.all<{ key: string; value: string }>(
    "SELECT key,value FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.state') IN ('ready','queued','paused')",
    [`agent-workflow:conversation:${project.conversationId}:*`],
  );
  let bound = false;
  let reviewToInterrupt: { sourceBotId: string; requestId: string } | undefined;
  for (const row of rows) {
    const parsed = JSON.parse(row.value) as { run?: { id: string; config: { sourceBotId: string; steps: { targetBotId: string }[] }; sequentialOrigin?: boolean; supersededBy?: string; progress?: NodeRun[]; sequential?: NodeRun[]; revision: number } };
    const run = parsed.run;
    if (!run || run.supersededBy) continue;
    const nodes = run.progress ?? run.sequential;
    if (!nodes) continue;
    let touched = false;
    for (const [index, node] of nodes.entries()) {
      if (node.conversationId !== input.conversationId || (node.attention && node.attention.messageId !== input.messageId)) continue;
      const request = nodeRequest(run.id, index, node.round, run.sequentialOrigin || !run.progress);
      if (node.request && node.request !== request) continue;
      if (origin) {
        if (origin.request_id !== request || origin.source_bot !== run.config.sourceBotId
          || origin.author_id !== run.config.steps[index]?.targetBotId) continue;
      } else if (node.attention?.messageId !== input.messageId || !existing || existing.projectId !== input.projectId
        || existing.ownerId !== input.ownerId || existing.messageId !== input.messageId || existing.messageVersion !== input.messageVersion
        || existing.botId !== run.config.steps[index]?.targetBotId) continue;
      if (bound || node.state !== "queued" || node.stoppingAt !== undefined
        || (node.attention?.version !== undefined && node.attention.version !== input.messageVersion)
        || (existing && (existing.runId !== run.id || existing.nodeIndex !== index || existing.round !== node.round))) {
        throw new HubError("project_approval_stale", 409);
      }
      const binding = { projectId: input.projectId, ownerId: input.ownerId, handoff: input.handoff, node: { runId: run.id, index, round: node.round, state: node.state } };
      await store.db.run("UPDATE action_deliveries SET params_json=json_set(params_json,'$.projectWorkflow',json(?)) WHERE id=? AND status='pending'",
        [JSON.stringify(binding), input.deliveryId]);
      bound = true;
      if (!existing) {
        await writeDurableCardDecisionInTransaction(store.db, {
          projectId: project.id, ownerId: input.ownerId, runId: run.id, nodeIndex: index, round: node.round,
          conversationId: input.conversationId, botId: (run.config as { steps?: { targetBotId: string }[] }).steps?.[index]?.targetBotId ?? "",
          logicalRequestId: input.logicalRequestId, evidenceDigest: sha256([input.messageId, input.messageVersion, input.logicalRequestId, input.action]),
          messageId: input.messageId, messageVersion: input.messageVersion, policyGeneration: project.policyGeneration ?? 0,
          reviewerId: project.approvalBotId ?? "", bot: "", approvalMode: project.approvalMode ?? "suggest", state: "reconciling",
          reviewRequestId: node.review?.requestId ?? input.logicalRequestId, actionDeliveryId: input.deliveryId, reason: "已由本人决定。", startedAt: input.at, updatedAt: input.at,
        });
      }
      if (node.review && node.review.messageId === input.messageId) {
        if (node.review.result.state === "pending") {
          reviewToInterrupt = { sourceBotId: run.config.sourceBotId, requestId: node.review.requestId };
        }
        node.review = {
          ...node.review,
          result: { ...node.review.result, retired: true },
        };
        touched = true;
      }
      const retiredAdvice = node.review && node.review.messageId === input.messageId && node.review.result.state !== "pending"
        ? { ...node.review.result, retired: true }
        : undefined;
      node.cardDecisions = upsertCardDecisionRecord(node.cardDecisions, {
        requestId: input.logicalRequestId,
        clientActionId: input.clientActionId,
        messageId: input.messageId,
        version: input.messageVersion,
        ...(input.title ? { title: input.title } : node.attention?.title ? { title: node.attention.title } : {}),
        ...(input.detail ? { detail: input.detail } : node.attention?.detail ? { detail: node.attention.detail } : {}),
        actor: "human",
        deviceId: input.deviceId,
        action: input.action,
        at: input.at,
        receiptOutcome: "pending",
        reason: "已由本人决定。",
        ...(retiredAdvice ? { review: retiredAdvice } : {}),
      });
      touched = true;
    }
    if (touched) {
      run.revision++;
      await store.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(parsed), row.key]);
    }
  }
  if (!bound) throw new HubError("project_approval_stale", 409);
  return { ...(reviewToInterrupt ? { reviewToInterrupt } : {}) };
}

export async function reviewProjectCard(input: {
  project: Project;
  owner: string;
  runId: string;
  index: number;
  node: NodeRun;
  botId: string;
  host: string;
  store: HubStore;
  messages: BotMessages;
  guard: () => Promise<void>;
  now: number;
  deliver?: (botId: string) => Promise<void>;
  stateDir?: string;
  isActionInFlight?: (actionId: string) => boolean;
  onCardDecision?: (record: ProjectCardDecisionRecord) => void;
  planContext?: GuardianPlanContext;
}): Promise<ReviewTask | undefined> {
  const { project, owner, runId, index, node, botId, host, store, messages, now } = input;
  const hasDurableDb = typeof store.db?.run === "function" && typeof store.db?.serial === "function" && typeof store.db?.transaction === "function";
  const dbSerial = <T>(fn: () => Promise<T>): Promise<T> => (hasDurableDb ? store.db.serial(fn) : fn());
  const dbTx = <T>(fn: () => Promise<T>): Promise<T> => (hasDurableDb ? store.db.transaction(fn) : fn());
  const card = node.attention;
  const reviewer = project.workers?.find(item => item.id === project.approvalBotId);
  if (!card || card.version === undefined || !reviewer || reviewer.id === botId || reviewer.id === project.botId || !node.conversationId) return;
  if (node.review && node.review.messageId === card.messageId && node.review.version === card.version && node.review.result.retired) return;
  if (
    node.review
    && node.review.messageId === card.messageId
    && node.review.version === card.version
    && node.review.result.state !== "pending"
    && node.review.submittedAt === undefined
  ) {
    return node.review;
  }
  try {
    const message = await store.messageForUser(owner, card.messageId);
    if (
      message.authorType !== "bot"
      || message.authorId !== botId
      || message.conversationId !== node.conversationId
      || message.historyContext
      || message.forwardedFrom
      || message.version !== card.version
      || message.status === "deleted"
      || message.status === "error"
    ) {
      return;
    }
    const original = oneTimeAction(message);
    if (!original) return;
    const { action, block } = original;
    const value = approval.parse(action.value);
    const logicalRequestId = value.requestId;
    const evidence = reviewDetail(block.elements);
    const policyGeneration = project.policyGeneration ?? 0;
    const approvalMode = project.approvalMode ?? "suggest";
    const stamp = [
      runId,
      index,
      node.round,
      node.conversationId,
      logicalRequestId,
      evidence && !evidence.secretDetected ? evidence.evidenceDigest : "incomplete",
      reviewer.id,
      approvalMode,
      policyGeneration,
      ...(project.approvalPolicy ? [sha256(project.approvalPolicy)] : []),
    ];
    const requestId = "handoff_review_" + sha256(stamp);

    const existing = hasDurableDb
      ? await dbSerial(() => readDurableCardDecisionInTransaction(store.db, node.conversationId!, logicalRequestId))
      : undefined;
    if (existing?.state === "human_decided") {
      return undefined;
    }
    const previous = node.review?.requestId === requestId ? node.review : undefined;
    const baseTask: ReviewTask = previous ?? {
      requestId: existing?.reviewRequestId ?? requestId,
      reviewer: reviewer.id,
      messageId: card.messageId,
      version: card.version,
      started: existing?.startedAt ?? now,
      logicalRequestId,
      ...(evidence && !evidence.secretDetected ? { evidenceDigest: evidence.evidenceDigest } : {}),
      policyGeneration,
      result: { state: "pending", bot: reviewer.name },
    };

    const persistEscalation = async (reason: string, cancelActionId?: string, reconciling = false, outcome: "failed" | "cancelled" = "cancelled"): Promise<ReviewTask> => {
      const auditRecord = (): ProjectCardDecisionRecord => ({
        requestId: logicalRequestId, messageId: card.messageId, version: card.version!,
        ...(card.title ? { title: card.title } : {}), ...(card.detail ? { detail: card.detail } : {}),
        actor: "reviewer-auto", botId: reviewer.id, bot: reviewer.name, action: "approve",
        at: existing?.submittedAt ?? now, reason, receiptOutcome: reconciling ? "reconciling" : outcome,
        review: { state: "escalate", bot: reviewer.name, reason },
      });
      const committed = !hasDurableDb || await dbTx(async () => {
        const live = await readDurableCardDecisionInTransaction(store.db, node.conversationId!, logicalRequestId);
        if (live?.state === "human_decided" || live?.state === "allow_delivered") return;
        if (live?.state === "reconciling") {
          reconciling = true;
          reason = "正在核对自动审批回执，请勿重复提交。";
          return;
        }
        if (cancelActionId && live?.actionDeliveryId && live.actionDeliveryId !== cancelActionId) return;
        cancelActionId ??= live?.actionDeliveryId;
        if (cancelActionId && typeof store.cancelPendingActionInTransaction === "function") {
          await store.cancelPendingActionInTransaction(cancelActionId);
          await store.db.run(
            "DELETE FROM meta WHERE key=?",
            [`project-workflow-report:${project.conversationId}:card:${runId}:${index}:${node.round}:${logicalRequestId}:allow`],
          );
        }
        await writeDurableCardDecisionInTransaction(store.db, {
          projectId: project.id,
          ownerId: owner,
          runId,
          nodeIndex: index,
          round: node.round,
          conversationId: node.conversationId!,
          botId,
          logicalRequestId,
          evidenceDigest: existing?.evidenceDigest ?? evidence?.evidenceDigest ?? "incomplete",
          messageId: card.messageId,
          messageVersion: card.version!,
          policyGeneration,
          reviewerId: reviewer.id,
          bot: reviewer.name,
          approvalMode,
          state: reconciling ? "reconciling" : "escalate",
          reason,
          ...(cancelActionId && !reconciling ? { terminalRecord: auditRecord() } : {}),
          ...(cancelActionId ? { actionDeliveryId: cancelActionId } : {}),
          ...(existing?.clientActionId ? { clientActionId: existing.clientActionId } : {}),
          reviewRequestId: baseTask.requestId,
          startedAt: baseTask.started,
          ...(existing?.submittedAt !== undefined ? { submittedAt: existing.submittedAt } : {}),
          updatedAt: now,
        });
        return true;
      });
      if (committed && (cancelActionId || existing?.actionDeliveryId)) {
        input.onCardDecision?.(auditRecord());
      }
      return {
        ...baseTask,
        messageId: card.messageId,
        version: card.version!,
        ...(reconciling ? { reconciling: true } : { submittedAt: undefined, reconciling: undefined }),
        result: { state: "escalate", bot: reviewer.name, reason },
      };
    };

    if (existing) {
      if (!evidence || evidence.secretDetected || existing.evidenceDigest !== evidence.evidenceDigest) {
        return persistEscalation("同一工具请求的操作内容发生变化，已转交人工审批。", existing.actionDeliveryId);
      }
      if (existing.state === "escalate" || existing.state === "deny") {
        const saved = node.cardDecisions?.find(record => record.requestId === logicalRequestId);
        if (existing.terminalRecord && existing.projectId === project.id && existing.runId === runId
          && existing.nodeIndex === index && existing.round === node.round && existing.botId === botId
          && existing.messageId === card.messageId && existing.messageVersion === card.version
          && (!saved || (saved.actor === "reviewer-auto" && ["pending", "reconciling"].includes(saved.receiptOutcome)))) {
          input.onCardDecision?.(existing.terminalRecord);
        }
        return {
          ...baseTask,
          reconciling: undefined, submittedAt: undefined, actionDeliveryId: undefined,
          messageId: card.messageId,
          version: card.version,
          result: {
            state: existing.state,
            bot: existing.bot,
            reason: existing.reason,
            ...(existing.riskLevel ? { riskLevel: existing.riskLevel } : {}),
            ...(existing.userAuthorization ? { userAuthorization: existing.userAuthorization } : {}),
          },
        };
      }
      if (existing.state === "allow_delivered") {
        return {
          ...baseTask,
          messageId: card.messageId,
          version: card.version,
          submittedAt: existing.submittedAt,
          actionDeliveryId: existing.actionDeliveryId,
          result: {
            state: "allow",
            bot: existing.bot,
            reason: existing.reason,
            ...(existing.riskLevel ? { riskLevel: existing.riskLevel } : {}),
            ...(existing.userAuthorization ? { userAuthorization: existing.userAuthorization } : {}),
          },
        };
      }
      if (existing.state === "reconciling" || existing.state === "allow_queued") {
        const delivery = existing.actionDeliveryId
          ? await store.db.serial(() => store.db.get<{ status: string }>("SELECT status FROM action_deliveries WHERE id=?", [existing.actionDeliveryId!]))
          : undefined;
        if (delivery?.status === "complete") {
          const settled = await dbSerial(() => readDurableCardDecisionInTransaction(store.db, node.conversationId!, logicalRequestId));
          if (settled?.state === "allow_delivered") return { ...baseTask, submittedAt: settled.submittedAt, result: { state: "allow", bot: settled.bot, reason: settled.reason } };
          return persistEscalation("自动审批回执未确认成功，已转交人工审批。");
        }
        if (existing.state === "reconciling") {
          return {
            ...baseTask,
            reconciling: true,
            submittedAt: existing.submittedAt,
            result: { state: "escalate", bot: existing.bot, reason: "自动单次批准正在等待执行端回执对账，暂缓重复提交。" },
          };
        }
        if (delivery?.status === "cancelled") {
          return persistEscalation("自动审批动作已被撤销，请直接决定。");
        }
        if (now - (existing.submittedAt ?? existing.startedAt) > PROJECT_CARD_DELIVERY_TIMEOUT_MS) {
          if (existing.actionDeliveryId && input.isActionInFlight?.(existing.actionDeliveryId)) {
            return persistEscalation("自动单次批准正在等待执行端回执对账，暂缓重复提交。", undefined, true);
          }
          return persistEscalation("未收到自动审批回执，已撤销自动动作并转交人工确认。", existing.actionDeliveryId, false);
        }
        return {
          ...baseTask,
          submittedAt: existing.submittedAt,
          actionDeliveryId: existing.actionDeliveryId,
          result: { state: "allow", bot: existing.bot, reason: "已提交单次批准，等待工具确认。" },
        };
      }
    }

    if (baseTask.submittedAt !== undefined) {
      return now - baseTask.submittedAt > PROJECT_CARD_DELIVERY_TIMEOUT_MS
        ? persistEscalation("未收到自动审批回执，已撤销自动动作并转交人工确认。", baseTask.actionDeliveryId)
        : baseTask;
    }
    if (baseTask.result.state !== "pending") return baseTask;
    if (now - baseTask.started > PROJECT_REVIEW_TIMEOUT_MS) return persistEscalation("审批 Bot 超时，转交你处理。");

    if (!evidence) return persistEscalation("审批 Bot 未收到完整的安全摘要。请核对原始操作，无法确认时请拒绝。");
    if (evidence.secretDetected) return persistEscalation("审批请求包含疑似凭据或敏感信息，已转交人工审批。");
    if (value.projectCommand !== undefined && value.projectCommand !== evidence.command) {
      return persistEscalation("原始操作与审批按钮不一致，已阻止自动放行。请核对原始请求。");
    }

    const identity = { sourceBotId: project.botId, requestId: baseTask.requestId };
    const worker = hasDurableDb ? await dbSerial(() => resolveWorkerSnapshot(store, owner, botId, input.stateDir)) : undefined;
    if (hasDurableDb && (!worker || (existing && (existing.workerDigest !== worker.digest || existing.policyGeneration !== policyGeneration
      || existing.reviewerId !== reviewer.id || existing.botId !== botId || existing.round !== node.round || existing.runId !== runId)))) {
      return persistEscalation("审批期间执行 Bot 或策略已变化，转交人工确认。");
    }
    if (!previous && !existing) {
      const [ownerContext, planContext] = await Promise.all([
        dbSerial(() => loadTrustedOwnerMessages(store, project.conversationId, owner)),
        dbSerial(() => resolveCardPlanContext(store, project.conversationId, runId, index, input.planContext)),
        ensureUpgradedReviewerPersona(input.stateDir, reviewer.id),
      ]);
      if (hasDurableDb) {
        await dbTx(() =>
          writeDurableCardDecisionInTransaction(store.db, {
            projectId: project.id,
            ownerId: owner,
            runId,
            nodeIndex: index,
            round: node.round,
            conversationId: node.conversationId!,
            botId,
            logicalRequestId,
            evidenceDigest: evidence.evidenceDigest,
            messageId: card.messageId,
            messageVersion: card.version!,
            policyGeneration,
            reviewerId: reviewer.id,
            bot: reviewer.name,
            approvalMode,
            workerDigest: worker?.digest,
            state: "pending_review",
            reviewRequestId: baseTask.requestId,
            startedAt: baseTask.started,
            updatedAt: now,
          }),
        );
      }
      const { prompt: text } = composeGuardianReviewPrompt({
        reviewKind: "tool_card",
        projectName: project.name,
        projectFolders: project.folders,
        approvalPolicy: project.approvalPolicy,
        workerPermission: worker?.permission,
        ownerMessages: ownerContext.messages,
        ownerMessagesOmitted: ownerContext.omitted,
        planContext,
        untrustedEvidence: evidence.untrustedEvidence,
        preTruncated: evidence.preTruncated,
      });
      await messages.handoff(
        owner,
        project.conversationId,
        { ...identity, targetBotId: reviewer.id, targetHostId: host, text },
        input.guard,
        "工具审批 · " + runId.slice(-8) + " · " + (index + 1),
      );
      return baseTask;
    }

    const response = await messages.waitHandoff(owner, project.conversationId, identity, input.guard, true);
    if (response.attention) return persistEscalation("审批 Bot 自身需要交互，转交你处理。");
    if (response.status === "pending") return baseTask;
    const toolCheck = await inspectHandoffActivity(store, owner, project.conversationId, project.botId, baseTask.requestId, messages, input.guard);
    if (!toolCheck.ok) {
      return persistEscalation(toolCheck.reason);
    }
    const decision = response.status === "completed" && !response.truncated ? parseProjectVerdict(response.text) : undefined;
    if (!decision) return persistEscalation("未获得有效的审批意见，请直接决定。");
    const result: NonNullable<WorkflowAttention["review"]> = {
      bot: reviewer.name,
      state: decision.decision,
      reason: decision.reason,
      ...(decision.riskLevel ? { riskLevel: decision.riskLevel } : {}),
      ...(decision.userAuthorization ? { userAuthorization: decision.userAuthorization } : {}),
    };
    if (
      project.approvalMode !== "auto"
      || decision.decision !== "allow"
      || !input.deliver
      || !value.projectCommand
      || value.projectCommand !== evidence.command
    ) {
      if (hasDurableDb && (decision.decision === "escalate" || decision.decision === "deny")) {
        await dbTx(() =>
          writeDurableCardDecisionInTransaction(store.db, {
            projectId: project.id,
            ownerId: owner,
            runId,
            nodeIndex: index,
            round: node.round,
            conversationId: node.conversationId!,
            botId,
            logicalRequestId,
            evidenceDigest: evidence.evidenceDigest,
            messageId: card.messageId,
            messageVersion: card.version!,
            policyGeneration,
            reviewerId: reviewer.id,
            bot: reviewer.name,
            approvalMode,
            state: decision.decision === "deny" ? "deny" : "escalate",
            reason: decision.reason,
            ...(decision.riskLevel ? { riskLevel: decision.riskLevel } : {}),
            ...(decision.userAuthorization ? { userAuthorization: decision.userAuthorization } : {}),
            reviewRequestId: baseTask.requestId,
            startedAt: baseTask.started,
            updatedAt: now,
          }),
        );
      }
      return { ...baseTask, result };
    }

    const clientActionId = "review_" + baseTask.requestId.slice(-64);
    const frame = {
      v: 1,
      type: "interaction.submit",
      conversationId: message.conversationId,
      messageId: message.id,
      actionId: action.actionId,
      values: {},
      clientActionId,
    };
    let actionDeliveryId = "";
    const actionParams = {
      conversationId: message.conversationId,
      messageId: message.id,
      userId: owner,
      actionId: action.actionId,
      tag: "button",
      name: action.name ?? action.actionId,
      messageVersion: message.version,
      value: { ...value, projectAuto: true },
      values: {},
      decisionActor: {
        userId: owner,
        role: "owner",
        interactiveDecision: false,
        projectAuto: true,
      },
    };
    const validateLiveCard = async () => {
      await input.guard();
      const valid = await store.db.get(
        `SELECT 1 FROM messages m
         WHERE m.id=? AND m.version=? AND m.author_id=? AND m.conversation_id=?
           AND m.status NOT IN ('deleted','error')
           AND NOT EXISTS (SELECT 1 FROM message_deletions d WHERE d.user_id=? AND d.message_id=m.id)
           AND NOT EXISTS (SELECT 1 FROM action_deliveries a WHERE a.conversation_id=m.conversation_id AND json_extract(a.params_json,'$.messageId')=m.id AND a.status!='cancelled' AND a.client_action_id!=?)`,
        [message.id, message.version, botId, message.conversationId, owner, clientActionId],
      );
      if (!valid) throw new Error("project_approval_stale");
    };
    const automaticRecord: ProjectCardDecisionRecord = {
      requestId: logicalRequestId,
      messageId: message.id,
      version: message.version,
      ...(card.title ? { title: card.title } : {}),
      ...(card.detail ? { detail: card.detail } : {}),
      actor: "reviewer-auto",
      botId: reviewer.id,
      bot: reviewer.name,
      action: "approve",
      at: now,
      reason: decision.reason,
      receiptOutcome: "pending",
      review: result,
    };
    if (hasDurableDb && typeof store.enqueueActionInTransaction === "function") {
      actionDeliveryId = await dbTx(async () => {
        const currentDecision = await readDurableCardDecisionInTransaction(store.db, node.conversationId!, logicalRequestId);
        const liveProject = (await workflowProjects(store, owner)).find(item => item.id === project.id && !item.archived);
        const liveWorker = await resolveWorkerSnapshot(store, owner, botId, input.stateDir);
        if (!currentDecision || currentDecision.state !== "pending_review" || !liveWorker || liveWorker.digest !== currentDecision.workerDigest
          || currentDecision.evidenceDigest !== evidence.evidenceDigest || currentDecision.round !== node.round || currentDecision.botId !== botId
          || !liveProject || liveProject.approvalBotId !== reviewer.id || liveProject.approvalMode !== "auto"
          || (liveProject.policyGeneration ?? 0) !== policyGeneration) {
          throw new Error("project_approval_stale");
        }
        await validateLiveCard();
        const deliveryId = await store.enqueueActionInTransaction(owner, clientActionId, frame, botId, message.conversationId, actionParams);
        await writeDurableCardDecisionInTransaction(store.db, {
          projectId: project.id,
          ownerId: owner,
          runId,
          nodeIndex: index,
          round: node.round,
          conversationId: node.conversationId!,
          botId,
          logicalRequestId,
          evidenceDigest: evidence.evidenceDigest,
          messageId: message.id,
          messageVersion: message.version,
          policyGeneration,
          reviewerId: reviewer.id,
          bot: reviewer.name,
          approvalMode: "auto",
          workerDigest: liveWorker.digest,
          state: "allow_queued",
          automaticRecord,
          reason: decision.reason,
          ...(decision.riskLevel ? { riskLevel: decision.riskLevel } : {}),
          ...(decision.userAuthorization ? { userAuthorization: decision.userAuthorization } : {}),
          clientActionId,
          actionDeliveryId: deliveryId,
          reviewRequestId: baseTask.requestId,
          startedAt: baseTask.started,
          submittedAt: now,
          updatedAt: now,
        });
        const rawCardTarget = input.planContext?.nodeTitle ?? `步骤 ${index + 1}`;
        const cardTarget = hasSecretLikeContent(rawCardTarget) ? `步骤 ${index + 1}` : rawCardTarget;
        const allowAuditText = formatAutoApprovalAuditLine({
          outcome: "allow",
          riskLevel: decision.riskLevel,
          target: cardTarget,
          rationale: decision.reason,
          hasSecret: hasSecretLikeContent,
        });
        await store.db.run(
          "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          [
            `project-workflow-report:${project.conversationId}:card:${runId}:${index}:${node.round}:${logicalRequestId}:allow`,
            JSON.stringify({
              conversationId: project.conversationId,
              source: project.botId,
              owner,
              due: now,
              standalone: true,
              silent: true,
              entries: [allowAuditText.replace(/[\r\n\u2028\u2029]+/g, " ")],
            }),
          ],
        );
        await store.db.run(
          "INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)",
          [
            now,
            reviewer.id,
            "project.card_decided",
            JSON.stringify({
              projectId: project.id,
              runId,
              nodeIndex: index,
              round: node.round,
              messageId: message.id,
              version: message.version,
              requestId: logicalRequestId,
              kind: "reviewer-auto",
              action: "approve",
            }),
          ],
        );
        return deliveryId;
      });
    } else {
      await store.enqueueAction(owner, clientActionId, frame, botId, message.conversationId, actionParams, validateLiveCard);
    }

    input.onCardDecision?.(automaticRecord);

    try {
      await input.deliver(botId);
    } catch {
      return persistEscalation("自动审批未能立即送达执行 Bot，已撤销自动动作并转交人工确认。", actionDeliveryId, false);
    }
    const postDeliver = hasDurableDb && actionDeliveryId
      ? await dbSerial(() => store.db.get<{ status: string }>("SELECT status FROM action_deliveries WHERE id=?", [actionDeliveryId]))
      : undefined;
    if (postDeliver?.status === "cancelled") return persistEscalation("审批投递前条件已变化，请重新核对。", actionDeliveryId);
    if (hasDurableDb && postDeliver?.status === "complete") {
      const receipt = await dbSerial(() => readDurableCardDecisionInTransaction(store.db, message.conversationId, logicalRequestId));
      if (receipt?.state !== "allow_delivered" || receipt.actionDeliveryId !== actionDeliveryId) {
        return persistEscalation("自动审批未获成功回执，已转交人工确认。", actionDeliveryId, false, "failed");
      }
      input.onCardDecision?.({ ...automaticRecord, receiptOutcome: "confirmed" });
    }
    return {
      ...baseTask,
      submittedAt: now,
      actionDeliveryId,
      result: { ...result, state: hasDurableDb && postDeliver?.status !== "complete" ? "pending" : result.state, reason: postDeliver?.status === "complete" ? decision.reason : "已提交单次批准，等待工具确认。" },
    };
  } catch {
    return {
      requestId: node.review?.requestId ?? `handoff_review_err_${card.messageId}_${card.version}`,
      reviewer: reviewer.id,
      messageId: card.messageId,
      version: card.version,
      started: now,
      result: { state: "escalate", bot: reviewer.name, reason: "审批 Bot 暂不可用或请求有变化，请核对后决定。" },
    };
  }
}

export async function resolveWorkerSnapshot(
  store: HubStore,
  owner: string,
  botId: string,
  stateDir?: string,
): Promise<{ permission: PermissionChoice; digest: string } | undefined> {
  const row = await store.db.get<{
    id: string;
    engine: PermissionEngine;
    model: string;
    effort: string;
    workspace_path: string | null;
    specification_json: string;
  }>(
    "SELECT b.id,b.engine,b.model,b.effort,b.workspace_path,m.specification_json FROM bots b JOIN managed_bots m ON m.bot_id=b.id WHERE b.id=? AND m.owner_id=? AND b.deleted_at IS NULL",
    [botId, owner],
  );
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
    return { permission, digest };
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
    return { permission, digest };
  } catch {
    return undefined;
  }
}

export const GATE_REVIEW_LIMITS = {
  maxTitleChars: 200,
  maxInstructionChars: 3000,
  maxGoalChars: 3000,
  maxAcceptanceChars: 1200,
  maxFeedbackChars: 4000,
  maxInputs: 16,
  maxInputChars: 4000,
  maxNoteChars: 1200,
  maxPromptBytes: GUARDIAN_MAX_PROMPT_BYTES,
} as const;

export function inspectEnvelopeForAutoGateReview(envelope: ProjectExecutionEnvelope): { ok: true } | { ok: false; reason: string } {
  const cleanTitle = (envelope.nodeTitle ?? "").trim();
  const cleanGoal = envelope.goal.trim();
  const cleanInstruction = envelope.instruction.trim();
  const cleanAcceptance = (envelope.acceptance ?? "").trim();
  const cleanFeedback = (envelope.feedback ?? "").trim();
  if (!cleanTitle || !cleanGoal || !cleanInstruction) {
    return { ok: false, reason: "节点指令、标题或任务目标缺失，禁止自动放行，已转交人工审批。" };
  }
  const allStrings = [
    cleanTitle,
    cleanGoal,
    cleanInstruction,
    cleanAcceptance,
    cleanFeedback,
    envelope.handoffText ?? "",
    ...(envelope.outcomes?.flatMap(o => [o.name, o.when]) ?? []),
    ...envelope.inputs.flatMap(i => [i.title, i.note ?? "", i.text]),
  ];
  if (allStrings.some(text => text && hasSecretLikeContent(text))) {
    return { ok: false, reason: "派发内容包含疑似凭据或敏感信息，已转交人工审批。" };
  }
  if (envelope.contextRef?.continuedConversationId) {
    return { ok: false, reason: "该节点延续历史会话上下文，审批 Bot 无法完整审阅历史对话，已转交人工确认。" };
  }
  for (const item of envelope.inputs) {
    if (!item.title.trim() || item.omittedResult) {
      return { ok: false, reason: "上游输入存在缺失内容，禁止自动放行，已转交人工审批。" };
    }
  }
  return { ok: true };
}

export async function reviewProjectGate(input: {
  project: Project;
  owner: string;
  runId: string;
  index: number;
  nodeId: string;
  envelope: ProjectExecutionEnvelope;
  humanGate?: boolean;
  node: NodeRun;
  botId: string;
  host: string;
  store: HubStore;
  messages: BotMessages;
  guard: () => Promise<void>;
  now: number;
  stateDir?: string;
}): Promise<ReviewTask | undefined> {
  const { project, owner, runId, index, nodeId, envelope, humanGate, node, botId, host, store, messages, now, stateDir } = input;
  const gateMode = effectiveProjectGateMode(project);
  const reviewer = project.workers?.find(item => item.id === project.approvalBotId);
  if (
    humanGate
    || gateMode === "manual"
    || node.state !== "approval"
    || node.approved
    || !reviewer
    || reviewer.id === project.botId
    || botId === project.botId
  ) {
    return;
  }
  const messageId = gateMessageId(runId, nodeId, node.round);
  if (node.lockedEscalation) {
    return {
      requestId: node.review?.requestId ?? `handoff_review_locked_${messageId}`,
      reviewer: reviewer.id,
      messageId,
      version: node.round,
      started: node.review?.started ?? now,
      envelopeDigest: envelope.envelopeDigest,
      result: node.lockedEscalation,
    };
  }
  if (node.review && node.review.messageId === messageId && node.review.version === node.round && node.review.result.retired) {
    return;
  }
  if (node.review && node.review.messageId === messageId && node.review.version === node.round && node.review.result.state !== "pending") {
    return node.review;
  }
  const policyGeneration = project.policyGeneration ?? 0;
  const stamp = [
    runId,
    index,
    node.round,
    messageId,
    reviewer.id,
    gateMode,
    policyGeneration,
    envelope.envelopeDigest ?? "",
    ...(project.approvalPolicy ? [sha256(project.approvalPolicy)] : []),
  ];
  const requestId = "handoff_review_" + sha256(stamp);
  const previous = node.review?.requestId === requestId
    ? node.review
    : (node.review && node.review.messageId === messageId && node.review.version === node.round ? node.review : undefined);
  const baseTask: ReviewTask = previous ?? {
    requestId,
    reviewer: reviewer.id,
    messageId,
    version: node.round,
    started: now,
    policyGeneration,
    envelopeDigest: envelope.envelopeDigest,
    gateMode,
    result: { state: "pending", bot: reviewer.name },
  };
  const escalate = (reason: string): ReviewTask => ({
    ...baseTask,
    result: { state: "escalate", bot: reviewer.name, reason },
  });

  if (reviewer.id === botId) return escalate("审批 Bot 不能审批自身执行的节点，转交你处理。");
  if (
    previous
    && (
      previous.envelopeDigest !== envelope.envelopeDigest
      || previous.policyGeneration !== policyGeneration
      || previous.reviewer !== reviewer.id
      || previous.gateMode !== gateMode
    )
  ) {
    return escalate("审批期间节点任务、上游输入或审批策略已变化，转交你处理。");
  }
  if (baseTask.result.state !== "pending") return baseTask;
  if (now - baseTask.started > PROJECT_REVIEW_TIMEOUT_MS) return escalate("审批 Bot 超时，转交你处理。");

  try {
    const activeReviewer = await store.db.get(
      "SELECT 1 FROM bots b JOIN managed_bots m ON m.bot_id=b.id WHERE b.id=? AND m.owner_id=? AND b.deleted_at IS NULL AND COALESCE(b.role,'') NOT IN ('worker','dispatcher')",
      [reviewer.id, owner],
    );
    if (!activeReviewer) return escalate("审批 Bot 暂不可用，转交你处理。");

    const workerSnapshot = await resolveWorkerSnapshot(store, owner, botId, stateDir);
    if (!workerSnapshot) {
      return escalate("无法读取执行 Bot 的实时权限配置，已按安全默认转交人工审批。");
    }
    if (previous?.workerDigest && (previous.workerDigest !== workerSnapshot.digest || previous.workerPermission !== workerSnapshot.permission)) {
      return escalate("审批期间执行 Bot 的权限或配置已变更，已转交人工审批。");
    }

    const envelopeCheck = inspectEnvelopeForAutoGateReview(envelope);
    if (!envelopeCheck.ok) {
      return escalate(envelopeCheck.reason);
    }

    const untrustedGateEvidence = {
      dispatchGate: {
        nodeId,
        workerPermission: workerSnapshot.permission,
        feedback: (envelope.feedback ?? "").trim() || null,
        branching: Boolean(envelope.branching),
        reviewLoop: envelope.reviewLoop ?? null,
        outcomes: envelope.outcomes ?? null,
        contextRef: {
          mode: envelope.contextRef?.mode ?? "auto",
          continuesPriorConversation: Boolean(envelope.contextRef?.continuedConversationId),
        },
        upstreamInputs: envelope.inputs.map(item => ({
          from: item.title.trim(),
          relation: item.relation ?? "handoff",
          payloadMode: item.payloadMode ?? "full",
          note: item.note ?? null,
          content: item.text,
        })),
      },
    };
    if (hasSecretLikeContent(JSON.stringify(untrustedGateEvidence))) {
      return escalate("派发内容包含疑似凭据或敏感信息，已转交人工审批。");
    }

    const pinnedTask: ReviewTask = {
      ...baseTask,
      policyGeneration,
      workerPermission: workerSnapshot.permission,
      workerDigest: workerSnapshot.digest,
      envelopeDigest: envelope.envelopeDigest,
      gateMode,
    };

    const identity = { sourceBotId: project.botId, requestId: pinnedTask.requestId };
    if (!previous) {
      const [ownerContext] = await Promise.all([
        loadTrustedOwnerMessages(store, project.conversationId, owner),
        ensureUpgradedReviewerPersona(stateDir, reviewer.id),
      ]);
      const { prompt: text } = composeGuardianReviewPrompt({
        reviewKind: "workflow_gate",
        projectName: project.name,
        projectFolders: project.folders,
        approvalPolicy: project.approvalPolicy,
        workerPermission: workerSnapshot.permission,
        ownerMessages: ownerContext.messages,
        ownerMessagesOmitted: ownerContext.omitted,
        planContext: {
          nodeId,
          nodeTitle: (envelope.nodeTitle ?? "").trim(),
          goal: envelope.goal.trim(),
          instruction: envelope.instruction.trim(),
          acceptance: (envelope.acceptance ?? "").trim() || null,
        },
        untrustedEvidence: untrustedGateEvidence,
      });
      await messages.handoff(
        owner,
        project.conversationId,
        { ...identity, targetBotId: reviewer.id, targetHostId: host, text },
        input.guard,
        "派发审批 · " + runId.slice(-8) + " · " + (index + 1),
      );
      return pinnedTask;
    }

    const response = await messages.waitHandoff(owner, project.conversationId, identity, input.guard, true);
    if (response.attention) return escalate("审批 Bot 自身需要交互，转交你处理。");
    if (response.status === "pending") return pinnedTask;
    const toolCheck = await inspectHandoffActivity(store, owner, project.conversationId, project.botId, pinnedTask.requestId, messages, input.guard);
    if (!toolCheck.ok) {
      return escalate(toolCheck.reason);
    }
    const decision = response.status === "completed" && !response.truncated ? parseProjectVerdict(response.text) : undefined;
    if (!decision) return escalate("未获得有效的审批意见，请直接决定。");
    return {
      ...pinnedTask,
      result: {
        bot: reviewer.name,
        state: decision.decision,
        reason: decision.reason,
        ...(decision.riskLevel ? { riskLevel: decision.riskLevel } : {}),
        ...(decision.userAuthorization ? { userAuthorization: decision.userAuthorization } : {}),
      },
    };
  } catch {
    return escalate("审批 Bot 暂不可用或请求有变化，请核对后决定。");
  }
}
