import { horizontalGraph } from "./project-layout.js";
import { z } from "zod";
import { idSchema } from "./id.js";
import { conversationEngineSchema } from "./conversation-engine.js";
import { agentWorkflowConfigSchema } from "./agent-handoff.js";
import { createBotSchema } from "./bots.js";
import { projectFrameworkSchema, projectRolesSchema } from "./project-ledger.js";

export const PROJECTS_CAPABILITY = "projects.v1";
export const PROJECT_APPROVAL_POLICY_MAX_CHARS = 4000;
export const PROJECT_DUPLICATE_ERROR = "project_pending_duplicate";
export const PROJECT_DUPLICATE_MESSAGE = "相同任务正在等待你的审批，审批后再试";
export const PROJECT_HUMAN_DECISION_ERROR = "project_human_decision_required";
export const PROJECT_HUMAN_DECISION_MESSAGE =
  "该审批只能由你本人在已配对的桌面或手机 App 的工作流待审批面板中确认。Bot 和命令行均不能代为批准或拒绝。";
export const PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES = 120;
export const PROJECT_OBSERVE_MIN_INTERVAL_MINUTES = 30;
export const PROJECT_OBSERVE_MAX_INTERVAL_MINUTES = 100_000_000;
export const projectObserveSchema = z.strictObject({
  enabled: z.boolean(),
  botId: idSchema.optional(),
  intervalMinutes: z.number().int().min(PROJECT_OBSERVE_MIN_INTERVAL_MINUTES).max(PROJECT_OBSERVE_MAX_INTERVAL_MINUTES)
    .default(PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES),
  lastRunAt: z.number().int().nonnegative().optional(),
});
export type ProjectObserve = z.infer<typeof projectObserveSchema>;

export function effectiveProjectGateMode(
  project: Pick<{ approvalBotId?: string; gateApprovalMode?: "manual" | "suggest" | "auto" }, "approvalBotId" | "gateApprovalMode">,
): "manual" | "suggest" | "auto" {
  return project.approvalBotId && project.gateApprovalMode ? project.gateApprovalMode : "manual";
}

