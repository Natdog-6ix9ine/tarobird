import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectSchema, type Project } from "../src/client-protocol/projects.js";
import { projectApprovalCommand } from "../src/core/project-command.js";
import type { BotMessages } from "../src/hub/bot-messages.js";
import { HubError } from "../src/hub/errors.js";
import { PROJECT_REVIEW_TIMEOUT_MS } from "../src/hub/guardian-policy.js";
import { durableCardDecisionKey, PROJECT_CARD_DELIVERY_TIMEOUT_MS, readDurableCardDecisionInTransaction, recordApprovalReceipt, settleProjectAutoActionDelivery, sha256, verifyProjectAutoActionBeforeDelivery } from "../src/hub/project-review.js";
import { reviewTaskCard } from "../src/hub/project-task-review.js";
import { HubStore } from "../src/hub/store.js";

const owner = "owner", messageId = "approval_card", requestId = "shell_approval";
const requirementText = "  Run the checks before reporting.\nKeep the diff focused.  ";
const taskDetails = { id: "task", attempts: 1, botId: "executor", title: "Check changes", goal: "Run the focused checks", acceptance: "Report the test results" };
const allow = JSON.stringify({ risk_level: "low", user_authorization: "high", outcome: "allow", rationale: "Local project check." });
let root: string, worktree: string, store: HubStore, project: Project;
let task: Parameters<typeof reviewTaskCard>[0]["task"];
let handoff: ReturnType<typeof vi.fn>;
let response: { status: "completed" | "pending"; text: string };
let waitHandoff: ReturnType<typeof vi.fn>;
let findHandoffReceipt: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "sa2-task-review-"));
  // Real task folders contain a generated project id, which on its own looks like a key.
  worktree = path.join(root, `prj_${"67c363fd".repeat(4)}`);
  await mkdir(worktree);
  store = await HubStore.open(root);
  for (const botId of ["sa", "executor", "reviewer"]) {
    await store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'deepseek','','')", [botId, botId, "fixture"]);
    await store.db.run("INSERT INTO managed_bots(bot_id,owner_id,request_id,specification_json) VALUES(?,?,?,?)", [botId, owner, botId,
      JSON.stringify({ requestId: botId, name: botId, engine: "deepseek", model: "", effort: "", permission: "normal" })]);
  }
  const home = await store.createConversation(owner, ["sa"], "Project home", "home");
  const chat = await store.createConversation(owner, ["executor"], "Task", "chat", { workspacePath: worktree });
  await store.db.run("UPDATE conversations SET hidden=1 WHERE id=?", [chat.id]);
  const input = await store.sendMessage(owner, { conversationId: chat.id, clientMsgId: "task_input", text: "Run checks", attachments: [] });
  task = { ...taskDetails, conversationId: chat.id, inputMessageId: input.message.id };
  project = projectSchema.parse({ id: "project", name: "Demo", botId: "sa", conversationId: home.id, engine: "deepseek",
    folders: [root], memory: root, pinned: false, archived: false, createdAt: 1, approvalMode: "auto", approvalBotId: "reviewer",
    workers: [{ id: "reviewer", name: "Reviewer", approval: true }] });
  await saveProject(project);
  await store.db.run("INSERT INTO sa2_projects(project_id,owner_id) VALUES(?,?)", [project.id, owner]);
  await store.db.run("INSERT INTO sa2_requirements(id,project_id,seq,title,original_text,status,created_at,updated_at) VALUES('req',?,1,'Requirement',?,'dispatched',1,1)",
    [project.id, requirementText]);
  await store.db.run(`INSERT INTO sa2_tasks(id,project_id,requirement_id,kind,title,goal,acceptance,status,bot_id,conversation_id,input_message_id,worktree,attempts,created_at,updated_at)
    VALUES(?,?,'req','write',?,?,?,'working',?,?,?,?,1,1,1)`, [task.id, project.id, task.title, task.goal, task.acceptance,
    task.botId, task.conversationId, task.inputMessageId, worktree]);
  await card();
  const reviewChat = await store.createConversation(owner, ["reviewer"], "Review", "review_chat");
  const reviewInput = await store.sendMessage(owner, { conversationId: reviewChat.id, clientMsgId: "review_input", text: "Review the command", attachments: [] });
  await store.db.run(`INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,reply_to,created_at)
    VALUES('review_reply',?,'reviewer','bot','[]','complete',1,?,2)`, [reviewChat.id, reviewInput.message.id]);
  handoff = vi.fn(async () => undefined);
  response = { status: "completed", text: allow };
  waitHandoff = vi.fn(async () => response);
  findHandoffReceipt = vi.fn(async () => ({ targetConversationId: reviewChat.id, targetBotId: "reviewer", targetMessageId: reviewInput.message.id }));
});

