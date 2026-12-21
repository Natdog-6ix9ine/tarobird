import { test, expect, type Page, type TestInfo } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { RunJournal } from "../../src/hub/run-journal.js";
import type { RunSummary } from "../../src/client-protocol/run.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { settleReadingLayout } from "./fixtures/reading-position.js";
import { openSettings, closeSettings } from "./fixtures/settings.js";

test.use({ serviceWorkers: "block" });

async function fixture(info: TestInfo) {
  const stateDir = info.outputPath("hub");
  await mkdir(stateDir, { recursive: true });
  const hub = await HubServer.start({ stateDir, clientDir: path.resolve("dist") });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('sample','示例助手','fixture','claude')");
  const chat = await hub.store.createConversation("owner", ["sample"], "示例资料核对", "direct");
  const { message: prompt } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "prompt", text: "请核对两份示例资料。", attachments: [] });
  const now = Date.now();
  const run = (id: string): RunSummary => ({ version: 1, id, revision: 1, phase: "done", startedAt: now - 3500,
    updatedAt: now, endedAt: now, count: 1, completed: 1, failed: 0, truncated: false });
  const parent = () => hub.store.publishBotMessage("sample", { id: "parent", conversationId: chat.id, replyTo: prompt.id, status: "complete", blocks: [{ type: "card",
    elements: [{ type: "markdown", id: "md_1", text: "我已分派两项核对。" }], extra: { nativeRun: run("parent_run") } }] });
  const child = (id: string, label: string, text: string, fold = true, replyTo = prompt.id) => hub.store.publishBotMessage("sample", { id, conversationId: chat.id, replyTo, status: "complete", blocks: [{ type: "card",
    elements: [{ type: "markdown", id: "md_1", text }], extra: {
      scopedRun: { ...run(id), ...(fold && { foldIntoParent: true }) }, scopedTask: { version: 1, kind: "subagent", label },
      backgroundTask: { version: 1, origin: "bound", status: "done" },
    } }] });
  const answer = (id: string, text: string) => hub.store.publishBotMessage("sample", { id, conversationId: chat.id, replyTo: prompt.id, status: "complete", blocks: [{ type: "text", text }] });
  return { hub, chat, now, parent, child, answer };
}

async function openChat(page: Page, { hub, chat }: Awaited<ReturnType<typeof fixture>>, theme?: "light" | "dark") {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
  await showDisconnectedBots(page);
  if (theme) {
    await openSettings(page);
    await page.getByLabel("主题", { exact: true }).selectOption(theme);
    await closeSettings(page);
  }
  await selectConversation(page, chat.title);
}

