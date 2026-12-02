import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";

test.use({ serviceWorkers: "block" });
const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const sidebar = (page: Page) => workspace(page).locator(".sidebar");

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) await clickAppAction(page, "连接另一台主机", workspace(page).getByRole("button", { name: "连接另一台主机", exact: true }));
  else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect(workspace(page).locator(".connection-pill.online")).toBeVisible();
}

const question = (title: string) => [{ type: "card", title, elements: [{ type: "form", extra: { tarocub_questions: { version: 1, requestId: title, questions: [{ header: "决定", question: title, multiSelect: false, required: true, allowFreeText: true, options: [{ label: "继续" }] }] } }, children: [{ type: "button", name: "askq_submit", actionId: "askq_submit", text: "提交", extra: { form_action_type: "submit" } }] }] }] as never;

test("全览 lists every conversation by Host and state, moves tiles live, and opens a chat from the sidebar or the expanded board", async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "conversation-overview-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1),('beta','Beta Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('gamma','Gamma Bot','fixture',1)");
    const read = await a.store.createConversation("owner", ["alpha"], "周报整理", "a_read");
    const asking = await a.store.createConversation("owner", ["alpha"], "合同条款核对", "a_ask");
    const running = await a.store.createConversation("owner", ["beta"], "盘点开放事项", "a_run");
    const done = await a.store.createConversation("owner", ["beta"], "日程和邮件", "a_done");
    const remote = await b.store.createConversation("owner", ["gamma"], "部署检查", "b_done");
    // Enough quiet chats that the sidebar view must scroll.
    for (let i = 0; i < 24; i++) await a.store.createConversation("owner", ["alpha"], `旧对话 ${i + 1}`, `a_quiet_${i}`);
    await pair(page, a, "macmini");
    await pair(page, b, "studio-b", true);
    await sidebar(page).locator(`[data-conversation-id="${read.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "周报整理", exact: true })).toBeVisible();
    const stream = await a.store.publishBotMessage("beta", { conversationId: running.id, blocks: [{ type: "text", text: "正在盘点。" }], status: "streaming" });
    await a.store.publishBotMessage("alpha", { conversationId: asking.id, blocks: question("按哪个版本核对？") });
    await a.store.publishBotMessage("beta", { conversationId: done.id, blocks: [{ type: "text", text: "已整理完。" }] });
    await b.store.publishBotMessage("gamma", { conversationId: remote.id, blocks: [{ type: "text", text: "部署完成" }] });

    const views = sidebar(page).getByRole("group", { name: "列表排列方式", exact: true });
    await views.getByRole("button", { name: "全览", exact: true }).click();
    await expect(views.getByRole("button", { name: "全览", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(views.getByRole("button", { name: "按 Bot", exact: true })).toHaveAttribute("aria-pressed", "false");
    // Its own grouping replaces the 全部 / 未读 / 待处理 filters.
    await expect(sidebar(page).getByRole("group", { name: "筛选会话", exact: true })).toHaveCount(0);
    const group = (host: string, name: string) => sidebar(page).getByRole("group", { name: `${host} · ${name}`, exact: true });
    const tile = (scope: ReturnType<typeof group>, title: string) => scope.getByRole("button", { name: new RegExp(`^${title}，`) });
    await expect(tile(group("macmini", "工作中"), "合同条款核对")).toHaveAccessibleName("合同条款核对，等你处理");
    await expect(tile(group("macmini", "工作中"), "合同条款核对").locator(".overview-ask")).toBeVisible();
    await expect(tile(group("macmini", "工作中"), "盘点开放事项")).toHaveAccessibleName("盘点开放事项，工作中");
    await expect(tile(group("macmini", "已完成 · 未读"), "日程和邮件")).toBeVisible();
    await expect(tile(group("macmini", "待机中"), "周报整理")).toHaveAttribute("aria-current", "page");
    await expect(tile(group("studio-b", "已完成 · 未读"), "部署检查")).toBeVisible();
    // A long list scrolls in the sidebar like the other views, down to the last Host.
    const scroller = sidebar(page).locator(".host-directory").filter({ has: page.locator(".conversation-overview") });
    expect(await scroller.evaluate(node => node.scrollHeight > node.clientHeight + 20 && getComputedStyle(node).overflowY === "auto")).toBe(true);
    await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect(group("studio-b", "已完成 · 未读")).toBeInViewport();
    await scroller.evaluate(node => { node.scrollTop = 0; });
    const lineUp = await sidebar(page).locator(".overview-tile .avatar").evaluateAll(nodes => new Set(nodes.map(node => Math.round(node.getBoundingClientRect().width))).size);
    expect(lineUp).toBe(1);

    // A finished turn moves its tile to 已完成 · 未读 without reopening the view. Tiles do not fly between places
    // (owner, 2026-11-29: 「动画飞来飞去」): no tile is animated across the view.
    await page.evaluate(() => { const w = window as unknown as { slides: string[] }; w.slides = []; const animate = Element.prototype.animate; Element.prototype.animate = function (this: Element, ...args: Parameters<Element["animate"]>) { if ((this as HTMLElement).dataset.tile) w.slides.push((this as HTMLElement).getAttribute("aria-label") ?? ""); return animate.apply(this, args); }; });
    await a.store.publishBotMessage("beta", { id: stream.id, conversationId: running.id, blocks: [{ type: "text", text: "盘点完成。" }] });
    await expect(tile(group("macmini", "已完成 · 未读"), "盘点开放事项")).toBeVisible();
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => (window as unknown as { slides: string[] }).slides)).toEqual([]);
    await expect(group("macmini", "工作中").getByRole("button", { name: /^盘点开放事项，/ })).toHaveCount(0);
    // Opening a finished chat reads it: the tile returns to 待机中.
    await tile(group("macmini", "已完成 · 未读"), "日程和邮件").click();
    await expect(workspace(page).getByRole("heading", { name: "日程和邮件", exact: true })).toBeVisible();
    await expect(tile(group("macmini", "待机中"), "日程和邮件")).toHaveAttribute("aria-current", "page");
    // Each group folds with one tap and unfolds with the next; the board shares the same folds.
    const idleHead = group("macmini", "待机中").getByRole("button", { name: /^待机中/ });
    await expect(idleHead).toHaveAttribute("aria-expanded", "true");
    await idleHead.click();
    await expect(idleHead).toHaveAttribute("aria-expanded", "false");
    await expect(tile(group("macmini", "待机中"), "周报整理")).toBeHidden();
    await sidebar(page).getByRole("button", { name: "展开对话全览", exact: true }).click();
    const boardIdle = page.getByRole("main", { name: "对话全览", exact: true }).getByRole("group", { name: "macmini · 待机中", exact: true });
    await expect(boardIdle.getByRole("button", { name: /^待机中/ })).toHaveAttribute("aria-expanded", "false");
    await boardIdle.getByRole("button", { name: /^待机中/ }).click();
    await expect(boardIdle.getByRole("button", { name: /^周报整理，/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(tile(group("macmini", "待机中"), "周报整理")).toBeVisible();

    // B: the board takes the main area; each Host is a card with the same three lanes.
    await sidebar(page).getByRole("button", { name: "展开对话全览", exact: true }).click();
    const board = page.getByRole("main", { name: "对话全览", exact: true });
    await expect(board).toBeVisible();
    // No title or description above the cards (owner, 2026-11-29); the first Host card starts level with the view switch.
    await expect(board.locator("h1")).toHaveCount(0);
    await expect(board).not.toContainText("按主机分组");
    const tops = await page.evaluate(() => [document.querySelector('.overview-shell [role=group][aria-label="列表排列方式"]')!, document.querySelector(".is-board .overview-host")!].map(node => Math.round(node.getBoundingClientRect().top)));
    expect(tops[1]).toBe(tops[0]);
    await expect(workspace(page)).toHaveCount(0);
    await expect(page.locator(".overview-summary")).toContainText("studio-b");
    await expect(board.getByRole("group", { name: "macmini · 工作中", exact: true }).getByRole("button", { name: "合同条款核对，等你处理", exact: true })).toBeVisible();
    // Every group's fold mark lines up on the board, whatever the label's length (owner, 2026-11-29: 「对齐后好看」),
    // while each heading still fills its lane's first column, so the space right of a short label still folds.
    const heads = board.locator(".overview-group-head");
    expect(await board.locator(".overview-fold").evaluateAll(nodes => new Set(nodes.map(node => Math.round(node.getBoundingClientRect().left))).size)).toBe(1);
    expect(await heads.evaluateAll(nodes => new Set(nodes.map(node => Math.round(node.getBoundingClientRect().width))).size)).toBe(1);
    const working = board.getByRole("group", { name: "macmini · 工作中", exact: true }).getByRole("button", { name: /^工作中/ });
    const box = (await working.boundingBox())!;
    expect(box.width).toBeGreaterThan(120);
    await working.click({ position: { x: box.width - 6, y: box.height / 2 } });
    await expect(working).toHaveAttribute("aria-expanded", "false");
    await working.click({ position: { x: box.width - 6, y: box.height / 2 } });
    await expect(working).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(board).toHaveCount(0);
    await expect(workspace(page).getByRole("heading", { name: "日程和邮件", exact: true })).toBeVisible();
    await sidebar(page).getByRole("button", { name: "展开对话全览", exact: true }).click();
    await board.getByRole("button", { name: "收起到侧栏", exact: true }).click();
    await expect(board).toHaveCount(0);
    // A tile on the board opens that chat on its Host and returns to the sidebar view.
    await sidebar(page).getByRole("button", { name: "展开对话全览", exact: true }).click();
    await board.getByRole("button", { name: /^部署检查，/ }).click();
    await expect(board).toHaveCount(0);
    await expect(workspace(page).getByRole("heading", { name: "部署检查", exact: true })).toBeVisible();
    await expect(tile(group("studio-b", "待机中"), "部署检查")).toHaveAttribute("aria-current", "page");

    // The choice is remembered; the board is not.
    await page.reload();
    await expect(sidebar(page).getByRole("group", { name: "列表排列方式", exact: true }).getByRole("button", { name: "全览", exact: true })).toHaveAttribute("aria-pressed", "true", { timeout: 20_000 });
    await expect(page.getByRole("main", { name: "对话全览", exact: true })).toHaveCount(0);
    // Four views share the switch at the default and the narrowest sidebar width.
    for (const width of [272, 200]) {
      await page.evaluate(value => document.documentElement.style.setProperty("--desktop-sidebar-width", `${value}px`), width);
      expect(await sidebar(page).getByRole("group", { name: "列表排列方式", exact: true }).evaluate(node => [...node.children].every(button => button.scrollWidth <= button.clientWidth + 1) && node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    }
    // ADHD offers 全览 too: its guarded exit opens 全览, and 按对话 there leaves 全览 (owner, 2026-11-29).
    const adhdShell = page.locator(".adhd-shell"), boardViews = adhdShell.getByRole("group", { name: "列表排列方式", exact: true });
    await views.getByRole("button", { name: "打开 ADHD 模式", exact: true }).click();
    await expect(boardViews.getByRole("button")).toHaveText(["按 Bot", "按对话", "ADHD", "全览"]);
    await expect(boardViews.getByRole("button", { name: "全览", exact: true })).toHaveAttribute("aria-pressed", "false");
    await boardViews.getByRole("button", { name: "全览", exact: true }).click();
    await expect(adhdShell).toHaveCount(0);
    await expect(views.getByRole("button", { name: "全览", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(sidebar(page).locator(".conversation-overview")).toBeVisible();
    await views.getByRole("button", { name: "打开 ADHD 模式", exact: true }).click();
    await boardViews.getByRole("button", { name: "按对话", exact: true }).click();
    await expect(adhdShell).toHaveCount(0);
    await expect(views.getByRole("button", { name: "按对话", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(sidebar(page).locator(".conversation-overview")).toHaveCount(0);
    await views.getByRole("button", { name: "全览", exact: true }).click();
    await expect(sidebar(page).locator(".conversation-overview")).toBeVisible();
    // Another view leaves 全览 and brings the filters back.
    await sidebar(page).getByRole("group", { name: "列表排列方式", exact: true }).getByRole("button", { name: "按对话", exact: true }).click();
    await expect(sidebar(page).getByRole("group", { name: "筛选会话", exact: true })).toBeVisible();
    await expect(sidebar(page).locator(".conversation-overview")).toHaveCount(0);
    await expect(sidebar(page).getByRole("group", { name: "列表排列方式", exact: true }).getByRole("button", { name: "按对话", exact: true })).toHaveAttribute("aria-pressed", "true");
    // The hidden inbox filter must not narrow overview. Restore it when leaving.
    await sidebar(page).getByRole("button", { name: "本主机", exact: true }).click();
    await views.getByRole("button", { name: "全览", exact: true }).click();
    await expect(sidebar(page).locator(".overview-host")).toHaveCount(2);
    const scope = sidebar(page).getByLabel("筛选运行主机", { exact: true });
    await expect(scope).toHaveValue("");
    await scope.selectOption({ label: "studio-b" });
    await expect(sidebar(page).locator(".overview-host")).toHaveCount(1);
    await expect(sidebar(page).locator(".overview-host")).toHaveAttribute("aria-label", "studio-b");
    await scope.selectOption("");
    await expect(sidebar(page).locator(".overview-host")).toHaveCount(2);
    const expand = sidebar(page).getByRole("button", { name: "展开对话全览" });
    await expand.click();
    await expect(page.locator(".overview-shell .overview-host")).toHaveCount(2);
    await page.keyboard.press("Control+f");
    await expect(page.locator(".overview-collapse")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(expand).toBeFocused();
    await views.getByRole("button", { name: "按对话", exact: true }).click();
    await expect(sidebar(page).getByRole("button", { name: "本主机", exact: true })).toHaveAttribute("aria-pressed", "true");
    await views.getByRole("button", { name: "全览", exact: true }).click();
    await expand.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".overview-shell")).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(expand).toBeVisible();

  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});
