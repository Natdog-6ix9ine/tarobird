import { expect, it, vi } from "vitest";
import { projectGraphSchema, type ProjectFlow } from "../src/client-protocol/projects.js";
import { revisionPlan } from "../src/client-protocol/project-revision.js";
import { advanceProjectGraph, gateUpstreamInputs, resumeGraph, type NodeRun } from "../src/hub/project-graph.js";
import type { BotMessages } from "../src/hub/bot-messages.js";
import { messageHostId } from "../src/hub/bot-messages.js";

const graph = projectGraphSchema.parse({
  nodes: ["plan", "web", "api", "test"].map((id, index) => ({ id, title: id, botId: "bot", x: index * 300, y: 0 })),
  edges: [["plan", "web"], ["plan", "api"], ["web", "test"], ["api", "test"]].map(([fromNodeId, toNodeId], index) => ({ id: "edge" + index, fromNodeId, toNodeId })),
});
const steps = graph.nodes.map(node => node.title);
const original = { id: "previous", name: "check", goal: "goal", graph, steps, total: 4, step: 4, createdAt: 1, state: "completed",
  progress: steps.map(result => ({ state: "completed" as const, round: 0, result })) } satisfies ProjectFlow;

it("ignores presentation edits and invalidates only the changed branch and join", () => {
  const layout = structuredClone(graph);
  Object.assign(layout.nodes[1]!, { x: 900, title: "new label", group: "batch" });
  expect(revisionPlan(original, layout, steps, "goal", "edit").reuse).toEqual(steps);
  layout.edges[0]!.note = "new input";
  expect(revisionPlan(original, layout, steps, "goal", "edit")).toEqual({ reuse: ["plan", "api"], execute: ["web", "test"] });
  expect(revisionPlan(original, graph, steps, "goal", "node", "api").execute).toEqual(["api", "test"]);
  expect(revisionPlan(original, graph, steps, "changed", "edit").reuse).toEqual([]);
  expect(revisionPlan(original, graph, steps, "goal", "restart").reuse).toEqual([]);
  expect(revisionPlan({ ...original, changedNodes: ["web"] }, graph, steps, "goal", "edit").execute).toEqual(["web", "test"]);
});

function fixture() {
  const progress: NodeRun[] = [{ state: "queued", round: 0, queuedAt: 1, conversationId: "child" }, ...steps.slice(1).map(() => ({ state: "waiting" as const, round: 0 }))];
  const config = { name: "test", sourceBotId: "source", steps: steps.map(instruction => ({ instruction, targetBotId: "worker", targetHostId: messageHostId("local") })) };
  const waitHandoff = vi.fn<BotMessages["waitHandoff"]>();
  const handoff = vi.fn<BotMessages["handoff"]>();
  const run = { id: "flow", ownerId: "owner", config, text: "goal", graph, progress, issue: undefined as string | undefined };
  const advance = async (now: number) => {
    const result = await advanceProjectGraph(run, "main", { handoff, waitHandoff } as unknown as BotMessages, async () => {}, now, 10000);
    if (result) run.progress = result.progress;
    return result;
  };
  return { run, advance, waitHandoff, handoff };
}

function reviewFixture() {
  const setup = fixture();
  const { run } = setup;
  run.graph = projectGraphSchema.parse({
    nodes: ["Writer", "Reviewer", "Other", "Summary"].map((id, index) => ({ ...graph.nodes[index]!, id, title: id })),
    edges: [
      { id: "draft", fromNodeId: "Writer", toNodeId: "Reviewer" },
      { id: "revise", fromNodeId: "Reviewer", toNodeId: "Writer", relation: "review_loop", maxRounds: 1 },
      { id: "final", fromNodeId: "Writer", toNodeId: "Summary" },
      { id: "other", fromNodeId: "Other", toNodeId: "Summary" },
    ],
  });
  run.progress = [{ state: "completed", round: 0, result: "draft" }, { state: "waiting", round: 0 },
    { state: "completed", round: 0, result: "background" }, { state: "waiting", round: 0 }];
  return setup;
}

