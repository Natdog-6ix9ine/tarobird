import { z } from "zod";
import { createBotSchema } from "./bots.js";

export const CHAT_DRAFT_CAPABILITY = "chat.draft.v1";

const { name, engine, model, effort } = createBotSchema.shape;
export const botDraftSchema = z.strictObject({ name, engine, model, effort })
  .refine(draft => createBotSchema.safeParse({ ...draft, requestId: "draft" }).success);
export type BotDraft = z.infer<typeof botDraftSchema>;

export function parseBotDraft(text: string): BotDraft | null {
  const pattern = /(?:^|\n)```tarobird-bot[ \t]*\r?\n([\s\S]{1,4000}?)\r?\n```(?=\s|$)/g;
  const match = pattern.exec(text);
  if (!match || pattern.exec(text)) return null;
  try { return botDraftSchema.parse(JSON.parse(match[1]!)); }
  catch { return null; }
}
