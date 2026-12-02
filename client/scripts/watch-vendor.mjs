// Pin the phone's JS bridge and native Watch targets to one reviewed source commit.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = 'client/src/apple-watch-vendor/source.json';
const repository = 'https://github.com/cloveric/tarobird-watch';
const native = 'client/ios/App/WatchVendor/';
const js = 'client/src/apple-watch-vendor/';
// These declarations belong to the phone integration and import its wire types.
const declarations = new Set(['watch-bridge', 'project-snapshot', 'questions'].map(name => js + name + '.d.mts'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const args = process.argv.slice(2);
if (args[0] === '--source' && args.length === 2) {
  const source = resolve(args[1]);
  const git = (...values) => execFileSync('git', ['-C', source, ...values], { maxBuffer: 8 * 1024 * 1024 });
  if (git('status', '--porcelain').toString().trim()) throw Error('Commit reviewed Watch source before vendoring');
  const commit = git('rev-parse', 'HEAD').toString().trim();
  const selected = git('ls-tree', '-r', '--name-only', commit).toString().trim().split('\n').filter(path =>
    /^(Sources|Tests|Tools|WatchApp|WatchWidgets|Shared)\//.test(path)
    || path === 'Package.swift' || path === 'Resources/PrivacyInfo.xcprivacy'
    || path.startsWith('Resources/WatchAssets.xcassets/')
    || /^Config\/(Watch|Widgets)(-Info\.plist|\.entitlements)$/.test(path)
    || path === 'Integration/Capacitor/TaroBirdWatchPlugin.swift'
    || /^Integration\/Client\/(watch-bridge|project-snapshot|questions)\.mjs$/.test(path));
  const files = {};
  for (const path of selected) {
    const destination = path.startsWith('Integration/Client/') ? js + path.split('/').at(-1) : native + path;
    const bytes = git('show', commit + ':' + path);
    mkdirSync(dirname(join(root, destination)), { recursive: true });
    writeFileSync(join(root, destination), bytes);
    files[destination] = { source: path, sha256: digest(bytes) };
  }
  writeFileSync(join(root, manifestPath), JSON.stringify({ repository, commit, files }, null, 2) + '\n');
} else if (args.length && args.join(' ') !== '--check') throw Error('Usage: watch-vendor.mjs [--check | --source PATH]');

const manifest = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'));
if (manifest.repository !== repository || !/^[a-f0-9]{40}$/.test(manifest.commit)) throw Error('Invalid Watch source provenance');
for (const [path, record] of Object.entries(manifest.files)) {
  if ((!path.startsWith(native) && !path.startsWith(js)) || path.includes('..') || !record.source || !/^[a-f0-9]{64}$/.test(record.sha256)) throw Error('Invalid Watch source record');
  if (!existsSync(join(root, path)) || digest(readFileSync(join(root, path))) !== record.sha256) throw Error('Watch source drift: ' + path);
}
function checkExtras(directory) {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const path = directory + entry.name;
    if (entry.isDirectory()) checkExtras(path + '/');
    else if (path !== manifestPath && !declarations.has(path) && !manifest.files[path]) throw Error('Unpinned Watch source: ' + path);
  }
}
checkExtras(native); checkExtras(js);
console.log('Watch vendor verified: ' + manifest.commit + ' (' + Object.keys(manifest.files).length + ' files)');
