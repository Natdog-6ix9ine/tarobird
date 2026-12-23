import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema, projectSchema, type Project } from "../src/client-protocol/projects.js";
import { projectTurnInstructions } from "../src/gateway/agent-instructions.js";
import { projectCapabilitySummary } from "../src/gateway/project-capability-summary.js";
import { deviceProof } from "../src/hub/auth.js";
import { AgentWorkflows, findSimilarProjectWorkflow, projectWorkflowCatalog, PROJECT_WORKFLOW_CATALOG_LIMIT } from "../src/hub/agent-workflow.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages, messageHostId } from "../src/hub/bot-messages.js";
import { HubDatabase } from "../src/hub/database.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { HubStore } from "../src/hub/store.js";
import { HOST_CLI_HELP, runHostCli } from "../src/host-cli/cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import * as admission from "../src/host-cli/windows-state-admission.js";
import { botInstructionsPath, botTurnGuidance, replaceBotPersona, superAgentPersona } from "../src/runtime/bot-instructions.js";

const guard = async () => {};
const host = messageHostId("local");
const ownerKey = createHash("sha256").update(JSON.stringify("owner")).digest("hex");

it("groups runs into workflow families, newest first, capped and compact", () => {
  const workerNames = { name: "Design", executorId: "exec", workers: [{ id: "exec", name: "执行者", approval: false }, { id: "worker", name: "撰稿人", approval: false }] };
  const run = (id: string, options: { family?: string; at: number; state?: "completed" | "failed"; name?: string; goal?: string; nodes?: number }) => {
    const nodes = Array.from({ length: options.nodes ?? 2 }, (_, index) => ({
      id: `n${index}`, title: `节点${index + 1}`, botId: index % 2 ? "worker" : "exec", x: 0, y: 0,
    }));
    return {
      id, rootId: options.family, state: options.state ?? "completed", createdAt: options.at, finishedAt: options.at + 5,
      text: options.goal ?? "统计 .md 与 .json 文件",
      config: { name: options.name ?? "统计文件", sourceBotId: "sa", steps: nodes.map(node => ({ instruction: `说明 ${node.id}`, targetHostId: "local", targetBotId: node.botId })) },
      graph: { nodes, edges: [], layoutPreset: "free" as const },
      // Outputs and logs never reach the catalogue.
      result: "SECRET_RESULT_PAYLOAD_" + "R".repeat(500),
      artifacts: { dir: "workflow-outputs", files: ["secret.md"] },
      progress: [{ state: "completed", round: 0, result: "SECRET_RESULT_PAYLOAD_" }],
    };
  };
  const longGoal = "开 2 个后台子任务统计项目里的 .md 与 .json 文件，并输出一份包含数量、大小、最近修改时间和重复文件明细的 Markdown 汇总报告，同时附上逐项 JSON 明细与统计脚本";
  const items = projectWorkflowCatalog([
    run("flow_a1", { at: 1000 }),
    run("flow_a2", { family: "flow_a1", at: 3000, state: "failed" }),
    run("flow_b1", { at: 5000, name: "汇总", goal: longGoal, nodes: 7 }),
  ], workerNames);
  expect(items.map(item => item.familyId)).toEqual(["flow_b1", "flow_a1"]);
  expect(items[1]).toMatchObject({ familyId: "flow_a1", name: "统计文件", runCount: 2, lastRunId: "flow_a2", lastState: "failed", lastRunAt: 3005 });
  expect(items[0]).toMatchObject({ familyId: "flow_b1", name: "汇总", runCount: 1, lastRunId: "flow_b1", lastState: "completed", lastRunAt: 5005 });
  const goalSummary = items[0]!.goalSummary;
  expect(goalSummary.length).toBeLessThanOrEqual(80);
  expect(goalSummary.endsWith("…")).toBe(true);
  expect(items[0]!.nodes).toHaveLength(6);
  expect(items[0]!.nodes.slice(0, 2)).toEqual(["节点1→执行者", "节点2→撰稿人"]);
  expect(items[1]!.nodes).toEqual(["节点1→执行者", "节点2→撰稿人"]);
  expect(JSON.stringify(items)).not.toContain("SECRET_RESULT");
  expect(JSON.stringify(items)).not.toContain("secret.md");
  expect(Object.keys(items[0]!).sort()).toEqual(["familyId", "goalSummary", "lastRunAt", "lastRunId", "lastState", "name", "nodes", "runCount"]);

  const many = Array.from({ length: 35 }, (_, index) => run(`flow_${String(index + 1).padStart(2, "0")}`, { at: (index + 1) * 1000 }));
  const limited = projectWorkflowCatalog(many, workerNames);
  expect(limited).toHaveLength(PROJECT_WORKFLOW_CATALOG_LIMIT);
  expect(limited).toHaveLength(30);
  expect(limited[0]!.familyId).toBe("flow_35");
  expect(limited.at(-1)!.familyId).toBe("flow_06");
});

