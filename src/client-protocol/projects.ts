import { z } from "zod";
import { idSchema } from "./id.js";
import { conversationEngineSchema } from "./conversation-engine.js";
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

export const PROJECT_BOT_ROLES = ["sa", "reviewer", "planning", "requirement", "executor", "creator"] as const;
export type ProjectBotRole = (typeof PROJECT_BOT_ROLES)[number];
/** Engines the Host can lock down; executor and creator may use any engine. */
export const PROJECT_LOCKED_ENGINES = ["deepseek", "claude"] as const;
export const projectRoleAllowsEngine = (role: ProjectBotRole, engine: string): boolean =>
  role === "executor" || role === "creator" || (PROJECT_LOCKED_ENGINES as readonly string[]).includes(engine);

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
  z.strictObject({ action: z.literal("reuse"), botId: idSchema, approval: z.boolean() }),
  z.strictObject({ action: z.literal("share"), botId: idSchema, borrowable: z.boolean() }),
  z.strictObject({ action: z.literal("create"), requestId: idSchema, name: createBotSchema.shape.name, approval: z.boolean(), settings: workerSettings.optional(),
    borrowable: z.boolean().optional(),
    persona: z.string().trim().max(4000).refine(value => !value.includes("<!-- TaroBot persona:")).optional() }),
  z.strictObject({ action: z.literal("approval"), botId: idSchema, approval: z.boolean() }),
]);
export type ProjectBotCommand = z.infer<typeof projectBotCommandSchema>;
const projectRoleBotSchema = z.strictObject({
  engine: createBotSchema.shape.engine,
  model: createBotSchema.shape.model.default(""),
  effort: createBotSchema.shape.effort.default(""),
}).refine(settings => createBotSchema.safeParse({ ...settings, requestId: "role", name: "role" }).success);
export const createProjectSchema = z.strictObject({
  requestId: idSchema, name: z.string().trim().min(1).max(72),
  engine: conversationEngineSchema, folders: z.array(directory).min(1).max(12),
  bots: z.strictObject({
    sa: projectRoleBotSchema.optional(),
    reviewer: projectRoleBotSchema.optional(),
    planning: projectRoleBotSchema.optional(),
    requirement: projectRoleBotSchema.optional(),
    executor: projectRoleBotSchema.optional(),
    creator: projectRoleBotSchema.optional(),
  }).optional(),
});
export const projectSchema = createProjectSchema.omit({ requestId: true, bots: true }).extend({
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
export type Project = z.infer<typeof projectSchema>;
export type CreateProject = z.infer<typeof createProjectSchema>;
export type ProjectEdit = z.infer<typeof projectEditSchema>;
