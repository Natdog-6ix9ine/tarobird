import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ASSISTANT_PENDING_LIMIT, ASSISTANT_REQUEST_ID, assistantStateSchema } from "../src/client-protocol/assistant.js";
import type { CreateBotInput } from "../src/client-protocol/bots.js";
import type { HubEvent } from "../src/client-protocol/index.js";
import type { ProjectRouterOperation } from "../src/client-protocol/project-ledger.js";
import type { ProjectRoleSettings } from "../src/client-protocol/project-role-settings.js";
import { PROJECT_HUMAN_DECISION_ERROR, projectSchema } from "../src/client-protocol/projects.js";
import { botInstructionsPath, replaceBotPersona, withBotInstructions, writeBotInstructions } from "../src/runtime/bot-instructions.js";
import { assistantBotId } from "../src/hub/assistant-identity.js";
import { Assistant, ASSISTANT_MESSAGE_PREFIX, type AssistantOptions } from "../src/hub/assistant.js";
import { writeDeviceCapabilitiesInTransaction } from "../src/hub/local-controller.js";
import { ASSISTANT_PERSONA } from "../src/hub/project-framework-personas.js";
import { LEDGER_MESSAGE_PREFIX } from "../src/hub/project-ledger.js";
import type { DesiredBotSettings } from "../src/hub/project-role-applier.js";
import { ProjectRoles, type OwnerAction } from "../src/hub/project-roles.js";
import { HubError, HubStore } from "../src/hub/store.js";

const OWNER = "owner", DEVICE = "owner_device", BOT = assistantBotId(OWNER);
const human: OwnerAction = { deviceId: DEVICE, botProvenance: false };
const guard = async () => undefined;
const flash: ProjectRoleSettings = { engine: "deepseek", model: "flash", effort: "" };
const opus: ProjectRoleSettings = { engine: "claude", model: "opus", effort: "high" };

let root: string, folder: string, store: HubStore, roles: ProjectRoles, assistant: Assistant, options: AssistantOptions;
let applied: { botId: string; desired: DesiredBotSettings }[], applyFails: boolean, created: CreateBotInput[], seq: number;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "assistant-"));
  folder = path.join(root, "work");
  await mkdir(folder);
  store = await HubStore.open(root);
  await store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES(?,?,?,?,?,0,1,1)", [DEVICE, OWNER, "Desktop", "desktop", "key"]);
  await writeDeviceCapabilitiesInTransaction(store.db, { id: DEVICE, publicKey: "key", pairing: true, controller: true, interactiveDecision: true, source: "native-desktop" });
  applied = []; applyFails = false; created = []; seq = 0;
  const applier = {
    applySettings: async (botId: string, desired: DesiredBotSettings) => { applied.push({ botId, desired }); if (applyFails) throw new Error("offline"); },
    settingsWaiting: async () => false,
  };
  const check: AssistantOptions["check"] = async requests => requests.map(({ role, settings }) => {
    if (role !== "executor" && settings.engine !== "deepseek" && settings.engine !== "claude") throw new HubError("project_role_engine_unsupported", 409);
    if (settings.model === "missing") throw new HubError("model_unavailable", 409);
    return { ...settings, model: settings.model || (settings.engine === "deepseek" ? "flash" : "") };
  });
  roles = new ProjectRoles({ store, check, applier });
  options = {
    store, stateDir: root, check, applier, roles,
    bots: {
      // Like BotManager: the id follows from the request, and a repeated request returns the same Bot.
      create: vi.fn(async (owner: string, input: CreateBotInput, validate?: () => Promise<void>) => {
        const id = `client_${createHash("sha256").update(`${owner}:${input.requestId}`).digest("hex").slice(0, 24)}`;
        await store.db.transaction(async () => {
          await validate?.();
          const saved = await store.db.get<{ specification_json: string }>("SELECT specification_json FROM managed_bots WHERE bot_id=?", [id]);
          if (saved && saved.specification_json !== JSON.stringify(input)) throw new HubError("idempotency_conflict", 409);
          if (saved) return;
          created.push(input);
          await store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,?,?,?)", [id, input.name, "x", input.engine, input.model, input.effort]);
          await store.db.run("INSERT INTO managed_bots VALUES(?,?,?,?)", [id, owner, input.requestId, JSON.stringify(input)]);
        });
        await mkdir(path.join(root, "bots", id), { recursive: true });
        return { id } as never;
      }) as never,
      engineAvailable: (engine => engine !== "pi") as never,
      engineCatalog: (async () => ({ available: true, defaultModel: "flash", models: [{ id: "flash", label: "Flash", efforts: ["low"] }] })) as never,
    },
    createProject: vi.fn(async () => ({}) as never),
    conversationCreated: vi.fn(),
  };
  assistant = new Assistant(options);
});
afterEach(async () => { await store.db.close(); await rm(root, { recursive: true, force: true }); });

