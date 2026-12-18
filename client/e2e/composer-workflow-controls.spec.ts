import { expect, test as base, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { HubError } from "../../src/hub/errors.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { projectFlowSchema, projectFlowsSchema, type ProjectFlow, type ProjectFlowCommand } from "../../src/client-protocol/projects.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { createServer } from "./fixtures/vite.js";

let vite: Awaited<ReturnType<typeof createServer>>;
base.use({ serviceWorkers: "block" });
base.beforeAll(async () => {
  vite = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await vite.listen();
});
base.afterAll(async () => { await vite?.close(); });

async function projectChat(page: Page, hub: HubServer, folder: string) {
  const manager = hub["botManager"]!;
  manager.engineAvailable = () => true;
  manager["launch"] = () => undefined;
  const guard = async () => {};
  const create = (name: string) => hub.projects.create("owner", { name, requestId: `new_${name}`, folders: [folder], engine: "codex" }, manager, guard);
  await create("Other");
  const project = await hub.projects.worker("owner", await create("Sample"), { action: "create", requestId: "worker", name: "Runner", approval: false }, manager, guard);
  const botId = project.workers!.find(worker => worker.name === "Runner" && worker.id !== project.approvalBotId)!.id;
  expect(botId).not.toBe(project.approvalBotId);
  const execute = hub.agentWorkflows.projectRuns.bind(hub.agentWorkflows);
  const command = (payload?: ProjectFlowCommand) => execute("owner", project, guard, messageHostId(hub.auth.publicKey), payload);
  const start = async (requestId: string) => projectFlowSchema.parse(await command({ action: "start", requestId, name: "校对", text: "校对示例",
    steps: [{ instruction: "Read" }, { instruction: "Check" }], graph: { layoutPreset: "free",
      nodes: ["read", "check"].map((id, index) => ({ id, title: id, x: 300 * index, y: 0, botId })),
      edges: [{ id: "next", fromNodeId: "read", toNodeId: "check", relation: "handoff", curveStyle: "auto", maxRounds: 1 }] } }));
  const tick = hub.agentWorkflows.tick.bind(hub.agentWorkflows);
  hub.agentWorkflows.tick = async () => {};
  const sent: ProjectFlowCommand[] = [];
  hub.agentWorkflows.projectRuns = (...args) => {
    if (args[4]) sent.push(args[4]);
    return execute(...args);
  };
  const select = (name: string) => page.locator(".prj-item .prj-title:visible").filter({ hasText: name }).first().click({ timeout: 18000 });
  const open = async () => {
    await page.goto(vite.resolvedUrls!.local[0]!);
    await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Fixture");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await select("Sample");
  };
  const flows = async () => projectFlowsSchema.parse(await command()).items;
  return { open, start, select, flows, command, sent, tick, hub, project };
}

const test = base.extend<{ chat: Awaited<ReturnType<typeof projectChat>> }>({
  chat: async ({ page }, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "workflow-composer-"));
    const folder = path.join(root, "sample");
    await mkdir(folder);
    const hub = await HubServer.start({ stateDir: path.join(root, "hub"), origins: [new URL(vite.resolvedUrls!.local[0]!).origin],
      managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
    try { await use(await projectChat(page, hub, folder)); }
    finally { await hub.close(); await rm(root, { recursive: true, force: true }); }
  },
});

const control = (page: Page) => page.locator(".composer-toolbar:visible .composer-workflow-control");
const input = (page: Page) => page.getByRole("textbox", { name: "消息", exact: true });
const send = (page: Page) => page.getByRole("button", { name: "发送消息", exact: true });

test("pause drains an active node, then resumes that same run without touching the draft", async ({ page, chat }) => {
  const { id } = await chat.start("drain");
  const messages = chat.hub.botMessages;
  messages.handoff = async () => ({}) as never;
  messages.waitHandoff = async () => ({ status: "completed", text: "Read" });
  await chat.tick();
  expect((await chat.flows())[0].state).toBe("queued");
  await chat.open();
  const button = control(page);
  await expect(button).toHaveAccessibleName(/暂停工作流/);
  const slot = await button.boundingBox();
  await button.dblclick();
  await expect(button).toHaveAccessibleName(/正在暂停/);
  await expect(button).toBeDisabled();
  expect((await chat.flows())[0].issue).toBe("pausing");
  await chat.tick();
  await expect(button).toHaveAccessibleName(/继续工作流/, { timeout: 8000 });
  expect(await button.boundingBox()).toEqual(slot);
  expect((await chat.flows())[0]).toMatchObject({ state: "paused", issue: "manual_pause" });
  await input(page).fill("保留这条草稿");
  await expect(send(page)).toBeEnabled();
  await button.click();
  await expect(button).toHaveAccessibleName(/暂停工作流/);
  await expect(input(page)).toHaveValue("保留这条草稿");
  expect((await chat.flows())[0].state).toBe("ready");
  expect(chat.sent).toEqual([{ action: "pause", runId: id }, { action: "resume", runId: id, revision: expect.any(Number) }]);
});

test("parallel runs require explicit selection, including duplicate names; a stale single run never resumes a stopped run", async ({ page, chat }) => {
  const first = await chat.start("one");
  const second = await chat.start("two");
  await chat.command({ action: "pause", runId: second.id });
  await chat.open();
  const button = control(page);
  await button.click();
  const menu = page.locator(".composer-workflow-menu");
  await expect(menu.getByRole("button")).toHaveCount(2);
  expect(chat.sent).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
  await button.click();
  await menu.getByRole("button", { name: /暂停.*校对/ }).click();
  await expect.poll(() => chat.sent).toEqual([{ action: "pause", runId: first.id }]);
  await expect(button).toBeEnabled();
  await button.click();
  await expect(menu.getByRole("button", { name: /继续.*校对/ })).toHaveCount(2);
  await page.keyboard.press("Escape");
  await chat.command({ action: "stop", runId: first.id });
  await chat.select("Other");
  await expect(button).toHaveCount(0);
  await chat.select("Sample");
  await expect(button).toHaveAccessibleName(/继续工作流/);
  await chat.command({ action: "stop", runId: second.id });
  await button.click();
  await expect(button).toHaveCount(0);
  expect(chat.sent).toHaveLength(1);
});

test("an open menu pins same-name runs across reorder and removal, even when short IDs collide", async ({ page, chat }) => {
  const first = await chat.start("pinned");
  const duplicate = { ...first, id: `other_${first.id.slice(-8)}` };
  const extra = { ...first, id: "extra" };
  let items = [first, duplicate];
  const workflows = chat.hub.agentWorkflows;
  const original = workflows.projectRuns;
  workflows.projectRuns = async (...args) => args[1].id === chat.project.id && !args[4] ? { items, templates: [] } : original(...args);
  await chat.open();
  const button = control(page);
  await button.click();
  const options = page.locator(".composer-workflow-menu button");
  await expect(options.first()).toContainText(first.id);
  await expect(options.nth(1)).toContainText(duplicate.id);
  await options.first().focus();
  items = [extra, duplicate, first];
  await expect(button).toHaveAccessibleName(/工作流 · 3/);
  await expect(options).toHaveCount(2);
  await expect(options.first()).toBeFocused();
  await expect(options.first()).toContainText(first.id);
  items = [first];
  await expect(options.nth(1)).toBeDisabled();
  await expect(options.nth(1)).toContainText(duplicate.id);
  await expect(options.first()).toBeFocused();
  expect(chat.sent).toEqual([]);
  await page.keyboard.press("Enter");
  await expect.poll(() => chat.sent).toEqual([{ action: "pause", runId: first.id }]);
});

test("resume rechecks manual pause before POST, including an approval arriving after display", async ({ page, chat }) => {
  const first = await chat.start("approval_race");
  const paused = projectFlowSchema.parse(await chat.command({ action: "pause", runId: first.id }));
  let issue = "manual_pause";
  const workflows = chat.hub.agentWorkflows;
  const original = workflows.projectRuns;
  workflows.projectRuns = async (...args) => args[1].id === chat.project.id && !args[4]
    ? { items: [{ ...paused, issue }], templates: [] } : original(...args);
  await chat.open();
  await expect(control(page)).toHaveAccessibleName(/继续工作流/);
  issue = "approval_required";
  await control(page).click();
  await expect(control(page)).toHaveCount(0);
  await expect(send(page)).toBeVisible();
  expect(chat.sent).toEqual([]);
});

test("a failed command leaves text and attachments editable and retries only on demand", async ({ page, chat }) => {
  const { id } = await chat.start("retry");
  const workflows = chat.hub.agentWorkflows;
  const original = workflows.projectRuns;
  workflows.projectRuns = async (...args) => {
    if (args[4]?.action === "pause") throw new HubError("project_revision_stale", 409);
    return original(...args);
  };
  await chat.open();
  await input(page).fill("先不发送");
  await page.locator('input[type="file"][multiple]').setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("Sample") });
  const attachment = page.locator(".attachment-draft").filter({ hasText: "note.txt" });
  await expect(attachment).toBeVisible();
  await control(page).click();
  await expect(page.locator(".composer-workflow-error")).toContainText("操作未确认");
  await expect(control(page)).toHaveAccessibleName(/暂停工作流/);
  await expect(input(page)).toHaveValue("先不发送");
  await expect(send(page)).toBeEnabled();
  workflows.projectRuns = original;
  await input(page).fill("");
  await expect(send(page)).toBeEnabled();
  await control(page).click();
  await expect(control(page)).toHaveAccessibleName(/继续工作流/);
  await expect(attachment).toBeVisible();
  await expect(page.locator(".composer-workflow-error")).toHaveCount(0);
  expect(chat.sent).toEqual([{ action: "pause", runId: id }]);
});

