import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type ProjectRouterOperation, type ProjectTask } from "../src/client-protocol/project-ledger.js";
import { ProjectLedger, type ProjectLedgerOptions } from "../src/hub/project-ledger.js";
import { HubStore } from "../src/hub/store.js";

let root: string, store: HubStore, ledger: ProjectLedger, options: ProjectLedgerOptions, home: string;
let serial = 0;
const next = () => `fixture_${++serial}`;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "sa2-ledger-"));
  await mkdir(path.join(root, "memory"));
  store = await HubStore.open(root);
  for (const bot of ["sa", "planner", "requirements", "executor", "creator"])
    await store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'deepseek','','')", [bot, bot, "fixture"]);
  home = (await store.createConversation("owner", ["sa"], "Source project", next())).id;
  const ownerHash = createHash("sha256").update(JSON.stringify("owner")).digest("hex");
  await store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`projects:v1:${ownerHash}:fixture`, JSON.stringify({
    id: "fixture", name: "Source project", botId: "sa", conversationId: home, engine: "deepseek", folders: [root],
    memory: path.join(root, "memory"), createdAt: 1, pinned: false, archived: false, framework: "source-v1",
    roles: { planning: "planner", requirement: "requirements", executor: "executor", creator: "creator" },
  })]);
  options = { store, source: async () => ({ hostId: "test_host", hostName: "Test Host" }), stop: vi.fn(async () => undefined),
    prepareWorktree: vi.fn(async ({ task }) => ({ branch: `sa2/${task.id}`, worktree: root, baseCommit: "a".repeat(40) })),
    merge: vi.fn(async () => ({ ok: true, result: "Integration tests passed", verified: true })) };
  ledger = new ProjectLedger(options);
});

afterEach(async () => { await store.db.close(); await rm(root, { recursive: true, force: true }); });

async function ownerText(text: string, delegated = false) {
  return (await store.sendMessage("owner", { conversationId: home, clientMsgId: next(), text, attachments: [],
    ...(delegated ? { botSource: { hostId: "test_host", hostName: "Test Host", botId: "planner", botName: "Planning", requestId: next(), hops: 1 } } : {}),
  })).message.id;
}

const call = (botId: string, conversationId: string, context: string, operation: ProjectRouterOperation, data: Record<string, unknown> = {}, requestId = next()) =>
  ledger.route(botId, conversationId, context, { requestId, operation, data });

it("keeps the owner's exact text, replays identical requests, and rejects conflicting or delegated input", async () => {
  const context = await ownerText("  preserve the wording\n\nexactly  ");
  const send = (title: string, message = context) => call("sa", home, message, "requirement.submit", { title }, "once");
  const receipt = await send("A title");
  expect(receipt).toMatchObject({ requirement: { seq: 1, originalText: "  preserve the wording\n\nexactly  " } });
  expect(await send("A title")).toEqual(receipt);
  await expect(send("Another title")).rejects.toThrow("idempotency_conflict");
  await expect(send("A title", await ownerText("A separate turn"))).rejects.toThrow("idempotency_conflict");
  await expect(call("sa", home, await ownerText("Not owner authored", true), "requirement.submit", { title: "Delegated" }))
    .rejects.toThrow("project_owner_message_required");
  await expect(call("sa", home, context, "requirement.submit", { title: "Model override", text: "forged" })).rejects.toThrow();
  await expect(call("sa", home, context, "spec.save", { spec: "Not the planner" })).rejects.toThrow("project_router_forbidden");
});

async function latestInput(botId: string, conversationId: string) {
  return (await store.db.get<{ id: string }>(`SELECT m.id FROM messages m JOIN deliveries d ON d.message_id=m.id
    WHERE m.conversation_id=? AND d.bot_id=? ORDER BY m.rowid DESC LIMIT 1`, [conversationId, botId]))!.id;
}

async function submit(title: string) {
  const context = await ownerText(title);
  const saved = (await call("sa", home, context, "requirement.submit", { title })).requirement!;
  await ledger.sweep();
  const conversation = saved.planningConversationId!;
  const planning = async (operation: ProjectRouterOperation, data?: Record<string, unknown>) =>
    call("planner", conversation, await latestInput("planner", conversation), operation, data);
  const clarify = async () => {
    const hidden = (await planning("clarify.request", { focus: "Ask one question at a time" })).requirement!.requirementConversationId!;
    return async (text: string) => (await call("requirements", hidden, await latestInput("requirements", hidden), "question.prepare", { text })).question!;
  };
  return { saved, context, planning, clarify };
}

