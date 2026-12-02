// Documentation capture: the conversation workspace beside a chat, framed as two rail states side by side.
// Real built shared client and a disposable loopback Hub. The Codex Bot is attached through the real Gateway
// with a documentation bridge that reports fixed context and quota readings and never runs a model.
// Prerequisites: npm run build && npm --prefix client run build
// Usage: node scripts/capture-readme-workspace-rail.mjs [zh|en|ja ...]
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { RunJournal } from '../dist/src/hub/run-journal.js';
import { hashSecret } from '../dist/src/hub/auth.js';
import { attachGateway } from '../dist/src/gateway/service.js';
import { createCoreServiceRuntime } from '../dist/src/core/runtime.js';
import { BOT_AVATAR_DEFAULT_PREFIX } from '../dist/src/hub/bot-avatar-default.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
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
// The seven README demo Bots; Codex (the fox) is the one in this chat and runs through the Gateway.
const demoBots = [
  ['codex', 'Codex', 'codex', 'gpt-6.1-sol'], ['claude', 'Claude', 'claude', 'claude-opus-5-5'], ['kimi', 'Kimi', 'kimi', 'kimi-code/k3'],
  ['deepseek', 'DeepSeek', 'deepseek', 'deepseek-chat'], ['gemini', 'Gemini', 'antigravity', 'gemini-3.8-flash-high'],
  ['agy', 'Antigravity', 'antigravity', 'gemini-4-argon'], ['studio', 'Claude · Studio', 'claude', 'claude-opus-5-5'],
];
const copy = {
  zh: { host: '工作室 Mac', title: '筛选面板改进', others: ['发布说明', '用户访谈', '周报整理', '视觉方向', '数据看板', '阅读笔记'],
    ask: '给筛选面板加上空状态和结果计数，顺便补上测试。', done: '已加上空状态和结果计数，并补了 3 条测试。改动见下方「本轮改动」。',
    next: '空结果时的提示语再友好一点。', working: '正在调整空结果的提示语…', notes: '筛选面板验收清单.md' },
  en: { host: 'Studio Mac', title: 'Filter panel update', others: ['Release notes', 'User interviews', 'Weekly report', 'Visual direction', 'Data dashboard', 'Reading notes'],
    ask: 'Add an empty state and a result count to the filter panel, with tests.', done: 'Added the empty state and the result count, plus three tests. See the changes below.',
    next: 'Make the empty-result message a little friendlier.', working: 'Rewording the empty-result message…', notes: 'filter-panel-checklist.md' },
  ja: { host: 'スタジオ Mac', title: 'フィルターパネルの改善', others: ['リリースノート', 'ユーザーインタビュー', '週報', 'ビジュアルの方向性', 'データダッシュボード', '読書メモ'],
    ask: 'フィルターパネルに空の状態と結果の件数を追加して、テストも書いてください。', done: '空の状態と結果の件数を追加し、テストを 3 件書きました。変更は下の「この実行での変更」で確認できます。',
    next: '結果が空のときのメッセージを、もう少しやさしくしてください。', working: '空の結果のメッセージを調整しています…', notes: 'フィルターパネル確認リスト.md' },
};
// Fixed engine readings: 62% of the context window and 80% of the tighter quota window left.
function quota() {
  const now = Date.now(), at = new Date(now).toISOString(), expiresAt = new Date(now + 3_600_000).toISOString();
  const windows = [['primary', 'Primary', 20, 18_000, 2], ['secondary', 'Secondary', 10, 604_800, 120]].map(([id, label, used, period, hours]) => ({ id, label, metric: 'percent', usedPercent: used,
    availability: 'unknown', observedAt: at, expiresAt, periodSeconds: period, resetsAt: new Date(now + hours * 3_600_000).toISOString() }));
  return { authMode: 'subscription', capability: { mode: 'active' }, state: 'ready', availability: 'unknown', observedAt: at, lastAttemptAt: at, constraints: [], help: 'codex_usage',
    pools: [{ id: 'codex', label: 'Codex', sharing: 'unspecified', availability: 'unknown', balances: [], constraints: [], windows }] };
}
const diff = lines => lines.join('\n');
const changes = [
  { path: 'src/FilterPanel.tsx', diff: diff(['@@ -8,9 +8,18 @@ export function FilterPanel({ items, query }) {', '-  const visible = items;', '-  return <List items={items} />;', '-  // TODO: empty state', '+  const visible = items.filter(item => item.label.includes(query.trim()));', '+  if (!visible.length) return <EmptyState query={query} />;', '+  return (', '+    <section className="results">', '+      <ResultCount value={visible.length} />', '+      <List items={visible} />', '+    </section>', '+  );', '+}', '+', '+function EmptyState({ query }) {', '+  return <p className="results-empty">{query}</p>;']) },
  { path: 'src/filter.css', diff: diff(['@@ -1,2 +1,5 @@', '-.results { padding: 8px; }', '+.results { padding: 12px; }', '+.results-empty { min-height: 80px; }', '+.results-empty { color: var(--muted); }', '+.result-count { font-variant-numeric: tabular-nums; }']) },
  { path: 'src/FilterPanel.test.tsx', diff: diff(['@@ -0,0 +1,9 @@', '+test("shows a count", () => {', '+  render(<FilterPanel items={sample} query="" />);', '+  expect(screen.getByText("3")).toBeVisible();', '+});', '+test("shows the empty state", () => {', '+  render(<FilterPanel items={sample} query="zzz" />);', '+  expect(screen.getByRole("status")).toBeVisible();', '+});']) },
];

