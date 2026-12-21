import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_TASK_GROUP_CAPABILITY } from "../src/client-protocol/background-task-group.js";
import type { Block, ConversationOrigin, Message } from "../src/client-protocol/index.js";
import { classifyNotification } from "../src/client-protocol/notification-content.js";
import {
  RUN_CAPABILITY,
  RUN_SCOPES_CAPABILITY,
  hasFoldedScopedRun,
  nativeRun,
  scopedRun,
  type RunScope,
} from "../src/client-protocol/run.js";
import { EngineTurnCancelledError, type EngineStreamEvent } from "../src/codex/adapter.js";
import {
  SUBAGENT_WAKE_GRACE_MS,
  SUBAGENT_WAKE_INSTRUCTION,
  truncateSubagentResultText,
} from "../src/core/background-task-notice.js";
import { withChannelProfile } from "../src/core/channel-profile.js";
import { handleCoreMessage } from "../src/core/message-handler.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import { GatewayChannel } from "../src/gateway/channel.js";
import type { GatewayTransport } from "../src/gateway/transport.js";
import { RunJournal } from "../src/hub/run-journal.js";
import { HubStore } from "../src/hub/store.js";
import { updateInstanceConfig } from "../src/state/instance-config.js";

type CardBlock = Extract<Block, { type: "card" }>;
type BridgeCall = Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];

const GATEWAY_CAPS = [RUN_CAPABILITY, RUN_SCOPES_CAPABILITY, BACKGROUND_TASK_GROUP_CAPABILITY];

