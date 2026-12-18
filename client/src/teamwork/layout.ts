import type { TeamworkEdge, TeamworkLayoutPreset, TeamworkNode } from "../../../src/client-protocol/projects.js";
import { layeredNodes, NODE_HEIGHT, NODE_WIDTH } from "../../../src/client-protocol/project-layout.js";

export interface AlignmentGuide {
  axis: "x" | "y";
  value: number;
  from: number;
  to: number;
}

export function snapNodePosition(
  draggedId: string,
  rawX: number,
  rawY: number,
  nodes: readonly TeamworkNode[],
  threshold = 10,
): { x: number; y: number; guides: AlignmentGuide[] } {
  let x = rawX;
  let y = rawY;
  let bestDx = threshold + 1;
  let bestDy = threshold + 1;
  let guideX: AlignmentGuide | undefined;
  let guideY: AlignmentGuide | undefined;

  const dragCenterX = rawX + NODE_WIDTH / 2;
  const dragRight = rawX + NODE_WIDTH;
  const dragCenterY = rawY + NODE_HEIGHT / 2;
  const dragBottom = rawY + NODE_HEIGHT;

  for (const other of nodes) {
    if (other.id === draggedId) continue;
    const otherCenterX = other.x + NODE_WIDTH / 2;
    const otherRight = other.x + NODE_WIDTH;
    const otherCenterY = other.y + NODE_HEIGHT / 2;
    const otherBottom = other.y + NODE_HEIGHT;

    const xCandidates: Array<{ delta: number; snapped: number; line: number }> = [
      { delta: other.x - rawX, snapped: other.x, line: other.x },
      { delta: otherCenterX - dragCenterX, snapped: otherCenterX - NODE_WIDTH / 2, line: otherCenterX },
      { delta: otherRight - dragRight, snapped: otherRight - NODE_WIDTH, line: otherRight },
    ];
    for (const c of xCandidates) {
      const dist = Math.abs(c.delta);
      if (dist < bestDx) {
        bestDx = dist;
        x = c.snapped;
        guideX = {
          axis: "x",
          value: c.line,
          from: Math.min(rawY, other.y) - 24,
          to: Math.max(dragBottom, otherBottom) + 24,
        };
      }
    }

    const yCandidates: Array<{ delta: number; snapped: number; line: number }> = [
      { delta: other.y - rawY, snapped: other.y, line: other.y },
      { delta: otherCenterY - dragCenterY, snapped: otherCenterY - NODE_HEIGHT / 2, line: otherCenterY },
      { delta: otherBottom - dragBottom, snapped: otherBottom - NODE_HEIGHT, line: otherBottom },
    ];
    for (const c of yCandidates) {
      const dist = Math.abs(c.delta);
      if (dist < bestDy) {
        bestDy = dist;
        y = c.snapped;
        guideY = {
          axis: "y",
          value: c.line,
          from: Math.min(rawX, other.x) - 24,
          to: Math.max(dragRight, otherRight) + 24,
        };
      }
    }
  }

  const guides: AlignmentGuide[] = [];
  if (guideX) guides.push(guideX);
  if (guideY) guides.push(guideY);
  return { x: Math.round(x), y: Math.round(y), guides };
}

export function resolveSoftOverlap(
  nodes: readonly TeamworkNode[],
  anchorId?: string,
  padding = 28,
): TeamworkNode[] {
  const result = nodes.map(node => ({ ...node }));
  const minW = NODE_WIDTH + padding;
  const minH = NODE_HEIGHT + padding;

  for (let pass = 0; pass < 12; pass++) {
    let moved = false;
    for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        const a = result[i]!;
        const b = result[j]!;
        const dx = (b.x + NODE_WIDTH / 2) - (a.x + NODE_WIDTH / 2);
        const dy = (b.y + NODE_HEIGHT / 2) - (a.y + NODE_HEIGHT / 2);
        const overlapX = minW - Math.abs(dx);
        const overlapY = minH - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          moved = true;
          const pushHorizontal = overlapX < overlapY;
          const signX = dx === 0 ? (j % 2 === 0 ? 1 : -1) : Math.sign(dx);
          const signY = dy === 0 ? (j % 2 === 0 ? 1 : -1) : Math.sign(dy);
          const aFixed = a.id === anchorId;
          const bFixed = b.id === anchorId;
          const shareA = aFixed ? 0 : bFixed ? 1 : 0.5;
          const shareB = bFixed ? 0 : aFixed ? 1 : 0.5;
          if (pushHorizontal) {
            a.x -= signX * overlapX * shareA;
            b.x += signX * overlapX * shareB;
          } else {
            a.y -= signY * overlapY * shareA;
            b.y += signY * overlapY * shareB;
          }
        }
      }
    }
    if (!moved) break;
  }

  return result.map(node => ({ ...node, x: Math.round(node.x), y: Math.round(node.y) }));
}