it.each(["none", "summary", "full"] as const)("limits the implicit approved draft to the %s review input", async payload => {
  const { run, advance, handoff } = reviewFixture();
  run.graph.edges[0]!.payload = payload;
  run.graph.edges[2]!.fromNodeId = "Reviewer";
  const draft = "visible" + "x".repeat(650) + "withheld";
  run.progress[0]!.result = draft;
  run.progress[1] = { state: "completed", round: 0, result: "APPROVED" };
  const expected = payload === "none" ? "APPROVED" : "Approved work:\n" + (payload === "full" ? draft : draft.slice(0, 600)) + "\n\nAPPROVED";
  await advance(1);
  expect.soft(handoff.mock.lastCall?.[2].text).toContain("(reference material):\n" + expected);
  expect(gateUpstreamInputs(run.graph, run.progress, 3)[0]?.text).toBe(expected);
  run.graph.edges[2]!.payload = "summary";
  expect(gateUpstreamInputs(run.graph, run.progress, 3)[0]?.text).toBe(expected.slice(0, 600));
  run.graph.edges.push({ ...run.graph.edges[2]!, id: "explicit", fromNodeId: "Writer", payload: "full" });
  expect(gateUpstreamInputs(run.graph, run.progress, 3).map(input => input.text)).toEqual(["APPROVED", "background", draft]);
});

it.each([false, true])("preserves full feedback for fresh revisions or rejects oversized input (oversized=%s)", async oversized => {
  const { run, advance, handoff, waitHandoff } = reviewFixture();
  run.graph.nodes[0]!.context = "fresh";
  run.progress[0]!.result = (oversized ? "文".repeat(32000) : "a".repeat(8200)) + "draft-end";
  if (oversized) run.text = "文".repeat(15000);
  run.progress[1] = { state: "queued", queuedAt: 1, round: 0 };
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "REVISE\n" + "改".repeat(oversized ? 31900 : 8200) + "blocking-fix" });
  await advance(2);
  await advance(3);
  if (oversized) {
    expect(run.progress[0]?.issue).toBe("invalid_or_oversize_input");
    expect(handoff).not.toHaveBeenCalled();
  } else {
    expect(handoff.mock.lastCall?.[2].text).toMatch(/draft-end[\s\S]*blocking-fix/);
    expect(run.progress[1]?.transfers?.[0]?.text).toHaveLength(4000);
  }
});

it("waits for the reviewer without a verdict link, then merges only the latest Writer result", async () => {
  const { run, advance, waitHandoff, handoff } = reviewFixture();
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "REVISE\nfix" })
    .mockResolvedValueOnce({ status: "completed", text: "corrected" })
    .mockResolvedValueOnce({ status: "completed", text: "APPROVED" });
  for (let tick = 1; tick <= 6; tick++) {
    await advance(tick);
    expect(run.progress[3]?.state).toBe("waiting");
  }
  await advance(7);
  expect(handoff.mock.calls.map(call => call[2].requestId)).toEqual(["handoff_flow_1_0", "handoff_flow_0_1", "handoff_flow_1_1", "handoff_flow_3_0"]);
  expect(run.progress[3]?.transfers?.map(item => item.text)).toEqual(["corrected", "background"]);
  expect(handoff.mock.lastCall?.[2].text).not.toMatch(/draft|APPROVED/);
});

it("holds the join during approval and skips it if the final choice no longer matches", async () => {
  const { run, advance, handoff } = reviewFixture();
  run.progress[1] = { state: "approval", round: 0 };
  expect(await advance(1)).toMatchObject({ state: "paused", issue: "approval_required" });
  expect(handoff).not.toHaveBeenCalled();
  run.graph.nodes[0]!.outcomes = ["send", "review"].map(id => ({ id, name: id, when: id }));
  run.graph.edges[0]!.outcome = "review";
  run.graph.edges[2]!.outcome = "send";
  run.progress[0] = { state: "completed", round: 1, selected: "review", result: "R2" };
  run.progress[1] = { state: "completed", round: 1, result: "APPROVED" };
  run.progress[2] = { state: "skipped", round: 0 };
  expect((await advance(2))?.progress[3]?.state).toBe("skipped");
  expect(handoff).not.toHaveBeenCalled();
});

