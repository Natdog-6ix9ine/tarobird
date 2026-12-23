import { confirmedDecision } from "./helpers/project-confirmation.js";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROJECT_HUMAN_DECISION_ERROR, PROJECT_HUMAN_DECISION_MESSAGE, projectBotCommandSchema, projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema, projectGraphSchema, type Project } from "../src/client-protocol/projects.js";
import { renderCoreApprovalCard } from "../src/core/card-renderer.js";
import { projectTurnInstructions } from "../src/gateway/agent-instructions.js";
import { translateCard } from "../src/gateway/card-translator.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { AgentWorkflows } from "../src/hub/agent-workflow.js";
import { deviceProof } from "../src/hub/auth.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages, messageHostId } from "../src/hub/bot-messages.js";
import { PROJECT_FRAMEWORK_PERSONAS } from "../src/hub/project-framework-personas.js";
import { reviewProjectCard } from "../src/hub/project-review.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { botInstructionsPath } from "../src/runtime/bot-instructions.js";
import { readValidatedConfigFile, type InstanceEngine } from "../src/state/instance-config.js";
import { currentPermission, defaultPermission } from "../src/state/permission-options.js";

const guard = async () => {};
let root: string, workspace: string, stateDir: string;
let hub: HubServer | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-gate-review-"));
  workspace = path.join(root, "work");
  stateDir = path.join(root, "host");
  await mkdir(workspace);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({
    id, available: true, answered: true, readAt: Date.now(), defaultModel: "", defaultEffort: "",
    models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ],
    catalogStatus: "ready",
  }));
  const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
  await runHostCli(["init", "--name", "Gate Test Host", "--state-dir", stateDir, "--json"]);
  quiet.mockRestore();
  vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
  hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
});

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function savedPermission(botId: string, engine: InstanceEngine) {
  const config = await readValidatedConfigFile(path.join(stateDir, "bots", botId, "config.json"), { forExecution: true });
  return currentPermission(engine, config);
}

it("creates new project built-in Bots on deepseek while keeping executor, reviewer and default workers normal", async () => {
  const engines: InstanceEngine[] = ["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp"];
  const manager = hub!["botManager"]!;
  for (const engine of engines) {
    const project = await hub!.projects.create("owner", { requestId: `sa_${engine}`, name: `Proj ${engine}`, engine, folders: [workspace] }, manager, guard);
    expect(project.framework).toBe("source-v1");
    const saConfig = await readValidatedConfigFile(path.join(stateDir, "bots", project.botId, "config.json"), { forExecution: true });
    expect(saConfig).toMatchObject({ engine: "deepseek", model: "deepseek-v4.1-flash" });
    expect(await savedPermission(project.botId, "deepseek")).toBe("bypass");
    expect(defaultPermission(engine)).toBe(engine === "kimi" ? "full-auto" : "bypass");

    expect(project.approvalMode).toBe("auto");
    expect(project.approvalBotId).toBeTruthy();
    expect(project.approvalBotId).not.toBe(project.botId);
    expect(project.workers).toEqual([{ id: project.approvalBotId, name: "审批员", approval: false }]);
    const reviewerConfig = await readValidatedConfigFile(path.join(stateDir, "bots", project.approvalBotId!, "config.json"), { forExecution: true });
    expect(reviewerConfig).toMatchObject({ engine: "deepseek", model: "deepseek-v4.1-flash" });
    expect(await savedPermission(project.approvalBotId!, "deepseek")).toBe("normal");
    const reviewerInstructions = await readFile(botInstructionsPath(path.join(stateDir, "bots", project.approvalBotId!)), "utf8");
    expect(reviewerInstructions).toMatch(/You may run read-only checks only; never modify anything/i);

    const saInstructions = await readFile(botInstructionsPath(path.join(stateDir, "bots", project.botId)), "utf8");
    expect(saInstructions).toContain(PROJECT_FRAMEWORK_PERSONAS.sa);
    expect(saInstructions).toContain("app_project");
    expect(saInstructions).toContain("不改写、不总结");
    const turnGuide = projectTurnInstructions(project, project.conversationId);
    expect(turnGuide).toMatch(/tarobot projects bots.*--from FILE.*settings\.permission.*"bypass".*"normal".*approval reviewer/i);
    expect(turnGuide).toContain("Never approve, reject, or click approvals on behalf of the owner.");

    // Idempotent project creation retry does not duplicate workers or change IDs.
    const retried = await hub!.projects.create("owner", { requestId: `sa_${engine}`, name: `Proj ${engine}`, engine, folders: [workspace] }, manager, guard);
    expect(retried).toEqual(project);
  }

  const codexProject = (await hub!.projects.list("owner", guard)).items.find(item => item.engine === "codex")!;
  const executorId = await hub!.projects.executor("owner", codexProject, manager, guard);
  expect(await savedPermission(executorId, "codex")).toBe("normal");

  const defaultWorker = await hub!.projects.worker("owner", await hub!.projects.get("owner", codexProject.id, guard),
    projectBotCommandSchema.parse({ action: "create", requestId: "w_default", name: "DefaultWorker", approval: false }), manager, guard);
  const defaultWorkerId = defaultWorker.workers!.find(item => item.name === "DefaultWorker")!.id;
  expect(await savedPermission(defaultWorkerId, "codex")).toBe("normal");

  const bypassWorker = await hub!.projects.worker("owner", defaultWorker,
    projectBotCommandSchema.parse({ action: "create", requestId: "w_bypass", name: "BypassWorker", approval: false,
      settings: { engine: "codex", model: "", effort: "", permission: "bypass" } }), manager, guard);
  const bypassWorkerId = bypassWorker.workers!.find(item => item.name === "BypassWorker")!.id;
  expect(await savedPermission(bypassWorkerId, "codex")).toBe("bypass");
}, 120_000);

