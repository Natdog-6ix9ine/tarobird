import { expect, it } from "vitest";
import type { Message } from "../../src/client-protocol/index.js";
import { filterSupersededSteerMessages, isSilentSteerQueueRefusal, waitingNextTurnMessageIds } from "../src/PromptQueue.js";
import { promptQueueMove } from "../src/prompt-queue-order.js";
const item = (id: string, canMove = true, reorderBarrier?: boolean) => ({ message: { id }, canMove, reorderBarrier });
it("moves an owned prompt around a Bus goal without granting edits to the goal", () => {
  const items = [item("a", true, false), item("bus", false, false), item("b", true, false)];
  expect(promptQueueMove(items, "a", "b", true)).toEqual({ beforeId: null, after: true });
  expect(promptQueueMove(items, "b", "a", false)).toEqual({ beforeId: "a", after: false });
  expect(promptQueueMove(items, "b", "bus", false)).toEqual({ beforeId: "bus", after: false });
  expect(promptQueueMove(items, "bus", "a", false)).toBeUndefined();
});
it("keeps command and old-Host barriers while allowing a drop on the same side", () => {
  for (const barrier of [true, undefined]) {
    const items = [item("a"), item("command", false, barrier), item("b"), item("c")];
    expect(promptQueueMove(items, "a", "c", true)).toBeUndefined();
    expect(promptQueueMove(items, "c", "a", false)).toBeUndefined();
    expect(promptQueueMove(items, "c", "command", true)).toEqual({ beforeId: "b", after: true });
    expect(promptQueueMove(items, "c", "command", false)).toBeUndefined();
  }
});

it("silently absorbs idle/stale/not_ready/queued steer refusals without treating unrelated errors as silent", () => {
  for (const code of ["queue_steer_idle", "queue_steer_stale", "queue_steer_not_ready", "queue_steer_queued", "queue_already_dispatched"]) {
    expect(isSilentSteerQueueRefusal(code)).toBe(true);
  }
  for (const code of ["queue_steer_binding_changed", "queue_changed", "bot_offline"]) {
    expect(isSilentSteerQueueRefusal(code)).toBe(false);
  }
});

it("hides rejected steer records only when superseded by a normal user send", () => {
  const rejected = (id: string, text: string, reason = "idle"): Message => ({
    id, conversationId: "c1", authorId: "owner", authorType: "user", status: "complete", version: 1, createdAt: 1000,
    blocks: [{ type: "text", text }, { type: "steering", botId: "bot", targetId: "t1", outcome: "rejected", reason: reason as any }],
  });
  const normal = (id: string, text: string, createdAt = 1050): Message => ({
    id, conversationId: "c1", authorId: "owner", authorType: "user", status: "complete", version: 1, createdAt,
    blocks: [{ type: "text", text }],
  });
  // Explicit steer failure without fallback send remains visible.
  expect(filterSupersededSteerMessages([rejected("s1", "只引导")])).toHaveLength(1);
  // Fallback send with matching text hides the rejected steer record across reloads.
  expect(filterSupersededSteerMessages([rejected("s1", "正常发送"), normal("m1", "正常发送")]).map(m => m.id)).toEqual(["m1"]);
  // Local superseded ID hides immediately while message.send is still in flight.
  expect(filterSupersededSteerMessages([rejected("s1", "发送中")], new Set(["s1"]))).toEqual([]);
});

it("marks only un-steered user messages waiting behind an active foreground reply", () => {
  const u1: Message = { id: "u1", conversationId: "c1", authorId: "owner", authorType: "user", status: "complete", version: 1, createdAt: 10, blocks: [{ type: "text", text: "first" }] };
  const b1: Message = { id: "b1", conversationId: "c1", authorId: "bot", authorType: "bot", replyTo: "u1", status: "streaming", version: 1, createdAt: 20, blocks: [{ type: "text", text: "working" }] };
  const steered: Message = { id: "u2", conversationId: "c1", authorId: "owner", authorType: "user", status: "complete", version: 1, createdAt: 30, blocks: [{ type: "text", text: "interject" }, { type: "steering", botId: "bot", targetId: "t1", outcome: "accepted" }] };
  const queued: Message = { id: "u3", conversationId: "c1", authorId: "owner", authorType: "user", status: "complete", version: 1, createdAt: 40, blocks: [{ type: "text", text: "next turn" }] };
  expect([...waitingNextTurnMessageIds([u1, b1, steered, queued], "c1", true)]).toEqual(["u3"]);
  expect([...waitingNextTurnMessageIds([u1, b1, steered, queued], "c1", false)]).toEqual([]);
  expect([...waitingNextTurnMessageIds([u1, b1, steered, queued], "c1", true, { supported: true, loaded: true, waitingIds: [], dispatchedIds: ["u3"] })]).toEqual([]);
});