export function computeLayoutPreset(
  preset: TeamworkLayoutPreset,
  nodes: readonly TeamworkNode[],
  edges: readonly TeamworkEdge[],
): TeamworkNode[] {
  if (nodes.length === 0) return [];
  if (preset === "free") return nodes.map(n => ({ ...n }));

  if (preset === "tidy") {

    const snapped = nodes.map(node => ({
      ...node,
      x: Math.round(node.x / 24) * 24,
      y: Math.round(node.y / 24) * 24,
    }));
    return resolveSoftOverlap(snapped, undefined, 36);
  }

  if (preset === "ring") {
    const centerX = 480;
    const centerY = 310;
    if (nodes.length === 1) {
      return [{ ...nodes[0]!, x: Math.round(centerX - NODE_WIDTH / 2), y: Math.round(centerY - NODE_HEIGHT / 2) }];
    }

    const degree = new Map<string, number>();
    for (const n of nodes) degree.set(n.id, 0);
    for (const e of edges) {
      degree.set(e.fromNodeId, (degree.get(e.fromNodeId) ?? 0) + 1);
      degree.set(e.toNodeId, (degree.get(e.toNodeId) ?? 0) + 1);
    }
    const sortedByDeg = [...nodes].sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0));
    const topDeg = degree.get(sortedByDeg[0]!.id) ?? 0;
    const secondDeg = degree.get(sortedByDeg[1]?.id ?? "") ?? 0;
    const hasHub = nodes.length >= 4 && topDeg >= 3 && topDeg > secondDeg;

    const ringNodes = hasHub ? sortedByDeg.slice(1) : [...nodes];
    const radiusX = Math.max(280, ringNodes.length * 74);
    const radiusY = Math.max(220, ringNodes.length * 58);
    const positioned = new Map<string, { x: number; y: number }>();

    if (hasHub) {
      positioned.set(sortedByDeg[0]!.id, {
        x: Math.round(centerX - NODE_WIDTH / 2),
        y: Math.round(centerY - NODE_HEIGHT / 2),
      });
    }
    ringNodes.forEach((node, index) => {
      const theta = -Math.PI / 2 + (index / ringNodes.length) * Math.PI * 2;
      positioned.set(node.id, {
        x: Math.round(centerX + Math.cos(theta) * radiusX - NODE_WIDTH / 2),
        y: Math.round(centerY + Math.sin(theta) * radiusY - NODE_HEIGHT / 2),
      });
    });

    return nodes.map(node => ({ ...node, ...positioned.get(node.id)! }));
  }

  return layeredNodes(nodes, edges, preset);
}

export function findOpenPositionForNewNode(nodes: readonly TeamworkNode[]): { x: number; y: number } {
  if (nodes.length === 0) return { x: 160, y: 200 };
  const last = nodes[nodes.length - 1]!;

  const offsetIndex = nodes.length % 4;
  const candidate = {
    x: last.x + (offsetIndex === 0 ? -NODE_WIDTH * 1.1 : NODE_WIDTH + 84),
    y: last.y + (offsetIndex % 2 === 0 ? 48 : -28),
  };
  return { x: Math.max(48, Math.round(candidate.x)), y: Math.max(48, Math.round(candidate.y)) };
}
