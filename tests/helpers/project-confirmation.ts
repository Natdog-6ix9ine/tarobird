import type { AgentWorkflows } from "../../src/hub/agent-workflow.js";
import type { ProjectFlowCommand } from "../../src/client-protocol/projects.js";
import { expect } from "vitest";
import { computeGateDecisionActionDigest } from "../../src/hub/agent-workflow.js";
import type { HubServer } from "../../src/hub/server.js";

export async function confirmedDecision(hub: HubServer, token: string, decision: { runId: string; nodeId: string; round: number; approve: boolean }) {
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const items = await (await fetch(hub.url + "/api/projects/attention", { headers })).json() as Array<{ projectId: string; flowId: string; dispatch?: { nodeId: string; envelopeDigest: string } }>;
  const item = items.find(item => item.flowId === decision.runId && item.dispatch?.nodeId === decision.nodeId);
  if (!item) return decision;
  const envelopeDigest = item.dispatch!.envelopeDigest;
  const actionDigest = computeGateDecisionActionDigest({ ...decision, projectId: item.projectId, envelopeDigest });
  const response = await fetch(hub.url + "/api/projects/presence", { method: "POST", headers, body: JSON.stringify({ actionDigest }) });
  expect(response.status).toBe(200);
  const { presenceToken } = await response.json() as { presenceToken: string };
  return { ...decision, envelopeDigest, presenceToken };
}

export async function serviceProof(workflows: AgentWorkflows, command: ProjectFlowCommand, actor: { deviceId?: string }) {
  if (command.action !== "decide" || !actor.deviceId) return { command, actor };
  const gate = (await workflows.attention("owner", async () => {})).find(item => item.flowId === command.runId && item.dispatch?.nodeId === command.nodeId);
  if (!gate?.dispatch) return { command, actor };
  const envelopeDigest = gate.dispatch.envelopeDigest;
  const expected = computeGateDecisionActionDigest({ ...command, projectId: gate.projectId, envelopeDigest });
  return { command: { ...command, envelopeDigest, presenceToken: "fixture-presence-token" }, actor: { ...actor,
    consumePresenceToken: async (digest: string) => { expect(digest).toBe(expected); },
  } };
}