const command = (input: Parameters<Assistant["command"]>[1], action = human) => assistant.command(OWNER, input, guard, action);
const setup = async () => (await command({ action: "setup", settings: flash })).conversationId!;
const say = async (conversationId: string, text: string, fromBot = false) => (await store.sendMessage(OWNER, { conversationId, clientMsgId: `m${++seq}`, text, attachments: [],
  ...(fromBot ? { botSource: { hostId: "h", hostName: "Host", botId: "planner", botName: "规划", requestId: `r${seq}`, hops: 1 } } : {}) })).message.id;
const call = (chat: string, context: string, operation: ProjectRouterOperation, data: Record<string, unknown> = {}, requestId = `q${++seq}`) =>
  assistant.route(BOT, chat, context, { requestId, operation, data });
const cards = () => store.db.all<{ id: string; state: string; result: string | null; text: string }>("SELECT id,state,result,text FROM assistant_cards ORDER BY rowid");
const cardMessage = async (id: string) => (await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [id]))!.blocks_json;
async function decide(cardId: string, allow: boolean, deviceId = DEVICE) {
  const events: HubEvent[] = [];
  await store.db.transaction(() => assistant.decideCardInTransaction({ cardId, requestId: cardId.slice(4), allow, actor: { userId: OWNER, deviceId }, events }));
  store.emitCommitted(events);
}
const lastCard = async () => (await cards()).at(-1)!;
async function seedProject(id: string) {
  const owner = createHash("sha256").update(JSON.stringify(OWNER)).digest("hex");
  await store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`projects:v1:${owner}:${id}`, JSON.stringify(projectSchema.parse({
    id, name: `Project ${id}`, engine: "deepseek", folders: [folder], memory: folder, botId: `sa_${id}`, conversationId: `chat_${id}`, createdAt: 1,
    pinned: false, archived: false, framework: "source-v1", tweaks: {}, reviewerId: `reviewer_${id}`, workers: [{ id: `reviewer_${id}`, name: "审批员", approval: false }],
    roles: { planning: `planning_${id}`, requirement: `requirement_${id}`, executor: `executor_${id}` },
  }))]);
}

it("is set up once from the owner's device, with one chat, its persona and the project defaults", async () => {
  expect(await assistant.state(OWNER, guard)).toEqual({ botId: null, conversationId: null, settings: null, waiting: false });
  await expect(command({ action: "chat" })).rejects.toMatchObject({ code: "assistant_not_set_up" });
  await expect(command({ action: "setup", settings: flash }, { deviceId: DEVICE, botProvenance: true })).rejects.toMatchObject({ code: PROJECT_HUMAN_DECISION_ERROR });
  await expect(command({ action: "setup", settings: { engine: "codex", model: "", effort: "" } })).rejects.toMatchObject({ code: "project_role_engine_unsupported" });
  expect(created).toEqual([]);

  const [first, again] = await Promise.all([command({ action: "setup", settings: flash }), command({ action: "setup", settings: flash })]);
  expect(assistantStateSchema.parse(first)).toEqual({ botId: BOT, conversationId: expect.any(String), settings: flash, waiting: false });
  expect(again).toEqual(first);
  expect(created).toHaveLength(1);
  expect(created[0]).toMatchObject({ requestId: ASSISTANT_REQUEST_ID, name: "助理", permission: "normal", workspace: "" });
  expect(options.conversationCreated).toHaveBeenCalledTimes(1);
  expect((await roles.state(OWNER, guard)).defaults!.posts.executor).toEqual(flash);
  expect(await readFile(botInstructionsPath(path.join(root, "bots", BOT)), "utf8")).toContain(ASSISTANT_PERSONA);
  await expect(command({ action: "setup", settings: opus })).rejects.toMatchObject({ code: "assistant_exists" });
  await expect(store.deleteBot(OWNER, BOT, "助理")).rejects.toMatchObject({ code: "assistant_bot_fixed" });
});

