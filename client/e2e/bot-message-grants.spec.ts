import { openBotSettings } from "./fixtures/bot-settings.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { BotMessages, messageHostId } from "../../src/hub/bot-messages.js";
import { networkManifestSchema } from "../../src/client-protocol/private-network.js";
import { networkId } from "../../src/hub/private-network.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { openSettings } from "./fixtures/settings.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { mobileHome, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });
const guard=async()=>undefined;
const panel=(page:Page)=>page.locator('.bot-message-grants');
const settingsMesh = (page: Page) => page.locator(".message-grants-settings > .workspace-mesh");
const grantsRoute = "**/api/bot-messages/grants";
async function openGrants(page: Page) {
  await openSettings(page);
  const back=page.getByRole("button",{name:"返回设置分类",exact:true}); if(await back.isVisible()) await back.click();
  await page.getByRole("navigation",{name:"设置分类"}).getByRole("button",{name:/^Bot 消息授权/}).click();
}
async function fixture(page:Page, runtime=false, oldHost=false, openPermissions=true) {
  page.setDefaultTimeout(12_000);
  const root=await mkdtemp(path.join(os.tmpdir(),"message-grants-ui-"));
  const hub=await HubServer.start({stateDir:root,clientDir:process.env.TAROBOT_E2E_CLIENT_DIR ?? path.resolve("dist")});
  const channels:Awaited<ReturnType<typeof attachGateway>>[]=[];
  const calls:string[]=[];
  for (const [id,name] of [["alpha","研究助手"],["beta","复核助手"],["gamma","离线资料助手"]]) {
    const secret=randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'codex')",[id!,name!,hashSecret(secret)]);
    if(runtime&&id!=="gamma") {
      const stateDir=path.join(root,"bots",id!); await mkdir(stateDir,{recursive:true}); await writeFile(path.join(stateDir,"config.json"),JSON.stringify({engine:"codex",locale:"zh",approvalMode:"bypass"}));
      channels.push(await attachGateway({stateDir,botId:id!,secret,engine:"codex",url:hub.instanceUrl.replace("http","ws")+"/instance",runtime:createCoreServiceRuntime(),bridge:{handleAuthorizedMessage:async input=>{calls.push(id!);return{text:`${name} 已处理：${input.text}`,usage:{inputTokens:1,outputTokens:1}};}}}));
    }
  }
  const host=messageHostId(hub.auth.publicKey);
  const grant=(sourceBot:string,targetBot:string,revoke=false)=>hub.botMessages.grant({sourceHost:host,sourceBot,targetBot,revoke},guard);
  await grant("alpha","beta");
  await hub.profile.update({name:"授权验收主机",revision:0});
  await page.goto(hub.url); await page.getByLabel("主机名称",{exact:true}).fill("授权验收主机");
  await preparePairing(page, hub); await page.getByRole("button",{name:"配对此设备",exact:true}).click();
  await hub.auth.approve(await page.getByLabel("配对码",{exact:true}).innerText(),"local-owner");
  await page.getByLabel("配对码",{exact:true}).waitFor({state:"hidden"}); await waitForClientOnline(page);
  if (openPermissions) {
    await openGrants(page);
    if (!oldHost) await expect(panel(page).getByLabel("发起方 Bot",{exact:true})).toHaveValue("alpha");
  }
  return {root,hub,host,calls,grant,close:async()=>{await page.close();for(const channel of channels)await channel.disconnect();await hub.close();await rm(root,{recursive:true,force:true});}};
}

async function crossPeer(f: Awaited<ReturnType<typeof fixture>>) {
  const peer = await HubServer.start({ stateDir: path.join(f.root, 'peer'), origins: [f.hub.url] });
  await peer.profile.update({ name: '来源电脑', revision: 0 });
  for (const id of ['remote', 'existing']) await peer.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'codex')", [id, `来源助手 ${id}`, 'fixture']);
  const nonce = randomBytes(32).toString('base64url');
  const manifest = networkManifestSchema.parse({ v: 2, id: networkId(f.hub.auth.publicKey, nonce), name: '权限验收网络', authorityKey: f.hub.auth.publicKey, genesisNonce: nonce, revision: 1,
    hosts: [f.hub, peer].map((hub, index) => ({ publicKey: hub.auth.publicKey, name: index ? '来源电脑' : '授权验收主机', routes: [], protocol: 2, state: 'active', revoked: false })), devices: [], revokedMembers: [], blockedBindings: [] });
  const membership = { manifest, signature: f.hub.auth.signNetworkManifest(manifest) };
  for (const hub of [f.hub, peer]) await hub.store.db.run("INSERT INTO meta(key,value) VALUES('private-network:v1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify({ v: 1, routes: [], membership, imported: {}, revokedMembers: [], revokedHosts: [], retiredNetworks: [], admissions: [], peers: [], proofs: [], intents: {}, lastSyncedAt: Date.now(), waiting: false })]);
  const id = messageHostId(peer.auth.publicKey);
  await f.hub.botMessages.grant({ sourceHost: id, sourceBot: 'existing', targetBot: 'beta' }, guard);
  // Real signed messages and Hub policy; only the inter-host transport is local.
  const sender = new BotMessages(peer.store, peer.auth, peer.network, peer.attachments, async (_host, signed, body) => f.hub.botMessages.receive(signed, signed.passport.method, signed.passport.path, body));
  return { peer, id, sender };
}

