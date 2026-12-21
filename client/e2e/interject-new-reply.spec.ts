import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { RunJournal } from "../../src/hub/run-journal.js";
import { GatewayTransport } from "../../src/gateway/transport.js";
import type { Message } from "../../src/client-protocol/index.js";
import type { RunEntry, RunSummary } from "../../src/client-protocol/run.js";
import { enterMobileChat, selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

async function pair(page: Page, hub: HubServer, phone: boolean, title: string) {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await showDisconnectedBots(page);
  await waitForClientOnline(page);
  if (phone) await enterMobileChat(page, title);
  else await selectConversation(page, title);
}

function makeSummary(
  id: string,
  phase: RunSummary["phase"],
  revision: number,
  startedAt: number,
  overrides: Partial<RunSummary> & { continuedInMessageId?: string } = {},
): RunSummary & { continuedInMessageId?: string } {
  const now = Date.now();
  return {
    version: 1,
    id,
    revision,
    phase,
    startedAt,
    updatedAt: now,
    count: 1,
    completed: 1,
    failed: 0,
    truncated: false,
    ...overrides,
  };
}

for (const phone of [false, true]) {
  test(`interjection seals the previous reply and streams a new reply directly under the user's message (${phone ? "phone 390px" : "desktop 1360px"})`, async ({ browser }, info) => {
    test.setTimeout(90_000);
    const viewport = phone ? { width: 390, height: 844 } : { width: 1360, height: 900 };
    const context = await browser.newContext({
      viewport,
      ...(phone ? { isMobile: true, hasTouch: true } : {}),
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));

    const root = await mkdtemp(path.join(os.tmpdir(), "interject-new-reply-"));
    const stateDir = path.join(root, "bot");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
    const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
    const secret = randomBytes(32).toString("base64url");
    let transport: GatewayTransport | undefined;

    try {
      await hub.store.db.run(
        "INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('alpha','分析助手',?,'codex',1)",
        [hashSecret(secret)],
      );
      const chat = await hub.store.createConversation("owner", ["alpha"], "季度复盘插话", "interject-direct");
      const journal = new RunJournal(hub.store);

      let turnIndex = 0;
      type ActiveTurn = {
        conversationId: string;
        sourceMessageId: string;
        targetId: string;
        runId: string;
        startedAt: number;
        currentReplyId: string;
        sealedReplyId?: string;
        interjectionUserId?: string;
        initialProse: string;
      };
      let activeTurn: ActiveTurn | undefined;
      const stoppedReplies: string[] = [];

      transport = new GatewayTransport({
        url: hub.instanceUrl.replace("http", "ws") + "/instance",
        botId: "alpha",
        secret,
        stateDir,
        engine: "codex",
        extraCapabilities: ["runs.v1", "runs.scopes.v1"],
      });

      transport.onMessage = async (message: Message) => {
        const idx = ++turnIndex;
        const startedAt = Date.now() - 2000;
        const runId = `run_${idx}`;
        const replyId = `reply_${idx}_part1`;
        const initialProse = idx === 1
          ? "先从第一季度整体营收曲线看，1 至 3 月呈连续上升趋势，接下来准备逐项展开渠道明细。"
          : "开始执行第二轮详细测算，正在汇总各分区样本。";
        activeTurn = {
          conversationId: message.conversationId,
          sourceMessageId: message.id,
          targetId: `target_${idx}`,
          runId,
          startedAt,
          currentReplyId: replyId,
          initialProse,
        };
        const step1: RunEntry = {
          seq: 1,
          revision: 1,
          kind: "tool",
          status: "done",
          at: startedAt + 200,
          endedAt: startedAt + 900,
          callId: `read_${idx}`,
          name: "commandExecution",
          input: JSON.stringify({ commandActions: [{ type: "read", path: "/workspace/q1-metrics.csv" }] }),
          output: "rows: 128",
        };
        await hub.store.publishBotMessage("alpha", {
          id: replyId,
          conversationId: message.conversationId,
          replyTo: message.id,
          status: "streaming",
          blocks: [{
            type: "card",
            summary: initialProse,
            elements: [{ type: "markdown", id: "md_0", text: initialProse }],
            extra: { nativeRun: makeSummary(runId, "answering", 2, startedAt) },
          }],
        });
        await journal.write("alpha", {
          conversationId: message.conversationId,
          messageId: replyId,
          runId,
          entries: [step1],
        });
      };

      transport.onCall = async (method, rawParams) => {
        const params = (rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) ? rawParams : {}) as Record<string, unknown>;
        if (method === "steer.status") {
          if (activeTurn && params.conversationId === activeTurn.conversationId) {
            return { supported: true, targetId: activeTurn.targetId, sendBehavior: "steer" };
          }
          return { supported: true, reason: "idle" };
        }
        if (method === "steer") {
          if (!activeTurn || params.targetId !== activeTurn.targetId) {
            return { outcome: "rejected", reason: "stale" };
          }
          const history = (await hub.store.listMessages("owner", activeTurn.conversationId)).messages;
          const steerUser = history.find(m => m.authorType === "user" && m.clientMsgId === params.requestId);
          if (!steerUser) return { outcome: "rejected", reason: "not_ready" };

          const sealedId = activeTurn.currentReplyId;
          const nextReplyId = `reply_${turnIndex}_part2`;
          activeTurn.sealedReplyId = sealedId;
          activeTurn.interjectionUserId = steerUser.id;
          activeTurn.currentReplyId = nextReplyId;

          // Seal the current bot message with `continuedInMessageId = nextReplyId`.
          // Leave `phase: "working"` in its snapshot to verify the client never renders a
          // sealed segment as running, unconfirmed or interrupted while the engine turn continues.
          await hub.store.publishBotMessage("alpha", {
            id: sealedId,
            conversationId: activeTurn.conversationId,
            replyTo: activeTurn.sourceMessageId,
            status: "complete",
            blocks: [{
              type: "card",
              summary: activeTurn.initialProse,
              elements: [{ type: "markdown", id: "md_0", text: activeTurn.initialProse }],
              extra: {
                nativeRun: makeSummary(activeTurn.runId, "working", 3, activeTurn.startedAt, {
                  endedAt: Date.now(),
                  continuedInMessageId: nextReplyId,
                }),
              },
            }],
          });

          // Create the new bot message replying directly to the steering user message,
          // initially with no prose tokens so it renders the pre-token thinking pulse.
          await hub.store.publishBotMessage("alpha", {
            id: nextReplyId,
            conversationId: activeTurn.conversationId,
            replyTo: steerUser.id,
            status: "streaming",
            blocks: [{
              type: "card",
              summary: "任务处理中",
              elements: [],
              extra: {
                nativeRun: makeSummary(activeTurn.runId, "thinking", 4, activeTurn.startedAt, {
                  count: 1,
                  completed: 1,
                }),
              },
            }],
          });
          return { outcome: "accepted", sourceMessageId: activeTurn.sourceMessageId };
        }
        if (method === "stop") {
          if (activeTurn) {
            const targetReply = activeTurn.currentReplyId;
            const replyTo = activeTurn.interjectionUserId ?? activeTurn.sourceMessageId;
            const sourceId = activeTurn.sourceMessageId;
            stoppedReplies.push(targetReply);
            await hub.store.publishBotMessage("alpha", {
              id: targetReply,
              conversationId: activeTurn.conversationId,
              replyTo,
              status: "complete",
              blocks: [{
                type: "card",
                summary: "已按请求停止",
                elements: [{ type: "markdown", id: "md_0", text: "已按请求停止。" }],
                extra: {
                  nativeRun: makeSummary(activeTurn.runId, "stopped", 8, activeTurn.startedAt, {
                    endedAt: Date.now(),
                  }),
                },
              }],
            });
            activeTurn = undefined;
            void transport?.request("ack", { messageId: sourceId }).catch(() => undefined);
          }
          return null;
        }
        return null;
      };

      await transport.connect();
      await pair(page, hub, phone, chat.title);
      await page.emulateMedia({ reducedMotion: "no-preference" });

      const composer = page.getByRole("textbox", { name: "消息", exact: true });
      const sendBtn = page.getByRole("button", { name: "发送消息", exact: true });

      // 1. Start the initial turn.
      await composer.fill("请分析第一季度运营数据");
      await sendBtn.click();
      await expect.poll(() => activeTurn?.currentReplyId).toBe("reply_1_part1");

      const firstPromptId = activeTurn!.sourceMessageId;
      const firstPromptRow = page.locator(`[data-message-id="${firstPromptId}"]`);
      const sealedRow = page.locator('[data-message-id="reply_1_part1"]');

      await expect(sealedRow).toContainText("先从第一季度整体营收曲线看");
      await expect(firstPromptRow.locator("[data-reply-state=replying]")).toHaveText("回复中");
      await expect(page.getByRole("button", { name: "停止当前轮次", exact: true })).toBeVisible();
      // Single-Bot direct chat hides the author header.
      await expect(sealedRow.locator(".message-meta > strong")).toBeHidden();

      // Wait until the composer's steering capability has observed the live target (Codex defaults to supplement).
      await expect(page.getByRole("radio", { name: /^(补充当前|补充)$/ })).toBeChecked({ timeout: 10_000 });

      // 2. Interject while the Bot is replying: normal Send steers the live turn.
      await composer.fill("不用展开渠道明细了，直接用三点列表给出核心结论");
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await expect(composer).toHaveValue("");

      await expect.poll(() => activeTurn?.currentReplyId).toBe("reply_1_part2");
      const interjectUserId = activeTurn!.interjectionUserId!;
      const interjectUserRow = page.locator(`[data-message-id="${interjectUserId}"]`);
      const newReplyRow = page.locator('[data-message-id="reply_1_part2"]');

      await expect(interjectUserRow).toContainText("不用展开渠道明细了，直接用三点列表给出核心结论");
      await expect(newReplyRow).toBeVisible();

      // 3. Order: [firstPrompt, sealedReply, interjectUser, newReply] visually from top to bottom.
      const orderedIds = await page.locator(".virtual-messages > article.message").evaluateAll(nodes =>
        [...nodes]
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
          .map(node => (node as HTMLElement).dataset.messageId),
      );
      expect(orderedIds).toEqual([firstPromptId, "reply_1_part1", interjectUserId, "reply_1_part2"]);

      // User reply statuses: initial prompt settled to "已回复"; interjection user message shows "回复中" (not unanswered).
      await expect(firstPromptRow.locator("[data-reply-state=done]")).toHaveText("已回复");
      await expect(interjectUserRow.locator("[data-reply-state=replying]")).toHaveText("回复中");

      // 4. Sealed message checks: calm finished header, no spinner/shimmer/error/unconfirmed/interrupted/stop/caret, keeps copy.
      const sealedStatus = sealedRow.locator(".native-run-status");
      await expect(sealedStatus.locator(".run-phase-label")).toHaveText("已完成");
      await expect(sealedStatus).toContainText("1 个动作");
      await expect(sealedStatus.locator(".spin")).toHaveCount(0);
      await expect(sealedStatus).not.toHaveClass(/is-live/);
      await expect(sealedStatus).not.toHaveClass(/is-interrupted/);
      await expect(sealedStatus).not.toHaveClass(/is-waiting/);
      await expect(sealedRow.locator(".run-state-dot")).toHaveCount(0);
      await expect(sealedRow.locator(".message-body")).not.toHaveClass(/is-working|is-pending/);
      await expect(sealedRow).not.toContainText("待确认");
      await expect(sealedRow).not.toContainText("已中断");
      await expect(sealedRow).not.toContainText("失败");
      await expect(sealedRow.locator(".run-stop")).toHaveCount(0);
      await expect(sealedRow.getByRole("button", { name: "重新发送消息" })).toHaveCount(0);
      await expect(sealedRow.getByRole("button", { name: "复制回复", exact: true })).toBeVisible();

      // 5. New message before first token: live header + thinking pulse + composer stop + hidden author header.
      const newStatus = newReplyRow.locator(".native-run-status");
      await expect(newStatus).toContainText("正在思考…");
      await expect(newStatus.locator(".spin")).toHaveCount(1);
      await expect(newStatus).toHaveClass(/is-live/);
      await expect(newReplyRow.locator(".message-meta > strong")).toBeHidden();
      await expect(page.getByRole("button", { name: "停止当前轮次", exact: true })).toBeVisible();

      const pulseInfo = await newReplyRow.locator(".native-run-prose").evaluate(node => {
        const style = getComputedStyle(node);
        const before = getComputedStyle(node, "::before");
        return {
          empty: node.childElementCount === 0,
          display: style.display,
          height: node.getBoundingClientRect().height,
          dotWidth: before.width,
          animationName: before.animationName,
        };
      });
      expect(pulseInfo.empty).toBe(true);
      expect(pulseInfo.display).toBe("flex");
      expect(pulseInfo.height).toBeGreaterThanOrEqual(18);
      expect(pulseInfo.dotWidth).toBe("10px");
      expect(pulseInfo.animationName).toContain("tc-stream-wait");

      const headingTopBeforeToken = (await newReplyRow.locator(".native-run-heading").boundingBox())!.y;

      // 6. Stream prose + process step into the new reply; verify streaming caret, process view, zero layout jump, and scroll-to-bottom.
      const streamedAnswer = "好的，直接给出三点核心结论：\n\n1. **营收稳健增长**：Q1 整体环比增长 18.4%，高客单套餐贡献主要增量。\n2. **留存持续改善**：次月留存率提升至 64%，重点客户续费率保持 92%。\n3. **获客效率优化**：单客获取成本下降 12%，自然转化占比突破四成。";
      const step2: RunEntry = {
        seq: 2,
        revision: 5,
        kind: "tool",
        status: "done",
        at: Date.now() - 300,
        endedAt: Date.now() - 50,
        callId: "summarize_1",
        name: "commandExecution",
        input: JSON.stringify({ description: "汇总三项核心指标" }),
        output: "summary ok",
      };
      await journal.write("alpha", {
        conversationId: chat.id,
        messageId: "reply_1_part2",
        runId: "run_1",
        entries: [step2],
      });
      await hub.store.publishBotMessage("alpha", {
        id: "reply_1_part2",
        conversationId: chat.id,
        replyTo: interjectUserId,
        status: "streaming",
        blocks: [{
          type: "card",
          summary: "好的，直接给出三点核心结论",
          elements: [{ type: "markdown", id: "md_0", text: streamedAnswer }],
          extra: {
            nativeRun: makeSummary("run_1", "answering", 5, activeTurn!.startedAt, {
              count: 2,
              completed: 2,
            }),
          },
        }],
      });

      await expect(newReplyRow.locator(".native-run-prose")).toContainText("获客效率优化");
      // Heading top must not jump upward/downward unexpectedly when the first token replaces the reserved pulse line
      // (unless scrolling shifted the whole viewport upward to keep new multi-line prose in view).
      const headingTopAfterToken = (await newReplyRow.locator(".native-run-heading").boundingBox())!.y;
      expect(headingTopAfterToken).toBeLessThanOrEqual(headingTopBeforeToken + 2);

      // Blinking inline caret appears on the new streaming reply, never on the sealed reply.
      const newCaretAnim = await newReplyRow.locator(".native-run-prose .markdown-chunk:last-child li:last-child").evaluate(
        node => {
          const p = node.querySelector("p:last-child");
          return getComputedStyle(p ?? node, "::after").animationName;
        },
      );
      expect(newCaretAnim).toContain("tc-stream-caret");
      const sealedCaretAnim = await sealedRow.locator(".native-run-prose .markdown-chunk:last-child p:last-child").evaluate(
        node => getComputedStyle(node, "::after").animationName,
      );
      expect(sealedCaretAnim).toBe("none");

      // Smooth follow-latest keeps the scroll container at the bottom while at bottom.
      await expect.poll(() =>
        page.locator(".message-scroll").evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight),
      ).toBeLessThanOrEqual(6);

      // Process disclosure works on the new reply.
      await newReplyRow.getByRole("button", { name: "查看运行过程", exact: true }).click();
      await expect(newReplyRow.locator(".run-step").filter({ hasText: "汇总三项核心指标" })).toBeVisible();
      await newReplyRow.getByRole("button", { name: "查看运行过程", exact: true }).click();

      // Copy button on the sealed message copies its exact sealed prose.
      await sealedRow.getByRole("button", { name: "复制回复", exact: true }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(activeTurn!.initialProse);

      if (!phone) {
        await page.mouse.move(1, 1);
        await page.screenshot({ path: info.outputPath("h2-interject.png") });
      } else {
        await page.screenshot({ path: info.outputPath("h2-interject-phone.png") });
      }

      // 7. Complete the turn on the new message: interjection user message becomes "已回复" and composer stop retires.
      const finishedTurn = activeTurn!;
      activeTurn = undefined;
      await hub.store.publishBotMessage("alpha", {
        id: "reply_1_part2",
        conversationId: chat.id,
        replyTo: interjectUserId,
        status: "complete",
        blocks: [{
          type: "card",
          summary: "好的，直接给出三点核心结论",
          elements: [{ type: "markdown", id: "md_0", text: streamedAnswer }],
          extra: {
            nativeRun: makeSummary("run_1", "done", 6, finishedTurn.startedAt, {
              endedAt: Date.now(),
              count: 2,
              completed: 2,
            }),
          },
        }],
      });
      await transport.request("ack", { messageId: finishedTurn.sourceMessageId });

      await expect(interjectUserRow.locator("[data-reply-state=done]")).toHaveText("已回复");
      await expect(newStatus.locator(".run-phase-label")).toHaveText("已完成");
      await expect(page.getByRole("button", { name: "停止当前轮次", exact: true })).toHaveCount(0);

      // Even if the Bot goes offline afterwards, the sealed segment (whose frozen run.phase was "working")
      // must never regress to "待确认" / unconfirmed.
      await transport.disconnect();
      await hub.store.db.run("UPDATE bots SET online=0 WHERE id='alpha'");
      await page.reload();
      await waitForClientOnline(page);
      if (phone) await enterMobileChat(page, chat.title);
      else await selectConversation(page, chat.title);

      await expect(sealedRow.locator(".native-run-status .run-phase-label")).toHaveText("已完成");
      await expect(sealedRow).not.toContainText("待确认");
      await expect(firstPromptRow.locator("[data-reply-state=done]")).toHaveText("已回复");
      await expect(interjectUserRow.locator("[data-reply-state=done]")).toHaveText("已回复");

      // 8. Reconnect and verify composer ■ Stop after interjection targets ONLY the latest segment.
      await hub.store.db.run("UPDATE bots SET online=1 WHERE id='alpha'");
      await transport.connect();
      await composer.fill("开始第二轮测算");
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await expect.poll(() => activeTurn?.currentReplyId).toBe("reply_2_part1");
      await expect(page.getByRole("radio", { name: /^(补充当前|补充)$/ })).toBeChecked({ timeout: 10_000 });

      await composer.fill("补充约束：只看华东区");
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await expect.poll(() => activeTurn?.currentReplyId).toBe("reply_2_part2");

      const stopBtn = page.getByRole("button", { name: "停止当前轮次", exact: true });
      await expect(stopBtn).toBeVisible();
      await stopBtn.click();
      await expect.poll(() => stoppedReplies).toEqual(["reply_2_part2"]);
      await expect(page.locator('[data-message-id="reply_2_part1"] .native-run-status .run-phase-label')).toHaveText("已完成");
      await expect(page.locator('[data-message-id="reply_2_part2"] .native-run-status')).toContainText("已停止");
      await expect(stopBtn).toHaveCount(0);

      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await transport?.disconnect().catch(() => undefined);
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("multi-bot groups keep author headers on both sealed and continued replies, and old hosts without continuedInMessageId keep legacy behaviour", async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "interject-group-legacy-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('alpha','助手甲','a','codex',1),('beta','助手乙','b','codex',1)",
    );
    const group = await hub.store.createConversation("owner", ["alpha", "beta"], "双助手插话群", "group-interject", { type: "group" });
    const startedAt = Date.now() - 3000;
    const u1 = (await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "g_u1", text: "请助手甲先给大纲", attachments: [], mentions: ["alpha"] })).message;
    await hub.store.publishBotMessage("alpha", {
      id: "g_b1",
      conversationId: group.id,
      replyTo: u1.id,
      status: "complete",
      blocks: [{
        type: "card",
        summary: "第一版大纲",
        elements: [{ type: "markdown", id: "md_0", text: "第一版大纲草稿。" }],
        extra: { nativeRun: makeSummary("g_run", "working", 2, startedAt, { continuedInMessageId: "g_b2" }) },
      }],
    });
    const u2 = await hub.store.beginSteering("owner", {
      conversationId: group.id,
      botId: "alpha",
      requestId: "g_steer_1",
      targetId: "g_run",
      text: "加上预算章节",
    });
    await hub.store.finishSteering(u2.id, { outcome: "accepted" });
    await hub.store.publishBotMessage("alpha", {
      id: "g_b2",
      conversationId: group.id,
      replyTo: u2.id,
      status: "complete",
      blocks: [{
        type: "card",
        summary: "已加入预算章节",
        elements: [{ type: "markdown", id: "md_0", text: "已加入预算章节后的完整大纲。" }],
        extra: { nativeRun: makeSummary("g_run", "done", 4, startedAt, { endedAt: Date.now() }) },
      }],
    });

    // Legacy Host chat: no continuedInMessageId, steering message has no separate bot reply.
    const legacy = await hub.store.createConversation("owner", ["alpha"], "旧主机兼容", "legacy-host");
    const lu1 = (await hub.store.sendMessage("owner", { conversationId: legacy.id, clientMsgId: "l_u1", text: "旧主机任务", attachments: [] })).message;
    await hub.store.publishBotMessage("alpha", {
      id: "l_b1",
      conversationId: legacy.id,
      replyTo: lu1.id,
      status: "streaming",
      blocks: [{
        type: "card",
        summary: "仍在原气泡继续输出",
        elements: [{ type: "markdown", id: "md_0", text: "旧主机继续在同一条回复中输出…" }],
        extra: { nativeRun: makeSummary("l_run", "answering", 2, startedAt) },
      }],
    });
    const lu2 = await hub.store.beginSteering("owner", {
      conversationId: legacy.id,
      botId: "alpha",
      requestId: "l_steer_1",
      targetId: "l_run",
      text: "旧主机补充说明",
    });
    await hub.store.finishSteering(lu2.id, { outcome: "accepted" });

    await pair(page, hub, false, group.title);
    await expect(page.locator('[data-message-id="g_b1"] .message-meta > strong')).toBeVisible();
    await expect(page.locator('[data-message-id="g_b1"] .message-meta > strong')).toHaveText("助手甲");
    await expect(page.locator('[data-message-id="g_b2"] .message-meta > strong')).toBeVisible();
    await expect(page.locator('[data-message-id="g_b2"] .message-meta > strong')).toHaveText("助手甲");
    await expect(page.locator(`[data-message-id="${u2.id}"] [data-reply-state=done]`)).toHaveText("1 个 Bot · 已回复");

    await selectConversation(page, legacy.title);
    await expect(page.locator('[data-message-id="l_b1"] .native-run-status')).toContainText("正在输出文字");
    await expect(page.locator(`[data-message-id="${lu1.id}"] [data-reply-state=replying]`)).toHaveText("回复中");
    await expect(page.locator(`[data-message-id="${lu2.id}"] .user-reply-status`)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "停止当前轮次", exact: true })).toBeVisible();
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
