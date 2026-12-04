import { z } from "zod";

export const CONVERSATION_ENGINE_CAPABILITY = "conversation.engine.v1";
export const CONVERSATION_ENGINE_CATALOG_CAPABILITY = "conversation.engine.v2";
export const conversationEngineSchema = z.enum(["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp"]);
export const legacyConversationEngineSchema = conversationEngineSchema.extract(["codex", "claude"]);
export const conversationModelSchema = z.string().trim().max(512);
export const conversationExecutionSchema = z.strictObject({ engine: conversationEngineSchema, model: conversationModelSchema.optional() });
export const conversationEngineChoicesSchema = z.object({ engines: z.array(z.object({
  id: conversationEngineSchema,
  models: z.array(z.object({ id: z.string(), label: z.string().optional() })),
})) });
export type ConversationExecution = z.infer<typeof conversationExecutionSchema>;
export const conversationModelPatchSchema = z.strictObject({ model: conversationModelSchema });
