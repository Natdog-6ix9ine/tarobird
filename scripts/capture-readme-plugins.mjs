// Documentation capture: the Plugin Marketplace on one disposable Host with fictional data.
// Usage: node scripts/capture-readme-plugins.mjs [zh|en|ja ...]. No engine starts; nothing is installed.
import assert from 'node:assert/strict';
import { chromium } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { anyReadmeLabel, readmeBrowserLocale, readmeLocaleArgs, readmePreferences, readmeAppearance, readmeText } from './readme-appearance.mjs';
import { captureProvenance } from './readme-provenance.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)), output = path.join(root, 'assets/product');
await mkdir(output, { recursive: true });
const locales = readmeLocaleArgs(process.argv.slice(2));
const provenance = await captureProvenance(root), captures = [];
const names = { zh: { host: '工作室 Mac', bot: '设计伙伴', chat: '发布准备' }, en: { host: 'Studio Mac', bot: 'Design partner', chat: 'Launch prep' }, ja: { host: 'スタジオ Mac', bot: 'デザインパートナー', chat: 'リリース準備' } };
const browser = await chromium.launch({ headless: true });
try {
  for (const locale of locales) {
    const label = key => readmeText(locale, key), n = names[locale];
    const directory = await mkdtemp(path.join(os.tmpdir(), 'bird-plugins-'));
    const hub = await HubServer.start({ stateDir: directory, clientDir: path.join(root, 'client/dist') });
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 }, deviceScaleFactor: 2, serviceWorkers: 'block', locale: readmeBrowserLocale(locale) });
    const page = await context.newPage(), errors = []; page.setDefaultTimeout(20000); page.on('pageerror', error => errors.push(error.message));
    try {
      await hub.profile.update({ name: n.host, revision: 0 });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('design',?,'documentation-fixture','claude',1)", [n.bot]);
      await hub.store.createConversation('owner', ['design'], n.chat);
      await page.goto(hub.url);
      await page.getByLabel(anyReadmeLabel('主机名称')).fill(n.host);
      await page.getByLabel(anyReadmeLabel('Hub 地址')).fill(hub.url);
      await prepareReadmePairing(page, hub); await pairReadmeDevice(page, hub);
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      await readmePreferences(page, locale); await page.reload();
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
      const market = page.getByRole('button', { name: label('插件市场'), exact: true }).filter({ visible: true });
      if (!await market.count()) await page.getByRole('button', { name: /^(?:工作台：|Workspace:|ワークスペース：)/ }).filter({ visible: true }).click();
      await market.first().click();
      const modal = page.locator('dialog.plugins-modal-dialog[open]');
      await modal.waitFor();
      await modal.locator('[data-plugin-id="tarobird.infinite-canvas"]').first().waitFor();
      await page.mouse.move(0, 0); await page.evaluate(async () => { document.activeElement?.blur(); await document.fonts.ready; });
      assert.deepEqual(errors, []);
      const file = `plugins-${locale}.png`;
      await modal.screenshot({ path: path.join(output, file), animations: 'disabled' });
      captures.push({ file, locale, viewport: page.viewportSize(), scale: 2, kind: 'real-plugin-marketplace', ...await readmeAppearance(page), sha256: createHash('sha256').update(await readFile(path.join(output, file))).digest('hex') });
      console.log(`Captured ${file}`);
    } finally { await context.close(); await hub.close(); await rm(directory, { recursive: true, force: true }); }
  }
} finally { await browser.close(); }
const manifestPath = path.join(output, 'plugins-capture.json');
let previous = []; try { previous = JSON.parse(await readFile(manifestPath, 'utf8')).images ?? []; } catch {}
const images = [...previous.filter(image => !locales.includes(image.locale)), ...captures];
await writeFile(manifestPath, JSON.stringify({ ...provenance, captured: new Date().toISOString(), source: 'Real Plugin Marketplace (Discover) on one disposable Host with fictional names. Nothing installed; no model execution.', images }, null, 2) + '\n');
