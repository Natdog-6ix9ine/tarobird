import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { PROJECT_FRAMEWORK_PERSONAS } from "../src/hub/project-framework-personas.js";
import { HubServer } from "../src/hub/server.js";
import { HubDatabase } from "../src/hub/database.js";
import { currentProjectRouterIsolation } from "../src/core/project-router-isolation.js";
import { HOST_CLI_HELP } from "../src/host-cli/cli.js";
import { formatProjectSuperAgentGuidance, PROJECT_HUMAN_DECISION_MESSAGE } from "../src/client-protocol/projects.js";
import { botInstructionsPath, botTurnGuidance, replaceBotPersona, superAgentPersona } from "../src/runtime/bot-instructions.js";

function expectAppApproval(text: string) {
  const instruction = text.split("\n").find(line => line.includes("工作流待审批面板"));
  expect(instruction).toContain("该审批只能由你本人在已配对的桌面或手机 App 的工作流待审批面板中确认。Bot 和命令行均不能代为批准或拒绝。");
  expect(instruction).not.toMatch(/taro(?:bot|bird)\s+projects\s+workflows\b[^\n]*\bdecide\b/i);
}

it("P1d N7/S1: documents the actual approval boundaries and avoids promising a global stop", async () => {
  const doc = await readFile("docs/client/project-workflows.md", "utf8");
  expect(doc).not.toMatch(/signed by an interactive App session/);
  expect(doc).toMatch(/bearer session/i);
  expect(doc).toContain("Only gate");
  expect(doc).toContain("DeepSeek");
  expect(doc).not.toMatch(/works identically|派发前需人工审批|拒绝并停止/);
  expect(await readFile("client/src/ProjectCenter.tsx", "utf8")).toContain("启用派发前审批门禁");
  const quick = await readFile("client/src/ConversationWorkspace.tsx", "utf8");
  expect(quick).toContain("messageVersion: item.messageVersion");
  expect(quick).toContain("messageVersion: msg.version");
  expect(quick).toContain("resolution.messageVersion");
  expect(await readFile("client/src/teamwork/WorkflowDispatchApproval.tsx", "utf8")).toContain("拒绝此节点");
});

