import type { Point, NodeBox } from "./geometry.js";

export type LineMode = "curve" | "fold";
export type LineRoute = { d: string; labelX: number; labelY: number; points: Point[] };
type RouteOptions = {
  start: Point; end: Point; mode: LineMode; boxes: NodeBox[];
  from?: string; to?: string; returnLane?: number;
};

function rounded(points: Point[], radius: number) {
  const path = [`M ${points[0]!.x} ${points[0]!.y}`];
  for (let index = 1; index < points.length - 1; index++) {
    const corner = points[index]!, before = points[index - 1]!, after = points[index + 1]!;
    const inLength = Math.hypot(before.x - corner.x, before.y - corner.y);
    const outLength = Math.hypot(after.x - corner.x, after.y - corner.y);
    if (!inLength || !outLength) continue;
    const offset = Math.min(inLength / 2, outLength / 2, radius);
    const towards = (point: Point, distance: number) =>
      `${corner.x + (point.x - corner.x) * offset / distance} ${corner.y + (point.y - corner.y) * offset / distance}`;
    path.push(`L ${towards(before, inLength)} Q ${corner.x} ${corner.y} ${towards(after, outLength)}`);
  }
  const last = points.at(-1)!;
  return [...path, `L ${last.x} ${last.y}`].join(" ");
}

function crosses(box: NodeBox, start: Point, end: Point, mode: LineMode) {
  const left = box.x - 12, right = box.x + box.w + 12, top = box.y - 12, bottom = box.y + box.h + 12;
  if (left >= end.x || right <= start.x || top >= Math.max(start.y,end.y) || bottom <= Math.min(start.y,end.y)) return false;
  const mid = (start.x + end.x) / 2;
  if (mode === "fold") return (mid >= left && mid <= right) ||
    (left < mid && start.y >= top && start.y <= bottom) || (right > mid && end.y >= top && end.y <= bottom);
  for (let step = 1; step < 32; step++) {
    const fraction = step / 32, inverse = 1 - fraction;
    const horizontal = start.x * inverse ** 3 + 3 * inverse * fraction * mid + end.x * fraction ** 3;
    const vertical = start.y + (end.y - start.y) * fraction ** 2 * (3 - 2 * fraction);
    if (horizontal >= left && horizontal <= right && vertical >= top && vertical <= bottom) return true;
  }
  return false;
}

export function workflowLine({ start, end, mode, boxes, from, to, returnLane }: RouteOptions): LineRoute {
  const labelX = (start.x + end.x) / 2, middleY = (start.y + end.y) / 2;
  const gap = end.x - start.x;
  const forward = gap >= 24 || (gap > 0 && Math.abs(start.y-end.y) < 10);
  const obstacles = boxes.filter(box => box.id !== from && box.id !== to);
  const blocked = forward && obstacles.some(box => crosses(box, start, end, mode));
  if (returnLane === undefined && !blocked && (forward || (!to || !from))) {
    const bend = gap > 0 ? gap / 2 : Math.max(28, 7 * Math.sqrt(-gap));
    const points = [start, {x:start.x+bend, y:start.y}, {x:end.x-bend, y:end.y}, end];
    const curve = `M ${start.x} ${start.y} C ${start.x+bend} ${start.y} ${end.x-bend} ${end.y} ${end.x} ${end.y}`;
    return { d: mode === "curve" || gap < 0 ? curve : rounded(points, 16), labelX, labelY:middleY, points };
  }
  const source = boxes.find(box => box.id === from), target = boxes.find(box => box.id === to);
  const span = boxes.filter(box => box.x < Math.max(start.x,end.x)+48 && box.x+box.w > Math.min(start.x,end.x)-48);
  const top = Math.min(start.y, end.y, ...span.map(box => box.y)) - 48;
  const bottom = Math.max(start.y, end.y, ...span.map(box => box.y + box.h)) + 48;
  let labelY = returnLane !== undefined ? bottom + returnLane * 38 : middleY - top < bottom - middleY ? top : bottom;
  if (source && target && !blocked) {
    const upper = source.y < target.y ? source : target, lower = upper === source ? target : source;
    const channel = (upper.y + upper.h + lower.y) / 2 + (returnLane === undefined ? 0 : 36 + returnLane * 30);
    if (channel >= upper.y + upper.h + 22 && channel <= lower.y - 22 &&
      !obstacles.some(box => span.includes(box) && box.y-20 < channel && box.y+box.h+20 > channel)) labelY = channel;
  }
  const margin = (anchor: Point, sign: number) => {
    const limit = obstacles.filter(box => box.y < Math.max(anchor.y,labelY)+12 && box.y+box.h > Math.min(anchor.y,labelY)-12)
      .map(box => sign > 0 ? box.x-anchor.x : anchor.x-box.x-box.w).filter(distance => distance > 0);
    const laneOffset = returnLane === undefined ? 0 : 16;
    return Math.max(10, Math.min((mode === "curve" ? 58 : 34) + laneOffset, ...limit.map(distance=>distance/2)));
  };
  const exit = start.x + margin(start, 1), entry = end.x - margin(end, -1);
  const points = [start, {x:exit,y:start.y}, {x:exit,y:labelY}, {x:entry,y:labelY}, {x:entry,y:end.y}, end];
  return { d:rounded(points, mode === "curve" ? 52 : 14), labelX:(exit+entry)/2, labelY, points };
}
