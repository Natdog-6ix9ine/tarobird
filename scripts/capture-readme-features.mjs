// Documentation captures: actual built UI, isolated Hub, synthetic data, no model.
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { HubVoiceSettings } from '../dist/src/hub/voice-settings.js';
import { QwenAsrSetup } from '../dist/src/runtime/qwen-asr-setup.js';
import { widgetBlock } from '../dist/src/client-protocol/widget.js';
import { parseRecordedPatch } from '../dist/src/core/recorded-diff.js';
import { BOT_AVATAR_DEFAULT_PREFIX } from '../dist/src/hub/bot-avatar-default.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { captureProvenance } from './readme-provenance.mjs';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { readmeAvatars, readmeBrowserLocale, readmeLocaleArgs, readmePreferences, readmeAppearance, readmeText, visibleReadmeAvatars } from './readme-appearance.mjs';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'assets/product');
const { version } = JSON.parse(await readFile(path.join(root, 'client/package.json'), 'utf8'));
const provenance = await captureProvenance(root);
const copy = {
  zh: { host: '示例工作室', group: '产品评议组', visual: '本周交付', review: '审阅筛选器',
    question: '下一版先做什么？请从实现、体验和研究三个角度给出建议。',
    replies: ['**先把核心流程做顺。**\n\n建议先完善筛选与空状态，再补充新入口。改动小，也更容易验证。', '**让用户一眼看懂状态。**\n\n保留一个主要操作，用清晰文字解释当前结果；筛选后仍能看到已选条件。', '**把验收写进方案。**\n\n用三种场景检查：首次打开、筛选无结果、返回后继续。每项都能独立验证。'],
    reportTitle: '交付节奏与每日明细', reportSummary: '示例数据：6 天共 29 项，10 月 20 日交付最多。',
    note: '这里加一个空值处理，避免筛选条件缺失时报错。',
    change: '已补上筛选条件和空状态，可逐行查看并批注。',
  },
  en: { host: 'Example studio', group: 'Product review', visual: 'Weekly delivery', review: 'Review the filter',
    question: 'What should we build next? Review the plan from engineering, design and research perspectives.',
    replies: ['**Make the core flow work well first.**\n\nStart with filters and empty states before adding another entry point. The scope is small and easy to verify.', '**Make the current state obvious.**\n\nKeep one primary action and explain the result clearly. Selected filters should stay visible.', '**Include acceptance in the plan.**\n\nCheck first use, an empty result and returning to continue. Each case can be verified independently.'],
    reportTitle: 'Delivery trends and daily details', reportSummary: 'Example data: 29 items over six days; October 20 had the most deliveries.',
    note: 'Handle a missing value here so an empty filter cannot throw.',
    change: 'Added filtering and an empty state. Review the saved changes and leave a note.',
  },
  ja: { host: 'サンプルスタジオ', group: 'プロダクトレビュー', visual: '今週の納品', review: 'フィルターのレビュー',
    question: '次に何を作るべきでしょうか？エンジニアリング、デザイン、リサーチの 3 つの視点から計画を見てください。',
    replies: ['**まずはコアの流れを整えましょう。**\n\n新しい入口を増やす前に、フィルターと空の状態から手をつけます。範囲が小さく、検証もしやすいです。', '**今の状態をひと目でわかるように。**\n\n主な操作は 1 つに絞り、結果をわかりやすく説明します。選んだフィルターは表示したままにしましょう。', '**受け入れ基準を計画に含めましょう。**\n\n初回利用、結果が空の場合、戻って続きをする場合の 3 つを確認します。それぞれ個別に検証できます。'],
    reportTitle: '納品の推移と日別の内訳', reportSummary: 'サンプルデータ：6 日間で計 29 件、10 月 20 日の納品が最多でした。',
    note: 'ここで値の欠落を処理して、フィルターが空でもエラーにならないようにしましょう。',
    change: 'フィルターと空の状態を追加しました。保存された変更を確認して、コメントを残してください。',
  },
};

