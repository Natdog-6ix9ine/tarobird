import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Block, HubEvent } from "../src/client-protocol/index.js";
import { parseProjectBotDraft } from "../src/client-protocol/bot-draft.js";
import { type ProjectRouterOperation, type ProjectTask } from "../src/client-protocol/project-ledger.js";
import { projectCreatorExample, projectTaskRules } from "../src/hub/project-framework-personas.js";
import { ProjectGitError } from "../src/hub/project-git.js";
import { ledgerCard } from "../src/hub/project-ledger-cards.js";
import type { ProjectLedgerGit } from "../src/hub/project-ledger-git.js";
import { assistantBotId } from "../src/hub/assistant-identity.js";
import { ProjectLedger, type ProjectLedgerOptions } from "../src/hub/project-ledger.js";
import { HubStore } from "../src/hub/store.js";

let root: string, store: HubStore, ledger: ProjectLedger, options: ProjectLedgerOptions, home: string;
let serial = 0;
const next = () => `fixture_${++serial}`;
const base = "a".repeat(40), mergeCommit = "b".repeat(40);
const integrated = (task: ProjectTask) => ({ status: "ready" as const, worktree: path.join(root, `merge-${task.id}`), baseBranch: "main", baseCommit: base, mergeCommit, mergedBranches: [] });
const mockGit = () => ({
  prepare: vi.fn<ProjectLedgerGit["prepare"]>(async ({ task }) => ({ branch: `sa2/${task.id}`, worktree: root, baseCommit: base })),
  commit: vi.fn<ProjectLedgerGit["commit"]>(async () => ({ commits: [{ hash: mergeCommit, subject: "Task" }], changedFiles: ["src/a.ts"], uncommittedFiles: [], committed: true })),
  integrate: vi.fn<ProjectLedgerGit["integrate"]>(async ({ task }) => integrated(task)),
  finish: vi.fn<ProjectLedgerGit["finish"]>(async () => ({ status: "fast_forwarded", baseBranch: "main", previousHead: base, head: mergeCommit, alreadyApplied: false })),
  discard: vi.fn<ProjectLedgerGit["discard"]>(async () => undefined),
});
let git: ReturnType<typeof mockGit>;
const review = vi.fn<ProjectLedgerOptions["review"]>();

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
    git: git = mockGit(), review: review.mockReset().mockResolvedValue({ state: "pending" }) };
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

/** Full records from the ledger, with the questions the SA is shown. */
const state = async (context: string) => ({ ...await ledger["state"]("fixture"), questions: (await call("sa", home, context, "status")).state!.questions });
const ownerNotices = async () => (await store.db.all<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' ORDER BY rowid", [home]))
  .map(row => JSON.parse(row.blocks_json) as Block[]).flatMap(([block]) => block?.type === "text" ? [block.text] : []);
const pendingCard = async () => {
  const row = (await store.db.get<{ id: string; version: number; blocks_json: string }>(`SELECT m.id,m.version,m.blocks_json FROM messages m JOIN sa2_cards c ON c.id=m.id
    WHERE m.conversation_id=? AND c.state='pending' ORDER BY m.rowid DESC LIMIT 1`, [home]))!;
  const [card] = JSON.parse(row.blocks_json) as Extract<Block, { type: "card" }>[];
  return { id: row.id, card: card!, requestId: (card!.extra!.appApproval as { requestId: string }).requestId };
};
async function decide(allow: boolean, userId = "owner") {
  const { id, requestId } = await pendingCard();
  const events: HubEvent[] = [];
  return store.db.transaction(() => ledger.decideCardInTransaction({ cardId: id, requestId, allow, events,
    actor: { userId, role: "owner", deviceId: "device", interactiveDecision: true } }));
}
const workItem = (kind: "write" | "read", num = 1) => ({ kind, title: `Task ${num}`, goal: "Produce a result", acceptance: "Include evidence" });
type Submitted = Awaited<ReturnType<typeof submit>>;
async function dispatch(submitted: Submitted, tasks: (ReturnType<typeof workItem> & { basedOn?: string; botId?: string })[]) {
  await submitted.planning("spec.save", { spec: "Agreed scope" });
  return submitted.planning("task.dispatch", { expectedRevision: (await state(submitted.context)).revision, tasks });
}

it("says that the specification is missing when planning dispatches too early", async () => {
  const submitted = await submit("Clear requirement");
  await expect(submitted.planning("task.dispatch", { expectedRevision: (await state(submitted.context)).revision, tasks: [workItem("write")] }))
    .rejects.toThrow("project_requirement_spec_missing");
  expect(await dispatch(submitted, [workItem("write")])).toMatchObject({ ok: true });
});

async function reply(task: ProjectTask, status: "complete" | "error" | "streaming", text: string, id?: string) {
  await store.acknowledgeDelivery(task.botId!, task.inputMessageId!);
  return (await store.publishBotMessage(task.botId!, { id, conversationId: task.conversationId!, replyTo: task.inputMessageId!, status,
    blocks: [{ type: "text", text }] })).id;
}

it("reports the executor's answer without its steps and answered approval cards", async () => {
  const submitted = await submit("Clean report");
  await dispatch(submitted, [workItem("read")]);
  await ledger.sweep();
  const task = (await state(submitted.context)).tasks[0]!;
  await store.acknowledgeDelivery(task.botId!, task.inputMessageId!);
  const publish = (blocks: Block[]) => store.publishBotMessage(task.botId!, { conversationId: task.conversationId!, replyTo: task.inputMessageId!, status: "complete", blocks });
  await publish([{ type: "card", summary: "Report", extra: { nativeRun: { phase: "done" } }, elements: [
    { type: "markdown", text: "**已完成**" },
    { type: "markdown", id: "md_1", text: "The report.\n\n任务结果：完成" },
    { type: "collapsible", text: "**过程 · 1 步**", children: [{ type: "markdown", text: "SECRET STEP" }] },
  ] }]);
  await publish([{ type: "card", summary: "Approved", extra: { appApproval: { state: "answered" } }, elements: [{ type: "markdown", text: "**请求审批** npm test" }] }]);
  await ledger.sweep(); await ledger.sweep();
  const notice = (await ownerNotices()).at(-1)!;
  expect(notice).toContain("The report.\n\n任务结果：完成");
  expect(notice).not.toMatch(/SECRET STEP|请求审批|已完成\*\*/);
});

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
  expect(await ownerNotices()).toEqual(["**需求 A · 第 1 问**\n\nA1"]);
  await expect(call("sa", home, first.context, "answer.submit", { requirementId: a1.requirementId })).rejects.toThrow("project_question_not_awaiting_answer");
  await expect(call("sa", home, await ownerText("Not from the owner", true), "answer.submit", { requirementId: a1.requirementId })).rejects.toThrow("project_owner_message_required");
  await expect(call("sa", home, await ownerText("  A's answer  "), "answer.submit", { requirementId: a1.requirementId }))
    .resolves.toMatchObject({ question: { status: "answered", answer: "  A's answer  " } });
  await ledger.sweep();
  expect(await ownerNotices()).toHaveLength(1);
  const a2 = await askFirst("A2");
  await ledger.sweep();
  expect(await ownerNotices()).toEqual(["**需求 A · 第 1 问**\n\nA1", "**需求 A · 第 2 问**\n\nA2"]);
  await call("sa", home, await ownerText("Finish A"), "answer.submit", { requirementId: a2.requirementId });
  await first.planning("decision.record", { text: "Use the first option" });
  await first.planning("spec.save", { spec: "Approved scope for A" });
  await ledger.sweep();
  // Planning sees what is prepared; the SA must not, or it would ask the owner ahead of time.
  expect((await first.planning("status")).state!.questions.find(question => question.id === b1.id)?.status).toBe("prepared");
  expect((await state(first.context)).questions.map(question => question.id)).not.toContain(b1.id);
  expect(await ownerNotices()).toHaveLength(2);
  await expect(first.planning("question.review", { keep: [b1.id], withdraw: [] })).rejects.toThrow();
  await second.planning("question.review", { keep: [b1.id], withdraw: [] });
  await ledger.sweep();
  expect((await ownerNotices()).at(-1)).toBe("**需求 B · 第 1 问**\n\nB1");
  await expect(second.planning("memory.read")).resolves.toMatchObject({ memory: {
    specs: [{ requirementId: first.saved.id, spec: "Approved scope for A" }], decisions: [{ text: "Use the first option" }],
  } });
  expect(await readFile(path.join(root, "memory", "SOURCE-LEDGER.md"), "utf8")).toContain("Use the first option");
});

