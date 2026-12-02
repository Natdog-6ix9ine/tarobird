// Documentation capture: a cross-host group. Two disposable loopback Hubs, "Studio Mac" (where the group lives)
// and "Build PC", registered as each other's peers with the same test-fixture path the App's e2e tests use
// (crossHostGroups.registerPeer / grantPeerBot / addMember). The question is sent from the real composer; the
// Hubs deliver it to both hosts over their signed group-mail routes. Bot replies are published through each
// Hub's store, and Build PC forwards its replies through its real reply path. No model runs.
// Prerequisites: npm run build && npm --prefix client run build
// Usage: node scripts/capture-readme-agent-cross-host.mjs [zh|en|ja ...]
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { messageHostId } from '../dist/src/hub/bot-messages.js';
import { BOT_AVATAR_DEFAULT_PREFIX } from '../dist/src/hub/bot-avatar-default.js';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { captureProvenance } from './readme-provenance.mjs';
import { recordReadmeMotion } from './readme-motion.mjs';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { anyReadmeLabel, readmeAvatars, readmeBrowserLocale, readmeLocaleArgs, readmePreferences, readmeAppearance, readmeText, visibleReadmeAvatars } from './readme-appearance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'assets/product');
const { version } = JSON.parse(await readFile(path.join(root, 'client/package.json'), 'utf8'));
const provenance = await captureProvenance(root);
// [role, engine, model]: two Bots on each computer, with the README demo avatars.
const studioBots = [['codex', 'codex', 'gpt-6-astra'], ['kimi', 'kimi', 'kimi-code/k3']];
const buildBots = [['gemini', 'antigravity', 'gemini-3.8-flash-high'], ['agy', 'antigravity', 'gemini-4-argon']];
// A forwarded remote reply shows the portrait derived from its Bot ID, so the Build PC Bots use IDs whose derived
// portrait is the one they are given at home (owner-approved presets); the local Research Bot takes another approved one.
const botIdOf = { codex: 'demo-codex', kimi: 'demo-kimi', gemini: 'demo-build-18', agy: 'demo-review-12' };
const avatarOf = { codex: readmeAvatars.codex, kimi: 'mini-octopus', gemini: 'cream-bunny', agy: 'blue-cloud' };
const copy = {
  zh: { studio: '工作室 Mac', build: '构建 PC', group: '1.7.0 发布检查', names: { codex: '统筹助手', kimi: '研究 Bot', gemini: '构建与测试', agy: '代码审阅' },
    question: '1.7.0 可以发布了吗？请各自从自己负责的部分说一句。',
    replies: { codex: '发布说明已定稿，就等构建和审阅的结论。', kimi: '最近的用户反馈里没有新的阻塞问题。', gemini: 'Windows 构建通过，128 项测试全部通过。', agy: '审阅完成，没有阻塞问题；建议补一条升级说明。' } },
  en: { studio: 'Studio Mac', build: 'Build PC', group: 'Release check 1.7.0', names: { codex: 'Coordinator', kimi: 'Research Bot', gemini: 'Build & test', agy: 'Code review' },
    question: 'Is 1.7.0 ready to ship? One line each on your part, please.',
    replies: { codex: 'The release notes are final. Waiting on build and review.', kimi: 'No new blocking issues in recent user feedback.', gemini: 'The Windows build passed, and all 128 tests passed.', agy: 'Review done, nothing blocking. Suggest adding an upgrade note.' } },
  ja: { studio: 'スタジオ Mac', build: 'ビルド PC', group: 'リリースチェック 1.7.0', names: { codex: '統括 Bot', kimi: 'リサーチ Bot', gemini: 'ビルドとテスト', agy: 'コードレビュー' },
    question: '1.7.0 はリリースできますか？それぞれの担当分についてひと言お願いします。',
    replies: { codex: 'リリースノートは確定済み。ビルドとレビューの結果待ちです。', kimi: '最近のユーザーフィードバックに新たなブロッカーはありません。', gemini: 'Windows のビルドが通り、128 件のテストがすべて成功しました。', agy: 'レビュー完了、ブロッカーなし。アップグレードの注意書きを追加しましょう。' } },
};

