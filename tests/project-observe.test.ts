import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { blocksText } from "../src/client-protocol/index.js";
import {
  projectBotCommandSchema,
  projectObserveSchema,
  projectSchema,
  type Project,
} from "../src/client-protocol/projects.js";
import {
  AgentWorkflows,
  filterNewObserveSuggestions,
  formatObserveSuggestionMessage,
  OBSERVE_SUGGESTION_HISTORY_LIMIT,
  observeSuggestionTitleHash,
  parseObserveSuggestions,
  PROJECT_OBSERVE_PASS_TIMEOUT_MS,
} from "../src/hub/agent-workflow.js";
import { messageHostId, type BotMessages } from "../src/hub/bot-messages.js";
import { HubDatabase } from "../src/hub/database.js";
import { writeDeviceCapabilitiesInTransaction } from "../src/hub/local-controller.js";
import { Projects } from "../src/hub/projects.js";
import { HubStore } from "../src/hub/store.js";

const guard = async () => {};
const host = messageHostId("local");
const ownerKey = createHash("sha256").update(JSON.stringify("owner")).digest("hex");
const projectId = "prj_0123456789abcdef0123456789abcdef";
const INITIAL_NOW = 1_767_225_600_000;

const suggestion = (title: string, why = "因为值得处理", proposedPlan = "补上遗漏的检查") => ({ title, why, proposedPlan });