it("releases a selected side exit if the reviewer was skipped", async () => {
  const { run, advance } = reviewFixture();
  run.graph.edges[0]!.branch = "IF";
  run.graph.edges[2]!.branch = "ELSE";
  run.progress[0]!.selected = "ELSE";
  await advance(1);
  expect(run.progress[1]?.state).toBe("skipped");
  expect(run.progress[3]?.state).toBe("waiting");
  expect((await advance(2))?.progress[3]?.state).toBe("queued");
});

it("keeps the join waiting at the fuse, and resume grants only one additional return", async () => {
  const { run, advance, waitHandoff, handoff } = reviewFixture();
  run.progress[1] = { state: "queued", queuedAt: 1, round: 5,
    transfers: Array.from({ length: 5 }, (_, round) => ({ edgeId: "revise", at: 0, text: "fix", round })) };
  waitHandoff.mockResolvedValue({ status: "completed", text: "REVISE" });
  expect(await advance(2)).toMatchObject({ state: "paused", issue: "review_limit" });
  expect(handoff).not.toHaveBeenCalled();
  run.progress = resumeGraph(run.progress, 3, run.graph);
  expect(run.progress[1]?.transfers).toHaveLength(6);
  for (let tick = 4; tick <= 6; tick++) await advance(tick);
  expect(await advance(7)).toMatchObject({ state: "paused", issue: "review_limit" });
  expect(run.progress[3]?.state).toBe("waiting");
});

it("invalidates the side delivery when re-running its reviewer, not when editing a legacy limit", () => {
  const { run } = reviewFixture();
  const previous = { ...original, graph: run.graph };
  expect(revisionPlan(previous, run.graph, steps, "goal", "node", "Reviewer").execute).toEqual(["Reviewer", "Summary"]);
  const edited = structuredClone(run.graph);
  edited.edges[1]!.maxRounds = 5;
  expect(revisionPlan(previous, edited, steps, "goal", "edit").execute).toEqual([]);
});

it("keeps a side exit closed when another loop can reopen the reviewer", async () => {
  const { run, advance, waitHandoff, handoff } = reviewFixture();
  run.graph = projectGraphSchema.parse({ nodes: run.graph.nodes, edges: [
    ...run.graph.edges.slice(0, 3),
    { id: "second", fromNodeId: "Reviewer", toNodeId: "Other" },
    { id: "recheck", fromNodeId: "Other", toNodeId: "Reviewer", relation: "review_loop" },
  ] });
  run.progress[1] = { state: "completed", round: 0, result: "APPROVED" };
  run.progress[2] = { state: "queued", round: 0, queuedAt: 1 };
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "REVISE" });
  await advance(2);
  expect(run.progress[1]?.state).toBe("waiting");
  expect(run.progress[3]?.state).toBe("waiting");
  expect(handoff).not.toHaveBeenCalled();
});

it("pauses at twelve returns across loops even if the current loop is below five", async () => {
  const { run, advance, waitHandoff } = reviewFixture();
  const nodes = run.graph.nodes;
  run.graph = projectGraphSchema.parse({ nodes, edges: nodes.slice(1).flatMap((node, index) => [
    { id: "forward_" + index, fromNodeId: nodes[index]!.id, toNodeId: node.id },
    { id: "back_" + index, fromNodeId: node.id, toNodeId: nodes[index]!.id, relation: "review_loop" },
  ]) });
  run.progress = [0, 5, 5, 2].map((count, index) => ({
    state: index === 3 ? "queued" : "completed", queuedAt: 1, round: count, result: "work",
    transfers: Array.from({ length: count }, (_, round) => ({ edgeId: "back_" + (index - 1), at: 0, text: "fix", round })),
  }));
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "REVISE" });
  expect(await advance(2)).toMatchObject({ state: "paused", issue: "review_limit" });
  expect(run.progress[3]?.pendingReturn).toBe("back_2");
  expect(run.progress[3]?.transfers).toHaveLength(2);
});