it("does not let a review that started before the newest decision release an outdated question", async () => {
  const first = await submit("First");
  const second = await submit("Second");
  const b1 = await (await second.clarify())("Which platform?");
  await first.planning("decision.record", { text: "Early decision" });
  await first.planning("spec.save", { spec: "Scope" });
  await ledger.sweep(); await ledger.sweep();
  const conversation = second.saved.planningConversationId!;
  const earlier = await latestInput("planner", conversation);
  await first.planning("decision.record", { text: "Command line only" });
  await call("planner", conversation, earlier, "question.review", { keep: [b1.id], withdraw: [] });
  await ledger.sweep(); await ledger.sweep();
  expect(await ownerNotices()).toEqual([]);
  expect(await latestInput("planner", conversation)).not.toBe(earlier);
  await second.planning("question.review", { keep: [], withdraw: [b1.id] });
  await ledger.sweep();
  expect(await ownerNotices()).toEqual([]);
});

it("releases the slot on park without letting a resumed requirement interrupt the next one", async () => {
  const first = await submit("First");
  const second = await submit("Second");
  const askFirst = await first.clarify();
  const askSecond = await second.clarify();
  const a1 = await askFirst("A1");
  await ledger.sweep();
  const firstConversation = (await state(first.context)).requirements[0]?.requirementConversationId;
  await call("sa", home, await ownerText("Answer to A"), "answer.submit", { requirementId: a1.requirementId });
  const a2 = await askFirst("A2");
  const b1 = await askSecond("B1");
  await ledger.sweep();
  const park = await ownerText("Park first");
  await call("sa", home, park, "requirement.park", { requirementId: first.saved.id });
  await ledger.sweep();
  expect((await first.planning("status")).state!.questions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: a2.id, status: "withdrawn" }), expect.objectContaining({ id: b1.id, status: "asked" }),
  ]));
  await call("sa", home, await ownerText("Resume first"), "requirement.resume", { requirementId: first.saved.id });
  await call("sa", home, await ownerText("Answer to B"), "answer.submit", { requirementId: b1.requirementId });
  const askResumed = await first.clarify();
  await askResumed("A3");
  await askSecond("B2");
  await ledger.sweep();
  expect((await ownerNotices()).at(-1)).toBe("**需求 B · 第 2 问**\n\nB2");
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
  expect(git.prepare).not.toHaveBeenCalled();
  expect((await store.conversations("owner", { hidden: false })).map(conversation => conversation.id)).toEqual([home]);
  await reply(running[0]!, "complete", "Read-only findings");
  await ledger.sweep();
  const updated = await state(work.context);
  expect(updated.tasks.map(task => task.status)).toEqual(["done", "working", "working", "working", "working", "queued"]);
  expect(updated.tasks[0]).toMatchObject({ result: "未经独立验收\n\nRead-only findings", verified: false });
  expect(updated.questions.find(item => item.id === question.id)?.status).toBe("asked");
  expect(await ownerNotices()).toEqual(["**需求 B · 第 1 问**\n\nWhat matters most?", expect.stringContaining("Read-only findings")]);
});

it("tells each planning conversation which requirement is its own", async () => {
  const first = await submit("First");
  const second = await submit("Second");
  for (const { saved, planning } of [first, second]) {
    expect((await planning("status")).state).toMatchObject({ yourRequirementId: saved.id });
    const { blocks_json } = (await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?",
      [await latestInput("planner", saved.planningConversationId!)]))!;
    expect(blocks_json).toContain(saved.id);
    expect(blocks_json).toContain(saved.originalText);
  }
  expect(await state(first.context)).not.toHaveProperty("yourRequirementId");
});

it("tells every planner which part of one message is its own, once the SA has submitted all of it", async () => {
  const context = await ownerText("Add max and min");
  await store.acknowledgeDelivery("sa", context);
  const say = (status: "streaming" | "complete", id?: string) => store.publishBotMessage("sa", { id, conversationId: home, replyTo: context, status, blocks: [{ type: "text", text: "Passing it on" }] });
  const { id } = await say("streaming");
  const add = async (title: string) => (await call("sa", home, context, "requirement.submit", { title })).requirement!;
  const max = await add("Max"), min = await add("Min");
  await ledger.sweep();
  expect(await store.db.all("SELECT 1 FROM messages WHERE conversation_id=?", [max.planningConversationId!])).toEqual([]);
  await say("complete", id);
  await ledger.sweep();
  const text = async (bot: string, conversation: string) =>
    (await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [await latestInput(bot, conversation)]))!.blocks_json;
  for (const [own, other] of [[max, "需求 B「Min」"], [min, "需求 A「Max」"]] as const) {
    const words = await text("planner", own.planningConversationId!);
    expect(words).toContain(`你只负责「${own.title}」`);
    expect(words).toContain(`- ${other}`);
    expect(words).toContain("Add max and min");
  }
  const planner = max.planningConversationId!;
  const asked = (await call("planner", planner, await latestInput("planner", planner), "clarify.request", { focus: "Ask" })).requirement!;
  expect(await text("requirements", asked.requirementConversationId!)).toContain("- 需求 B「Min」");
  const single = await submit("Only one thing");
  expect(await text("planner", single.saved.planningConversationId!)).not.toContain("你只负责");
});