it("keeps every completed run family in the catalogue", () => {
  const project = { name: "Sample", executorId: "exec", workers: [{ id: "exec", name: "执行者" }] };
  const runs = Array.from({ length: 8 }, (_, index) => {
    const family = `flow_family_${index % 5}`;
    return {
      id: `flow_run_${index}`,
      rootId: family,
      state: "completed" as const,
      createdAt: index + 1,
      finishedAt: index + 2,
      text: `目标 ${index}`,
      config: { name: ["统计", "概览", "审阅", "草稿", "测试"][index % 5]!, sourceBotId: "sa", steps: [{ instruction: "返回 Markdown", targetHostId: "local", targetBotId: "exec" }] },
      graph: { nodes: [{ id: "n1", title: "执行", botId: "exec", x: 0, y: 0 }], edges: [], layoutPreset: "free" as const },
    };
  });
  const items = projectWorkflowCatalog(runs, project);
  expect(new Set(items.map(item => item.name))).toEqual(new Set(["统计", "概览", "审阅", "草稿", "测试"]));
  expect(items).toHaveLength(5);
  expect(items.reduce((total, item) => total + item.runCount, 0)).toBe(8);
});

it("finds a similar family by normalized goal tokens or identical node titles", () => {
  const run = {
    id: "flow_existing",
    rootId: undefined,
    state: "completed" as const,
    createdAt: 10,
    finishedAt: 20,
    revision: 3,
    ownerId: "owner",
    config: { name: "统计文件", sourceBotId: "sa", steps: [{ instruction: "返回 Markdown", targetHostId: "local", targetBotId: "worker" }] },
    text: "统计项目里的 md 文件",
    graph: { nodes: [{ id: "count", title: "统计文件", botId: "worker", x: 0, y: 0 }], edges: [], layoutPreset: "free" as const },
    progress: [{ state: "completed", round: 0, result: "done" }],
  };
  const match = findSimilarProjectWorkflow({ requestId: "new", name: "再次统计文件", goal: "统计项目里的 md 文件", nodes: [{ id: "new", title: "别的标题", instruction: "返回 Markdown", worker: "worker" }], edges: [] }, [run] as never);
  expect(match?.similarFamily).toEqual({ familyId: "flow_existing", name: "统计文件", lastRunId: "flow_existing" });
  const titleMatch = findSimilarProjectWorkflow({ requestId: "new2", name: "完全不同", goal: "完全不同", nodes: [{ id: "new", title: "统计文件", instruction: "返回 Markdown", worker: "worker" }], edges: [] }, [run] as never);
  expect(titleMatch?.similarFamily.familyId).toBe("flow_existing");
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-reuse-"));
  const db = await HubDatabase.open(root);
  onTestFinished(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  const store = new HubStore(db);
  await db.run("INSERT INTO users VALUES('owner','Owner','owner')");
  await db.run("INSERT INTO bots(id,name,secret_hash) VALUES('source','Source','fixture'),('worker','Worker','fixture')");
  await db.run("INSERT INTO managed_bots VALUES('worker','owner','worker',?)",
    [JSON.stringify({ requestId: "worker", name: "Worker", engine: "codex", model: "", effort: "", permission: "normal", workspace: "" })]);
  const conversationId = (await store.createConversation("owner", ["source"], "Design", "create")).id;
  const project: Project = {
    id: "prj_00000000000000000000000000000001", name: "Design", botId: "source", executorId: "worker", conversationId,
    engine: "codex", folders: [root], memory: root, pinned: false, archived: false, createdAt: 1,
    workers: [{ id: "worker", name: "撰稿人", approval: false }],
  };
  await db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`projects:v1:${ownerKey}:${project.id}`, JSON.stringify(project)]);
  let now = Date.now();
  const handoff = vi.fn<BotMessages["handoff"]>().mockResolvedValue({ conversationId: "node_chat" } as never);
  const waitHandoff = vi.fn<BotMessages["waitHandoff"]>().mockResolvedValue({ status: "completed", text: "work result" });
  const interruptHandoff = vi.fn<BotMessages["interruptHandoff"]>();
  const messages = { trustedWorkspace: true, handoffGuard: () => guard, handoff, waitHandoff, interruptHandoff } as unknown as BotMessages;
  const workflows = new AgentWorkflows(store, messages, guard, () => now);
  const command = async (input: unknown) =>
    projectFlowSchema.parse(await workflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse(input)));
  const list = async () => projectFlowsSchema.parse(await workflows.projectRuns("owner", project, guard, host));
  const catalog = async () => await workflows.workflowCatalog("owner", project.id, guard);
  const status = async (id: string) => (await list()).items.find(item => item.id === id)!;
  const complete = async (id: string) => {
    for (let attempt = 0; attempt < 20; attempt++) {
      now += 6000;
      await workflows.tick();
      if ((await status(id)).state === "completed") break;
    }
    expect((await status(id)).state).toBe("completed");
    return await status(id);
  };
  const setOnline = (online: boolean) => db.run("UPDATE bots SET online=? WHERE id='source'", [online ? 1 : 0]);
  const prompts = () => db.all<{ id: string; blocks_json: string }>(
    "SELECT id,blocks_json FROM messages WHERE conversation_id=? AND client_msg_id LIKE 'projectsa_%'", [conversationId]);
  const visible = async () => (await store.listMessages("owner", conversationId)).messages;
  return { root, db, store, project, conversationId, workflows, command, list, catalog, status, complete, setOnline, prompts, visible, handoff, waitHandoff, advance: (ms: number) => { now += ms; } };
}

