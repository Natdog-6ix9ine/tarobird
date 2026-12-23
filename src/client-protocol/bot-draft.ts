import { z } from "zod";
import { createBotSchema } from "./bots.js";

export const CHAT_DRAFT_CAPABILITY = "chat.draft.v1";

const { name, engine, model, effort } = createBotSchema.shape;
export const botDraftSchema = z.strictObject({ name, engine, model, effort })
  .refine(draft => createBotSchema.strip().safeParse({ ...draft, requestId: "draft" }).success);
export type BotDraft = z.infer<typeof botDraftSchema>;

export const projectBotDraftSchema = botDraftSchema.safeExtend({
  permission: z.enum(["normal", "bypass"]).default("normal"),
  /** Only a proposal: it fills the form the owner edits and confirms. */
  persona: z.string().trim().min(1).max(2000).refine(value => !value.includes("<!-- TaroBot persona:")).optional(),
});
export type ProjectBotDraft = z.infer<typeof projectBotDraftSchema>;

export function parseBotDraft(text: string) {
  return parseDraft(text, botDraftSchema);
}

export function parseProjectBotDraft(text: string) {
  return parseDraft(text, projectBotDraftSchema);
}

function parseDraft<Draft>(text: string, schema: z.ZodType<Draft>): Draft | null {
  const pattern = /(?:^|\n)```tarobird-bot[ \t]*\r?\n([\s\S]{1,4000}?)\r?\n```(?=\s|$)/g;
  const match = pattern.exec(text);
  if (!match || pattern.exec(text)) return null;
  try { return schema.parse(JSON.parse(match[1]!)); }
  catch { return null; }
}
