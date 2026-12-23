import { expect, it } from "vitest";
import { flowLabel } from "../client/src/teamwork/ProjectWorkflowCanvas.js";
import { projectFlowSchema, projectNodeRunning } from "../src/client-protocol/projects.js";

type Progress = { state: "queued"; round: number; startedAt?: number; finishedAt?: number; displayState?: "running" };
const flow = (state: "ready" | "queued" | "completed", progress?: Progress[], displayState?: "running") => projectFlowSchema.parse({
  id: "flow_status", name: "Launch", state, createdAt: 1, step: 0, total: 1, progress, ...(displayState ? { displayState } : {}),
});

it("shows a started unfinished node and its active flow as running", () => {
  const running = { state: "queued" as const, round: 0, startedAt: 2 };
  expect(projectNodeRunning(running)).toBe(true);
  // The Host marks running work with displayState; the wire schema must keep it.
  const active = flow("queued", [{ ...running, displayState: "running" }], "running");
  expect(active).toMatchObject({ state: "queued", displayState: "running", progress: [{ displayState: "running" }] });
  expect(flowLabel(active)).toBe("运行中");
  // Older Hosts send no displayState; the label still derives it from node timing.
  expect(flowLabel(flow("queued", [running]))).toBe("运行中");
});

it("keeps queued, unstarted work distinct from active work", () => {
  expect(projectNodeRunning({ state: "queued", startedAt: undefined, finishedAt: undefined })).toBe(false);
  expect(flowLabel(flow("queued", [{ state: "queued", round: 0 }]))).toBe("排队中");
  expect(flowLabel(flow("ready"))).toBe("待执行");
});

it("shows 已完成 · 有问题 for completed flows with a derived issues outcome", () => {
  expect(flowLabel(projectFlowSchema.parse({ id: "flow_issues", name: "Tests", state: "completed", outcome: "issues", createdAt: 1, step: 2, total: 2 }))).toBe("已完成 · 有问题");
  expect(flowLabel(projectFlowSchema.parse({ id: "flow_ok", name: "Tests", state: "completed", outcome: "success", createdAt: 1, step: 2, total: 2 }))).toBe("已完成");
});

it("does not label a finished node as running", () => {
  expect(projectNodeRunning({ state: "queued", startedAt: 2, finishedAt: 3 })).toBe(false);
  expect(flowLabel(flow("completed"))).toBe("已完成");
});