const chain = {
  nodes: ["plan", "deliver"].map((id, index) => ({ id, title: id, x: index * 300, y: 0 })),
  edges: [{ id: "next", fromNodeId: "plan", toNodeId: "deliver" }],
};

it("re-running a finished workflow via from starts a new run in the same family", async () => {
  const f = await fixture();
  const first = await f.command({ action: "start", requestId: "first", name: "统计文件", text: "统计 .md 与 .json 文件", graph: chain,
    steps: chain.nodes.map(node => ({ instruction: node.title })) });
  await f.complete(first.id);
  const finished = await f.status(first.id);
  const rerun = await f.command({ action: "start", requestId: "second", name: finished.name, text: finished.goal, graph: finished.graph,
    steps: finished.steps!.map(instruction => ({ instruction })), from: { runId: finished.id, revision: finished.revision, mode: "restart", reuse: [] } });
  expect(rerun.id).not.toBe(first.id);
  expect(rerun).toMatchObject({ parentId: first.id, rootId: first.id, generation: 2, name: "统计文件", goal: "统计 .md 与 .json 文件" });
  await f.complete(rerun.id);
  // The run list keeps both runs, but only one current run represents the family.
  const items = (await f.list()).items;
  expect(items).toHaveLength(2);
  expect(items.filter(item => !item.supersededBy).map(item => item.id)).toEqual([rerun.id]);
  expect(items.find(item => item.id === first.id)).toMatchObject({ supersededBy: rerun.id });
  // A re-run reuses the same worker Bot and still gets its own node conversations.
  const targets = f.handoff.mock.calls.map(call => call[2].targetBotId);
  expect(targets).toEqual(["worker", "worker", "worker", "worker"]);
  const titles = f.handoff.mock.calls.map(call => call[4]);
  expect(titles[2]).toContain("· 1");
  // The catalogue shows one family with two runs.
  const catalogue = await f.catalog();
  expect(catalogue.items).toHaveLength(1);
  expect(catalogue.items[0]).toMatchObject({ familyId: first.id, name: "统计文件", goalSummary: "统计 .md 与 .json 文件",
    nodes: ["plan→撰稿人", "deliver→撰稿人"], lastRunId: rerun.id, lastState: "completed", runCount: 2 });
  expect(catalogue.items[0]!.lastRunAt).toBeGreaterThan(0);
});