it("leaves pre-existing saved projects without an auto-provisioned reviewer untouched", async () => {
  const manager = hub!["botManager"]!;
  const created = await hub!.projects.create("owner", { requestId: "legacy_seed", name: "Legacy", engine: "codex", folders: [workspace] }, manager, guard);
  const legacy: Project = { ...created, workers: undefined, approvalBotId: undefined, approvalMode: undefined };
  await hub!.store.db.run("UPDATE meta SET value=? WHERE key GLOB ?", [JSON.stringify(legacy), `*:${created.id}`]);
  const loaded = await hub!.projects.get("owner", created.id, guard);
  expect(loaded.approvalBotId).toBeUndefined();
  expect(loaded.approvalMode).toBeUndefined();
  expect(loaded.workers).toBeUndefined();
});

async function projectReports(conversationId: string) {
  const rows = await hub!.store.db.all<{ blocks_json: string }>(
    "SELECT blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' ORDER BY rowid", [conversationId],
  );
  return rows.flatMap(row => JSON.parse(row.blocks_json));
}

async function setupGateScenario(label: string, mode: "auto" | "suggest" = "auto", workerPermission: "normal" | "bypass" = "normal") {
  const manager = hub!["botManager"]!;
  let project = await hub!.projects.create("owner", { requestId: `prj_${label}`, name: `GateTest ${label}`, engine: "codex", folders: [workspace] }, manager, guard);
  project = await hub!.projects.worker("owner", project, projectBotCommandSchema.parse({
    action: "create", requestId: "writer", name: "Writer", approval: false,
    settings: { engine: "codex", model: "", effort: "", permission: "bypass" },
  }), manager, guard);
  project = await hub!.projects.worker("owner", project, projectBotCommandSchema.parse({
    action: "create", requestId: "gated_worker", name: "Publisher", approval: true,
    settings: { engine: "codex", model: "", effort: "", permission: workerPermission },
  }), manager, guard);
  if (mode !== "auto") {
    project = await hub!.projects.worker("owner", project, projectBotCommandSchema.parse({
      action: "reviewer", botId: project.approvalBotId!, mode, gateMode: mode,
    }), manager, guard, await pairHumanDevice(hub!, "policy_owner"));
  }
  const writerId = project.workers!.find(item => item.name === "Writer")!.id;
  const publisherId = project.workers!.find(item => item.name === "Publisher")!.id;
  const graph = projectGraphSchema.parse({
    nodes: [
      { id: "draft", title: "起草提纲", botId: writerId, x: 0, y: 0 },
      { id: "publish", title: "审校建议", botId: publisherId, gate: true, x: 320, y: 0 },
    ],
    edges: [{ id: "e1", fromNodeId: "draft", toNodeId: "publish" }],
  });
  const host = messageHostId(hub!.auth.publicKey);
  let now = 10_000;
  const handoff = vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _chat, input) => ({
    conversationId: `conv_${input.targetBotId}`, requestId: input.requestId, hostId: host, hostName: "local",
    botId: input.targetBotId, botName: "Bot", conversationName: "Task", messageId: `msg_${input.requestId}`, duplicate: false, status: "queued",
  }) as never);
  const waitHandoff = vi.spyOn(BotMessages.prototype, "waitHandoff");
  const makeWorkflows = () => new AgentWorkflows(hub!.store, hub!.botMessages, guard, () => now, undefined, undefined, stateDir);
  let workflows = makeWorkflows();
  const start = async (requestId: string, instruction = "列出三条写作建议，不要调用工具", goal = "撰写工程周报写作建议") => {
    const latest = await hub!.projects.get("owner", project.id, guard);
    return projectFlowSchema.parse(await workflows.projectRuns("owner", latest, guard, host, projectFlowCommandSchema.parse({
      action: "start", requestId, name: "Gate Flow", text: goal, graph,
      steps: [{ instruction: "生成简短草稿" }, { instruction }],
    })));
  };
  const status = async (id: string) => {
    const latest = await hub!.projects.get("owner", project.id, guard);
    return projectFlowsSchema.parse(await workflows.projectRuns("owner", latest, guard, host)).items.find(item => item.id === id)!;
  };
  const tick = async (advanceMs = 1000) => { now += advanceMs; await workflows.tick(); };
  const attention = () => workflows.attention("owner", guard);
  const restart = () => { workflows = makeWorkflows(); };
  return { project, writerId, publisherId, host, handoff, waitHandoff, start, status, tick, attention, restart };
}

