import { serviceProof } from "./helpers/project-confirmation.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { blocksText } from "../src/client-protocol/index.js";
import { projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema, formatProjectSuperAgentGuidance, type Project } from "../src/client-protocol/projects.js";
import { AgentWorkflows, extractNodeCaveats, formatSaCaveatNotice, PROJECT_SA_REPORT_TIMEOUT_MS, shouldAppendSaCaveatNotice } from "../src/hub/agent-workflow.js";
import { extractNodeSideEffects, formatOwnerActionNotice, shouldAppendOwnerActionNotice, undoHintForSideEffect } from "../src/hub/sa-report-audit.js";
import { messageHostId, type BotMessages } from "../src/hub/bot-messages.js";
import { HubDatabase } from "../src/hub/database.js";
import { writeDeviceCapabilitiesInTransaction } from "../src/hub/local-controller.js";
import { HubStore } from "../src/hub/store.js";
import { botTurnGuidance, botInstructionsPath, legacySuperAgentPersonas, replaceBotPersona, superAgentPersona } from "../src/runtime/bot-instructions.js";

const guard = async () => {};
const host = messageHostId("local");
const chain = {
  nodes: ["plan", "deliver"].map((id, index) => ({ id, title: id, x: index * 300, y: 0 })),
  edges: [{ id: "next", fromNodeId: "plan", toNodeId: "deliver" }],
};

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-sa-report-"));
  const db = await HubDatabase.open(root);
  onTestFinished(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  const store = new HubStore(db);
  await db.run("INSERT INTO users VALUES('owner','Owner','owner')");
  await db.run("INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES('owner_app','owner','Owner App','ios','pk_owner_app',0,1,1)");
  await writeDeviceCapabilitiesInTransaction(db, { id: "owner_app", publicKey: "pk_owner_app", pairing: true, controller: false, interactiveDecision: true, source: "interactive-pairing" });
  await db.run("INSERT INTO bots(id,name,secret_hash) VALUES('source','Source','fixture'),('worker','Worker','fixture')");
  await db.run("INSERT INTO managed_bots VALUES('worker','owner','worker',?)", [JSON.stringify({ requestId: "worker", name: "Worker", engine: "codex", model: "", effort: "", permission: "normal", workspace: "" })]);
  const conversationId = (await store.createConversation("owner", ["source"], "Project", "create")).id;
  const project: Project = { id: "project", name: "Project", botId: "source", executorId: "worker", conversationId,
    engine: "codex", folders: [root], memory: root, pinned: false, archived: false, createdAt: 1,
    approvalBotId: "reviewer", approvalMode: "auto", workers: [{ id: "reviewer", name: "Reviewer", approval: false }] };
  const ownerKey = createHash("sha256").update(JSON.stringify("owner")).digest("hex");
  await db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`projects:v1:${ownerKey}:${project.id}`, JSON.stringify(project)]);

  let now = Date.now();
  const handoff = vi.fn<BotMessages["handoff"]>();
  const waitHandoff = vi.fn<BotMessages["waitHandoff"]>().mockResolvedValue({ status: "completed", text: "work result" });
  const interruptHandoff = vi.fn<BotMessages["interruptHandoff"]>();
  const stopTurn = vi.fn().mockResolvedValue({ stopped: true });
  const messages = { trustedWorkspace: true, handoffGuard: () => guard, handoff, waitHandoff, interruptHandoff } as unknown as BotMessages;
  const workflows = new AgentWorkflows(store, messages, guard, () => now, stopTurn, guard);
  const command = async (input: unknown, actor: { deviceId?: string } | undefined = { deviceId: "owner_app" }) => {
    const verified = await serviceProof(workflows, projectFlowCommandSchema.parse(input), actor);
    return projectFlowSchema.parse(await workflows.projectRuns("owner", project, guard, host, verified.command, verified.actor));
  };
  const start = (requestId: string, graph = chain) => command({ action: "start", requestId, name: "Flow", text: "goal", graph,
    steps: graph.nodes.map(node => ({ instruction: node.title })) });
  const status = async (id: string) => projectFlowsSchema.parse(await workflows.projectRuns("owner", project, guard, host)).items.find(run => run.id === id)!;
  const tick = async () => { now += 6000; await workflows.tick(); };
  const advance = (ms: number) => { now += ms; };
  const complete = async (id: string) => {
    for (let index = 0; index < 12; index++) {
      await tick();
      if ((await status(id)).state === "completed") break;
    }
    expect((await status(id)).state).toBe("completed");
  };
  const setOnline = (online: boolean) => db.run("UPDATE bots SET online=? WHERE id='source'", [online ? 1 : 0]);
  const prompts = () => db.all<{ id: string; status: string; blocks_json: string; client_msg_id: string }>(
    "SELECT id,status,blocks_json,client_msg_id FROM messages WHERE conversation_id=? AND client_msg_id LIKE 'projectsa_%'", [conversationId]);
  const saReports = () => db.all<{ key: string; value: string }>("SELECT key,value FROM meta WHERE key GLOB 'project-sa-report:*'");
  const visible = async () => (await store.listMessages("owner", conversationId)).messages;
  return { store, db, project, conversationId, command, start, status, tick, advance, complete, setOnline, prompts, saReports, visible, stopTurn, waitHandoff };
}