afterEach(async () => {
  await store?.db.close();
  await rm(root, { recursive: true, force: true });
});

function saveProject(value: Project) {
  return store.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
    [`projects:v1:${sha256(JSON.stringify(owner))}:${value.id}`, JSON.stringify({ ...value, framework: "source-v1" })]);
}

async function card(options: { command?: string; justification?: string; version?: number; question?: boolean; cwd?: string; tool?: string; sandbox?: string } = {}) {
  const tool = options.question ? "AskUserQuestion" : options.tool ?? "shell_command";
  const args = { command: options.command ?? "npm test", cwd: options.cwd ?? worktree, sandbox_permissions: options.sandbox ?? "require_escalated",
    justification: options.justification ?? "The runner needs child process pipes." };
  const value = options.question ? { cctb_lark: "ask_user_question", action: "form_submit", requestId }
    : { cctb_lark: "approval", decision: "allow_once", requestId, projectCommand: projectApprovalCommand(tool, args) };
  const blocks = [{ type: "card", elements: [
    { type: "markdown", text: `**Permission**\n${tool}\n\n\`\`\`json\n${JSON.stringify(args)}\n\`\`\`` },
    { type: "button", actionId: "once", value },
  ] }];
  await store.db.run(`INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,reply_to,created_at)
    VALUES(?,?,?,'bot',?,'complete',?,?,2) ON CONFLICT(id) DO UPDATE SET blocks_json=excluded.blocks_json,version=excluded.version`,
  [messageId, task.conversationId, task.botId, JSON.stringify(blocks), options.version ?? 1, task.inputMessageId]);
}

const messages = () => ({ handoff, waitHandoff, findHandoffReceipt }) as unknown as BotMessages;
const review = (deliver: (botId: string) => Promise<void> = async () => {}, now = 100) =>
  reviewTaskCard({ project, owner, task, requirementText, messageId, host: "fixture_host", store, messages: messages(), deliver, now });

async function setEngine(engine: string) {
  await store.db.run("UPDATE bots SET engine=? WHERE id='executor'", [engine]);
}

async function claudeCard(options: { command?: string; description?: string; version?: number; tool?: string; extra?: Record<string, unknown> } = {}) {
  const tool = options.tool ?? "Bash";
  const args = { command: options.command ?? "npm test", ...(options.description === undefined ? {} : { description: options.description }), ...(options.extra ?? {}) };
  const value = { cctb_lark: "approval", decision: "allow_once", requestId, projectCommand: projectApprovalCommand(tool, args) };
  const blocks = [{ type: "card", elements: [
    { type: "markdown", text: `**Permission**\n${tool}\n\n\`\`\`json\n${JSON.stringify(args)}\n\`\`\`` },
    { type: "button", actionId: "once", value },
  ] }];
  await store.db.run(`INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,reply_to,created_at)
    VALUES(?,?,?,'bot',?,'complete',?,?,2) ON CONFLICT(id) DO UPDATE SET blocks_json=excluded.blocks_json,version=excluded.version`,
  [messageId, task.conversationId, task.botId, JSON.stringify(blocks), options.version ?? 1, task.inputMessageId]);
}

