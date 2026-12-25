import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { BotManager } from "../../src/hub/bot-manager.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill("Local");
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
  await expect(page.locator(".prj-list[data-loaded=true]:visible")).toBeVisible({ timeout: 18000 });
}

test("reviewer settings save card policy without a dispatch gate and clearing keeps the worker", async ({ page }) => {
  test.setTimeout(120000);
  const root = await mkdtemp(path.join(os.tmpdir(), "project-reviewer-"));
  const folder = path.join(root, "workspace");
  const prototype = BotManager.prototype as unknown as { launch: (id: string) => void };
  const { launch } = prototype, { engineAvailable } = BotManager.prototype;
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    await mkdir(folder);
    prototype.launch = () => undefined;
    BotManager.prototype.engineAvailable = () => true;
    const manager = hub["botManager"]!, guard = async () => {};
    await pair(page, hub);
    const project = await hub.projects.create("owner", { name: "工程甲", requestId: "reviewer", folders: [folder], engine: "claude" }, manager, guard);
    const reviewerId = project.approvalBotId!;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const item = page.locator(".prj-item").filter({ hasText: "工程甲" });
    await expect(item).toBeVisible({ timeout: 12000 });
    await item.locator(".prj-more").click();
    await page.locator(".prj-item-menu:visible").getByRole("button", { name: "工程设置", exact: true }).click();
    const dialog = page.locator(".prj-dialog");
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
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
