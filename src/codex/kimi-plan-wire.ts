import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { RunPlanItem } from "../client-protocol/run-plan.js";

const CHUNK_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const CURSOR_CHECK_BYTES = 64;

type Review = { turnId: string; taskId: string; ended: boolean; failed: boolean; snapshots: RunPlanItem[][] };
type PlanRead = { state: "pending" | "ended" | "unowned"; snapshots: RunPlanItem[][] };

type WireCursor = {
  dev: number;
  ino: number;
  modifiedAt: number;
  offset: number;
  boundary: Buffer;
  recordParts: Buffer[];
  recordBytes: number;
  skipRecord: boolean;
  latestTurnId?: string;
  ownerReplaced?: boolean;
  activeReview?: Review;
  reviews: Map<string, Review>;
  ownedTurns: Set<string>;
  tasks: Set<string>;
  toolTurns: Map<string, string | undefined>;
};

export function parseKimiWireRecord(line: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function turnId(value: unknown): string | undefined {
  // A prompt uses a numeric ID; a loop event carries the same ID as text.
  return typeof value === "number" || typeof value === "string" ? String(value) : undefined;
}

function planSnapshot(value: unknown): RunPlanItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: RunPlanItem[] = [];
  for (const row of value as unknown[]) {
    if (!row || typeof row !== "object") return undefined;
    const { title, status } = row as { title?: unknown; status?: unknown };
    if (typeof title !== "string" || !title.trim()) return undefined;
    if (status === "done") items.push({ content: title, status: "completed" });
    else if (status === "in_progress" || status === "pending") items.push({ content: title, status });
    else return undefined;
  }
  return items;
}

/** Index one foreground owner's main wire as it grows. Keep only launch
 * evidence and committed snapshots; stream unrelated output in bounded chunks. */
