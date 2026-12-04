import { z } from "zod";
import { agentBusWritableConfigSchema } from "./agent-bus.js";
import { agentWorkflowConfigSchema } from "./agent-handoff.js";
import { botDraftSchema } from "./bot-draft.js";
import { messageHostIdSchema } from "./bot-message-grants.js";
import { createBotSchema } from "./bots.js";
import { idSchema } from "./index.js";

const existing = z.object({ botId: idSchema }).strict();
const { name, engine, model, effort, capabilityIds } = createBotSchema.shape;
const proposed = z.object({ newBot: z.object({ name, engine, model, effort, capabilityIds }).strict() }).strict();
const member = z.object({ bot: z.union([existing, proposed]), instruction: z.string().trim().max(8000).optional() }).strict();
export const legacyWorkflowDraftSchema = z.object({ name: z.string().trim().min(1).max(80), mode: z.enum(["chain", "fan", "verify", "crew"]), coordinator: existing, members: z.array(member).min(1).max(11) }).strict().superRefine((draft, context) => {
  const result = agentBusWritableConfigSchema.safeParse({ ...draft, coordinator: draft.coordinator, members: draft.members.map((item, index) => ({ botId: "bot_" + index, instruction: item.instruction })) });
  if (!result.success) context.addIssue({ code: "custom", message: "workflow_draft_members" });
});
const networkStep = z.strictObject({
  bot: z.union([z.strictObject({ hostId: messageHostIdSchema, botId: idSchema }), z.strictObject({ newBot: botDraftSchema }), z.null()]),
  instruction: z.string().trim().max(2000),
});
export const networkWorkflowDraftSchema = z.strictObject({
  scope: z.literal("network"), name: agentWorkflowConfigSchema.shape.name,
  steps: z.array(networkStep).min(2).max(5),
});
export type NetworkWorkflowDraft = z.infer<typeof networkWorkflowDraftSchema>;
export type LegacyWorkflowDraft = z.infer<typeof legacyWorkflowDraftSchema>;
export const workflowDraftSchema = z.union([networkWorkflowDraftSchema, legacyWorkflowDraftSchema]);
export type WorkflowDraft = z.infer<typeof workflowDraftSchema>;

export function parseWorkflowDraft(text: string): WorkflowDraft | null {
  const match = /(?:^|\n)```tarobird-workflow[ \t]*\r?\n([\s\S]{1,48000}?)\r?\n```(?:\s|$)/.exec(text);
  if (!match) return null;
  try { return workflowDraftSchema.parse(JSON.parse(match[1]!)); }
  catch { return null; }
}