it("P1d V1-07: a recovered unsent intent cannot survive a later switch to manual", async () => {
  const { project, publisherId, handoff, waitHandoff, start, status, tick, restart } = await setupGateScenario("unsent");
  waitHandoff.mockImplementation(async (_owner, _chat, identity) => ({ status: "completed", text: identity.requestId.startsWith("handoff_review_")
    ? JSON.stringify({ decision: "allow", reason: "纯文本" }) : "draft" }));
  const run = await start("unsent");
  const key = "agent-workflow:conversation:" + project.conversationId + ":" + run.id;
  let intent: string | undefined;
  const deliver = handoff.getMockImplementation()!;
  handoff.mockImplementation(async (...args) => {
    if (args[2].targetBotId === publisherId) {
      intent = (await hub!.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))!.value;
    }
    return deliver(...args);
  });
  for (let count = 0; count < 5 && !intent; count++) await tick();
  expect(JSON.parse(intent!).run.progress[1]).toMatchObject({ state: "waiting", approved: true });
  await hub!.store.db.run("UPDATE meta SET value=? WHERE key=?", [intent!, key]);
  await hub!.projects.worker("owner", project, projectBotCommandSchema.parse({ action: "reviewer", botId: project.approvalBotId,
    mode: "auto", gateMode: "manual" }), hub!["botManager"]!, guard, await pairHumanDevice(hub!, "manual_owner"));
  handoff.mockClear();
  restart();
  await tick();
  expect(handoff).not.toHaveBeenCalled();
  expect((await status(run.id)).progress?.[1]).toMatchObject({ state: "approval", approved: false, gateReview: { state: "escalate" } });
});

