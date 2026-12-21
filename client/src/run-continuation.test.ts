import { describe, expect, it } from "vitest";
import type { Block, Message } from "../../src/client-protocol/index.js";
import type { RunSummary } from "../../src/client-protocol/run.js";
import {
  clientAnyRun,
  clientNativeRun,
  continuedInMessageId,
  isMessageContinued,
  orderInterjectionMessages,
} from "./run-continuation.js";
import { turnStopImpact } from "./turn-stop.js";

function runSummary(phase: RunSummary["phase"] = "working", overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    version: 1,
    id: "run_1",
    revision: 1,
    phase,
    startedAt: 1000,
    updatedAt: 1500,
    count: 2,
    completed: 1,
    failed: 0,
    truncated: false,
    ...overrides,
  };
}

function userMsg(id: string, createdAt: number, steeringBotId?: string): Message {
  const blocks: Block[] = [{ type: "text", text: `user:${id}` }];
  if (steeringBotId) {
    blocks.push({ type: "steering", botId: steeringBotId, targetId: "run_1", outcome: "accepted" });
  }
  return {
    id,
    conversationId: "chat_1",
    authorId: "owner",
    authorType: "user",
    blocks,
    status: "complete",
    version: 1,
    createdAt,
  };
}

function botRunMsg(
  id: string,
  replyTo: string | undefined,
  createdAt: number,
  options: {
    phase?: RunSummary["phase"];
    continuedInMessageId?: string;
    status?: Message["status"];
    authorId?: string;
  } = {},
): Message {
  const native = {
    ...runSummary(options.phase ?? "working"),
    ...(options.continuedInMessageId !== undefined ? { continuedInMessageId: options.continuedInMessageId } : {}),
  };
  return {
    id,
    conversationId: "chat_1",
    authorId: options.authorId ?? "alpha",
    authorType: "bot",
    ...(replyTo ? { replyTo } : {}),
    blocks: [{ type: "card", elements: [{ type: "markdown", id: "md_0", text: `bot:${id}` }], extra: { nativeRun: native } }],
    status: options.status ?? "complete",
    version: 1,
    createdAt,
  };
}

describe("run-continuation client protocol extension", () => {
  it("parses nativeRun with or without continuedInMessageId and rejects invalid continuedInMessageId", () => {
    const legacyBlock: Extract<Block, { type: "card" }> = {
      type: "card",
      elements: [],
      extra: { nativeRun: runSummary("working") },
    };
    expect(continuedInMessageId(legacyBlock)).toBeUndefined();
    expect(clientNativeRun(legacyBlock)).toMatchObject({ id: "run_1", phase: "working" });
    expect(clientNativeRun(legacyBlock)?.continuedInMessageId).toBeUndefined();

    const sealedBlock: Extract<Block, { type: "card" }> = {
      type: "card",
      elements: [],
      extra: { nativeRun: { ...runSummary("working"), continuedInMessageId: "msg_next_2" } },
    };
    expect(continuedInMessageId(sealedBlock)).toBe("msg_next_2");
    expect(clientNativeRun(sealedBlock)).toMatchObject({ id: "run_1", phase: "working", continuedInMessageId: "msg_next_2" });
    expect(clientAnyRun(sealedBlock)).toMatchObject({ id: "run_1", continuedInMessageId: "msg_next_2" });

    const invalidContinued: Extract<Block, { type: "card" }> = {
      type: "card",
      elements: [],
      extra: { nativeRun: { ...runSummary("working"), continuedInMessageId: "bad id with spaces!" } },
    };
    expect(continuedInMessageId(invalidContinued)).toBeUndefined();
    expect(clientNativeRun(invalidContinued)).toBeUndefined();
  });

  it("identifies sealed foreground bot messages and ignores scoped background cards", () => {
    const sealed = botRunMsg("b1", "u1", 100, { continuedInMessageId: "b2" });
    const live = botRunMsg("b2", "u2", 200, { status: "streaming" });
    const scoped: Message = {
      id: "scoped_1",
      conversationId: "chat_1",
      authorId: "alpha",
      authorType: "bot",
      blocks: [{ type: "card", elements: [], extra: { scopedRun: runSummary("working"), nativeRun: { ...runSummary("working"), continuedInMessageId: "b2" } } }],
      status: "complete",
      version: 1,
      createdAt: 150,
    };
    expect(isMessageContinued(sealed)).toBe(true);
    expect(isMessageContinued(live)).toBe(false);
    expect(isMessageContinued(scoped)).toBe(false);
  });
});