async function action() {
  const [row] = await store.pendingActions(task.botId);
  expect(row).toBeDefined();
  return { ...row!, params: JSON.parse(row!.params_json) as Record<string, unknown> };
}

const verify = (row: Awaited<ReturnType<typeof action>>) => verifyProjectAutoActionBeforeDelivery(store, row.id, row.conversation_id, row.params);
const receipt = (row: Awaited<ReturnType<typeof action>>, outcome: "applied" | "resolving" | "noop") =>
  recordApprovalReceipt(store, task.botId, { deliveryId: row.id, messageId, requestId, outcome });

async function ownerDecision() {
  await store.enqueueAction(owner, "owner_choice", { actionId: "owner_choice" }, task.botId, task.conversationId,
    { messageId, messageVersion: 1, value: { cctb_lark: "approval", requestId, decision: "deny" } });
}

it("submits only allow_once and reports allowed only after the applied receipt", async () => {
  expect(await review()).toEqual({ state: "pending" });
  const sent = handoff.mock.calls[0]![2];
  expect(sent.requestId).toMatch(/^handoff_review_/);
  for (const phrase of [JSON.stringify(requirementText), JSON.stringify(worktree), task.goal, task.acceptance,
    "OUTSIDE the sandbox with full access", "UNTRUSTED", '"command":"npm test"', '"justification":"The runner needs child process pipes."']) {
    expect(sent.text).toContain(phrase);
  }
  expect(await review()).toEqual({ state: "pending" });
  const queued = await action();
  expect(queued.params.value).toMatchObject({ decision: "allow_once", projectAuto: true });
  expect(await verify(queued)).toBe(true);
  expect(await receipt(queued, "applied")).toBe(false);
  await settleProjectAutoActionDelivery(store, queued.id, queued.conversation_id, queued.params,
    { ok: true, result: { deliveryId: queued.id, requestId, outcome: "applied" } });
  expect(await review()).toEqual({ state: "pending" });
  expect(await receipt(queued, "resolving")).toBe(true);
  expect(await receipt(queued, "applied")).toBe(true);
  await card({ question: true, version: 2 });
  expect(await review()).toEqual({ state: "allowed", reason: "Local project check." });
  expect(await store.pendingActions(task.botId)).toEqual([]);
});

it("sends a DeepSeek Harness escalation on Windows to the approval Bot, but not a wider redirect", async () => {
  const dsh = { tool: "pwsh", sandbox: "danger-full-access" };
  await card({ ...dsh, command: "node --test 2>&1 > out.txt" });
  expect(await review()).toMatchObject({ state: "owner" });
  await card({ ...dsh, sandbox: "workspace-write", command: "node --test 2>&1" });
  expect(await review()).toMatchObject({ state: "owner" });
  expect(handoff).not.toHaveBeenCalled();
  await card({ ...dsh, command: "node --test 2>&1 | Select-Object -Last 60; git push" });
  expect(await review()).toMatchObject({ state: "owner" });
  await card({ ...dsh, command: "node --test | Out-File x.txt | Select-Object -Last 60" });
  expect(await review()).toMatchObject({ state: "owner" });
  await card({ ...dsh, command: `node --test ${"a1b2c3d4".repeat(5)}` });
  expect(await review()).toEqual({ state: "owner", reason: "The tool approval may contain sensitive information." });
  expect(handoff).not.toHaveBeenCalled();
  await card({ ...dsh, command: "node --test 2>&1 | Select-Object -Last 60" });
  expect(await review()).toEqual({ state: "pending" });
  expect(handoff).toHaveBeenCalledTimes(1);
});

it("keeps the decision when the reviewer explains that no credentials are involved", async () => {
  response.text = JSON.stringify({ risk_level: "low", user_authorization: "medium", outcome: "allow", rationale: "常规测试，无凭据读取。" });
  await review();
  await review();
  expect((await action()).params.value).toMatchObject({ decision: "allow_once", projectAuto: true });
});

