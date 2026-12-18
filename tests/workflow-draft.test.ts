import { expect, it } from "vitest";
import { parseWorkflowDraft, workflowDraftSchema } from "../src/client-protocol/workflow-draft.js";

const workflow = { name: "Editorial", mode: "chain", coordinator: { botId: "bot_editor" }, members: [
  { bot: { botId: "bot_writer" }, instruction: "Draft an article" },
  { bot: { newBot: { name: "Reviewer", engine: "codex", model: "", effort: "" } } },
] };
it("reads a fenced, typed workflow proposal without side effects", () => {
  expect(parseWorkflowDraft("Workflow:\n```tarobird-workflow\n" + JSON.stringify(workflow) + "\n```")).toEqual(workflow);
  expect(parseWorkflowDraft(JSON.stringify(workflow))).toBeNull();
});

it("rejects host changes, privilege requests and invalid fixed-size modes", () => {
  expect(workflowDraftSchema.safeParse({ ...workflow, host: "somewhere" }).success).toBe(false);
  expect(workflowDraftSchema.safeParse({ ...workflow, mode: "crew" }).success).toBe(false);
  expect(workflowDraftSchema.safeParse({ ...workflow, members: [{ bot: { newBot: { ...workflow.members[1]?.bot.newBot, permission: "bypass" } } }] }).success).toBe(false);
});

const fenced = (draft: unknown) => ["```tarobird-workflow", JSON.stringify(draft), "```"].join("\n");
const project = {
  scope: "project", name: "Launch",
  steps: ["Introduction", "Comparison", "FAQ"].map(instruction => ({ instruction, botId: null })),
};
const roots = [{ id: "intro", step: 0 }, { id: "compare", step: 1 }, { id: "faq", step: 2 }];
const link = (fromNodeId: string, toNodeId: string, relation = "handoff") => ({ id: `${fromNodeId}_${toNodeId}`, fromNodeId, toNodeId, relation });

it("keeps legacy project proposals and distinguishes independent steps from a missing graph", () => {
  expect(parseWorkflowDraft(fenced(project))).toEqual(project);
  const graph = { nodes: roots, edges: [] };
  expect(parseWorkflowDraft(fenced({ ...project, graph }))).toMatchObject({ graph });
  expect(parseWorkflowDraft(fenced({ ...project, scope: "network", graph }))).toBeNull();
});

it("accepts a fan-out and gated join with explicit, non-positional step indices", () => {
  const graph = {
    nodes: [{ id: "join", step: 3, title: "Combine", gate: true }, ...roots],
    edges: [link("intro", "compare"), link("intro", "faq"), link("compare", "join", "merge"), link("faq", "join", "merge")],
  };
  const steps = [...project.steps, { botId: "writer", instruction: "Combine both drafts" }];
  expect(parseWorkflowDraft(fenced({ ...project, steps, graph }), new Set(["writer"]))).toMatchObject({ graph, steps });
});

it("validates named outcomes and review/rework paths with the Host graph rules", () => {
  const outcomes = [{ id: "revise", name: "Revise", when: "Errors" }, { id: "pass", name: "Pass", when: "Correct" }];
  const nodes = [roots[0], { ...roots[1], outcomes }, roots[2]];
  const edges = [link("intro", "compare"), { ...link("compare", "intro", "review_loop"), outcome: "revise", maxRounds: 2 },
    { ...link("compare", "faq"), outcome: "pass" }];
  expect(parseWorkflowDraft(fenced({ ...project, graph: { nodes, edges } }))).toMatchObject({ graph: { nodes, edges } });
  expect(parseWorkflowDraft(fenced({ ...project, graph: { nodes, edges: [edges[0], { ...edges[1], outcome: "other" }] } }))).toBeNull();
});

it.each([
  { nodes: roots.slice(1), edges: [] },
  { nodes: [roots[0], roots[1], { id: "faq", step: 1 }], edges: [] },
  { nodes: [roots[0], roots[1], { id: "faq", step: 3 }], edges: [] },
  { nodes: [roots[0], roots[1], { id: "faq" }], edges: [] },
  { nodes: [roots[0], roots[1], { id: "intro", step: 2 }], edges: [] },
  { nodes: [roots[0], roots[1], { ...roots[2], botId: "outsider" }], edges: [] },
  { nodes: roots, edges: [link("intro", "missing")] },
  { nodes: roots, edges: [link("intro", "faq"), link("faq", "intro")] },
  { nodes: roots, edges: [link("compare", "intro", "review_loop")] },
  { nodes: roots, edges: [link("intro", "compare", "broadcast")] },
])("rejects malformed step bindings and invalid dependencies (%#)", graph => {
  expect(parseWorkflowDraft(fenced({ ...project, graph }))).toBeNull();
});

it("rejects unknown project assignments on graph drafts, including when the directory is unavailable", () => {
  const text = fenced({ ...project, steps: [{ ...project.steps[0], botId: "outsider" }, ...project.steps.slice(1)], graph: { nodes: roots, edges: [] } });
  expect(parseWorkflowDraft(text, new Set(["writer"]))).toBeNull();
  expect(parseWorkflowDraft(text)).toBeNull();
});
