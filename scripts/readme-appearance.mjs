// Documentation fixtures only. These are normal saved App preferences, not
// screenshot-specific CSS or changes to the user's own appearance settings.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export const readmeAvatars = Object.freeze({
  codex: 'pastel-fox', claude: 'peach-patch-cat', kimi: 'cream-bunny',
  deepseek: 'mini-octopus', gemini: 'mini-matcha', agy: 'mini-clownfish',
  studio: 'mini-bluebird',
});

// README languages and the browser locale each one is captured with.
export const readmeLocales = Object.freeze(['zh', 'en', 'ja']);
const browserLocales = Object.freeze({ zh: 'zh-CN', en: 'en-GB', ja: 'ja-JP' });
export function readmeBrowserLocale(locale) {
  const tag = browserLocales[locale];
  if (!tag) throw new Error(`Unknown locale: ${locale}`);
  return tag;
}
export function readmeLocaleArgs(args) {
  const locales = args.length ? args : [...readmeLocales];
  for (const locale of locales) readmeBrowserLocale(locale);
  return locales;
}

// The App's own UI catalogs, keyed by the Chinese source string. Controls are
// found by the label the App actually shows, with the App's English fallback.
const catalogs = Object.fromEntries(['en', 'ja'].map(locale =>
  [locale, JSON.parse(readFileSync(new URL(`../client/src/locales/${locale}.json`, import.meta.url), 'utf8'))]));
export function readmeText(locale, key, ...values) {
  readmeBrowserLocale(locale);
  const pick = value => typeof value === 'string' && value.trim() !== '' ? value : undefined;
  const text = locale === 'zh' ? key : pick(catalogs[locale]?.[key]) ?? pick(catalogs.en[key]) ?? key;
  return text.replace(/\{(\d+)\}/g, (match, index) => values[Number(index)] === undefined ? match : String(values[Number(index)]));
}
// Before saved preferences load, the App follows the browser or OS language.
export function anyReadmeLabel(key) {
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?:${[...new Set(readmeLocales.map(locale => escape(readmeText(locale, key))))].join('|')})$`);
}

export async function readmePreferences(page, locale, sidebarLayout = 'conversations', theme = 'light') {
  await page.evaluate(async prefs => {
    for (const info of await indexedDB.databases()) {
      if (!info.name?.startsWith('tarocub-')) continue;
      await new Promise((resolve, reject) => {
        const request = indexedDB.open(info.name); request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const store = db.objectStoreNames.contains('settings') ? 'settings' : info.name === 'tarocub-hosts-v1' ? 'meta' : undefined;
          if (!store) { db.close(); resolve(); return; }
          const tx = db.transaction(store, 'readwrite');
          tx.objectStore(store).put(store === 'meta' ? JSON.stringify(prefs) : prefs, 'preferences');
          tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(tx.error);
        };
      });
    }
  }, { locale, theme, palette: 'mono', monoAccent: 'warm-gray', fontSize: 14, sidebarLayout, showModelIcons: true, showDisconnectedBots: true, quietStart: '', quietEnd: '' });
}

export async function readmeAppearance(page) {
  const actual = await page.locator('html').evaluate(html => ({
    palette: html.dataset.palette, monoAccent: html.dataset.monoAccent,
    theme: html.dataset.theme, accentFill: getComputedStyle(html).getPropertyValue('--mono-control-bg').trim(),
  }));
  assert.equal(actual.palette, 'mono');
  assert.equal(actual.monoAccent, 'warm-gray');
  assert.equal(actual.accentFill, '#e7e2dc');
  const layoutSwitches = await page.locator('.sidebar-layout-switch').evaluateAll(nodes =>
    nodes.filter(node => node.getBoundingClientRect().width > 0).map(node => ({
      width: node.clientWidth,
      buttons: [...node.querySelectorAll('button')].map(button => {
        const bounds = button.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(button);
        const content = range.getBoundingClientRect();
        return { label: button.innerText.trim(), width: bounds.width,
          fits: button.scrollWidth <= button.clientWidth && content.left >= bounds.left && content.right <= bounds.right };
      }),
    })));
  for (const group of layoutSwitches) for (const button of group.buttons) {
    assert.ok(button.fits, `Sidebar label overflows its button: ${button.label}`);
  }
  return { ...actual, layoutSwitches };
}

export async function visibleReadmeAvatars(page) {
  const avatars = await page.locator('[data-avatar^="bot:"][data-preset]').evaluateAll(nodes =>
    [...new Set(nodes.filter(node => {
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    }).map(node => node.dataset.preset))]);
  return avatars;
}

// Fold other Bots through the real disclosure controls so every mascot fits.
export async function compactReadmeBots(page, activeBotId) {
  const toggles = page.locator(`.sidebar .bot-tree:not([data-bot-id="${activeBotId}"]) .bot-tree-toggle[aria-expanded="true"]`);
  while (await toggles.count()) await toggles.first().click();
  await page.locator('.sidebar .bot-tree').first().scrollIntoViewIfNeeded();
}
