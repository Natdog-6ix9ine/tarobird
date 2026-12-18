import { expect, test, type Page } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";
import type {} from "./fixtures/workflow-attention.js";

let server: Awaited<ReturnType<typeof createServer>>;
const path = "/workflow-attention.html";
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

test.beforeEach(async ({ page }) => {
  const url = new URL(path, server.resolvedUrls!.local[0]).href;
  const body = await server.transformIndexHtml(path,
    '<!doctype html><html><head><meta charset="utf-8"></head><body><main id="root"></main><script type="module" src="/e2e/fixtures/workflow-attention.tsx"></script></body></html>');
  await page.route(url, route => route.fulfill({ contentType: "text/html", body }));
  await page.goto(url);
  await page.waitForFunction(() => !!window.workflowTest);
  await page.clock.install();
});
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const tick = (page: Page, milliseconds = 1900) => page.clock.fastForward(milliseconds);

test("owner sees the full original command before the reviewer's hidden-content notice", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 540 });
  const command = "git status --short\ncat docs/" + "example-".repeat(22) + "end.md";
  await page.evaluate(command => {
    const input = { command, reason: "核对待提交文件", cwd: "/work/example", permissions: { read: ["docs"] },
      method: "item/commandExecution/requestApproval", raw: { command, internal: "not-for-display" },
      itemId: "step-123", turnId: "turn-456" };
    window.workflowTest.items = [{ id: "original", review: "escalate", reason: "工具请求内容已被隐藏，需本人确认", elements: [
      { type: "columns", children: [{ type: "column", children: [
        { type: "markdown", text: "**请求审批**\nBash\n\n```json\n" + JSON.stringify(input, null, 2) + "\n```" },
        { type: "button", actionId: "once", value: { cctb_lark: "approval", decision: "allow_once" } },
      ] }] },
    ] }];
    window.workflowTest.render();
  }, command);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("工具请求内容已被隐藏，需本人确认");
  await expect(dialog.getByText("Bash", { exact: true })).toBeVisible();
  const literal = dialog.getByText(command, { exact: true });
  await expect(literal).toBeVisible();
  expect(await literal.textContent()).toBe(command);
  for (const text of ["核对待提交文件", "/work/example", "docs", "测试工程", "校验", "准备", "执行者"]) {
    await expect(dialog).toContainText(text);
  }
  expect(await dialog.innerText()).toMatch(/end\.md[\s\S]*审查员/);
  await dialog.getByText("查看完整请求").click();
  await expect(dialog.getByText(/"command":/)).toBeVisible();
  await expect(dialog).not.toContainText(/step-123|turn-456|raw|untrusted-duplicate|not-for-display|requestApproval/);
  expect(await dialog.locator(".wf-approval-body").evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true);
  await expect(button(page, "拒绝")).toHaveCount(0);
  await expect(button(page, "允许本次")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.workflowTest.reads)).toEqual(["original"]);
  await button(page, "允许本次").click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.sent.map(frame => frame.actionId))).toEqual(["once"]);
});

test("V3 shell cards show justification, description and sandbox scope without exposing credentials", async ({ page }) => {
  await page.evaluate(() => {
    const input = { command: "git diff --stat", description: "检查修改", timeoutMs: 15000,
      sandbox_permissions: "require_escalated", justification: "需要访问工作区外的仓库" };
    window.workflowTest.items = [{ id: "v3", review: "escalate", reason: "Authorization: Bearer reviewer-example",
      detail: "password=list-example", elements: [
        { type: "markdown", text: "**请求审批**\nPowerShell\n\n```json\n" + JSON.stringify(input, null, 2) + "\n```" },
        { type: "button", actionId: "once", value: { cctb_lark: "approval", decision: "allow_once" } },
        { type: "button", actionId: "session", value: { cctb_lark: "approval", decision: "allow_session" } },
      ] }];
    window.workflowTest.render();
  });
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("git diff --stat", { exact: true })).toBeVisible();
  await expect(dialog.getByText("需要访问工作区外的仓库", { exact: true })).toBeVisible();
  await expect(dialog.getByText("检查修改", { exact: true })).toBeVisible();
  await expect(dialog.locator("dd").filter({ hasText: "require_escalated" })).toBeVisible();
  await dialog.getByText("查看完整请求").click();
  await expect(dialog.getByText(/15000/)).toBeVisible();
  await expect(dialog).not.toContainText(/reviewer-example|list-example/);
  await expect(button(page, "允许本次")).toBeEnabled();
  await expect(dialog.getByRole("button", { name: /会话|后续/ })).toHaveCount(0);
});