export function formatProjectSuperAgentGuidance(
  projectId: string | undefined,
  options: { hasReviewer?: boolean; includeAppDraftRules?: boolean } = {},
): string[] {
  const reviewerClause = options.hasReviewer === false
    ? "This project currently has no configured AI approval reviewer: normal Bots and workflow gates require the owner's manual confirmation in the App."
    : "When an AI approval reviewer is configured, normal Bots' eligible read-only tool requests and opted-in gates are reviewed first, while risky or ambiguous items escalate to the owner in the App.";
  return [
    projectId === undefined
      ? 'For worker settings.permission, use "bypass" only for low-risk reversible project work; otherwise use "normal". Follow the current project’s approval reviewer policy.'
      : `When creating a worker via \`tarobot projects bots ${projectId} --from FILE\` with \`settings.permission\`, choose "bypass" only for low-risk, reversible work confined to the project folders (editing code or docs in the project, running tests); choose "normal" for anything touching external systems, the network, credentials, deletion outside the project, publishing, payments or production. State which permission you chose and why in your reply. ${reviewerClause}`,
    `Never approve, reject, or click approvals on behalf of the owner. Never instruct the owner to run any CLI command (such as \`decide\` or \`/approve\`) or send chat text to approve or reject. Explain what is waiting and why. For workflow approvals, give only this required action in the owner's language: ${PROJECT_HUMAN_DECISION_MESSAGE}`,
    "Only orchestrate and dispatch: never perform the business work or edits yourself.",
    "After dispatching, briefly tell the owner what was arranged and who does what.",
    "When results arrive, give one consolidated summary: what was delivered, what failed, what needs the owner, and the next step. Be brief; never paste raw logs.",
    'List what the owner must approve, answer or decide as a short "需要你处理" checklist; write "需要你处理：无" when nothing is pending.',
    ...(options.includeAppDraftRules ? [
      "When planning execution, prefer a suitable existing worker. For reuse, propose no new Bot and never change an existing Bot's permissions.",
      'When proposing an App review draft instead of CLI creation, output one fenced tarobird-bot JSON object {name,engine,model,effort,permission} with permission "normal" (default) or "bypass" only under the rules above, explain why, and separately warn that bypass can skip tool approvals and allow commands or file changes outside the workspace.',
      "A tarobird-bot block is a draft only: only the owner can confirm creation in the App, with separate confirmation for bypass. Chat text is not approval for an App draft.",
    ] : []),
  ];
}
const directory = z.string().trim().min(1).max(4096);
const workerSchema = z.strictObject({
  id: idSchema, name: z.string().trim().min(1).max(100), approval: z.boolean(), shared: z.literal(true).optional(),
  borrowable: z.boolean().optional(),
  loan: z.strictObject({ projectId: idSchema, projectName: z.string().trim().min(1).max(72) }).optional(),
});
export const reusableBotsSchema = z.array(workerSchema.pick({ id: true, name: true, loan: true }));
export type ProjectWorker = z.infer<typeof workerSchema>;
export function projectWorkerLabel(worker: Pick<ProjectWorker, "name" | "loan">) {
  return worker.loan ? `${worker.name} · 借自「${worker.loan.projectName}」工程` : worker.name;
}
const workerSettings = z.strictObject({
  engine: createBotSchema.shape.engine, model: createBotSchema.shape.model.default(""),
  effort: createBotSchema.shape.effort.default(""), capabilityIds: createBotSchema.shape.capabilityIds, permission: createBotSchema.shape.permission,
}).refine(settings => createBotSchema.safeParse({ ...settings, requestId: "worker", name: "worker" }).success);
export const projectBotCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("reviewer"),
    botId: idSchema.nullable(),
    mode: z.enum(["suggest", "auto"]),
    gateMode: z.enum(["manual", "suggest", "auto"]).optional(),
    approvalPolicy: z.string().trim().max(PROJECT_APPROVAL_POLICY_MAX_CHARS).optional(),
  }),
  z.strictObject({
    action: z.literal("observe"),
    enabled: z.boolean(),
    botId: idSchema.nullable().optional(),
    intervalMinutes: z.number().int().min(PROJECT_OBSERVE_MIN_INTERVAL_MINUTES).max(PROJECT_OBSERVE_MAX_INTERVAL_MINUTES).optional(),
  }),
  z.strictObject({ action: z.literal("reuse"), botId: idSchema, approval: z.boolean() }),
  z.strictObject({ action: z.literal("share"), botId: idSchema, borrowable: z.boolean() }),
  z.strictObject({ action: z.literal("create"), requestId: idSchema, name: createBotSchema.shape.name, approval: z.boolean(), settings: workerSettings.optional(),
    borrowable: z.boolean().optional(),
    persona: z.string().trim().max(4000).refine(value => !value.includes("<!-- TaroBot persona:")).optional() }),
  z.strictObject({ action: z.literal("approval"), botId: idSchema, approval: z.boolean() }),
]);
export type ProjectBotCommand = z.infer<typeof projectBotCommandSchema>;
export const createProjectSchema = z.strictObject({
  requestId: idSchema, name: z.string().trim().min(1).max(72),
  engine: conversationEngineSchema, folders: z.array(directory).min(1).max(12),
});
export const projectSchema = createProjectSchema.omit({ requestId: true }).extend({
  id: idSchema, botId: idSchema, executorId: idSchema.optional(), conversationId: idSchema, memory: directory,
  pinned: z.boolean(), archived: z.boolean(), autoExecute: z.boolean().optional(), createdAt: z.number().int(),
  workers: z.array(workerSchema).optional(),
  approvalBotId: idSchema.optional(), approvalMode: z.enum(["suggest", "auto"]).optional(),
  gateApprovalMode: z.enum(["manual", "suggest", "auto"]).optional(),
  approvalPolicy: z.string().trim().max(PROJECT_APPROVAL_POLICY_MAX_CHARS).optional(),
  policyGeneration: z.number().int().nonnegative().optional(),
  observe: projectObserveSchema.optional(),
  framework: projectFrameworkSchema.optional(),
  roles: projectRolesSchema.optional(),
});
export const projectListSchema = z.object({ items: z.array(projectSchema) });
export const projectEditSchema = z.union([
  z.strictObject({ pinned: z.boolean() }), z.strictObject({ archived: z.boolean() }), z.strictObject({ autoExecute: z.boolean() }),
]);
const port = z.enum(["top", "right", "bottom", "left"]);
const coordinate = z.number().min(-100000).max(100000);
export const PROJECT_NODE_LIMIT = 12;
export const PROJECT_FILE_LIMIT = 200;
export const PROJECT_EDGE_LIMIT = 24;
export const PROJECT_REVIEW_LIMIT = 5;
const outcomeSchema = z.strictObject({ id: idSchema, name: z.string().trim().min(1).max(28), when: z.string().trim().max(400) });
const graphNode = z.strictObject({ id: idSchema, title: z.string().trim().min(1).max(60), x: coordinate, y: coordinate, botId: idSchema.optional(),
  context: z.enum(["auto", "continue", "fresh"]).optional(),
  outcomes: z.array(outcomeSchema).min(2).max(5).optional(), acceptance: z.string().trim().max(800).optional(),
  group: z.string().trim().min(1).max(40).optional(), gate: z.boolean().optional(), humanGate: z.boolean().optional() });
