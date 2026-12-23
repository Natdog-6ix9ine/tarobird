import { serviceProof } from "./helpers/project-confirmation.js";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema, projectGraphSchema, type ProjectFlow } from "../src/client-protocol/projects.js";
import { AgentWorkflows } from "../src/hub/agent-workflow.js";
import { messageHostId, type BotMessages } from "../src/hub/bot-messages.js";
import { persistProjectArtifacts } from "../src/hub/project-graph.js";
import { Projects } from "../src/hub/projects.js";
import { HubStore } from "../src/hub/store.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) };
});

const start = new Date(2026, 5, 20, 9, 5).getTime();
const end = start + 133_000;
const graph = projectGraphSchema.parse({
  nodes: [{ id: "write", title: "写作", x: 0, y: 0 }, { id: "check", title: "检查", x: 320, y: 0 }],
  edges: [{ id: "work", fromNodeId: "write", toNodeId: "check" }],
});
const sample: ProjectFlow = {
  id: "first", name: "Review", createdAt: start, state: "completed", graph, step: 2, total: 2, result: "Approved",
  progress: [
    { state: "completed", round: 1, result: "Latest", history: [{ round: 0, at: start + 100, text: "Earlier" }] },
    { state: "completed", round: 1, result: "Approved", selected: "APPROVED", reviews: ["REVISE"] },
  ],
};
let root: string, workspace: string;
let store: HubStore | undefined;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "workflow-artifacts-")));
  workspace = path.join(root, "sample");
  await mkdir(workspace);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store?.db.close();
  store = undefined;
  await rm(root, { recursive: true, force: true });
});

async function file(name: string, when = start + 5000) {
  const target = path.resolve(workspace, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "sample");
  await utimes(target, new Date(when), new Date(when));
}

it("reuses only the same run's directory, preserves full rounds and never overwrites through a hard link", async () => {
  const first = await persistProjectArtifacts(workspace, sample, end);
  expect(first.dir).toBe(path.join(workspace, "workflow-outputs", "20260620-0905-Review"));
  const dir = first.dir!;
  expect(await readFile(path.join(dir, "节点", "01-写作.md"), "utf8")).toBe("Latest\n\n## 第 1 轮\n\nEarlier");
  const record = JSON.parse(await readFile(path.join(dir, "运行记录.json"), "utf8"));
  expect(record).toMatchObject({ ...sample, finishedAt: end, artifacts: first });
  const other = await persistProjectArtifacts(workspace, { ...sample, id: "other" }, end);
  expect(other.dir).not.toBe(first.dir);
  const outside = path.join(root, "original.md");
  await writeFile(outside, "unchanged");
  await unlink(path.join(dir, "最终结果.md"));
  await link(outside, path.join(dir, "最终结果.md"));
  expect(await persistProjectArtifacts(workspace, { ...sample, result: "Updated" }, end)).toEqual(first);
  expect(await readFile(outside, "utf8")).toBe("unchanged");
  expect(await readFile(path.join(dir, "最终结果.md"), "utf8")).toBe("Updated");
  expect(await readFile(path.join(other.dir!, "最终结果.md"), "utf8")).toBe("Approved");
  expect(await readdir(path.dirname(dir))).toHaveLength(2);
});

it("restores worker-edited prior artifacts from their run record before writing a revision", async () => {
  const parent = await persistProjectArtifacts(workspace, sample, end);
  const dir = parent.dir!;
  const files = ["最终结果.md", "节点/01-写作.md", "节点/02-检查.md", "运行记录.json"].map(name => path.join(dir, name));
  const snapshot = () => Promise.all(files.map(file => readFile(file, "utf8")));
  const original = await snapshot();
  await writeFile(files[0]!, "Later worker edit");
  await writeFile(files[1]!, "Another worker edit");
  await utimes(files[0]!, new Date(end + 10_000), new Date(end + 10_000));
  const child = await persistProjectArtifacts(workspace, {
    ...sample, id: "child", parentId: sample.id, name: "New brief", createdAt: end, result: "Revised",
  }, end + 1);
  expect(child.dir).not.toBe(dir);
  expect(await readFile(path.join(child.dir!, "最终结果.md"), "utf8")).toBe("Revised");
  expect(await snapshot()).toEqual(original);
  expect(await readdir(workspace)).toEqual(["workflow-outputs"]);
});

