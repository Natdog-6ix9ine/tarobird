import type { TeamworkEdge, TeamworkEdgeRelation, TeamworkNode } from "./projects.js";

export function connectionOutcome(node: TeamworkNode, edges: TeamworkEdge[], target: string, reverse: boolean, outlet?: string) {
  if (!node.outcomes) return;
  if (outlet) return node.outcomes.find(item => item.id === outlet)?.id;
  const exits = edges.filter(edge => edge.fromNodeId === node.id);
  const unused = node.outcomes.find(item => !exits.some(edge => edge.outcome === item.id));
  if (unused || reverse) return unused?.id;
  return node.outcomes.find(item => !exits.some(edge => edge.outcome === item.id &&
    (edge.relation === "review_loop" || edge.toNodeId === target)))?.id;
}

type RelationEdge = Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId" | "relation">;

export function topologyRelation(edge: RelationEdge, edges: readonly RelationEdge[]): TeamworkEdgeRelation {
  if (edge.relation === "review_loop") return "review_loop";
  let incoming = 0;
  let outgoing = 0;
  for (const other of edges) {
    if (other.relation === "review_loop" && other.id !== edge.id) continue;
    if (other.toNodeId === edge.toNodeId) incoming++;
    if (other.fromNodeId === edge.fromNodeId) outgoing++;
  }
  if (incoming > 1) return "merge";
  if (outgoing > 1) return "broadcast";
  return "handoff";
}
