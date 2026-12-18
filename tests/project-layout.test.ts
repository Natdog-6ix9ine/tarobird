import { expect, it } from "vitest";
import { computeLayoutPreset } from "../client/src/teamwork/layout.js";
import { horizontalGraph, layeredNodes, NODE_HEIGHT, NODE_WIDTH, repairGraphLayout } from "../src/client-protocol/project-layout.js";
import { projectFlowCommandSchema, projectGraphSchema } from "../src/client-protocol/projects.js";
import { sequentialProjectGraph } from "../src/hub/project-graph.js";

function graphFor(columns: string[][], loop = false) {
  const edges = columns.flatMap((column, index) => column.flatMap(fromNodeId =>
    (columns[index + 1] ?? []).map(toNodeId => ({ id: fromNodeId + toNodeId, fromNodeId, toNodeId }))));
  return projectGraphSchema.parse({
    nodes: columns.flat().reverse().map((id, index) => ({ id, title: id, x: 0, y: index * 160 })),
    edges: loop ? [...edges, { id: "back", fromNodeId: "review", toNodeId: "design", relation: "review_loop" }] : edges,
  });
}

it.each([
  { name: "chain", columns: [["a"], ["b"], ["c"]] },
  { name: "fan-out and join", columns: [["a"], ["b", "c", "d"], ["e"]] },
  { name: "review diamond", columns: [["design"], ["a", "b"], ["review"]], loop: true },
  { name: "seven-node template", columns: [["need"], ["research"], ["design"], ["frontend", "backend"], ["review"], ["test"]], loop: true },
])("lays out $name without changing step order or persisted positions", ({ columns, loop }) => {
  const saved = graphFor(columns, loop);
  const graph = horizontalGraph(saved);
  expect(graph.layoutPreset).toBe("horizontal");
  expect(saved.nodes.every(node => node.x === 0)).toBe(true);
  expect(graph.nodes.map(node => node.id)).toEqual(saved.nodes.map(node => node.id));
  const position = (id: string) => graph.nodes.find(node => node.id === id)!;
  for (const edge of graph.edges) if (edge.relation !== "review_loop") {
    expect(position(edge.toNodeId).x - position(edge.fromNodeId).x).toBeGreaterThanOrEqual(NODE_WIDTH);
  }
  for (const column of columns) {
    const nodes = column.map(position).sort((left, right) => left.y - right.y);
    expect(new Set(nodes.map(node => node.x)).size).toBe(1);
    expect(nodes[0]!.y + nodes.at(-1)!.y).toBe(600 - NODE_HEIGHT);
    nodes.slice(1).forEach((node, index) => expect(node.y - nodes[index]!.y).toBeGreaterThanOrEqual(NODE_HEIGHT));
  }
  expect(repairGraphLayout(graph)).toBe(graph);
  if (columns[1]!.length > 1) expect(repairGraphLayout(saved)).toEqual(graph);
});

it("fills missing positions on a revision and ranks siblings by their incoming edges", () => {
  const start = projectFlowCommandSchema.parse({ action: "start", name: "layout", text: "layout", requestId: "request",
    from: { runId: "prior", revision: 1, mode: "edit", reuse: [] },
    steps: ["a", "b", "c", "d"].map(instruction => ({ instruction })),
    graph: { nodes: ["a", "b", "c", "d"].map(id => ({ id, title: id })), edges: [
      { id: "first", fromNodeId: "a", toNodeId: "d" }, { id: "second", fromNodeId: "b", toNodeId: "c" },
    ] },
  });
  if (start.action !== "start" || !start.graph) throw new Error("missing graph");
  const [first, second, third, fourth] = start.graph.nodes;
  expect(start.graph.layoutPreset).toBe("horizontal");
  expect(first!.y).toBe(fourth!.y);
  expect(second!.y).toBe(third!.y);
  expect(first!.x).toBeLessThan(fourth!.x);
});

it("repairs collisions and stacked parallel tracks, while preserving intentional vertical chains", () => {
  const graph = graphFor([["a"], ["b"]]);
  expect(repairGraphLayout(graph)).toBe(graph);
  const verticalChain = { ...graph, layoutPreset: "vertical" as const, nodes: layeredNodes(graph.nodes, graph.edges, "vertical") };
  expect(repairGraphLayout(verticalChain, true)).toBe(verticalChain);
  expect(repairGraphLayout(graph, true)).toEqual(horizontalGraph(graph));
  const parallelTracks = projectGraphSchema.parse({
    nodes: ["a", "b", "c", "d"].map((id, index) => ({ id, title: id, x: 0, y: index * 160 })),
    edges: [{ id: "e1", fromNodeId: "a", toNodeId: "c" }, { id: "e2", fromNodeId: "b", toNodeId: "d" }],
  });
  expect(repairGraphLayout(parallelTracks)).toEqual(horizontalGraph(parallelTracks));
  graph.nodes[1]!.y = 10;
  expect(repairGraphLayout(graph)).toEqual(horizontalGraph(graph));
});

it("aligns IF/ELSE and outcome targets with exit port order and matches client horizontal preset", () => {
  const branched = projectGraphSchema.parse({
    nodes: ["check", "elseNode", "ifNode"].map((id, index) => ({ id, title: id, x: 0, y: index * 160 })),
    edges: [
      { id: "if", fromNodeId: "check", toNodeId: "ifNode", branch: "IF" },
      { id: "else", fromNodeId: "check", toNodeId: "elseNode", branch: "ELSE" },
    ],
  });
  const arranged = horizontalGraph(branched);
  const ifPos = arranged.nodes.find(node => node.id === "ifNode")!;
  const elsePos = arranged.nodes.find(node => node.id === "elseNode")!;
  expect(ifPos.x).toBe(elsePos.x);
  expect(ifPos.y).toBeLessThan(elsePos.y);
  expect(computeLayoutPreset("horizontal", branched.nodes, branched.edges)).toEqual(arranged.nodes);

  const seq = sequentialProjectGraph([{ instruction: "First" }, { instruction: "Second" }, { instruction: "Third" }]);
  expect(seq.layoutPreset).toBe("horizontal");
  expect(seq.nodes[1]!.x - seq.nodes[0]!.x).toBeGreaterThanOrEqual(NODE_WIDTH);
  expect(new Set(seq.nodes.map(node => node.y)).size).toBe(1);
});
