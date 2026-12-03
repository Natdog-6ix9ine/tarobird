const { spawnSync } = require('node:child_process');
const { lstatSync, realpathSync } = require('node:fs');
const path = require('node:path');

function stopHost(hostResources, localAppData) {
  if (!path.isAbsolute(hostResources) || !path.isAbsolute(localAppData)) throw new Error('natdog_paths_unavailable');
  let state = realpathSync(localAppData);
  for (const part of ['com.tarobot.client.natdog.noindex', 'app-state', 'host']) {
    state = path.join(state, part);
    const info = lstatSync(state, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory() || realpathSync(state) !== state) throw new Error('natdog_state_redirected');
  }
  const result = spawnSync(process.execPath, [path.join(hostResources, 'dist', 'src', 'index.js'), 'desktop-host', 'stop', state], {
    input: '{}', encoding: 'utf8', windowsHide: true, timeout: 90_000,
  });
  if (result.status !== 0 || JSON.parse(result.stdout).running !== false) throw new Error('natdog_host_stop_unconfirmed');
}

try { stopHost(process.argv[2], process.argv[3]); }
catch { process.exitCode = 1; }