describe("orderInterjectionMessages", () => {
  it("returns the exact input array reference when already in causal order", () => {
    const u1 = userMsg("u1", 100);
    const b1 = botRunMsg("b1", "u1", 200, { continuedInMessageId: "b2" });
    const u2 = userMsg("u2", 300, "alpha");
    const b2 = botRunMsg("b2", "u2", 400, { status: "streaming" });
    const input = [u1, b1, u2, b2];
    expect(orderInterjectionMessages(input)).toBe(input);
  });

  it("places the new reply directly after the user's interjection across same-ms UUID ties and intervening deliveries", () => {
    // Adversarial IDs where lexicographic tie-breaking reverses causal order at createdAt=1000.
    const u1 = userMsg("msg_9_u1", 1000);
    const b1 = botRunMsg("msg_7_b1", "msg_9_u1", 1000, { continuedInMessageId: "msg_1_b2" });
    const u2 = userMsg("msg_5_u2", 1000, "alpha");
    const b2 = botRunMsg("msg_1_b2", "msg_5_u2", 1000, { status: "streaming" });
    expect(orderInterjectionMessages([b2, u2, b1, u1]).map(m => m.id)).toEqual([
      "msg_9_u1",
      "msg_7_b1",
      "msg_5_u2",
      "msg_1_b2",
    ]);

    // Intervening non-reply delivery between u2 and b2 does not push b2 away from u2.
    const sideDelivery: Message = {
      id: "side_file",
      conversationId: "chat_1",
      authorId: "alpha",
      authorType: "bot",
      replyTo: "msg_9_u1",
      blocks: [{ type: "text", text: "side note" }],
      status: "complete",
      version: 1,
      createdAt: 1001,
    };
    const b2Later = botRunMsg("msg_1_b2", "msg_5_u2", 1002, { status: "streaming" });
    expect(orderInterjectionMessages([u1, b1, u2, sideDelivery, b2Later]).map(m => m.id)).toEqual([
      "msg_9_u1",
      "msg_7_b1",
      "msg_5_u2",
      "msg_1_b2",
      "side_file",
    ]);
  });

  it("orders multi-step chained interjections deterministically even on identical timestamps", () => {
    const u1 = userMsg("msg_z_u1", 5000);
    const b1 = botRunMsg("msg_y_b1", "msg_z_u1", 5000, { continuedInMessageId: "msg_d_b2" });
    const u2 = userMsg("msg_x_u2", 5000, "alpha");
    const b2 = botRunMsg("msg_d_b2", "msg_x_u2", 5000, { continuedInMessageId: "msg_a_b3" });
    const u3 = userMsg("msg_m_u3", 5000, "alpha");
    const b3 = botRunMsg("msg_a_b3", "msg_m_u3", 5000, { status: "streaming" });
    expect(orderInterjectionMessages([b3, b2, u3, u2, b1, u1]).map(m => m.id)).toEqual([
      "msg_z_u1",
      "msg_y_b1",
      "msg_x_u2",
      "msg_d_b2",
      "msg_m_u3",
      "msg_a_b3",
    ]);
  });
});

describe("turnStopImpact with sealed segments", () => {
  it("targets only the latest unsealed segment and ignores sealed segments even if their frozen phase was active", () => {
    const bots = [{ id: "alpha", engine: "claude" }];
    const b1 = botRunMsg("msg_b1", "u1", 100, { phase: "working", continuedInMessageId: "msg_b2", status: "streaming" });
    const b2Live = botRunMsg("msg_b2", "u2", 200, { phase: "working", status: "streaming" });
    expect(turnStopImpact([b1, b2Live], bots, "chat_1", "alpha").identity).toBe(JSON.stringify([["msg_b2", "run_1"]]));

    const b2Done = botRunMsg("msg_b2", "u2", 200, { phase: "done", status: "complete" });
    expect(turnStopImpact([b1, b2Done], bots, "chat_1", "alpha").identity).toBe("[]");
  });
});
