import { expect, type Page } from '@playwright/test';

export async function openHistoryChat(page: Page, title: string) {
  const nav = page.locator(".prj-nav:visible");
  const more = nav.locator(".prj-more-toggle");
  if (await more.count() && await more.getAttribute("aria-expanded") !== "true") await more.click();
  await nav.getByRole("button", { name: "历史对话", exact: true }).click();
  const group = page.locator(".prj-history:visible details").filter({ has: page.getByText(title, { exact: true }) });
  if (!await group.evaluate(node => node.hasAttribute("open"))) await group.locator("summary").click();
  await group.getByRole("button", { name: title, exact: true }).click();
  await expect(page.getByRole("heading", { name: title, exact: true, level: 1 })).toBeVisible();
}

/** Bot configuration lives beside conversation settings in the details page. */
export async function openBotSettings(page: Page) {
  const manage = page.getByRole('button', { name: '关闭对话设置', exact: true });
  if (await manage.isVisible()) await manage.click();
  const settings = page.getByRole('button', { name: 'Bot 设置', exact: true });
  if (!await settings.isVisible()) await page.getByRole('button', { name: '查看对话详情', exact: true }).click();
  await settings.click();
}

export async function closeBotSettings(page: Page) {
  await page.getByRole('button', { name: '关闭 Bot 设置', exact: true }).click();
  await page.getByRole('button', { name: /^(返回聊天|关闭对话详情)$/ }).click();
}
