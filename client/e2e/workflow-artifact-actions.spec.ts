import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createServer } from "./fixtures/vite.js";

test.use({ deviceScaleFactor: 2 });
let server: Awaited<ReturnType<typeof createServer>>;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0, host: "127.0.0.1" } }); await server.listen();
});
test.afterAll(async () => { await server.close(); });
const load = (page: Page, mode: string) => page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/workflow-artifact-actions.html?mode=" + mode);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { fixture: { calls: unknown[] } }).fixture.calls);
const request = (target: string | number, action = "open") => ({ route: "/api/generated-files", method: "POST",
  request: { projectId: "prj_" + "a".repeat(32), runId: "run", revision: 4, target, action } });

test("native controller opens by ID only; Bot cards do not fetch or save attachment bytes", async ({ page }) => {
  await load(page, "local");
  await page.getByRole("button", { name: /已修改 3 个文件/ }).click();
  for (const name of ["产物目录", "最终结果.md", "运行记录.json", "sub/report.md", "draft.md"]) await button(page, "打开 " + name).click();
  await expect.poll(() => calls(page)).toEqual([request("directory"), request("result"), request("record"), request(0),
    { route: "/api/generated-files", method: "POST", request: { attachmentId: "att_document", action: "open" } }]);
  await expect(button(page, "打开 unsafe.cmd")).toHaveCount(0);
  await expect(button(page, "打开 private.exe")).toHaveCount(0);
  await expect(button(page, "打开 ../escape.txt")).toHaveCount(0);
  await expect(page.locator(".pw-changes li").last()).toContainText("escape.txt");
  await expect(page.locator(".pw-changes li").last().getByRole("button")).toHaveCount(0);
  await expect(button(page, "另存为 draft.md")).toHaveCount(0);
});

test("SA reports only expose the referenced current revision and can open it directly", async ({ page }) => {
  await load(page, "report");
  await expect(page.locator("details")).toHaveCount(1);
  await expect(page.locator("details summary")).toHaveText("产物 · 新品调研");
  await expect(page.locator("#sample")).toContainText("用时 32 秒");
  await expect(page.locator("#sample")).not.toContainText("/fixture/");
  await expect(page.locator("#sample")).not.toContainText("sub/report.md");
  await expect(button(page, "打开 最终结果.md")).toBeEnabled();
  await page.locator("details .artifact-card").first().click();
  await expect.poll(() => calls(page)).toEqual([request("result")]);
  await load(page, "report&stale");
  await expect(page.locator("details")).toHaveCount(0);
  await expect(page.locator("#sample")).toContainText("/fixture/workflow-outputs/report");
  await load(page, "report&text-only");
  await expect(page.locator("#sample")).toContainText("notes.md");
  await expect(page.locator(".pw-artifacts")).toHaveCount(0);
});

test("changed files collapse, scroll and preserve status and actions in chat and canvas", async ({ page }, info) => {
  for (const [mode, width, theme] of [["report", 760, "light"], ["report", 320, "dark"], ["local", 390, "light"], ["local", 840, "dark"]] as const) {
    await page.setViewportSize({ width, height: 980 });
    await load(page, `${mode}&changes&theme=${theme}`);
    const card = page.locator(".pw-changes");
    const toggle = card.getByRole("button", { name: /已修改 8 个文件/ });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toContainText(/\+2.*−1.*M5/);
    await expect(card.getByRole("list")).not.toBeVisible();
    await expect(button(page, "打开 最终结果.md")).toBeEnabled();
    await page.evaluate(() => document.fonts.ready);
    const capture = (state: string) => page.locator("#sample").screenshot({ path: info.outputPath(`${mode}-${width}-${state}.png`), animations: "disabled" });
    await capture("collapsed");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const list = card.getByRole("list");
    await expect(list.getByRole("listitem")).toHaveCount(8);
    await expect(list.locator('[data-status="added"]')).toHaveCount(2);
    await expect(list.locator('[data-status="deleted"]')).toContainText("旧版说明.md");
    await expect(list.locator('[data-status="deleted"] button')).toHaveCount(0);
    await expect(list.locator('[data-status="modified"]')).toHaveCount(5);
    await capture("expanded");
    expect(await list.evaluate(element => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop > 0 && element.clientHeight <= 240 && element.scrollWidth <= element.clientWidth + 1
        && element.getBoundingClientRect().right <= innerWidth;
    })).toBe(true);
    await toggle.press("Enter");
    await expect(list).not.toBeVisible();
    expect(await calls(page)).toEqual([]);
  }
});

