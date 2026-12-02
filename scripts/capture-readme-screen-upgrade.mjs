// Documentation capture: remote-screen upgrades as one framed composite. Production RemoteScreenPanel and
// RemoteScreenSettings rendered by the README fixture scripts/readme-screen-upgrade.tsx with simulated transports
// (a phone-shaped Capacitor page and the desktop Electron viewer); the remote frame is the README desktop capture.
// No screen is captured, no network is used and no input is sent.
// Usage: node scripts/capture-readme-screen-upgrade.mjs [zh|en|ja ...]
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { createServer } from '../client/node_modules/vite/dist/node/index.js';
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { captureProvenance } from './readme-provenance.mjs';
import { readmeBrowserLocale, readmeLocaleArgs, readmeText } from './readme-appearance.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)), client = path.join(root, 'client'), output = path.join(root, 'assets/product');
const cacheDir = await mkdtemp(path.join(client, 'node_modules/.vite-readme-'));
// The fixture lives in scripts/; React must still resolve to the client's single copy.
const server = await createServer({ root: client, cacheDir, resolve: { dedupe: ['react', 'react-dom'] }, server: { hmr: false, host: '127.0.0.1', port: 0, strictPort: false, fs: { allow: [root, await realpath(path.join(client, 'node_modules'))] } } });
const browser = await chromium.launch({ headless: true }); const images = [];
const fixtureUrl = () => `${server.resolvedUrls.local[0]}@fs${path.join(root, 'scripts/readme-screen-upgrade.html')}`;
try {
 await server.listen();
 const locales = readmeLocaleArgs(process.argv.slice(2));
 for (const locale of locales) {
  const label = key => readmeText(locale, key), w = (zh, en, ja) => ({ zh, en, ja })[locale];
  const sample = await readFile(path.join(output, `desktop-${locale}.png`));
  const data = { locale, image: 'data:image/png;base64,' + sample.toString('base64'), host: w('工作室 Mac', 'Studio Mac', 'スタジオ Mac'), display: w('Mac 显示器', 'Mac display', 'Mac ディスプレイ') };
  const open = async (modeName, options) => {
   const context = await browser.newContext({ deviceScaleFactor: 2, locale: readmeBrowserLocale(locale), serviceWorkers: 'block', ...options });
   const page = await context.newPage(), errors = []; page.setDefaultTimeout(20_000); page.on('pageerror', error => errors.push(error.message));
   await page.addInitScript(value => { window.readmeScreen = value; }, data);
   await page.goto(`${fixtureUrl()}?mode=${modeName}`);
   return { context, page, errors };
  };
  const settle = async page => { await page.evaluate(async () => { document.activeElement instanceof HTMLElement && document.activeElement.blur(); await document.fonts.ready; }); await page.mouse.move(0, 0); await page.waitForTimeout(500); };
  const shots = {}, facts = {};
  // (a) Phone, held sideways: the viewer on a phone-sized page, connected and viewing.
  {
   const { context, page, errors } = await open('phone', { viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });
   try {
    const panel = page.getByRole('complementary', { name: label('远程屏幕') });
    await panel.getByRole('button', { name: label('连接屏幕'), exact: true }).click();
    await expect(panel.getByRole('button', { name: label('开始控制'), exact: true })).toBeEnabled();
    await expect(page.locator('canvas')).toBeVisible();
    await expect(page.locator('.screen-mobile.screen-landscape')).toBeVisible();
    await settle(page); expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    shots.phone = await page.screenshot({ animations: 'disabled' }); facts.phone = { viewport: page.viewportSize(), mobileLayout: 'landscape' };
   } finally { await context.close(); }
  }
  // (b) Desktop viewer: choose the highest quality from the real select and reconnect.
  {
   const { context, page, errors } = await open('desktop', { viewport: { width: 1200, height: 560 } });
   try {
    await page.getByRole('button', { name: label('连接屏幕'), exact: true }).click();
    await expect(page.getByRole('button', { name: label('开始控制'), exact: true })).toBeEnabled();
    const quality = page.getByRole('combobox', { name: label('画面清晰度'), exact: true });
    const options = await quality.locator('option').evaluateAll(nodes => nodes.map(node => ({ value: node.value, text: node.textContent, disabled: node.disabled })));
    expect(options.map(option => option.value)).toEqual(['smooth', 'balanced', 'qhd', 'sharp']);
    expect(options.every(option => !option.disabled)).toBe(true);
    await quality.selectOption('sharp');
    await expect(quality).toHaveValue('sharp');
    await expect(page.getByRole('button', { name: label('开始控制'), exact: true })).toBeEnabled();
    await expect(page.locator('canvas')).toBeVisible();
    await settle(page); expect(errors).toEqual([]);
    shots.desktop = await page.locator('dialog').screenshot({ animations: 'disabled' }); facts.desktop = { viewport: page.viewportSize(), quality: 'sharp', options };
   } finally { await context.close(); }
  }
  // (c) The paired computer's screen-control settings: the UDP boost checkbox, on.
  {
   const { context, page, errors } = await open('settings', { viewport: { width: 720, height: 900 } });
   try {
    const boost = page.locator('.screen-udp-boost');
    await expect(boost.getByRole('checkbox', { name: label('UDP 加速（实验性）'), exact: true })).toBeChecked();
    await settle(page); expect(errors).toEqual([]);
    shots.settings = await boost.screenshot({ animations: 'disabled' }); facts.settings = { viewport: page.viewportSize(), udpBoost: true, sessions: 0, status: (await boost.locator('.screen-udp-status').innerText()).trim() };
   } finally { await context.close(); }
  }
  // Layout only: the three unmodified captures, framed like the other README views. The option list in the
  // second caption is read from the real select, whose native drop-down a headless capture cannot show.
  const file = `screen-upgrade-${locale}.png`, frame = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 });
  try {
   const mono = (await readFile(path.join(output, 'fonts/IBMPlexMono-Regular.ttf'))).toString('base64');
   const captions = [w('手机上查看', 'On a phone', 'スマホで表示'), `${label('画面清晰度')} · ${facts.desktop.options.map(option => option.text).join(' · ')}`, label('屏幕控制设置')];
   await frame.setContent(`<!doctype html><html lang="${w('zh-CN', 'en', 'ja')}"><meta charset="utf-8"><style>@font-face{font-family:Mono;src:url(data:font/ttf;base64,${mono})}
    *{box-sizing:border-box}html,body{margin:0}body{width:1600px;padding:28px 32px 32px;background:#f3f2f0;color:#81776f;font-family:-apple-system,BlinkMacSystemFont,${locale === 'ja' ? '"Hiragino Sans",' : ''}"PingFang SC",sans-serif}
    header{font-size:13px;letter-spacing:1.6px;height:44px;padding-top:4px}main{display:flex;flex-direction:column;gap:26px}.row{display:flex;gap:28px;align-items:flex-start}figure{margin:0}
    figcaption{font:13px Mono,${locale === 'ja' ? '"Hiragino Sans",' : ''}"PingFang SC",sans-serif;letter-spacing:.6px;color:#666;height:30px;white-space:nowrap}figcaption b{font-weight:400;color:#999;margin-right:10px}
    img{display:block;width:auto;border-radius:12px;outline:1px solid #ddd9d4;box-shadow:0 8px 24px #00000008}.phone img{border-radius:26px;outline:6px solid #e5e5e5}
   </style><header>TAROBIRD / SCREEN CONTROL</header><main><div class="row"><figure class="phone"><figcaption><b>01</b></figcaption><img></figure><figure class="viewer"><figcaption><b>02</b></figcaption><img></figure></div><figure class="settings"><figcaption><b>03</b></figcaption><img></figure></main></html>`);
   for (const [i, bytes] of [shots.phone, shots.desktop, shots.settings].entries()) {
    await frame.locator('figcaption').nth(i).evaluate((node, text) => node.append(text), captions[i]);
    await frame.locator('img').nth(i).evaluate(async (node, value) => { node.src = value; await node.decode(); }, `data:image/png;base64,${bytes.toString('base64')}`);
   }
   // Phone and desktop viewer share one height across the row; the settings crop keeps the viewer's scale.
   await frame.evaluate(() => {
    const [phone, viewer, settings] = [...document.images], gap = 28 + 12, inner = 1536 - gap;
    const height = inner / (phone.naturalWidth / phone.naturalHeight + viewer.naturalWidth / viewer.naturalHeight);
    for (const image of [phone, viewer]) image.style.height = `${height}px`;
    settings.style.width = `${settings.naturalWidth * height / viewer.naturalHeight}px`;
   });
   await frame.evaluate(() => document.fonts.ready);
   const height = await frame.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
   await frame.setViewportSize({ width: 1600, height });
   expect(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('figcaption')].every(node => node.scrollWidth <= node.parentElement.getBoundingClientRect().width + 1))).toBe(true);
   await frame.screenshot({ path: path.join(output, file), animations: 'disabled' });
  } finally { await frame.close(); }
  images.push({ file, locale, kind: 'framed-composite', parts: facts, sha256: createHash('sha256').update(await readFile(path.join(output, file))).digest('hex') });
  console.log(`Composed ${file}`);
 }
 // A single-locale run keeps the other locales' entries.
 const manifest = path.join(output, 'screen-upgrade-capture.json');
 let previous = [];
 try { previous = JSON.parse(await readFile(manifest, 'utf8')).images ?? []; } catch {}
 await writeFile(manifest, JSON.stringify({ ...await captureProvenance(root), captured: new Date().toISOString(), source: 'Production RemoteScreenPanel and RemoteScreenSettings rendered by the README fixture scripts/readme-screen-upgrade.tsx: a phone-shaped page with a Capacitor native-plugin double (as in client/e2e/fixtures/screen-mobile.tsx), the desktop viewer with an Electron IPC double (as in client/e2e/fixtures/readme-screen.tsx), and a paired computer’s screen-control settings. The remote frame is the README desktop capture. Simulated transport; no screen capture, network connection, UDP traffic or input. The quality option list in caption 02 is read from the real select element.', images: [...previous.filter(image => !locales.includes(image.locale)), ...images] }, null, 2) + '\n');
} finally { await browser.close(); await server.close(); await rm(cacheDir, { recursive: true, force: true }); }
