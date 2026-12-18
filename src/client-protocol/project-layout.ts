import type { ProjectGraph, TeamworkEdge, TeamworkNode } from "./projects.js";

export const NODE_WIDTH = 256;
export const NODE_HEIGHT = 152;

export function layeredNodes(
  nodes: readonly TeamworkNode[], edges: readonly TeamworkEdge[], direction: "horizontal" | "vertical",
): TeamworkNode[] {
  if (!nodes.length) return [];
  const byId = new Map(nodes.map(node => [node.id, node]));
  const incoming = new Map(nodes.map(node => [node.id, [] as TeamworkEdge[]]));
  const children = new Map(nodes.map(node => [node.id, [] as string[]]));
  for (const edge of edges) {
    if (edge.relation === "review_loop" || !children.has(edge.fromNodeId) || !incoming.has(edge.toNodeId)) continue;
    incoming.get(edge.toNodeId)!.push(edge);
    children.get(edge.fromNodeId)!.push(edge.toNodeId);
  }
  const remaining = new Map(nodes.map(node => [node.id, incoming.get(node.id)!.length]));
  const depth = new Map<string, number>();
  const queue = nodes.filter(node => !remaining.get(node.id)).map(node => node.id);
  for (const id of queue) {
    for (const child of children.get(id)!) {
      depth.set(child, Math.max(depth.get(child) ?? 0, (depth.get(id) ?? 0) + 1));
      const count = remaining.get(child)! - 1;
      remaining.set(child, count);
      if (!count) queue.push(child);
    }
  }
  const rawLayers: TeamworkNode[][] = [];
  for (const node of nodes) (rawLayers[depth.get(node.id) ?? 0] ??= []).push(node);
  const layers = rawLayers.filter(Boolean);
  const rank = new Map<string, number>();
  const positions = new Map<string, { x: number; y: number }>();
  const portBias = (edge: TeamworkEdge) => {
    const outcomes = byId.get(edge.fromNodeId)?.outcomes;
    if (outcomes && edge.outcome) {
      const at = outcomes.findIndex(item => item.id === edge.outcome);
      if (at >= 0) return (at - (outcomes.length - 1) / 2) * 0.05;
    }
    return edge.branch === "IF" ? -0.05 : edge.branch === "ELSE" ? 0.05 : 0;
  };
  const barycenter = (node: TeamworkNode) => {
    const inputs = incoming.get(node.id)!;
    return inputs.reduce((sum, edge) => sum + (rank.get(edge.fromNodeId) ?? 0) + portBias(edge), 0) / Math.max(1, inputs.length);
  };
  layers.forEach((layer, index) => {
    layer.sort((left, right) => barycenter(left) - barycenter(right));
    layer.forEach((node, row) => {
      const offset = row - (layer.length - 1) / 2;
      rank.set(node.id, offset);
      positions.set(node.id, direction === "horizontal"
        ? { x: Math.round(96 + index * (NODE_WIDTH + 168)), y: Math.round(300 - NODE_HEIGHT / 2 + offset * (NODE_HEIGHT + 72)) }
        : { x: Math.round(480 - NODE_WIDTH / 2 + offset * (NODE_WIDTH + 68)), y: Math.round(84 + index * (NODE_HEIGHT + 92)) });
    });
  });
  return nodes.map(node => ({ ...node, ...positions.get(node.id)! }));
}

export function horizontalGraph(graph: ProjectGraph): ProjectGraph {
  return { ...graph, layoutPreset: "horizontal", nodes: layeredNodes(graph.nodes, graph.edges, "horizontal") };
}

export function repairGraphLayout(graph: ProjectGraph, revision = false): ProjectGraph {
  const { nodes, edges } = graph;
  const overlaps = nodes.some((node, index) => !Number.isFinite(node.x) || !Number.isFinite(node.y) ||
    nodes.slice(0, index).some(other => Math.abs(node.x - other.x) < NODE_WIDTH && Math.abs(node.y - other.y) < NODE_HEIGHT));
  const stacked = nodes.length > 1 && nodes.every(node => node.x === nodes[0]!.x);
  if (!overlaps && !stacked) return graph;
  const forward = edges.filter(edge => edge.relation !== "review_loop");
  const branched = new Set(forward.map(edge => edge.fromNodeId)).size < forward.length
    || new Set(forward.map(edge => edge.toNodeId)).size < forward.length;
  const arranged = horizontalGraph(graph);
  const parallel = forward.length > 0 && (branched || new Set(arranged.nodes.map(node => node.x)).size < nodes.length);
  return overlaps || (stacked && (parallel || (revision && graph.layoutPreset !== "vertical"))) ? arranged : graph;
}