for (const width of [390, 1360]) test(`cross-host permissions grant, verify replies and revoke through the real receiving Hub at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const f = await fixture(page, false, false, false), remote = await crossPeer(f);
  try {
    await openGrants(page); await page.getByRole('button', { name: '跨主机', exact: true }).click();
    const p = page.locator('.cross-host-message-grants');
    await expect(p.getByText('接收主机：授权验收主机', { exact: true })).toBeVisible();
    // Not connected to the source host: its recorded Bot is listed by ID, with the CLI grant checked.
    await expect(p.getByLabel('发送方 Bot', { exact: true })).toHaveValue('existing');
    await expect(p.getByRole('checkbox', { name: '允许 来源电脑 · existing → 复核助手', exact: true })).toBeChecked();
    const input = { operation: 'resolve' as const, host: f.host, bot: 'alpha', requestId: 'ui-cross-task', data: {} };
    await expect(remote.sender.local(input, 'remote', guard, true)).rejects.toThrow('not_authorized');
    await p.getByText('说明与手动 Bot ID', { exact: true }).click();
    await p.getByRole('button', { name: '使用 Bot ID', exact: true }).click();
    await p.getByLabel('发送方 Bot ID', { exact: true }).fill('remote');
    // The receiving Bots are this host's own list, as on the Local page.
    await expect(p.locator('.message-grants-target strong')).toHaveText(['研究助手', '复核助手', '离线资料助手']);
    const allow = p.getByRole('checkbox', { name: '允许 来源电脑 · remote → 研究助手', exact: true });
    await allow.check();
    await expect(page.getByRole('button', { name: '本机', exact: true })).toBeDisabled();
    await p.getByRole('button', { name: '保存授权', exact: true }).click();
    await expect(p.getByRole('status')).toHaveText('已保存授权，并从接收主机核对生效。');
    await expect(p.getByRole('status')).toBeInViewport();
    const target: any = await remote.sender.local(input, 'remote', guard, true);
    const sent: any = await remote.sender.local({ ...input, operation: 'send', conversation: target.conversationId, data: { text: 'Permission verified', attachments: [] } }, 'remote', guard, true);
    await f.hub.store.publishBotMessage('alpha', { conversationId: target.conversationId, replyTo: sent.messageId, blocks: [{ type: 'text', text: 'Original task reply' }] });
    await f.hub.store.acknowledgeDelivery('alpha', sent.messageId);
    expect(await remote.sender.local({ ...input, operation: 'wait', conversation: target.conversationId, data: { messageId: sent.messageId } }, 'remote', guard, true)).toMatchObject({ status: 'completed', text: 'Original task reply' });
    await expect.poll(() => p.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath(`cross-host-permissions-${width}.png`), fullPage: true });
    await allow.uncheck();
    await p.getByRole('button', { name: '保存授权', exact: true }).click();
    await expect(p.getByRole('status')).toHaveText('已保存授权，并从接收主机核对生效。');
    await expect(p.getByRole('status')).toBeInViewport();
    await expect(remote.sender.local({ ...input, requestId: 'after-revoke' }, 'remote', guard, true)).rejects.toThrow('not_authorized');
    expect((await f.hub.botMessages.readCrossHostGrants('owner', guard)).grants).toEqual([{ sourceHost: remote.id, sourceBot: 'existing', targetBot: 'beta' }]);
    await page.getByRole('button', { name: '本机', exact: true }).click();
    await expect(panel(page).getByRole('checkbox', { name: '允许 研究助手 → 复核助手', exact: true })).toBeChecked();
  } finally { await remote.peer.close(); await f.close(); }
});

test("cross-host source names come from an authenticated App connection, hide workers, and fit English phone layouts", async ({ page }, info) => {
  const f = await fixture(page, false, false, false), remote = await crossPeer(f);
  try {
    await remote.peer.store.db.run("INSERT INTO bots(id,name,secret_hash,role) VALUES('worker','Hidden internal worker','fixture','worker')");
    await clickAppAction(page, '连接另一台主机');
    await page.getByLabel('主机名称', { exact: true }).fill('来源电脑');
    await page.getByLabel('Hub 地址', { exact: true }).fill(remote.peer.url);
    await preparePairing(page, remote.peer); await page.getByRole('button', { name: '配对此设备', exact: true }).click();
    await remote.peer.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
    await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
    await page.getByLabel('筛选运行主机').filter({ visible: true }).first().selectOption({ label: '授权验收主机' });
    await openGrants(page); await page.getByRole('button', { name: '跨主机', exact: true }).click();
    const p = page.locator('.cross-host-message-grants');
    const source = p.getByLabel('发送方 Bot', { exact: true });
    // Names come from the authenticated connection; the internal worker is not offered.
    await expect(source.locator('option')).toHaveText(['来源助手 existing · 已授权 1 个', '来源助手 remote']);
    await expect(source).toHaveValue('existing');
    // Choosing a source is not a change: nothing to save or discard.
    await source.selectOption('remote');
    await expect(page.getByRole('button', { name: '本机', exact: true })).toBeEnabled();
    await p.getByText('说明与手动 Bot ID', { exact: true }).click();
    await p.getByRole('button', { name: '使用 Bot ID', exact: true }).click();
    await p.getByLabel('发送方 Bot ID', { exact: true }).fill('worker');
    await expect(p.getByRole('checkbox', { name: '允许 来源电脑 · worker → 研究助手', exact: true })).toBeDisabled();
    await expect(p.getByRole('alert')).toHaveText('内部执行者不参与手动消息授权，请选择普通 Bot。');
    await p.getByRole('button', { name: '从列表选择 Bot', exact: true }).click();
    await source.selectOption('remote');
    await p.getByRole('checkbox', { name: '允许 来源电脑 · 来源助手 remote → 研究助手', exact: true }).check();
    await p.getByRole('button', { name: '保存授权', exact: true }).click();
    await expect(p.getByRole('status')).toHaveText('已保存授权，并从接收主机核对生效。');
    expect((await f.hub.botMessages.readCrossHostGrants('owner', guard)).grants).toContainEqual({ sourceHost: remote.id, sourceBot: 'remote', targetBot: 'alpha' });
    await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: /^通用/ }).click();
    await page.locator('#language').selectOption('en');
    await page.getByRole('navigation', { name: 'Settings categories' }).getByRole('button', { name: /^Bot message permissions/ }).click();
    await page.getByRole('button', { name: 'Cross-host', exact: true }).click();
    await p.getByLabel('Sending Bot', { exact: true }).selectOption('remote');
    await expect(p.getByText('Receiving host: 授权验收主机', { exact: true })).toBeVisible();
    const granted = p.getByRole('checkbox', { name: 'Allow 来源电脑 · 来源助手 remote → 研究助手', exact: true });
    await expect(granted).toBeChecked();
    for (const width of [1360, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => p.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await granted.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`cross-host-connected-en-${width}.png`), fullPage: true });
      await expect(page.getByRole('button', { name: 'Local', exact: true })).toBeEnabled();
    }
  } finally { await remote.peer.close(); await f.close(); }
});

for (const action of ["allow", "revoke"]) test(`cross-host ${action} loss of receipt stays unconfirmed until an explicit readback, without replay`, async ({ page }) => {
  const f = await fixture(page, false, false, false), remote = await crossPeer(f);
  try {
    await openGrants(page); await page.getByRole('button', { name: '跨主机', exact: true }).click();
    const p = page.locator('.cross-host-message-grants');
    const choice = p.getByRole('checkbox', { name: action === 'allow' ? '允许 来源电脑 · remote → 研究助手' : '允许 来源电脑 · existing → 复核助手', exact: true });
    if (action === 'allow') {
      await p.getByText('说明与手动 Bot ID', { exact: true }).click();
      await p.getByRole('button', { name: '使用 Bot ID', exact: true }).click();
      await p.getByLabel('发送方 Bot ID', { exact: true }).fill('remote');
      await choice.check();
    } else await choice.uncheck();
    let writes = 0;
    await page.route('**/api/bot-messages/cross-host-grants', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      writes++; await route.fetch(); await route.abort('failed');
    });
    await p.getByRole('button', { name: '保存授权', exact: true }).click();
    await expect(p.getByRole('alert')).toContainText('尚未确认保存结果');
    await expect(page.getByRole('button', { name: '本机', exact: true })).toBeDisabled();
    await expect(p.getByRole('button', { name: '保存授权', exact: true })).toBeDisabled();
    await p.getByRole('button', { name: '刷新跨主机授权', exact: true }).click();
    await expect(p.getByRole('alert')).toContainText('尚未确认保存结果');
    expect(writes).toBe(1);
    await p.getByRole('button', { name: '重新载入并核对', exact: true }).click();
    await expect(p.getByRole('alert')).toHaveCount(0);
    if (action === 'allow') await expect(choice).toBeChecked();
    else await expect(choice).not.toBeChecked();
    await expect(page.getByRole('button', { name: '本机', exact: true })).toBeEnabled();
    expect(writes).toBe(1);
  } finally { await remote.peer.close(); await f.close(); }
});

test("cross-host expired device verification explains recovery without claiming the owner lacks permission", async ({ page }) => {
  const f = await fixture(page, false, false, false), remote = await crossPeer(f);
  try {
    await openGrants(page); await page.getByRole('button', { name: '跨主机', exact: true }).click();
    const p = page.locator('.cross-host-message-grants');
    await p.getByText('说明与手动 Bot ID', { exact: true }).click();
    await p.getByRole('button', { name: '使用 Bot ID', exact: true }).click();
    await p.getByLabel('发送方 Bot ID', { exact: true }).fill('remote');
    await p.getByRole('checkbox', { name: '允许 来源电脑 · remote → 研究助手', exact: true }).check();
    await page.route('**/api/devices/challenge', route => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'device_action_expired' }) }), { times: 1 });
    await p.getByRole('button', { name: '保存授权', exact: true }).click();
    await expect(p.getByRole('alert')).toHaveText('设备验证已失效，请重新载入后重试。');
    await expect(p.getByRole('button', { name: '保存授权', exact: true })).toBeDisabled();
    expect((await f.hub.botMessages.readCrossHostGrants('owner', guard)).grants).toHaveLength(1);
    // Nothing was written: an explicit recheck keeps the draft for another signed attempt.
    await p.getByRole('button', { name: '重新核对', exact: true }).click();
    await expect(p.getByRole('checkbox', { name: '允许 来源电脑 · remote → 研究助手', exact: true })).toBeChecked();
    await p.getByRole('button', { name: '保存授权', exact: true }).click();
    await expect(p.getByRole('status')).toHaveText('已保存授权，并从接收主机核对生效。');
    expect((await f.hub.botMessages.readCrossHostGrants('owner', guard)).grants).toContainEqual({ sourceHost: remote.id, sourceBot: 'remote', targetBot: 'alpha' });
  } finally { await remote.peer.close(); await f.close(); }
});

test("cross-host changes block stale drafts and leave removed sources and deleted recipients revocable", async ({ page }) => {
  const f = await fixture(page, false, false, false), remote = await crossPeer(f);
  try {
    await openGrants(page); await page.getByRole('button', { name: '跨主机', exact: true }).click();
    const p = page.locator('.cross-host-message-grants');
    await p.getByText('说明与手动 Bot ID', { exact: true }).click();
    await p.getByRole('button', { name: '使用 Bot ID', exact: true }).click();
    await p.getByLabel('发送方 Bot ID', { exact: true }).fill('remote');
    await p.getByRole('checkbox', { name: '允许 来源电脑 · remote → 研究助手', exact: true }).check();
    const row = await f.hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key='private-network:v1'");
    const state = JSON.parse(row!.value);
    state.membership.manifest.hosts.find((host: { publicKey: string }) => host.publicKey === remote.peer.auth.publicKey).revoked = true;
    state.membership.manifest.revision++;
    state.membership.signature = f.hub.auth.signNetworkManifest(state.membership.manifest);
    await f.hub.store.db.run("UPDATE meta SET value=? WHERE key='private-network:v1'", [JSON.stringify(state)]);
    await f.hub.store.db.run("UPDATE bots SET deleted_at=? WHERE id='beta'", [Date.now()]);
    await p.getByRole('button', { name: '刷新跨主机授权', exact: true }).click();
    await expect(p.getByRole('alert')).toContainText('状态已变化');
    await expect(p.getByRole('button', { name: '撤销 来源电脑 · existing → 授权验收主机 · 复核助手', exact: true })).toBeDisabled();
    await p.getByRole('button', { name: '重新载入并核对', exact: true }).click();
    await expect(p.getByText('发送方电脑当前不可用，仅可撤销', { exact: true })).toBeVisible();
    await expect(p.getByText('接收 Bot 已不可用，仅可撤销', { exact: true })).toBeVisible();
    await p.getByRole('button', { name: '撤销 来源电脑 · existing → 授权验收主机 · 复核助手', exact: true }).click();
    await expect(p.getByRole('status')).toHaveText('已撤销授权，并从接收主机核对生效。');
    await expect(p.locator('.cross-grants-edge')).toHaveCount(0);
  } finally { await remote.peer.close(); await f.close(); }
});

test("old hosts explain the cross-host upgrade without breaking local grants", async ({ page }) => {
  const f = await fixture(page);
  try {
    await page.route('**/api/bot-messages/cross-host-grants', route => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not_found' }) }));
    await page.getByRole('button', { name: '跨主机', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('请更新接收主机后使用跨主机消息授权。');
    const reload = page.getByRole('button', { name: '重新载入并核对', exact: true });
    expect(await reload.evaluate(node => { const r = node.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === node; })).toBe(true);
    await page.getByRole('button', { name: '本机', exact: true }).click();
    await expect(panel(page).getByRole('checkbox', { name: '允许 研究助手 → 复核助手', exact: true })).toBeChecked();
  } finally { await f.close(); }
});

test("message grants hide internal workers but keep the dispatcher and same-name user Bots", async ({ page }) => {
  const f = await fixture(page, false, false, false), p = panel(page);
  try {
    await f.hub.store.db.run("INSERT INTO bots(id,name,secret_hash,role) VALUES('dispatcher','幕僚长','fixture','dispatcher'),('worker','幕僚长 · Claude','fixture','worker')");
    await f.hub.store.db.run("UPDATE bots SET name='幕僚长 · Claude' WHERE id='gamma'");
    await f.grant("worker", "alpha");
    await openGrants(page);
    const source = p.getByLabel("发起方 Bot", { exact: true });
    await expect(source).toHaveValue("alpha");
    await expect(source.locator('option')).toHaveCount(4);
    await expect(source.locator('option[value="worker"]')).toHaveCount(0);
    await expect(p.locator('.message-grants-target[data-bot-id="worker"]')).toHaveCount(0);
    await expect(p.locator('.message-grants-incoming')).not.toContainText("幕僚长 · Claude");
    await expect(source.locator('option[value="dispatcher"]')).toHaveText("幕僚长");
    const peer = p.getByRole("checkbox", { name: "允许 研究助手 → 幕僚长 · Claude", exact: true });
    await peer.check();
    await p.getByRole("button", { name: "保存授权", exact: true }).click();
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
    expect((await f.hub.botMessages.readGrants("owner", guard)).grants).toContainEqual({ sourceBot: "alpha", targetBot: "gamma" });
    await source.selectOption("dispatcher");
    await expect(p.getByRole("checkbox", { name: "允许 幕僚长 → 研究助手", exact: true })).toBeVisible();
  } finally { await f.close(); }
});

for (const width of [320, 390, 1360]) test(`Bot settings opens permissions for its offline Bot and protects drafts at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 });
  const f = await fixture(page, false, false, false);
  let allowSave = () => {};
  try {
    await showDisconnectedBots(page);
    if (width <= 760) {
      await mobileHome(page).getByRole("navigation").getByRole("button", { name: "Bot", exact: true }).click();
      await mobileHome(page).getByRole("button", { name: "复核助手 的 Bot 设置", exact: true }).click();
    } else {
      await f.hub.store.createConversation("owner", ["beta"], "离线授权验收", "offline-grants");
      await page.reload(); await waitForClientOnline(page);
      await page.locator('.conversation-inbox .conversation-row').filter({ hasText: "离线授权验收" }).click();
      await openBotSettings(page);
    }
    const settings = page.getByRole("dialog", { name: "Bot 设置", exact: true });
    const entry = settings.getByRole("button", { name: "Bot 消息授权", exact: true });
    await expect(entry).toBeEnabled(); await entry.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`bot-settings-entry-${width}.png`) });
    await entry.click();
    const dialog = page.getByRole("dialog", { name: "Bot 消息授权", exact: true });
    const p = dialog.locator('.bot-message-grants');
    await expect(p.getByLabel("发起方 Bot", { exact: true })).toHaveValue("beta");
    expect((await f.hub.botMessages.readGrants("owner", guard)).grants).toEqual([{ sourceBot: "alpha", targetBot: "beta" }]);
    const peer = p.getByRole("checkbox", { name: "允许 复核助手 → 离线资料助手", exact: true });
    await peer.check();
    await dialog.getByRole("button", { name: "返回 Bot 设置", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true });
    await expect(confirm).toBeVisible(); await confirm.getByRole("button", { name: "继续编辑", exact: true }).click();
    await expect(peer).toBeChecked();
    const saveGate = new Promise<void>(resolve => { allowSave = resolve; });
    await page.route("**/api/bot-messages/grants", async route => {
      if (route.request().method() === "POST") await saveGate;
      await route.continue();
    });
    const submitted = page.waitForRequest(request => request.url().endsWith("/api/bot-messages/grants") && request.method() === "POST");
    await p.getByRole("button", { name: "保存授权", exact: true }).click();
    await submitted;
    await expect(dialog.getByRole("button", { name: "返回 Bot 设置", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape"); await expect(dialog).toBeVisible();
    allowSave();
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
    const savedGrants = (await f.hub.botMessages.readGrants("owner", guard)).grants;
    expect(savedGrants).toHaveLength(2);
    expect(savedGrants).toEqual(expect.arrayContaining([{ sourceBot: "alpha", targetBot: "beta" }, { sourceBot: "beta", targetBot: "gamma" }]));
    await expect.poll(() => dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath(`bot-settings-grants-${width}.png`) });
    await dialog.getByRole("button", { name: "返回 Bot 设置", exact: true }).click(); await expect(entry).toBeFocused();
    await entry.click(); await expect(peer).toBeChecked();
    await peer.uncheck(); await page.keyboard.press("Escape");
    await expect(confirm).toBeVisible(); await confirm.getByRole("button", { name: "放弃修改", exact: true }).click();
    await expect(dialog).toHaveCount(0); await expect(entry).toBeFocused();
    expect((await f.hub.botMessages.readGrants("owner", guard)).grants).toContainEqual({ sourceBot: "beta", targetBot: "gamma" });
  } finally { allowSave(); await f.close(); }
});