async function observeFixture(options: { project?: Partial<Project> } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-observe-"));
  const db = await HubDatabase.open(root);
  onTestFinished(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  const store = new HubStore(db);
  await db.run("INSERT INTO users VALUES('owner','Owner','owner')");
  await db.run("INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES('owner_app','owner','Owner App','ios','pk_owner_app',0,1,1)");
  await writeDeviceCapabilitiesInTransaction(db, { id: "owner_app", publicKey: "pk_owner_app", pairing: true, controller: false, interactiveDecision: true, source: "interactive-pairing" });
  await db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('source','SuperAgent','fixture',1),('worker','Worker','fixture',1),('reviewer','Reviewer','fixture',1)");
  const managed = (botId: string, name: string) => JSON.stringify({ requestId: `managed_${botId}`, name, engine: "codex", model: "", effort: "", permission: "normal", workspace: "" });
  await db.run("INSERT INTO managed_bots VALUES('worker','owner','managed_worker',?),('reviewer','owner','managed_reviewer',?)", [managed("worker", "Worker"), managed("reviewer", "Reviewer")]);
  const conversationId = (await store.createConversation("owner", ["source"], "Project", "create")).id;
  const project: Project = {
    id: projectId, name: "Project", botId: "source", executorId: "worker", conversationId,
    engine: "codex", folders: [root], memory: root, pinned: false, archived: false, createdAt: 1,
    approvalBotId: "reviewer", approvalMode: "auto", workers: [{ id: "worker", name: "Worker", approval: false }, { id: "reviewer", name: "Reviewer", approval: false }],
    ...options.project,
  };
  await db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`projects:v1:${ownerKey}:${project.id}`, JSON.stringify(project)]);

  let now = INITIAL_NOW;
  let counter = 0;
  type Trace = { targetConversationId: string; targetMessageId: string; targetBotId: string; targetHostId: string; sentAt: number };
  const traces = new Map<string, Trace>();
  const handoff = vi.fn<BotMessages["handoff"]>(async (_owner, _conversation, input, _guard, _title, priorRequest) => {
    const previous = priorRequest ? traces.get(priorRequest) : undefined;
    let targetConversationId = previous?.targetBotId === input.targetBotId ? previous.targetConversationId : undefined;
    if (!targetConversationId) {
      counter += 1;
      const created = await store.createConversation("owner", [input.targetBotId], `观察模式 · ${project.name}`, `observe_chat_${counter}`, { origin: "project-node" });
      targetConversationId = created.id;
    }
    counter += 1;
    const messageId = `msg_observe_prompt_${counter}`;
    await db.run(
      "INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,client_msg_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      [messageId, targetConversationId, "owner", "user", JSON.stringify([{ type: "text", text: input.text }]), "complete", 1, `observe_prompt_${counter}`, now],
    );
    traces.set(input.requestId, { targetConversationId, targetMessageId: messageId, targetBotId: input.targetBotId, targetHostId: input.targetHostId, sentAt: now });
    return {
      conversationId: targetConversationId, requestId: input.requestId, hostId: input.targetHostId, hostName: "Local",
      botId: input.targetBotId, botName: input.targetBotId, conversationName: "观察", messageId,
      duplicate: false, status: "queued",
    } as never;
  });
  const waitHandoff = vi.fn<BotMessages["waitHandoff"]>().mockResolvedValue({ status: "pending", text: "" });
  const interruptHandoff = vi.fn<BotMessages["interruptHandoff"]>();
  const findHandoffReceipt = vi.fn(async (_owner: string, _conversation: string, _source: string, requestId: string) => {
    const trace = traces.get(requestId);
    return trace ? { ...trace } : undefined;
  });
  const stopTurn = vi.fn().mockResolvedValue({ stopped: true });
  const messages = {
    trustedWorkspace: true,
    handoffGuard: () => guard,
    handoff,
    waitHandoff,
    findHandoffReceipt,
    interruptHandoff,
  } as unknown as BotMessages;
  const workflows = new AgentWorkflows(store, messages, guard, () => now, stopTurn, undefined, undefined, undefined, host);
  const tick = async (advanceMs = 1000) => { now += advanceMs; await workflows.tick(); };
  const advance = (ms: number) => { now += ms; };
  const visible = async (conversation = conversationId) => (await store.listMessages("owner", conversation)).messages;
  const observePasses = () => db.all<{ key: string; value: string }>("SELECT key,value FROM meta WHERE key GLOB 'project-observe-pass:v1:*'");
  const auditRows = () => db.all<{ kind: string; actor: string | null; detail_json: string }>("SELECT kind,actor,detail_json FROM audit_log");
  const removePasses = () => db.run("DELETE FROM meta WHERE key GLOB 'project-observe-pass:v1:*'");
  const addObserverReply = async (requestId: string, text: string, journalEntries: Array<Record<string, unknown>> = []) => {
    const trace = traces.get(requestId);
    if (!trace) throw new Error("missing trace for " + requestId);
    const reply = await store.publishBotMessage(trace.targetBotId, {
      conversationId: trace.targetConversationId,
      replyTo: trace.targetMessageId,
      blocks: [{ type: "text", text }],
    });
    for (const [index, payload] of journalEntries.entries()) {
      await db.run(
        "INSERT INTO run_journal(message_id,bot_id,conversation_id,run_id,seq,revision,payload,updated_at) VALUES(?,?,?,?,?,1,?,?)",
        [reply.id, trace.targetBotId, trace.targetConversationId, `jr_${reply.id}`, index + 1, JSON.stringify(payload), now + 10],
      );
    }
    return reply.id;
  };
  const setOnline = (botId: string, online: boolean) => db.run("UPDATE bots SET online=? WHERE id=?", [online ? 1 : 0, botId]);
  return {
    root, db, store, project, conversationId, workflows, handoff, waitHandoff, stopTurn, findHandoffReceipt, traces,
    tick, advance, visible, observePasses, auditRows, removePasses, addObserverReply, setOnline,
    setWait: (value: { status: "pending" | "completed" | "failed" | "cancelled"; text: string; attention?: unknown; truncated?: boolean }) =>
      waitHandoff.mockResolvedValue(value as never),
  };
}

