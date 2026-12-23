import { expect, it } from "vitest";
import { projectFlowSchema, projectFlowStatusLabel, projectNodeStatusLabel, withProjectStatusLabels } from "../src/client-protocol/projects.js";
import { flowLabel } from "../client/src/teamwork/ProjectWorkflowCanvas.js";

const flow = (over: Record<string, unknown>) => projectFlowSchema.parse({ id: "flow_x", name: "W", state: "queued", createdAt: 1, step: 0, total: 2, ...over });

it("labels a queued flow whose nodes already started as running, like the App", () => {
  const running = flow({ displayState: "running", progress: [{ state: "queued", round: 0, startedAt: 2 }, { state: "queued", round: 0, startedAt: 3 }] });
  expect(projectFlowStatusLabel(running)).toBe("运行中");
  expect(flowLabel(running)).toBe("运行中");
  expect(projectNodeStatusLabel(running.progress![0]!)).toBe("运行中");
});

it("keeps queued-unstarted, approval and finished states distinct", () => {
  expect(projectFlowStatusLabel(flow({ progress: [{ state: "queued", round: 0 }] }))).toBe("排队中");
  expect(projectFlowStatusLabel(flow({ progress: [{ state: "approval", round: 0 }] }))).toBe("等待审批");
  expect(projectFlowStatusLabel(flow({ state: "completed" }))).toBe("已完成");
  expect(projectNodeStatusLabel({ state: "queued", startedAt: 2, finishedAt: 3 })).toBe("已完成");
});

it("labels a completed flow with failure caveats as 已完成 · 有问题", () => {
  const issues = flow({ state: "completed", outcome: "issues" });
  expect(issues.outcome).toBe("issues");
  expect(projectFlowStatusLabel(issues)).toBe("已完成 · 有问题");
  expect(flowLabel(issues)).toBe("已完成 · 有问题");
  expect(projectFlowStatusLabel(flow({ state: "completed", outcome: "success" }))).toBe("已完成");
  expect(flowLabel(flow({ state: "completed", outcome: "success" }))).toBe("已完成");
  expect(projectFlowStatusLabel(flow({ state: "failed", outcome: "failed" }))).toBe("失败");
  expect(projectFlowStatusLabel(flow({ state: "queued" }))).toBe("排队中");
});

it("adds status to listings without dropping unknown fields", () => {
  const out = withProjectStatusLabels({ items: [{ ...flow({ displayState: "running", progress: [{ state: "queued", round: 0, startedAt: 2 }] }), extra: 1 }], templates: [] }) as { items: Record<string, unknown>[] };
  expect(out.items[0]).toMatchObject({ status: "运行中", extra: 1, progress: [{ status: "运行中", state: "queued" }] });
});