const state = async (context: string) => (await call("sa", home, context, "status")).state!;
const ownerNotices = async () => (await store.db.all<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' ORDER BY rowid", [home]))
  .map(row => (JSON.parse(row.blocks_json) as { text: string }[])[0]!.text);
const workItem = (kind: "write" | "read", num = 1) => ({ kind, title: `Task ${num}`, goal: "Produce a result", acceptance: "Include evidence" });
type Submitted = Awaited<ReturnType<typeof submit>>;
async function dispatch(submitted: Submitted, tasks: ReturnType<typeof workItem>[]) {
  await submitted.planning("spec.save", { spec: "Agreed scope" });
  return submitted.planning("task.dispatch", { expectedRevision: (await state(submitted.context)).revision, tasks });
}

async function reply(task: ProjectTask, status: "complete" | "error" | "streaming", text: string, id?: string) {
  await store.acknowledgeDelivery(task.botId!, task.inputMessageId!);
  return (await store.publishBotMessage(task.botId!, { id, conversationId: task.conversationId!, replyTo: task.inputMessageId!, status,
    blocks: [{ type: "text", text }] })).id;
}

it("presents all rounds in requirement sequence and requires planning review after decisions", async () => {
  const first = await submit("First request");
  const second = await submit("Second request");
  const askSecond = await second.clarify();
  const b1 = await askSecond("B1");
  await ledger.sweep();
  expect(await ownerNotices()).toEqual([]);
  const askFirst = await first.clarify();
  const a1 = await askFirst("A1");
  await ledger.sweep();
  expect(await ownerNotices()).toEqual(["需求 A · 第 1 问\nA1"]);
  await expect(call("sa", home, first.context, "answer.submit", { questionId: a1.id })).rejects.toThrow("project_question_not_awaiting_answer");
  await expect(call("sa", home, await ownerText("Not from the owner", true), "answer.submit", { questionId: a1.id })).rejects.toThrow("project_owner_message_required");
  await expect(call("sa", home, await ownerText("  A's answer  "), "answer.submit", { questionId: a1.id }))
    .resolves.toMatchObject({ question: { status: "answered", answer: "  A's answer  " } });
  await ledger.sweep();
  expect(await ownerNotices()).toHaveLength(1);
  const a2 = await askFirst("A2");
  await ledger.sweep();
  expect(await ownerNotices()).toEqual(["需求 A · 第 1 问\nA1", "需求 A · 第 2 问\nA2"]);
  await call("sa", home, await ownerText("Finish A"), "answer.submit", { questionId: a2.id });
  await first.planning("decision.record", { text: "Use the first option" });
  await first.planning("spec.save", { spec: "Approved scope for A" });
  await ledger.sweep();
  expect((await state(first.context)).questions.find(question => question.id === b1.id)?.status).toBe("prepared");
  expect(await ownerNotices()).toHaveLength(2);
  await expect(first.planning("question.review", { keep: [b1.id], withdraw: [] })).rejects.toThrow();
  await second.planning("question.review", { keep: [b1.id], withdraw: [] });
  await ledger.sweep();
  expect((await ownerNotices()).at(-1)).toBe("需求 B · 第 1 问\nB1");
  await expect(second.planning("memory.read")).resolves.toMatchObject({ memory: {
    specs: [{ requirementId: first.saved.id, spec: "Approved scope for A" }], decisions: [{ text: "Use the first option" }],
  } });
  expect(await readFile(path.join(root, "memory", "SOURCE-LEDGER.md"), "utf8")).toContain("Use the first option");
});

it("releases the slot on park without letting a resumed requirement interrupt the next one", async () => {
  const first = await submit("First");
  const second = await submit("Second");
  const askFirst = await first.clarify();
  const askSecond = await second.clarify();
  const a1 = await askFirst("A1");
  await ledger.sweep();
  const firstConversation = (await state(first.context)).requirements[0]?.requirementConversationId;
  await call("sa", home, await ownerText("Answer to A"), "answer.submit", { questionId: a1.id });
  const a2 = await askFirst("A2");
  const b1 = await askSecond("B1");
  await ledger.sweep();
  const park = await ownerText("Park first");
  await call("sa", home, park, "requirement.park", { requirementId: first.saved.id });
  await ledger.sweep();
  expect((await state(park)).questions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: a2.id, status: "withdrawn" }), expect.objectContaining({ id: b1.id, status: "asked" }),
  ]));
  await call("sa", home, await ownerText("Resume first"), "requirement.resume", { requirementId: first.saved.id });
  await call("sa", home, await ownerText("Answer to B"), "answer.submit", { questionId: b1.id });
  const askResumed = await first.clarify();
  await askResumed("A3");
  await askSecond("B2");
  await ledger.sweep();
  expect((await ownerNotices()).at(-1)).toBe("需求 B · 第 2 问\nB2");
  expect(firstConversation).toBeDefined();
  expect((await state(park)).requirements[0]?.requirementConversationId).toBe(firstConversation);
});