// Example report copy; the detail line is prefix + day + dayEnd + experience
// count + middle + reliability count + totalLabel + total + end.
const report = {
  zh: { lead: '20 日交付最多，后半周比前半周增长 23%。', range: '10 月 16–21 日 · 29 项 · 示例数据', aria: '每日交付数量', day: '日', choose: '选择日期，查看两类交付明细。',
    detail: ['10月', '日：体验 ', ' 项 · 可靠性 ', ' 项 · 合计 ', ''], first: '10月16日：体验 2 项 · 可靠性 1 项 · 合计 3', peak: '10月20日：体验 3 项 · 可靠性 5 项 · 合计 8' },
  en: { lead: 'Delivery peaked on Oct 20; the second half grew 23%.', range: 'Oct 16–21 · 29 items · Example data', aria: 'Daily deliveries', day: '', choose: 'Choose a day to see the delivery breakdown.',
    detail: ['Oct ', ': Experience ', ' · Reliability ', ' · Total ', ''], first: 'Oct 16: Experience 2 · Reliability 1 · Total 3', peak: 'Oct 20: Experience 3 · Reliability 5 · Total 8' },
  ja: { lead: '納品は 10 月 20 日が最多。後半は前半より 23% 増えました。', range: '10 月 16〜21 日 · 29 件 · サンプルデータ', aria: '日別の納品数', day: '日', choose: '日付を選ぶと、納品の内訳を表示します。',
    detail: ['10月', '日：体験 ', ' 件 · 信頼性 ', ' 件 · 合計 ', ' 件'], first: '10月16日：体験 2 件 · 信頼性 1 件 · 合計 3 件', peak: '10月20日：体験 3 件 · 信頼性 5 件 · 合計 8 件' },
};

function reportHTML(locale) {
  const r = report[locale], [prefix, dayEnd, middle, totalLabel, end] = r.detail;
  const data = [3, 4, 6, 3, 8, 5];
  return `<section><style>.days{display:flex;gap:6px;flex-wrap:wrap;margin:12px 0}.days button{padding:6px 10px;font:inherit;border:1px solid var(--border);border-radius:6px;background:var(--surface);color:var(--text)}.days button[aria-pressed=true]{border-color:var(--accent);background:var(--accent-soft)}.days button:focus-visible{outline:2px solid var(--accent)}svg{display:block;width:100%;height:auto}svg text{font:13px var(--font-body);fill:var(--muted)}#detail{margin:0;padding:12px;background:var(--card);border-radius:8px}</style>
  <p style="margin:0 0 5px">${r.lead}</p>
  <p class="muted" style="margin:0 0 12px;font-size:.9rem">${r.range}</p>
  <svg viewBox="0 0 620 190" role="img" aria-label="${r.aria}"><line x1="30" x2="600" y1="155" y2="155" stroke="var(--border)"/>${data.map((value, i) => `<rect x="${45 + i * 94}" y="${155 - value * 15}" width="50" height="${value * 15}" rx="4" fill="${i === 4 ? 'var(--accent)' : 'var(--accent-soft)'}"/><text x="${70 + i * 94}" y="${145 - value * 15}" text-anchor="middle" style="fill:var(--text)">${value}</text><text x="${70 + i * 94}" y="180" text-anchor="middle">${i + 16}${r.day}</text>`).join('')}</svg>
  <p class="muted" style="font-size:.9rem;margin:10px 0 0">${r.choose}</p>
  <div class="days">${data.map((_, i) => `<button data-day="${i}" aria-pressed="${i === 4}">${i === 4 ? '✓ ' : ''}${i + 16}${r.day}</button>`).join('')}</div><p id="detail"></p>
  <script>(()=>{const e=[2,1,4,2,3,2],r=[1,3,2,1,5,3];function select(i){document.querySelectorAll('[data-day]').forEach((b,j)=>{b.setAttribute('aria-pressed',String(j===i));b.textContent=(j===i?'✓ ':'')+(j+16)+${JSON.stringify(r.day)}});document.getElementById('detail').textContent=${JSON.stringify(prefix)}+(i+16)+${JSON.stringify(dayEnd)}+e[i]+${JSON.stringify(middle)}+r[i]+${JSON.stringify(totalLabel)}+(e[i]+r[i])+${JSON.stringify(end)};}document.querySelectorAll('[data-day]').forEach(b=>b.onclick=()=>select(Number(b.dataset.day)));select(4)})();</script></section>`;
}

const preferences = (page, locale) => readmePreferences(page, locale, 'conversations');