it("tells the SuperAgent to reuse a matching workflow family via the compact catalogue", () => {
  const project = { id: "prj_0123456789abcdef0123456789abcdef", name: "Brief", conversationId: "chat" };
  for (const autoExecute of [true, false]) {
    const guide = projectTurnInstructions({ ...project, autoExecute }, "chat")!;
    expect(guide).toContain(`projects catalog ${project.id} --json`);
    expect(guide).toContain("复用「X」（第 N 次）");
    expect(guide).toContain("新建工作流「X」");
    expect(guide).toMatch(/reuse it instead of creating a duplicate workflow/i);
    expect(guide).toContain('mode:"restart"');
    expect(guide).toContain("reuse:[]");
    expect(guide).toMatch(/create a new workflow only when nothing fits/i);
    expect(guide).toMatch(/family name\/id.*only on demand/i);
    expect(guide).toContain("--reuse-if-similar");
    expect(guide).toContain("first 8 hex characters after");
    expect(guide).not.toContain("Templates first for NEW work");
  }
  expect(projectTurnInstructions({ ...project, autoExecute: true }, "chat")!).toMatch(/start a new run in the same family now/);
  const manual = projectTurnInstructions({ ...project, autoExecute: false }, "chat")!;
  expect(manual).toMatch(/propose rerunning it and wait for explicit start/);
  expect(manual).not.toContain(`projects run ${project.id}`);
  expect(superAgentPersona).toContain("projects catalog");
  expect(superAgentPersona).toContain("复用「X」");
  expect(superAgentPersona).toContain("新建工作流");
  expect(superAgentPersona).toContain('mode:"restart"');
  expect(HOST_CLI_HELP).toContain("projects catalog PROJECT");
  expect(HOST_CLI_HELP).toContain('"mode":"restart"');
  expect(HOST_CLI_HELP).toContain("--reuse-if-similar");
});

it("rejects --reuse-if-similar outside projects run", async () => {
  await expect(runHostCli(["projects", "catalog", "prj_0123456789abcdef0123456789abcdef", "--reuse-if-similar"])).rejects.toThrow("--reuse-if-similar 仅支持 projects run。");
});

it("upgrades an existing SuperAgent persona to the reuse rule", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-reuse-persona-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = botInstructionsPath(path.join(root, "bot"));
  await mkdir(path.dirname(file), { recursive: true });
  // The persona generated before the reuse rule is upgraded transparently at turn time.
  const previous = superAgentPersona.split("\n").filter(line => !line.startsWith("Before new work, read the workflow catalogue")).join("\n");
  expect(previous).not.toContain("projects catalog");
  await writeFile(file, replaceBotPersona("", previous));
  expect(await botTurnGuidance(file)).toContain(superAgentPersona);
  expect(await readFile(file, "utf8")).toContain(previous);
});

it("keeps 50 finished runs out of the SuperAgent turn instructions", async () => {
  const f = await fixture();
  const finishedRun = (index: number) => ({
    run: {
      id: `flow_${String(index).padStart(2, "0")}`,
      config: { name: `统计 ${index}`, sourceBotId: "source", steps: [{ instruction: `统计 .md 与 .json 明细 ${index} ` + "含敏感输出".repeat(40), targetHostId: host, targetBotId: "worker" }] },
      text: `开 2 个后台子任务统计 .md 与 .json（第 ${index} 次）`,
      state: "completed", queued: false, revision: 1, ownerId: "owner", step: 0,
      createdAt: 1_000_000 + index * 1000, finishedAt: 1_000_500 + index * 1000,
      graph: { nodes: [{ id: "count", title: "统计", botId: "worker", x: 0, y: 0 }], edges: [], layoutPreset: "free" },
      progress: [{ state: "completed", round: 0, result: `RUN_RESULT_${index}_` + "R".repeat(4000) }],
      artifacts: { dir: "workflow-outputs", files: [`run-${index}.md`, `run-${index}.json`] },
    },
  });
  const insert = (index: number) => f.db.run("INSERT INTO meta(key,value) VALUES(?,?)",
    [`agent-workflow:conversation:${f.conversationId}:flow_${String(index).padStart(2, "0")}`, JSON.stringify(finishedRun(index))]);
  const instructions = async () => {
    const summary = await projectCapabilitySummary(f.store, "owner", f.project);
    const guide = projectTurnInstructions(f.project, f.project.conversationId, true)!;
    return { summary, length: [summary, guide].join("\n").length };
  };
  await insert(1);
  const one = await instructions();
  for (let index = 2; index <= 50; index++) await insert(index);
  const fifty = await instructions();
  // The snapshot only lists the latest runs; past outputs never enter SA instructions.
  expect(one.summary).not.toContain("RUN_RESULT_");
  expect(fifty.summary).not.toContain("RUN_RESULT_");
  expect(fifty.summary).not.toContain("含敏感输出");
  expect(fifty.summary.length).toBeLessThanOrEqual(1190);
  expect(fifty.length).toBeLessThanOrEqual(10500);
  expect(Math.abs(fifty.length - one.length)).toBeLessThan(400);
});