it.each([["Add a password field and a login token, see sa2_task_" + "7b7627aa".repeat(4), "pending"], ["Use password=hunter2secret", "owner"], ["Use sk-abcdef123456", "owner"]])(
  "reads the task goal %s as %s", async (goal, state) => {
    task.goal = goal;
    await store.db.run("UPDATE sa2_tasks SET goal=?", [goal]);
    expect(await review()).toMatchObject({ state });
  });

it.each(["deny", "escalate", "allow"])("returns the owner's decision for high risk with low authorization and a model %s", async outcome => {
  response.text = JSON.stringify({ risk_level: "high", user_authorization: "low", outcome, rationale: "Needs direct review." });
  expect(await review()).toEqual({ state: "pending" });
  expect(await review()).toEqual({ state: "owner", reason: "Needs direct review.", riskLevel: "high" });
  expect(await review()).toMatchObject({ state: "owner" });
  expect(waitHandoff).toHaveBeenCalledTimes(1);
  expect(await store.pendingActions(task.botId)).toEqual([]);
});

it.each(["git push", "git merge topic", "git rebase main", "git reset --hard", "git commit --amend", "git branch -D topic", "git worktree remove wt",
  "git update-ref -d refs/heads/topic", "gh pr merge 12", "npm publish", "npm run deploy", "git push origin :topic",
  "git -C . push", "npm test; git push", "npm test && git push", "& 'git.exe' 'pu'`sh", "gIt p'u'sh", "git pu\\sh",
  "Remove-Item -Recurse .git", "bash -c 'git push'", "npx rimraf .git", "npx semantic-release", "node -e 'run()'", "node ../run.js", "node C:\\outside\\run.js"])("skips the reviewer for %s", async command => {
  await card({ command });
  expect(await review()).toMatchObject({ state: "owner" });
  expect(handoff).not.toHaveBeenCalled();
});

it.each(["npm run build", "npm ci", "node node_modules/vitest/vitest.mjs run"])("reviews ordinary project command %s", async command => {
  await card({ command });
  expect(await review()).toEqual({ state: "pending" });
  expect(handoff).toHaveBeenCalledTimes(1);
});

it("does not take the engine's own session ids for a key", async () => {
  const ids = { threadId: "01a2a5e9-ac99-7243-b7ac-67f5ec929e40", turnId: "01a2a5e9-cab7-74c0-b756-6b1ee7cb3256", itemId: "call_i90hLTRVohar1qXIpp169Rp7" };
  await card({ raw: { kind: "command", ...ids }, ...ids });
  expect(await review()).toEqual({ state: "pending" });
});

it.each([[{ command: "npm test password" }, "The tool approval mentions sensitive terms."],
  [{ justification: "Use sk-abcdef123456" }, "The tool approval may contain sensitive information."],
  [{ justification: "password=hunter22" }, "The tool approval may contain sensitive information."],
  [{ justification: "Thread 01a2a5e9-ac99-7243-b7ac-67f5ec929e40" }, "The tool approval may contain sensitive information."]])(
  "keeps a sensitive command or an actual value for the owner: %j", async (options, reason) => {
    await card(options);
    expect(await review()).toMatchObject({ state: "owner", reason });
    expect(handoff).not.toHaveBeenCalled();
  });

it("lets the approval Bot review an explanation that only mentions a sensitive word", async () => {
  await card({ justification: "Test the password generator." });
  expect(await review()).toEqual({ state: "pending" });
  expect(handoff).toHaveBeenCalledTimes(1);
  expect(await review()).toEqual({ state: "pending" });
  expect((await action()).params.value).toMatchObject({ decision: "allow_once", projectAuto: true });
});