it("validates the per-project observe setting and project command schema", () => {
  expect(projectObserveSchema.parse({ enabled: true })).toEqual({ enabled: true, intervalMinutes: 120 });
  expect(projectObserveSchema.parse({ enabled: false, botId: "worker", intervalMinutes: 30 }).intervalMinutes).toBe(30);
  expect(projectObserveSchema.safeParse({ enabled: true, intervalMinutes: 29 }).success).toBe(false);
  expect(projectObserveSchema.safeParse({ enabled: true, botId: "", intervalMinutes: 60 }).success).toBe(false);
  expect(projectObserveSchema.safeParse({ enabled: true, intervalMinutes: 60, lastRunAt: -1 }).success).toBe(false);

  const base: Project = {
    id: projectId, name: "Project", botId: "source", conversationId: "chat", engine: "codex",
    folders: ["/tmp/project"], memory: "/tmp/memory", pinned: false, archived: false, createdAt: 1,
  };
  expect(projectSchema.parse(base).observe).toBeUndefined();
  expect(projectSchema.parse({ ...base, observe: { enabled: true, botId: "worker", intervalMinutes: 45 } }).observe)
    .toEqual({ enabled: true, botId: "worker", intervalMinutes: 45 });
  expect(projectSchema.safeParse({ ...base, observe: { enabled: true, intervalMinutes: 5 } }).success).toBe(false);

  expect(projectBotCommandSchema.parse({ action: "observe", enabled: true, botId: null, intervalMinutes: 60 }))
    .toEqual({ action: "observe", enabled: true, botId: null, intervalMinutes: 60 });
  expect(projectBotCommandSchema.parse({ action: "observe", enabled: false })).toEqual({ action: "observe", enabled: false });
  expect(projectBotCommandSchema.safeParse({ action: "observe", enabled: true, intervalMinutes: 29 }).success).toBe(false);
  expect(projectBotCommandSchema.safeParse({ action: "observe", enabled: true, lastRunAt: 10 }).success).toBe(false);
});

it("persists observe settings through the project command API with owner validation and default observer resolution", async () => {
  const f = await observeFixture();
  const projects = new Projects(f.store, f.root);
  const manager = {} as never;
  const changed = await projects.worker("owner", f.project, projectBotCommandSchema.parse({ action: "observe", enabled: true }), manager, guard, { deviceId: "owner_app" });
  expect(changed.observe).toEqual({ enabled: true, intervalMinutes: 120 });
  expect((await projects.get("owner", f.project.id, guard)).observe).toEqual({ enabled: true, intervalMinutes: 120 });

  const explicit = await projects.worker("owner", f.project, projectBotCommandSchema.parse({ action: "observe", enabled: true, botId: "worker", intervalMinutes: 45 }), manager, guard, { deviceId: "owner_app" });
  expect(explicit.observe).toEqual({ enabled: true, botId: "worker", intervalMinutes: 45 });
  const reviewer = await projects.worker("owner", f.project, projectBotCommandSchema.parse({ action: "observe", enabled: true, botId: "reviewer", intervalMinutes: 30 }), manager, guard, { deviceId: "owner_app" });
  expect(reviewer.observe).toEqual({ enabled: true, botId: "reviewer", intervalMinutes: 30 });

  await expect(projects.worker("owner", f.project, { action: "observe", enabled: true, botId: "source" }, manager, guard, { deviceId: "owner_app" }))
    .rejects.toMatchObject({ code: "project_bot_not_found", status: 409 });
  await expect(projects.worker("owner", f.project, { action: "observe", enabled: true, botId: "missing" }, manager, guard, { deviceId: "owner_app" }))
    .rejects.toMatchObject({ code: "project_bot_not_found", status: 409 });
  await expect(projects.worker("owner", f.project, { action: "observe", enabled: true }, manager, guard, { deviceId: "owner_app", botProvenance: true }))
    .rejects.toMatchObject({ status: 403 });
  await expect(projects.worker("owner", f.project, { action: "observe", enabled: true }, manager, guard))
    .rejects.toMatchObject({ status: 403 });

  await f.db.run("UPDATE meta SET value=json_set(value,'$.observe.lastRunAt',1234) WHERE key=?", [`projects:v1:${ownerKey}:${f.project.id}`]);
  const cleared = await projects.worker("owner", f.project, { action: "observe", enabled: false, botId: null }, manager, guard, { deviceId: "owner_app" });
  expect(cleared.observe).toEqual({ enabled: false, intervalMinutes: 30, lastRunAt: 1234 });
});

