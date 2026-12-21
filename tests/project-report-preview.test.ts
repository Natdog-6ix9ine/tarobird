import { expect, it } from "vitest";
import { projectFlowSchema } from "../src/client-protocol/projects.js";
import { workflowMarkdownExcerpt, workflowReportPreview } from "../client/src/teamwork/workflow-report-preview.js";

let nextRun = 0;

function report(results: string[], name = "资料") {
  const flow = projectFlowSchema.parse({ id: `report_${nextRun++}`, name, state: "completed", revision: 2, createdAt: 1, step: results.length, total: results.length,
    graph: { nodes: results.map((_, index) => ({ id: `sink_${index}`, title: `交付 ${index + 1}`, x: 0, y: index * 200 })), edges: [] },
    progress: results.map(result => ({ state: "completed", round: 0, result })),
  });
  const text = `✅ 工作流「${name}」已完成，用时 30 秒\n\n` + results.map((result, index) => `### 交付 ${index + 1}\n\n${result.trim()}`).join("\n\n")
    + "\n\n完整结果见工作流画布「产物」或 `最终结果.md`。";
  return { text, flow };
}

it("shows short Markdown without a redundant expander", () => {
  const { text, flow } = report(["# 简报\n\n概览正文。\n\n| A | B |\n| --- | --- |\n| 1 | 2 |"]);
  expect(workflowReportPreview(text, [flow])).toBe(text);
});

it("limits a long single sink to about 1800 characters without changing its full message", () => {
  const { text, flow } = report(["# 简报\n\n" + "正文".repeat(1800) + "\n\n结论必须保留"]);
  const original = structuredClone(flow);
  const preview = workflowReportPreview(text, [flow]);
  expect(preview.length).toBeGreaterThanOrEqual(1500);
  expect(preview.length).toBeLessThanOrEqual(2000);
  expect(preview).not.toContain("结论必须保留");
  expect(text).toContain("结论必须保留");
  expect(flow).toEqual(original);
});

it("shows all parallel sink headings, notices and first body paragraphs with a fair larger budget", () => {
  const results = [1, 2, 3].map(index => `# 草稿 ${index}\n\n> 说明 ${index}\n\n## 概览\n\n第一段 ${index} ` + "概览".repeat(180) + `。\n\n第二段 ${index} ` + "后续".repeat(2000));
  const { text, flow } = report(results);
  const preview = workflowReportPreview(text, [flow]);
  for (let index = 1; index <= 3; index++) {
    expect(preview).toContain(`### 交付 ${index}\n\n# 草稿 ${index}\n\n> 说明 ${index}\n\n## 概览\n\n第一段 ${index} ` + "概览".repeat(180) + "。");
    expect(preview).not.toContain(`第二段 ${index}`);
  }
  expect(preview.length).toBeLessThanOrEqual(3700);
  expect(preview).not.toContain("（完整内容见工作流产物）");
});

it("keeps blank lines inside a fenced opening without swallowing the next sink", () => {
  const code = "```js\nconst item = 1;\n\nconsole.log(item);\n```";
  const { text, flow } = report([`# 示例\n\n${code}\n\n后续说明`, "另一篇的开头\n\n后续说明"]);
  const preview = workflowReportPreview(text, [flow]);
  expect(preview).toContain(`${code}\n\n### 交付 2\n\n另一篇的开头`);
  expect(preview).not.toContain("后续说明");
});

it("keeps the first FAQ answer after a worker's save notice and Markdown title", () => {
  const firstFaq = "FAQ 已经写完，完整草稿也已保存为 `FAQ草稿.md`。下面可直接引用的完整 Markdown 如下：\n\n---\n\n# 「小满」常见问题 FAQ（草稿）\n\n> **说明**：小满是一款虚构的离线待办 App。\n\n---\n\n## 一、新手入门\n\n### Q1：小满是什么？\n小满是一款离线待办 App。";
  const { text, flow } = report(["简介\n\n正文", `${firstFaq}\n\n### Q2：有什么不同？\n其他功能。`]);
  const preview = workflowReportPreview(text, [flow]);
  expect(preview).toContain(firstFaq);
  expect(preview).not.toContain("其他功能。");
});

it("redistributes unused space so one longer opening still fits alongside short ones", () => {
  const longer = "背景".repeat(970) + "第一段结束。";
  const { text, flow } = report([`${longer}\n\n第二段`, "摘要\n\n第二段", "简介\n\n第二段"]);
  const preview = workflowReportPreview(text, [flow]);
  expect(preview).toContain(longer);
  expect(preview).not.toContain("第二段");
  expect(preview.length).toBeLessThanOrEqual(3700);
});

it("keeps all twelve sink headings when the first paragraph is exceptionally long", () => {
  const { text, flow } = report(Array.from({ length: 12 }, (_, index) => `首段${index} ` + "内容".repeat(5000)));
  const preview = workflowReportPreview(text, [flow]);
  for (let index = 0; index < 12; index++) expect(preview).toContain(`### 交付 ${index + 1}\n\n首段${index}`);
  expect(preview.length).toBeLessThanOrEqual(3700);
});

it.each(["```", "~~~~", "````"])("closes a clipped %s fence", fence => {
  const text = `# 代码\n\n${fence}js\n` + "const value = 1;\n".repeat(300) + `${fence}\n\n结尾`;
  const preview = workflowMarkdownExcerpt(text, 1800);
  expect(preview).toMatch(new RegExp(`\\n${fence}\\n\\n…$`));
  expect(preview).not.toContain("结尾");
});

it("keeps code fences of another type inside the active fence", () => {
  const preview = workflowMarkdownExcerpt("````md\n```ts\n~~~\n" + "示例".repeat(1200), 1800);
  expect(preview).toMatch(/\n````\n\n…$/);
});

it("does not split a surrogate pair at the excerpt boundary", () => {
  expect(workflowMarkdownExcerpt("文".repeat(1799) + "🌱" + "文".repeat(300), 1800)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
});

it("only recognizes complete sections actually present in the published snapshot", () => {
  const { text, flow } = report(["第一段\n\n" + "第一稿".repeat(1000), "第二段\n\n" + "第二稿".repeat(1000)]);
  const changed = structuredClone(flow);
  changed.progress![0]!.result = "替换后的正文";
  expect(workflowReportPreview(text, [changed])).not.toContain("替换后的正文");
  expect(workflowReportPreview(text, [])).toBe(workflowMarkdownExcerpt(text, 1800));
});

it("preserves every grouped workflow's opening instead of letting the first run hide the rest", () => {
  const left = report(["左侧首段\n\n" + "长段".repeat(2500)], "左侧");
  const right = report(["右侧首段\n\n" + "长段".repeat(2500)], "右侧");
  const preview = workflowReportPreview(left.text + "\n\n" + right.text, [left.flow, right.flow]);
  expect(preview).toContain("左侧首段");
  expect(preview).toContain("右侧首段");
  expect(preview.length).toBeLessThan(3700);
});

it("ignores skipped branches and review-loop edges when selecting sinks", () => {
  const { text, flow } = report(["第一段\n\n" + "长段".repeat(2000), "第二段\n\n" + "长段".repeat(2000)]);
  flow.graph!.edges.push({ id: "review", fromNodeId: "sink_1", toNodeId: "sink_0", relation: "review_loop", curveStyle: "auto", maxRounds: 1 });
  expect(workflowReportPreview(text, [flow])).toContain("第二段");
  flow.progress![1]!.state = "skipped";
  expect(workflowReportPreview(text, [flow])).toBe(workflowMarkdownExcerpt(text, 1800));
});
