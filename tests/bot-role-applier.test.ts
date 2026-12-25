import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCoreConversationKey } from "../src/core/message-normalizer.js";
import { hashSecret } from "../src/hub/auth.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotRoleApplier, WAITING_SETTINGS_FILE } from "../src/hub/bot-role-applier.js";
import { HubStore } from "../src/hub/store.js";
import { updateInstanceConfig, type InstanceEngine } from "../src/state/instance-config.js";
import { SessionStore } from "../src/state/session-store.js";

const FAKE_WORKER = `
import { appendFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2), arg = name => args[args.indexOf(name) + 1];
const stateDir = arg("--state-dir");
const config = JSON.parse(await readFile(path.join(stateDir, "config.json"), "utf8"));
await appendFile(path.join(stateDir, "launch-log.jsonl"), JSON.stringify({
  pid: process.pid, engine: config.engine ?? "codex", model: config.model ?? "", effort: config.effort ?? "",
  approvalMode: config.approvalMode ?? "", claudePermissionMode: config.claudePermissionMode ?? "",
  kimiAutoNeverAskAcknowledged: config.kimiAutoNeverAskAcknowledged === true,
}) + "\\n");
let restartPending = false;
const keepAlive = setInterval(() => {}, 1 << 30);
process.on("message", async (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "shutdown.now") process.exit(0);
  if (message.type === "fixture.finish") process.exit(restartPending ? 75 : 0);
  if (message.type !== "restart.whenIdle" && message.type !== "drain.whenIdle") return;
  const busy = existsSync(path.join(stateDir, "busy.flag"));
  await appendFile(path.join(stateDir, "restart-log.jsonl"), JSON.stringify({ requestId: message.requestId, pid: process.pid, busy }) + "\\n");
  restartPending = true;
  const run = () => { if (!busy) process.exit(75); };
  if (message.requestId && process.send) process.send({ type: "restart.queued", requestId: message.requestId, pid: process.pid }, run);
  else run();
});
process.on("disconnect", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
`;

