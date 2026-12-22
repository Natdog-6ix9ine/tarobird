import { expect, test as base, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { projectFlowCommandSchema, projectGraphSchema, type Project, type ProjectBotCommand } from "../../src/client-protocol/projects.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

const guard = async () => {};
const test = base.extend<{
  setup: {
    hub: HubServer;
    legacyProject: Project;
    autoProject: Project;
    workerId: string;
    autoWorkerId: string;
    reusableId: string;
  };
}>({
  setup: async ({ page }, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "project-reviewer-"));
    const folder = path.join(root, "workspace");
    await mkdir(folder);
    const hub = await HubServer.start({
      stateDir: path.join(root, "hub"),
      clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
      managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } },
    });
    try {
      const manager = hub["botManager"]!;
      manager.engineAvailable = () => true;
      manager["launch"] = () => undefined;
      await hub.profile.update({ name: "演示主机", revision: (await hub.profile.read()).revision });
      await page.goto(hub.url);
      await page.getByLabel("主机名称", { exact: true }).fill("Local");
      await preparePairing(page, hub);
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
      await expect(page.locator(".prj-totals:visible")).toContainText("0 个工程", { timeout: 18000 });

      const create = (name: string, requestId: string) =>
        hub.projects.create("owner", { name, requestId, folders: [folder], engine: "codex" }, manager, guard);

      // 工程甲: pre-existing legacy manual project (without auto-provisioned reviewer or gateApprovalMode)
      const createdFirst = await create("工程甲", "first");
      const legacySeed: Project = {
        ...createdFirst,
        workers: [],
        approvalBotId: undefined,
        approvalMode: undefined,
        gateApprovalMode: undefined,
      };
      await hub.store.db.run("UPDATE meta SET value=? WHERE key GLOB ?", [JSON.stringify(legacySeed), `*:${createdFirst.id}`]);
      const executor = await hub.projects.executor("owner", legacySeed, manager, guard);
      const withExecutor = await hub.projects.worker(
        "owner",
        await hub.projects.get("owner", createdFirst.id, guard),
        { action: "approval", botId: executor, approval: true },
        manager,
        guard,
      );
      const legacyProject = await hub.projects.worker(
        "owner",
        withExecutor,
        { action: "create", requestId: "local", name: "工程核查", approval: false },
        manager,
        guard,
      );
      const workerId = legacyProject.workers!.find(item => item.name === "工程核查")!.id;

      // 工程乙: newly created project (auto reviewer + gateApprovalMode: "auto") with a distinct real worker
      const createdSecond = await create("工程乙", "second");
      const autoProject = await hub.projects.worker(
        "owner",
        createdSecond,
        { action: "create", requestId: "second_worker", name: "乙执行员", approval: false },
        manager,
        guard,
      );
      const autoWorkerId = autoProject.workers!.find(item => item.name === "乙执行员")!.id;
      expect(autoWorkerId).not.toBe(autoProject.approvalBotId);

      const general = await manager.create(
        "owner",
        { requestId: "general", name: "跨工程核查".repeat(8), engine: "codex", model: "", effort: "", workspace: folder },
        guard,
      );
      await use({ hub, legacyProject, autoProject, workerId, autoWorkerId, reusableId: general.id });
    } finally {
      await hub.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
});

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

async function open(page: Page, name = "工程甲") {
  await page.reload();
  await page.getByRole("button", { name: `查看 ${name} 的工作流`, exact: true }).first().click({ timeout: 18000 });
  const panel = page.getByRole("region", { name: "工程审批" });
  await expect(panel).toBeVisible();
  return {
    panel,
    bot: panel.getByLabel("独立审批 Bot"),
    cardMode: panel.getByLabel("单次工具卡片策略"),
    gateMode: panel.getByLabel("节点派发门禁策略"),
  };
}