async function createHubHarness(options?: { origin?: ConversationOrigin }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "subagent-wake-parent-"));
  const stateDir = path.join(root, "bot-state");
  const store = await HubStore.open(path.join(root, "hub"));
  const journal = new RunJournal(store);
  await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','Bot','fixture')");
  // Register a push-capable device so Hub push admission (push_outbox) is exercised too.
  await store.db.run(
    "INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen,push_json) VALUES('dev1','owner','Phone','ios','pk_test_12345678901234567890123456789012',0,1,1,?)",
    [JSON.stringify({ provider: "apns", token: "a".repeat(64) })],
  );
  await store.db.run("INSERT INTO device_preferences(device_id,preferences_json) VALUES('dev1',?)", [JSON.stringify({ enabled: true })]);
  const conversation = await store.createConversation("owner", ["bot"], "Subagent Wake", "act_create");
  if (options?.origin) {
    await store.db.run("UPDATE conversations SET origin=? WHERE id=?", [options.origin, conversation.id]);
  }
  const transport = {
    capabilities: GATEWAY_CAPS,
    options: { stateDir, botId: "bot" },
    request: async (method: string, input: any) => {
      if (method === "publish") return store.publishBotMessage("bot", input);
      if (method === "fetch") return (await store.snapshot("owner", conversation.id)).messages.find((m) => m.id === input.messageId);
      if (method === "conversation") {
        const snap = await store.snapshot("owner", conversation.id);
        return snap.conversation;
      }
      if (method === "run.scope.write") return journal.writeScoped("bot", input);
      if (method === "run.write") return journal.write("bot", input);
      throw new Error(`Unexpected transport method: ${method}`);
    },
  };
  const channel = new GatewayChannel(transport as unknown as GatewayTransport);
  const runtime = createCoreServiceRuntime();

  async function sendUser(text: string, clientMsgId = `u_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, extra?: { botSource?: Message["botSource"] }) {
    const sent = await store.sendMessage("owner", {
      conversationId: conversation.id,
      clientMsgId,
      text,
      attachments: [],
      mentions: ["bot"],
    });
    return {
      hubMessage: sent.message,
      run: (bridge: CoreBridgeLike) =>
        withChannelProfile("gateway", () =>
          channel.inConversation(conversation.id, () =>
            handleCoreMessage({
              channel,
              bridge,
              runtime,
              stateDir,
              instanceName: "bot",
              message: {
                messageId: sent.message.id,
                chatId: conversation.id,
                chatType: "p2p",
                senderId: "gwuser_owner",
                content: text,
                ...(options?.origin ? { conversationOrigin: options.origin } : {}),
                ...(extra?.botSource ? { botSource: extra.botSource } : {}),
              },
            }),
          ),
        ),
    };
  }

  async function waitIdle() {
    await expect.poll(
      () =>
        runtime.activeRuns.size === 0 &&
        runtime.chatQueue.pendingCount(`lark:${conversation.id}`) === 0 &&
        (channel as any).tasks.size === 0 &&
        !(channel as any).scopedRunWriter.isBusy() &&
        !(channel as any).runWriter.isBusy(),
      { timeout: 5_000 },
    ).toBe(true);
  }

  async function readSnapshot() {
    const frames = [];
    for await (const frame of store.snapshotFrames("owner", conversation.id)) {
      frames.push(frame);
    }
    const messageFrames = frames.filter((f): f is Extract<typeof f, { type: "snapshot.message" }> => f.type === "snapshot.message");
    return {
      messages: messageFrames.map((f) => f.message),
      unreadByMessageId: new Map(messageFrames.map((f) => [f.message.id, f.unreadSeq])),
    };
  }

  async function cleanup() {
    await waitIdle().catch(() => undefined);
    await store.db.close();
    for (let i = 0; i < 4; i += 1) {
      try {
        await rm(root, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }

  return { root, stateDir, store, journal, channel, runtime, conversationId: conversation.id, sendUser, waitIdle, readSnapshot, cleanup };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("H3: Sub-agent results fold into parent and wake main agent for final summary", () => {
  it("marks post-turn background cards foldIntoParent (no push, no badge), waits for all outstanding tasks, and runs one hidden wake turn where main agent speaks last", async () => {
    const h = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      let mainOnEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          if (calls.length === 1) {
            mainOnEvent = input.onEngineEvent!;
            await mainOnEvent({ type: "background_task_started", taskId: "bg-1", origin: "bound", description: "Audit auth" });
            await mainOnEvent({ type: "background_task_started", taskId: "bg-2", origin: "bound", description: "Run integration suite" });
            await mainOnEvent({ type: "assistant_text", text: "已启动两项后台检查，完成后为你汇总。" });
            await mainOnEvent({ type: "result", text: "已启动两项后台检查，完成后为你汇总。" });
            return { text: "已启动两项后台检查，完成后为你汇总。" };
          }
          await input.onEngineEvent?.({ type: "assistant_text", text: "汇总结果：权限审计已通过，集成测试有 1 项失败，下一步修复超时用例。" });
          await input.onEngineEvent?.({ type: "result", text: "汇总结果：权限审计已通过，集成测试有 1 项失败，下一步修复超时用例。" });
          return { text: "汇总结果：权限审计已通过，集成测试有 1 项失败，下一步修复超时用例。" };
        }),
      };

      const user1 = await h.sendUser("帮我后台跑权限审计和集成测试");
      await user1.run(bridge);
      expect(calls).toHaveLength(1);

      // Task 1 finishes first (with scoped review card + task_notification); Task 2 is still outstanding -> no wake yet.
      const scope1: RunScope = { id: "review-bg-1", kind: "background", label: "Audit auth" };
      await withChannelProfile("gateway", async () => {
        await mainOnEvent({ type: "scoped", scope: scope1, origin: "bound", taskId: "bg-1", event: { type: "scope_status", status: "running" } });
        await mainOnEvent({ type: "scoped", scope: scope1, origin: "bound", taskId: "bg-1", event: { type: "scope_status", status: "done" } });
        await mainOnEvent({
          type: "task_notification",
          scopeId: scope1.id,
          taskId: "bg-1",
          origin: "bound",
          status: "completed",
          summary: "Audit auth",
          text: "Auth check passed with 0 issues.",
        });
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(calls).toHaveLength(1);

      // Task 2 finishes (standalone task_notification with oversized raw log to verify sensible truncation) -> triggers exactly ONE wake turn!
      const hugeLog = `HEADER_MARKER\n${"raw log line 1234567890\n".repeat(400)}TAIL_ERROR_MARKER: ECONNREFUSED`;
      await withChannelProfile("gateway", async () => {
        await mainOnEvent({
          type: "task_notification",
          taskId: "bg-2",
          origin: "bound",
          status: "failed",
          summary: "Run integration suite",
          text: hugeLog,
        });
      });

      await expect.poll(() => calls.length).toBe(2);
      await h.waitIdle();

      // Verify wake prompt contents & sensible truncation
      const wakeInput = calls[1]!;
      expect(wakeInput.text).toContain(SUBAGENT_WAKE_INSTRUCTION);
      expect(wakeInput.text).toContain("Audit auth (status: completed)");
      expect(wakeInput.text).toContain("Auth check passed with 0 issues.");
      expect(wakeInput.text).toContain("Run integration suite (status: failed)");
      expect(wakeInput.text).toContain("HEADER_MARKER");
      expect(wakeInput.text).toContain("TAIL_ERROR_MARKER: ECONNREFUSED");
      expect(wakeInput.text).toContain("…[truncated]…");
      expect(wakeInput.text.length).toBeLessThan(hugeLog.length);
      expect(wakeInput.authoredText).toBeUndefined();
      expect(wakeInput.historyInputMessageId).toBeUndefined();

      const snap = await h.readSnapshot();
      // No hidden wake prompt is rendered as a visible user message!
      const userMessages = snap.messages.filter((m) => m.authorType === "user");
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]!.id).toBe(user1.hubMessage.id);

      const botMessages = snap.messages.filter((m) => m.authorType === "bot");
      // 1) Initial main turn reply, 2) bg-1 folded card, 3) bg-2 folded card, 4) Final main agent summary reply!
      expect(botMessages).toHaveLength(4);
      const [initialReply, bgCard1, bgCard2, finalSummary] = botMessages as [Message, Message, Message, Message];

      expect(nativeRun(initialReply.blocks[0] as CardBlock)?.phase).toBe("done");
      expect(initialReply.replyTo).toBe(user1.hubMessage.id);

      // Both background cards are marked extra.scopedRun.foldIntoParent = true, do NOT notify, and do NOT raise unread badges.
      for (const foldedCard of [bgCard1, bgCard2]) {
        const block = foldedCard.blocks[0] as CardBlock;
        expect(scopedRun(block)?.foldIntoParent).toBe(true);
        expect(hasFoldedScopedRun(foldedCard)).toBe(true);
        expect(classifyNotification(foldedCard)).toBeUndefined();
        expect(snap.unreadByMessageId.get(foldedCard.id)).toBe(0);
      }

      // Push outbox has pushes ONLY for the two foreground nativeRun replies, NEVER for the folded background cards.
      const pushedIds = (await h.store.db.all<{ message_id: string }>("SELECT message_id FROM push_receipts")).map((r) => r.message_id);
      expect(pushedIds).not.toContain(bgCard1.id);
      expect(pushedIds).not.toContain(bgCard2.id);
      expect(pushedIds).toContain(finalSummary.id);

      // Final visible message is the main agent's summary reply (normal foreground nativeRun, no replyTo collision with initialReply).
      const finalBlock = finalSummary.blocks[0] as CardBlock;
      expect(nativeRun(finalBlock)?.phase).toBe("done");
      expect(scopedRun(finalBlock)).toBeUndefined();
      expect(finalSummary.replyTo).toBeUndefined();
      expect(JSON.stringify(finalBlock.elements)).toContain("汇总结果：权限审计已通过");
      expect(classifyNotification(finalSummary)).toMatchObject({ kind: "answer" });
      expect(snap.unreadByMessageId.get(finalSummary.id)).toBeGreaterThan(0);
    } finally {
      await h.cleanup();
    }
  });

  it("wakes parent for detached subagents (DeepSeek/OMP scoped result + scope_status) finishing after the main turn", async () => {
    const h = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      let mainOnEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const subScope: RunScope = { id: "child-sub-1", kind: "subagent", label: "Inspect schema" };
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          if (calls.length === 1) {
            mainOnEvent = input.onEngineEvent!;
            await mainOnEvent({ type: "scoped", scope: subScope, origin: "bound", detached: true, taskId: "child-sub-1", event: { type: "scope_status", status: "running" } });
            await mainOnEvent({ type: "result", text: "子代理正在后台分析数据库表结构。" });
            return { text: "子代理正在后台分析数据库表结构。" };
          }
          await input.onEngineEvent?.({ type: "result", text: "数据库表结构分析完成，无需迁移。" });
          return { text: "数据库表结构分析完成，无需迁移。" };
        }),
      };

      const u = await h.sendUser("派子代理看下表结构");
      await u.run(bridge);
      expect(calls).toHaveLength(1);

      await withChannelProfile("gateway", async () => {
        await mainOnEvent({ type: "scoped", scope: subScope, origin: "bound", detached: true, taskId: "child-sub-1", event: { type: "result", text: "Schema has 28 tables, all indexed." } });
        await mainOnEvent({ type: "scoped", scope: subScope, origin: "bound", detached: true, taskId: "child-sub-1", event: { type: "scope_status", status: "done" } });
      });

      await expect.poll(() => calls.length).toBe(2);
      await h.waitIdle();

      expect(calls[1]!.text).toContain("Inspect schema (status: completed)");
      expect(calls[1]!.text).toContain("Schema has 28 tables, all indexed.");
      const snap = await h.readSnapshot();
      const botMessages = snap.messages.filter((m) => m.authorType === "bot");
      expect(botMessages).toHaveLength(3);
      expect(scopedRun(botMessages[1]!.blocks[0] as CardBlock)?.foldIntoParent).toBe(true);
      expect(JSON.stringify(botMessages[2]!.blocks)).toContain("数据库表结构分析完成，无需迁移。");
    } finally {
      await h.cleanup();
    }
  });

  it("does not wake when subagent or background results arrive while the foreground turn is still live", async () => {
    const h = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          const onEvent = input.onEngineEvent!;
          // 1) Attached short subagent (canAttach)
          const attachedChild: RunScope = { id: "short-child", kind: "subagent", label: "Quick lookup" };
          await onEvent({ type: "scoped", scope: attachedChild, origin: "bound", event: { type: "tool_use", toolName: "Read", toolUseId: "r1" } });
          await onEvent({ type: "scoped", scope: attachedChild, origin: "bound", event: { type: "tool_result", toolUseId: "r1", output: "ok" } });
          await onEvent({ type: "scoped", scope: attachedChild, origin: "bound", event: { type: "scope_status", status: "done" } });
          // 2) Detached subagent that settles inside the live turn (e.g. DeepSeek native Turn 2 review)
          const liveDetached: RunScope = { id: "dsh-child", kind: "subagent", label: "Live detached" };
          await onEvent({ type: "scoped", scope: liveDetached, origin: "bound", detached: true, taskId: "dsh-child", event: { type: "result", text: "425" } });
          await onEvent({ type: "scoped", scope: liveDetached, origin: "bound", detached: true, taskId: "dsh-child", event: { type: "scope_status", status: "done" } });
          // 3) Background task collected in active turn (Claude TaskOutput / settlesCurrentTurn)
          await onEvent({ type: "background_task_started", taskId: "bg-live", origin: "bound" });
          await onEvent({ type: "task_notification", taskId: "bg-live", origin: "bound", status: "completed", suppressUserDelivery: true, text: "collected" });
          // Main agent writes its own final answer at the end of the turn
          await onEvent({ type: "assistant_text", text: "主代理最终回答：计算结果为 425。" });
          await onEvent({ type: "result", text: "主代理最终回答：计算结果为 425。" });
          return { text: "主代理最终回答：计算结果为 425。" };
        }),
      };

      const u = await h.sendUser("短任务内联测试");
      await u.run(bridge);
      await h.waitIdle();
      await new Promise((r) => setTimeout(r, 40));

      // Only the 1 foreground turn ran; no extra wake turn!
      expect(calls).toHaveLength(1);
      const snap = await h.readSnapshot();
      const mainReply = snap.messages.find((m) => m.authorType === "bot" && nativeRun(m.blocks[0] as CardBlock))!;
      const mainCard = mainReply.blocks[0] as CardBlock;
      const markdownTexts = mainCard.elements.filter((e) => e.type === "markdown").map((e) => e.text ?? "");
      expect(markdownTexts.at(-1)).toContain("主代理最终回答：计算结果为 425。");
    } finally {
      await h.cleanup();
    }
  });

  it("merges pending results into a new user turn instead of running a separate wake when the user sends a message first", async () => {
    const h = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      let mainOnEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          if (calls.length === 1) {
            mainOnEvent = input.onEngineEvent!;
            await mainOnEvent({ type: "background_task_started", taskId: "t1", origin: "bound", description: "Build client" });
            await mainOnEvent({ type: "background_task_started", taskId: "t2", origin: "bound", description: "Slow e2e" });
            await mainOnEvent({ type: "result", text: "后台任务已启动。" });
            return { text: "后台任务已启动。" };
          }
          await input.onEngineEvent?.({ type: "result", text: "结合刚才完成的构建结果，已按你的新要求继续处理。" });
          return { text: "结合刚才完成的构建结果，已按你的新要求继续处理。" };
        }),
      };

      const u1 = await h.sendUser("启动构建和 e2e");
      await u1.run(bridge);
      expect(calls).toHaveLength(1);

      // t1 reports while t2 is still running (so wake has NOT fired yet)
      await withChannelProfile("gateway", async () => {
        await mainOnEvent({
          type: "task_notification",
          taskId: "t1",
          origin: "bound",
          status: "completed",
          summary: "Build client",
          text: "Vite build finished in 3.2s with 0 warnings.",
        });
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(calls).toHaveLength(1);

      // User sends a follow-up message BEFORE wake fires
      const u2 = await h.sendUser("不用等 e2e 了，直接看构建结果并改配置");
      await u2.run(bridge);
      await h.waitIdle();

      // Only 2 engine calls total (u1 and u2 — NO separate wake turn!)
      expect(calls).toHaveLength(2);
      expect(calls[1]!.text).toContain("<background_results>");
      expect(calls[1]!.text).toContain("Build client (status: completed)");
      expect(calls[1]!.text).toContain("Vite build finished in 3.2s with 0 warnings.");
      expect(calls[1]!.text).toContain("不用等 e2e 了，直接看构建结果并改配置");
    } finally {
      await h.cleanup();
    }
  });

  it("cancels an already-queued wake turn silently and merges its results if a user message arrives while the queue is busy/paused", async () => {
    const h = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      let mainOnEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          if (calls.length === 1) {
            mainOnEvent = input.onEngineEvent!;
            await mainOnEvent({ type: "background_task_started", taskId: "t1", origin: "bound", description: "Fast task" });
            await mainOnEvent({ type: "result", text: "Started." });
            return { text: "Started." };
          }
          await input.onEngineEvent?.({ type: "result", text: "User turn with merged result." });
          return { text: "User turn with merged result." };
        }),
      };

      const u1 = await h.sendUser("Run fast task");
      await u1.run(bridge);

      // Hold chatQueue briefly so the wake task is queued but has not drained results yet.
      const pauseHandle = h.runtime.chatQueue.pause(`lark:${h.conversationId}`);
      await withChannelProfile("gateway", async () => {
        await mainOnEvent({
          type: "task_notification",
          taskId: "t1",
          origin: "bound",
          status: "completed",
          summary: "Fast task",
          text: "Fast output 42",
        });
      });
      await new Promise((r) => setTimeout(r, 20));

      // User sends a message while wake is sitting in queue, then unpause once admitted.
      const u2 = await h.sendUser("Here is my follow-up");
      const u2Promise = u2.run(bridge);
      await expect.poll(() => h.runtime.chatQueue.isPending(`lark:${h.conversationId}`, u2.hubMessage.id)).toBe(true);
      pauseHandle?.release();
      await u2Promise;
      await h.waitIdle();

      expect(calls).toHaveLength(2);
      expect(calls[1]!.text).toContain("Fast output 42");
      expect(calls[1]!.text).toContain("Here is my follow-up");
      const snap = await h.readSnapshot();
      // No "排队消息已跳过" / skipped notice was posted for the cancelled internal wake!
      expect(JSON.stringify(snap.messages)).not.toContain("跳过");
      expect(JSON.stringify(snap.messages)).not.toContain("skipped");
    } finally {
      await h.cleanup();
    }
  });

  it("fires one grace-timeout wake after 10 minutes when at least one result arrived, and never fires a second wake for stragglers", async () => {
    const h = await createHubHarness();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const calls: BridgeCall[] = [];
      let mainOnEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          if (calls.length === 1) {
            mainOnEvent = input.onEngineEvent!;
            await mainOnEvent({ type: "background_task_started", taskId: "t1", origin: "bound", description: "Done task" });
            await mainOnEvent({ type: "background_task_started", taskId: "t2", origin: "bound", description: "Hung task" });
            await mainOnEvent({ type: "result", text: "Running two tasks." });
            return { text: "Running two tasks." };
          }
          await input.onEngineEvent?.({ type: "result", text: "已完成 1 项，另 1 项超时未回报。" });
          return { text: "已完成 1 项，另 1 项超时未回报。" };
        }),
      };

      const u1 = await h.sendUser("Run two tasks with one hung");
      await u1.run(bridge);
      expect(calls).toHaveLength(1);

      await withChannelProfile("gateway", async () => {
        await mainOnEvent({
          type: "task_notification",
          taskId: "t1",
          origin: "bound",
          status: "completed",
          summary: "Done task",
          text: "Task 1 succeeded",
        });
      });

      await vi.advanceTimersByTimeAsync(SUBAGENT_WAKE_GRACE_MS - 1_000);
      expect(calls).toHaveLength(1);

      // Cross the 10-minute grace deadline -> fires ONE wake turn!
      await vi.advanceTimersByTimeAsync(1_500);
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      expect(calls[1]!.text).toContain("Task 1 succeeded");
      expect(calls[1]!.text).toContain("10-minute grace timeout");

      // Straggler t2 reports 2 minutes later -> NO second wake turn!
      await withChannelProfile("gateway", async () => {
        await mainOnEvent({
          type: "task_notification",
          taskId: "t2",
          origin: "bound",
          status: "completed",
          summary: "Hung task",
          text: "Late straggler output",
        });
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      await h.cleanup();
    }
  });

  it("does not wake on 10-minute grace timeout when zero results have arrived", async () => {
    const h = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          await input.onEngineEvent?.({ type: "background_task_started", taskId: "hung-only", origin: "bound" });
          await input.onEngineEvent?.({ type: "result", text: "Started hung task." });
          return { text: "Started hung task." };
        }),
      };

      const u = await h.sendUser("Hung task with zero results");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      await u.run(bridge);
      await vi.advanceTimersByTimeAsync(SUBAGENT_WAKE_GRACE_MS + 5_000);
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await h.cleanup();
    }
  });

  it("does not wake when the main turn was stopped by the user", async () => {
    const h = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      let mainOnEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          mainOnEvent = input.onEngineEvent!;
          await mainOnEvent({ type: "background_task_started", taskId: "bg-stopped", origin: "bound" });
          const active = h.runtime.activeRuns.get(`lark:${h.conversationId}`);
          active?.abortController.abort();
          throw new EngineTurnCancelledError("stopped by user");
        }),
      };

      const u = await h.sendUser("Start then stop");
      await u.run(bridge);
      expect(calls).toHaveLength(1);

      // Late background notification arriving after user stopped the turn -> must NOT wake!
      await withChannelProfile("gateway", async () => {
        await mainOnEvent({
          type: "task_notification",
          taskId: "bg-stopped",
          origin: "bound",
          status: "completed",
          text: "Late result after stop",
        });
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it("enforces max wake depth 2 (wake turn may wake once more, never a third time)", async () => {
    const h = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      const handlers: Array<NonNullable<BridgeCall["onEngineEvent"]>> = [];
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          handlers.push(input.onEngineEvent!);
          const roundIndex = calls.length - 1; // 0 = main, 1 = wake #1, 2 = wake #2
          await input.onEngineEvent!({ type: "background_task_started", taskId: `bg-${roundIndex}`, origin: "bound" });
          const reply = `Reply at depth ${roundIndex}`;
          await input.onEngineEvent!({ type: "result", text: reply });
          return { text: reply };
        }),
      };

      const u = await h.sendUser("Depth chain test");
      await u.run(bridge);
      expect(calls).toHaveLength(1);

      // Main turn (depth 0) background task finishes -> triggers Wake #1 (depth 1)
      await withChannelProfile("gateway", async () => {
        await handlers[0]!({ type: "task_notification", taskId: "bg-0", origin: "bound", status: "completed", text: "Result from depth 0" });
      });
      await expect.poll(() => calls.length).toBe(2);
      await h.waitIdle();

      // Wake #1 (depth 1) background task finishes -> triggers Wake #2 (depth 2)
      await withChannelProfile("gateway", async () => {
        await handlers[1]!({ type: "task_notification", taskId: "bg-1", origin: "bound", status: "completed", text: "Result from depth 1" });
      });
      await expect.poll(() => calls.length).toBe(3);
      await h.waitIdle();

      // Wake #2 (depth 2) background task finishes -> max depth 2 reached, NO Wake #3!
      await withChannelProfile("gateway", async () => {
        await handlers[2]!({ type: "task_notification", taskId: "bg-2", origin: "bound", status: "completed", text: "Result from depth 2" });
      });
      await new Promise((r) => setTimeout(r, 50));
      await h.waitIdle();
      expect(calls).toHaveLength(3);
    } finally {
      await h.cleanup();
    }
  });

  it("preserves old standalone behaviour when subagentWakeParent config flag is false", async () => {
    const h = await createHubHarness();
    try {
      await updateInstanceConfig(h.stateDir, (cfg) => {
        cfg.subagentWakeParent = false;
      });
      const calls: BridgeCall[] = [];
      let mainOnEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          mainOnEvent = input.onEngineEvent!;
          await mainOnEvent({ type: "background_task_started", taskId: "bg-off", origin: "bound" });
          await mainOnEvent({ type: "result", text: "Main reply." });
          return { text: "Main reply." };
        }),
      };

      const u = await h.sendUser("Flag off test");
      await u.run(bridge);

      const scope: RunScope = { id: "review-off", kind: "background", label: "Legacy task" };
      await withChannelProfile("gateway", async () => {
        await mainOnEvent({ type: "scoped", scope, origin: "bound", taskId: "bg-off", event: { type: "scope_status", status: "running" } });
        await mainOnEvent({ type: "scoped", scope, origin: "bound", taskId: "bg-off", event: { type: "scope_status", status: "done" } });
        await mainOnEvent({ type: "task_notification", scopeId: scope.id, taskId: "bg-off", origin: "bound", status: "completed", text: "Standalone legacy card" });
      });
      await new Promise((r) => setTimeout(r, 50));
      await h.waitIdle();

      // No wake turn!
      expect(calls).toHaveLength(1);
      const snap = await h.readSnapshot();
      const botMessages = snap.messages.filter((m) => m.authorType === "bot");
      expect(botMessages).toHaveLength(2);
      const standaloneCard = botMessages[1]!;
      expect(scopedRun(standaloneCard.blocks[0] as CardBlock)?.foldIntoParent).toBeUndefined();
      expect(classifyNotification(standaloneCard)).toMatchObject({ kind: "answer" });
    } finally {
      await h.cleanup();
    }
  });

  it("disables parent wake for Bot-to-Bot turns and project-node workflow conversations", async () => {
    // 1) Bot-to-Bot turn (botSource present)
    const hBot = await createHubHarness();
    try {
      const calls: BridgeCall[] = [];
      let onEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          onEvent = input.onEngineEvent!;
          await onEvent({ type: "background_task_started", taskId: "b2b-bg", origin: "bound" });
          await onEvent({ type: "result", text: "Delegated reply." });
          return { text: "Delegated reply." };
        }),
      };
      const u = await hBot.sendUser("Delegated work", "u_b2b", {
        botSource: { hostId: "hub_a", hostName: "Host A", botId: "caller", botName: "Caller", requestId: "bm_1", hops: 1 },
      });
      await u.run(bridge);
      await withChannelProfile("gateway", async () => {
        await onEvent({ type: "task_notification", taskId: "b2b-bg", origin: "bound", status: "completed", text: "B2B bg done" });
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(1);
    } finally {
      await hBot.cleanup();
    }

    // 2) Workflow node conversation (origin: "project-node")
    const hNode = await createHubHarness({ origin: "project-node" });
    try {
      const calls: BridgeCall[] = [];
      let onEvent!: NonNullable<BridgeCall["onEngineEvent"]>;
      const bridge: CoreBridgeLike = {
        checkAccess: async () => ({ kind: "allow" }),
        handleAuthorizedMessage: vi.fn(async (input) => {
          calls.push(input);
          onEvent = input.onEngineEvent!;
          await onEvent({ type: "background_task_started", taskId: "node-bg", origin: "bound" });
          await onEvent({ type: "result", text: "Node step reply." });
          return { text: "Node step reply." };
        }),
      };
      const u = await hNode.sendUser("Execute node step");
      await u.run(bridge);
      await withChannelProfile("gateway", async () => {
        await onEvent({ type: "task_notification", taskId: "node-bg", origin: "bound", status: "completed", text: "Node bg done" });
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(1);
      const snap = await hNode.readSnapshot();
      const cards = snap.messages.filter((m) => m.authorType === "bot");
      expect(cards.every((m) => !hasFoldedScopedRun(m))).toBe(true);
    } finally {
      await hNode.cleanup();
    }
  });

  it("truncates oversized subagent results preserving both head and tail without splitting surrogate pairs", () => {
    const emojiPayload = `${"🚀".repeat(300)}${"middle ".repeat(800)}${"✅".repeat(300)}`;
    const truncated = truncateSubagentResultText(emojiPayload, 600);
    expect(truncated.length).toBeLessThanOrEqual(600);
    expect(truncated).toContain("…[truncated]…");
    expect(truncated.startsWith("🚀")).toBe(true);
    expect(truncated.endsWith("✅")).toBe(true);
    // Ensure no lone UTF-16 surrogates exist
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(truncated)).toBe(false);
  });
});
