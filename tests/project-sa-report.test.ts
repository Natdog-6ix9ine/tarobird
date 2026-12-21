import { serviceProof } from "./helpers/project-confirmation.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { blocksText } from "../src/client-protocol/index.js";
import { projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema, formatProjectSuperAgentGuidance, type Project } from "../src/client-protocol/projects.js";
import { AgentWorkflows, PROJECT_SA_REPORT_TIMEOUT_MS } from "../src/hub/agent-workflow.js";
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
  return { store, db, project, conversationId, command, start, status, tick, advance, complete, setOnline, prompts, saReports, visible, stopTurn };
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