const graphEdge = z.strictObject({
  id: idSchema, fromNodeId: idSchema, toNodeId: idSchema, fromPort: port.optional(), toPort: port.optional(),
  curveStyle: z.enum(["auto", "straight", "bezier", "step"]).default("auto"),
  relation: z.enum(["handoff", "broadcast", "merge", "review_loop"]).default("handoff"),
  branch: z.enum(["IF", "ELSE"]).optional(), outcome: idSchema.optional(),
  note: z.string().trim().max(800).optional(), payload: z.enum(["full", "summary", "none"]).optional(),
  maxRounds: z.number().int().min(1).max(5).default(PROJECT_REVIEW_LIMIT),
});
export type TeamworkNode = z.infer<typeof graphNode>;
export type TeamworkEdge = z.infer<typeof graphEdge>;
export type TeamworkPortSide = z.infer<typeof port>;
export type TeamworkEdgeRelation = TeamworkEdge["relation"];
export type TeamworkCurveStyle = TeamworkEdge["curveStyle"];
export type TeamworkLayoutPreset = ProjectGraph["layoutPreset"];
export const projectGraphSchema = z.strictObject({
  nodes: z.array(graphNode).min(1).max(PROJECT_NODE_LIMIT), edges: z.array(graphEdge).max(PROJECT_EDGE_LIMIT),
  layoutPreset: z.enum(["free", "horizontal", "vertical", "ring", "tidy"]).default("free"),
}).superRefine((graph, context) => {
  const issue = graphIssue(graph);
  if (issue) context.addIssue({ code: "custom", message: "Invalid workflow dependencies", params: { graphIssue: issue } });
});
export type ProjectGraph = z.infer<typeof projectGraphSchema>;

const positionedGraphSchema = z.strictObject({
  ...projectGraphSchema.shape,
  nodes: z.array(graphNode.partial({ x: true, y: true })).min(1).max(PROJECT_NODE_LIMIT),
}).transform((input): z.input<typeof projectGraphSchema> => {
  const graph = { ...input, nodes: input.nodes.map(node => ({ ...node, x: node.x ?? 0, y: node.y ?? 0 })) };
  return input.nodes.some(node => node.x === undefined || node.y === undefined) ? horizontalGraph(graph) : graph;
}).pipe(projectGraphSchema);

export function returnSegment(edges: TeamworkEdge[], start: string, end: string) {
  const forward = edges.filter(edge => edge.relation !== "review_loop");
  const seen = new Set([start]);
  for (const id of seen) if (id !== end) for (const edge of forward) if (edge.fromNodeId === id) seen.add(edge.toNodeId);
  if (!seen.has(end)) return [];
  const reaching = new Set([end]);
  for (const id of reaching) for (const edge of forward) if (edge.toNodeId === id) reaching.add(edge.fromNodeId);
  return [...seen].filter(id => reaching.has(id));
}

export type GraphIssue = {
  code: "duplicate_node" | "duplicate_edge_id" | "duplicate_link" | "duplicate_outcome_id" | "duplicate_outcome_name"
    | "mixed_branches" | "unknown_outcome" | "unexpected_outcome" | "shared_review_outcome" | "multiple_reviews"
    | "branch_pair" | "self_link" | "missing_node" | "review_path" | "cycle" | "review_deadlock";
  nodeId: string;
  edgeId?: string;
};

export function projectDependencies(edges: TeamworkEdge[]) {
  const dependencies = new Map<string, Set<string>>();
  const reviews = edges.filter(edge => edge.relation === "review_loop").map(edge => ({
    reviewer: edge.fromNodeId, segment: new Set(returnSegment(edges, edge.toNodeId, edge.fromNodeId)),
  }));
  for (const edge of edges) {
    if (edge.relation === "review_loop") continue;
    const parents = dependencies.get(edge.toNodeId) ?? new Set<string>();
    parents.add(edge.fromNodeId);
    dependencies.set(edge.toNodeId, parents);
  }
  for (const [target, parents] of dependencies) {
    for (const parent of parents) for (const { reviewer, segment } of reviews) {
      if (segment.has(parent) && !segment.has(target)) parents.add(reviewer);
    }
  }
  return dependencies;
}