it("restores missing prior artifacts and never follows a junction from later runs", async () => {
  const { dir } = await persistProjectArtifacts(workspace, sample, end);
  const previous = path.join(dir!, "最终结果.md");
  const node = path.join(dir!, "节点", "01-写作.md");
  await writeFile(previous, "Owner notes");
  await utimes(previous, new Date(start), new Date(start));
  await unlink(node);
  const other = await persistProjectArtifacts(workspace, { ...sample, id: "other", createdAt: end }, end + 1);
  expect(await readFile(previous, "utf8")).toBe("Approved");
  expect(await readFile(node, "utf8")).toBe("Latest\n\n## 第 1 轮\n\nEarlier");
  const outside = path.join(root, "outside");
  await rename(path.join(dir!, "节点"), outside);
  await symlink(outside, path.join(dir!, "节点"), "junction");
  await writeFile(path.join(outside, "01-写作.md"), "unrelated");
  const child = await persistProjectArtifacts(workspace, { ...sample, id: "child", parentId: sample.id, createdAt: end }, end + 2);
  expect(child.dir).toBeDefined();
  expect(child.dir).not.toBe(other.dir);
  expect(await readFile(path.join(outside, "01-写作.md"), "utf8")).toBe("unrelated");
  expect(await readFile(previous, "utf8")).toBe("Approved");
});

it.each(["write", "publish"])("keeps the previous export intact on a partial %s failure", async fault => {
  const { dir } = await persistProjectArtifacts(workspace, sample, end);
  const snapshot = async () => Promise.all((await readdir(dir!, { recursive: true })).sort().map(async name =>
    [name, name === "节点" ? "" : await readFile(path.join(dir!, name), "utf8")]));
  const prior = await snapshot();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  if (fault === "write") {
    vi.mocked(writeFile).mockImplementationOnce(actual.writeFile).mockImplementationOnce(async (file, _, options) => {
      await actual.writeFile(file, "partial", options);
      throw Object.assign(new Error(), { code: "ENOSPC" });
    });
  } else {
    vi.mocked(rename).mockImplementationOnce(async function publish(from, to) {
      if (path.basename(String(to)) === "最终结果.md") throw Object.assign(new Error(), { code: "EIO" });
      vi.mocked(rename).mockImplementationOnce(publish);
      await actual.rename(from, to);
    });
  }
  const updated = { ...sample, result: "new", progress: sample.progress!.map(node => ({ ...node, result: "new" })) };
  expect((await persistProjectArtifacts(workspace, updated, end)).dir).toBeUndefined();
  expect(await snapshot()).toEqual(prior);
  expect((await persistProjectArtifacts(workspace, updated, end)).dir).toBe(dir);
});

it.each(["IF", "ELSE", "both"])("exports individual branch results, never the aggregate for %s", async branch => {
  const progress: ProjectFlow["progress"] = [
    { state: "completed", round: 0, result: branch },
    { state: branch === "ELSE" ? "skipped" : "completed", round: 0, result: "yes" },
    { state: branch === "IF" ? "skipped" : "completed", round: 0, result: branch === "ELSE" ? "no" : undefined },
  ];
  const branches = projectGraphSchema.parse({
    nodes: ["condition", "yes", "no"].map((id, index) => ({ id, title: id, x: 320 * index, y: 0 })),
    edges: ["yes", "no"].map(id => ({ id, fromNodeId: "condition", toNodeId: id,
      branch: branch === "both" ? undefined : id === "yes" ? "IF" : "ELSE" })),
  });
  const { dir } = await persistProjectArtifacts(workspace, { ...sample, graph: branches, total: 3, progress, result: "aggregate" }, end);
  expect(await readFile(path.join(dir!, "节点", "02-yes.md"), "utf8")).toBe(branch === "ELSE" ? "此节点已跳过。" : "yes");
  expect(await readFile(path.join(dir!, "节点", "03-no.md"), "utf8")).toBe(branch === "IF" ? "此节点已跳过。" : branch === "ELSE" ? "no" : "本轮暂无结果。");
});

