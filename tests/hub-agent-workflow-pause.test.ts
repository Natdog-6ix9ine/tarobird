import { serviceProof } from "./helpers/project-confirmation.js";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema, type Project } from "../src/client-protocol/projects.js";
import { AgentWorkflows } from "../src/hub/agent-workflow.js";
import { renderCoreApprovalCard } from "../src/core/card-renderer.js";
import { translateCard } from "../src/gateway/card-translator.js";
import { messageHostId, type BotMessages } from "../src/hub/bot-messages.js";
import { HubDatabase } from "../src/hub/database.js";
import { writeDeviceCapabilitiesInTransaction } from "../src/hub/local-controller.js";
import { HubStore } from "../src/hub/store.js";

const guard = async () => {};
const host = messageHostId("local");
const chain = {
  nodes: ["plan", "deliver"].map((id, index) => ({ id, title: id, x: index * 300, y: 0 })),
  edges: [{ id: "next", fromNodeId: "plan", toNodeId: "deliver" }],
};

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-pause-"));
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
  const messages = { trustedWorkspace: true, handoffGuard: () => guard, handoff, waitHandoff, interruptHandoff } as unknown as BotMessages;
  const create = () => new AgentWorkflows(store, messages, guard, () => now, guard, guard);
  let workflows = create();
  const command = async (input: unknown, actor: { deviceId?: string } | undefined = { deviceId: "owner_app" }) => {
    const verified = await serviceProof(workflows, projectFlowCommandSchema.parse(input), actor);
    return projectFlowSchema.parse(await workflows.projectRuns("owner", project, guard, host, verified.command, verified.actor));
  };
  const start = (requestId: string, graph = chain) => command({ action: "start", requestId, name: "Flow", text: "goal", graph,
    steps: graph.nodes.map(node => ({ instruction: node.title })) });
  const status = async (id: string) => projectFlowsSchema.parse(await workflows.projectRuns("owner", project, guard, host)).items.find(run => run.id === id)!;
  const tick = async () => { now += 6000; await workflows.tick(); };
  const sent = () => handoff.mock.calls.map(call => call[2].requestId);
  return { command, start, status, tick, sent, handoff, waitHandoff, interruptHandoff, store,
    restart: () => { workflows = create(); }, attention: () => workflows.attention("owner", guard) };
}

it("drains only the paused run, then resumes its saved successor without replaying the parent", async () => {
  const { command, start, status, tick, sent, handoff, waitHandoff, interruptHandoff, restart } = await fixture();
  const first = await start("first");
  await tick();
  expect(await command({ action: "pause", runId: first.id })).toMatchObject({ state: "queued", issue: "pausing" });
  waitHandoff.mockResolvedValueOnce({ status: "pending", text: "" }).mockResolvedValueOnce({ status: "completed", text: "first plan" });
  await tick();
  expect(await status(first.id)).toMatchObject({ issue: "pausing" });
  const other = await start("other");
  await tick();
  const paused = await status(first.id);
  expect(paused).toMatchObject({ state: "paused", issue: "manual_pause", progress: [{ state: "completed", result: "first plan" }, { state: "waiting" }] });
  restart();
  await tick(); await tick(); await tick();
  expect(await status(other.id)).toMatchObject({ state: "completed" });
  expect(await status(first.id)).toEqual(paused);
  expect(sent()).toEqual([`handoff_${first.id}_0_0`, `handoff_${other.id}_0_0`, `handoff_${other.id}_1_0`]);
  expect(interruptHandoff).not.toHaveBeenCalled();
  expect(await command({ action: "resume", runId: first.id })).toMatchObject({ id: first.id, state: "ready", createdAt: first.createdAt });
  await tick(); await tick();
  expect(handoff.mock.lastCall?.[2]).toMatchObject({ requestId: `handoff_${first.id}_1_0`, text: expect.stringContaining("first plan") });
  expect(sent()).toHaveLength(4);
  expect(await status(first.id)).toMatchObject({ state: "completed" });
});