for (const { width, height, theme } of [{ width: 1360, height: 900, theme: "light" }, { width: 390, height: 844, theme: "dark" }] as const) {
  test(`folded reports stay inside the parent process at ${width}px (${theme})`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    const data = await fixture(info);
    try {
      await data.parent();
      await new RunJournal(data.hub.store).writeScoped("sample", { conversationId: data.chat.id, messageId: "parent", runId: "parent_run", entries: [
        { seq: 1, revision: 1, at: data.now, kind: "tool", status: "done", name: "Read", output: "子任务过程线索", scope: { id: "scope_sources", kind: "subagent", label: "核对来源" } },
      ] });
      await data.child("sources", "核对来源", "两份资料的来源一致。");
      await data.child("legacy", "旧式后台任务", "旧主机的独立报告。", false);
      await data.answer("summary", "主助手总结：来源一致，清单完整，可以交付。");
      await openChat(page, data, theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const scroller = page.locator(".message-scroll");
      const parent = scroller.locator('[data-message-id="parent"]');
      const steps = parent.locator(".folded-task-steps");
      await expect(scroller.locator("article.bot").last()).toHaveAttribute("data-message-id", "summary");
      await expect(page.locator('[data-message-id="legacy"]')).toContainText("旧主机的独立报告。");
      await expect(scroller).not.toContainText("两份资料的来源一致。");
      await settleReadingLayout(scroller);
      const scrollTop = await scroller.evaluate(node => node.scrollTop);
      await page.evaluate(() => { document.hasFocus = () => false; });
      await data.child("checklist", "检查清单", "清单中的所有示例条目均已核对。", true, "parent");
      await expect.poll(() => page.evaluate(async () => {
        for (const { name } of await indexedDB.databases()) {
          if (!name) continue;
          const cache = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
          try {
            if (!cache.objectStoreNames.contains("messages") || !cache.objectStoreNames.contains("activity")) continue;
            const revision = cache.transaction(["messages", "activity"]);
            const message = await new Promise<{ conversationId: string } | undefined>((resolve, reject) => { const request = revision.objectStore("messages").get("checklist"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
            if (!message) continue;
            return await new Promise<string[]>((resolve, reject) => { const request = revision.objectStore("activity").get(message.conversationId); request.onsuccess = () => resolve(Object.keys(request.result?.unread ?? {})); request.onerror = () => reject(request.error); });
          } finally { cache.close(); }
        }
        return ["checklist"];
      })).not.toContain("checklist");
      await settleReadingLayout(scroller);
      expect(await scroller.evaluate(node => node.scrollTop)).toBe(scrollTop);
      await expect(scroller.locator("article.bot").last()).toHaveAttribute("data-message-id", "summary");
      await expect(scroller.locator('[data-message-id="sources"], [data-message-id="checklist"], .background-task-group')).toHaveCount(0);

      await parent.getByRole("button", { name: "查看运行过程", exact: true }).click();
      const sources = steps.getByRole("button", { name: "子任务完成 · 核对来源" });
      await expect(sources).toHaveAttribute("aria-expanded", "false");
      await expect(steps.getByRole("button", { name: "子任务完成 · 检查清单" })).toBeVisible();
      await sources.click();
      await expect(steps.getByText("两份资料的来源一致。")).toBeVisible();
      await expect(scroller.locator('[data-message-id="summary"]')).toContainText("主助手总结：来源一致，清单完整，可以交付。");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width === 390) await scroller.screenshot({ path: path.resolve("../ui-shots/h5-subagent-fold.png"), animations: "disabled" });

      await parent.locator(".native-run-heading .run-overflow-trigger").click();
      await page.getByRole("textbox", { name: "搜索过程记录" }).fill("子任务过程线索");
      await page.getByRole("textbox", { name: "搜索过程记录" }).press("Enter");
      await expect(parent.locator(".run-step")).toContainText("核对来源");
      const downloaded = page.waitForEvent("download");
      await parent.getByRole("button", { name: "导出过程记录" }).click();
      const file = await downloaded;
      expect(file.suggestedFilename()).toBe("run-parent_run.json");
      expect(await readFile((await file.path())!, "utf8")).toContain("子任务过程线索");
    } finally { await data.hub.close(); }
  });
}

test("missing or virtualized parents share a compact fallback without a timeline row", async ({ page }, info) => {
  const data = await fixture(info);
  try {
    await data.parent();
    await data.child("offscreen", "旧轮次", "旧轮次的报告。", true, "parent");
    await data.child("unloaded", "缺失父回复", "缺页时仍可展开的报告。", true, "not_loaded");
    for (let index = 0; index < 85; index++) await data.answer(`filler_${index}`, `示例历史消息 ${index}`);
    await data.answer("summary", "主助手最后总结。");
    await openChat(page, data);
    const scroller = page.locator(".message-scroll");
    const summary = page.locator(".folded-task-dock summary");
    await expect(scroller.locator('[data-message-id="summary"]')).toBeInViewport();
    await expect(scroller.locator('[data-message-id="parent"]')).toHaveCount(0);
    await expect(summary).toHaveText("2 个子任务已完成");
    await expect(scroller.locator('[data-message-id="offscreen"], [data-message-id="unloaded"]')).toHaveCount(0);
    await summary.click();
    await scroller.getByRole("button", { name: "子任务完成 · 缺失父回复" }).click();
    await expect(scroller.getByText("缺页时仍可展开的报告。")).toBeVisible();
    await summary.click();
    await scroller.hover();
    await page.mouse.wheel(0, -100000);
    await expect(scroller.locator('[data-message-id="parent"]')).toBeInViewport();
    await expect(summary).toHaveText("1 个子任务已完成");
  } finally { await data.hub.close(); }
});