it("rejects stale dispatch with current state and atomically queues a fresh dispatch once", async () => {
  const submitted = await submit("Work");
  const ready = await submitted.planning("spec.save", { spec: "Scope" });
  await submitted.planning("decision.record", { text: "New fact" });
  const plan = await latestInput("planner", submitted.saved.planningConversationId!);
  const send = (requestId: string, expectedRevision: number) => call("planner", submitted.saved.planningConversationId!, plan, "task.dispatch",
    { expectedRevision, tasks: [workItem("read")] }, requestId);
  const stale = await send("stale", ready.revision);
  expect(stale).toMatchObject({ ok: false, code: "stale_revision", state: { revision: ready.revision + 1, tasks: [] } });
  const queued = await send("fresh", stale.revision);
  expect(queued).toMatchObject({ ok: true, tasks: [{ status: "queued", attempts: 0 }] });
  expect(await send("fresh", stale.revision)).toEqual(queued);
  expect(await send("stale", ready.revision)).toEqual(stale);
  expect((await state(submitted.context)).tasks).toHaveLength(1);
});

it("caps task starts at four, backfills a freed slot, and posts results during clarification", async () => {
  const work = await submit("Clear work");
  await dispatch(work, Array.from({ length: 6 }, (_, index) => workItem("read", index + 1)));
  const unclear = await submit("Unclear work");
  const question = await (await unclear.clarify())("What matters most?");
  await ledger.sweep();
  const running = (await state(work.context)).tasks;
  expect(running.map(task => task.status)).toEqual(["working", "working", "working", "working", "queued", "queued"]);
  expect(new Set(running.slice(0, 4).map(task => task.conversationId)).size).toBe(4);
  expect(options.prepareWorktree).not.toHaveBeenCalled();
  expect((await store.conversations("owner", { hidden: false })).map(conversation => conversation.id)).toEqual([home]);
  await reply(running[0]!, "complete", "Read-only findings");
  await ledger.sweep();
  const updated = await state(work.context);
  expect(updated.tasks.map(task => task.status)).toEqual(["done", "working", "working", "working", "working", "queued"]);
  expect(updated.tasks[0]).toMatchObject({ result: "未经独立验收\n\nRead-only findings", verified: false });
  expect(updated.questions.find(item => item.id === question.id)?.status).toBe("asked");
  expect(await ownerNotices()).toEqual(["需求 B · 第 1 问\nWhat matters most?", expect.stringContaining("Read-only findings")]);
});

it("recovers from a reopened database, reuses the task conversation, and notifies once after three failures", async () => {
  const submitted = await submit("Retry work");
  await dispatch(submitted, [workItem("write")]);
  await ledger.sweep();
  let task = (await state(submitted.context)).tasks[0]!;
  const conversation = task.conversationId;
  const inputIds = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(task).toMatchObject({ status: "working", attempts: attempt, conversationId: conversation });
    inputIds.push(task.inputMessageId);
    await reply(task, "error", `Attempt ${attempt} failed`);
    if (attempt === 1) {
      await store.db.close();
      store = await HubStore.open(root);
      options = { ...options, store };
      ledger = new ProjectLedger(options);
    }
    await ledger.sweep();
    task = (await state(submitted.context)).tasks[0]!;
  }
  expect(new Set(inputIds).size).toBe(3);
  expect(options.prepareWorktree).toHaveBeenCalledTimes(1);
  expect(task).toMatchObject({ status: "needs_decision", attempts: 3, verified: false });
  await ledger.sweep();
  expect(await ownerNotices()).toEqual([expect.stringContaining("Needs an owner decision after 3 attempts")]);
});

it("keeps merge requests pending until separately accepted by the owner", async () => {
  const submitted = await submit("Write work");
  await dispatch(submitted, [workItem("write")]);
  await ledger.sweep();
  const task = (await state(submitted.context)).tasks[0]!;
  await reply(task, "complete", "Prepared changes; I verified them myself");
  await ledger.sweep();
  const request = { taskIds: [task.id] };
  await expect(call("sa", home, await ownerText("Delegated merge", true), "merge.request", request)).rejects.toThrow("project_owner_message_required");
  const result = await call("sa", home, await ownerText("  Merge the task, please.  "), "merge.request", request);
  expect(result.approval).toMatchObject({ originalText: "  Merge the task, please.  ", taskIds: [task.id] });
  await ledger.sweep();
  expect((await state(submitted.context)).tasks).toHaveLength(1);
  expect(options.merge).not.toHaveBeenCalled();
  await expect(ledger.acceptMerge("sa", "fixture", result.approval!.id)).rejects.toThrow("owner_required");
  const accepted = await ledger.acceptMerge("owner", "fixture", result.approval!.id);
  expect(accepted).toMatchObject({ kind: "merge", status: "queued" });
  expect(await ledger.acceptMerge("owner", "fixture", result.approval!.id)).toEqual(accepted);
  await ledger.sweep();
  expect((await state(submitted.context)).tasks.find(item => item.id === accepted.id)).toMatchObject({ status: "done", verified: true, result: "Integration tests passed" });
  expect(options.merge).toHaveBeenCalledTimes(1);
});