it("holds a task until the task it builds on is done, starts from that branch, and names carried work in the merge card", async () => {
  const first = await submit("Foundation");
  const [base] = (await dispatch(first, [workItem("write", 1)])).tasks!;
  const second = await submit("Built on top");
  await expect(dispatch(second, [{ ...workItem("read", 2), basedOn: base!.id }])).rejects.toMatchObject({ code: "project_task_base_invalid" });
  await expect(dispatch(second, [{ ...workItem("write", 2), goal: `Extend the work of ${base!.id}` }])).rejects.toMatchObject({ code: "project_task_base_missing" });
  const [top] = (await dispatch(second, [{ ...workItem("write", 2), basedOn: base!.id }])).tasks!;
  await ledger.sweep();
  const byId = async (id: string) => (await state(first.context)).tasks.find(task => task.id === id)!;
  expect((await byId(base!.id)).status).toBe("working");
  expect(await byId(top!.id)).toMatchObject({ status: "queued", attempts: 0, basedOn: base!.id });
  await reply(await byId(base!.id), "complete", "Foundation built");
  await ledger.sweep(); await ledger.sweep();
  const running = await byId(top!.id);
  expect(running.status).toBe("working");
  expect(git.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ basedOn: `sa2/${base!.id}` }));
  await reply(running, "complete", "Top built");
  await ledger.sweep();
  await call("sa", home, await ownerText("Merge the top one"), "merge.request", { taskIds: [top!.id] });
  const cards = await store.db.all<{ blocks_json: string }>("SELECT m.blocks_json FROM messages m JOIN sa2_cards c ON c.id=m.id WHERE c.kind='merge'");
  expect(cards).toHaveLength(1);
  expect(cards[0]!.blocks_json).toContain(`Task 1（sa2/${base!.id}）`);
  const merged = async () => (await first.planning("status")).state!.tasks.filter(task => task.kind === "write").map(task => task.merged);
  expect(await merged()).toEqual([false, false]);
  await decide(true);
  await store.db.run("UPDATE sa2_tasks SET status='done' WHERE kind='merge'");
  expect(await merged()).toEqual([true, true]);
});

it("gives a task to a Bot the owner added, never to a role, the approval Bot or a stranger", async () => {
  for (const bot of ["writer", "reviewer", "deleted", "stranger"])
    await store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort,deleted_at) VALUES(?,?,?,'deepseek','','',?)", [bot, bot, "fixture", bot === "deleted" ? 1 : null]);
  await store.db.run(`UPDATE meta SET value=json_set(value,'$.approvalBotId','reviewer','$.workers',json(?)) WHERE key GLOB 'projects:v1:*'`,
    [JSON.stringify(["writer", "reviewer", "deleted"].map(id => ({ id, name: id, approval: false })))]);
  const submitted = await submit("Write the manual");
  expect((await state(submitted.context)).workers).toEqual([{ id: "writer", name: "writer" }]);
  for (const botId of ["executor", "planner", "reviewer", "deleted", "stranger"])
    await expect(dispatch(submitted, [{ ...workItem("write"), botId }])).rejects.toMatchObject({ code: "project_task_bot_invalid" });
  await expect(submitted.planning("task.dispatch", { expectedRevision: (await state(submitted.context)).revision,
    tasks: [{ ...workItem("read"), kind: "create_bot", botId: "writer" }] })).rejects.toMatchObject({ code: "project_task_bot_invalid" });
  await dispatch(submitted, [{ ...workItem("write", 1), botId: "writer" }, workItem("write", 2)]);
  await ledger.sweep();
  const [own, general] = (await state(submitted.context)).tasks;
  expect(own).toMatchObject({ status: "working", botId: "writer" });
  expect(general).toMatchObject({ status: "working", botId: "executor" });
  const input = async (task: ProjectTask) => (await store.db.get<{ text: string }>("SELECT blocks_json AS text FROM messages WHERE id=?", [task.inputMessageId!]))!.text;
  expect(await input(own!)).toContain("不要自己运行 git commit");
  expect(await input(general!)).toContain("不要自己运行 git commit");
  await reply(own!, "complete", "Manual written\n任务结果：完成");
  await ledger.sweep();
  expect((await state(submitted.context)).tasks[0]).toMatchObject({ status: "done", branch: `sa2/${own!.id}` });
});

it("uses task rules for the engine of the Bot receiving each task", async () => {
  for (const [botId, engine] of [["claude_bot", "claude"], ["codex_bot", "codex"]]) {
    await store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,?,'','')",
      [botId, botId, "fixture", engine]);
  }
  await store.db.run(`UPDATE meta SET value=json_set(value,'$.workers',json(?)) WHERE key GLOB 'projects:v1:*'`,
    [JSON.stringify([{ id: "claude_bot", name: "Claude worker", approval: false }, { id: "codex_bot", name: "Codex worker", approval: false }])]);
  const submitted = await submit("Write with each engine");
  await dispatch(submitted, [
    { ...workItem("write", 1), botId: "claude_bot" },
    { ...workItem("write", 2), botId: "codex_bot" },
  ]);
  await ledger.sweep();
  const [claudeTask, codexTask] = (await state(submitted.context)).tasks;
  const input = async (task: ProjectTask) =>
    (await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [task.inputMessageId!]))!.blocks_json;
  const claudeText = await input(claudeTask!);
  expect(claudeText).toContain("执行规则");
  expect(claudeText).toContain("运行命令需要批准");
  expect(claudeText).toContain("不要尝试绕过或规避拒绝");
  expect(claudeText).not.toContain("sandbox_permissions");
  const codexText = await input(codexTask!);
  expect(codexText).toContain("执行规则");
  expect(codexText).toContain("申请在沙箱外把同一条命令原样重跑一次");
  expect(codexText).not.toContain("sandbox_permissions");
  expect(codexText).not.toContain("运行命令需要批准");
});

it("sends the executor's current engine rules and the creator example with each task", async () => {
  await store.db.run("UPDATE bots SET engine='claude', model='claude-opus-5-5[1m]' WHERE id='executor'");
  const input = async (task: ProjectTask) => {
    const raw = (await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [task.inputMessageId!]))!.blocks_json;
    return (JSON.parse(raw) as { type: string; text?: string }[]).map(block => block.text ?? "").join("\n");
  };

  const first = await submit("Write with the changed executor");
  await dispatch(first, [workItem("write", 1)]);
  await ledger.sweep();
  const writeTask = (await state(first.context)).tasks[0]!;
  expect(writeTask.botId).toBe("executor");
  const writeText = await input(writeTask);
  expect(writeText).toContain("执行规则");
  expect(writeText).toContain(projectTaskRules("claude"));
  expect(writeText).not.toContain(projectTaskRules("deepseek"));

  const second = await submit("Create a helper Bot");
  await dispatch(second, [{ ...workItem("read", 2), kind: "create_bot" as "write" }]);
  await ledger.sweep();
  const createTask = (await state(second.context)).tasks.find(task => task.kind === "create_bot")!;
  expect(createTask.botId).toBe("creator");
  const createText = await input(createTask);
  // A Bot draft edits no files, so it gets no execution rules; the example follows the executor.
  expect(createText).not.toContain("执行规则");
  expect(createText).toContain(projectCreatorExample("claude", "claude-opus-5-5[1m]"));
  expect(createText).not.toContain(projectCreatorExample("deepseek", ""));
});

