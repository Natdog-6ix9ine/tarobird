import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectFlowsSchema, projectFlowSchema, projectSchema, type Project } from "../src/client-protocol/projects.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { conversationEngineSchema } from "../src/client-protocol/conversation-engine.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages } from "../src/hub/bot-messages.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { updateInstanceConfig } from "../src/state/instance-config.js";

let root: string, stateDir: string, hub: HubServer, client: LocalHostClient, project: Project;
let closeControl: () => Promise<void>;
const config = (id: string) => path.join(stateDir, "bots", id);
const post = (route: string, body: unknown) => client.request(`/api/projects/${project.id}/${route}`, "POST", body);
const current = async () => projectSchema.parse(await client.request(`/api/projects/${project.id}`));
const flows = async () => projectFlowsSchema.parse(await client.request(`/api/projects/${project.id}/workflows`)).items;
const node = { id: "brief", title: "Brief", instruction: "Return Markdown", worker: { new: { name: "Writer", permission: "normal" } } };
const plan = { requestId: "brief_1", name: "Launch", goal: "Draft brief", nodes: [node], edges: [] };

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-run-"));
  stateDir = path.join(root, "host");
  const folder = path.join(root, "work");
  await mkdir(folder);
  await runHostCli(["init", "--name", "Run test", "--state-dir", stateDir, "--json"]);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => {});
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ] }));
  vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
  hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  closeControl = await startHubControl(stateDir, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
    { enrollController: controller => hub.enrollLocalController(controller) });
  client = await LocalHostClient.connect(stateDir, { enroll: true });
  project = projectSchema.parse(await client.request("/api/projects", "POST", { requestId: "project", engine: "codex", name: "Sample", folders: [folder] }));
});