it("bounds the hidden SuperAgent report prompt and the approval relay", async () => {
  const f = await fixture();
  await f.setOnline(true);
  const nodes = Array.from({ length: 12 }, (_, index) => ({ id: `task_${index}`, title: `任务 ${index} ` + "名".repeat(40), x: index * 200, y: 0 }));
  f.waitHandoff.mockResolvedValue({ status: "completed", text: "X".repeat(30_000) });
  const run = await f.command({ action: "start", requestId: "huge", name: "大任务", text: "很长的目标 ".repeat(200), graph: { nodes, edges: [] },
    steps: nodes.map(node => ({ instruction: node.title })) });
  await f.complete(run.id);
  const [prompt] = await f.prompts();
  const promptText = JSON.parse(prompt!.blocks_json)[0].text as string;
  expect(promptText).toContain("运行 ID：");
  expect(promptText).toContain("…");
  expect(promptText).not.toContain("X".repeat(400));
  expect(promptText.length).toBeLessThanOrEqual(12000);

  const gate = await f.command({ action: "start", requestId: "gate", name: "审批流", text: "等待确认",
    graph: { nodes: [{ id: "gated", title: "待".repeat(60), gate: true, x: 0, y: 0 }], edges: [] }, steps: [{ instruction: "审阅" }] });
  f.advance(6000);
  await f.workflows.tick();
  f.advance(6000);
  await f.workflows.tick();
  expect((await f.status(gate.id)).state).toBe("paused");
  const relay = (await f.visible()).find(message => message.authorType === "bot" && JSON.stringify(message.blocks).includes("待你审批："));
  expect(relay).toBeTruthy();
  const relayText = JSON.stringify(relay!.blocks);
  expect(relayText).toContain("待你审批：");
  expect(relayText.length).toBeLessThan(1200);
});

it("keeps node conversations of finished runs out of the SuperAgent context and history", async () => {
  const f = await fixture();
  const run = await f.command({ action: "start", requestId: "nodecheck", name: "统计文件", text: "统计 .md 与 .json 文件", graph: chain,
    steps: chain.nodes.map(node => ({ instruction: node.title })) });
  const finished = await f.complete(run.id);
  // A node conversation of this finished run, as created by the dedicated workflow handoff.
  const node = await f.store.createConversation("owner", ["worker"], "统计文件 · plan · 1", "node_chat_action", { origin: "project-node" });
  const marker = "NODE_ONLY_SECRET_OUTPUT";
  await f.store.sendMessage("owner", { conversationId: node.id, clientMsgId: "node_owner_msg", text: `节点输入 ${marker}`, attachments: [] });
  await f.store.publishBotMessage("worker", { conversationId: node.id, blocks: [{ type: "text", text: `节点结果 ${marker}` }] });
  expect((await f.store.conversationForMember("owner", node.id)).origin).toBe("project-node");
  const summary = await projectCapabilitySummary(f.store, "owner", f.project);
  const guide = projectTurnInstructions(f.project, f.project.conversationId, true)!;
  const saHistory = JSON.stringify((await f.visible()).map(message => ({ text: message.blocks, id: message.id, replyTo: message.replyTo })));
  for (const text of [summary, guide, superAgentPersona, saHistory]) {
    expect(text).not.toContain(marker);
    expect(text).not.toContain(node.id);
  }
  expect(JSON.stringify(finished)).not.toContain(marker);
  // Node conversations never notify or deliver to the SuperAgent Bot.
  const deliveries = await f.db.get<{ count: number }>(
    "SELECT count(*) AS count FROM deliveries WHERE bot_id='source' AND message_id IN (SELECT id FROM messages WHERE conversation_id=?)", [node.id]);
  expect(deliveries?.count).toBe(0);
});