it("keeps the built-in reviewer out of the task workers while approvals are off", async () => {
  await store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'deepseek','','')",
    ["builtin_reviewer", "审批员", "fixture"]);
  await store.db.run(`UPDATE meta SET value=json_set(value,'$.reviewerId','builtin_reviewer','$.workers',json(?)) WHERE key GLOB 'projects:v1:*'`,
    [JSON.stringify([{ id: "builtin_reviewer", name: "审批员", approval: false }])]);
  const submitted = await submit("Plan the work");
  expect((await state(submitted.context)).workers).toEqual([]);
  await expect(dispatch(submitted, [{ ...workItem("write"), botId: "builtin_reviewer" }]))
    .rejects.toMatchObject({ code: "project_task_bot_invalid" });
});

it("keeps other work out of a Bot-creation requirement until the owner says more", async () => {
  const submitted = await submit("I want a manual writer");
  const create = { ...workItem("write"), kind: "create_bot" as "write" };
  await expect(dispatch(submitted, [create, workItem("write", 2)])).rejects.toMatchObject({ code: "project_task_bot_unconfirmed" });
  await dispatch(submitted, [create]);
  const add = async () => submitted.planning("task.dispatch", { expectedRevision: (await state(submitted.context)).revision, tasks: [workItem("write", 2)] });
  await expect(add()).rejects.toMatchObject({ code: "project_task_bot_unconfirmed" });
  await ledger.sweep();
  await reply((await state(submitted.context)).tasks[0]!, "complete", '```tarobird-bot\n{"name":"Writer","engine":"deepseek","model":"","effort":"","persona":"Writes manuals"}\n```');
  await ledger.sweep();
  expect((await ownerNotices()).at(-1)).toContain("你确认创建以后");
  expect((await ownerNotices()).at(-1)).toContain('"persona":"Writes manuals"');
  await expect(add()).rejects.toMatchObject({ code: "project_task_bot_unconfirmed" });
  await call("sa", home, await ownerText("Also write the manual now"), "requirement.amend", { requirementId: submitted.saved.id });
  await ledger.sweep();
  await expect(add()).resolves.toMatchObject({ ok: true });
});

it("treats an executor that reports itself unfinished as needing the owner, not as done", async () => {
  const submitted = await submit("Blocked work");
  await dispatch(submitted, [workItem("write", 1), workItem("read", 2), workItem("read", 3)]);
  await ledger.sweep();
  const [write, blocked, fine] = (await state(submitted.context)).tasks;
  await reply(write!, "complete", "The base is missing.\n**任务结果：未完成**");
  await reply(blocked!, "complete", "先写了「任务结果：完成」，但其实没有。\n任务结果：未完成");
  await reply(fine!, "complete", "任务结果：完成");
  await ledger.sweep();
  expect((await state(submitted.context)).tasks.map(task => task.status)).toEqual(["needs_decision", "needs_decision", "done"]);
  expect(git.commit).toHaveBeenCalledTimes(1);
});

it("asks the owner instead of waiting forever when the task to build on was stopped", async () => {
  const first = await submit("Foundation");
  const second = await submit("Built on top");
  const [base] = (await dispatch(first, [workItem("write", 1)])).tasks!;
  const [top] = (await dispatch(second, [{ ...workItem("write", 2), basedOn: base!.id }])).tasks!;
  await first.planning("task.stop", { taskId: base!.id });
  await ledger.sweep(); await ledger.sweep();
  expect((await state(first.context)).tasks.find(task => task.id === top!.id)).toMatchObject({ status: "needs_decision", attempts: 0 });
  expect(git.prepare).not.toHaveBeenCalled();
  expect((await ownerNotices()).filter(text => text.includes("那个任务已经停止"))).toHaveLength(1);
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
  expect(git.prepare).toHaveBeenCalledTimes(1);
  expect(task).toMatchObject({ status: "needs_decision", attempts: 3, verified: false });
  await ledger.sweep();
  expect(await ownerNotices()).toEqual([expect.stringContaining("任务需要你决定（已尝试 3 次）")]);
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
  expect(git.integrate).not.toHaveBeenCalled();
  await expect(decide(true, "sa")).rejects.toThrow("owner_required");
  const { id, requestId } = await pendingCard();
  await decide(true);
  await expect(store.db.transaction(() => ledger.decideCardInTransaction({ cardId: id, requestId, allow: true, events: [],
    actor: { userId: "owner", role: "owner", deviceId: "device", interactiveDecision: true } }))).rejects.toThrow("project_approval_stale");
  const mergeTask = async () => (await state(submitted.context)).tasks[1]!;
  expect(await mergeTask()).toMatchObject({ kind: "merge", status: "queued" });

  vi.mocked(git.integrate).mockResolvedValueOnce({ status: "conflict", worktree: path.join(root, "merge"), baseBranch: "main", baseCommit: base,
    conflictingFiles: ["src/a.ts"], conflictingBranch: "sa2/x" });
  await ledger.sweep();
  let merge = await mergeTask();
  const sent = await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [merge.inputMessageId!]);
  expect(sent?.blocks_json).toContain("- src/a.ts");
  // Without a stated pass the owner's branch is never touched.
  await reply(merge, "complete", "Looks fine to me");
  await ledger.sweep();
  expect(git.finish).not.toHaveBeenCalled();
  merge = await mergeTask();
  expect(merge).toMatchObject({ status: "working", attempts: 2 });
  await reply(merge, "complete", "Tests passed\n集成结果：通过");
  await ledger.sweep();
  expect(await mergeTask()).toMatchObject({ status: "done", verified: false, result: expect.stringContaining("已合并到 main 分支") });
  expect(git.finish).toHaveBeenCalledTimes(1);
  expect(git.finish).toHaveBeenCalledWith(expect.objectContaining({ mergeCommit }));
});

async function finishedWrite(title = "Write work") {
  const submitted = await submit(title);
  await dispatch(submitted, [workItem("write")]);
  await ledger.sweep();
  const task = (await state(submitted.context)).tasks.at(-1)!;
  await reply(task, "complete", "Changed the file");
  await ledger.sweep();
  return { submitted, task: (await state(submitted.context)).tasks.find(item => item.id === task.id)! };
}

