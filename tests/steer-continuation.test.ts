import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { describe, expect, it } from "vitest";
import { EngineSteeringRejectedError, type EngineStreamEvent } from "../src/codex/adapter.js";
import { blocksText, messageSchema, type Block, type Message } from "../src/client-protocol/index.js";
import { classifyNotification } from "../src/client-protocol/notification-content.js";
import { promptQueueSnapshotSchema } from "../src/client-protocol/prompt-queue.js";
import { isRunActive, nativeRun } from "../src/client-protocol/run.js";
import { steerStatusSchema } from "../src/client-protocol/steering.js";
import { runAnswer } from "../src/client-protocol/turn-output.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import { attachGateway } from "../src/gateway/service.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { RunJournal } from "../src/hub/run-journal.js";
import { HubServer } from "../src/hub/server.js";
import { turnStopImpact } from "../client/src/turn-stop.js";

type Frame = Record<string, any>;

class ClientPeer {
  frames: Frame[] = [];
  constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString());
      this.frames.push(frame);
      if (frame.type === "snapshot.message") {
        this.send({ type: "snapshot.ack", id: frame.id, count: Number(frame.index) + 1 });
      }
    });
  }
  static async connect(url: string): Promise<ClientPeer> {
    const peer = new ClientPeer(new WebSocket(url));
    await new Promise<void>((resolve, reject) => {
      peer.ws.once("open", resolve);
      peer.ws.once("error", reject);
    });
    return peer;
  }
  send(frame: object): void {
    this.ws.send(JSON.stringify({ v: 1, ...frame }));
  }
  async next(type: string, pred: (frame: Frame) => boolean = () => true): Promise<Frame> {
    const until = Date.now() + 5_000;
    for (;;) {
      const index = this.frames.findIndex((f) => f.type === type && pred(f));
      if (index >= 0) return this.frames.splice(index, 1)[0]!;
      if (Date.now() > until) throw new Error(`Timed out waiting for ${type}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

async function setupOwner(hub: HubServer, connectWs = false) {
  const device = "owner_device";
  const keys = generateKeyPairSync("ed25519");
  const nonce = randomBytes(32).toString("base64url");
  const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey }, device);
  await hub.auth.approve(pair.code, "local-owner");
  if (connectWs) {
    const peer = await ClientPeer.connect(hub.url.replace("http", "ws") + "/ws");
    peer.send({
      type: "hello",
      deviceId: device,
      nonce,
      protocolVersions: [1],
      capabilities: ["cards.v1", "runs.v1"],
      cursors: {},
    });
    const challenge = await peer.next("challenge");
    peer.send({
      type: "auth",
      signature: sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"),
    });
    const ready = await peer.next("ready");
    await peer.next("sync.complete");
    return {
      token: String(ready.sessionToken),
      headers: { Authorization: `Bearer ${ready.sessionToken}`, "Content-Type": "application/json" },
      peer,
    };
  }
  const challenge = await hub.auth.challenge(device, device, nonce, device);
  const { token } = await hub.auth.authenticate(
    device,
    sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"),
  );
  return {
    token,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    peer: undefined,
  };
}

function cardBlock(message: Message): Extract<Block, { type: "card" }> {
  const card = message.blocks.find((b): b is Extract<Block, { type: "card" }> => b.type === "card");
  if (!card) throw new Error(`Expected card block in message ${message.id}`);
  return card;
}

function waitTurnText(abortSignal?: AbortSignal): { promise: Promise<string>; finish: (text: string) => void } {
  let finish!: (text: string) => void;
  const promise = new Promise<string>((resolve, reject) => {
    finish = resolve;
    const onAbort = () => reject(new Error("Turn stopped by user"));
    if (abortSignal?.aborted) onAbort();
    else abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
  return { promise, finish };
}

describe("H1 — accepted mid-turn steer seals current segment and starts a new reply", () => {
  it("splits a steered turn into 2 bot messages, seals the first with continuedInMessageId, and delivers later events + final answer to the second", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "steer-continuation-1-"));
    const stateDir = path.join(root, "bot");
    const workspace = path.join(stateDir, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", approvalMode: "bypass", locale: "zh", workspacePath: workspace }));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot','Coder','codex',?)", [hashSecret(secret)]);

    let emitEvent!: (event: EngineStreamEvent) => Promise<void>;
    let finishTurn!: (text: string) => void;
    let turnStarted!: () => void;
    const started = new Promise<void>((resolve) => { turnStarted = resolve; });
    const steeredTexts: string[] = [];

    const bridge: CoreBridgeLike = {
      supportsSteering: () => true,
      inFlightSendBehavior: () => "steer",
      steerActiveTurn: async (input) => {
        steeredTexts.push(input.text);
        return true;
      },
      handleAuthorizedMessage: async (turn) => {
        emitEvent = async (event) => { await turn.onEngineEvent?.(event); };
        const waiter = waitTurnText(turn.abortSignal);
        finishTurn = waiter.finish;
        turnStarted();
        const text = await waiter.promise;
        return { text } as Awaited<ReturnType<CoreBridgeLike["handleAuthorizedMessage"]>>;
      },
    };

    const worker = await attachGateway({
      stateDir,
      botId: "bot",
      secret,
      engine: "codex",
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(),
      bridge,
    });

    try {
      const { headers } = await setupOwner(hub);
      const chat = await hub.store.createConversation("owner", ["bot"], "Interjection Test", "direct");
      const user1 = (await hub.store.sendMessage("owner", {
        conversationId: chat.id,
        clientMsgId: "u1",
        text: "先讲讲猫咪的故事",
        attachments: [],
      })).message;

      await started;
      await emitEvent({ type: "thinking", text: "准备写猫咪故事。" });
      await emitEvent({ type: "tool_use", toolUseId: "pre_tool_1", toolName: "Read", toolInput: { file_path: "/notes/cats.md" } });
      await emitEvent({ type: "tool_result", toolUseId: "pre_tool_1", output: "cat outline" });
      await emitEvent({ type: "assistant_text", text: "从前有一只橘猫，它每天在窗台晒太阳。", delta: true });

      await expect.poll(async () => {
        const bots = (await hub.store.snapshot("owner", chat.id)).messages.filter((m) => m.authorType === "bot");
        return bots.length === 1 && JSON.stringify(bots[0]).includes("从前有一只橘猫");
      }).toBe(true);

      const status = steerStatusSchema.parse(
        await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=bot`, { headers })).json(),
      );
      expect(status.supported).toBe(true);
      expect(status.targetId).toBeTruthy();

      const steerRes = await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          botId: "bot",
          requestId: "steer_1",
          targetId: status.targetId,
          text: "换成写一只金毛犬吧",
        }),
      });
      expect(steerRes.status).toBe(200);
      const steerUserMsg = messageSchema.parse(await steerRes.json());
      expect(steeredTexts).toEqual(["换成写一只金毛犬吧"]);
      expect(steerUserMsg.blocks).toContainEqual(expect.objectContaining({ type: "steering", outcome: "accepted" }));

      // Right after the accepted steer: segment 1 is sealed, segment 2 is live under steerUserMsg.
      const midSnapshot = await hub.store.snapshot("owner", chat.id);
      const midBots = midSnapshot.messages.filter((m) => m.authorType === "bot");
      expect(midBots).toHaveLength(2);
      const [seg1Mid, seg2Mid] = midBots as [Message, Message];

      expect(seg1Mid.replyTo).toBe(user1.id);
      expect(seg1Mid.status).toBe("complete");
      const run1Mid = nativeRun(cardBlock(seg1Mid))!;
      expect(run1Mid).toBeDefined();
      expect(run1Mid.phase).toBe("done");
      expect(isRunActive(run1Mid.phase)).toBe(false);
      expect(run1Mid.endedAt).toBeDefined();
      expect(run1Mid.continuedInMessageId).toBe(seg2Mid.id);
      expect(run1Mid.count).toBe(1);
      expect(run1Mid.completed).toBe(1);
      expect(runAnswer(cardBlock(seg1Mid))).toBe("从前有一只橘猫，它每天在窗台晒太阳。");
      // Sealed mid-turn segment must not emit a premature reply-completed push notification.
      expect(classifyNotification(seg1Mid)).toBeUndefined();

      expect(seg2Mid.replyTo).toBe(steerUserMsg.id);
      expect(seg2Mid.status).toBe("streaming");
      const run2Mid = nativeRun(cardBlock(seg2Mid))!;
      expect(run2Mid).toBeDefined();
      expect(run2Mid.id).toBe(run1Mid.id);
      expect(isRunActive(run2Mid.phase)).toBe(true);
      expect(run2Mid.continuedInMessageId).toBeUndefined();
      expect(run2Mid.count).toBe(0);

      // Chronological timeline order: user1 -> seg1 -> steerUserMsg -> seg2.
      expect(midSnapshot.messages.map((m) => m.id)).toEqual([user1.id, seg1Mid.id, steerUserMsg.id, seg2Mid.id]);

      // Later events and final answer land in segment 2 only.
      const dogFile = path.join(workspace, "dog-note.txt");
      await writeFile(dogFile, "Golden retriever outline");
      await emitEvent({ type: "tool_use", toolUseId: "post_tool_1", toolName: "Read", toolInput: { file_path: "/notes/dogs.md" } });
      await emitEvent({ type: "tool_result", toolUseId: "post_tool_1", output: "dog outline" });
      await emitEvent({ type: "tool_use", toolUseId: "post_tool_2", toolName: "Bash", toolInput: { description: "Verify notes" } });
      await emitEvent({ type: "tool_result", toolUseId: "post_tool_2", output: "ok" });
      await emitEvent({ type: "assistant_text", text: "好的！改写金毛犬：小金每天叼着飞盘去草坪奔跑。", delta: true });
      await emitEvent({ type: "result", text: `好的！改写金毛犬：小金每天叼着飞盘去草坪奔跑。\n[send-file:${dogFile}]` });
      finishTurn(`好的！改写金毛犬：小金每天叼着飞盘去草坪奔跑。\n[send-file:${dogFile}]`);

      await expect.poll(async () => {
        const latest = await hub.store.messageForUser("owner", seg2Mid.id);
        return latest.status === "complete" && nativeRun(cardBlock(latest))?.phase === "done";
      }).toBe(true);
      await expect.poll(async () => await hub.store.pendingForBot("bot")).toEqual([]);

      const finalSnapshot = await hub.store.snapshot("owner", chat.id);
      const seg1Final = finalSnapshot.messages.find((m) => m.id === seg1Mid.id)!;
      const seg2Final = finalSnapshot.messages.find((m) => m.id === seg2Mid.id)!;
      const fileMsg = finalSnapshot.messages.find((m) => m.blocks.some((b) => b.type === "file"));

      // Segment 1 stayed untouched and calmly settled.
      expect(seg1Final).toEqual(seg1Mid);
      expect(runAnswer(cardBlock(seg1Final))).toBe("从前有一只橘猫，它每天在窗台晒太阳。");

      // Segment 2 has the post-steer process counts, journal, and final answer.
      const run2Final = nativeRun(cardBlock(seg2Final))!;
      expect(run2Final.phase).toBe("done");
      expect(run2Final.continuedInMessageId).toBeUndefined();
      expect(run2Final.count).toBe(2);
      expect(run2Final.completed).toBe(2);
      expect(run2Final.startedAt).toBeGreaterThanOrEqual(run1Mid.endedAt!);
      expect(runAnswer(cardBlock(seg2Final))).toBe("好的！改写金毛犬：小金每天叼着飞盘去草坪奔跑。");
      expect(classifyNotification(seg2Final)).toMatchObject({ kind: "answer" });
      expect(fileMsg?.replyTo).toBe(steerUserMsg.id);

      const journal = new RunJournal(hub.store);
      const j1 = await journal.read("owner", seg1Final.id, 0);
      const j2 = await journal.read("owner", seg2Final.id, 0);
      expect(j1.entries.filter((e) => e.kind === "tool").map((e) => e.callId)).toEqual(["pre_tool_1"]);
      expect(j2.entries.filter((e) => e.kind === "tool").map((e) => e.callId)).toEqual(["post_tool_1", "post_tool_2"]);
    } finally {
      finishTurn?.("");
      await worker.disconnect();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("handles two steers in one turn by producing 3 chained segments with distinct replyTo targets", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "steer-continuation-3seg-"));
    const stateDir = path.join(root, "bot");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "antigravity", approvalMode: "bypass", locale: "zh" }));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot','Agy','antigravity',?)", [hashSecret(secret)]);

    let emitEvent!: (event: EngineStreamEvent) => Promise<void>;
    let finishTurn!: (text: string) => void;
    let turnStarted!: () => void;
    const started = new Promise<void>((resolve) => { turnStarted = resolve; });
    // Simulate an Antigravity ACP-style adapter that accumulates turn.text across the whole turn.
    let accumulatedTurnText = "";

    const bridge: CoreBridgeLike = {
      supportsSteering: () => true,
      inFlightSendBehavior: () => "steer",
      steerActiveTurn: async () => true,
      handleAuthorizedMessage: async (turn) => {
        emitEvent = async (event) => {
          if (event.type === "assistant_text") accumulatedTurnText += event.text;
          await turn.onEngineEvent?.(event);
        };
        const waiter = waitTurnText(turn.abortSignal);
        finishTurn = waiter.finish;
        turnStarted();
        await waiter.promise;
        await turn.onEngineEvent?.({ type: "result", text: accumulatedTurnText.trim() });
        return { text: accumulatedTurnText.trim() } as Awaited<ReturnType<CoreBridgeLike["handleAuthorizedMessage"]>>;
      },
    };

    const worker = await attachGateway({
      stateDir,
      botId: "bot",
      secret,
      engine: "antigravity",
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(),
      bridge,
    });

    try {
      const { headers } = await setupOwner(hub);
      const chat = await hub.store.createConversation("owner", ["bot"], "Three Segments", "direct");
      const u1 = (await hub.store.sendMessage("owner", {
        conversationId: chat.id,
        clientMsgId: "u1",
        text: "第一段需求",
        attachments: [],
      })).message;

      await started;
      await emitEvent({ type: "assistant_text", text: "第一段输出内容。", delta: true });
      await expect.poll(async () =>
        (await hub.store.snapshot("owner", chat.id)).messages.some((m) => m.authorType === "bot" && JSON.stringify(m).includes("第一段输出内容")),
      ).toBe(true);

      const status1 = steerStatusSchema.parse(
        await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=bot`, { headers })).json(),
      );
      const u2 = messageSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({ botId: "bot", requestId: "s1", targetId: status1.targetId, text: "第二段插话" }),
      })).json());

      await emitEvent({ type: "tool_use", toolUseId: "seg2_tool", toolName: "Read", toolInput: { file_path: "/seg2.ts" } });
      await emitEvent({ type: "tool_result", toolUseId: "seg2_tool", output: "seg2" });
      await emitEvent({ type: "assistant_text", text: "第二段输出内容。", delta: true });

      const status2 = steerStatusSchema.parse(
        await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=bot`, { headers })).json(),
      );
      expect(status2.targetId).toBe(status1.targetId);

      const u3 = messageSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({ botId: "bot", requestId: "s2", targetId: status2.targetId, text: "第三段插话" }),
      })).json());

      await emitEvent({ type: "assistant_text", text: "第三段最终总结。", delta: true });
      finishTurn("done");

      await expect.poll(async () => await hub.store.pendingForBot("bot")).toEqual([]);
      const snapshot = await hub.store.snapshot("owner", chat.id);
      const botMessages = snapshot.messages.filter((m) => m.authorType === "bot");
      expect(botMessages).toHaveLength(3);
      const [b1, b2, b3] = botMessages as [Message, Message, Message];

      expect(snapshot.messages.map((m) => m.id)).toEqual([u1.id, b1.id, u2.id, b2.id, u3.id, b3.id]);
      expect([b1.replyTo, b2.replyTo, b3.replyTo]).toEqual([u1.id, u2.id, u3.id]);

      const r1 = nativeRun(cardBlock(b1))!;
      const r2 = nativeRun(cardBlock(b2))!;
      const r3 = nativeRun(cardBlock(b3))!;
      expect(r1).toMatchObject({ phase: "done", continuedInMessageId: b2.id, count: 0 });
      expect(r2).toMatchObject({ id: r1.id, phase: "done", continuedInMessageId: b3.id, count: 1, completed: 1 });
      expect(r3).toMatchObject({ id: r1.id, phase: "done", count: 0 });
      expect(r3.continuedInMessageId).toBeUndefined();

      // Accumulated turn.text from the adapter must NOT duplicate earlier segments in b3!
      expect(runAnswer(cardBlock(b1))).toBe("第一段输出内容。");
      expect(runAnswer(cardBlock(b2))).toBe("第二段输出内容。");
      expect(runAnswer(cardBlock(b3))).toBe("第三段最终总结。");
    } finally {
      finishTurn?.("");
      await worker.disconnect();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("targets the latest segment for turnStopImpact and stops the engine turn on turn.stop after a steer", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "steer-continuation-stop-"));
    const stateDir = path.join(root, "bot");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", approvalMode: "bypass", locale: "zh" }));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot','Coder','codex',?)", [hashSecret(secret)]);

    let emitEvent!: (event: EngineStreamEvent) => Promise<void>;
    let turnStarted!: () => void;
    let engineAborted = false;
    const started = new Promise<void>((resolve) => { turnStarted = resolve; });

    const bridge: CoreBridgeLike = {
      supportsSteering: () => true,
      inFlightSendBehavior: () => "steer",
      steerActiveTurn: async () => true,
      handleAuthorizedMessage: async (turn) => {
        emitEvent = async (event) => { await turn.onEngineEvent?.(event); };
        turnStarted();
        return await new Promise((_resolve, reject) => {
          const onAbort = () => {
            engineAborted = true;
            reject(new Error("Turn stopped by user"));
          };
          if (turn.abortSignal?.aborted) onAbort();
          else turn.abortSignal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const worker = await attachGateway({
      stateDir,
      botId: "bot",
      secret,
      engine: "codex",
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(),
      bridge,
    });
    let ownerPeer: ClientPeer | undefined;

    try {
      const { headers, peer } = await setupOwner(hub, true);
      ownerPeer = peer;
      const chat = await hub.store.createConversation("owner", ["bot"], "Stop After Steer", "direct");
      const u1 = (await hub.store.sendMessage("owner", {
        conversationId: chat.id,
        clientMsgId: "u1",
        text: "开始长任务",
        attachments: [],
      })).message;

      await started;
      await emitEvent({ type: "assistant_text", text: "第一段进行中……", delta: true });
      await expect.poll(async () =>
        (await hub.store.snapshot("owner", chat.id)).messages.filter((m) => m.authorType === "bot").length,
      ).toBe(1);

      const status = steerStatusSchema.parse(
        await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=bot`, { headers })).json(),
      );
      const u2 = messageSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({ botId: "bot", requestId: "steer_stop", targetId: status.targetId, text: "换个方向继续跑" }),
      })).json());

      await emitEvent({ type: "assistant_text", text: "第二段刚开始……", delta: true });
      await expect.poll(async () => {
        const bots = (await hub.store.snapshot("owner", chat.id)).messages.filter((m) => m.authorType === "bot");
        return bots.length === 2 && JSON.stringify(bots[1]).includes("第二段刚开始");
      }).toBe(true);

      const liveSnapshot = await hub.store.snapshot("owner", chat.id);
      const [b1Live, b2Live] = liveSnapshot.messages.filter((m) => m.authorType === "bot") as [Message, Message];
      const runId = nativeRun(cardBlock(b2Live))!.id;

      // Turn-stop targeting sees ONLY the latest segment (b2), never the sealed b1.
      const impact = turnStopImpact(liveSnapshot.messages, [{ id: "bot", engine: "codex" }], chat.id, "bot");
      expect(impact.identity).toBe(JSON.stringify([[b2Live.id, runId]]));

      // Send real client WebSocket turn.stop frame.
      peer!.send({ type: "turn.stop", conversationId: chat.id, botId: "bot" });

      await expect.poll(() => engineAborted).toBe(true);
      await expect.poll(async () => {
        const latestB2 = await hub.store.messageForUser("owner", b2Live.id);
        return latestB2.status === "complete" && nativeRun(cardBlock(latestB2))?.phase === "stopped";
      }).toBe(true);

      const b1AfterStop = await hub.store.messageForUser("owner", b1Live.id);
      const b2AfterStop = await hub.store.messageForUser("owner", b2Live.id);

      // Segment 1 stays calmly settled ("done"), NOT marked stopped or interrupted.
      expect(b1AfterStop.replyTo).toBe(u1.id);
      expect(b1AfterStop.status).toBe("complete");
      expect(nativeRun(cardBlock(b1AfterStop))).toMatchObject({
        phase: "done",
        continuedInMessageId: b2Live.id,
      });

      // Segment 2 reflects the stop.
      expect(b2AfterStop.replyTo).toBe(u2.id);
      expect(b2AfterStop.status).toBe("complete");
      expect(nativeRun(cardBlock(b2AfterStop))?.phase).toBe("stopped");
    } finally {
      ownerPeer?.ws.terminate();
      await worker.disconnect();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates no extra bot message when a steer is refused, and settles continuation segments on crash recovery", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "steer-continuation-refused-"));
    const stateDir = path.join(root, "bot");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "deepseek", approvalMode: "bypass", locale: "zh" }));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot','DSH','deepseek',?)", [hashSecret(secret)]);

    let emitEvent!: (event: EngineStreamEvent) => Promise<void>;
    let finishTurn!: (text: string) => void;
    let turnStarted!: () => void;
    let rejectSteer: "false" | "error" | "accept" = "false";
    const started = new Promise<void>((resolve) => { turnStarted = resolve; });

    const bridge: CoreBridgeLike = {
      supportsSteering: () => true,
      inFlightSendBehavior: () => "steer",
      steerActiveTurn: async () => {
        if (rejectSteer === "false") return false;
        if (rejectSteer === "error") throw new EngineSteeringRejectedError("not_ready");
        return true;
      },
      handleAuthorizedMessage: async (turn) => {
        emitEvent = async (event) => { await turn.onEngineEvent?.(event); };
        const waiter = waitTurnText(turn.abortSignal);
        finishTurn = waiter.finish;
        turnStarted();
        const text = await waiter.promise;
        return { text } as Awaited<ReturnType<CoreBridgeLike["handleAuthorizedMessage"]>>;
      },
    };

    const worker = await attachGateway({
      stateDir,
      botId: "bot",
      secret,
      engine: "deepseek",
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(),
      bridge,
    });

    try {
      const { headers } = await setupOwner(hub);
      const chat = await hub.store.createConversation("owner", ["bot"], "Refused Steer", "direct");
      const u1 = (await hub.store.sendMessage("owner", {
        conversationId: chat.id,
        clientMsgId: "u1",
        text: "主任务",
        attachments: [],
      })).message;

      await started;
      await emitEvent({ type: "assistant_text", text: "正在执行主任务。", delta: true });
      await expect.poll(async () =>
        (await hub.store.snapshot("owner", chat.id)).messages.filter((m) => m.authorType === "bot").length,
      ).toBe(1);

      const status = steerStatusSchema.parse(
        await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=bot`, { headers })).json(),
      );

      // 1) Engine returns false -> rejected, no new bot message.
      const refused1 = messageSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({ botId: "bot", requestId: "refused_1", targetId: status.targetId, text: "被拒插话 1" }),
      })).json());
      expect(refused1.blocks).toContainEqual(expect.objectContaining({ type: "steering", outcome: "rejected", reason: "not_ready" }));

      // 2) Engine throws EngineSteeringRejectedError -> rejected, no new bot message.
      rejectSteer = "error";
      const refused2 = messageSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({ botId: "bot", requestId: "refused_2", targetId: status.targetId, text: "被拒插话 2" }),
      })).json());
      expect(refused2.blocks).toContainEqual(expect.objectContaining({ type: "steering", outcome: "rejected", reason: "not_ready" }));

      // 3) Stale targetId -> rejected, no new bot message.
      const refused3 = messageSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({ botId: "bot", requestId: "refused_3", targetId: "stale_target", text: "过期插话" }),
      })).json());
      expect(refused3.blocks).toContainEqual(expect.objectContaining({ type: "steering", outcome: "rejected", reason: "stale" }));

      const botsAfterRefusals = (await hub.store.snapshot("owner", chat.id)).messages.filter((m) => m.authorType === "bot");
      expect(botsAfterRefusals).toHaveLength(1);
      expect(nativeRun(cardBlock(botsAfterRefusals[0]!))?.continuedInMessageId).toBeUndefined();

      // 4) Queue-to-steer conversion when accepted DOES split, and crash recovery preserves segment 1 while interrupting segment 2.
      rejectSteer = "accept";
      const queued = (await hub.store.sendMessage("owner", {
        conversationId: chat.id,
        clientMsgId: "q_steer",
        text: "从队列转入当前轮",
        attachments: [],
      })).message;
      const beforeQueue = promptQueueSnapshotSchema.parse(
        await (await fetch(`${hub.url}/api/conversations/${chat.id}/queue?botId=bot`, { headers })).json(),
      );
      const queueSteerRes = await fetch(`${hub.url}/api/conversations/${chat.id}/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          botId: "bot",
          requestId: "q_steer_req",
          revision: beforeQueue.revision,
          action: { type: "steer", messageId: queued.id, targetId: status.targetId },
        }),
      });
      expect(queueSteerRes.status).toBe(200);

      const botsAfterQueueSteer = (await hub.store.snapshot("owner", chat.id)).messages.filter((m) => m.authorType === "bot");
      expect(botsAfterQueueSteer).toHaveLength(2);
      const [seg1, seg2] = botsAfterQueueSteer as [Message, Message];
      expect(seg1.replyTo).toBe(u1.id);
      expect(nativeRun(cardBlock(seg1))?.continuedInMessageId).toBe(seg2.id);
      expect(seg2.replyTo).toBe(queued.id);

      // While u1 delivery is still pending, recoverOrphanRuns must NOT touch seg2 prematurely.
      await hub.store.recoverOrphanRuns("bot", Date.now() + 1_000);
      expect((await hub.store.messageForUser("owner", seg2.id)).status).toBe("streaming");

      // Simulate sudden worker loss while u1's delivery is still pending in Hub, then run failDelivery.
      await worker.disconnect();
      await hub.store.failDelivery("bot", u1.id, "interrupted");
      const seg1Recovered = await hub.store.messageForUser("owner", seg1.id);
      const seg2Recovered = await hub.store.messageForUser("owner", seg2.id);
      expect(seg1Recovered.status).toBe("complete");
      expect(nativeRun(cardBlock(seg1Recovered))).toMatchObject({ phase: "done", continuedInMessageId: seg2.id });
      expect(seg2Recovered.status).toBe("error");
      expect(nativeRun(cardBlock(seg2Recovered))?.phase).toBe("interrupted");
      expect(blocksText(seg1Recovered.blocks)).toContain("正在执行主任务。");
    } finally {
      finishTurn?.("");
      await worker.disconnect();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports Claude mode:message native-input steers, preserves in-flight tool receipts + approvals under segment 2, and seals empty thinking segments cleanly", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "steer-continuation-claude-"));
    const stateDir = path.join(root, "bot");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "claude", approvalMode: "normal", locale: "zh" }));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot','Claude','claude',?)", [hashSecret(secret)]);

    let emitEvent!: (event: EngineStreamEvent) => Promise<void>;
    let requestApproval!: () => Promise<unknown>;
    let finishTurn!: (text: string) => void;
    let turnStarted!: () => void;
    const started = new Promise<void>((resolve) => { turnStarted = resolve; });

    const bridge: CoreBridgeLike = {
      supportsSteering: () => true,
      inFlightSendBehavior: () => "steer",
      nativeInputCapability: async () => ({ sendNow: true, cancel: true, modelReceipt: true }),
      steerActiveTurn: async (input) => {
        input.nativeInput?.onProgress({ state: "queued" });
        return true;
      },
      handleAuthorizedMessage: async (turn) => {
        emitEvent = async (event) => { await turn.onEngineEvent?.(event); };
        requestApproval = async () => await turn.onApprovalRequest?.({
          engine: "claude",
          toolName: "Bash",
          toolInput: { command: "echo approved" },
        });
        const waiter = waitTurnText(turn.abortSignal);
        finishTurn = waiter.finish;
        turnStarted();
        const text = await waiter.promise;
        return { text } as Awaited<ReturnType<CoreBridgeLike["handleAuthorizedMessage"]>>;
      },
    };

    const worker = await attachGateway({
      stateDir,
      botId: "bot",
      secret,
      engine: "claude",
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(),
      bridge,
    });

    try {
      const { headers } = await setupOwner(hub);
      const chat = await hub.store.createConversation("owner", ["bot"], "Claude Native Steer", "direct");
      const u1 = (await hub.store.sendMessage("owner", {
        conversationId: chat.id,
        clientMsgId: "u1",
        text: "先思考并执行工具",
        attachments: [],
      })).message;

      await started;
      // Only thinking + an in-flight tool before the steer (no assistant prose yet).
      await emitEvent({ type: "thinking", text: "正在分析仓库……" });
      await emitEvent({ type: "tool_use", toolUseId: "cross_tool", toolName: "Bash", toolInput: { description: "Run check" } });
      await expect.poll(async () =>
        (await hub.store.snapshot("owner", chat.id)).messages.filter((m) => m.authorType === "bot").length,
      ).toBe(1);

      const status = steerStatusSchema.parse(
        await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=bot`, { headers })).json(),
      );
      const u2 = messageSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          botId: "bot",
          requestId: "claude_steer_1",
          targetId: status.targetId,
          mode: "message",
          text: "顺便跑一下审批测试",
        }),
      })).json());
      expect(u2.blocks).toContainEqual(expect.objectContaining({ type: "steering", mode: "message", outcome: "accepted" }));

      const midBots = (await hub.store.snapshot("owner", chat.id)).messages.filter((m) => m.authorType === "bot");
      expect(midBots).toHaveLength(2);
      const [b1, b2] = midBots as [Message, Message];
      expect(b1.replyTo).toBe(u1.id);
      expect(b2.replyTo).toBe(u2.id);
      // Empty thinking/tool-only sealed segment must NOT inject "_（无文本输出）_".
      expect(runAnswer(cardBlock(b1))).toBe("");
      expect(JSON.stringify(b1.blocks)).not.toContain("无文本输出");

      // In-flight tool finishes post-steer without toolName on tool_result -> carried over cleanly to b2's journal.
      await emitEvent({ type: "tool_result", toolUseId: "cross_tool", output: "check passed", exitCode: 0 });

      // Post-steer approval card also replies to u2 and sets b2 phase to waiting_approval.
      let approvalSettled = false;
      const pendingApproval = requestApproval().then(() => { approvalSettled = true; });
      await expect.poll(async () => {
        const snap = await hub.store.snapshot("owner", chat.id);
        const latestB2 = snap.messages.find((m) => m.id === b2.id)!;
        const approvalMsg = snap.messages.find((m) => m.authorType === "bot" && m.id !== b1.id && m.id !== b2.id);
        return nativeRun(cardBlock(latestB2))?.phase === "waiting_approval" && approvalMsg?.replyTo === u2.id;
      }).toBe(true);

      // Steer 2 while repeating identical sentence in single-message engine -> kept intact, not stripped!
      await emitEvent({ type: "assistant_text", text: "同一句话。", delta: false });
      const status2 = steerStatusSchema.parse(
        await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=bot`, { headers })).json(),
      );
      const u3 = messageSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          botId: "bot",
          requestId: "claude_steer_2",
          targetId: status2.targetId,
          mode: "message",
          text: "再说一遍同一句话",
        }),
      })).json());
      await emitEvent({ type: "assistant_text", text: "同一句话。", delta: false });
      // The steers themselves never settle the pending approval.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(approvalSettled).toBe(false);
      finishTurn("同一句话。");

      await expect.poll(async () => {
        const snap = await hub.store.snapshot("owner", chat.id);
        const b3 = snap.messages.find((m) => m.authorType === "bot" && m.replyTo === u3.id);
        return b3?.status === "complete" && runAnswer(cardBlock(b3)) === "同一句话。";
      }).toBe(true);
      // Approvals never expire (X1): once the engine turn itself has ended, a still-open
      // approval is marked engine-abandoned (retryable) instead of dangling forever.
      await expect.poll(() => approvalSettled).toBe(true);
      void pendingApproval.catch(() => undefined);

      const journal = new RunJournal(hub.store);
      const j2 = await journal.read("owner", b2.id, 0);
      expect(j2.entries).toContainEqual(expect.objectContaining({
        kind: "tool",
        callId: "cross_tool",
        name: "Bash",
        status: "done",
        output: "check passed",
      }));
    } finally {
      finishTurn?.("");
      await worker.disconnect();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
