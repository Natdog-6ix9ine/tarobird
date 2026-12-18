import { expect, test } from "@playwright/test";
import type { ProjectFlow, ProjectFlowCommand } from "../../src/client-protocol/projects.js";
import { createServer } from "./fixtures/vite.js";

for (const next of [
  { issue: "review_limit", step: 1, label: "允许再回流一轮" },
  { issue: "manual_pause", step: 0, label: "继续执行" },
]) test(`a stale canvas refreshes to the new pause without retrying resume (${next.issue})`, async ({ page, context }) => {
  const server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  try {
    await server.listen();
    const path = "/workflow-resume.html";
    const url = new URL(path, server.resolvedUrls!.local[0]).href;
    const body = await server.transformIndexHtml(path,
      '<!doctype html><html><body><main id="root"></main><script type="module" src="/e2e/fixtures/workflow-resume.tsx"></script></body></html>');
    await context.route(url, route => route.fulfill({ contentType: "text/html", body }));
    const flow: ProjectFlow = { id: "run", revision: 41, name: "Review", createdAt: 1, state: "paused", issue: "manual_pause", step: 0, total: 2 };
    const commands: ProjectFlowCommand[] = [];
    await context.route("**/api/projects/project/workflows", route => {
      if (route.request().method() === "GET") return route.fulfill({ json: { items: [flow] } });
      const command = route.request().postDataJSON() as ProjectFlowCommand;
      commands.push(command);
      if (command.action === "resume" && command.revision !== undefined && command.revision !== flow.revision) {
        return route.fulfill({ status: 409, json: { code: "project_revision_stale" } });
      }
      if (command.action === "pause") Object.assign(flow, { state: "paused", issue: next.issue, step: next.step, revision: 43 });
      else Object.assign(flow, { state: "ready", issue: undefined, revision: flow.revision! + 1 });
      return route.fulfill({ json: flow });
    });
    const other = await context.newPage();
    await Promise.all([page, other].map(async view => {
      await view.goto(url);
      await view.locator(".prj-runs button").click();
      await expect(view.locator(".pw-command")).toContainText("已暂停 · 0/2");
    }));
    await other.getByRole("button", { name: "继续执行" }).click();
    await other.getByRole("button", { name: "暂停", exact: true }).click();
    await expect(other.locator(".pw-command")).toContainText(`已暂停 · ${next.step}/2`);
    const refreshed = page.waitForResponse(response => response.url().endsWith("/workflows") && response.request().method() === "GET");
    await page.getByRole("button", { name: "继续执行" }).click();
    await expect.poll(() => commands.length).toBe(3);
    const resume = { action: "resume", runId: flow.id, revision: 41 };
    expect(commands).toEqual([resume, { action: "pause", runId: flow.id }, resume]);
    await expect(page.getByRole("alert").filter({ hasText: "运行状态已变化，本次未继续执行" })).toBeVisible();
    await refreshed;
    await expect(page.locator(".pw-command")).toContainText(`已暂停 · ${next.step}/2`);
    expect(commands).toHaveLength(3);
    await page.getByRole("button", { name: next.label }).click();
    await expect(page.locator(".pw-command")).toContainText("运行中");
    expect(commands.slice(3)).toEqual([{ ...resume, revision: 43 }]);
  } finally { await server.close(); }
});