for (const verdict of ["approve", "reject", "auto"] as const) {
  test("SA chat gate relay: " + verdict, async ({ page, setup }, info) => {
    const { hub, autoProject: project, autoWorkerId } = setup;
    await page.setViewportSize({ width: 1600, height: 960 });
    const host = messageHostId(hub.auth.publicKey);
    const dispatched: string[] = [];
    hub.botMessages.handoff = async (_user, _conversation, input) => {
      dispatched.push(input.targetBotId);
      return { conversationId: "task_chat", requestId: input.requestId, hostId: host, hostName: "local", botId: input.targetBotId,
        botName: "Bot", conversationName: "Task", messageId: "task_message", duplicate: false, status: "queued" } as const;
    };
    hub.botMessages.waitHandoff = async (_user, _conversation, input) => ({ status: "completed", text: input.requestId.startsWith("handoff_review_")
      ? JSON.stringify(verdict === "auto" ? { decision: "allow", reason: "只读取文档" } : { decision: "escalate", reason: "删除操作不可逆，请先核对文件清单。" })
      : "已完成" });
    const title = verdict === "auto" ? "核对文档" : "删除列出的过时文档";
    const instruction = verdict === "auto" ? "检查文档的更新时间。" : "仅删除 docs/ 下清单中已确认过时的文档，保留所有其他文件。";
    await hub.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
      action: "start", requestId: "relay_" + verdict, name: "文档清理", text: "整理沙盒中的项目文档", steps: [{ instruction }],
      graph: { nodes: [{ id: "docs", title, botId: autoWorkerId, gate: true, x: 0, y: 0 }], edges: [] },
    }));
    for (let index = 0; index < 4; index++) await hub.agentWorkflows.tick();
    await page.reload();
    const inbox = page.locator("dialog.wf-approval");
    if (verdict !== "auto") {
      await expect(inbox).toContainText("删除操作不可逆", { timeout: 18000 });
      await inbox.getByRole("button", { name: "稍后处理" }).click();
    }
    await page.locator(".prj-item .prj-title").filter({ hasText: project.name }).first().click({ timeout: 18000 });
    if (verdict === "auto") {
      await expect(page.locator(".conversation-main .markdown").filter({ hasText: "自动审批：允许 · 「核对文档」只读取文档" })).toHaveCount(1);
      expect(dispatched).toContain(autoWorkerId);
      return;
    }
    const card = page.locator(".conversation-main .wf-chat-gate");
    await expect(card).toContainText(title, { timeout: 18000 });
    for (const value of ["乙执行员", "normal", "请人工判断", "删除操作不可逆", instruction]) await expect(card).toContainText(value);
    expect(dispatched).not.toContain(autoWorkerId);
    const article = card.locator("xpath=ancestor::article");
    const messageId = await article.getAttribute("data-message-id");
    const chat = page.locator(".conversation-main");
    if (verdict === "approve") await chat.screenshot({ path: info.outputPath("u1-approval-card.png"), animations: "disabled" });
    const approve = verdict === "approve";
    await card.getByRole("button", { name: approve ? "批准" : "拒绝", exact: true }).click();
    const presence = page.waitForResponse(response => response.url().endsWith("/api/projects/presence") && response.request().method() === "POST");
    const decision = page.waitForResponse(response => response.url().endsWith("/workflows") && response.request().method() === "POST");
    await inbox.getByRole("button", { name: approve ? "确认批准派发" : "确认拒绝此节点" }).click();
    expect((await presence).ok()).toBe(true);
    expect((await decision).ok()).toBe(true);
    expect((await decision).request().postDataJSON()).toMatchObject({ action: "decide", nodeId: "docs", round: 0, approve,
      presenceToken: expect.any(String), envelopeDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    await expect(card).toContainText(approve ? "已批准 · 所有者" : "已拒绝", { timeout: 12000 });
    await expect(article).toHaveAttribute("data-message-id", messageId!);
    await expect(card.getByRole("button")).toHaveCount(0);
    await hub.agentWorkflows.tick();
    expect(dispatched.includes(autoWorkerId)).toBe(approve);
    if (approve) await chat.screenshot({ path: info.outputPath("u1-approval-done.png"), animations: "disabled" });
  });
}