test("missing, incomplete and credential-bearing originals cannot be approved from a summary or advice", async ({ page }) => {
  await page.evaluate(() => {
    const bash = (input: unknown) => "**请求审批**\nBash\n\n```json\n" + JSON.stringify(input) + "\n```";
    const bodies = ["", "[敏感内容已隐藏，需本人确认]", "**请求审批**\nBash", bash({ raw: { command: "pwd" }, reason: "检查" }),
      bash({ command: "git diff" }).slice(0, -4), bash({ command: "[REDACTED]" }),
      bash({ command: "curl -H 'Author" + "ization: Bea" + "rer hidden-example' example.invalid" }),
      "read https://user:hidden-example@example.invalid/"];
    window.workflowTest.items = bodies.map((text, index) => ({ id: `bad${index}`, detail: "git status from summary",
      review: "allow", reason: "可执行", elements: [
        { type: "markdown", text },
        { type: "button", actionId: "once", value: { cctb_lark: "approval", decision: "allow_once", projectCommand: "pwd" } },
        { type: "button", actionId: "decline", value: { cctb_lark: "approval", decision: "deny" } },
      ] }));
    window.workflowTest.render();
  });
  const dialog = page.getByRole("dialog");
  const total = await page.evaluate(() => window.workflowTest.items.length);
  for (let index = 0; index < total; index++) {
    await expect(button(page, "拒绝")).toBeEnabled();
    await expect(dialog).not.toContainText(/hidden-example|from summary|pwd/);
    await expect(button(page, "允许本次")).toHaveCount(0);
    await expect(dialog.getByRole("status")).toContainText("无法核对");
    await expect(button(page, "刷新")).toBeEnabled();
    await button(page, "拒绝").click();
  }
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.sent.map(frame => frame.actionId))).toEqual(Array(total).fill("decline"));
});

test("sensitive fields do not erase safe context; refresh rechecks the card and disabled ancestors", async ({ page }) => {
  await page.evaluate(() => {
    const input = { command: "git status", reason: "核对文件", env: { API_KEY: "hidden-example" } };
    window.workflowTest.items = [{ id: "permissions", elements: [
      { type: "markdown", text: "Bash\n\n```json\n" + JSON.stringify(input) + "\n```" },
      { type: "column", children: [{ type: "button", actionId: "once", value: { cctb_lark: "approval", decision: "allow_once" } }] },
      { type: "button", actionId: "decline", value: { cctb_lark: "approval", decision: "deny" } },
    ] }];
    window.workflowTest.render();
  });
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("git status", { exact: true })).toBeVisible();
  await expect(dialog).toContainText("核对文件");
  await expect(dialog.getByRole("status")).toContainText("敏感");
  await expect(dialog).not.toContainText("hidden-example");
  await expect(button(page, "允许本次")).toHaveCount(0);
  await page.evaluate(() => {
    const elements = window.workflowTest.items[0]!.elements!;
    const input = { cwd: "/work/example", permissions: { fileSystem: { read: ["docs/```notes.md"] } } };
    elements[0]!.text = "**请求审批**\nCodex additional permissions\n\n````json\n" + JSON.stringify(input) + "\n````";
    elements[1]!.disabled = true;
  });
  await button(page, "刷新").click();
  await expect(dialog.getByText("Codex additional permissions", { exact: true })).toBeVisible();
  await expect(dialog.locator("dd").filter({ hasText: "docs/```notes.md" })).toBeVisible();
  await expect(button(page, "允许本次")).toHaveCount(0);
  await button(page, "拒绝").click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.sent.map(frame => frame.actionId))).toEqual(["decline"]);
});