function dependencyCycle(dependencies: Map<string, Set<string>>) {
  const visiting = new Set<string>(), done = new Set<string>();
  function visit(id: string): string | undefined {
    if (visiting.has(id)) return id;
    if (done.has(id)) return;
    visiting.add(id);
    for (const parent of dependencies.get(id) ?? []) {
      const cycle = visit(parent);
      if (cycle) return cycle;
    }
    visiting.delete(id);
    done.add(id);
  }
  for (const id of dependencies.keys()) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
}

export function graphIssue({ nodes, edges }: { nodes: TeamworkNode[]; edges: TeamworkEdge[] }): GraphIssue | undefined {
  const ids = new Set<string>(), edgeIds = new Set<string>(), links = new Set<string>();
  for (const node of nodes) {
    if (ids.has(node.id)) return { code: "duplicate_node", nodeId: node.id };
    ids.add(node.id);
  }
  for (const edge of edges) {
    const { id: edgeId, fromNodeId: nodeId, toNodeId } = edge;
    if (edgeIds.has(edgeId)) return { code: "duplicate_edge_id", nodeId, edgeId };
    edgeIds.add(edgeId);
    const key = JSON.stringify([nodeId, toNodeId, edge.outcome]);
    if (links.has(key)) return { code: "duplicate_link", nodeId, edgeId };
    links.add(key);
    if (nodeId === toNodeId) return { code: "self_link", nodeId, edgeId };
    if (!ids.has(nodeId) || !ids.has(toNodeId)) return { code: "missing_node", nodeId: ids.has(nodeId) ? nodeId : toNodeId, edgeId };
  }
  for (const { id: nodeId, outcomes } of nodes) {
    const exits = edges.filter(edge => edge.fromNodeId === nodeId);
    const loops = exits.filter(edge => edge.relation === "review_loop");
    if (outcomes) {
      const outcomeIds = new Set(outcomes.map(item => item.id));
      if (outcomeIds.size !== outcomes.length) return { code: "duplicate_outcome_id", nodeId };
      if (new Set(outcomes.map(item => item.name.trim())).size !== outcomes.length) return { code: "duplicate_outcome_name", nodeId };
      for (const edge of exits) {
        if (edge.branch) return { code: "mixed_branches", nodeId, edgeId: edge.id };
        if (!edge.outcome || !outcomeIds.has(edge.outcome)) return { code: "unknown_outcome", nodeId, edgeId: edge.id };
      }
      const shared = loops.find(edge => exits.some(other => other !== edge && other.outcome === edge.outcome));
      if (shared) return { code: "shared_review_outcome", nodeId, edgeId: shared.id };
    } else {
      const unexpected = exits.find(edge => edge.outcome);
      if (unexpected) return { code: "unexpected_outcome", nodeId, edgeId: unexpected.id };
      if (loops.length > 1) return { code: "multiple_reviews", nodeId, edgeId: loops[1].id };
    }
    if (exits.some(edge => edge.branch) && (exits.length !== 2 || loops.length || !exits.every(edge => edge.branch) || exits[0].branch === exits[1].branch)) {
      return { code: "branch_pair", nodeId };
    }
  }
  for (const edge of edges) {
    if (edge.relation === "review_loop" && !returnSegment(edges, edge.toNodeId, edge.fromNodeId).length) {
      return { code: "review_path", nodeId: edge.fromNodeId, edgeId: edge.id };
    }
  }
  const cycle = dependencyCycle(projectDependencies(edges));
  if (cycle) {
    const forward = edges.find(edge => edge.relation !== "review_loop" && returnSegment(edges, edge.toNodeId, edge.fromNodeId).length);
    return forward ? { code: "cycle", nodeId: forward.fromNodeId, edgeId: forward.id } : { code: "review_deadlock", nodeId: cycle };
  }
}