test("blocked or historical runs cannot be resumed, and switching projects cancels a pending check", async ({ page, chat }) => {
  const first = await chat.start("active");
  const workflows = chat.hub.agentWorkflows;
  const original = workflows.projectRuns;
  const runs: ProjectFlow[] = [
    { ...first, id: "history", supersededBy: first.id },
    { ...first, id: "changed", state: "paused", issue: "manual_pause", changedNodes: ["check"] },
    { ...first, id: "gate", state: "paused", issue: "manual_pause", progress: [{ state: "approval", round: 0 }] },
    { ...first, id: "denied", state: "paused", issue: "manual_pause", progress: [{ state: "failed", round: 0, issue: "approval_rejected" }] },
    ...["approval_required", "approval_rejected", "rejected", "stop_unconfirmed", "step_timeout", undefined].map((issue, index) =>
      ({ ...first, id: `blocked_${index}`, state: "paused" as const, issue })),
  ];
  const gate = Promise.withResolvers<void>();
  let hold = false;
  workflows.projectRuns = async (...args) => {
    if (args[1].id === chat.project.id && !args[4]) {
      if (hold) await gate.promise;
      return { items: [...runs, first], templates: [] };
    }
    return original(...args);
  };
  try {
    await chat.open();
    await control(page).click();
    const menu = page.locator(".composer-workflow-menu");
    await expect(menu.getByRole("button")).toHaveCount(runs.length);
    await expect(menu.locator("button:disabled")).toHaveCount(runs.length - 1);
    await expect(menu.getByRole("button", { name: /继续/ })).toHaveCount(0);
    hold = true;
    await menu.getByRole("button", { name: /暂停.*校对/ }).click();
    await expect(control(page)).toBeDisabled();
    await chat.select("Other");
    await expect(control(page)).toHaveCount(0);
  } finally { gate.resolve(); }
  await expect(send(page)).toBeVisible();
  await expect(page.locator(".prj-status:visible")).toContainText("工作流 0");
  expect(chat.sent).toEqual([]);
});

test("phone keeps a single action slot and preserves send and ordinary reply Stop", async ({ page, chat }) => {
  const { id } = await chat.start("phone");
  await chat.open();
  await expect(control(page)).toBeVisible();
  await page.setViewportSize({ width: 320, height: 680 });
  const button = control(page);
  await expect(button).toBeInViewport();
  await input(page).fill("补充内容");
  await expect(send(page)).toBeEnabled();
  const slot = await send(page).boundingBox();
  await input(page).fill("");
  await expect(button).toBeVisible();
  expect(await button.boundingBox()).toEqual(slot);
  await button.click();
  await expect(button).toHaveAccessibleName(/继续工作流/);
  expect(await button.boundingBox()).toEqual(slot);
  const { botId, conversationId } = chat.project;
  await chat.hub.store.publishBotMessage(botId, { conversationId, status: "streaming", blocks: [{ type: "text", text: "处理中" }] });
  await expect(page.getByRole("button", { name: "停止当前轮次", exact: true })).toBeVisible();
  await input(page).fill("排队但不自动发送");
  await expect(send(page)).toBeEnabled();
  expect(chat.sent).toEqual([{ action: "pause", runId: id }]);
});