it("runs at most one observe pass per interval, defaults the observer to the reviewer or executor, and delivers numbered SA suggestions without auto-starting work", async () => {
  const f = await observeFixture({ project: { observe: { enabled: true, intervalMinutes: 30 } } });
  await f.tick();
  expect(f.handoff).toHaveBeenCalledOnce();
  const call = f.handoff.mock.calls[0]!;
  expect(call[2]).toMatchObject({ sourceBotId: "source", targetBotId: "reviewer", targetHostId: host });
  expect(call[4]).toBe("观察模式 · Project");
  expect(call[2].text).toContain("[内部任务 · 观察模式 · 只读]");
  expect(call[2].text).toContain(f.root);
  expect(call[2].text).toContain("严格 JSON 数组");
  expect(call[2].text).toContain("最多 5 项");
  expect(call[2].text).toContain("禁止编辑、创建或删除文件");
  const pass = (await f.observePasses())[0]!;
  const started = JSON.parse(pass.value) as { requestId: string; targetMessageId: string; targetConversationId: string };
  expect(JSON.parse((await f.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [`projects:v1:${ownerKey}:${projectId}`]))!.value).observe.lastRunAt)
    .toBe(INITIAL_NOW + 1000);
  // The hidden prompt is a queued Bot turn but never shown to the owner.
  const promptRow = await f.db.get<{ id: string }>("SELECT id FROM messages WHERE id=?", [started.targetMessageId]);
  expect(promptRow).toBeDefined();
  expect(await f.db.get("SELECT 1 FROM message_deletions WHERE user_id='owner' AND message_id=?", [started.targetMessageId])).toBeDefined();
  expect((await f.visible(started.targetConversationId)).some(message => message.id === started.targetMessageId)).toBe(false);

  // A pending pass never overlaps: another tick only polls.
  await f.tick(5000);
  expect(f.handoff).toHaveBeenCalledOnce();
  expect(f.waitHandoff).toHaveBeenCalledOnce();

  const payload = JSON.stringify([suggestion("补充缺失的单测"), suggestion("清理过时的 TODO 注释", "TODO 已过期", "整理或关闭这些 TODO")]);
  await f.addObserverReply(started.requestId, payload);
  f.setWait({ status: "completed", text: payload });
  await f.tick();
  expect(await f.observePasses()).toHaveLength(0);
  const messages = await f.visible();
  const delivered = messages.filter(message => blocksText(message.blocks).includes("我观察到可以做的事（未执行）"));
  expect(delivered).toHaveLength(1);
  const text = blocksText(delivered[0]!.blocks);
  expect(text).toContain("1. 补充缺失的单测");
  expect(text).toContain("2. 清理过时的 TODO 注释");
  expect(text).toContain("建议方案：补上遗漏的检查");
  expect(text).toContain("回复编号即可让我安排。");
  expect(delivered[0]!).toMatchObject({ authorId: "source", authorType: "bot" });
  expect((delivered[0]!.blocks[0] as { silent?: boolean }).silent).not.toBe(true);
  // Nothing auto-started: no workflow run meta was created.
  expect(await f.db.all("SELECT key FROM meta WHERE key GLOB 'agent-workflow:conversation:*'")).toEqual([]);

  // Within the interval nothing new starts.
  await f.tick(25 * 60_000);
  expect(f.handoff).toHaveBeenCalledOnce();
  // After the interval a second pass starts; the same suggestion is de-duplicated and posts nothing new.
  await f.tick(6 * 60_000);
  expect(f.handoff).toHaveBeenCalledTimes(2);
  const secondCall = f.handoff.mock.calls[1]!;
  expect(secondCall[2].requestId).not.toBe(call[2].requestId);
  // Reuses the same dedicated observer chat through the anchor request.
  const pass2 = JSON.parse((await f.observePasses())[0]!.value) as { requestId: string };
  await f.addObserverReply(pass2.requestId, payload);
  f.setWait({ status: "completed", text: payload });
  await f.tick();
  expect((await f.visible()).filter(message => blocksText(message.blocks).includes("我观察到可以做的事（未执行）"))).toHaveLength(1);
  expect(f.handoff.mock.calls[1]![5]).toBe(call[2].requestId);

  // A new suggestion in a third pass notifies once.
  await f.tick(31 * 60_000);
  expect(f.handoff).toHaveBeenCalledTimes(3);
  const pass3 = JSON.parse((await f.observePasses())[0]!.value) as { requestId: string };
  const next = JSON.stringify([suggestion("补充缺失的单测"), suggestion("更新依赖锁定文件")]);
  await f.addObserverReply(pass3.requestId, next);
  f.setWait({ status: "completed", text: next });
  await f.tick();
  const afterThird = (await f.visible()).filter(message => blocksText(message.blocks).includes("我观察到可以做的事（未执行）"));
  expect(afterThird).toHaveLength(2);
  const thirdMessage = afterThird.find(message => blocksText(message.blocks).includes("更新依赖锁定文件"));
  expect(thirdMessage).toBeDefined();
  expect(blocksText(thirdMessage!.blocks)).toContain("1. 更新依赖锁定文件");
  expect(blocksText(thirdMessage!.blocks)).not.toContain("补充缺失的单测");
});

