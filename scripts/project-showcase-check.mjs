import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { HubServer } from "../dist/src/hub/server.js";
import { liveOptions, runLiveCheck } from "./project-live-check.mjs";

const options = liveOptions("deepseek");
const ticket = () => randomBytes(4).toString("hex");
const plan = `PLAN-${ticket()}`, user = `USER-${ticket()}`, tech = `TECH-${ticket()}`;
const revision = ticket(), draft = `DRAFT-${revision}`, final = `FINAL-${revision}`;
const roles = [
  { id: "Planner", title: "需求拆解", x: 0, y: 140,
    instruction: `第一行写 ${plan}。围绕「每天只挑三件事」这个功能，分别给用户研究员和技术研究员提出一个具体问题。每个问题一行。` },
  { id: "UserResearch", title: "用户视角", x: 380, y: 0,
    instruction: `第一行写 ${user} 并原样抄录上游的 PLAN 标签。用一个虚构的日常场景回答用户问题，说清痛点和收益，不超过 60 字。` },
  { id: "TechResearch", title: "技术视角", x: 380, y: 280,
    instruction: `第一行写 ${tech} 并原样抄录上游的 PLAN 标签。回答技术问题，说明本地保存的实现思路和一个上线风险，不超过 60 字。` },
  { id: "Writer", title: "简报写作", x: 760, y: 140,
    instruction: `综合用户场景和技术方案，写一页精简的中文上线简报（标题、用户收益、技术方案，正文不超过 120 字）。首次提交第一行只写 ${draft}。仅当收到审阅人的 REVISE 反馈时，按意见修改全文并将第一行改成 ${final}，不要保留旧版或修改说明。每次第二行都原样抄录 PLAN、USER 和 TECH 三个标签，各一次。` },
  { id: "Reviewer", title: "简报审阅", x: 1140, y: 280,
    instruction: "只按简报首行的版本标记判定。以 DRAFT- 开头时，第一行只写 REVISE，第二行要求补充一条风险应对措施并把版本前缀换成 FINAL-。以 FINAL- 开头时，只回复 APPROVED。" },
  { id: "Publisher", title: "发布整理", x: 1520, y: 140,
    instruction: "核对审阅结论为 APPROVED 后，把获批简报整理成可直接阅读的中文发布摘要。第一行原样抄录简报里的 FINAL 和 PLAN 两个完整标签，正文保留标题、场景、技术方案与风险应对，不超过 140 字。只返回文本，不实际发布。" },
];

const edge = (fromNodeId, toNodeId, relation = "handoff") => ({ id: `${fromNodeId}_${toNodeId}`, fromNodeId, toNodeId, relation });
const edges = [
  edge("Planner", "UserResearch", "broadcast"), edge("Planner", "TechResearch", "broadcast"),
  edge("UserResearch", "Writer", "merge"), edge("TechResearch", "Writer", "merge"),
  edge("Writer", "Reviewer"), edge("Reviewer", "Writer", "review_loop"),
  edge("Writer", "Publisher", "merge"), edge("Reviewer", "Publisher", "merge"),
];

let stateDir;
const flow = await runLiveCheck(options, {
  names: roles.map(role => role.id),
  build: (workers, directory) => {
    stateDir = directory;
    return {
      name: "小满 · 上线简报",
      text: "给一个虚构的待办 App『小满』写一页上线简报。只用虚构内容和上游提供的材料，按本节点要求直接回复纯文本。不要使用工具、读写文件、联网、联系任何人或实际发布。",
      steps: roles.map(({ instruction }) => ({ instruction })),
      graph: { nodes: roles.map(({ instruction, ...node }, index) => ({ ...node, botId: workers[index] })), edges },
    };
  },
});

