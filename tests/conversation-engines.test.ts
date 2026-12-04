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
import { HubServer } from "../src/hub/server.js";
import { HubPromptQueue } from "../src/hub/prompt-queue.js";
import { HubStore } from "../src/hub/store.js";
import { loadInstanceConfig } from "../src/state/instance-config.js";

async function ownerToken(hub: HubServer) {
  const device = "engine_test_device", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, device);
  await hub.auth.approve(pair.code, "local-owner");
  const challenge = await hub.auth.challenge(device, device, nonce, device);
  return (await hub.auth.authenticate(device, sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
}

it("routes one Bot's private conversations to their own engine and model without sharing native session keys", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "conversation-engines-"));
  const stateDir = path.join(root, "bot"), workspacePath = path.join(stateDir, "workspace"), alternateFile = path.join(stateDir, "alt.json");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", workspacePath, locale: "en" }));
  await writeFile(alternateFile, JSON.stringify({ engine: "claude" }));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,engine,workspace_path,secret_hash) VALUES('bot','Writer','codex',?,?)", [workspacePath, hashSecret(secret)]);
  const handle = (engine: "codex" | "claude") => vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async turn => {
    expect((await loadInstanceConfig(stateDir)).engine).toBe(engine);
    expect(turn.workspaceOverride).toBe(workspacePath);
    return { text: `${engine} ${turn.engineOverride?.model ?? "default"}` } as Awaited<ReturnType<CoreBridgeLike["handleAuthorizedMessage"]>>;
  });
  const codex = handle("codex"), claude = handle("claude");
  const close = vi.fn(async () => {});
  let alternateAvailable = true;
  const models = [{ id: "claude-one" }, { id: "claude-two" }];
  const worker = await attachGateway({ stateDir, botId: "bot", secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: codex },
    conversationEngines: {
      choices: async () => ({ engines: [{ id: "codex" as const, models: [{ id: "codex-one" }] }, ...(alternateAvailable ? [{ id: "claude" as const, models }] : [])] }),
      get: async () => { if (!alternateAvailable) throw new Error("unavailable"); return { file: alternateFile, bridge: { handleAuthorizedMessage: claude }, destroy: close }; }, close,
    },
  });
  try {
    const token = await ownerToken(hub);
    const request = (route: string, method = "GET", body?: unknown) => fetch(hub.url + route, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const payload = { v: 1, type: "conversation.create", conversationType: "direct", botIds: ["bot"], title: "Writer" };
    const create = (clientActionId: string, execution?: { engine: string; model: string }) => request("/api/conversations", "POST", { ...payload, clientActionId, execution });
    const codexChat = conversationSchema.parse(await (await create("chat_codex")).json());
    const claudeChat = conversationSchema.parse(await (await create("chat_claude", { engine: "claude", model: "claude-one" })).json());
    expect(codexChat.execution).toEqual({ engine: "codex" });
    expect(claudeChat.execution).toEqual({ engine: "claude", model: "claude-one" });
    expect(claudeChat.botIds).toEqual(codexChat.botIds);
    expect(claudeChat.workspacePath).toBe(codexChat.workspacePath);
    expect(conversationSchema.parse(await (await create("chat_claude", { engine: "claude", model: "claude-one" })).json()).id).toBe(claudeChat.id);
    expect((await create("chat_claude", { engine: "codex", model: "codex-one" })).status).toBe(409);
    expect((await create("chat_wrong_model", { engine: "claude", model: "codex-one" })).status).toBe(409);
    const send = (conversationId: string, clientMsgId: string) => hub.store.sendMessage("owner", { conversationId, clientMsgId, text: "Write a paragraph.", attachments: [] });
    await Promise.all([send(codexChat.id, "codex_first"), send(claudeChat.id, "claude_first")]);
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
  } finally { await worker.disconnect(); await hub.close(); await rm(root, { recursive: true, force: true }); }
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