it("uses the executor when there is no reviewer, honors an explicit observer override, skips running workflows and offline observers", async () => {
  const f = await observeFixture({ project: { approvalBotId: undefined, workers: [{ id: "worker", name: "Worker", approval: false }], observe: { enabled: true, intervalMinutes: 30 } } });
  await f.tick();
  expect(f.handoff.mock.calls[0]![2].targetBotId).toBe("worker");
  f.setWait({ status: "completed", text: "[]" });
  await f.tick();
  expect(await f.observePasses()).toHaveLength(0);
  expect((await f.visible()).some(message => blocksText(message.blocks).includes("我观察到可以做的事"))).toBe(false);

  await f.setOnline("worker", false);
  await f.tick(31 * 60_000);
  expect(f.handoff).toHaveBeenCalledOnce();
  await f.setOnline("worker", true);

  // A running workflow blocks the next pass.
  const runningKey = `agent-workflow:conversation:${f.conversationId}:flow_running`;
  await f.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [runningKey, JSON.stringify({
    run: { id: "flow_running", state: "queued", ownerId: "owner", revision: 1, step: 0, text: "goal", queued: true,
      config: { name: "Running", sourceBotId: "source", steps: [{ instruction: "work", targetHostId: host, targetBotId: "worker" }] } },
  })]);
  await f.tick(31 * 60_000);
  expect(f.handoff).toHaveBeenCalledOnce();
  await f.db.run("UPDATE meta SET value=json_set(value,'$.run.state','completed') WHERE key=?", [runningKey]);
  f.setWait({ status: "pending", text: "" });
  await f.tick();
  expect(f.handoff).toHaveBeenCalledTimes(2);

  // Explicit override picks another project worker.
  await f.removePasses();
  const projectKey = `projects:v1:${ownerKey}:${projectId}`;
  const stored = JSON.parse((await f.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [projectKey]))!.value) as Project;
  stored.workers = [...stored.workers ?? [], { id: "reviewer", name: "Reviewer", approval: false }];
  stored.observe = { enabled: true, intervalMinutes: 30, botId: "reviewer", lastRunAt: 0 };
  await f.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(stored), projectKey]);
  await f.setOnline("reviewer", true);
  await f.tick();
  expect(f.handoff.mock.calls.at(-1)![2].targetBotId).toBe("reviewer");
});

it("validates observer suggestion JSON strictly and de-duplicates by title hash against the previous 20 suggestions", () => {
  expect(parseObserveSuggestions(JSON.stringify([suggestion("A"), suggestion("B")]))).toEqual([suggestion("A"), suggestion("B")]);
  expect(parseObserveSuggestions("```json\n" + JSON.stringify([suggestion("A")]) + "\n```")).toEqual([suggestion("A")]);
  expect(parseObserveSuggestions("[]")).toEqual([]);
  expect(parseObserveSuggestions("好的，建议如下：" + JSON.stringify([suggestion("A")]))).toBeUndefined();
  expect(parseObserveSuggestions(JSON.stringify({ title: "A", why: "B", proposedPlan: "C" }))).toBeUndefined();
  expect(parseObserveSuggestions(JSON.stringify([{ title: "A", why: "B" }]))).toBeUndefined();
  expect(parseObserveSuggestions(JSON.stringify([{ ...suggestion("A"), extra: "x" }]))).toBeUndefined();
  expect(parseObserveSuggestions(JSON.stringify([{ title: "  ", why: "B", proposedPlan: "C" }]))).toBeUndefined();
  expect(parseObserveSuggestions(JSON.stringify(Array.from({ length: 6 }, (_, index) => suggestion(`S${index}`))))).toBeUndefined();

  expect(observeSuggestionTitleHash("  Clean   TODO ")).toBe(observeSuggestionTitleHash("clean todo"));
  const previous = Array.from({ length: OBSERVE_SUGGESTION_HISTORY_LIMIT }, (_, index) => observeSuggestionTitleHash(`旧建议 ${index}`));
  const fresh = filterNewObserveSuggestions([suggestion("旧建议 0"), suggestion("旧建议 19"), suggestion("新建议"), suggestion("新建议")], previous);
  expect(fresh.map(item => item.title)).toEqual(["新建议"]);
  // Only the most recent 20 hashes block a suggestion.
  const withEvicted = [observeSuggestionTitleHash("被遗忘"), ...previous];
  expect(filterNewObserveSuggestions([suggestion("被遗忘")], withEvicted).map(item => item.title)).toEqual(["被遗忘"]);
  expect(formatObserveSuggestionMessage([suggestion("A", "原因", "方案")]))
    .toBe("我观察到可以做的事（未执行）\n\n1. A\n   原因\n   建议方案：方案\n\n回复编号即可让我安排。");
});