test("artifact layouts", async ({ page }, info) => {
  for (const [width, mode, theme] of [[1000, "local", "light"], [840, "web", "dark"], [390, "report", "dark"], [320, "web", "light"]] as const) {
    await page.setViewportSize({ width, height: 1080 });
    await load(page, `${mode}&gallery&theme=${theme}`);
    await expect(page.locator(".artifact-card")).toHaveCount(4);
    await expect(page.getByRole("button", { name: /已修改 4 个文件/ })).toBeVisible();
    await expect(page.locator(".artifact-card button:disabled")).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    await page.locator("#sample").screenshot({ path: info.outputPath(`${mode}-${width}-${theme}.png`) });
    expect(await page.locator("#sample").evaluate(sample => {
      const [workflow, chat] = [...sample.children].map(child => child.getBoundingClientRect());
      return workflow.bottom <= chat.top && chat.bottom <= sample.getBoundingClientRect().bottom;
    })).toBe(true);
    const delivery = page.locator(".file-delivery");
    await expect(delivery.locator(".artifact-meta").last()).toHaveText("XLSX·240 KiB");
    await expect(delivery.locator(".artifact-name").last().locator("bdi").last()).toHaveText(".xlsx");
    expect(await page.locator(".artifact-card,.artifact-info,.artifact-grid,.file-delivery").evaluateAll(elements => elements.every(element => {
      const box = element.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1;
    }))).toBe(true);
    const rows = await delivery.locator(".artifact-card").evaluateAll(cards => cards.map(card => card.getBoundingClientRect().top));
    expect(rows[0] === rows[1]).toBe(width >= 840);
    expect(await calls(page)).toEqual([]);
  }
});

test("card surface uses the checked action; preview stays independent", async ({ page }) => {
  const delivery = page.locator(".file-delivery .artifact-card").first();
  await load(page, "local");
  await expect(button(page, "打开 draft.md")).toBeEnabled();
  await delivery.click();
  await expect.poll(() => calls(page)).toEqual([{ route: "/api/generated-files", method: "POST", request: { attachmentId: "att_document", action: "open" } }]);
  await delivery.getByRole("button", { name: "预览", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "文件预览" })).toContainText("abc");
  await page.keyboard.press("Escape");
  await expect(delivery.getByRole("button", { name: "预览", exact: true })).toBeFocused();
  await load(page, "web");
  const download = page.waitForEvent("download");
  await delivery.click();
  expect((await download).suggestedFilename()).toBe("draft.md");
  expect(await calls(page)).toEqual(["att_document"]);
});

test("image file taps still preview rather than opening or saving", async ({ page }) => {
  for (const mode of ["local", "web"]) {
    await load(page, mode + "&image");
    await page.locator(".file-delivery .artifact-card").click();
    await expect(page.getByRole("dialog", { name: "图片预览" })).toBeVisible();
    expect(await calls(page)).toEqual(["att_image"]);
    await page.keyboard.press("Escape");
  }
});

test("remote native and proxied connections only download, even with loopback or matching key alone", async ({ page }) => {
  for (const mode of ["other", "relay"]) {
    await load(page, mode);
    await button(page, "另存为 workflow-outputs.zip").click();
    await button(page, "另存为 draft.md").click();
    await expect.poll(() => calls(page)).toEqual([request("directory", "download"), "desktop_save_begin", "att_document", "desktop_save_begin"]);
    await expect(button(page, "打开 产物目录")).toHaveCount(0);
  }
});

test("web saves only verified downloads with a safe leaf name", async ({ page }) => {
  await load(page, "web");
  await page.getByRole("button", { name: /已修改 3 个文件/ }).click();
  const download = page.waitForEvent("download");
  await button(page, "另存为 sub/report.md").click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("report.md");
  expect(await readFile(await saved.path(), "utf8")).toBe("abc");
  expect(await calls(page)).toEqual([request(0, "download")]);
  await load(page, "bad-hash");
  page.once("download", () => { throw new Error("invalid digest saved"); });
  await button(page, "另存为 最终结果.md").click();
  await expect(page.getByRole("alert")).toContainText("附件下载失败");
});

test("denial never falls back to a download; identity is rechecked at click time", async ({ page }) => {
  await load(page, "denied");
  await button(page, "打开 产物目录").click();
  await expect(page.getByRole("alert")).toContainText("操作失败");
  await page.evaluate(() => { (window as unknown as { fixture: { nativeKey: string } }).fixture.nativeKey = "changed"; });
  await button(page, "打开 draft.md").click();
  await expect(page.getByText(/无法打开文件/)).toBeVisible();
  expect(await calls(page)).toEqual([request("directory")]);
});