it("lets planning ask the owner and go on after an investigation, but not after finished changes", async () => {
  const submitted = await submit("Make it better");
  await dispatch(submitted, [workItem("read")]);
  await ledger.sweep();
  await reply((await state(submitted.context)).tasks[0]!, "complete", "Three things could be better");
  await ledger.sweep(); await ledger.sweep();
  expect((await state(submitted.context)).requirements[0]?.status).toBe("done");
  const told = await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [await latestInput("planner", submitted.saved.planningConversationId!)]);
  expect(told?.blocks_json).toContain("clarify.request");
  const question = await (await submitted.clarify())("Which one first?");
  await ledger.sweep();
  expect((await ownerNotices()).at(-1)).toContain("Which one first?");
  await call("sa", home, await ownerText("The first"), "answer.submit", { requirementId: question.requirementId });
  await dispatch(submitted, [workItem("write", 2)]);
  await ledger.sweep();
  const write = (await state(submitted.context)).tasks[1]!;
  expect(write).toMatchObject({ kind: "write", status: "working" });
  await expect(submitted.clarify()).rejects.toThrow("project_requirement_state_conflict");
  await reply(write, "complete", "Changed the file");
  await ledger.sweep(); await ledger.sweep();
  await expect(submitted.clarify()).rejects.toThrow("project_requirement_state_conflict");
});

it("gives a merge fresh tries whenever it solved one conflict and met the next one", async () => {
  const { submitted, task } = await finishedWrite();
  await call("sa", home, await ownerText("Merge it"), "merge.request", { taskIds: [task.id] });
  await decide(true);
  const conflict = { status: "conflict" as const, worktree: path.join(root, "merge"), baseBranch: "main", baseCommit: base, conflictingFiles: ["src/a.ts"], conflictingBranch: "sa2/x" };
  // integrate() runs when a try starts and again when it ends.
  let progressed = false;
  vi.mocked(git.integrate).mockImplementation(async () => ({ ...conflict, ...(progressed ? { progressed } : {}) }) as never);
  const merge = async () => (await state(submitted.context)).tasks[1]!;
  await ledger.sweep();
  for (let solved = 1; solved <= 4; solved++) {
    progressed = true;
    await reply(await merge(), "complete", "Solved this one");
    vi.mocked(git.integrate).mockImplementationOnce(async () => { progressed = false; return { ...conflict, progressed: true }; });
    await ledger.sweep();
    expect(await merge()).toMatchObject({ status: "working", attempts: 1, round: solved + 1 });
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(await merge()).toMatchObject({ status: "working", attempts: attempt });
    await reply(await merge(), "complete", "Not solved");
    await ledger.sweep();
  }
  expect(await merge()).toMatchObject({ status: "needs_decision", attempts: 3, round: 5 });
  expect(git.finish).not.toHaveBeenCalled();
});

it("closes a declined merge without creating work, and reports a merge that git refuses", async () => {
  const { submitted, task } = await finishedWrite();
  expect(task.result).toContain("- src/a.ts");
  const ask = async () => call("sa", home, await ownerText("Merge it"), "merge.request", { taskIds: [task.id] });
  await ask();
  await decide(false);
  expect(await state(submitted.context)).toMatchObject({ pendingApprovals: [], tasks: [{ id: task.id }] });
  await ask();
  await decide(true);
  await ledger.sweep();
  vi.mocked(git.finish).mockResolvedValueOnce({ status: "rejected", reason: "uncommitted_changes_would_be_overwritten", overlappingFiles: ["src/a.ts"] });
  await reply((await state(submitted.context)).tasks[1]!, "complete", "集成结果：通过");
  await ledger.sweep();
  expect((await state(submitted.context)).tasks[1]).toMatchObject({ status: "needs_decision", attempts: 1 });
  expect((await ownerNotices()).at(-1)).toMatch(/未提交的改动会被覆盖[\s\S]*- src\/a\.ts/);
});

async function stuckMerge() {
  const work = await finishedWrite();
  await call("sa", home, await ownerText("Merge it"), "merge.request", { taskIds: [work.task.id] });
  await decide(true);
  await ledger.sweep();
  vi.mocked(git.finish).mockResolvedValueOnce({ status: "rejected", reason: "uncommitted_changes_would_be_overwritten", overlappingFiles: ["src/a.ts"] });
  await reply((await state(work.submitted.context)).tasks[1]!, "complete", "集成结果：通过");
  await ledger.sweep();
  const merges = async () => (await state(work.submitted.context)).tasks.filter(task => task.kind === "merge");
  expect(await merges()).toMatchObject([{ status: "needs_decision" }]);
  return { ...work, merges };
}

it("runs a stuck merge again when the owner says continue, under the same approval", async () => {
  const { submitted, merges } = await stuckMerge();
  expect((await ownerNotices()).at(-1)).toContain("回复“继续”，就会重新合并");
  const resume = async (context: string) => call("sa", home, context, "requirement.resume", { requirementId: submitted.saved.id });
  await expect(resume(await ownerText("Forged", true))).rejects.toThrow("project_owner_message_required");
  expect(await resume(await ownerText("继续"))).toMatchObject({ ok: true });
  await ledger.sweep();
  const [merge] = await merges();
  expect(merge).toMatchObject({ status: "working", attempts: 1, round: 2 });
  await reply(merge!, "complete", "集成结果：通过");
  await ledger.sweep();
  expect(await merges()).toMatchObject([{ status: "done" }]);
  expect(git.finish).toHaveBeenCalledTimes(2);
  expect(await store.db.get("SELECT 1 FROM sa2_cards WHERE state='pending'")).toBeUndefined();
});

it("replaces a stuck merge when the owner approves a new one", async () => {
  const { task, merges } = await stuckMerge();
  await call("sa", home, await ownerText("Merge it again"), "merge.request", { taskIds: [task.id] });
  expect(await merges()).toMatchObject([{ status: "needs_decision" }]);
  await decide(true);
  expect(await merges()).toMatchObject([{ status: "cancelled" }, { status: "queued" }]);
});

it("ends a stuck merge when its work is returned, and tells the merge what was approved in the end", async () => {
  const { submitted, task, merges } = await stuckMerge();
  await submitted.planning("task.rework", { expectedRevision: (await state(submitted.context)).revision, taskId: task.id,
    title: "Mode is beta", goal: "Set the mode to beta", acceptance: "The file says beta" });
  expect(await merges()).toMatchObject([{ status: "cancelled" }]);
  await call("sa", home, await ownerText("Continue"), "requirement.resume", { requirementId: submitted.saved.id }).catch(() => undefined);
  expect(await merges()).toMatchObject([{ status: "cancelled" }]);
  await ledger.sweep();
  await reply((await state(submitted.context)).tasks[0]!, "complete", "Now beta");
  await ledger.sweep();
  await call("sa", home, await ownerText("Merge it"), "merge.request", { taskIds: [task.id] });
  await decide(true);
  await ledger.sweep();
  const merge = (await merges())[1]!;
  expect(merge.title).toBe("合并：Mode is beta");
  const sent = await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [merge.inputMessageId!]);
  expect(sent?.blocks_json).toContain("目标：Set the mode to beta");
  expect(sent?.blocks_json).toContain("其他内容一律保持原样");
});