const [planner, users, engineering, writer, reviewer, publisher] = flow.progress;
for (const [index, node] of flow.progress.entries()) assert.equal(node.state, "completed", roles[index].title);
const firstFinish = Math.min(users.finishedAt, engineering.finishedAt);
const overlap = Math.max(users.startedAt, engineering.startedAt) < firstFinish;
assert(overlap || Math.max(users.submittedAt, engineering.submittedAt) < firstFinish, "Researchers ran serially");
console.log("Research:", overlap ? "active windows overlapped" : "both queued before either finished");
assert(planner.result.includes(plan), "Planner dropped the PLAN label");
for (const [node, label] of [[users, user], [engineering, tech]]) {
  assert(node.result.includes(label) && node.result.includes(plan), `Missing research label or plan: ${label}`);
  assert(writer.transfers.some(item => item.round === 0 && item.text.includes(label)), `Writer did not receive ${label}`);
}
assert.equal(writer.round, 1, "Expected exactly one rewrite");
assert(writer.history?.[0]?.text.includes(draft), "Writer did not submit the draft");
assert(writer.result.includes(final) && !writer.result.includes(draft), "Writer did not replace the draft");
assert.equal(reviewer.reviews?.length, 1, "Expected exactly one revision request");
assert.match(reviewer.reviews[0], /^REVISE\s*$/m);
assert.equal(reviewer.round, 1);
assert.equal(reviewer.selected, "APPROVED");
assert.equal(publisher.round, 0);
assert.deepEqual(publisher.transfers.map(item => item.edgeId).sort(), ["Reviewer_Publisher", "Writer_Publisher"]);
for (const transfer of publisher.transfers) {
  assert(!transfer.text.includes(draft), `Draft leaked via ${transfer.edgeId}`);
  const expected = transfer.edgeId === "Writer_Publisher" ? writer : reviewer;
  assert.equal(transfer.text, expected.result, `Stale or unexpected input via ${transfer.edgeId}`);
}
assert(publisher.result.includes(final) && publisher.result.includes(plan) && !publisher.result.includes(draft), "Invalid publication labels");
const hub = await HubServer.start({ stateDir });
try {
  const [project] = (await hub.projects.list("owner", async () => {})).items;
  const workspace = await realpath(path.resolve(stateDir, "..", "sample"));
  assert.equal(project.folders[0], workspace);
  await wait(3100);
  await hub.agentWorkflows.tick();
  const runs = await hub.agentWorkflows.projectRuns("owner", project, async () => {}, "local");
  const saved = runs.items.find(item => item.id === flow.id);
  assert(saved?.artifacts?.dir, "Missing artifact directory");
  const dir = await realpath(saved.artifacts.dir);
  assert.equal(path.dirname(dir), path.join(workspace, "workflow-outputs"));
  assert.match(path.basename(dir), /^\d{8}-\d{4}-小满 · 上线简报$/);
  assert.deepEqual((await readdir(dir)).sort(), ["最终结果.md", "节点", "运行记录.json"].sort());
  const nodes = await readdir(path.join(dir, "节点"));
  assert.deepEqual(nodes.sort(), roles.map((role, index) => `0${index + 1}-${role.title}.md`));
  for (const [index, name] of nodes.entries()) {
    const markdown = await readFile(path.join(dir, "节点", name), "utf8");
    assert(markdown.startsWith(flow.progress[index].result), `Wrong latest result in ${name}`);
    if (roles[index].id === "Writer") assert(markdown.includes("## 第 1 轮") && markdown.includes(draft));
  }
  const result = await readFile(path.join(dir, "最终结果.md"), "utf8");
  assert.equal(result, flow.result);
  const record = JSON.parse(await readFile(path.join(dir, "运行记录.json"), "utf8"));
  assert.equal(record.id, flow.id);
  assert.equal(record.state, "completed");
  assert(record.finishedAt >= record.createdAt);
  assert.deepEqual(record.graph, flow.graph);
  assert.deepEqual(record.artifacts.files, saved.artifacts.files);
  assert.equal(record.progress[4].history[0].selected, "REVISE");
  assert.equal(record.progress[4].selected, "APPROVED");
  console.log([dir, "├─ 最终结果.md", "├─ 节点", ...nodes.map((name, index) => `│  ${index + 1 === nodes.length ? "└" : "├"}─ ${name}`), "└─ 运行记录.json"].join("\n"));
  console.log("最终结果.md:\n" + result);
  const messages = await hub.store.db.all("SELECT blocks_json FROM messages WHERE conversation_id=? AND author_id=?", [project.conversationId, project.botId]);
  const reports = messages.flatMap(row => JSON.parse(row.blocks_json)).filter(block => block.text?.includes(`✅ 工作流「${flow.name}」已完成`));
  assert.equal(reports.length, 1, "Expected one actual completion message in the project chat");
  const report = reports[0].text;
  assert(report.includes(dir) && report.includes(final) && report.includes("运行期间变更的文件"));
  console.log("Project chat:\n" + report);
  console.log("PASS: workspace artifacts, review history and project chat report");
} finally {
  await hub.close();
}
console.log(`PASS: 1 REVISE → APPROVED; Publisher received both final inputs, no ${draft}; published ${final} ${plan}`);