it("escalates a draining pause, preserves a late success and retries only the confirmed interruption", async () => {
  const { command, start, tick, status, sent, handoff, waitHandoff, interruptHandoff, restart } = await fixture();
  const { id: runId } = await start("interrupt", { ...chain, edges: [] });
  await tick();
  const first = `handoff_${runId}_0_0`, second = `handoff_${runId}_1_0`;
  expect(await command({ action: "pause", runId })).toMatchObject({ issue: "pausing", pauseMode: "drain" });
  expect(interruptHandoff).not.toHaveBeenCalled();
  const interrupt = { action: "pause", runId, mode: "interrupt" };
  expect(await command(interrupt)).toMatchObject({ state: "queued", issue: "pausing", pauseMode: "interrupt" });
  expect(interruptHandoff.mock.calls.map(call => call[2].requestId)).toEqual([first, second]);
  restart();
  waitHandoff.mockResolvedValueOnce({ status: "cancelled", text: "" }).mockResolvedValueOnce({ status: "completed", text: "late success" });
  await tick();
  const paused = await status(runId);
  expect(paused).toMatchObject({ state: "paused", issue: "manual_pause", progress: [
    { state: "paused", issue: "interrupted" }, { state: "completed", result: "late success" },
  ] });
  await tick(); await tick();
  expect(await status(runId)).toEqual(paused);
  await command({ action: "resume", runId, revision: paused.revision });
  await tick(); await tick();
  expect(sent()).toEqual([first, second, `handoff_${runId}_0_1`]);
  expect(handoff.mock.lastCall?.[2].text).toContain("Do not repeat completed external operations");
  expect(await status(runId)).toMatchObject({ state: "completed" });
});

it("does not replay an unconfirmed immediate pause or let another pause reset its deadline", async () => {
  const { command, start, tick, sent, status, waitHandoff, interruptHandoff } = await fixture();
  const { id: runId } = await start("pending");
  await tick();
  waitHandoff.mockResolvedValue({ status: "pending", text: "" });
  await command({ action: "pause", runId, mode: "interrupt" });
  for (let count = 0; count < 9; count++) await tick();
  expect(await command({ action: "pause", runId })).toMatchObject({ issue: "pausing", pauseMode: "interrupt" });
  await tick();
  const paused = await status(runId);
  expect(paused).toMatchObject({ state: "paused", issue: "stop_unconfirmed" });
  await expect(command({ action: "resume", runId, revision: paused.revision })).rejects.toMatchObject({ code: "project_revision_busy" });
  expect(interruptHandoff).toHaveBeenCalledTimes(1);
  expect(sent()).toEqual([`handoff_${runId}_0_0`]);
});

it("fences an identical-looking second manual pause even if no node ran between pauses", async () => {
  const { command, start, status, tick, sent } = await fixture();
  const { id: runId } = await start("identical");
  const paused = await command({ action: "pause", runId });
  const resume = { action: "resume", runId, revision: paused.revision };
  await command(resume);
  const next = await command({ action: "pause", runId });
  expect(next).toEqual({ ...paused, revision: paused.revision! + 2 });
  await expect(command(resume)).rejects.toMatchObject({ code: "project_revision_stale" });
  await tick();
  expect(await status(runId)).toEqual({ ...next, changedNodes: [] });
  expect(sent()).toEqual([]);
});

it("serializes a pause racing a reply with the same run's tick", async () => {
  const { command, start, tick, sent, waitHandoff } = await fixture();
  const { id: runId } = await start("race");
  await tick();
  let pause!: ReturnType<typeof command>;
  waitHandoff.mockImplementationOnce(async () => {
    pause = command({ action: "pause", runId });
    return { status: "completed", text: "saved before pause" };
  });
  await tick();
  expect(await pause).toMatchObject({ state: "paused", issue: "manual_pause", progress: [
    { state: "completed", result: "saved before pause" }, { state: "waiting" },
  ] });
  await tick();
  expect(sent()).toEqual([`handoff_${runId}_0_0`]);
  await command({ action: "resume", runId });
  await tick();
  expect(sent()).toEqual([`handoff_${runId}_0_0`, `handoff_${runId}_1_0`]);
});

