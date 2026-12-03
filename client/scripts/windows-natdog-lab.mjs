import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { app: { type: 'string' }, root: { type: 'string' }, 'status-only': { type: 'boolean' } } });
const run = promisify(execFile);

async function assertPlainDirectory(directory) {
  for (let ancestor = directory; ; ancestor = path.dirname(ancestor)) {
    const item = await lstat(ancestor).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (item && (!item.isDirectory() || item.isSymbolicLink() || (await realpath(ancestor)).toLowerCase() !== ancestor.toLowerCase())) {
      throw new Error('Lab paths cannot be redirected: ' + ancestor);
    }
    if (path.dirname(ancestor) === ancestor) return;
  }
}

async function main() {
  if (process.platform !== 'win32' || !values.app || !values.root) throw new Error('Usage: node windows-natdog-lab.mjs --app PATH_TO_TAROBIRD-NATDOG.EXE --root PATH_TO_LAB.noindex [--status-only]');
  const executable = await realpath(values.app);
  const root = path.resolve(values.root);
  if (path.basename(executable).toLowerCase() !== 'tarobird-natdog.exe') throw new Error('Use an unpacked TaroBird natdog preview.');
  if (!path.basename(root).endsWith('.noindex')) throw new Error('Use a dedicated .noindex lab root.');
  await assertPlainDirectory(root);
  const workingDirectory = path.dirname(executable);
  const resources = path.join(workingDirectory, 'resources', 'host');
  const nodeExecutable = await realpath(path.join(resources, 'node.exe'));
  const entry = await realpath(path.join(resources, 'dist', 'src', 'index.js'));

  const hosts = await Promise.all(['Host-A', 'Host-B'].map(async name => {
    const localAppData = path.join(root, name);
    const roaming = path.join(localAppData, 'roaming');
    const state = path.join(localAppData, 'com.tarobot.client.natdog.noindex', 'app-state', 'host');
    await Promise.all([assertPlainDirectory(roaming), assertPlainDirectory(state)]);
    const env = { ...process.env, LOCALAPPDATA: localAppData, APPDATA: roaming, TAROBIRD_NATDOG_LAB_WINDOW: name };
    if (!values['status-only']) await mkdir(roaming, { recursive: true });
    const desktop = async action => {
      const operation = run(nodeExecutable, [entry, 'desktop-host', action, state], { env, windowsHide: true, timeout: 45_000 });
      operation.child.stdin.end(JSON.stringify(action === 'start' ? { hostName: name } : {}));
      return JSON.parse((await operation).stdout);
    };
    let status = await desktop('status');
    if (!status.running && !values['status-only']) status = await desktop('start');
    if (!status.running) throw new Error(name + ' is not running.');
    const url = new URL(status.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) throw new Error(name + ' did not return a local HTTP route.');
    const response = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!response.ok || !status.publicKey || (await response.json()).publicKey !== status.publicKey) throw new Error(name + ' failed its identity check.');
    return { name, url: url.origin, pid: status.pid, profile: localAppData, key: status.publicKey, env };
  }));

  if (hosts[0].url === hosts[1].url || hosts[0].key === hosts[1].key) throw new Error('The lab hosts are not independent.');
  for (const { env, key: _key, ...host } of hosts) {
    if (!values['status-only']) {
      await new Promise((resolve, reject) => {
        const app = spawn(executable, [], { cwd: workingDirectory, env, detached: true, stdio: 'ignore' });
        app.once('error', reject);
        app.once('spawn', () => { app.unref(); resolve(); });
      });
    }
    console.log(JSON.stringify(host));
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
