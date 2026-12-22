import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema } from "../../src/client-protocol/projects.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

test("idle workflow edits directly and saves a new revision in the same family; running is read-only; pin and archive manage families", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-manage-e2e-"));
  const folder = path.join(root, "workspace");
  await mkdir(folder);
  const hub = await HubServer.start({
    stateDir: path.join(root, "hub"),
    clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } },
  });
  try {
    const manager = hub["botManager"]!;
    manager["launch"] = () => undefined;
    manager.engineAvailable = () => true;
    const guard = async () => {};
    const created = await hub.projects.create("owner", { name: "管理验收", requestId: "manage_proj", folders: [folder], engine: "codex" }, manager, guard);
    const project = await hub.projects.worker("owner", created, { action: "create", requestId: "worker", name: "执行员", approval: false }, manager, guard);
    const botId = project.workers!.find(item => item.name === "执行员")!.id;
    const host = messageHostId(hub.auth.publicKey);

    let holdRunning = false;
    const handoff = hub.botMessages.handoff.bind(hub.botMessages);
    hub.botMessages.handoff = async (...args) => {
      const receipt = await handoff(...args);
      await hub.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?", [receipt.messageId, botId]);
      if (!holdRunning) {
        await hub.store.publishBotMessage(botId, {
          conversationId: receipt.conversationId,
          replyTo: receipt.messageId,
          status: "complete",
          blocks: [{ type: "text", text: "节点执行完成" }],
        });
        await hub.store.acknowledgeDelivery(botId, receipt.messageId);
      }
      return receipt;
    };

    const makeGraph = (title: string) => ({
      layoutPreset: "free" as const,
      nodes: [{ id: "node_0", title, botId, x: 0, y: 0 }],
      edges: [],
    });

    const older = projectFlowSchema.parse(await hub.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
      action: "start",
      requestId: "older_flow",
      name: "旧日报",
      text: "整理昨日记录",
      steps: [{ instruction: "整理昨日日报" }],
      graph: makeGraph("汇总昨日"),
    })));
    await hub.agentWorkflows.tick();
    await hub.agentWorkflows.tick();
    await hub.store.db.run(
      "UPDATE meta SET value=json_set(value,'$.run.createdAt',1000,'$.run.finishedAt',2000) WHERE key=?",
      [`agent-workflow:conversation:${project.conversationId}:${older.id}`],
    );

    const recent = projectFlowSchema.parse(await hub.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
      action: "start",
      requestId: "recent_flow",
      name: "周报汇总",
      text: "整理本周进展",
      steps: [{ instruction: "初版周报指令" }],
      graph: makeGraph("撰写周报"),
    })));
    await hub.agentWorkflows.tick();
    await hub.agentWorkflows.tick();

    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Local");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());

    await page.getByRole("button", { name: "查看 管理验收 的工作流" }).click({ timeout: 18_000 });
    const panel = page.locator(".prj-dialog");

    // Default sort: most recent use first ("周报汇总" before "旧日报")
    await expect(panel.locator(".prj-runs .prj-entry")).toHaveCount(2);
    await expect(panel.locator(".prj-runs .prj-entry").nth(0)).toContainText("周报汇总");
    await expect(panel.locator(".prj-runs .prj-entry").nth(0)).toContainText("运行 1 次");
    await expect(panel.locator(".prj-runs .prj-entry").nth(1)).toContainText("旧日报");

    // 1. Edit an idle workflow directly (no extra "编辑工作流" click) -> Save -> new revision in the same family
    await panel.locator(".prj-runs .prj-entry").filter({ hasText: "周报汇总" }).click();
    await panel.locator('.pw-card[data-pw-node="node_0"] .pw-card-body').click();
    const titleInput = panel.getByLabel("节点名称");
    const promptInput = panel.getByLabel("节点提示词（可选）");
    await expect(titleInput).toBeEnabled();
    await expect(promptInput).toBeEnabled();
    await promptInput.fill("二版周报指令：补充风险与下周计划");
    await expect(panel.getByRole("button", { name: "放弃修改", exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "保存", exact: true }).click();

    await expect(panel.locator(".pw-command")).toContainText("草稿");
    const historySelect = panel.getByLabel("运行历史");
    await expect(historySelect.locator("option")).toHaveCount(2);
    await expect(historySelect.locator("option").first()).toContainText("第 2 版 · 当前 · 草稿");

    const storedAfterSave = projectFlowsSchema.parse(await hub.agentWorkflows.projectRuns("owner", project, guard, host)).items;
    const savedV2 = storedAfterSave.find(item => item.generation === 2)!;
    expect(savedV2).toBeTruthy();
    expect(savedV2.rootId).toBe(recent.id);
    expect(savedV2.state).toBe("draft");

    // 2. Running the saved revision starts a new run in the same family, and while running the canvas is read-only
    holdRunning = true;
    await panel.getByRole("button", { name: "启动工作流", exact: true }).click();
    await expect(panel.locator(".pw-readonly-hint")).toHaveText("运行中，结束后可编辑", { timeout: 10_000 });
    await expect(panel.getByRole("button", { name: "添加节点" })).toHaveCount(0);
    await panel.locator('.pw-card[data-pw-node="node_0"] .pw-card-body').click();
    await expect(panel.getByLabel("节点名称")).toBeDisabled();
    await expect(panel.getByLabel("节点提示词（可选）")).toBeDisabled();

    // Stop the active run so it returns to idle, then return to the family list
    await panel.getByRole("button", { name: "停止", exact: true }).click();
    await expect(panel.locator(".pw-readonly-hint")).toHaveCount(0);
    await expect(panel.getByLabel("节点名称")).toBeEnabled();
    await panel.getByRole("button", { name: "返回列表", exact: true }).click();

    // Family list still shows one entry per family, and expanding shows run history
    await expect(panel.locator(".prj-runs .prj-entry")).toHaveCount(2);
    const weeklyFamily = panel.locator(".prj-family").filter({ hasText: "周报汇总" });
    await expect(weeklyFamily).toContainText("运行 2 次");
    await weeklyFamily.getByRole("button", { name: "运行历史" }).click();
    await expect(weeklyFamily.locator(".prj-history-run")).toHaveCount(3);
    await weeklyFamily.getByRole("button", { name: "运行历史" }).click();
    await expect(weeklyFamily.locator(".prj-history-run")).toHaveCount(0);

    // 3. Pin sorts first
    const olderFamily = panel.locator(".prj-family").filter({ hasText: "旧日报" });
    await olderFamily.getByRole("button", { name: "置顶", exact: true }).click();
    await expect(panel.locator(".prj-runs .prj-entry").nth(0)).toContainText("旧日报");
    await expect(panel.locator(".prj-runs .prj-entry").nth(1)).toContainText("周报汇总");

    // 4. Archive hides it, "显示已归档" shows it, "恢复" un-archives it without deleting anything
    await weeklyFamily.getByRole("button", { name: "归档", exact: true }).click();
    await expect(panel.locator(".prj-runs .prj-entry")).toHaveCount(1);
    await expect(panel.locator(".prj-runs .prj-entry").nth(0)).toContainText("旧日报");

    const archiveToggle = panel.getByLabel(/显示已归档/);
    await archiveToggle.check();
    await expect(panel.locator(".prj-runs .prj-entry")).toHaveCount(2);
    const archivedWeekly = panel.locator(".prj-family[data-archived='true']").filter({ hasText: "周报汇总" });
    await expect(archivedWeekly).toBeVisible();

    await archivedWeekly.getByRole("button", { name: "恢复", exact: true }).click();
    await expect(panel.locator(".prj-family[data-archived='true']")).toHaveCount(0);
    await archiveToggle.uncheck();
    await expect(panel.locator(".prj-runs .prj-entry")).toHaveCount(2);
    // Pinned "旧日报" still sorts first ahead of restored unpinned "周报汇总"
    await expect(panel.locator(".prj-runs .prj-entry").nth(0)).toContainText("旧日报");
    await expect(panel.locator(".prj-runs .prj-entry").nth(1)).toContainText("周报汇总");
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