it("rejects a stale resume after a second device has resumed and paused the same run", async () => {
  const { command, start, status, tick, sent } = await fixture();
  const { id: runId } = await start("devices");
  const paused = await command({ action: "pause", runId });
  const resume = { action: "resume", runId, revision: paused.revision };
  await command(resume);
  await tick();
  await command({ action: "pause", runId });
  await tick();
  const latest = await status(runId);
  expect(latest).toMatchObject({ state: "paused", step: 1 });
  expect(latest.revision).not.toBe(paused.revision);
  await expect(command(resume)).rejects.toMatchObject({ code: "project_revision_stale" });
  await tick();
  expect(await status(runId)).toEqual(latest);
  expect(sent()).toEqual([`handoff_${runId}_0_0`]);
  await command({ ...resume, revision: latest.revision });
  await tick();
  expect(sent()).toEqual([`handoff_${runId}_0_0`, `handoff_${runId}_1_0`]);
});

it("does not replace a gate rejection with a manual pause while a sibling finishes", async () => {
  const { command, start, status, tick, sent } = await fixture();
  const graph = { nodes: ["gated", "running"].map((id, index) => ({ id, title: id, gate: index === 0, x: 0, y: index * 200 })), edges: [] };
  const { id: runId } = await start("reject", graph);
  await tick();
  await expect(command({ action: "decide", runId, nodeId: "gated", round: 0, approve: false }, {})).rejects.toMatchObject({ code: "project_human_decision_required" });
  const decision = await command({ action: "decide", runId, nodeId: "gated", round: 0, approve: false });
  expect(decision).toMatchObject({ state: "queued", issue: "approval_rejected" });
  await expect(command({ action: "pause", runId })).rejects.toMatchObject({ code: "project_revision_busy" });
  await tick(); await tick();
  expect(await status(runId)).toMatchObject({ state: "failed", issue: "approval_rejected" });
  expect(sent()).toEqual(["handoff_" + runId + "_1_0"]);
});

it("keeps an approved gate and a pending gate distinct across pause and resume", async () => {
  const { command, start, status, tick, sent, attention } = await fixture();
  const graph = { nodes: ["granted", "pending", "running"].map((id, index) => ({ id, title: id, gate: index < 2, x: 0, y: index * 200 })), edges: [] };
  const { id: runId } = await start("gates", graph);
  await tick();
  const decide = { action: "decide", runId, nodeId: "pending", round: 0, approve: true };
  await command({ ...decide, nodeId: "granted" });
  const outstanding = await attention();
  expect(outstanding).toMatchObject([{ flowId: runId, dispatch: { nodeId: "pending", round: 0 } }]);
  await command({ action: "pause", runId });
  await expect(command(decide)).rejects.toMatchObject({ code: "project_approval_stale" });
  await tick(); await tick();
  expect(await status(runId)).toMatchObject({ state: "paused", issue: "manual_pause", progress: [
    { state: "waiting", approved: true }, { state: "approval" }, { state: "completed" },
  ] });
  expect(await attention()).toEqual([]);
  await expect(command(decide)).rejects.toMatchObject({ code: "project_approval_stale" });
  expect(sent()).toEqual([`handoff_${runId}_2_0`]);
  await command({ action: "resume", runId });
  expect(await attention()).toEqual(outstanding);
  await tick(); await tick();
  expect(sent()).toEqual([`handoff_${runId}_2_0`, `handoff_${runId}_0_0`]);
  expect(await status(runId)).toMatchObject({ state: "paused", issue: "approval_required" });
  await expect(command({ action: "resume", runId })).rejects.toMatchObject({ code: "project_approval_required" });
  await command(decide);
  await tick(); await tick();
  expect(sent()).toEqual([`handoff_${runId}_2_0`, `handoff_${runId}_0_0`, `handoff_${runId}_1_0`]);
  expect(await status(runId)).toMatchObject({ state: "completed" });
});