async function ownerToken(hub: HubServer) {
  const device = "project_fixture", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, device);
  await hub.auth.approveLocalDesktop(pair.code);
  const challenge = await hub.auth.challenge(device, device, nonce, device);
  return (await hub.auth.authenticate(device, sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
}

it("serves GET /api/projects/:id/catalog and `tarobot projects catalog` for a re-run family", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-catalog-"));
  const folders = [path.join(root, "source")];
  await mkdir(folders[0]!);
  const stateDir = path.join(root, "hub");
  // A source checkout on Windows has no packaged directory-probe helper (see host-cli-pi-session.test.ts).
  if (process.platform === "win32") {
    vi.spyOn(admission, "guardHostDirectory").mockResolvedValue(undefined);
    vi.spyOn(admission, "admitWindowsDirectory").mockImplementation(async directory => {
      if (!directory) throw new Error("this fixture always names its host directory");
      return path.resolve(directory);
    });
  }
  await runHostCli(["init", "--name", "Catalog test", "--state-dir", stateDir, "--json"]);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
      { id: "gpt-5", label: "gpt-5", provider: "openai", modelId: "gpt-5", efforts: [""] },
    ] }));
  vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
  const hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    const token = await ownerToken(hub);
    const call = async (suffix: string, payload?: unknown, expected = 200) => {
      const response = await fetch(`${hub.url}/api/projects${suffix}`, { method: payload ? "POST" : "GET", body: JSON.stringify(payload),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(expected);
      return result;
    };
    const project = projectSchema.parse(await call("", { requestId: "catalog", engine: "codex", folders, name: "Sample" }, 201));
    vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async () => ({}) as never);
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockResolvedValue({ status: "completed", text: "Verified" });
    const flows = `/${project.id}/workflows`, catalogueRoute = `/${project.id}/catalog`;
    const start = { action: "start", requestId: "first", name: "统计 .md 与 .json", text: "统计 .md 与 .json", steps: [{ instruction: "plan" }, { instruction: "deliver" }] };
    const first = projectFlowSchema.parse(await call(flows, start));
    const complete = async (id: string) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        await hub.agentWorkflows.tick();
        const item = projectFlowsSchema.parse(await call(flows)).items.find(run => run.id === id);
        if (item?.state === "completed") return item;
      }
      throw new Error("run did not complete");
    };
    const finished = await complete(first.id);
    await call(flows, { action: "saveTemplate", runId: first.id });
    expect(await call(catalogueRoute)).toEqual({ items: [{ familyId: first.id, name: "统计 .md 与 .json", goalSummary: "统计 .md 与 .json",
      nodes: ["plan→Sample · Bot", "deliver→Sample · Bot"], lastRunId: first.id, lastState: "completed", lastRunAt: expect.any(Number), runCount: 1 }],
    favourites: [{ id: first.id, name: "统计 .md 与 .json", steps: ["plan", "deliver"] }] });
    const rerun = projectFlowSchema.parse(await call(flows, { action: "start", requestId: "second", name: finished.name, text: finished.goal,
      graph: finished.graph, steps: finished.steps!.map(instruction => ({ instruction })),
      from: { runId: finished.id, revision: finished.revision, mode: "restart", reuse: [] } }));
    expect(rerun).toMatchObject({ parentId: first.id, rootId: first.id, generation: 2 });
    await complete(rerun.id);
    const items = projectFlowsSchema.parse(await call(flows)).items;
    expect(items).toHaveLength(2);
    expect(items.filter(item => !item.supersededBy).map(item => item.id)).toEqual([rerun.id]);
    const catalogue = await call(catalogueRoute);
    expect(catalogue).toMatchObject({ items: [{ familyId: first.id, runCount: 2, lastRunId: rerun.id, lastState: "completed" }] });
    expect(catalogue.favourites).toHaveLength(1);
    expect(catalogue.items).toHaveLength(1);
    await call(catalogueRoute, { action: "start" }, 405);

    const closeControl = await startHubControl(stateDir, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
      { enrollController: controller => hub.enrollLocalController(controller) });
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      (await LocalHostClient.connect(stateDir, { enroll: true })).close();
      await runHostCli(["projects", "catalog", project.id, "--state-dir", stateDir, "--json"]);
      expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual(catalogue);
    } finally { output.mockRestore(); await closeControl(); }
  } finally {
    vi.restoreAllMocks();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