it("cancels queued work but waits for terminal evidence on a running stop", async () => {
  const submitted = await submit("Stop work");
  await dispatch(submitted, Array.from({ length: 5 }, (_, index) => workItem("read", index + 1)));
  await ledger.sweep();
  const [running] = (await state(submitted.context)).tasks;
  const response = await reply(running!, "streaming", "Still running");
  const stop = await ownerText("Stop this requirement");
  await call("sa", home, stop, "stop.request", { requirementId: submitted.saved.id });
  await ledger.sweep();
  expect(options.stop).toHaveBeenCalledWith(running!.botId, running!.conversationId, running!.inputMessageId);
  expect((await state(stop)).tasks.map(task => task.status)).toEqual(["working", "cancelled", "cancelled", "cancelled", "cancelled"]);
  await reply(running!, "complete", "Stopped", response);
  await ledger.sweep();
  const stopped = await state(stop);
  expect(stopped.requirements[0]?.status).toBe("cancelled");
  expect(stopped.tasks.map(task => task.status)).toEqual(Array(5).fill("cancelled"));
});

it("keeps an undeliverable result through restart and publishes it once after unarchiving", async () => {
  const submitted = await submit("Archive work");
  await dispatch(submitted, [workItem("read")]);
  await ledger.sweep();
  const [task] = (await state(submitted.context)).tasks;
  await store.updateConversation("owner", home, { archived: true });
  await reply(task!, "complete", "Durable result");
  await ledger.sweep();
  expect(await ownerNotices()).toEqual([]);
  await store.db.close();
  store = await HubStore.open(root);
  ledger = new ProjectLedger({ ...options, store });
  await store.updateConversation("owner", home, { archived: false });
  await ledger.sweep();
  await ledger.sweep();
  expect((await state(submitted.context)).tasks[0]).toMatchObject({ status: "done" });
  expect(await ownerNotices()).toEqual([expect.stringContaining("Durable result")]);
});

it("runs one approved merge at a time and keeps other task slots available", async () => {
  const submitted = await submit("Integrate work");
  await dispatch(submitted, [workItem("write", 1), workItem("write", 2)]);
  await ledger.sweep();
  const [first, second] = (await state(submitted.context)).tasks;
  await reply(first!, "complete", "First branch");
  await reply(second!, "complete", "Second branch");
  await ledger.sweep();
  for (const item of [first!, second!]) {
    const pending = await call("sa", home, await ownerText(`Please merge ${item.title}`), "merge.request", { taskIds: [item.id] });
    await ledger.acceptMerge("owner", "fixture", pending.approval!.id);
  }
  const plan = await state(submitted.context);
  await submitted.planning("task.dispatch", { expectedRevision: plan.revision, tasks: [workItem("read", 3)] });
  let release!: () => void;
  const blocker = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const merging = new Promise<void>(resolve => { started = resolve; });
  vi.mocked(options.merge).mockImplementationOnce(async () => {
    await store.db.serial(async () => undefined);
    started();
    await blocker;
    return { ok: true, result: "First merge done" };
  });
  const sweeping = ledger.sweep();
  try {
    await merging;
    await ledger.sweep();
    const tasks = (await state(submitted.context)).tasks.slice(2);
    expect(tasks.map(task => [task.kind, task.status])).toEqual([["merge", "working"], ["merge", "queued"], ["read", "working"]]);
    expect(options.merge).toHaveBeenCalledTimes(1);
  } finally { release(); await sweeping; }
  await ledger.sweep();
  expect(options.merge).toHaveBeenCalledTimes(2);
});

it("does not opt an old project into the ledger or bump its schema version", async () => {
  await store.db.run("UPDATE meta SET value=json_remove(value,'$.framework','$.roles') WHERE key GLOB 'projects:v1:*'");
  const input = await ownerText("Existing project conversation");
  await expect(call("sa", home, input, "status")).rejects.toThrow("source_project_not_found");
  await ledger.sweep();
  expect(await latestInput("sa", home)).toBe(input);
  expect(await store.db.get("SELECT value FROM meta WHERE key='schema_version'")).toEqual({ value: "29" });
  expect(await store.db.get("SELECT 1 FROM sa2_projects")).toBeUndefined();
});