test("all grants and affected paths are visible before expanding; conflicting or sensitive input cannot be allowed", async ({ page }) => {
  await page.evaluate(() => {
    const permissions = { fileSystem: { write: ["/export"] } };
    const requests = [
      { command: "git status", sandbox_permissions: "require_escalated", permissions, scope: "workspace", path: "report.md",
        file_path: "other.md", grantRoot: "/work", raw: { permissions, additionalPermissions: { network: { enabled: true } } } },
      { command: "git diff", permissions, raw: { permissions: { fileSystem: { write: ["/other"] } } } },
      { command: "curl -H 'Author" + "ization: Bea" + "rer hidden-example' example.invalid", cwd: "/safe", reason: "验证输出",
        raw: { permissions: { apiKey: "hidden-example" } } },
    ];
    window.workflowTest.items = requests.map((input, index) => ({ id: `scope${index}`, elements: [
      { type: "markdown", text: "**请求审批**\nBash\n\n```json\n" + JSON.stringify(input) + "\n```" },
      { type: "button", actionId: "once", value: { cctb_lark: "approval", decision: "allow_once" } },
      { type: "button", actionId: "decline", value: { cctb_lark: "approval", decision: "deny" } },
    ] }));
    window.workflowTest.render();
  });
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("git status", { exact: true })).toBeVisible();
  const visible = await dialog.innerText();
  for (const value of ["require_escalated", "/export", "workspace", "report.md", "other.md", "/work", "network"]) expect(visible).toContain(value);
  await expect(button(page, "允许本次")).toBeEnabled();
  await button(page, "拒绝").click();
  await expect(dialog.getByText("git diff", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("status")).toContainText("不一致");
  await expect(button(page, "允许本次")).toHaveCount(0);
  await button(page, "拒绝").click();
  await expect(dialog.getByText("Bash", { exact: true })).toBeVisible();
  await expect(dialog).toContainText("验证输出");
  await expect(dialog).toContainText("/safe");
  await expect(dialog).not.toContainText("hidden-example");
  await expect(dialog.getByRole("status")).toContainText("敏感");
  await expect(button(page, "允许本次")).toHaveCount(0);
});

test("Enter on arrival and on queue advance cannot accidentally allow a request", async ({ page }) => {
  await page.evaluate(() => {
    window.workflowTest.items = [{ id: "one" }, { id: "two" }];
    window.workflowTest.render();
  });
  for (const id of ["one", "two"]) {
    await expect(page.getByRole("dialog")).toContainText(`read ${id} v1`);
    await expect(button(page, "允许本次")).not.toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toContainText(`read ${id} v1`);
    await button(page, "拒绝").click();
  }
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.sent.map(frame => frame.actionId))).toEqual(["one_deny", "two_deny"]);
});

test("two panels share one FIFO, original and poll; submissions stay hidden while Host catches up", async ({ page }) => {
  await page.evaluate(() => {
    window.workflowTest.items = [{ id: "one", review: "allow" }, { id: "one" }, { id: "two", review: "deny", reason: "无权限" }];
    window.workflowTest.render();
  });
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveCount(1);
  await expect(dialog).toContainText("建议允许本次");
  await expect(dialog).toContainText("read one v1");
  await expect(dialog).toContainText("待处理 2");
  expect(await page.evaluate(() => [window.workflowTest.polls, window.workflowTest.reads])).toEqual([1, ["one"]]);
  await page.evaluate(() => { window.workflowTest.items.reverse(); });
  await tick(page);
  await expect(dialog).toContainText("read one v1");
  await button(page, "稍后处理").click();
  await expect(dialog).toContainText("建议拒绝");
  await expect(dialog).toContainText("无权限");
  await button(page, "拒绝").click();
  await expect(dialog).toHaveCount(0);
  await tick(page);
  await page.locator(".wf-approval-launch").click();
  await button(page, "允许本次").click();
  await tick(page);
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".wf-approval-launch")).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.sent.map(frame => frame.actionId))).toEqual(["two_deny", "one_allow_once"]);
});