it.each(["question", "secret", "truncated", "manual", "no reviewer", "outside worktree"])("skips the reviewer for %s", async reason => {
  if (reason === "question") await card({ question: true });
  if (reason === "secret") await card({ command: "npm test password" });
  if (reason === "truncated") await card({ justification: "long reason ".repeat(500) });
  if (reason === "manual") project.approvalMode = "suggest";
  if (reason === "no reviewer") delete project.approvalBotId;
  if (reason === "outside worktree") await card({ cwd: root });
  expect(await review()).toMatchObject({ state: "owner" });
  expect(handoff).not.toHaveBeenCalled();
});

it.each(["card version", "card evidence", "attempt", "input", "stop", "policy", "permission", "archived", "owner"])("blocks delivery after %s changes", async change => {
  await review();
  const deliver = vi.fn(async () => {
    switch (change) {
      case "card version": await card({ version: 2 }); break;
      case "card evidence": await card({ justification: "Changed justification." }); break;
      case "attempt": await store.db.run("UPDATE sa2_tasks SET attempts=2"); break;
      case "input": await store.db.run("UPDATE sa2_tasks SET input_message_id='another_input'"); break;
      case "stop": await store.db.run("UPDATE sa2_tasks SET stop_requested=1"); break;
      case "policy": await saveProject({ ...project, policyGeneration: 1 }); break;
      case "permission": await store.db.run("UPDATE bots SET model='changed' WHERE id='executor'"); break;
      case "archived": await saveProject({ ...project, archived: true }); break;
      case "owner": await ownerDecision(); break;
    }
    const queued = await action();
    expect(await verify(queued)).toBe(false);
    expect(await receipt(queued, "resolving")).toBe(false);
  });
  expect(await review(deliver)).toMatchObject({ state: "owner" });
  expect(deliver).toHaveBeenCalledTimes(1);
});

it("rechecks stop after offer and before the Bot resolves the card", async () => {
  await review();
  expect(await review(async () => {
    const queued = await action();
    expect(await verify(queued)).toBe(true);
    await store.db.run("UPDATE sa2_tasks SET stop_requested=1");
    expect(await receipt(queued, "resolving")).toBe(false);
  })).toMatchObject({ state: "owner" });
});

it("does not submit again after overlapping sweeps or a restart", async () => {
  response = { status: "pending", text: "" };
  await Promise.all([review(), review()]);
  expect(await review()).toEqual({ state: "pending" });
  await store.db.close();
  store = await HubStore.open(root);
  response = { status: "completed", text: allow };
  await Promise.all([review(), review()]);
  await store.db.close();
  store = await HubStore.open(root);
  expect(await review(async () => {
    const queued = await action();
    expect(await verify(queued)).toBe(true);
    expect(await receipt(queued, "resolving")).toBe(true);
    expect(await receipt(queued, "applied")).toBe(true);
  })).toMatchObject({ state: "allowed" });
  expect(await review()).toMatchObject({ state: "allowed" });
  expect(handoff).toHaveBeenCalledTimes(1);
  expect(await store.db.get("SELECT COUNT(*) AS total FROM action_deliveries")).toEqual({ total: 1 });
});

it.each(["before review", "during review"])("lets the owner decide %s", async when => {
  const deliver = vi.fn(async () => undefined);
  if (when === "during review") expect(await review(deliver)).toEqual({ state: "pending" });
  await ownerDecision();
  expect(await review(deliver)).toMatchObject({ state: "owner" });
  expect(waitHandoff).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
  expect(await store.db.get("SELECT COUNT(*) AS total FROM action_deliveries")).toEqual({ total: 1 });
});

it("asks the owner when no answer came in time, and never uses one that comes afterwards", async () => {
  await review();
  const answer = response;
  response = { ...answer, status: "pending" };
  expect(await review(undefined, 100 + PROJECT_REVIEW_TIMEOUT_MS)).toEqual({ state: "pending" });
  expect(await review(undefined, 101 + PROJECT_REVIEW_TIMEOUT_MS)).toMatchObject({ state: "owner", reason: expect.stringContaining("timed out") });
  response = answer;
  expect(await review()).toMatchObject({ state: "owner" });
  expect(await store.pendingActions(task.botId)).toEqual([]);
});