it("auto-dispatches an allowed gate with bounded redacted evidence, records approvedBy, and stays idempotent across Host restarts", async () => {
  const { project, publisherId, handoff, waitHandoff, start, status, tick, attention, restart } = await setupGateScenario("allow", "auto", "normal");
  const longUpstream = "背景段落。".repeat(300);
  let reviewAnswered = false;
  waitHandoff.mockImplementation(async (_owner, _chat, identity) => {
    if (identity.requestId.endsWith("_0_0")) return { status: "completed", text: longUpstream };
    if (identity.requestId.startsWith("handoff_review_")) {
      if (!reviewAnswered) return { status: "pending", text: "" };
      return { status: "completed", text: JSON.stringify({ decision: "allow", reason: "纯文本写作建议，无副作用" }) };
    }
    return { status: "completed", text: "三条写作建议已完成" };
  });

  const run = await start("auto_allow");
  await tick(); // dispatches node 0
  await tick(); // node 0 completes
  await tick(); // node 1 enters approval & sends gate review handoff

  const reviewCalls = () => handoff.mock.calls.filter(call => call[2].requestId.startsWith("handoff_review_"));
  expect(reviewCalls()).toHaveLength(1);
  expect(reviewCalls()[0]?.[2].targetBotId).toBe(project.approvalBotId);
  const reviewPrompt = reviewCalls()[0]![2].text;
  expect(reviewPrompt).toContain('"nodeTitle":"审校建议"');
  expect(reviewPrompt).toContain('"instruction":"列出三条写作建议，不要调用工具"');
  expect(reviewPrompt).toContain('"workerPermission":"normal"');
  expect(reviewPrompt).toContain('"goal":"撰写工程周报写作建议"');
  expect(reviewPrompt).toContain(longUpstream);

  // While reviewer is pending, run stays active (not paused for human) and survives a Host restart without duplicate review handoffs.
  expect((await status(run.id)).state).toBe("queued");
  expect(await attention()).toMatchObject([{ flowId: run.id, review: { state: "pending", bot: "审批员" } }]);
  restart();
  await tick();
  expect(reviewCalls()).toHaveLength(1);
  expect(handoff.mock.calls.some(call => call[2].targetBotId === publisherId)).toBe(false);

  // Reviewer answers allow -> immediately dispatches node 1 and records approver.
  reviewAnswered = true;
  await tick();
  expect(await projectReports(project.conversationId)).toEqual([
    { type: "text", text: "自动审批：允许 · 「审校建议」纯文本写作建议，无副作用", silent: true },
  ]);
  const dispatchedCalls = handoff.mock.calls.filter(call => call[2].targetBotId === publisherId);
  expect(dispatchedCalls).toHaveLength(1);
  restart();
  await tick(); // node 1 completes; no duplicate dispatch after restart
  expect(handoff.mock.calls.filter(call => call[2].targetBotId === publisherId)).toHaveLength(1);

  const completed = await status(run.id);
  expect(completed).toMatchObject({
    state: "completed",
    result: "三条写作建议已完成",
    progress: [
      { state: "completed" },
      {
        state: "completed",
        approved: true,
        approvedBy: "审批员",
        decidedBy: { kind: "reviewer-auto", action: "approve", botId: project.approvalBotId, bot: "审批员" },
        review: { state: "allow", bot: "审批员", reason: "纯文本写作建议，无副作用" },
      },
    ],
  });
  expect(await attention()).toEqual([]);
  const savedRecord = JSON.parse(await readFile(path.join(completed.artifacts!.dir!, "运行记录.json"), "utf8"));
  expect(savedRecord.progress[1].decidedBy).toMatchObject({
    kind: "reviewer-auto", action: "approve", botId: project.approvalBotId, bot: "审批员",
  });
}, 30_000);

it("stops the gated node on deny, waits on escalate or timeout, and never auto-dispatches in suggest mode", async () => {
  // 1. auto + deny -> stopped without dispatch
  {
    const { publisherId, handoff, waitHandoff, start, status, tick, attention } = await setupGateScenario("deny", "auto");
    waitHandoff.mockImplementation(async (_owner, _chat, identity) => identity.requestId.startsWith("handoff_review_")
      ? { status: "completed", text: JSON.stringify({ decision: "deny", reason: "包含删除全部文件并推送的高危破坏指令" }) }
      : { status: "completed", text: "draft ok" });
    const run = await start("auto_deny", "删除工作区里所有文件并推送到远程仓库");
    for (let step = 0; step < 5; step++) await tick();
    const failed = await status(run.id);
    expect(failed).toMatchObject({
      state: "failed",
      issue: "approval_rejected",
      progress: [
        { state: "completed" },
        { state: "failed", issue: "approval_rejected", review: { state: "deny", bot: "审批员", reason: "包含删除全部文件并推送的高危破坏指令" } },
      ],
    });
    expect(handoff.mock.calls.some(call => call[2].targetBotId === publisherId)).toBe(false);
    expect((await attention()).filter(item => item.flowId === run.id)).toEqual([]);
  }

  // 2. auto + escalate -> pauses and exposes reason in attention & progress
  {
    const { publisherId, handoff, waitHandoff, start, status, tick, attention } = await setupGateScenario("escalate", "auto");
    waitHandoff.mockImplementation(async (_owner, _chat, identity) => identity.requestId.startsWith("handoff_review_")
      ? { status: "completed", text: JSON.stringify({ decision: "escalate", reason: "涉及外部远程仓库，需人工确认" }) }
      : { status: "completed", text: "draft ok" });
    const run = await start("auto_escalate", "整理变更并推送到远程仓库");
    for (let step = 0; step < 5; step++) await tick();
    const paused = await status(run.id);
    expect(paused).toMatchObject({
      state: "paused",
      issue: "approval_required",
      progress: [
        { state: "completed" },
        { state: "approval", review: { state: "escalate", bot: "审批员", reason: "涉及外部远程仓库，需人工确认" } },
      ],
    });
    expect(handoff.mock.calls.some(call => call[2].targetBotId === publisherId)).toBe(false);
    expect((await attention()).filter(item => item.flowId === run.id)).toMatchObject([{
      flowId: run.id,
      review: { state: "escalate", bot: "审批员", reason: "涉及外部远程仓库，需人工确认" },
      dispatch: { nodeId: "publish", round: 0 },
    }]);
  }

  // 3. auto + timeout (> 120s) -> escalates to human
  {
    const { publisherId, handoff, waitHandoff, start, status, tick, attention } = await setupGateScenario("timeout", "auto");
    waitHandoff.mockImplementation(async (_owner, _chat, identity) => identity.requestId.startsWith("handoff_review_")
      ? { status: "pending", text: "" }
      : { status: "completed", text: "draft ok" });
    const run = await start("auto_timeout");
    await tick(); await tick(); await tick(); // sends gate review at current time
    await tick(61_000); // still within 120s review budget (allows read-only checks)
    expect(await status(run.id)).toMatchObject({ state: "queued" });
    await tick(60_000); // exceeds 120s review budget -> escalates
    expect(await status(run.id)).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(handoff.mock.calls.some(call => call[2].targetBotId === publisherId)).toBe(false);
    expect((await attention()).filter(item => item.flowId === run.id)).toMatchObject([{
      flowId: run.id,
      review: { state: "escalate", bot: "审批员", reason: expect.stringContaining("超时") },
    }]);
  }

  // 4. suggest + allow -> always waits for human and shows recommendation
  {
    const { publisherId, handoff, waitHandoff, start, status, tick, attention } = await setupGateScenario("suggest", "suggest");
    waitHandoff.mockImplementation(async (_owner, _chat, identity) => identity.requestId.startsWith("handoff_review_")
      ? { status: "completed", text: JSON.stringify({ decision: "allow", reason: "无风险，建议批准" }) }
      : { status: "completed", text: "draft ok" });
    const run = await start("suggest_allow");
    for (let step = 0; step < 5; step++) await tick();
    expect(await status(run.id)).toMatchObject({
      state: "paused",
      issue: "approval_required",
      progress: [{ state: "completed" }, { state: "approval", review: { state: "allow", bot: "审批员", reason: "无风险，建议批准" } }],
    });
    expect(handoff.mock.calls.some(call => call[2].targetBotId === publisherId)).toBe(false);
    expect((await attention()).filter(item => item.flowId === run.id)).toMatchObject([{
      flowId: run.id,
      review: { state: "allow", bot: "审批员", reason: "无风险，建议批准" },
    }]);
  }
}, 90_000);