export const workflowReviewSchema = z.object({
  state: z.enum(["pending", "allow", "deny", "escalate"]),
  bot: z.string(),
  reason: z.string().optional(),
  riskLevel: z.enum(["low", "medium", "high", "critical"]).optional(),
  userAuthorization: z.enum(["high", "medium", "low", "unknown"]).optional(),
  retired: z.boolean().optional(),
});
export const nodeDecisionAuditSchema = z.object({
  kind: z.enum(["human", "reviewer-auto"]),
  action: z.enum(["approve", "reject"]),
  at: z.number(),
  deviceId: idSchema.optional(),
  botId: idSchema.optional(),
  bot: z.string().optional(),
  reason: z.string().optional(),
  receiptOutcome: z.enum(["pending", "confirmed", "failed", "cancelled", "reconciling"]).optional(),
  envelopeDigest: z.string().optional(),
  workerDigest: z.string().optional(),
});
export type ProjectNodeDecisionAudit = z.infer<typeof nodeDecisionAuditSchema>;
export const cardDecisionRecordSchema = z.object({
  requestId: z.string(),
  clientActionId: idSchema.optional(),
  messageId: idSchema,
  version: z.number().int().optional(),
  title: z.string().optional(),
  detail: z.string().optional(),
  actor: z.enum(["human", "reviewer-auto"]),
  deviceId: idSchema.optional(),
  botId: idSchema.optional(),
  bot: z.string().optional(),
  action: z.enum(["approve", "reject", "answer"]),
  at: z.number(),
  reason: z.string().optional(),
  receiptOutcome: z.enum(["pending", "confirmed", "failed", "cancelled", "reconciling"]),
  review: workflowReviewSchema.optional(),
});
export type ProjectCardDecisionRecord = z.infer<typeof cardDecisionRecordSchema>;
const transfer = z.object({ edgeId: idSchema, round: z.number().int(), at: z.number(), text: z.string(), reason: z.string().optional() });
const nodeProgressSchema = z.object({
  approved: z.boolean().optional(),
  approvedBy: z.string().optional(),
  decidedBy: nodeDecisionAuditSchema.optional(),
  gateReview: workflowReviewSchema.optional(),
  cardDecisions: z.array(cardDecisionRecordSchema).optional(),
  review: workflowReviewSchema.optional(),
  reused: z.boolean().optional(), continued: z.boolean().optional(),
  attention: z.object({ messageId: idSchema, version: z.number().int().optional(), title: z.string().optional(), detail: z.string().optional(), reconciling: z.boolean().optional() }).optional(),
  state: z.enum(["waiting", "approval", "queued", "completed", "skipped", "failed", "paused"]), round: z.number().int(),
  displayState: z.literal("running").optional(),
  reviews: z.array(z.string().max(600)).optional(), selected: z.string().optional(),
  transfers: z.array(transfer).optional(), submittedAt: z.number().optional(), startedAt: z.number().optional(), finishedAt: z.number().optional(),
  conversationId: idSchema.optional(), pendingReturn: idSchema.optional(),
  history: z.array(z.object({round: z.number(), text: z.string(), at: z.number(), conversationId: idSchema.optional(),
    submittedAt: z.number().optional(), startedAt: z.number().optional(), selected: z.string().optional(), approved: z.boolean().optional(), approvedBy: z.string().optional(), decidedBy: nodeDecisionAuditSchema.optional(), gateReview: workflowReviewSchema.optional(), cardDecisions: z.array(cardDecisionRecordSchema).optional() })).optional(),
  result: z.string().optional(), issue: z.string().optional(),
});
export type ProjectNodeProgress = z.infer<typeof nodeProgressSchema>;
export function projectNodeRunning(node: Pick<ProjectNodeProgress, "state" | "startedAt" | "finishedAt" | "attention">) {
  return node.state === "queued" && node.startedAt !== undefined && node.finishedAt === undefined && !node.attention;
}
/** Plain-Chinese node status for SuperAgent-facing output; `state` alone
 * conflates "queued, not started" with "started and running". */
