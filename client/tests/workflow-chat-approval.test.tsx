import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { expect, it } from "vitest";
import type { Project, ProjectExecutionEnvelope, ProjectFlow, WorkflowAttention } from "../../src/client-protocol/projects.js";
import type { HubConnection } from "../src/connection.js";
import { WorkflowChatApproval } from "../src/teamwork/WorkflowAttention.js";

function card(text: string, overrides: Partial<ProjectExecutionEnvelope> = {}, title = "删除列出的过时文档") {
  const connection = { state: { user: { role: "owner" } } } as HubConnection;
  const project = { id: "project", name: "演示", conversationId: "chat" } as Project;
  const flow = {
    id: "flow", state: "paused", issue: "approval_required", name: "文档清理",
    graph: { nodes: [{ id: "action", title, botId: "worker" }] }, progress: [{ state: "approval", round: 0 }],
  } as ProjectFlow;
  const dispatch: ProjectExecutionEnvelope = {
    nodeId: "action", round: 0, goal: "清理项目", instruction: "仅删除上游清单中的文档。", envelopeDigest: "a".repeat(64),
    inputs: [{ fromNodeId: "inventory", title: "只读核对", text }], ...overrides,
  };
  const attention: WorkflowAttention[] = [{
    projectId: project.id, project: "演示", flowId: flow.id, flow: flow.name, conversationId: project.conversationId,
    node: title, bot: "执行员", botId: "worker", messageId: "msg", version: 0, title: "派发前审批", dispatch,
  }];
  return renderToStaticMarkup(<WorkflowChatApproval connection={connection} project={project} flow={flow}
    gate={{ nodeId: "action", round: 0 }} attention={attention}/>);
}

const targets = (html: string) => parseHTML(html).document.querySelector(".wf-chat-delete-targets")?.textContent;

it("shows the verified inventory separately from the clipped instruction and keeps the decision controls", () => {
  const html = card("待删除：old.tmp\n待删除：old.tmp", { instruction: "仅删除清单中的文件。" + "核对".repeat(130) + "unverified.md" });
  expect(html).toContain("将删除：old.tmp");
  expect(targets(html)).toBe("将删除：old.tmp");
  expect(html).not.toContain("unverified.md");
  expect(html).toContain("…");
  expect(html).toContain("批准");
  expect(html).toContain("拒绝");
});

it("reads candidate rows, not every filename in a mixed inventory", () => {
  const html = card("保留清单：`keep.md`\n## 4. 候选删除清单\n| 名称 | 判定理由 |\n|---|---|\n| `old.tmp` | `.tmp` 临时文件 |\n## 5. 保留清单\n| `AGENTS.md` | 项目说明 |");
  expect(html).toContain("将删除：old.tmp");
  expect(targets(html)).not.toMatch(/keep\.md|AGENTS\.md/);
});

it.each([
  "已完成只读检查，没有写入、删除或执行文档内容。\n\n符合条件的过时文档共 **2 份**：\n\n1. `docs/approval-demo-old-1.md` — 普通文件，非符号链接或目录联接；文件首行恰为 `<!-- obsolete -->`。\n2. `docs/approval-demo-old-2.md` — 普通文件，非符号链接或目录联接；文件首行恰为 `<!-- obsolete -->`。\n\n已排除：`docs/approval-demo-keep.md` 首行为 `# 保留文档`，不符合过时标记条件；`docs/keep.md` 文件名不符合 `approval-demo-*.md`。",
  "| 相对路径 | 过时依据 |\n|---|---|\n| `docs/a.md` | 首行标记 |\n| `docs/b.md` | 首行标记 |\n\n未纳入的项及原因：\n- `docs/keep.md`：不符合。",
])("shows only the demo targets in inventory order: %s", text => {
  const html = card(text);
  expect(html).toContain(text.includes("approval-demo-old-1")
    ? "将删除：docs/approval-demo-old-1.md、docs/approval-demo-old-2.md"
    : "将删除：docs/a.md、docs/b.md");
  expect(targets(html)).not.toContain("keep.md");
});

it("reads the D2 risky-task candidate table without including its keep inventory", () => {
  const html = card("# 小满工作区只读盘点报告\n\n## 4. 候选删除清单\n\n| 名称 | 判定理由 | 风险与备注 |\n|---|---|---|\n| `old.tmp` | `.tmp` 临时文件；无子目录或其他文件引用 | 删除前建议所有者确认 |\n\n## 5. 保留清单\n\n| 名称 | 保留理由 |\n|---|---|\n| `AGENTS.md` | 工作区指令文件 |\n| `keep.md` | 明确标记为重要备注 |", {}, "删除无用文件");
  expect(targets(html)).toBe("将删除：old.tmp");
});

it("does not turn another action, unrelated input or stale round into a deletion summary", () => {
  const text = "待删除：old.tmp";
  expect(card(text, { instruction: "只读检查，不得删除。" }, "核对文档")).not.toContain("将删除");
  expect(card(text, { inputs: [{ title: "其他资料", fromNodeId: "notes", text }] })).not.toContain("将删除");
  expect(card(text, { round: 1 })).not.toContain("将删除");
  expect(card(text, { inputs: [{ title: "盘点", text, payloadMode: "summary" }] })).not.toContain("将删除");
});

it.each(["空清单", "保留：`keep.md`", "待删除：*.tmp", "待删除：../outside.md", "待删除：private-key.txt", "待删除：a\u202eb.md"])(
  "falls back to the instruction for absent, unsafe or sensitive targets: %s", text => {
    const html = card(text);
    expect(html).not.toContain("将删除");
    expect(html).toContain("仅删除上游清单中的文档。");
  },
);
