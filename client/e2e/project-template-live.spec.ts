import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hostProcessEnvironment } from "../../src/host-cli/environment.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test("run the built-in discussion from the canvas with live Codex Bots", async ({ page }, info) => {
  test.skip(process.env.PROJECT_LIVE_DISCUSSION !== "1", "Opt in to three real model calls on an isolated Host");
  test.setTimeout(320000);
  page.setDefaultTimeout(20000);
  const root = await mkdtemp(path.join(os.tmpdir(), "project-discussion-ui-"));
  const workspace = path.join(root, "example");
  await mkdir(workspace);
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist"),
    managedBots: { entrypoint: path.resolve("../dist/src/index.js"), env: hostProcessEnvironment() } });
  try {
    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Template check");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    const panel = page.locator(".prj-dialog");
    await expect(page.locator(".prj-totals:visible")).toContainText("0 个工程", { timeout: 20000 });
    await page.getByRole("button", { name: "新建工程", exact: true }).first().click();
    await panel.getByLabel("工程名称").fill("工作流实测");
    await panel.getByLabel(/SuperAgent · 引擎/).selectOption("codex");
    await panel.getByRole("button", { name: "添加文件夹" }).click();
    const folder = panel.getByLabel("文件夹路径", { exact: true });
    await folder.fill(workspace);
    await folder.press("Enter");
    await panel.getByRole("button", { name: "创建工程并打开对话" }).click();
    await page.getByRole("button", { name: "查看 工作流实测 的工作流" }).click();
    await panel.getByRole("button", { name: "多方讨论", exact: true }).click();
    const launch = panel.getByRole("button", { name: "启动工作流", exact: true });
    await panel.getByLabel("任务描述").fill("是否应该用工作流取代群聊？每个角色用中文回答，不超过100字。仅讨论，不调用工具、不联网、不修改文件。");
    await expect(launch).toBeDisabled();
    for (const role of ["方案设计", "独立评审", "讨论主持"]) {
      await panel.getByRole("button", { name: "分配执行 Bot" }).click();
      const inspector = panel.locator(".pw-inspector");
      const name = inspector.getByLabel("Bot 名称", { exact: true });
      if (!await name.isVisible()) await inspector.locator(".prj-worker-form summary").click();
      await name.fill(role);
      await inspector.getByRole("button", { name: "创建并选用" }).click();
      await expect(panel.locator(".pw-card").filter({ hasText: role })).toHaveCount(1, { timeout: 20000 });
    }
    await panel.locator(".pw-inspector").getByRole("button", { name: "关闭", exact: true }).click();
    await expect(launch).toBeEnabled();
    await panel.screenshot({ path: info.outputPath("assigned.png"), animations: "disabled" });
    const started = Date.now();
    await launch.click();
    console.log("Started the original discussion template on the canvas");
    await expect(panel.getByText(/已完成 · 3\/3|失败 ·/).first()).toBeVisible({ timeout: 240000 });
    await expect(panel.getByText(/已完成 · 3\/3/)).toBeVisible();
    await panel.getByText("结果", { exact: true }).click();
    const result = panel.locator(".pw-command .pw-output");
    await expect(result).toContainText(/讨论|群聊|工作流/);
    console.log("Three nodes complete in seconds:", Math.round((Date.now() - started) / 1000), await result.innerText());
    await panel.screenshot({ path: info.outputPath("completed.png"), animations: "disabled" });
    await panel.getByRole("button", { name: "引用到工程对话" }).click();
    const message = page.locator(".conversation-main .markdown").filter({ hasText: "工作流更新 · 1" }).first();
    await expect(message).toContainText("多方讨论", { timeout: 20000 });
    await message.screenshot({ path: info.outputPath("report.png"), animations: "disabled" });
  } catch (error) {
    await page.locator(".prj-dialog").first().screenshot({ path: info.outputPath("error.png"), timeout: 3000 }).catch(() => {});
    throw error;
  } finally {
    await hub.close();
  }
});