const locales = readmeLocaleArgs(process.argv.slice(2));
const browser = await chromium.launch({ headless: true });
const images = [];
try {
  for (const locale of locales) {
    const data = copy[locale], label = (key, ...values) => readmeText(locale, key, ...values);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'tarobird-readme-rail-'));
    // A fixed, fictional resource reading for the Hub process instead of this machine's live load.
    const hub = await HubServer.start({ stateDir: path.join(temporary, 'hub'), clientDir: path.join(root, 'client/dist'),
      hostResourcesSampler: async () => [{ pid: process.pid, ppid: 1, cpuPercent: 1.8, memoryBytes: 212 * 2 ** 20, name: 'TaroBird' }] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, locale: readmeBrowserLocale(locale), timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const page = await context.newPage(); page.setDefaultTimeout(20_000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    let gateway;
    try {
      await hub.profile.update({ name: data.host, revision: (await hub.profile.read()).revision });
      const ids = demoBots.map(([role]) => `demo-${role}`), secret = randomBytes(32).toString('base64url');
      for (const [i, [role, name, engine, model]] of demoBots.entries()) {
        if (i === 0) await hub.store.db.run('INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)', [ids[i], name, hashSecret(secret)]);
        else await hub.store.db.run('INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES(?,?,?,?,?,1)', [ids[i], name, 'demo-only', engine, model]);
        await hub.store.db.run('INSERT INTO meta(key,value) VALUES(?,?)', [BOT_AVATAR_DEFAULT_PREFIX + ids[i], readmeAvatars[role]]);
      }
      const others = [];
      for (const [i, title] of data.others.entries()) others.push(await hub.store.createConversation('owner', [ids[i + 1]], title, `demo-other-${i}`));
      const chat = await hub.store.createConversation('owner', [ids[0]], data.title, 'demo-filter-chat');
      // Turn 1: a finished run that edited three files, recorded in the Hub's run journal.
      const ask = (await hub.store.sendMessage('owner', { conversationId: chat.id, clientMsgId: 'demo-ask', text: data.ask, attachments: [] })).message;
      const runId = 'demo-filter-run', end = Date.now() - 90_000, start = end - 140_000;
      const count = sign => changes.reduce((total, change) => total + change.diff.split('\n').filter(line => line.startsWith(sign) && !line.startsWith(sign.repeat(3))).length, 0);
      const additions = count('+'), deletions = count('-');
      const notes = Buffer.from('# Filter panel\n- [x] Empty state\n- [x] Result count\n- [x] Tests\n');
      const attachmentId = await hub.attachments.importForBot(ids[0], { conversationId: chat.id, name: data.notes, mime: 'text/markdown', size: notes.length, sha256: createHash('sha256').update(notes).digest('hex') }, notes);
      const reply = await hub.store.publishBotMessage(ids[0], { conversationId: chat.id, replyTo: ask.id, status: 'complete', blocks: [
        { type: 'text', text: data.done },
        { type: 'card', elements: [], extra: { nativeRun: { version: 1, id: runId, revision: 3, phase: 'done', startedAt: start, updatedAt: end, endedAt: end, count: 3, completed: 3, failed: 0, truncated: false, model: 'gpt-6.1-sol' },
          runChanges: { v: 1, runId, revision: 3, files: 3, edits: 3, additions, deletions, unavailable: 0, partial: false, childEdits: 0 } } },
        { type: 'file', attachmentId, name: data.notes, size: notes.length, mime: 'text/markdown' },
      ] });
      await new RunJournal(hub.store).write(ids[0], { conversationId: chat.id, messageId: reply.id, runId, entries: changes.map((change, i) => ({
        seq: i + 1, revision: i + 1, kind: 'tool', status: 'done', at: start + i * 40_000, endedAt: start + i * 40_000 + 20_000, name: 'edit_file', changes: [change] })) });
      await hub.store.db.run("UPDATE deliveries SET status='accepted', dispatched=1 WHERE message_id=?", [ask.id]);
      await hub.store.markRead('owner', chat.id, Number.MAX_SAFE_INTEGER);
      for (const other of others) await hub.store.markRead('owner', other.id, Number.MAX_SAFE_INTEGER);
      // The real Gateway, with a documentation bridge: readings only; a turn it is given waits until teardown.
      const stateDir = path.join(temporary, 'codex'); await mkdir(stateDir, { recursive: true });
      await writeFile(path.join(stateDir, 'config.json'), JSON.stringify({ engine: 'codex', model: 'gpt-6.1-sol', effort: 'high', approvalMode: 'full-auto', locale: locale === 'ja' ? 'en' : locale }));
      let release; const held = new Promise(resolve => { release = resolve; });
      gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace('http', 'ws') + '/instance', secret, botId: ids[0], engine: 'codex', model: 'gpt-6.1-sol', effort: 'high', runtime: createCoreServiceRuntime(), bridge: {
        handleAuthorizedMessage: async () => { await held; return { text: '' }; },
        getContextUsage: async () => ({ pressureTokens: 76_000, contextWindow: 200_000, autoCompactTokens: 168_000 }),
        readAccountQuota: async () => ({ revision: 'documentation', snapshot: quota() }),
      } });
      gateway.release = release;

      // 1.7.0 shows the rail's permission chip with the Host's untranslated (Chinese) label in every App language,
      // so this capture leaves that one reading unanswered; the chip is then absent, as when it cannot be read.
      await page.route('**/api/bots/*/permissions', route => route.fulfill({ status: 503, json: { error: 'documentation_capture' } }));
      await page.goto(hub.url);
      await page.getByLabel(anyReadmeLabel('主机名称')).fill(data.host);
      await prepareReadmePairing(page, hub);
      await pairReadmeDevice(page, hub);
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      await readmePreferences(page, locale, 'conversations'); await page.reload();
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      await page.locator('.conversation-row').filter({ has: page.getByText(data.title, { exact: true }) }).click();
      await page.getByRole('heading', { name: data.title, exact: true, level: 1 }).waitFor();
      // Turn 2: the follow-up goes to the Bot through the real Gateway, which shows its own live run while the
      // documentation bridge holds the turn open. No text is invented for it.
      await hub.store.sendMessage('owner', { conversationId: chat.id, clientMsgId: 'demo-next', text: data.next, attachments: [] });
      const trigger = page.getByRole('button', { name: label('会话工作区'), exact: true });
      await trigger.click();
      const rail = page.locator('aside.conversation-workspace-rail');
      await rail.waitFor();
      const env = rail.locator('.workspace-env-card');
      await expect(env.getByRole('meter', { name: label('上下文窗口'), exact: true })).toHaveAttribute('aria-valuenow', '62');
      await expect(env.locator('.workspace-quota-row').getByRole('meter')).toHaveAttribute('aria-valuenow', '80');
      await expect(rail.locator('.workspace-replying-row')).toContainText(data.next);
      const names = rail.locator('.workspace-diff-row .workspace-diff-name');
      await expect(names).toHaveText(changes.map(change => change.path.split('/').at(-1)));
      await expect(rail.locator('.workspace-diff-row .workspace-diff-summary-counts')).toHaveText(`+${additions}-${deletions}`);
      await expect(page.locator('.resources-footer-metrics')).toContainText('1.8%');
      await expect(env.locator('.workspace-chip.is-accent')).toHaveCount(0);
      const settle = async () => {
        await page.evaluate(async () => { document.activeElement instanceof HTMLElement && document.activeElement.blur(); await document.fonts.ready;
          await Promise.all([...document.images].filter(img => img.getClientRects().length).map(img => img.decode().catch(() => {}))); });
        await page.mouse.move(0, 0); await page.waitForTimeout(300);
      };
      await settle();
      expect(await page.evaluate(() => document.body.innerText)).not.toContain(os.hostname().split('.')[0]);
      expect(await rail.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      expect(await rail.locator('.workspace-body').evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      const overview = await page.screenshot({ animations: 'disabled' });
      const appearance = await readmeAppearance(page), avatars = await visibleReadmeAvatars(page);
      expect(avatars.sort()).toEqual(Object.values(readmeAvatars).sort());
      await rail.getByRole('tab', { name: new RegExp(`^${label('文件')}`) }).click();
      await expect(rail.getByRole('button', { name: new RegExp(`^${label('代码改动')}`) })).toBeVisible();
      await expect(names).toHaveText(changes.map(change => change.path.split('/').at(-1)));
      await expect(rail).toContainText(data.notes);
      await settle();
      expect(await rail.locator('.workspace-body').evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      const files = await rail.screenshot({ animations: 'disabled' }), railBox = await rail.boundingBox();
      expect(errors).toEqual([]);

      // Layout only: both unmodified captures side by side at the same scale, framed like the other README views.
      const file = `workspace-rail-${locale}.png`, frame = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 });
      try {
        const viewport = page.viewportSize(), gap = 28, inner = 1536, scale = (inner - gap) / (viewport.width + railBox.width);
        const height = Math.round(viewport.height * scale), font = (await readFile(path.join(root, 'assets/product/fonts/IBMPlexMono-Regular.ttf'))).toString('base64');
        await frame.setViewportSize({ width: 1600, height: height + 138 });
        await frame.setContent(`<!doctype html><meta charset="utf-8"><style>@font-face{font-family:Mono;src:url(data:font/ttf;base64,${font})}
          *{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden}body{padding:28px 32px 32px;background:#f3f2f0;color:#81776f}
          header{font:13px -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:1.6px;height:44px;padding-top:4px}
          main{display:flex;gap:${gap}px;align-items:flex-start}figure{margin:0}figcaption{font:13px Mono,${locale === 'ja' ? '"Hiragino Sans",' : ''}"PingFang SC",sans-serif;letter-spacing:1px;color:#666;height:34px}
          figcaption b{font-weight:400;color:#999;margin-right:10px}img{display:block;height:${height}px;width:auto;border-radius:12px;outline:1px solid #ddd9d4;box-shadow:0 8px 24px #00000008}
          </style><header>TAROBIRD / CONVERSATION WORKSPACE</header><main><figure><figcaption><b>01</b></figcaption><img></figure><figure><figcaption><b>02</b></figcaption><img></figure></main>`);
        const captions = [label('总览'), label('文件')];
        for (const [i, bytes] of [overview, files].entries()) {
          await frame.locator('figcaption').nth(i).evaluate((node, text) => node.append(text), captions[i]);
          await frame.locator('img').nth(i).evaluate(async (node, value) => { node.src = value; await node.decode(); }, `data:image/png;base64,${bytes.toString('base64')}`);
        }
        await frame.evaluate(() => document.fonts.ready);
        expect(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.images].every(img => img.getBoundingClientRect().right <= innerWidth - 30))).toBe(true);
        await frame.screenshot({ path: path.join(output, file), animations: 'disabled' });
      } finally { await frame.close(); }
      images.push({ file, locale, kind: 'framed-composite', panels: [{ tab: label('总览'), capture: 'full window', viewport: page.viewportSize() }, { tab: label('文件'), capture: 'workspace rail', bounds: railBox }], scale: 2,
        ...appearance, visibleAvatars: avatars, readings: { contextLeftPercent: 62, quotaLeftPercent: 80, resourcesFixture: true, permissionChip: 'not read (untranslated label in 1.7.0)' }, runChanges: { files: changes.length, additions, deletions },
        sha256: createHash('sha256').update(await readFile(path.join(output, file))).digest('hex') });
      console.log(`Captured ${file}`);
    } finally { gateway?.release?.(); await gateway?.disconnect?.(); await context.close(); await hub.close(); await rm(temporary, { recursive: true, force: true }); }
  }
  // A single-locale run keeps the other locales' entries.
  const manifest = path.join(output, 'workspace-rail-capture.json');
  let previous = [];
  try { previous = JSON.parse(await readFile(manifest, 'utf8')).images ?? []; } catch {}
  images.unshift(...previous.filter(image => !locales.includes(image.locale)));
  await writeFile(manifest, JSON.stringify({ clientVersion: version, ...provenance, captured: new Date().toISOString(), source: 'Built shared desktop client; disposable loopback Hub; synthetic conversations, run journal and attachment. The Codex Bot is connected through the real Gateway with a documentation bridge: fixed context (76k of 200k) and quota readings, and a follow-up turn that is held open so the live run is real but no model runs. Host resource reading is a fixed fixture. The Bot permission read is left unanswered because 1.7.0 shows that chip untranslated in English and Japanese; the rail then omits the chip. Two captures framed side by side without redrawing controls.', images }, null, 2) + '\n');
} finally { await browser.close(); }
