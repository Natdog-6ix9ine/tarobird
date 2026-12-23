import { confirmedDecision } from "./helpers/project-confirmation.js";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { deviceProof } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { projectDraftCatalog } from "../src/hub/projects.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages, botReplyText, failedBotReply, messageHostId } from "../src/hub/bot-messages.js";
import { startHubControl } from "../src/hub/service.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { splitReply } from "./helpers/turn-output.js";
import { projectSchema, projectFlowSchema, projectFlowsSchema, projectGraphSchema, projectFlowCommandSchema, returnSegment } from "../src/client-protocol/projects.js";

function reviewGraph() {
  const nodes = ["start", "writer", "editor", "review", "delivery"].map((id, index) => ({ id, title: id, x: index * 300, y: 0 }));
  const edges = nodes.slice(1).map((node, index) => ({ id: `to_${node.id}`, fromNodeId: nodes[index]!.id, toNodeId: node.id }));
  return projectGraphSchema.parse({ nodes, edges: [...edges, { id: "revise", fromNodeId: "review", toNodeId: "writer", relation: "review_loop", maxRounds: 1 }] });
}

it("keeps the initial source and final delivery outside the return segment", () => {
  const graph = reviewGraph();
  expect(returnSegment(graph.edges, "writer", "review")).toEqual(["writer", "editor", "review"]);
  expect(returnSegment(graph.edges, "review", "writer")).toEqual([]);
});

it("allows a reviewed side delivery but rejects unbounded cycles", () => {
  const graph = reviewGraph();
  expect(projectGraphSchema.safeParse({ ...graph, edges: [...graph.edges, { id: "final", fromNodeId: "editor", toNodeId: "delivery" }] }).success).toBe(true);
  expect(projectGraphSchema.safeParse({ ...graph, edges: graph.edges.map(edge => ({ ...edge, relation: "handoff" })) }).success).toBe(false);
});

it("allows drafting an unused outcome but requires every route before dispatch", () => {
  const graph = reviewGraph();
  graph.nodes[3]!.outcomes = [{ id: "good", name: "交付", when: "已完成" }, { id: "update", name: "修订", when: "需要修改" }];
  graph.edges[3]!.outcome = "good";
  graph.edges[4]!.outcome = "update";
  const command = { action: "start", requestId: "outcome_test", text: "check", name: "Review", graph, steps: graph.nodes.map(node => ({ instruction: node.title })) };
  expect(projectFlowCommandSchema.safeParse(command).success).toBe(true);
  graph.nodes[3]!.outcomes.push({ id: "missing", name: "不确定", when: "缺少证据" });
  expect(projectGraphSchema.safeParse(graph).success).toBe(true);
  expect(projectFlowCommandSchema.safeParse(command).success).toBe(false);
});

it("uses final card output, not the status header or tool logs, for routing", () => {
  const reply = botReplyText([{ type: "card", extra: { nativeRun: { phase: "done" } }, elements: [
    { type: "markdown", text: "**已完成**" }, { type: "markdown", id: "md_0", text: "ELSE\nsample" },
    { type: "collapsible", text: "过程", children: [{ type: "markdown", text: "IF" }] },
  ] }]);
  expect(reply).toBe("ELSE\nsample");
  expect(failedBotReply([{ type: "card", extra: { nativeRun: { phase: "error" } }, elements: [] }])).toBe(true);
  expect(failedBotReply([{ type: "card", extra: { nativeRun: { phase: "done" } }, elements: [] }])).toBe(false);
});

