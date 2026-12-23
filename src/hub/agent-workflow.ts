import { enforcePlanGates } from "./plan-risk.js";
import { horizontalGraph, repairGraphLayout } from "../client-protocol/project-layout.js";
import { blocksText, type HubEvent } from "../client-protocol/index.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  agentHandoffSendSchema,
  type AgentWorkflowCommand,
  type AgentWorkflowDirectory,
  type AgentWorkflowState,
} from "../client-protocol/agent-handoff.js";
import { messageHostId, type BotMessages } from "./bot-messages.js";
import {
  effectiveProjectGateMode,
  projectNodeRunning,
  projectSchema,
  projectWorkerLabel,
  PROJECT_DUPLICATE_ERROR,
  PROJECT_DUPLICATE_MESSAGE,
  PROJECT_HUMAN_DECISION_ERROR,
  PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES,
  PROJECT_OBSERVE_MIN_INTERVAL_MINUTES,
  type Project,
  type ProjectCardDecisionRecord,
  type ProjectFlow,
  type ProjectFlowCommand,
  type ProjectGraph,
  type ProjectRunPlan,
  type WorkflowAttention,
  type WorkflowRef,
} from "../client-protocol/projects.js";
import {
  advanceProjectGraph as advanceGraph,
  buildNodeExecutionEnvelope,
  graphOutput,
  inactiveBranch,
  isBranchRejection,
  nodeRequest,
  nodeTitle,
  persistProjectArtifacts,
  resumeGraph,
  sequentialProjectGraph,
  type NodeRun,
} from "./project-graph.js";
import { nodeRevisionReport, revisionPlan } from "../client-protocol/project-revision.js";
import { workspaceSnapshot } from "./project-changes.js";
import type { HubDatabase } from "./database.js";
import { resolveInteractiveDecisionDeviceInTransaction } from "./local-controller.js";
import { HubError, type HubStore } from "./store.js";
import { projectHasExecutionWorker, projectHasWorker, requireProjectLoan, updateWorkflowFamilyFlagsInTransaction, workflowProjects } from "./projects.js";
import {
  formatAutoApprovalAuditLine,
  gateMessageId,
  hasSecretLikeContent,
  inspectHandoffActivity,
  resolveWorkerSnapshot,
  reviewProjectCard,
  reviewProjectGate,
  upsertCardDecisionRecord,
} from "./project-review.js";
import {
  extractNodeCaveats,
  extractNodeSideEffects,
  formatOwnerActionNotice,
  formatSaCaveatNotice,
  formatSideEffectLine,
  shouldAppendOwnerActionNotice,
  shouldAppendSaCaveatNotice,
  stripWorkflowRunIds,
} from "./sa-report-audit.js";

// X3's report tests import these from agent-workflow; keep one shared implementation.
export { extractNodeCaveats, formatSaCaveatNotice, shouldAppendSaCaveatNotice };
export { saReportClaimsSuccess } from "./sa-report-audit.js";

export type ProjectDecisionActor = {
  deviceId?: string;
  botProvenance?: boolean;
  consumePresenceToken?: (actionDigest: string) => Promise<void>;
};

export function computeGateDecisionActionDigest(input: {
  projectId: string;
  runId: string;
  nodeId: string;
  round: number;
  approve: boolean;
  envelopeDigest?: string;
}): string {
  return createHash("sha256")
    .update(
      `project-gate-decide:v1:${input.projectId}:${input.runId}:${input.nodeId}:${input.round}:${input.approve ? "1" : "0"}:${input.envelopeDigest ?? ""}`,
    )
    .digest("hex");
}

export async function assertHumanProjectDecisionDeviceInTransaction(
  db: HubDatabase,
  userId: string,
  deviceId: string | undefined,
  botProvenance = false,
): Promise<string> {
  if (botProvenance || !deviceId || deviceId.startsWith("cli_")) {
    throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
  }
  const resolved = await resolveInteractiveDecisionDeviceInTransaction(db, deviceId, userId);
  if (!resolved || resolved.role !== "owner") {
    throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
  }
  return resolved.deviceId;
}

type Guard = () => Promise<void>;
type Run = Omit<NonNullable<AgentWorkflowState["run"]>, "state"> & {
  state: ProjectFlow["state"];
  revision: number;
  queued: boolean;
  ownerId: string;
  queuedAt?: number;
  createdAt?: number;
  graph?: ProjectGraph;
  progress?: NodeRun[];
  approvalBots?: string[];
  finishedAt?: number;
  artifacts?: ProjectFlow["artifacts"];
  loans?: ProjectFlow["loans"];
  sequential?: NodeRun[];
  sequentialOrigin?: boolean;
  startReported?: boolean;
  reviewer?: {
    id: string;
    mode: Project["approvalMode"];
    gateMode?: "manual" | "suggest" | "auto";
    policyGeneration?: number;
  };
  parentId?: string;
  nodeRevision?: boolean;
  rootId?: string;
  generation?: number;
  supersededBy?: string;
  archived?: boolean;
  pinned?: boolean;
  fingerprints?: string[];
  sourceDigest?: string;
};
type RecordState = Omit<AgentWorkflowState, "run"> & { run?: Run };

const prefix = "agent-workflow:conversation:";
const reportPrefix = "project-workflow-report:";
const saReportPrefix = "project-sa-report:";
const snapshotPrefix = "project-workflow-files:";
const observePassPrefix = "project-observe-pass:v1:";
const observeChatPrefix = "project-observe-chat:v1:";
const observeHistoryPrefix = "project-observe-suggestions:v1:";
const dispatchIntentKey = (intentId: string) => `project-dispatch-intent:v1:${intentId}`;
/** A busy or unreachable SuperAgent gets this long to answer a final report prompt before the static fallback posts. */
export const PROJECT_SA_REPORT_TIMEOUT_MS = 2 * 60_000;
/** One read-only observe pass gets this long to answer before it is discarded. */
export const PROJECT_OBSERVE_PASS_TIMEOUT_MS = 2 * 60_000;
export const OBSERVE_SUGGESTION_LIMIT = 5;
export const OBSERVE_SUGGESTION_HISTORY_LIMIT = 20;

export type ObserveSuggestion = { title: string; why: string; proposedPlan: string };

/** The compact workflow catalogue keeps the SuperAgent context small: one line per workflow family, never outputs or logs. */
export const PROJECT_WORKFLOW_CATALOG_LIMIT = 30;
export const PROJECT_WORKFLOW_CATALOG_GOAL_CHARS = 80;
export const PROJECT_WORKFLOW_CATALOG_NODE_LIMIT = 6;

/** One reusable workflow family as seen by the SuperAgent catalogue. */
export type ProjectWorkflowCatalogItem = {
  familyId: string;
  name: string;
  goalSummary: string;
  nodes: string[];
  lastRunId: string;
  lastState: ProjectFlow["state"];
  lastRunAt: number;
  runCount: number;
};

type CatalogRun = Pick<Run, "id" | "config" | "text" | "state" | "createdAt" | "finishedAt" | "rootId" | "graph">;

function catalogWorkerName(project: Pick<Project, "name" | "executorId" | "workers">, botId: string) {
  return project.workers?.find(worker => worker.id === botId)?.name
    ?? (botId === project.executorId ? `${project.name} · Bot` : botId);
}

/** Groups reusable terminal workflow runs into families (rootId), newest first, capped and compact. */
export function projectWorkflowCatalog(runs: CatalogRun[], project: Pick<Project, "name" | "executorId" | "workers">) {
  const families = new Map<string, { latest: CatalogRun; lastRunAt: number; runCount: number }>();
  for (const run of runs) {
    if (run.state !== "completed" && run.state !== "failed" && run.state !== "paused") continue;
    const familyId = run.rootId ?? run.id;
    const lastRunAt = run.finishedAt ?? run.createdAt ?? 0;
    const entry = families.get(familyId);
    if (!entry) {
      families.set(familyId, { latest: run, lastRunAt, runCount: 1 });
      continue;
    }
    entry.runCount++;
    if (lastRunAt > entry.lastRunAt) {
      entry.latest = run;
      entry.lastRunAt = lastRunAt;
    }
  }
  const items: ProjectWorkflowCatalogItem[] = [...families.entries()].map(([familyId, { latest, lastRunAt, runCount }]) => {
    const nodes = (latest.graph?.nodes ?? []).map((node, index) => {
      const fallback = latest.config.steps[index]?.instruction.trim().split(/\r?\n/, 1)[0] ?? "";
      const title = (node.title || fallback || `步骤 ${index + 1}`).replace(/[\r\n\u2028\u2029]+/g, " ").trim().slice(0, 40);
      const botId = node.botId ?? latest.config.steps[index]?.targetBotId ?? "";
      const worker = botId ? catalogWorkerName(project, botId) : "未分配";
      return `${title}→${worker}`.slice(0, 80);
    }).slice(0, PROJECT_WORKFLOW_CATALOG_NODE_LIMIT);
    const goal = (latest.text ?? "").replace(/[\r\n\u2028\u2029]+/g, " ").trim();
    return {
      familyId,
      name: latest.config.name,
      goalSummary: goal.length > PROJECT_WORKFLOW_CATALOG_GOAL_CHARS
        ? `${goal.slice(0, PROJECT_WORKFLOW_CATALOG_GOAL_CHARS - 1)}…`
        : goal,
      nodes,
      lastRunId: latest.id,
      lastState: latest.state,
      lastRunAt,
      runCount,
    };
  });
  return items
    .sort((left, right) => right.lastRunAt - left.lastRunAt || left.familyId.localeCompare(right.familyId))
    .slice(0, PROJECT_WORKFLOW_CATALOG_LIMIT);
}

function normalizedTokens(value: string): Set<string> {
  const tokens = value.toLocaleLowerCase().match(/[a-z0-9]+|[\u3400-\u9fff]/g) ?? [];
  return new Set(tokens);
}

function tokenOverlap(left: string, right: string): number {
  const a = normalizedTokens(left), b = normalizedTokens(right);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const token of a) if (b.has(token)) common++;
  return common / new Set([...a, ...b]).size;
}

function nodeTitles(run: Pick<CatalogRun, "graph">): string[] {
  return (run.graph?.nodes ?? []).map(node => node.title.trim().toLocaleLowerCase()).filter(Boolean).sort();
}

function sameNodeTitles(left: Pick<CatalogRun, "graph">, right: Pick<ProjectRunPlan, "nodes">): boolean {
  const a = nodeTitles(left), b = right.nodes.map(node => node.title.trim().toLocaleLowerCase()).filter(Boolean).sort();
  return a.length > 0 && a.length === b.length && a.every((title, index) => title === b[index]);
}

export type SimilarProjectWorkflow = {
  similarFamily: { familyId: string; name: string; lastRunId: string };
  run: Run;
};

/** Finds a reusable completed family without blocking a new plan when none matches. */
export function findSimilarProjectWorkflow(plan: ProjectRunPlan, runs: Run[]): SimilarProjectWorkflow | undefined {
  const families = new Map<string, { latest: Run; lastRunAt: number }>();
  for (const run of runs) {
    if (!run.config || run.state === "draft") continue;
    const familyId = run.rootId ?? run.id;
    const lastRunAt = run.finishedAt ?? run.createdAt ?? 0;
    const entry = families.get(familyId);
    if (!entry) {
      families.set(familyId, { latest: run, lastRunAt });
      continue;
    }
    if (lastRunAt >= entry.lastRunAt) {
      entry.latest = run;
      entry.lastRunAt = lastRunAt;
    }
  }
  const candidates = [...families.entries()]
    .filter(([, entry]) => entry.latest.state === "completed" && Boolean(entry.latest.graph) && Boolean(entry.latest.progress?.length))
    .map(([familyId, entry]) => ({ familyId, ...entry }));
  let best: (typeof candidates)[number] | undefined;
  let bestScore = 0;
  for (const candidate of candidates) {
    const nameScore = tokenOverlap(plan.name, candidate.latest.config.name);
    const goalScore = tokenOverlap(plan.goal, candidate.latest.text ?? "");
    const titleMatch = sameNodeTitles(candidate.latest, plan);
    const score = titleMatch ? 1 : Math.max(nameScore, goalScore);
    if (score < 0.6 || score < bestScore || score === bestScore && candidate.lastRunAt <= (best?.lastRunAt ?? -1)) continue;
    best = candidate;
    bestScore = score;
  }
  if (!best) return undefined;
  return {
    similarFamily: { familyId: best.familyId, name: best.latest.config.name, lastRunId: best.latest.id },
    run: best.latest,
  };
}

type Report = {
  due: number;
  conversationId: string;
  source: string;
  owner: string;
  entries: string[];
  completed?: number;
  runs?: { id: string; revision: number; gate?: { nodeId: string; round: number } }[];
  workflowRef?: WorkflowRef;
  standalone?: boolean;
  silent?: boolean;
};

/** One hidden SuperAgent turn for a finished workflow run and the static report held as its fallback. */
type SaReport = {
  conversationId: string;
  source: string;
  owner: string;
  promptMessageId: string;
  createdAt: number;
  text: string;
  runs?: { id: string; revision: number }[];
  workflowRef?: WorkflowRef;
  caveats?: string[];
  ownerActions?: string[];
};

type RunAudit = {
  caveats: string[];
  sideEffects: string[];
  ownerActions: string[];
};

type ObservePass = {
  owner: string;
  projectId: string;
  projectConversationId: string;
  sourceBotId: string;
  observerBotId: string;
  requestId: string;
  startedAt: number;
  targetConversationId?: string;
  targetMessageId?: string;
};

type ObserveChatAnchor = { requestId: string; botId: string };
type ObserveSuggestionHistoryEntry = { hash: string; title: string; at: number };

const isActive = (run: Run | undefined) => run?.state === "ready" || run?.state === "queued";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const reviewedGateDigest = (envelope: string | undefined, worker: string | undefined) => digest(JSON.stringify([envelope, worker]));

function protectedWorkKey(run: Pick<Run, "graph" | "config">, index: number): string {
  const step = run.config.steps[index]!;
  const node = run.graph?.nodes[index];
  return digest(JSON.stringify([step.targetBotId, step.instruction.trim(), (node?.acceptance ?? "").trim()]));
}

function nodeEffectiveGate(run: Pick<Run, "graph" | "config" | "approvalBots">, index: number): boolean {
  const node = run.graph?.nodes[index];
  const botId = run.config.steps[index]?.targetBotId;
  return Boolean(node?.gate || node?.humanGate || (botId && run.approvalBots?.includes(botId)));
}

function nodeEscalationReview(node: NodeRun): NonNullable<WorkflowAttention["review"]> | undefined {
  if (node.lockedEscalation) return node.lockedEscalation;
  if (node.gateReview?.state === "escalate") return node.gateReview;
  if (node.review?.messageId.startsWith("gate_") && node.review.result.state === "escalate") return node.review.result;
  return undefined;
}

function isProtectedUnresolvedGate(run: Run, node: NodeRun, index: number): boolean {
  if (node.approved) return false;
  if (node.lockedEscalation && node.state === "waiting") return true;
  if (node.state !== "approval") return false;
  if (nodeEscalationReview(node)) return true;
  if (run.graph?.nodes[index]?.humanGate) return true;
  const gateMode = run.reviewer?.gateMode ?? "manual";
  return gateMode !== "auto" || nodeEffectiveGate(run, index);
}

function reportPreview(text: string) {
  // Persist the complete deliverable in the message. Chat owns the disclosure,
  // so expanding an old report never depends on a mutable run or a local file.
  return text.trim() || "（完整内容见工作流产物）";
}