export function projectNodeStatusLabel(node: Pick<ProjectNodeProgress, "state" | "startedAt" | "finishedAt" | "attention">): string {
  if (node.attention) return "等你处理";
  if (projectNodeRunning(node)) return "运行中";
  switch (node.state) {
    case "queued": return node.finishedAt !== undefined ? "已完成" : "排队中";
    case "waiting": return "等待上游";
    case "approval": return "等待审批";
    case "completed": return "已完成";
    case "skipped": return "已跳过";
    case "failed": return "失败";
    case "paused": return "已暂停";
  }
}
const workflowGoal = z.string().trim().min(1).max(16000);
const workflowInstruction = agentWorkflowConfigSchema.shape.steps.element.shape.instruction;
export const projectRunPlanSchema = z.strictObject({
  requestId: idSchema, name: agentWorkflowConfigSchema.shape.name, goal: workflowGoal,
  reuseIfSimilar: z.boolean().optional(),
  nodes: z.array(graphNode.pick({ id: true, title: true, gate: true, humanGate: true }).extend({
    instruction: workflowInstruction.min(1),
    worker: z.union([createBotSchema.shape.name, z.strictObject({ new: z.strictObject({
      name: createBotSchema.shape.name, permission: z.enum(["normal", "bypass"]).default("normal"),
    }) })]),
  })).min(1).max(PROJECT_NODE_LIMIT),
  edges: z.array(graphEdge).max(PROJECT_EDGE_LIMIT).default([]),
});
export type ProjectRunPlan = z.infer<typeof projectRunPlanSchema>;
export const projectSimilarFamilySchema = z.object({ familyId: idSchema, name: z.string(), lastRunId: idSchema });
export const projectFlowCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("saveDraft"), name: agentWorkflowConfigSchema.shape.name, graph: positionedGraphSchema,
    steps: z.array(z.string().trim().max(2000)).min(1).max(PROJECT_NODE_LIMIT) }),
  z.strictObject({ action: z.literal("saveTemplate"), runId: idSchema }),
  z.strictObject({ action: z.literal("save"), requestId: idSchema, name: agentWorkflowConfigSchema.shape.name,
    from: z.strictObject({ runId: idSchema, revision: z.number().int().nonnegative(),
      mode: z.enum(["edit", "restart", "node"]), nodeId: idSchema.optional(), reuse: z.array(idSchema).max(PROJECT_NODE_LIMIT) }).optional(),
    text: z.string().trim().max(16000).default(""), steps: z.array(z.union([
      agentWorkflowConfigSchema.shape.steps.element, z.strictObject({ instruction: workflowInstruction }),
    ])).min(1).max(PROJECT_NODE_LIMIT), graph: positionedGraphSchema.optional() }),
  z.strictObject({ action: z.literal("start"), requestId: idSchema, name: agentWorkflowConfigSchema.shape.name,
    from: z.strictObject({ runId: idSchema, revision: z.number().int().nonnegative(),
      mode: z.enum(["edit", "restart", "node"]), nodeId: idSchema.optional(), reuse: z.array(idSchema).max(PROJECT_NODE_LIMIT) }).optional(),
    text: workflowGoal, steps: z.array(z.union([
      agentWorkflowConfigSchema.shape.steps.element, z.strictObject({ instruction: workflowInstruction }),
    ])).min(1).max(PROJECT_NODE_LIMIT), graph: positionedGraphSchema.optional() }),
  z.strictObject({ action: z.literal("resume"), runId: idSchema, revision: z.number().int().nonnegative().optional() }),
  z.strictObject({ action: z.literal("pause"), runId: idSchema, mode: z.enum(["drain", "interrupt"]).optional() }),
  z.strictObject({ action: z.literal("decide"), runId: idSchema, nodeId: idSchema, round: z.number().int().min(0), approve: z.boolean(),
    envelopeDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(), presenceToken: z.string().min(16).max(256).optional() }),
  z.strictObject({ action: z.literal("stop"), runId: idSchema }),
  z.strictObject({ action: z.literal("archive"), runId: idSchema }),
  z.strictObject({ action: z.literal("unarchive"), runId: idSchema }),
  z.strictObject({ action: z.literal("pin"), runId: idSchema, pinned: z.boolean().optional() }),
  z.strictObject({ action: z.literal("unpin"), runId: idSchema }),
]).refine(command => !("steps" in command) || (command.graph ? command.graph.nodes.length === command.steps.length : command.steps.length <= 5), "Workflow step count mismatch")
  .refine(command => !("steps" in command) || !command.graph || command.graph.nodes.every((node, index) => {
    const step = command.steps[index];
    if (node.outcomes && (command.action === "start" || command.action === "save") && node.outcomes.some(item => !item.when || !command.graph?.edges.some(edge => edge.fromNodeId === node.id && edge.outcome === item.id))) return false;
    return !command.graph?.edges.some(edge => edge.fromNodeId === node.id && edge.branch) || !!(typeof step === "string" ? step : step?.instruction)?.trim();
  }), "A branch requires a condition");
