import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { blocksText, conversationSchema } from "../src/client-protocol/index.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import { attachGateway } from "../src/gateway/service.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { HubServer } from "../src/hub/server.js";
import { HubPromptQueue } from "../src/hub/prompt-queue.js";
import { HubStore } from "../src/hub/store.js";
import { loadInstanceConfig } from "../src/state/instance-config.js";
import type { CodexAdapter } from "../src/codex/adapter.js";
import { Bridge, type AccessStoreLike, type SessionManagerLike } from "../src/runtime/bridge.js";

async function ownerToken(hub: HubServer) {
  const device = "engine_test_device", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, device);
  await hub.auth.approve(pair.code, "local-owner");
  const challenge = await hub.auth.challenge(device, device, nonce, device);
  return (await hub.auth.authenticate(device, sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
}

it.each(["managed", "standalone"])("routes %s Bot conversations to their own engine and model", async kind => {
  const root = await mkdtemp(path.join(os.tmpdir(), "conversation-engines-"));
  const stateDir = path.join(root, "bot"), workspacePath = path.join(stateDir, "workspace"), alternateFile = path.join(stateDir, "alt.json"), antigravityFile = path.join(stateDir, "antigravity.json");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", workspacePath, locale: "en" }));
  await writeFile(alternateFile, JSON.stringify({ engine: "claude" }));
  await writeFile(antigravityFile, JSON.stringify({ engine: "antigravity" }));
  const managed = kind === "managed";
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), ...(managed ? { managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } } : {}) });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,engine,workspace_path,secret_hash) VALUES('bot','Writer','codex',?,?)", [workspacePath, hashSecret(secret)]);
  const handle = (engine: "codex" | "claude" | "antigravity") => vi.fn<Bridge["handleAuthorizedMessage"]>(async turn => {
    expect((await loadInstanceConfig(stateDir)).engine).toBe(engine);
    expect(turn.workspaceOverride).toBe(workspacePath);
    return { text: `${engine} ${turn.engineOverride?.model ?? "default"}` } as Awaited<ReturnType<CoreBridgeLike["handleAuthorizedMessage"]>>;
  });
  const codex = handle("codex"), claude = handle("claude"), antigravity = handle("antigravity");
  const access: AccessStoreLike = { load: vi.fn<AccessStoreLike["load"]>(async () => ({ multiChat: false, policy: "allowlist", allowlist: [], pairedUsers: [], pendingPairs: [] })), issuePairingCode: vi.fn() };
  const sessions: SessionManagerLike = { getOrCreateSession: vi.fn(async () => ({ sessionId: "engine-session" })), bindSession: vi.fn() };
  const adapter: CodexAdapter = { createSession: vi.fn(), sendUserMessage: vi.fn() };
  const asBridge = (handler: typeof claude): Bridge => {
    const bridge = new Bridge(access, sessions, adapter);
    vi.spyOn(bridge, "handleAuthorizedMessage").mockImplementation(async input => handler(input));
    return bridge;
  };
  const close = vi.fn(async () => {});
  let alternateAvailable = true;
  const models = [{ id: "claude-one" }, { id: "claude-two" }];
  const rows = () => [
    { id: "codex" as const, available: true, models: [{ id: "codex-one" }] },
    { id: "antigravity" as const, available: true, models: [{ id: "agy-one" }] },
    { id: "claude" as const, available: alternateAvailable, models },
    { id: "deepseek" as const, available: false, models: [] },
  ].map(row => ({ ...row, defaultModel: "", defaultEffort: "", models: row.models.map(model => ({ ...model, efforts: [""] })) }));
  if (managed) {
    await hub.store.db.run("INSERT INTO managed_bots VALUES('bot','owner','engine-fixture','{}')");
  }
  const sharedCatalog = managed ? vi.spyOn(BotManager.prototype, "catalog").mockImplementation(async () => ({ engines: rows() })) : undefined;
  const sharedEngine = managed ? vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async engine => ({ ...rows().find(row => row.id === engine)!, readAt: Date.now() })) : undefined;
  const worker = await attachGateway({ stateDir, botId: "bot", secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: codex },
    conversationEngines: {
      choices: async () => ({ engines: [{ id: "codex" as const, models: [{ id: "codex-one" }] }, { id: "antigravity" as const, models: [{ id: "agy-one" }] }, ...(alternateAvailable ? [{ id: "claude" as const, models }] : [])] }),
      get: async engine => { if (engine === "antigravity") return { file: antigravityFile, bridge: asBridge(antigravity), destroy: close }; if (!alternateAvailable) throw new Error("unavailable"); return { file: alternateFile, bridge: asBridge(claude), destroy: close }; }, close,
    },
  });
  try {
    const token = await ownerToken(hub);
    const request = (route: string, method = "GET", body?: unknown) => fetch(hub.url + route, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const payload = { v: 1, type: "conversation.create", conversationType: "direct", botIds: ["bot"], title: "Writer" };
    const create = (clientActionId: string, execution?: { engine: string; model: string }) => request("/api/conversations", "POST", { ...payload, clientActionId, execution });
    const catalog = "/api/bots/bot/conversation-engines";
    const choices = await (await request(`${catalog}?includeAll=1`, "GET")).json();
    expect(choices).toMatchObject({ engines: expect.arrayContaining([{ id: "antigravity", models: [{ id: "agy-one" }] }]) });
    if (managed) {
      const botChoices = await (await request("/api/bots/catalog?includePi=1&includeOmp=1", "GET")).json();
      expect(choices.engines.map((entry: { id: string }) => entry.id)).toEqual(botChoices.engines.filter((entry: { available: boolean }) => entry.available).map((entry: { id: string }) => entry.id));
      expect(sharedCatalog).toHaveBeenCalledWith(workspacePath);
      expect((await create("chat_missing", { engine: "deepseek", model: "" })).status).toBe(409);
    }
    expect((await (await request(catalog, "GET")).json()).engines.map((entry: { id: string }) => entry.id)).not.toContain("antigravity");
    const codexChat = conversationSchema.parse(await (await create("chat_codex")).json());
    const claudeChat = conversationSchema.parse(await (await create("chat_claude", { engine: "claude", model: "claude-one" })).json());
    const agyChat = conversationSchema.parse(await (await create("chat_agy", { engine: "antigravity", model: "agy-one" })).json());
    expect(agyChat.execution).toEqual({ engine: "antigravity", model: "agy-one" });
    expect(codexChat.execution).toEqual({ engine: "codex" });
    expect(claudeChat.execution).toEqual({ engine: "claude", model: "claude-one" });
    expect(claudeChat.botIds).toEqual(codexChat.botIds);
    expect(claudeChat.workspacePath).toBe(codexChat.workspacePath);
    expect(conversationSchema.parse(await (await create("chat_claude", { engine: "claude", model: "claude-one" })).json()).id).toBe(claudeChat.id);
    expect((await create("chat_claude", { engine: "codex", model: "codex-one" })).status).toBe(409);
    expect((await create("chat_wrong_model", { engine: "claude", model: "codex-one" })).status).toBe(409);
    const send = (conversationId: string, clientMsgId: string) => hub.store.sendMessage("owner", { conversationId, clientMsgId, text: "Write a paragraph.", attachments: [] });
    await Promise.all([send(codexChat.id, "codex_first"), send(claudeChat.id, "claude_first"), send(agyChat.id, "agy_first")]);
    await expect.poll(() => antigravity.mock.calls[0]?.[0].engineOverride?.model, { timeout: 5_000 }).toBe("agy-one");
    await expect.poll(() => [codex.mock.calls.length, claude.mock.calls.length], { timeout: 5_000 }).toEqual([1, 1]);
    expect(codex.mock.calls[0]?.[0].conversationKey).not.toEqual(claude.mock.calls[0]?.[0].conversationKey);
    expect(claude.mock.calls[0]?.[0].engineOverride?.model).toBe("claude-one");
    const modelRoute = `/api/conversations/${claudeChat.id}/model`;
    expect((await request(modelRoute, "PUT", { engine: "codex", model: "codex-one" })).status).toBe(400);
    expect((await request(modelRoute, "PUT", { model: "claude-two" })).status).toBe(200);
    await send(claudeChat.id, "claude_second");
    await expect.poll(() => claude.mock.calls[1]?.[0].engineOverride?.model, { timeout: 5_000 }).toBe("claude-two");
    expect(claude.mock.calls[1]?.[0].conversationKey).toBe(claude.mock.calls[0]?.[0].conversationKey);
    expect((await hub.store.bots("owner"))[0]?.engine).toBe("codex");
    alternateAvailable = false;
    expect((await create("chat_unavailable", { engine: "claude", model: "claude-one" })).status).toBe(409);
    await send(claudeChat.id, "claude_unavailable");
    await expect.poll(async () => JSON.stringify(await hub.store.db.all("SELECT * FROM messages WHERE conversation_id=? AND status='error'", [claudeChat.id])), { timeout: 5_000 }).toContain("No fallback engine was used");
    expect(codex).toHaveBeenCalledTimes(1);
    expect(claude).toHaveBeenCalledTimes(2);
  } finally { sharedCatalog?.mockRestore(); sharedEngine?.mockRestore(); await worker.disconnect(); await hub.close(); await rm(root, { recursive: true, force: true }); }
}, 20_000);