it("returns work to the same task and conversation, limits returns, and resets the limit on new owner words", async () => {
  const { submitted, task } = await finishedWrite();
  await call("sa", home, await ownerText("Merge it"), "merge.request", { taskIds: [task.id] });
  const stale = await pendingCard();
  const rework = async (goal: string) => submitted.planning("task.rework",
    { expectedRevision: (await state(submitted.context)).revision, taskId: task.id, goal, acceptance: "Fixed" });
  for (const [index, goal] of ["First return", "Second return"].entries()) {
    expect(await rework(goal)).toMatchObject({ ok: true, task: { id: task.id, status: "queued", attempts: 0, round: index + 2, goal } });
    await ledger.sweep();
    const current = (await state(submitted.context)).tasks[0]!;
    expect(current).toMatchObject({ status: "working", conversationId: task.conversationId, branch: task.branch });
    expect(current.inputMessageId).not.toBe(task.inputMessageId);
    await reply(current, "complete", goal);
    await ledger.sweep();
  }
  expect(git.prepare).toHaveBeenCalledTimes(1);
  // The approval was given for the earlier result, so it no longer counts.
  expect(await store.db.get("SELECT state FROM sa2_cards WHERE id=?", [stale.id])).toEqual({ state: "cancelled" });
  await expect(rework("Third return")).rejects.toThrow("project_task_rework_limit");
  await call("sa", home, await ownerText("  Also make it blue  "), "requirement.amend", { requirementId: submitted.saved.id });
  await ledger.sweep();
  const words = await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [await latestInput("planner", submitted.saved.planningConversationId!)]);
  expect(words?.blocks_json).toContain("  Also make it blue  ");
  expect((await state(submitted.context)).requirements[0]).toMatchObject({ status: "ready", originalText: "Write work" });
  await expect(rework("Make it blue")).resolves.toMatchObject({ ok: true });
});

it("shows only approvals the approval Bot cannot decide and relays the owner's click to the original card", async () => {
  const submitted = await submit("Work with approvals");
  await dispatch(submitted, [workItem("write")]);
  await ledger.sweep();
  const current = async () => (await state(submitted.context)).tasks[0]!;
  const task = await current();
  await store.acknowledgeDelivery("executor", task.inputMessageId!);
  const original = ledgerCard({ requestId: "tool_1", title: "Run command", text: "npm test", allow: "Allow", deny: "Deny", createdAt: 1 });
  const card = (await store.publishBotMessage("executor", { conversationId: task.conversationId!, replyTo: task.inputMessageId!, status: "complete", blocks: original }));
  await reply(task, "streaming", "Waiting");
  await ledger.sweep();
  expect(review).toHaveBeenCalledWith(expect.objectContaining({ messageId: card.id, requirementText: "Work with approvals", task: expect.objectContaining({ id: task.id }) }));
  expect(await pendingCard().catch(() => undefined)).toBeUndefined();
  review.mockResolvedValue({ state: "owner", reason: "This command requires an owner decision." });
  await ledger.sweep();
  await ledger.sweep();
  expect(await current()).toMatchObject({ status: "waiting_owner" });
  expect(await store.db.get("SELECT COUNT(*) AS count FROM sa2_cards")).toEqual({ count: 1 });
  expect(JSON.stringify((await pendingCard()).card)).toContain("npm test");
  expect(await decide(true)).toEqual({ deliverTo: "executor" });
  expect(await current()).toMatchObject({ status: "working" });
  const action = await store.db.get<{ params_json: string }>("SELECT params_json FROM action_deliveries WHERE bot_id='executor'");
  expect(JSON.stringify(action)).toContain(card.id);
  expect(JSON.stringify(action)).toContain("tool_1");
});

it("withdraws the owner's card when the original approval disappears, and never offers approval for sensitive content", async () => {
  const submitted = await submit("Work with approvals");
  await dispatch(submitted, [workItem("write")]);
  await ledger.sweep();
  const task = (await state(submitted.context)).tasks[0]!;
  await store.acknowledgeDelivery("executor", task.inputMessageId!);
  const blocks = ledgerCard({ requestId: "tool_1", title: "Run command", text: "SECRET-VALUE", allow: "Allow", deny: "Deny", createdAt: 1 });
  const target = { conversationId: task.conversationId!, replyTo: task.inputMessageId!, status: "complete" as const };
  const card = await store.publishBotMessage("executor", { ...target, blocks });
  await reply(task, "streaming", "Waiting");
  review.mockResolvedValue({ state: "owner", reason: "The tool approval may contain sensitive information." });
  await ledger.sweep();
  const shown = JSON.stringify((await pendingCard()).card);
  expect(shown).not.toContain("SECRET-VALUE");
  expect(shown).not.toContain("allow_once");
  await store.publishBotMessage("executor", { ...target, id: card.id, version: card.version + 1, blocks: [{ type: "text", text: "Handled" }] });
  await ledger.sweep();
  expect(await store.db.get("SELECT state FROM sa2_cards")).toEqual({ state: "cancelled" });
  expect((await state(submitted.context)).tasks[0]).toMatchObject({ status: "working" });
});

it("reminds a router whose turn ended without progress, then tells the owner once", async () => {
  const submitted = await submit("Forgotten");
  const conversation = submitted.saved.planningConversationId!;
  const inputs = new Set<string>();
  for (let turn = 0; turn < 5; turn++) {
    const input = await latestInput("planner", conversation);
    inputs.add(input);
    await store.acknowledgeDelivery("planner", input);
    await store.publishBotMessage("planner", { conversationId: conversation, replyTo: input, status: "complete", blocks: [{ type: "text", text: "I will do it" }] });
    await ledger.sweep();
  }
  expect(inputs.size).toBe(3);
  expect((await ownerNotices()).filter(text => text.includes("停住了"))).toHaveLength(1);
  const stalled = await latestInput("planner", conversation);
  await call("sa", home, await ownerText("Continue"), "requirement.resume", { requirementId: submitted.saved.id });
  await ledger.sweep();
  expect(await latestInput("planner", conversation)).not.toBe(stalled);
  expect((await state(submitted.context)).requirements[0]).toMatchObject({ status: "planning" });
});

