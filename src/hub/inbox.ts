import { createHash } from "node:crypto";
import { appApprovalMetaSchema, type AppApprovalMeta } from "../client-protocol/approval-card-meta.js";
import {
  inboxResponseSchema,
  type InboxAction,
  type InboxItem,
  type InboxItemKind,
  type InboxItemState,
  type InboxResponse,
  type InboxRisk,
  type InboxSource,
} from "../client-protocol/inbox.js";
import { parseApprovalInput } from "../client-protocol/approval-input.js";
import { blocksText, isSilentBotMessage, type Block, type CardElement } from "../client-protocol/index.js";
import { hasPendingCardAction } from "../client-protocol/message-clear.js";
import type { Project } from "../client-protocol/projects.js";
import { redactSecrets } from "../runtime/secret-redaction.js";
import { failedBotReply } from "./bot-messages.js";
import { readDurableCardDecisionInTransaction } from "./project-review.js";
import { workflowProjects } from "./projects.js";
import type { HubStore } from "./store.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export const INBOX_PENDING_LIMIT = 25;
export const INBOX_FAILED_LIMIT = 25;
export const INBOX_RESULTS_LIMIT = 25;

type DecisionRecord = InboxItem & {
  detailDigest?: string;
  answeredBy?: string;
  answeredAt?: number;
};

type ProjectionSource = InboxSource & {
  conversationTitle?: string;
  projectName?: string;
};

type ProjectionItem = DecisionRecord & { source: ProjectionSource };

function cleanSingleLine(text: string | undefined, maxChars: number): string {
  if (!text) return "";
  const redacted = redactSecrets(text).replace(/\s+/g, " ").trim();
  if (!redacted) return "";
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, Math.max(1, maxChars - 1))}…`;
}

function cleanDetail(text: string | undefined, maxChars = 600): string {
  if (!text) return "";
  const redacted = redactSecrets(text).trim();
  if (!redacted) return "";
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, Math.max(1, maxChars - 1))}…`;
}

function hasFoldedScopedRun(blocks: Block[]): boolean {
  return blocks.some((block) => {
    if (block.type !== "card") return false;
    const scoped = block.extra?.scopedRun;
    return Boolean(scoped && typeof scoped === "object" && (scoped as { foldIntoParent?: unknown }).foldIntoParent === true);
  });
}

function hasLegacyWorkflowMetadata(blocks: Block[]): boolean {
  return blocks.some((block) => {
    const extra = (block as { extra?: unknown }).extra;
    if (extra && typeof extra === "object" && ("workflowRef" in extra || Array.isArray((extra as { workflowRuns?: unknown }).workflowRuns))) return true;
    return block.type === "text" && Array.isArray((block as { workflowRuns?: unknown }).workflowRuns);
  });
}

type ParsedCardButtons = {
  requestId?: string;
  kind?: "approval" | "question";
  allowOnceActionId?: string;
  denyActionId?: string;
  askSubmitActionId?: string;
  inlineQuestion?: boolean;
  retryActionId?: string;
  dismissActionId?: string;
  markdownTexts: string[];
  appApproval?: AppApprovalMeta;
};