it("discards the pass and logs it when the observer writes, asks a question, returns invalid JSON, or times out", async () => {
  const f = await observeFixture({ project: { observe: { enabled: true, intervalMinutes: 30 } } });
  await f.tick();
  const started = JSON.parse((await f.observePasses())[0]!.value) as { requestId: string };
  const payload = JSON.stringify([suggestion("A")]);
  await f.addObserverReply(started.requestId, payload, [
    { kind: "tool", status: "done", name: "Write", input: JSON.stringify({ file_path: "notes.md", content: "x" }) },
  ]);
  f.setWait({ status: "completed", text: payload });
  await f.tick();
  expect(await f.observePasses()).toHaveLength(0);
  expect((await f.visible()).some(message => blocksText(message.blocks).includes("我观察到可以做的事"))).toBe(false);
  const discarded = (await f.auditRows()).filter(row => row.kind === "project.observe-discarded");
  expect(discarded).toHaveLength(1);
  expect(JSON.parse(discarded[0]!.detail_json)).toMatchObject({ projectId, reason: "read_only_violation" });

  // Invalid JSON drops the pass.
  await f.db.run("UPDATE meta SET value=json_set(value,'$.observe.lastRunAt',0) WHERE key=?", [`projects:v1:${ownerKey}:${projectId}`]);
  await f.tick();
  const invalidPass = JSON.parse((await f.observePasses())[0]!.value) as { requestId: string };
  await f.addObserverReply(invalidPass.requestId, "我觉得可以加个测试");
  f.setWait({ status: "completed", text: "我觉得可以加个测试" });
  await f.tick();
  expect(await f.observePasses()).toHaveLength(0);
  expect((await f.auditRows()).some(row => row.kind === "project.observe-discarded" && JSON.parse(row.detail_json).reason === "invalid_json")).toBe(true);

  // A question/approval card waiting on the observer discards the pass.
  await f.db.run("UPDATE meta SET value=json_set(value,'$.observe.lastRunAt',0) WHERE key=?", [`projects:v1:${ownerKey}:${projectId}`]);
  await f.tick();
  f.setWait({ status: "pending", text: "", attention: { messageId: "card", version: 1 } });
  await f.tick();
  expect(await f.observePasses()).toHaveLength(0);
  expect((await f.auditRows()).some(row => row.kind === "project.observe-discarded" && JSON.parse(row.detail_json).reason === "question")).toBe(true);

  // A pass that never answers times out.
  await f.db.run("UPDATE meta SET value=json_set(value,'$.observe.lastRunAt',0) WHERE key=?", [`projects:v1:${ownerKey}:${projectId}`]);
  f.setWait({ status: "pending", text: "" });
  await f.tick();
  expect(await f.observePasses()).toHaveLength(1);
  await f.tick(PROJECT_OBSERVE_PASS_TIMEOUT_MS);
  expect(await f.observePasses()).toHaveLength(0);
  expect((await f.auditRows()).some(row => row.kind === "project.observe-discarded" && JSON.parse(row.detail_json).reason === "timeout")).toBe(true);
});
