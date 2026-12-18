import { chromium, expect } from "@playwright/test";
import { mkdtempDisposable } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "../e2e/fixtures/mobile.js";
import { preparePairing } from "../e2e/fixtures/pairing-invite.js";
import { closeSettings, openSettings, selectPaletteForCoverage } from "../e2e/fixtures/settings.js";

process.env.TAROBOT_MODEL_DISCOVERY = "0";
const shots = process.argv[2];
const state = await mkdtempDisposable(path.join(os.tmpdir(), "tarobird-fonts-"));
const hub = await HubServer.start({ stateDir: state.path, clientDir: path.resolve("dist") });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1240, height: 824 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  const capture = async (name: string) => {
    await page.mouse.move(6, 6);
    await page.evaluate(() => document.fonts.ready);
    if (shots) await page.screenshot({ path: path.join(shots, `font-${name}.png`), animations: "disabled" });
  };
  await hub.profile.update({ name: "Demo Host", revision: (await hub.profile.read()).revision });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('editor','编辑助手','fixture')");
  const chat = await hub.store.createConversation("owner", ["editor"], "工作流周报", "weekly");
  await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "weekly", text: "帮我整理一份中英双语周报，方便明天的团队例会使用。", attachments: [] });
  await hub.store.publishBotMessage("editor", { conversationId: chat.id, status: "complete", blocks: [{ type: "text", text:
    "**TaroBird 工作流 · Weekly Review**\n\n本周完成了 12 项任务，其中 3 项已通过设计评审。下周的重点是缩短从初稿到发布的时间。\n\nWe completed 12 tasks this week. Three passed design review. Next week, we’ll focus on getting drafts to publication faster.\n\n**明日安排 · Next steps**\n\n- 09:30　核对发布清单 · Review the release checklist\n- 14:00　讨论读者反馈 · Discuss reader feedback\n\n会议记录保存在 `weekly-notes.md`。" }] });
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await showDisconnectedBots(page);
  await waitForClientOnline(page);
  await selectConversation(page, chat.title);
  const body = page.locator("body");
  const reply = page.locator(".message.bot .markdown p").filter({ hasText: "本周完成" });
  const loaded = () => page.evaluate(() => [...new Set([...document.fonts].filter(face => face.status === "loaded").map(face => face.family))].join(", "));
  await expect(reply).toBeVisible();
  await expect.poll(loaded).toMatch(/Noto Sans SC/);
  expect(await loaded()).not.toMatch(/Inter|WenKai/);
  for (const [font, family] of [["ubuntu", /^Ubuntu,.*Noto Sans SC/], ["system", /^-apple-system,.*Segoe UI/], ["inter", /^Inter,.*Noto Sans SC/], ["wenkai", /^"LXGW WenKai"/]] as const) {
    await openSettings(page);
    const option = page.locator(`input[name="app-font"][value="${font}"]`);
    if (font === "ubuntu") {
      await expect(option).toBeChecked();
      await page.getByRole("heading", { name: "外观", exact: true }).evaluate(element => element.scrollIntoView({ block: "start" }));
      await expect.poll(loaded).toContain("WenKai");
      await expect.poll(loaded).toContain("Inter");
      await capture("picker");
    } else await option.check();
    await expect(body).toHaveCSS("font-family", family);
    await closeSettings(page);
    await expect(reply).toHaveCSS("font-family", await body.evaluate(element => getComputedStyle(element).fontFamily));
    await expect(page.locator(".message.bot .markdown code")).toHaveCSS("font-family", /monospace/);
    await capture(font);
    console.log(`${font}: body and reply match ${family}`);
  }
  await page.reload();
  await waitForClientOnline(page);
  await expect(body).toHaveCSS("font-family", /WenKai/);
  await openSettings(page);
  await selectPaletteForCoverage(page, "cli");
  await expect(body).toHaveCSS("font-family", /JetBrains Mono/);
  await selectPaletteForCoverage(page, "mono");
  await expect(body).toHaveCSS("font-family", /WenKai/);
  await page.locator('input[name="app-font"][value="inter"]').check();
  await page.locator("#language").selectOption("ja");
  await expect(body).toHaveCSS("font-family", /^Inter,.*Hiragino Sans/);
  await expect(body).not.toHaveCSS("font-family", /Noto Sans SC/);
  console.log("Reload, CLI override, Japanese fallback and code font verified.");
} finally {
  await browser.close();
  await hub.close();
  await state.remove();
}