export const projectFlowSchema = z.object({
  loans: z.array(workerSchema.pick({ id: true, name: true, loan: true }).required()).optional(),
  finishedAt: z.number().int().optional(),
  artifacts: z.object({
    dir: z.string().optional(), files: z.array(z.string()).max(PROJECT_FILE_LIMIT), scanIncomplete: z.boolean().optional(),
    fileStatuses: z.array(z.enum(["added", "modified", "deleted"])).max(PROJECT_FILE_LIMIT).optional(),
    totalFiles: z.number().int().nonnegative().optional(),
    fileCounts: z.object({ added: z.number().int().nonnegative(), modified: z.number().int().nonnegative(), deleted: z.number().int().nonnegative() }).optional(),
  }).optional(),
  revision: z.number().int().optional(), parentId: idSchema.optional(), rootId: idSchema.optional(), generation: z.number().int().optional(), supersededBy: idSchema.optional(),
  archived: z.boolean().optional(), pinned: z.boolean().optional(),
  changedNodes: z.array(idSchema).optional(),
  id: idSchema, name: z.string(), step: z.number().int(), total: z.number().int(),
  state: z.enum(["draft", "ready", "queued", "paused", "completed", "failed"]),
  outcome: z.enum(["success", "issues", "failed"]).optional(),
  displayState: z.literal("running").optional(),
  pauseMode: z.enum(["drain", "interrupt"]).optional(),
  result: z.string().optional(), issue: z.string().optional(), createdAt: z.number().int(),
  similarFamily: projectSimilarFamilySchema.optional(),
  graph: positionedGraphSchema.optional(), progress: z.array(nodeProgressSchema).optional(), steps: z.array(z.string()).optional(),
  goal: z.string().optional(),
});
export const projectTemplateSchema = z.object({ id: idSchema, name: z.string(), steps: z.array(z.string()).min(1).max(PROJECT_NODE_LIMIT), graph: positionedGraphSchema.optional() });
export const projectFlowsSchema = z.object({ items: z.array(projectFlowSchema), templates: z.array(projectTemplateSchema).default([]) });
export const projectExecutionEnvelopeInputSchema = z.object({
  edgeId: idSchema.optional(),
  fromNodeId: idSchema.optional(),
  title: z.string(),
  relation: z.string().optional(),
  payloadMode: z.enum(["full", "summary", "none"]).optional(),
  note: z.string().optional(),
  text: z.string(),
  omittedResult: z.boolean().optional(),
});
export const projectExecutionEnvelopeSchema = z.object({
  envelopeDigest: z.string().optional(),
  workerPermission: z.string().optional(),
  nodeId: idSchema,
  nodeTitle: z.string().optional(),
  botId: idSchema.optional(),
  hostId: idSchema.optional(),
  round: z.number().int().nonnegative(),
  goal: z.string(),
  instruction: z.string(),
  acceptance: z.string().optional(),
  feedback: z.string().optional(),
  branching: z.boolean().optional(),
  reviewLoop: z.object({ targetTitle: z.string(), round: z.number().int(), maxRounds: z.number().int() }).optional(),
  outcomes: z.array(z.object({ id: idSchema, name: z.string(), when: z.string() })).optional(),
  contextRef: z.object({
    mode: z.enum(["auto", "continue", "fresh"]),
    continuedConversationId: idSchema.optional(),
    priorRequestId: idSchema.optional(),
  }).optional(),
  handoffText: z.string().optional(),
  escalationReasons: z.array(z.string()).optional(),
  inputs: z.array(projectExecutionEnvelopeInputSchema),
});
export type ProjectExecutionEnvelope = z.infer<typeof projectExecutionEnvelopeSchema>;
export const workflowAttentionSchema = z.array(z.object({
  dispatch: projectExecutionEnvelopeSchema.optional(),
  review: workflowReviewSchema.optional(),
  reconciling: z.boolean().optional(),
  cardDecision: cardDecisionRecordSchema.optional(),
  projectId: idSchema, project: z.string(), flowId: idSchema, flow: z.string(), node: z.string(), botId: idSchema, bot: z.string(),
  conversationId: idSchema, messageId: idSchema, version: z.number().int().optional(), title: z.string().optional(), detail: z.string().optional(),
}));
export type WorkflowAttention = z.infer<typeof workflowAttentionSchema>[number];
export const WORKFLOW_RUN_ID_REGEX = /^flow_[0-9a-f]{40}$/;
export const workflowRefSchema = z.object({
  projectId: idSchema.optional(),
  runId: idSchema,
  name: z.string().max(200).optional(),
  state: z.string().min(1).max(64).optional(),
  completed: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
});
export type WorkflowRef = z.infer<typeof workflowRefSchema>;
export function readWorkflowRef(block: { extra?: Record<string, unknown> } | undefined): WorkflowRef | undefined {
  const candidate = block?.extra?.workflowRef;
  if (candidate === undefined) return undefined;
  const parsed = workflowRefSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}
export type Project = z.infer<typeof projectSchema>;
export type CreateProject = z.infer<typeof createProjectSchema>;
export type ProjectEdit = z.infer<typeof projectEditSchema>;
export type ProjectFlow = z.infer<typeof projectFlowSchema>;
export type ProjectFlowCommand = z.infer<typeof projectFlowCommandSchema>;

export type WorkflowFamily = {
  id: string;
  name: string;
  latest: ProjectFlow;
  runs: ProjectFlow[];
  runCount: number;
  lastRunAt?: number;
  lastActivityAt: number;
  archived: boolean;
  pinned: boolean;
};