const locales = readmeLocaleArgs(process.argv.slice(2));
const browser = await chromium.launch({ headless: true });
const images = [];
try {
  await mkdir(output, { recursive: true });
  for (const locale of locales) {
    const data = copy[locale], t = text => readmeText(locale, text);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'tarobot-readme-features-'));
    const home = path.join(temporary, 'home'), stateDir = path.join(temporary, 'host'), adapter = path.join(home, '.tarocub-secrets/tingwu_asr');
    await mkdir(path.join(adapter, '.venv/bin'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(adapter, 'tingwu_transcribe.py'), '# Documentation fixture, never executed.');
    await writeFile(path.join(adapter, '.venv/bin/python'), 'fixture', { mode: 0o700 });
    await writeFile(path.join(adapter, '.env.local'), 'DEMO_ONLY=not-a-credential', { mode: 0o600 });
    const voiceSettings = new HubVoiceSettings(stateDir, home, {});
    const initial = await voiceSettings.status();
    await voiceSettings.update({ requestId: 'demo-voice-policy', revision: initial.revision, adapterId: initial.adapterId, mode: 'auto', thresholdSeconds: 900, cloudConsent: true }, 'owner', async () => {});
    const asrSetup = new QwenAsrSetup(home, async () => JSON.stringify({ platform: 'darwin', supported: true, installed: true, pythonPresent: true, modelPresent: true, running: true, managed: true, legacyService: false, activeRequests: 0, watchdog: { enabled: true, available: true, memoryBytes: 2e9, limitBytes: 5.5e9, intervalSeconds: 300, reason: 'explicit' }, autostart: 'login' }));
    const hub = await HubServer.start({ stateDir, voiceSettings, asrSetup, clientDir: path.join(root, 'client/dist') });
    const context = await browser.newContext({ viewport: { width: 1240, height: 860 }, deviceScaleFactor: 2, locale: readmeBrowserLocale(locale), timezoneId: 'Asia/Shanghai' });
    const page = await context.newPage(); page.setDefaultTimeout(20000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      await hub.profile.update({ name: data.host, revision: (await hub.profile.read()).revision });
      const botIds = ['demo-codex', 'demo-claude', 'demo-kimi'];
      for (const [i, [engine, name, model]] of [['codex', 'Codex', 'gpt-6.1-sol'], ['claude', 'Claude', 'claude-opus-5-5'], ['kimi', 'Kimi', 'kimi-code/k3']].entries()) {
        await hub.store.db.run('INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES(?,?,?,?,?,1)', [botIds[i], name, 'demo-only', engine, model]);
        await hub.store.db.run('INSERT INTO managed_bots VALUES(?,?,?,?)', [botIds[i], 'owner', botIds[i], '{}']);
      }
      for (const [i, role] of ['codex','claude','kimi'].entries()) await hub.store.db.run('INSERT INTO meta(key,value) VALUES(?,?)', [BOT_AVATAR_DEFAULT_PREFIX + botIds[i], readmeAvatars[role]]);
      const group = await hub.store.createConversation('owner', botIds, data.group, 'demo-group');
      const settings = await hub.store.groupSettings('owner', group.id);
      await hub.store.updateGroup('owner', group.id, { title: group.title, expectedTitle: group.title, botIds, expectedBotIds: botIds, expectedRevision: settings.revision, policy: { mode: 'sequential', botOrder: botIds, maxRounds: 2 } });
      const ask = async (conversationId, text, id) => (await hub.store.sendMessage('owner', { conversationId, clientMsgId: id, text, attachments: [] })).message;
      const question = await ask(group.id, data.question, 'group-question');
      for (const [i, text] of data.replies.entries()) await hub.store.publishBotMessage(botIds[i], { conversationId: group.id, status: 'complete', blocks: [{ type: 'text', text }] });
      const visual = await hub.store.createConversation('owner', [botIds[0]], data.visual, 'demo-visual');
      await hub.store.publishBotMessage(botIds[0], { conversationId: visual.id, status: 'complete', blocks: [widgetBlock({ title: data.reportTitle, summary: data.reportSummary, html: reportHTML(locale) })] });
      const review = await hub.store.createConversation('owner', [botIds[0]], data.review, 'demo-review');
      const runId = 'demo-filter-run', now = 1792620000000;
      const message = await hub.store.publishBotMessage(botIds[0], { conversationId: review.id, status: 'complete', blocks: [{ type: 'text', text: data.change }, { type: 'card', elements: [], extra: { nativeRun: { version: 1, id: runId, revision: 1, phase: 'done', startedAt: now, updatedAt: now + 60000, endedAt: now + 60000, count: 2, completed: 2, failed: 0, truncated: false }, runChanges: { v: 1, runId, revision: 1, files: 2, edits: 2, additions: 9, deletions: 3, unavailable: 0, partial: false, childEdits: 0 } } }] });
      const common = { scope: 'recorded_run', messageId: message.id, conversationId: review.id, botId: botIds[0], runId, revision: 'a'.repeat(64), state: 'recorded', partial: false, unavailable: 0, childEdits: 0 };
      const files = [{ key: '1'.repeat(64), path: 'src/FilterPanel.tsx', additions: 7, deletions: 2, edits: 1, generated: false, protected: false, partial: false }, { key: '2'.repeat(64), path: 'src/filter.css', additions: 2, deletions: 1, edits: 1, generated: false, protected: false, partial: false }];
      await page.route(`${hub.url}/api/messages/*/changes**`, async route => {
        assert.equal(route.request().method(), 'GET');
        const url = new URL(route.request().url());
        if (!url.pathname.endsWith('/file')) return route.fulfill({ json: { ...common, items: files, truncated: false } });
        const file = files.find(file => file.key === url.searchParams.get('key')); assert.ok(file);
        const source = file === files[0] ? '@@ -1,6 +1,11 @@\n export function FilterPanel({ items, query }) {\n-  const visible = items;\n+  const visible = items.filter(item =>\n+    item.label.includes(query.trim())\n+  );\n   return (\n-    <List items={items} />\n+    <section className="results">\n+      <ResultCount value={visible.length} />\n+      <List items={visible} empty="No results" />\n+    </section>\n   );\n }' : '@@ -1 +1,2 @@\n-.results { padding: 8px; }\n+.results { padding: 12px; }\n+.results:empty { min-height: 80px; }';
        const parsed = parseRecordedPatch(source, 1000), operation = { id: '1-0', seq: 1, at: now, additions: file.additions, deletions: file.deletions, format: 'unified', partial: false };
        await route.fulfill({ json: { ...common, file, operation, operations: [operation], operationsTruncated: false, hunks: parsed.hunks, reason: null, preview: false, truncated: false } });
      });
      await page.goto(hub.url);
      await prepareReadmePairing(page, hub);
      await pairReadmeDevice(page, hub);
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      await preferences(page, locale); await page.reload();
      const select = async title => { await page.locator('.conversation-row').filter({ has: page.getByText(title, { exact: true }) }).click(); await page.getByRole('heading', { name: title, exact: true, level: 1 }).waitFor(); };
      const capture = async (name, selector) => {
        await page.waitForFunction(async selector => {
          await document.fonts.ready;
          const target = document.querySelector(selector);
          if (!target) return false;
          try { await Promise.all([...target.querySelectorAll('img')].filter(image => image.getClientRects().length).map(image => image.decode())); return true; }
          catch { return false; } // A policy read may replace avatar nodes during decoding.
        }, selector);
        await page.evaluate(() => document.activeElement?.blur());
        await page.mouse.move(0, 0);
        const target = page.locator(selector).filter({ visible: true });
        const bounds = await target.boundingBox(); assert.ok(bounds && bounds.width > 200);
        const file = `feature-${name}-${locale}.png`;
        await target.screenshot({ path: path.join(output, file), animations: 'disabled' });
        const palette = await page.locator('html').getAttribute('data-palette');
        assert.equal(palette, 'mono');
        images.push({ file, locale, viewport: page.viewportSize(), scale: 2, crop: selector, bounds, ...await readmeAppearance(page), visibleAvatars: await visibleReadmeAvatars(page), firstBotAvatar: { botId: botIds[0], avatar: 'pastel-fox' }, sha256: createHash('sha256').update(await readFile(path.join(output, file))).digest('hex') });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        console.log(`Captured ${file}`);
      };
      await page.setViewportSize({ width: 1240, height: 740 });
      await select(data.group);
      await page.getByRole('region', { name: t('群聊方式与讨论状态') }).waitFor();
      await page.getByText(data.replies[2].split('\n')[0].replaceAll('**', ''), { exact: true }).waitFor();
      // Verify the real saved monochrome / warm-gray appearance and the leading fox.
      await page.locator(`.conversation-main [data-avatar="bot:${botIds[0]}"][data-preset="pastel-fox"] img[src*="pastel-fox-"]`).filter({ visible: true }).first().waitFor();
      const presets = await page.locator('[data-avatar^="bot:"][data-preset]').evaluateAll(nodes => nodes.map(node => [node.dataset.avatar, node.dataset.preset]));
      assert.deepEqual(presets.filter(([avatar, preset]) => (avatar === `bot:${botIds[0]}`) !== (preset === 'pastel-fox')), []);
      await capture('groups', '.conversation-main');
      // 1.7.0 adds a fifth mode; a taller window fits the whole section above
      // the dialog footer instead of cropping it past the dialog's edge.
      await page.setViewportSize({ width: 1240, height: 1400 });
      await page.getByRole('button', { name: t('设置群聊方式'), exact: true }).click();
      assert.deepEqual(await page.locator('input[name=group-discussion-mode]').evaluateAll(inputs => inputs.map(input => input.value)), ['mentions', 'designated', 'parallel', 'sequential', 'independent']);
      await capture('group-modes', '.group-discussion-options');
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1240, height: 740 });
      await select(data.visual);
      const guest = page.frameLocator('.inline-widget iframe').frameLocator('iframe');
      await guest.locator('#detail').waitFor();
      await guest.locator('[data-day="0"]').click();
      await expect(guest.locator('#detail')).toHaveText(report[locale].first);
      await guest.locator('[data-day="4"]').click();
      await expect(guest.locator('#detail')).toHaveText(report[locale].peak);
      await capture('visual', '.inline-widget');
      await page.setViewportSize({ width: 1240, height: 700 });
      await select(data.review);
      // 1.7.0: the reply's entry reads only 「本轮改动」 and opens the Files
      // panel; that panel's 「看全部变更」 opens the change viewer.
      await page.locator('.conversation-main').getByRole('button', { name: t('本轮改动'), exact: true }).click();
      await page.getByRole('button', { name: t('看全部变更'), exact: true }).click();
      await page.getByRole('button', { name: 'src/FilterPanel.tsx', exact: true }).click();
      await page.getByTestId('diff-code').waitFor();
      await page.getByRole('button', { name: t('批注第 {0} 行（{1}）').replace('{0}', '3').replace('{1}', t('新')), exact: true }).click();
      await page.getByRole('textbox', { name: t('批注意见'), exact: true }).fill(data.note);
      await page.getByText(t('正在保存批注…'), { exact: true }).waitFor({ state: 'hidden' });
      await capture('changes', '.diff-viewer');
      await page.getByRole('button', { name: t('关闭改动查看器'), exact: true }).click();
      await page.setViewportSize({ width: 1240, height: 940 });
      const settingsButton = page.getByRole('button', { name: t('设置'), exact: true }).filter({ visible: true });
      if (!await settingsButton.count()) await page.getByRole('button', { name: t('更多聊天操作'), exact: true }).filter({ visible: true }).click();
      await settingsButton.click();
      await page.getByRole('navigation', { name: t('设置分类') }).getByRole('button', { name: new RegExp('^' + t('语音转写')) }).click();
      // The real tablet layout gives this longer bilingual section enough
      // height. The desktop preference dialog caps at 640px and clips a crop.
      await page.setViewportSize({ width: 740, height: 1040 });
      await page.locator('#voice-threshold').waitFor();
      assert.equal(await page.locator('#voice-threshold').inputValue(), '15');
      assert.equal(await page.locator('.voice-modes input:checked').inputValue(), 'auto');
      await capture('voice', '.voice-cloud');
      assert.deepEqual(errors, []);
    } catch (error) {
      await page.screenshot({ path: path.join(os.tmpdir(), `tarobot-readme-features-failure-${locale}.png`) }).catch(() => {});
      console.error((await page.locator('body').innerText()).slice(-10000)); throw error;
    } finally { await context.close(); await hub.close(); await rm(temporary, { recursive: true, force: true }); }
  }
  // A single-locale run keeps the other locales' entries.
  let previous = [];
  try { previous = JSON.parse(await readFile(path.join(output, 'features-capture.json'), 'utf8')).images ?? []; } catch {}
  images.unshift(...previous.filter(image => !locales.includes(image.locale)));
  await writeFile(path.join(output, 'features-capture.json'), JSON.stringify({ clientVersion: version, ...provenance, captured: new Date().toISOString(), source: 'Built shared client; disposable Hub; synthetic conversations, report, recorded-diff HTTP responses and ASR readiness. Actual group settings and temporary voice policy. No model or cloud call. Not native-device acceptance.', images }, null, 2) + '\n');
} finally { await browser.close(); }