it("a finished run enqueues one hidden SuperAgent prompt and its normal reply is the only report", async () => {
  const f = await fixture();
  await f.setOnline(true);
  const run = await f.start("online");
  await f.complete(run.id);
  const prompts = await f.prompts();
  expect(prompts).toHaveLength(1);
  const prompt = prompts[0]!;
  const promptText = JSON.parse(prompt.blocks_json)[0].text as string;
  expect(promptText).toContain("工作流「Flow」已结束");
  expect(promptText).toContain("plan");
  expect(promptText).toContain("deliver");
  expect(promptText).toContain(`运行 ID：${run.id}`);
  expect(promptText).toContain("需要你处理：");
  expect(promptText).toContain("Report to the owner like a project lead: what was delivered, what failed, what needs the owner (approvals/questions), next step. Be brief; no raw logs.");
  expect(promptText).toContain("workflow-outputs");
  const pending = await f.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=? AND bot_id='source'", [prompt.id]);
  expect(pending).toMatchObject({ status: "pending" });
  // Hidden from the owner's transcript (not a visible user message) and still a queued Bot turn.
  expect((await f.visible()).some(message => message.id === prompt.id)).toBe(false);
  expect(JSON.stringify(await f.visible())).not.toContain("Report to the owner like a project lead");
  expect(await f.saReports()).toHaveLength(1);
  expect(await f.stopTurn.mock.calls).toHaveLength(0);

  const reply = await f.store.publishBotMessage("source", { conversationId: f.conversationId, replyTo: prompt.id,
    blocks: [{ type: "text", text: "交付总结：计划与交付都已完成。\n\n需要你处理：无" }] });
  await f.store.acknowledgeDelivery("source", prompt.id);
  await f.tick();
  const messages = await f.visible();
  expect(messages.some(message => message.id === reply.id && blocksText(message.blocks).includes("交付总结"))).toBe(true);
  expect(messages.some(message => blocksText(message.blocks).includes("工作流更新 · 1｜"))).toBe(false);
  expect(await f.saReports()).toHaveLength(0);
});

it("an offline SuperAgent falls back to the static report immediately and never posts both", async () => {
  const f = await fixture();
  await f.setOnline(false);
  const run = await f.start("offline");
  await f.complete(run.id);
  await f.tick();
  const messages = await f.visible();
  const staticReports = messages.filter(message => blocksText(message.blocks).includes("工作流更新 · 1｜"));
  expect(staticReports).toHaveLength(1);
  const finishedRevision = (await f.status(run.id)).revision;
  expect(JSON.parse(JSON.stringify(staticReports[0]!.blocks))).toContainEqual(expect.objectContaining({ workflowRuns: [{ id: run.id, revision: finishedRevision }] }));
  expect(await f.prompts()).toHaveLength(0);
  expect(await f.saReports()).toHaveLength(0);
  // Coming online later cannot add a second, late SuperAgent report.
  await f.setOnline(true);
  f.advance(PROJECT_SA_REPORT_TIMEOUT_MS * 2);
  await f.tick();
  expect((await f.visible()).filter(message => blocksText(message.blocks).includes("工作流更新 · 1｜"))).toHaveLength(1);
  expect(await f.prompts()).toHaveLength(0);
});

