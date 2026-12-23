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
import { effectiveProjectGateMode, readWorkflowRef, type Project } from "../client-protocol/projects.js";
import { redactSecrets } from "../runtime/secret-redaction.js";
import { failedBotReply } from "./bot-messages.js";
import { buildNodeExecutionEnvelope, type NodeRun } from "./project-graph.js";
import {
  hasSecretLikeContent,
  readDurableCardDecisionInTransaction,
  resolveWorkerSnapshot,
  type ReviewTask,
} from "./project-review.js";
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
  runName?: string;
  nodeTitle?: string;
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

type StoredWorkflowRun = {
  id: string;
  ownerId?: string;
  text: string;
  state: string;
  step: number;
  queued?: boolean;
  revision: number;
  createdAt?: number;
  finishedAt?: number;
  issue?: string;
  supersededBy?: string;
  archived?: boolean;
  approvalBots?: string[];
  config: {
    name: string;
    sourceBotId: string;
    steps: Array<{ targetHostId: string; targetBotId: string; instruction: string }>;
  };
  graph?: {
    nodes: Array<{
      id: string;
      title: string;
      x: number;
      y: number;
      botId?: string;
      gate?: boolean;
      humanGate?: boolean;
      acceptance?: string;
      context?: "auto" | "continue" | "fresh";
      outcomes?: Array<{ id: string; name: string; when: string }>;
    }>;
    edges: Array<{
      id: string;
      fromNodeId: string;
      toNodeId: string;
      relation: "handoff" | "broadcast" | "merge" | "review_loop";
      branch?: "IF" | "ELSE";
      outcome?: string;
      note?: string;
      payload?: "full" | "summary" | "none";
      maxRounds: number;
      curveStyle: "auto" | "straight" | "bezier" | "step";
    }>;
    layoutPreset: "free" | "horizontal" | "vertical" | "ring" | "tidy";
  };
  progress?: NodeRun[];
  sequential?: NodeRun[];
  reviewer?: {
    id: string;
    mode?: "suggest" | "auto";
    gateMode?: "manual" | "suggest" | "auto";
    policyGeneration?: number;
  };
};

type WorkflowCardContext = {
  project: Project;
  run: StoredWorkflowRun;
  nodeIndex: number;
  nodeId?: string;
  nodeTitle: string;
  node: NodeRun;
  botId: string;
  botName?: string;
};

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

