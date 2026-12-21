import { expect, test, type Page } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

let server: Awaited<ReturnType<typeof createServer>>;
test.beforeAll(async () => { server = await createServer({ server: { port: 0, host: "127.0.0.1" } }); await server.listen(); });
test.afterAll(async () => { await server.close(); });
const load = (page: Page, options = "single") => page.goto(server.resolvedUrls!.local[0] + `e2e/fixtures/workflow-artifact-actions.html?mode=report&changes&deliverable=${options}`);
const expand = (page: Page) => page.getByRole("button", { name: "展开全文", exact: true });

test("single sink expands its entire final Markdown and leaves the changed-files card usable", async ({ page }) => {
  await load(page);
  const prose = page.locator(".workflow-report");
  await expect(expand(page)).toHaveAttribute("aria-expanded", "false");
  const preview = await prose.innerText();
  expect(preview.length).toBeGreaterThan(1500);
  expect(preview.length).toBeLessThan(2000);
  await expect(prose).toContainText("开篇 1");
  await expect(prose).not.toContainText("最终建议 1");
  await expect(prose).not.toContainText("（完整内容见工作流产物）");
  const changes = page.locator(".pw-changes");
  await changes.getByRole("button", { name: /已修改 8 个文件/ }).click();
  await expect(changes.getByRole("listitem")).toHaveCount(8);
  await expand(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "收起全文", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(prose).toContainText("最终建议 1");
  await expect(prose.locator("table td").first()).toHaveText("试用");
  await expect(prose.locator("pre code")).toContainText("const complete = true;");
  await expect(changes.getByRole("listitem")).toHaveCount(8);
  await page.getByRole("button", { name: "收起全文", exact: true }).click();
  await expect(prose).not.toContainText("最终建议 1");
  await expect(changes.getByRole("listitem")).toHaveCount(8);
});

test("parallel sinks each show their heading and full first paragraph before expansion", async ({ page }) => {
  await load(page, "parallel");
  const prose = page.locator(".workflow-report");
  for (let index = 1; index <= 3; index++) {
    await expect(prose.getByRole("heading", { name: `交付 ${index}`, exact: true })).toBeVisible();
    await expect(prose).toContainText(`开篇 ${index} ` + "离线使用并收集反馈。".repeat(36));
    await expect(prose).not.toContainText(`最终建议 ${index}`);
  }
  expect((await prose.innerText()).length).toBeLessThan(3700);
  await expand(page).click();
  for (let index = 1; index <= 3; index++) await expect(prose).toContainText(`最终建议 ${index}`);
  await expect(prose.locator("table")).toHaveCount(3);
  await expect(prose.locator("pre code")).toHaveCount(3);
});

test("short reports remain fully readable without a disclosure control", async ({ page }) => {
  await load(page, "single&short");
  await expect(page.locator("#sample")).toContainText("最终建议 1");
  await expect(expand(page)).toHaveCount(0);
  await expect(page.locator(".pw-changes")).toBeVisible();
});

for (const unavailable of ["stale", "no-flow", "no-dir"]) test(`full chat text is still expandable with ${unavailable} artifacts`, async ({ page }) => {
  await load(page, `single&${unavailable}`);
  await expand(page).click();
  await expect(page.locator(".workflow-report")).toContainText("最终建议 1");
  if (unavailable !== "no-dir") await expect(page.locator(".pw-artifacts")).toHaveCount(0);
});

test("expanded and collapsed previews fit a narrow chat in both themes", async ({ page }, info) => {
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await load(page, `parallel&theme=${theme}`);
    await expand(page).waitFor();
    const fit = () => page.locator(".workflow-report").evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth);
    expect(await fit()).toBe(true);
    await page.locator("#sample").screenshot({ path: info.outputPath(`report-${theme}-collapsed.png`), animations: "disabled" });
    await expand(page).click();
    await expect(page.locator(".workflow-report")).toContainText("最终建议 3");
    expect(await fit()).toBe(true);
  }
});
