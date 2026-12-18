import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../src/client-protocol/projects.js";
import { ProjectSnapshotCache, projectCapabilitySummary } from "../src/gateway/project-capability-summary.js";
import { HubDatabase } from "../src/hub/database.js";
import { HubStore } from "../src/hub/store.js";
import { Projects } from "../src/hub/projects.js";

let root: string, db: HubDatabase, project: Project, cache: ProjectSnapshotCache<string>;
const workspace = "C:\\outside\\private-folder";
const other = { id: "prj_foreign", name: "Language", botId: "other_sa", conversationId: "other_chat" };
const runKey = (name: string) => `agent-workflow:conversation:${project.conversationId}:${name}`;
const put = (key: string, value: unknown) => db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify(value)]);
const ownerKey = createHash("sha256").update(JSON.stringify("owner")).digest("hex");
const projectKey = (id: string) => `projects:v1:${ownerKey}:${id}`;

async function bot(id: string, engine: string, permission: string) {
  await db.run("INSERT INTO bots(id,name,engine,secret_hash,workspace_path) VALUES(?,?,?,?,?)", [id, id, engine, "never-print-hash", workspace]);
  await db.run("INSERT INTO managed_bots VALUES(?,?,?,?)", [id, "owner", id, JSON.stringify({ engine, permission, workspace, model: "never-print-model" })]);
}

const read = vi.fn(async (snapshot: HubDatabase) => {
  const store = new HubStore(snapshot);
  const item = await new Projects(store, root).get("owner", project.id, async () => {});
  return projectCapabilitySummary(store, "owner", item);
});
const summary = () => cache.read(db.file, project.conversationId, read);

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-snapshot-"));
  db = await HubDatabase.open(root);
  cache = new ProjectSnapshotCache();
  read.mockClear();
  const store = new HubStore(db);
  await db.run("INSERT OR IGNORE INTO users VALUES('owner','Owner','owner')");
  await bot("coordinator", "codex", "normal");
  const chat = await store.createConversation("owner", ["coordinator"], "Test", "chat");
  project = { id: "prj_current", botId: "coordinator", name: "小满", conversationId: chat.id, engine: "codex",
    folders: [workspace], memory: "outside-memory", createdAt: 1, pinned: false, archived: false, approvalBotId: "assigned_reviewer",
    workers: [{ id: "assigned_reviewer", name: "Checker", approval: false }, { id: "assigned_writer", name: "Writer", approval: true }] };
  await bot("assigned_reviewer", "codex", "normal");
  await bot("assigned_writer", "deepseek", "bypass");
  await put(projectKey(project.id), project);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cache.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
});

function run(name: string, createdAt: number, state: string, progress?: string[]) {
  return { run: { ownerId: "owner", createdAt, state, step: 0, text: "never-print-goal", result: "never-print-result",
    config: { name, sourceBotId: project.botId, steps: Array.from({ length: progress?.length ?? 1 }, () => ({ instruction: "never-print-instruction" })) },
    progress: progress?.map(state => ({ state, result: "never-print-output" })) } };
}

it("projects only scoped labels and status, using graph counts, pending gates and legacy step semantics", async () => {
  await put(runKey("new"), run("Review launch", 40, "paused", ["completed", "skipped", "approval"]));
  await put(runKey("old"), run("Unlisted", 1, "completed"));
  await put(runKey("second"), run("Second", 30, "paused", ["waiting"]));
  await put(runKey("legacy"), run("Legacy", 15, "completed"));
  const foreign = run("Wrong owner", 60, "queued");
  foreign.run.ownerId = "other";
  await put(runKey("wrong"), foreign);
  await put("agent-workflow:conversation:other_chat:one", run("Other run", 50, "completed"));
  await put(`project-template:${project.id}:one`, { name: "Brief", steps: ["never-print-step"], graph: { title: "never-print-graph" } });
  await put(`project-template:${other.id}:one`, { name: "Other template" });
  const text = await summary();
  expect(text).toContain('"小满" (prj_current)');
  expect(text).toContain('"Checker" · codex · normal · reviewer');
  expect(text).toContain('"Writer" · deepseek · bypass · approval gate');
  expect(text).toContain('Templates: "Brief"');
  expect(text).toContain('"Review launch" · paused · step 2/3 · waitingForOwner=yes; "Second" · paused · step 0/1 · waitingForOwner=no; "Legacy" · completed · step 1/1 · waitingForOwner=no');
  expect(text).not.toMatch(/Other run|Other template|Unlisted|Wrong owner|never-print|outside|assigned_reviewer|coordinator/);
});

it("lists saved template names with bounded, sanitized node titles, not instructions or worker IDs", async () => {
  await put(`project-template:${project.id}:legacy`, { name: "Legacy", steps: ["never-print-step"] });
  await put(`project-template:${project.id}:long`, { name: "Long", graph: {
    nodes: Array.from({ length: 12 }, () => ({ title: "字".repeat(60) })),
  } });
  await put(`project-template:${project.id}:feature`, { name: "需求实现流水线", steps: ["never-print-step"], graph: {
    nodes: ["需求分析", "代码调研", "方案设计", "前端实现", "后端实现", "代码审查", "测试验收", workspace, "token=never-print"]
      .map(title => ({ title, botId: "assigned_writer" })), edges: [{ note: "never-print-note" }],
  } });
  const text = (await summary())!;
  expect(text).toMatch(/Templates: "需求实现流水线".*需求分析.*代码调研.*方案设计.*前端实现.*后端实现.*代码审查.*测试验收.*\[redacted\].*"Long"; "Legacy"/);
  expect(text).not.toMatch(/never-print|assigned_writer|outside/);
  expect(text.length).toBeLessThan(1200);
});

