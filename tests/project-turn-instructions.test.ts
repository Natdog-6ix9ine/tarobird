import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { Bridge, type AccessStoreLike } from "../src/runtime/bridge.js";
import { SessionManager } from "../src/runtime/session-manager.js";
import { SessionStore } from "../src/state/session-store.js";
import type { CodexAdapter } from "../src/codex/adapter.js";
import { projectRouterInstructions, projectTurnInstructions } from "../src/gateway/agent-instructions.js";
import { attachGateway } from "../src/gateway/service.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { HubServer } from "../src/hub/server.js";
import { HubDatabase } from "../src/hub/database.js";
import { deviceProof } from "../src/hub/auth.js";
import { currentProjectRouterIsolation } from "../src/core/project-router-isolation.js";
import { HOST_CLI_HELP } from "../src/host-cli/cli.js";
import { botInstructionsPath, superAgentPersona } from "../src/runtime/bot-instructions.js";
import { roleDefaults } from "./helpers/role-defaults.js";

it("gives an old project SuperAgent only the project identity, memory, folders and Bot management", () => {
  const project = {
    id: "prj_0123456789abcdef0123456789abcdef", name: 'Design "A"', conversationId: "project_chat",
    memory: ["memory.md"], folders: ["C:\\work", "C:\\reference"],
  };
  const guide = projectTurnInstructions(project, project.conversationId);
  expect(guide).toContain(JSON.stringify(project.name));
  expect(guide).toContain(JSON.stringify(project.memory));
  expect(guide).toContain(JSON.stringify(project.folders));
  expect(guide).toMatch(/normal assistant for this project/i);
  expect(guide).toMatch(/do the work yourself/i);
  expect(guide).toContain(`tarobot projects bots ${project.id} --json`);
  expect(guide).toContain(`tarobot projects bots ${project.id} --from FILE --json`);
  expect(guide).not.toMatch(/workflow|orchestrat|dispatch|snapshot|summary|run plan|tarobird-workflow/i);
  expect(guide).not.toContain("projects workflows");
  expect(guide).not.toContain("projects run");
  expect(guide).not.toContain("projects catalog");
  expect(projectTurnInstructions(project, project.conversationId, false)).toBe(guide);
  expect(projectTurnInstructions(undefined, "ordinary_chat")).toBeUndefined();
  expect(projectTurnInstructions(project, "ordinary_chat")).toBeUndefined();
});

it("uses a normal assistant persona instead of the orchestrator persona", () => {
  expect(superAgentPersona).toMatch(/normal assistant for this project/i);
  expect(superAgentPersona).toMatch(/do the work yourself/i);
  expect(superAgentPersona).not.toMatch(/only orchestrate|sole SuperAgent|projects workflows|projects run|workflow catalogue/i);
});

it("documents only the remaining project and handoff commands", () => {
  expect(HOST_CLI_HELP).not.toMatch(/projects (?:workflows|run|catalog)\b/);
  expect(HOST_CLI_HELP).not.toContain("--reuse-if-similar");
  expect(HOST_CLI_HELP).not.toMatch(/handoff workflow/);
  expect(HOST_CLI_HELP).toContain("projects bots PROJECT");
  expect(HOST_CLI_HELP).toContain("handoff directory CONVERSATION");
  expect(HOST_CLI_HELP).toContain("handoff send|wait CONVERSATION");
});

