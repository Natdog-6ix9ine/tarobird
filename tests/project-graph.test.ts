import { expect, it } from "vitest";
import { graphIssue, projectGraphSchema, type GraphIssue, type TeamworkEdge, type TeamworkNode } from "../src/client-protocol/projects.js";
import { connectionOutcome } from "../src/client-protocol/teamwork-relations.js";

const node = (id: string): TeamworkNode => ({ id, title: id, x: 0, y: 0 });
const link = (fromNodeId: string, toNodeId: string, extra: Partial<TeamworkEdge> = {}): TeamworkEdge => ({
  id: fromNodeId + "-" + toNodeId, fromNodeId, toNodeId, relation: "handoff", curveStyle: "auto", maxRounds: 5, ...extra,
});
const writer = node("Writer"), reviewer = node("Reviewer"), summary = node("Summary"), other = node("Other");
const nodes = [writer, reviewer, summary, other];
const draft = link("Writer", "Reviewer"), revise = link("Reviewer", "Writer", { relation: "review_loop" });
const merge = link("Writer", "Summary"), verdict = link("Reviewer", "Summary");
const outcomes = ["redo", "ok"].map(id => ({ id, name: id, when: id }));
const named = { ...reviewer, outcomes };
const namedLoop = { ...revise, outcome: "redo" }, namedForward = { ...verdict, outcome: "ok" };
const pair = [{ ...draft, branch: "IF" as const }, { ...merge, branch: "ELSE" as const }];

const invalid: Record<GraphIssue["code"], { edges: TeamworkEdge[]; nodes?: TeamworkNode[]; nodeId?: string }> = {
  duplicate_node: { nodes: [...nodes, writer], edges: [] },
  duplicate_edge_id: { edges: [draft, { ...merge, id: draft.id }] },
  duplicate_link: { edges: [draft, { ...draft, id: "again", relation: "merge" }] },
  duplicate_outcome_id: { nodes: [{ ...writer, outcomes: [outcomes[0]!, { ...outcomes[1]!, id: "redo" }] }], edges: [] },
  duplicate_outcome_name: { nodes: [{ ...writer, outcomes: [outcomes[0]!, { ...outcomes[1]!, name: " redo " }] }], edges: [] },
  mixed_branches: { nodes: [{ ...writer, outcomes }, reviewer, summary], edges: pair },
  unknown_outcome: { nodes: [{ ...writer, outcomes }, reviewer], edges: [draft] },
  unexpected_outcome: { edges: [{ ...draft, outcome: "ok" }] },
  shared_review_outcome: { nodes: [writer, named, summary], edges: [draft, namedLoop, { ...verdict, outcome: "redo" }], nodeId: "Reviewer" },
  multiple_reviews: { edges: [draft, link("Other", "Reviewer"), revise, link("Reviewer", "Other", { relation: "review_loop" })], nodeId: "Reviewer" },
  branch_pair: { edges: [...pair, link("Writer", "Other")] },
  self_link: { edges: [link("Writer", "Writer")] },
  missing_node: { edges: [link("Writer", "missing")] },
  review_path: { edges: [revise], nodeId: "Reviewer" },
  cycle: { edges: [draft, link("Reviewer", "Writer")] },
  review_deadlock: { edges: [draft, revise, merge, link("Summary", "Writer", { relation: "review_loop" })], nodeId: "Reviewer" },
};

it.each(Object.entries(invalid))("diagnoses %s and rejects it at the protocol boundary", (code, example) => {
  const graph = { nodes: example.nodes ?? nodes, edges: example.edges };
  const issue = graphIssue(graph);
  expect(issue).toMatchObject({ code, nodeId: example.nodeId ?? "Writer" });
  const parsed = projectGraphSchema.safeParse(graph);
  expect(parsed.success).toBe(false);
  expect(parsed.error?.issues[0]).toMatchObject({ code: "custom", params: { graphIssue: issue } });
});

it("accepts Writer ⇄ Reviewer with both outputs merged into Summary, with legacy and default edge limits", () => {
  const graph = projectGraphSchema.parse({ nodes: [writer, reviewer, summary], edges: [draft, { ...revise, maxRounds: 1 }, { ...merge, maxRounds: undefined }, verdict] });
  expect(graphIssue(graph)).toBeUndefined();
  expect(graph.edges.map(edge => edge.maxRounds)).toEqual([5, 1, 5, 5]);
  expect(projectGraphSchema.safeParse({ ...graph, edges: [draft, { ...revise, maxRounds: 6 }] }).success).toBe(false);
});

it("prefers an unused exit, then a forward exit not connected to that target, without overriding an explicit port", () => {
  const used = [draft, namedLoop, namedForward];
  expect(connectionOutcome(named, used, "Other", false)).toBe("ok");
  expect(connectionOutcome(named, used, "Other", false, "redo")).toBe("redo");
  expect(connectionOutcome(named, used, "Other", true)).toBeUndefined();
  expect(connectionOutcome(named, used, "Summary", false)).toBeUndefined();
  const third = { ...named, outcomes: [...outcomes, { id: "hold", name: "hold", when: "hold" }] };
  expect(connectionOutcome(third, used, "Other", false)).toBe("hold");
  expect(connectionOutcome(third, [...used, link("Reviewer", "Other", { outcome: "hold" })], "Summary", false)).toBe("hold");
  expect(connectionOutcome(named, [namedLoop, { ...namedForward, relation: "review_loop" }], "Other", false)).toBeUndefined();
});
