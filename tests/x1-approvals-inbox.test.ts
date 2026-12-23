import { spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  INBOX_CHANGED_EVENT,
  INBOX_PATH,
  inboxResponseSchema,
} from "../src/client-protocol/inbox.js";
import {
  PROJECT_HUMAN_DECISION_ERROR,
  projectBotCommandSchema,
  projectFlowCommandSchema,
  projectFlowSchema,
  projectFlowsSchema,
  projectGraphSchema,
} from "../src/client-protocol/projects.js";
import type { EngineApprovalRequest } from "../src/codex/adapter.js";
import {
  resolveClaudePermissionMcpServerInvocation,
  startClaudePermissionHookServer,
} from "../src/codex/claude-permission-hook.js";
import { handleCoreCardAction, requestCoreApproval } from "../src/core/card-actions.js";
import { renderCoreApprovalCard } from "../src/core/card-renderer.js";
import { withChannelProfile } from "../src/core/channel-profile.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike, CoreChannelLike } from "../src/core/types.js";
import { translateCard } from "../src/gateway/card-translator.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { AGENT_WORKFLOW_STEP_DEADLINE_MS, AgentWorkflows } from "../src/hub/agent-workflow.js";
import { deviceProof } from "../src/hub/auth.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages, messageHostId } from "../src/hub/bot-messages.js";
import { HubInbox, INBOX_FAILED_LIMIT, INBOX_PENDING_LIMIT, INBOX_RESULTS_LIMIT } from "../src/hub/inbox.js";
import { PROJECT_REVIEW_TIMEOUT_MS } from "../src/hub/project-review.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { confirmedDecision } from "./helpers/project-confirmation.js";
import { signedDeviceAction } from "./helpers/device-actions.js";
import { childProcessTestEnv } from "./helpers/temp-files.js";

function makeFakeCoreChannel(overrides: Partial<CoreChannelLike> = {}) {
  const cards = new Map<string, Record<string, unknown>>();
  let seq = 0;
  const send = vi.fn<CoreChannelLike["send"]>(async (_chatId, payload) => {
    const id = `msg_card_${++seq}`;
    if (payload && typeof payload === "object" && "card" in payload && payload.card && typeof payload.card === "object") {
      cards.set(id, payload.card as Record<string, unknown>);
    }
    return { messageId: id };
  });
  const updateCard = vi.fn<NonNullable<CoreChannelLike["updateCard"]>>(async (messageId, card) => {
    cards.set(messageId, card);
  });
  const managedSend = vi.fn(async (_chatId: string, card: Record<string, unknown>) => {
    const messageId = `msg_mc_${++seq}`;
    cards.set(messageId, card);
    return { messageId, cardId: `card_${seq}`, sequence: 0, native: true };
  });
  const managedUpdate = vi.fn(async (handle: { messageId: string; sequence: number }, card: Record<string, unknown>) => {
    handle.sequence += 1;
    cards.set(handle.messageId, card);
    return true;
  });
  const channel: CoreChannelLike = {
    profile: "gateway",
    send,
    stream: vi.fn(async () => ({ update: async () => undefined, finish: async () => undefined })),
    downloadResource: vi.fn(async () => ({ data: Buffer.alloc(0) })),
    updateCard,
    managedCards: {
      send: managedSend,
      update: managedUpdate,
      updateElement: vi.fn(async () => true),
    },
    ...overrides,
  };
  return { channel, cards, send, updateCard, managedSend, managedUpdate };
}

async function pairHumanDevice(
  server: HubServer,
  deviceId: string,
  userId = "owner",
  approver?: { token: string; keys: ReturnType<typeof generateKeyPairSync> },
) {
  const keys = generateKeyPairSync("ed25519");
  const nonce = randomBytes(32).toString("base64url");
  const pair = await server.auth.pair(
    {
      deviceId,
      name: `Device ${deviceId}`,
      platform: "ios",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    },
    deviceId,
  );
  if (userId === "owner") {
    await server.auth.approveLocalDesktop(pair.code);
  } else {
    const sponsor = approver ?? (await pairHumanDevice(server, `sponsor_${deviceId}`));
    const session = await server.auth.authorize(sponsor.token);
    const { proof } = await signedDeviceAction(server.url, sponsor.token, sponsor.keys.privateKey, {
      operation: "approve",
      target: pair.code,
    });
    await server.auth.approve(pair.code, "owner", userId, session, proof);
  }
  const challenge = await server.auth.challenge(deviceId, deviceId, nonce, deviceId);
  const signature = sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64");
  const session = await server.auth.authenticate(deviceId, signature);
  return { deviceId, keys, token: session.token };
}

async function connectOwnerWs(url: string, device: { deviceId: string; keys: ReturnType<typeof generateKeyPairSync> }) {
  const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws");
  const nonce = randomBytes(32).toString("base64url");
  const frames: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("ws_connect_timeout"));
    }, 8000);
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          v: 1,
          type: "hello",
          deviceId: device.deviceId,
          nonce,
          protocolVersions: [1],
          capabilities: [],
          cursors: {},
        }),
      );
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      frames.push(msg);
      if (msg.type === "challenge") {
        const sig = sign(null, deviceProof(device.deviceId, String(msg.nonce), nonce), device.keys.privateKey).toString("base64");
        ws.send(JSON.stringify({ v: 1, type: "auth", signature: sig }));
      } else if (msg.type === "sync.complete") {
        clearTimeout(timer);
        resolve();
      } else if (msg.type === "error") {
        clearTimeout(timer);
        reject(new Error(`ws_error:${String(msg.code)}`));
      }
    });
  });
  return {
    ws,
    frames,
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once("close", () => resolve());
        ws.close();
      }),
  };
}

