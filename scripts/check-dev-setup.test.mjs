import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDevSetup } from './check-dev-setup.mjs';

const all = (overrides = {}) => ({
  platform: 'win32',
  nodeVersion: '24.11.0',
  exists: { rootDeps: true, clientDeps: true, launcher: true },
  gitleaksVersion: '8.30.1',
  hooksOk: true,
  ...overrides,
});
const missing = facts => checkDevSetup(facts).filter(entry => !entry.ok).map(entry => entry.name);

test('a complete setup reports every check as ok', () => {
  const entries = checkDevSetup(all());
  assert.deepEqual(entries.map(entry => [entry.name, entry.ok]), [
    ['Node.js 22.12.0+', true],
    ['root dependencies (node_modules)', true],
    ['client dependencies (client/node_modules)', true],
    ['Windows host launcher (bin/tarobot-host-launcher.exe)', true],
    ['Gitleaks 8.30.1', true],
    ['privacy hooks and noreply commit identity', true],
  ]);
});

test('each missing step is named alone with its fix command', () => {
  const cases = [
    [{ exists: { rootDeps: false, clientDeps: true, launcher: true } }, /node_modules/, 'npm ci'],
    [{ exists: { rootDeps: true, clientDeps: false, launcher: true } }, /client\/node_modules/, 'npm ci --prefix client'],
    [{ exists: { rootDeps: true, clientDeps: true, launcher: false } }, /host launcher/, 'node scripts/build-host-launcher.mjs --output bin'],
    [{ hooksOk: false }, /privacy hooks/, 'npm run privacy:setup (needs your GitHub noreply address in git config user.email)'],
  ];
  for (const [override, pattern, fix] of cases) {
    const entries = checkDevSetup(all(override));
    const failed = entries.filter(entry => !entry.ok);
    assert.equal(failed.length, 1);
    assert.match(failed[0].name, pattern);
    assert.equal(failed[0].fix, fix);
  }
});

test('a wrong or missing Gitleaks version fails the Gitleaks check', () => {
  for (const gitleaksVersion of ['8.28.0', '8.30.10', undefined]) {
    const failed = checkDevSetup(all({ gitleaksVersion })).filter(entry => !entry.ok);
    assert.deepEqual(failed.map(entry => entry.name), ['Gitleaks 8.30.1']);
    assert.match(failed[0].fix, /Gitleaks 8\.30\.1/);
  }
});

test('a missing Gitleaks is named even before the commit hooks are active', () => {
  assert.deepEqual(missing(all({ gitleaksVersion: undefined, hooksOk: false })), ['Gitleaks 8.30.1', 'privacy hooks and noreply commit identity']);
});

test('the launcher check exists only on Windows', () => {
  for (const platform of ['darwin', 'linux']) {
    const entries = checkDevSetup(all({ platform, exists: { rootDeps: true, clientDeps: true, launcher: false } }));
    assert.equal(entries.some(entry => entry.name.includes('launcher')), false);
    assert.ok(entries.every(entry => entry.ok));
  }
  assert.equal(checkDevSetup(all({ exists: { rootDeps: true, clientDeps: true, launcher: false } })).some(entry => entry.name.includes('launcher')), true);
});

test('an old Node version fails the Node check', () => {
  for (const nodeVersion of ['22.11.9', '20.19.0', '18.20.4']) {
    assert.deepEqual(missing(all({ nodeVersion })), ['Node.js 22.12.0+']);
  }
  for (const nodeVersion of ['22.12.0', '22.12.1', '24.0.0']) {
    assert.deepEqual(missing(all({ nodeVersion })), []);
  }
});
