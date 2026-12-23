import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProjectBotCommand } from "../../src/client-protocol/projects.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

test("observe mode settings toggle, picker and interval persist through the project command API", async ({ page }, info) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "project-observe-e2e-"));
  const folder = path.join(root, "workspace");
  await mkdir(folder);
  const hub = await HubServer.start({
    stateDir: path.join(root, "hub"),
    clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } },
  });
  try {
    const guard = async () => {};
    const manager = hub["botManager"]!;
    manager.engineAvailable = () => true;
    manager["launch"] = () => undefined;
    await hub.profile.update({ name: "演示主机", revision: (await hub.profile.read()).revision });

    const created = await hub.projects.create("owner", { name: "观察工程", requestId: "observe_e2e", folders: [folder], engine: "codex" }, manager, guard);
    const withWorker = await hub.projects.worker("owner", created, { action: "create", requestId: "observe_worker", name: "执行员", approval: false }, manager, guard);
    const workerId = withWorker.workers!.find(worker => worker.name === "执行员")!.id;
    const commands: ProjectBotCommand[] = [];
    const original = hub.projects.worker.bind(hub.projects);
    hub.projects.worker = async (...args) => {
      commands.push(args[2]);
      return original(...args);
    };

    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Local");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
    await expect(page.locator(".prj-totals:visible")).toContainText("1 个工程", { timeout: 18_000 });

    const open = async () => {
      await page.reload();
      await page.getByRole("button", { name: "查看 观察工程 的工作流", exact: true }).first().click({ timeout: 18_000 });
      const panel = page.getByRole("region", { name: "工程观察" });
      await expect(panel).toBeVisible();
      return {
        panel,
        toggle: panel.getByLabel("观察模式"),
        picker: panel.getByLabel("观察 Bot"),
        interval: panel.getByLabel("观察间隔（分钟）"),
      };
    };

    const first = await open();
    await expect(first.toggle).not.toBeChecked();
    await expect(first.panel.getByRole("status")).toHaveText("当前：未开启");
    await expect(first.picker.locator("option").first()).toContainText("默认（审批员）");
    await expect(first.picker.locator(`option[value="${workerId}"]`)).toHaveCount(1);
    await expect(first.interval).toHaveValue("120");

    await first.toggle.check();
    await first.picker.selectOption(workerId);
    await first.interval.fill("30");
    await expect(first.panel).toContainText("未保存的更改");
    const savedResponse = page.waitForResponse(response => response.url().endsWith(`/api/projects/${created.id}/bots`) && response.request().method() === "POST");
    await first.panel.getByRole("button", { name: "保存观察设置", exact: true }).click();
    expect((await savedResponse).ok()).toBe(true);
    await expect(first.panel.getByRole("status")).toContainText("当前：已开启 · 执行员 · 每 30 分钟");
    expect(commands.at(-1)).toEqual({ action: "observe", enabled: true, botId: workerId, intervalMinutes: 30 });
    expect((await hub.projects.get("owner", created.id, guard)).observe).toEqual({ enabled: true, botId: workerId, intervalMinutes: 30 });

    const second = await open();
    await expect(second.toggle).toBeChecked();
    await expect(second.picker).toHaveValue(workerId);
    await expect(second.interval).toHaveValue("30");
    await expect(second.panel.getByRole("status")).toContainText("当前：已开启 · 执行员 · 每 30 分钟");
    await expect(second.panel).toContainText("尚未观察");

    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => second.panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await second.panel.screenshot({ path: info.outputPath("observe-panel.png"), animations: "disabled" });
    await page.setViewportSize({ width: 1360, height: 900 });

    // Invalid intervals cannot be saved and show a clear hint instead.
    await second.interval.fill("10");
    await expect(second.panel.getByRole("alert")).toContainText("间隔不能少于 30 分钟");
    await expect(second.panel.getByRole("button", { name: "保存观察设置", exact: true })).toBeDisabled();
    await second.interval.fill("30");

    await second.toggle.uncheck();
    const disabledResponse = page.waitForResponse(response => response.url().endsWith(`/api/projects/${created.id}/bots`) && response.request().method() === "POST");
    await second.panel.getByRole("button", { name: "保存观察设置", exact: true }).click();
    expect((await disabledResponse).ok()).toBe(true);
    await expect(second.panel.getByRole("status")).toHaveText("当前：未开启");
    expect(commands.at(-1)).toEqual({ action: "observe", enabled: false, botId: workerId, intervalMinutes: 30 });
    expect((await hub.projects.get("owner", created.id, guard)).observe).toEqual({ enabled: false, botId: workerId, intervalMinutes: 30 });
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
