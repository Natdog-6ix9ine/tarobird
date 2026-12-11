import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createConversationEngines } from "../../src/gateway/conversation-engines.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { codexSendChoiceFixture } from "./fixtures/codex-send-choice.js";

test.use({ serviceWorkers: "block" });

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
}

async function createFakeCli(dir: string, name: string): Promise<string> {
  if (process.platform === "win32") {
    const file = path.join(dir, `${name}.cmd`);
    await writeFile(file, "@echo off\r\necho ok\r\n");
    return file;
  }
  const file = path.join(dir, name);
  await writeFile(file, "#!/bin/sh\necho ok\n");
  await chmod(file, 0o755);
  return file;
}

test("selecting a new engine/model on an existing Bot defaults to bypass and allows permission selection at creation and in chat", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "e2e-conv-engine-perm-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve(process.env.TAROBOT_E2E_CLIENT_DIR ?? "dist") });
  const stateDir = path.join(root, "bot"), binDir = path.join(root, "bin");
  await mkdir(stateDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  const claudeBin = await createFakeCli(binDir, "claude");
  const secret = randomBytes(32).toString("base64url");
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", approvalMode: "bypass", locale: "zh" }));
  await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('alpha','代码助手','codex',?)", [hashSecret(secret)]);
  const engines = createConversationEngines(stateDir, { ...process.env, CLAUDE_EXECUTABLE: claudeBin });
  const worker = await attachGateway({
    stateDir,
    botId: "alpha",
    engine: "codex",
    secret,
    url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
    runtime: createCoreServiceRuntime(),
    bridge: { handleAuthorizedMessage: async () => ({ text: "ok" }) },
    conversationEngines: {
      choices: async () => ({ engines: [{ id: "codex", models: [] }, { id: "claude", models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }] }] }),
      ensureConfig: (engine) => engines.ensureConfig(engine),
      get: (engine) => engines.get(engine),
      close: () => engines.close(),
    },
  });

  try {
    await pair(page, hub);
    await clickAppAction(page, "新建对话", page.getByRole("button", { name: "新建对话", exact: true }));
    const dialog = page.getByRole("dialog", { name: "新建对话", exact: true });
    await dialog.getByRole("checkbox").check();

    const engineSelect = dialog.getByRole("combobox", { name: "选择引擎", exact: true });
    await engineSelect.selectOption("claude");
    await dialog.getByRole("combobox", { name: "会话模型", exact: true }).selectOption("claude-opus-5-5");

    // Permission combobox defaults to bypass instead of requiring approval ("normal").
    const permSelect = dialog.getByRole("combobox", { name: "权限与批准", exact: true });
    await expect(permSelect).toHaveValue("bypass");
    await permSelect.selectOption("claude-auto");

    await dialog.getByPlaceholder("为这段对话起个名字").fill("Claude 独立权限对话");
    await dialog.getByRole("button", { name: "创建对话", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Claude 独立权限对话", exact: true })).toBeVisible();

    const claudeConfigPath = path.join(stateDir, "conversation-engines", "claude", "config.json");
    expect(JSON.parse(await readFile(claudeConfigPath, "utf8"))).toMatchObject({
      engine: "claude",
      approvalMode: "normal",
      claudePermissionMode: "auto",
    });

    // Inside the conversation composer bar, the inline permission button opens Claude's permission settings directly.
    await page.getByRole("button", { name: "调整权限", exact: true }).click();
    const permDialog = page.getByRole("dialog", { name: "权限与批准", exact: true });
    const inChatPerm = permDialog.getByRole("combobox", { name: "权限与批准", exact: true });
    await expect(inChatPerm).toHaveValue("claude-auto");
    await inChatPerm.selectOption("bypass");
    await permDialog.getByRole("button", { name: "保存到此 Bot", exact: true }).click();
    await expect(permDialog.getByRole("status")).toContainText("完全访问");
    expect(JSON.parse(await readFile(claudeConfigPath, "utf8"))).toMatchObject({
      engine: "claude",
      approvalMode: "bypass",
    });
  } finally {
    await engines.close();
    await worker.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("queued messages while the LLM is answering can be converted directly into in-flight steers from both the composer bar and queue panel", async ({ page }) => {
  const f = await codexSendChoiceFixture();
  try {
    await pair(page, f.hub);
    await selectConversation(page, f.chats[0]!.title);
    const input = page.getByRole("textbox", { name: "消息", exact: true });
    const send = page.getByRole("button", { name: "发送消息", exact: true });

    await input.fill("第一轮长回答任务");
    await send.click();
    await expect.poll(() => f.turns).toEqual(["第一轮长回答任务"]);

    // Send two queued prompts while turn 1 is answering.
    await input.fill("排队消息一：立刻转为插入");
    await send.click();
    await input.fill("排队消息二：在队列面板里转为插入");
    await send.click();
    await expect(page.getByRole("button", { name: "管理待执行消息，共 2 条", exact: true })).toBeVisible();

    // 1. Convert the next queued prompt directly from the composer queue bar.
    await page.getByRole("button", { name: "将下一条待执行消息转为插入", exact: true }).click();
    await expect.poll(() => f.inputs).toEqual(["排队消息一：立刻转为插入"]);
    await expect(page.getByRole("button", { name: "管理待执行消息，共 1 条", exact: true })).toBeVisible();

    // 2. Open the queue panel and convert the remaining queued prompt into an insert.
    await page.getByRole("button", { name: "管理待执行消息，共 1 条", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "待执行消息", exact: true });
    await panel.getByRole("button", { name: "将第 1 条消息转为插入", exact: true }).click();
    await expect.poll(() => f.inputs).toEqual(["排队消息一：立刻转为插入", "排队消息二：在队列面板里转为插入"]);
    await expect(panel.getByText("没有待执行的消息", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "关闭待执行消息", exact: true }).click();

    // Finish turn 1: neither steered message is dispatched a second time as turn 2.
    f.finish();
    await expect(page.locator(".message-scroll").getByText("本轮已完成。", { exact: true })).toBeVisible();
    expect(f.turns).toEqual(["第一轮长回答任务"]);
  } finally {
    await page.close();
    await f.close();
  }
});