const locales = readmeLocaleArgs(process.argv.slice(2));
const browser = await chromium.launch({ headless: true });
const animations = [];
try {
  for (const locale of locales) {
    const data = copy[locale], label = (key, ...values) => readmeText(locale, key, ...values);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'tarobird-readme-cross-host-'));
    const studio = await HubServer.start({ stateDir: path.join(temporary, 'studio'), clientDir: path.join(root, 'client/dist') });
    const build = await HubServer.start({ stateDir: path.join(temporary, 'build') });
    const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, deviceScaleFactor: 1.5, locale: readmeBrowserLocale(locale), timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const page = await context.newPage(); page.setDefaultTimeout(20_000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      await studio.profile.update({ name: data.studio, revision: (await studio.profile.read()).revision });
      await build.profile.update({ name: data.build, revision: (await build.profile.read()).revision });
      for (const [hub, bots] of [[studio, studioBots], [build, buildBots]]) for (const [role, engine, model] of bots) {
        await hub.store.db.run('INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES(?,?,?,?,?,1)', [botIdOf[role], data.names[role], 'demo-only', engine, model]);
        await hub.store.db.run('INSERT INTO meta(key,value) VALUES(?,?)', [BOT_AVATAR_DEFAULT_PREFIX + botIdOf[role], avatarOf[role]]);
      }
      // Each Host knows the other as a group peer; Build PC lets Studio Mac's groups reach its two Bots.
      const studioId = messageHostId(studio.auth.publicKey), buildId = messageHostId(build.auth.publicKey);
      studio.crossHostGroups.registerPeer({ hostId: buildId, hostName: data.build, publicKey: build.auth.publicKey, url: build.url });
      build.crossHostGroups.registerPeer({ hostId: studioId, hostName: data.studio, publicKey: studio.auth.publicKey, url: studio.url });
      for (const [role] of buildBots) await build.crossHostGroups.grantPeerBot(studio.auth.publicKey, botIdOf[role]);
      const localIds = studioBots.map(([role]) => botIdOf[role]);
      const group = await studio.store.createConversation('owner', localIds, data.group, 'demo-release-check', { type: 'group' });
      const settings = await studio.store.groupSettings('owner', group.id);
      await studio.store.updateGroup('owner', group.id, { title: group.title, expectedTitle: group.title, botIds: localIds, expectedBotIds: localIds, expectedRevision: settings.revision, policy: { mode: 'parallel', botOrder: localIds, maxRounds: 2 } });
      const members = [];
      for (const [role] of buildBots) members.push(await studio.crossHostGroups.addMember('owner', group.id, { hostId: buildId, botId: botIdOf[role] }));

      await page.goto(studio.url);
      await page.getByLabel(anyReadmeLabel('主机名称')).fill(data.studio);
      await prepareReadmePairing(page, studio); await pairReadmeDevice(page, studio);
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      await readmePreferences(page, locale, 'conversations'); await page.reload();
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      await page.locator('.conversation-row').filter({ has: page.getByText(data.group, { exact: true }) }).click();
      await page.getByRole('heading', { name: data.group, exact: true, level: 1 }).waitFor();
      // The conversation details stay open beside the chat: the member list names each member's Host.
      await page.getByRole('button', { name: label('查看对话详情'), exact: true }).click();
      const roster = page.getByRole('list', { name: label('群组成员'), exact: true });
      await expect(roster.getByRole('listitem')).toHaveCount(4);
      await expect(roster.getByText(data.build, { exact: true })).toHaveCount(2);
      const composer = page.getByRole('textbox', { name: label('消息'), exact: true });
      await composer.waitFor();
      await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].filter(img => img.getClientRects().length).map(img => img.decode().catch(() => {}))); });
      const quiet = async () => { await page.evaluate(() => { document.activeElement instanceof HTMLElement && document.activeElement.blur(); }); await page.mouse.move(0, 0); };
      await quiet(); await page.waitForTimeout(600);
      const main = page.locator('main');
      const accepted = (hub, messageId, botId) => hub.store.db.run("UPDATE deliveries SET status='accepted', dispatched=1 WHERE message_id=? AND bot_id=?", [messageId, botId]);
      let question, inbox = [];
      const motion = await recordReadmeMotion(page, path.join(temporary, 'motion'), path.join(output, `agent-cross-host-demo-${locale}.gif`), async () => {
        await page.waitForTimeout(1200);
        // The owner asks once, from the real composer; parallel replies address every member on both Hosts.
        await composer.click(); await composer.pressSequentially(data.question, { delay: 18 });
        await page.waitForTimeout(400);
        await page.getByRole('button', { name: label('发送消息'), exact: true }).click();
        await quiet();
        await expect.poll(async () => (await studio.crossHostGroups.getState('owner', group.id, false)).questions.map(q => q.status), { timeout: 20_000 }).toEqual(['delivered', 'delivered']);
        question = (await studio.store.db.get("SELECT id FROM messages WHERE conversation_id=? AND author_type='user' ORDER BY created_at DESC LIMIT 1", [group.id])).id;
        inbox = await build.store.db.all('SELECT request_id, delivered_message_id, bot_id, session_id FROM group_mail_inbox ORDER BY received_at');
        expect(inbox.map(row => row.bot_id).sort()).toEqual(buildBots.map(([role]) => botIdOf[role]).sort());
        await page.waitForTimeout(1300);
        // Replies arrive one by one: Studio Mac's own Bots answer here; Build PC's answer on Build PC and are forwarded back.
        const local = async role => {
          await studio.store.publishBotMessage(botIdOf[role], { conversationId: group.id, replyTo: question, status: 'complete', blocks: [{ type: 'text', text: data.replies[role] }] });
          await accepted(studio, question, botIdOf[role]);
          await expect(main.getByText(data.replies[role], { exact: true })).toBeVisible();
        };
        const remote = async role => {
          const row = inbox.find(item => item.bot_id === botIdOf[role]);
          await build.store.publishBotMessage(row.bot_id, { conversationId: row.session_id, replyTo: row.delivered_message_id, status: 'complete', blocks: [{ type: 'text', text: data.replies[role] }] });
          await accepted(build, row.delivered_message_id, row.bot_id);
          await build.crossHostGroups.onBotTurnSettled(row.bot_id, row.delivered_message_id);
          await expect(main.getByText(data.replies[role], { exact: true })).toBeVisible();
        };
        await local('kimi'); await page.waitForTimeout(1300);
        await remote('gemini'); await page.waitForTimeout(1500);
        await remote('agy'); await page.waitForTimeout(1300);
        await local('codex'); await quiet();
        await page.waitForTimeout(2800);
      });
      // The question and all four replies are on screen together at the end.
      const modeBar = await page.getByRole('region', { name: label('群聊方式与讨论状态') }).boundingBox();
      expect((await main.locator('.message.user').filter({ hasText: data.question }).boundingBox()).y).toBeGreaterThanOrEqual(modeBar.y + modeBar.height - 1);
      // The forwarded replies carry Build PC as their source; Studio Mac's own replies do not.
      await expect(main.locator('.bot-message-source')).toHaveCount(2);
      for (const source of await main.locator('.bot-message-source').all()) await expect(source).toContainText(data.build);
      expect((await studio.crossHostGroups.getState('owner', group.id, false)).questions.every(q => q.answerMessageId)).toBe(true);
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.body.innerText)).not.toContain(os.hostname().split('.')[0]);
      animations.push({ ...motion, locale, viewport: page.viewportSize(), scale: 1.5, kind: 'cross-host-group', mode: 'parallel', hosts: [data.studio, data.build], members: [...studioBots.map(([role]) => ({ host: data.studio, bot: data.names[role], avatar: avatarOf[role] })), ...buildBots.map(([role]) => ({ host: data.build, bot: data.names[role], avatar: avatarOf[role] }))],
        ...await readmeAppearance(page), visibleAvatars: await visibleReadmeAvatars(page), forwardedReplies: 2, actions: ['Conversation details open with the member list', 'Type the question in the composer and send', `${data.names.kimi} replies (${data.studio})`, `${data.names.gemini} replies (${data.build}, forwarded)`, `${data.names.agy} replies (${data.build}, forwarded)`, `${data.names.codex} replies (${data.studio})`] });
      console.log(`Captured ${motion.file} (${(motion.bytes / 1048576).toFixed(2)} MiB, ${motion.duration.toFixed(1)} s, ${motion.frames} frames)`);
    } catch (error) {
      await page.screenshot({ path: path.join(os.tmpdir(), `tarobird-readme-cross-host-failure-${locale}.png`) }).catch(() => {});
      console.error(errors); throw error;
    } finally { await context.close(); await build.close(); await studio.close(); await rm(temporary, { recursive: true, force: true }); }
  }
  // A single-locale run keeps the other locales' entries.
  const manifest = path.join(output, 'agent-cross-host-capture.json');
  let previous = [];
  try { previous = JSON.parse(await readFile(manifest, 'utf8')).animations ?? []; } catch {}
  await writeFile(manifest, JSON.stringify({ clientVersion: version, ...provenance, captured: new Date().toISOString(), source: 'Built shared desktop client paired to the disposable "Studio Mac" Hub. A second disposable Hub, "Build PC", is registered as its cross-host group peer through the test-fixture peer registration the App’s e2e tests use (loopback, no private-network routing), and grants Studio Mac’s groups access to two of its Bots. The group uses parallel replies; the question is typed and sent in the real composer and delivered to both Hosts by the Hubs. Bot replies are published through each Hub’s store; Build PC’s replies return through its real group-mail reply forwarding. No model runs.', animations: [...previous.filter(item => !locales.includes(item.locale)), ...animations] }, null, 2) + '\n');
} finally { await browser.close(); }