async function until(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition_timeout");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function lines(file: string): Promise<Record<string, unknown>[]> {
  try {
    return (await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

describe("BotRoleApplier", () => {
  let root: string, store: HubStore, manager: BotManager | undefined, workerPath: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "bot-role-applier-"));
    store = await HubStore.open(path.join(root, "hub"));
    workerPath = path.join(root, "fake-worker.mjs");
    await writeFile(workerPath, FAKE_WORKER);
  });

  afterEach(async () => {
    if (manager) await manager.close();
    manager = undefined;
    await store.db.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  function botDir(botId: string): string { return path.join(root, "bots", botId); }

  async function createBot(botId: string, settings: { engine?: InstanceEngine; model?: string; effort?: string; approvalMode?: string; claudePermissionMode?: string } = {}): Promise<string> {
    const engine = settings.engine ?? "codex";
    const model = settings.model ?? "gpt-old";
    const effort = settings.effort ?? "high";
    const stateDir = botDir(botId);
    const workspace = path.join(stateDir, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({
      engine, model, effort, approvalMode: settings.approvalMode ?? "normal",
      ...(settings.claudePermissionMode ? { claudePermissionMode: settings.claudePermissionMode } : {}),
      workspacePath: workspace, locale: "zh",
    }, null, 2) + "\n");
    const secret = `fixture-secret-${botId}`;
    await writeFile(path.join(stateDir, "gateway.key"), secret + "\n");
    await store.db.run("INSERT INTO bots(id,name,engine,model,effort,secret_hash) VALUES(?,?,?,?,?,?)", [botId, "Role Bot", engine, model, effort, hashSecret(secret)]);
    const spec = { requestId: `spec_${botId}`, name: "Role Bot", engine, model, effort, workspace: "" };
    await store.db.run("INSERT INTO managed_bots VALUES(?,?,?,?)", [botId, "owner", spec.requestId, JSON.stringify(spec)]);
    return stateDir;
  }

  function fakeCallBot() {
    return vi.fn(async (botId: string, method: string, params: unknown) => {
      const stateDir = botDir(botId);
      const snapshot = async (revision: string) => {
        const config = JSON.parse(await readFile(path.join(stateDir, "config.json"), "utf8")) as Record<string, unknown>;
        return { ok: true as const, settings: {
          scope: "bot" as const, revision, engine: (config.engine ?? "codex") as InstanceEngine,
          model: typeof config.model === "string" ? config.model : "",
          effort: typeof config.effort === "string" ? config.effort : "",
          choices: [], customEfforts: [], activeTurns: 0,
        } };
      };
      if (method === "model.get") return snapshot("a".repeat(64));
      if (method === "model.set") {
        const patch = params as { model: string; effort?: string };
        await updateInstanceConfig(stateDir, config => {
          if (patch.model) config.model = patch.model; else delete config.model;
          if (patch.effort) config.effort = patch.effort; else delete config.effort;
        });
        const result = await snapshot("b".repeat(64));
        return { ...result, settings: { ...result.settings, model: patch.model, effort: patch.effort ?? "" } };
      }
      throw new Error("unsupported_method");
    });
  }

  function setup(options: { callBot?: ReturnType<typeof fakeCallBot>; announce?: ReturnType<typeof vi.fn>; conversationChanged?: (id: string) => Promise<void>; retryMs?: number } = {}) {
    const announce = options.announce ?? vi.fn(async () => undefined);
    manager = new BotManager(store, root, { entrypoint: workerPath, env: { ...process.env } }, () => "http://127.0.0.1:1", announce as unknown as (id: string) => Promise<void>);
    const applier = new BotRoleApplier({
      stateDir: root,
      store,
      bots: manager,
      callBot: options.callBot ?? (async () => { throw new Error("bot_offline"); }),
      announce: announce as unknown as (id: string) => Promise<void>,
      conversationChanged: options.conversationChanged,
      retryMs: options.retryMs,
    });
    return { applier, announce, callBot: options.callBot };
  }

  async function launchNow(botId: string): Promise<void> {
    await (manager as unknown as { launch(id: string): Promise<unknown> }).launch(botId);
  }

  function childOf(botId: string) {
    return (manager as unknown as { children: Map<string, { send(message: unknown): void }> }).children.get(botId);
  }

  async function configOf(botId: string): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(path.join(botDir(botId), "config.json"), "utf8")) as Record<string, unknown>;
  }

  it("changes model and effort online through the Bot RPC without changing permission or restarting", async () => {
    const botId = "bot_online";
    const stateDir = await createBot(botId, { approvalMode: "normal" });
    const callBot = fakeCallBot();
    const { applier, announce } = setup({ callBot });
    await launchNow(botId);
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);

    await applier.applySettings(botId, { engine: "codex", model: "gpt-new", effort: "low", permission: "bypass" });

    expect(callBot.mock.calls.map(call => call[1])).toEqual(["model.get", "model.set"]);
    expect(callBot.mock.calls[1]![2]).toMatchObject({ model: "gpt-new", effort: "low" });
    expect(await configOf(botId)).toMatchObject({ engine: "codex", model: "gpt-new", effort: "low", approvalMode: "normal" });
    expect((await store.bots("owner")).find(bot => bot.id === botId)).toMatchObject({ engine: "codex", model: "gpt-new", effort: "low" });
    expect(announce).toHaveBeenCalledWith(botId);
    expect(await applier.settingsWaiting(botId)).toBe(false);
    expect((await lines(path.join(stateDir, "launch-log.jsonl"))).length).toBe(1);
    expect(await lines(path.join(stateDir, "restart-log.jsonl"))).toHaveLength(0);
  });

  it("changes model and effort offline in place without calling the Bot or starting it", async () => {
    const botId = "bot_offline";
    const stateDir = await createBot(botId, { approvalMode: "full-auto" });
    const callBot = fakeCallBot();
    const { applier, announce } = setup({ callBot });

    await applier.applySettings(botId, { engine: "codex", model: "gpt-offline", effort: "", permission: "normal" });

    expect(callBot).not.toHaveBeenCalled();
    expect(await configOf(botId)).toMatchObject({ engine: "codex", model: "gpt-offline", approvalMode: "full-auto" });
    expect((await configOf(botId)).effort).toBeUndefined();
    expect((await store.bots("owner")).find(bot => bot.id === botId)).toMatchObject({ model: "gpt-offline", effort: "" });
    expect(announce).toHaveBeenCalledWith(botId);
    expect(await applier.settingsWaiting(botId)).toBe(false);
    expect(await access(path.join(stateDir, "launch-log.jsonl")).then(() => true, () => false)).toBe(false);
    // Idempotent repeat does not announce again.
    announce.mockClear();
    await applier.applySettings(botId, { engine: "codex", model: "gpt-offline", effort: "", permission: "bypass" });
    expect(announce).not.toHaveBeenCalled();
  });

  it("changes engine while idle, keeps old chats' settings and moves only the SA chat", async () => {
    const botId = "bot_idle";
    const stateDir = await createBot(botId, { approvalMode: "full-auto" });
    const conversationChanged = vi.fn(async () => { throw new Error("no client"); });
    const { applier, announce } = setup({ conversationChanged });
    await launchNow(botId);
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);
    const sa = await store.createConversation("owner", [botId], "SA chat", "sa_chat", { execution: { engine: "codex", model: "old-model" } });
    const other = await store.createConversation("owner", [botId], "Other chat", "other_chat", { execution: { engine: "codex", model: "other-model" } });
    const sessions = new SessionStore(path.join(stateDir, "session.json"));
    for (const [conversation, sessionId] of [[sa, "sa-session"], [other, "other-session"]] as const) {
      const key = buildCoreConversationKey(conversation.id);
      await sessions.upsert({ telegramChatId: 1, conversationKey: key, codexSessionId: sessionId, status: "idle", updatedAt: new Date().toISOString() });
    }

    await applier.applySettings(botId, { engine: "claude", model: "claude-opus-5-5[1m]", effort: "xhigh", permission: "claude-auto", conversationId: sa.id });
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 2);

    const launched = await lines(path.join(stateDir, "launch-log.jsonl"));
    expect(launched[1]).toMatchObject({ engine: "claude", model: "claude-opus-5-5[1m]", effort: "xhigh", approvalMode: "normal", claudePermissionMode: "auto" });
    expect(await configOf(botId)).toMatchObject({ engine: "claude", model: "claude-opus-5-5[1m]", effort: "xhigh", approvalMode: "normal", claudePermissionMode: "auto" });
    const oldConfig = JSON.parse(await readFile(path.join(stateDir, "conversation-engines", "codex", "config.json"), "utf8")) as Record<string, unknown>;
    expect(oldConfig).toMatchObject({ engine: "codex", model: "gpt-old", effort: "high", approvalMode: "full-auto", _permissionsInitialized: true });
    expect((await store.conversationForBot(botId, sa.id)).execution).toEqual({ engine: "claude" });
    expect((await store.conversationForBot(botId, other.id)).execution).toEqual({ engine: "codex", model: "other-model" });
    expect(conversationChanged.mock.calls).toEqual([[sa.id]]);
    expect(await sessions.findByConversationKey(buildCoreConversationKey(sa.id))).toBeNull();
    expect(await sessions.findByConversationKey(buildCoreConversationKey(other.id))).toMatchObject({ codexSessionId: "other-session" });
    expect(await applier.settingsWaiting(botId)).toBe(false);
    expect(await access(path.join(stateDir, WAITING_SETTINGS_FILE)).then(() => true, () => false)).toBe(false);
    expect((await store.bots("owner")).find(bot => bot.id === botId)).toMatchObject({ engine: "claude", model: "claude-opus-5-5[1m]", effort: "xhigh" });
    expect(announce).toHaveBeenCalledWith(botId);
    expect(await lines(path.join(stateDir, "restart-log.jsonl"))).toHaveLength(1);
  });

  it("asks again when a running worker did not confirm the restart, and stops after closing", async () => {
    const botId = "bot_unconfirmed";
    const stateDir = await createBot(botId);
    const { applier } = setup({ retryMs: 20 });
    await launchNow(botId);
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);
    const restart = vi.spyOn(manager!, "restart");
    restart.mockResolvedValueOnce({ ok: false, error: "restart_confirmation_unavailable" }).mockRejectedValueOnce(new Error("write failed"));

    await applier.applySettings(botId, { engine: "claude", model: "sonnet", effort: "high", permission: "claude-auto" });
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 2);
    expect((await lines(path.join(stateDir, "launch-log.jsonl")))[1]).toMatchObject({ engine: "claude", model: "sonnet" });
    expect(restart).toHaveBeenCalledTimes(3);
    expect(await applier.settingsWaiting(botId)).toBe(false);

    restart.mockClear();
    restart.mockResolvedValue({ ok: false, error: "restart_confirmation_unavailable" });
    await applier.applySettings(botId, { engine: "codex", model: "gpt-old", effort: "high", permission: "normal" });
    applier.close();
    const asked = restart.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(restart).toHaveBeenCalledTimes(asked);
    expect(await applier.settingsWaiting(botId)).toBe(true);
  });

  it("waits for a busy turn to finish before changing engine and keeps the queued message", async () => {
    const botId = "bot_busy";
    const stateDir = await createBot(botId);
    const { applier } = setup();
    await launchNow(botId);
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);
    await writeFile(path.join(stateDir, "busy.flag"), "busy");
    const conversation = await store.createConversation("owner", [botId], "Work", "work_chat", { execution: { engine: "codex" } });
    const sent = await store.sendMessage("owner", { conversationId: conversation.id, clientMsgId: "queued_message", text: "Keep this queued message", attachments: [], mentions: [botId] });
    const sentId = sent.message.id;
    const firstPid = (await lines(path.join(stateDir, "launch-log.jsonl")))[0]!.pid;

    await applier.applySettings(botId, { engine: "claude", model: "sonnet", effort: "high", permission: "claude-auto" });

    expect(await applier.settingsWaiting(botId)).toBe(true);
    expect(await access(path.join(stateDir, WAITING_SETTINGS_FILE)).then(() => true, () => false)).toBe(true);
    expect(await configOf(botId)).toMatchObject({ engine: "codex", model: "gpt-old" });
    await new Promise(resolve => setTimeout(resolve, 650));
    expect(await lines(path.join(stateDir, "launch-log.jsonl"))).toHaveLength(1);
    expect(childOf(botId)).toBeDefined();

    await rm(path.join(stateDir, "busy.flag"));
    childOf(botId)!.send({ type: "fixture.finish" });
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 2);
    const launched = await lines(path.join(stateDir, "launch-log.jsonl"));
    expect(launched[0]!.pid).toBe(firstPid);
    expect(launched[1]).toMatchObject({ engine: "claude", model: "sonnet", effort: "high" });
    expect(await configOf(botId)).toMatchObject({ engine: "claude", model: "sonnet", effort: "high" });
    expect(await applier.settingsWaiting(botId)).toBe(false);
    expect((await store.pendingForBot(botId)).map(message => message.id)).toContain(sentId);
    expect(await lines(path.join(stateDir, "restart-log.jsonl"))).toMatchObject([{ pid: firstPid, busy: true }]);
  });

  it("last overlapping call wins and changing back to the current engine cancels the waiting file", async () => {
    const botId = "bot_overlap";
    const stateDir = await createBot(botId);
    const { applier } = setup();
    await launchNow(botId);
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);
    await writeFile(path.join(stateDir, "busy.flag"), "busy");

    await applier.applySettings(botId, { engine: "claude", model: "sonnet", effort: "high", permission: "claude-auto" });
    await applier.applySettings(botId, { engine: "deepseek", model: "deepseek-chat", effort: "high", permission: "bypass" });
    const waiting = JSON.parse(await readFile(path.join(stateDir, WAITING_SETTINGS_FILE), "utf8")) as Record<string, unknown>;
    expect(waiting).toMatchObject({ engine: "deepseek", model: "deepseek-chat", effort: "high", permission: "bypass" });
    expect(await applier.settingsWaiting(botId)).toBe(true);

    await applier.applySettings(botId, { engine: "codex", model: "gpt-old", effort: "high", permission: "bypass" });
    expect(await applier.settingsWaiting(botId)).toBe(false);
    expect(await access(path.join(stateDir, WAITING_SETTINGS_FILE)).then(() => true, () => false)).toBe(false);
    expect(await configOf(botId)).toMatchObject({ engine: "codex", model: "gpt-old", effort: "high", approvalMode: "normal" });
    expect(await lines(path.join(stateDir, "restart-log.jsonl"))).toHaveLength(1);

    // Two overlapping engine changes: the later one wins.
    const first = applier.applySettings(botId, { engine: "claude", model: "sonnet", effort: "high", permission: "claude-auto" });
    const second = applier.applySettings(botId, { engine: "deepseek", model: "deepseek-chat", effort: "high", permission: "bypass" });
    await Promise.all([first, second]);
    expect(JSON.parse(await readFile(path.join(stateDir, WAITING_SETTINGS_FILE), "utf8"))).toMatchObject({ engine: "deepseek", model: "deepseek-chat" });
    await rm(path.join(stateDir, "busy.flag"));
    childOf(botId)!.send({ type: "fixture.finish" });
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 2);
    expect((await lines(path.join(stateDir, "launch-log.jsonl")))[1]).toMatchObject({ engine: "deepseek", model: "deepseek-chat", effort: "high" });
    expect(await applier.settingsWaiting(botId)).toBe(false);
  });

  it("starts an offline Bot on its new engine and keeps the permission it was given", async () => {
    const botId = "bot_offline_engine";
    const stateDir = await createBot(botId, { approvalMode: "normal" });
    const { applier } = setup();

    await applier.applySettings(botId, { engine: "claude", model: "sonnet", effort: "high", permission: "claude-accept-edits" });
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);

    expect((await lines(path.join(stateDir, "launch-log.jsonl")))[0]).toMatchObject({ engine: "claude", model: "sonnet", effort: "high", approvalMode: "normal", claudePermissionMode: "acceptEdits" });
    expect(await configOf(botId)).toMatchObject({ engine: "claude", model: "sonnet", effort: "high", approvalMode: "normal", claudePermissionMode: "acceptEdits" });
    expect(await applier.settingsWaiting(botId)).toBe(false);
  });

  it("applies a stored waiting file before the next launch after a Host start", async () => {
    const botId = "bot_restart";
    const stateDir = await createBot(botId);
    const { applier } = setup();
    manager!.beginShutdown();
    await applier.applySettings(botId, { engine: "claude", model: "sonnet", effort: "high", permission: "bypass" });

    expect(await applier.settingsWaiting(botId)).toBe(true);
    expect(await configOf(botId)).toMatchObject({ engine: "codex", model: "gpt-old" });
    expect((await lines(path.join(stateDir, "launch-log.jsonl"))).length).toBe(0);
    await manager!.close();
    manager = undefined;

    // Simulate a new Host process sharing the same state directory and store.
    const nextManager = new BotManager(store, root, { entrypoint: workerPath, env: { ...process.env } }, () => "http://127.0.0.1:1", async () => undefined);
    const nextApplier = new BotRoleApplier({
      stateDir: root, store, bots: nextManager,
      callBot: async () => { throw new Error("bot_offline"); }, announce: async () => undefined,
    });
    manager = nextManager;
    await nextManager.restore();
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);

    expect((await lines(path.join(stateDir, "launch-log.jsonl")))[0]).toMatchObject({ engine: "claude", model: "sonnet", effort: "high" });
    expect(await configOf(botId)).toMatchObject({ engine: "claude", model: "sonnet", effort: "high", approvalMode: "bypass" });
    expect(await nextApplier.settingsWaiting(botId)).toBe(false);
  });

  it("logs and ignores a damaged waiting file so the Bot still starts with its current settings", async () => {
    const botId = "bot_damaged";
    const stateDir = await createBot(botId);
    await writeFile(path.join(stateDir, WAITING_SETTINGS_FILE), "{not-json");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { applier } = setup();
      await launchNow(botId);
      await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);
      expect((await lines(path.join(stateDir, "launch-log.jsonl")))[0]).toMatchObject({ engine: "codex", model: "gpt-old", effort: "high" });
      expect(await configOf(botId)).toMatchObject({ engine: "codex", model: "gpt-old", effort: "high" });
      expect(await applier.settingsWaiting(botId)).toBe(false);
      expect(await access(path.join(stateDir, WAITING_SETTINGS_FILE)).then(() => true, () => false)).toBe(false);
      expect(errors).toHaveBeenCalled();
    } finally { errors.mockRestore(); }
  });

  it("does not overwrite an existing old engine conversation config", async () => {
    const botId = "bot_existing_old";
    const stateDir = await createBot(botId, { approvalMode: "bypass" });
    const existing = path.join(stateDir, "conversation-engines", "codex", "config.json");
    await mkdir(path.dirname(existing), { recursive: true });
    await writeFile(existing, JSON.stringify({ engine: "codex", model: "keep-existing" }));
    const { applier } = setup();
    await launchNow(botId);
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 1);

    await applier.applySettings(botId, { engine: "claude", model: "sonnet", effort: "high", permission: "bypass" });
    await until(async () => (await lines(path.join(stateDir, "launch-log.jsonl"))).length === 2);

    expect(JSON.parse(await readFile(existing, "utf8"))).toEqual({ engine: "codex", model: "keep-existing" });
    expect(await configOf(botId)).toMatchObject({ engine: "claude", model: "sonnet" });
  });
});
