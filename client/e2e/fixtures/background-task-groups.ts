import { expect, type Locator, type Page } from "@playwright/test";

export function taskMember(group: Locator, name: string) {
  const label = group.page().locator(".background-task-row").getByText(name, { exact: true });
  const member = group.locator("[data-background-message-id]").filter({ has: label });
  return {
    row: member.locator(".background-task-row"),
    trigger: member.getByRole("button", { name: "查看运行过程", exact: true }),
    progress: member.getByRole("region", { name: "最近进展", exact: true }),
    reader: member.getByRole("region", { name: "运行过程", exact: true }),
  };
}

export async function openCompletedTurn(page: Page) {
  const turn = page.locator(".message-scroll .native-run:not(.is-scoped)");
  const trigger = turn.locator(".native-run-heading").getByRole("button", { name: "查看运行过程", exact: true });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".background-task-group")).toHaveCount(0);
  await trigger.click();
  const group = turn.locator(".run-disclosure .background-task-group");
  await expect(group.locator(".background-group-heading")).toContainText("3 个后台任务 · 3 完成");
  await expect(group.locator(".background-group-heading")).toHaveAttribute("aria-expanded", "false");
  await expect(group.locator(".background-task-row")).toHaveCount(0);
}
