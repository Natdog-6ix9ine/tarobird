import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { BotManager } from "../../src/hub/bot-manager.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

const catalog = [
  { id: "codex", available: true, catalogStatus: "ready", models: [{ id: "", efforts: [""] }, { id: "gpt-5", efforts: ["", "low", "high"] }], defaultModel: "gpt-5", defaultEffort: "low" },
  { id: "deepseek", available: true, catalogStatus: "ready", models: [{ id: "", efforts: [""] }, { id: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: ["", "high", "max"] }], defaultModel: "deepseek-v4.1-flash", defaultEffort: "high" },
];

async function withHub(run: (hub: HubServer) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "assistant-"));
  const prototype = BotManager.prototype as unknown as { launch: (id: string) => void };
  const { launch } = prototype, { engineAvailable, engineCatalog } = BotManager.prototype;
  prototype.launch = () => undefined;
  BotManager.prototype.engineAvailable = (id: string) => catalog.some(item => item.id === id);
  BotManager.prototype.engineCatalog = (async (id: string) => catalog.find(item => item.id === id) ?? { ...catalog[0], id, available: false }) as unknown as typeof engineCatalog;
  await mkdir(path.join(root, "workspace"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try { await run(hub); } finally {
    prototype.launch = launch;
    Object.assign(BotManager.prototype, { engineAvailable, engineCatalog });
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function pair(page: Page, hub: HubServer, phone = false) {
  await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill("Local");
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
  if (phone) await page.locator("nav:visible").getByRole("button", { name: "工程", exact: true }).click({ timeout: 18_000 });
  await expect(page.locator(".prj-list[data-loaded=true]:visible")).toBeVisible({ timeout: 18_000 });
}

const state = async (hub: HubServer) => {
  const bots = (await hub.store.bots("owner")).filter(bot => bot.name === "助理");
  return { bots, chats: (await hub.store.conversations("owner")).filter(chat => chat.botIds.includes(bots[0]?.id ?? "")) };
};

test("first start leads to the assistant, which then stays one click away", async ({ page }, info) => {
  test.setTimeout(120_000);
  await withHub(async hub => {
    await pair(page, hub);
    const welcome = page.locator(".prj-welcome:visible");
    await expect(welcome.getByRole("heading", { name: "欢迎使用 TaroBird" })).toBeVisible();
    const start = welcome.getByRole("button", { name: "开始使用", exact: true });
    await expect(start).toBeEnabled({ timeout: 12_000 });
    await page.screenshot({ path: info.outputPath("1-welcome.png") });
    await start.click();

    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    await expect(composer).toBeVisible({ timeout: 12_000 });
    const entry = page.locator(".prj-nav-item.prj-assistant:visible");
    await expect(entry).toHaveAttribute("aria-current", "page");
    await page.getByRole("button", { name: "帮我建第一个工程", exact: true }).click();
    await expect(composer).toHaveValue("帮我建第一个工程");
    // Its rights are fixed, so the chat offers no permission menu.
    await expect(page.getByRole("button", { name: "调整权限" })).toHaveCount(0);
    expect((await state(hub)).chats).toHaveLength(1);
    await page.screenshot({ path: info.outputPath("2-chat.png") });

    await page.locator(".prj-nav-item:visible", { hasText: "Bot" }).click();
    const group = page.getByRole("region", { name: "助理", exact: true });
    await expect(group).toBeVisible();
    await expect(group).toContainText("deepseek-v4.1-flash");
    // The assistant is not one of the owner's own Bots.
    await expect(page.getByRole("region", { name: "我的 Bot", exact: true })).not.toContainText("助理");
    await page.screenshot({ path: info.outputPath("3-bots.png") });
    await group.locator(".bots-post-toggle").click();
    await page.screenshot({ path: info.outputPath("4-settings.png") });
    await group.getByRole("button", { name: "取消", exact: true }).click();
    await group.getByRole("button", { name: "打开对话", exact: true }).click();
    await expect(composer).toHaveValue("帮我建第一个工程");
    const { bots, chats } = await state(hub);
    expect([bots.length, chats.length]).toEqual([1, 1]);
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("the project page offers the assistant and its first choice", async ({ page }, info) => {
    test.setTimeout(120_000);
    await withHub(async hub => {
      await pair(page, hub, true);
      const entry = page.locator(".prj-nav-item.prj-assistant:visible");
      await expect(entry).toBeVisible();
      await page.screenshot({ path: info.outputPath("1-projects.png") });
      await entry.click();
      const start = page.getByRole("dialog", { name: "助理" }).getByRole("button", { name: "开始使用", exact: true });
      await expect(start).toBeEnabled({ timeout: 12_000 });
      await page.screenshot({ path: info.outputPath("2-setup.png") });
      await start.click();
      await expect(page.getByRole("textbox", { name: "消息", exact: true })).toBeVisible({ timeout: 12_000 });
      await page.screenshot({ path: info.outputPath("3-chat.png") });
      expect((await state(hub)).chats).toHaveLength(1);
    });
  });
});