it("changes its engine through the applier, retries after a Host start, and opens a new chat after archiving", async () => {
  const chat = await setup();
  applyFails = true;
  expect(await command({ action: "settings", settings: opus })).toMatchObject({ settings: opus, waiting: true });
  applyFails = false;
  await assistant.resume();
  expect(applied.at(-1)).toEqual({ botId: BOT, desired: { ...opus, permission: "normal", conversationId: chat } });
  expect(await assistant.state(OWNER, guard)).toMatchObject({ settings: opus, waiting: false });
  // Setting up again must not try to create the Bot with other settings.
  expect(await command({ action: "setup", settings: opus })).toMatchObject({ conversationId: chat });

  expect(await command({ action: "chat" })).toMatchObject({ conversationId: chat });
  await store.db.run("UPDATE conversations SET archived=1 WHERE id=?", [chat]);
  expect((await assistant.state(OWNER, guard)).conversationId).toBeNull();
  const next = (await command({ action: "chat" })).conversationId;
  expect(next).toEqual(expect.any(String));
  expect(next).not.toBe(chat);
});

it("records settings changed on the Bot page only for itself", async () => {
  await setup();
  expect(await assistant.recordBotSettings(OWNER, "someone_else", opus)).toBe(false);
  expect(await assistant.recordBotSettings(OWNER, BOT, { ...flash, effort: "high" })).toBe(true);
  expect((await assistant.state(OWNER, guard)).settings).toEqual({ ...flash, effort: "high" });
});

it("updates its persona on a Host start, but keeps an owner's edit", async () => {
  await setup();
  const home = path.join(root, "bots", BOT), file = botInstructionsPath(home);
  await withBotInstructions(home, (target, document) => writeBotInstructions(target, replaceBotPersona(document, "主人自己写的")));
  await assistant.resume();
  expect(await readFile(file, "utf8")).toContain("主人自己写的");
  expect(await readFile(file, "utf8")).not.toContain(ASSISTANT_PERSONA);
});

it("proposes only from the owner's own words in its own visible chat", async () => {
  const chat = await setup(), draft = { name: "写作", engine: "deepseek", model: "", effort: "" };
  await expect(call(chat, "msg_unknown", "app.status")).rejects.toMatchObject({ code: "project_router_context_required" });
  const relayed = await say(chat, "来自别的 Bot", true);
  await expect(call(chat, relayed, "bot.propose", draft)).rejects.toMatchObject({ code: "assistant_notice_turn" });
  const context = await say(chat, "建一个写作 Bot");
  await expect(call(chat, context, "requirement.submit", { title: "x" })).rejects.toMatchObject({ code: "project_router_forbidden" });
  await store.db.run("UPDATE conversations SET hidden=1 WHERE id=?", [chat]);
  await expect(call(chat, context, "bot.propose", draft)).rejects.toMatchObject({ code: "assistant_notice_turn" });
  await store.db.run("UPDATE conversations SET hidden=0 WHERE id=?", [chat]);
  expect(await cards()).toEqual([]);

  expect(await call(chat, context, "app.status")).toMatchObject({ ok: true, projectDefaults: { posts: { sa: flash } }, projects: [], bots: [] });
  expect(await call(chat, context, "app.status", { engine: "deepseek" })).toMatchObject({ engine: "deepseek", models: [{ id: "flash", efforts: ["low"] }] });
});

