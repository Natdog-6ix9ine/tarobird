import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { natdogPaths, NATDOG_APP_ID } from '../startup-paths.mjs';
import { electronBuildPlan } from '../../scripts/electron-build.mjs';

test('natdog keeps state and profiles under its own non-redirected namespace', async t => {
  const fixture = await mkdtemp(path.join(await realpath(os.tmpdir()), 'tarobird-natdog-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const localAppData = path.join(fixture, 'Local');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(localAppData);
  const resources = path.join(fixture, 'resources');
  const root = path.join(localAppData, `${NATDOG_APP_ID}.noindex`);
  await symlink(fixture, root, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(natdogPaths({ localAppData, resources }), /isolated_path_redirected/);
  await rm(root, { force: true });
  const paths = await natdogPaths({ localAppData, resources });
  assert.equal(paths.root, root);
  for (const key of ['stateDir', 'hostStateDir', 'profile', 'cache']) assert.equal(path.dirname(paths[key]), root);
  assert.equal(paths.legacyWebviewDirs, undefined);
  assert.equal(paths.resourcesDir, path.join(resources, 'host'));
});

test('natdog cannot use release packaging or a configured updater', () => {
  const base = { platform: 'win32', natdog: true, out: os.tmpdir(), cache: os.tmpdir(), targetDir: os.tmpdir() };
  assert.equal(electronBuildPlan(base, { TAROBOT_UPDATE_URL: 'https://example.invalid/update' }).updateProvider, 'none');
  for (const changes of [{ production: true }, { signedUpdates: true }, { platform: 'darwin' }]) {
    assert.throws(() => electronBuildPlan({ ...base, ...changes }, {}), /invalid_natdog_trial_configuration/);
  }
});