it("bounds and sanitizes reserved names, separators, control characters and trailing spaces", async () => {
  const unsafe = structuredClone(sample);
  unsafe.name = "CON. ";
  unsafe.graph!.nodes[0]!.title = '../..\\<unsafe>:"?*|\r\n' + "中文".repeat(60);
  unsafe.graph!.nodes[1]!.title = "LPT1.txt";
  const { dir } = await persistProjectArtifacts(workspace, unsafe, end);
  expect(path.basename(dir!)).toBe("20260620-0905-_CON");
  const files = (await readdir(path.join(dir!, "节点"))).sort();
  expect(files).toHaveLength(2);
  expect(files[0]).not.toMatch(/[<>:"/\\|?*\r\n]/);
  expect(files[0].length).toBeLessThanOrEqual(54);
  expect(files[1]).toBe("02-_LPT1.txt.md");
});

it("filters non-Git output trees, caps the list at 200 and counts every match", async () => {
  await file("old", start - 1000);
  await file("future", end + 1000);
  for (const name of [".git", "node_modules", "src/.git", "workflow-outputs", "client/dist", "build", "out", "test-results", "coverage", ".cache"]) await file(`${name}/skip`);
  await file("build.log");
  await file("src/new.md", end);
  await file("updated.md", start);
  await file("../outside/secret");
  await symlink(path.join(root, "outside"), path.join(workspace, "alias"), "junction");
  expect((await persistProjectArtifacts(workspace, sample, end)).files).toEqual(["src/new.md", "updated.md"]);
  await file("a/b/c/d/e/f/g/no");
  expect(await persistProjectArtifacts(workspace, sample, end)).toMatchObject({ files: ["src/new.md", "updated.md"], scanIncomplete: true });
  await Promise.all(Array.from({ length: 205 }, (_, index) => file(`file_${index}.txt`)));
  const artifacts = await persistProjectArtifacts(workspace, sample, end);
  expect(artifacts.files).toHaveLength(200);
  expect(artifacts.totalFiles).toBe(207);
  expect(artifacts.fileCounts).toEqual({ added: 0, modified: 207, deleted: 0 });
  expect(artifacts.scanIncomplete).toBe(true);
  expect(JSON.parse(await readFile(path.join(artifacts.dir!, "运行记录.json"), "utf8")).artifacts).toEqual(artifacts);
});

async function fixture() {
  const stateDir = path.join(root, "hub");
  const hub = store = await HubStore.open(stateDir);
  await hub.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('source','Source','test','codex')");
  await hub.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES('owner_app','owner','Owner App','ios','pk_owner_app',0,1,1)");
  const { writeDeviceCapabilitiesInTransaction } = await import("../src/hub/local-controller.js");
  await writeDeviceCapabilitiesInTransaction(hub.db, { id: "owner_app", publicKey: "pk_owner_app", pairing: true, controller: false, interactiveDecision: true, source: "interactive-pairing" });
  const guard = async () => {};
  const project = await new Projects(hub, stateDir).create("owner", { requestId: "example", name: "Example", folders: [workspace], engine: "codex" },
    { engineAvailable: () => true, create: async () => ({ id: "source" }) as never }, guard);
  project.executorId = "worker";
  await hub.db.run("UPDATE meta SET value=? WHERE key GLOB 'projects:v1:*' AND json_extract(value,'$.id')=?", [JSON.stringify(project), project.id]);
  const waitHandoff = vi.fn<BotMessages["waitHandoff"]>().mockResolvedValue({ status: "completed", text: "## Verified" });
  const messages = { trustedWorkspace: true, handoffGuard: () => guard, handoff: vi.fn(), waitHandoff } as unknown as BotMessages;
  let now = start;
  let workflows = new AgentWorkflows(hub, messages, guard, () => now);
  const restart = () => { workflows = new AgentWorkflows(hub, messages, guard, () => now); };
  const runs = async (command?: unknown) => {
    const proof = command === undefined ? undefined : await serviceProof(workflows, projectFlowCommandSchema.parse(command), { deviceId: "owner_app" });
    return workflows.projectRuns("owner", project, guard, messageHostId("local"), proof?.command, proof?.actor);
  };
  const command = async (input: unknown) => projectFlowSchema.parse(await runs(input));
  const status = async () => projectFlowsSchema.parse(await runs()).items[0]!;
  const launch = { action: "start", requestId: "run", name: "Demo", text: "Test", graph, steps: [{ instruction: "Write" }, { instruction: "Check" }] };
  const reports = async () => (await hub.db.all<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE conversation_id=? ORDER BY rowid", [project.conversationId]))
    .map(row => JSON.parse(row.blocks_json)[0].text as string);
  const tick = async (time = now) => { now = time; await workflows.tick(); };
  return { launch, waitHandoff, command, status, reports, tick, restart };
}

it("persists every sink's full Markdown in the parallel chat report", async () => {
  const { launch, command, tick, status, reports, waitHandoff } = await fixture();
  const opening = "# 审查报告\n\n> 说明：仅供试用。\n\n## 概览\n\n审查通过。\n" + "评审内容".repeat(95) + "。";
  const review = opening + "\n\n" + "长段落".repeat(900);
  const checks = "测试通过。\n覆盖三个环境。\n没有失败项。\n第四行。\n第五行。";
  for (const text of ["实现", review, checks]) waitHandoff.mockResolvedValueOnce({ status: "completed", text });
  await command({ ...launch, steps: [...launch.steps, { instruction: "Test" }], graph: {
    nodes: [...graph.nodes, { id: "test", title: "测试验证", x: 320, y: 200 }],
    edges: [...graph.edges, { id: "verify", fromNodeId: "write", toNodeId: "test" }],
  } });
  for (let index = 0; index < 8; index++) await tick();
  await tick(end);
  const done = await status();
  const expected = `## 检查\n\n${review}\n\n## 测试验证\n\n${checks}`;
  expect(done.result).toBe(expected);
  expect(await readFile(path.join(done.artifacts!.dir!, "最终结果.md"), "utf8")).toBe(expected);
  const [report] = await reports();
  expect(report).toContain(`### 检查\n\n${review}`);
  expect(report).toContain(`### 测试验证\n\n${checks}`);
  expect(report).not.toMatch(/（完整内容见工作流产物）|### 写作/);
  expect(report).toContain("最终结果.md");
});

it("diffs git files against launch, including edits to dirty paths, without ignored output", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, windowsHide: true });
  git("init", "-q");
  await writeFile(path.join(workspace, ".gitignore"), "dist/\n*.log\ntest-results/\n");
  for (const name of ["before.md", "edit.md", "delete.md"]) await file(name);
  git("-c", "core.autocrlf=false", "add", ".");
  await file("existing.txt");
  const { launch, command, tick, status, restart } = await fixture();
  await command(launch);
  restart();
  await writeFile(path.join(workspace, "edit.md"), "edited");
  await unlink(path.join(workspace, "delete.md"));
  for (const name of ["src/新 文件.ts", "client/dist/assets/bundle.js", "client/build.log", "client/test-results/.last-run.json"]) await file(name);
  await tick(); await tick(); await tick(); await tick(end);
  const { artifacts } = await status();
  expect(artifacts).toMatchObject({ files: ["delete.md", "edit.md", "src/新 文件.ts"], totalFiles: 3,
    fileStatuses: ["deleted", "modified", "added"], fileCounts: { added: 1, modified: 1, deleted: 1 } });
  expect(await readFile(path.join(artifacts!.dir!, "运行记录.json"), "utf8")).not.toContain("existing.txt");
});

it("scopes porcelain paths to a nested workspace and never includes generated workflow output", async () => {
  execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
  const { launch, command, tick, status } = await fixture();
  await command(launch);
  await file("../sibling.txt");
  await file("workflow-outputs/other-run/record.txt");
  await file("文档/示例 一.md");
  await tick(); await tick(); await tick(); await tick(end);
  expect((await status()).artifacts).toMatchObject({ files: ["文档/示例 一.md"], fileStatuses: ["added"], totalFiles: 1 });
});

it("distinguishes non-Git additions, edits and removals while retaining the time window", async () => {
  await file("old.md", start - 5000);
  await file("remove.md", start - 5000);
  const { launch, command, tick, status } = await fixture();
  await command(launch);
  await file("new.md");
  await file("old.md");
  await file("future.md", end + 1000);
  await unlink(path.join(workspace, "remove.md"));
  await tick(); await tick(); await tick(); await tick(end);
  expect((await status()).artifacts).toMatchObject({ files: ["new.md", "old.md", "remove.md"],
    fileStatuses: ["added", "modified", "deleted"], totalFiles: 3 });
});

it("keeps compact Markdown tables and fenced blocks intact in chat", async () => {
  const { launch, command, tick, waitHandoff, reports } = await fixture();
  const markdown = "## 验证\n\n| 节点 | 状态 |\n| --- | --- |\n| 审查 | 通过 |\n\n```js\nconst ok = true;\n```";
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "draft" }).mockResolvedValueOnce({ status: "completed", text: markdown });
  await command(launch);
  await tick(); await tick(); await tick(); await tick(end); await tick(end + 3000);
  expect((await reports())[0]).toContain(markdown);
});