test("seven-node saved stack is laid out on the canvas without rewriting the run", async ({ page, setup }, info) => {
  const { hub, autoProject: project, autoWorkerId } = setup;
  await page.setViewportSize({ width: 1760, height: 940 });
  const nodes = ["需求梳理", "技术调研", "方案设计", "前端实现", "后端实现", "代码评审", "测试验收"].map((title, index) =>
    ({ id: "step_" + index, title, botId: autoWorkerId, x: 0, y: index * 160 }));
  const edges = [[0, 1], [1, 2], [2, 3], [2, 4], [3, 5], [4, 5], [5, 6], [5, 2]].map(([from, to], index) =>
    ({ id: "edge_" + index, fromNodeId: nodes[from].id, toNodeId: nodes[to].id, relation: to < from ? "review_loop" : "handoff" }));
  const graph = projectGraphSchema.parse({ nodes, edges });
  const run = { id: "stacked", ownerId: "owner", state: "paused", issue: "manual_pause", revision: 1, step: 0, text: "验证并行开发与评审回流", createdAt: Date.now(), graph,
    config: { name: "画布节点耗时", sourceBotId: project.botId, steps: nodes.map(node => ({ instruction: node.title, targetHostId: "local", targetBotId: node.botId })) },
    progress: nodes.map(() => ({ state: "waiting", round: 0 })) };
  const key = "agent-workflow:conversation:" + project.conversationId + ":stacked";
  await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify({ run })]);
  await open(page, project.name);
  await page.locator(".prj-runs button").filter({ hasText: run.config.name }).first().click();
  await expect(page.locator(".pw-card")).toHaveCount(7);
  const boxes = await Promise.all(nodes.map(node => page.locator('[data-pw-node="' + node.id + '"].pw-card').boundingBox()));
  expect(boxes[3]!.x).toBeCloseTo(boxes[4]!.x);
  expect(Math.abs(boxes[3]!.y - boxes[4]!.y)).toBeGreaterThan(boxes[3]!.height);
  expect(boxes[6]!.x).toBeGreaterThan(boxes[5]!.x);
  await page.screenshot({ path: info.outputPath("u1-graph.png"), animations: "disabled" });
  expect((await hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))?.value).toBe(JSON.stringify({ run }));
});

test("P1f S1: saved fallback survives unsaved selection and reviewer has no gate toggle", async ({ page, setup }) => {
  const { panel, bot } = await open(page, "工程乙");
  const saved = panel.locator(".prj-reviewer-fallback");
  await expect(saved).toContainText("实际需本人确认");
  await bot.selectOption("");
  await expect.soft(saved).toContainText("实际需本人确认");
  await expect.soft(panel).toContainText("未保存");
  await expect(panel.getByRole("status")).toContainText("AI 自动放行/拒绝");
  const row = page.locator(".prj-columns .prj-entry").filter({ hasText: "审批员" });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("checkbox")).toHaveCount(0);
  await expect(page.locator(".prj-columns .prj-entry").filter({ hasText: "乙执行员" }).getByLabel("启用派发前审批门禁")).toHaveCount(1);
});

test("P1f S1: a rejected root does not label its running sibling as rejected", async ({ page, setup }) => {
  const { hub, autoProject, autoWorkerId } = setup;
  const nodes = ["rejected", "independent"].map((id, index) => ({ id, title: id, x: index * 300, y: 0, botId: autoWorkerId }));
  const run = { id: "parallel", ownerId: "owner", state: "queued", issue: "approval_rejected", queued: true, revision: 1,
    step: 0, text: "Independent work", createdAt: Date.now(), graph: { nodes, edges: [] },
    config: { name: "并行审核", sourceBotId: autoProject.botId, steps: nodes.map(node => ({ instruction: node.title, targetHostId: "local", targetBotId: node.botId })) },
    progress: [{ state: "failed", issue: "approval_rejected", round: 0 }, { state: "queued", round: 0, startedAt: Date.now(), queuedAt: Date.now(), nextAt: Date.now() + 120000 }] };
  await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", ["agent-workflow:conversation:" + autoProject.conversationId + ":parallel", JSON.stringify({ run })]);
  await open(page, "工程乙");
  const line = page.locator(".prj-runs button").filter({ hasText: "并行审核" });
  await expect(line).toContainText("运行中");
  await expect(line).toContainText("部分分支被拒绝");
});

