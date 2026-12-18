import { type Locator, type Page } from "@playwright/test";

export function adhdEntry(page: Page): Locator {
  return page.locator(".sidebar:visible :is(.prj-tabs, .inbox-actions)").getByRole("button", { name: "ADHD", exact: true });
}

export async function openAdhdBoard(page: Page) {
  await adhdEntry(page).click();
}
