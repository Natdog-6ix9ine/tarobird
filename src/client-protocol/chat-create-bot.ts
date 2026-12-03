import { z } from "zod";
import { createBotSchema, type BotCatalog, type CreateBotInput } from "./bots.js";

export const TRUSTED_BOT_COLLABORATION = "bot-collaboration.trusted-workspace.v1";
export const CHAT_CREATE_BOT = "bots.create-from-chat.v1";
export const chatCreateBotRequestSchema = z.object({ requestId: createBotSchema.shape.requestId, text: z.string().max(300) }).strict();
export type ChatBotCommand = Pick<CreateBotInput, "engine" | "model" | "name">;

const explicitCommand = /^\/create-bot\s+(?<engine>\w+)\s+"(?<name>[^"\r\n]{1,100})"\s+(?<model>\S+)$/iu;
const naturalPrefix = /^(?:请|请你|帮我)?(?:在(?:这台|当前)主机(?:上)?[ \t]*)?(?:创建|新建)\s*(?:一个\s*)?(?<engine>\w+)\s*(?:Bot|机器人)/u;
const separator = /\s*[,，]\s*/u;
const naturalName = /(?:叫做?|名称(?:是|为))\s*(?<name>[^，,。！!；;“”"\x60]{1,100})/u;
const naturalModel = /(?:用|使用|模型(?:是|为))\s*(?<model>[\w. /:+-]+?)(?:\s*模型)?/u;
const naturalEnd = /[。！!]?$/u;
const naturalCommand = (first: RegExp, second: RegExp) =>
  new RegExp([naturalPrefix, separator, first, separator, second, naturalEnd].map(part => part.source).join(""), "iu");
const nameFirst = naturalCommand(naturalName, naturalModel);
const modelFirst = naturalCommand(naturalModel, naturalName);

export function parseChatBotCommand(text: string): ChatBotCommand | undefined {
  if (/[\r\n]/.test(text) || text.length > 300) return;
  const source = text.trim();
  const match = explicitCommand.exec(source)?.groups ?? nameFirst.exec(source)?.groups ?? modelFirst.exec(source)?.groups;
  if (!match) return;
  const engine = createBotSchema.shape.engine.safeParse(match.engine?.toLowerCase());
  const name = createBotSchema.shape.name.safeParse(match.name);
  const model = match.model?.trim();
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