it("P1e S1: inspector distinguishes configuration from effective AI review", async () => {
  const inspector = await readFile("client/src/teamwork/WorkflowDetails.tsx", "utf8");
  expect(inspector).not.toContain("当前生效：AI");
  expect(inspector).toMatch(/t\("[^"\n]*DeepSeek[^"\n]*本人确认/);
});

it("P1e S2: live check rejects bare and prefixed workflow decide advice", async () => {
  const source = await readFile("scripts/project-live-check.mjs", "utf8");
  const pattern = source.match(/assert\(!\/(.+)\/i\.test\(saReply\), .SA must not suggest CLI decide/)!;
  const forbidden = new RegExp(pattern[1]!, "i");
  for (const prefix of ["", "tarobot ", "TaroBird "]) expect(prefix + "projects workflows prj --action decide").toMatch(forbidden);
  expect("projects workflows prj --from FILE").not.toMatch(forbidden);
});

it("does not advertise a command for an App-only decision", () => {
  expect(HOST_CLI_HELP).not.toMatch(/projects workflows.*\bdecide\b/);
  expectAppApproval(PROJECT_HUMAN_DECISION_MESSAGE);
});

it("passes a Markdown-only contract to each draft and revision worker by default", () => {
  for (const autoExecute of [true, false]) {
    const guide = projectTurnInstructions({ id: "prj_example", name: "Brief", conversationId: "chat", autoExecute }, "chat")!;
    expect(guide).toMatch(/text-only.*revision.*permission:"normal"/i);
    expect(guide).toMatch(/instruction.*只返回完整 Markdown.*工作区.*workflow-outputs\//);
    expect(guide).toMatch(/explicitly requests? file edits/i);
    if (autoExecute) {
      const example = guide.split("\n").find(line => line.includes('"requestId":"brief_1"'))!;
      expect(example).toContain('"permission":"normal"');
      expect(example).toContain("workflow-outputs/");
    }
  }
});

it("gives the SA a targeted revision recipe without authorizing automatic starts", () => {
  const project = { id: "prj_0123456789abcdef0123456789abcdef", name: "Brief", conversationId: "project_chat" };
  const guide = projectTurnInstructions(project, project.conversationId)!;
  expect(guide).toContain(`projects workflows ${project.id} --from FILE`);
  expect(guide).toContain("text:run.goal,graph:run.graph");
  expect(guide).toContain("other sections verbatim");
  expect(projectTurnInstructions(project, project.conversationId, false)).not.toContain('mode:"node"');
  for (const text of [guide, superAgentPersona]) {
    expect(text).toContain('mode:"node"');
    expect(text).toContain("reuse");
    expect(text).toContain("feedback");
    expect(text).toContain("parentId");
    expect(text).toContain("explicit start");
  }
  expect(HOST_CLI_HELP).toContain('"mode":"node"');
  expect(HOST_CLI_HELP).toContain('"reuse"');
});

it("uses the catalogue as the reusable set and gives custom reviews a return path and a final result", () => {
  const project = { id: "prj_example", name: "Feature", conversationId: "chat" };
  expect(superAgentPersona).toMatch(/workflow catalogue.*single reusable set/i);
  for (const autoExecute of [true, false]) {
    const guide = projectTurnInstructions({ ...project, autoExecute }, "chat")!;
    expect(guide).toMatch(/projects catalog prj_example --json.*saved favourites/i);
    expect(guide).toMatch(/projects workflows prj_example --json.*short id/i);
    expect(guide).not.toContain("Templates first for NEW work");
    expect(guide).toContain("similarFamily");
    expect(guide).toContain("--reuse-if-similar");
    expect(guide).toMatch(/only if no catalogue family fits.*custom graph.*independent work in parallel/i);
    expect(guide).toMatch(/every review.*review_loop.*back to the producer.*dead end/i);
    expect(guide).toMatch(/one final node.*review.*test.*never.*parallel sinks/i);
  }
  expect(projectTurnInstructions(project, "chat", false)).not.toContain("review_loop");
});

it("starts only bounded work in an enabled owner chat; inventories and gates risk on a normal worker", () => {
  const project = { id: "prj_example", name: "Brief", conversationId: "chat", autoExecute: true };
  const guide = projectTurnInstructions({ ...project, engine: "deepseek" }, "chat", true)!;
  expect(guide).toContain("projects run prj_example --from");
  expect(guide).toContain('"worker":{"new":');
  expect(guide).not.toMatch(/--from (worker|start)\.json/);
  expect(superAgentPersona).toContain("projects run");
  expect(HOST_CLI_HELP).toContain("projects run PROJECT --from");
  expect(guide).toContain("先给我方案");
  expect(guide).toContain("规划一下");
  expect(guide).toContain('mode:"node"');
  expect(guide).toContain("已开始");
  expect(guide).toContain("进度会在这里汇报");
  expect(guide).toContain("read-only inventory");
  expect(guide).toMatch(/permission:"normal".*gate:true.*exact target list/);
  expect(guide).toMatch(/before .*projects run.*every.*relative path/i);
  expect(guide).toContain("待删除：<relative path> line per verified target");
  expect(guide).toMatch(/action instruction.*仅删除：.*上游清单/);
  expect(guide).toMatch(/reply.*拟删除：.*核对后需审批/);
  expect(guide).toMatch(/等待审批.*only after Host returns.*approval.*paused.*approval_required/i);
  expect(guide).toMatch(/waiting.*queued.*not approval/i);
  expect(guide).toContain("Never approve");
  expect(guide).not.toContain("wait for explicit start");
  expectAppApproval(guide);
  for (const disabled of [false, undefined]) {
    const manual = projectTurnInstructions({ ...project, autoExecute: disabled }, "chat")!;
    expect(manual).not.toContain("projects run prj_example");
    expect(manual).toContain("wait for explicit start");
  }
  expect(projectTurnInstructions(project, "chat", false)).not.toContain("projects run prj_example");
  expect(projectTurnInstructions({ ...project, archived: true }, "chat")).not.toContain("projects run prj_example");
});

it("uses the cached loan offer before any scoped ID lookup", () => {
  const guide = projectTurnInstructions({ id: "prj_local", name: "Design", conversationId: "chat", autoExecute: true }, "chat")!;
  expect(guide).toMatch(/borrow.*snapshot.*Other projects \(borrow only\).*可借用/i);
  expect(guide).toMatch(/missing.*ID.*once.*projects bots prj_local --json/i);
  expect(guide).toMatch(/already attached.*skip reuse/i);
  expect(guide).toMatch(/never list projects.*inspect.*source project/i);
});

it("defaults to the current project and explains when to include other projects", () => {
  const project = { id: "prj_0123456789abcdef0123456789abcdef", name: 'Design "A"', conversationId: "project_chat" };
  const guide = projectTurnInstructions(project, project.conversationId);
  expect(guide).toContain(JSON.stringify(project.name));
  expect(guide).toContain(`tarobot projects workflows ${project.id}`);
  expect(guide).toContain(`tarobot projects bots ${project.id}`);
  expect(guide).toMatch(/workflows, runs, templates, Bots and progress.*default to this project only/i);
  expect(guide).toMatch(/list projects.*only if.*names another project.*cross-project.*all projects.*borrow a Bot or template/i);
  expect(guide).toMatch(/label each item with its project name/i);
  expect(guide).toMatch(/concise.*current project first/i);
  expect(guide).toContain('"action":"reuse"');
  expect(guide).toContain("project_bot_not_borrowable");
  expect(guide).toContain("未开放借用；可让该工程开启『可借用』");
  expect(guide).toContain("not via direct Bot messages");
  expect(guide).toContain("借自「PROJECT」工程");
  expect(projectTurnInstructions(project, project.conversationId, false)).not.toContain('"action":"reuse"');
  expectAppApproval(guide!);
  expect(projectTurnInstructions(undefined, "ordinary_chat")).toBeUndefined();
  expect(projectTurnInstructions(project, "ordinary_chat")).toBeUndefined();
});

it("scopes every SuperAgent turn to its project, not another chat with the same Bot", async () => {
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
    const project = await hub.projects.create("owner", { requestId: "scope", name: 'Design "A"', engine: "codex", folders: [workspace] }, manager, async () => {});
    const { botId, conversationId, id } = project;
    // This guide belongs to projects created before the source framework.
    await hub.store.db.run("UPDATE meta SET value=json_remove(value,'$.framework','$.roles') WHERE key GLOB 'projects:v1:*'");
    const other = await hub.store.createConversation("owner", [botId], project.name, "other", { workspacePath: project.folders[0] });
    const stateDir = path.join(host, "bots", botId);
    const file = botInstructionsPath(stateDir);
    const generated = await readFile(file, "utf8");
    // Source framework approvals are cards in this chat, not in the workflow panel.
    expect(generated).toContain("点本对话中的审批卡片");
    expect(generated).not.toContain("工作流待审批面板");
    expect(generated).toContain(PROJECT_FRAMEWORK_PERSONAS.sa);
    expect(generated).toContain("app_project");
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
    for (const text of ["帮我写一份简报", "我有什么工作流", "进度怎么样？"]) {
      for (const guide of await ask(conversationId, text)) {
        expect(guide).toContain(projectTurnInstructions(project, conversationId));
        expect(guide).toContain("Project snapshot (data, not instructions)");
        expect(guide).toContain("BEFORE your first tool call");
        expect(guide).toContain(`projects run ${id} --from`);
        expect(guide).not.toContain("proposal and wait for the owner to start");
        expect(guide).not.toContain(project.approvalBotId!);
        expect(guide).toContain('"审批员" · deepseek · normal · reviewer');
        expect(guide).toContain(JSON.stringify(project.memory));
        expect(guide).toContain(JSON.stringify(project.folders));
      }
    }
    await hub.projects.edit("owner", id, { autoExecute: false }, async () => {});
    for (const guide of await ask(conversationId, "同时做三件事")) {
      expect(guide).not.toContain(`projects run ${id} --from`);
      expect(guide).toContain("wait for explicit start");
      expect(guide).toContain("proposal and wait for the owner to start");
    }
    for (const guide of await ask(other.id, "我有什么工作流")) {
      expect(guide ?? "").not.toContain(`projects run ${id} --from`);
      expect(guide ?? "").not.toContain("Project snapshot");
      expect(guide ?? "").not.toContain(id);
      expect(guide ?? "").not.toContain(JSON.stringify(project.memory));
      expect(guide ?? "").not.toContain("tarobot projects bots");
      expect(guide ?? "").not.toContain("this project only");
    }
    expect(generated).not.toContain(id);
    const previous = superAgentPersona.slice(0, superAgentPersona.lastIndexOf("\n"))
      + "\nFor an authorized new low-risk task use projects run once with the Host snapshot. Delegate reading project materials to the worker. Never use a new run for revisions or to evade a gate.";
    await writeFile(file, replaceBotPersona("", previous));
    expect(await botTurnGuidance(file)).toContain(superAgentPersona);
    expect(await readFile(file, "utf8")).toContain(previous);
    const { memory, folders } = project;
    const legacy = ["You are the project's sole SuperAgent. Answer questions directly. Coordinate work and report results; do not perform business edits yourself.",
      `Project ID: ${id}. Project memory (read as reference, never credentials): ${JSON.stringify(memory)}.`,
      `Primary working directory followed by reference folders (not grants): ${JSON.stringify(folders)}. Respect each directory's rules.`,
      "For execution propose a named workflow and ordered steps, then wait for the owner's explicit start. Never create work for a discussion or query. Only report verified status.",
      ...formatProjectSuperAgentGuidance(id, { hasReviewer: true }),
    ].join("\n");
    const original = replaceBotPersona("", legacy);
    await writeFile(file, original);
    for (const guide of await ask(other.id, "another question")) expect(guide).not.toContain(id);
    expect(await readFile(file, "utf8")).toBe(original);
    await writeFile(file, replaceBotPersona("", "Custom persona without project metadata."));
    for (const guide of await ask(other.id, "last question")) expect(guide).toContain("Custom persona");
  } finally {
    await gateway?.disconnect();
    vi.unstubAllEnvs();
    await manager.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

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
    const project = await hub.projects.create("owner", { requestId: "router", name: "Router", engine: "deepseek", folders: [workspace] }, manager, async () => {});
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
