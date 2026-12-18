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

test("opening a chat on another Host keeps its row where it was in the shared list", async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1280, height: 760 });
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-cross-host-scroll-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  const c = await HubServer.start({ stateDir: path.join(root, "c"), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('gamma','Gamma Bot','fixture',1)");
    const chats: { hub: HubServer; bot: string; id: string }[] = [];
    for (let i = 0; i < 15; i++) chats.push({ hub: a, bot: "alpha", id: (await a.store.createConversation("owner", ["alpha"], `对话 A${i + 1}`, `a${i}`)).id });
    for (let i = 0; i < 15; i++) chats.push({ hub: b, bot: "gamma", id: (await b.store.createConversation("owner", ["gamma"], `对话 B${i + 1}`, `b${i}`)).id });
    await pair(page, a, "macmini");
    await pair(page, b, "studio-b", true);
    await pair(page, c, "studio-c", true);
    // Replies interleave the two Hosts in the shared inbox.
    for (let i = 0; i < 15; i++) for (const chat of [chats[i]!, chats[i + 15]!]) await chat.hub.store.publishBotMessage(chat.bot, { conversationId: chat.id, blocks: [{ type: "text", text: `回复 ${i}` }] });
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-inbox')).toBeVisible();
    const list = () => page.locator(".host-workspace:not([hidden]) .host-directory");
    await expect(list().locator(".conversation-row").filter({ hasText: /回复 \d+/ })).toHaveCount(30);
    const first = list().locator(`[data-conversation-id="${chats[0]!.id}"]`).first();
    await first.scrollIntoViewIfNeeded(); await first.click();
    await expect(workspace(page).getByRole("heading", { name: "对话 A1", exact: true })).toBeVisible();
    await list().evaluate(async node => {
      for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
      node.scrollTop = 500;
    });
    // The studio-b row nearest the middle of the visible list, clicked where it is (no scrolling to it first).
    const target = await list().evaluate((node, ids) => {
      const box = node.getBoundingClientRect(), middle = box.top + box.height / 2;
      const row = ([...node.querySelectorAll("[data-conversation-id]")] as HTMLElement[]).filter(row => ids.includes(row.dataset.conversationId!))
        .sort((x, y) => Math.abs(x.getBoundingClientRect().top - middle) - Math.abs(y.getBoundingClientRect().top - middle))[0]!;
      const rect = row.getBoundingClientRect();
      return { id: row.dataset.conversationId!, title: row.querySelector("strong, .conversation-title")?.textContent ?? "", x: rect.left + 60, y: rect.top + rect.height / 2, top: rect.top };
    }, chats.slice(15).map(chat => chat.id));
    await page.mouse.click(target.x, target.y);
    await expect(page.locator(".host-workspace:not([hidden]) .conversation-header h1")).toHaveText(/^对话 B\d+$/);
    const rowTop = () => list().evaluate((node, id) => node.querySelector(`[data-conversation-id="${id}"]`)!.getBoundingClientRect().top, target.id);
    await expect.poll(async () => Math.abs(await rowTop() - target.top)).toBeLessThanOrEqual(2);
    await page.waitForTimeout(500);
    expect(Math.abs(await rowTop() - target.top)).toBeLessThanOrEqual(2);
    // Before the next animation frame, switch from a cross-Host row to a third
    // Host via the footer. Its separate scroll position belongs to that Host.
    const result = await page.evaluate(async id => {
      const visible = () => document.querySelector<HTMLElement>(".host-workspace:not([hidden])")!;
      const settle = () => new Promise<void>(queueMicrotask);
      const row = visible().querySelector<HTMLButtonElement>(`.host-directory [data-conversation-id="${id}"]`)!;
      const destination = row.closest<HTMLElement>("[data-host-id]")!.dataset.hostId;
      row.click();
      await settle();
      if (visible().dataset.activeHost !== destination) throw new Error("The cross-Host row did not switch Hosts");
      visible().querySelector<HTMLButtonElement>(".sidebar-footer .workspace-trigger")!.click();
      await settle();
      const third = [...visible().querySelectorAll<HTMLButtonElement>(".workspace-host-option")].find(option => option.textContent?.includes("studio-c"))!;
      third.click();
      await settle();
      if (!visible().querySelector(".workspace-trigger")?.textContent?.includes("studio-c")) throw new Error("The footer did not switch to the third Host");
      const directory = visible().querySelector<HTMLElement>(".host-directory")!;
      directory.scrollTop = 35;
      const before = directory.scrollTop;
      for (let i = 0; i < 5; i++) await new Promise<number>(resolve => requestAnimationFrame(resolve));
      return { before, after: directory.scrollTop };
    }, chats[0]!.id);
    expect(result.before).toBe(35);
    expect(result.after).toBe(result.before);

  } finally {
    await page.close();
    await a.close();
    await b.close();
    await c.close();
    await rm(root, { recursive: true, force: true });
  }
});
