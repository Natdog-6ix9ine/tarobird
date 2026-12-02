import { constants } from 'node:fs';
import { access, copyFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

export async function assertWindowsX64(file) {
  const data = await readFile(file);
  const pe = data.length > 64 && data.readUInt16LE(0) === 0x5a4d ? data.readUInt32LE(60) : 0;
  if (!pe || pe + 6 > data.length || data.toString('ascii', pe, pe + 4) !== 'PE\0\0' || data.readUInt16LE(pe + 4) !== 0x8664) {
    throw new Error(`Wrong Windows x64 binary: ${file}`);
  }
}

export async function prepareDesktopPty(output, platform, arch) {
  const target = `${platform}-${arch}`;
  if (target !== 'darwin-arm64' && target !== 'win32-x64') throw new Error(`Unsupported desktop PTY target: ${target}`);
  const packageRoot = path.join(output, 'node_modules', 'node-pty');
  const prebuilds = path.join(packageRoot, 'prebuilds');
  const selected = path.join(prebuilds, target);
  const files = platform === 'win32'
    ? ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe', 'pty.node', 'winpty-agent.exe', 'winpty.dll']
    : ['pty.node', 'spawn-helper'];

  await access(path.join(packageRoot, 'LICENSE'));
  if (platform === 'win32') {
    await access(path.join(packageRoot, 'deps', 'winpty', 'LICENSE'));
    await copyFile(new URL('../third-party/licenses/microsoft-conpty-mit.txt', import.meta.url), path.join(selected, 'conpty', 'LICENSE'));
  }
  for (const name of files) {
    const file = path.join(selected, name);
    if (platform === 'win32') {
      await assertWindowsX64(file);
    } else {
      const data = await readFile(file);
      if (data.length < 8 || data.readUInt32LE(0) !== 0xfeedfacf || data.readUInt32LE(4) !== 0x0100000c) {
        throw new Error(`Wrong macOS arm64 binary: ${file}`);
      }
    }
  }
  // The standalone npm installation uses this same upstream prebuild as-is.
  if (platform === 'darwin') await access(path.join(selected, 'spawn-helper'), constants.X_OK);
  for (const name of await readdir(prebuilds)) {
    if (name !== target) await rm(path.join(prebuilds, name), { recursive: true, force: true });
  }
  for (const name of await readdir(selected)) {
    if (name.endsWith('.pdb')) await rm(path.join(selected, name));
  }
  // node-pty loads build/Release before prebuilds. The desktop resource must
  // use the verified target artifacts even when the build host differs.
  await rm(path.join(packageRoot, 'build'), { recursive: true, force: true });
  await rm(path.join(packageRoot, 'third_party', 'conpty'), { recursive: true, force: true });
}
