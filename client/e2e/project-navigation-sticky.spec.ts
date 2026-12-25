import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { BotManager } from "../../src/hub/bot-manager.js";
import { PROJECTS_CAPABILITY } from "../../src/client-protocol/projects.js";
import { roleDefaults } from "../../tests/helpers/role-defaults.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

/** A project Host must never fall back to the plain list: not on startup, not during a session
 * renewal, not during an outage. A MutationObserver records any visible old-Host note or retired
 * layout control, and any moment the project tabs disappear after they were shown. */
type Probe = { legacy: number; note: number; tabsLost: number; pending: number };
const observe = () => {
  const probe: Probe = { legacy: 0, note: 0, tabsLost: 0, pending: 0 };
  (window as unknown as { navigationProbe: Probe }).navigationProbe = probe;
  let tabsSeen = false;
  const visible = (node: Element) => node.getClientRects().length > 0 && !node.closest("[hidden]");
  const scan = () => {
    if ([...document.querySelectorAll("button")].some(node => node.textContent?.trim() === "按 Bot" && visible(node))) probe.legacy++;
    if ([...document.querySelectorAll(".sidebar-legacy-host")].some(visible)) probe.note++;
    if (document.querySelector(".prj-tabs-pending")) probe.pending++;
    const tabs = [...document.querySelectorAll(".prj-nav:not(.prj-tabs-pending)")].some(visible);
    if (tabs) tabsSeen = true;
    else if (tabsSeen) probe.tabsLost++;
  };
  new MutationObserver(scan).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "class", "style"] });
};
const probe = (page: Page) => page.evaluate(() => (window as unknown as { navigationProbe: Probe }).navigationProbe);

/** A real Hub behind a socket proxy that can hold `ready`, hide `projects.v1`, drop sockets and refuse reconnects. */
function proxy(page: Page) {
  const control = { holdReady: false, legacyHost: false, refuse: false, sockets: new Set<WebSocketRoute>(), opened: 0 };
  const ready = page.routeWebSocket("**/ws", socket => {
    control.opened++;
    if (control.refuse) { socket.close({ code: 1011, reason: "test_outage" }); return; }
    const server = socket.connectToServer();
    control.sockets.add(socket);
    socket.onClose(() => control.sockets.delete(socket));
    let chain = Promise.resolve();
    server.onMessage(message => {
      chain = chain.then(async () => {
        const frame = JSON.parse(String(message)) as { type?: string; serverCapabilities?: string[] };
        if (frame.type !== "ready") { socket.send(message); return; }
        if (control.legacyHost) frame.serverCapabilities = frame.serverCapabilities?.filter(value => value !== PROJECTS_CAPABILITY);
        // Held past the 1.8 s loopback handshake deadline the client retries: startup then also covers reconnects.
        while (control.holdReady) await new Promise(resolve => setTimeout(resolve, 50));
        try { socket.send(JSON.stringify(frame)); } catch { /* the client already abandoned this socket */ }
      });
    });
  });
  const drop = (code: number, reason: string) => { for (const socket of control.sockets) void socket.close({ code, reason }); };
  return { control, ready, drop };
}

async function withHub(run: (hub: HubServer, create: (name: string) => Promise<unknown>) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-navigation-"));
  const prototype = BotManager.prototype as unknown as { launch: (id: string) => void };
  const { launch } = prototype, { engineAvailable } = BotManager.prototype;
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"), managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    prototype.launch = () => undefined;
    BotManager.prototype.engineAvailable = () => true;
    const folder = path.join(root, "sample"); await mkdir(folder);
    await run(hub, name => hub.projects.create("owner", { name, requestId: `project_${name}`, folders: [folder] }, roleDefaults("claude"), hub["botManager"]!, async () => {}));
  } finally {
    prototype.launch = launch; BotManager.prototype.engineAvailable = engineAvailable;
    await hub.close(); await rm(root, { recursive: true, force: true });
  }
}

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill("Local");
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
}

const tabs = (page: Page) => page.locator(".prj-nav:not(.prj-tabs-pending):visible");

const openRowMenu = async (item: ReturnType<Page["locator"]>, page: Page, name: string) => {
  const trigger = item.locator(".prj-more");
  if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
  return page.locator(".prj-item-menu:visible").getByRole("button", { name, exact: true });
};