it("does not count approval time against the deadline and does not issue a second handoff", async () => {
  const { advance, waitHandoff, handoff } = fixture();
  waitHandoff.mockResolvedValue({ status: "pending", text: "", active: true, attention: { messageId: "approval" } });
  expect((await advance(10))?.progress[0]?.attention?.messageId).toBe("approval");
  expect((await advance(100000))?.state).toBe("queued");
  waitHandoff.mockResolvedValue({ status: "pending", text: "" });
  expect((await advance(102000))?.progress[0]?.attention).toBeUndefined();
  expect((await advance(115000))?.issue).toBe("step_timeout");
  expect(handoff).not.toHaveBeenCalled();
});

it("an old stopped snapshot reconciles the receipt before retrying an interrupted turn", async () => {
  const { run, advance, waitHandoff, handoff } = fixture();
  run.progress = resumeGraph(run.progress, 20, graph, true);
  waitHandoff.mockResolvedValueOnce({ status: "failed", text: "stopped" });
  expect((await advance(21))?.progress[0]).toMatchObject({ state: "waiting", round: 1, priorRequest: "handoff_flow_0_0" });
  expect(handoff).not.toHaveBeenCalled();
  await advance(22);
  expect(handoff.mock.calls[0]?.[2].requestId).toBe("handoff_flow_0_1");
  expect(handoff.mock.calls[0]?.[5]).toBe("handoff_flow_0_0");
});

it("keeps a late success instead of running it twice, even for legacy stops", async () => {
  const { run, advance, waitHandoff, handoff } = fixture();
  run.progress = resumeGraph(run.progress, 20, graph, true);
  waitHandoff.mockResolvedValue({ status: "completed", text: "done" });
  expect((await advance(21))?.progress[0]?.state).toBe("completed");
  await advance(22);
  expect(handoff.mock.calls.map(call => call[2].requestId)).toEqual(["handoff_flow_1_0", "handoff_flow_2_0"]);
});

it("drains already sent parallel work without starting a downstream node", async () => {
  const { run, advance, waitHandoff, handoff } = fixture();
  run.issue = "pausing";
  run.progress = [{ state: "completed", round: 0, result: "done" }, run.progress[0]!, { state: "queued", queuedAt: 1, round: 0 }, run.progress[3]!];
  waitHandoff.mockResolvedValueOnce({ status: "completed", text: "ok" }).mockResolvedValueOnce({ status: "pending", text: "" });
  expect((await advance(10))?.issue).toBe("pausing");
  waitHandoff.mockResolvedValue({ status: "completed", text: "second" });
  expect(await advance(2500)).toMatchObject({ state: "paused", issue: "manual_pause" });
  expect(run.progress[3]?.state).toBe("waiting");
  expect(handoff).not.toHaveBeenCalled();
});

it("a failure while pausing is not converted into a resumable dead end", async () => {
  const { run, waitHandoff, advance } = fixture();
  run.issue = "pausing";
  waitHandoff.mockResolvedValue({ status: "failed", text: "" });
  expect(await advance(10)).toMatchObject({ state: "failed", issue: "missing_or_failed_reply" });
});

it("a legacy paused run with a failed node resolves instead of polling forever", async () => {
  const { run, advance } = fixture();
  run.progress[0] = { state: "failed", round: 0, issue: "missing_or_failed_reply" };
  expect(await advance(10)).toMatchObject({ state: "failed", issue: "missing_or_failed_reply" });
});