it("posts the complete single-sink Markdown in chat, even across a long line and a fence", async () => {
  const { launch, command, tick, waitHandoff, reports } = await fixture();
  const markdown = "# 上线简报\n\n> 说明\n\n## 概览\n\n" + "正文".repeat(1200) + "。\n\n```ts\ncode\n```\n\n**建议试用**";
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "draft" })
    .mockResolvedValueOnce({ status: "completed", text: markdown });
  await command(launch);
  await tick(); await tick(); await tick(); await tick(end); await tick(end + 3000);
  const [report] = await reports();
  expect(report).toContain(`### 检查\n\n${markdown}`);
  expect(report).not.toMatch(/draft|（完整内容见工作流产物）/);
});

it("posts one grouped completion with a result pointer instead of a markdown file list", async () => {
  const { launch, command, status, reports, tick } = await fixture();
  await command(launch);
  await Promise.all(Array.from({ length: 12 }, (_, index) => file(`doc-${String(index).padStart(2, "0")}.md`)));
  await tick(); await tick(); await tick(); await tick(end);
  const done = await status();
  expect(done.artifacts?.files).toHaveLength(12);
  expect(done.artifacts?.dir).toBeTruthy();
  expect((await command(launch)).artifacts).toEqual(done.artifacts);
  await tick(end + 2999);
  expect(await reports()).toEqual([]);
  await tick(end + 3000); await tick();
  const entries = await reports();
  expect(entries).toHaveLength(1);
  expect(entries[0]).toContain("✅ 工作流「Demo」已完成，用时 2 分 13 秒");
  expect(entries[0]).toContain("## Verified");
  expect(entries[0]).toContain("最终结果.md");
  expect(entries[0]).not.toMatch(/运行期间变更的文件|doc-\d+/);
  expect(done.artifacts?.fileCounts).toEqual({ added: 12, modified: 0, deleted: 0 });
});