it("backfills a legacy private chat without replacing its native session binding", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "legacy-conversation-engine-"));
  let store = await HubStore.open(root);
  try {
    await store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot','Writer','claude','unused')");
    const direct = await store.createConversation("owner", ["bot"], "Old chat", "old_direct");
    const group = await store.createConversation("owner", ["bot"], "Old group", "old_group", { type: "group" });
    await store.db.run("UPDATE conversations SET session_id='original-native',binding_id='original-binding' WHERE id=?", [direct.id]);
    await store.sendMessage("owner", { conversationId: direct.id, clientMsgId: "old_message", text: "Keep this history.", attachments: [] });
    await store.db.exec("ALTER TABLE conversations DROP COLUMN execution_json");
    await store.db.close();
    store = await HubStore.open(root);
    await store.db.run("UPDATE bots SET engine='codex' WHERE id='bot'");
    expect(await store.conversationForBot("bot", direct.id)).toMatchObject({ execution: { engine: "claude" }, sessionId: "original-native", bindingId: "original-binding" });
    expect((await store.pendingForBot("bot")).map(message => blocksText(message.blocks))).toContain("Keep this history.");
    expect((await store.conversationForBot("bot", group.id)).execution).toBeUndefined();
    const queue = new HubPromptQueue(store);
    expect(await queue.take("bot", direct.id, () => true, true, "codex")).toBeUndefined();
    expect(await queue.claim("bot", true, false, () => true, true, true, true, undefined, "codex")).toEqual([]);
    const [resumed] = await queue.claim("bot", true, false, () => true, true, true, true, undefined, "claude");
    expect(resumed?.conversationId).toBe(direct.id);
  } finally { await store.db.close(); await rm(root, { recursive: true, force: true }); }
});
