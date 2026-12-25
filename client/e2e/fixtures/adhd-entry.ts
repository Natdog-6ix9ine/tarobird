import { type Locator, type Page } from "@playwright/test";

export function adhdEntry(page: Page): Locator {
  return page.locator(".sidebar:visible").getByRole("button", { name: "ADHD", exact: true });
}

/** The project sidebar keeps ADHD under 更多 (closed by default); legacy sidebars show it directly. */
export async function revealAdhdEntry(page: Page) {
  const more = page.locator(".sidebar:visible .prj-more-toggle");
  if (await more.count() && await more.first().getAttribute("aria-expanded") !== "true") await more.first().click();
}

export async function openAdhdBoard(page: Page) {
  await revealAdhdEntry(page);
  await adhdEntry(page).click();
}
