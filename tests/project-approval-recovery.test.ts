import { expect, it, vi } from "vitest";
import { advanceProjectGraph, buildNodeExecutionEnvelope, nodeRequest, type GraphRun } from "../src/hub/project-graph.js";
import { messageHostId } from "../src/hub/bot-messages.js";
import { projectGraphSchema } from "../src/client-protocol/projects.js";
import type { BotMessages } from "../src/hub/bot-messages.js";

function committedIntent(): GraphRun {
  const run: GraphRun = {
    ownerId: "owner", id: "flow", text: "Summarize",
    config: { name: "Workflow", sourceBotId: "source", steps: [{ targetHostId: messageHostId("fixture"), targetBotId: "worker", instruction: "Summarize" }] } as GraphRun["config"],
    graph: projectGraphSchema.parse({ nodes: [{ id: "review", title: "Review", x: 0, y: 0, gate: true }], edges: [] }),
    progress: [{ state: "waiting", round: 1, approved: true, dispatchIntentId: nodeRequest("flow", 0, 1) }],
  };
  run.progress[0]!.approvedEnvelopeDigest = buildNodeExecutionEnvelope(run, 0).envelope.envelopeDigest;
  return JSON.parse(JSON.stringify(run));
}

it("P1d V1-07 rejects first delivery of a recovered auto intent when authorization changed", async () => {
  const run = committedIntent();
  run.progress[0]!.decidedBy = { kind: "reviewer-auto", action: "approve", botId: "reviewer", at: 100, receiptOutcome: "pending" };
  const handoff = vi.fn();
  const authorize = vi.fn(async () => false);
  const output = await advanceProjectGraph(run, "project", { handoff, findHandoffReceipt: async () => undefined } as unknown as BotMessages, async () => {}, 500, 10000, authorize);
  expect(handoff).not.toHaveBeenCalled();
  expect(authorize).toHaveBeenCalled();
  expect(output?.progress[0]).toMatchObject({ state: "approval", approved: false, gateReview: { state: "escalate" } });
});

it("V1-07 reuses a handoff accepted before progress persistence rather than dispatching the committed intent twice", async () => {
  const run = committedIntent();
  const handoff = vi.fn();
  const findHandoffReceipt = vi.fn(async () => ({ targetConversationId: "original", targetBotId: "worker", sentAt: 123 }));
  const output = await advanceProjectGraph(run, "project", { handoff, findHandoffReceipt } as unknown as BotMessages, async () => {}, 500, 10000);
  expect(findHandoffReceipt).toHaveBeenCalledWith("owner", "project", "source", run.progress[0]!.dispatchIntentId, expect.any(Function));
  expect(handoff).not.toHaveBeenCalled();
  expect(output?.progress[0]).toMatchObject({ state: "queued", conversationId: "original", submittedAt: 123 });
});

it.each(["instruction", "feedback", "acceptance", "missing-digest"])("V1-03 changed %s invalidates an already committed gate", async field => {
  const run = committedIntent();
  if (field === "missing-digest") delete run.progress[0]!.approvedEnvelopeDigest;
  if (field === "instruction") run.config.steps[0]!.instruction = "Changed";
  if (field === "feedback") run.progress[0]!.feedback = "Changed";
  if (field === "acceptance") run.graph.nodes[0]!.acceptance = "Changed";
  const handoff = vi.fn();
  const output = await advanceProjectGraph(run, "project", { handoff } as unknown as BotMessages, async () => {}, 500, 10000);
  expect(handoff).not.toHaveBeenCalled();
  expect(output?.progress[0]).toMatchObject({ state: "approval", approved: false, gateReview: { state: "escalate" } });
});
