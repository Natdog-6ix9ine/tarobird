import { z } from "zod";
import { createBotSchema } from "./bots.js";

export const PROJECT_APPROVAL_POLICY_MAX_CHARS = 4000;

/** Engine, model and effort of one project post. An empty model or effort is the engine's own default. */
export const projectRoleSettingsSchema = z.strictObject({
  engine: createBotSchema.shape.engine,
  model: createBotSchema.shape.model.default(""),
  effort: createBotSchema.shape.effort.default(""),
}).refine(settings => createBotSchema.safeParse({ ...settings, requestId: "role", name: "role" }).success);
export type ProjectRoleSettings = z.infer<typeof projectRoleSettingsSchema>;
