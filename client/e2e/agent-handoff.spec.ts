import { test, expect } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { networkManifestSchema } from "../../src/client-protocol/private-network.js";
import type { SignedBotPassport } from "../../src/client-protocol/bot-messages.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { networkId } from "../../src/hub/private-network.js";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

test("a signed network Bot can receive a handoff once and reply to the original task", async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-handoff-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "source"), clientDir: path.resolve("dist"), trustedBotCollaboration: true });
  const peer = await HubServer.start({ stateDir: path.join(root, "target"), trustedBotCollaboration: true });
  let gateway: Awaited<ReturnType<typeof attachGateway>> | undefined;
  try {
    const nonce = randomBytes(32).toString("base64url");
    const manifest = networkManifestSchema.parse({ v: 3, id: networkId(hub.auth.publicKey, nonce), name: "Example Network", authorityKey: hub.auth.publicKey, genesisNonce: nonce, revision: 1,
      hosts: [hub, peer].map((host, index) => ({ publicKey: host.auth.publicKey, name: index ? "设备 B" : "设备 A", routes: [], workspaceRoutes: [{ name: "Tailscale", url: `https://192.0.2.${index + 1}` }], workspaceSharing: true, protocol: 2, state: "active", revoked: false })), devices: [], revokedMembers: [], blockedBindings: [] });
    const membership = { manifest, signature: hub.auth.signNetworkManifest(manifest) };
    for (const host of [hub, peer]) await host.store.db.run("INSERT INTO meta(key,value) VALUES('private-network:v1',?)", [JSON.stringify({ v: 1, routes: [], membership, imported: {}, revokedMembers: [], revokedHosts: [], retiredNetworks: [], admissions: [], peers: [], proofs: [], intents: {}, lastSyncedAt: Date.now(), waiting: false })]);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('source','编写助手','fixture','codex',1)");
    await hub.store.db.run("INSERT INTO managed_bots VALUES('source','owner','handoff-source','{}')");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('editor','本地编辑','fixture','codex',1)");
    await hub.store.db.run("INSERT INTO managed_bots VALUES('editor','owner','handoff-editor','{}')");
    await peer.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('reviewer','审阅助手','fixture','codex',1)");
    await hub.profile.update({ name: "设备 A", revision: (await hub.profile.read()).revision });
    await peer.profile.update({ name: "设备 B", revision: (await peer.profile.read()).revision });
    expect((await hub.crossHostGroups.findPeerByPublicKey(peer.auth.publicKey))?.url).toBe("https://192.0.2.2");
    expect((await peer.crossHostGroups.findPeerByPublicKey(hub.auth.publicKey))?.url).toBe("https://192.0.2.1");
    hub.crossHostGroups.setTransport(async (_destination, method, routePath, headers, body) => {
      const response = await fetch(new URL(routePath, peer.url), { method, headers, body });
      return { status: response.status, json: await response.json() };
    });
    Object.defineProperty(hub.botMessages, "exchange", { value: (_host: unknown, signed: SignedBotPassport, body: Buffer) => peer.botMessages.receive(signed, signed.passport.method, signed.passport.path, body) });
    const conversation = await hub.store.createConversation("owner", ["source"], "派发测试", "handoff-browser");
    const taskRoute = `/api/conversations/${conversation.id}/agent-handoff`;
    const sentIds: string[] = [];
    let receipt: { conversationId: string; messageId: string } | undefined;
    await page.route(`**${taskRoute}/send`, async route => {
      sentIds.push(route.request().postDataJSON().requestId);
      const response = await route.fetch();
      if (!response.ok()) { await route.fulfill({ response }); return; }
      receipt = await response.json();
      if (sentIds.length === 1) { await route.fulfill({ status: 502, json: { error: "fixture_lost_receipt" } }); return; }
      await route.fulfill({ response });
    });
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await selectConversation(page, conversation.title);
    const dialog = page.getByRole("dialog", { name: "发起协作", exact: true });
    const open = async () => {
      await page.getByRole("button", { name: "发起协作", exact: true }).click();
    };
    await open();
    const recipient = dialog.getByRole("combobox", { name: "接收 Bot" });
    await expect(recipient.getByRole("option", { name: /^本地编辑 · 本机/ })).toHaveCount(1);
    await expect(dialog.getByRole("button", { name: "本机协作", exact: true })).toHaveCount(0);
    await expect(recipient.getByRole("option", { name: /^审阅助手 · 设备 B/ })).toHaveCount(1);
    await recipient.selectOption(`${messageHostId(peer.auth.publicKey)}:reviewer`);
    await expect(recipient).toHaveValue(`${messageHostId(peer.auth.publicKey)}:reviewer`);
    await dialog.getByRole("textbox", { name: "协作任务" }).fill("审阅这段文字");
    await dialog.getByRole("button", { name: "派发任务", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("尚未确认接收");
    await dialog.getByRole("button", { name: "关闭协作操作" }).click();
    await open();
    await expect(dialog.getByRole("textbox", { name: "协作任务" })).toHaveValue("审阅这段文字");
    await dialog.getByRole("button", { name: "重试原任务", exact: true }).click();
    await expect(dialog.getByRole("status")).toContainText("已接收任务");
    expect(sentIds).toEqual([sentIds[0], sentIds[0]]);
    expect(await peer.store.pendingForBot("reviewer")).toHaveLength(1);
    expect(receipt).toBeDefined();
    await peer.store.publishBotMessage("reviewer", { conversationId: receipt!.conversationId, replyTo: receipt!.messageId, blocks: [{ type: "text", text: "审阅完成" }] });
    await peer.store.db.run("UPDATE deliveries SET status='accepted' WHERE message_id=? AND bot_id='reviewer'", [receipt!.messageId]);
    await dialog.getByRole("button", { name: "关闭协作操作" }).click();
    await open();
    await dialog.getByRole("button", { name: "查看任务结果", exact: true }).click();
    await expect(dialog.getByText("审阅完成", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "工作流", exact: true }).click();
    await dialog.getByLabel("工作流名称", { exact: true }).fill("二段审校");
    await dialog.getByRole("combobox", { name: "发起 Bot", exact: true }).selectOption(`${messageHostId(peer.auth.publicKey)}:reviewer`);
    await dialog.getByRole("combobox", { name: "第 2 步", exact: true }).selectOption(`${messageHostId(hub.auth.publicKey)}:editor`);
    await dialog.getByRole("button", { name: "保存工作流", exact: true }).click();
    await expect.poll(() => hub.store.pendingForBot("editor")).toHaveLength(0);
    await dialog.getByRole("textbox", { name: "共同任务", exact: true }).fill("审校这段文字");
    await dialog.getByRole("button", { name: "运行工作流", exact: true }).click();
    await dialog.getByRole("button", { name: "关闭协作操作" }).click();
    await expect.poll(async () => ({ pending: (await peer.store.pendingForBot("reviewer")).length, run: (await hub.agentWorkflows.request("owner", conversation.id, async () => {})).run?.state }), { timeout: 10_000 }).toEqual({ pending: 1, run: "queued" });
    const replyToStep = async (host: HubServer, botId: string, text: string) => {
      const [message] = await host.store.pendingForBot(botId);
      expect(message).toBeDefined();
      await host.store.publishBotMessage(botId, { conversationId: message!.conversationId, replyTo: message!.id, blocks: [{ type: "text", text }] });
      await host.store.db.run("UPDATE deliveries SET status='accepted' WHERE message_id=? AND bot_id=?", [message!.id, botId]);
      return message!;
    };
    await replyToStep(peer, "reviewer", "第一步的审校结果");
    await expect.poll(async () => (await hub.store.pendingForBot("editor")).length, { timeout: 12_000 }).toBe(1);
    const message = await replyToStep(hub, "editor", "输出已定稿");
    expect(JSON.stringify(message.blocks)).toContain("第一步的审校结果");
    await open();
    await dialog.getByRole("button", { name: "工作流", exact: true }).click();
    await expect(dialog.getByText("工作流已完成", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText("输出已定稿", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "关闭协作操作" }).click();

    await page.getByRole("button", { name: "打开工作流", exact: true }).click();
    const create = page.getByRole("dialog", { name: "新建工作流", exact: true });
    await expect(create).toBeVisible();
    await expect(create.getByText("设备 B", { exact: true })).toHaveCount(0);
    await create.getByLabel("工作流名称", { exact: true }).fill("跨设备三步接力");
    await create.getByRole("button", { name: "添加步骤", exact: true }).click();
    const local = `${messageHostId(hub.auth.publicKey)}:source`;
    const remote = `${messageHostId(peer.auth.publicKey)}:reviewer`;
    const starter = create.getByRole("combobox", { name: "发起 Bot", exact: true });
    await expect(starter.getByRole("option", { name: /^审阅助手 · 设备 B/ })).toHaveCount(1);
    await starter.selectOption(local);
    await create.getByRole("combobox", { name: "第 2 步", exact: true }).selectOption(remote);
    await create.getByRole("combobox", { name: "第 3 步", exact: true }).selectOption(local);
    await create.getByRole("button", { name: "保存工作流", exact: true }).click();
    await create.getByRole("textbox", { name: "共同任务", exact: true }).fill("起草、审阅、定稿");
    await expect(create.getByRole("button", { name: "运行工作流", exact: true })).toBeEnabled();
    await create.getByRole("button", { name: "关闭", exact: true }).click();
    await page.getByRole("button", { name: "打开工作流：跨设备三步接力", exact: true }).click();
    const saved = page.getByRole("dialog", { name: "工作流", exact: true });
    await expect(saved.getByRole("combobox", { name: "第 2 步", exact: true })).toHaveValue(remote);
    await saved.getByRole("textbox", { name: "共同任务", exact: true }).fill("起草、审阅、定稿");
    await saved.getByRole("button", { name: "运行工作流", exact: true }).click();
    await expect.poll(async () => (await hub.store.pendingForBot("source")).length, { timeout: 12_000 }).toBe(1);
    await replyToStep(hub, "source", "本机草稿");
    await expect.poll(async () => (await peer.store.pendingForBot("reviewer")).length, { timeout: 12_000 }).toBe(1);
    expect(JSON.stringify((await replyToStep(peer, "reviewer", "远端审阅建议")).blocks)).toContain("本机草稿");
    await expect.poll(async () => (await hub.store.pendingForBot("source")).length, { timeout: 12_000 }).toBe(1);
    expect(JSON.stringify((await replyToStep(hub, "source", "本机最终稿")).blocks)).toContain("远端审阅建议");
    await expect(saved.getByText("本机最终稿", { exact: true })).toBeVisible({ timeout: 12_000 });
    await saved.getByRole("button", { name: "关闭", exact: true }).click();

    const stateDir = path.join(root, "draft-bot"), secret = randomBytes(32).toString("base64url");
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", model: "", locale: "zh" }));
    await hub.store.db.run("UPDATE bots SET secret_hash=? WHERE id='source'", [hashSecret(secret)]);
    await hub.store.db.run("UPDATE bots SET name='A' WHERE id='source'");
    await hub.store.db.run("UPDATE bots SET name='B' WHERE id='editor'");
    await peer.store.db.run("UPDATE bots SET name='B' WHERE id='reviewer'");
    const draft = { scope: "network", name: "A 写通知 → B 核对 → A 定稿", steps: [
      { bot: { hostId: messageHostId(hub.auth.publicKey), botId: "source" }, instruction: "根据共同任务起草通知。" },
      { bot: { hostId: messageHostId(peer.auth.publicKey), botId: "reviewer" }, instruction: "核对日期、时间、地点并给出修改建议。" },
      { bot: { hostId: messageHostId(hub.auth.publicKey), botId: "source" }, instruction: "根据 B 的核对结果输出最终通知。" },
    ] };
    let instructions: string | undefined;
    gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: "source", engine: "codex", model: "", effort: "", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async turn => {
      if (turn.text.includes("A、B 协同干活")) {
        instructions = turn.turnInstructions;
        const fence = "`".repeat(3);
        return { text: ["我为你准备了跨设备工作流草案。", fence + "tarobird-workflow", JSON.stringify(draft), fence].join("\n") };
      }
      return { text: turn.text.includes("远端 B 的核对结果") ? "A 已完成最终通知" : "A 的通知草稿" };
    } } });
    await selectConversation(page, conversation.title);
    const composer = page.getByRole("textbox", { name: "发给 设备 A · 派发测试 的消息", exact: true });
    await composer.fill("创建一个 A、B 协同干活的例子");
    await composer.press("Enter");
    await page.getByRole("button", { name: "审阅工作流草案", exact: true }).click();
    expect(instructions).toContain('scope:"network"');
    expect(instructions).toContain(`"hostId":"${messageHostId(peer.auth.publicKey)}","hostName":"设备 B","botId":"reviewer","name":"B"`);
    const review = page.getByRole("dialog", { name: "新建工作流", exact: true });
    const second = review.getByRole("combobox", { name: "第 2 步", exact: true });
    await expect(second).toHaveValue(remote);
    await expect(second.getByRole("option", { name: /^B · 设备 A/ })).toHaveCount(1);
    await expect(second.getByRole("option", { name: /^B · 设备 B/ })).toHaveCount(1);
    await expect(review.getByRole("combobox", { name: "发起 Bot", exact: true })).toHaveValue(local);
    await expect(review.getByRole("combobox", { name: "第 3 步", exact: true })).toHaveValue(local);
    await review.getByRole("button", { name: "新建 Bot", exact: true }).nth(1).click();
    const botForm = page.getByRole("dialog", { name: "新建 Bot", exact: true });
    await expect(botForm).toBeVisible();
    await botForm.getByRole("button", { name: "关闭新建对话" }).click();
    await expect(second).toHaveValue(remote);
    await page.setViewportSize({ width: 1440, height: 1120 });
    await review.locator(".delegation-scroll").evaluate(element => { element.scrollTop = 0; });
    await review.screenshot({ path: info.outputPath("network-workflow-review.png") });
    await review.getByRole("button", { name: "保存工作流", exact: true }).click();
    await expect.poll(async () => (await hub.agentWorkflows.list("owner", async () => {})).items.some(item => item.name === draft.name && item.state === undefined)).toBe(true);
    await review.getByRole("textbox", { name: "共同任务", exact: true }).fill("起草开会通知");
    await review.getByRole("button", { name: "运行工作流", exact: true }).click();
    await expect.poll(async () => (await peer.store.pendingForBot("reviewer")).length, { timeout: 12_000 }).toBe(1);
    expect(JSON.stringify((await replyToStep(peer, "reviewer", "远端 B 的核对结果")).blocks)).toContain("A 的通知草稿");
    await expect(review.getByText("工作流已完成", { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(review.getByText(/A 已完成最终通知/)).toBeVisible();
    await review.screenshot({ path: info.outputPath("network-workflow-complete.png") });
    expect((await hub.store.bots("owner")).map(bot => bot.id).sort()).toEqual(["editor", "source"]);
  } finally { await page.close(); await gateway?.disconnect(); await hub.close(); await peer.close(); await rm(root, { recursive: true, force: true }); }
});