test("existing command grants, one-way task/results and reverse opt-in use the real UI, Hub and Gateway",async({page},info)=>{
  const f=await fixture(page,true), p=panel(page);
  try {
    const beta=p.getByRole("checkbox",{name:"允许 研究助手 → 复核助手",exact:true});
    await expect(beta).toBeChecked(); await expect(p.getByText("暂无其他 Bot 获得此方向的授权。",{exact:true})).toBeVisible();
    const send=async(source:string,target:string)=>{
      const base={host:f.host,bot:target,requestId:`task_${f.calls.length}`,data:{}};
      const chat:any=await f.hub.botMessages.local({...base,operation:"resolve"},source,guard,true);
      const sent:any=await f.hub.botMessages.local({...base,operation:"send",conversation:chat.conversationId,data:{text:"请返回核对结果",attachments:[]}},source,guard,true);
      await expect.poll(async()=>((await f.hub.botMessages.local({...base,operation:"wait",conversation:chat.conversationId,data:{messageId:sent.messageId}},source,guard,true)) as any).status,{timeout:15000}).toBe("completed");
      return f.hub.botMessages.local({...base,operation:"wait",conversation:chat.conversationId,data:{messageId:sent.messageId}},source,guard,true) as Promise<any>;
    };
    expect((await send("alpha","beta")).text).toContain("复核助手 已处理");
    await expect(f.hub.botMessages.local({operation:"resolve",host:f.host,bot:"alpha",requestId:"blocked",data:{}},"beta",guard,true)).rejects.toThrow("not_authorized");
    await p.getByLabel("发起方 Bot",{exact:true}).selectOption("beta");
    const reverse=p.getByRole("checkbox",{name:"允许 复核助手 → 研究助手",exact:true}); await expect(reverse).not.toBeChecked();
    await reverse.check(); await p.getByRole("button",{name:"保存授权",exact:true}).click();
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
    expect((await send("beta","alpha")).text).toContain("研究助手 已处理");
    expect(f.calls).toEqual(["beta","alpha"]);
    await page.screenshot({path:info.outputPath("desktop-message-permissions.png")});
  }finally{await f.close();}
});

