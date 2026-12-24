import { z } from "zod";
import { idSchema, textSchema } from "./index.js";
import { botMessageTargetSchema, isBotControl } from "./bot-messages.js";
import { messageHostIdSchema } from "./bot-message-grants.js";

export const AGENT_HANDOFF_CAPABILITY = "agent-handoff.v1";
export const UNIFIED_HANDOFF_CAPABILITY = "agent-handoff.unified.v1";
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
