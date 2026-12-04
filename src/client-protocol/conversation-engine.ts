import { z } from "zod";

export const CONVERSATION_ENGINE_CAPABILITY = "conversation.engine.v1";
export const conversationEngineSchema = z.enum(["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp"]);
export const conversationExecutionSchema = z.strictObject({ engine: conversationEngineSchema, model: z.string().trim().max(128).optional() });
export const selectableConversationEngineSchema = z.enum(["codex", "claude"]);
export const conversationEngineChoicesSchema = z.object({ engines: z.array(z.object({
  id: selectableConversationEngineSchema,
  models: z.array(z.object({ id: z.string(), label: z.string().optional() })),
})) });
export type ConversationExecution = z.infer<typeof conversationExecutionSchema>;
export const conversationModelPatchSchema = z.strictObject({ model: z.string().trim().max(128) });
