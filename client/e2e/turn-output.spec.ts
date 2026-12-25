import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Block } from "../../src/client-protocol/index.js";
import type { RunSummary } from "../../src/client-protocol/run.js";
import { HubServer } from "../../src/hub/server.js";
import { BotManager } from "../../src/hub/bot-manager.js";
import { roleDefaults } from "../../tests/helpers/role-defaults.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

const text = (content: string, id?: string) => ({ type: "markdown" as const, text: content, ...(id && { id }) });
const panel = { type: "collapsible" as const, text: "Read", children: [text("工具日志")] };
const start = Date.now() - 8000;
const summary = (id: string, phase: RunSummary["phase"]) => ({
  version: 1, id, phase, revision: phase === "done" ? 2 : 1, startedAt: start, updatedAt: start + 8000,
  count: 1, completed: phase === "done" ? 1 : 0, failed: 0, truncated: false,
});
function main(done: boolean): Block {
  const run = summary("main", done ? "done" : "working");
  return { type: "card", extra: {
    nativeRun: run,
    nativeRunPlan: { version: 1, runId: run.id, revision: run.revision, seq: 1, items: [{ content: "核对各区总计", status: done ? "completed" : "in_progress" }] },
  }, elements: [text("状态"), text("正在检查各区的日报。", "md_0"), panel,
    ...(done ? [text("**销售额共 32 万元。**", "md_1"), text("华东 20 万元，华南 12 万元。", "md_2"), panel] : [])] };
}
function scoped(id: string, phase: RunSummary["phase"], body: string, grouped = true): Block {
  return { type: "card", extra: {
    scopedRun: summary(id, phase), backgroundTask: { version: 1, origin: "bound" },
    scopedTask: { version: 1, kind: grouped ? "subagent" : "background", label: grouped ? "核对华东日报" : "汇总报告" },
    ...(grouped && { backgroundTaskGroup: { version: 1, groupId: "regions", runId: id, scopeId: id } }),
  }, elements: [text("状态"), text("关联请求", "background_context"), text(body)] };
}

test("project SA: live progress settles to the whole answer, preserving artifacts and attention", async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-turn-output-"));
  const proto = BotManager.prototype as unknown as { launch: (id: string) => void };
  const { launch } = proto, { engineAvailable } = BotManager.prototype;
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  const shot = (name: string) => page.locator(".message-scroll:visible").screenshot({ path: info.outputPath(name + ".png"), animations: "disabled" });
  try {
    proto.launch = () => undefined;
    BotManager.prototype.engineAvailable = () => true;
    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Local");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await expect(page.locator(".prj-list[data-loaded=true]:visible")).toBeVisible({ timeout: 18000 });
    const folder = path.join(root, "sample");
    await mkdir(folder);
    const { botId, conversationId } = await hub.projects.create("owner", { name: "销售分析", requestId: "demo_sales", folders: [folder] }, roleDefaults("claude"), hub["botManager"]!, async () => {});
    await hub.store.botStatus(botId, { online: 1 });
    const { message: question } = await hub.store.sendMessage("owner", { conversationId, clientMsgId: "sales", text: "汇总今天的销售额，附上明细。", attachments: [] });
    const publish = (blocks: Block[], id?: string, status: "streaming" | "complete" | "error" = "complete") =>
      hub.store.publishBotMessage(botId, { conversationId, replyTo: question.id, blocks, id, status });
    const primary = await publish([main(false)], undefined, "streaming");
    const child = await publish([scoped("east", "working", "正在汇总华东数据。")]);
    await page.reload();
    await page.locator(".prj-item .prj-title").filter({ hasText: "销售分析" }).first().click({ timeout: 18000 });
    const view = page.locator(".message-scroll:visible");
    const row = view.locator(`[data-message-id="${primary.id}"]`);
    const trigger = row.locator(".native-run-heading .run-process-trigger");
    // Background work starts folded. A group opened by hand would stay outside the finished run.
    await expect(row.locator(".background-group-heading")).toContainText("1 个后台任务", { timeout: 10000 });
    await expect(row.locator(".native-run-prose")).toContainText("正在检查各区");
    await expect(row.locator(".run-plan-card")).toBeVisible();
    await expect(view.locator(".message-avatar,.profile-avatar")).toHaveCount(0);
    await expect(view.locator(".message.user")).toContainText("汇总今天的销售额");
    await expect(row.locator(".message-meta strong")).not.toBeEmpty();
    await expect(row.locator(".native-run-heading")).not.toContainText("连接中断");
    await shot("running");
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await publish([scoped("east", "done", "华东核对记录。")], child.id);
    await publish([main(true)], primary.id);
    const bytes = Buffer.from("region,sales\nEast,20\nSouth,12");
    const file = { name: "销售明细.csv", mime: "text/csv", size: bytes.length };
    const attachmentId = await hub.attachments.importForBot(botId, { ...file, conversationId, sha256: createHash("sha256").update(bytes).digest("hex") }, bytes);
    await publish([{ type: "file", attachmentId, ...file }]);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toHaveAccessibleName("查看运行过程");
    await expect(trigger).toHaveText("已完成 · 1 个动作 · 8s");
    await expect(row.locator(".native-run-prose")).toContainText("销售额共 32 万元。");
    await expect(row.locator(".native-run-prose")).toContainText("华南 12 万元。");
    await expect(row.locator(".run-plan-card,.run-inline-details,.background-task-row,.run-intermediate")).toHaveCount(0);
    await expect(row).not.toContainText(/正在检查各区|华东核对记录|工具日志/);
    await expect(view.getByText(file.name, { exact: true })).toBeVisible();
    await expect(row.locator(".background-group-heading")).toHaveCount(0);
    await page.mouse.move(0, 0);
    await shot("complete");
    await trigger.click();
    await expect(row.locator(".run-intermediate")).toContainText("正在检查各区");
    await expect(row.locator(".run-plan-card")).toBeVisible();
    await expect(row.locator(".native-run-prose")).toContainText("华南 12 万元。");
    await row.locator(".background-group-heading").click();
    await row.locator(".background-task-row").click();
    await expect(row.getByText("华东核对记录。", { exact: true })).toBeVisible();
    await shot("expanded");
    await trigger.click();
    await expect(row.locator(".run-inline-details")).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(row).toBeVisible();
    expect(await row.evaluate(node => Math.abs(node.getBoundingClientRect().left - node.querySelector(".message-body")!.getBoundingClientRect().left))).toBeLessThan(1);
    expect(await view.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await shot("phone");
    await page.setViewportSize({ width: 1360, height: 900 });
    await publish([scoped("review", "done", "独立复核终稿。", false)]);
    await publish([scoped("pending", "waiting_answer", "请选择报表范围。")]);
    await publish([scoped("failed", "error", "数据源不可用。")], undefined, "error");
    await publish([scoped("partial", "partial", "有一份日报未确认。", false)]);
    for (const body of ["独立复核终稿。", "请选择报表范围。", "数据源不可用。", "有一份日报未确认。"]) {
      await expect(view.getByText(body, { exact: true })).toBeVisible();
    }
    await shot("attention");
  } finally {
    proto.launch = launch;
    BotManager.prototype.engineAvailable = engineAvailable;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