test("mobile refreshes command edits, shows offline separately and refuses stale drafts",async({page},info)=>{
  await page.setViewportSize({width:390,height:844});const f=await fixture(page),p=panel(page);
  try {
    const gamma=p.getByRole("checkbox",{name:"允许 研究助手 → 离线资料助手",exact:true});
    await expect(gamma).not.toBeChecked(); await f.grant("alpha","gamma");
    await expect(gamma).toBeChecked({timeout:10000});
    await expect(settingsMesh(page)).toContainText("已开通 2/6 条授权");
    await expect(p.locator('[data-bot-id="gamma"]')).toContainText("当前离线");
    await gamma.uncheck(); await f.grant("beta","alpha");
    await expect(p.getByText("其他位置已修改授权或 Bot 列表。重新载入会放弃本页未保存的修改，并显示主机当前权限。",{exact:true})).toBeVisible({timeout:10000});
    await expect(p.getByRole("button",{name:"保存授权",exact:true})).toBeDisabled(); await expect(gamma).not.toBeChecked();
    await expect(settingsMesh(page)).toContainText("已开通 3/6 条授权");
    await expect(settingsMesh(page).getByRole("button", { name: "一键开通", exact: true })).toBeDisabled();
    await p.getByRole("button",{name:"重新载入并核对",exact:true}).click(); await expect(gamma).toBeChecked();
    await expect(p.locator('.message-grants-incoming')).toContainText("复核助手");
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({path:info.outputPath("mobile-message-permissions.png")});
  }finally{await f.close();}
});

test("owner enables self messages, receives the task result, reloads and revokes without changing other grants", async ({ page }, info) => {
  const f = await fixture(page, true), p = panel(page);
  try {
    const self = p.getByRole("checkbox", { name: "允许 研究助手 → 研究助手", exact: true });
    await expect(self).not.toBeChecked();
    await expect(p.locator('.message-grants-target').first()).toHaveAttribute("data-bot-id", "alpha");
    await expect(p.locator('[data-bot-id="alpha"]')).toContainText("自身其他对话");
    const base = { host: f.host, bot: "alpha", requestId: "self_ui_task", data: {} };
    await expect(f.hub.botMessages.local({ ...base, operation: "resolve" }, "alpha", guard, true)).rejects.toThrow("target_not_found");
    await self.check(); await p.getByRole("button", { name: "保存授权", exact: true }).click();
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
    const target: any = await f.hub.botMessages.local({ ...base, operation: "resolve" }, "alpha", guard, true);
    expect(target.conversationName).toBe("来自 研究助手 的协作");
    const sent: any = await f.hub.botMessages.local({ ...base, operation: "send", conversation: target.conversationId, data: { text: "请核对自己的另一段对话", attachments: [] } }, "alpha", guard, true);
    const wait = () => f.hub.botMessages.local({ ...base, operation: "wait", conversation: target.conversationId, data: { messageId: sent.messageId } }, "alpha", guard, true) as Promise<any>;
    await expect.poll(async () => (await wait()).status, { timeout: 15000 }).toBe("completed");
    expect((await wait()).text).toContain("研究助手 已处理");
    expect(f.calls).toEqual(["alpha"]);
    await page.reload(); await waitForClientOnline(page); await openGrants(page);
    await expect(self).toBeChecked();
    await expect(p.locator('[data-bot-id="alpha"]')).not.toContainText("可请求发起方");
    await expect(p.locator('.message-grants-incoming')).not.toContainText("研究助手");
    await page.screenshot({ path: info.outputPath("desktop-self-message-grant.png") });
    await self.uncheck(); await p.getByRole("button", { name: "保存授权", exact: true }).click();
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
    expect((await f.hub.botMessages.readGrants("owner", guard)).grants).toEqual([{ sourceBot: "alpha", targetBot: "beta" }]);
    await expect(f.hub.botMessages.local({ ...base, operation: "resolve" }, "alpha", guard, true)).rejects.toThrow();
    await p.getByLabel("发起方 Bot", { exact: true }).selectOption("beta");
    await expect(p.locator('.message-grants-target').first()).toHaveAttribute("data-bot-id", "beta");
    await expect(p.getByRole("checkbox", { name: "允许 复核助手 → 复核助手", exact: true })).not.toBeChecked();
  } finally { await f.close(); }
});