it.each(["pending", "disconnected"])("bounds a stop with %s receipt and never repeats delivery", async scenario => {
  const { run, waitHandoff, advance, handoff } = fixture();
  run.issue = "stopping";
  if (scenario === "pending") waitHandoff.mockResolvedValue({ status: "pending", text: "" });
  else waitHandoff.mockRejectedValue(new Error("offline"));
  await advance(10);
  expect(await advance(70000)).toMatchObject({ state: "paused", issue: "stop_unconfirmed" });
  expect(handoff).not.toHaveBeenCalled();
});

it("collects replies from other branches but never starts a new task after a failure", async () => {
  const { run, advance, waitHandoff, handoff } = fixture();
  run.graph = { ...graph, edges: [] };
  run.progress[1] = { state: "failed", round: 0, issue: "missing_or_failed_reply" };
  waitHandoff.mockResolvedValue({ status: "completed", text: "done" });
  expect(await advance(2)).toMatchObject({ state: "failed" });
  expect(handoff).not.toHaveBeenCalled();
});

it("does not let an unused branch receive a rework request", async () => {
  const { run, advance, waitHandoff } = fixture();
  run.graph = projectGraphSchema.parse({ nodes: graph.nodes, edges: [
    ...graph.edges.map((edge, index) => index < 2 ? { ...edge, branch: index ? "ELSE" : "IF" } : edge),
    { id: "back", relation: "review_loop", fromNodeId: "test", toNodeId: "web" },
  ] });
  run.progress = [{ state: "completed", round: 0, selected: "ELSE" }, { state: "skipped", round: 0 },
    { state: "completed", round: 0, result: "api" }, { state: "queued", round: 0, queuedAt: 1 }];
  waitHandoff.mockResolvedValue({ status: "completed", text: "REVISE\nfix" });
  expect(await advance(3)).toMatchObject({ state: "paused", issue: "inactive_review_target" });
  expect(run.progress[1]?.state).toBe("skipped");
});

it("a retry is not an automatic review return", async () => {
  const { run, advance, waitHandoff } = fixture();
  run.graph = projectGraphSchema.parse({ nodes: graph.nodes, edges: [...graph.edges,
    { id: "back", relation: "review_loop", fromNodeId: "test", toNodeId: "plan", maxRounds: 1 }] });
  run.progress = [...original.progress!.slice(0,3), { state: "queued", round: 1, queuedAt: 1 }];
  waitHandoff.mockResolvedValue({ status: "completed", text: "REVISE\nfix" });
  expect((await advance(10))?.progress[0]).toMatchObject({ state: "waiting", round: 1 });
});

it("preserves review guidance and the previous chat link across an interruption", () => {
  const interrupted: NodeRun = { state: "paused", issue: "interrupted", round: 1, request: "req", conversationId: "chat", feedback: "keep the title" };
  const [retried] = resumeGraph([interrupted], 100, graph, true);
  expect(retried?.feedback).toContain("keep the title");
  expect(retried?.history?.at(-1)?.conversationId).toBe("chat");
});

it("collects every completed sink in graph order, excluding skipped and upstream nodes", async () => {
  const { run, advance } = fixture();
  run.graph = projectGraphSchema.parse({ nodes: graph.nodes, edges: [...graph.edges.slice(0, 2),
    { id: "third", fromNodeId: "plan", toNodeId: "test" }] });
  run.progress = [{ state: "completed", round: 0, result: "upstream" },
    { state: "completed", round: 0, result: "review" }, { state: "skipped", round: 0 },
    { state: "completed", round: 0, result: "verified" }];
  expect(await advance(1)).toMatchObject({ state: "completed", result: "## web\n\nreview\n\n## test\n\nverified" });
});

it("finalizes an all-reused revision without calling a model", async () => {
  const { run, advance, handoff } = fixture();
  run.progress = original.progress!.map(item => ({ ...item, reused: true }));
  expect(await advance(1)).toMatchObject({ state: "completed", result: "test" });
  expect(handoff).not.toHaveBeenCalled();
});
