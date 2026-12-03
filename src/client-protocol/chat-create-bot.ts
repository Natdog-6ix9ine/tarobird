import { z } from "zod";
import { createBotSchema, type BotCatalog, type CreateBotInput } from "./bots.js";

export const TRUSTED_BOT_COLLABORATION = "bot-collaboration.trusted-workspace.v1";
export const CHAT_CREATE_BOT = "bots.create-from-chat.v1";
export const chatCreateBotRequestSchema = z.object({ requestId: createBotSchema.shape.requestId, text: z.string().max(300) }).strict();
export type ChatBotCommand = Pick<CreateBotInput, "engine" | "model" | "name">;

export function parseChatBotCommand(text: string): ChatBotCommand | undefined {
  if (/[\r\n]/.test(text) || text.length > 300) return;
  const source = text.trim();
  const explicit = /^\/create-bot\s+(\w+)\s+"([^"\r\n]{1,100})"\s+(\S+)$/iu.exec(source);
  const natural = /^(?:请|请你|帮我)?(?:在(?:这台|当前)主机(?:上)?[ \t]*)?(?:创建|新建)\s*(?:一个\s*)?(\w+)\s*(?:Bot|机器人)\s*[,，]\s*(?:叫做?|名称(?:是|为))\s*([^，,。！!；;“”"\x60]{1,100})\s*[,，]\s*(?:用|使用|模型(?:是|为))\s*([\w. /:+-]+?)(?:\s*模型)?[。！!]?$/iu.exec(source);
  const reverse = /^(?:请|请你|帮我)?(?:在(?:这台|当前)主机(?:上)?[ \t]*)?(?:创建|新建)\s*(?:一个\s*)?(\w+)\s*(?:Bot|机器人)\s*[,，]\s*(?:用|使用|模型(?:是|为))\s*([\w. /:+-]+?)(?:\s*模型)?\s*[,，]\s*(?:叫做?|名称(?:是|为))\s*([^，,。！!；;“”"\x60]{1,100})[。！!]?$/iu.exec(source);
  const match = explicit ?? natural ?? reverse;
  if (!match) return;
  const reversed = match === reverse;
  const engine = createBotSchema.shape.engine.safeParse(match[1]?.toLowerCase());
  const name = createBotSchema.shape.name.safeParse(match[reversed ? 3 : 2]);
  const model = match[reversed ? 2 : 3]?.trim();
  if (!engine.success || !name.success || !model) return;
  return { engine: engine.data, name: name.data, model };
}

export function resolveChatBotModel(catalog: BotCatalog, command: ChatBotCommand): string | undefined {
  const engine = catalog.engines.find(entry => entry.id === command.engine && entry.available);
  if (!engine) return;
  const requested = command.model.toLowerCase();
  const exact = engine.models.find(model => model.id && model.id.toLowerCase() === requested);
  if (exact) return exact.id;
  const codexAlias = (value: string) => value.toLowerCase().replace(/^gpt[\s-]*/, "").replace(/[\s-]/g, "");
  const matches = new Set(engine.models.filter(model => model.id && (model.label?.toLowerCase() === requested ||
    command.engine === "codex" && /^\d+\.\d+[a-z]+$/.test(codexAlias(requested)) && codexAlias(model.id) === codexAlias(requested))).map(model => model.id));
  return matches.size === 1 ? [...matches][0] : undefined;
}