function flowActivityAt(flow: Pick<ProjectFlow, "createdAt" | "finishedAt" | "progress">): number {
  let latest = Math.max(flow.createdAt, flow.finishedAt ?? 0);
  if (flow.progress) {
    for (const node of flow.progress) {
      latest = Math.max(latest, node.finishedAt ?? 0, node.startedAt ?? 0, node.submittedAt ?? 0);
    }
  }
  return latest;
}

export function groupWorkflowFamilies(
  flows: readonly ProjectFlow[],
  options: { includeArchived?: boolean } = {},
): WorkflowFamily[] {
  const byFamily = new Map<string, ProjectFlow[]>();
  for (const flow of flows) {
    const familyId = flow.rootId ?? flow.id;
    const list = byFamily.get(familyId);
    if (list) list.push(flow);
    else byFamily.set(familyId, [flow]);
  }
  const families: WorkflowFamily[] = [];
  for (const [id, members] of byFamily) {
    const sorted = [...members].sort((left, right) =>
      Number(Boolean(left.supersededBy)) - Number(Boolean(right.supersededBy))
      || (right.generation ?? 1) - (left.generation ?? 1)
      || flowActivityAt(right) - flowActivityAt(left),
    );
    const latest = sorted[0]!;
    const runs = [
      latest,
      ...members
        .filter(item => item !== latest)
        .sort((left, right) =>
          (right.generation ?? 1) - (left.generation ?? 1)
          || flowActivityAt(right) - flowActivityAt(left),
        ),
    ];
    const archived = Boolean(latest.archived ?? runs.some(item => item.archived));
    if (archived && !options.includeArchived) continue;
    const pinned = Boolean(latest.pinned ?? runs.some(item => item.pinned));
    const executed = runs.filter(item => item.state !== "draft");
    const lastRunAt = executed.length ? Math.max(...executed.map(flowActivityAt)) : undefined;
    const lastActivityAt = Math.max(...runs.map(flowActivityAt));
    families.push({
      id,
      name: latest.name,
      latest,
      runs,
      runCount: executed.length,
      lastRunAt,
      lastActivityAt,
      archived,
      pinned,
    });
  }
  families.sort((left, right) =>
    Number(left.archived) - Number(right.archived)
    || Number(right.pinned) - Number(left.pinned)
    || right.lastActivityAt - left.lastActivityAt
    || right.latest.createdAt - left.latest.createdAt,
  );
  return families;
}

/** Plain-Chinese workflow status for SuperAgent-facing output. Mirrors the
 * App's flow label so the SA never reads `state: "queued"` as "not started"
 * while its nodes are already running. */
export function projectFlowStatusLabel(flow: Pick<ProjectFlow, "state" | "displayState" | "issue" | "pauseMode" | "progress" | "outcome">): string {
  if (flow.issue === "stopping") return "正在停止";
  if (flow.issue === "manual_pause") return "已暂停";
  if (flow.pauseMode === "interrupt") return "暂停中";
  if (flow.progress?.some(item => item.attention)) return "等你处理";
  if (flow.issue === "pausing") return "暂停中";
  if (flow.issue === "approval_required" || flow.progress?.some(item => item.state === "approval")) return "等待审批";
  const running = (flow.state === "queued" || flow.state === "ready") && (flow.displayState === "running" || !!flow.progress?.some(projectNodeRunning));
  if (flow.issue === "stopped") return "已停止";
  if (running) return "运行中";
  if (flow.state === "draft") return "草稿";
  if (flow.state === "queued") return "排队中";
  if (flow.state === "ready") return "待执行";
  return flow.state === "completed" ? (flow.outcome === "issues" ? "已完成 · 有问题" : "已完成") : flow.state === "paused" ? "已暂停" : "失败";
}

/** Adds resolved `status` labels to workflow listings printed for the SA. */
export function withProjectStatusLabels(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const label = (item: unknown) => {
    const parsed = projectFlowSchema.safeParse(item);
    if (!parsed.success) return item;
    const flow = parsed.data;
    return { ...(item as object), status: projectFlowStatusLabel(flow),
      ...(flow.progress ? { progress: flow.progress.map((node, index) => ({ ...((item as { progress: object[] }).progress[index] ?? {}), status: projectNodeStatusLabel(node) })) } : {}) };
  };
  if (Array.isArray(record.items)) return { ...record, items: record.items.map(label) };
  if ("state" in record && "id" in record) return label(record);
  return value;
}