function inspectCardBlocks(blocks: Block[]): ParsedCardButtons | undefined {
  let foundCard = false;
  let requestId: string | undefined;
  let kind: "approval" | "question" | undefined;
  let allowOnceActionId: string | undefined;
  let denyActionId: string | undefined;
  let askSubmitActionId: string | undefined;
  let inlineQuestion = false;
  let retryActionId: string | undefined;
  let dismissActionId: string | undefined;
  let appApproval: AppApprovalMeta | undefined;
  const markdownTexts: string[] = [];

  const visit = (elements: CardElement[], ancestorDisabled: boolean) => {
    for (const el of elements) {
      const disabled = ancestorDisabled || el.disabled === true;
      if (el.type === "markdown" && typeof el.text === "string" && el.text.trim()) {
        markdownTexts.push(el.text.trim());
      }
      if (el.type === "form" && el.extra?.tarocub_questions && typeof el.extra.tarocub_questions === "object") {
        const qForm = el.extra.tarocub_questions as { requestId?: unknown; questions?: Array<{ multiSelect?: boolean }> };
        if (typeof qForm.requestId === "string" && qForm.requestId) {
          requestId ??= qForm.requestId;
          kind ??= "question";
          if (!disabled && Array.isArray(qForm.questions) && qForm.questions.length === 1 && qForm.questions[0]?.multiSelect !== true) {
            inlineQuestion = true;
          }
        }
      }
      if (!disabled && el.type === "button" && el.actionId && !el.url && el.value && typeof el.value === "object" && !Array.isArray(el.value)) {
        const val = el.value as Record<string, unknown>;
        const reqId = typeof val.requestId === "string" && val.requestId ? val.requestId : undefined;
        if (val.cctb_lark === "approval" && reqId) {
          requestId ??= reqId;
          kind ??= "approval";
          if (val.decision === "allow_once") allowOnceActionId ??= el.actionId;
          else if (val.decision === "deny") denyActionId ??= el.actionId;
        } else if (val.cctb_lark === "ask_user_question" && val.action === "form_submit" && reqId) {
          requestId ??= reqId;
          kind ??= "question";
          askSubmitActionId ??= el.actionId;
        } else if (val.cctb_lark === "approval_retry" && reqId) {
          requestId ??= reqId;
          retryActionId ??= el.actionId;
        } else if (val.cctb_lark === "approval_dismiss" && reqId) {
          requestId ??= reqId;
          dismissActionId ??= el.actionId;
        }
      }
      if (el.children?.length) visit(el.children, disabled);
    }
  };

  for (const block of blocks) {
    if (block.type !== "card") continue;
    foundCard = true;
    const parsedMeta = appApprovalMetaSchema.safeParse(block.extra?.appApproval);
    if (parsedMeta.success) {
      appApproval ??= parsedMeta.data;
      requestId ??= parsedMeta.data.requestId;
      kind ??= parsedMeta.data.kind;
    }
    visit(block.elements, false);
  }

  if (!foundCard) return undefined;
  if (!requestId && !appApproval && !allowOnceActionId && !denyActionId && !askSubmitActionId && !retryActionId) {
    return undefined;
  }
  return {
    requestId,
    kind: kind ?? appApproval?.kind,
    allowOnceActionId,
    denyActionId,
    askSubmitActionId,
    inlineQuestion,
    retryActionId,
    dismissActionId,
    markdownTexts,
    appApproval,
  };
}

function summarizeCardTitleAndDetail(
  blocks: Block[],
  parsed: ParsedCardButtons,
): { title: string; detail: string; detailDigest: string } {
  const card = blocks.find((b): b is Extract<Block, { type: "card" }> => b.type === "card");
  const rawMd = parsed.markdownTexts.join("\n").trim();
  const parsedTool = rawMd ? parseApprovalInput(rawMd) : undefined;
  if (parsedTool) {
    const tool = parsedTool.tool.trim() || "Tool";
    const inputObj = parsedTool.input;
    const targetCandidate =
      typeof inputObj.command === "string" && inputObj.command.trim()
        ? inputObj.command.trim()
        : typeof inputObj.file_path === "string" && inputObj.file_path.trim()
          ? inputObj.file_path.trim()
          : typeof inputObj.path === "string" && inputObj.path.trim()
            ? inputObj.path.trim()
            : JSON.stringify(inputObj);
    const title = parsed.appApproval?.title
      ? cleanSingleLine(parsed.appApproval.title, 140)
      : cleanSingleLine(`请求审批：${tool}`, 140);
    const detail = cleanDetail(`${tool}: ${targetCandidate}`, 600);
    return {
      title: title || `请求审批：${tool}`,
      detail: detail || tool,
      detailDigest: sha256(JSON.stringify({ tool, input: inputObj })),
    };
  }
  const title = cleanSingleLine(parsed.appApproval?.title || card?.title || (parsed.kind === "question" ? "待回答问题" : "请求审批"), 140)
    || (parsed.kind === "question" ? "待回答问题" : "请求审批");
  const detailSource = parsed.appApproval?.detail || rawMd || blocksText(blocks);
  const detail = cleanDetail(detailSource, 600) || title;
  return {
    title,
    detail,
    detailDigest: sha256(detailSource || title),
  };
}

export class HubInbox {
  constructor(
    private readonly store: HubStore,
    private readonly stateDir?: string,
  ) {}

