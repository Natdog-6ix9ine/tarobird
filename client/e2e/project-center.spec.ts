import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { BotManager } from "../../src/hub/bot-manager.js";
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
  await expect(page.locator(".prj-totals:visible")).toContainText("0 个工程", { timeout: 18000 });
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

test("creation form warns when the default engine cannot serve locked roles and sends the shown settings", async ({ page }) => {
  await withHub(async (hub, folder) => {
    await page.route("**/api/bots/catalog*", route => route.fulfill({ json: catalog }));
    await page.route("**/api/workspaces", route => route.request().method() === "GET"
      ? route.fulfill({ json: { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] } })
      : route.continue());
    await pair(page, hub);
    await page.locator(".prj-list").getByRole("button", { name: "新建工程", exact: true }).click();
    const dialog = page.locator(".prj-dialog");
    await expect(dialog.getByRole("heading", { name: "新建工程" })).toBeVisible();
    const engineSelect = dialog.getByLabel("默认引擎", { exact: true });
    await expect(engineSelect).toHaveValue("claude");
    await expect(dialog.locator(".prj-role-warning")).toHaveCount(0);
    await engineSelect.selectOption("codex");
    await expect(dialog.locator(".prj-role-warning")).toHaveCount(4);
    await expect(dialog.getByRole("button", { name: "创建工程并打开对话", exact: true })).toBeDisabled();

    await dialog.getByLabel("工程名称", { exact: true }).fill("Lab");
    await dialog.getByLabel("工作目录", { exact: true }).selectOption(folder);
    await expect(dialog.getByRole("button", { name: "创建工程并打开对话", exact: true })).toBeDisabled();

    await engineSelect.selectOption("claude");
    await expect(dialog.locator(".prj-role-warning")).toHaveCount(0);
    const responsePromise = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/projects"));
    await dialog.getByRole("button", { name: "创建工程并打开对话", exact: true }).click();
    const response = await responsePromise;
    expect(response.status(), await response.text()).toBe(201);
    const body = response.request().postDataJSON() as { name: string; folders: string[]; engine: string; bots?: Record<string, unknown> };
    expect(body).toEqual(expect.objectContaining({ name: "Lab", folders: [folder], engine: "claude" }));
    // What the form shows is what the Host gets: every Bot, on the chosen engine and model.
    const shown = { engine: "claude", model: "sonnet", effort: "high" };
    expect(body.bots).toEqual({ sa: shown, reviewer: shown, planning: shown, requirement: shown, executor: shown, creator: shown });
    const created = await response.json() as { id: string };
    await expect.poll(async () => (await hub.projects.get("owner", created.id, async () => {})).name).toBe("Lab");
    await expect(dialog).toHaveCount(0);
  });
});

test("Bot management lists the built-in Bots and opens settings from 设置", async ({ page }) => {
  await withHub(async (hub, folder) => {
    await pair(page, hub);
    const manager = hub["botManager"]!, guard = async () => {};
    const project = await hub.projects.create("owner", { name: "Lab", requestId: "lab", folders: [folder], engine: "claude" }, manager, guard);
    await page.locator(".prj-row").filter({ hasText: "刷新" }).getByRole("button", { name: "刷新", exact: true }).click();
    const item = page.locator(".prj-item").filter({ hasText: "Lab" });
    await expect(item).toBeVisible({ timeout: 12000 });
    await item.getByRole("button", { name: "管理 Bot", exact: true }).click();
    const dialog = page.locator(".prj-dialog");
    const section = dialog.getByLabel("Bot 管理", { exact: true });
    await expect(section).toBeVisible();
    const rowNames = await dialog.locator(".prj-bot-row strong").allTextContents();
    expect(rowNames).toEqual(["SuperAgent", "规划", "需求", "通用执行", "创建", "审批员"]);
    await expect(dialog.locator(".prj-bot-row")).toHaveCount(6);
    const first = dialog.locator(".prj-bot-row").first();
    await expect(first).toContainText("与你对话");
    await expect(first.locator(".prj-bot-model")).toContainText(/claude/i);
    await expect(first.locator(".prj-bot-state")).toHaveText(/在线|离线|状态未知/);
    await expect(dialog.getByLabel("工程审批", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "设置 SuperAgent", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
});