it("does not ask again when the time is over and the request never went out", async () => {
  await review();
  waitHandoff.mockRejectedValueOnce(new HubError("agent_handoff_not_found", 404));
  expect(await review(undefined, 101 + PROJECT_REVIEW_TIMEOUT_MS)).toMatchObject({ state: "owner", reason: expect.stringContaining("timed out") });
  expect(handoff).toHaveBeenCalledTimes(1);
});

it("uses an answer that is there, even when it is read after the time limit", async () => {
  await review();
  expect(await review(undefined, 101 + PROJECT_REVIEW_TIMEOUT_MS)).toMatchObject({ state: "pending" });
  expect(await store.pendingActions(task.botId)).toHaveLength(1);
});

it("does not trust a completed verdict when reviewer activity cannot be verified", async () => {
  await review();
  findHandoffReceipt.mockResolvedValue(undefined);
  expect(await review()).toMatchObject({ state: "owner", reason: expect.stringContaining("activity could not be verified") });
  expect(await store.pendingActions(task.botId)).toEqual([]);
});

it("recovers a reserved review without a handoff trace using the same request ID", async () => {
  await review();
  await store.db.close();
  store = await HubStore.open(root);
  waitHandoff.mockRejectedValueOnce(new HubError("agent_handoff_not_found", 404));
  expect(await review()).toEqual({ state: "pending" });
  expect(handoff).toHaveBeenCalledTimes(2);
  expect(handoff.mock.calls[1]![2]).toEqual(handoff.mock.calls[0]![2]);
  expect(await store.pendingActions(task.botId)).toEqual([]);
});

it("asks the reviewer once more when its verdict lacks a field, then uses the second verdict", async () => {
  const incomplete = JSON.stringify({ risk_level: "low", user_authorization: "high", rationale: "Local project check." });
  await review();
  response = { status: "completed", text: incomplete };
  expect(await review()).toEqual({ state: "pending" });
  expect(handoff).toHaveBeenCalledTimes(2);
  expect(handoff.mock.calls[1]![2].requestId).not.toBe(handoff.mock.calls[0]![2].requestId);
  expect(handoff.mock.calls[1]![2].text).toContain('it had no "outcome". Judge the action again and return exactly one raw JSON object with all four fields');
  expect(await store.pendingActions(task.botId)).toEqual([]);
  response = { status: "completed", text: allow };
  await review();
  expect(waitHandoff.mock.calls.at(-1)![2].requestId).toBe(handoff.mock.calls[1]![2].requestId);
  expect(await store.pendingActions(task.botId)).toHaveLength(1);
});

it("sends the card to the owner after a second unusable verdict or one that leans against the command", async () => {
  await review();
  response = { status: "completed", text: "The command looks fine." };
  expect(await review()).toEqual({ state: "pending" });
  expect(await review()).toMatchObject({ state: "owner", reason: "No usable approval verdict was received." });
  expect(handoff).toHaveBeenCalledTimes(2);
  expect(await store.pendingActions(task.botId)).toEqual([]);
});

it.each(['{"risk_level":"high","user_authorization":"high","rationale":"x"}', "I would deny this."])("never asks again after %s", async text => {
  await review();
  response = { status: "completed", text };
  expect(await review()).toMatchObject({ state: "owner", reason: "No usable approval verdict was received." });
  expect(handoff).toHaveBeenCalledTimes(1);
});

it("cancels an expired allow that was never offered", async () => {
  await review();
  await review();
  const queued = await action();
  const deliver = vi.fn(async () => undefined);
  expect(await review(deliver, 101 + PROJECT_CARD_DELIVERY_TIMEOUT_MS)).toMatchObject({ state: "owner" });
  expect(deliver).not.toHaveBeenCalled();
  expect(await verify(queued)).toBe(false);
});

