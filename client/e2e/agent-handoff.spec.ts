import { test, expect } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { networkManifestSchema } from "../../src/client-protocol/private-network.js";
import type { SignedBotPassport } from "../../src/client-protocol/bot-messages.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { networkId } from "../../src/hub/private-network.js";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

test("a signed network Bot can receive a handoff once and reply to the original task", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-handoff-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "source"), clientDir: path.resolve("dist"), trustedBotCollaboration: true });
  const peer = await HubServer.start({ stateDir: path.join(root, "target"), trustedBotCollaboration: true });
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
    await dialog.getByRole("button", { name: "关闭协作操作" }).click();
  } finally { await page.close(); await hub.close(); await peer.close(); await rm(root, { recursive: true, force: true }); }
});