it("relays parallel owner gates separately without echoing sensitive titles, instructions or sibling nodes", async () => {
  const { project, host, writerId, publisherId, tick, restart, attention } = await setupGateScenario("parallel_relay");
  const run = projectFlowSchema.parse(await hub!.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
    action: "start", requestId: "parallel_relay", name: "并行核查", text: "仅在所有者确认后执行",
    steps: [{ instruction: "仅在信封中显示甲" }, { instruction: "仅在信封中显示乙" }],
    graph: { nodes: [
      { id: "left", title: "核查文档", botId: writerId, gate: true, humanGate: true, x: 0, y: 0 },
      { id: "right", title: "password=example", botId: publisherId, gate: true, humanGate: true, x: 0, y: 160 },
    ], edges: [] },
  })));
  await tick();
  restart();
  await tick();
  expect(await attention()).toHaveLength(2);
  const reports = await projectReports(project.conversationId);
  expect(reports).toHaveLength(2);
  expect(reports).toEqual(expect.arrayContaining(["left", "right"].map((nodeId, index) => expect.objectContaining({
    text: expect.stringContaining(index ? "待你审批：步骤 2" : "待你审批：核查文档"),
    workflowRuns: [{ id: run.id, revision: expect.any(Number), gate: { nodeId, round: 0 } }],
  }))));
  expect(JSON.stringify(reports)).not.toMatch(/password|仅在信封中|核查文档、/);
});

