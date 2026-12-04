import { z } from "zod";
import { idSchema, textSchema } from "./index.js";
import { botMessageTargetSchema, isBotControl } from "./bot-messages.js";
import { messageHostIdSchema } from "./bot-message-grants.js";

export const AGENT_HANDOFF_CAPABILITY = "agent-handoff.v1";
export const UNIFIED_HANDOFF_CAPABILITY = "agent-handoff.unified.v1";
export const AGENT_WORKFLOW_DIRECTORY_CAPABILITY = "agent-workflow.directory.v1";
const handoffPeerSchema = z.object({ hostId: messageHostIdSchema, hostName: z.string(), botId: idSchema, name: z.string(), online: z.boolean(), local: z.literal(true).optional() });
export const agentHandoffDirectorySchema = z.object({ bots: z.array(handoffPeerSchema).max(256) });
export type AgentHandoffPeer = z.infer<typeof handoffPeerSchema>;

const sourceSchema = z.object({ sourceBotId: idSchema, requestId: idSchema.regex(/^handoff_/) });

const handoffTargetSchema = z.object({ targetHostId: messageHostIdSchema, targetBotId: idSchema }).strict();
export const agentHandoffSendSchema = sourceSchema.extend({
  ...handoffTargetSchema.shape,
  text: textSchema.refine(value => !!value.trim() && !isBotControl(value)),
}).strict();

export const agentHandoffWaitSchema = sourceSchema.strict();
export const agentHandoffReceiptSchema = botMessageTargetSchema.extend({ requestId: idSchema, messageId: idSchema, duplicate: z.boolean(), status: z.literal("queued") }).strip();
export const agentHandoffResultSchema = z.object({ status: z.enum(["pending", "completed", "failed", "cancelled"]), text: z.string(), truncated: z.literal(true).optional() });
export type AgentHandoffSend = z.infer<typeof agentHandoffSendSchema>;
export type AgentHandoffWait = z.infer<typeof agentHandoffWaitSchema>;
export type AgentHandoffResult = z.infer<typeof agentHandoffResultSchema>;

export const agentWorkflowConfigSchema = z.object({
  sourceBotId: idSchema,
  name: z.string().trim().min(1).max(80),
  steps: z.array(handoffTargetSchema.extend({ instruction: z.string().trim().max(2000) })).min(2).max(5),
}).strict();
export const agentWorkflowCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), config: agentWorkflowConfigSchema }).strict(),
  z.object({ action: z.literal("start"), requestId: idSchema, text: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ action: z.literal("resume"), runId: idSchema }).strict(),
  z.object({ action: z.literal("stop"), runId: idSchema }).strict(),
]);
export const agentWorkflowStateSchema = z.object({
  config: agentWorkflowConfigSchema.optional(),
  run: z.object({
    id: idSchema, config: agentWorkflowConfigSchema, text: z.string(), step: z.number().int().min(0).max(5),
    state: z.enum(["ready", "queued", "paused", "completed", "failed"]),
    result: z.string().optional(), issue: z.string().optional(),
  }).optional(),
});
export type AgentWorkflowConfig = z.infer<typeof agentWorkflowConfigSchema>;
export type AgentWorkflowCommand = z.infer<typeof agentWorkflowCommandSchema>;
export type AgentWorkflowState = z.infer<typeof agentWorkflowStateSchema>;
export const agentWorkflowDirectorySchema = z.object({ items: z.array(z.object({
  conversationId: idSchema, name: agentWorkflowConfigSchema.shape.name,
  state: agentWorkflowStateSchema.shape.run.unwrap().shape.state.optional(),
})) });
export type AgentWorkflowDirectory = z.infer<typeof agentWorkflowDirectorySchema>;
