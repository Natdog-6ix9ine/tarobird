import { z } from "zod";
import { projectBotDraftSchema } from "./bot-draft.js";
import { conversationEngineSchema } from "./conversation-engine.js";
import { idSchema } from "./id.js";
import { projectRoleSettingsSchema } from "./project-role-settings.js";
import { projectApprovalSchema, projectPostSchema } from "./project-roles.js";

/** The one built-in assistant Bot of an owner. The fixed request id makes its Bot id, and its lock-down, permanent. */
export const ASSISTANT_REQUEST_ID = "assistant_bot_v1";
export const ASSISTANT_PENDING_LIMIT = 5;

/** GET /api/assistant, and the reply to every write below. */
export const assistantStateSchema = z.strictObject({
  /** null until the owner has chosen an engine for it. */
  botId: idSchema.nullable(),
  /** null when there is no assistant yet, or when its chat was archived; send "chat" to open a new one. */
  conversationId: idSchema.nullable(),
  settings: projectRoleSettingsSchema.nullable(),
  /** The Bot takes changed settings over once its current work is finished. */
  waiting: z.boolean(),
});
export type AssistantState = z.infer<typeof assistantStateSchema>;

/** POST /api/assistant, only from the owner's own device. */
export const assistantCommandSchema = z.discriminatedUnion("action", [
  /** First choice. Project posts that have no default yet get the same settings. */
  z.strictObject({ action: z.literal("setup"), settings: projectRoleSettingsSchema }),
  z.strictObject({ action: z.literal("settings"), settings: projectRoleSettingsSchema }),
  z.strictObject({ action: z.literal("chat") }),
]);
export type AssistantCommand = z.infer<typeof assistantCommandSchema>;

const roleSettings = projectRoleSettingsSchema.shape;
const projectId = idSchema.optional().describe("Leave out to change the default that every project follows. Set it to change only this project.");
export const assistantSettingChangeSchema = z.discriminatedUnion("target", [
  z.strictObject({
    target: z.literal("post"), projectId, post: projectPostSchema,
    settings: z.strictObject({
      engine: roleSettings.engine,
      model: roleSettings.model.unwrap().optional().describe("Model id from app.status. Left out: keeps the current model, or the engine's default after an engine change."),
      effort: roleSettings.effort.unwrap().optional().describe("Left out: keeps the current value while engine and model stay the same."),
    }).nullable().describe("null: this project follows the default again."),
  }),
  z.strictObject({
    target: z.literal("approval"), projectId,
    approval: z.strictObject({
      mode: projectApprovalSchema.shape.mode,
      policy: projectApprovalSchema.shape.policy.unwrap().optional().describe("The whole new rule text. Left out: the current rules stay."),
    }).nullable().describe("null: this project follows the default again."),
  }),
]);
export type AssistantSettingChange = z.infer<typeof assistantSettingChangeSchema>;

/** Operations of the assistant's router tool. A proposal only puts a card in the chat; the Host acts after the owner's click. */
export const ASSISTANT_ROUTER_PAYLOADS = {
  "app.status": z.strictObject({ engine: conversationEngineSchema.optional().describe("List all models of this one engine.") }),
  "bot.propose": projectBotDraftSchema,
  "project.propose": z.strictObject({
    name: z.string().trim().min(1).max(72),
    folders: z.array(z.string().trim().min(1).max(4096)).min(1).max(12).describe("Absolute paths of existing folders on this computer. The first one is the working folder."),
  }),
  "settings.propose": z.strictObject({ changes: z.array(assistantSettingChangeSchema).min(1).max(8) }),
} as const;