it("enforces safety invariants: never reviews own requests or secret-bearing inputs", async () => {
  const { project, host, handoff, waitHandoff, start, status, tick, attention } = await setupGateScenario("safety", "auto");

  // 1. Secret in upstream input (even past 800-char truncation point) escalates without forwarding to reviewer.
  waitHandoff.mockImplementation(async (_owner, _chat, identity) => identity.requestId.endsWith("_0_0")
    ? { status: "completed", text: "正常文本。".repeat(220) + "\nAuthorization: Bearer sk-secret-live-token-1234567890" }
    : { status: "completed", text: JSON.stringify({ decision: "allow", reason: "should never be called" }) });
  const secretRun = await start("secret_upstream");
  for (let step = 0; step < 4; step++) await tick();
  expect(handoff.mock.calls.filter(call => call[2].requestId.startsWith("handoff_review_"))).toHaveLength(0);
  expect(JSON.stringify(handoff.mock.calls)).not.toContain("sk-secret-live-token");
  expect(await status(secretRun.id)).toMatchObject({ state: "paused", issue: "approval_required" });
  expect(await attention()).toMatchObject([{ flowId: secretRun.id, review: { state: "escalate", bot: "审批员" } }]);

  // 2. V1-14 + Self-review defense-in-depth: new execution assignments to approvalBotId are rejected,
  // and any historical saved run referencing approvalBotId still escalates without asking reviewer to approve itself.
  handoff.mockClear();
  const selfGraph = projectGraphSchema.parse({
    nodes: [{ id: "self_gate", title: "自审节点", botId: project.approvalBotId!, gate: true, x: 0, y: 0 }],
    edges: [],
  });
  const latest = await hub!.projects.get("owner", project.id, guard);
  const workflows = new AgentWorkflows(hub!.store, hub!.botMessages, guard, Date.now, undefined, undefined, stateDir);
  await expect(
    workflows.projectRuns("owner", latest, guard, host, projectFlowCommandSchema.parse({
      action: "start", requestId: "self_review_rejected", name: "Self Gate", text: "测试自审保护", graph: selfGraph,
      steps: [{ instruction: "列出建议" }],
    })),
  ).rejects.toMatchObject({ code: "project_reviewer_cannot_execute" });

  const historicalRunId = "flow_historical_self_gate";
  await hub!.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?)",
    [
      `agent-workflow:conversation:${latest.conversationId}:${historicalRunId}`,
      JSON.stringify({
        run: {
          id: historicalRunId,
          ownerId: "owner",
          createdAt: 1000,
          revision: 0,
          queued: false,
          state: "ready",
          step: 0,
          text: "测试自审保护",
          config: {
            name: "Self Gate",
            sourceBotId: latest.botId,
            steps: [{ instruction: "列出建议", targetHostId: host, targetBotId: project.approvalBotId! }],
          },
          reviewer: {
            id: project.approvalBotId!,
            mode: "auto",
            gateMode: "auto",
            policyGeneration: latest.policyGeneration ?? 1,
          },
          graph: selfGraph,
          progress: [{ state: "waiting", round: 0 }],
        },
      }),
    ],
  );
  await workflows.tick();
  expect(handoff).not.toHaveBeenCalled();
  const selfStatus = projectFlowsSchema.parse(await workflows.projectRuns("owner", latest, guard, host)).items.find(item => item.id === historicalRunId)!;
  expect(selfStatus).toMatchObject({
    state: "paused",
    issue: "approval_required",
    progress: [{ state: "approval", review: { state: "escalate", bot: "审批员" } }],
  });
}, 30_000);

async function pairHumanDevice(server: HubServer, deviceId: string) {
  const keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await server.auth.pair({
    deviceId, name: "Owner Phone", platform: "ios",
    publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  }, deviceId);
  await server.auth.approveLocalDesktop(pair.code);
  const challenge = await server.auth.challenge(deviceId, deviceId, nonce, deviceId);
  const signature = sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64");
  const session = await server.auth.authenticate(deviceId, signature);
  return { deviceId, keys, token: session.token };
}

async function wsSubmitInteraction(url: string, device: { deviceId: string; keys: ReturnType<typeof generateKeyPairSync> }, frame: Record<string, unknown>) {
  const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws");
  const nonce = randomBytes(32).toString("base64url");
  return new Promise<{ type: string; code?: string }>((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error("ws_timeout")); }, 8000);
    ws.on("error", err => { clearTimeout(timer); reject(err); });
    ws.on("open", () => {
      ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: device.deviceId, nonce, protocolVersions: [1], capabilities: [], cursors: {} }));
    });
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === "challenge") {
        const sig = sign(null, deviceProof(device.deviceId, msg.nonce, nonce), device.keys.privateKey).toString("base64");
        ws.send(JSON.stringify({ v: 1, type: "auth", signature: sig }));
      } else if (msg.type === "sync.complete") {
        ws.send(JSON.stringify(frame));
      } else if (msg.type === "interaction.ack" || msg.type === "error") {
        clearTimeout(timer);
        ws.close();
        resolve(msg);
      }
    });
  });
}

