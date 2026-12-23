import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InboxItem } from "../../src/client-protocol/inbox.js";
import { BotManager } from "../../src/hub/bot-manager.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) {
  test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });
}

const SAMPLE_RUN_ID = "flow_7788990011223344556677889900112233445566";

test("Needs You inbox: pending approval (key 1 allows & fades), failed run navigation, snooze, SA links, workflow tag, and phone full-screen sheet", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "needs-you-inbox-e2e-"));
  const prototype = BotManager.prototype as unknown as { launch: (id: string) => void };
  const { launch } = prototype;
  const { engineAvailable } = BotManager.prototype;
  const hub = await HubServer.start({
    stateDir: path.join(root, "hub"),
    clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } },
  });

  try {
    prototype.launch = () => undefined;
    BotManager.prototype.engineAvailable = () => true;

    const manager = hub["botManager"]!;
    const guard = async () => {};
    const folder = path.join(root, "workspace");
    await mkdir(folder);

    // Create a project (SA chat) + a second target conversation for failed-run navigation.
    const created = await hub.projects.create(
      "owner",
      { name: "核心服务", requestId: "prj_nyi", folders: [folder], engine: "codex" },
      manager,
      guard,
    );
    const project = await hub.projects.worker(
      "owner",
      created,
      { action: "create", requestId: "worker_nyi", name: "部署执行员", approval: false },
      manager,
      guard,
    );
    const workerId = project.workers!.find(w => w.name === "部署执行员")!.id;
    const failedChat = await hub.store.createConversation("owner", [workerId], "巡检失败会话", "failed_chat_req");

    // Seed a saved active workflow run in project meta so WorkflowRefCard resolves its name/progress.
    const hostId = messageHostId(hub.auth.publicKey);
    const runRecord = {
      id: SAMPLE_RUN_ID,
      ownerId: "owner",
      state: "queued",
      revision: 1,
      step: 1,
      text: "发布预发版本",
      createdAt: Date.now() - 3_600_000,
      graph: {
        layoutPreset: "horizontal",
        nodes: [
          { id: "build", title: "构建镜像", botId: workerId, x: 0, y: 0 },
          { id: "deploy", title: "生产清理与发布", botId: workerId, x: 320, y: 0 },
        ],
        edges: [{ id: "e1", fromNodeId: "build", toNodeId: "deploy", curveStyle: "auto", relation: "handoff", maxRounds: 5 }],
      },
      config: {
        name: "版本发布流",
        sourceBotId: project.botId,
        steps: [
          { instruction: "构建镜像", targetHostId: hostId, targetBotId: workerId },
          { instruction: "生产清理与发布", targetHostId: hostId, targetBotId: workerId },
        ],
      },
      progress: [
        { state: "completed", round: 0, finishedAt: Date.now() - 3_500_000 },
        { state: "queued", round: 0, startedAt: Date.now() - 3_400_000 },
      ],
    };
    await hub.store.db.run(
      "INSERT INTO meta(key,value) VALUES(?,?)",
      [`agent-workflow:conversation:${project.conversationId}:${SAMPLE_RUN_ID}`, JSON.stringify({ config: runRecord.config, run: runRecord })],
    );

    // Publish SA message with both a workflow ref card AND "需要你处理：…" / "需要你处理：无" lines.
    await hub.store.publishBotMessage(project.botId, {
      conversationId: project.conversationId,
      status: "complete",
      blocks: [{
        type: "text",
        text: `流水线进行中：${SAMPLE_RUN_ID}\n\n需要你处理：审批「清理旧发布目录」\n\n备注：\n需要你处理：无`,
      }],
    });

    const now = Date.now();
    let inboxItems: InboxItem[] = [
      {
        id: "dec_escalated",
        kind: "review_escalation",
        state: "pending",
        title: "清理旧发布目录",
        detail: "rm -rf /srv/releases/old-v1",
        risk: { level: "high", rationale: "G7 审阅发现不可逆删除命令，升级由所有者确认。" },
        source: {
          conversationId: project.conversationId,
          projectId: project.id,
          runId: SAMPLE_RUN_ID,
          nodeId: "deploy",
          botId: workerId,
          botName: "部署执行员",
        },
        createdAt: now - 2 * 3_600_000 - 30_000, // "已等待 2 小时"
        actions: [
          { id: "allow_1", label: "允许", kind: "approve", endpoint: "/api/inbox/dec_escalated/approve", body: { decision: "allow_once" } },
          { id: "deny_1", label: "拒绝", kind: "deny", endpoint: "/api/inbox/dec_escalated/deny", body: { decision: "deny" } },
        ],
      },
      {
        id: "dec_question",
        kind: "question",
        state: "pending",
        title: "确认发布目标集群",
        detail: "请选择本次灰度发布的目标区域",
        source: {
          conversationId: project.conversationId,
          projectId: project.id,
          botId: workerId,
          botName: "部署执行员",
        },
        createdAt: now - 25 * 60_000,
        actions: [
          { id: "ans_1", label: "回答", kind: "answer", endpoint: "/api/inbox/dec_question/answer", body: { answer: "" } },
        ],
      },
      {
        id: "dec_abandoned",
        kind: "approval",
        state: "engine_abandoned",
        title: "同步远端镜像标签",
        detail: "docker push registry.internal/app:v2",
        source: {
          conversationId: project.conversationId,
          botName: "部署执行员",
        },
        createdAt: now - 10 * 60_000,
        actions: [
          { id: "retry_1", label: "重新发起", kind: "retry", endpoint: "/api/inbox/dec_abandoned/retry", body: { retry: true } },
        ],
      },
      {
        id: "fail_1",
        kind: "failed_run",
        state: "pending",
        title: "夜间集成巡检失败",
        detail: "连接测试数据库超时（exit code 1）",
        source: {
          conversationId: failedChat.id,
          botId: workerId,
          botName: "部署执行员",
        },
        createdAt: now - 12 * 60_000,
        actions: [],
      },
      {
        id: "res_1",
        kind: "result",
        state: "pending",
        title: "静态安全扫描已完成",
        detail: "共检查 42 个模块，未发现高危漏洞。",
        source: {
          conversationId: project.conversationId,
          botName: "部署执行员",
        },
        createdAt: now - 4 * 60_000,
        actions: [],
      },
    ];

    const postedActions: Array<{ url: string; body: unknown }> = [];
    await page.route("**/api/inbox", async route => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: inboxItems }),
      });
    });
    await page.route("**/api/inbox/**", async route => {
      const url = new URL(route.request().url()).pathname;
      const body = route.request().postDataJSON();
      postedActions.push({ url, body });
      const id = url.split("/")[3];
      inboxItems = inboxItems.filter(item => item.id !== id);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.setViewportSize({ width: 1360, height: 900 });
    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Local");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
    await expect(page.locator(".prj-totals:visible")).toContainText("1 个工程", { timeout: 18_000 });

    // Open project SA conversation
    await page.locator(".prj-item .prj-title").filter({ hasText: "核心服务" }).first().click();

    // 1. Entry button shows pending decisions count ONLY (3 decisions; failed_run and result do NOT badge).
    const trigger = page.getByRole("button", { name: "需要你处理", exact: true });
    await expect(trigger).toBeVisible();
    await expect(trigger.locator('[data-badge-tone="active"]')).toHaveText("3");
    await expect(page).toHaveTitle("(3) TaroBird");

    // 2. W3 workflow card shows "待你处理" tag while dec_escalated is pending on SAMPLE_RUN_ID.
    const saBubble = page.locator(".conversation-main .message.bot").filter({ hasText: "流水线进行中" }).first();
    await expect(saBubble).toBeVisible({ timeout: 15_000 });
    const wfCard = saBubble.locator(`.wf-ref-card[data-workflow-run-id="${SAMPLE_RUN_ID}"]`);
    await expect(wfCard).toBeVisible({ timeout: 15_000 });
    await expect(wfCard.locator(".wf-ref-needs-you")).toHaveText("待你处理");

    // 3. SA "需要你处理：…" line links to the inbox (while "需要你处理：无" stays plain text).
    const saLinks = saBubble.locator(".nyi-chat-link");
    await expect(saLinks).toHaveCount(1);
    await expect(saLinks.first()).toContainText("审批「清理旧发布目录」");

    // Open inbox via Ctrl+K shortcut.
    await page.keyboard.press("Control+k");
    const dialog = page.locator("dialog.nyi-dialog");
    await expect(dialog).toBeVisible();

    // Sections appear in exact required order: 待审批/待回答, 失败, 已完成未读.
    const sectionOrder = await dialog.locator(".nyi-section").evaluateAll(nodes =>
      nodes.map(node => node.getAttribute("data-nyi-section")),
    );
    expect(sectionOrder).toEqual(["decisions", "failed", "results"]);

    // Verify escalated item context: source, exact command, risk level + AI rationale, wait time, and abandoned retry button.
    const firstItem = dialog.locator('[data-nyi-item-id="dec_escalated"]');
    await expect(firstItem).toHaveAttribute("data-focused", "true");
    await expect(firstItem).toContainText("核心服务");
    await expect(firstItem).toContainText("部署执行员");
    await expect(firstItem).toContainText("rm -rf /srv/releases/old-v1");
    await expect(firstItem).toContainText("高风险");
    await expect(firstItem).toContainText("G7 审阅发现不可逆删除命令");
    await expect(firstItem).toContainText("已等待 2 小时");
    await expect(dialog.locator('[data-nyi-item-id="dec_abandoned"]').getByRole("button", { name: "重新发起", exact: true })).toBeVisible();

    // 4. Pending approval -> key "1" allows -> fades out and disappears!
    await page.keyboard.press("1");
    await expect.poll(() => postedActions.length).toBe(1);
    expect(postedActions[0]).toEqual({
      url: "/api/inbox/dec_escalated/approve",
      body: { decision: "allow_once" },
    });
    await expect(firstItem).toHaveCount(0);
    await expect(trigger.locator('[data-badge-tone="active"]')).toHaveText("2");
    // Workflow card's "待你处理" tag clears once its pending decision is resolved.
    await expect(wfCard.locator(".wf-ref-needs-you")).toHaveCount(0);

    // 5. Snooze: snooze dec_question for 1 hour -> moves to collapsed snoozed group, muted count shown.
    const questionItem = dialog.locator('[data-nyi-item-id="dec_question"]');
    await expect(questionItem).toBeVisible();
    await questionItem.getByRole("button", { name: "稍后", exact: true }).click();
    await questionItem.getByRole("button", { name: "1 小时", exact: true }).click();

    await expect(dialog.locator('[data-nyi-item-id="dec_question"]')).toHaveCount(0);
    const snoozedGroup = dialog.locator("details.nyi-snoozed-group");
    await expect(snoozedGroup).toBeVisible();
    expect(await snoozedGroup.evaluate(el => (el as HTMLDetailsElement).open)).toBe(false);
    await expect(snoozedGroup.locator(".nyi-snoozed-summary")).toContainText("稍后处理");
    await expect(snoozedGroup.locator('[data-badge-tone="muted"]')).toHaveText("1");
    // Trigger shows 1 active + 1 muted snoozed decision.
    await expect(trigger.locator('[data-badge-tone="active"]')).toHaveText("1");
    await expect(trigger.locator('[data-badge-tone="muted"]')).toHaveText("1");

    // Expand snoozed group, unsnooze, and answer inline!
    await snoozedGroup.locator("summary").click();
    await snoozedGroup.getByRole("button", { name: "取消延后", exact: true }).click();
    const restoredQuestion = dialog.locator('[data-nyi-item-id="dec_question"]');
    await expect(restoredQuestion).toBeVisible();
    await restoredQuestion.getByLabel("回答内容", { exact: true }).fill("华东灰度集群");
    await restoredQuestion.getByRole("button", { name: "回答", exact: true }).click();
    await expect.poll(() => postedActions.length).toBe(2);
    expect(postedActions[1]).toEqual({
      url: "/api/inbox/dec_question/answer",
      body: { answer: "华东灰度集群" },
    });
    await expect(restoredQuestion).toHaveCount(0);

    // 6. Failed run -> open navigates!
    const failedItem = dialog.locator('[data-nyi-item-id="fail_1"]');
    await expect(failedItem).toBeVisible();
    await failedItem.getByRole("button", { name: "打开对话", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(".conversation-header h1")).toContainText("巡检失败会话");

    // 7. Phone layout (full-screen sheet) in both light and dark themes.
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneTrigger = page.getByRole("button", { name: "需要你处理", exact: true });
    await expect(phoneTrigger).toBeVisible();
    await phoneTrigger.click();
    await expect(dialog).toBeVisible();

    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(value => {
        document.documentElement.dataset.theme = value;
      }, theme);
      const geometry = await dialog.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const body = el.querySelector(".nyi-body") as HTMLElement;
        return {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          noHorizontalOverflow: el.scrollWidth <= el.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1,
        };
      });
      expect(geometry.width).toBe(390);
      expect(geometry.height).toBe(844);
      expect(geometry.noHorizontalOverflow).toBe(true);
    }
  } finally {
    prototype.launch = launch;
    BotManager.prototype.engineAvailable = engineAvailable;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Needs You inbox: SA chat link focuses target item, ↑↓ + 2 denies, Enter opens workflow canvas, retry handles engine_abandoned, and inbox.changed syncs live", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "needs-you-inbox-kbd-"));
  const prototype = BotManager.prototype as unknown as { launch: (id: string) => void };
  const { launch } = prototype;
  const { engineAvailable } = BotManager.prototype;
  const hub = await HubServer.start({
    stateDir: path.join(root, "hub"),
    clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } },
  });

  try {
    prototype.launch = () => undefined;
    BotManager.prototype.engineAvailable = () => true;

    const manager = hub["botManager"]!;
    const guard = async () => {};
    const folder = path.join(root, "workspace");
    await mkdir(folder);
    const created = await hub.projects.create(
      "owner",
      { name: "支付网关", requestId: "prj_kbd", folders: [folder], engine: "codex" },
      manager,
      guard,
    );
    const project = await hub.projects.worker(
      "owner",
      created,
      { action: "create", requestId: "worker_kbd", name: "网关维护员", approval: false },
      manager,
      guard,
    );
    const workerId = project.workers!.find(w => w.name === "网关维护员")!.id;
    const hostId = messageHostId(hub.auth.publicKey);
    const runRecord = {
      id: SAMPLE_RUN_ID,
      ownerId: "owner",
      state: "failed",
      revision: 1,
      step: 1,
      text: "校验网关证书",
      createdAt: Date.now() - 1_800_000,
      graph: {
        layoutPreset: "horizontal",
        nodes: [{ id: "verify", title: "校验网关证书", botId: workerId, x: 0, y: 0 }],
        edges: [],
      },
      config: {
        name: "证书巡检流",
        sourceBotId: project.botId,
        steps: [{ instruction: "校验网关证书", targetHostId: hostId, targetBotId: workerId }],
      },
      progress: [{ state: "failed", round: 0, finishedAt: Date.now() - 1_700_000, result: "证书即将到期" }],
    };
    await hub.store.db.run(
      "INSERT INTO meta(key,value) VALUES(?,?)",
      [`agent-workflow:conversation:${project.conversationId}:${SAMPLE_RUN_ID}`, JSON.stringify({ config: runRecord.config, run: runRecord })],
    );

    await hub.store.publishBotMessage(project.botId, {
      conversationId: project.conversationId,
      status: "complete",
      blocks: [{
        type: "text",
        text: "总结如下：\n\n需要你处理：\n- 审批「修改防火墙规则」",
      }],
    });

    const now = Date.now();
    let inboxItems: InboxItem[] = [
      {
        id: "abandoned_1",
        kind: "approval",
        state: "engine_abandoned",
        title: "拉取远端配置",
        detail: "curl https://config.internal/pull",
        source: { conversationId: project.conversationId, botName: "网关维护员" },
        createdAt: now - 50 * 60_000,
        actions: [
          { id: "retry_ab", label: "重新发起", kind: "retry", endpoint: "/api/inbox/abandoned_1/retry", body: { reissue: true } },
        ],
      },
      {
        id: "deny_target",
        kind: "approval",
        state: "pending",
        title: "修改防火墙规则",
        detail: "iptables -F",
        source: { conversationId: project.conversationId, projectId: project.id, botName: "网关维护员" },
        createdAt: now - 30 * 60_000,
        actions: [
          { id: "allow_fw", label: "允许", kind: "approve", endpoint: "/api/inbox/deny_target/approve", body: { allow: true } },
          { id: "deny_fw", label: "拒绝", kind: "deny", endpoint: "/api/inbox/deny_target/deny", body: { allow: false } },
        ],
      },
      {
        id: "failed_wf",
        kind: "failed_run",
        state: "pending",
        title: "证书巡检流失败",
        detail: "节点「校验网关证书」返回非零状态",
        source: {
          conversationId: project.conversationId,
          projectId: project.id,
          runId: SAMPLE_RUN_ID,
          nodeId: "verify",
          botName: "网关维护员",
        },
        createdAt: now - 5 * 60_000,
      },
    ];

    const posted: Array<{ url: string; body: unknown }> = [];
    await page.route("**/api/inbox", async route => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: inboxItems }),
      });
    });
    await page.route("**/api/inbox/**", async route => {
      const url = new URL(route.request().url()).pathname;
      const body = route.request().postDataJSON();
      posted.push({ url, body });
      const id = url.split("/")[3];
      inboxItems = inboxItems.filter(item => item.id !== id);
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    });

    await page.setViewportSize({ width: 1360, height: 900 });
    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Local");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
    await expect(page.locator(".prj-totals:visible")).toContainText("1 个工程", { timeout: 18_000 });
    await page.locator(".prj-item .prj-title").filter({ hasText: "支付网关" }).first().click();

    // Clicking the SA checklist item under "需要你处理：" opens the inbox and focuses "deny_target"!
    const chatLink = page.locator(".conversation-main .nyi-chat-link").filter({ hasText: "审批「修改防火墙规则」" });
    await expect(chatLink).toBeVisible({ timeout: 15_000 });
    await chatLink.click();

    const dialog = page.locator("dialog.nyi-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-nyi-item-id="deny_target"]')).toHaveAttribute("data-focused", "true");

    // Key "2" denies the focused item!
    await page.keyboard.press("2");
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0]).toEqual({ url: "/api/inbox/deny_target/deny", body: { allow: false } });
    await expect(dialog.locator('[data-nyi-item-id="deny_target"]')).toHaveCount(0);

    // Move focus up to engine_abandoned item and click "重新发起".
    await page.keyboard.press("ArrowUp");
    const abandonedCard = dialog.locator('[data-nyi-item-id="abandoned_1"]');
    await expect(abandonedCard).toHaveAttribute("data-focused", "true");
    await abandonedCard.getByRole("button", { name: "重新发起", exact: true }).click();
    await expect.poll(() => posted.length).toBe(2);
    expect(posted[1]).toEqual({ url: "/api/inbox/abandoned_1/retry", body: { reissue: true } });
    await expect(abandonedCard).toHaveCount(0);

    // Focus automatically moves to failed_wf -> pressing Enter opens the workflow canvas for SAMPLE_RUN_ID!
    await expect(dialog.locator('[data-nyi-item-id="failed_wf"]')).toHaveAttribute("data-focused", "true");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    const canvasDialog = page.locator(".prj-dialog.pw-dialog");
    await expect(canvasDialog).toBeVisible({ timeout: 12_000 });
    await expect(canvasDialog.getByLabel("运行记录", { exact: true })).toHaveValue(SAMPLE_RUN_ID);
    await canvasDialog.getByRole("button", { name: "关闭", exact: true }).first().click();

    // Push a live `inbox.changed` WS frame from HubServer and verify the client refreshes its badge immediately!
    const trigger = page.getByRole("button", { name: "需要你处理", exact: true });
    await expect(trigger.locator('[data-badge-tone="active"]')).toHaveCount(0);
    inboxItems = [
      {
        id: "pushed_live",
        kind: "gate",
        state: "pending",
        title: "人工放行生产流量切换",
        detail: "切换 100% 流量至 v2",
        source: { conversationId: project.conversationId, projectId: project.id, botName: "网关维护员" },
        createdAt: Date.now(),
        actions: [{ id: "g_ok", label: "允许", kind: "approve", endpoint: "/api/inbox/pushed_live/approve", body: {} }],
      },
    ];
    for (const client of hub["clients"]) {
      hub["publishClient"](client, { v: 1, type: "inbox.changed" });
    }
    await expect(trigger.locator('[data-badge-tone="active"]')).toHaveText("1", { timeout: 10_000 });
  } finally {
    prototype.launch = launch;
    BotManager.prototype.engineAvailable = engineAvailable;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