it("does not let a stopped requirement hold up the questions of the next one", async () => {
  const first = await submit("Stops");
  const second = await submit("Goes on");
  const ask = await second.clarify();
  await ask("Which colour?");
  const asked = async () => (await ownerNotices()).filter(text => text.includes("Which colour?")).length;
  await ledger.sweep();
  expect(await asked()).toBe(0);
  const conversation = first.saved.planningConversationId!;
  for (let turn = 0; turn < 4; turn++) {
    const input = await latestInput("planner", conversation);
    await store.acknowledgeDelivery("planner", input);
    await store.publishBotMessage("planner", { conversationId: conversation, replyTo: input, status: "complete", blocks: [{ type: "text", text: "I will do it" }] });
    await ledger.sweep();
  }
  expect((await ownerNotices()).filter(text => text.includes("停住了"))).toHaveLength(1);
  await ledger.sweep();
  expect(await asked()).toBe(1);
});

it("asks for the answer instead of waking a requirement that waits for its owner", async () => {
  const submitted = await submit("Waiting");
  await (await submitted.clarify())("Which one?");
  await ledger.sweep();
  await expect(call("sa", home, await ownerText("Continue"), "requirement.resume", { requirementId: submitted.saved.id }))
    .rejects.toMatchObject({ code: "project_requirement_state_conflict" });
});

it("lets the assistant draft a Bot in a hidden chat without the project folder, and says so when there is none", async () => {
  await store.db.run("UPDATE meta SET value=json_remove(value,'$.roles.creator') WHERE key GLOB 'projects:v1:*'");
  const assistant = assistantBotId("owner");
  const submitted = await submit("New Bot");
  await submitted.planning("spec.save", { spec: "A reviewer Bot" });
  await submitted.planning("task.dispatch", { expectedRevision: (await state(submitted.context)).revision, tasks: [{ ...workItem("read"), kind: "create_bot" }] });
  await ledger.sweep();
  const current = async () => (await state(submitted.context)).tasks[0]!;
  expect(await current()).toMatchObject({ status: "needs_decision", botId: assistant, result: expect.stringContaining("还没有设置助理") });

  await store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,'助理','fixture','deepseek','','')", [assistant]);
  await submitted.planning("task.rework", { expectedRevision: (await state(submitted.context)).revision, taskId: (await current()).id, goal: "Draft it", acceptance: "A draft" });
  await ledger.sweep();
  const task = await current();
  expect(task).toMatchObject({ status: "working", botId: assistant });
  const chat = await store.db.get<{ hidden: number; workspace_path: string | null }>("SELECT hidden,workspace_path FROM conversations WHERE id=?", [task.conversationId!]);
  expect(chat!.hidden).toBe(1);
  expect(chat!.workspace_path).not.toBe(root);
});

it("hands a finished Bot draft to the owner exactly once and retries a missing draft", async () => {
  const submitted = await submit("New Bot");
  await submitted.planning("spec.save", { spec: "A reviewer Bot" });
  await submitted.planning("task.dispatch", { expectedRevision: (await state(submitted.context)).revision, tasks: [{ ...workItem("read"), kind: "create_bot" }] });
  await ledger.sweep();
  const current = async () => (await state(submitted.context)).tasks[0]!;
  await reply(await current(), "complete", "Here is my plan");
  await ledger.sweep();
  expect(await current()).toMatchObject({ status: "working", attempts: 2, botId: "creator" });
  await reply(await current(), "complete", `Reviews code.\n\n\`\`\`tarobird-bot\n{"name":"Reviewer","engine":"deepseek","model":"deepseek-v4.1-flash","effort":"high"}\n\`\`\``);
  await ledger.sweep();
  expect(await current()).toMatchObject({ status: "done" });
  expect(parseProjectBotDraft((await ownerNotices()).at(-1)!)).toMatchObject({ name: "Reviewer", engine: "deepseek" });
});

it("explains a git failure that needs the owner instead of retrying it", async () => {
  vi.mocked(git.prepare).mockRejectedValueOnce(new ProjectGitError("folder_not_found", "missing"));
  const submitted = await submit("No folder");
  await dispatch(submitted, [workItem("write")]);
  await ledger.sweep();
  expect((await state(submitted.context)).tasks[0]).toMatchObject({ status: "needs_decision", attempts: 1, result: "工程文件夹不存在。" });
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
  expect(options.stop).toHaveBeenCalledWith("owner", running!.botId, running!.conversationId, running!.inputMessageId);
  expect((await state(stop)).tasks.map(task => task.status)).toEqual(["working", "cancelled", "cancelled", "cancelled", "cancelled"]);
  await reply(running!, "complete", "Stopped", response);
  await ledger.sweep();
  const stopped = await state(stop);
  expect(stopped.requirements[0]?.status).toBe("cancelled");
  expect(stopped.tasks.map(task => task.status)).toEqual(Array(5).fill("cancelled"));
});