it("creates a Bot only after the owner's click, once, with its persona", async () => {
  const chat = await setup(), context = await say(chat, "建一个写作 Bot");
  const draft = { name: "写作", engine: "deepseek", model: "", effort: "", permission: "bypass", persona: "只写文档。\n不改代码。" };
  expect(await call(chat, context, "bot.propose", draft, "once")).toMatchObject({ ok: true, card: "pending" });
  expect(await call(chat, context, "bot.propose", draft, "once")).toMatchObject({ ok: true, card: "pending" });
  await expect(call(chat, context, "bot.propose", { ...draft, name: "别的" }, "once")).rejects.toMatchObject({ code: "idempotency_conflict" });
  expect(await cards()).toHaveLength(1);
  const card = await lastCard();
  expect(card.id.startsWith(ASSISTANT_MESSAGE_PREFIX) && card.id.startsWith(LEDGER_MESSAGE_PREFIX)).toBe(true);
  expect(card.text).toContain("⚠️ 完全访问");
  expect(card.text).toContain("> 不改代码。");
  expect(created).toHaveLength(1);

  await assistant.execute(card.id);
  expect(created).toHaveLength(1);
  await decide(card.id, true);
  await expect(decide(card.id, true)).rejects.toMatchObject({ code: "project_approval_stale" });
  await Promise.all([assistant.execute(card.id), assistant.execute(card.id)]);
  expect(created).toHaveLength(2);
  expect(created[1]).toMatchObject({ name: "写作", engine: "deepseek", model: "flash", permission: "bypass", workspace: "" });
  expect(await lastCard()).toMatchObject({ state: "done" });
  expect(await cardMessage(card.id)).toContain("已创建");
  const bot = await store.db.get<{ bot_id: string }>("SELECT bot_id FROM managed_bots WHERE bot_id<>?", [BOT]);
  expect(await readFile(botInstructionsPath(path.join(root, "bots", bot!.bot_id)), "utf8")).toContain("只写文档。");
});

it("does nothing after a refusal, limits open cards, and finishes an accepted card after a restart", async () => {
  const chat = await setup(), context = await say(chat, "建几个 Bot");
  for (let index = 0; index < ASSISTANT_PENDING_LIMIT; index++) await call(chat, context, "bot.propose", { name: `Bot ${index}`, engine: "deepseek", model: "", effort: "" });
  await expect(call(chat, context, "bot.propose", { name: "too many", engine: "deepseek", model: "", effort: "" })).rejects.toMatchObject({ code: "assistant_too_many_pending" });
  const [refused, accepted] = await cards();
  await decide(refused!.id, false);
  await assistant.execute(refused!.id);
  expect(created).toHaveLength(1);
  expect(await cardMessage(refused!.id)).toContain("没有同意");

  await decide(accepted!.id, true);
  // The Host stopped between the click and the work.
  await new Assistant(options).resume();
  expect(created.map(item => item.name)).toEqual(["助理", "Bot 1"]);
});

it("creates a project in existing folders and reports a failure on the card", async () => {
  const chat = await setup(), context = await say(chat, "建工程");
  await expect(call(chat, context, "project.propose", { name: "官网", folders: [path.join(root, "missing")] })).rejects.toMatchObject({ code: "workspace_unavailable" });
  await call(chat, context, "project.propose", { name: "官网", folders: [folder] });
  const card = await lastCard();
  await decide(card.id, true);
  vi.mocked(options.createProject).mockRejectedValueOnce(new HubError("project_host_directory", 400));
  await assistant.execute(card.id);
  expect(await lastCard()).toMatchObject({ state: "failed", result: expect.stringContaining("数据目录") });

  await call(chat, context, "project.propose", { name: "官网", folders: [folder] });
  await decide((await lastCard()).id, true);
  await assistant.execute((await lastCard()).id);
  expect(await lastCard()).toMatchObject({ state: "done" });
  const [, input] = vi.mocked(options.createProject).mock.calls.at(-1)!;
  expect(input.name).toBe("官网");
  expect(await realpath(input.folders[0]!)).toBe(await realpath(folder));
});