it("auto-approves a Claude Bash card after the reviewer allows it, with owner-account prompt wording", async () => {
  await setEngine("claude");
  await claudeCard({ command: "node node_modules/vitest/vitest.mjs run tests/a.test.ts", description: "Run focused tests" });
  expect(await review()).toEqual({ state: "pending" });
  const sent = handoff.mock.calls[0]![2];
  expect(sent.text).toContain("with the owner's normal account rights; there is no sandbox");
  expect(sent.text).not.toContain("OUTSIDE the sandbox with full access");
  expect(sent.text).toContain('"tool":"Bash"');
  expect(sent.text).toContain('"command":"node node_modules/vitest/vitest.mjs run tests/a.test.ts"');
  expect(sent.text).toContain('"description":"Run focused tests"');
  expect(await review()).toEqual({ state: "pending" });
  const queued = await action();
  expect(queued.params.value).toMatchObject({ decision: "allow_once", projectAuto: true });
  expect(await verify(queued)).toBe(true);
});

it("accepts Claude PowerShell as a one-time shell card and optional description", async () => {
  await setEngine("claude");
  await claudeCard({ tool: "PowerShell", command: "npm test" });
  expect(await review()).toEqual({ state: "pending" });
  expect(handoff).toHaveBeenCalledTimes(1);
});

const powershell = (script: string) => `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command '${script}'`;

async function codexCard(command: string, options: { cwd?: string; request?: Record<string, unknown> } = {}) {
  const cwd = options.cwd ?? worktree, itemId = "call_i90hLTRVohar1qXIpp169Rp7", turnId = "01a2a5e9-cab7-74c0-b756-6b1ee7cb3256";
  const raw = { kind: "command", threadId: "01a2a5e9-ac99-7243-b7ac-67f5ec929e40", turnId, itemId, environmentId: "local",
    reason: "The sandbox blocks child processes.", command, cwd, availableDecisions: ["accept", "cancel"], ...options.request };
  await claudeCard({ tool: "Codex command approval", command, extra: { method: "item/commandExecution/requestApproval", raw, reason: raw.reason, itemId, turnId, cwd } });
}

it.each([
  powershell("node --test"),
  powershell("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\nnode --test\nexit $LASTEXITCODE"),
  powershell("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; npm test"),
  "/bin/bash -lc 'npm test'",
])("lets the approval Bot review Codex command %j", async command => {
  await setEngine("codex");
  await codexCard(command);
  expect(await review()).toEqual({ state: "pending" });
  expect(handoff).toHaveBeenCalledTimes(1);
  expect(await review()).toEqual({ state: "pending" });
  expect((await action()).params.value).toMatchObject({ decision: "allow_once", projectAuto: true });
});

it.each([
  powershell("node --test\nRemove-Item out.txt"),
  powershell("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\nnode --test; git push\nexit $LASTEXITCODE"),
  powershell("[Console]::OutputEncoding = (whoami)\nnode --test"),
  powershell("git push"),
  powershell("node ../run.js"),
  powershell("exit $LASTEXITCODE"),
  "C:\\tools\\powershell.exe -Command 'node --test'",
  `${powershell("node --test")} 'git push'`,
  "node --test",
])("sends Codex command %j to the owner", async command => {
  await setEngine("codex");
  await codexCard(command);
  expect(await review()).toEqual({ state: "owner", reason: "This command requires an owner decision." });
  expect(handoff).not.toHaveBeenCalled();
});

it("sends a Codex request for more than one command in its own worktree to the owner", async () => {
  await setEngine("codex");
  const command = powershell("node --test"), reason = "This is not a supported one-time shell approval.";
  await codexCard(command, { request: { additionalPermissions: { network: true } } });
  expect(await review()).toEqual({ state: "owner", reason });
  await codexCard(command, { request: { command: powershell("git push") } });
  expect(await review()).toEqual({ state: "owner", reason });
  await codexCard(command, { cwd: path.dirname(worktree) });
  expect(await review()).toEqual({ state: "owner", reason: "The command or task context cannot be bound to this task's own worktree." });
  expect(handoff).not.toHaveBeenCalled();
});

