import { z } from "zod";
import { idSchema } from "./id.js";
import { PROJECT_APPROVAL_POLICY_MAX_CHARS, projectRoleSettingsSchema } from "./project-role-settings.js";

/** The five project posts the owner sees. Each has one default on this Host; a project stores only its tweaks. */
export const PROJECT_POSTS = ["sa", "planning", "requirement", "executor", "reviewer"] as const;
export type ProjectPost = (typeof PROJECT_POSTS)[number];
export const projectPostSchema = z.enum(PROJECT_POSTS);

/** auto: the reviewer decides, only risky actions reach the owner. suggest: it advises, the owner decides. off: everything goes to the owner. */
export const projectApprovalSchema = z.strictObject({
  mode: z.enum(["auto", "suggest", "off"]),
  policy: z.string().trim().max(PROJECT_APPROVAL_POLICY_MAX_CHARS).default(""),
});
export type ProjectApproval = z.infer<typeof projectApprovalSchema>;
export const DEFAULT_PROJECT_APPROVAL: ProjectApproval = { mode: "auto", policy: "" };

export const projectRoleDefaultsSchema = z.strictObject({
  posts: z.strictObject({
    sa: projectRoleSettingsSchema, planning: projectRoleSettingsSchema, requirement: projectRoleSettingsSchema,
    executor: projectRoleSettingsSchema, reviewer: projectRoleSettingsSchema,
  }),
  approval: projectApprovalSchema,
});
export type ProjectRoleDefaults = z.infer<typeof projectRoleDefaultsSchema>;

/** The differences one project keeps. Whole settings per post: a model only makes sense with its engine. */
export const projectTweaksSchema = z.strictObject({
  sa: projectRoleSettingsSchema.optional(), planning: projectRoleSettingsSchema.optional(), requirement: projectRoleSettingsSchema.optional(),
  executor: projectRoleSettingsSchema.optional(), reviewer: projectRoleSettingsSchema.optional(),
  approval: projectApprovalSchema.optional(),
});
export type ProjectTweaks = z.infer<typeof projectTweaksSchema>;

const changeValueSchema = z.union([projectRoleSettingsSchema, projectApprovalSchema]).nullable();
export const projectRoleChangeSchema = z.strictObject({
  id: idSchema, at: z.number().int(),
  /** The settings of one post, or the approval rules. */
  target: z.union([projectPostSchema, z.literal("approval")]),
  /** Absent: the default changed. Present: the tweak of this project changed. */
  project: z.strictObject({ id: idSchema, name: z.string() }).optional(),
  /** null: no value; a project then follows the default. */
  before: changeValueSchema, after: changeValueSchema,
  /** Set when this change took an earlier one back. */
  revertOf: idSchema.optional(),
});
export type ProjectRoleChange = z.infer<typeof projectRoleChangeSchema>;

export const projectPostStateSchema = z.strictObject({
  botId: idSchema,
  /** What the project wants: its tweak, else the default. */
  settings: projectRoleSettingsSchema,
  tweaked: z.boolean(),
  /** The Bot takes the settings over once its current work is finished. */
  waiting: z.boolean(),
});
export const projectRolesProjectSchema = z.strictObject({
  id: idSchema, name: z.string(), archived: z.boolean(),
  posts: z.strictObject({
    sa: projectPostStateSchema, planning: projectPostStateSchema, requirement: projectPostStateSchema,
    executor: projectPostStateSchema, reviewer: projectPostStateSchema,
  }),
  approval: projectApprovalSchema, approvalTweaked: z.boolean(),
});
export type ProjectRolesProject = z.infer<typeof projectRolesProjectSchema>;

export const PROJECT_ROLE_HISTORY_LIMIT = 100;
/** GET /api/project-roles, and the reply to every write below. */
export const projectRolesStateSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  /** null until the owner has chosen an engine for the first time; projects cannot be created before that. */
  defaults: projectRoleDefaultsSchema.nullable(),
  projects: z.array(projectRolesProjectSchema),
  /** Newest first, at most PROJECT_ROLE_HISTORY_LIMIT. */
  history: z.array(projectRoleChangeSchema),
});
export type ProjectRolesState = z.infer<typeof projectRolesStateSchema>;

const revision = z.number().int().nonnegative();
/** POST /api/project-roles. A stale revision is refused with 409 project_roles_conflict. */
export const projectRolesCommandSchema = z.discriminatedUnion("action", [
  /** First choice only: the same settings for all five posts, approval rules at their default. */
  z.strictObject({ action: z.literal("setup"), revision, settings: projectRoleSettingsSchema }),
  z.strictObject({ action: z.literal("default"), revision, post: projectPostSchema, settings: projectRoleSettingsSchema }),
  z.strictObject({ action: z.literal("default-approval"), revision, approval: projectApprovalSchema }),
  /** settings null: drop the tweak and follow the default again. */
  z.strictObject({ action: z.literal("tweak"), revision, projectId: idSchema, post: projectPostSchema, settings: projectRoleSettingsSchema.nullable() }),
  z.strictObject({ action: z.literal("tweak-approval"), revision, projectId: idSchema, approval: projectApprovalSchema.nullable() }),
  z.strictObject({ action: z.literal("revert"), revision, changeId: idSchema }),
]);
export type ProjectRolesCommand = z.infer<typeof projectRolesCommandSchema>;
