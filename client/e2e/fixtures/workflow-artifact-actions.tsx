import { createRoot } from "react-dom/client";
import { MessageContent } from "../../src/Content.js";
import { setLocale } from "../../src/i18n.js";
import { WorkflowArtifactActions } from "../../src/teamwork/WorkflowArtifactActions.js";
import { ConversationMessageContent } from "../../src/ConversationMessageContent.js";
import { WorkflowReportsContext } from "../../src/teamwork/WorkflowReportArtifacts.js";
import type { Project, ProjectFlow } from "../../../src/client-protocol/projects.js";
import type { Message } from "../../../src/client-protocol/index.js";
import type { HubConnection } from "../../src/connection.js";
import "../../src/teamwork/project-canvas.css";
import "../../src/styles.css";
import "../../src/brand-theme.css";
import "../../src/palette-tokens.css";
import "../../src/mobile-shell.css";
import "../../src/expressive-themes.css";
import "../../src/layout-density.css";
import "../../src/porcelain-details.css";

setLocale("zh");
const params = new URLSearchParams(location.search);
const mode = params.get("mode");
const gallery = params.has("gallery");
document.documentElement.dataset.theme = params.get("theme") ?? "light";
document.documentElement.dataset.palette = params.get("palette") ?? "mono";
const calls: unknown[] = [];
const state = { calls, nativeKey: "local" };
Object.assign(window, { fixture: state });
if (mode !== "web" && mode !== "bad-hash") Object.assign(window, { tarobotDesktop: {
  version: 1, engine: "electron", platform: "win32", on() {}, openSocket() {},
  async invoke(command: string) {
    if (command === "desktop_host") return { publicKey: state.nativeKey };
    if (command === "desktop_window_read") return { fullscreen: false, fullscreenTransitioning: false };
    calls.push(command);
    if (command === "desktop_save_begin") return null;
    throw new Error(command);
  },
} });
const blob = new Blob(["abc"]);
const connection = {
  identity: { hubPublicKey: mode === "other" ? "other" : "local", deviceId: "test" },
  state: { route: { url: mode === "relay" ? "https://host.example" : "http://127.0.0.1:1234" } },
  async http(route: string, options: RequestInit) {
    const request = JSON.parse(String(options.body));
    calls.push({ route, method: options.method, request });
    if (mode === "denied") throw new Error("local_controller_required");
    if (request.action === "open") return { opened: true };
    return { data: "YWJj", sha256: mode === "bad-hash" ? "" : "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" };
  },
  async file(id: string) {
    calls.push(id);
    const bytes = id === "att_image" ? await new Promise<Blob | null>(resolve => document.createElement("canvas").toBlob(resolve)) : blob;
    return { blob: bytes, retain() { return this; }, async dispose() {} };
  },
} as unknown as HubConnection;
const message = { id: "msg", conversationId: "chat", authorType: "bot", authorId: "writer", status: "sent", blocks: [
  { type: "file", name: "draft.md", attachmentId: "att_document", size: 3, mime: "text/markdown" },
  { type: "file", name: "unsafe.cmd", attachmentId: "att_script", size: 3, mime: "application/octet-stream" },
] } as Message;
const changes = params.has("changes");
const files = changes ? ["client/src/teamwork/ChangedFiles.tsx", "client/src/artifact-card.css", "docs/workflow.md", "docs/旧版说明.md",
  "src/hub/agent-workflow.ts", "src/hub/project-graph.ts", "tests/project-artifacts.test.ts", "tests/project-lifecycle.test.ts"]
  : gallery ? ["docs/冬季新品调研.pdf", "data/渠道销量明细.xlsx", "share/新品推广方案.pptx", "assets/设计素材.zip"] : ["sub/report.md", "private.exe", "../escape.txt"];
const flow = { id: "run", name: changes ? "需求实现" : "新品调研", revision: 4, artifacts: { dir: "/fixture/workflow-outputs/report", files,
  ...(changes ? { totalFiles: 8, fileCounts: { added: 2, modified: 5, deleted: 1 },
    fileStatuses: files.map((_, index) => index === 0 || index === 2 ? "added" as const : index === 3 ? "deleted" as const : "modified" as const) } : {}) } };