test("Bot review stays quiet, manual takeover is optional, escalation breaks deferral even on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 540 });
  await page.evaluate(() => {
    window.workflowTest.items = [{ id: "one", review: "pending" }];
    window.workflowTest.render();
  });
  const dialog = page.getByRole("dialog");
  const launch = page.getByRole("button", { name: /接管/ });
  await expect(launch).toHaveCount(1);
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.reads)).toEqual([]);
  await launch.click();
  await expect(dialog).toContainText("审查员 · 正在审核");
  await expect(button(page, "允许本次")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("tarocub-native-back", { cancelable: true })));
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => { window.workflowTest.items = [{ id: "one", review: "escalate", reason: "超时" + "x".repeat(3000) }]; });
  await tick(page);
  await expect(dialog).toContainText("请人工判断");
  await expect(dialog).toContainText("超时");
  for (const viewport of [{ width: 320, height: 540 }, { width: 650, height: 300 }]) {
    await page.setViewportSize(viewport);
    await expect(button(page, "允许本次")).toBeInViewport({ ratio: 1 });
    await expect(button(page, "稍后处理")).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await dialog.locator(".wf-approval-body").evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.locator(".wf-approval-launch").click();
  await button(page, "原对话").click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.opened)).toBe("chat_one");
});

test("transient polling errors preserve the current card; stale and changed originals never submit", async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window.workflowTest, { items: [{ id: "old" }, { id: "new" }], stale: "old" });
    window.workflowTest.render();
  });
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("read new v1");
  await page.evaluate(() => { window.workflowTest.failList = true; });
  await tick(page);
  await expect(dialog).toContainText("read new v1");
  await page.evaluate(() => { window.workflowTest.changed = "new"; });
  await button(page, "允许本次").click();
  await expect(dialog).toContainText("请求已变更");
  await expect(button(page, "拒绝")).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.sent)).toEqual([]);
  await page.evaluate(() => {
    window.workflowTest.failList = false;
    window.workflowTest.items = [{ id: "new", version: 2 }];
  });
  await tick(page, 3600);
  await expect(dialog).toContainText("read new v2");
  await page.evaluate(() => { window.workflowTest.items = []; });
  await tick(page);
  await expect(dialog).toHaveCount(0);
});

test("revalidation cannot submit after the active version changes, even when HTTP ignores abort", async ({ page }) => {
  await page.evaluate(() => { window.workflowTest.items = [{ id: "one" }]; window.workflowTest.render(); });
  await expect(button(page, "允许本次")).toBeVisible();
  await page.evaluate(() => { window.workflowTest.pause = true; });
  await button(page, "允许本次").click();
  await expect(button(page, "拒绝")).toBeDisabled();
  await page.evaluate(() => { window.workflowTest.pause = false; window.workflowTest.items = [{ id: "one", version: 2 }]; });
  await tick(page);
  await expect(page.getByRole("dialog")).toContainText("read one v2");
  await page.evaluate(() => window.workflowTest.resume());
  expect(await page.evaluate(() => window.workflowTest.sent)).toEqual([]);
});

test("send and outbox failures recover; unsubscribing the last panel stops polling", async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window.workflowTest, { items: [{ id: "one" }], failSend: true });
    window.workflowTest.render();
  });
  await button(page, "允许本次").click();
  await expect(page.getByRole("dialog")).toContainText("操作未确认");
  await page.evaluate(() => { window.workflowTest.failSend = false; window.workflowTest.failOutbox = true; });
  await button(page, "刷新").click();
  await button(page, "拒绝").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await tick(page);
  await expect(page.getByRole("dialog")).toContainText("read one v1");
  await page.evaluate(() => { window.workflowTest.panels = 0; window.workflowTest.render(); });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const polls = await page.evaluate(() => window.workflowTest.polls);
  await tick(page, 30000);
  expect(await page.evaluate(() => window.workflowTest.polls)).toBe(polls);
});