it("changes defaults and one project's settings, keeping what was not named", async () => {
  const chat = await setup(), context = await say(chat, "改设置");
  await seedProject("p");
  const post = (settings: unknown, projectId?: string) => ({ changes: [{ target: "post", post: "executor", settings, ...(projectId ? { projectId } : {}) }] });
  await expect(call(chat, context, "settings.propose", post({ engine: "deepseek" }))).rejects.toMatchObject({ code: "assistant_change_empty" });
  await expect(call(chat, context, "settings.propose", post(null))).rejects.toMatchObject({ code: "assistant_default_required" });
  await expect(call(chat, context, "settings.propose", post({ engine: "claude" }, "unknown"))).rejects.toMatchObject({ code: "project_not_found" });
  await expect(call(chat, context, "settings.propose", post({ engine: "claude", model: "missing" }))).rejects.toMatchObject({ code: "model_unavailable" });

  await call(chat, context, "settings.propose", { changes: [
    ...post({ engine: "claude", model: "opus", effort: "high" }, "p").changes, { target: "approval", approval: { mode: "suggest" } },
  ] });
  await decide((await lastCard()).id, true);
  await assistant.execute((await lastCard()).id);
  expect(await lastCard()).toMatchObject({ state: "done", result: "已修改。" });
  let state = await roles.state(OWNER, guard);
  expect(state.projects[0]!.posts.executor).toMatchObject({ settings: opus, tweaked: true });
  expect(state.defaults!.posts.executor).toEqual(flash);
  expect(state.defaults!.approval).toEqual({ mode: "suggest", policy: "" });

  // Only the effort is new: engine and model stay. Then back to the default.
  await call(chat, context, "settings.propose", post({ engine: "claude", effort: "low" }, "p"));
  await decide((await lastCard()).id, true);
  await assistant.execute((await lastCard()).id);
  state = await roles.state(OWNER, guard);
  expect(state.projects[0]!.posts.executor.settings).toEqual({ ...opus, effort: "low" });
  await call(chat, context, "settings.propose", post(null, "p"));
  await decide((await lastCard()).id, true);
  await assistant.execute((await lastCard()).id);
  expect((await roles.state(OWNER, guard)).projects[0]!.posts.executor).toMatchObject({ settings: flash, tweaked: false });
});

it("refuses a settings card whose starting point has changed meanwhile, or whose device was revoked", async () => {
  const chat = await setup(), context = await say(chat, "改设置");
  const change = (settings: ProjectRoleSettings) => call(chat, context, "settings.propose", { changes: [{ target: "post", post: "sa", settings }] });
  await change(opus);
  const { revision } = await roles.state(OWNER, guard);
  await roles.command(OWNER, { action: "default", revision, post: "sa", settings: { ...opus, model: "sonnet" } }, guard, human);
  await decide((await lastCard()).id, true);
  await assistant.execute((await lastCard()).id);
  expect(await lastCard()).toMatchObject({ state: "failed", result: expect.stringContaining("已经被改过") });
  expect((await roles.state(OWNER, guard)).defaults!.posts.sa.model).toBe("sonnet");

  await change(opus);
  await decide((await lastCard()).id, true);
  await store.db.run("UPDATE devices SET revoked=1 WHERE id=?", [DEVICE]);
  await assistant.execute((await lastCard()).id);
  expect(await lastCard()).toMatchObject({ state: "failed", result: expect.stringContaining("设备已经失效") });
  expect((await roles.state(OWNER, guard)).defaults!.posts.sa.model).toBe("sonnet");
});
