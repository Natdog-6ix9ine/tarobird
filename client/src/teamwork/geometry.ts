import type { TeamworkNode } from "../../../src/client-protocol/projects.js";

import { NODE_WIDTH, NODE_HEIGHT } from "../../../src/client-protocol/project-layout.js";
export { NODE_WIDTH, NODE_HEIGHT };

export const NODE_CARD_HEIGHT = 112;

export interface Point {
  x: number;
  y: number;
}

export interface NodeBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export function nodeBox(node: Pick<TeamworkNode, "id" | "x" | "y">, size?: { w: number; h: number }): NodeBox {
  return { id: node.id, x: node.x, y: node.y, w: size?.w ?? NODE_WIDTH, h: size?.h ?? NODE_CARD_HEIGHT };
}
