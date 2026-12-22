import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EngineSteeringRejectedError } from "../../src/codex/adapter.js";
import { attachGateway } from "../../src/gateway/service.js";
import type { GatewayChannel } from "../../src/gateway/channel.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HubServer } from "../../src/hub/server.js";
import { showDisconnectedBots, selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

for (const width of [320, 390, 1360]) test(`Bot activity preserves the input layout and draft (${width}px)`, async ({ browser }, info) => {
  const phone = width <= 760;
  const root = await mkdtemp(path.join(os.tmpdir(), "composer-busy-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone, serviceWorkers: "block" });
  const page = await context.newPage(), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','布局助手','fixture')");
    const chat = await hub.store.createConversation("owner", ["alpha"], "稳定输入框", "busy-layout");
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await showDisconnectedBots(page);
    await waitForClientOnline(page); await selectConversation(page, chat.title);
    const input = page.getByRole("textbox", { name: "消息", exact: true });
    const composer = page.locator(".composer");
    let runId: string | undefined;
    for (const draft of ["", "下一项", "第一行\n第二行"]) {
      await input.fill(draft);
      await page.waitForTimeout(150);
      const send = page.getByRole("button", { name: "发送消息", exact: true });
      const actionBefore = await send.boundingBox();
      await page.evaluate(() => {
        const frames: number[][] = []; let active = true;
        Object.assign(window, { busyFrames: frames, stopBusyFrames: () => { active = false; } });
        const sample = () => {
          const box = document.querySelector(".composer")!.getBoundingClientRect(), field = document.querySelector(".composer textarea")!.getBoundingClientRect();
          frames.push([box.top, box.height, field.width, field.height]);
          if (active) requestAnimationFrame(sample);
        };
        sample();
      });
      const run = await hub.store.publishBotMessage("alpha", { id: runId, conversationId: chat.id, blocks: [{ type: "text", text: "正在处理任务" }], status: "streaming" }); runId = run.id;
      await expect(composer).toHaveClass(/is-live/);
      await expect(input).toHaveValue(draft); await expect(input).toBeFocused();
      const action = page.getByRole("button", { name: draft ? "发送消息" : "停止当前轮次", exact: true });
      expect(await action.boundingBox()).toEqual(actionBefore);
      await expect(action).toBeInViewport();
      if (draft) {
        await expect(send).toHaveAttribute("title", "发送消息");
        await expect(composer).not.toContainText("排队");
      }
      if (phone) {
        await expect(page.getByRole("button", { name: "录制语音", exact: true })).toBeInViewport();
        await expect(page.locator(".composer-steer")).toHaveCount(0);
      }
      await page.screenshot({ path: info.outputPath(`busy-${draft ? draft.includes("\n") ? "multiline" : "draft" : "empty"}.png`) });
      await hub.store.publishBotMessage("alpha", { id: runId, conversationId: chat.id, blocks: [{ type: "text", text: "处理完成" }], status: "complete" });
      await expect(composer).not.toHaveClass(/is-live/);
      await page.waitForTimeout(150);
      const frames = await page.evaluate(() => { (window as any).stopBusyFrames(); return (window as any).busyFrames as number[][]; });
      await info.attach(`geometry-${draft || "empty"}`, { body: JSON.stringify(frames), contentType: "application/json" });
      for (const [index, name] of ["top", "height", "text width", "text height"].entries()) {
        const values = frames.map(frame => frame[index]!);
        expect(Math.max(...values) - Math.min(...values), `${draft || "empty"}: ${name}`).toBeLessThanOrEqual(1);
      }
      await expect(input).toHaveValue(draft); await expect(input).toBeFocused();
    }
    if (phone) {
      // With a file-only draft, Send remains available and Stop moves to More.
      await input.fill("");
      await page.locator('input.attachment-picker-input').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("keep this attachment") });
      await expect(page.locator(".attachment-draft-file")).toHaveCount(1);
      const before = await composer.boundingBox();
      await hub.store.publishBotMessage("alpha", { id: runId, conversationId: chat.id, blocks: [{ type: "text", text: "继续处理任务" }], status: "streaming" });
      await expect(composer).toHaveClass(/is-live/);
      await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
      expect(await composer.boundingBox()).toEqual(before);
      await page.getByRole("button", { name: "更多聊天操作", exact: true }).click();
      // A streaming message alone is not proof of native steering support.
      // This layout fixture has no connected, capable worker.
      await expect(page.getByRole("button", { name: "引导当前任务", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "停止当前轮次", exact: true })).toBeVisible();
      await expect(page.getByText("未检测到进行中的回复。仍会向 Bot 发送停止请求，结果显示在对话中。", { exact: true })).toHaveCount(0);
    }
    expect(errors).toEqual([]);
  } finally { await context.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("ordinary send while busy steers on codex and deepseek, and steer refused as idle sends normally with no error or queue UI", async ({ page }) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "composer-interject-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const gateways: GatewayChannel[] = [], errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  type EngineFixture = { turns: string[]; steers: string[]; rejectReason?: "idle" | "stale" | "not_ready" | "queued"; release?: () => void };
  const fixtures: Record<"codex" | "deepseek", EngineFixture> = {
    codex: { turns: [], steers: [] },
    deepseek: { turns: [], steers: [] },
  };
  try {
    for (const engine of ["codex", "deepseek"] as const) {
      const secret = randomBytes(32).toString("base64url"), stateDir = path.join(root, engine);
      await mkdir(stateDir);
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine, locale: "zh" }));
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,?)", [engine, `${engine}-bot`, hashSecret(secret), engine]);
      const state = fixtures[engine];
      gateways.push(await attachGateway({
        stateDir,
        url: hub.instanceUrl.replace("http", "ws") + "/instance",
        secret,
        botId: engine,
        engine,
        runtime: createCoreServiceRuntime(),
        bridge: {
          supportsSteering: () => true,
          steerActiveTurn: async input => {
            if (state.rejectReason) {
              const reason = state.rejectReason;
              state.rejectReason = undefined;
              state.release?.();
              throw new EngineSteeringRejectedError(reason);
            }
            state.steers.push(input.text);
            return true;
          },
          handleAuthorizedMessage: async input => {
            state.turns.push(input.text);
            if (state.turns.length === 1) {
              await input.onEngineEvent?.({ type: "assistant_text", text: `${engine} 正在回答第一轮`, delta: true });
              await new Promise<void>(resolve => {
                state.release = resolve;
                input.abortSignal?.addEventListener("abort", resolve, { once: true });
              });
              state.release = undefined;
              return { text: `${engine} 第一轮完成` };
            }
            return { text: `${engine} 新轮次回复：${input.text}` };
          },
        },
      }));
      await hub.store.createConversation("owner", [engine], `${engine} 插话测试`, `chat_${engine}`);
    }

    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);

    const input = page.getByRole("textbox", { name: "消息", exact: true });
    const send = page.getByRole("button", { name: "发送消息", exact: true });

    for (const engine of ["codex", "deepseek"] as const) {
      const state = fixtures[engine];
      await selectConversation(page, `${engine} 插话测试`);
      await input.fill("开始第一轮");
      await send.click();
      await expect(page.getByRole("main").getByText(`${engine} 正在回答第一轮`, { exact: true })).toBeVisible();

      // No queue switcher or extra steer button clutters the composer; advanced menu keeps next-turn send.
      await expect(page.locator(".claude-send-choice")).toHaveCount(0);
      await expect(page.locator(".composer-steer")).toHaveCount(0);
      await page.getByRole("button", { name: "更多聊天操作", exact: true }).click();
      await expect(page.getByRole("button", { name: "作为下一轮发送", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");

      // Ordinary send steers directly without any extra menu choice.
      await input.fill(`${engine} 直接插话`);
      await send.click();
      await expect.poll(() => state.steers).toEqual([`${engine} 直接插话`]);
      await expect(input).toHaveValue("");
      expect(state.turns).toEqual(["开始第一轮"]);

      // Steer refused as idle/stale right as the reply ends falls back silently to a normal new message.
      state.rejectReason = engine === "codex" ? "idle" : "stale";
      await input.fill(`${engine} 结束瞬间发送`);
      await send.click();
      await expect(page.getByRole("main").getByText(`${engine} 新轮次回复：${engine} 结束瞬间发送`, { exact: true })).toBeVisible();
      await expect(page.locator(".error-banner")).toHaveCount(0);
      await expect(page.getByRole("button", { name: /管理待执行消息/ })).toHaveCount(0);
      await expect(page.locator(".steering-receipt.rejected")).toHaveCount(0);
      await expect(page.getByText(/当前回答已结束|未投递|未发送/)).toHaveCount(0);
      expect(state.turns).toEqual(["开始第一轮", `${engine} 结束瞬间发送`]);
    }
    expect(errors).toEqual([]);
  } finally {
    for (const engine of ["codex", "deepseek"] as const) fixtures[engine].release?.();
    for (const gw of gateways) await gw.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("non-steering engine runs busy sends as next turn with subtle inline hint and hides queue panel until >=2 waiting items", async ({ page }) => {
  test.setTimeout(60_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "composer-nosteer-"));
  const stateDir = path.join(root, "kimi");
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "kimi", locale: "zh" }));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const turns: string[] = [];
  let releaseTurn1: (() => void) | undefined;
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('kimi','Kimi',?,'kimi')", [hashSecret(secret)]);
  const chat = await hub.store.createConversation("owner", ["kimi"], "无引导对话", "kimi_chat");
  const gateway = await attachGateway({
    stateDir,
    url: hub.instanceUrl.replace("http", "ws") + "/instance",
    secret,
    botId: "kimi",
    engine: "kimi",
    runtime: createCoreServiceRuntime(),
    bridge: {
      supportsSteering: () => false,
      handleAuthorizedMessage: async input => {
        turns.push(input.text);
        if (turns.length === 1) {
          await input.onEngineEvent?.({ type: "assistant_text", text: "第一轮长回复中", delta: true });
          await new Promise<void>(resolve => {
            releaseTurn1 = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "第一轮结束" };
        }
        return { text: `后续回复：${input.text}` };
      },
    },
  });
  try {
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await selectConversation(page, chat.title);

    const input = page.getByRole("textbox", { name: "消息", exact: true });
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    await input.fill("第一轮问题");
    await send.click();
    await expect(page.getByRole("main").getByText("第一轮长回复中", { exact: true })).toBeVisible();

    // 1 waiting item: no red error, no queue trigger bar, subtle inline hint under user's message.
    await input.fill("第一条排队追问");
    await send.click();
    await expect(page.locator(".error-banner")).toHaveCount(0);
    const firstFollowRow = page.locator(".message.user").filter({ hasText: "第一条排队追问" });
    await expect(firstFollowRow.locator(".user-queued-hint")).toHaveText("将在当前回复结束后处理");
    await expect(page.getByRole("button", { name: /管理待执行消息/ })).toHaveCount(0);

    // 2 waiting items: queue trigger panel appears.
    await input.fill("第二条排队追问");
    await send.click();
    await expect(page.getByRole("button", { name: "管理待执行消息，共 2 条", exact: true })).toBeVisible();

    // Releasing turn 1 processes both messages automatically and clears the waiting hints.
    releaseTurn1?.();
    await expect(page.getByRole("main").getByText("后续回复：第二条排队追问", { exact: true })).toBeVisible();
    await expect(page.locator(".user-queued-hint")).toHaveCount(0);
    expect(turns).toEqual(["第一轮问题", "第一条排队追问", "第二条排队追问"]);
  } finally {
    releaseTurn1?.();
    await gateway.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