afterEach(async () => {
  client?.close();
  await closeControl?.();
  await hub?.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it.each([1, 3])("reports a real start once and batches parallel completions for %i workers", async count => {
  let now = Date.now();
  vi.spyOn(hub.agentWorkflows as unknown as { now(): number }, "now").mockImplementation(() => now);
  const tick = async (ms = 0) => { now += ms; await hub.agentWorkflows.tick(); };
  const chat = async () => (await hub.store.db.all<{ blocks_json: string }>(
    "SELECT blocks_json FROM messages WHERE conversation_id=? ORDER BY rowid", [project.conversationId],
  )).map(row => JSON.parse(row.blocks_json)[0].text as string);
  vi.spyOn(BotMessages.prototype, "handoff").mockResolvedValue({} as never);
  const wait = vi.spyOn(BotMessages.prototype, "waitHandoff").mockResolvedValue({ status: "pending", text: "", active: true });
  const nodes = ["Brief", "Comparison", "FAQ"].slice(0, count).map(title => ({
    ...node, title, id: title, worker: { new: { ...node.worker.new, name: title + " writer" } },
  }));
  const run = projectFlowSchema.parse(await post("run", { ...plan, nodes }));
  await tick();
  expect((await flows())[0]!.progress![0]).not.toHaveProperty("startedAt");
  expect(await chat()).toEqual([]);
  await tick(1000);
  const active = (await flows())[0]!;
  expect.soft(active).toMatchObject({ state: "queued", displayState: "running" });
  expect.soft(active.progress).toEqual(nodes.map(() => expect.objectContaining({ startedAt: now, displayState: "running" })));
  expect(await chat()).toEqual([expect.stringMatching(/工作流更新 · .*Launch.*运行中.*Brief/)]);
  await tick(6000);
  expect(await chat()).toHaveLength(1);
  if (count > 1) {
    wait.mockResolvedValueOnce({ status: "completed", text: "First output" });
    await tick(6000);
    await tick(3000);
    expect(await chat()).toEqual([expect.any(String), expect.stringMatching(/Brief.*已完成/)]);
    expect((await flows())[0]).toMatchObject({ displayState: "running", step: 1 });
  }
  wait.mockResolvedValue({ status: "completed", text: "Final output" });
  await tick(6000);
  await tick(3000);
  await tick(6000);
  const finished = (await flows()).find(item => item.id === run.id)!;
  expect(finished.state).toBe("completed");
  expect(finished).not.toHaveProperty("displayState");
  const messages = await chat();
  expect(messages).toHaveLength(count === 1 ? 2 : 4);
  if (count > 1) expect(messages[2]).toMatch(/Comparison.*已完成\n.*FAQ.*已完成/);
  expect(messages.at(-1)).toContain("工作流「Launch」已完成");
});

it("runs one CLI plan, resolves names, preserves gates and permissions, and replays only the identical request", async () => {
  await updateInstanceConfig(config(project.botId), data => { data.engine = "codex"; data.model = "gpt-5"; data.effort = "medium"; });
  const existing = projectSchema.parse(await post("bots", { action: "create", requestId: "existing", name: "Editor", approval: true })).workers!.at(-1)!;
  const input = { ...plan, nodes: [{ ...node, gate: true, humanGate: true }, { ...node, id: "edit", worker: "Editor" }],
    edges: [{ id: "handoff", fromNodeId: "brief", toNodeId: "edit" }] };
  const file = path.join(root, "plan.json");
  await writeFile(file, JSON.stringify(input));
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  await runHostCli(["projects", "run", project.id, "--from", file, "--state-dir", stateDir, "--json"]);
  const run = projectFlowSchema.parse(JSON.parse(String(output.mock.lastCall?.[0])));
  const writer = (await current()).workers!.find(worker => worker.name === "Writer")!;
  expect(run.graph!.nodes[1]!.x).toBeGreaterThan(run.graph!.nodes[0]!.x);
  expect(run).toMatchObject({ goal: input.goal, graph: { layoutPreset: "horizontal", nodes: [{ botId: writer.id, gate: true, humanGate: true }, { botId: existing.id }] } });
  const saved = await hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [`agent-workflow:conversation:${project.conversationId}:${run.id}`]);
  expect(JSON.parse(saved!.value).run.approvalBots).toContain(existing.id);
  await hub.agentWorkflows.tick();
  const pending = (await flows())[0]!.progress![0]!;
  expect(pending.state).toBe("approval");
  expect(pending.submittedAt).toBeUndefined();
  for (const id of [writer.id, existing.id]) {
    expect(JSON.parse(await readFile(path.join(config(id), "config.json"), "utf8"))).toMatchObject({ model: "gpt-5", effort: "medium", approvalMode: "normal" });
  }
  await updateInstanceConfig(config(project.botId), data => { data.model = "changed"; });
  expect(await post("run", input)).toMatchObject({ id: run.id });
  await expect(post("run", { ...input, nodes: [{ ...input.nodes[0], worker: { new: { name: "Writer", permission: "bypass" } } }, input.nodes[1]] })).rejects.toThrow();
  expect(await flows()).toHaveLength(1);
  expect((await current()).workers).toHaveLength(3);
});

it("rejects unknown/reviewer workers, unsafe fields, bad edges and cycles without registering any workers", async () => {
  const before = await hub.store.bots("owner");
  const second = { ...node, id: "second", worker: { new: { name: "Second" } } };
  const edge = { id: "edge", fromNodeId: "brief", toNodeId: "second" };
  for (const invalid of [
    ...["unknown", "审批员", { new: { name: "Second", permission: "claude-auto" } }].map(worker => ({ nodes: [node, { ...second, worker }] })),
    { action: "decide" }, { nodes: [{ ...node, approved: true }] }, { edges: [edge] },
    { nodes: [node, second], edges: [edge, { id: "back", fromNodeId: "second", toNodeId: "brief" }] },
  ]) await expect(post("run", { ...plan, ...invalid })).rejects.toThrow();
  expect(await current()).toEqual(project);
  expect(await flows()).toEqual([]);
  expect(await hub.store.bots("owner")).toEqual(before);
});

it("rolls back registrations and receipts if run persistence fails, then allows concurrent retry", async () => {
  const before = await hub.store.bots("owner");
  const input = { ...plan, nodes: [node, { ...node, id: "second", worker: { new: { name: "Second" } } }] };
  await hub.store.db.exec(`CREATE TEMP TRIGGER fail_start BEFORE INSERT ON meta WHEN NEW.key GLOB 'agent-workflow:conversation:*'
    BEGIN SELECT RAISE(ABORT, 'simulated start failure'); END`);
  await expect(post("run", input)).rejects.toThrow();
  expect(await current()).toEqual(project);
  expect(await hub.store.bots("owner")).toEqual(before);
  expect(await flows()).toEqual([]);
  await hub.store.db.exec("DROP TRIGGER fail_start");
  const runs = await Promise.all([post("run", input), post("run", input)]);
  expect(runs[0]).toEqual(runs[1]);
  expect(await flows()).toHaveLength(1);
  expect((await current()).workers).toHaveLength(3);
});

it("inherits the current DeepSeek selection, rejects unavailable defaults and never uses a foreign model", async () => {
  const data = { action: "create" as const, requestId: "new_worker", name: "Writer", approval: false,
    settings: { engine: "deepseek" as const, model: "", effort: "" as const } };
  const create = () => post("bots", data);
  await updateInstanceConfig(config(project.botId), value => { value.model = "gpt-5"; });
  await expect(create()).rejects.toThrow();
  expect((await current()).workers).toEqual(project.workers);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", provider: "local", modelId: "fallback", efforts: [""] },
      { id: "local/deepseek-flash", provider: "local", modelId: "deepseek-flash", efforts: ["", "high"] },
    ] }));
  await updateInstanceConfig(config(project.botId), value => { delete value.model; delete value.effort; });
  const other = projectSchema.parse(await post("bots", { ...data, name: "Other", requestId: "other" })).workers!.at(-1)!;
  expect(JSON.parse(await readFile(path.join(config(other.id), "config.json"), "utf8")).model).toBe("local/fallback");
  await updateInstanceConfig(config(project.botId), value => { value.engine = "deepseek"; value.model = "deepseek-flash"; value.effort = "high"; });
  const writer = projectSchema.parse(await create()).workers!.at(-1)!;
  expect(JSON.parse(await readFile(path.join(config(writer.id), "config.json"), "utf8"))).toMatchObject({ engine: "deepseek", model: "deepseek-flash", effort: "high", approvalMode: "normal" });
});