export class KimiContinuationPlanReader {
  private readonly cursors = new Map<string, WireCursor>();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly ownerTurnId: string) {}

  read(wirePaths: readonly string[], reviewTurnId: string, taskId: string, allowOpenReview: boolean): Promise<PlanRead> {
    // A periodic read may race the terminal read for the same review.
    const read = this.tail.then(async (): Promise<PlanRead> => {
      let unowned = false;
      for (const wirePath of wirePaths) {
        if (path.basename(path.dirname(wirePath)) !== "main") continue;
        const cursor = await this.readNewRecords(wirePath);
        const review = cursor?.reviews.get(reviewTurnId);
        if (review?.taskId === taskId && !review.failed) {
          if (review.ended) return { state: "ended", snapshots: review.snapshots.slice() };
          if (cursor?.activeReview === review) {
            return { state: "pending", snapshots: allowOpenReview ? review.snapshots.slice() : [] };
          }
        }
        unowned ||= !!(review || cursor?.ownerReplaced || cursor?.latestTurnId === reviewTurnId);
      }
      return { state: unowned ? "unowned" : "pending", snapshots: [] };
    });
    this.tail = read.catch(() => undefined);
    return read;
  }

  private async readNewRecords(wirePath: string): Promise<WireCursor | undefined> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(wirePath, "r");
      const stats = await handle.stat();
      if (!stats.isFile()) return undefined;
      const { dev, ino, size, mtimeMs } = stats;
      let cursor = this.cursors.get(wirePath);
      if (cursor && (cursor.dev !== dev || cursor.ino !== ino || size < cursor.offset)) cursor = undefined;
      if (cursor?.offset === size) {
        if (cursor.modifiedAt === mtimeMs) return cursor;
        cursor = undefined;
      }
      if (cursor?.boundary.length) {
        const expected = cursor.boundary;
        const boundary = Buffer.alloc(expected.length);
        const { bytesRead } = await handle.read(boundary, 0, boundary.length, cursor.offset - boundary.length);
        if (bytesRead !== expected.length || !boundary.equals(expected)) cursor = undefined;
      }
      // A replacement, truncation, or changed seam invalidates cached ownership.
      if (!cursor) {
        cursor = {
          dev, ino, modifiedAt: mtimeMs, offset: 0, boundary: Buffer.alloc(0), recordParts: [], recordBytes: 0, skipRecord: false,
          reviews: new Map(), ownedTurns: new Set(), tasks: new Set(), toolTurns: new Map(),
        };
        this.cursors.set(wirePath, cursor);
      }
      cursor.modifiedAt = mtimeMs;
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      while (cursor.offset < size) {
        const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, size - cursor.offset), cursor.offset);
        if (bytesRead === 0) break;
        const chunk = buf.subarray(0, bytesRead);
        this.consume(cursor, chunk);
        cursor.offset += bytesRead;
        const tail = chunk.length >= CURSOR_CHECK_BYTES ? chunk : Buffer.concat([cursor.boundary, chunk]);
        cursor.boundary = Buffer.from(tail.subarray(-CURSOR_CHECK_BYTES));
      }
      return cursor;
    } catch {
      this.cursors.delete(wirePath);
      return undefined;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private consume(cursor: WireCursor, chunk: Buffer): void {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      if (cursor.recordBytes + part.length > MAX_RECORD_BYTES) {
        // A huge output record must not consume unbounded memory or hide the
        // following records. Discard through its next newline.
        cursor.skipRecord = true;
        cursor.recordParts = [];
        cursor.recordBytes = 0;
      }
      if (newline === -1) {
        if (!cursor.skipRecord) {
          cursor.recordParts.push(Buffer.from(part));
          cursor.recordBytes += part.length;
        }
        return;
      }
      if (!cursor.skipRecord) {
        const complete = cursor.recordParts.length ? Buffer.concat([...cursor.recordParts, part]) : part;
        this.indexLine(cursor, complete.toString("utf8"));
      }
      cursor.skipRecord = false;
      cursor.recordParts = [];
      cursor.recordBytes = 0;
      start = newline + 1;
    }
  }

  private indexLine(cursor: WireCursor, line: string): void {
    if (!cursor.ownedTurns.size && !line.includes('"turn.prompt"')) return;
    if (!/"(?:turn\.prompt|turn\.ended|task\.started|tool\.call|tools\.update_store)"/.test(line)) return;
    const record = parseKimiWireRecord(line);
    if (record?.agentId !== "main") return;
    switch (record.type) {
      case "turn.prompt": {
        cursor.activeReview = undefined;
        const origin = record.origin as { kind?: unknown; taskId?: unknown } | undefined;
        const id = turnId(record.turnId);
        cursor.latestTurnId = id;
        if (origin?.kind === "user") {
          cursor.ownerReplaced ||= cursor.ownedTurns.has(this.ownerTurnId) && id !== this.ownerTurnId;
          // The native todo store is session-wide. No later review of an old
          // task can inherit its previous user's ownership across this cut.
          cursor.ownedTurns.clear();
          cursor.tasks.clear();
          cursor.toolTurns.clear();
          if (!cursor.ownerReplaced && id === this.ownerTurnId) cursor.ownedTurns.add(id);
        } else if (id && origin?.kind === "task" && typeof origin.taskId === "string" && cursor.tasks.has(origin.taskId)) {
          cursor.ownedTurns.add(id);
          const review = { turnId: id, taskId: origin.taskId, ended: false, failed: false, snapshots: [] };
          cursor.activeReview = review;
          cursor.reviews.set(id, review);
        }
        break;
      }
      case "turn.ended": {
        const review = cursor.activeReview;
        if (review && turnId(record.turnId) === review.turnId) {
          review.ended = true;
          review.failed = typeof record.reason === "string" && record.reason !== "completed";
          cursor.activeReview = undefined;
        }
        break;
      }
      case "context.append_loop_event": {
        if (!cursor.ownedTurns.size) break;
        const event = record.event as { type?: unknown; toolCallId?: unknown; turnId?: unknown } | undefined;
        if (event?.type !== "tool.call" || typeof event.toolCallId !== "string") break;
        const id = turnId(event.turnId);
        if (!id) break;
        if (!cursor.toolTurns.has(event.toolCallId)) cursor.toolTurns.set(event.toolCallId, id);
        // Conflicting call IDs cannot establish a parent.
        else if (cursor.toolTurns.get(event.toolCallId) !== id) cursor.toolTurns.set(event.toolCallId, undefined);
        break;
      }
      case "task.started": {
        const info = record.info as { kind?: unknown; detached?: unknown; taskId?: unknown; parentToolCallId?: unknown } | undefined;
        if (info?.kind !== "process" || info.detached !== true || typeof info.taskId !== "string"
          || typeof info.parentToolCallId !== "string") break;
        // A detached start can reach the wire after its launching turn ends.
        const parentTurn = cursor.toolTurns.get(info.parentToolCallId);
        if (parentTurn && cursor.ownedTurns.has(parentTurn)) cursor.tasks.add(info.taskId);
        break;
      }
      case "tools.update_store": {
        const review = cursor.activeReview;
        if (!review || record.key !== "todo") break;
        const items = planSnapshot(record.value);
        if (items) review.snapshots.push(items);
        break;
      }
    }
  }
}
