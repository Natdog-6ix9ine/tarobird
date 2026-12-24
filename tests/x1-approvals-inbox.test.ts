import { spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
import { PROJECT_HUMAN_DECISION_ERROR } from "../src/client-protocol/projects.js";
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
import { deviceProof } from "../src/hub/auth.js";
import { HubInbox, INBOX_FAILED_LIMIT, INBOX_PENDING_LIMIT, INBOX_RESULTS_LIMIT } from "../src/hub/inbox.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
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

  it("serves durable /api/inbox for ordinary cards, failed turns and unread results while ignoring old workflow records", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "x1-hub-inbox-"));
    const stateDir = path.join(root, "host");
    let hub: HubServer | undefined;
    let ownerWs: Awaited<ReturnType<typeof connectOwnerWs>> | undefined;
    try {
      hub = await HubServer.start({ stateDir });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot_x1','Publisher','never-print-hash','codex')");
      const human = await pairHumanDevice(hub, "owner_phone");
      ownerWs = await connectOwnerWs(hub.url, human);
      const directChat = await hub.store.createConversation("owner", ["bot_x1"], "日常运维会话", "c_direct_x1");
      const { message: userPrompt } = await hub.store.sendMessage("owner", {
        conversationId: directChat.id, clientMsgId: "cm_user_1", text: "部署预检", attachments: [],
      });

      const approvalRaw = withChannelProfile("gateway", () =>
        renderCoreApprovalCard({
          requestId: "req_chat_approve_1",
          toolName: "Bash",
          toolInput: { command: "kubectl get pods" },
          appApproval: {
            version: 1, requestId: "req_chat_approve_1", kind: "approval", state: "pending",
            title: "请求审批：Bash", detail: "Bash: kubectl get pods", toolName: "Bash",
            replyTo: userPrompt.id, createdAt: 10_000,
          },
        }),
      );
      const approvalMsg = await hub.store.publishBotMessage("bot_x1", {
        id: "msg_approve_card_1", conversationId: directChat.id, replyTo: userPrompt.id, blocks: [translateCard(approvalRaw)],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [10_000, approvalMsg.id]);

      const questionCardBlock = translateCard({
        schema: "2.0",
        appApproval: {
          version: 1, requestId: "req_chat_question_1", kind: "question", state: "pending",
          title: "选择发布区域", detail: "希望先发布哪个区域？", replyTo: userPrompt.id, createdAt: 20_000,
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
                questions: [{
                  question: "希望先发布哪个区域？", header: "区域", multiSelect: false, required: true, allowFreeText: true,
                  options: [{ label: "cn-east" }, { label: "us-west" }],
                }],
              },
              elements: [{
                tag: "button", element_id: "ask_submit_btn", name: "ask_user_question_submit", type: "primary", form_action_type: "submit",
                text: { tag: "plain_text", content: "提交答案" },
                behaviors: [{ type: "callback", value: { cctb_lark: "ask_user_question", action: "form_submit", requestId: "req_chat_question_1" } }],
              }],
            },
          ],
        },
      });
      const questionMsg = await hub.store.publishBotMessage("bot_x1", {
        id: "msg_question_card_1", conversationId: directChat.id, replyTo: userPrompt.id, blocks: [questionCardBlock],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [20_000, questionMsg.id]);

      const failChat = await hub.store.createConversation("owner", ["bot_x1"], "失败会话", "c_fail_x1");
      const failOld = await hub.store.publishBotMessage("bot_x1", {
        id: "msg_fail_old", conversationId: failChat.id, status: "error", blocks: [{ type: "text", text: "旧的构建失败" }],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [400_000, failOld.id]);
      const failNew = await hub.store.publishBotMessage("bot_x1", {
        id: "msg_fail_new", conversationId: failChat.id, status: "error", blocks: [{ type: "text", text: "新的构建失败" }],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [500_000, failNew.id]);

      const resultChat = await hub.store.createConversation("owner", ["bot_x1"], "结果会话", "c_res_x1");
      const resOld = await hub.store.publishBotMessage("bot_x1", {
        id: "msg_res_old", conversationId: resultChat.id, status: "complete", blocks: [{ type: "text", text: "阶段一巡检报告已完成" }],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [600_000, resOld.id]);
      const resNew = await hub.store.publishBotMessage("bot_x1", {
        id: "msg_res_new", conversationId: resultChat.id, status: "complete", blocks: [{ type: "text", text: "阶段二巡检报告已完成" }],
      });
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [700_000, resNew.id]);

      // Legacy workflow artifacts: a card with workflowRef, a workflow notification and the old run meta record.
      const oldRaw = withChannelProfile("gateway", () =>
        renderCoreApprovalCard({
          requestId: "req_old_workflow", toolName: "Write", toolInput: { file_path: "/tmp/old" },
          appApproval: {
            version: 1, requestId: "req_old_workflow", kind: "approval", state: "pending",
            title: "旧工作流审批", detail: "旧工作流", toolName: "Write", replyTo: userPrompt.id, createdAt: 30_000,
          },
        }),
      );
      await hub.store.publishBotMessage("bot_x1", {
        id: "msg_old_workflow_card", conversationId: directChat.id, replyTo: userPrompt.id,
        blocks: [{ ...translateCard(oldRaw), extra: { workflowRef: { runId: "flow_old", projectId: "prj_old", state: "completed" } } }],
      });
      await hub.store.publishBotMessage("bot_x1", {
        id: "msg_old_workflow_note", conversationId: resultChat.id, status: "complete",
        blocks: [{ type: "text", text: "旧工作流已完成", extra: { workflowRef: { runId: "flow_old", state: "completed" } } }],
      });
      const nodeChat = await hub.store.createConversation("owner", ["bot_x1"], "旧节点会话", "c_node_x1");
      await hub.store.db.run("UPDATE conversations SET origin='project-node' WHERE id=?", [nodeChat.id]);
      const nodeRaw = withChannelProfile("gateway", () =>
        renderCoreApprovalCard({
          requestId: "req_old_node", toolName: "Write", toolInput: { file_path: "/tmp/node" },
          appApproval: {
            version: 1, requestId: "req_old_node", kind: "approval", state: "pending",
            title: "旧节点审批", detail: "旧节点", toolName: "Write", createdAt: 25_000,
          },
        }),
      );
      await hub.store.publishBotMessage("bot_x1", {
        id: "msg_old_node_card", conversationId: nodeChat.id, blocks: [translateCard(nodeRaw)],
      });
      await hub.store.publishBotMessage("bot_x1", {
        id: "msg_old_node_note", conversationId: nodeChat.id, status: "complete", blocks: [{ type: "text", text: "旧节点完成" }],
      });
      await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [
        `agent-workflow:conversation:${directChat.id}:flow_old`,
        JSON.stringify({ run: { id: "flow_old", ownerId: "owner", state: "failed", createdAt: 30_000,
          config: { name: "旧工作流", sourceBotId: "bot_x1", steps: [{ instruction: "旧步骤" }] } } }),
      ]);

      const inboxOf = async (token: string) => {
        const res = await fetch(`${hub!.url}${INBOX_PATH}`, { headers: { authorization: `Bearer ${token}` } });
        expect(res.status).toBe(200);
        const raw = await res.json();
        expect(raw).toEqual(inboxResponseSchema.parse(raw));
        return inboxResponseSchema.parse(raw);
      };
      const expectedIds = [
        [`card:${directChat.id}:req_chat_approve_1`, "approval", "pending"],
        [`card:${directChat.id}:req_chat_question_1`, "question", "pending"],
        ["failed:msg:msg_fail_new", "failed_run", "pending"],
        ["failed:msg:msg_fail_old", "failed_run", "pending"],
        ["result:msg:msg_res_new", "result", "pending"],
        ["result:msg:msg_res_old", "result", "pending"],
      ];
      const inboxBody = await inboxOf(human.token);
      expect(inboxBody.items.map((item) => [item.id, item.kind, item.state])).toEqual(expectedIds);
      expect(inboxBody.items.some((item) => item.id.includes("old_workflow") || item.id.includes("flow_old"))).toBe(false);
      const decisionItems = inboxBody.items.filter((item) => item.kind === "approval" || item.kind === "question");
      expect(decisionItems.map((item) => item.createdAt)).toEqual([10_000, 20_000]);
      expect(decisionItems.every((item) => item.source.runId === undefined && item.source.nodeId === undefined)).toBe(true);

      expect(INBOX_PENDING_LIMIT).toBe(25);
      expect(INBOX_FAILED_LIMIT).toBe(25);
      expect(INBOX_RESULTS_LIMIT).toBe(25);
      const capped = await new HubInbox(hub.store, stateDir).getInbox("owner", undefined, { pending: 1, failed: 1, results: 1 });
      expect(capped.items.map((item) => item.id)).toEqual([
        `card:${directChat.id}:req_chat_approve_1`, "failed:msg:msg_fail_new", "result:msg:msg_res_new",
      ]);

      // Access control: unauthenticated, Bot provenance and non-owner members are refused.
      expect((await fetch(`${hub.url}${INBOX_PATH}`)).status).toBe(401);
      const botProvInbox = await fetch(`${hub.url}${INBOX_PATH}`, {
        headers: { authorization: `Bearer ${human.token}`, "x-tarobot-context-message": "msg_bot_turn_1" },
      });
      expect(botProvInbox.status).toBe(403);
      expect(await botProvInbox.json()).toEqual({ error: PROJECT_HUMAN_DECISION_ERROR });
      await hub.store.db.run("INSERT INTO users(id, name, role) VALUES('member_1', 'Member', 'member')");
      const memberDevice = await pairHumanDevice(hub, "dev_member_1", "member_1", human);
      expect((await fetch(`${hub.url}${INBOX_PATH}`, { headers: { authorization: `Bearer ${memberDevice.token}` } })).status).toBe(403);

      const approveAction = decisionItems.find((item) => item.id.endsWith("req_chat_approve_1"))!.actions!.find((action) => action.kind === "approve")!;
      // A CLI controller cannot answer owner cards.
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
          code: PROJECT_HUMAN_DECISION_ERROR, status: 403,
        });
        cliClient.close();
      } finally {
        await closeControl();
      }
      // Bot provenance cannot submit either.
      const botProvInteract = await fetch(`${hub.url}${approveAction.endpoint}`, {
        method: "POST",
        headers: { authorization: `Bearer ${human.token}`, "content-type": "application/json", "x-tarobot-context-message": "msg_bot_turn_1" },
        body: JSON.stringify(approveAction.body),
      });
      expect(botProvInteract.status).toBe(403);
      expect(await botProvInteract.json()).toEqual({ error: PROJECT_HUMAN_DECISION_ERROR });

      // Restart persistence: a new HubServer on the same state keeps the same pending items.
      await ownerWs.close();
      ownerWs = undefined;
      await hub.close();
      hub = await HubServer.start({ stateDir });
      const nonce = randomBytes(32).toString("base64url");
      const challenge = await hub.auth.challenge(human.deviceId, human.deviceId, nonce, human.deviceId);
      const signature = sign(null, deviceProof(human.deviceId, challenge.nonce, nonce), human.keys.privateKey).toString("base64");
      const session = await hub.auth.authenticate(human.deviceId, signature);
      expect((await inboxOf(session.token)).items.map((item) => [item.id, item.kind, item.state])).toEqual(expectedIds);
      expect(await hub.store.db.get("SELECT 1 FROM meta WHERE key=?", [`agent-workflow:conversation:${directChat.id}:flow_old`])).toBeTruthy();
      ownerWs = await connectOwnerWs(hub.url, human);
      ownerWs.frames.length = 0;

      // Answer the approval and the inline question through the descriptors from /api/inbox.
      const freshItems = (await inboxOf(session.token)).items.filter((item) => item.kind === "approval" || item.kind === "question");
      const freshApprove = freshItems.find((item) => item.id.endsWith("req_chat_approve_1"))!.actions!.find((action) => action.kind === "approve")!;
      expect((await fetch(`${hub.url}${freshApprove.endpoint}`, {
        method: "POST", headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" }, body: JSON.stringify(freshApprove.body),
      })).status).toBe(200);
      await vi.waitFor(() => expect(ownerWs!.frames.some((frame) => frame.type === INBOX_CHANGED_EVENT)).toBe(true));
      const questionAction = freshItems.find((item) => item.id.endsWith("req_chat_question_1"))!.actions!.find((action) => action.kind === "answer")!;
      expect((await fetch(`${hub.url}${questionAction.endpoint}`, {
        method: "POST", headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...questionAction.body, answer: "cn-east" }),
      })).status).toBe(200);
      const queued = await hub.store.db.get<{ params_json: string }>(
        "SELECT params_json FROM action_deliveries WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1", [directChat.id],
      );
      expect(JSON.parse(queued!.params_json).values).toEqual({ q0: "0" });

      const maxSeq = await hub.store.db.get<{ seq: number }>("SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?", [resultChat.id]);
      await hub.store.markRead("owner", resultChat.id, maxSeq?.seq ?? 999);
      const afterRead = await inboxOf(session.token);
      expect(afterRead.items.filter((item) => item.source.conversationId === resultChat.id)).toHaveLength(0);
    } finally {
      await ownerWs?.close();
      await hub?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);
});
