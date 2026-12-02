import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url); await page.getByLabel("主机名称", { exact: true }).fill("example-mac");
  await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page);
}

test("the conversation header shows its workspace folder on desktop, not on phones (owner, 2026-11-29)", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "header-workspace-chip-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const folder = path.join(root, "project-alpha");
    await hub.store.createConversation("owner", ["alpha"], "与 Alpha Bot 的新对话", "chip", { workspacePath: folder });
    await page.setViewportSize({ width: 1360, height: 900 });
    await pair(page, hub);
    const header = () => page.locator(".host-workspace:not([hidden]) .conversation-header");
    await page.locator(".host-workspace:not([hidden]) .sidebar").getByText("与 Alpha Bot 的新对话", { exact: true }).click();
    const chip = header().locator(".header-workspace-name");
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute("title", folder);
    // Phone: the chip takes the title's and the Host's room; the folder stays in 对话详情.
    await page.setViewportSize({ width: 390, height: 844 });
    await selectConversation(page, "与 Alpha Bot 的新对话");
    await expect(header().locator(".header-workspace-name")).toBeHidden();
    const title = header().getByRole("heading", { level: 1 });
    await expect(title).toBeVisible();
    expect(await title.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
