import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const template = new URL('../windows-electron/natdog.nsi', import.meta.url);
const helper = fileURLToPath(new URL('../windows-electron/natdog-stop-host.cjs', import.meta.url));

test('uninstall confirms the isolated Host is stopped before deleting the app or registration', async () => {
  const source = await readFile(template, 'utf8');
  const uninstall = source.slice(source.indexOf('Section "Uninstall"'));
  assert.match(uninstall, /CreateFileW[\s\S]+nsExec::Exec[^\n]+\$LOCALAPPDATA[\s\S]+\$0 != "0"[\s\S]+Abort[\s\S]+Delete "\$INSTDIR\\\$\{APP_EXE\}"[\s\S]+!include "\$\{UNINSTALL_FILES\}"[\s\S]+DeleteRegKey/);
});

test('stop helper requires a confirmed stop and never follows a redirected profile', async t => {
  const local = await mkdtemp(path.join(os.tmpdir(), 'natdog-stop-'));
  t.after(() => rm(local, { recursive: true, force: true }));
  const localAppData = path.join(local, 'Local AppData');
  const isolated = path.join(localAppData, 'com.tarobot.client.natdog.noindex');
  const state = path.join(isolated, 'app-state', 'host');
  const regular = path.join(local, 'regular app data');
  const resources = path.join(local, 'bundled host');
  const entry = path.join(resources, 'dist', 'src', 'index.js');
  await Promise.all([mkdir(localAppData), mkdir(path.dirname(entry), { recursive: true }), mkdir(path.join(regular, 'host'), { recursive: true })]);
  const run = () => spawnSync(process.execPath, [helper, resources, localAppData], { encoding: 'utf8' }).status;
  assert.equal(run(), 0, 'nothing is stopped on a fresh profile');
  await mkdir(isolated);
  await symlink(regular, path.join(isolated, 'app-state'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(run(), 1, 'a redirected state directory is not touched');
  await rm(path.join(isolated, 'app-state'));
  await mkdir(state, { recursive: true });
  const reply = running => `
    const assert = require('node:assert/strict');
    assert.deepEqual(process.argv.slice(2), ['desktop-host', 'stop', ${JSON.stringify(state)}]);
    assert.equal(require('node:fs').readFileSync(0, 'utf8'), '{}');
    console.log(JSON.stringify({ running: ${running} }));
  `;
  await writeFile(entry, reply(true));
  assert.equal(run(), 1, 'a still-running Host refuses uninstall');
  await writeFile(entry, reply(false));
  assert.equal(run(), 0, 'only a confirmed stop allows uninstall');
});