it("refuses an output junction and still reports the run and workspace files", async () => {
  const { launch, command, tick, status, reports } = await fixture();
  const outside = path.join(root, "unrelated");
  await mkdir(outside);
  await symlink(outside, path.join(workspace, "workflow-outputs"), "junction");
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  await command(launch);
  await file("work.txt");
  await tick(); await tick(); await tick(); await tick(end); await tick(end + 3000);
  expect(await readdir(outside)).toEqual([]);
  expect(warning).toHaveBeenCalledWith("workflow_artifacts_write_failed", expect.any(String), expect.any(String));
  const flow = await status();
  expect(flow.state).toBe("completed");
  expect(flow.artifacts).toMatchObject({ files: ["work.txt"], fileStatuses: ["added"] });
  expect((await reports())[0]).toMatch(/✅ 工作流.*已完成[\s\S]*Verified[\s\S]*产物未能写入[\s\S]*画布/);
});

it("keeps partial results and reports immediately on failure", async () => {
  const { launch, command, tick, status, waitHandoff, reports } = await fixture();
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "good draft" }).mockResolvedValueOnce({ status: "failed", text: "partial review" });
  await command(launch);
  await tick(); await tick(); await tick(); await tick(end);
  const flow = await status();
  expect(flow.state).toBe("failed");
  expect(await readFile(path.join(flow.artifacts!.dir!, "最终结果.md"), "utf8")).toMatch(/部分结果[\s\S]*good draft[\s\S]*partial review/);
  expect((await reports())[0]).toContain("⚠️ 工作流「Demo」失败");
});

