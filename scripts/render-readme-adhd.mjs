// Frame the full, unchanged documentation capture without repeating README headings.
import { chromium } from '../client/node_modules/@playwright/test/index.mjs';
import { frameReadmeCapture } from './readme-frame.mjs';
import { readmeLocaleArgs } from './readme-appearance.mjs';
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ deviceScaleFactor: 1 });
 for (const locale of readmeLocaleArgs(process.argv.slice(2)))
  await frameReadmeCapture(page, `adhd-${locale}.png`, `adhd-workspace-${locale}.png`, 'TAROBIRD / ADHD');
} finally { await browser.close(); }
