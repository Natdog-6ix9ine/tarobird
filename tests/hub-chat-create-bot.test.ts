import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseChatBotCommand, resolveChatBotModel } from "../src/client-protocol/chat-create-bot.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { HubServer } from "../src/hub/server.js";
import { hashSecret } from "../src/hub/auth.js";
import { bootstrapTrusted, deviceFields, loginFor, testDevice } from "./helpers/pairing-invite.js";

const command = "帮我创建一个codex机器人，用6.2sol模型，叫做文档编写";
const engine = (ids: string[]) => ({ id: "codex" as const, available: true, answered: true, readAt: Date.now(), models: ids.map(id => ({ id, efforts: [""] })), defaultModel: "", defaultEffort: "" });

afterEach(() => vi.restoreAllMocks());

it("recognizes explicit requests without guessing a missing model or accepting quotes and batches", () => {
  const requested = parseChatBotCommand(command)!;
  expect(requested).toEqual({ engine: "codex", name: "文档编写", model: "6.2sol" });
  expect(parseChatBotCommand('创建 Codex Bot，名称为 文档编写，模型为 6.2 sol。')).toMatchObject({ name: "文档编写" });
  expect(parseChatBotCommand('/create-bot codex "My Bot" gpt-6.2-sol')).toMatchObject({ name: "My Bot" });
  for (const text of [`> ${command}`, `“${command}”`, `${command}\n再创建一个`, "帮我创建三个 codex 机器人，用6.2sol模型，叫做文档编写", "帮我创建一个codex机器人，叫做文档编写"]) expect(parseChatBotCommand(text)).toBeUndefined();
  expect(resolveChatBotModel({ engines: [engine(["", "gpt-6.2-sol", "gpt-6.2-luna"])] }, requested)).toBe("gpt-6.2-sol");
  expect(resolveChatBotModel({ engines: [engine(["gpt-6.2-luna"])] }, requested)).toBeUndefined();
  expect(resolveChatBotModel({ engines: [engine(["gpt-6.2-sol", "gpt-6.2sol"])] }, requested)).toBeUndefined();
});

it("creates once for a paired owner in their active private chat and never falls back to a different model", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taro-chat-create-"));
  const hub = await HubServer.start({ stateDir: root, managedBots: { entrypoint: path.resolve("tests/fixtures/managed-bot-worker.mjs"), env: { ...process.env, CODEX_EXECUTABLE: process.execPath } } });
  try {
    const ownerDevice = { ...testDevice("own-dev"), platform: "android" as const }, memberDevice = testDevice("member-dev");
    await bootstrapTrusted(hub.auth, deviceFields(ownerDevice));
    await hub.store.db.run("INSERT INTO users(id,name,role) VALUES('member','Member','member')");
    await bootstrapTrusted(hub.auth, deviceFields(memberDevice), "member");
    const owner = (await loginFor(hub.auth, ownerDevice)).token, member = (await loginFor(hub.auth, memberDevice)).token;
    for (const endpoint of ["grants", "cross-host-grants"]) {
      for (const method of ["GET", "POST"]) {
        const retired = await fetch(hub.url + "/api/bot-messages/" + endpoint, { method, headers: { Authorization: "Bearer " + owner } });
        expect(retired.status).toBe(410);
        expect(await retired.json()).toMatchObject({ error: "bot_message_grants_retired" });
      }
    }
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('existing','Existing',?,'codex')", [hashSecret("fixture-secret")]);
    const chat = await hub.store.createConversation("owner", ["existing"], "Private", "private");
    const group = await hub.store.createConversation("owner", ["existing"], "Group", "group", { type: "group" });
    const post = (id: string, requestId: string, text = command, token = owner) => fetch(hub.url + "/api/conversations/" + id + "/create-bot", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ requestId, text }) });
    const catalog = vi.spyOn(BotManager.prototype, "engineCatalog").mockResolvedValue({ ...engine(["gpt-6.2-sol"]), answered: false });
    expect((await post(chat.id, "one", command, member)).status).toBe(403);
    expect((await post(group.id, "one")).status).toBe(403);
    expect((await post(chat.id, "one", "> " + command)).status).toBe(400);
    expect(catalog).not.toHaveBeenCalled();
    expect((await post(chat.id, "one")).status).toBe(409);
    catalog.mockResolvedValue({ ...engine(["gpt-6.2-sol", "gpt-6.2-luna"]), confirmedIds: ["gpt-6.2-luna"] });
    expect((await post(chat.id, "one")).status).toBe(409);
    expect(await hub.store.db.get("SELECT 1 FROM managed_bots")).toBeUndefined();
    catalog.mockResolvedValue(engine(["gpt-6.2-sol"]));
    const made = await post(chat.id, "one");
    expect(made.status).toBe(201);
    const bot = await made.json();
    expect(bot).toMatchObject({ name: "文档编写", engine: "codex", model: "gpt-6.2-sol", workspacePath: expect.stringContaining("workspace") });
    catalog.mockClear().mockResolvedValue(engine([]));
    const retry = await post(chat.id, "one");
    expect(retry.status).toBe(201);
    expect(await retry.json()).toMatchObject({ id: bot.id, model: bot.model });
    expect((await post(chat.id, "one", command.replace("文档编写", "其他"))).status).toBe(409);
    expect(catalog).not.toHaveBeenCalled();
    await hub.store.updateConversation("owner", chat.id, { archived: true });
    expect((await post(chat.id, "two")).status).toBe(403);
    expect((await post(chat.id, "one")).status).toBe(403);
    expect(await hub.store.db.all("SELECT bot_id FROM managed_bots")).toEqual([{ bot_id: bot.id }]);
  } finally { await hub.close(); await rm(root, { recursive: true, force: true }); }
});