test("separates legacy manual and new auto projects, splits card and gate policies, excludes reviewer from execution pickers, and clears without removing the worker", async ({
  page,
  setup,
}, info) => {
  test.setTimeout(120_000);
  const { hub, legacyProject, autoProject, workerId, autoWorkerId, reusableId } = setup;
  const commands: ProjectBotCommand[] = [];
  const worker = hub.projects.worker.bind(hub.projects);
  const pending = Promise.withResolvers<void>();
  hub.projects.worker = async (...args) => {
    commands.push(args[2]);
    await pending.promise;
    return worker(...args);
  };

  // 1. Legacy project defaults to manual approval; picking a reviewer keeps gateMode="manual" until explicit opt-in.
  const { panel, bot, cardMode, gateMode } = await open(page, "工程甲");
  await expect(panel).toContainText("当前：人工审批");
  await expect(bot).toHaveValue("");
  await expect(cardMode).toBeDisabled();
  await expect(gateMode).toBeDisabled();
  await expect(panel.getByLabel("审批规则（可选）")).toHaveValue("");
  await expect(panel.getByLabel("审批规则（可选）")).toBeDisabled();
  await expect(bot.locator(`option[value="${legacyProject.botId}"],option[value="${legacyProject.executorId}"]`)).toHaveCount(0);
  await expect(bot.locator(`option[value="${workerId}"]`)).toHaveCount(1);
  await expect(bot.locator(`option[value="${reusableId}"]`)).toHaveCount(1);

  await bot.selectOption(reusableId);
  await expect(panel).toContainText("加入工程 Bot 名单");
  await expect(cardMode).toHaveValue("suggest");
  await expect(gateMode).toHaveValue("manual");
  await expect(panel).toContainText("先给出建议");

  await cardMode.selectOption("auto");
  await expect(gateMode).toHaveValue("manual");
  await expect(panel.getByLabel("审批规则（可选）")).toBeEnabled();
  await expect(panel).toContainText("常规低中风险工程操作自动单次放行");
  await expect(panel).toContainText("不会静默提升已启动流程的权限");

  await gateMode.selectOption("auto");
  await expect(panel).toContainText("当前审批 Bot 不支持隔离审阅，实际需本人确认");
  await expect(panel).toContainText("可直接自动放行派发（不等待你否决）");

  await page.setViewportSize({ width: 320, height: 720 });
  await expect(cardMode).toHaveValue("auto");
  await expect(gateMode).toHaveValue("auto");
  await expect(panel.locator("p").filter({ hasText: "加入工程 Bot 名单" })).toContainText("跨工程核查".repeat(8));
  await expect.poll(() => panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await panel.screenshot({ path: info.outputPath("narrow.png"), animations: "disabled" });
  expect(commands).toEqual([]);

  const confirm = panel.getByRole("button", { name: "确认开启自动审批策略" });
  try {
    await confirm.dblclick();
    await expect(confirm).toBeDisabled();
    await expect(bot).toBeDisabled();
    await expect.poll(() => commands.length).toBe(1);
  } finally {
    pending.resolve();
  }
  await expect(panel.getByRole("status")).toContainText("工具卡：AI 自动审批");
  await expect(panel.getByRole("status")).toContainText("派发门禁：AI 自动放行/拒绝");
  await expect(bot.locator(`option[value="${reusableId}"]`)).toHaveCount(1);

  // 2. New project (工程乙) starts with auto reviewer & gateApprovalMode="auto", and excludes 审批员 from execution Bot picker while offering 乙执行员.
  await page.setViewportSize({ width: 1360, height: 900 });
  const secondView = await open(page, "工程乙");
  await expect(secondView.bot).toHaveValue(autoProject.approvalBotId!);
  await expect(secondView.cardMode).toHaveValue("auto");
  await expect(secondView.gateMode).toHaveValue("auto");
  const dialog = page.locator(".prj-dialog");
  await dialog.getByRole("button", { name: "新建工作流", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "乙执行员", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "审批员", exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "乙执行员", exact: true }).click();
  await expect(dialog.getByLabel("选择执行 Bot")).toHaveValue(autoWorkerId);
  await expect(dialog.getByLabel("选择执行 Bot").locator(`option[value="${autoProject.approvalBotId}"]`)).toHaveCount(0);
  await dialog.getByRole("button", { name: "返回列表", exact: true }).click();

  // 3. Return to 工程甲, test undo and clearing without removing the reused worker.
  await open(page, "工程甲");
  await expect(bot).toHaveValue(reusableId);
  await expect(cardMode).toHaveValue("auto");
  await expect(gateMode).toHaveValue("auto");
  await bot.selectOption(workerId);
  await expect(cardMode).toHaveValue("suggest");
  await panel.getByRole("button", { name: "撤销修改" }).click();
  await expect(bot).toHaveValue(reusableId);
  await expect(cardMode).toHaveValue("auto");
  await bot.selectOption("");
  await panel.getByRole("button", { name: "确认清除" }).click();
  await expect(panel.getByRole("status")).toHaveText("当前：人工审批");
  await open(page, "工程甲");
  await expect(bot).toHaveValue("");
  await expect(cardMode).toHaveValue("suggest");
  await expect(bot.locator(`optgroup[label="工程 Bot"] option[value="${reusableId}"]`)).toHaveCount(1);
  expect(commands).toEqual([
    { action: "reviewer", botId: reusableId, mode: "auto", gateMode: "auto" },
    { action: "reviewer", botId: null, mode: "suggest" },
  ]);
});

test("an unavailable reviewer selected by explicit worker identity stays visible until the user replaces or clears it", async ({ page, setup }) => {
  const { hub, legacyProject, workerId } = setup;
  const { panel, bot, cardMode, gateMode } = await open(page, "工程甲");
  await bot.selectOption(workerId);
  await panel.getByRole("button", { name: "确认设置" }).click();
  await expect(panel.getByRole("status")).toHaveText("当前：工程核查 · 工具卡：仅建议 · 派发门禁：本人确认");
  expect(await hub.projects.get("owner", legacyProject.id, guard)).toMatchObject({ approvalBotId: workerId, approvalMode: "suggest" });

  const beforeGen = (await hub.projects.get("owner", legacyProject.id, guard)).policyGeneration ?? 0;
  await cardMode.selectOption("auto");
  await gateMode.selectOption("suggest");
  await panel.getByLabel("审批规则（可选）").fill("本地代码编辑与测试直接放行；git push 转交我确认。");
  await panel.getByRole("button", { name: "确认开启自动审批策略" }).click();
  await expect(panel.getByRole("status")).toHaveText("当前：工程核查 · 工具卡：AI 自动审批 · 派发门禁：AI 建议+本人确认");
  const savedWithPolicy = await hub.projects.get("owner", legacyProject.id, guard);
  expect(savedWithPolicy.approvalPolicy).toBe("本地代码编辑与测试直接放行；git push 转交我确认。");
  expect(savedWithPolicy.policyGeneration).toBeGreaterThan(beforeGen);

  await hub.store.deleteBot("owner", workerId, "工程核查", guard);
  await open(page, "工程甲");
  await expect(bot).toHaveValue(workerId);
  await expect(bot.locator(`option[value="${workerId}"]`)).toBeDisabled();
  await expect(panel.getByRole("alert")).toContainText("不可用");
  await expect(cardMode).toBeDisabled();
  await expect(gateMode).toBeDisabled();
  await expect(panel.getByLabel("审批规则（可选）")).toHaveValue("本地代码编辑与测试直接放行；git push 转交我确认。");
  await expect(panel.getByLabel("审批规则（可选）")).toBeDisabled();
  await bot.selectOption("");
  await panel.getByRole("button", { name: "撤销修改" }).click();
  await expect(bot).toHaveValue(workerId);
  await bot.selectOption("");
  await panel.getByRole("button", { name: "确认清除" }).click();
  await expect(panel.getByRole("status")).toHaveText("当前：人工审批");
});
