// Documentation capture: Bots messaging each other on one computer, seen in the conversation workspace's
// 「Bot 通信」 tab. Real built client and a disposable loopback Hub. Local message directions are granted by the
// App's own one-click row; the Bot-to-Bot request goes through the Hub's real local message path
// (hub.botMessages.local), and Bot replies are published through the Hub store. No model runs.
// Prerequisites: npm run build && npm --prefix client run build
// Usage: node scripts/capture-readme-agent-local.mjs [zh|en|ja ...]
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { BOT_AVATAR_DEFAULT_PREFIX } from '../dist/src/hub/bot-avatar-default.js';
import { networkId } from '../dist/src/hub/private-network.js';
import { networkManifestSchema } from '../dist/src/client-protocol/private-network.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { captureProvenance } from './readme-provenance.mjs';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { anyReadmeLabel, readmeAvatars, readmeBrowserLocale, readmeLocaleArgs, readmePreferences, readmeAppearance, readmeText, visibleReadmeAvatars } from './readme-appearance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'assets/product');
const { version } = JSON.parse(await readFile(path.join(root, 'client/package.json'), 'utf8'));
const provenance = await captureProvenance(root);
const roles = ['codex', 'claude', 'kimi', 'deepseek', 'gemini', 'agy', 'studio'];
const engines = { codex: ['codex', 'gpt-6-astra'], claude: ['claude', 'claude-opus-5-5'], kimi: ['kimi', 'kimi-code/k3'], deepseek: ['deepseek', 'deepseek-chat'], gemini: ['antigravity', 'gemini-3.8-flash-high'], agy: ['antigravity', 'gemini-4-argon'], studio: ['claude', 'claude-opus-5-5'] };
const copy = {
  zh: { host: '工作室 Mac', bots: ['统筹助手', '审阅 Bot', '研究 Bot', '写作 Bot', '设计 Bot', '数据 Bot', '笔记 Bot'], title: '1.7.0 发布说明', thread: '发布说明审阅',
    ask: '起草 1.7.0 的发布说明，写好后请审阅 Bot 检查一遍。', drafting: '正在起草发布说明…', drafted: '初稿写好了。我已请审阅 Bot 检查措辞和遗漏。',
    request: '请检查这份 1.7.0 发布说明草稿：措辞是否清楚，有没有遗漏的新功能。',
    review: '整体清楚。两处建议：「跨主机群组」补一句需要授权；「屏幕控制」漏了 2K/3K 画质。',
    final: '审阅 Bot 看过了：我补上了「跨主机群组需要授权」，并加上屏幕控制的 2K/3K 画质。发布说明可以定稿了。' },
  en: { host: 'Studio Mac', bots: ['Coordinator', 'Review Bot', 'Research Bot', 'Writing Bot', 'Design Bot', 'Data Bot', 'Notes Bot'], title: 'Release notes 1.7.0', thread: 'Release notes review',
    ask: 'Draft the 1.7.0 release notes, then ask the review Bot to check them.', drafting: 'Drafting the release notes…', drafted: 'The first draft is ready. I’ve asked the review Bot to check the wording and gaps.',
    request: 'Please check this 1.7.0 release notes draft: is the wording clear, and is any new feature missing?',
    review: 'Clear overall. Two notes: say that cross-host groups need permission, and add 2K/3K quality to screen control.',
    final: 'The review Bot replied. I added that cross-host groups need permission and listed 2K/3K screen quality. The notes are ready.' },
  ja: { host: 'スタジオ Mac', bots: ['統括 Bot', 'レビュー Bot', 'リサーチ Bot', '執筆 Bot', 'デザイン Bot', 'データ Bot', 'メモ Bot'], title: 'リリースノート 1.7.0', thread: 'リリースノートのレビュー',
    ask: '1.7.0 のリリースノートを下書きして、レビュー Bot に確認してもらってください。', drafting: 'リリースノートを下書きしています…', drafted: '下書きができました。言い回しと抜けの確認をレビュー Bot に頼みました。',
    request: 'この 1.7.0 リリースノートの下書きを確認してください。言い回しはわかりやすいか、抜けている新機能はないか。',
    review: '全体的にわかりやすいです。2 点：クロスホストグループには許可が必要と一言添えること、リモート画面に 2K/3K 画質を追加すること。',
    final: 'レビュー Bot から返信がありました。クロスホストグループに許可が必要なことと、リモート画面の 2K/3K 画質を追記しました。リリースノートは仕上がりです。' },
};