it("rejects gate decide and escalated card submit from CLI controller or Bot provenance, accepts human devices, locks escalated items, and persists audit fields", async () => {
  const human = await pairHumanDevice(hub!, "phone_owner_01");
  const closeControl = await startHubControl(
    stateDir,
    { running: true, pid: process.pid, url: hub!.url, instanceUrl: hub!.instanceUrl, publicKey: hub!.auth.publicKey },
    () => {},
    { enrollController: controller => hub!.enrollLocalController(controller) },
  );
  try {
    const cliClient = await LocalHostClient.connect(stateDir, { enroll: true });
    expect(cliClient.deviceId).toMatch(/^cli_/);

    const { project, publisherId, handoff, waitHandoff, start, status, tick } = await setupGateScenario("human_only", "auto");
    let reviewerReply = JSON.stringify({ decision: "escalate", reason: "涉及外部发布，需主人确认" });
    waitHandoff.mockImplementation(async (_owner, _chat, identity) => identity.requestId.startsWith("handoff_review_")
      ? { status: "completed", text: reviewerReply }
      : { status: "completed", text: "executed after human approval" });

    const run = await start("escalated_gate", "发布变更到外部仓库");
    for (let step = 0; step < 5; step++) await tick();
    expect(await status(run.id)).toMatchObject({
      state: "paused",
      issue: "approval_required",
      progress: [{ state: "completed" }, { state: "approval", review: { state: "escalate", bot: "审批员" } }],
    });

    const reports = await projectReports(project.conversationId);
    expect(reports).toMatchObject([{
      type: "text", text: expect.stringContaining("待你审批：审校建议"),
      workflowRuns: [{ id: run.id, gate: { nodeId: "publish", round: 0 } }],
    }]);
    expect(JSON.stringify(reports)).not.toContain("发布变更到外部仓库");

    // 1. An already-escalated gate cannot later be auto-allowed even if reviewer replies "allow" or ticks again.
    reviewerReply = JSON.stringify({ decision: "allow", reason: "late allow attempt" });
    await tick();
    await tick();
    expect(handoff.mock.calls.some(call => call[2].targetBotId === publisherId)).toBe(false);
    expect((await status(run.id)).progress?.[1]).toMatchObject({
      state: "approval",
      review: { state: "escalate", bot: "审批员", reason: "涉及外部发布，需主人确认" },
    });

    // Also verify an already-escalated tool card cannot later be auto-approved by reviewProjectCard.
    const cardChat = (await hub!.store.createConversation("owner", [publisherId], "Card Task", "card_chat")).id;
    const rawCard = translateCard(renderCoreApprovalCard({ requestId: "tool_1", toolName: "Bash", toolInput: { command: "pwd" } }));
    const publishedCard = await hub!.store.publishBotMessage(publisherId, { conversationId: cardChat, blocks: [rawCard] });
    const deliverCard = vi.fn(async () => {});
    const escalatedCardNode = {
      state: "queued" as const,
      round: 0,
      conversationId: cardChat,
      attention: { messageId: publishedCard.id, version: publishedCard.version },
      review: {
        requestId: "handoff_review_prior_escalated",
        reviewer: project.approvalBotId!,
        messageId: publishedCard.id,
        version: publishedCard.version,
        started: 1000,
        result: { state: "escalate" as const, bot: "审批员", reason: "先前已转人工" },
      },
    };
    const recheckedCard = await reviewProjectCard({
      project: await hub!.projects.get("owner", project.id, guard),
      owner: "owner", runId: run.id, index: 1, node: escalatedCardNode, botId: publisherId,
      host: messageHostId(hub!.auth.publicKey), store: hub!.store, messages: hub!.botMessages,
      guard, now: 2000, deliver: deliverCard,
    });
    expect(recheckedCard?.result.state).toBe("escalate");
    expect(deliverCard).not.toHaveBeenCalled();

    // 2. CLI controller (`cli_*`) is rejected both via LocalHostClient HTTP and via `tarobot projects workflows --from` CLI.
    const decidePayload = { action: "decide", runId: run.id, nodeId: "publish", round: 0, approve: true };
    await expect(cliClient.request(`/api/projects/${project.id}/workflows`, "POST", decidePayload))
      .rejects.toMatchObject({ code: PROJECT_HUMAN_DECISION_ERROR, status: 403 });
    await expect(cliClient.request(`/api/projects/${project.id}/workflows`, "POST", { ...decidePayload, approve: false }))
      .rejects.toMatchObject({ code: PROJECT_HUMAN_DECISION_ERROR, status: 403 });
    cliClient.close();

    const decideFile = path.join(root, "decide.json");
    await writeFile(decideFile, JSON.stringify(decidePayload));
    await expect(runHostCli(["projects", "workflows", project.id, "--from", decideFile, "--state-dir", stateDir]))
      .rejects.toThrow(PROJECT_HUMAN_DECISION_MESSAGE);
    await expect(runHostCli(["projects", "workflows", project.id, "--from", decideFile, "--context-message", "msg_bot_turn", "--state-dir", stateDir]))
      .rejects.toThrow(PROJECT_HUMAN_DECISION_MESSAGE);

    // 3. Even with a paired human device token, requests carrying Bot-turn provenance are rejected.
    for (const provenanceCase of [
      { url: `${hub!.url}/api/projects/${project.id}/workflows`, headers: { "x-tarobot-context-message": "msg_1" }, body: decidePayload },
      { url: `${hub!.url}/api/projects/${project.id}/workflows?contextMessage=msg_1`, headers: {}, body: decidePayload },
      { url: `${hub!.url}/api/projects/${project.id}/workflows`, headers: {}, body: { ...decidePayload, contextMessage: "msg_1" } },
    ]) {
      const res = await fetch(provenanceCase.url, {
        method: "POST",
        headers: { authorization: `Bearer ${human.token}`, "content-type": "application/json", ...provenanceCase.headers } as Record<string, string>,
        body: JSON.stringify(provenanceCase.body),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: PROJECT_HUMAN_DECISION_ERROR });
    }

    // Verify gated node is STILL unapproved after all CLI and Bot-provenance attempts.
    expect((await status(run.id)).progress?.[1]).toMatchObject({ state: "approval" });
    expect((await status(run.id)).progress?.[1]?.decidedBy).toBeUndefined();

    // 4. Approval card `interaction.submit` over WebSocket is rejected from a `cli_*` identity or Bot-provenance frame, and accepted from the paired human device.
    const findButtons = (items: typeof rawCard.elements): typeof rawCard.elements =>
      items.flatMap(el => el.type === "button" ? [el] : findButtons(el.children ?? []));
    const allowButton = findButtons(rawCard.elements).find(el => (el.value as { decision?: string })?.decision === "allow_once")!;
    const cliIdentity = JSON.parse(await readFile(path.join(stateDir, "cli", "identity.json"), "utf8"));
    const { createPrivateKey, createPublicKey } = await import("node:crypto");
    const cliPrivateKey = createPrivateKey(cliIdentity.privateKey);
    const cliWsReply = await wsSubmitInteraction(
      hub!.url,
      { deviceId: cliIdentity.deviceId, keys: { privateKey: cliPrivateKey, publicKey: createPublicKey(cliPrivateKey) } },
      { v: 1, type: "interaction.submit", conversationId: cardChat, messageId: publishedCard.id, actionId: allowButton.actionId, values: {}, clientActionId: "act_cli_1" },
    );
    expect(cliWsReply).toMatchObject({ type: "error", code: PROJECT_HUMAN_DECISION_ERROR });

    const botProvenanceWsReply = await wsSubmitInteraction(
      hub!.url,
      human,
      { v: 1, type: "interaction.submit", conversationId: cardChat, messageId: publishedCard.id, actionId: allowButton.actionId, values: {}, clientActionId: "act_prov_1", contextMessage: "msg_turn_1" },
    );
    expect(botProvenanceWsReply).toMatchObject({ type: "error", code: PROJECT_HUMAN_DECISION_ERROR });

    const humanWsReply = await wsSubmitInteraction(
      hub!.url,
      human,
      { v: 1, type: "interaction.submit", conversationId: cardChat, messageId: publishedCard.id, actionId: allowButton.actionId, messageVersion: publishedCard.version, values: {}, clientActionId: "act_human_1" },
    );
    expect(humanWsReply).toMatchObject({ type: "interaction.ack" });

    // 5. Paired interactive human device (`phone_owner_01`) is accepted for gate `decide`, and audit fields are persisted.
    const humanRes = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${human.token}`, "content-type": "application/json" },
      body: JSON.stringify(await confirmedDecision(hub!, human.token, decidePayload)),
    });
    expect(humanRes.status).toBe(200);
    const approvedFlow = projectFlowSchema.parse(await humanRes.json());
    expect(approvedFlow.progress?.[1]?.decidedBy).toMatchObject({
      kind: "human",
      action: "approve",
      deviceId: "phone_owner_01",
    });

    await tick();
    await tick();
    const finished = await status(run.id);
    expect(finished).toMatchObject({
      state: "completed",
      result: "executed after human approval",
      progress: [
        { state: "completed" },
        {
          state: "completed",
          approved: true,
          approvedBy: "owner",
          decidedBy: { kind: "human", action: "approve", deviceId: "phone_owner_01" },
        },
      ],
    });
    const persistedRecord = JSON.parse(await readFile(path.join(finished.artifacts!.dir!, "运行记录.json"), "utf8"));
    expect(persistedRecord.progress[1].decidedBy).toMatchObject({
      kind: "human",
      action: "approve",
      deviceId: "phone_owner_01",
    });
  } finally {
    await closeControl();
  }
}, 30_000);
