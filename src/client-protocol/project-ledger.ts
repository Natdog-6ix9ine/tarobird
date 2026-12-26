import { z } from "zod";
import { ASSISTANT_ROUTER_PAYLOADS } from "./assistant.js";
import { idSchema } from "./id.js";
export { PROJECT_ROUTER_TOOL } from "./project-router-name.js";

/** Source framework v1: one owner dialog, a planning router and Host-owned records.
 * Only projects created with this marker use the ledger. */
export const PROJECT_FRAMEWORK = "source-v1" as const;
export const projectFrameworkSchema = z.literal(PROJECT_FRAMEWORK);
export const projectRolesSchema = z.strictObject({
  planning: idSchema, requirement: idSchema, executor: idSchema,
  /** Only in projects made before the assistant took over the drafting of Bots. */
  creator: idSchema.optional(),
});
export type ProjectRoles = z.infer<typeof projectRolesSchema>;

export const PROJECT_TASK_CONCURRENCY = 4;
export const PROJECT_TASK_MAX_ATTEMPTS = 3;
/** Returns of one task that planning may make on its own; new words from the owner reset the count. */
export const PROJECT_TASK_MAX_REWORKS = 2;
/** Stops a planning loop from dispatching work without end. */
export const PROJECT_REQUIREMENT_MAX_TASKS = 20;
export const PROJECT_UNVERIFIED_LABEL = "未经独立验收";

const text = (max: number) => z.string().trim().min(1).max(max);
const time = z.number().int().nonnegative();

export const requirementStatusSchema = z.enum(["planning", "clarifying", "ready", "dispatched", "parked", "done", "cancelled"]);
export type RequirementStatus = z.infer<typeof requirementStatusSchema>;
export const requirementSchema = z.strictObject({
  id: idSchema, projectId: idSchema, seq: z.number().int().positive(), title: text(120),
  /** The owner's exact words, copied by the Host and never rewritten by a Bot. */
  originalText: z.string().min(1).max(200_000),
  spec: z.string().max(40_000).optional(), status: requirementStatusSchema,
  planningConversationId: idSchema.optional(), requirementConversationId: idSchema.optional(),
  createdAt: time, updatedAt: time,
});
export type Requirement = z.infer<typeof requirementSchema>;

export const projectTaskKindSchema = z.enum(["write", "read", "merge", "create_bot"]);
export type ProjectTaskKind = z.infer<typeof projectTaskKindSchema>;
export const projectTaskStatusSchema = z.enum(["queued", "working", "waiting_owner", "needs_decision", "done", "failed", "cancelled"]);
export type ProjectTaskStatus = z.infer<typeof projectTaskStatusSchema>;
export const projectTaskSchema = z.strictObject({
  id: idSchema, projectId: idSchema, requirementId: idSchema, kind: projectTaskKindSchema,
  title: text(120), goal: text(20_000), acceptance: text(8000), status: projectTaskStatusSchema,
  botId: idSchema.optional(), conversationId: idSchema.optional(), inputMessageId: idSchema.optional(),
  branch: z.string().max(200).optional(), worktree: z.string().max(4096).optional(),
  baseCommit: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  /** Another write task whose finished, possibly unmerged, branch this one starts from. */
  basedOn: idSchema.optional(),
  attempts: z.number().int().min(0).max(PROJECT_TASK_MAX_ATTEMPTS),
  /** Starts at 1; each return to the same task (rework) begins a new round with fresh attempts. */
  round: z.number().int().positive(),
  result: z.string().max(20_000).optional(),
  /** True only with an independent check; an executor's own claim leaves it false. */
  verified: z.boolean(),
  createdAt: time, updatedAt: time,
});
export type ProjectTask = z.infer<typeof projectTaskSchema>;

export const requirementQuestionSchema = z.strictObject({
  id: idSchema, projectId: idSchema, requirementId: idSchema, round: z.number().int().positive(),
  text: text(4000), options: z.array(text(400)).max(6), recommendation: z.string().trim().max(1000).optional(),
  status: z.enum(["prepared", "asked", "answered", "withdrawn"]),
  answer: z.string().max(200_000).optional(), createdAt: time, updatedAt: time,
});
export type RequirementQuestion = z.infer<typeof requirementQuestionSchema>;