  async listDecisions(ownerId: string, validate?: () => Promise<void>): Promise<DecisionRecord[]> {
    const built = await this.collect(ownerId, validate, { includeSettledDecisions: true });
    return built.allDecisions;
  }

  async getInbox(
    ownerId: string,
    validate?: () => Promise<void>,
    limits?: { pending?: number; failed?: number; results?: number },
  ): Promise<InboxResponse> {
    const pendingCap = Math.max(1, limits?.pending ?? INBOX_PENDING_LIMIT);
    const failedCap = Math.max(1, limits?.failed ?? INBOX_FAILED_LIMIT);
    const resultsCap = Math.max(1, limits?.results ?? INBOX_RESULTS_LIMIT);
    const built = await this.collect(ownerId, validate, { includeSettledDecisions: false });
    return inboxResponseSchema.parse({
      items: [
        ...built.pendingDecisions.slice(0, pendingCap),
        ...built.failedRuns.slice(0, failedCap),
        ...built.unreadResults.slice(0, resultsCap),
      ],
    });
  }

  private async collect(
    ownerId: string,
    validate: (() => Promise<void>) | undefined,
    options: { includeSettledDecisions: boolean },
  ): Promise<{
    allDecisions: ProjectionItem[];
    pendingDecisions: ProjectionItem[];
    failedRuns: ProjectionItem[];
    unreadResults: ProjectionItem[];
  }> {
    return this.store.db.serial(async () => {
      await validate?.();
      await this.store.requireOwner(ownerId);

      const botRows = await this.store.db.all<{ id: string; name: string }>(
        "SELECT id, name FROM bots WHERE deleted_at IS NULL",
      );
      const botNames = new Map(botRows.map((b) => [b.id, b.name]));

      const projects = (await workflowProjects(this.store, ownerId)).filter((p) => !p.archived);
      const projectByConversation = new Map<string, Project>();
      for (const project of projects) projectByConversation.set(project.conversationId, project);

      const allDecisions: ProjectionItem[] = [];
      const failedRuns: ProjectionItem[] = [];

      // Query candidate approval, question, and abandoned cards in owner conversations.
      const cardRows = await this.store.db.all<{
        id: string;
        conversation_id: string;
        conversation_title: string;
        author_id: string;
        reply_to: string | null;
        blocks_json: string;
        version: number;
        created_at: number;
      }>(
        `SELECT m.id, m.conversation_id, c.title AS conversation_title, m.author_id, m.reply_to, m.blocks_json, m.version, m.created_at
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE c.owner_id = ?
           AND c.archived = 0
           AND COALESCE(c.hidden, 0) = 0
           AND c.origin IS NULL
           AND m.author_type = 'bot'
           AND m.status NOT IN ('deleted', 'error')
           AND m.forwarded_json IS NULL
           AND m.history_json IS NULL
           AND (instr(m.blocks_json, 'cctb_lark') > 0 OR instr(m.blocks_json, 'tarocub_questions') > 0 OR instr(m.blocks_json, 'appApproval') > 0)
           AND NOT EXISTS (SELECT 1 FROM message_deletions d WHERE d.user_id = ? AND d.message_id = m.id)
         ORDER BY m.created_at ASC, m.rowid ASC`,
        [ownerId, ownerId],
      );

      for (const row of cardRows) {
        let blocks: Block[];
        try {
          blocks = JSON.parse(row.blocks_json) as Block[];
        } catch {
          continue;
        }
        const parsed = inspectCardBlocks(blocks);
        if (!parsed) continue;
        if (hasLegacyWorkflowMetadata(blocks)) continue;
        const hasLiveDecisionAction = hasPendingCardAction(blocks);
        const hasLiveRetryAction = Boolean(parsed.retryActionId);
        let state: InboxItemState | undefined;
        if (parsed.appApproval?.state === "engine_abandoned" || (!hasLiveDecisionAction && hasLiveRetryAction)) {
          state = "engine_abandoned";
        } else if (hasLiveDecisionAction) {
          state = "pending";
        } else if (parsed.appApproval?.state === "answered" || parsed.appApproval?.state === "cancelled") {
          state = parsed.appApproval.state;
        }
        if (!state) continue;
        if (!options.includeSettledDecisions && (state === "answered" || state === "cancelled")) {
          continue;
        }

        const requestId = parsed.requestId ?? row.id;
        const durableDecisionAll = await readDurableCardDecisionInTransaction(this.store.db, row.conversation_id, requestId);
        const durableDecision = durableDecisionAll?.task ? durableDecisionAll : undefined;

        if (durableDecision?.state === "human_decided") {
          if (!options.includeSettledDecisions) continue;
          state = "answered";
        }

        // Hide cards that the source-v1 task auto-reviewer is handling or has auto-settled.
        let kind: InboxItemKind = parsed.kind === "question" ? "question" : "approval";
        let risk: InboxRisk | undefined;
        if (state === "pending" && kind === "approval" && durableDecision
          && ["pending_review", "allow_queued", "reconciling", "allow_delivered", "deny"].includes(durableDecision.state)) {
          continue;
        }
        if (durableDecision?.state === "escalate") {
          if (kind === "approval") kind = "review_escalation";
          risk = {
            level: durableDecision.riskLevel ?? "high",
            rationale: cleanDetail(durableDecision.reason ?? "转交人工审批", 300),
          };
        }

        const { title, detail, detailDigest } = summarizeCardTitleAndDetail(blocks, parsed);
        const botName = botNames.get(row.author_id);
        const projectForChat = (durableDecision && projects.find((p) => p.id === durableDecision.projectId))
          ?? projectByConversation.get(row.conversation_id);
        const source: ProjectionSource = {
          conversationId: row.conversation_id,
          ...(row.conversation_title ? { conversationTitle: row.conversation_title } : {}),
          ...(projectForChat ? { projectId: projectForChat.id, projectName: projectForChat.name } : {}),
          botId: row.author_id,
          ...(botName ? { botName } : {}),
        };

        const interactionEndpoint = `/api/conversations/${row.conversation_id}/interactions`;
        const actions: InboxAction[] = [];
        if (state === "pending") {
          if ((kind === "approval" || kind === "review_escalation") && parsed.allowOnceActionId) {
            actions.push({
              id: "approve",
              label: "允许",
              kind: "approve",
              endpoint: interactionEndpoint,
              body: {
                conversationId: row.conversation_id,
                messageId: row.id,
                messageVersion: row.version,
                actionId: parsed.allowOnceActionId,
                values: {},
              },
            });
          }
          if (parsed.denyActionId) {
            actions.push({
              id: "deny",
              label: "拒绝",
              kind: "deny",
              endpoint: interactionEndpoint,
              body: {
                conversationId: row.conversation_id,
                messageId: row.id,
                messageVersion: row.version,
                actionId: parsed.denyActionId,
                values: {},
              },
            });
          }
          if (kind === "question" && parsed.askSubmitActionId && parsed.inlineQuestion) {
            actions.push({
              id: "answer",
              label: "回答",
              kind: "answer",
              endpoint: interactionEndpoint,
              body: {
                conversationId: row.conversation_id,
                messageId: row.id,
                messageVersion: row.version,
                actionId: parsed.askSubmitActionId,
                values: {},
              },
            });
          }
        } else if (state === "engine_abandoned") {
          if (parsed.retryActionId && await this.store.abandonedApprovalRetrySource(ownerId, row.conversation_id, row.reply_to ?? undefined)) {
            actions.push({
              id: "retry",
              label: "重新发起",
              kind: "retry",
              endpoint: interactionEndpoint,
              body: {
                conversationId: row.conversation_id,
                messageId: row.id,
                messageVersion: row.version,
                actionId: parsed.retryActionId,
                values: {},
              },
            });
          }
        }
        actions.push({
          id: "open",
          label: "打开对话",
          kind: "open",
          endpoint: `/api/conversations/${row.conversation_id}`,
          body: {
            conversationId: row.conversation_id,
            messageId: row.id,
          },
        });

        const createdAt = parsed.appApproval?.createdAt ?? row.created_at;
        const answeredBy =
          parsed.appApproval?.answeredBy
          ?? (state === "answered" ? "owner" : undefined);
        const answeredAt =
          parsed.appApproval?.answeredAt
          ?? (durableDecision?.state === "human_decided" ? durableDecision.updatedAt : undefined);

        allDecisions.push({
          id: `card:${row.conversation_id}:${requestId}`,
          kind,
          state,
          title,
          detail,
          detailDigest: durableDecision?.evidenceDigest ?? detailDigest,
          ...(risk ? { risk } : {}),
          source,
          createdAt,
          ...(answeredBy ? { answeredBy } : {}),
          ...(answeredAt !== undefined ? { answeredAt } : {}),
          ...(state === "pending" || state === "engine_abandoned" ? { actions } : {}),
        });
      }

      // Query unread Bot terminal messages in visible owner chats (for unread failed turns & unread completed results).
      const unreadRows = await this.store.db.all<{
        id: string;
        conversation_id: string;
        conversation_title: string;
        author_id: string;
        blocks_json: string;
        status: string;
        created_at: number;
      }>(
        `SELECT m.id, m.conversation_id, c.title AS conversation_title, m.author_id, m.blocks_json, m.status, m.created_at
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN message_activity ma ON ma.conversation_id = m.conversation_id AND ma.message_id = m.id
         LEFT JOIN reads r ON r.user_id = ? AND r.conversation_id = m.conversation_id
         WHERE c.owner_id = ?
           AND c.archived = 0
           AND COALESCE(c.hidden, 0) = 0
           AND c.origin IS NULL
           AND m.author_type = 'bot'
           AND m.status IN ('complete', 'error')
           AND m.forwarded_json IS NULL
           AND m.history_json IS NULL
           AND COALESCE(ma.unread_seq, 0) > COALESCE(r.seq, 0)
           AND NOT EXISTS (SELECT 1 FROM message_deletions d WHERE d.user_id = ? AND d.message_id = m.id)
         ORDER BY m.created_at DESC, m.rowid DESC
         LIMIT 200`,
        [ownerId, ownerId, ownerId],
      );

      const unreadResults: ProjectionItem[] = [];

      for (const row of unreadRows) {
        let blocks: Block[];
        try {
          blocks = JSON.parse(row.blocks_json) as Block[];
        } catch {
          continue;
        }
        if (isSilentBotMessage({ blocks }) || hasFoldedScopedRun(blocks)) continue;
        // Skip cards that are already represented as pending/abandoned decisions in Section 1.
        if (inspectCardBlocks(blocks)) continue;
        // Old workflow notifications keep their stored records but never surface in "needs you".
        if (hasLegacyWorkflowMetadata(blocks)) continue;

        const project = projectByConversation.get(row.conversation_id);
        const botName = botNames.get(row.author_id);
        const isFailure = row.status === "error" || failedBotReply(blocks);
        const excerpt = cleanDetail(blocksText(blocks), 360) || (isFailure ? "执行失败" : "收到新回复");
        const source: ProjectionSource = {
          conversationId: row.conversation_id,
          ...(row.conversation_title ? { conversationTitle: row.conversation_title } : {}),
          ...(project ? { projectId: project.id, projectName: project.name } : {}),
          botId: row.author_id,
          ...(botName ? { botName } : {}),
        };
        const openAction: InboxAction = {
          id: "open",
          label: "打开对话",
          kind: "open",
          endpoint: `/api/conversations/${row.conversation_id}`,
          body: {
            conversationId: row.conversation_id,
            messageId: row.id,
          },
        };

        if (isFailure) {
          failedRuns.push({
            id: `failed:msg:${row.id}`,
            kind: "failed_run",
            state: "pending",
            title: cleanSingleLine(`${botName ?? "Bot"} 执行失败`, 140),
            detail: excerpt,
            source,
            createdAt: row.created_at,
            actions: [openAction],
          });
        } else {
          unreadResults.push({
            id: `result:msg:${row.id}`,
            kind: "result",
            state: "pending",
            title: cleanSingleLine(`${row.conversation_title || botName || "新结果"}`, 140),
            detail: excerpt,
            source,
            createdAt: row.created_at,
            actions: [openAction],
          });
        }
      }

      // Deterministic ordering:
      // 1. Decisions: oldest first (createdAt ASC, id ASC)
      allDecisions.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const pendingDecisions = allDecisions.filter(
        (item) => item.state === "pending" || item.state === "engine_abandoned",
      );
      // 2. Failed runs: recent first (createdAt DESC, id ASC)
      failedRuns.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
      // 3. Unread completed results: recent first (createdAt DESC, id ASC)
      unreadResults.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));

      return {
        allDecisions,
        pendingDecisions,
        failedRuns,
        unreadResults,
      };
    });
  }
}
