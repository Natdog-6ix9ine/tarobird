import { spawn } from 'node:child_process';
import { access, mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findMakensis } from './windows-electron-installer.mjs';

const template = fileURLToPath(new URL('../windows-electron/natdog.nsi', import.meta.url));
const icon = fileURLToPath(new URL('../src-tauri/icons/icon.ico', import.meta.url));

async function uninstallFiles(directory, relative = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  const lines = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (/["$\\\r\n*?]/.test(entry.name)) throw new Error('invalid_natdog_payload_name');
    const child = relative ? `${relative}\\${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      lines.push(...await uninstallFiles(path.join(directory, entry.name), child), `RMDir "$INSTDIR\\${child}"`);
    } else if (entry.isFile()) {
      if (!relative && entry.name.toLowerCase() === 'uninstall.exe') throw new Error('invalid_natdog_payload_file');
      if (relative || entry.name !== 'TaroBird-natdog.exe') lines.push(`Delete "$INSTDIR\\${child}"`);
    } else throw new Error('invalid_natdog_payload_entry');
  }
  return lines;
}

export async function buildNatdogInstaller({ appDir, out, version }) {
  if (process.platform !== 'win32' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('windows_natdog_installer_requires_windows');
  appDir = await realpath(appDir);
  await access(path.join(appDir, 'TaroBird-natdog.exe'));
  const installer = path.join(out, `TaroBird-natdog-${version}-Windows-x64-Setup.exe`);
  const scratch = await mkdtemp(path.join(out, 'natdog-nsis-'));
  const list = path.join(scratch, 'uninstall.nsh');
  await writeFile(list, '\uFEFF' + (await uninstallFiles(appDir)).join('\r\n') + '\r\n', { flag: 'wx' });
  const defines = { APP_DIR: appDir, APP_VERSION: version, APP_ICON: icon, SETUP_FILE: installer, UNINSTALL_FILES: list };
  await new Promise((resolve, reject) => {
    const child = spawn(findMakensis(), ['/V2', '/WX', ...Object.entries(defines).map(([name, value]) => `/D${name}=${value}`), template], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`makensis exited ${code}`)));
  });
  await access(installer);
  return { installer };
}