it("lets a stop win over a write task that finishes at the same moment", async () => {
  const submitted = await submit("Stop race");
  await dispatch(submitted, [workItem("write")]);
  await ledger.sweep();
  const [running] = (await state(submitted.context)).tasks;
  let stop!: Awaited<ReturnType<typeof ownerText>>;
  vi.mocked(git.commit).mockImplementationOnce(async () => {
    stop = await ownerText("Stop this requirement");
    await call("sa", home, stop, "stop.request", { requirementId: submitted.saved.id });
    return { commits: ["a".repeat(40)], changedFiles: ["a.txt"] } as never;
  });
  await reply(running!, "complete", "Finished anyway");
  await ledger.sweep();
  await ledger.sweep();
  const after = await state(stop);
  expect(after.tasks[0]?.status).toBe("cancelled");
  expect(after.requirements[0]?.status).toBe("cancelled");
  expect((await ownerNotices()).join("\n")).not.toContain("任务完成");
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

async function archive(archived: boolean) {
  await store.db.run("UPDATE meta SET value=json_set(value,'$.archived',json(?)) WHERE key GLOB 'projects:v1:*'", [String(archived)]);
}

it("stops running work when the project is archived and continues it in the same place when it is restored", async () => {
  const submitted = await submit("Pause work");
  await dispatch(submitted, [workItem("write", 1), workItem("write", 2), workItem("read", 3)]);
  await ledger.sweep();
  const [running, unseen, finished] = (await state(submitted.context)).tasks;
  const response = await reply(running!, "streaming", "Half way");
  await reply(finished!, "complete", "Complete before the pause");
  await archive(true);
  await ledger.sweep(); await ledger.sweep();
  expect(options.stop).toHaveBeenCalledWith("owner", running!.botId, running!.conversationId, running!.inputMessageId);
  expect(vi.mocked(options.stop).mock.calls.every(([, , , input]) => input === running!.inputMessageId)).toBe(true);
  expect((await ledger["state"]("fixture")).tasks).toMatchObject([
    { status: "working", inputMessageId: running!.inputMessageId }, { status: "queued", attempts: 0 }, { status: "working", inputMessageId: finished!.inputMessageId },
  ]);
  await reply(running!, "error", "Stopped", response);
  await ledger.sweep(); await ledger.sweep();
  expect((await ledger["state"]("fixture")).tasks.map(task => task.status)).toEqual(["queued", "queued", "working"]);
  expect(await ownerNotices()).toEqual([]);

  await archive(false);
  await ledger.sweep(); await ledger.sweep();
  const after = (await state(submitted.context)).tasks;
  expect(after).toMatchObject([
    { status: "working", attempts: 1, conversationId: running!.conversationId, branch: running!.branch },
    { status: "working", attempts: 1, conversationId: unseen!.conversationId, branch: unseen!.branch }, { status: "done" },
  ]);
  expect(after[0]!.inputMessageId).not.toBe(running!.inputMessageId);
  expect(await ownerNotices()).toEqual([expect.stringContaining("Complete before the pause")]);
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
    await call("sa", home, await ownerText(`Please merge ${item.title}`), "merge.request", { taskIds: [item.id] });
    await decide(true);
  }
  const plan = await state(submitted.context);
  await submitted.planning("task.dispatch", { expectedRevision: plan.revision, tasks: [workItem("read", 3)] });
  let release!: () => void;
  const blocker = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const merging = new Promise<void>(resolve => { started = resolve; });
  vi.mocked(git.integrate).mockImplementationOnce(async ({ task }) => {
    await store.db.serial(async () => undefined);
    started();
    await blocker;
    return integrated(task);
  });
  const sweeping = ledger.sweep();
  try {
    await merging;
    await ledger.sweep();
    const tasks = (await state(submitted.context)).tasks.slice(2);
    expect(tasks.map(task => [task.kind, task.status])).toEqual([["merge", "working"], ["merge", "queued"], ["read", "working"]]);
    expect(git.integrate).toHaveBeenCalledTimes(1);
  } finally { release(); await sweeping; }
  await reply((await state(submitted.context)).tasks[2]!, "complete", "集成结果：通过");
  await ledger.sweep();
  expect((await state(submitted.context)).tasks.slice(2, 4).map(task => task.status)).toEqual(["done", "working"]);
});

it("does not opt an old project into the ledger or bump its schema version", async () => {
  await store.db.run("UPDATE meta SET value=json_remove(value,'$.framework','$.roles') WHERE key GLOB 'projects:v1:*'");
  const input = await ownerText("Existing project conversation");
  await expect(call("sa", home, input, "status")).rejects.toThrow("source_project_not_found");
  await ledger.sweep();
  expect(await latestInput("sa", home)).toBe(input);
  expect(await store.db.get("SELECT value FROM meta WHERE key='schema_version'")).toEqual({ value: "30" });
  expect(await store.db.get("SELECT 1 FROM sa2_projects")).toBeUndefined();
});

it("gives routers a short index that marks unmerged work, and full details on request", async () => {
  const first = await submit("First");
  await dispatch(first, [workItem("write")]);
  await ledger.sweep();
  const task = (await state(first.context)).tasks[0]!;
  await reply(task, "complete", `${"长".repeat(15_000)}\n任务结果：完成`);
  await ledger.sweep();
  const status = async (context = first.context) => (await call("sa", home, context, "status", {}, "same_request")).state!;
  const overview = await status();
  expect(JSON.stringify(overview).length).toBeLessThan(2500);
  expect(overview.requirements).toEqual([expect.objectContaining({ id: first.saved.id, label: "需求 A", originalText: "First" })]);
  expect(overview.requirements[0]).not.toHaveProperty("spec");
  expect((await first.planning("status")).state!.requirements[0]).toMatchObject({ spec: "Agreed scope" });
  expect(overview.tasks[0]).toMatchObject({ id: task.id, status: "done", merged: false });
  expect(overview.tasks[0]).not.toHaveProperty("result");
  const { result } = (await call("sa", home, first.context, "report.read", { taskId: task.id })).task!;
  expect(result!.length).toBeLessThan(10_100);
  expect(result).toContain("任务结果：完成");

  await call("sa", home, await ownerText("Merge it"), "merge.request", { taskIds: [task.id] });
  await decide(true);
  await store.db.run("UPDATE sa2_tasks SET status='done' WHERE kind='merge'");
  // The same requestId in a later call must not replay an old picture.
  expect((await status()).tasks[0]).toMatchObject({ id: task.id, merged: true });
  await store.db.run("UPDATE sa2_tasks SET updated_at=updated_at+100000 WHERE id=?", [task.id]);
  expect((await status()).tasks[0]).toMatchObject({ id: task.id, merged: false });

  // Old finished requirements leave the index unless their work is still waiting to be merged.
  for (let seq = 2; seq <= 30; seq++) await store.db.run(`INSERT INTO sa2_requirements(id,project_id,seq,title,original_text,spec,status,created_at,updated_at)
    VALUES(?,'fixture',?,?,?,?,'done',1,1)`, [`old_${seq}`, seq, `Old ${seq}`, "x".repeat(5000), "s".repeat(3000)]);
  const later = await status();
  expect(later.requirements.map(({ id }) => id)).toEqual([first.saved.id, ...Array.from({ length: 20 }, (_, index) => `old_${index + 11}`)]);
  expect(later.note).toContain("9 个更早");
  const { memory } = await first.planning("memory.read");
  expect(memory!.specs).toHaveLength(30);
  expect(memory!.specs.filter(({ spec }) => spec)).toHaveLength(3);
  expect(memory!.note).toContain("requirementId");
  expect((await first.planning("memory.read", { requirementId: "old_2" })).memory!.specs).toEqual([expect.objectContaining({ spec: "s".repeat(3000) })]);
});

it("keeps one merge card per set of work and lets a wider request replace a narrower one", async () => {
  const submitted = await submit("Two parts");
  await dispatch(submitted, [workItem("write", 1), workItem("write", 2)]);
  await ledger.sweep();
  for (const task of (await state(submitted.context)).tasks) await reply(task, "complete", "Finished\n任务结果：完成");
  await ledger.sweep();
  const [one, two] = (await state(submitted.context)).tasks.map(({ id }) => id) as [string, string];
  const ask = async (taskIds: string[]) => (await call("sa", home, await ownerText("Merge"), "merge.request", { taskIds })).approval!.id;
  const narrow = await ask([one]);
  expect(await ask([one])).toBe(narrow);
  const wide = await ask([one, two]);
  expect(await ask([two, one])).toBe(wide);
  await ledger.sweep();
  expect((await state(submitted.context)).pendingApprovals.map(({ id }) => id)).toEqual([wide]);
  expect(await store.db.all("SELECT approval_id FROM sa2_cards WHERE state='pending'")).toEqual([{ approval_id: wide }]);
});