it("leaves in-flight tool review intact but cannot apply its verdict while pausing", async () => {
  const { command, start, tick, sent, handoff, waitHandoff, interruptHandoff, store, attention } = await fixture();
  const conversationId = (await store.createConversation("owner", ["worker"], "Work", "child")).id;
  const card = await store.publishBotMessage("worker", { conversationId, blocks: [
    translateCard(renderCoreApprovalCard({ requestId: "tool", toolName: "PowerShell", toolInput: { command: "pwd" } })),
  ] });
  const enqueue = vi.spyOn(store, "enqueueActionInTransaction");
  const { id: runId } = await start("review");
  const requestId = `handoff_${runId}_0_0`;
  handoff.mockResolvedValueOnce({ conversationId, requestId, hostId: host, hostName: "local", botId: "worker", botName: "Worker",
    conversationName: "Work", messageId: "task", duplicate: false, status: "queued" });
  waitHandoff.mockImplementation(async (_owner, _chat, input) => input.requestId === requestId
    ? { status: "pending", text: "", attention: { messageId: card.id, version: card.version } }
    : { status: "completed", text: JSON.stringify({ decision: "allow", reason: "read only" }) });
  await tick(); await tick();
  expect(await attention()).toMatchObject([{ messageId: card.id, review: { state: "pending" } }]);
  expect(sent()).toEqual([requestId, expect.stringMatching(/^handoff_review_/)]);
  const reviewId = sent()[1];
  await command({ action: "pause", runId });
  await tick(); await tick();
  expect(await attention()).toMatchObject([{ messageId: card.id, version: card.version }]);
  expect(sent()).toEqual([requestId, reviewId]);
  expect(enqueue).not.toHaveBeenCalled();
  expect(interruptHandoff).not.toHaveBeenCalled();
  await command({ action: "stop", runId });
  expect(interruptHandoff.mock.calls.map(call => call[2].requestId)).toEqual([requestId, reviewId]);
});

it("resumes a paused sequential project on its outstanding receipt, not a new delivery", async () => {
  const { command, tick, sent, status, waitHandoff, restart, store } = await fixture();
  const { id: runId } = await command({ action: "start", requestId: "sequential", name: "Flow", text: "goal",
    steps: [{ instruction: "plan" }, { instruction: "deliver" }] });
  // Seed legacy pre-normalization sequential run record to verify legacy sequential reader compatibility too.
  const key = [...(await store.db.all<{ key: string }>("SELECT key FROM meta WHERE key GLOB ?", [`*:${runId}`]))][0]!.key;
  const saved = JSON.parse((await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))!.value);
  delete saved.run.graph;
  delete saved.run.progress;
  delete saved.run.sequentialOrigin;
  saved.run.sequential = [{ state: "waiting", round: 0 }, { state: "waiting", round: 0 }];
  await store.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(saved), key]);
  await tick(); await tick(); await tick();
  expect(await command({ action: "pause", runId })).toMatchObject({ state: "paused", issue: "manual_pause" });
  restart();
  await tick(); await tick();
  expect(waitHandoff).toHaveBeenCalledTimes(1);
  expect(await command({ action: "resume", runId })).toMatchObject({ id: runId, state: "queued" });
  await tick();
  expect(sent()).toEqual([`handoff_${runId}_0`, `handoff_${runId}_1`]);
  expect(waitHandoff.mock.calls.map(call => call[2].requestId)).toEqual(sent());
  expect(await status(runId)).toMatchObject({ state: "completed" });
});
