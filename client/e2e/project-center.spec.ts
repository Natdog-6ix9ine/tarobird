import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { BotManager } from "../../src/hub/bot-manager.js";
import { roleDefaults } from "../../tests/helpers/role-defaults.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

const catalog = {
  engines: [
    { id: "codex", available: true, catalogStatus: "ready", models: [
      { id: "", efforts: [""] }, { id: "gpt-5", efforts: ["low", "medium", "high"] },
    ], defaultModel: "gpt-5", defaultEffort: "medium" },
    { id: "claude", available: true, catalogStatus: "ready", models: [
      { id: "", efforts: [""] }, { id: "sonnet", efforts: ["low", "medium", "high"] },
    ], defaultModel: "sonnet", defaultEffort: "high" },
    { id: "deepseek", available: true, catalogStatus: "ready", models: [
      { id: "", efforts: [""] }, { id: "deepseek-v4.1-flash", efforts: ["high", "max"] },
    ], defaultModel: "deepseek-v4.1-flash", defaultEffort: "high" },
  ],
};

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill("Local");
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
  await expect(page.locator(".prj-list[data-loaded=true]:visible")).toBeVisible({ timeout: 18000 });
}

async function withHub(run: (hub: HubServer, folder: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-center-"));
  const folder = path.join(root, "workspace");
  const prototype = BotManager.prototype as unknown as { launch: (id: string) => void };
  const { launch } = prototype, { engineAvailable, engineCatalog } = BotManager.prototype;
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    await mkdir(folder);
    prototype.launch = () => undefined;
    BotManager.prototype.engineAvailable = () => true;
    BotManager.prototype.engineCatalog = (async (id: string) => catalog.engines.find(item => item.id === id)!) as unknown as typeof engineCatalog;
    await run(hub, folder);
  } finally {
    prototype.launch = launch;
    BotManager.prototype.engineAvailable = engineAvailable;
    BotManager.prototype.engineCatalog = engineCatalog;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function createProjectThroughUi(page: Page, folder: string, name: string) {
  const newButton = page.locator(".prj-add:visible");
  await expect(newButton).toBeVisible({ timeout: 12000 });
  await newButton.click();
  const dialog = page.locator(".prj-dialog");
  await expect(dialog.getByLabel("工程名称", { exact: true })).toBeVisible();
  const setup = dialog.getByRole("button", { name: "开始使用", exact: true });
  const defaults = dialog.locator('[aria-label="使用默认的 Bot 设置"]');
  await expect.poll(async () => (await setup.count()) + (await defaults.count()), { timeout: 12000 }).toBeGreaterThan(0);
  if (await setup.count()) {
    await expect(setup).toBeEnabled({ timeout: 12000 });
    await setup.click();
  }
  await expect(defaults).toBeVisible({ timeout: 12000 });
  await dialog.getByLabel("工程名称", { exact: true }).fill(name);
  await dialog.getByLabel("工作目录", { exact: true }).selectOption(folder);
  const responsePromise = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/projects"));
  await dialog.getByRole("button", { name: "创建工程并打开对话", exact: true }).click();
  const response = await responsePromise;
  expect(response.status(), await response.text()).toBe(201);
  await expect(dialog).toHaveCount(0, { timeout: 18000 });
  return response;
}

async function openProjectSettings(page: Page, name: string) {
  const item = page.locator(".prj-item").filter({ hasText: name }).first();
  await expect(item).toBeVisible({ timeout: 15000 });
  await item.locator(".prj-more").click();
  await page.locator(".prj-item-menu:visible").getByRole("button", { name: "工程设置", exact: true }).click();
}

test("creation form uses the defaults and sends only name, folders and requestId", async ({ page }) => {
  await withHub(async (hub, folder) => {
    await page.route("**/api/bots/catalog*", route => route.fulfill({ json: catalog }));
    await page.route("**/api/workspaces", route => route.request().method() === "GET"
      ? route.fulfill({ json: { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] } })
      : route.continue());
    await pair(page, hub);
    const response = await createProjectThroughUi(page, folder, "Lab");
    const body = response.request().postDataJSON() as { requestId: string; name: string; folders: string[]; engine?: unknown; bots?: unknown; tweaks?: unknown };
    expect(body).toEqual({ requestId: expect.any(String), name: "Lab", folders: [folder] });
    expect(body).not.toHaveProperty("engine");
    expect(body).not.toHaveProperty("bots");
    expect(body).not.toHaveProperty("tweaks");
    const created = await response.json() as { id: string };
    await expect.poll(async () => (await hub.projects.get("owner", created.id, async () => {})).name).toBe("Lab");
  });
});

test("project settings shows the five posts, approval, added Bots and the read-only project paths", async ({ page }) => {
  await withHub(async (hub, folder) => {
    await page.route("**/api/bots/catalog*", route => route.fulfill({ json: catalog }));
    await page.route("**/api/workspaces", route => route.request().method() === "GET"
      ? route.fulfill({ json: { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] } })
      : route.continue());
    await pair(page, hub);
    await createProjectThroughUi(page, folder, "Lab");
    await openProjectSettings(page, "Lab");
    const dialog = page.locator(".prj-dialog");
    const posts = dialog.getByLabel("岗位", { exact: true });
    await expect(posts).toBeVisible();
    await expect(posts.locator(".prj-settings-row[data-post]")).toHaveCount(5);
    const titles = await posts.locator(".prj-settings-row[data-post] strong").allTextContents();
    expect(titles).toEqual(["SuperAgent", "规划", "需求", "通用执行", "审批员"]);
    expect(titles).not.toContain("创建");
    await expect(posts.locator(".prj-settings-tag")).toHaveText(["跟随默认", "跟随默认", "跟随默认", "跟随默认", "跟随默认"]);
    await expect(dialog.getByLabel("审批", { exact: true })).toContainText("审批员决定");
    await expect(dialog.getByLabel("加入的 Bot", { exact: true })).toBeVisible();
    const projectSection = dialog.getByLabel("工程", { exact: true });
    await expect(projectSection).toContainText(folder);
    await expect(projectSection).toContainText("记忆文件夹");
    await dialog.getByRole("button", { name: "修改所有工程的默认设置", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
});

test("the Bot page steps aside for a chat and for the settings of a project", async ({ page }) => {
  await withHub(async (hub, folder) => {
    await page.route("**/api/bots/catalog*", route => route.fulfill({ json: catalog }));
    const manager = hub["botManager"]!, guard = async () => {};
    const defaults = roleDefaults("claude");
    for (const name of ["Alpha", "Beta"]) await hub.projects.create("owner", { name, requestId: name, folders: [folder] }, defaults, manager, guard);
    await pair(page, hub);
    const bots = page.locator(".bots-page:visible"), openBots = page.locator(".prj-nav:visible").getByRole("button", { name: "Bot", exact: true });
    const row = (name: string) => page.locator(".prj-item:visible").filter({ hasText: name }).locator(".prj-title");

    await row("Alpha").click();
    await openBots.click();
    await expect(bots).toBeVisible({ timeout: 12000 });
    // The chat that was open already, then another one.
    await row("Alpha").click();
    await expect(bots).toHaveCount(0);
    await openBots.click();
    await expect(bots).toBeVisible();
    await row("Beta").click();
    await expect(bots).toHaveCount(0);

    await openBots.click();
    await bots.getByRole("button", { name: "新建 Bot", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "新建 Bot", exact: true });
    await expect(dialog.getByText("可以加入任意工程", { exact: false })).toBeVisible();
    await dialog.getByRole("button", { name: "关闭新建对话", exact: true }).click();
    await expect(bots).toBeVisible();
  });
});