// Same sampling and encoding as readme-motion.mjs (8 fps, 1248 px content, 16 px margin), plus `idle(fn)`: while
// fn waits for the App's own periodic refresh, no frames are taken, so the GIF skips that unchanged wait.
async function recordWithIdleCuts(page, clip, directory, file, actions) {
  await mkdir(directory, { recursive: true });
  const frames = []; let stopped = false, paused = false, cut = 0;
  const recording = (async () => {
    while (!stopped) {
      if (!paused) {
        const name = `frame-${String(frames.length).padStart(5, '0')}.png`, at = Date.now() - cut;
        await page.screenshot({ path: path.join(directory, name), animations: 'allow', clip });
        frames.push({ name, at });
      }
      await new Promise(resolve => setTimeout(resolve, 125));
    }
  })();
  const idle = async fn => { paused = true; const start = Date.now(); try { await fn(); } finally { cut += Date.now() - start; paused = false; } };
  try { await actions(idle); } finally { stopped = true; await recording; }
  const end = Date.now() - cut;
  await writeFile(path.join(directory, 'frames.txt'), frames.map((frame, i) => `file '${frame.name}'\nduration ${((frames[i + 1]?.at ?? end) - frame.at) / 1000}`).join('\n') + `\nfile '${frames.at(-1).name}'\n`);
  const run = args => promisify(execFile)('ffmpeg', ['-y', '-v', 'error', ...args], { cwd: directory, maxBuffer: 10 * 1024 * 1024 });
  const input = ['-f', 'concat', '-safe', '0', '-i', 'frames.txt'];
  await run([...input, '-vf', 'fps=8,scale=1248:-2:flags=lanczos,pad=1280:ih+32:16:16:color=0xf3f2f0,palettegen=max_colors=192:stats_mode=diff', 'palette.png']);
  await run([...input, '-i', 'palette.png', '-lavfi', 'fps=8,scale=1248:-2:flags=lanczos,pad=1280:ih+32:16:16:color=0xf3f2f0[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', '-loop', '0', file]);
  const bytes = await readFile(file);
  return { file: path.basename(file), frames: frames.length, duration: (end - frames[0].at) / 1000, idleCutSeconds: cut / 1000, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

const locales = readmeLocaleArgs(process.argv.slice(2));
const browser = await chromium.launch({ headless: true });
const animations = [];
try {
  for (const locale of locales) {
    const data = copy[locale], label = (key, ...values) => readmeText(locale, key, ...values);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'tarobird-readme-agent-local-'));
    const hub = await HubServer.start({ stateDir: path.join(temporary, 'hub'), clientDir: path.join(root, 'client/dist'),
      hostResourcesSampler: async () => [{ pid: process.pid, ppid: 1, cpuPercent: 1.6, memoryBytes: 204 * 2 ** 20, name: 'TaroBird' }] });
    const context = await browser.newContext({ viewport: { width: 1240, height: 680 }, deviceScaleFactor: 1.5, locale: readmeBrowserLocale(locale), timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const page = await context.newPage(); page.setDefaultTimeout(20_000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      await hub.profile.update({ name: data.host, revision: (await hub.profile.read()).revision });
      const ids = roles.map(role => `demo-${role}`), [coordinator, reviewer] = ids;
      for (const [i, role] of roles.entries()) {
        await hub.store.db.run('INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES(?,?,?,?,?,1)', [ids[i], data.bots[i], 'demo-only', ...engines[role]]);
        await hub.store.db.run('INSERT INTO meta(key,value) VALUES(?,?)', [BOT_AVATAR_DEFAULT_PREFIX + ids[i], readmeAvatars[role]]);
      }
      // This Host as the only member of its own private network, as in the App's workspace tests.
      const nonce = randomBytes(32).toString('base64url');
      const manifest = networkManifestSchema.parse({ v: 2, id: networkId(hub.auth.publicKey, nonce), name: 'Documentation network', authorityKey: hub.auth.publicKey, genesisNonce: nonce, revision: 1,
        hosts: [{ publicKey: hub.auth.publicKey, name: data.host, routes: [], protocol: 2, state: 'active', revoked: false }], devices: [], revokedMembers: [], blockedBindings: [] });
      await hub.store.db.run("INSERT INTO meta(key,value) VALUES('private-network:v1',?)", [JSON.stringify({ v: 1, routes: [], membership: { manifest, signature: hub.auth.signNetworkManifest(manifest) }, imported: {}, revokedMembers: [], revokedHosts: [], retiredNetworks: [], admissions: [], peers: [], proofs: [], intents: {}, lastSyncedAt: Date.now(), waiting: false })]);
      for (const [i, id] of ids.slice(1).entries()) await hub.store.createConversation('owner', [id], data.bots[i + 1], `demo-direct-${i}`);
      const chat = await hub.store.createConversation('owner', [coordinator], data.title, 'demo-release-notes');
      // The owner's request is with the coordinator, which is working on it.
      const ask = (await hub.store.sendMessage('owner', { conversationId: chat.id, clientMsgId: 'demo-ask', text: data.ask, attachments: [] })).message;
      await hub.store.db.run('UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?', [ask.id, coordinator]);
      const draft = await hub.store.publishBotMessage(coordinator, { conversationId: chat.id, replyTo: ask.id, status: 'streaming', blocks: [{ type: 'text', text: data.drafting }] });

      await page.goto(hub.url);
      await page.getByLabel(anyReadmeLabel('主机名称')).fill(data.host);
      await prepareReadmePairing(page, hub); await pairReadmeDevice(page, hub);
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      await readmePreferences(page, locale, 'conversations'); await page.reload();
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      await page.locator('.conversation-row').filter({ has: page.getByText(data.title, { exact: true }) }).click();
      await page.getByRole('heading', { name: data.title, exact: true, level: 1 }).waitFor();
      await page.getByRole('button', { name: label('会话工作区'), exact: true }).click();
      const rail = page.locator('aside.conversation-workspace-rail');
      await rail.getByRole('tab', { name: new RegExp(label('Bot 通信')) }).click();
      const mesh = rail.locator('.workspace-mesh-row'), card = rail.locator('.workspace-comm-card');
      await expect(mesh).toContainText(label('本机所有 Bot 相互通信'));
      await expect(mesh).toContainText(label('本机 {0} 个 Bot · 已开通 {1}/{2} 条授权', 7, 0, 42));
      await expect(card).toHaveCount(0);
      const quiet = async () => { await page.evaluate(() => { document.activeElement instanceof HTMLElement && document.activeElement.blur(); }); await page.mouse.move(0, 0); };
      await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].filter(img => img.getClientRects().length).map(img => img.decode().catch(() => {}))); });
      await quiet(); await page.waitForTimeout(600);
      const status = text => expect(card.locator('.workspace-comm-status')).toHaveText(text, { timeout: 30_000 });
      // Frame the conversation and its workspace (everything right of the sidebar) so the rail stays readable.
      const side = await page.locator('.host-workspace:not([hidden]) .app-shell > .sidebar').boundingBox(), viewport = page.viewportSize();
      const clip = { x: Math.round(side.x + side.width), y: 0, width: viewport.width - Math.round(side.x + side.width), height: viewport.height };
      let sent, target;
      const motion = await recordWithIdleCuts(page, clip, path.join(temporary, 'motion'), path.join(output, `agent-local-demo-${locale}.gif`), async idle => {
        await page.waitForTimeout(1300);
        // 1. The App's one-click row allows every direction between this Host's Bots.
        await mesh.getByRole('button', { name: label('一键开通'), exact: true }).click();
        await expect(rail.locator('.workspace-mesh-row.is-done')).toContainText(label('本机所有 Bot 已相互通信'));
        await expect(rail.locator('.workspace-mesh-feedback')).toHaveText(label('已开通：本机 {0} 个 Bot 可以相互发消息。', 7));
        await quiet(); await page.waitForTimeout(1600);
        // 2. The coordinator asks the review Bot, through the Hub's local Bot-message path, and says so in the chat.
        //    It names the new conversation (the resolve option the Bot CLI offers); the Hub's default name is Chinese only.
        const guard = async () => undefined;
        target = await hub.botMessages.local({ operation: 'resolve', host: data.host, bot: reviewer, requestId: randomUUID(), contextMessage: ask.id, data: { newConversation: data.thread } }, coordinator, guard);
        sent = await hub.botMessages.local({ operation: 'send', host: data.host, bot: reviewer, conversation: target.conversationId, requestId: 'demo-review-request', contextMessage: ask.id, data: { text: data.request } }, coordinator, guard);
        await hub.store.publishBotMessage(coordinator, { id: draft.id, conversationId: chat.id, replyTo: ask.id, status: 'complete', blocks: [{ type: 'text', text: data.drafted }] });
        await expect(card).toHaveCount(1);
        await expect(card).toContainText(data.request);
        await page.waitForTimeout(1900);
        // 3. The review Bot picks it up (its delivery is dispatched); the rail notices on its next refresh.
        await hub.store.db.run('UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?', [sent.messageId, reviewer]);
        await idle(() => status(label('正在处理')));
        await page.waitForTimeout(1700);
        // 4. Its reply comes back.
        await hub.store.publishBotMessage(reviewer, { conversationId: target.conversationId, replyTo: sent.messageId, status: 'complete', blocks: [{ type: 'text', text: data.review }] });
        await hub.store.db.run("UPDATE deliveries SET status='accepted' WHERE message_id=? AND bot_id=?", [sent.messageId, reviewer]);
        await idle(() => status(label('已回复')));
        await page.waitForTimeout(1200);
        await card.getByRole('button', { name: label('展开详情'), exact: true }).click();
        await expect(card.locator('.workspace-comm-expanded')).toContainText(label('对方回的话'));
        await expect(card.locator('.workspace-comm-expanded')).toContainText(data.review);
        await expect(card.locator('.workspace-comm-expanded')).toContainText(data.thread);
        await quiet(); await page.waitForTimeout(2200);
        // 5. The coordinator uses the result in its own conversation.
        await hub.store.publishBotMessage(coordinator, { conversationId: chat.id, replyTo: ask.id, status: 'complete', blocks: [{ type: 'text', text: data.final }] });
        await hub.store.db.run("UPDATE deliveries SET status='accepted' WHERE message_id=? AND bot_id=?", [ask.id, coordinator]);
        await expect(page.locator('main').getByText(data.final, { exact: true })).toBeVisible();
        await page.waitForTimeout(2600);
      });
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.body.innerText)).not.toContain(os.hostname().split('.')[0]);
      animations.push({ ...motion, locale, viewport: page.viewportSize(), clip, scale: 1.5, host: data.host, bots: data.bots, avatars: readmeAvatars, ...await readmeAppearance(page), visibleAvatars: await visibleReadmeAvatars(page),
        grants: (await hub.botMessages.readGrants('owner', async () => {})).grants.length,
        actions: [label('一键开通'), `${data.bots[0]} → ${data.bots[1]}: ${label('排队等回复')}`, label('正在处理'), label('已回复'), `${label('展开详情')} · ${label('对方回的话')}`, `${data.bots[0]}: final message`] });
      console.log(`Captured ${motion.file} (${(motion.bytes / 1048576).toFixed(2)} MiB, ${motion.duration.toFixed(1)} s, ${motion.frames} frames, ${motion.idleCutSeconds.toFixed(1)} s of refresh waits cut)`);
    } catch (error) {
      await page.screenshot({ path: path.join(os.tmpdir(), `tarobird-readme-agent-local-failure-${locale}.png`) }).catch(() => {});
      console.error(errors); throw error;
    } finally { await context.close(); await hub.close(); await rm(temporary, { recursive: true, force: true }); }
  }
  // A single-locale run keeps the other locales' entries.
  const manifest = path.join(output, 'agent-local-capture.json');
  let previous = [];
  try { previous = JSON.parse(await readFile(manifest, 'utf8')).animations ?? []; } catch {}
  await writeFile(manifest, JSON.stringify({ clientVersion: version, ...provenance, captured: new Date().toISOString(), source: 'Built shared desktop client and a disposable loopback Hub with the seven README demo Bots. Local grants are made by clicking the App’s one-click row; the Bot-to-Bot request uses the Hub’s real local message path (hub.botMessages.local) in the coordinator’s active turn; Bot replies and delivery states are written through the Hub store. No model runs. While the rail waits for its own periodic refresh, no frames are recorded (idleCutSeconds per GIF).', animations: [...previous.filter(item => !locales.includes(item.locale)), ...animations] }, null, 2) + '\n');
} finally { await browser.close(); }