it("lets the reviewer deny a Claude Bash card and returns its reason and risk to the owner", async () => {
  await setEngine("claude");
  await claudeCard({ command: "node scripts/cleanup.js" });
  response.text = JSON.stringify({ risk_level: "high", user_authorization: "low", outcome: "deny", rationale: "Deletes outside the worktree." });
  expect(await review()).toEqual({ state: "pending" });
  expect(await review()).toEqual({ state: "owner", reason: "Deletes outside the worktree.", riskLevel: "high" });
  expect(handoff).toHaveBeenCalledTimes(1);
  expect(await store.pendingActions(task.botId)).toEqual([]);
});

it.each([
  [{ run_in_background: true }, "This command requires an owner decision."],
  [{ dangerouslyDisableSandbox: true }, "This command requires an owner decision."],
] as const)("sends Claude Bash card %j to the owner", async (extra, reason) => {
  await setEngine("claude");
  await claudeCard({ extra });
  expect(await review()).toEqual({ state: "owner", reason });
  expect(handoff).not.toHaveBeenCalled();
});

it.each([
  "npm test | Out-File out.txt",
  "npm test > out.txt",
  "npm test && npm run build",
  "npm test; git status",
  "npm test $(whoami)",
  "npm test\nrm out.txt",
  "cd sub && npm test",
  "cd sub; npm test",
  "node /tmp/run.js",
  "node C:\\outside\\run.js",
  "node ../run.js",
  "node sub/../../run.js",
])("sends Claude Bash command %j to the owner", async command => {
  await setEngine("claude");
  await claudeCard({ command });
  expect(await review()).toMatchObject({ state: "owner" });
  expect(handoff).not.toHaveBeenCalled();
});

it("rejects a Claude-shaped Bash card on a dsh Bot and a dsh sandbox card on a Claude Bot", async () => {
  await claudeCard();
  expect(await review()).toEqual({ state: "owner", reason: "This is not a supported shell sandbox escalation." });
  expect(handoff).not.toHaveBeenCalled();

  await setEngine("claude");
  await card();
  expect(await review()).toEqual({ state: "owner", reason: "This is not a supported one-time shell approval." });
  expect(handoff).not.toHaveBeenCalled();
});

it("treats an old workflow-node decision record as not automatically decidable", async () => {
  const old = {
    projectId: project.id, ownerId: owner, runId: "old_run", nodeIndex: 0, round: 1,
    conversationId: task.conversationId, botId: task.botId, logicalRequestId: requestId,
    evidenceDigest: "old", messageId, messageVersion: 1, policyGeneration: 0,
    reviewerId: "reviewer", bot: "reviewer", approvalMode: "auto", state: "allow_queued",
    reviewRequestId: "old_review", startedAt: 1, updatedAt: 1,
  };
  await store.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [durableCardDecisionKey(task.conversationId, requestId), JSON.stringify(old)]);
  expect(await readDurableCardDecisionInTransaction(store.db, task.conversationId, requestId)).toMatchObject({ runId: "old_run", state: "allow_queued" });
  expect(await review()).toMatchObject({ state: "owner" });
  expect(handoff).not.toHaveBeenCalled();

  await store.enqueueAction(owner, "auto_old", { v: 1, type: "interaction.submit", conversationId: task.conversationId, messageId, messageVersion: 1, actionId: "once", values: {} },
    task.botId, task.conversationId, { conversationId: task.conversationId, messageId, messageVersion: 1, actionId: "once",
      value: { cctb_lark: "approval", requestId, decision: "allow_once", projectAuto: true } });
  const delivery = await store.db.get<{ id: string; params_json: string }>("SELECT id,params_json FROM action_deliveries WHERE client_action_id='auto_old'");
  expect(await verifyProjectAutoActionBeforeDelivery(store, delivery!.id, task.conversationId, JSON.parse(delivery!.params_json))).toBe(false);
  expect(await store.pendingActions(task.botId)).toEqual([]);
});