it("drops optional node summaries before hiding template names", async () => {
  for (let index = 0; index < 12; index++) {
    await put(`project-template:${project.id}:${index}`, { name: `Pipeline ${index}`, graph: {
      nodes: ["Requirements", "Research", "Design", "Frontend", "Backend", "Code review", "Acceptance"].map(title => ({ title })),
    } });
  }
  const text = (await summary())!;
  expect(text.match(/"Pipeline \d+"/g)).toHaveLength(12);
  expect(text.length).toBeLessThan(1200);
});

it("restricts foreign workers to typed availability, with no foreign IDs, settings, secrets or paths", async () => {
  await bot("private_translator_id", "antigravity", "bypass");
  await bot("loan_id", "kimi", "normal");
  await bot("shared_external_id", "kimi", "full-auto");
  await put(projectKey(other.id), { ...project, ...other, workers: [
    { id: "private_translator_id", name: "Translator", approval: true },
    { id: "loan_id", name: "Proofreader", approval: false, borrowable: true },
    { id: "shared_external_id", name: "Editor", shared: true, approval: false },
  ] });
  for (const [index, name] of [workspace, "/home/example/outside/key", "token=never-print", "Bearer never-print", "client_123456789", "hi\n```tool"].entries()) {
    await put(`project-template:${project.id}:${index}`, { name });
  }
  const text = await summary();
  expect(text).toContain('"Translator" · "Language" · borrowable? no: owned by another project');
  expect(text).toContain('"Proofreader" · "Language" · 可借用');
  expect(text).toContain('"Editor" · "Language" · borrowable? yes: shared');
  expect(text).not.toMatch(/never-print|outside|_id|other_sa|prj_foreign|antigravity|kimi|full-auto|```|client_123456789/);
});

it("bounds large inventories without losing recent runs, truncating a row or hiding omissions", async () => {
  for (let index = 0; index < 4; index++) await put(runKey(String(index)), run(`Run ${index}`, index, "completed"));
  for (let index = 0; index < 35; index++) {
    await bot(`worker_${index}`, "claude", "normal");
    project.workers!.push({ id: `worker_${index}`, name: `Writer ${index} ${"字".repeat(60)}`, approval: false });
    await put(`project-template:${project.id}:${index}`, { name: `Template ${index}` });
  }
  await put(projectKey(project.id), project);
  const text = (await summary())!;
  expect(text.length).toBeLessThan(1200);
  expect(text).toMatch(/Run 3.*Run 2.*Run 1/);
  expect(text).not.toContain("Run 0");
  expect(text).toMatch(/no gate …\nTemplates: "Template 34"/);
});

it("keeps a legacy record off until an owner edit, reflected immediately in the cached snapshot", async () => {
  const projects = new Projects(new HubStore(db), root);
  const guard = async () => {};
  expect((await projects.get("owner", project.id, guard)).autoExecute).toBe(false);
  expect(await summary()).toContain("autoExecute=off");
  await projects.edit("owner", project.id, { autoExecute: true }, guard);
  expect(await summary()).toContain("autoExecute=on");
  await projects.edit("owner", project.id, { autoExecute: false }, guard);
  expect(await summary()).toContain("autoExecute=off");
});

it("reuses only an unchanged, unexpired same-chat read and invalidates it on every relevant Host commit", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await Promise.all([summary(), summary()]);
  expect(read).toHaveBeenCalledTimes(1);
  await put(projectKey(project.id), { ...project, name: "Renamed" });
  expect(await summary()).toContain("Renamed");
  await db.run("UPDATE bots SET engine='claude' WHERE id='assigned_writer'");
  expect(await summary()).toContain('"Writer" · claude');
  await new HubStore(db).audit("bot.permissions_updated", "app", { botId: "assigned_writer", engine: "claude", choice: "normal" });
  expect(await summary()).toContain('"Writer" · claude · normal');
  await put(`project-template:${project.id}:one`, { name: "Added" });
  expect(await summary()).toContain('Templates: "Added"');
  await put(runKey("same"), run("Flow", 1, "paused", ["approval"]));
  expect(await summary()).toContain("waitingForOwner=yes");
  await put(runKey("same"), run("Flow", 1, "completed", ["completed"]));
  expect(await summary()).toContain("completed · step 1/1 · waitingForOwner=no");
  await summary();
  expect(read).toHaveBeenCalledTimes(7);
  clock.mockReturnValue(now + 5000);
  await summary();
  expect(read).toHaveBeenCalledTimes(8);
  expect(await cache.read(db.file, "different-chat", async () => undefined)).toBeUndefined();
});