describe("X1: non-expiring approvals, engine-abandoned recovery, human gates without deadlines, and durable /api/inbox", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("waits well beyond 29 minutes for owner tool approvals without auto-denying", async () => {
    vi.useFakeTimers();
    const { channel, cards, send, managedUpdate } = makeFakeCoreChannel();
    const runtime = createCoreServiceRuntime();
    const abortController = new AbortController();

    let settled = false;
    const pending = withChannelProfile("gateway", () =>
      requestCoreApproval({
        channel,
        runtime,
        chatId: "conv_1",
        conversationKey: "lark:conv_1",
        replyTo: "msg_user_1",
        abortSignal: abortController.signal,
        request: {
          engine: "claude",
          toolName: "Bash",
          toolInput: { command: "git status" },
          approvalScopes: { once: "once", session: "turn" },
        },
      }),
    ).then((res) => {
      settled = true;
      return res;
    });

    const requestId = [...runtime.pendingApprovals.keys()][0]!;
    await vi.waitFor(() => {
      expect(runtime.pendingApprovals.get(requestId)?.managedCard).toBeTruthy();
    });

    // Advance 3 hours (>> old 29-min CORE_APPROVAL_TIMEOUT_MS).
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    expect(settled).toBe(false);
    expect(runtime.pendingApprovals.has(requestId)).toBe(true);
    expect(managedUpdate).not.toHaveBeenCalled();
    expect(JSON.stringify([...cards.values()])).not.toContain("已过期");
    expect(JSON.stringify(send.mock.calls)).not.toContain("已过期");

    const cardMessageId = runtime.pendingApprovals.get(requestId)!.managedCard!.messageId;
    await withChannelProfile("gateway", () =>
      handleCoreCardAction({
        channel,
        runtime,
        event: {
          chatId: "conv_1",
          messageId: cardMessageId,
          operator: { openId: "gwuser_owner" },
          decisionActor: { userId: "owner", role: "owner", deviceId: "phone_1", interactiveDecision: true },
          action: {
            value: { cctb_lark: "approval", requestId, decision: "allow_once" },
          },
        },
      }),
    );

    await expect(pending).resolves.toEqual({ behavior: "allow", scope: "once" });
    expect(runtime.pendingApprovals.has(requestId)).toBe(false);
  });

  it("marks engine-abandoned approvals and questions without denying, and re-issues or continues when answered", async () => {
    const tempStateDir = await mkdtemp(path.join(os.tmpdir(), "x1-abandoned-"));
    try {
      const { channel, cards } = makeFakeCoreChannel({
        fetchMessage: vi.fn(async (messageId: string) => ({
          messageId,
          senderId: "owner",
          senderName: "Owner",
          content: JSON.stringify({ text: "请帮我检查部署脚本并执行预检" }),
          messageType: "text",
          createTime: "1700000000000",
        })),
      });
      const bridgeRuns: Array<{ prompt: string; chatId: number }> = [];
      const bridge: CoreBridgeLike = {
        handleAuthorizedMessage: vi.fn(async (runInput) => {
          bridgeRuns.push({ prompt: runInput.text, chatId: runInput.chatId });
          return "重新发起后已完成预检";
        }),
      };
      const runtime = createCoreServiceRuntime();
      const userAbort = new AbortController();
      const engineAbort = new AbortController();

      // 1. Tool approval abandoned by engine (user did NOT stop).
      const pendingApproval = withChannelProfile("gateway", () =>
        requestCoreApproval({
          channel,
          runtime,
          chatId: "conv_abandoned",
          conversationKey: "lark:conv_abandoned",
          replyTo: "msg_orig_prompt",
          abortSignal: userAbort.signal,
          engineAbortSignal: engineAbort.signal,
          request: {
            engine: "codex",
            toolName: "Bash",
            toolInput: { command: "./scripts/preflight.sh" },
          },
        }),
      );
      const approvalReqId = [...runtime.pendingApprovals.keys()][0]!;
      await vi.waitFor(() => {
        expect(runtime.pendingApprovals.get(approvalReqId)?.managedCard).toBeTruthy();
      });
      const approvalCardMsgId = runtime.pendingApprovals.get(approvalReqId)!.managedCard!.messageId;

      // Engine gives up waiting while user turn was not stopped.
      engineAbort.abort(new Error("engine_stream_closed"));
      await expect(pendingApproval).resolves.toEqual({ behavior: "deny" });

      await vi.waitFor(() => {
        const cardJson = JSON.stringify(cards.get(approvalCardMsgId));
        expect(cardJson).toContain("引擎已放弃等待，回复后会重新发起");
        expect(cardJson).not.toContain("已拒绝");
        expect(cardJson).toContain("approval_retry");
      });
      expect(cards.get(approvalCardMsgId)?.appApproval).toMatchObject({
        requestId: approvalReqId,
        kind: "approval",
        state: "engine_abandoned",
        replyTo: "msg_orig_prompt",
      });
      expect(runtime.abandonedApprovals.has(approvalReqId)).toBe(true);

      // Clicking one-click retry ("重新发起") re-sends the original prompt to the Bot!
      await withChannelProfile("gateway", () =>
        handleCoreCardAction({
          channel,
          bridge,
          runtime,
          stateDir: tempStateDir,
          event: {
            chatId: "conv_abandoned",
            messageId: approvalCardMsgId,
            operator: { openId: "gwuser_owner" },
            decisionActor: { userId: "owner", role: "owner", deviceId: "phone_1", interactiveDecision: true },
            action: {
              value: { cctb_lark: "approval_retry", requestId: approvalReqId, replyTo: "msg_orig_prompt" },
            },
          },
        }),
      );

      await vi.waitFor(() => {
        expect(bridgeRuns).toHaveLength(1);
      });
      expect(bridgeRuns[0]!.prompt).toBe("请帮我检查部署脚本并执行预检");
      expect(cards.get(approvalCardMsgId)?.appApproval).toMatchObject({
        requestId: approvalReqId,
        state: "answered",
      });

      // 2. AskUserQuestion abandoned by engine -> submitting the answer continues with User answers!
      const engineAbortQ = new AbortController();
      const pendingQuestion = withChannelProfile("gateway", () =>
        requestCoreApproval({
          channel,
          runtime,
          chatId: "conv_abandoned",
          conversationKey: "lark:conv_abandoned",
          replyTo: "msg_orig_prompt",
          abortSignal: userAbort.signal,
          engineAbortSignal: engineAbortQ.signal,
          request: {
            engine: "claude",
            toolName: "AskUserQuestion",
            toolInput: {
              questions: [
                {
                  question: "目标环境是哪个？",
                  header: "环境",
                  multiSelect: false,
                  options: [{ label: "staging" }, { label: "prod" }],
                },
              ],
            },
          } satisfies EngineApprovalRequest,
        }),
      );
      const questionReqId = [...runtime.pendingApprovals.keys()][0]!;
      await vi.waitFor(() => {
        expect(runtime.pendingApprovals.get(questionReqId)?.managedCard).toBeTruthy();
      });
      const questionCardMsgId = runtime.pendingApprovals.get(questionReqId)!.managedCard!.messageId;

      engineAbortQ.abort(new Error("engine_exited"));
      await expect(pendingQuestion).resolves.toEqual({ behavior: "deny" });
      await vi.waitFor(() => {
        expect(JSON.stringify(cards.get(questionCardMsgId))).toContain("引擎已放弃等待，回复后会重新发起");
      });

      await withChannelProfile("gateway", () =>
        handleCoreCardAction({
          channel,
          bridge,
          runtime,
          stateDir: tempStateDir,
          event: {
            chatId: "conv_abandoned",
            messageId: questionCardMsgId,
            operator: { openId: "gwuser_owner" },
            decisionActor: { userId: "owner", role: "owner", deviceId: "phone_1", interactiveDecision: true },
            action: {
              value: { cctb_lark: "ask_user_question", action: "form_submit", requestId: questionReqId },
              form_value: { q0: "0" },
            },
          },
        }),
      );

      await vi.waitFor(() => {
        expect(bridgeRuns).toHaveLength(2);
        expect(runtime.activeRuns.size).toBe(0);
      });
      expect(bridgeRuns[1]!.prompt).toContain("User answers:");
      expect(bridgeRuns[1]!.prompt).toContain("staging");
      expect(cards.get(questionCardMsgId)?.appApproval).toMatchObject({
        requestId: questionReqId,
        kind: "question",
        state: "answered",
      });
    } finally {
      await rm(tempStateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("streams keep-alive heartbeats across the Claude permission MCP bridge and aborts immediately on client disconnect", async () => {
    let resolveHookDecision!: (decision: { behavior: "allow"; scope: "once" }) => void;
    let hookAborted = false;
    let markHookEntered!: () => void;
    const hookEntered = new Promise<void>((resolve) => {
      markHookEntered = resolve;
    });

    const server = await startClaudePermissionHookServer(
      (request) =>
        new Promise((resolve) => {
          request.abortSignal?.addEventListener(
            "abort",
            () => {
              hookAborted = true;
              resolve({ behavior: "deny" });
            },
            { once: true },
          );
          markHookEntered();
          resolveHookDecision = resolve;
        }),
    );

    const invocation = resolveClaudePermissionMcpServerInvocation();
    const child = spawn(invocation.command, invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: childProcessTestEnv({
        ...process.env,
        CCTB_CLAUDE_APPROVAL_URL: server.url,
      }),
    });

    try {
      const mcpResponse = new Promise<Record<string, unknown>>((resolve, reject) => {
        let buffer = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          buffer += chunk;
          const line = buffer.split(/\r?\n/).find((v) => v.trim());
          if (line) {
            try {
              resolve(JSON.parse(line) as Record<string, unknown>);
            } catch (err) {
              reject(err);
            }
          }
        });
        child.once("error", reject);
      });

      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "approve",
            arguments: { tool_name: "Bash", input: { command: "echo hi" } },
          },
        }) + "\n",
      );

      await hookEntered;
      resolveHookDecision({ behavior: "allow", scope: "once" });
      await expect(mcpResponse).resolves.toMatchObject({
        result: {
          content: [{ type: "text", text: expect.stringContaining('"behavior":"allow"') }],
        },
      });
      expect(hookAborted).toBe(false);

      // Now verify premature HTTP client disconnect aborts request.abortSignal on the hook server.
      let secondSignal: AbortSignal | undefined;
      let markSecondEntered!: () => void;
      const secondEntered = new Promise<void>((resolve) => {
        markSecondEntered = resolve;
      });
      const server2 = await startClaudePermissionHookServer(
        (req) =>
          new Promise((resolve) => {
            secondSignal = req.abortSignal;
            req.abortSignal?.addEventListener("abort", () => resolve({ behavior: "deny" }), { once: true });
            markSecondEntered();
          }),
      );
      try {
        const target = new URL(server2.url);
        const rawReq = http.request({
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        rawReq.on("error", () => undefined);
        rawReq.write(JSON.stringify({ tool_name: "Write", input: { file_path: "/tmp/a" } }));
        rawReq.end();

        await secondEntered;
        expect(secondSignal?.aborted).toBe(false);
        rawReq.destroy();
        await vi.waitFor(() => {
          expect(secondSignal?.aborted).toBe(true);
        });
      } finally {
        await server2.close();
      }
    } finally {
      child.kill();
      await server.close();
    }
  });

  it("keeps G7 120s reviewer escalation timeout, never times out human workflow gates or worker attention cards, serves /api/inbox, and persists across restarts", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "x1-hub-inbox-"));
    const workspace = path.join(root, "work");
    const stateDir = path.join(root, "host");
    await mkdir(workspace);

    vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
    vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
    vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async (id) => ({
      id,
      available: true,
      answered: true,
      readAt: Date.now(),
      defaultModel: "",
      defaultEffort: "",
      models: [
        { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
        { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
      ],
      catalogStatus: "ready",
    }));

    await mkdir(stateDir, { recursive: true });
    vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});

    let hub: HubServer | undefined = await HubServer.start({
      stateDir,
      managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } },
    });
    const guard = async () => {};

    try {
      const human = await pairHumanDevice(hub, "phone_owner_x1");
      const ownerWs = await connectOwnerWs(hub.url, human);

      // 1. Create a project with G7 auto reviewer + a gated Publisher worker.
      const manager = hub["botManager"]!;
      let project = await hub.projects.create(
        "owner",
        { requestId: "prj_x1", name: "X1 Project", engine: "codex", folders: [workspace] },
        manager,
        guard,
      );
      project = await hub.projects.worker(
        "owner",
        project,
        projectBotCommandSchema.parse({
          action: "create",
          requestId: "w_publisher",
          name: "Publisher",
          approval: true,
          settings: { engine: "codex", model: "", effort: "", permission: "normal" },
        }),
        manager,
        guard,
      );
      const publisherId = project.workers!.find((w) => w.name === "Publisher")!.id;
      const graph = projectGraphSchema.parse({
        nodes: [{ id: "publish", title: "发布版本", botId: publisherId, gate: true, x: 0, y: 0 }],
        edges: [],
      });

      const host = messageHostId(hub.auth.publicKey);
      let now = 100_000;
      const workerConv = await hub.store.createConversation("owner", [publisherId], "Worker Node", "c_worker_node", {
        origin: "project-node",
      });
      let workerCardPublished: { id: string; version: number; createdAt: number } | undefined;
      let workerCompleted = false;

      vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(
        async (_owner, _chat, input) =>
          ({
            conversationId: input.targetBotId === publisherId ? workerConv.id : `conv_${input.targetBotId}`,
            requestId: input.requestId,
            hostId: host,
            hostName: "local",
            botId: input.targetBotId,
            botName: "Bot",
            conversationName: "Task",
            messageId: `msg_${input.requestId}`,
            duplicate: false,
            status: "queued",
          }) as never,
      );
      vi.spyOn(BotMessages.prototype, "interruptHandoff").mockImplementation(async () => ({ interrupted: true }) as never);
      vi.spyOn(BotMessages.prototype, "waitHandoff").mockImplementation(async (_owner, _chat, identity) => {
        if (identity.requestId.startsWith("handoff_review_")) {
          // Simulate a hung AI reviewer so G7's 120s timeout fires and escalates to human!
          return { status: "pending", text: "" } as never;
        }
        if (!workerCompleted) {
          return {
            status: "pending",
            text: "",
            ...(workerCardPublished
              ? {
                attention: {
                  messageId: workerCardPublished.id,
                  version: workerCardPublished.version,
                  createdAt: workerCardPublished.createdAt,
                },
              }
              : {}),
          } as never;
        }
        return { status: "completed", text: "发布完成" } as never;
      });

      let workflows = new AgentWorkflows(hub.store, hub.botMessages, guard, () => now, undefined, () => hub?.notifyInboxChanged(), stateDir);
      const latestProject = await hub.projects.get("owner", project.id, guard);
      const startedRun = projectFlowSchema.parse(
        await workflows.projectRuns(
          "owner",
          latestProject,
          guard,
          host,
          projectFlowCommandSchema.parse({
            action: "start",
            requestId: "run_x1_gate",
            name: "发布流水线",
            text: "执行生产发布",
            graph,
            steps: [{ instruction: "执行发布脚本" }],
          }),
        ),
      );

      // Tick 1: enters gate review (pending G7 AI reviewer). While G7 reviewer is within 120s, human inbox does NOT show it yet.
      await workflows.tick();
      const inboxDuringAiReview = inboxResponseSchema.parse(
        await (
          await fetch(`${hub.url}${INBOX_PATH}`, {
            headers: { authorization: `Bearer ${human.token}` },
          })
        ).json(),
      );
      expect(inboxDuringAiReview.items.filter((i) => i.source.runId === startedRun.id)).toHaveLength(0);

      // Advance past G7's 120s AI reviewer timeout -> escalates to human!
      now += PROJECT_REVIEW_TIMEOUT_MS + 1_000;
      await workflows.tick();

      const statusAfterReviewerTimeout = async () => {
        const p = await hub!.projects.get("owner", project.id, guard);
        return projectFlowsSchema.parse(await workflows.projectRuns("owner", p, guard, host)).items.find((i) => i.id === startedRun.id)!;
      };
      expect(await statusAfterReviewerTimeout()).toMatchObject({
        state: "paused",
        issue: "approval_required",
        progress: [{ state: "approval", review: { state: "escalate" } }],
      });

      now += AGENT_WORKFLOW_STEP_DEADLINE_MS * 2;
      await workflows.tick();
      expect(await statusAfterReviewerTimeout()).toMatchObject({
        state: "paused",
        issue: "approval_required",
        progress: [{ state: "approval", review: { state: "escalate" } }],
      });

      // 2. Populate direct chat abandoned card (from a prior crashed worker turn), live approval card, live question card, failed runs, and unread results.
      const directChat = await hub.store.createConversation("owner", [publisherId], "日常运维会话", "c_direct_x1");
      const { message: crashedTurnPrompt } = await hub.store.sendMessage("owner", {
        conversationId: directChat.id,
        clientMsgId: "cm_user_orphan",
        text: "早期配置变更",
        attachments: [],
      });

      // Orphaned card from a crashed worker (oldest: createdAt 5_000) -> recoverOrphanRuns transitions it to engine_abandoned!
      const orphanRaw = withChannelProfile("gateway", () =>
        renderCoreApprovalCard({
          requestId: "req_orphan_1",
          toolName: "Write",
          toolInput: { file_path: "/etc/hosts" },
          appApproval: {
            version: 1,
            requestId: "req_orphan_1",
            kind: "approval",
            state: "pending",
            title: "请求审批：Write",
            detail: "Write: /etc/hosts",
            toolName: "Write",
            replyTo: crashedTurnPrompt.id,
            createdAt: 5_000,
          },
        }),
      );
      const orphanMsg = await hub.store.publishBotMessage(publisherId, {
        id: "msg_orphan_card_1",
        conversationId: directChat.id,
        replyTo: crashedTurnPrompt.id,
        blocks: [translateCard(orphanRaw)],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [5_000, orphanMsg.id]);
      await hub.store.db.run("UPDATE deliveries SET status='acked' WHERE message_id=?", [crashedTurnPrompt.id]);
      await hub.store.recoverOrphanRuns(publisherId, 8_000);

      const { message: userPrompt } = await hub.store.sendMessage("owner", {
        conversationId: directChat.id,
        clientMsgId: "cm_user_1",
        text: "部署预检",
        attachments: [],
      });

      // Live approval card (createdAt 10_000)
      const approvalRaw = withChannelProfile("gateway", () =>
        renderCoreApprovalCard({
          requestId: "req_chat_approve_1",
          toolName: "Bash",
          toolInput: { command: "kubectl get pods" },
          appApproval: {
            version: 1,
            requestId: "req_chat_approve_1",
            kind: "approval",
            state: "pending",
            title: "请求审批：Bash",
            detail: "Bash: kubectl get pods",
            toolName: "Bash",
            replyTo: userPrompt.id,
            createdAt: 10_000,
          },
        }),
      );
      const approvalMsg = await hub.store.publishBotMessage(publisherId, {
        id: "msg_approve_card_1",
        conversationId: directChat.id,
        replyTo: userPrompt.id,
        blocks: [translateCard(approvalRaw)],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [10_000, approvalMsg.id]);

      // Live question card (createdAt 20_000)
      const questionCardBlock = translateCard({
        schema: "2.0",
        appApproval: {
          version: 1,
          requestId: "req_chat_question_1",
          kind: "question",
          state: "pending",
          title: "选择发布区域",
          detail: "希望先发布哪个区域？",
          replyTo: userPrompt.id,
          createdAt: 20_000,
        },
        header: { title: { tag: "plain_text", content: "选择发布区域" } },
        body: {
          direction: "vertical",
          elements: [
            { tag: "markdown", content: "**区域**\n希望先发布哪个区域？" },
            {
              tag: "form",
              name: "ask_user_question_form",
              tarocub_questions: {
                requestId: "req_chat_question_1",
                questions: [
                  {
                    question: "希望先发布哪个区域？",
                    header: "区域",
                    multiSelect: false,
                    required: true,
                    allowFreeText: true,
                    options: [{ label: "cn-east" }, { label: "us-west" }],
                  },
                ],
              },
              elements: [
                {
                  tag: "button",
                  element_id: "ask_submit_btn",
                  name: "ask_user_question_submit",
                  type: "primary",
                  form_action_type: "submit",
                  text: { tag: "plain_text", content: "提交答案" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { cctb_lark: "ask_user_question", action: "form_submit", requestId: "req_chat_question_1" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      const questionMsg = await hub.store.publishBotMessage(publisherId, {
        id: "msg_question_card_1",
        conversationId: directChat.id,
        replyTo: userPrompt.id,
        blocks: [questionCardBlock],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [20_000, questionMsg.id]);

      // Failed bot messages (timestamps 400_000 and 500_000 -> recent first: 500_000 then 400_000)
      const failChat = await hub.store.createConversation("owner", [publisherId], "失败会话", "c_fail_x1");
      const failOld = await hub.store.publishBotMessage(publisherId, {
        id: "msg_fail_old",
        conversationId: failChat.id,
        status: "error",
        blocks: [{ type: "text", text: "旧的构建失败" }],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [400_000, failOld.id]);
      const failNew = await hub.store.publishBotMessage(publisherId, {
        id: "msg_fail_new",
        conversationId: failChat.id,
        status: "error",
        blocks: [{ type: "text", text: "新的构建失败" }],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [500_000, failNew.id]);

      // Unread completed results (timestamps 600_000 and 700_000 -> recent first: 700_000 then 600_000)
      const resultChat = await hub.store.createConversation("owner", [publisherId], "结果会话", "c_res_x1");
      const resOld = await hub.store.publishBotMessage(publisherId, {
        id: "msg_res_old",
        conversationId: resultChat.id,
        status: "complete",
        blocks: [{ type: "text", text: "阶段一巡检报告已完成" }],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [600_000, resOld.id]);
      const resNew = await hub.store.publishBotMessage(publisherId, {
        id: "msg_res_new",
        conversationId: resultChat.id,
        status: "complete",
        blocks: [{ type: "text", text: "阶段二巡检报告已完成" }],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [700_000, resNew.id]);

      // Verify inbox.changed WS sync event was pushed to connected owner device!
      await vi.waitFor(() => {
        expect(ownerWs.frames.some((f) => f.type === INBOX_CHANGED_EVENT)).toBe(true);
      });

      // 3. Verify GET /api/inbox ordering:
      // Section 1: pending/engine_abandoned decisions OLDEST FIRST (5_000, 10_000, 20_000, 100_000)
      // Section 2: failed runs RECENT FIRST (500_000, 400_000)
      // Section 3: unread results RECENT FIRST (700_000, 600_000)
      const inboxRes = await fetch(`${hub.url}${INBOX_PATH}`, {
        headers: { authorization: `Bearer ${human.token}` },
      });
      expect(inboxRes.status).toBe(200);
      const rawInbox = await inboxRes.json();
      const inboxBody = inboxResponseSchema.parse(rawInbox);
      expect(rawInbox).toEqual(inboxBody);
      expect(inboxBody.items.map((item) => [item.id, item.kind, item.state])).toEqual([
        [`card:${directChat.id}:req_orphan_1`, "approval", "engine_abandoned"],
        [`card:${directChat.id}:req_chat_approve_1`, "approval", "pending"],
        [`card:${directChat.id}:req_chat_question_1`, "question", "pending"],
        [`gate:${project.id}:${startedRun.id}:publish:0`, "review_escalation", "pending"],
        ["failed:msg:msg_fail_new", "failed_run", "pending"],
        ["failed:msg:msg_fail_old", "failed_run", "pending"],
        ["result:msg:msg_res_new", "result", "pending"],
        ["result:msg:msg_res_old", "result", "pending"],
      ]);

      const sectionIndex = (kind: string) => (kind === "failed_run" ? 1 : kind === "result" ? 2 : 0);
      const sections = inboxBody.items.map((item) => sectionIndex(item.kind));
      expect(sections).toEqual([...sections].sort((a, b) => a - b));
      const decisionItems = inboxBody.items.filter((i) => sectionIndex(i.kind) === 0);
      expect(decisionItems.map((i) => i.createdAt)).toEqual([5_000, 10_000, 20_000, 100_000]);
      const failedItems = inboxBody.items.filter((i) => i.kind === "failed_run");
      expect(failedItems.slice(0, 2).map((i) => i.id)).toEqual(["failed:msg:msg_fail_new", "failed:msg:msg_fail_old"]);
      const resultItems = inboxBody.items.filter((i) => i.kind === "result" && i.source.conversationId === resultChat.id);
      expect(resultItems.map((i) => i.id)).toEqual(["result:msg:msg_res_new", "result:msg:msg_res_old"]);

      // 4. Verify per-section caps.
      expect(INBOX_PENDING_LIMIT).toBe(25);
      expect(INBOX_FAILED_LIMIT).toBe(25);
      expect(INBOX_RESULTS_LIMIT).toBe(25);
      const capped = await new HubInbox(hub.store, stateDir).getInbox("owner", undefined, {
        pending: 2,
        failed: 1,
        results: 1,
      });
      expect(capped.items).toHaveLength(4);
      expect(capped.items.map((i) => i.id)).toEqual([
        `card:${directChat.id}:req_orphan_1`,
        `card:${directChat.id}:req_chat_approve_1`,
        "failed:msg:msg_fail_new",
        "result:msg:msg_res_new",
      ]);

      // 5. Verify owner-only access & Bot provenance / CLI rejection.
      const unauthRes = await fetch(`${hub.url}${INBOX_PATH}`);
      expect(unauthRes.status).toBe(401);

      const botProvInboxRes = await fetch(`${hub.url}${INBOX_PATH}`, {
        headers: {
          authorization: `Bearer ${human.token}`,
          "x-tarobot-context-message": "msg_bot_turn_1",
        },
      });
      expect(botProvInboxRes.status).toBe(403);
      expect(await botProvInboxRes.json()).toEqual({ error: PROJECT_HUMAN_DECISION_ERROR });

      // Create a non-owner member session and verify 403 owner_required on GET /api/inbox.
      await hub.store.db.run("INSERT INTO users(id, name, role) VALUES('member_1', 'Member', 'member')");
      const memberDevice = await pairHumanDevice(hub, "dev_member_1", "member_1", human);
      const memberInboxRes = await fetch(`${hub.url}${INBOX_PATH}`, {
        headers: { authorization: `Bearer ${memberDevice.token}` },
      });
      expect(memberInboxRes.status).toBe(403);

      // Verify CLI controller (`cli_*`) and Bot provenance CANNOT answer inbox card action endpoints!
      const approveAction = decisionItems.find((i) => i.id.endsWith("req_chat_approve_1"))!.actions!.find((a) => a.kind === "approve")!;
      const closeControl = await startHubControl(
        stateDir,
        { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey },
        () => {},
        { enrollController: (controller) => hub!.enrollLocalController(controller) },
      );
      try {
        const cliClient = await LocalHostClient.connect(stateDir, { enroll: true });
        expect(cliClient.deviceId).toMatch(/^cli_/);
        await expect(cliClient.request(approveAction.endpoint, "POST", approveAction.body)).rejects.toMatchObject({
          code: PROJECT_HUMAN_DECISION_ERROR,
          status: 403,
        });
        cliClient.close();
      } finally {
        await closeControl();
      }

      const botProvInteractRes = await fetch(`${hub.url}${approveAction.endpoint}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${human.token}`,
          "content-type": "application/json",
          "x-tarobot-context-message": "msg_bot_turn_1",
        },
        body: JSON.stringify(approveAction.body),
      });
      expect(botProvInteractRes.status).toBe(403);
      expect(await botProvInteractRes.json()).toEqual({ error: PROJECT_HUMAN_DECISION_ERROR });

      // 6. Answering via existing endpoints using the action descriptors from /api/inbox succeeds for the human owner!
      ownerWs.frames.length = 0;
      const humanApproveCardRes = await fetch(`${hub.url}${approveAction.endpoint}`, {
        method: "POST",
        headers: { authorization: `Bearer ${human.token}`, "content-type": "application/json" },
        body: JSON.stringify(approveAction.body),
      });
      expect(humanApproveCardRes.status).toBe(200);
      await vi.waitFor(() => {
        expect(ownerWs.frames.some((f) => f.type === INBOX_CHANGED_EVENT)).toBe(true);
      });

      // Answer the question card inline with { ...action.body, answer: "cn-east" } -> maps to option index "0"!
      const questionAction = decisionItems.find((i) => i.id.endsWith("req_chat_question_1"))!.actions!.find((a) => a.kind === "answer")!;
      const humanAnswerQRes = await fetch(`${hub.url}${questionAction.endpoint}`, {
        method: "POST",
        headers: { authorization: `Bearer ${human.token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...questionAction.body, answer: "cn-east" }),
      });
      expect(humanAnswerQRes.status).toBe(200);
      const queuedQuestionAction = await hub.store.db.get<{ params_json: string }>(
        "SELECT params_json FROM action_deliveries WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1",
        [directChat.id],
      );
      expect(JSON.parse(queuedQuestionAction!.params_json).values).toEqual({ q0: "0" });

      // Mark resultChat as read -> clears its unread results from /api/inbox!
      const maxSeqRow = await hub.store.db.get<{ seq: number }>(
        "SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?",
        [resultChat.id],
      );
      await hub.store.markRead("owner", resultChat.id, maxSeqRow?.seq ?? 999);
      const afterReadInbox = inboxResponseSchema.parse(
        await (
          await fetch(`${hub.url}${INBOX_PATH}`, {
            headers: { authorization: `Bearer ${human.token}` },
          })
        ).json(),
      );
      expect(afterReadInbox.items.filter((i) => i.source.conversationId === resultChat.id)).toHaveLength(0);

      // 7. RESTART PERSISTENCE: Close HubServer completely and reopen a brand-new HubServer on the same stateDir!
      await ownerWs.close();
      await hub.close();
      hub = undefined;

      hub = await HubServer.start({
        stateDir,
        managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } },
      });
      const renonce = randomBytes(32).toString("base64url");
      const rechallenge = await hub.auth.challenge(human.deviceId, human.deviceId, renonce, human.deviceId);
      const resig = sign(null, deviceProof(human.deviceId, rechallenge.nonce, renonce), human.keys.privateKey).toString("base64");
      const postRestartSession = await hub.auth.authenticate(human.deviceId, resig);

      const postRestartRes = await fetch(`${hub.url}${INBOX_PATH}`, {
        headers: { authorization: `Bearer ${postRestartSession.token}` },
      });
      expect(postRestartRes.status).toBe(200);
      const postRestartInbox = inboxResponseSchema.parse(await postRestartRes.json());
      const postRestartDecisions = postRestartInbox.items.filter(
        (i) => i.kind !== "failed_run" && i.kind !== "result",
      );
      // Order and states survive restart intact!
      expect(postRestartDecisions.map((i) => [i.id, i.kind, i.state, i.createdAt])).toEqual([
        [`card:${directChat.id}:req_orphan_1`, "approval", "engine_abandoned", 5_000],
        [`card:${directChat.id}:req_chat_approve_1`, "approval", "pending", 10_000],
        [`card:${directChat.id}:req_chat_question_1`, "question", "pending", 20_000],
        [`gate:${project.id}:${startedRun.id}:publish:0`, "review_escalation", "pending", 100_000],
      ]);

      // 8. Approve the escalated gate using the descriptor from post-restart /api/inbox, then verify worker node attention card ALSO has no deadline!
      const gateItem = postRestartDecisions.find((i) => i.kind === "review_escalation")!;
      const gateApproveAction = gateItem.actions!.find((a) => a.kind === "approve")!;
      const gateDecisionBody = await confirmedDecision(
        hub,
        postRestartSession.token,
        gateApproveAction.body as Record<string, unknown>,
      );
      const gateDecideRes = await fetch(`${hub.url}${gateApproveAction.endpoint}`, {
        method: "POST",
        headers: { authorization: `Bearer ${postRestartSession.token}`, "content-type": "application/json" },
        body: JSON.stringify(gateDecisionBody),
      });
      expect(gateDecideRes.status).toBe(200);

      // Re-bind AgentWorkflows to the restarted store and dispatch the approved node.
      workflows = new AgentWorkflows(hub.store, hub.botMessages, guard, () => now, undefined, () => hub?.notifyInboxChanged(), stateDir);
      const workerCardRaw = withChannelProfile("gateway", () =>
        renderCoreApprovalCard({
          requestId: "req_worker_tool_1",
          toolName: "Bash",
          toolInput: { command: "./release.sh" },
        }),
      );
      const publishedWorkerCard = await hub.store.publishBotMessage(publisherId, {
        id: "msg_worker_attention_1",
        conversationId: workerConv.id,
        blocks: [translateCard(workerCardRaw)],
      });
      workerCardPublished = {
        id: publishedWorkerCard.id,
        version: publishedWorkerCard.version,
        createdAt: now + 2_000,
      };

      await workflows.tick(); // dispatches Publisher node and sees pending attention card
      for (let poll = 0; poll < 2; poll++) {
        now += AGENT_WORKFLOW_STEP_DEADLINE_MS + 1;
        await workflows.tick();
      }
      const midWaitFlow = projectFlowsSchema
        .parse(await workflows.projectRuns("owner", await hub.projects.get("owner", project.id, guard), guard, host))
        .items.find((i) => i.id === startedRun.id)!;
      expect(midWaitFlow.state).toBe("queued");
      expect(midWaitFlow.issue).toBeUndefined();
      expect(midWaitFlow.progress?.[0]).toMatchObject({
        state: "queued",
        attention: { messageId: publishedWorkerCard.id },
      });

      // Once owner answers and worker finishes, workflow completes cleanly!
      workerCompleted = true;
      now += 5_000;
      await workflows.tick();
      const completedFlow = projectFlowsSchema
        .parse(await workflows.projectRuns("owner", await hub.projects.get("owner", project.id, guard), guard, host))
        .items.find((i) => i.id === startedRun.id)!;
      expect(completedFlow.state).toBe("completed");
      expect(completedFlow.result).toBe("发布完成");

      const retry = postRestartDecisions.find((item) => item.id.endsWith("req_orphan_1"))?.actions?.find((action) => action.kind === "retry");
      expect(retry).toBeDefined();
      const retryRequest = () => fetch(`${hub!.url}${retry!.endpoint}`, {
        method: "POST",
        headers: { authorization: `Bearer ${postRestartSession.token}`, "content-type": "application/json" },
        body: JSON.stringify(retry!.body),
      });
      expect((await retryRequest()).status).toBe(200);
      expect((await retryRequest()).status).toBe(409);
      const retries = await hub.store.db.all<{ blocks_json: string }>(
        "SELECT blocks_json FROM messages WHERE conversation_id=? AND client_msg_id GLOB 'approval_retry_*'",
        [directChat.id],
      );
      expect(retries).toHaveLength(1);
      expect(JSON.parse(retries[0]!.blocks_json)).toEqual(crashedTurnPrompt.blocks);
      const records = await hub.inbox.listDecisions("owner");
      expect(records.find((item) => item.id.endsWith("req_orphan_1"))).toMatchObject({
        state: "answered", answeredBy: human.deviceId, answeredAt: expect.any(Number),
      });
    } finally {
      await hub?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);
});
