import { projectDependencies, type ProjectFlow, type ProjectFlowCommand, type ProjectGraph, type TeamworkEdge } from "./projects.js";

export type RevisionSource = NonNullable<Extract<ProjectFlowCommand, { action: "start" }>["from"]>;

export function nodeRevisionReport(flow: ProjectFlow) {
  if (!flow.parentId || flow.state !== "completed" || !flow.graph || !flow.progress) return;
  const redone: string[] = [], reused: string[] = [];
  for (const [index, node] of flow.graph.nodes.entries()) {
    const progress = flow.progress[index];
    if (progress?.state !== "completed") continue;
    const title = node.title.replace(/[\r\n\u2028\u2029]+/g, " ");
    (progress.reused ? reused : redone).push(`「${title}」`);
  }
  return [redone.length ? `仅重做${redone.join("、")}` : "未重做任何节点", reused.length ? `复用${reused.join("、")}` : ""].filter(Boolean).join("；");
}

function executionKey(graph: ProjectGraph, index: number, instruction?: string) {
  const node = graph.nodes[index]!;
  const incoming = (edge: TeamworkEdge) => edge.relation !== "review_loop" && edge.toNodeId === node.id;
  const controls = (edge: TeamworkEdge) => edge.fromNodeId === node.id && (edge.relation === "review_loop" || edge.branch);
  const inputs = graph.edges.filter(incoming).map(edge => [edge.fromNodeId, edge.branch, edge.outcome, edge.note?.trim(), edge.payload ?? "full"]);
  const decisions = graph.edges.filter(controls).map(edge => [edge.toNodeId, edge.branch, edge.outcome, edge.note]);
  return JSON.stringify([node.botId, instruction?.trim(), node.acceptance?.trim(), !!node.gate, node.context ?? "auto",
    node.outcomes?.map(outcome => [outcome.id, outcome.name.trim(), outcome.when.trim()]), inputs, decisions]);
}

export function revisionPlan(previous: ProjectFlow, graph: ProjectGraph, steps: string[], goal: string,
  mode: RevisionSource["mode"], nodeId?: string) {
  const dirty = new Set(previous.changedNodes);
  const prior = previous.graph;
  const reset = mode === "restart" || goal.trim() !== previous.goal || !prior;
  for (const [index, node] of graph.nodes.entries()) {
    const before = prior?.nodes.findIndex(item => item.id === node.id) ?? -1;
    const record = previous.progress?.[before];
    if (reset || before < 0 || !record || !["completed", "skipped"].includes(record.state)
      || mode === "node" && node.id === nodeId
      || executionKey(prior!, before, previous.steps?.[before]) !== executionKey(graph, index, steps[index])) dirty.add(node.id);
  }
  const dependencies = projectDependencies(graph.edges);
  for (const id of dirty) for (const [target, parents] of dependencies) {
    if (parents.has(id)) dirty.add(target);
  }
  return { reuse: graph.nodes.filter(node => !dirty.has(node.id)).map(node => node.id),
    execute: graph.nodes.filter(node => dirty.has(node.id)).map(node => node.id) };
}