test("P1i V7-F: only this click's definite failure restores retry at the same version", async ({ page }) => {
  await page.evaluate(() => {
    window.workflowTest.items = [{ id: "retry" }];
    window.workflowTest.render();
  });
  await button(page, "允许本次").click();
  await tick(page);
  const setFailure = (other: boolean, reconciling: boolean) => page.evaluate(({ other, reconciling }) => {
    const fixture = window.workflowTest;
    fixture.items = [{ id: "retry", review: "escalate", reconciling, failedActionId: other ? "another" : fixture.sent[0]!.clientActionId }];
  }, { other, reconciling });
  await setFailure(true, false);
  await tick(page);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await setFailure(false, true);
  await tick(page);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await setFailure(false, false);
  await tick(page);
  await expect(button(page, "允许本次")).toBeEnabled();
  await button(page, "拒绝").click();
  await tick(page);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.sent.length)).toBe(2);
});

for (const offset of [-600_000, 600_000]) test(`P1i V7-I: verification code follows Host time (offset ${offset})`, async ({ page }) => {
  await page.evaluate(offset => window.workflowTest.pairing(offset), offset);
  await button(page, "验证此设备的审批权限").click();
  await tick(page, 280_000);
  await expect(page.getByLabel("审批验证码", { exact: true })).toHaveText("12345678");
  await tick(page, 25_000);
  await expect(page.getByText("验证码已过期，请重新验证。")).toBeVisible();
});

test("P1e V3-D: a negative readback restores both choices on the same card version", async ({ page }) => {
  await page.evaluate(() => {
    window.workflowTest.items = [{ id: "retry", review: "escalate", reconciling: true }];
    window.workflowTest.render();
  });
  await expect(page.getByRole("dialog")).toContainText("回执");
  await expect(button(page, "允许本次")).toHaveCount(0);
  await expect(button(page, "拒绝")).toHaveCount(0);
  await page.evaluate(() => { window.workflowTest.items = [{ id: "retry", review: "escalate", reconciling: false }]; });
  await tick(page);
  await expect(button(page, "允许本次")).toBeEnabled();
  await expect(button(page, "拒绝")).toBeEnabled();
});

test("P1f S1: pending reviewer does not promise a personal veto", async ({ page }) => {
  await page.evaluate(() => { window.workflowTest.items = [{ id: "gate_A", gate: "A", review: "pending" }]; window.workflowTest.render(); });
  await page.getByRole("button", { name: /接管/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("检查 A");
  await expect(dialog).not.toContainText("需人工审批");
  await expect(dialog).toContainText("派发前审批");
});

test("dispatch queue waits behind the current card and binds decisions to the node and round", async ({ page }) => {
  await page.evaluate(() => { window.workflowTest.items = [{ id: "one" }]; window.workflowTest.render(); });
  await expect(button(page, "允许本次")).toBeVisible();
  await page.evaluate(() => {
    window.workflowTest.items.push({ id: "gate_A", version: 3, gate: "A" }, { id: "gate_B", version: 3, gate: "B" });
  });
  await tick(page);
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(page.getByRole("dialog")).toContainText("待处理 3");
  await button(page, "允许本次").click();
  await expect(page.getByRole("dialog")).toContainText("检查 A");
  await page.evaluate(() => { window.workflowTest.pause = true; });
  await button(page, "批准派发").click();
  await expect(button(page, "拒绝此节点")).toBeDisabled();
  await page.evaluate(() => { window.workflowTest.pause = false; window.workflowTest.resume(); });
  await expect(page.getByRole("dialog")).toContainText("检查 B");
  await button(page, "稍后处理").click();
  await page.locator(".wf-approval-launch").click();
  await page.locator("summary").click();
  await expect(page.getByText("已通过检查")).toBeVisible();
  await button(page, "拒绝此节点").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await tick(page);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowTest.reads)).toEqual(["one", "one"]);
  expect(await page.evaluate(() => window.workflowTest.decisions)).toEqual([
    { action: "decide", runId: "run", nodeId: "A", round: 3, approve: true },
    { action: "decide", runId: "run", nodeId: "B", round: 3, approve: false },
  ]);
});