async function ownerToken(hub: HubServer) {
  const device = "project_fixture", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, device);
  await hub.auth.approveLocalDesktop(pair.code);
  const challenge = await hub.auth.challenge(device, device, nonce, device);
  return (await hub.auth.authenticate(device, sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
}

it("loans only the source owner's opted-in worker, preserves gates and drains dispatched work on revocation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-loan-"));
  const stateDir = path.join(root, "host");
  await runHostCli(["init", "--name", "Loan test", "--state-dir", stateDir, "--json"]);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ] }));
  vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
  const hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    const token = await ownerToken(hub);
    const call = async (route: string, body?: unknown, status = 200) => {
      const response = await fetch(`${hub.url}/api/projects${route}`, { method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(status);
      return result;
    };
    const create = async (name: string, requestId: string) => {
      const folder = path.join(root, requestId);
      await mkdir(folder);
      return projectSchema.parse(await call("", { name, requestId, folders: [folder], engine: "codex" }, 201));
    };
    const source = await create("海棠语言组", "source"), target = await create("小满", "target");
    const sourceBots = `/${source.id}/bots`, targetBots = `/${target.id}/bots`, flows = `/${target.id}/workflows`;
    const worker = projectSchema.parse(await call(sourceBots, { action: "create", name: "翻译员", requestId: "translate", approval: false }))
      .workers!.find(item => item.name === "翻译员")!;
    const botId = worker.id;
    const share = { action: "share", botId, borrowable: true }, reuse = { action: "reuse", botId, approval: false };
    expect(worker.borrowable).toBeFalsy();
    expect(await call(targetBots)).toEqual([]);
    expect(await call(targetBots, reuse, 403)).toEqual({ error: "project_bot_not_borrowable" });
    await expect(hub.projects.worker("owner", source, { action: "share", botId, borrowable: true }, hub["botManager"]!, async () => {},
      { deviceId: "project_fixture", botProvenance: true })).rejects.toMatchObject({ status: 403 });
    await call(sourceBots, share);
    const loan = { projectId: source.id, projectName: source.name };
    expect(await call(targetBots)).toEqual([{ id: botId, name: worker.name, loan }]);
    await hub.store.db.run("INSERT INTO users VALUES('different_owner','Second owner','owner')");
    const guard = async () => {};
    const foreign = await hub.projects.create("different_owner", { requestId: "foreign", name: "Other owner", engine: "codex", folders: [target.folders[0]!] }, hub["botManager"]!, guard);
    expect(await hub.projects.reusable("different_owner", foreign.id, guard)).toEqual([]);
    await expect(hub.projects.worker("different_owner", foreign, { action: "reuse", botId, approval: false }, hub["botManager"]!, guard))
      .rejects.toMatchObject({ code: "project_bot_not_found", status: 404 });
    expect(projectSchema.parse(await call(targetBots, reuse)).workers).toContainEqual({ ...worker, loan, shared: true });
    await call(targetBots, share, 403);
    const send = vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _conversation, _input, guard) => {
      await hub.store.db.transaction(guard);
      return {} as never;
    });
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockResolvedValue({ status: "completed", text: "A brief in English." });
    const start = { action: "start", requestId: "translate", name: "Brief", text: "小满", steps: [{ instruction: "Translate" }],
      graph: { nodes: [{ id: "translate", title: "Translate", botId, x: 0, y: 0 }], edges: [] } };
    const status = async (id: string) => projectFlowsSchema.parse(await call(flows)).items.find(item => item.id === id)!;
    const running = projectFlowSchema.parse(await call(flows, start));
    await hub.agentWorkflows.tick();
    expect(send.mock.calls[0]![1]).toBe(target.conversationId);
    expect(send.mock.calls[0]![2]).toMatchObject({ targetBotId: botId, text: expect.stringContaining("小满") });
    const waiting = projectFlowSchema.parse(await call(flows, { ...start, requestId: "waiting" }));
    await call(sourceBots, { ...share, borrowable: false });
    expect(await call(targetBots, reuse, 403)).toEqual({ error: "project_bot_not_borrowable" });
    expect(await call(flows, { ...start, requestId: "revoked" }, 403)).toEqual({ error: "project_bot_not_borrowable" });
    await hub.agentWorkflows.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await status(waiting.id)).toMatchObject({ state: "paused", issue: "project_bot_not_borrowable", progress: [{ issue: "project_bot_not_borrowable" }] });
    expect(projectDraftCatalog((await hub.projects.list("owner", guard)).items, target.botId, target.conversationId)?.bots).toEqual([]);
    const done = await status(running.id);
    expect(done).toMatchObject({ state: "completed", progress: [{ state: "completed", result: "A brief in English." }] });
    expect(done.artifacts!.dir).toContain(path.join(target.folders[0]!, "workflow-outputs"));
    expect(JSON.parse(await readFile(path.join(done.artifacts!.dir!, "运行记录.json"), "utf8"))).toMatchObject({ loans: [{ id: botId, loan }] });
    expect(await readFile(path.join(done.artifacts!.dir!, "最终结果.md"), "utf8")).toBe(done.result);
    expect(projectFlowsSchema.parse(await call(`/${source.id}/workflows`)).items).toEqual([]);
    expect(await readdir(source.folders[0]!)).not.toContain("workflow-outputs");
    await hub.store.db.run("UPDATE meta SET value=json_set(value, '$.due', 0) WHERE key=?", [`project-workflow-report:${target.conversationId}`]);
    await hub.agentWorkflows.tick();
    const reports = await hub.store.db.all<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE conversation_id=?", [target.conversationId]);
    expect(reports.map(row => row.blocks_json).join("")).toContain("翻译员 · 借自「海棠语言组」工程");
    await call(sourceBots, share);
    const racing = projectFlowSchema.parse(await call(flows, { ...start, requestId: "revoked_at_send" }));
    const delivered = vi.fn();
    send.mockImplementationOnce(async (_owner, _conversation, _input, dispatchGuard) => {
      await call(sourceBots, { ...share, borrowable: false });
      await hub.store.db.transaction(dispatchGuard);
      delivered();
      return {} as never;
    });
    await hub.agentWorkflows.tick();
    expect(await status(racing.id)).toMatchObject({ state: "paused", issue: "project_bot_not_borrowable" });
    expect(delivered).not.toHaveBeenCalled();
    send.mockClear();
    await call(sourceBots, share);
    await call(targetBots, { action: "reviewer", botId: null, mode: "suggest" });
    await call(targetBots, { action: "approval", botId, approval: true });
    const gated = projectFlowSchema.parse(await call(flows, { ...start, requestId: "gated" }));
    const inherited = projectSchema.parse(await call(sourceBots, { action: "create", name: "校对员", requestId: "check", approval: true, borrowable: true }))
      .workers!.find(item => item.name === "校对员")!;
    expect(projectSchema.parse(await call(targetBots, { ...reuse, botId: inherited.id })).workers).toContainEqual(
      expect.objectContaining({ id: inherited.id, approval: true, loan }));
    const protectedRun = projectFlowSchema.parse(await call(flows, { ...start, requestId: "inherited",
      graph: { nodes: [{ ...start.graph.nodes[0], botId: inherited.id }], edges: [] } }));
    await hub.agentWorkflows.tick();
    for (const run of [gated, protectedRun]) {
      expect(await status(run.id)).toMatchObject({ state: "paused", issue: "approval_required", progress: [{ state: "approval" }] });
    }
    expect(send).not.toHaveBeenCalled();
  } finally {
    await hub.close();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it("owns one project chat, respects external folders and runs independent workflows on it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-hub-"));
  const folders = [path.join(root, "source"), path.join(root, "references")];
  await Promise.all(folders.map(folder => mkdir(folder)));
  await writeFile(path.join(folders[0]!, "AGENTS.md"), "preserve this file");
  const stateDir = path.join(root, "hub");
  await runHostCli(["init", "--name", "Project test", "--state-dir", stateDir, "--json"]);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ] }));
  vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
  const hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    const token = await ownerToken(hub);
    const call = async (suffix: string, payload?: unknown, expected = 200) => {
      if ((payload as { action?: string })?.action === "decide") payload = await confirmedDecision(hub, token, payload as Parameters<typeof confirmedDecision>[2]);
      const response = await fetch(`${hub.url}/api/projects${suffix}`, { method: payload ? "POST" : "GET", body: JSON.stringify(payload), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
      const value = await response.json();
      expect(response.status, JSON.stringify(value)).toBe(expected);
      return value;
    };
    expect((await fetch(`${hub.url}/api/projects`)).ok).toBe(false);
    const input = { requestId: "create_1", engine: "codex", folders, name: "Sample" };
    await call("", { ...input, requestId: "wrong_folder", folders: [stateDir] }, 400);
    await call("", { ...input, requestId: "duplicate", folders: [folders[0], folders[0]] }, 400);
    const project = projectSchema.parse(await call("", input, 201));
    expect(await call("", input, 201)).toEqual(project);
    expect(project.approvalMode).toBe("auto");
    expect(project.autoExecute).toBe(true);
    await call(`/${project.id}`, { autoExecute: "false" }, 400);
    await call(`/${project.id}`, { autoExecute: false, pinned: true }, 400);
    expect(await call(`/${project.id}`, { autoExecute: false })).toEqual({ ...project, autoExecute: false });
    expect(await call("", input, 201)).toEqual({ ...project, autoExecute: false });
    expect(project.workers).toEqual([{ id: project.approvalBotId, name: "审批员", approval: false }]);
    expect(JSON.parse(await readFile(path.join(stateDir, "bots", project.botId, "config.json"), "utf8")).approvalMode).toBe("bypass");
    expect(JSON.parse(await readFile(path.join(stateDir, "bots", project.approvalBotId!, "config.json"), "utf8")).approvalMode).toBe("normal");
    const closeControl = await startHubControl(stateDir, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
      { enrollController: controller => hub.enrollLocalController(controller) });
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      (await LocalHostClient.connect(stateDir, { enroll: true })).close();
      const settings = path.join(stateDir, "project-edit.json");
      await writeFile(settings, JSON.stringify({ autoExecute: true }));
      await runHostCli(["projects", "edit", project.id, "--from", settings, "--state-dir", stateDir, "--json"]);
      expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual(project);
      await runHostCli(["projects", "show", project.id, "--state-dir", stateDir, "--json"]);
      expect(JSON.parse(String(output.mock.lastCall?.[0]))).toMatchObject(project);
    } finally { output.mockRestore(); await closeControl(); }
    await call("", { ...input, name: "Changed" }, 409);
    expect(await call("")).toEqual({ items: [project] });
    expect(project.folders).toEqual(await Promise.all(folders.map(folder => realpath(folder))));
    expect(await readFile(path.join(folders[0]!, "AGENTS.md"), "utf8")).toBe("preserve this file");
    expect(await readdir(folders[1]!)).toEqual([]);
    expect(await readFile(path.join(project.memory, "PROJECT.md"), "utf8")).toContain("Sample");
    expect(await hub.store.conversationForMember("owner", project.conversationId)).toMatchObject({ botIds: [project.botId], workspacePath: project.folders[0] });
    const base = `/${project.id}`, flows = `${base}/workflows`;
    expect(await call(base, { pinned: true })).toMatchObject({ pinned: true });
    const send = vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async () => ({}) as never);
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockResolvedValue({ status: "completed", text: "Verified" });
    const start = { action: "start", name: "Inspect", requestId: "first", text: "Review the sample", steps: [{ instruction: "Read" }] };
    const first = projectFlowSchema.parse(await call(flows, start));
    expect(await call(flows, start)).toMatchObject({ id: first.id });
    await call(flows, { ...start, text: "different" }, 409);
    const second = projectFlowSchema.parse(await call(flows, { ...start, requestId: "second", steps: [...start.steps, { instruction: "Summarize" }] }));
    expect(first.id).not.toBe(second.id);
    await call(base, { archived: true }, 409);
    await hub.agentWorkflows.tick();
    await hub.agentWorkflows.tick();
    const items = projectFlowsSchema.parse(await call(flows)).items;
    expect(items).toHaveLength(2);
    expect(items.find(item => item.id === first.id)).toMatchObject({ state: "completed", result: "Verified" });
    const template = { id: first.id, name: start.name, steps: ["Read"] };
    expect(await call(flows, { action: "saveTemplate", runId: first.id })).toEqual(template);
    expect(await call(flows, { action: "saveTemplate", runId: first.id })).toEqual(template);
    expect(projectFlowsSchema.parse(await call(flows)).templates).toEqual([template]);
    await call(flows, { action: "saveTemplate", runId: second.id }, 409);
    expect(send.mock.calls.map(args => args[1])).toContain(project.conversationId);
    await call(flows, { action: "stop", runId: second.id });
    await hub.agentWorkflows.tick();
    expect(projectFlowsSchema.parse(await call(flows)).items.find(item => item.id === second.id)).toMatchObject({ issue: "stopped" });
    expect(await call(base, { archived: true })).toMatchObject({ archived: true });
    await call(flows, { ...start, requestId: "third" }, 409);
    expect(await call(base, { archived: false })).toMatchObject({ archived: false, pinned: true });
    await call(flows, { ...start, name: "Review", requestId: "third" });
    await hub.agentWorkflows.tick();
    await hub.agentWorkflows.tick();
    await hub.store.db.run("UPDATE meta SET value=json_set(value, '$.due', 0) WHERE key=?", [`project-workflow-report:${project.conversationId}`]);
    await hub.agentWorkflows.tick();
    await hub.agentWorkflows.tick();
    const reports = await hub.store.db.all<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE conversation_id=?", [project.conversationId]);
    const entries = reports.map(row => row.blocks_json).join("\n");
    expect(entries).toContain("工作流更新");
    expect(entries).toContain("Review");
    expect(entries.match(/已完成，用时/g)).toHaveLength(2);
    const nodes = ["plan", "web", "api", "test"].map((title, index) => ({ id: title, title, x: index * 300, y: 90 }));
    const edges = [["plan", "web"], ["plan", "api"], ["web", "test"], ["api", "test"]].map(([fromNodeId, toNodeId], index) => ({ id: `e${index}`, fromNodeId, toNodeId }));
    const graph = { nodes, edges, layoutPreset: "horizontal" };
    const visual = { ...start, requestId: "visual", graph, steps: nodes.map(node => ({ instruction: `Do ${node.title}` })) };
    await call(flows, { ...visual, graph: { nodes, edges: [...edges, { id: "back", fromNodeId: "test", toNodeId: "plan" }] } }, 400);
    await call(flows, { ...visual, graph: { nodes, edges: [...edges, { id: "orphan", fromNodeId: "test", toNodeId: "missing" }] } }, 400);
    await call(flows, { ...visual, steps: [] }, 400);
    const visualRun = projectFlowSchema.parse(await call(flows, visual));
    await call(flows, { ...visual, graph: { ...graph, layoutPreset: "ring" } }, 409);
    expect(visualRun.progress?.map(node => node.state)).toEqual(["waiting", "waiting", "waiting", "waiting"]);
    send.mockClear();
    const wait = vi.mocked(BotMessages.prototype.waitHandoff);
    wait.mockImplementation(async (_owner, _chat, identity) => ({ status: "completed", text: `Result ${identity.requestId.slice(-3)}` }));
    for (let tick = 0; tick < 3; tick++) await hub.agentWorkflows.tick();
    const status = async (id: string) => projectFlowsSchema.parse(await call(flows)).items.find(item => item.id === id)!;
    expect((await status(visualRun.id)).progress?.map(node => node.state)).toEqual(["completed", "queued", "queued", "waiting"]);
    expect(send.mock.calls.map(args => args[2].text)).toEqual([expect.stringContaining("Do plan"), expect.stringContaining("Do web"), expect.stringContaining("Do api")]);
    for (let tick = 0; tick < 3; tick++) await hub.agentWorkflows.tick();
    expect(send.mock.lastCall?.[2].text).toContain("Result 1_0");
    expect(send.mock.lastCall?.[2].text).toContain("Result 2_0");
    expect(await status(visualRun.id)).toMatchObject({ state: "completed", step: 4, result: "Result 3_0" });
    for (const decision of ["IF", "ELSE", "unclear"]) {
      const branches = edges.map((edge, index) => index < 2 ? { ...edge, branch: index ? "ELSE" : "IF" } : edge);
      const conditional = { ...visual, graph: { ...graph, edges: branches }, requestId: `conditional_${decision}` };
      wait.mockImplementation(async (_owner, _chat, identity) => ({ status: "completed", text: identity.requestId.endsWith("_0_0") ? botReplyText([splitReply(decision, "judge")]) : `branch ${identity.requestId.slice(-3)}` }));
      send.mockClear();
      const branchRun = projectFlowSchema.parse(await call(flows, conditional));
      for (let tick = 0; tick < 9; tick++) await hub.agentWorkflows.tick();
      const result = await status(branchRun.id);
      if (decision === "unclear") {
        expect(result).toMatchObject({ state: "paused", issue: "missing_branch_decision" });
        expect(send).toHaveBeenCalledTimes(1);
      } else {
        expect(result).toMatchObject({ state: "completed", step: 4, result: "branch 3_0" });
        expect(send).toHaveBeenCalledTimes(3);
        expect(send.mock.calls[1]?.[2].text).toContain(`${decision}\n\njudge`);
        expect(result.progress?.[decision === "IF" ? 2 : 1]?.state).toBe("skipped");
        expect(send.mock.lastCall?.[2].text).toContain(decision === "IF" ? "branch 1_0" : "branch 2_0");
        expect(send.mock.lastCall?.[2].text).not.toContain("undefined");
      }
    }
    const saved = await call(flows, { action: "saveTemplate", runId: visualRun.id });
    expect(saved).toMatchObject({ graph, steps: visual.steps.map(step => step.instruction) });
    expect(saved).not.toHaveProperty("progress");
    const reviewGraph = { nodes, edges: [edges[0], { id: "check", fromNodeId: "web", toNodeId: "api" }, edges[2], edges[3],
      { id: "review", fromNodeId: "api", toNodeId: "web", relation: "review_loop", maxRounds: 1 }] };
    const reviewStart = { ...visual, graph: reviewGraph, requestId: "reviewed" };
    const reviewed = projectFlowSchema.parse(await call(flows, reviewStart));
    send.mockClear();
    wait.mockImplementation(async (_owner, _chat, identity) => ({ status: "completed", text: identity.requestId.endsWith("_2_0") ? "REVISE\nFix labels"
      : identity.requestId.endsWith("_2_1") ? botReplyText([splitReply("APPROVED", "OK")]) : `Output ${identity.requestId.slice(-3)}` }));
    for (let tick = 0; tick < 12; tick++) await hub.agentWorkflows.tick();
    expect(send.mock.calls.map(args => args[2].requestId.slice(-3))).toEqual(["0_0", "1_0", "2_0", "1_1", "2_1", "3_0"]);
    expect(send.mock.calls[3]?.[2].text).toContain("Fix labels");
    expect(send.mock.lastCall?.[2].text.match(/Output 1_1/g)).toHaveLength(1);
    expect(send.mock.lastCall?.[2].text).toContain("APPROVED\n\nOK");
    expect(send.mock.lastCall?.[2].text).not.toContain("Output 1_0");
    expect((await status(reviewed.id)).progress?.[3].transfers).toContainEqual(expect.objectContaining({ edgeId: edges[2]!.id, text: "Output 1_1" }));
    expect(await status(reviewed.id)).toMatchObject({ state: "completed", result: "Output 3_0" });
    expect((await status(reviewed.id)).progress?.[2]).toMatchObject({ round: 1, reviews: ["REVISE\nFix labels"] });
    const rejected = projectFlowSchema.parse(await call(flows, { ...reviewStart, requestId: "reject" }));
    wait.mockResolvedValue({ status: "completed", text: "REVISE\nInsufficient evidence" });
    for (let tick = 0; tick < 28; tick++) await hub.agentWorkflows.tick();
    expect(await status(rejected.id)).toMatchObject({ state: "paused", issue: "review_limit" });
    expect((await status(rejected.id)).progress?.[2].transfers?.filter(item => item.edgeId === "review")).toHaveLength(5);
    const settings = { engine: "codex", model: "", effort: "" };
    const createWorker = { action: "create", requestId: "reviewer", name: "Reviewer", approval: true, settings };
    await call(`${base}/bots`, { ...createWorker, settings: { ...settings, permission: "invalid" } }, 400);
    await call(`${base}/bots`, { ...createWorker, settings: { ...settings, permission: "claude-auto" } }, 400);
    await call(`${base}/bots`, { ...createWorker, settings: { ...settings, workspace: stateDir } }, 400);
    const creation = vi.spyOn(BotManager.prototype, "create");
    const updated = projectSchema.parse(await call(`${base}/bots`, createWorker));
    expect(creation.mock.lastCall?.[1]).toMatchObject({ ...settings, workspace: folders[0], permission: "normal" });
    expect(await call(`${base}/bots`, createWorker)).toEqual(updated);
    const botId = updated.workers!.find(item => item.name === "Reviewer")!.id;
    const readMode = async (id: string) => JSON.parse(await readFile(path.join(stateDir, "bots", id, "config.json"), "utf8")).approvalMode;
    expect(await readMode(botId)).toBe("normal");
    for (const permission of ["full-auto", "bypass"]) {
      const command = { ...createWorker, name: permission, requestId: permission, settings: { ...settings, permission } };
      const configured = projectSchema.parse(await call(`${base}/bots`, command));
      const worker = configured.workers!.find(item => item.name === permission)!;
      expect(worker.approval).toBe(true);
      expect(await readMode(worker.id)).toBe(permission);
      expect(await call(`${base}/bots`, command)).toEqual(configured);
      await call(`${base}/bots`, { ...command, settings }, 409);
    }
    const approvedGraph = { ...graph, nodes: nodes.map((node, index) => index === 3 ? { ...node, botId } : node) };
    const gated = { ...visual, graph: approvedGraph, requestId: "approval" };
    await call(flows, { ...gated, graph: { ...graph, nodes: nodes.map(node => ({ ...node, botId: "foreign" })) } }, 409);
    const pending = projectFlowSchema.parse(await call(flows, gated));
    wait.mockResolvedValue({ status: "completed", text: "OK" });
    send.mockClear();
    for (let tick = 0; tick < 8; tick++) await hub.agentWorkflows.tick();
    expect(await status(pending.id)).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(await call("/attention")).toContainEqual(expect.objectContaining({
      flowId: pending.id,
      review: expect.objectContaining({ state: "escalate", bot: "审批员" }),
      dispatch: expect.objectContaining({ nodeId: "test", round: 0 }),
    }));
    expect(send).toHaveBeenCalledTimes(4);
    await call(flows, { action: "resume", runId: pending.id }, 409);
    const approve = { action: "decide", runId: pending.id, nodeId: "test", round: 0, approve: true };
    await call(flows, { ...approve, round: 1 }, 409);
    await call(flows, approve);
    expect(await call("/attention")).not.toContainEqual(expect.objectContaining({ flowId: pending.id }));
    await call(flows, approve, 409);
    await hub.agentWorkflows.tick(); await hub.agentWorkflows.tick();
    expect(send.mock.lastCall?.[2].targetBotId).toBe(botId);
    expect(await status(pending.id)).toMatchObject({ state: "completed" });
    const denied = projectFlowSchema.parse(await call(flows, { ...gated, requestId: "deny" }));
    for (let tick = 0; tick < 8; tick++) await hub.agentWorkflows.tick();
    expect(await call(flows, { ...approve, runId: denied.id, approve: false })).toMatchObject({ state: "failed", issue: "approval_rejected" });
    await hub.agentWorkflows.tick();
    expect(send).toHaveBeenCalledTimes(9);
    expect(await call(`${base}/bots`, { action: "approval", botId, approval: false })).toMatchObject({ workers: expect.arrayContaining([expect.objectContaining({ id: botId, approval: false })]) });
    const initial = await status(visualRun.id);
    const readResult = (dir: string) => readFile(path.join(dir, "最终结果.md"), "utf8");
    const originalResult = await readResult(initial.artifacts!.dir!);
    const rerun = { ...visual, requestId: "revision1",
      steps: visual.steps.map((step, index) => index === 1 ? { instruction: "Do web: expand the risks" } : step),
      from: { runId: initial.id, revision: initial.revision, mode: "node", nodeId: "web", reuse: ["plan", "api"] } };
    await call(flows, { ...rerun, from: { ...rerun.from, revision: initial.revision! - 1 } }, 409);
    await call(flows, { ...rerun, from: { ...rerun.from, reuse: ["plan", "api", "test"] } }, 409);
    send.mockClear();
    const replacement = projectFlowSchema.parse(await call(flows, rerun));
    expect(replacement).toMatchObject({ parentId: initial.id, generation: 2 });
    expect((await status(initial.id)).supersededBy).toBe(replacement.id);
    expect(replacement.progress?.map(item => item.reused ?? false)).toEqual([true, false, true, false]);
    expect(await call(flows, rerun)).toMatchObject({ id: replacement.id });
    await call(flows, { ...rerun, requestId: "staleRevision" }, 409);
    await call(flows, { action: "resume", runId: initial.id }, 409);
    for (let tick = 0; tick < 6; tick++) await hub.agentWorkflows.tick();
    const child = await status(replacement.id);
    expect(child).toMatchObject({ state: "completed", step: 4, parentId: initial.id });
    expect(child.progress?.map(node => node.round)).toEqual([0, 1, 0, 1]);
    expect(send.mock.calls.map(args => args[2].text)).toEqual([expect.stringContaining("Do web: expand the risks"), expect.stringContaining("Do test")]);
    expect(send.mock.calls[0]![2].text).toContain(initial.progress![0]!.result);
    expect(send.mock.calls[1]![2].text).toContain(initial.progress![2]!.result);
    const revisedDir = child.artifacts!.dir!;
    expect(revisedDir).not.toBe(initial.artifacts!.dir);
    expect(await readResult(initial.artifacts!.dir!)).toBe(originalResult);
    expect(await readResult(revisedDir)).not.toBe(originalResult);
    expect(JSON.parse(await readFile(path.join(revisedDir, "运行记录.json"), "utf8"))).toMatchObject({ id: child.id, parentId: initial.id });
    await hub.store.db.run("UPDATE meta SET value=json_set(value, '$.due', 0) WHERE key=?", [`project-workflow-report:${project.conversationId}`]);
    await hub.agentWorkflows.tick();
    const revisionReport = await hub.store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE conversation_id=? AND blocks_json LIKE ?", [project.conversationId, `%${child.id}%`]);
    expect(revisionReport?.blocks_json).toContain("仅重做「web」、「test」");
    expect(revisionReport?.blocks_json).toContain("复用「plan」、「api」");
    const other = projectSchema.parse(await call("", { ...input, requestId: "second_project", name: "Other" }, 201));
    const targetHostId = messageHostId(hub.auth.publicKey);
    const legacy = { sourceBotId: other.botId, name: "Wrong project", steps: [project.botId, botId].map(targetBotId => ({ targetHostId, targetBotId, instruction: "Review" })) };
    const legacyCall = (command: unknown) => fetch(`${hub.url}/api/conversations/${other.conversationId}/agent-handoff/workflow`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(command),
    });
    expect((await legacyCall({ action: "save", config: legacy })).status).toBe(409);
    const ownerProjects = (await hub.projects.list("owner", async () => {})).items;
    expect(projectDraftCatalog(ownerProjects, other.botId, other.conversationId)).toEqual({ scope: "project", bots: [] });
    const scopedBots = projectDraftCatalog(ownerProjects, project.botId, project.conversationId)!.bots.map(worker => worker.botId);
    expect(scopedBots).toContain(botId);
    expect(scopedBots).not.toContain(other.botId);
    expect(scopedBots).not.toContain(project.botId);
    await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`agent-workflow:conversation:${other.conversationId}`, JSON.stringify({ config: legacy })]);
    expect((await legacyCall({ action: "start", requestId: "before_upgrade", text: "Review" })).status).toBe(409);
    for (const targetBotId of [project.botId, other.botId, botId]) {
      await call(`/${other.id}/workflows`, { ...start, requestId: `foreign_${targetBotId}`, steps: [{ targetHostId, targetBotId, instruction: "Review" }] }, 409);
    }
    expect(await call(`/${other.id}/bots`)).toEqual([]);
    expect(await call(`/${other.id}/bots`, { action: "reuse", botId, approval: false }, 403)).toEqual({ error: "project_bot_not_borrowable" });
    const general = await hub["botManager"]!.create("owner", { requestId: "general_bot", name: "Shared", engine: "codex", model: "", effort: "", permission: "normal", workspace: "" }, async () => {});
    expect(await call(`${base}/bots`)).toEqual([{ id: general.id, name: "Shared" }]);
    await call(`${base}/bots`, { action: "reuse", botId: general.id, approval: false });
    expect(await call(`${base}/bots`)).toEqual([]);
    expect(await call(`/${other.id}/bots`)).toEqual([{ id: general.id, name: "Shared" }]);
    const explicit = { ...start, requestId: "explicit_step", graph: { nodes: [nodes[0]], edges: [] },
      steps: [{ instruction: "Read", targetHostId, targetBotId: botId }] };
    const explicitRun = projectFlowSchema.parse(await call(flows, explicit));
    expect.soft(explicitRun.graph?.nodes[0]?.botId).toBe(botId);
    await call(flows, { action: "pause", runId: explicitRun.id });
    await hub.agentWorkflows.tick();
    const snapshot = await status(explicitRun.id);
    expect.soft(await call(flows, { action: "saveTemplate", runId: snapshot.id })).toMatchObject({ graph: { nodes: [{ botId }] } });
    const revised = projectFlowSchema.parse(await call(flows, { ...explicit, requestId: "replace_pause", from: {
      runId: snapshot.id, mode: "restart", revision: snapshot.revision, reuse: [] } }));
    await hub.agentWorkflows.tick(); await hub.agentWorkflows.tick();
    expect((await status(revised.id)).state).toBe("completed");
    const branchStart = { ...visual, requestId: "parallel_approval", steps: visual.steps.slice(0, 2), graph: {
      nodes: [{ ...nodes[0], gate: true }, nodes[1]], edges: [] } };
    const parallelGate = projectFlowSchema.parse(await call(flows, branchStart));
    await hub.agentWorkflows.tick();
    expect((await status(parallelGate.id)).progress?.map(item => item.state)).toEqual(["approval", "queued"]);
    const decision = { action: "decide", runId: parallelGate.id, nodeId: "plan", round: 0, approve: true };
    await call(flows, decision);
    await call(flows, decision, 409);
    for (let tick = 0; tick < 4; tick++) await hub.agentWorkflows.tick();
    expect((await status(parallelGate.id)).state).toBe("completed");
    const blocked = projectFlowSchema.parse(await call(flows, { ...branchStart, requestId: "parallel_deny" }));
    await hub.agentWorkflows.tick();
    await call(flows, { ...decision, runId: blocked.id, approve: false });
    await hub.agentWorkflows.tick();
    expect(await status(blocked.id)).toMatchObject({ state: "failed", issue: "approval_rejected", progress: [{ state: "failed" }, { state: "completed" }] });
    send.mockRestore();
    wait.mockRejectedValue(new Error("temporarily disconnected"));
    const background = projectFlowSchema.parse(await call(flows, { ...explicit, requestId: "background" }));
    await hub.agentWorkflows.tick(); await hub.agentWorkflows.tick();
    const detached = await status(background.id);
    expect(detached).toMatchObject({ state: "paused", issue: "connection_or_permission" });
    const conversationId = detached.progress![0]!.conversationId!;
    const delivery = await hub.store.db.get<{ id: string }>("SELECT m.id FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.conversation_id=? AND d.bot_id=?", [conversationId, botId]);
    const replyTo = delivery!.id;
    const running = await hub.store.publishBotMessage(botId, { conversationId, replyTo, status: "complete", blocks: [{ type: "card", elements: [], extra: {
      scopedRun: { version: 1, id: "run_detached", revision: 1, phase: "working", startedAt: 1, updatedAt: 2, count: 1, completed: 0, failed: 0, truncated: false },
    } }] });
    await hub.store.acknowledgeDelivery(botId, replyTo);
    const retry = { ...explicit, requestId: "restart_background", from: { runId: detached.id, mode: "restart", revision: detached.revision, reuse: [] } };
    await call(flows, retry, 409);
    await hub.store.publishBotMessage(botId, { id: running.id, conversationId, replyTo, status: "complete", blocks: [{ type: "text", text: "Done" }] });
    const backgroundRetry = projectFlowSchema.parse(await call(flows, retry));
    await call(flows, { action: "stop", runId: backgroundRetry.id });
    for (const item of projectFlowsSchema.parse(await call(flows)).items) {
      if (item.state === "paused" && !item.supersededBy) await call(flows, { action: "stop", runId: item.id });
    }
    expect(await call(base, { archived: true })).toMatchObject({ archived: true });
  } finally {
    await hub.close();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