/** Spreadsheet-style label: 1 -> A, 26 -> Z, 27 -> AA. */
export function requirementLabel(seq: number): string {
  let rest = seq, label = "";
  while (rest > 0) { rest--; label = String.fromCharCode(65 + rest % 26) + label; rest = Math.floor(rest / 26); }
  return `需求 ${label}`;
}
export const questionLabel = (seq: number, round: number) => `${requirementLabel(seq)} · 第 ${round} 问`;

export const projectRouterRoleSchema = z.enum(["sa", "planning", "requirement", "assistant"]);
export type ProjectRouterRole = z.infer<typeof projectRouterRoleSchema>;

const empty = z.strictObject({});
const revision = z.number().int().nonnegative();
/** Payload of each router operation. Ids only select a record: authority always
 * comes from the authenticated Bot and conversation, never from these values. */
export const PROJECT_ROUTER_PAYLOADS = {
  "status": empty,
  "report.read": z.strictObject({ taskId: idSchema }),
  "memory.read": z.strictObject({
    requirementId: idSchema.optional().describe("Read the full specification and decisions of this one requirement. Without it only the newest specifications come in full."),
  }),
  // The owner's words are copied by the Host, so these carry no text.
  "requirement.submit": z.strictObject({ title: text(120) }),
  "requirement.amend": z.strictObject({ requirementId: idSchema }),
  "requirement.park": z.strictObject({ requirementId: idSchema }),
  "requirement.resume": z.strictObject({ requirementId: idSchema }),
  /** Goes to the one question this requirement has open; question ids change between rounds. */
  "answer.submit": z.strictObject({ requirementId: idSchema }),
  "stop.request": z.strictObject({ requirementId: idSchema }),
  "merge.request": z.strictObject({ taskIds: z.array(idSchema).min(1).max(12) }),
  "clarify.request": z.strictObject({ focus: text(4000) }),
  "question.review": z.strictObject({ keep: z.array(idSchema).max(20), withdraw: z.array(idSchema).max(20) }),
  "spec.save": z.strictObject({ spec: text(40_000) }),
  "task.dispatch": z.strictObject({
    expectedRevision: revision,
    tasks: z.array(z.strictObject({
      kind: z.enum(["write", "read", "create_bot"]), title: text(120), goal: text(20_000), acceptance: text(8000),
      basedOn: idSchema.optional().describe("Only for write: id of the write task whose unmerged work this task needs. It starts from that branch once that task is done."),
      botId: idSchema.optional().describe("Only for write and read: id of a Bot listed under workers in status. Leave it out for the general executor."),
    })).min(1).max(8),
  }),
  "task.stop": z.strictObject({ taskId: idSchema }),
  "task.rework": z.strictObject({ expectedRevision: revision, taskId: idSchema,
    title: text(120).optional().describe("New title. Give it when the old title no longer fits the goal."), goal: text(20_000), acceptance: text(8000) }),
  "decision.record": z.strictObject({ text: text(4000) }),
  "question.prepare": z.strictObject({ text: text(4000), options: z.array(text(400)).max(6).default([]), recommendation: z.string().trim().max(1000).optional() }),
  "spec.propose": z.strictObject({ spec: text(40_000) }),
  ...ASSISTANT_ROUTER_PAYLOADS,
} as const;
export type ProjectRouterOperation = keyof typeof PROJECT_ROUTER_PAYLOADS;
export const PROJECT_ROUTER_OPERATIONS = Object.keys(PROJECT_ROUTER_PAYLOADS) as [ProjectRouterOperation, ...ProjectRouterOperation[]];

export const PROJECT_ROUTER_PERMISSIONS: Record<ProjectRouterRole, readonly ProjectRouterOperation[]> = {
  sa: ["status", "report.read", "memory.read", "requirement.submit", "requirement.amend", "requirement.park", "requirement.resume", "answer.submit", "stop.request", "merge.request"],
  planning: ["status", "report.read", "memory.read", "clarify.request", "question.review", "spec.save", "task.dispatch", "task.rework", "task.stop", "decision.record"],
  requirement: ["memory.read", "question.prepare", "spec.propose"],
  assistant: ["app.status", "bot.propose", "project.propose", "settings.propose"],
};

export const projectRouterRequestSchema = z.strictObject({
  requestId: idSchema, operation: z.enum(PROJECT_ROUTER_OPERATIONS), data: z.record(z.string(), z.unknown()).default({}),
});
export type ProjectRouterRequest = z.infer<typeof projectRouterRequestSchema>;