it("exports a stop between steps, then updates the same directory on resume without passing partial-result headings downstream", async () => {
  const { command, launch, tick, status, reports, waitHandoff } = await fixture();
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "First step" });
  const { id: runId } = await command({ ...launch, graph: undefined });
  await tick(); await tick();
  const stopped = await command({ action: "stop", runId });
  expect(stopped.result).toContain("First step");
  const dir = stopped.artifacts!.dir!;
  expect(await readFile(path.join(dir, "节点", "01-Write.md"), "utf8")).toBe("First step");
  await tick();
  expect((await reports())[0]).toContain("已停止");
  expect((await command({ action: "resume", runId })).artifacts).toBeUndefined();
  await tick(); await tick(end);
  expect((await status()).artifacts?.dir).toBe(dir);
  expect(await readdir(path.dirname(dir))).toHaveLength(1);
  expect(await readFile(path.join(dir, "最终结果.md"), "utf8")).toBe("## Verified");
});

it("reports an approval pause and saves the rejected run without dispatching the gated node", async () => {
  const { command, launch, tick, status, reports, waitHandoff } = await fixture();
  const gated = structuredClone(graph);
  gated.nodes[1]!.gate = true;
  const { id: runId } = await command({ ...launch, graph: gated });
  await tick(); await tick(); await tick();
  expect((await status()).artifacts).toBeUndefined();
  expect((await reports())[0]).toMatch(/⏸ 工作流「Demo」已暂停待处理[\s\S]*待你审批：检查/);
  const rejected = await command({ action: "decide", runId, nodeId: "check", round: 0, approve: false });
  await tick();
  expect(waitHandoff).toHaveBeenCalledTimes(1);
  expect((await reports())[1]).toContain("已拒绝");
  const record = JSON.parse(await readFile(path.join(rejected.artifacts!.dir!, "运行记录.json"), "utf8"));
  expect(record.progress[1]).toMatchObject({ state: "failed", issue: "approval_rejected" });
});

it("waits for an interrupted graph node before saving stopped output and reporting once", async () => {
  const { launch, command, tick, status, waitHandoff, reports } = await fixture();
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "draft" }).mockResolvedValueOnce({ status: "cancelled", text: "partial" });
  const { id: runId } = await command(launch);
  await tick(); await tick(); await tick();
  expect(await command({ action: "stop", runId })).toMatchObject({ state: "queued", issue: "stopping" });
  expect(await readdir(workspace)).toEqual([]);
  await tick(end); await tick();
  const flow = await status();
  expect(flow.issue).toBe("stopped");
  expect(await readFile(path.join(flow.artifacts!.dir!, "最终结果.md"), "utf8")).toMatch(/已停止[\s\S]*draft[\s\S]*partial/);
  expect(await reports()).toEqual([expect.stringContaining("⏹ 工作流「Demo」已停止")]);
});

it("retains earlier rounds beyond the transfer preview length and records both review decisions", async () => {
  const { launch, command, tick, status, waitHandoff } = await fixture();
  const review = { id: "revise", fromNodeId: "check", toNodeId: "write", relation: "review_loop" };
  const draft = "original".repeat(700) + " tail";
  for (const text of [draft, "REVISE\nfix", "new draft", "APPROVED"]) waitHandoff.mockResolvedValueOnce({ status: "completed", text });
  await command({ ...launch, graph: { ...graph, edges: [...graph.edges, review] } });
  for (let index = 0; index < 8; index++) await tick(start + index * 1000);
  const dir = (await status()).artifacts!.dir!;
  expect(await readFile(path.join(dir, "节点", "01-写作.md"), "utf8")).toBe(`new draft\n\n## 第 1 轮\n\n${draft}`);
  const record = JSON.parse(await readFile(path.join(dir, "运行记录.json"), "utf8"));
  expect(record.progress[1]).toMatchObject({ selected: "APPROVED", history: [{ submittedAt: start + 2000, at: start + 3000, selected: "REVISE" }] });
});
