import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Facts about a local checkout that Git does not carry; names and fixes only,
// never the values behind them (no email address or other personal data).
export const GITLEAKS_VERSION = '8.30.1';
export const MIN_NODE_VERSION = '22.12.0';

function atLeast(actual, required) {
  const a = String(actual).split('.').map(Number), r = required.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if (a[i] !== r[i]) return a[i] > r[i]; }
  return true;
}

export function checkDevSetup({ platform, nodeVersion, exists, gitleaksVersion, hooksOk }) {
  const entries = [];
  entries.push({ name: `Node.js ${MIN_NODE_VERSION}+`, ok: atLeast(nodeVersion, MIN_NODE_VERSION), fix: `Install Node.js ${MIN_NODE_VERSION} or newer (see .nvmrc), then rerun npm run check:setup.` });
  entries.push({ name: 'root dependencies (node_modules)', ok: exists.rootDeps, fix: 'npm ci' });
  entries.push({ name: 'client dependencies (client/node_modules)', ok: exists.clientDeps, fix: 'npm ci --prefix client' });
  if (platform === 'win32') entries.push({ name: 'Windows host launcher (bin/tarobot-host-launcher.exe)', ok: exists.launcher, fix: 'node scripts/build-host-launcher.mjs --output bin' });
  entries.push({ name: `Gitleaks ${GITLEAKS_VERSION}`, ok: gitleaksVersion === GITLEAKS_VERSION, fix: `Install Gitleaks ${GITLEAKS_VERSION} on PATH and put it first; see docs/repository-privacy.md.` });
  entries.push({ name: 'privacy hooks and noreply commit identity', ok: Boolean(hooksOk), fix: 'npm run privacy:setup (needs your GitHub noreply address in git config user.email)' });
  return entries;
}

function gatherFacts() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const quiet = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  let gitleaksVersion;
  try { gitleaksVersion = execFileSync('gitleaks', ['version'], quiet).trim(); } catch {}
  let hooksOk = false;
  try { execFileSync(process.execPath, [path.join(root, 'scripts/setup-privacy-hooks.mjs'), '--check'], quiet); hooksOk = true; } catch {}
  return {
    platform: process.platform,
    nodeVersion: process.versions.node,
    exists: {
      rootDeps: existsSync(path.join(root, 'node_modules')),
      clientDeps: existsSync(path.join(root, 'client/node_modules')),
      launcher: existsSync(path.join(root, 'bin/tarobot-host-launcher.exe')),
    },
    gitleaksVersion,
    hooksOk,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const entries = checkDevSetup(gatherFacts());
  for (const { name, ok, fix } of entries) console.log(`${ok ? 'ok' : 'missing'}  ${name}${ok ? '' : `  ->  ${fix}`}`);
  if (entries.some(entry => !entry.ok)) process.exitCode = 1;
}