it("uses the same engine's saved model and effort for all adapters and respects explicit choices", async () => {
  const create = vi.spyOn(hub["botManager"]!, "create");
  for (const engine of conversationEngineSchema.options) {
    const model = `provider/${engine}-model`;
    await updateInstanceConfig(config(project.botId), data => { data.engine = engine; data.model = model; data.effort = "high"; });
    create.mockResolvedValueOnce({ id: `bot_${engine}`, name: engine, engine, model, effort: "high", online: 0 });
    await post("bots", { action: "create", name: engine, requestId: engine, approval: false, settings: { engine } });
    expect(create.mock.lastCall?.[1]).toMatchObject({ engine, model, effort: "high", permission: "normal" });
  }
  await updateInstanceConfig(config(project.botId), data => { data.engine = "deepseek"; data.model = "bot-default"; data.effort = "high"; });
  await hub.store.setConversationModel("owner", project.conversationId, "deepseek", "chat-model", async () => {});
  create.mockResolvedValueOnce({ id: "bot_bound", name: "Bound", engine: "deepseek", model: "chat-model", effort: "", online: 0 });
  await post("bots", { action: "create", name: "Bound", requestId: "bound", approval: false, settings: { engine: "deepseek" } });
  expect(create.mock.lastCall?.[1]).toMatchObject({ engine: "deepseek", model: "chat-model", effort: "" });
  await post("bots", { action: "create", name: "Selected", requestId: "explicit", approval: false,
    settings: { engine: "codex", model: "selected", effort: "low", permission: "bypass" } });
  expect(create.mock.lastCall?.[1]).toMatchObject({ model: "selected", effort: "low", permission: "bypass" });
});

it("never changes a named worker's permission, even for a new request, or starts an archived project", async () => {
  const started = projectFlowSchema.parse(await post("run", plan));
  const worker = started.graph!.nodes[0]!.botId!;
  await expect(post("run", { ...plan, requestId: "collision", nodes: [{ ...node, worker: { new: { name: "Writer", permission: "bypass" } } }] })).rejects.toThrow();
  expect(JSON.parse(await readFile(path.join(config(worker), "config.json"), "utf8")).approvalMode).toBe("normal");
  const reused = projectFlowSchema.parse(await post("run", { ...plan, requestId: "reuse", nodes: [{ ...node, worker: "Writer" }] }));
  expect(reused.graph!.nodes[0]!.botId).toBe(worker);
  for (const run of [started, reused]) await post("workflows", { action: "stop", runId: run.id });
  await client.request(`/api/projects/${project.id}`, "POST", { archived: true });
  await expect(post("run", { ...plan, requestId: "archived", nodes: [{ ...node, worker: "Writer" }] })).rejects.toThrow();
  expect(await flows()).toHaveLength(2);
});