it("scopes every old-project SuperAgent turn to its project, not another chat with the same Bot", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-turn-"));
  const host = path.join(root, "host"), workspace = path.join(root, "work");
  await mkdir(workspace);
  const hub = await HubServer.start({ stateDir: host });
  const manager = new BotManager(hub.store, host, { entrypoint: "unused", env: { PATH: "" } }, () => hub.instanceUrl, async () => {});
  vi.spyOn(manager, "engineAvailable").mockReturnValue(true);
  vi.spyOn(manager as unknown as { launch(id: string): void }, "launch").mockImplementation(() => {});
  vi.spyOn(manager, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ] }));
  let gateway: Awaited<ReturnType<typeof attachGateway>> | undefined;
  try {
    const project = await hub.projects.create("owner", { requestId: "scope", name: 'Design "A"', folders: [workspace] }, roleDefaults(), manager, async () => {});
    const { botId, conversationId, id } = project;
    // This guide belongs to projects created before the source framework.
    await hub.store.db.run("UPDATE meta SET value=json_remove(value,'$.framework','$.roles') WHERE key GLOB 'projects:v1:*'");
    const other = await hub.store.createConversation("owner", [botId], project.name, "other", { workspacePath: project.folders[0] });
    const stateDir = path.join(host, "bots", botId);
    const file = botInstructionsPath(stateDir);
    vi.stubEnv("TAROBOT_HOST_DIR", host);
    const handle = vi.fn<CodexAdapter["sendUserMessage"]>(async sessionId => ({ text: "done", sessionId }));
    const adapter: CodexAdapter = { createSession: vi.fn(), sendUserMessage: handle };
    const sessions = new SessionStore(path.join(stateDir, "session.json"));
    const access: AccessStoreLike = { load: async () => ({ multiChat: true, policy: "allowlist", allowlist: [], pairedUsers: [], pendingPairs: [] }), issuePairingCode: async () => { throw new Error("unused"); } };
    const bridge = new Bridge(access, new SessionManager(sessions, adapter), adapter, { botInstructionsPath: file });
    gateway = await attachGateway({ stateDir, botId, engine: "deepseek", runtime: createCoreServiceRuntime(), bridge,
      url: hub.instanceUrl.replace("http", "ws") + "/instance", secret: (await readFile(path.join(stateDir, "gateway.key"), "utf8")).trim(),
      conversationEngines: { choices: async () => ({ engines: [] }), get: async () => { throw new Error("unexpected engine switch"); }, close: async () => {} },
    });
    const ask = async (chat: string, text: string) => {
      const index = handle.mock.calls.length;
      await hub.store.sendMessage("owner", { conversationId: chat, clientMsgId: `question_${index}`, text, attachments: [] });
      await expect.poll(() => handle.mock.calls.length, { timeout: 5000 }).toBe(index + 1);
      const [, turn] = handle.mock.calls[index]!;
      return [turn.turnInstructions, turn.appPlatformTools?.turnInstructions];
    };
    for (const text of ["帮我写一份简报", "进度怎么样？"]) {
      for (const guide of await ask(conversationId, text)) {
        const expected = projectTurnInstructions(project, conversationId)!;
        expect(guide).toContain(expected);
        expect(guide).toContain(JSON.stringify(project.memory));
        expect(guide).toContain(JSON.stringify(project.folders));
        expect(guide).not.toMatch(/tarobird-workflow|projects run|projects workflows|projects catalog|Project snapshot|workflow catalogue/i);
      }
    }
    for (const guide of await ask(other.id, "我有什么工作流")) {
      expect(guide ?? "").not.toContain(id);
      expect(guide ?? "").not.toContain(JSON.stringify(project.memory));
      expect(guide ?? "").not.toContain("tarobot projects bots");
      expect(guide ?? "").not.toContain("normal assistant for this project");
    }
  } finally {
    await gateway?.disconnect();
    vi.unstubAllEnvs();
    await manager.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("removes old workflow routes while keeping project, handoff and inbox routes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "removed-routes-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "host") });
  try {
    const device = "route_fixture", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
    const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, device);
    await hub.auth.approveLocalDesktop(pair.code);
    const challenge = await hub.auth.challenge(device, device, nonce, device);
    const token = (await hub.auth.authenticate(device, sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const projectId = "prj_0123456789abcdef0123456789abcdef";
    const removed: Array<[string, string]> = [
      [`/api/projects/${projectId}/workflows`, "GET"], [`/api/projects/${projectId}/workflows`, "POST"],
      [`/api/projects/${projectId}/run`, "POST"], [`/api/projects/${projectId}/catalog`, "GET"],
      ["/api/projects/attention", "GET"], ["/api/projects/attention/flow_1", "GET"],
      ["/api/projects/presence", "POST"], ["/api/agent-handoff/workflows", "GET"],
      ["/api/conversations/chat_1/agent-handoff/workflow", "GET"], ["/api/conversations/chat_1/agent-handoff/workflow", "POST"],
    ];
    for (const [route, method] of removed) {
      const response = await fetch(hub.url + route, { method, headers, body: method === "POST" ? "{}" : undefined });
      expect(response.status, `${method} ${route}`).toBe(404);
      expect(await response.json(), `${method} ${route}`).toEqual({ error: "not_found" });
    }
    expect((await fetch(hub.url + "/api/projects", { headers })).status).toBe(200);
    expect((await fetch(hub.url + "/api/inbox", { headers })).status).toBe(200);
    const directory = await fetch(hub.url + "/api/conversations/chat_1/agent-handoff/directory", { headers });
    expect(directory.status).not.toBe(404);
    expect((await directory.json()).error).not.toBe("not_found");
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("gives source-framework routers only their role note and the ledger tool, and never runs them without a known role", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-router-"));
  const host = path.join(root, "host"), workspace = path.join(root, "work");
  await mkdir(workspace);
  const hub = await HubServer.start({ stateDir: host });
  const manager = new BotManager(hub.store, host, { entrypoint: "unused", env: { PATH: "" } }, () => hub.instanceUrl, async () => {});
  vi.spyOn(manager, "engineAvailable").mockReturnValue(true);
  vi.spyOn(manager as unknown as { launch(id: string): void }, "launch").mockImplementation(() => {});
  vi.spyOn(manager, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ] }));
  const gateways: Awaited<ReturnType<typeof attachGateway>>[] = [];
  try {
    const project = await hub.projects.create("owner", { requestId: "router", name: "Router", folders: [workspace] }, roleDefaults(), manager, async () => {});
    vi.stubEnv("TAROBOT_HOST_DIR", host);
    const attach = async (botId: string) => {
      const stateDir = path.join(host, "bots", botId), file = botInstructionsPath(stateDir);
      const handle = vi.fn<CodexAdapter["sendUserMessage"]>(async (sessionId, turn) => {
        const role = currentProjectRouterIsolation()?.role;
        if (role === "sa" && turn.text.includes("Build it")) {
          const saved = await turn.appPlatformTools!.call({ name: "app_project", arguments: { requestId: "submit_1", operation: "requirement.submit", data: { title: "Build" } },
            callId: "call_1", sessionId: sessionId, abortSignal: new AbortController().signal });
          return { text: JSON.stringify(saved), sessionId };
        }
        return { text: "done", sessionId };
      });
      const adapter: CodexAdapter = { createSession: vi.fn(), sendUserMessage: handle };
      const access: AccessStoreLike = { load: async () => ({ multiChat: true, policy: "allowlist", allowlist: [], pairedUsers: [], pendingPairs: [] }), issuePairingCode: async () => { throw new Error("unused"); } };
      const roles: unknown[] = [];
      const send = adapter.sendUserMessage;
      adapter.sendUserMessage = (async (...args: Parameters<typeof send>) => { roles.push(currentProjectRouterIsolation()); return send(...args); }) as typeof send;
      const bridge = new Bridge(access, new SessionManager(new SessionStore(path.join(stateDir, "session.json")), adapter), adapter, { botInstructionsPath: file });
      gateways.push(await attachGateway({ stateDir, botId, engine: "deepseek", runtime: createCoreServiceRuntime(), bridge,
        url: hub.instanceUrl.replace("http", "ws") + "/instance", secret: (await readFile(path.join(stateDir, "gateway.key"), "utf8")).trim(),
        conversationEngines: { choices: async () => ({ engines: [] }), get: async () => { throw new Error("unexpected engine switch"); }, close: async () => {} } }));
      return { handle, roles };
    };
    const sa = await attach(project.botId), planning = await attach(project.roles!.planning), executor = await attach(project.roles!.executor);
    await hub.store.sendMessage("owner", { conversationId: project.conversationId, clientMsgId: "first", text: "Build it, 创建一个工作流 Bot", attachments: [] });
    await expect.poll(() => sa.handle.mock.calls.length, { timeout: 5000 }).toBe(1);
    const [, turn] = sa.handle.mock.calls[0]!;
    for (const guide of [turn.turnInstructions, turn.appPlatformTools?.turnInstructions]) {
      expect(guide).toContain(projectRouterInstructions("sa", false));
      expect(guide).not.toMatch(/tarobot projects|Project snapshot|tarobird-workflow|--context-message|app_send_file/);
    }
    expect(turn.appPlatformTools?.definitions.map(tool => tool.name)).toEqual(["app_project"]);
    expect(sa.roles).toEqual([{ role: "sa", allow: ["app_project"] }]);
    // The Host ledger, not the SA, reaches planning in a new conversation.
    await expect.poll(() => planning.handle.mock.calls.length, { timeout: 10_000 }).toBe(1);
    const [, plan] = planning.handle.mock.calls[0]!;
    expect(plan.text).toContain("Build it, 创建一个工作流 Bot");
    expect(plan.turnInstructions).toContain(projectRouterInstructions("planning", true));
    expect(planning.roles).toEqual([{ role: "planning", allow: ["app_project"] }]);

    // Workers keep their normal tools.
    const direct = await hub.store.createConversation("owner", [project.roles!.executor], "Direct", "direct", {});
    await hub.store.sendMessage("owner", { conversationId: direct.id, clientMsgId: "worker", text: "hello", attachments: [] });
    await expect.poll(() => executor.handle.mock.calls.length, { timeout: 5000 }).toBe(1);
    expect(executor.roles).toEqual([undefined]);
    expect(executor.handle.mock.calls[0]![1].appPlatformTools?.definitions.map(tool => tool.name)).not.toContain("app_project");

    // A role that cannot be read stops the turn before any engine work.
    const snapshot = vi.spyOn(HubDatabase, "snapshot").mockRejectedValue(new Error("busy"));
    const requirement = await attach(project.roles!.requirement);
    const chat = await hub.store.createConversation("owner", [project.roles!.requirement], "Requirement", "requirement", {});
    const sent = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "unknown", text: "hello", attachments: [] });
    await expect.poll(async () => (await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=?", [sent.message.id]))?.status, { timeout: 5000 }).not.toBe("pending");
    expect(snapshot).toHaveBeenCalled();
    expect(requirement.handle).not.toHaveBeenCalled();
    snapshot.mockRestore();
  } finally {
    for (const gateway of gateways) await gateway.disconnect();
    vi.unstubAllEnvs();
    await manager.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);
