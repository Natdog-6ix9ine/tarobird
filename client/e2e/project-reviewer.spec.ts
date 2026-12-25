import { test, expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { BotManager } from "../../src/hub/bot-manager.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

const catalog = {
  engines: [
    { id: "codex", available: true, models: [{ id: "", efforts: [""] }, { id: "gpt-5", efforts: ["low", "medium", "high"] }], defaultModel: "gpt-5", defaultEffort: "medium" },
    { id: "claude", available: true, models: [{ id: "", efforts: [""] }, { id: "sonnet", efforts: ["low", "medium", "high"] }], defaultModel: "sonnet", defaultEffort: "high" },
    { id: "deepseek", available: true, models: [{ id: "", efforts: [""] }, { id: "deepseek-v4.1-flash", efforts: ["high", "max"] }], defaultModel: "deepseek-v4.1-flash", defaultEffort: "high" },
  ],
};
const defaults = {
  posts: {
    sa: { engine: "claude", model: "", effort: "" },
    planning: { engine: "claude", model: "", effort: "" },
    requirement: { engine: "claude", model: "", effort: "" },
    executor: { engine: "claude", model: "", effort: "" },
    reviewer: { engine: "claude", model: "", effort: "" },
  },
  approval: { mode: "auto", policy: "" },
};

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill("Local");
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
  await expect(page.locator(".prj-list:visible")).toBeVisible({ timeout: 18000 });
}

async function openProjectSettings(page: Page, name: string) {
  const item = page.locator(".prj-item").filter({ hasText: name }).first();
  await expect(item).toBeVisible({ timeout: 15000 });
  const direct = item.getByRole("button", { name: /^(管理 Bot|工程设置)$/ });
  if (await direct.count()) { await direct.first().click(); return; }
  const more = item.getByRole("button", { name: /更多|⋯|…|操作/ });
  if (await more.count()) {
    await more.first().click();
    await page.getByRole("menuitem", { name: "工程设置", exact: true }).click();
    return;
  }
  throw new Error("no project settings entry on the project row");
}

test("an older project keeps today's approval form and saves card policy without a dispatch gate", async ({ page }) => {
  test.setTimeout(120000);
  const root = await mkdtemp(path.join(os.tmpdir(), "project-reviewer-"));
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
    const manager = hub["botManager"]!, guard = async () => {};
    await pair(page, hub);
    const create = hub.projects.create as unknown as (...args: unknown[]) => Promise<{
      id: string; approvalBotId?: string; approvalMode?: string; tweaks?: unknown; workers?: { id: string; name: string }[];
    }>;
    const project = await create.call(hub.projects, "owner", { name: "工程甲", requestId: "reviewer", folders: [folder] }, defaults, manager, guard);
    // Make the project an older one without the defaults field, as stored before this change.
    const ownerKey = `projects:v1:${createHash("sha256").update(JSON.stringify("owner")).digest("hex")}`;
    const key = `${ownerKey}:${project.id}`;
    const store = (hub as unknown as { store: { db: {
      get: (sql: string, params: unknown[]) => Promise<{ value: string } | undefined>;
      run: (sql: string, params: unknown[]) => Promise<unknown>;
    } } }).store;
    const row = await store.db.get("SELECT value FROM meta WHERE key=?", [key]);
    const legacy = JSON.parse(row!.value) as Record<string, unknown>;
    delete legacy.tweaks;
    await store.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(legacy), key]);
    const reviewerId = project.approvalBotId!;
    await page.reload();
    await expect(page.locator(".prj-list:visible")).toBeVisible({ timeout: 18000 });
    await openProjectSettings(page, "工程甲");
    const dialog = page.locator(".prj-dialog");
    await expect(dialog.getByLabel("岗位", { exact: true })).toHaveCount(0);
    const panel = dialog.getByLabel("工程审批", { exact: true });
    await expect(panel).toBeVisible();
    await expect(dialog.getByLabel("节点派发门禁策略")).toHaveCount(0);
    const botSelect = panel.getByLabel("独立审批 Bot", { exact: true });
    const modeSelect = panel.getByLabel("单次工具卡片策略", { exact: true });
    await expect(botSelect).toHaveValue(reviewerId);
    await expect(panel.getByRole("status")).toContainText("当前：审批员");

    await modeSelect.selectOption("suggest");
    const firstSave = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith(`/api/projects/${project.id}/bots`));
    await panel.getByRole("button", { name: "确认设置", exact: true }).click();
    const firstBody = (await firstSave).postDataJSON() as Record<string, unknown>;
    expect(firstBody).toEqual(expect.objectContaining({ action: "reviewer", botId: reviewerId, mode: "suggest" }));
    expect(firstBody).not.toHaveProperty("gateMode");
    await expect.poll(async () => (await hub.projects.get("owner", project.id, guard)).approvalMode).toBe("suggest");
    await expect(panel.getByRole("status")).toContainText("仅建议");

    const policyText = "工程目录内的只读检查直接放行；发布和删除需我确认。";
    await panel.getByLabel("审批规则（可选）", { exact: true }).fill(policyText);
    const policySave = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith(`/api/projects/${project.id}/bots`));
    await panel.getByRole("button", { name: "确认设置", exact: true }).click();
    const policyBody = (await policySave).postDataJSON() as Record<string, unknown>;
    expect(policyBody).toEqual(expect.objectContaining({ action: "reviewer", botId: reviewerId, approvalPolicy: policyText }));
    expect(policyBody).not.toHaveProperty("gateMode");
    await expect.poll(async () => (await hub.projects.get("owner", project.id, guard)).approvalPolicy).toBe(policyText);

    await botSelect.selectOption("");
    const clear = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith(`/api/projects/${project.id}/bots`));
    await panel.getByRole("button", { name: "确认清除", exact: true }).click();
    const clearBody = (await clear).postDataJSON() as Record<string, unknown>;
    expect(clearBody).toEqual(expect.objectContaining({ action: "reviewer", botId: null }));
    expect(clearBody).not.toHaveProperty("gateMode");
    await expect.poll(async () => (await hub.projects.get("owner", project.id, guard)).approvalBotId).toBeUndefined();
    const cleared = await hub.projects.get("owner", project.id, guard);
    expect(cleared.workers?.some(worker => worker.name === "审批员")).toBe(true);
    await expect(panel.getByRole("status")).toHaveText("当前：人工审批");
  } finally {
    prototype.launch = launch;
    BotManager.prototype.engineAvailable = engineAvailable;
    BotManager.prototype.engineCatalog = engineCatalog;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
