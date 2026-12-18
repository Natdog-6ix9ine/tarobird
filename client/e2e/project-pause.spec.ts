import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema } from "../../src/client-protocol/projects.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });

async function exercise(page: Page, immediate: boolean) {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-pause-"));
  const folder = path.join(root, "sample");
  await mkdir(folder);
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    const manager = hub["botManager"]!;
    manager["launch"] = () => undefined;
    manager.engineAvailable = () => true;
    const guard = async () => {};
    const project = await hub.projects.create("owner", { name: "示例", requestId: "example", folders: [folder], engine: "codex" }, manager, guard);
    const team = await hub.projects.worker("owner", project, { action: "create", requestId: "worker", name: "执行员", approval: false }, manager, guard);
    const botId = team.workers!.find(item => item.name === "执行员")!.id;
    const nodes = ["plan", "deliver"].map((id, index) => ({ id, title: id, botId, x: index * 300, y: 0 }));
    const handoff = hub.botMessages.handoff.bind(hub.botMessages);
    type Receipt = Awaited<ReturnType<typeof handoff>>;
    const sent: Receipt[] = [], stopped: unknown[] = [];
    const reply = async (receipt: Receipt, interrupted = false) => {
      await hub.store.publishBotMessage(botId, { conversationId: receipt.conversationId, replyTo: receipt.messageId,
        status: interrupted ? "error" : "complete", blocks: [{ type: "text", text: interrupted ? "interrupted" : "done" }] });
      await hub.store.acknowledgeDelivery(botId, receipt.messageId);
    };
    hub.botMessages.handoff = async (...args) => {
      const receipt = await handoff(...args);
      sent.push(receipt);
      await hub.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?", [receipt.messageId, botId]);
      if (sent.length > 1) await reply(receipt);
      return receipt;
    };
    const callBot = hub["callBot"].bind(hub);
    hub["callBot"] = async (id, method, params, timeout) => {
      if (method !== "stop") return callBot(id, method, params, timeout);
      stopped.push({ id, params });
      return { stopped: true };
    };
    const host = messageHostId(hub.auth.publicKey);
    const flow = projectFlowSchema.parse(await hub.agentWorkflows.projectRuns("owner", team, guard, host, projectFlowCommandSchema.parse({
      action: "start", requestId: "pause_test", name: "暂停验收", text: "sample", steps: nodes.map(node => ({ instruction: node.title })),
      graph: { nodes, edges: [{ id: "next", fromNodeId: "plan", toNodeId: "deliver" }] },
    })));
    const current = async () => projectFlowsSchema.parse(await hub.agentWorkflows.projectRuns("owner", team, guard, host)).items[0]!;
    await hub.agentWorkflows.tick();
    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Local");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approveLocalDesktop(await page.getByLabel("配对码", { exact: true }).innerText());
    await page.getByRole("button", { name: "查看 示例 的工作流" }).click({ timeout: 18000 });
    const panel = page.locator(".prj-dialog");
    await panel.locator(".prj-runs button").filter({ hasText: "暂停验收" }).first().click();
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    const status = panel.locator(".pw-command");
    const first = `handoff_${flow.id}_0_0`;
    const card = panel.locator('[data-pw-node="plan"]');
    await expect(card).toContainText("运行中", { timeout: 12000 });
    expect(sent.map(item => item.requestId)).toEqual([first]);
    await button("暂停").click();
    await expect(status).toContainText("暂停中");
    await expect(button("继续执行")).toBeHidden();
    await expect(card).toContainText("本节点完成后暂停");
    await expect(button("暂停")).toBeHidden();
    if (immediate) {
      await expect(button("立即暂停")).toBeEnabled();
      await button("立即暂停").click();
      await expect(status).toContainText("等待中断确认");
      await expect(card).toContainText("等待中断确认");
      await expect(button("立即暂停")).toBeHidden();
      await expect(button("继续执行")).toBeHidden();
    }
    expect(stopped).toEqual(immediate ? [{ id: botId, params: { conversationId: sent[0]!.conversationId, userId: "owner", messageId: sent[0]!.messageId } }] : []);
    await reply(sent[0]!, immediate);
    await expect(button("继续执行")).toBeEnabled({ timeout: 15000 });
    await expect(status).toContainText("已暂停");
    const paused = await current();
    expect(paused).toMatchObject({ state: "paused", issue: "manual_pause", progress: [
      immediate ? { state: "paused", issue: "interrupted" } : { state: "completed" }, { state: "waiting" },
    ] });
    await hub.agentWorkflows.tick();
    expect(await current()).toEqual(paused);
    expect(sent).toHaveLength(1);
    let release!: () => void;
    const refresh = new Promise<void>(resolve => { release = resolve; });
    await page.route(`**/api/projects/${team.id}/workflows`, async route => {
      if (route.request().method() === "GET") await refresh;
      await route.continue();
    });
    try {
      const response = page.waitForResponse(item => item.url().endsWith("/workflows") && item.request().method() === "POST");
      await button("继续执行").click();
      const resumed = await response;
      expect(resumed.status()).toBe(200);
      expect(resumed.request().postDataJSON()).toEqual({ action: "resume", runId: flow.id, revision: paused.revision });
      await expect(status).toContainText("运行中", { timeout: 3000 });
      await expect(button("暂停")).toBeEnabled();
      await expect(button("继续执行")).toBeHidden();
    } finally { release(); }
    await expect(status).toContainText("已完成 · 2/2", { timeout: 22000 });
    expect((await current()).state).toBe("completed");
    expect(sent.map(item => item.requestId)).toEqual([first, ...(immediate ? [`handoff_${flow.id}_0_1`] : []), `handoff_${flow.id}_1_0`]);
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("canvas pauses after the current node and resumes only its successor", async ({ page }) => exercise(page, false));
test("canvas interrupts on immediate pause and retries the interrupted node once on resume", async ({ page }) => exercise(page, true));
