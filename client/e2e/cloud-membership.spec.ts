import { expect, test } from "@playwright/test";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: true } });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

const fixture = (query = "") => new URL(`/e2e/fixtures/cloud-membership.html${query}`, server.resolvedUrls!.local[0]).href;

test("desktop reads the mobile membership without any store actions", async ({ page }) => {
  await page.goto(fixture());
  await expect(page.getByText("App Store", { exact: true })).toBeVisible();
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /subscribe|restore|manage subscription/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh membership" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-last-account-operation", "me");
});

test("mobile purchase and restore wait for the Cloud membership", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto(fixture("?platform=ios"));
  await page.getByRole("button", { name: "View subscription plans" }).click();
  await expect(page.getByText("$8.00 / 1 month")).toBeVisible();
  await page.getByRole("button", { name: "Subscribe with App Store" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-store-operation", "purchase");
  await expect(page.getByText("Inactive", { exact: true })).toBeVisible();
  await expect(page.getByText("The store received your request.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "View subscription plans" })).toHaveCount(0);
  await page.getByRole("button", { name: "Restore purchases" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-store-operation", "restore");
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Manage subscription" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