test("project tabs survive session renewal, socket loss, an outage and pagehide; the legacy switch never paints", async ({ page }, info) => {
  test.setTimeout(120000);
  await page.addInitScript(observe);
  await withHub(async (hub, create) => {
    const { control, ready, drop } = proxy(page); await ready;
    try {
      await pair(page, hub);
      await expect(tabs(page)).toBeVisible({ timeout: 18000 });
      await create("alpha");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const item = page.locator(".prj-item:visible").filter({ hasText: "alpha" });
      await expect(item).toBeVisible({ timeout: 12000 });
      await expect(tabs(page)).toBeVisible();

      // Renewal-style close (the client also closes with 1000 "session_renewal") and an abrupt loss.
      for (const [code, reason] of [[1000, "session_renewal"], [1011, "test_socket_loss"]] as const) {
        const before = control.opened;
        drop(code, reason);
        await expect.poll(() => control.opened, { timeout: 15000 }).toBeGreaterThan(before);
        await expect(await openRowMenu(item, page, "归档")).toBeEnabled({ timeout: 15000 });
        await expect(tabs(page)).toBeVisible();
      }

      // Outage: reconnects are refused. The cached directory stays; writes are disabled.
      control.refuse = true; drop(1011, "test_outage");
      const archive = await openRowMenu(item, page, "归档");
      await expect(archive).toBeDisabled({ timeout: 10000 });
      await page.waitForTimeout(1500);
      await expect(tabs(page)).toBeVisible();
      await expect(item).toBeVisible();
      await page.screenshot({ path: info.outputPath("outage.png") });
      control.refuse = false;
      await expect(archive).toBeEnabled({ timeout: 20000 });
      expect(await probe(page)).toMatchObject({ legacy: 0, note: 0, tabsLost: 0 });

      control.refuse = true;
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })));
      drop(1001, "document_retired");
      await expect(archive).toBeDisabled({ timeout: 10000 });
      await expect(tabs(page)).toBeVisible();
      await expect(item).toBeVisible();
      expect(await probe(page)).toMatchObject({ legacy: 0, note: 0, tabsLost: 0 });
    } catch (error) { await page.screenshot({ path: info.outputPath("failure.png") }); throw error; }
  });
});

test("a delayed ready on startup never shows the legacy switch (known and never-seen Host)", async ({ page }, info) => {
  test.setTimeout(120000);
  await page.addInitScript(observe);
  await withHub(async (hub) => {
    const { control, ready } = proxy(page); await ready;
    try {
      await pair(page, hub);
      await expect(tabs(page)).toBeVisible({ timeout: 18000 });

      // Known Host: the last ready-confirmed capability is hydrated, so the real nav paints before ready.
      control.holdReady = true;
      await page.reload();
      await expect(tabs(page)).toBeVisible({ timeout: 10000 });
      await page.waitForTimeout(2500); // at least one handshake timeout and retry while ready is held
      await expect(tabs(page)).toBeVisible();
      await expect(page.locator(".prj-item:visible")).toHaveCount(0); // really still before ready
      control.holdReady = false;
      await expect(page.locator(".prj-list[data-loaded=true]:visible")).toBeVisible({ timeout: 18000 });
      expect(await probe(page)).toMatchObject({ legacy: 0, note: 0, tabsLost: 0, pending: 0 });

      // Never-seen Host (e.g. first launch after the upgrade): a neutral skeleton until ready.
      await page.evaluate(() => localStorage.removeItem("tarobird.project-navigation.v1"));
      control.holdReady = true;
      await page.reload();
      await expect(page.locator(".prj-tabs-pending:visible")).toBeVisible({ timeout: 10000 });
      await page.waitForTimeout(2500);
      await expect(page.locator(".prj-tabs-pending:visible")).toBeVisible();
      await page.screenshot({ path: info.outputPath("pending.png") });
      control.holdReady = false;
      await expect(tabs(page)).toBeVisible({ timeout: 18000 });
      await expect(page.locator(".prj-list[data-loaded=true]:visible")).toBeVisible({ timeout: 18000 });
      const result = await probe(page);
      expect(result.legacy).toBe(0); expect(result.note).toBe(0); expect(result.tabsLost).toBe(0); expect(result.pending).toBeGreaterThan(0);
    } catch (error) { await page.screenshot({ path: info.outputPath("failure.png") }); throw error; }
  });
});

test("a Host without projects.v1 shows its plain conversation list with the old-Host note, never a layout switch", async ({ page }, info) => {
  test.setTimeout(120000);
  await page.addInitScript(observe);
  await withHub(async (hub) => {
    const { control, ready } = proxy(page); await ready;
    control.legacyHost = true;
    try {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('old','旧主机助手','fixture',1)");
      await hub.store.createConversation("owner", ["old"], "旧主机对话", "old-chat");
      await pair(page, hub);
      const note = page.locator(".sidebar-legacy-host:visible");
      await expect(note).toHaveText("该主机版本较旧，不支持工程", { timeout: 18000 });
      await expect(page.locator(".sidebar:visible .conversation-row").filter({ hasText: "旧主机对话" })).toBeVisible();
      await expect(page.locator(".prj-nav")).toHaveCount(0);
      await expect(page.locator(".view-tabs")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "按 Bot", exact: true })).toHaveCount(0);
      expect((await probe(page)).note).toBeGreaterThan(0);
      expect((await probe(page)).legacy).toBe(0);
      await expect(note).toHaveCSS("font-size", "12px");
      await expect(page.locator(".inbox-actions button")).toHaveText(["ADHD", "全览"]);
      await page.screenshot({ path: info.outputPath("old-host.png") });
      // The confirmed capability is remembered too: no skeleton on the next start.
      control.holdReady = true;
      await page.reload();
      await expect(note).toBeVisible({ timeout: 10000 });
      expect((await probe(page)).legacy).toBe(0);
      await expect(page.locator(".prj-tabs-pending")).toHaveCount(0);
      control.holdReady = false;
    } catch (error) { await page.screenshot({ path: info.outputPath("failure.png") }); throw error; }
  });
});