const projectId = "prj_" + "a".repeat(32);
if (params.has("image")) message.blocks = [{ type: "file", name: "cover.png", attachmentId: "att_image", size: 4250, mime: "image/png" }];
const report = { ...message, blocks: [{ type: "text", workflowRuns: [{ id: flow.id, revision: 3 }, ...(params.has("stale") ? [] : [{ id: flow.id, revision: 4 }])],
  text: changes ? "✅ 工作流「需求实现」已完成，用时 18 分 0 秒\n\n### 代码审查\n\n未发现阻塞问题。\n\n### 测试验证\n\n回归测试全部通过。\n\n完整结果见工作流画布「产物」或 `最终结果.md`。"
    : "✅ 工作流「新品调研」已完成，用时 32 秒\n\n产物目录：`/fixture/workflow-outputs/report`\n\n运行期间变更的文件：\n" +
    files.map(file => "- `" + file + "`").join("\n") + "\n\n工作流更新 · 1｜在工程对话上方打开「工作流」，查看「产物」或处理待办。" }] } as Message;
if (params.has("deliverable")) {
  const count = params.get("deliverable") === "parallel" ? 3 : 1;
  const results = Array.from({ length: count }, (_, index) => `# 草稿 ${index + 1}\n\n> 说明：仅供试用。\n\n## 概览\n\n开篇 ${index + 1} `
    + "离线使用并收集反馈。".repeat(36) + `\n\n## 后续 ${index + 1}\n\n` + "后续细节。".repeat(params.has("short") ? 1 : 600)
    + `\n\n| 阶段 | 状态 |\n| --- | --- |\n| 试用 | 准备中 |\n\n\`\`\`js\nconst complete = true;\n\`\`\`\n\n最终建议 ${index + 1}`);
  const text = `✅ 工作流「${flow.name}」已完成，用时 32 秒\n\n` + results.map((result, index) => `### 交付 ${index + 1}\n\n${result}`).join("\n\n")
    + "\n\n完整结果见工作流画布「产物」或 `最终结果.md`。";
  Object.assign(flow, { state: "completed", createdAt: 1, step: count, total: count,
    graph: { nodes: results.map((_, index) => ({ id: `sink_${index}`, title: `交付 ${index + 1}`, x: 0, y: index * 200 })), edges: [] },
    progress: results.map(result => ({ state: "completed", round: 0, result })) });
  report.blocks = [{ type: "text", text, workflowRuns: [{ id: flow.id, revision: params.has("stale") ? 3 : 4 }] }];
  if (params.has("no-dir")) delete (flow.artifacts as { dir?: string }).dir;
  if (params.has("no-flow")) flow.id = "unavailable";
  Object.assign(window, { workflowReport: { text, results } });
}
if (params.has("text-only")) report.blocks = [{ type: "text", text: "旧版报告：运行期间变更的文件：\n- `notes.md`" }];
if (gallery) message.blocks = [
  { type: "text", text: "调研报告和明细表已整理好，可以直接查看。" },
  { type: "file", name: "冬季新品调研报告.pdf", attachmentId: "att_report", size: 1635778, mime: "application/pdf" },
  { type: "file", name: "各地区线上与线下渠道销量及转化率对比分析表（含季度汇总）.xlsx", attachmentId: "att_table", size: 245760, mime: "application/octet-stream" },
];
createRoot(document.getElementById("root")!).render(<div id="sample" style={{ padding: "20px 16px", maxWidth: 792, background: "var(--bg)" }}>
  {mode === "report" ? <article className="message bot" style={{ position: "relative" }}><div className="message-body">
    <WorkflowReportsContext.Provider value={{ project: { id: projectId, botId: "writer", conversationId: "chat" } as Project, flows: [flow as ProjectFlow] }}>
      <ConversationMessageContent connection={connection} message={report} referenceAvailable={false} scheduledName="" locate={() => {}}/>
    </WorkflowReportsContext.Provider>
  </div></article> : <div className="pw-editor"><section className="pw-artifacts" aria-label="产物">
    <h3>产物</h3><WorkflowArtifactActions connection={connection} projectId={projectId} flow={flow}/>
  </section></div>}
  {!changes && <article className="message bot" style={{ position: "relative", margin: "24px 0 0" }}><div className="message-body">
    <MessageContent connection={connection} message={message}/>
  </div></article>}
</div>);
