import { test, expect } from "@playwright/test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { BotManager } from "../../src/hub/bot-manager.js";
import { BotMessages, messageHostId } from "../../src/hub/bot-messages.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

test("renders SA workflow run IDs and host updates as live cards and opens the canvas with that run selected", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-ref-card-e2e-"));
  const prototype = BotManager.prototype as unknown as { launch: (id: string) => void };
  const { launch } = prototype;
  const { engineAvailable } = BotManager.prototype;
  const { handoff, waitHandoff } = BotMessages.prototype;
  const hub = await HubServer.start({
    stateDir: path.join(root, "hub"),
    clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } },
  });
  try {
    prototype.launch = () => undefined;
    BotManager.prototype.engineAvailable = () => true;
    let releaseSecondNode = false;
    BotMessages.prototype.handoff = async () => ({}) as never;
    BotMessages.prototype.waitHandoff = async (_owner, _chat, input) => {
      if (!releaseSecondNode && input.requestId.endsWith("_1_0")) {
        return { status: "pending", text: "", active: true } as never;
      }
      return { status: "completed", text: "节点执行完成" };
    };

    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Local");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
    await expect(page.locator(".prj-totals:visible")).toContainText("0 个工程", { timeout: 18_000 });

    const manager = hub["botManager"]!;
    const guard = async () => {};
    const folder = path.join(root, "sample");
    await mkdir(folder);
    const created = await hub.projects.create("owner", { name: "产品研发", requestId: "prj_w3", folders: [folder], engine: "codex" }, manager, guard);
    const project = await hub.projects.worker(
      "owner",
      created,
      { action: "create", requestId: "worker_w3", name: "代码调研员", approval: false },
      manager,
      guard,
    );
    const workerId = project.workers!.find(worker => worker.name === "代码调研员")!.id;
    const hostId = messageHostId(hub.auth.publicKey);

    // 1. Create a completed baseline run and an active 2-node run (1/2 completed).
    const baseline = await hub.agentWorkflows.projectRuns("owner", project, guard, hostId, {
      action: "start",
      requestId: "run_baseline",
      name: "基线核对",
      text: "核对仓库基线",
      steps: [{ instruction: "核对基线" }],
      graph: { layoutPreset: "horizontal", nodes: [{ id: "base", title: "核对基线", botId: workerId, x: 0, y: 0 }], edges: [] },
    });
    const baselineId = "id" in baseline ? baseline.id : "";
    for (let i = 0; i < 6; i++) await hub.agentWorkflows.tick();

    const active = await hub.agentWorkflows.projectRuns("owner", project, guard, hostId, {
      action: "start",
      requestId: "run_overview",
      name: "项目概览",
      text: "梳理项目架构",
      steps: [{ instruction: "梳理模块" }, { instruction: "生成概览" }],
      graph: {
        layoutPreset: "horizontal",
        nodes: [
          { id: "scan", title: "梳理模块", botId: workerId, x: 0, y: 0 },
          { id: "summary", title: "生成概览", botId: workerId, x: 360, y: 0 },
        ],
        edges: [{ id: "scan_to_summary", fromNodeId: "scan", toNodeId: "summary", curveStyle: "auto", relation: "handoff", maxRounds: 5 }],
      },
    });
    const activeId = "id" in active ? active.id : "";
    expect(activeId).toMatch(/^flow_[0-9a-f]{40}$/);

    await expect.poll(async () => {
      await hub.agentWorkflows.tick();
      const runs = await hub.agentWorkflows.projectRuns("owner", project, guard, hostId);
      const item = "items" in runs ? runs.items.find(flow => flow.id === activeId) : undefined;
      return item ? `${item.state}:${item.step}/${item.total}` : "";
    }, { timeout: 20_000 }).toBe("queued:1/2");

    // 2. Publish SA start message and "which workflows are running" list message in the project SA chat.
    await hub.store.publishBotMessage(project.botId, {
      conversationId: project.conversationId,
      status: "complete",
      blocks: [{ type: "text", text: `已开始 · ${activeId} · 梳理模块 → 代码调研员 · 进度会在这里汇报` }],
    });
    await hub.store.publishBotMessage(project.botId, {
      conversationId: project.conversationId,
      status: "complete",
      blocks: [{ type: "text", text: `当前工作流：\n- ${activeId}\n- ${baselineId}` }],
    });

    await page.reload();
    await page.locator(".prj-item .prj-title").filter({ hasText: /^产品研发/ }).first().click({ timeout: 18_000 });

    const startBubble = page.locator(".conversation-main .message.bot").filter({ hasText: "进度会在这里汇报" }).first();
    await expect(startBubble).toBeVisible({ timeout: 15_000 });

    const activeCard = startBubble.locator(`.wf-ref-card[data-workflow-run-id="${activeId}"]`);
    await expect(activeCard).toBeVisible();
    await expect(activeCard.locator(".wf-ref-open")).toContainText("项目概览");
    await expect(activeCard.locator(".wf-ref-open")).toContainText("运行中");
    await expect(activeCard.locator(".wf-ref-open")).toContainText("1/2");
    await expect(activeCard.locator(".wf-ref-open")).toHaveAttribute("title", new RegExp(activeId));
    await expect(activeCard.locator(".wf-ref-copy")).toHaveAttribute("aria-label", new RegExp(activeId));
    // Raw 40-hex run ID is replaced by the card in visible text.
    expect(await startBubble.innerText()).not.toContain(activeId);

    // Host progress update bubble (extra.workflowRef without raw flow_... in text) also renders a card.
    const hostUpdateBubble = page.locator(".conversation-main .message.bot").filter({ hasText: "工作流更新 · 「项目概览」" }).first();
    await expect(hostUpdateBubble.locator(`.wf-ref-card[data-workflow-run-id="${activeId}"]`)).toBeVisible();

    // Running-workflows list renders clickable cards for both runs.
    const listBubble = page.locator(".conversation-main .message.bot").filter({ hasText: "当前工作流：" }).first();
    await expect(listBubble.locator(`.wf-ref-card[data-workflow-run-id="${activeId}"]`)).toContainText("项目概览");
    await expect(listBubble.locator(`.wf-ref-card[data-workflow-run-id="${baselineId}"]`)).toContainText("基线核对");
    await expect(listBubble.locator(`.wf-ref-card[data-workflow-run-id="${baselineId}"]`)).toContainText("已完成");
    await expect(listBubble.locator(`.wf-ref-card[data-workflow-run-id="${baselineId}"]`)).toContainText("1/1");

    // 3. Clicking the active workflow card opens the canvas with THAT run selected.
    await activeCard.locator(".wf-ref-open").click();
    const dialog = page.locator(".prj-dialog.pw-dialog");
    await expect(dialog).toBeVisible({ timeout: 12_000 });
    await expect(dialog.getByLabel("运行记录", { exact: true })).toHaveValue(activeId);
    await expect(dialog.locator('.pw-card[data-pw-node="scan"]')).toBeVisible();
    await expect(dialog.locator('.pw-card[data-pw-node="summary"]')).toBeVisible();
    await expect(dialog.locator(".pw-command")).toContainText("项目概览");
    await dialog.getByRole("button", { name: "关闭", exact: true }).first().click();
    await expect(dialog).not.toBeVisible();

    // Clicking the copy button copies the run ID without opening the canvas.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await activeCard.locator(".wf-ref-copy").click();
    await expect(activeCard.locator(".wf-ref-copy")).toHaveAttribute("aria-label", "已复制");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(activeId);
    await expect(dialog).not.toBeVisible();

    // Clicking the baseline card opens the canvas with the baseline run selected instead.
    await listBubble.locator(`.wf-ref-card[data-workflow-run-id="${baselineId}"] .wf-ref-open`).click();
    await expect(dialog).toBeVisible({ timeout: 12_000 });
    await expect(dialog.getByLabel("运行记录", { exact: true })).toHaveValue(baselineId);
    await expect(dialog.locator('.pw-card[data-pw-node="base"]')).toBeVisible();
    await dialog.getByRole("button", { name: "关闭", exact: true }).first().click();
    await expect(dialog).not.toBeVisible();

    // 4. Live state update: finish node 2 and verify the chat card updates to 已完成 · 2/2.
    releaseSecondNode = true;
    for (let i = 0; i < 6; i++) await hub.agentWorkflows.tick();
    await expect(activeCard.locator(".wf-ref-open")).toContainText("已完成", { timeout: 12_000 });
    await expect(activeCard.locator(".wf-ref-open")).toContainText("2/2");

    // 5. Verify mobile viewport and dark theme layout without overflow.
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(value => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(activeCard).toBeVisible();
      const fits = await activeCard.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth);
      expect(fits).toBe(true);
    }
  } finally {
    prototype.launch = launch;
    BotManager.prototype.engineAvailable = engineAvailable;
    BotMessages.prototype.handoff = handoff;
    BotMessages.prototype.waitHandoff = waitHandoff;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
