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
  await expect(page.locator("body")).toHaveAttribute("data-checkout-id", "62b62ca8-96c7-4ecc-910c-66a4a366f840");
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

test("a late pending report reads a receipt already confirmed by Cloud", async ({ page }) => {
  await page.goto(fixture("?platform=ios&scenario=pending-reconciled"));
  await page.getByRole("button", { name: "View subscription plans" }).click();
  await page.getByRole("button", { name: "Subscribe with App Store" }).click();
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Manage subscription" })).toBeVisible();
  await expect(page.getByText(/pending in the App Store/)).toHaveCount(0);
});

for (const scenario of ["overlap", "reserved", "offline", "cancel"]) {
  test(`Android checkout handles ${scenario} before another store charge`, async ({page}) => {
    await page.goto(fixture("?platform=android&scenario=" + scenario));
    await page.getByRole("button", {name: "View subscription plans"}).click();
    await page.getByRole("button", {name: "Subscribe with Google Play"}).click();
    if (scenario === "cancel") {
      await expect(page.locator("body")).toHaveAttribute("data-last-account-operation", "cancelCheckout");
    } else {
      await expect(page.locator("body")).toHaveAttribute("data-last-account-operation", "checkout");
      await expect(page.locator("body")).not.toHaveAttribute("data-store-operation", "purchase");
      if (scenario === "overlap") {
        await expect(page.getByText("You have active subscriptions in both stores.", {exact: false})).toBeVisible();
        await expect(page.getByRole("button", {name: "Manage subscription"})).toBeVisible();
        await expect(page.getByText("Manage your subscription in App Store.", {exact: false})).toBeVisible();
      } else if (scenario === "offline") await expect(page.getByRole("alert")).toBeVisible();
      else await expect(page.getByText("A purchase is already in progress", {exact: false})).toBeVisible();
      await page.getByRole("button", {name: "Restore purchases"}).click();
      await expect(page.locator("body")).toHaveAttribute("data-store-operation", "restore");
    }
  });
}

for (const [platform, store] of [["ios", "App Store"], ["android", "Google Play"]]) {
  test(`${store} reports pending payment and leaves membership unchanged`, async ({page}) => {
    const now = Date.now();
    await page.clock.install({time: now});
    await page.goto(fixture("?platform=" + platform + "&scenario=pending"));
    await page.getByRole("button", {name: "View subscription plans"}).click();
    await page.getByRole("button", {name: "Subscribe with " + store}).click();
    await expect(page.locator("body")).toHaveAttribute("data-last-account-operation", "pendingCheckout");
    await expect(page.getByText("Inactive", {exact: true})).toBeVisible();
    await expect(page.getByText(/pending in (the App Store|Google Play)/)).toBeVisible();
    await expect(page.getByRole("button", {name: "View subscription plans"})).toHaveCount(0);
    await expect(page.getByRole("button", {name: "Restore purchases"})).toBeEnabled();
    await page.clock.setSystemTime(now + 73 * 3_600_000);
    await page.getByRole("button", {name: "Refresh membership"}).click();
    await expect(page.getByText("Your previous purchase needs review.", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", {name: "View subscription plans"})).toHaveCount(0);
    await expect(page.getByRole("button", {name: "Restore purchases"})).toBeEnabled();
  });
}