function describeWorkflowFailure(run: StoredWorkflowRun): string {
  const nodes = run.progress ?? run.sequential ?? [];
  const failedNodes = nodes
    .map((node, index) => ({ node, title: run.graph?.nodes[index]?.title ?? `步骤 ${index + 1}` }))
    .filter(({ node }) => node.state === "failed" || node.state === "paused");
  if (failedNodes.length > 0) {
    const summary = failedNodes
      .slice(0, 3)
      .map(({ node, title }) => `${title}${node.issue ? `（${node.issue}）` : ""}`)
      .join("、");
    return cleanDetail(`失败节点：${summary}`, 400);
  }
  if (run.issue) return cleanDetail(`原因：${run.issue}`, 400);
  return "工作流执行失败";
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
      const projectByBot = new Map<string, Project>();
      const projectByConversation = new Map<string, Project>();
      for (const project of projects) {
        projectByBot.set(project.botId, project);
        projectByConversation.set(project.conversationId, project);
      }

      const workflowRows = await this.store.db.all<{ key: string; value: string }>(
        "SELECT key, value FROM meta WHERE key GLOB 'agent-workflow:conversation:*' ORDER BY rowid ASC",
      );

      const allDecisions: ProjectionItem[] = [];
      const failedRuns: ProjectionItem[] = [];
      const nonTerminalRunIds = new Set<string>();
      const workflowCardMap = new Map<string, WorkflowCardContext>();

      for (const row of workflowRows) {
        let parsedState: { run?: StoredWorkflowRun };
        try {
          parsedState = JSON.parse(row.value) as { run?: StoredWorkflowRun };
        } catch {
          continue;
        }
        const run = parsedState.run;
        if (!run || run.ownerId !== ownerId || run.supersededBy || run.archived) continue;
        if (run.state !== "completed" && run.state !== "failed") {
          nonTerminalRunIds.add(run.id);
        }
        const conversationId = row.key.slice("agent-workflow:conversation:".length).split(":", 1)[0] ?? "";
        const project = projectByConversation.get(conversationId) ?? projectByBot.get(run.config.sourceBotId);
        if (run.createdAt !== undefined && !project) continue;

        const nodes = run.progress ?? run.sequential ?? [];
        for (const [index, node] of nodes.entries()) {
          const graphNode = run.graph?.nodes[index];
          const rawNodeTitle = graphNode?.title ?? (run.config.steps[index]?.instruction.trim().split(/\r?\n/, 1)[0]?.slice(0, 60) || `步骤 ${index + 1}`);
          const safeNodeTitle = hasSecretLikeContent(rawNodeTitle) ? `步骤 ${index + 1}` : rawNodeTitle;
          const workerBotId = run.config.steps[index]?.targetBotId ?? "";
          const workerBotName =
            project?.workers?.find((w) => w.id === workerBotId)?.name
            ?? botNames.get(workerBotId);

          if (node.conversationId && node.attention?.messageId && project) {
            workflowCardMap.set(`${node.conversationId}\0${node.attention.messageId}`, {
              project,
              run,
              nodeIndex: index,
              nodeId: graphNode?.id,
              nodeTitle: safeNodeTitle,
              node,
              botId: workerBotId,
              botName: workerBotName,
            });
          }

          // Settled human gate decision record (for durable decision history queries).
          if (options.includeSettledDecisions && project && graphNode && node.decidedBy?.kind === "human") {
            allDecisions.push({
              id: `gate:${project.id}:${run.id}:${graphNode.id}:${node.round}`,
              kind: node.gateReview?.state === "escalate" ? "review_escalation" : "gate",
              state: "answered",
              title: cleanSingleLine(`派发前审批：${safeNodeTitle}`, 140),
              detail: cleanDetail(run.config.steps[index]?.instruction || run.text, 600),
              detailDigest: node.decidedBy.envelopeDigest,
              source: {
                conversationId: project.conversationId,
                projectId: project.id,
                projectName: project.name,
                runId: run.id,
                runName: run.config.name,
                nodeId: graphNode.id,
                nodeTitle: safeNodeTitle,
                ...(workerBotId ? { botId: workerBotId } : {}),
                ...(workerBotName ? { botName: workerBotName } : {}),
              },
              createdAt: run.createdAt ?? node.decidedBy.at,
              answeredBy: node.decidedBy.deviceId ?? "owner",
              answeredAt: node.decidedBy.at,
            });
          }

          // Pending human workflow gate / escalated gate review.
          const runAcceptsGate =
            ["ready", "queued"].includes(run.state)
            || (run.state === "paused" && (!run.issue || run.issue === "approval_required" || run.issue === "approval_rejected"));
          if (
            project
            && run.graph
            && run.progress
            && graphNode
            && workerBotId
            && runAcceptsGate
            && node.state === "approval"
            && !node.approved
          ) {
            const currentGateMode = effectiveProjectGateMode(project);
            const gateMsgId = `gate_${sha256(JSON.stringify([run.id, graphNode.id, node.round]))}`;
            const rawGateReview =
              node.gateReview
              ?? (node.review && node.review.messageId === gateMsgId && node.review.version === node.round
                ? node.review.result
                : node.lockedEscalation);
            // While the G7 AI reviewer is actively running within its 120s window, do not ask the human yet.
            const agentStillReviewing =
              !graphNode.humanGate
              && currentGateMode === "auto"
              && run.reviewer?.gateMode === "auto"
              && Boolean(project.approvalBotId)
              && (!rawGateReview || (rawGateReview.state === "pending" && !rawGateReview.retired))
              && !node.lockedEscalation;
            if (agentStillReviewing) continue;

            const { envelope } = buildNodeExecutionEnvelope(
              {
                id: run.id,
                ownerId,
                text: run.text,
                config: run.config,
                graph: run.graph,
                progress: run.progress,
                approvalBots: run.approvalBots,
                issue: run.issue,
              },
              index,
            );
            const workerSnapshot = await resolveWorkerSnapshot(this.store, ownerId, workerBotId, this.stateDir);
            const reviewedDigest = sha256(JSON.stringify([envelope.envelopeDigest, workerSnapshot?.digest]));
            const isEscalated = Boolean(rawGateReview && !rawGateReview.retired && rawGateReview.state === "escalate");
            const kind: InboxItemKind = isEscalated ? "review_escalation" : "gate";
            const risk: InboxRisk | undefined =
              rawGateReview && !rawGateReview.retired && (isEscalated || rawGateReview.reason)
                ? {
                  level: rawGateReview.riskLevel ?? (isEscalated ? "high" : "unknown"),
                  rationale: cleanDetail(rawGateReview.reason ?? "转交人工审批", 300),
                }
                : undefined;
            const endpoint = `/api/projects/${project.id}/workflows`;
            const createdAt = (node.review as ReviewTask | undefined)?.started ?? run.createdAt ?? 0;
            const safeRunName = hasSecretLikeContent(run.config.name) ? "工作流" : run.config.name;
            allDecisions.push({
              id: `gate:${project.id}:${run.id}:${graphNode.id}:${node.round}`,
              kind,
              state: "pending",
              title: cleanSingleLine(
                isEscalated ? `升级审批：${safeNodeTitle}` : `派发前审批：${safeNodeTitle}`,
                140,
              ),
              detail: cleanDetail(envelope.instruction || envelope.goal || run.text, 600),
              detailDigest: reviewedDigest,
              ...(risk ? { risk } : {}),
              source: {
                conversationId: project.conversationId,
                projectId: project.id,
                projectName: project.name,
                runId: run.id,
                runName: safeRunName,
                nodeId: graphNode.id,
                nodeTitle: safeNodeTitle,
                botId: workerBotId,
                ...(workerBotName ? { botName: workerBotName } : {}),
              },
              createdAt,
              actions: [
                {
                  id: "approve",
                  label: "允许",
                  kind: "approve",
                  endpoint,
                  body: {
                    action: "decide",
                    runId: run.id,
                    nodeId: graphNode.id,
                    round: node.round,
                    approve: true,
                    envelopeDigest: reviewedDigest,
                  },
                },
                {
                  id: "deny",
                  label: "拒绝",
                  kind: "deny",
                  endpoint,
                  body: {
                    action: "decide",
                    runId: run.id,
                    nodeId: graphNode.id,
                    round: node.round,
                    approve: false,
                    envelopeDigest: reviewedDigest,
                  },
                },
                {
                  id: "open",
                  label: "打开工作流",
                  kind: "open",
                  endpoint,
                  body: {
                    projectId: project.id,
                    runId: run.id,
                    nodeId: graphNode.id,
                    conversationId: project.conversationId,
                  },
                },
              ],
            });
          }
        }

        if (run.state === "failed" && run.issue !== "stopped") {
          const safeRunName = hasSecretLikeContent(run.config.name) ? "工作流" : run.config.name;
          const targetChatId = project?.conversationId ?? conversationId;
          const openEndpoint = project ? `/api/projects/${project.id}/workflows` : `/api/conversations/${targetChatId}`;
          failedRuns.push({
            id: `failed:run:${run.id}`,
            kind: "failed_run",
            state: "pending",
            title: cleanSingleLine(`工作流失败：${safeRunName}`, 140),
            detail: describeWorkflowFailure(run),
            source: {
              ...(targetChatId ? { conversationId: targetChatId } : {}),
              ...(project ? { projectId: project.id, projectName: project.name } : {}),
              runId: run.id,
              runName: safeRunName,
              botId: run.config.sourceBotId,
              ...(botNames.get(run.config.sourceBotId) ? { botName: botNames.get(run.config.sourceBotId) } : {}),
            },
            createdAt: run.finishedAt ?? run.createdAt ?? 0,
            actions: [
              {
                id: "open",
                label: project ? "打开工作流" : "打开对话",
                kind: "open",
                endpoint: openEndpoint,
                body: {
                  ...(targetChatId ? { conversationId: targetChatId } : {}),
                  ...(project ? { projectId: project.id } : {}),
                  runId: run.id,
                },
              },
            ],
          });
        }
      }

      // Query candidate approval, question, and abandoned cards in owner conversations.
      const cardRows = await this.store.db.all<{
        id: string;
        conversation_id: string;
        conversation_title: string;
        conversation_origin: string | null;
        author_id: string;
        reply_to: string | null;
        blocks_json: string;
        version: number;
        created_at: number;
      }>(
        `SELECT m.id, m.conversation_id, c.title AS conversation_title, c.origin AS conversation_origin,
                m.author_id, m.reply_to, m.blocks_json, m.version, m.created_at
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE c.owner_id = ?
           AND c.archived = 0
           AND COALESCE(c.hidden, 0) = 0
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
        const wfCtx = workflowCardMap.get(`${row.conversation_id}\0${row.id}`);
        const durableDecision = await readDurableCardDecisionInTransaction(this.store.db, row.conversation_id, requestId);

        if (durableDecision?.state === "human_decided") {
          if (!options.includeSettledDecisions) continue;
          state = "answered";
        }

        // Never offer an answer button in the inbox for a card an active G7 auto-reviewer
        // is handling itself (or already auto-settled). Only surface once G7 escalates.
        let kind: InboxItemKind = parsed.kind === "question" ? "question" : "approval";
        let risk: InboxRisk | undefined;

        if (state === "pending" && kind === "approval" && wfCtx?.project.approvalBotId && wfCtx.project.approvalMode === "auto") {
          if (
            durableDecision
            && ["pending_review", "allow_queued", "reconciling", "allow_delivered", "deny"].includes(durableDecision.state)
          ) {
            continue;
          }
          const nodeReviewState = wfCtx.node.review?.result.state;
          const runActive = ["ready", "queued"].includes(wfCtx.run.state);
          if (!durableDecision && runActive && nodeReviewState !== "escalate") {
            continue;
          }
        }

        const escalatedReason =
          durableDecision?.state === "escalate"
            ? durableDecision.reason
            : wfCtx?.node.review?.result.state === "escalate" && !wfCtx.node.review.result.retired
              ? wfCtx.node.review.result.reason
              : undefined;
        const escalatedRiskLevel =
          durableDecision?.state === "escalate"
            ? durableDecision.riskLevel
            : wfCtx?.node.review?.result.state === "escalate"
              ? wfCtx.node.review.result.riskLevel
              : undefined;
        if (durableDecision?.state === "escalate" || (wfCtx?.node.review?.result.state === "escalate" && !wfCtx.node.review.result.retired)) {
          if (kind === "approval") kind = "review_escalation";
          risk = {
            level: escalatedRiskLevel ?? "high",
            rationale: cleanDetail(escalatedReason ?? "转交人工审批", 300),
          };
        } else if (wfCtx?.node.review && !wfCtx.node.review.result.retired && wfCtx.node.review.result.reason) {
          risk = {
            level: wfCtx.node.review.result.riskLevel ?? "unknown",
            rationale: cleanDetail(wfCtx.node.review.result.reason, 300),
          };
        }

        // If this card came from a project-node conversation whose workflow run has already
        // finished/stopped/superseded and is no longer live in workflowCardMap, skip stale worker cards.
        if (row.conversation_origin === "project-node" && !wfCtx && state === "pending" && !durableDecision) {
          continue;
        }

        const { title, detail, detailDigest } = summarizeCardTitleAndDetail(blocks, parsed);
        const botName = wfCtx?.botName ?? botNames.get(row.author_id);
        const projectForChat = wfCtx?.project ?? projectByConversation.get(row.conversation_id);
        const source: ProjectionSource = {
          conversationId: row.conversation_id,
          ...(row.conversation_title ? { conversationTitle: row.conversation_title } : {}),
          ...(projectForChat ? { projectId: projectForChat.id, projectName: projectForChat.name } : {}),
          ...(wfCtx ? {
            runId: wfCtx.run.id,
            runName: hasSecretLikeContent(wfCtx.run.config.name) ? "工作流" : wfCtx.run.config.name,
            ...(wfCtx.nodeId ? { nodeId: wfCtx.nodeId } : {}),
            nodeTitle: wfCtx.nodeTitle,
          } : {}),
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
          if (parsed.retryActionId && !wfCtx && await this.store.abandonedApprovalRetrySource(ownerId, row.conversation_id, row.reply_to ?? undefined)) {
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
          label: wfCtx ? "打开工作流" : "打开对话",
          kind: "open",
          endpoint: wfCtx ? `/api/projects/${wfCtx.project.id}/workflows` : `/api/conversations/${row.conversation_id}`,
          body: {
            conversationId: row.conversation_id,
            messageId: row.id,
            ...(wfCtx ? { projectId: wfCtx.project.id, runId: wfCtx.run.id, ...(wfCtx.nodeId ? { nodeId: wfCtx.nodeId } : {}) } : {}),
          },
        });

        const createdAt = parsed.appApproval?.createdAt ?? row.created_at;
        const humanCardDecision = wfCtx?.node.cardDecisions?.find(
          (d) => d.requestId === requestId && d.actor === "human",
        );
        const answeredBy =
          parsed.appApproval?.answeredBy
          ?? humanCardDecision?.deviceId
          ?? (state === "answered" ? "owner" : undefined);
        const answeredAt =
          parsed.appApproval?.answeredAt
          ?? humanCardDecision?.at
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
      const representedRunIds = new Set<string>([
        ...nonTerminalRunIds,
        ...failedRuns.flatMap((item) => (item.source.runId ? [item.source.runId] : [])),
        ...allDecisions
          .filter((item) => item.state === "pending" || item.state === "engine_abandoned")
          .flatMap((item) => (item.source.runId ? [item.source.runId] : [])),
      ]);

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

        // Skip workflow gate/progress notifications whose workflow runs are still active/paused/failed.
        const attachedWorkflowRuns = blocks.flatMap((b) =>
          b.type === "text" && Array.isArray((b as { workflowRuns?: unknown }).workflowRuns)
            ? ((b as { workflowRuns: Array<{ id?: string; gate?: unknown }> }).workflowRuns)
            : [],
        );
        if (
          attachedWorkflowRuns.length > 0
          && attachedWorkflowRuns.every((entry) => Boolean(entry.gate) || (typeof entry.id === "string" && representedRunIds.has(entry.id)))
        ) {
          continue;
        }

        const wfRef = blocks.map((b) => readWorkflowRef(b as { extra?: Record<string, unknown> })).find(Boolean);
        if (wfRef?.state && wfRef.state !== "completed" && wfRef.state !== "failed") {
          continue;
        }
        if (wfRef?.runId && representedRunIds.has(wfRef.runId)) {
          continue;
        }
        if (wfRef?.runId) representedRunIds.add(wfRef.runId);

        const project = (wfRef?.projectId ? projects.find((p) => p.id === wfRef.projectId) : undefined)
          ?? projectByConversation.get(row.conversation_id);
        const botName = botNames.get(row.author_id);
        const isFailure = row.status === "error" || failedBotReply(blocks) || wfRef?.state === "failed";
        const excerpt = cleanDetail(blocksText(blocks), 360) || (isFailure ? "执行失败" : "收到新回复");
        const source: ProjectionSource = {
          conversationId: row.conversation_id,
          ...(row.conversation_title ? { conversationTitle: row.conversation_title } : {}),
          ...(project ? { projectId: project.id, projectName: project.name } : {}),
          ...(wfRef?.runId ? { runId: wfRef.runId, ...(wfRef.name ? { runName: wfRef.name } : {}) } : {}),
          botId: row.author_id,
          ...(botName ? { botName } : {}),
        };
        const openAction: InboxAction = {
          id: "open",
          label: wfRef?.runId && project ? "打开工作流" : "打开对话",
          kind: "open",
          endpoint: wfRef?.runId && project ? `/api/projects/${project.id}/workflows` : `/api/conversations/${row.conversation_id}`,
          body: {
            conversationId: row.conversation_id,
            messageId: row.id,
            ...(project ? { projectId: project.id } : {}),
            ...(wfRef?.runId ? { runId: wfRef.runId } : {}),
          },
        };

        if (isFailure) {
          failedRuns.push({
            id: `failed:msg:${row.id}`,
            kind: "failed_run",
            state: "pending",
            title: cleanSingleLine(
              wfRef?.name ? `工作流失败：${wfRef.name}` : `${botName ?? "Bot"} 执行失败`,
              140,
            ),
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
            title: cleanSingleLine(
              wfRef?.name ? `工作流已完成：${wfRef.name}` : `${row.conversation_title || botName || "新结果"}`,
              140,
            ),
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
