import { z } from "zod";
import { agentBusWritableConfigSchema } from "./agent-bus.js";
import { agentWorkflowConfigSchema } from "./agent-handoff.js";
import { botDraftSchema } from "./bot-draft.js";
import { messageHostIdSchema } from "./bot-message-grants.js";
import { createBotSchema } from "./bots.js";
import { idSchema } from "./index.js";
import { PROJECT_EDGE_LIMIT, PROJECT_NODE_LIMIT, projectGraphSchema } from "./projects.js";

const existing = z.object({ botId: idSchema }).strict();
const { name, engine, model, effort, capabilityIds } = createBotSchema.shape;
const proposed = z.object({ newBot: z.object({ name, engine, model, effort, capabilityIds }).strict() }).strict();
const member = z.object({ bot: z.union([existing, proposed]), instruction: z.string().trim().max(8000).optional() }).strict();
export const legacyWorkflowDraftSchema = z.object({ name: z.string().trim().min(1).max(80), mode: z.enum(["chain", "fan", "verify", "crew"]), coordinator: existing, members: z.array(member).min(1).max(11) }).strict().superRefine((draft, context) => {
  const result = agentBusWritableConfigSchema.safeParse({ ...draft, coordinator: draft.coordinator, members: draft.members.map((item, index) => ({ botId: "bot_" + index, instruction: item.instruction })) });
  if (!result.success) context.addIssue({ code: "custom", message: "workflow_draft_members" });
});
const networkStep = z.strictObject({
  bot: z.union([z.strictObject({ hostId: messageHostIdSchema, botId: idSchema }), z.strictObject({ newBot: botDraftSchema }), z.null()]),
  instruction: z.string().trim().max(2000),
});
export const networkWorkflowDraftSchema = z.strictObject({
  scope: z.literal("network"), name: agentWorkflowConfigSchema.shape.name,
  steps: z.array(networkStep).min(2).max(5),
});
export type NetworkWorkflowDraft = z.infer<typeof networkWorkflowDraftSchema>;
export type LegacyWorkflowDraft = z.infer<typeof legacyWorkflowDraftSchema>;
const draftNode = projectGraphSchema.shape.nodes.element.pick({ id: true, title: true, gate: true, outcomes: true })
  .partial({ title: true }).extend({ step: z.number().int().nonnegative() });
const draftEdge = projectGraphSchema.shape.edges.element.pick({
  id: true, fromNodeId: true, toNodeId: true, relation: true, outcome: true, maxRounds: true, curveStyle: true,
}).refine(edge => edge.relation !== "broadcast");
export const projectWorkflowDraftSchema = z.strictObject({
  scope: z.literal("project"), name: agentWorkflowConfigSchema.shape.name,
  steps: z.array(z.strictObject({ botId: idSchema.nullable().default(null), instruction: z.string().trim().max(2000) })).min(1).max(PROJECT_NODE_LIMIT),
  graph: z.strictObject({ nodes: z.array(draftNode).max(PROJECT_NODE_LIMIT), edges: z.array(draftEdge).max(PROJECT_EDGE_LIMIT) }).optional(),
}).superRefine(({ steps, graph }, context) => {
  if (!graph) return;
  const indices = new Set(graph.nodes.map(node => node.step));
  if (graph.nodes.length !== steps.length || !steps.every((_, index) => indices.has(index))) {
    context.addIssue({ code: "custom", path: ["graph", "nodes"], message: "Each step must have exactly one node" });
    return;
  }
  const nodes = graph.nodes.map(({ step, ...node }) => ({ ...node, title: node.title ?? `Step ${step + 1}`, x: 0, y: 0 }));
  const result = projectGraphSchema.safeParse({ nodes, edges: graph.edges });
  if (!result.success) context.addIssue({ code: "custom", path: ["graph"], message: "Invalid workflow dependencies" });
});
export const workflowDraftSchema = z.union([projectWorkflowDraftSchema, networkWorkflowDraftSchema, legacyWorkflowDraftSchema]);
export type WorkflowDraft = z.infer<typeof workflowDraftSchema>;

export function parseWorkflowDraft(text: string, projectWorkerIds?: ReadonlySet<string>): WorkflowDraft | null {
  const match = /(?:^|\n)```tarobird-workflow[ \t]*\r?\n([\s\S]{1,48000}?)\r?\n```(?:\s|$)/.exec(text);
  if (!match) return null;
  try {
    const draft = workflowDraftSchema.parse(JSON.parse(match[1]!));
    if ("scope" in draft && draft.scope === "project" && draft.graph &&
      draft.steps.some(step => step.botId && !projectWorkerIds?.has(step.botId))) return null;
    return draft;
  }
  catch { return null; }
}