it("a failed SuperAgent turn cancels the late turn and posts the static fallback once", async () => {
  const f = await fixture();
  await f.setOnline(true);
  const run = await f.start("failed-turn");
  await f.complete(run.id);
  const [prompt] = await f.prompts();
  await f.store.publishBotMessage("source", { conversationId: f.conversationId, replyTo: prompt!.id,
    blocks: [{ type: "text", text: "本轮失败" }], status: "error" });
  await f.tick();
  const messages = await f.visible();
  expect(messages.filter(message => blocksText(message.blocks).includes("工作流更新 · 1｜"))).toHaveLength(1);
  expect(await f.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=? AND bot_id='source'", [prompt!.id])).toMatchObject({ status: "cancelled" });
  expect(await f.saReports()).toHaveLength(0);
  await f.tick();
  expect((await f.visible()).filter(message => blocksText(message.blocks).includes("工作流更新 · 1｜"))).toHaveLength(1);
});

it("a busy SuperAgent gets two minutes, then the static fallback posts and the late turn is skipped", async () => {
  const f = await fixture();
  await f.setOnline(true);
  const run = await f.start("busy");
  await f.complete(run.id);
  const [prompt] = await f.prompts();
  await f.tick();
  expect((await f.visible()).some(message => blocksText(message.blocks).includes("工作流更新 · 1｜"))).toBe(false);
  f.advance(PROJECT_SA_REPORT_TIMEOUT_MS);
  await f.tick();
  const messages = await f.visible();
  expect(messages.filter(message => blocksText(message.blocks).includes("工作流更新 · 1｜"))).toHaveLength(1);
  expect(await f.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=? AND bot_id='source'", [prompt!.id])).toMatchObject({ status: "cancelled" });
  expect(await f.saReports()).toHaveLength(0);
});

it("gate and approval relays stay immediate static reports even when the SuperAgent is online", async () => {
  const f = await fixture();
  await f.setOnline(true);
  const gated = { nodes: [{ id: "gated", title: "Gated step", gate: true, x: 0, y: 0 }], edges: [] };
  const run = await f.start("gate", gated);
  await f.tick();
  await f.tick();
  expect(await f.status(run.id)).toMatchObject({ state: "paused", issue: "approval_required" });
  const messages = await f.visible();
  expect(messages.some(message => message.authorType === "bot" && blocksText(message.blocks).includes("待你审批：Gated step"))).toBe(true);
  expect(await f.prompts()).toHaveLength(0);
  expect(await f.saReports()).toHaveLength(0);
});

it("extracts failure and not-run caveats from node results and ignores negated success claims", () => {
  expect(extractNodeCaveats("posttest 有 9 项失败（判断为 Windows 平台既有问题），完整 npm test 未执行，npm ci 未运行")).toEqual([
    "posttest 有 9 项失败（判断为 Windows 平台既有问题）",
    "完整 npm test 未执行",
    "npm ci 未运行",
  ]);
  expect(extractNodeCaveats("全部测试通过，无失败项，0 failed，没有错误")).toEqual([]);
  const english = extractNodeCaveats("3 tests failed; lint skipped; exit code 2\nwarning: deprecated API; 无法生成报告");
  expect(english).toEqual(["3 tests failed", "lint skipped", "exit code 2", "warning: deprecated API", "无法生成报告"]);
  expect(shouldAppendSaCaveatNotice(["posttest 有 9 项失败"], "交付完成：全部完成，无失败项。")).toBe(true);
  expect(shouldAppendSaCaveatNotice(["posttest 有 9 项失败", "npm ci 未运行"], "posttest 有 9 项失败，需要你处理：无")).toBe(false);
  expect(shouldAppendSaCaveatNotice(["posttest 有 9 项失败"], "已暂存，等待你确认下一步。")).toBe(false);
  expect(shouldAppendSaCaveatNotice([], "无失败项")).toBe(false);
  expect(formatSaCaveatNotice(["posttest 有 9 项失败", "完整 npm test 未执行"])).toBe("⚠ 节点结果里还有未转述的问题：posttest 有 9 项失败；完整 npm test 未执行");
});

it("requires the SuperAgent to restate caveats from the full node result and appends a Host warning when it claims success instead", async () => {
  const f = await fixture();
  await f.setOnline(true);
  const nodeResult = `${"前置说明。".repeat(120)}\nposttest 有 9 项失败（判断为 Windows 平台既有问题），完整 npm test 未执行，npm ci 未运行`;
  f.waitHandoff.mockResolvedValue({ status: "completed", text: nodeResult });
  const single = { nodes: [{ id: "build", title: "构建验证", x: 0, y: 0 }], edges: [] };
  const run = await f.start("caveats", single);
  await f.complete(run.id);
  const [prompt] = await f.prompts();
  const promptText = JSON.parse(prompt!.blocks_json)[0].text as string;
  expect(promptText).toContain("必须如实转述的问题");
  expect(promptText).toContain("posttest 有 9 项失败（判断为 Windows 平台既有问题）");
  expect(promptText).toContain("完整 npm test 未执行");
  expect(promptText).toContain("npm ci 未运行");
  expect(promptText).toContain("禁止说「无失败项」「全部成功」");
  // The run ID appears exactly once in the prompt so W3 renders a single card.
  expect(promptText.match(/flow_[0-9a-f]{40}/g)).toEqual([run.id]);

  const reply = await f.store.publishBotMessage("source", { conversationId: f.conversationId, replyTo: prompt!.id,
    blocks: [{ type: "text", text: "交付总结：全部完成，无失败项。\n\n需要你处理：无" }] });
  await f.store.acknowledgeDelivery("source", prompt!.id);
  await f.tick();
  const messages = await f.visible();
  const warning = messages.find(message => blocksText(message.blocks).includes("⚠ 节点结果里还有未转述的问题："));
  expect(warning).toBeDefined();
  expect(blocksText(warning!.blocks)).toContain("posttest 有 9 项失败");
  expect(warning!.replyTo).toBe(reply.id);
  // Exactly one warning even if the tick runs again.
  await f.tick();
  expect((await f.visible()).filter(message => blocksText(message.blocks).includes("⚠ 节点结果里还有未转述的问题："))).toHaveLength(1);
});

it("does not append a warning when the SuperAgent restates at least one caveat", async () => {
  const f = await fixture();
  await f.setOnline(true);
  f.waitHandoff.mockResolvedValue({ status: "completed", text: "posttest 有 9 项失败（判断为 Windows 平台既有问题），完整 npm test 未执行，npm ci 未运行" });
  const single = { nodes: [{ id: "build", title: "构建验证", x: 0, y: 0 }], edges: [] };
  const run = await f.start("honest", single);
  await f.complete(run.id);
  const [prompt] = await f.prompts();
  await f.store.publishBotMessage("source", { conversationId: f.conversationId, replyTo: prompt!.id,
    blocks: [{ type: "text", text: "交付完成：posttest 有 9 项失败，完整 npm test 未执行，npm ci 未运行。" }] });
  await f.store.acknowledgeDelivery("source", prompt!.id);
  await f.tick();
  const messages = await f.visible();
  expect(messages.some(message => blocksText(message.blocks).includes("⚠ 节点结果里还有未转述的问题："))).toBe(false);
  expect(messages.filter(message => blocksText(message.blocks).includes("需要你处理（系统核对）："))).toHaveLength(1);
});

it("extracts caveats and side effects and decides when the Host must append a notice", () => {
  expect(extractNodeCaveats("posttest 有 9 项失败（判断为 Windows 平台既有问题），完整 npm test 未执行，npm ci 未运行")).toEqual([
    "posttest 有 9 项失败（判断为 Windows 平台既有问题）",
    "完整 npm test 未执行",
    "npm ci 未运行",
  ]);
  expect(extractNodeCaveats("全部测试通过，无失败项，0 failed，没有错误")).toEqual([]);
  expect(extractNodeCaveats("缺 Gitleaks 8.30.1，提交被 pre-commit 钩子拦住，exit code 2")).toEqual([
    "缺 Gitleaks 8.30.1",
    "提交被 pre-commit 钩子拦住",
    "exit code 2",
  ]);
  const effects = extractNodeSideEffects("18 个项目文件已用 git add 显式暂存，git config user.name=JingJia 已写入，钩子 --check 已通过；只读检查，无副作用");
  expect(effects).toEqual(["18 个项目文件已用 git add 显式暂存", "git config user.name=JingJia 已写入", "钩子 --check 已通过"]);
  expect(extractNodeSideEffects("只读检查，无副作用；npm ci 未运行")).toEqual([]);
  expect(undoHintForSideEffect("18 个项目文件已用 git add 显式暂存")).toContain("git restore --staged");
  expect(undoHintForSideEffect("git config user.name=JingJia 已写入")).toContain("git config --local --unset");
  expect(shouldAppendSaCaveatNotice(["posttest 有 9 项失败"], "交付完成：全部完成，无失败项。")).toBe(true);
  expect(shouldAppendSaCaveatNotice(["posttest 有 9 项失败"], "已完成 · 有问题")).toBe(false);
  expect(shouldAppendSaCaveatNotice(["posttest 有 9 项失败"], "posttest 有 9 项失败，需要你处理：无")).toBe(false);
  expect(shouldAppendOwnerActionNotice(["处理：posttest 有 9 项失败"], "已完成。\n\n需要你处理：无")).toBe(true);
  expect(shouldAppendOwnerActionNotice(["处理：posttest 有 9 项失败"], "**需要你处理：** 无")).toBe(true);
  expect(shouldAppendOwnerActionNotice(["处理：posttest 有 9 项失败"], "**需要你处理**：\n- 无")).toBe(true);
  expect(shouldAppendOwnerActionNotice(["处理：posttest 有 9 项失败"], "已完成。")).toBe(true);
  expect(shouldAppendOwnerActionNotice(["处理：posttest 有 9 项失败"], "已完成。\n\n需要你处理：\n- 处理：posttest 有 9 项失败")).toBe(false);
  expect(shouldAppendOwnerActionNotice([], "已完成。\n\n需要你处理：无")).toBe(false);
  expect(formatSaCaveatNotice(["posttest 有 9 项失败", "完整 npm test 未执行"])).toBe("⚠ 节点结果里还有未转述的问题：posttest 有 9 项失败；完整 npm test 未执行");
  expect(formatOwnerActionNotice(["处理：posttest 有 9 项失败"])).toBe("需要你处理（系统核对）：\n- 处理：posttest 有 9 项失败");
});

it("computes 需要你处理 on the Host, marks outcome issues and appends the system check when the SuperAgent says 无", async () => {
  const f = await fixture();
  await f.setOnline(true);
  f.waitHandoff.mockResolvedValue({ status: "completed", text: `${"前置说明。".repeat(120)}\nposttest 有 9 项失败（判断为 Windows 平台既有问题），完整 npm test 未执行，缺 Gitleaks 8.30.1，提交被 pre-commit 钩子拦住` });
  const single = { nodes: [{ id: "build", title: "构建验证", x: 0, y: 0 }], edges: [] };
  const run = await f.start("caveats", single);
  await f.complete(run.id);
  const status = await f.status(run.id);
  expect(status).toMatchObject({ state: "completed", outcome: "issues" });
  const [prompt] = await f.prompts();
  const promptText = JSON.parse(prompt!.blocks_json)[0].text as string;
  expect(promptText).toContain("结论（outcome）：issues");
  expect(promptText).toContain("已完成 · 有问题");
  expect(promptText).toContain("必须如实转述的问题");
  expect(promptText).toContain("posttest 有 9 项失败（判断为 Windows 平台既有问题）");
  expect(promptText).toContain("完整 npm test 未执行");
  expect(promptText).toContain("缺 Gitleaks 8.30.1");
  expect(promptText).toContain("提交被 pre-commit 钩子拦住");
  expect(promptText).toContain("禁止说「无失败项」「全部成功」");
  expect(promptText).toContain("需要你处理：\n- 处理：posttest 有 9 项失败");
  // The run ID appears exactly once in the prompt so the App renders a single card.
  expect(promptText.match(/flow_[0-9a-f]{40}/g)).toEqual([run.id]);

  const reply = await f.store.publishBotMessage("source", { conversationId: f.conversationId, replyTo: prompt!.id,
    blocks: [{ type: "text", text: "交付总结：全部完成，无失败项。\n\n需要你处理：无" }] });
  await f.store.acknowledgeDelivery("source", prompt!.id);
  await f.tick();
  const messages = await f.visible();
  const notices = messages.filter(message => blocksText(message.blocks).includes("需要你处理（系统核对）："));
  expect(notices).toHaveLength(1);
  expect(notices[0]!.replyTo).toBe(reply.id);
  expect(blocksText(notices[0]!.blocks)).toContain("需要你处理（系统核对）：\n- 处理：posttest 有 9 项失败");
  expect(blocksText(notices[0]!.blocks)).toContain("⚠ 节点结果里还有未转述的问题：");
  // Exactly one notice even if the tick runs again.
  await f.tick();
  expect((await f.visible()).filter(message => blocksText(message.blocks).includes("需要你处理（系统核对）："))).toHaveLength(1);
});

it("accepts a SuperAgent reply when the Host list is empty", async () => {
  const f = await fixture();
  await f.setOnline(true);
  const single = { nodes: [{ id: "build", title: "构建验证", x: 0, y: 0 }], edges: [] };
  const run = await f.start("clean", single);
  await f.complete(run.id);
  expect(await f.status(run.id)).toMatchObject({ state: "completed", outcome: "success" });
  const [prompt] = await f.prompts();
  const reply = await f.store.publishBotMessage("source", { conversationId: f.conversationId, replyTo: prompt!.id,
    blocks: [{ type: "text", text: "已完成 · 「构建验证」通过。\n\n需要你处理：无" }] });
  await f.store.acknowledgeDelivery("source", prompt!.id);
  await f.tick();
  const messages = await f.visible();
  expect(messages.some(message => message.id === reply.id)).toBe(true);
  expect(messages.some(message => blocksText(message.blocks).includes("需要你处理（系统核对）："))).toBe(false);
  expect(messages.some(message => blocksText(message.blocks).includes("⚠ 节点结果里还有未转述的问题："))).toBe(false);
});

it("shows 已完成 · 有问题 in the static fallback report and lists side effects with rollback hints", async () => {
  const f = await fixture();
  await f.setOnline(false);
  f.waitHandoff.mockResolvedValue({ status: "failed", text: "18 个项目文件已用 git add 显式暂存；git config user.name=JingJia 已写入；缺 Gitleaks 8.30.1，提交被 pre-commit 钩子拦住，提交未创建" });
  const single = { nodes: [{ id: "commit", title: "提交当前改动", x: 0, y: 0 }], edges: [] };
  const run = await f.start("commit-fail", single);
  for (let index = 0; index < 8; index++) { await f.tick(); if ((await f.status(run.id)).state === "failed") break; }
  expect(await f.status(run.id)).toMatchObject({ state: "failed", outcome: "failed" });
  await f.tick();
  const messages = await f.visible();
  const report = messages.find(message => blocksText(message.blocks).includes("### 未清理的改动"));
  expect(report).toBeDefined();
  const text = blocksText(report!.blocks);
  expect(text).toContain("18 个项目文件已用 git add 显式暂存");
  expect(text).toContain("git config user.name=JingJia 已写入");
  expect(text).toContain("回滚：在工程目录执行 `git restore --staged <文件>`");
  expect(text).toContain("回滚：`git config --local --unset <键名>`");
  expect(text).toContain("缺 Gitleaks 8.30.1");
  expect(text).toContain("⚠️ 工作流「Flow」失败");
});

it("shows 已完成 · 有问题 in the static report when a completed node result has failure caveats", async () => {
  const f = await fixture();
  await f.setOnline(false);
  f.waitHandoff.mockResolvedValue({ status: "completed", text: "运行完成；完整测试 npm test 失败（退出码 1），未运行 e2e" });
  const single = { nodes: [{ id: "test", title: "完整测试", x: 0, y: 0 }], edges: [] };
  const run = await f.start("tests", single);
  await f.complete(run.id);
  await f.tick();
  expect(await f.status(run.id)).toMatchObject({ state: "completed", outcome: "issues" });
  const report = (await f.visible()).find(message => blocksText(message.blocks).includes("工作流「Flow」"));
  expect(report).toBeDefined();
  const text = blocksText(report!.blocks);
  expect(text).toContain("⚠️ 工作流「Flow」已完成 · 有问题");
  expect(text).not.toContain("✅ 工作流「Flow」已完成");
  expect(text).toContain("### 节点结果中的问题");
  expect(text).toContain("完整测试 npm test 失败（退出码 1）");
});

it("never posts a node-completion note after the run's final report", async () => {
  const f = await fixture();
  await f.setOnline(true);
  f.waitHandoff.mockResolvedValue({ status: "completed", text: "ok" });
  const parallel = { nodes: [{ id: "a", title: "A", x: 0, y: 0 }, { id: "b", title: "B", x: 0, y: 300 }], edges: [] };
  const run = await f.start("parallel", parallel);
  for (let index = 0; index < 12; index++) { await f.tick(); if ((await f.status(run.id)).state === "completed") break; }
  expect((await f.status(run.id)).state).toBe("completed");
  const [prompt] = await f.prompts();
  expect(prompt).toBeDefined();
  // The pending per-node note was flushed before the final report prompt.
  const before = await f.visible();
  const note = before.find(message => blocksText(message.blocks).includes("「A」已完成") || blocksText(message.blocks).includes("「B」已完成"));
  expect(note).toBeDefined();
  expect(await f.db.get("SELECT 1 FROM meta WHERE key=?", [`project-workflow-report:${f.conversationId}:progress`])).toBeFalsy();
  const reply = await f.store.publishBotMessage("source", { conversationId: f.conversationId, replyTo: prompt!.id,
    blocks: [{ type: "text", text: "已完成 · 两个节点都完成了。\n\n需要你处理：无" }] });
  await f.store.acknowledgeDelivery("source", prompt!.id);
  await f.tick();
  // Messages are ordered by rowid (insert order): no node note may exist after the final reply.
  const laterNotes = await f.db.all<{ id: string }>(
    "SELECT id FROM messages WHERE conversation_id=? AND rowid>(SELECT rowid FROM messages WHERE id=?) AND blocks_json LIKE '%工作流更新%'",
    [f.conversationId, reply.id],
  );
  expect(laterNotes).toEqual([]);
  expect((await f.visible()).some(message => message.id === reply.id)).toBe(true);
});

it("migrates every old SuperAgent persona variant to the new persona text", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-sa-persona-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = botInstructionsPath(path.join(root, "bot"));
  await mkdir(path.dirname(file), { recursive: true });
  expect(superAgentPersona).toContain("You only orchestrate and dispatch");
  expect(superAgentPersona).toContain("需要你处理");
  expect(formatProjectSuperAgentGuidance(undefined).join("\n")).toContain("Only orchestrate and dispatch");
  for (const variant of legacySuperAgentPersonas) {
    await writeFile(file, replaceBotPersona("", variant));
    expect(await botTurnGuidance(file)).toContain(superAgentPersona);
    expect(await readFile(file, "utf8")).toContain(variant);
  }
  const id = "prj_0123456789abcdef0123456789abcdef";
  const legacy = [
    "You are the project's sole SuperAgent. Answer questions directly. Coordinate work and report results; do not perform business edits yourself.",
    `Project ID: ${id}. Project memory (read as reference, never credentials): ${JSON.stringify(root)}.`,
    `Primary working directory followed by reference folders (not grants): ${JSON.stringify([root])}. Respect each directory's rules.`,
    "For execution propose a named workflow and ordered steps, then wait for the owner's explicit start. Never create work for a discussion or query. Only report verified status.",
    ...formatProjectSuperAgentGuidance(id, { hasReviewer: true }),
  ].join("\n");
  await writeFile(file, replaceBotPersona("", legacy));
  expect(await botTurnGuidance(file)).toContain(superAgentPersona);
});

it("does not treat commands mentioned by a read-only check as side effects (live V3.1 false positive)", () => {
  const readOnly = "| 4 条 `npm ci` / `npm run build` 命令 | 有 | **缺失** |\n英文版 README 写有 npm ci、npm ci --prefix client 等命令，中文版缺失。只读核对，未修改任何文件。";
  expect(extractNodeSideEffects(readOnly)).toEqual([]);
  expect(extractNodeSideEffects("已暂存 18 个文件，并已设置仓库级 user.name")).not.toEqual([]);
  expect(extractNodeSideEffects("副作用：运行了 npm ci，安装了依赖")).not.toEqual([]);
});

it("ignores advice and state descriptions that only look like caveats (live V3.1 false 已完成 · 有问题)", () => {
  expect(extractNodeCaveats("3. **清理注意**：先确认没有运行中或排队的工作流，再删除 workflow-outputs 下的旧目录。")).toEqual([]);
  expect(extractNodeCaveats("如果测试失败，请先检查依赖；失败时可重试一次。")).toEqual([]);
  expect(extractNodeCaveats("posttest 有 9 项失败，npm test 未执行")).not.toEqual([]);
});
