import { z } from "zod";
import { idSchema } from "./id.js";
import { conversationEngineSchema } from "./conversation-engine.js";
import { createBotSchema } from "./bots.js";
import { projectFrameworkSchema, projectRolesSchema } from "./project-ledger.js";
import { PROJECT_APPROVAL_POLICY_MAX_CHARS, projectRoleSettingsSchema } from "./project-role-settings.js";
import { projectTweaksSchema } from "./project-roles.js";

export { PROJECT_APPROVAL_POLICY_MAX_CHARS };

export const PROJECTS_CAPABILITY = "projects.v1";
export const PROJECT_HUMAN_DECISION_ERROR = "project_human_decision_required";
export const PROJECT_HUMAN_DECISION_MESSAGE =
  "该审批只能由你本人在已配对的桌面或手机 App 中确认。Bot 和命令行均不能代为批准或拒绝。";
export const PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES = 120;
export const PROJECT_OBSERVE_MIN_INTERVAL_MINUTES = 30;
export const PROJECT_OBSERVE_MAX_INTERVAL_MINUTES = 100_000_000;
/** Read only: projects stored by older builds may still carry this setting. */
export const projectObserveSchema = z.strictObject({
  enabled: z.boolean(),
  botId: idSchema.optional(),
  intervalMinutes: z.number().int().min(PROJECT_OBSERVE_MIN_INTERVAL_MINUTES).max(PROJECT_OBSERVE_MAX_INTERVAL_MINUTES)
    .default(PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES),
  lastRunAt: z.number().int().nonnegative().optional(),
});

export const PROJECT_BOT_ROLES = ["sa", "reviewer", "planning", "requirement", "executor", "creator"] as const;
export type ProjectBotRole = (typeof PROJECT_BOT_ROLES)[number];
/** Engines the Host can lock down; executor and creator may use any engine. */
export const PROJECT_LOCKED_ENGINES = ["deepseek", "claude"] as const;
export const projectRoleAllowsEngine = (role: ProjectBotRole, engine: string): boolean =>
  role === "executor" || role === "creator" || (PROJECT_LOCKED_ENGINES as readonly string[]).includes(engine);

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
export const createProjectSchema = z.strictObject({
  requestId: idSchema, name: z.string().trim().min(1).max(72),
  engine: conversationEngineSchema, folders: z.array(directory).min(1).max(12),
  bots: z.strictObject({
    sa: projectRoleSettingsSchema.optional(),
    reviewer: projectRoleSettingsSchema.optional(),
    planning: projectRoleSettingsSchema.optional(),
    requirement: projectRoleSettingsSchema.optional(),
    executor: projectRoleSettingsSchema.optional(),
    creator: projectRoleSettingsSchema.optional(),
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
  /** The built-in reviewer; stays known while approvals are off and approvalBotId is absent. */
  reviewerId: idSchema.optional(),
  /** Present, possibly empty, on every project that follows the post defaults. */
  tweaks: projectTweaksSchema.optional(),
});
export const projectListSchema = z.object({ items: z.array(projectSchema) });
export const projectEditSchema = z.union([
  z.strictObject({ pinned: z.boolean() }), z.strictObject({ archived: z.boolean() }), z.strictObject({ autoExecute: z.boolean() }),
]);

export type Project = z.infer<typeof projectSchema>;
export type CreateProject = z.infer<typeof createProjectSchema>;
export type ProjectEdit = z.infer<typeof projectEditSchema>;