for (const width of [390, 320]) test(`a single offline Bot can read and revoke its CLI self grant at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 }); const f = await fixture(page), p = panel(page);
  try {
    await f.hub.store.db.run("UPDATE bots SET deleted_at=? WHERE id IN ('beta','gamma')", [Date.now()]);
    await f.grant("alpha", "alpha");
    const self = p.getByRole("checkbox", { name: "允许 研究助手 → 研究助手", exact: true });
    await expect(p.locator('.message-grants-target')).toHaveCount(1, { timeout: 10000 });
    await expect(self).toBeChecked(); await expect(self).toBeEnabled();
    await expect(p.locator('[data-bot-id="alpha"]')).toContainText("当前离线");
    await expect(p.getByText("已选择 1 个", { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath(`mobile-self-message-grant-${width}.png`) });
    await self.uncheck(); await p.getByRole("button", { name: "保存授权", exact: true }).click();
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
    expect((await f.hub.botMessages.readGrants("owner", guard)).grants).toEqual([]);
  } finally { await f.close(); }
});

test("hosts with the older grants API require an update only for self targets", async ({ page }) => {
  await page.route("**/api/bot-messages/grants", async route => {
    if (route.request().method() !== "GET") { await route.continue(); return; }
    const response = await route.fetch(); const snapshot = await response.json();
    delete snapshot.selfTargetSupported;
    snapshot.grants = snapshot.grants.filter((grant: any) => grant.sourceBot !== grant.targetBot);
    await route.fulfill({ response, json: snapshot });
  });
  const f = await fixture(page), p = panel(page);
  try {
    await expect(p.getByRole("checkbox", { name: "允许 研究助手 → 研究助手", exact: true })).toBeDisabled();
    await expect(p.getByText("请更新主机后设置自身消息授权。", { exact: true })).toBeVisible();
    const gamma = p.getByRole("checkbox", { name: "允许 研究助手 → 离线资料助手", exact: true });
    await gamma.check(); await p.getByRole("button", { name: "保存授权", exact: true }).click();
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
    expect((await f.hub.botMessages.readGrants("owner", guard)).grants).not.toContainEqual({ sourceBot: "alpha", targetBot: "alpha" });
  } finally { await f.close(); }
});

test("lost save receipt never claims success, readback recovers without resending; close protects unsaved changes",async({page})=>{
  const f=await fixture(page),p=panel(page);let posts=0;
  try {
    await page.route("**/api/bot-messages/grants",async route=>{if(route.request().method()==="POST"){posts++;await route.fetch();await route.abort("failed");}else await route.continue();});
    await p.getByRole("checkbox",{name:"允许 研究助手 → 研究助手",exact:true}).check();
    await p.getByRole("button",{name:"保存授权",exact:true}).click();
    await expect(p.getByText("尚未确认保存结果。重新载入会清除本页草稿，已生效的授权不会撤回；不会自动重复保存。",{exact:true})).toBeVisible();
    await expect(p.getByText("已保存，并从主机核对生效。",{exact:true})).toHaveCount(0);
    const refreshed=page.waitForResponse(response=>response.url().endsWith("/api/bot-messages/grants")&&response.request().method()==="GET");
    await p.getByRole("button",{name:"刷新消息授权",exact:true}).click(); await refreshed;
    await expect(p.getByText("尚未确认保存结果。重新载入会清除本页草稿，已生效的授权不会撤回；不会自动重复保存。",{exact:true})).toBeVisible();
    await expect(p.getByRole("button",{name:"保存授权",exact:true})).toBeDisabled();
    await p.getByRole("button",{name:"重新载入并核对",exact:true}).click();
    await expect(p.getByRole("checkbox",{name:"允许 研究助手 → 研究助手",exact:true})).toBeChecked();
    expect(posts).toBe(1);
    await p.getByRole("checkbox",{name:"允许 研究助手 → 复核助手",exact:true}).uncheck();
    await page.getByRole("navigation",{name:"设置分类"}).getByRole("button",{name:/^通用/}).click();
    await page.getByRole("button",{name:"关闭设置",exact:true}).click();
    const confirmation=page.getByRole("dialog",{name:"放弃未保存的修改？",exact:true});
    await expect(confirmation).toBeVisible(); await confirmation.getByRole("button",{name:"继续编辑",exact:true}).click();
    await expect(p.getByRole("checkbox",{name:"允许 研究助手 → 复核助手",exact:true})).not.toBeChecked();
    await expect(p).toBeVisible();
  }finally{await f.close();}
});

test("old hosts show an update instruction and no editable permission list",async({page})=>{
  await page.route("**/api/bot-messages/grants",route=>route.fulfill({status:404,contentType:"application/json",body:JSON.stringify({error:"not_found"})}));
  const f=await fixture(page,false,true);
  try{await expect(panel(page).getByRole("alert")).toContainText("请更新主机");await expect(panel(page).getByRole("checkbox")).toHaveCount(0);}finally{await f.close();}
});

test("a rejected write keeps choices, never claims success or a fabricated conflict, and can be retried after refresh",async({page})=>{
  const f=await fixture(page),p=panel(page);let reject=true;
  try {
    await page.route("**/api/bot-messages/grants",async route=>{
      if(reject&&route.request().method()==="POST") await route.fulfill({status:403,contentType:"application/json",body:JSON.stringify({error:"owner_required"})}); else await route.continue();
    });
    const gamma=p.getByRole("checkbox",{name:"允许 研究助手 → 离线资料助手",exact:true}); await gamma.check();
    await p.getByRole("button",{name:"保存授权",exact:true}).click();
    await expect(p.getByRole("alert")).toHaveText("只有已认证的主机所有者可以管理消息授权。");
    expect((await f.hub.botMessages.readGrants("owner",guard)).grants).not.toContainEqual({sourceBot:"alpha",targetBot:"gamma"});
    await expect(gamma).toBeChecked();await expect(p.getByText("已保存，并从主机核对生效。",{exact:true})).toHaveCount(0);
    // A successful automatic GET must not erase a rejected POST. Observe the
    // next actual poll, rather than relying on a fixed timeout.
    await page.waitForResponse(response=>response.url().endsWith("/api/bot-messages/grants")&&response.request().method()==="GET");
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await expect(p.getByRole("alert")).toHaveText("只有已认证的主机所有者可以管理消息授权。");
    await expect(p.getByRole("button",{name:"保存授权",exact:true})).toBeDisabled();await expect(gamma).toBeChecked();
    reject=false; await p.getByRole("button",{name:"重新核对",exact:true}).click();
    await p.getByRole("button",{name:"保存授权",exact:true}).click();await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
  }finally{await f.close();}
});

test("save feedback stays visible beside the action after scrolling a long mobile list",async({page},info)=>{
  await page.setViewportSize({width:390,height:700});const f=await fixture(page),p=panel(page);
  try {
    for(let i=0;i<8;i++) await f.hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'codex')",[`extra_${i}`,`资料助手 ${i}`,hashSecret(randomBytes(32).toString("base64url"))]);
    await expect(p.locator('.message-grants-target')).toHaveCount(11,{timeout:10000});
    const search=p.getByRole("textbox",{name:"查找接收方 Bot",exact:true});await search.fill("资料助手 3");await search.press("Escape");
    await expect(search).toHaveValue("");await expect(p).toBeVisible();
    await expect(page.getByRole("dialog",{name:"设置",exact:true}).getByRole("heading",{name:"Bot 消息授权",exact:true})).toHaveCount(1);
    await p.getByRole("checkbox",{name:"允许 研究助手 → 离线资料助手",exact:true}).check();
    const save=p.getByRole("button",{name:"保存授权",exact:true});await save.scrollIntoViewIfNeeded();await save.click();
    const status=p.getByText("已保存，并从主机核对生效。",{exact:true});await expect(status).toBeVisible();
    await page.screenshot({path:info.outputPath("mobile-save-feedback.png")});
    await expect(status).toBeInViewport({ratio:1});
    await expect(p.getByRole("group",{name:"消息授权状态",exact:true})).toHaveCSS("outline-style","none");
    // A concurrent permission edit must explain draft loss where the reload
    // action is visible, including at the bottom of a long phone list.
    await p.getByRole("checkbox",{name:"允许 研究助手 → 离线资料助手",exact:true}).uncheck();await save.scrollIntoViewIfNeeded();
    await f.grant("beta","alpha");
    const conflict=p.getByRole("alert");await expect(conflict).toContainText("重新载入会放弃本页未保存的修改",{timeout:10000});
    await expect(conflict).toBeInViewport({ratio:1});
  }finally{await f.close();}
});

test("the first checkbox edit does not move the remaining targets under the pointer",async({page})=>{
  const f=await fixture(page),p=panel(page);
  try {
    const beta=p.getByRole("checkbox",{name:"允许 研究助手 → 复核助手",exact:true}),offline=p.getByRole("checkbox",{name:"允许 研究助手 → 离线资料助手",exact:true});
    // Bring the target fully on screen first, so Playwright's own scroll-into-view on check() is not mistaken for a layout shift.
    await offline.scrollIntoViewIfNeeded();
    const before=await beta.boundingBox();
    await offline.check();
    await expect.poll(async()=>Math.abs((await beta.boundingBox())!.y-before!.y)).toBeLessThanOrEqual(1);
  }finally{await f.close();}
});

test("keyboard save keeps focus in the permissions panel when its button becomes disabled",async({page})=>{
  const f=await fixture(page),p=panel(page);
  try {
    const gamma=p.getByRole("checkbox",{name:"允许 研究助手 → 离线资料助手",exact:true});await gamma.check();
    // WebKit's platform Tab policy can skip buttons; test keyboard activation
    // and completion focus without depending on the host OS preference.
    const save=p.getByRole("button",{name:"保存授权",exact:true});await save.focus();await expect(save).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(p.getByText("已保存，并从主机核对生效。",{exact:true})).toBeVisible();
    await expect.poll(()=>p.evaluate(el=>el.contains(document.activeElement))).toBe(true);
    await expect(p.getByRole("group",{name:"消息授权状态",exact:true})).toHaveCSS("outline-style","solid");
  }finally{await f.close();}
});

test("discard interrupts a background read and restores keyboard focus without applying its late response",async({page})=>{
  const f=await fixture(page),p=panel(page);let release!:()=>void,started!:()=>void,releaseManual!:()=>void,startedManual!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});const arrived=new Promise<void>(resolve=>{started=resolve;});let gets=0;
  const manualHeld=new Promise<void>(resolve=>{releaseManual=resolve;});const manualArrived=new Promise<void>(resolve=>{startedManual=resolve;});
  try {
    await expect(page.getByRole("heading",{name:"Bot 消息授权",exact:true})).toBeFocused();
    const gamma=p.getByRole("checkbox",{name:"允许 研究助手 → 离线资料助手",exact:true});await gamma.check();
    await page.route("**/api/bot-messages/grants",async route=>{
      if(route.request().method()==="GET"&&++gets<=2){const ordinal=gets;const response=await route.fetch();if(ordinal===1){started();await held;}else{startedManual();await manualHeld;}await route.fulfill({response}).catch(()=>{});}else await route.continue();
    });
    await arrived;
    const discard=p.getByRole("button",{name:"放弃修改",exact:true});await expect(discard).toBeEnabled();await discard.focus();await page.keyboard.press("Enter");
    await manualArrived;await expect(p.getByRole("button",{name:"正在载入…",exact:true})).toBeDisabled();await expect(gamma).toBeDisabled();releaseManual();
    await expect(gamma).not.toBeChecked();
    await expect(p.getByRole("status")).toHaveText("已重新载入主机当前权限。");
    await expect.poll(()=>p.evaluate(el=>el.contains(document.activeElement))).toBe(true);
    release();await expect(gamma).not.toBeChecked();await expect(p.getByRole("button",{name:"保存授权",exact:true})).toBeDisabled();
    const refresh=p.getByRole("button",{name:"刷新消息授权",exact:true});await refresh.focus();await refresh.press("Enter");
    await expect(refresh).toHaveAttribute("aria-busy","false");await expect(refresh).toBeFocused();
  }finally{release();releaseManual();await f.close();}
});

test("a failed signing challenge keeps the draft and can retry after readback without discarding it",async({page})=>{
  const f=await fixture(page),p=panel(page);let posts=0;
  try {
    await page.route("**/api/bot-messages/grants",async route=>{if(route.request().method()==="POST")posts++;await route.continue();});
    await page.route("**/api/devices/challenge",route=>route.abort('failed'));
    const choice=p.getByRole("checkbox",{name:"允许 研究助手 → 离线资料助手",exact:true});await choice.check();
    await p.getByRole("button",{name:"保存授权",exact:true}).click();
    await expect(p.getByRole("alert")).toHaveText("无法核对主机权限，请恢复连接后重试。");
    expect(posts).toBe(0);await expect(choice).toBeChecked();
    await page.unroute("**/api/devices/challenge");
    await p.getByRole("button",{name:"重新核对",exact:true}).click();
    await expect(p.getByRole("button",{name:"保存授权",exact:true})).toBeEnabled();await expect(choice).toBeChecked();
    await p.getByRole("button",{name:"保存授权",exact:true}).click();
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");expect(posts).toBe(1);
  }finally{await f.close();}
});


test("a late session cancellation after a committed grant stays unknown until readback", async ({ page }) => {
  const f = await fixture(page), p = panel(page); let posts = 0;
  try {
    await page.route("**/api/bot-messages/grants", async route => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      posts++; const response = await route.fetch(); expect(response.ok()).toBe(true);
      await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "device_action_cancelled" }) });
    });
    const choice = p.getByRole("checkbox", { name: "允许 研究助手 → 离线资料助手", exact: true });
    await choice.check(); await p.getByRole("button", { name: "保存授权", exact: true }).click();
    await expect(p.getByRole("alert")).toContainText("尚未确认保存结果");
    await expect(p.getByText(/其他位置已修改授权/)).toHaveCount(0);
    expect((await f.hub.botMessages.readGrants("owner", guard)).grants).toContainEqual({ sourceBot: "alpha", targetBot: "gamma" });
    await p.getByRole("button", { name: "重新载入并核对", exact: true }).click();
    await expect(choice).toBeChecked(); await expect(p.getByRole("alert")).toHaveCount(0);
    expect(posts).toBe(1);
  } finally { await f.close(); }
});


for (const { width, safeBottom } of [{ width: 1360, safeBottom: 0 }, { width: 390, safeBottom: 34 }])
test(`cross-host sticky feedback does not expose clipped text below its notice at ${width}px`, async ({ page }) => {
  const f = await fixture(page, false, false, false), remote = await crossPeer(f);
  try {
    await openSettings(page);
    await page.locator('#language').selectOption('en');
    await page.getByRole('navigation', { name: 'Settings categories' }).getByRole('button', { name: /^Bot message permissions/ }).click();
    await page.getByRole('button', { name: 'Cross-host', exact: true }).click();
    const p = page.locator('.cross-host-message-grants');
    await p.getByText('Details and manual Bot ID', { exact: true }).click();
    await p.getByRole('button', { name: 'Use Bot ID', exact: true }).click();
    await p.getByLabel('Sending Bot ID', { exact: true }).fill('remote');
    await p.getByRole('checkbox', { name: 'Allow 来源电脑 · remote → 研究助手', exact: true }).check();
    await p.getByRole('button', { name: 'Save permissions', exact: true }).click();
    await expect(p.getByRole('status')).toContainText('Permissions saved and verified');
    {
      // Short enough that the list scrolls under the sticky notice.
      await page.setViewportSize({ width, height: 560 });
      // Native safe-area input, not a screenshot-only layout override.
      await page.evaluate(value => document.documentElement.style.setProperty('--app-safe-bottom', `${value}px`), safeBottom);
      const clip = await p.evaluate(node => {
        const scroller = node.closest('.settings-content')!;
        const hint = node.querySelector('.message-grants-actions')!;
        scroller.scrollTop += hint.getBoundingClientRect().top - (scroller.getBoundingClientRect().bottom - 20);
        const feedback = node.querySelector('.cross-grants-feedback')!, r = feedback.getBoundingClientRect(), b = scroller.getBoundingClientRect();
        if (scroller.scrollHeight <= scroller.clientHeight || scroller.scrollTop <= 0) throw new Error('Fixture did not scroll');
        const hintBounds = hint.getBoundingClientRect();
        if (hintBounds.top >= b.bottom || hintBounds.bottom <= r.bottom) throw new Error('Warning is not behind the sampled footer area');
        const bg = getComputedStyle(feedback).backgroundColor.match(/\d+/g)!.slice(0, 3).map(Number);
        return { x: Math.ceil(r.left + 12), y: Math.ceil(r.bottom + 1), width: Math.floor(r.width - 24), height: Math.floor(b.bottom - r.bottom - 2), bg };
      });
      expect(clip.height).toBeGreaterThan(8);
      const pixels = await page.screenshot({ clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height } });
      const ink = await page.evaluate(async ({ data, bg }) => {
        const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
        const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0);
        const rgba = context.getImageData(0, 0, image.width, image.height).data;
        let ink = 0;
        for (let i = 0; i < rgba.length; i += 4) if (bg.some((channel, j) => Math.abs(rgba[i + j]! - channel) > 40)) ink++;
        return ink;
      }, { data: pixels.toString('base64'), bg: clip.bg });
      expect(ink, `Text leaked below the sticky notice at ${width}px`).toBe(0);
      // Covered controls must not receive clicks through the opaque footer.
      expect(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.cross-grants-feedback'),
        { x: clip.x + 8, y: clip.y + clip.height / 2 })).toBe(true);
      // At the end, the whole warning is above the notice and remains readable.
      const bounds = await p.evaluate(node => {
        const scroller = node.closest('.settings-content')!; scroller.scrollTop = scroller.scrollHeight;
        return { hintBottom: node.querySelector('.message-grants-actions')!.getBoundingClientRect().bottom,
          noticeTop: node.querySelector('.cross-grants-feedback')!.getBoundingClientRect().top };
      });
      expect(bounds.hintBottom).toBeLessThanOrEqual(bounds.noticeTop);
    }
  } finally { await remote.peer.close(); await f.close(); }
});

test("Bot 通信 tab: one click lets every local Bot message every other local Bot, keeping existing grants", async ({ page }) => {
  const f = await fixture(page, false, false, false);
  try {
    await f.hub.store.createConversation("owner", ["alpha"], "互通验收", "conv_mesh", { type: "direct" });
    await page.reload(); await waitForClientOnline(page);
    await showDisconnectedBots(page);
    await page.locator(".host-workspace:not([hidden]) .conversation-row").filter({ hasText: "互通验收" }).first().click();
    await page.getByRole("button", { name: "会话工作区", exact: true }).click();
    const rail = page.locator("aside.conversation-workspace-rail");
    await rail.getByRole("tab", { name: /^Bot 通信/ }).click();
    const mesh = rail.locator(".workspace-mesh");
    // alpha → beta already exists: 1 of 3×2 directed grants.
    await expect(mesh).toContainText("本机所有 Bot 相互通信");
    await expect(mesh).toContainText("已开通 1/6 条授权");
    await mesh.getByRole("button", { name: "一键开通", exact: true }).click();
    await expect(mesh).toContainText("本机所有 Bot 已相互通信");
    await expect(mesh.getByRole("status")).toContainText("本机 3 个 Bot 可以相互发消息");
    await expect(mesh.getByRole("button", { name: "一键开通", exact: true })).toHaveCount(0);
    const view = await f.hub.botMessages.readGrants("owner", guard);
    const pairs = new Set(view.grants.map(grant => `${grant.sourceBot}>${grant.targetBot}`));
    for (const source of ["alpha", "beta", "gamma"]) for (const target of ["alpha", "beta", "gamma"]) {
      if (source !== target) expect(pairs.has(`${source}>${target}`)).toBe(true);
      else expect(pairs.has(`${source}>${target}`)).toBe(false);
    }
  } finally { await f.close(); }
});

test("Settings keeps layout B and locks navigation and editing while bulk approval is pending", async ({ page }) => {
  const f = await fixture(page), p = panel(page), mesh = settingsMesh(page);
  const submitted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let posts = 0;
  try {
    await expect(mesh).toContainText("本机所有 Bot 相互通信");
    await expect(mesh).toContainText("已开通 1/6 条授权");
    // Owner-picked mockup 28 B: no reserved line between scope tabs and the row.
    const gap = await page.evaluate(() => document.querySelector(".message-grants-settings > .workspace-mesh")!.getBoundingClientRect().top - document.querySelector(".message-grants-scopes")!.getBoundingClientRect().bottom);
    expect(gap).toBeLessThanOrEqual(13);
    const gamma = p.locator('.message-grants-target[data-bot-id="gamma"] input');
    const allowAll = mesh.getByRole("button", { name: "一键开通", exact: true });
    await gamma.check();
    await expect(allowAll).toBeDisabled();
    await p.getByRole("button", { name: "放弃修改", exact: true }).click();
    await expect(allowAll).toBeEnabled();
    await page.route(grantsRoute, async route => {
      if (route.request().method() !== "POST" || ++posts !== 1) return route.continue();
      const response = await route.fetch();
      submitted.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    await allowAll.click();
    await submitted.promise;
    try {
      await expect(mesh.getByRole("button", { name: "正在开通…", exact: true })).toBeDisabled();
      await expect(page.getByRole("button", { name: "跨主机", exact: true })).toBeDisabled();
      await expect(page.getByRole("button", { name: "关闭设置", exact: true })).toBeDisabled();
      await expect(page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^通用/ })).toBeDisabled();
      await expect(p.getByRole("button", { name: "刷新消息授权", exact: true })).toBeDisabled();
      await expect(p.getByRole("button", { name: "保存授权", exact: true })).toBeDisabled();
      await expect(p.getByLabel("发起方 Bot", { exact: true })).toBeDisabled();
      await expect(gamma).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(p).toBeVisible();
      expect((await f.hub.botMessages.readGrants("owner", guard)).grants).toHaveLength(2);
    } finally { release.resolve(); }
    await expect(mesh).toContainText("已开通 6/6 条授权");
    await expect(mesh.getByRole("status")).toContainText("本机 3 个 Bot 可以相互发消息");
    await expect(p.locator('.message-grants-target[data-bot-id="beta"] input')).toBeChecked();
    await expect(gamma).toBeChecked();
    await expect(page.getByRole("button", { name: "跨主机", exact: true })).toBeEnabled();
    expect(posts).toBe(3);
  } finally { release.resolve(); await f.close(); }
});

for (const lostPost of [1, 2]) test(`Settings reconciles bulk approval after POST ${lostPost} commits but loses its response`, async ({ page }) => {
  const f = await fixture(page), p = panel(page), mesh = settingsMesh(page);
  const sources: string[] = [];
  let blockReadback = lostPost === 2;
  try {
    await page.route(grantsRoute, async route => {
      const request = route.request();
      if (request.method() === "GET" && sources.length === lostPost && blockReadback) return route.abort("failed");
      if (request.method() !== "POST") return route.continue();
      sources.push(request.postDataJSON().command.sourceBot);
      if (sources.length !== lostPost) return route.continue();
      expect((await route.fetch()).status()).toBe(200);
      await route.abort("failed");
    });
    const allowAll = mesh.getByRole("button", { name: "一键开通", exact: true });
    await allowAll.click();
    if (blockReadback) {
      await expect(mesh.getByRole("alert")).toContainText("尚未确认批量开通结果");
      await expect(allowAll).toBeDisabled();
      await expect(page.getByRole("button", { name: "跨主机", exact: true })).toBeEnabled();
      blockReadback = false;
      await p.getByRole("button", { name: "刷新消息授权", exact: true }).click();
    }
    await expect(mesh.getByRole("alert")).toHaveText("批量开通已中断，已重新核对主机授权。");
    await expect(mesh.getByRole("status")).toHaveCount(0);
    const expected = lostPost === 1 ? 2 : 4;
    await expect(mesh).toContainText(`已开通 ${expected}/6 条授权`);
    await expect(p.locator('.message-grants-target[data-bot-id="gamma"] input')).toBeChecked();
    await expect(page.getByRole("button", { name: "关闭设置", exact: true })).toBeEnabled();
    await expect(allowAll).toBeEnabled();
    expect(sources).toHaveLength(lostPost);
    expect((await f.hub.botMessages.readGrants("owner", guard)).grants).toHaveLength(expected);
    await allowAll.click();
    await expect(mesh).toContainText("已开通 6/6 条授权");
    expect(sources).toEqual(["alpha", "beta", "gamma"]);
  } finally { await f.close(); }
});

test("Settings unlocks bulk approval on disconnect and reconciles after reconnect", async ({ page }) => {
  const sockets: WebSocketRoute[] = [];
  let offline = false, posts = 0;
  await page.route("**/health", route => offline ? route.abort("internetdisconnected") : route.continue());
  await page.routeWebSocket("**/ws", socket => {
    sockets.push(socket);
    if (!offline) socket.connectToServer();
  });
  const f = await fixture(page), p = panel(page), mesh = settingsMesh(page);
  const submitted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await page.route(grantsRoute, async route => {
      if (route.request().method() !== "POST") return offline ? route.abort("internetdisconnected") : route.continue();
      posts++;
      const response = await route.fetch();
      submitted.resolve();
      await release.promise;
      await route.fulfill({ response }).catch(() => undefined);
    });
    await mesh.getByRole("button", { name: "一键开通", exact: true }).click();
    await submitted.promise;
    offline = true;
    await sockets.at(-1)!.close({ code: 1012, reason: "fixture interrupted link" });
    await expect(p).toContainText("连接恢复后即可操作");
    await expect(page.getByRole("button", { name: "关闭设置", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "跨主机", exact: true })).toBeEnabled();
    release.resolve();
    offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await waitForClientOnline(page);
    await expect(mesh).toContainText("已开通 2/6 条授权");
    await expect(mesh.getByRole("alert")).toHaveText("批量开通已中断，已重新核对主机授权。");
    await expect(p.locator('.message-grants-target[data-bot-id="gamma"] input')).toBeChecked();
    expect(posts).toBe(1);
  } finally { release.resolve(); await f.close(); }
});

test("Settings refresh shows an external revocation in both views, ahead of an older poll", async ({ page }) => {
  const f = await fixture(page), p = panel(page), mesh = settingsMesh(page);
  const oldRead = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), oldReturned = Promise.withResolvers<void>();
  let gets = 0;
  try {
    await mesh.getByRole("button", { name: "一键开通", exact: true }).click();
    await expect(mesh).toContainText("已开通 6/6 条授权");
    await page.route(grantsRoute, async route => {
      if (route.request().method() !== "GET" || ++gets !== 1) return route.continue();
      const response = await route.fetch();
      oldRead.resolve();
      await release.promise;
      try { await route.fulfill({ response }); } catch { /* The manual refresh may cancel the poll. */ }
      finally { oldReturned.resolve(); }
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await oldRead.promise;
    await f.grant("alpha", "beta", true);
    // Set an unrelated draft and keep it while the authoritative grants refresh.
    const beta = p.locator('.message-grants-target[data-bot-id="beta"] input');
    const gamma = p.locator('.message-grants-target[data-bot-id="gamma"] input');
    await gamma.uncheck();
    await p.getByRole("button", { name: "刷新消息授权", exact: true }).click();
    await expect(mesh).toContainText("已开通 5/6 条授权");
    await expect(beta).not.toBeChecked();
    await expect(gamma).not.toBeChecked();
    await expect(p.getByRole("alert")).toContainText("其他位置已修改授权或 Bot 列表");
    const allowAll = mesh.getByRole("button", { name: "一键开通", exact: true });
    await expect(allowAll).toBeDisabled();
    release.resolve();
    await oldReturned.promise;
    await expect(mesh).toContainText("已开通 5/6 条授权");
    await expect(mesh.getByRole("status")).toHaveCount(0);
    await expect(p.getByRole("button", { name: "保存授权", exact: true })).toBeDisabled();
    await p.getByRole("button", { name: "重新载入并核对", exact: true }).click();
    await expect(beta).not.toBeChecked();
    await expect(gamma).toBeChecked();
    await expect(allowAll).toBeEnabled();
  } finally { release.resolve(); await f.close(); }
});

test("Settings publishes manual save readback and clears superseded bulk approval feedback", async ({ page }) => {
  const f = await fixture(page), p = panel(page), mesh = settingsMesh(page);
  const submitted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await mesh.getByRole("button", { name: "一键开通", exact: true }).click();
    await expect(mesh.getByRole("status")).toContainText("本机 3 个 Bot 可以相互发消息");
    await page.route(grantsRoute, async route => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      submitted.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    const beta = p.locator('.message-grants-target[data-bot-id="beta"] input');
    await beta.uncheck();
    await p.getByRole("button", { name: "保存授权", exact: true }).click();
    await submitted.promise;
    try {
      await expect(mesh).toContainText("已开通 6/6 条授权");
      await expect(p.getByRole("button", { name: "正在保存并核对…", exact: true })).toBeDisabled();
      await expect(page.getByRole("button", { name: "关闭设置", exact: true })).toBeDisabled();
      await expect(page.getByRole("button", { name: "跨主机", exact: true })).toBeDisabled();
    } finally { release.resolve(); }
    await expect(p.getByRole("status")).toHaveText("已保存，并从主机核对生效。");
    await expect(mesh).toContainText("已开通 5/6 条授权");
    await expect(mesh.getByRole("status")).toHaveCount(0);
    await expect(beta).not.toBeChecked();
    await expect(mesh.getByRole("button", { name: "一键开通", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "跨主机", exact: true })).toBeEnabled();
  } finally { release.resolve(); await f.close(); }
});

test("Workspace refresh reads current grants after an independent revocation", async ({ page }) => {
  const f = await fixture(page, false, false, false);
  try {
    await f.hub.store.createConversation("owner", ["alpha"], "互通验收", "conv_mesh", { type: "direct" });
    await page.reload(); await waitForClientOnline(page);
    await showDisconnectedBots(page);
    await page.locator(".host-workspace:not([hidden]) .conversation-row").filter({ hasText: "互通验收" }).first().click();
    await page.getByRole("button", { name: "会话工作区", exact: true }).click();
    const rail = page.locator("aside.conversation-workspace-rail");
    await rail.getByRole("tab", { name: /^Bot 通信/ }).click();
    const mesh = rail.locator(".workspace-mesh");
    // alpha → beta already exists: 1 of 3×2 directed grants.
    await expect(mesh).toContainText("本机所有 Bot 相互通信");
    await expect(mesh).toContainText("已开通 1/6 条授权");
    await mesh.getByRole("button", { name: "一键开通", exact: true }).click();
    await expect(mesh).toContainText("本机所有 Bot 已相互通信");
    await expect(mesh.getByRole("status")).toContainText("本机 3 个 Bot 可以相互发消息");
    await expect(mesh.getByRole("button", { name: "一键开通", exact: true })).toHaveCount(0);
    await f.grant("alpha","beta",true);
    const after=await f.hub.botMessages.readGrants("owner",guard);
    expect(after.grants.some(pair=>pair.sourceBot==="alpha" && pair.targetBot==="beta")).toBe(false);
    await rail.getByRole("button", { name: "刷新工作区", exact: true }).click();
    await expect(mesh).toContainText("已开通 5/6 条授权");
    await expect(mesh.getByRole("button", { name: "一键开通", exact: true })).toBeEnabled();
    await expect(mesh).not.toContainText("本机所有 Bot 已相互通信");
  } finally {await f.close();}
});