function reportPath(value: string) {
  const safe = value.replace(/[\r\n\u2028\u2029]/g, " ");
  const fence = "`".repeat(1 + Math.max(0, ...(safe.match(/`+/g) ?? []).map(item => item.length)));
  return `${fence}${safe}${fence}`;
}

function reportEntry(run: Run, now: number) {
  const flow = projectFlow(run);
  const seconds = Math.max(0, Math.round(((flow.finishedAt ?? now) - flow.createdAt) / 1000));
  const duration = `${seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ` : ""}${seconds % 60} 秒`;
  const name = `工作流「${flow.name.replace(/[\r\n]+/g, " ")}」`;
  const hasCompletedBranch = Boolean(flow.progress?.some(item => item.state === "completed"));
  const status =
    flow.state === "completed"
      ? flow.outcome === "issues"
        ? `⚠️ ${name}已完成 · 有问题`
        : `✅ ${name}已完成`
      : flow.issue === "stopped"
        ? `⏹ ${name}已停止`
        : flow.state === "paused"
          ? `⏸ ${name}已暂停待处理`
          : flow.issue === "approval_rejected" && hasCompletedBranch
            ? `⚠️ ${name}部分完成（含已拒绝分支）`
            : `⚠️ ${name}失败`;
  const note =
    flow.issue === "approval_required"
      ? `待你审批：${flow.graph?.nodes.filter((_, index) => flow.progress?.[index]?.state === "approval").map(node => node.title).join("、")}`
      : flow.issue === "stop_unconfirmed"
        ? "尚未确认节点已停止。请检查原对话或重试中断，勿重复执行。"
        : flow.issue === "stopped"
          ? "可从断点继续。"
          : flow.issue === "manual_pause"
            ? "当前节点已收尾。"
            : flow.issue === "inactive_review_target"
              ? "返工目标未执行，请修改分支或重新判断。"
              : flow.issue === "review_limit"
                ? "达到回流上限。请打开工作流决定是否再执行一轮。"
                : flow.issue === PROJECT_DUPLICATE_ERROR ? PROJECT_DUPLICATE_MESSAGE
                : flow.issue === "approval_rejected"
                  ? (() => {
                    const denied = flow.progress?.find(item => item.issue === "approval_rejected");
                    const rev = denied?.gateReview ?? denied?.review;
                    const suffix = rev?.state === "deny" && rev.reason ? `（${rev.bot}：${rev.reason}）` : "";
                    return hasCompletedBranch
                      ? `部分分支已拒绝并阻断下游，独立分支已完成。${suffix}`
                      : `已拒绝，受阻分支未执行。${suffix}`;
                  })()
                  : "";
  const sinks = flow.state === "completed" ? graphOutput(flow.graph, flow.progress).sinks : [];
  const lines = [`${status}，用时 ${duration}`, run.nodeRevision && nodeRevisionReport(flow), note,
    ...run.loans?.map(worker => reportPath(projectWorkerLabel(worker))) ?? [],
    flow.issue === "project_bot_not_borrowable" && "来源工程已关闭借用，请重新开启「可借用」或更换执行 Bot。",
    ...(sinks.length ? sinks.map(({ title, step }) => `### ${title}\n\n${reportPreview(step.result || "本轮暂无结果。")}`)
      : [flow.result && reportPreview(flow.result)])];
  if (flow.artifacts) {
    lines.push(flow.artifacts.dir ? "完整结果见工作流画布「产物」或 `最终结果.md`。" : "产物未能写入，请在工作流画布中查看完整结果。");
  }
  const sideEffects = flowSideEffects(flow);
  const caveats = flowCaveats(flow);
  if (sideEffects.length) {
    lines.push(`### 未清理的改动（需确认是否回滚）\n\n${sideEffects.map(item => `- ${formatSideEffectLine(item)}`).join("\n")}`);
  }
  if (caveats.length) {
    lines.push(`### 节点结果中的问题\n\n${caveats.map(item => `- ${item}`).join("\n")}`);
  }
  return lines.filter(Boolean).join("\n\n");
}

function workflowRefState(run: Run): string {
  const progress = run.progress ?? run.sequential;
  if (run.issue === "approval_required" || progress?.some(item => item.state === "approval" || Boolean(item.attention))) return "approval";
  if (run.state === "completed") return "completed";
  if (run.issue === "stopped") return "stopped";
  if (run.state === "paused") return "paused";
  if (run.state === "failed") return "failed";
  return "running";
}

function workflowRefForRun(projectId: string, run: Run): WorkflowRef {
  const progress = run.progress ?? run.sequential;
  const total = run.config.steps.length;
  const completed = progress
    ? progress.filter(node => node.state === "completed" || node.state === "skipped").length
    : run.state === "completed"
      ? total
      : Math.min(run.step, total);
  const rawName = run.config.name.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
  const name = hasSecretLikeContent(run.config.name) || !rawName ? "工作流" : rawName;
  return { projectId, runId: run.id, name, state: workflowRefState(run), completed, total };
}

/** The existing static report for one finished run, kept as the guaranteed fallback. */
function finalReportPayload(run: Run, now: number, workflowRef?: WorkflowRef) {
  const text = [reportEntry(run, now), "工作流更新 · 1｜在工程对话上方打开「工作流」，查看「产物」或处理待办。"].join("\n\n");
  const runs = run.artifacts ? [{ id: run.id, revision: run.revision }] : undefined;
  return { text, ...(runs ? { runs } : {}), ...(workflowRef ? { workflowRef } : {}) };
}

const nodeStateLabel: Record<string, string> = {
  waiting: "等待中",
  approval: "待审批",
  queued: "执行中",
  completed: "已完成",
  skipped: "已跳过",
  failed: "失败",
  paused: "已暂停",
};

const nodeIssueLabel: Record<string, string> = {
  approval_rejected: "审批被拒绝",
  upstream_rejected: "上游节点被拒绝",
  project_pending_duplicate: PROJECT_DUPLICATE_MESSAGE,
  missing_or_failed_reply: "未返回有效结果",
  connection_or_permission: "连接或权限失败",
  interrupted: "已中断",
  stop_unconfirmed: "停止尚未确认",
  project_bot_not_borrowable: "来源工程已关闭借用",
  step_timeout: "已超时",
  timeout: "已超时",
};

function reportPreviewLine(text: string, max: number) {
  const clean = text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function nodeFailureReason(node: NonNullable<ProjectFlow["progress"]>[number]): string | undefined {
  const parts: string[] = [];
  if (node.issue) parts.push(nodeIssueLabel[node.issue] ?? node.issue);
  const review = node.gateReview && (node.gateReview.state === "deny" || node.gateReview.state === "escalate")
    ? node.gateReview
    : node.review && (node.review.state === "deny" || node.review.state === "escalate") ? node.review : undefined;
  const reason = review?.reason?.trim();
  if (reason && !parts.includes(reason)) parts.push(reason);
  return parts.length ? parts.join("；") : undefined;
}

const nodeResultText = (node: NonNullable<ProjectFlow["progress"]>[number] | undefined) =>
  node?.result || node?.history?.at(-1)?.text || "";

function flowCaveats(flow: ProjectFlow): string[] {
  const caveats: string[] = [];
  for (const node of flow.progress ?? []) {
    for (const hit of extractNodeCaveats(nodeResultText(node))) {
      const text = stripWorkflowRunIds(hit);
      if (!caveats.includes(text)) caveats.push(text);
      if (caveats.length >= 12) return caveats;
    }
  }
  return caveats;
}

function flowSideEffects(flow: ProjectFlow): string[] {
  const effects: string[] = [];
  for (const node of flow.progress ?? []) {
    for (const hit of extractNodeSideEffects(nodeResultText(node))) {
      const text = stripWorkflowRunIds(hit);
      if (!effects.includes(text)) effects.push(text);
      if (effects.length >= 8) return effects;
    }
  }
  return effects;
}

/** Host-computed 需要你处理 list: gates/questions, failed or blocked nodes, node-result caveats and leftover side effects. */
function buildRunAudit(flow: ProjectFlow): RunAudit {
  const caveats = flowCaveats(flow);
  const sideEffects = flowSideEffects(flow);
  const ownerActions: string[] = [];
  const pushAction = (value: string) => {
    const clean = reportPreviewLine(stripWorkflowRunIds(value), 240);
    if (clean && !ownerActions.includes(clean)) ownerActions.push(clean);
  };
  const nodes = flow.graph?.nodes ?? [];
  const progress = flow.progress ?? [];
  for (const [index, node] of progress.entries()) {
    const title = nodes[index]?.title ?? `步骤 ${index + 1}`;
    if (node.state === "approval" && !node.approved) {
      const gateReason = node.gateReview?.reason?.trim();
      pushAction(`审批「${title}」${gateReason ? `：${gateReason}` : ""}`);
    } else if (node.issue === "approval_rejected") {
      pushAction(`决定是否修改或重试被拒绝的分支「${title}」`);
    } else if (node.issue === "project_bot_not_borrowable") {
      pushAction(`重新开启借用或更换「${title}」的执行 Bot`);
    } else if (node.issue === "stop_unconfirmed") {
      pushAction(`确认「${title}」是否已停止，勿重复执行`);
    } else if (node.issue === "missing_or_failed_reply" || node.issue === "connection_or_permission" || node.issue === "interrupted") {
      pushAction(`决定是否重试失败的节点「${title}」`);
    } else if (node.gateReview?.state === "escalate" || node.gateReview?.state === "deny") {
      pushAction(`查看「${title}」的审批结论${node.gateReview.reason ? `：${node.gateReview.reason}` : ""}`);
    } else if (node.attention) {
      pushAction(`回答「${title}」的提问`);
    } else if (node.state === "failed") {
      pushAction(`决定是否重试失败的节点「${title}」`);
    } else if (node.issue) {
      pushAction(`查看并决定「${title}」：${nodeFailureReason(node) ?? node.issue}`);
    }
  }
  if (flow.issue === "approval_required" && !ownerActions.length) pushAction("在 App 的工作流待审批面板中确认待审批节点");
  if (flow.issue === "review_limit") pushAction("打开工作流，决定是否再执行一轮");
  if (flow.issue === "inactive_review_target") pushAction("修改返工目标或重新判断分支");
  if (flow.issue === "manual_pause") pushAction("确认是否从断点继续");
  if (flow.issue === "stopped") pushAction("确认是否从断点继续");
  for (const caveat of caveats) pushAction(`处理：${caveat}`);
  for (const effect of sideEffects) pushAction(`确认未清理的改动并决定是否回滚：${effect}`);
  return { caveats, sideEffects, ownerActions: ownerActions.slice(0, 16) };
}


const observeSuggestionSchema = z.array(z.strictObject({
  title: z.string().trim().min(1).max(120),
  why: z.string().trim().min(1).max(500),
  proposedPlan: z.string().trim().min(1).max(1000),
})).max(OBSERVE_SUGGESTION_LIMIT);

/** Strict JSON validation for observer suggestions; anything malformed drops the whole pass. */
export function parseObserveSuggestions(text: string): ObserveSuggestion[] | undefined {
  const trimmed = text.trim();
  let candidate: string | undefined;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) candidate = trimmed;
  else {
    const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
    const inner = fenced?.[1]?.trim();
    if (inner?.startsWith("[") && inner.endsWith("]")) candidate = inner;
  }
  if (candidate === undefined) return undefined;
  try {
    const parsed = observeSuggestionSchema.safeParse(JSON.parse(candidate));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function observeSuggestionTitleHash(title: string): string {
  return digest(title.trim().replace(/\s+/g, " ").toLowerCase());
}

export function filterNewObserveSuggestions(
  suggestions: readonly ObserveSuggestion[],
  previousHashes: readonly string[],
): ObserveSuggestion[] {
  const seen = new Set(previousHashes.slice(-OBSERVE_SUGGESTION_HISTORY_LIMIT));
  const fresh: ObserveSuggestion[] = [];
  for (const suggestion of suggestions) {
    const hash = observeSuggestionTitleHash(suggestion.title);
    if (seen.has(hash)) continue;
    seen.add(hash);
    fresh.push(suggestion);
  }
  return fresh;
}

export function formatObserveSuggestionMessage(suggestions: readonly ObserveSuggestion[]): string {
  return [
    "我观察到可以做的事（未执行）",
    "",
    ...suggestions.flatMap((suggestion, index) => [
      `${index + 1}. ${suggestion.title}`,
      `   ${suggestion.why}`,
      `   建议方案：${suggestion.proposedPlan}`,
    ]),
    "",
    "回复编号即可让我安排。",
  ].join("\n");
}

/** One internal turn for the SuperAgent: enough structured facts to write the owner's project-lead summary. */
function saReportPrompt(run: Run, now: number, audit: RunAudit, flow: ProjectFlow) {
  const { caveats, sideEffects, ownerActions } = audit;
  const seconds = Math.max(0, Math.round(((flow.finishedAt ?? now) - flow.createdAt) / 1000));
  const duration = `${seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ` : ""}${seconds % 60} 秒`;
  const name = `工作流「${flow.name.replace(/[\r\n\u2028\u2029]+/g, " ")}」`;
  const hasCompletedBranch = Boolean(flow.progress?.some(item => item.state === "completed"));
  const status =
    flow.state === "completed"
      ? flow.outcome === "issues"
        ? "⚠️ 已完成 · 有问题"
        : "✅ 已完成"
      : flow.issue === "stopped"
        ? "⏹ 已停止"
        : flow.state === "paused"
          ? "⏸ 已暂停待处理"
          : flow.issue === "approval_rejected" && hasCompletedBranch
            ? "⚠️ 部分完成（含已拒绝分支）"
            : "⚠️ 失败";
  const lines: string[] = [
    "[内部任务 · 工作流结果汇报]",
    `${name}已结束：${status}，用时 ${duration}。`,
    ...(flow.outcome ? [`结论（outcome）：${flow.outcome}`] : []),
    ...(run.text?.trim() ? [`目标：${reportPreviewLine(stripWorkflowRunIds(run.text), 600)}`] : []),
    "",
    "节点状态：",
  ];
  const nodes = flow.graph?.nodes ?? [];
  const progress = flow.progress ?? [];
  if (!progress.length) lines.push("- （无节点记录）");
  for (const [index, node] of progress.entries()) {
    const title = nodes[index]?.title ?? `步骤 ${index + 1}`;
    const label = nodeStateLabel[node.state] ?? node.state;
    const reason = nodeFailureReason(node);
    const preview = reportPreviewLine(stripWorkflowRunIds(nodeResultText(node)), 360);
    lines.push(`${index + 1}. ${title} — ${label}${reason ? `（${reason}）` : ""}${preview ? `：${preview}` : ""}`);
  }
  if (sideEffects.length) {
    lines.push(
      "",
      "未清理的副作用（从节点结果中提取；必须写进汇报并说明如何回滚）：",
      ...sideEffects.map((effect, index) => `${index + 1}. ${formatSideEffectLine(effect)}`),
    );
  }
  if (caveats.length) {
    lines.push(
      "",
      "必须如实转述的问题（从节点完整结果中提取，必须逐条写进给你的汇报；只要本清单非空，禁止说「无失败项」或「全部成功」）：",
      ...caveats.map((caveat, index) => `${index + 1}. ${caveat}`),
    );
  }
  lines.push("", "需要你处理：", ...(ownerActions.length ? ownerActions.map(item => `- ${item}`) : ["- 无"]));
  const sinks = flow.state === "completed" ? graphOutput(flow.graph, flow.progress).sinks : [];
  if (sinks.length) lines.push("", `最终交付节点：${sinks.map(({ title }) => title).join("、")}`);
  if (run.artifacts) {
    const files = run.artifacts.files ?? [];
    const total = run.artifacts.totalFiles;
    lines.push("", "产物：", ...(run.artifacts.dir ? [`- 目录：${run.artifacts.dir}`] : ["- 产物未能写入，完整结果见工作流画布。"]),
      ...(files.length ? [`- 文件：${files.slice(0, 12).join("、")}${total && total > 12 ? ` 等共 ${total} 个` : ""}`] : []));
  } else {
    lines.push("", "产物：未写入产物文件，完整结果见工作流画布。");
  }
  lines.push(
    "",
    "逐条如实转述节点结果中的失败、未执行、跳过、错误、警告、无法解决、非零退出、被拦截、缺少工具和超时等未解决问题；存在「必须如实转述的问题」时不得省略，也禁止说「无失败项」「全部成功」或「一切正常」。",
    "你回复的第一行必须以状态开头：outcome=issues 用「已完成 · 有问题」，outcome=success 用「已完成」，outcome=failed 用「失败」（不得把 issues 写成「已完成」）。",
    ownerActions.length
      ? "「需要你处理」清单由系统根据节点与结果核对得出，必须逐条写进汇报，不得写成「无」；未清理的副作用也要写清改了什么、如何回滚。"
      : "「需要你处理」清单由系统根据节点与结果核对得出；当前为空时可写「需要你处理：无」。",
    "Mention this run ID at most once in your reply (one standalone flow_… token renders as one workflow card); never repeat or invent flow_… IDs.",
    `运行 ID：${run.id}（revision ${run.revision}）`,
    "",
    "Report to the owner like a project lead: what was delivered, what failed, what needs the owner (approvals/questions), next step. Be brief; no raw logs. Use the owner's language. Only use the run data above; never invent results, start a new workflow or do the work yourself.",
  );
  return lines.join("\n");
}

function assignedGraph(graph: ProjectGraph | undefined, steps: Run["config"]["steps"], approvalBots?: string[], includeEffectiveGates = false) {
  if (!graph) return graph;
  const needsUpdate = includeEffectiveGates || !graph.nodes.every(node => node.botId);
  if (!needsUpdate) return graph;
  return {
    ...graph,
    nodes: graph.nodes.map((node, index) => {
      const botId = node.botId ?? steps[index]?.targetBotId;
      const effectiveGate = includeEffectiveGates && Boolean(node.gate || node.humanGate || (botId && approvalBots?.includes(botId)));
      return {
        ...node,
        ...(botId ? { botId } : {}),
        ...(effectiveGate ? { gate: true } : {}),
      };
    }),
  };
}

function projectFlow(run: Run, fingerprints?: Map<string, string>): ProjectFlow {
  const progress = run.progress ?? run.sequential;
  const flow: ProjectFlow = {
    id: run.id,
    name: run.config.name,
    state: run.state,
    ...(isActive(run) && progress?.some(projectNodeRunning) ? { displayState: "running" } : {}),
    createdAt: run.createdAt ?? 0,
    finishedAt: run.finishedAt,
    artifacts: run.artifacts,
    loans: run.loans,
    revision: run.revision,
    parentId: run.parentId,
    rootId: run.rootId,
    generation: run.generation,
    supersededBy: run.supersededBy,
    ...(run.archived ? { archived: true } : {}),
    ...(run.pinned ? { pinned: true } : {}),
    changedNodes:
      fingerprints && run.fingerprints
        ? run.graph?.nodes.flatMap((node, index) =>
          (fingerprints.get(run.config.steps[index]!.targetBotId) ?? "") !== run.fingerprints![index] ? [node.id] : [],
        )
        : undefined,
    step: run.progress?.filter(node => node.state === "completed" || node.state === "skipped").length ?? run.step + 1,
    total: run.config.steps.length,
    issue: run.issue,
    pauseMode: run.issue === "pausing" && run.progress ? (run.progress.some(node => node.stoppingAt !== undefined) ? "interrupt" : "drain") : undefined,
    steps: run.config.steps.map(step => step.instruction),
    graph: assignedGraph(run.graph, run.config.steps),
    goal: run.text,
    progress: progress?.map(
      ({
        queuedAt,
        nextAt,
        attempts,
        feedback,
        request,
        priorRequest,
        priorChat,
        attentionAt,
        recovering,
        stoppingAt,
        approvedEnvelopeDigest,
        dispatchIntentId,
        lockedEscalation,
        review,
        ...visible
      }) => {
        const activeCard =
          visible.attention
          && review?.messageId === visible.attention.messageId
          && review.version === visible.attention.version
          && !review.result.retired;
        const gateReview =
          visible.gateReview
          ?? (!visible.attention && review?.messageId.startsWith("gate_") && review.version === visible.round
            ? review.result
            : lockedEscalation);
        const activeGate = !visible.attention && gateReview && !gateReview.retired;
        return {
          ...visible,
          ...(projectNodeRunning(visible) ? { displayState: "running" as const } : {}),
          ...(gateReview ? { gateReview } : {}),
          ...(activeCard ? { review: review!.result } : activeGate ? { review: gateReview } : {}),
          ...(visible.attention && review?.reconciling ? { attention: { ...visible.attention, reconciling: true } } : {}),
        };
      },
    ),
    ...(run.state === "completed" ? { result: graphOutput(run.graph, run.progress, run.result).result } : {}),
  };
  if (run.state === "failed" && run.finishedAt !== undefined) {
    const hasCompletedBranch = Boolean(flow.progress?.some(node => node.state === "completed"));
    const parts = flow.progress?.flatMap((node, index) => {
      const text = node.result || node.history?.at(-1)?.text;
      if (text) return [`## ${nodeTitle(flow, index)}\n\n${text}`];
      if (run.issue === "approval_rejected" && node.issue === "approval_rejected") {
        return [`## ${nodeTitle(flow, index)}\n\n此节点审批已拒绝，未执行。`];
      }
      if (run.issue === "approval_rejected" && node.issue === "upstream_rejected") {
        return [`## ${nodeTitle(flow, index)}\n\n上游节点被拒绝，此节点已跳过。`];
      }
      return [];
    });
    const heading =
      run.issue === "stopped"
        ? "# 已停止 · 部分结果"
        : run.issue === "approval_rejected" && hasCompletedBranch
          ? "# 部分完成 · 含已拒绝分支"
          : "# 执行失败 · 部分结果";
    flow.result = [heading, ...(parts?.length ? parts : [run.result || "暂无节点结果。"])].join("\n\n");
  }
  if (run.state === "completed") {
    flow.outcome = flowCaveats(flow).length ? "issues" : "success";
  } else if (run.state === "failed") {
    flow.outcome = "failed";
  }
  return flow;
}

/** A step that has not replied within this window pauses the run; resuming waits for the same task again. */
export const AGENT_WORKFLOW_STEP_DEADLINE_MS = 12 * 60 * 60_000;
/** Waiting for a step backs off from the tick interval up to this ceiling. */
const WAIT_BACKOFF_MAX_MS = 60_000;
const WAIT_BACKOFF_BASE_MS = 2_000;

function projectDispatcher(store: HubStore, loans: Run["loans"]): typeof advanceGraph {
  if (!loans?.length) return advanceGraph;
  return async (run, conversation, messages, ...args) => {
    const denied = new Set<string>();
    const handoff: BotMessages["handoff"] = async (owner, chat, input, guard, title, priorRequest) => {
      const worker = loans.find(item => item.id === input.targetBotId);
      if (!worker) return messages.handoff(owner, chat, input, guard, title, priorRequest);
      const check = async () => {
        const source = await requireProjectLoan(store, owner, worker.id, worker.loan);
        if (source.approval && !run.approvalBots?.includes(worker.id)) throw new HubError("project_bot_not_borrowable", 403);
      };
      try {
        await store.db.serial(check);
        return await messages.handoff(owner, chat, input, async () => { await guard(); await check(); }, title);
      } catch (error) {
        if (error instanceof HubError && error.code === "project_bot_not_borrowable") denied.add(worker.id);
        throw error;
      }
    };
    const scoped: BotMessages = Object.assign(Object.create(messages), { handoff });
    const update = await advanceGraph(run, conversation, scoped, ...args);
    if (update && denied.size) {
      for (const [index, node] of update.progress.entries()) {
        if (node.issue === "connection_or_permission" && denied.has(run.config.steps[index]!.targetBotId)) node.issue = "project_bot_not_borrowable";
      }
      if (update.issue === "connection_or_permission") return { ...update, issue: "project_bot_not_borrowable" };
    }
    return update;
  };
}

export class AgentWorkflows {
  private readonly working = new Set<string>();
  /** In-memory poll schedule per run step; a restart simply polls again once. */
  private readonly waits = new Map<string, { step: string; attempts: number; nextAt: number }>();
  onStateChanged?: (ownerId?: string) => void;

  constructor(
    private readonly store: HubStore,
    private readonly messages: BotMessages,
    private readonly admit: Guard,
    private readonly now: () => number = Date.now,
    private readonly stopTurn?: (botId: string, conversationId: string, userId: string, messageId: string) => Promise<unknown>,
    private readonly deliverReview?: (botId: string) => Promise<void>,
    private readonly stateDir?: string,
    private readonly isActionInFlight?: (actionId: string) => boolean,
    private readonly hostId: string = messageHostId("local"),
  ) {}

  private readonly locks = new Map<string, Promise<void>>();

  private async exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key);
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    this.locks.set(key, current);
    try {
      await previous;
      return await task();
    } finally {
      release();
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }

  private async fingerprints(project: Project) {
    const ids = [project.executorId, ...(project.workers?.map(worker => worker.id) ?? [])].filter(Boolean);
    const bots = await this.store.db.all<{ id: string; engine: string; model: string; effort: string; specification_json: string }>(
      "SELECT b.id,b.engine,b.model,b.effort,m.specification_json FROM bots b JOIN managed_bots m ON b.id=m.bot_id WHERE b.deleted_at IS NULL AND b.id IN (SELECT value FROM json_each(?))",
      [JSON.stringify(ids)],
    );
    return new Map(bots.map(bot => [bot.id, digest(JSON.stringify([bot, !!project.workers?.find(worker => worker.id === bot.id)?.approval]))]));
  }

  private async read(key: string): Promise<RecordState> {
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
    return row ? (JSON.parse(row.value) as RecordState) : {};
  }

  private async write(key: string, value: unknown) {
    await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
  }

  private async unresolvedWorkInTransaction(conversationId: string) {
    const rows = await this.store.db.all<{ value: string }>(
      "SELECT value FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.state') IN ('ready','queued','paused')",
      [prefix + conversationId + ":*"],
    );
    const current = new Set<string>();
    for (const row of rows) {
      const { run } = JSON.parse(row.value) as RecordState;
      if (!run || run.supersededBy) continue;
      if (!run.graph && !run.progress) continue;
      if (!run.graph || !run.progress || run.progress.length !== run.graph.nodes.length || run.config.steps.length !== run.progress.length) {
        throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
      }
      for (const [index, item] of run.progress.entries()) {
        if (!isProtectedUnresolvedGate(run, item, index)) continue;
        current.add(protectedWorkKey(run, index));
      }
    }
    return current;
  }

  private async checkDuplicateInTransaction(conversationId: string, run: Run, index: number, progress?: NodeRun[]) {
    const key = protectedWorkKey(run, index);
    if (progress?.some((node, other) => other !== index && isProtectedUnresolvedGate(run, node, other)
      && protectedWorkKey(run, other) === key) || (await this.unresolvedWorkInTransaction(conversationId)).has(key)) {
      throw new HubError(PROJECT_DUPLICATE_ERROR, 409);
    }
  }

  private async checkNetworkWorkflow(owner: string, config: Run["config"]) {
    const projects = await workflowProjects(this.store, owner);
    const coordinators = new Set(projects.map(project => project.botId));
    if (coordinators.has(config.sourceBotId) || config.steps.some(step => coordinators.has(step.targetBotId))) {
      throw new HubError("project_workflow_required", 409);
    }
  }

  async list(userId: string, guard: Guard): Promise<AgentWorkflowDirectory> {
    if (!this.messages.trustedWorkspace) throw new HubError("agent_handoff_unavailable", 409);
    return this.store.db.serial(async () => {
      await guard();
      await this.store.requireOwner(userId);
      const rows = await this.store.db.all<{ conversationId: string; value: string }>(
        "SELECT c.id AS conversationId, m.value FROM meta m JOIN conversations c ON c.id=substr(m.key,?) WHERE m.key GLOB ? AND c.owner_id=? AND c.archived=0 AND c.hidden=0 ORDER BY c.id",
        [prefix.length + 1, `${prefix}*`, userId],
      );
      return {
        items: rows.flatMap(({ conversationId, value }) => {
          const { config, run } = JSON.parse(value) as RecordState;
          return config ? [{ conversationId, name: config.name, state: run?.state === "draft" ? undefined : run?.state }] : [];
        }),
      };
    });
  }

  async request(userId: string, conversationId: string, guard: Guard, command?: AgentWorkflowCommand): Promise<AgentWorkflowState> {
    if (!this.messages.trustedWorkspace) throw new HubError("agent_handoff_unavailable", 409);
    return this.store.db.transaction(async () => {
      await guard();
      await this.store.requireOwner(userId);
      await this.store.requireMember(userId, conversationId);
      const key = `${prefix}${conversationId}`;
      const state = await this.read(key) as AgentWorkflowState & { run?: Run & { state: NonNullable<AgentWorkflowState["run"]>["state"] } };
      if (!command) return state;
      if (command.action === "save") {
        const { config } = command;
        await this.checkNetworkWorkflow(userId, config);
        await this.messages.handoffGuard(userId, conversationId, config.sourceBotId, guard)();
        if (state.run && !["completed", "failed"].includes(state.run.state)) throw new HubError("agent_workflow_active", 409);
        state.config = config;
      } else if (command.action === "start") {
        const { config } = state;
        if (!config) throw new HubError("agent_workflow_not_saved", 409);
        await this.checkNetworkWorkflow(userId, config);
        const id = `flow_${digest(JSON.stringify([userId, conversationId, command.requestId])).slice(0, 40)}`;
        const receiptKey = `agent-workflow:start:${id}`;
        const payload = digest(command.text);
        const receipt = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [receiptKey]);
        if (receipt) {
          if (state.run?.id !== id || receipt.value !== JSON.stringify(payload)) throw new HubError("agent_workflow_start_conflict", 409);
          return state;
        }
        await this.messages.handoffGuard(userId, conversationId, config.sourceBotId, guard)();
        if (state.run && !["completed", "failed"].includes(state.run.state)) throw new HubError("agent_workflow_active", 409);
        state.run = { id, config, text: command.text, step: 0, state: "ready", queued: false, revision: 0, ownerId: userId };
        await this.write(receiptKey, payload);
      } else {
        const run = state.run;
        if (run?.id !== command.runId) throw new HubError("agent_workflow_run_not_found", 404);
        if (command.action === "resume" && run.state === "paused") {
          await this.checkNetworkWorkflow(userId, run.config);
          await this.messages.handoffGuard(userId, conversationId, run.config.sourceBotId, guard)();
          state.run = { ...run, state: run.queued ? "queued" : "ready", issue: undefined, revision: run.revision + 1, ...(run.queued ? { queuedAt: this.now() } : {}) };
        } else if (command.action === "stop" && (isActive(run) || run.state === "paused")) {
          state.run = { ...run, state: "failed", issue: "stopped", revision: run.revision + 1 };
        }
      }
      await this.write(key, state);
      return state;
    });
  }

  async attention(userId: string, guard: Guard) {
    return this.store.db.serial(async () => {
      await guard();
      await this.store.requireOwner(userId);
      const projects = await workflowProjects(this.store, userId);
      const rows = await this.store.db.all<{ value: string }>(
        "SELECT value FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.state') IN ('ready','queued','paused') AND (instr(value, 'attention')>0 OR instr(value, 'approval')>0)",
        [prefix + "*"],
      );
      const attention = rows.flatMap(row => {
        const { run } = JSON.parse(row.value) as RecordState;
        const nodes = run?.progress ?? run?.sequential;
        if (!run || !nodes || run.ownerId !== userId || run.supersededBy) return [];
        const project = projects.find(item => !item.archived && item.botId === run.config.sourceBotId);
        if (!project) return [];
        const currentGateMode = effectiveProjectGateMode(project);
        return nodes.flatMap<WorkflowAttention>((item, index) => {
          const graphNode = run.graph?.nodes[index];
          const title = graphNode?.title ?? (run.config.steps[index]?.instruction.trim().split(/\r?\n/, 1)[0]?.slice(0, 60) || `步骤 ${index + 1}`);
          const botId = run.config.steps[index]?.targetBotId;
          if (
            run.graph
            && run.progress
            && graphNode
            && botId
            && projectHasWorker(project, botId)
            && item.state === "approval"
            && (!run.issue || run.issue === "approval_required" || run.issue === "approval_rejected")
          ) {
            const { envelope } = buildNodeExecutionEnvelope({ ...run, graph: run.graph, progress: run.progress }, index);
            const messageId = gateMessageId(run.id, graphNode.id, item.round);
            const rawGateReview =
              item.gateReview
              ?? (item.review && item.review.messageId === messageId && item.review.version === item.round ? item.review.result : item.lockedEscalation);
            const reviewMatches =
              rawGateReview
              && !rawGateReview.retired
              && (rawGateReview.state === "escalate"
                || (item.review?.reviewer === project.approvalBotId && run.reviewer?.gateMode === currentGateMode && currentGateMode !== "manual"));
            const review = reviewMatches ? rawGateReview : undefined;
            return [
              {
                projectId: project.id,
                project: project.name,
                flowId: run.id,
                flow: run.config.name,
                node: title,
                botId,
                bot: project.workers?.find(worker => worker.id === botId)?.name ?? project.name,
                conversationId: project.conversationId,
                messageId,
                version: item.round,
                title: "派发前审批",
                ...(review ? { review } : {}),
                dispatch: envelope,
              },
            ];
          }
          if (!item.attention || !item.conversationId || !botId || !projectHasWorker(project, botId)) return [];
          const activeCardReview =
            item.review
            && !item.review.result.retired
            && !run.issue
            && item.review.messageId === item.attention.messageId
            && item.review.version === item.attention.version
            && (item.review.result.state === "escalate" || (item.review.reviewer === project.approvalBotId && run.reviewer?.mode === project.approvalMode))
              ? item.review.result
              : undefined;
          const reconciling = Boolean(item.review?.reconciling || item.attention.reconciling);
          const cardDecision = item.cardDecisions?.find(d => d.messageId === item.attention?.messageId);
          return [
            {
              ...item.attention,
              ...(reconciling ? { reconciling: true } : {}),
              ...(activeCardReview ? { review: activeCardReview } : {}),
              ...(cardDecision ? { cardDecision } : {}),
              projectId: project.id,
              project: project.name,
              flowId: run.id,
              flow: run.config.name,
              node: title,
              botId,
              bot: project.workers?.find(worker => worker.id === botId)?.name ?? project.name,
              conversationId: item.conversationId,
            },
          ];
        });
      });
      for (const item of attention) {
        if (!item.dispatch) continue;
        const worker = await resolveWorkerSnapshot(this.store, userId, item.botId, this.stateDir);
        item.dispatch.workerPermission = worker?.permission;
        item.dispatch.envelopeDigest = reviewedGateDigest(item.dispatch.envelopeDigest, worker?.digest);
      }
      return attention;
    });
  }

  async pendingGateBotInTransaction(conversationId: string, requestId?: string) {
    const rows = await this.store.db.all<{ value: string }>(
      "SELECT value FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.state') IN ('ready','queued','paused') AND instr(value,'approval')>0",
      [prefix + conversationId + ":*"],
    );
    for (const row of rows) {
      const { run } = JSON.parse(row.value) as RecordState;
      if (!run?.graph || run.supersededBy) continue;
      if (run.progress?.some((node, index) => node.state === "approval" && !node.approved
        && (!requestId || requestId === gateMessageId(run.id, run.graph!.nodes[index]!.id, node.round)))) return run.config.sourceBotId;
    }
  }

  async pendingAttentionBinding(conversationId: string, messageId: string, approvalBotId?: string) {
    return this.store.db.serial(() => this.pendingAttentionBindingInTransaction(conversationId, messageId, approvalBotId));
  }

  async pendingAttentionBindingInTransaction(conversationId: string, messageId: string, approvalBotId?: string) {
    const rows = await this.store.db.all<{ value: string }>(
      "SELECT value FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.state') IN ('ready','queued','paused') AND instr(value, ?)>0",
      [prefix + "*", conversationId],
    );
    for (const row of rows) {
      const { run } = JSON.parse(row.value) as RecordState;
      const nodes = run?.progress ?? run?.sequential;
      if (!run || run.supersededBy || !nodes?.some((item, index) => item.conversationId === conversationId
        && (item.attention?.messageId === messageId || (approvalBotId && item.state === "queued" && run.config.steps[index]?.targetBotId === approvalBotId)))) continue;
      const project = (await workflowProjects(this.store, run.ownerId)).find(item => item.botId === run.config.sourceBotId && !item.archived);
      if (!project) throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
      return { projectId: project.id, ownerId: run.ownerId };
    }
    return undefined;
  }

  async projectRuns(userId: string, project: Project, guard: Guard, localHost: string, command?: ProjectFlowCommand, actor?: ProjectDecisionActor, registerWorkers?: () => Promise<void>) {
    const runId = (command?.action === "start" || command?.action === "save") ? command.from?.runId : command && "runId" in command ? command.runId : undefined;
    const task = () => this.projectCommand(userId, project, guard, localHost, command, actor, registerWorkers);
    return runId ? this.exclusive(prefix + project.conversationId + ":" + runId, task) : task();
  }

  /** Compact workflow families for the SuperAgent: one line per family, newest first, never run outputs or logs. */
  async workflowCatalog(userId: string, projectId: string, guard: Guard) {
    return this.store.db.serial(async () => {
      await guard();
      await this.store.requireOwner(userId);
      const project = (await workflowProjects(this.store, userId)).find(item => item.id === projectId);
      if (!project) throw new HubError("project_not_found", 404);
      await this.store.requireMember(userId, project.conversationId);
      const rows = await this.store.db.all<{ value: string }>("SELECT value FROM meta WHERE key GLOB ?", [`${prefix}${project.conversationId}:*`]);
      const runs = rows.flatMap(row => {
        const { run } = JSON.parse(row.value) as RecordState;
        return run && run.ownerId === userId && run.config ? [run] : [];
      });
      const templates = await this.store.db.all<{ value: string }>("SELECT value FROM meta WHERE key GLOB ? ORDER BY rowid DESC", [`project-template:${project.id}:*`]);
      return { items: projectWorkflowCatalog(runs, project), favourites: templates.map(row => JSON.parse(row.value)) };
    });
  }

  async findSimilarProjectRun(userId: string, projectId: string, plan: ProjectRunPlan, guard: Guard) {
    return this.store.db.serial(async () => {
      await guard();
      await this.store.requireOwner(userId);
      const project = (await workflowProjects(this.store, userId)).find(item => item.id === projectId);
      if (!project) throw new HubError("project_not_found", 404);
      await this.store.requireMember(userId, project.conversationId);
      const requestRunId = `flow_${digest(JSON.stringify([userId, project.id, plan.requestId])).slice(0, 40)}`;
      const rows = await this.store.db.all<{ value: string }>("SELECT value FROM meta WHERE key GLOB ?", [`${prefix}${project.conversationId}:*`]);
      const runs = rows.flatMap(row => {
        const { run } = JSON.parse(row.value) as RecordState;
        return run && run.id !== requestRunId && run.ownerId === userId && run.config ? [run] : [];
      });
      return findSimilarProjectWorkflow(plan, runs);
    });
  }

  private async isInteractiveOwnerInTransaction(userId: string, actor?: ProjectDecisionActor): Promise<boolean> {
    if (!actor?.deviceId || actor.botProvenance || actor.deviceId.startsWith("cli_")) return false;
    const resolved = await resolveInteractiveDecisionDeviceInTransaction(this.store.db, actor.deviceId, userId);
    return resolved?.role === "owner";
  }

  private async projectCommand(userId: string, project: Project, guard: Guard, localHost: string, command?: ProjectFlowCommand, actor?: ProjectDecisionActor, registerWorkers?: () => Promise<void>) {
    const base = `${prefix}${project.conversationId}:`;
    const templates = `project-template:${project.id}:`;
    const interrupts: { sourceBotId: string; requestId: string }[] = [];
    let terminal: Run | undefined;
    if (command?.action === "start") await this.store.db.serial(guard);
    const baseline = command?.action === "start" ? await workspaceSnapshot(project.folders[0] ?? "") : undefined;
    const result = await this.store.db.transaction(async () => {
      await guard();
      await this.store.requireOwner(userId);
      await this.store.requireMember(userId, project.conversationId);
      if (command?.action === "start") await registerWorkers?.();
      if (!command) {
        const fingerprints = await this.fingerprints(project);
        const rows = await this.store.db.all<{ value: string }>("SELECT value FROM meta WHERE key GLOB ? ORDER BY rowid DESC", [base + "*"]);
        const items = rows.flatMap(row => {
          const { run } = JSON.parse(row.value) as RecordState;
          return run?.ownerId === userId ? [projectFlow(run, fingerprints)] : [];
        });
        const saved = await this.store.db.all<{ value: string }>("SELECT value FROM meta WHERE key GLOB ? ORDER BY rowid DESC", [templates + "*"]);
        return { items, templates: saved.map(row => JSON.parse(row.value)) };
      }
      // V1-14: Exclude active approval reviewer from new execution assignments.
      if ("graph" in command && command.graph) {
        for (const node of command.graph.nodes) {
          if (!node.botId) continue;
          if (node.botId === project.approvalBotId) throw new HubError("project_reviewer_cannot_execute", 409);
          if (!projectHasExecutionWorker(project, node.botId)) throw new HubError("project_bot_not_found", 409);
        }
      }
      if (command.action === "saveDraft") {
        const id = `template_${digest(JSON.stringify([project.id, command])).slice(0, 40)}`;
        const template = { id, name: command.name, steps: command.steps, graph: repairGraphLayout(command.graph) };
        await this.write(templates + id, template);
        return template;
      }
      if (command.action === "archive" || command.action === "unarchive" || command.action === "pin" || command.action === "unpin") {
        const change = command.action === "archive"
          ? { archived: true }
          : command.action === "unarchive"
            ? { archived: false }
            : { pinned: command.action === "pin" ? (command.pinned ?? true) : false };
        const updated = await updateWorkflowFamilyFlagsInTransaction<Run>(
          this.store,
          userId,
          base,
          command.runId,
          change,
          member => !isActive(member) && !member.progress?.some((node, idx) => isProtectedUnresolvedGate(member, node, idx)),
        );
        return projectFlow(updated, await this.fingerprints(project));
      }
      if (!this.messages.trustedWorkspace) throw new HubError("agent_handoff_unavailable", 409);
      const id = (command.action === "start" || command.action === "save")
        ? `flow_${digest(JSON.stringify([userId, project.id, command.requestId])).slice(0, 40)}`
        : command.runId;
      const key = base + id;
      const state = await this.read(key);
      if (command.action === "saveTemplate") {
        const run = state.run;
        if (!run || run.ownerId !== userId || isActive(run)) throw new HubError("project_template_unavailable", 409);
        const hasEffectiveGates = Boolean(run.graph?.nodes.some((_, idx) => nodeEffectiveGate(run, idx)));
        const omitSequentialGraph = Boolean(run.sequentialOrigin && !hasEffectiveGates);
        const template = {
          id,
          name: run.config.name,
          steps: run.config.steps.map(step => step.instruction),
          ...(!omitSequentialGraph && run.graph ? { graph: assignedGraph(repairGraphLayout(run.graph, true), run.config.steps, run.approvalBots, true) } : {}),
        };
        await this.write(templates + id, template);
        return template;
      }
      if (command.action === "start" || command.action === "save") {
        const isDraftSave = command.action === "save";
        const steps = command.steps.map((step, index) => {
          const botId = command.graph?.nodes[index]?.botId;
          if (botId) {
            if (botId === project.approvalBotId) throw new HubError("project_reviewer_cannot_execute", 409);
            if ("targetBotId" in step && (step.targetBotId !== botId || step.targetHostId !== localHost)) throw new HubError("project_bot_conflict", 409);
            return { instruction: step.instruction, targetHostId: localHost, targetBotId: botId };
          }
          if ("targetBotId" in step) {
            if (step.targetBotId === project.approvalBotId) throw new HubError("project_reviewer_cannot_execute", 409);
            if (step.targetHostId !== localHost || !projectHasExecutionWorker(project, step.targetBotId)) throw new HubError("project_bot_not_found", 409);
            return step;
          }
          if (!project.executorId) throw new HubError("project_executor_missing", 409);
          if (project.executorId === project.approvalBotId) throw new HubError("project_reviewer_cannot_execute", 409);
          return { ...step, targetHostId: localHost, targetBotId: project.executorId };
        });
        const config = { name: command.name, sourceBotId: project.botId, steps };
        const sourceDigest = command.from ? digest(JSON.stringify(command.from)) : undefined;
        // V1-12: Normalize new sequential starts into linear graph execution.
        const sequentialOrigin = !command.graph;
        const effectiveGraph = command.graph ? repairGraphLayout(command.graph, !!command.from) : sequentialProjectGraph(steps);
        // Host safety net (L1): risky node instructions are always gated, even
        // if the SuperAgent's plan or a revision forgot gate:true.
        if (!isDraftSave) {
          const views = effectiveGraph.nodes.map((node, index) => ({ title: node.title, instruction: steps[index]?.instruction ?? "", gate: node.gate }));
          for (const index of enforcePlanGates(views).keys()) effectiveGraph.nodes[index]!.gate = true;
        }
        const expectedState = isDraftSave ? "draft" : "ready";
        if (state.run) {
          const expectedGraph = state.run.sequentialOrigin || command.graph ? effectiveGraph : undefined;
          const savedGraph = state.run.graph;
          const legacyRow = state.run.sequentialOrigin && savedGraph?.nodes.every((node, index) => node.x === index * 320 && node.y === 0);
          const replayGraph = savedGraph && (legacyRow || savedGraph.nodes.every((node, index) => node.x === 0 && node.y === index * 160))
            ? horizontalGraph(savedGraph) : savedGraph;
          const legacySequential = state.run.sequentialOrigin === undefined && !state.run.graph && !state.run.progress;
          if (
            (state.run.state === "draft") !== isDraftSave
            || state.run.sourceDigest !== sourceDigest
            || state.run.ownerId !== userId
            || state.run.text !== command.text
            || (state.run.sequentialOrigin ?? legacySequential) !== sequentialOrigin
            || JSON.stringify(state.run.config) !== JSON.stringify(config)
            || (JSON.stringify(replayGraph) !== JSON.stringify(expectedGraph) && JSON.stringify(savedGraph) !== JSON.stringify(command.graph))
          ) {
            throw new HubError("agent_workflow_start_conflict", 409);
          }
          return projectFlow(state.run);
        }
        const loans = (project.workers ?? []).flatMap(({ id, name, loan }) =>
          loan && steps.some(step => step.targetBotId === id) ? [{ id, name, loan }] : []);
        for (const worker of loans) await requireProjectLoan(this.store, userId, worker.id, worker.loan);
        await this.messages.handoffGuard(userId, project.conversationId, project.botId, guard)();
        const approvalBots = project.workers?.filter(bot => bot.approval).map(bot => bot.id) ?? [];
        if (sequentialOrigin && steps.some(step => approvalBots.includes(step.targetBotId))) {
          throw new HubError("project_approval_requires_graph", 409);
        }
        const isInteractiveHuman = await this.isInteractiveOwnerInTransaction(userId, actor);
        const fingerprints = await this.fingerprints(project);
        const gateMode = effectiveProjectGateMode(project);
        state.run = {
          id,
          config,
          text: command.text,
          ...(loans.length ? { loans } : {}),
          step: 0,
          state: expectedState,
          queued: false,
          revision: 0,
          ownerId: userId,
          createdAt: this.now(),
          approvalBots,
          sourceDigest,
          ...(sequentialOrigin ? { sequentialOrigin: true } : {}),
          reviewer: project.approvalBotId
            ? { id: project.approvalBotId, mode: project.approvalMode, gateMode, policyGeneration: project.policyGeneration ?? 0 }
            : undefined,
          fingerprints: steps.map(step => fingerprints.get(step.targetBotId) ?? ""),
          graph: effectiveGraph,
          progress: effectiveGraph.nodes.map(() => ({ state: "waiting", round: 0 })),
        };
        if (command.from) {
          const from = command.from;
          const graph = assignedGraph(effectiveGraph, steps)!;
          const prior = await this.read(base + from.runId);
          const previous = prior.run;
          if (
            !previous
            || previous.ownerId !== userId
            || !graph
            || !previous.graph
            || !previous.progress
            || previous.supersededBy
            || isActive(previous)
            || previous.revision !== from.revision
            || (from.mode === "node" && !graph.nodes.some(node => node.id === from.nodeId))
          ) {
            throw new HubError("project_revision_stale", 409);
          }
          if (previous.progress.some(item => item.issue === "stop_unconfirmed")) throw new HubError("project_revision_busy", 409);
          const before = projectFlow(previous, fingerprints);
          const plan = revisionPlan(before, graph, steps.map(step => step.instruction), command.text, from.mode, from.nodeId);
          if (JSON.stringify(plan.reuse) !== JSON.stringify(from.reuse)) throw new HubError("project_revision_stale", 409);
          const active = previous.progress.filter(
            item => item.state === "queued" || (item.state === "paused" && item.queuedAt !== undefined && !item.finishedAt),
          );
          for (const item of active) {
            if (!item.conversationId || await this.messages.hasUnfinishedWorkInTransaction(item.conversationId)) {
              throw new HubError("project_revision_busy", 409);
            }
          }

          // V1-04: Revisions cannot drop an unresolved protected gate or weaken its policy without trusted human authorization,
          // and equivalent revisions carry the unresolved escalation forward.
          const inheritedLocks = new Map<number, NonNullable<WorkflowAttention["review"]>>();
          for (const [oldIndex, savedNode] of previous.progress.entries()) {
            if (!isProtectedUnresolvedGate(previous, savedNode, oldIndex)) continue;
            const oldGraphNode = previous.graph.nodes[oldIndex]!;
            const oldKey = protectedWorkKey(previous, oldIndex);
            const matching = graph.nodes.flatMap((_, index) => protectedWorkKey(state.run!, index) === oldKey ? [index] : []);
            const newIndex = matching.find(index => graph.nodes[index]!.id === oldGraphNode.id) ?? -1;
            const ambiguous = matching.length !== 1;
            if (!isInteractiveHuman && (ambiguous || newIndex < 0 || command.text !== previous.text || plan.reuse.includes(oldGraphNode.id))) {
              throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
            }
            const newEffectiveGate =
              newIndex >= 0
              && Boolean(graph.nodes[newIndex]!.gate || graph.nodes[newIndex]!.humanGate || approvalBots.includes(steps[newIndex]!.targetBotId));
            const humanGatePreserved = !oldGraphNode.humanGate || Boolean(newIndex >= 0 && graph.nodes[newIndex]?.humanGate);
            if (newIndex < 0 || !newEffectiveGate || !humanGatePreserved) {
              if (!isInteractiveHuman || matching.length) throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
              continue;
            }
            if (ambiguous || plan.reuse.includes(oldGraphNode.id)) throw new HubError(PROJECT_DUPLICATE_ERROR, 409);
            inheritedLocks.set(newIndex, nodeEscalationReview(savedNode) ?? {
              state: "escalate",
              bot: "审批员",
              reason: "延续上一修订中未解决的人工派发确认要求。",
            });
          }

          const next = state.run;
          next.parentId = previous.id;
          next.nodeRevision = from.mode === "node";
          next.rootId = previous.rootId ?? previous.id;
          next.generation = (previous.generation ?? 1) + 1;
          if (previous.pinned) next.pinned = true;
          if (previous.archived) next.archived = true;
          next.progress = graph.nodes.map((node, index): NodeRun => {
            const old = previous.graph!.nodes.findIndex(item => item.id === node.id);
            const saved = old >= 0 ? previous.progress![old] : undefined;
            const locked = inheritedLocks.get(index);
            if (!saved) {
              return {
                state: "waiting",
                round: 0,
                ...(locked ? { lockedEscalation: locked, gateReview: locked } : {}),
              };
            }
            const sameBot = previous.config.steps[old]!.targetBotId === steps[index]!.targetBotId;
            if (plan.reuse.includes(node.id)) {
              if (!sameBot) throw new HubError("project_revision_stale", 409);
              return { ...saved, reused: true };
            }
            const keep =
              from.mode !== "restart"
              && command.text === previous.text
              && sameBot
              && !before.changedNodes?.includes(node.id)
              && node.context !== "fresh"
              && (node.context === "continue"
                || (from.mode === "edit" && saved.issue === "interrupted" && previous.config.steps[old]!.instruction === steps[index]!.instruction));
            return {
              state: "waiting",
              round: from.mode === "node" && saved.state === "completed" ? saved.round + 1 : 0,
              ...(locked ? { lockedEscalation: locked, gateReview: locked } : {}),
              ...(keep && saved.conversationId
                ? { priorChat: saved.conversationId, priorRequest: saved.request ?? nodeRequest(previous.id, old, saved.round, previous.sequentialOrigin) }
                : {}),
            };
          });
          previous.supersededBy = id;
          previous.revision++;
          await this.write(base + previous.id, prior);
        }
        const outstanding = await this.unresolvedWorkInTransaction(project.conversationId);
        if (steps.some((_, index) => outstanding.has(protectedWorkKey(state.run!, index)))) {
          throw new HubError(PROJECT_DUPLICATE_ERROR, 409);
        }
        if (!isDraftSave) await this.write(snapshotPrefix + id, baseline);
      } else {
        const run = state.run;
        if (!run || run.ownerId !== userId || run.id !== id) throw new HubError("agent_workflow_run_not_found", 404);
        if (run.supersededBy || (command.action === "resume" && command.revision !== undefined && command.revision !== run.revision)) {
          throw new HubError("project_revision_stale", 409);
        }
        if (command.action === "decide") {
          // V1-13: `decide` unconditionally requires a verified interactive owner actor inside the transaction.
          const verifiedDevice = await assertHumanProjectDecisionDeviceInTransaction(
            this.store.db,
            userId,
            actor?.deviceId,
            Boolean(actor?.botProvenance),
          );
          const index = run.graph?.nodes.findIndex(node => node.id === command.nodeId) ?? -1;
          const pending = run.progress?.[index];
          const accepting =
            (run.state === "paused" && (run.issue === "approval_required" || run.issue === "approval_rejected"))
            || (isActive(run) && (!run.issue || run.issue === "approval_rejected"));
          if (!accepting || pending?.state !== "approval" || pending.round !== command.round || !run.graph || !run.progress) {
            throw new HubError("project_approval_stale", 409);
          }
          const { envelope } = buildNodeExecutionEnvelope({ ...run, graph: run.graph, progress: run.progress }, index);
          const worker = await resolveWorkerSnapshot(this.store, userId, run.config.steps[index]!.targetBotId, this.stateDir);
          const reviewedDigest = reviewedGateDigest(envelope.envelopeDigest, worker?.digest);
          if ((command.approve && !worker) || command.envelopeDigest !== reviewedDigest) {
            throw new HubError("project_approval_stale", 409);
          }
          if (!actor?.consumePresenceToken || !command.presenceToken) throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
          await actor.consumePresenceToken(
              computeGateDecisionActionDigest({
                projectId: project.id,
                runId: run.id,
                nodeId: command.nodeId,
                round: command.round,
                approve: command.approve,
                envelopeDigest: reviewedDigest,
              }),
            );
          const decidedAt = this.now();
          const retiredGateReview =
            pending.gateReview
              ? { ...pending.gateReview, retired: true }
              : pending.review?.messageId.startsWith("gate_")
                ? { ...pending.review.result, retired: true }
                : undefined;
          if (pending.review?.result.state === "pending") {
            interrupts.push({ sourceBotId: run.config.sourceBotId, requestId: pending.review.requestId });
          }
          const retiredTask = pending.review?.messageId.startsWith("gate_")
            ? { ...pending.review, result: { ...pending.review.result, retired: true } }
            : pending.review;
          const decidedBy = {
            kind: "human" as const,
            action: (command.approve ? "approve" : "reject") as "approve" | "reject",
            at: decidedAt,
            deviceId: verifiedDevice,
            receiptOutcome: (command.approve ? "pending" : "confirmed") as "pending" | "confirmed",
            envelopeDigest: reviewedDigest,
            workerDigest: worker?.digest,
          };
          await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [
            decidedAt,
            verifiedDevice,
            "project.gate_decided",
            JSON.stringify({
              projectId: project.id,
              runId: run.id,
              nodeId: command.nodeId,
              round: command.round,
              approve: command.approve,
              envelopeDigest: reviewedDigest,
              kind: "human",
            }),
          ]);
          if (command.approve) {
            await this.messages.handoffGuard(userId, project.conversationId, project.botId, guard)();
            const dispatchIntentId = nodeRequest(run.id, index, pending.round, run.sequentialOrigin);
            await this.write(dispatchIntentKey(dispatchIntentId), {
              projectId: project.id,
              runId: run.id,
              nodeId: command.nodeId,
              round: pending.round,
              envelopeDigest: reviewedDigest,
              decidedAt,
              actor: verifiedDevice,
            });
            const progress = run.progress.map((node, at) =>
              at === index
                ? {
                  ...node,
                  approved: true,
                  approvedBy: "owner",
                  approvedEnvelopeDigest: envelope.envelopeDigest,
                  dispatchIntentId,
                  lockedEscalation: undefined,
                  ...(retiredGateReview ? { gateReview: retiredGateReview } : {}),
                  ...(retiredTask ? { review: retiredTask } : {}),
                  decidedBy,
                  state: "waiting" as const,
                }
                : node,
            );
            const stillHasRejected = progress.some(item => item.state === "failed" && item.issue === "approval_rejected");
            state.run = {
              ...run,
              progress,
              revision: run.revision + 1,
              state: run.queued ? "queued" : "ready",
              issue: stillHasRejected && run.queued ? "approval_rejected" : undefined,
            };
          } else {
            // V1-08: Denial blocks only this node and its dependents; independent branches continue.
            const progress = run.progress.map((node, at) =>
              at === index
                ? {
                  ...node,
                  lockedEscalation: undefined,
                  ...(retiredGateReview ? { gateReview: retiredGateReview } : {}),
                  ...(retiredTask ? { review: retiredTask } : {}),
                  decidedBy,
                  state: "failed" as const,
                  issue: "approval_rejected",
                  finishedAt: decidedAt,
                }
                : node,
            );
            const forward = run.graph.edges.filter(edge => edge.relation !== "review_loop");
            const indexOf = (nodeId: string) => run.graph!.nodes.findIndex(n => n.id === nodeId);
            let propagated = true;
            while (propagated) {
              propagated = false;
              for (const [at, gNode] of run.graph.nodes.entries()) {
                const cur = progress[at]!;
                if (cur.state !== "waiting") continue;
                const deps = forward.filter(edge => edge.toNodeId === gNode.id);
                if (!deps.length) continue;
                const allDepsSettled = deps.every(edge => {
                  const p = progress[indexOf(edge.fromNodeId)]!;
                  return p.state === "completed" || p.state === "skipped" || isBranchRejection(p);
                });
                if (!allDepsSettled) continue;
                const rej = deps.filter(edge => isBranchRejection(progress[indexOf(edge.fromNodeId)]!));
                if (rej.some(edge => !edge.outcome && !edge.branch) || deps.every(edge => isBranchRejection(progress[indexOf(edge.fromNodeId)]!) || progress[indexOf(edge.fromNodeId)]!.state === "skipped")) {
                  progress[at] = inactiveBranch(cur, rej.length > 0, decidedAt);
                  propagated = true;
                }
              }
            }
            const hasQueued = progress.some(item => item.state === "queued");
            const hasWaiting = progress.some(item => item.state === "waiting");
            const hasApproval = progress.some(item => item.state === "approval");
            const nextState: Run["state"] = hasQueued
              ? "queued"
              : hasWaiting
                ? "ready"
                : hasApproval
                  ? "paused"
                  : "failed";
            const nextIssue = hasQueued
              ? "approval_rejected"
              : hasWaiting
                ? undefined
                : hasApproval
                  ? "approval_required"
                  : "approval_rejected";
            state.run = {
              ...run,
              state: nextState,
              queued: hasQueued,
              issue: nextIssue,
              revision: run.revision + 1,
              progress,
            };
            if (nextState === "failed") terminal = state.run;
          }
        } else if (command.action === "resume" && (run.state === "paused" || run.issue === "stopped")) {
          if (run.issue === "approval_required") throw new HubError("project_approval_required", 409);
          if (run.progress?.some(item => item.issue === "stop_unconfirmed")) throw new HubError("project_revision_busy", 409);
          await this.messages.handoffGuard(userId, project.conversationId, project.botId, guard)();
          const changed = projectFlow(run, await this.fingerprints(project)).changedNodes;
          if (changed?.length) throw new HubError("project_revision_required", 409);
          const progress = run.progress && resumeGraph(run.progress, this.now(), run.graph, run.issue === "stopped");
          const queued = progress ? progress.some(item => item.state === "queued") : run.queued;
          state.run = {
            ...run,
            progress,
            queued,
            state: queued ? "queued" : "ready",
            issue: undefined,
            finishedAt: undefined,
            artifacts: undefined,
            revision: run.revision + 1,
            ...(queued ? { queuedAt: this.now() } : {}),
          };
        } else if ((command.action === "stop" || command.action === "pause") && (isActive(run) || (command.action === "stop" && run.state === "paused"))) {
          const stop = command.action === "stop";
          const interrupt = stop || command.mode === "interrupt";
          if (!stop && run.issue && run.issue !== "pausing") throw new HubError("project_revision_busy", 409);
          if (!stop && interrupt && !run.progress) throw new HubError("project_interrupt_unavailable", 409);
          if (!stop && run.issue === "pausing" && (!interrupt || run.progress?.some(node => node.stoppingAt !== undefined))) return projectFlow(run);
          if (interrupt && run.progress?.some((item, idx) => isProtectedUnresolvedGate(run, item, idx))) {
            // V1-04: Stopping a run that holds an unresolved protected gate requires trusted interactive human authorization.
            await assertHumanProjectDecisionDeviceInTransaction(this.store.db, userId, actor?.deviceId, Boolean(actor?.botProvenance));
          }
          const progress = run.progress?.map((item, index): NodeRun => {
            if (item.state === "approval") {
              if (stop && item.review?.result.state === "pending") {
                interrupts.push({ sourceBotId: run.config.sourceBotId, requestId: item.review.requestId });
              }
              return item;
            }
            if (item.state !== "queued" && !(item.state === "paused" && item.queuedAt !== undefined && !item.finishedAt)) return item;
            if (interrupt) interrupts.push({ sourceBotId: run.config.sourceBotId, requestId: nodeRequest(run.id, index, item.round, run.sequentialOrigin) });
            if (interrupt && item.review?.result.state === "pending") {
              interrupts.push({ sourceBotId: run.config.sourceBotId, requestId: item.review.requestId });
            }
            return {
              ...item,
              state: "queued",
              issue: undefined,
              nextAt: this.now(),
              stoppingAt: interrupt ? this.now() : undefined,
              attention: interrupt ? undefined : item.attention,
            };
          });
          const draining = progress?.some(item => item.state === "queued");
          if (!progress && run.queued && stop) interrupts.push({ sourceBotId: run.config.sourceBotId, requestId: "handoff_" + run.id + "_" + run.step });
          state.run = {
            ...run,
            progress,
            revision: run.revision + 1,
            state: draining ? "queued" : stop ? "failed" : "paused",
            issue: draining ? (stop ? "stopping" : "pausing") : stop ? "stopped" : "manual_pause",
          };
          if (!draining && stop) terminal = state.run;
          else if (!draining) await this.queueReport(project.conversationId, state.run);
        }
      }
      if (terminal) terminal.finishedAt = this.now();
      await this.write(key, state);
      return projectFlow(state.run!);
    });
    if (this.stopTurn && interrupts.length) {
      await Promise.allSettled(
        interrupts.map(input =>
          this.messages.interruptHandoff(userId, project.conversationId, input, guard, (botId, conversation, message) =>
            this.stopTurn!(botId, conversation, userId, message),
          ),
        ),
      );
    }
    if (terminal) {
      const finished = await this.finishProjectRun(base + terminal.id, project.conversationId, terminal, project.folders[0]);
      this.onStateChanged?.(userId);
      return finished;
    }
    if (command) this.onStateChanged?.(userId);
    return result;
  }

  async tick() {
    const rows = await this.store.db.serial(() =>
      this.store.db.all<{ key: string }>(
        `SELECT key FROM meta WHERE key GLOB ? AND (json_extract(value,'$.run.state') IN ('ready','queued')
        OR (json_extract(value,'$.run.finishedAt') IS NOT NULL AND json_extract(value,'$.run.artifacts') IS NULL))`,
        [`${prefix}*`],
      ),
    );
    const active = new Set(rows.map(({ key }) => key));
    for (const key of this.waits.keys()) if (!active.has(key)) this.waits.delete(key);
    await Promise.all(rows.map(({ key }) => (this.locks.has(key) ? undefined : this.exclusive(key, () => this.advance(key)))));
    await this.flushReports();
    await this.settleSaReports();
    // Observe mode is optional and best-effort: it must never break workflow progress.
    await this.observeTick().catch(() => undefined);
  }

  private async finishProjectRun(key: string, conversationId: string, run: Run, folder?: string) {
    if (!folder) {
      const projects = await this.store.db.serial(() => workflowProjects(this.store, run.ownerId));
      folder = projects.find(project => project.conversationId === conversationId && project.botId === run.config.sourceBotId)?.folders[0];
    }
    const snapshotKey = snapshotPrefix + run.id;
    const baseline = await this.store.db.serial(() => this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [snapshotKey]));
    const artifacts = await persistProjectArtifacts(folder ?? "", projectFlow(run), run.finishedAt!, baseline && JSON.parse(baseline.value));
    const events: HubEvent[] = [];
    const flow = await this.store.db.transaction(async () => {
      const latest = await this.read(key);
      if (latest.run?.id !== run.id || latest.run.revision !== run.revision || latest.run.artifacts) return projectFlow(latest.run ?? run);
      // Per-node progress notes must never land after the run's final report: flush them first.
      await this.flushPendingProgressNote(conversationId, events);
      latest.run.artifacts = artifacts;
      if (run.issue !== "stopped") await this.store.db.run("DELETE FROM meta WHERE key=?", [snapshotKey]);
      await this.write(key, latest);
      await this.queueFinalReport(conversationId, latest.run, events);
      return projectFlow(latest.run);
    });
    if (events.length) this.store.emitCommitted(events);
    this.onStateChanged?.(run.ownerId);
    return flow;
  }

  /** A finished run is reported by the SuperAgent itself when it is online; otherwise the existing static report posts immediately. */
  private async queueFinalReport(conversationId: string, run: Run, events: HubEvent[]) {
    const key = `${saReportPrefix}${conversationId}:${run.id}:${run.revision}`;
    if (await this.store.db.get("SELECT 1 FROM meta WHERE key=?", [key])) return;
    const target = await this.store.db.get(
      `SELECT 1 FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id
      JOIN bots b ON m.member_id=b.id WHERE c.id=? AND c.owner_id=? AND c.hidden=0 AND c.archived=0 AND m.member_type='bot' AND b.id=? AND b.deleted_at IS NULL`,
      [conversationId, run.ownerId, run.config.sourceBotId],
    );
    if (!target) {
      await this.queueReport(conversationId, run);
      return;
    }
    const bot = await this.store.db.get<{ online: number }>("SELECT online FROM bots WHERE id=? AND deleted_at IS NULL", [run.config.sourceBotId]);
    if (!bot?.online) {
      await this.queueReport(conversationId, run);
      return;
    }
    const now = this.now();
    const workflowRef = await this.projectWorkflowRef(conversationId, run);
    const payload = finalReportPayload(run, now, workflowRef);
    const flow = projectFlow(run);
    const audit = buildRunAudit(flow);
    const clientMsgId = `projectsa_${digest(`${conversationId}:${run.id}:${run.revision}`).slice(0, 32)}`;
    let sent;
    try {
      sent = await this.store.sendMessageInTransaction(run.ownerId, { conversationId, clientMsgId, text: saReportPrompt(run, now, audit, flow), attachments: [], previewUrl: null });
    } catch {
      // Fall back to the durable static report when the SuperAgent chat cannot accept a turn.
      await this.queueReport(conversationId, run);
      return;
    }
    if (sent.duplicate) return;
    const promptMessageId = sent.message.id;
    // The internal prompt is a real queued Bot turn, hidden from the owner by the
    // existing personal-hidden marker (also suppresses pushes/search and the prompt queue).
    await this.store.db.run("INSERT OR IGNORE INTO message_deletions(user_id,message_id,deleted_at) VALUES(?,?,?)", [run.ownerId, promptMessageId, now]);
    await this.store.db.run("UPDATE push_outbox SET status='cancelled' WHERE status='pending' AND json_extract(payload_json,'$.messageId')=?", [promptMessageId]);
    const report: SaReport = {
      conversationId,
      source: run.config.sourceBotId,
      owner: run.ownerId,
      promptMessageId,
      createdAt: now,
      text: payload.text,
      ...(payload.runs ? { runs: payload.runs } : {}),
      ...(payload.workflowRef ? { workflowRef: payload.workflowRef } : {}),
      ...(audit.caveats.length ? { caveats: audit.caveats } : {}),
      ...(audit.ownerActions.length ? { ownerActions: audit.ownerActions } : {}),
    };
    await this.write(key, report);
    if (sent.event) events.push(sent.event);
  }

  /** Settles hidden SuperAgent report turns: a completed reply wins; failed or overdue turns fall back to the static report. */
  private async settleSaReports() {
    const rows = await this.store.db.serial(() =>
      this.store.db.all<{ key: string }>("SELECT key FROM meta WHERE key GLOB ? ORDER BY rowid", [`${saReportPrefix}*`]),
    );
    for (const { key } of rows) {
      let stop: { botId: string; conversationId: string; userId: string; messageId: string } | undefined;
      let event: HubEvent | undefined;
      try {
        event = await this.store.db.transaction(async () => {
          await this.admit();
          const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
          if (!row) return;
          const report: SaReport = JSON.parse(row.value);
          const replies = await this.store.db.all<{ id: string; status: string; blocks_json: string }>(
            "SELECT id,status,blocks_json FROM messages WHERE conversation_id=? AND reply_to=? AND author_id=? AND author_type='bot' AND status!='deleted' ORDER BY created_at DESC, id DESC",
            [report.conversationId, report.promptMessageId, report.source],
          );
          const completeReply = replies.find(reply => reply.status === "complete");
          if (completeReply) {
            let replyText = "";
            try {
              const blocks = JSON.parse(completeReply.blocks_json);
              if (Array.isArray(blocks)) replyText = blocksText(blocks);
            } catch {
              // A malformed reply body cannot mention any caveat; the Host checks still apply.
            }
            const caveats = report.caveats ?? [];
            const ownerActions = report.ownerActions ?? [];
            await this.store.db.run("DELETE FROM meta WHERE key=?", [key]);
            const noticeLines: string[] = [];
            if (shouldAppendOwnerActionNotice(ownerActions, replyText)) noticeLines.push(formatOwnerActionNotice(ownerActions));
            if (shouldAppendSaCaveatNotice(caveats, replyText)) noticeLines.push(formatSaCaveatNotice(caveats));
            if (!noticeLines.length) return;
            const notice = await this.store.publishBotMessageInTransaction(report.source, {
              conversationId: report.conversationId,
              replyTo: completeReply.id,
              blocks: [{ type: "text", text: noticeLines.join("\n"), silent: true }],
            });
            return notice.event;
          }
          const delivery = await this.store.db.get<{ status: string; dispatched: number }>(
            "SELECT status,dispatched FROM deliveries WHERE message_id=? AND bot_id=?", [report.promptMessageId, report.source]);
          const failed = replies.some(reply => reply.status === "error") || (delivery && ["failed", "cancelled"].includes(delivery.status));
          const expired = this.now() - report.createdAt >= PROJECT_SA_REPORT_TIMEOUT_MS;
          if (!failed && !expired) return;
          const target = await this.store.db.get(
            `SELECT 1 FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id
            JOIN bots b ON m.member_id=b.id WHERE c.id=? AND c.owner_id=? AND c.hidden=0 AND c.archived=0 AND m.member_type='bot' AND b.id=? AND b.deleted_at IS NULL`,
            [report.conversationId, report.owner, report.source],
          );
          if (!target) {
            await this.store.db.run("DELETE FROM meta WHERE key=?", [key]);
            return;
          }
          // Cancel an undelivered prompt so a late SuperAgent turn is skipped; stop one already dispatched.
          await this.store.db.run("UPDATE deliveries SET status='cancelled' WHERE message_id=? AND bot_id=? AND status='pending'", [report.promptMessageId, report.source]);
          if (delivery?.dispatched) stop = { botId: report.source, conversationId: report.conversationId, userId: report.owner, messageId: report.promptMessageId };
          const result = await this.store.publishBotMessageInTransaction(report.source, {
            conversationId: report.conversationId,
            blocks: [{
              type: "text",
              text: report.text,
              ...(report.runs?.length ? { workflowRuns: report.runs } : {}),
              ...(report.workflowRef ? { extra: { workflowRef: report.workflowRef } } : {}),
            }],
          });
          await this.store.db.run("DELETE FROM meta WHERE key=?", [key]);
          return result.event;
        });
      } catch {
        // Keep the durable pending record for the next tick; a transient failure must never drop the owner's report.
        continue;
      }
      if (stop && this.stopTurn) await this.stopTurn(stop.botId, stop.conversationId, stop.userId, stop.messageId).catch(() => undefined);
      if (event) this.store.emitCommitted([event]);
    }
  }

  /** Host-side observe scheduler: at most one read-only pass per enabled project when its interval elapsed. */
  private async observeTick() {
    if (!this.messages.trustedWorkspace) return;
    const rows = await this.store.db.serial(() => this.store.db.all<{ key: string; value: string }>(
      "SELECT key,value FROM meta WHERE key GLOB ?", ["projects:v1:*"]));
    if (!Array.isArray(rows)) return;
    const projects: { key: string; owner: string; project: Project }[] = [];
    for (const row of rows) {
      let project: Project;
      try {
        if (typeof row?.value !== "string") continue;
        const parsed = projectSchema.safeParse(JSON.parse(row.value));
        if (!parsed.success) continue;
        project = parsed.data;
      } catch {
        continue;
      }
      const conversation = await this.store.db.get<{ owner_id: string }>("SELECT owner_id FROM conversations WHERE id=?", [project.conversationId]);
      if (!conversation) continue;
      projects.push({ key: row.key, owner: conversation.owner_id, project });
    }
    const seen = new Set<string>();
    for (const entry of projects) {
      seen.add(entry.project.id);
      try {
        const passKey = observePassPrefix + entry.project.id;
        const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [passKey]);
        const enabled = !entry.project.archived && entry.project.observe?.enabled === true;
        if (!enabled) {
          if (row) await this.discardObservePass(JSON.parse(row.value) as ObservePass, "disabled");
          continue;
        }
        if (row) {
          await this.pollObservePass(JSON.parse(row.value) as ObservePass);
          continue;
        }
        await this.maybeStartObservePass(entry.owner, entry.key, entry.project);
      } catch (error) {
        await this.store.audit("project.observe-tick-failed", null, {
          projectId: entry.project.id,
          reason: error instanceof Error ? reportPreviewLine(error.message, 160) : "unknown",
        }).catch(() => undefined);
      }
    }
    const passes = await this.store.db.serial(() => this.store.db.all<{ key: string; value: string }>(
      "SELECT key,value FROM meta WHERE key GLOB ?", [`${observePassPrefix}*`]));
    for (const row of passes) {
      try {
        const pass = JSON.parse(row.value) as ObservePass;
        if (!seen.has(pass.projectId)) await this.discardObservePass(pass, "project_missing");
      } catch {
        await this.store.db.run("DELETE FROM meta WHERE key=?", [row.key]);
      }
    }
  }

  private async projectHasRunningWorkflows(conversationId: string) {
    const row = await this.store.db.get(
      `SELECT 1 FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.supersededBy') IS NULL
       AND json_extract(value,'$.run.state') IN ('ready','queued') LIMIT 1`,
      [`${prefix}${conversationId}:*`],
    );
    return Boolean(row);
  }

  private async markObserveRun(key: string, now: number): Promise<boolean> {
    return this.store.db.transaction(async () => {
      const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
      if (!row) return false;
      const parsed = projectSchema.safeParse(JSON.parse(row.value));
      if (!parsed.success || parsed.data.archived || parsed.data.observe?.enabled !== true) return false;
      await this.store.db.run("UPDATE meta SET value=json_set(value,'$.observe.lastRunAt',?) WHERE key=?", [now, key]);
      return true;
    });
  }

  private async maybeStartObservePass(owner: string, key: string, project: Project) {
    const observe = project.observe;
    if (!observe?.enabled) return;
    const interval = Math.max(PROJECT_OBSERVE_MIN_INTERVAL_MINUTES, observe.intervalMinutes ?? PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES);
    if (observe.lastRunAt !== undefined && this.now() - observe.lastRunAt < interval * 60_000) return;
    if (await this.projectHasRunningWorkflows(project.conversationId)) return;
    const observerBotId = observe.botId ?? project.approvalBotId ?? project.executorId;
    if (!observerBotId || !projectHasWorker(project, observerBotId) || observerBotId === project.botId) return;
    const bot = await this.store.db.get<{ online: number }>("SELECT online FROM bots WHERE id=? AND deleted_at IS NULL", [observerBotId]);
    if (!bot?.online) return;
    const now = this.now();
    const requestId = `handoff_observe_${digest(JSON.stringify([project.id, now])).slice(0, 32)}`;
    const pass: ObservePass = {
      owner,
      projectId: project.id,
      projectConversationId: project.conversationId,
      sourceBotId: project.botId,
      observerBotId,
      requestId,
      startedAt: now,
    };
    if (!await this.markObserveRun(key, now)) return;
    await this.write(observePassPrefix + project.id, pass);
    const anchorRow = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [observeChatPrefix + project.id]);
    let anchor: ObserveChatAnchor | undefined;
    try {
      const parsed = anchorRow ? JSON.parse(anchorRow.value) as ObserveChatAnchor : undefined;
      if (parsed && typeof parsed.requestId === "string" && typeof parsed.botId === "string") anchor = parsed;
    } catch {
      anchor = undefined;
    }
    try {
      const prompt = await this.observePrompt(owner, project);
      const receipt = await this.messages.handoff(owner, project.conversationId, {
        sourceBotId: project.botId,
        targetBotId: observerBotId,
        targetHostId: this.hostId,
        requestId,
        text: prompt,
      }, this.admit, `观察模式 · ${reportPreviewLine(stripWorkflowRunIds(project.name), 80)}`, anchor?.botId === observerBotId ? anchor.requestId : undefined);
      if (!receipt?.messageId || !receipt.conversationId) throw new Error("observe_handoff_receipt_missing");
      pass.targetConversationId = receipt.conversationId;
      pass.targetMessageId = receipt.messageId;
      await this.write(observePassPrefix + project.id, pass);
      if (anchor?.botId !== observerBotId) await this.write(observeChatPrefix + project.id, { requestId, botId: observerBotId } satisfies ObserveChatAnchor);
      // The internal prompt is a real queued Bot turn, hidden from the owner by the personal-hidden marker.
      await this.store.db.run("INSERT OR IGNORE INTO message_deletions(user_id,message_id,deleted_at) SELECT ?,id,? FROM messages WHERE id=?", [owner, now, receipt.messageId]);
      await this.store.db.run("UPDATE push_outbox SET status='cancelled' WHERE status='pending' AND json_extract(payload_json,'$.messageId')=?", [receipt.messageId]);
    } catch (error) {
      await this.store.db.run("DELETE FROM meta WHERE key=?", [observePassPrefix + project.id]);
      await this.store.audit("project.observe-discarded", observerBotId, {
        projectId: project.id, reason: "handoff_failed",
        detail: error instanceof Error ? reportPreviewLine(error.message, 160) : "unknown",
      }).catch(() => undefined);
    }
  }

  private async observePrompt(owner: string, project: Project): Promise<string> {
    const rows = await this.store.db.all<{ value: string }>("SELECT value FROM meta WHERE key GLOB ?", [`${prefix}${project.conversationId}:*`]);
    const runs: Run[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value) as RecordState;
        const run = parsed.run;
        if (run && run.ownerId === owner && run.config && run.state && run.state !== "draft") runs.push(run);
      } catch {
        // Optional context only: a malformed historical run never blocks observe.
      }
    }
    runs.sort((left, right) => (right.finishedAt ?? right.createdAt ?? 0) - (left.finishedAt ?? left.createdAt ?? 0));
    const runLines = runs.slice(0, 8).map(run => {
      const name = hasSecretLikeContent(run.config.name) ? "工作流" : reportPreviewLine(stripWorkflowRunIds(run.config.name), 60);
      const progress = run.progress ?? run.sequential ?? [];
      const nodes = run.graph?.nodes ?? [];
      const failed = progress.flatMap((node, index) => {
        if (node.state !== "failed" && !node.issue) return [];
        const title = reportPreviewLine(nodes[index]?.title ?? `步骤 ${index + 1}`, 40);
        return [`${title}${node.issue ? `（${nodeIssueLabel[node.issue] ?? node.issue}）` : ""}`];
      });
      const state = run.issue ? `${run.state}/${run.issue}` : run.state;
      return `- 「${name}」状态 ${state}${failed.length ? `，异常节点：${failed.slice(0, 4).join("、")}` : ""}${run.finishedAt ? `，结束时间 ${new Date(run.finishedAt).toISOString()}` : ""}`;
    });
    const folders = project.folders.map(folder => `- ${folder}`).join("\n");
    return [
      "[内部任务 · 观察模式 · 只读]",
      "你是本工程的观察 Bot。这次是宿主触发的隐藏只读观察，用户不会看到本条指令。你只提出建议，绝不执行任何改动、派发工作流或任务。",
      `工程：${hasSecretLikeContent(project.name) ? "工程" : project.name}`,
      "工程目录（第一个是工作目录，其余仅供参考）：",
      folders,
      ...(runLines.length ? ["", "最近工作流（仅供参考）：", ...runLines] : ["", "最近工作流：暂无记录"]),
      "",
      "请只使用只读工具检查工程，例如读取文件、rg/grep/find、`git status`、`git log`、`git diff`；如果已有只读的测试报告文件，可以读取它。禁止编辑、创建或删除文件，禁止运行会修改状态或写文件的命令（包括安装依赖、构建、运行测试、提交或推送），禁止提问、审批或调用任何会改变状态的工具。",
      "请检查：git 状态与最近提交、失败的测试（只在有便宜且只读证据时）、TODO/FIXME、未完成或失败的工作流、陈旧或失败的运行。",
      "只输出一个严格 JSON 数组（不要 Markdown 代码块、不要任何解释文字），最多 5 项，每项恰好包含字符串字段 title、why、proposedPlan：",
      '[{"title":"...","why":"...","proposedPlan":"..."}]',
      "没有值得提出的建议时输出 []。不要执行任何建议，不要写任何文件，不要启动或修改工作流。",
    ].join("\n");
  }

  private async pollObservePass(pass: ObservePass) {
    if (this.now() - pass.startedAt >= PROJECT_OBSERVE_PASS_TIMEOUT_MS) {
      await this.discardObservePass(pass, "timeout");
      return;
    }
    let response;
    try {
      response = await this.messages.waitHandoff(pass.owner, pass.projectConversationId,
        { sourceBotId: pass.sourceBotId, requestId: pass.requestId }, this.admit, true);
    } catch (error) {
      if (error instanceof HubError && error.code === "agent_handoff_not_found") await this.discardObservePass(pass, "missing");
      return;
    }
    if (response.attention) {
      await this.discardObservePass(pass, "question");
      return;
    }
    if (response.status === "pending") return;
    if (response.status !== "completed") {
      await this.discardObservePass(pass, "failed");
      return;
    }
    if (response.truncated) {
      await this.discardObservePass(pass, "truncated");
      return;
    }
    const check = await inspectHandoffActivity(this.store, pass.owner, pass.projectConversationId, pass.sourceBotId, pass.requestId, this.messages, this.admit);
    if (!check.ok) {
      await this.discardObservePass(pass, "read_only_violation", check.reason);
      return;
    }
    const suggestions = parseObserveSuggestions(response.text);
    if (!suggestions) {
      await this.discardObservePass(pass, "invalid_json");
      return;
    }
    await this.finishObservePass(pass, suggestions);
  }

  private async discardObservePass(pass: ObservePass, reason: string, detail?: string) {
    const passKey = observePassPrefix + pass.projectId;
    await this.store.db.run("DELETE FROM meta WHERE key=?", [passKey]);
    if (pass.targetMessageId) {
      const delivery = await this.store.db.get<{ status: string; dispatched: number }>(
        "SELECT status,dispatched FROM deliveries WHERE message_id=? AND bot_id=?", [pass.targetMessageId, pass.observerBotId]);
      await this.store.db.run("UPDATE deliveries SET status='cancelled' WHERE message_id=? AND bot_id=? AND status='pending'", [pass.targetMessageId, pass.observerBotId]);
      if (delivery?.dispatched && this.stopTurn && pass.targetConversationId) {
        await this.stopTurn(pass.observerBotId, pass.targetConversationId, pass.owner, pass.targetMessageId).catch(() => undefined);
      }
    }
    await this.store.audit("project.observe-discarded", pass.observerBotId, {
      projectId: pass.projectId,
      reason,
      ...(detail ? { detail: reportPreviewLine(detail, 200) } : {}),
    }).catch(() => undefined);
  }

  private async finishObservePass(pass: ObservePass, suggestions: readonly ObserveSuggestion[]) {
    const historyKey = observeHistoryPrefix + pass.projectId;
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [historyKey]);
    let history: ObserveSuggestionHistoryEntry[] = [];
    try {
      const parsed: unknown = row ? JSON.parse(row.value) : [];
      if (Array.isArray(parsed)) {
        history = parsed.filter((item): item is ObserveSuggestionHistoryEntry =>
          Boolean(item) && typeof item === "object" && typeof (item as ObserveSuggestionHistoryEntry).hash === "string"
          && typeof (item as ObserveSuggestionHistoryEntry).title === "string" && typeof (item as ObserveSuggestionHistoryEntry).at === "number")
          .slice(-OBSERVE_SUGGESTION_HISTORY_LIMIT);
      }
    } catch {
      history = [];
    }
    const fresh = filterNewObserveSuggestions(suggestions, history.map(item => item.hash));
    const passKey = observePassPrefix + pass.projectId;
    if (!fresh.length) {
      await this.store.db.run("DELETE FROM meta WHERE key=?", [passKey]);
      await this.store.audit("project.observe-no-new", pass.observerBotId, { projectId: pass.projectId }).catch(() => undefined);
      return;
    }
    const messageId = `msg_observe_${digest(pass.requestId).slice(0, 40)}`;
    let event: HubEvent | undefined;
    try {
      event = await this.store.db.transaction(async () => {
        const existing = await this.store.db.get("SELECT 1 FROM messages WHERE id=?", [messageId]);
        const published = existing
          ? undefined
          : await this.store.publishBotMessageInTransaction(pass.sourceBotId, {
              id: messageId,
              conversationId: pass.projectConversationId,
              blocks: [{ type: "text", text: formatObserveSuggestionMessage(fresh) }],
            });
        const now = this.now();
        const next = [
          ...history,
          ...fresh.map(suggestion => ({
            hash: observeSuggestionTitleHash(suggestion.title),
            title: suggestion.title,
            at: now,
          })),
        ].slice(-OBSERVE_SUGGESTION_HISTORY_LIMIT);
        await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [historyKey, JSON.stringify(next)]);
        await this.store.db.run("DELETE FROM meta WHERE key=?", [passKey]);
        return published?.event;
      });
      if (event) this.store.emitCommitted([event]);
    } catch (error) {
      await this.discardObservePass(pass, "delivery_failed", error instanceof Error ? error.message : undefined);
    }
  }

  private async projectWorkflowRef(conversationId: string, run: Run): Promise<WorkflowRef | undefined> {
    if (run.createdAt === undefined || !run.ownerId) return undefined;
    const projects = await workflowProjects(this.store, run.ownerId);
    const project = projects.find(item => item.conversationId === conversationId && item.botId === run.config.sourceBotId);
    return project ? workflowRefForRun(project.id, run) : undefined;
  }

  private async queueProgress(conversationId: string, previous: Run, run: Run) {
    const { graph, progress } = run;
    if (!graph || !progress || run.createdAt === undefined) return;
    const first = !run.startReported && isActive(run) && run.issue !== "pausing" && run.issue !== "stopping"
      ? progress.findIndex(projectNodeRunning) : -1;
    const completed = progress.flatMap((node, index) => {
      if (node.state !== "completed" || previous.progress?.[index]?.state !== "queued" || node.reused) return [];
      const start = node.startedAt ?? node.submittedAt;
      if (start === undefined || node.finishedAt === undefined) return [];
      const end = node.finishedAt;
      const parallel = progress.some(peer => {
        if (peer === node || peer.reused) return false;
        const peerStart = peer.startedAt ?? peer.submittedAt;
        return peerStart !== undefined && peerStart < end && (peer.finishedAt ?? Infinity) > start;
      });
      return parallel ? [index] : [];
    });
    if (first < 0 && !completed.length) return;
    const safe = (text: string, fallback: string) => hasSecretLikeContent(text) ? fallback : text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
    const title = (index: number) => safe(graph.nodes[index]!.title, `步骤 ${index + 1}`);
    const heading = `工作流更新 · 「${safe(run.config.name, "工作流")}」`;
    const key = reportPrefix + conversationId + ":progress";
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
    const report: Report = row ? JSON.parse(row.value) : {
      conversationId, source: run.config.sourceBotId, owner: run.ownerId, entries: [], standalone: true,
      due: this.now() + (first >= 0 ? 0 : 2500),
    };
    if (first >= 0) {
      run.startReported = true;
      const active = progress.filter(projectNodeRunning).length;
      const more = active > 1 ? `等 ${active} 个节点并行执行` : "";
      report.entries.push(`${heading}运行中 · 「${title(first)}」${more}`);
    }
    for (const index of completed) report.entries.push(`${heading} · 「${title(index)}」已完成`);
    const workflowRef = await this.projectWorkflowRef(conversationId, run);
    if (workflowRef) report.workflowRef = workflowRef;
    await this.write(key, report);
  }

  private async queueGateReports(conversationId: string, previous: Run, run: Run) {
    if (!run.graph || !run.progress || run.createdAt === undefined) return;
    for (const [index, node] of run.progress.entries()) {
      const before = previous.progress?.[index];
      const decision = node.decidedBy;
      const autoApprove = decision?.kind === "reviewer-auto" && decision.action === "approve"
        && (before?.round !== node.round || before.decidedBy?.at !== decision.at);
      const autoDeny = decision?.kind === "reviewer-auto" && decision.action === "reject"
        && (before?.round !== node.round || before.decidedBy?.at !== decision.at);
      const waiting = node.state === "approval" && node.gateReview?.state !== "pending"
        && (before?.state !== "approval" || before.round !== node.round || before.gateReview?.state === "pending");
      if (!autoApprove && !autoDeny && !waiting) continue;
      const { id: nodeId, title } = run.graph.nodes[index]!;
      const label = hasSecretLikeContent(title) ? `步骤 ${index + 1}` : title;
      const name = hasSecretLikeContent(run.config.name) ? "工作流" : `工作流「${run.config.name}」`;
      const riskLevel = node.gateReview?.riskLevel ?? node.review?.result.riskLevel;
      let text: string;
      let silent = false;
      if (autoApprove) {
        silent = true;
        text = formatAutoApprovalAuditLine({
          outcome: "allow",
          riskLevel,
          target: label,
          rationale: decision?.reason ?? "允许派发",
          hasSecret: hasSecretLikeContent,
        });
      } else if (autoDeny) {
        silent = true;
        text = formatAutoApprovalAuditLine({
          outcome: "deny",
          riskLevel,
          target: label,
          rationale: decision?.reason ?? "已拒绝派发",
          hasSecret: hasSecretLikeContent,
        });
      } else {
        const pausePrefix = run.issue === "approval_required" ? `⏸ ${name}已暂停待处理 · ` : "";
        const escalatedAudit =
          node.gateReview?.state === "escalate"
            ? ` · ${formatAutoApprovalAuditLine({
                outcome: "escalate",
                riskLevel: node.gateReview.riskLevel,
                rationale: node.gateReview.reason,
                hasSecret: hasSecretLikeContent,
              })}`
            : "";
        text = `${pausePrefix}待你审批：${label}${escalatedAudit}`;
      }
      const report: Report = {
        conversationId,
        source: run.config.sourceBotId,
        owner: run.ownerId,
        due: this.now(),
        standalone: true,
        ...(silent ? { silent: true } : {}),
        entries: [text.replace(/[\r\n\u2028\u2029]+/g, " ")],
        ...(waiting ? { runs: [{ id: run.id, revision: run.revision, gate: { nodeId, round: node.round } }] } : {}),
      };
      await this.write(`${reportPrefix}${conversationId}:${run.id}:${run.revision}:${index}`, report);
    }
  }

  private async queueCardReports(conversationId: string, previous: Run, run: Run) {
    if (run.createdAt === undefined || run.reviewer?.mode !== "auto") return;
    const nodes = run.progress ?? run.sequential;
    const priorNodes = previous.progress ?? previous.sequential;
    if (!nodes) return;
    for (const [index, node] of nodes.entries()) {
      const before = priorNodes?.[index];
      const rawTitle = run.graph?.nodes[index]?.title ?? `步骤 ${index + 1}`;
      const label = hasSecretLikeContent(rawTitle) ? `步骤 ${index + 1}` : rawTitle;

      for (const record of node.cardDecisions ?? []) {
        if (record.actor !== "reviewer-auto" || record.review?.state !== "allow") continue;
        if (record.receiptOutcome !== "pending" && record.receiptOutcome !== "confirmed") continue;
        const alreadyReported = before?.cardDecisions?.some(
          item => item.requestId === record.requestId && item.actor === "reviewer-auto" && item.review?.state === "allow",
        );
        if (alreadyReported) continue;
        const text = formatAutoApprovalAuditLine({
          outcome: "allow",
          riskLevel: record.review.riskLevel,
          target: label,
          rationale: record.reason ?? record.review.reason,
          hasSecret: hasSecretLikeContent,
        });
        await this.write(`${reportPrefix}${conversationId}:card:${run.id}:${index}:${node.round}:${record.requestId}:allow`, {
          conversationId,
          source: run.config.sourceBotId,
          owner: run.ownerId,
          due: this.now(),
          standalone: true,
          silent: true,
          entries: [text.replace(/[\r\n\u2028\u2029]+/g, " ")],
        } satisfies Report);
      }

      const rev = node.review;
      if (!rev || rev.messageId.startsWith("gate_") || rev.result.retired || rev.reconciling) continue;
      if (rev.result.state === "deny") {
        const sameDeny =
          before?.review?.messageId === rev.messageId
          && before.review.version === rev.version
          && before.review.result.state === "deny";
        if (!sameDeny) {
          const text = formatAutoApprovalAuditLine({
            outcome: "deny",
            riskLevel: rev.result.riskLevel,
            target: label,
            rationale: rev.result.reason,
            hasSecret: hasSecretLikeContent,
          });
          await this.write(`${reportPrefix}${conversationId}:card:${run.id}:${index}:${node.round}:${rev.messageId}:deny`, {
            conversationId,
            source: run.config.sourceBotId,
            owner: run.ownerId,
            due: this.now(),
            standalone: true,
            silent: true,
            entries: [text.replace(/[\r\n\u2028\u2029]+/g, " ")],
          } satisfies Report);
        }
      } else if (rev.result.state === "escalate") {
        const sameEscalate =
          before?.review?.messageId === rev.messageId
          && before.review.result.state === "escalate"
          && !before.review.reconciling;
        if (!sameEscalate) {
          const text = formatAutoApprovalAuditLine({
            outcome: "escalate",
            riskLevel: rev.result.riskLevel,
            target: label,
            rationale: rev.result.reason,
            hasSecret: hasSecretLikeContent,
          });
          await this.write(`${reportPrefix}${conversationId}:card:${run.id}:${index}:${node.round}:${rev.messageId}:escalate`, {
            conversationId,
            source: run.config.sourceBotId,
            owner: run.ownerId,
            due: this.now(),
            standalone: true,
            entries: [text.replace(/[\r\n\u2028\u2029]+/g, " ")],
          } satisfies Report);
        }
      }
    }
  }

  private async queueReport(conversationId: string, run: Run) {
    const key = reportPrefix + conversationId;
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
    const report: Report = row ? JSON.parse(row.value) : { conversationId, source: run.config.sourceBotId, owner: run.ownerId, entries: [], due: this.now() + 3000 };
    const groupedStop = run.issue === "stopped" && (run.sequentialOrigin || !run.graph) && !run.queued && report.entries.length > 0;
    report.completed = (report.completed ?? 0) + Number(run.state === "completed");
    report.entries.push(reportEntry(run, this.now()));
    if (run.artifacts && (report.runs?.length ?? 0) < 128) (report.runs ??= []).push({ id: run.id, revision: run.revision });
    const workflowRef = await this.projectWorkflowRef(conversationId, run);
    if (workflowRef) report.workflowRef = workflowRef;
    if ((run.state !== "completed" && !groupedStop) || report.entries.length >= 12) report.due = this.now();
    await this.write(key, report);
  }

  /** Publishes one queued report record (caller already deleted its meta key and admitted the turn). */
  private async publishReport(report: Report): Promise<HubEvent | undefined> {
    const target = await this.store.db.get(
      `SELECT 1 FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id
      JOIN bots b ON m.member_id=b.id WHERE c.id=? AND c.owner_id=? AND c.hidden=0 AND c.archived=0 AND m.member_type='bot' AND b.id=? AND b.deleted_at IS NULL`,
      [report.conversationId, report.owner, report.source],
    );
    if (!target) return;
    const summary = report.entries.length === 1 ? "工作流更新 · 1" : `工作流更新 · ${report.completed ?? 0} 已完成 / 共 ${report.entries.length} 条`;
    const text = report.standalone ? report.entries.join("\n") : [...report.entries, `${summary}｜在工程对话上方打开「工作流」，查看「产物」或处理待办。`].join("\n\n");
    const result = await this.store.publishBotMessageInTransaction(report.source, {
      conversationId: report.conversationId,
      blocks: [{
        type: "text",
        text,
        ...(report.silent ? { silent: true } : {}),
        ...(report.runs?.length ? { workflowRuns: report.runs } : {}),
        ...(report.workflowRef ? { extra: { workflowRef: report.workflowRef } } : {}),
      }],
    });
    return result.event;
  }

  /** Flushes a pending per-node progress note for this conversation before the run's final report. */
  private async flushPendingProgressNote(conversationId: string, events: HubEvent[]) {
    const key = `${reportPrefix}${conversationId}:progress`;
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
    if (!row) return;
    const report: Report = JSON.parse(row.value);
    await this.store.db.run("DELETE FROM meta WHERE key=?", [key]);
    await this.admit();
    const event = await this.publishReport(report);
    if (event) events.push(event);
  }

  private async flushReports() {
    const rows = await this.store.db.serial(() =>
      this.store.db.all<{ key: string }>("SELECT key FROM meta WHERE key GLOB ? AND json_extract(value,'$.due')<=? ORDER BY json_extract(value,'$.due'), rowid", [reportPrefix + "*", this.now()]),
    );
    for (const { key } of rows) {
      if (!key.startsWith(reportPrefix)) continue;
      const event = await this.store.db.transaction(async () => {
        await this.admit();
        const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
        if (!row) return;
        const report: Report = JSON.parse(row.value);
        if (report.due > this.now()) return;
        await this.store.db.run("DELETE FROM meta WHERE key=?", [key]);
        return this.publishReport(report);
      });
      if (event) this.store.emitCommitted([event]);
    }
  }

  private async advance(key: string) {
    if (this.working.has(key)) return;
    this.working.add(key);
    try {
      let { run } = await this.store.db.serial(() => this.read(key));
      if (!run) return;
      const conversationId = key.slice(prefix.length).split(":", 1)[0]!;
      const step = run.config.steps[run.step]!;
      if (run.finishedAt !== undefined && !run.artifacts) {
        await this.finishProjectRun(key, conversationId, run);
        return;
      }
      if (!isActive(run)) return;
      const identity = { sourceBotId: run.config.sourceBotId, requestId: `handoff_${run.id}_${run.step}` };
      const patch = async (updates: Partial<Run>) => {
        const terminal = await this.store.db.transaction(async () => {
          const latest = await this.read(key);
          if (latest.run?.id !== run!.id || latest.run.revision !== run!.revision) return;
          latest.run = { ...run!, ...updates, revision: run!.revision + 1 };
          if (run!.createdAt !== undefined && (updates.state === "completed" || updates.state === "failed")) latest.run.finishedAt = this.now();
          await this.queueProgress(conversationId, run!, latest.run);
          await this.write(key, latest);
          await this.queueGateReports(conversationId, run!, latest.run);
          await this.queueCardReports(conversationId, run!, latest.run);
          if (run!.createdAt !== undefined && updates.state === "paused" && updates.issue !== "approval_required") {
            await this.queueReport(conversationId, latest.run);
          }
          if (latest.run.finishedAt !== undefined) return latest.run;
        });
        this.onStateChanged?.(run!.ownerId);
        if (terminal) await this.finishProjectRun(key, conversationId, terminal);
      };
      const guard = async () => {
        await this.admit();
        const latest = (await this.read(key)).run;
        if (latest?.id !== run!.id || latest.revision !== run!.revision) throw new HubError("agent_workflow_changed", 409);
      };
      try {
        if (run.createdAt === undefined && run.state === "ready") await this.store.db.serial(() => this.checkNetworkWorkflow(run!.ownerId, run!.config));
        if (run.graph && run.progress) {
          const advanceProjectGraph = projectDispatcher(this.store, run.loans);
          const persistRefusal = async (index: number, refused: NodeRun) => {
            const committed = await this.store.db.transaction(async () => {
              const latest = await this.read(key);
              const current = latest.run;
              const live = current?.progress?.[index];
              if (!current?.progress || current.id !== run!.id || current.supersededBy || live?.state !== "waiting"
                || live.round !== refused.round || live.dispatchIntentId !== refused.dispatchIntentId) return;
              current.progress[index] = { ...live, state: "failed", issue: PROJECT_DUPLICATE_ERROR, finishedAt: refused.finishedAt };
              current.revision++;
              await this.write(key, latest);
              return current;
            });
            if (committed && committed.revision === run!.revision + 1) run = committed;
          };
          const currentProjectLookup = async () =>
            (await workflowProjects(this.store, run!.ownerId)).find(
              project => !project.archived && project.conversationId === conversationId && project.botId === run!.config.sourceBotId,
            );
          const ownerProject = await this.store.db.serial(currentProjectLookup);
          const checkDuplicate = async (index: number, inTransaction: boolean, progress: NodeRun[]) => {
            if (!ownerProject) return;
            const check = () => this.checkDuplicateInTransaction(conversationId, run!, index, progress);
            return inTransaction ? check() : this.store.db.serial(check);
          };
          const authorizeDispatch = async (index: number, inTransaction: boolean) => {
            const check = async () => {
              await guard();
              const current = await currentProjectLookup();
              const node = run!.progress![index]!;
              const proof = node.review;
              const workerId = run!.config.steps[index]!.targetBotId;
              if (!current || !projectHasExecutionWorker(current, workerId)
                || node.dispatchIntentId !== nodeRequest(run!.id, index, node.round, run!.sequentialOrigin)) return false;
              const worker = await resolveWorkerSnapshot(this.store, run!.ownerId, workerId, this.stateDir);
              if (!worker) return false;
              if (node.decidedBy?.kind === "human") {
                return node.decidedBy.workerDigest === worker.digest
                  && node.decidedBy.envelopeDigest === reviewedGateDigest(node.approvedEnvelopeDigest, worker.digest);
              }
              return !!proof && proof.result.state === "allow" && proof.version === node.round
                && current.approvalBotId === proof.reviewer && effectiveProjectGateMode(current) === "auto"
                && (current.policyGeneration ?? 0) === (proof.policyGeneration ?? 0)
                && proof.envelopeDigest === node.approvedEnvelopeDigest
                && worker.digest === proof.workerDigest && worker.permission === proof.workerPermission;
            };
            return inTransaction ? check() : this.store.db.serial(check);
          };
          let updates = await advanceProjectGraph(
            { ...run, graph: run.graph, progress: run.progress },
            conversationId,
            this.messages,
            guard,
            this.now(),
            AGENT_WORKFLOW_STEP_DEADLINE_MS,
            authorizeDispatch,
            checkDuplicate,
            persistRefusal,
          );
          const baseProgress = updates?.progress ?? run.progress;
          const drainingOrHardPause = run.issue === "pausing" || run.issue === "stopping";
          const needsCardReview = Boolean(
            updates
            && !drainingOrHardPause
            && run.reviewer
            && baseProgress.some((node, index) => node.attention && node.state === "queued" && node !== run!.progress![index]),
          );
          const runGateMode = run.reviewer?.gateMode ?? "manual";
          const needsGateReview = Boolean(
            !drainingOrHardPause
            && run.reviewer
            && runGateMode !== "manual"
            && baseProgress.some(
              (node, index) =>
                node.state === "approval"
                && !node.approved
                && !run!.graph!.nodes[index]?.humanGate
                && !node.lockedEscalation
                && node.gateReview?.state !== "escalate"
                && node.gateReview?.state !== "deny"
                && (!node.review || (node.review.result.state === "pending" && !node.review.result.retired)),
            ),
          );
          let reviewChanged = false;
          if (needsCardReview || needsGateReview) {
            const reviewer = run.reviewer!;
            const matchingProject = async () => {
              const found = await currentProjectLookup();
              if (!found || found.approvalBotId !== reviewer.id) return undefined;
              if ((found.policyGeneration ?? 0) !== (reviewer.policyGeneration ?? 0)) return undefined;
              return found;
            };
            const project = await this.store.db.serial(matchingProject);
            const reviewed = baseProgress.slice();
            let autoGateCommitted = false;
            if (!project) {
              for (const [index, node] of reviewed.entries()) {
                if (node.state === "approval" && !node.approved && (node.review?.result.state === "pending" || !node.gateReview)) {
                  const escalated = {
                    state: "escalate" as const,
                    bot: node.review?.result.bot ?? "审批员",
                    reason: "工程审批设置已变更，转交你处理。",
                  };
                  reviewed[index] = {
                    ...node,
                    lockedEscalation: escalated,
                    gateReview: escalated,
                    ...(node.review ? { review: { ...node.review, result: escalated } } : {}),
                  };
                  reviewChanged = true;
                }
              }
            } else {
              const reviewGuard = async () => {
                await guard();
                if (!await matchingProject()) throw new HubError("project_approval_stale", 409);
              };
              const gateDecisionsToCommit: Array<{
                index: number;
                next: NonNullable<Awaited<ReturnType<typeof reviewProjectGate>>>;
                decidedAt: number;
                targetBotId: string;
              }> = [];
              await Promise.all(
                reviewed.map(async (node, index) => {
                  const nodeStep = run!.config.steps[index]!;
                  if (needsCardReview && node.attention && node.state === "queued" && node !== run!.progress![index] && project.approvalMode === reviewer.mode) {
                    let updatedCardDecisions = node.cardDecisions;
                    const graphNodeForCard = run!.graph?.nodes[index];
                    const next = await reviewProjectCard({
                      project,
                      owner: run!.ownerId,
                      runId: run!.id,
                      index,
                      node,
                      botId: nodeStep.targetBotId,
                      host: nodeStep.targetHostId,
                      store: this.store,
                      messages: this.messages,
                      now: this.now(),
                      deliver: this.deliverReview,
                      stateDir: this.stateDir,
                      isActionInFlight: this.isActionInFlight,
                      onCardDecision: (record: ProjectCardDecisionRecord) => {
                        updatedCardDecisions = upsertCardDecisionRecord(updatedCardDecisions, record);
                      },
                      planContext: {
                        goal: run!.text,
                        nodeId: graphNodeForCard?.id,
                        nodeTitle: graphNodeForCard?.title,
                        instruction: nodeStep.instruction,
                        acceptance: graphNodeForCard?.acceptance,
                      },
                      guard: reviewGuard,
                    });
                    if (JSON.stringify(next) !== JSON.stringify(node.review) || updatedCardDecisions !== node.cardDecisions) {
                      reviewed[index] = {
                        ...node,
                        review: next,
                        ...(updatedCardDecisions ? { cardDecisions: updatedCardDecisions } : {}),
                        attention: { ...node.attention, reconciling: next?.reconciling },
                      };
                      reviewChanged = true;
                    }
                  } else if (
                    needsGateReview
                    && node.state === "approval"
                    && !node.approved
                    && !run!.graph!.nodes[index]?.humanGate
                    && (!node.review || node.review.result.state === "pending")
                  ) {
                    const alreadyLocked =
                      Boolean(node.lockedEscalation)
                      || node.gateReview?.state === "escalate"
                      || node.gateReview?.state === "deny"
                      || node.review?.result.state === "escalate"
                      || node.review?.result.state === "deny";
                    if (alreadyLocked) return;
                    const graphNode = run!.graph!.nodes[index]!;
                    const decidedAt = this.now();
                    const { envelope } = buildNodeExecutionEnvelope({ ...run!, graph: run!.graph!, progress: reviewed }, index);
                    const next = await reviewProjectGate({
                      project,
                      owner: run!.ownerId,
                      runId: run!.id,
                      index,
                      nodeId: graphNode.id,
                      envelope,
                      humanGate: graphNode.humanGate,
                      node,
                      botId: nodeStep.targetBotId,
                      host: nodeStep.targetHostId,
                      store: this.store,
                      messages: this.messages,
                      now: decidedAt,
                      stateDir: this.stateDir,
                      guard: reviewGuard,
                    });
                    const liveGateMode = effectiveProjectGateMode(project);
                    if (liveGateMode === "auto" && reviewer.gateMode === "auto" && (next?.result.state === "allow" || next?.result.state === "deny")) {
                      gateDecisionsToCommit.push({ index, next, decidedAt, targetBotId: nodeStep.targetBotId });
                    } else if (JSON.stringify(next) !== JSON.stringify(node.review)) {
                      reviewed[index] = {
                        ...node,
                        review: next,
                        ...(next ? { gateReview: next.result, ...(next.result.state === "escalate" ? { lockedEscalation: next.result } : {}) } : {}),
                      };
                      reviewChanged = true;
                    }
                  }
                }),
              );

              // V1-07: Atomic final gate authorization transaction comparing policyGeneration, worker snapshot,
              // envelopeDigest, and round, persisting decision + unique dispatchIntentId BEFORE delivery!
              if (gateDecisionsToCommit.length) {
                const committedRun = await this.store.db.transaction(async () => {
                  await this.admit();
                  const latestState = await this.read(key);
                  if (latestState.run?.id !== run!.id || latestState.run.revision !== run!.revision) return undefined;
                  const liveProject = await matchingProject();
                  const txProgress = reviewed.slice();
                  for (const { index, next, decidedAt, targetBotId } of gateDecisionsToCommit) {
                    const currentNode = txProgress[index]!;
                    if (currentNode.state !== "approval" || currentNode.approved || currentNode.round !== next.version || currentNode.lockedEscalation) {
                      continue;
                    }
                    const liveWorker = await resolveWorkerSnapshot(this.store, run!.ownerId, targetBotId, this.stateDir);
                    const { envelope: liveEnvelope } = buildNodeExecutionEnvelope(
                      { ...latestState.run, graph: latestState.run.graph!, progress: txProgress },
                      index,
                    );
                    const valid =
                      Boolean(liveProject)
                      && latestState.run.config.steps[index]?.targetBotId === targetBotId
                      && liveProject!.approvalBotId === next.reviewer
                      && effectiveProjectGateMode(liveProject!) === "auto"
                      && (liveProject!.policyGeneration ?? 0) === (next.policyGeneration ?? 0)
                      && Boolean(liveWorker)
                      && liveWorker!.permission === next.workerPermission
                      && liveWorker!.digest === next.workerDigest
                      && liveEnvelope.envelopeDigest === next.envelopeDigest;
                    if (!valid) {
                      const escalated = {
                        state: "escalate" as const,
                        bot: next.result.bot,
                        reason: "审批期间策略、Bot 权限或派发内容发生变化，已转交人工确认。",
                      };
                      txProgress[index] = {
                        ...currentNode,
                        lockedEscalation: escalated,
                        gateReview: escalated,
                        review: { ...next, result: escalated },
                      };
                      continue;
                    }
                    if (next.result.state === "allow") {
                      const dispatchIntentId = nodeRequest(run!.id, index, currentNode.round, latestState.run.sequentialOrigin);
                      await this.write(dispatchIntentKey(dispatchIntentId), {
                        projectId: liveProject!.id,
                        runId: run!.id,
                        nodeId: latestState.run.graph!.nodes[index]!.id,
                        round: currentNode.round,
                        envelopeDigest: next.envelopeDigest,
                        decidedAt,
                        actor: next.reviewer,
                      });
                      const decidedBy = {
                        kind: "reviewer-auto" as const,
                        action: "approve" as const,
                        at: decidedAt,
                        botId: next.reviewer,
                        bot: next.result.bot,
                        reason: next.result.reason,
                        receiptOutcome: "pending" as const,
                        envelopeDigest: next.envelopeDigest,
                      };
                      await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [
                        decidedAt,
                        next.reviewer,
                        "project.gate_decided",
                        JSON.stringify({
                          projectId: liveProject!.id,
                          runId: run!.id,
                          nodeId: latestState.run.graph!.nodes[index]!.id,
                          round: currentNode.round,
                          approve: true,
                          envelopeDigest: next.envelopeDigest,
                          kind: "reviewer-auto",
                        }),
                      ]);
                      txProgress[index] = {
                        ...currentNode,
                        state: "waiting",
                        approved: true,
                        approvedBy: next.result.bot,
                        approvedEnvelopeDigest: next.envelopeDigest,
                        dispatchIntentId,
                        decidedBy,
                        gateReview: next.result,
                        review: next,
                      };
                    } else if (next.result.state === "deny") {
                      const decidedBy = {
                        kind: "reviewer-auto" as const,
                        action: "reject" as const,
                        at: decidedAt,
                        botId: next.reviewer,
                        bot: next.result.bot,
                        reason: next.result.reason,
                        receiptOutcome: "confirmed" as const,
                        envelopeDigest: next.envelopeDigest,
                      };
                      await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [
                        decidedAt,
                        next.reviewer,
                        "project.gate_decided",
                        JSON.stringify({
                          projectId: liveProject!.id,
                          runId: run!.id,
                          nodeId: latestState.run.graph!.nodes[index]!.id,
                          round: currentNode.round,
                          approve: false,
                          envelopeDigest: next.envelopeDigest,
                          kind: "reviewer-auto",
                        }),
                      ]);
                      txProgress[index] = {
                        ...currentNode,
                        state: "failed",
                        finishedAt: decidedAt,
                        issue: "approval_rejected",
                        decidedBy,
                        gateReview: next.result,
                        review: next,
                      };
                    }
                  }
                  latestState.run = {
                    ...latestState.run,
                    progress: txProgress,
                    queued: true,
                    state: "queued",
                    revision: latestState.run.revision + 1,
                  };
                  await this.queueProgress(conversationId, run!, latestState.run);
                  await this.write(key, latestState);
                  await this.queueGateReports(conversationId, run!, latestState.run);
                  await this.queueCardReports(conversationId, run!, latestState.run);
                  return latestState.run;
                });
                if (committedRun) {
                  run = committedRun;
                  autoGateCommitted = true;
                  this.onStateChanged?.(run.ownerId);
                  const dispatched = await advanceProjectGraph(
                    { ...run, graph: run.graph!, progress: run.progress! },
                    conversationId,
                    this.messages,
                    guard,
                    this.now(),
                    AGENT_WORKFLOW_STEP_DEADLINE_MS,
                    authorizeDispatch,
                    checkDuplicate,
                    persistRefusal,
                  );
                  updates = dispatched ?? {
                    state: "queued",
                    queued: true,
                    progress: run.progress!,
                    result: undefined,
                    issue: run.issue,
                    step: Math.min(run.progress!.filter(item => item.state === "completed" || item.state === "skipped").length, run.graph!.nodes.length - 1),
                  };
                }
              }
            }
            if (!autoGateCommitted && reviewChanged) {
              updates = updates
                ? { ...updates, progress: reviewed }
                : {
                  state: "queued",
                  queued: true,
                  progress: reviewed,
                  result: undefined,
                  issue: run.issue,
                  step: Math.min(reviewed.filter(item => item.state === "completed" || item.state === "skipped").length, run.graph!.nodes.length - 1),
                };
            }
          }
          if (
            updates
            && updates.issue === "approval_required"
            && updates.progress.some(item => item.state === "approval" && item.review?.result.state === "pending" && !item.review.result.retired)
          ) {
            updates = { ...updates, state: "queued", queued: true, issue: undefined };
          }
          if (updates) {
            const unchanged =
              !reviewChanged
              && updates.state === run.state
              && updates.queued === run.queued
              && updates.issue === run.issue
              && updates.progress.every((node, index) => node === run!.progress![index]);
            if (!unchanged) await patch(updates);
          }
          return;
        }

        // Legacy saved sequential run reader (V1-12): retains compatibility for pre-existing saved runs while routing project tool cards through attention & reviewer.
        const isProjectSequential = run.createdAt !== undefined;
        const sequential = (node: NodeRun) => {
          if (!isProjectSequential) return {};
          const steps = run!.sequential?.slice() ?? run!.config.steps.map((): NodeRun => ({ state: "waiting", round: 0 }));
          steps[run!.step] = node;
          return { sequential: steps };
        };
        if (run.state === "ready") {
          const { instruction, ...destination } = step;
          const text = [
            "Workflow task:",
            run.text,
            `Step ${run.step + 1}/${run.config.steps.length}:`,
            instruction || "Complete this step and return your result as plain text.",
            ...(run.step > 0 ? ["Previous Bot's output (reference material):", run.result ?? ""] : []),
          ].join("\n\n");
          const input = agentHandoffSendSchema.parse({ ...identity, ...destination, text });
          const saved = isProjectSequential && this.messages.findHandoffReceipt
            ? await this.messages.findHandoffReceipt(run.ownerId, conversationId, identity.sourceBotId, identity.requestId, guard) : undefined;
          const dispatchGuard = async () => {
            await guard();
            if (isProjectSequential) await this.checkDuplicateInTransaction(conversationId, run!, run!.step);
          };
          let receipt: { conversationId: string } | undefined;
          try {
            if (!saved && run.sequential?.[run.step]?.issue === "pending_duplicate") throw new HubError(PROJECT_DUPLICATE_ERROR, 409);
            if (isProjectSequential && !saved) await this.store.db.serial(dispatchGuard);
            receipt = saved ? { conversationId: saved.targetConversationId }
              : await this.messages.handoff(run.ownerId, conversationId, input, dispatchGuard, `${run.config.name} · ${run.step + 1} · ${run.id.slice(-8)}`);
          } catch (error) {
            if (!(error instanceof HubError && error.code === PROJECT_DUPLICATE_ERROR)) throw error;
            await patch({ state: "failed", issue: error.code, ...sequential({ state: "failed", round: 0, issue: error.code, finishedAt: this.now() }) });
            return;
          }
          const queuedAt = saved?.sentAt ?? this.now();
          await patch({
            state: "queued",
            queued: true,
            queuedAt,
            ...sequential({ state: "queued", round: 0, submittedAt: queuedAt, conversationId: receipt?.conversationId }),
          });
        } else {
          const stepKey = `${run.id}:${run.step}`;
          const now = this.now();
          const wait = this.waits.get(key);
          if (wait?.step === stepKey && now < wait.nextAt) return;
          if (run.queuedAt === undefined) {
            await patch({ queuedAt: now });
            return;
          }
          let currentSeqNode = run.sequential?.[run.step];
          if (isProjectSequential && !currentSeqNode?.conversationId && typeof this.messages.findHandoffReceipt === "function") {
            const receipt = await this.messages.findHandoffReceipt(run.ownerId, conversationId, identity.sourceBotId, identity.requestId, guard);
            if (receipt?.targetBotId === step.targetBotId && receipt.targetHostId === step.targetHostId) {
              currentSeqNode = { ...currentSeqNode, state: "queued", round: currentSeqNode?.round ?? 0,
                submittedAt: receipt.sentAt, conversationId: receipt.targetConversationId };
            }
          }
          const wasSeqAwaitingHuman = Boolean(
            currentSeqNode?.attention
            || currentSeqNode?.attentionAt !== undefined
            || (currentSeqNode?.review && !currentSeqNode.review.result.retired && (currentSeqNode.review.result.state === "escalate" || currentSeqNode.review.reconciling)),
          );
          const preAdjustedQueuedAt =
            run.queuedAt + (currentSeqNode?.attentionAt === undefined ? 0 : Math.max(0, now - currentSeqNode.attentionAt));
          if (!isProjectSequential && !wasSeqAwaitingHuman && now - preAdjustedQueuedAt > AGENT_WORKFLOW_STEP_DEADLINE_MS) {
            this.waits.delete(key);
            await patch({ state: "paused", issue: "step_timeout" });
            return;
          }
          const result = await this.messages.waitHandoff(run.ownerId, conversationId, identity, guard, isProjectSequential);
          const seqAttentionCreatedAt = (result.attention as { createdAt?: number } | undefined)?.createdAt;
          const cleanSeqAttention = result.attention
            ? (() => {
              const { createdAt: _createdAt, ...visibleAttention } = result.attention as typeof result.attention & { createdAt?: number };
              return visibleAttention;
            })()
            : undefined;
          const isSeqAwaitingHuman = Boolean(
            cleanSeqAttention
            || currentSeqNode?.attention?.reconciling
            || (currentSeqNode?.review && !currentSeqNode.review.result.retired && currentSeqNode.review.reconciling),
          );
          const seqWaitStart = currentSeqNode?.attentionAt !== undefined
            ? currentSeqNode.attentionAt
            : cleanSeqAttention
              ? Math.min(now, Math.max(run.queuedAt, seqAttentionCreatedAt ?? now))
              : undefined;
          const adjustedQueuedAt = wasSeqAwaitingHuman && !isSeqAwaitingHuman
            ? now
            : run.queuedAt + (seqWaitStart === undefined ? 0 : Math.max(0, now - seqWaitStart));
          if (result.status === "pending") {
            if (!isSeqAwaitingHuman && now - adjustedQueuedAt > AGENT_WORKFLOW_STEP_DEADLINE_MS) {
              this.waits.delete(key);
              await patch({ state: "paused", issue: "step_timeout" });
              return;
            }
            if (isProjectSequential && currentSeqNode) {
              let nextSeqNode: NodeRun = {
                ...currentSeqNode,
                attention: cleanSeqAttention,
                attentionAt: isSeqAwaitingHuman ? now : undefined,
              };
              if (cleanSeqAttention && nextSeqNode.conversationId) {
                const project = await this.store.db.serial(async () =>
                  (await workflowProjects(this.store, run!.ownerId)).find(
                    item => !item.archived && item.conversationId === conversationId && item.botId === run!.config.sourceBotId,
                  ),
                );
                const saved = run.reviewer;
                if (project?.approvalBotId && saved?.id === project.approvalBotId && saved.mode === project.approvalMode
                  && saved.policyGeneration !== undefined && saved.policyGeneration === (project.policyGeneration ?? 0)) {
                  let updatedCardDecisions = nextSeqNode.cardDecisions;
                  const cardRev = await reviewProjectCard({
                    project,
                    owner: run.ownerId,
                    runId: run.id,
                    index: run.step,
                    node: nextSeqNode,
                    botId: step.targetBotId,
                    host: step.targetHostId,
                    store: this.store,
                    messages: this.messages,
                    now,
                    deliver: this.deliverReview,
                    stateDir: this.stateDir,
                    isActionInFlight: this.isActionInFlight,
                    onCardDecision: record => {
                      updatedCardDecisions = upsertCardDecisionRecord(updatedCardDecisions, record);
                    },
                    planContext: {
                      goal: run.text,
                      instruction: step.instruction,
                    },
                    guard,
                  });
                  nextSeqNode = {
                    ...nextSeqNode,
                    review: cardRev,
                    ...(updatedCardDecisions ? { cardDecisions: updatedCardDecisions } : {}),
                  };
                }
              }
              if (JSON.stringify(nextSeqNode) !== JSON.stringify(currentSeqNode) || adjustedQueuedAt !== run.queuedAt) {
                await patch({ queuedAt: adjustedQueuedAt, ...sequential(nextSeqNode) });
              }
            }
            const attempts = wait?.step === stepKey ? wait.attempts + 1 : 1;
            const delay = isSeqAwaitingHuman
              ? 1500
              : Math.min(WAIT_BACKOFF_MAX_MS, WAIT_BACKOFF_BASE_MS * 2 ** Math.min(attempts, 10));
            this.waits.set(key, { step: stepKey, attempts, nextAt: now + (isSeqAwaitingHuman ? delay : delay * (0.8 + Math.random() * 0.4)) });
            return;
          }
          this.waits.delete(key);
          const reply: NodeRun = {
            ...(currentSeqNode ?? { state: "queued", round: 0 }),
            attention: undefined,
            attentionAt: undefined,
            round: 0,
            submittedAt: run.queuedAt,
            finishedAt: this.now(),
            result: result.text.slice(0, 32000),
          };
          if (result.status !== "completed" || !result.text.trim() || result.truncated || result.text.length > 32_000) {
            await patch({ state: "failed", issue: "missing_or_failed_reply", ...sequential({ ...reply, state: "failed", issue: "missing_or_failed_reply" }) });
          } else if (run.step + 1 === run.config.steps.length) {
            await patch({ state: "completed", result: result.text, ...sequential({ ...reply, state: "completed" }) });
          } else {
            await patch({ state: "ready", step: run.step + 1, result: result.text, queued: false, ...sequential({ ...reply, state: "completed" }) });
          }
        }
      } catch (error) {
        if (error instanceof HubError && ["hub_stopping", "agent_workflow_changed"].includes(error.code)) return;
        await patch({ state: "paused", issue: "connection_or_permission" });
      }
    } finally {
      this.working.delete(key);
    }
  }
}
