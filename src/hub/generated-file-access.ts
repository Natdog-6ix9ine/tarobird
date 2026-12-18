import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, realpath, rmdir, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isCredentialStylePath } from "../runtime/credential-files.js";
import { safeGeneratedFile, safeGeneratedSegment } from "../runtime/generated-file-policy.js";
import { HubError } from "./errors.js";

export const unavailable = () => new HubError("generated_file_unavailable", 409);
const execute = promisify(execFile);
export type LaunchFile = (file: string, directory: boolean) => Promise<void>;

export const launchGeneratedFile: LaunchFile = async (file, directory) => {
  if (process.platform === "win32") {
    const windows = process.env.SystemRoot;
    if (!windows || !path.isAbsolute(windows)) throw unavailable();
    const powershell = path.join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", "Invoke-Item -LiteralPath $env:TAROBIRD_OPEN_FILE -ErrorAction Stop"],
      { env: { ...process.env, TAROBIRD_OPEN_FILE: file }, windowsHide: true, timeout: 15000 });
  } else if (process.platform === "darwin") {
    await execute("/usr/bin/open", directory ? ["-a", "Finder", file] : [file], { timeout: 15000 });
  } else if (process.platform === "linux") {
    await execute("/usr/bin/xdg-open", [file], { timeout: 15000 });
  } else throw unavailable();
};

function sameFile(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode
    && before.size === after.size && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs && before.nlink === after.nlink;
}

async function identify(root: string, relative: string, kind: "directory" | "file" | "blob") {
  if (!path.isAbsolute(root) || path.resolve(root) !== root || /^[\\/]{2}/.test(root)) throw unavailable();
  const parts = relative.split("/");
  if (!parts.every(safeGeneratedSegment) || kind === "file" && !safeGeneratedFile(relative)) throw unavailable();
  let file = root;
  for (const part of parts) {
    const parent = await lstat(file);
    if (!parent.isDirectory() || parent.isSymbolicLink() || path.relative(file, await realpath(file))) throw unavailable();
    file = path.join(file, part);
  }
  const stat = await lstat(file, { bigint: true });
  if (stat.isSymbolicLink() || path.relative(file, await realpath(file)) || isCredentialStylePath(file)
    || process.platform === "win32" && !stat.ino) throw unavailable();
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) throw unavailable();
  if (kind === "file" && (stat.nlink !== 1n || process.platform !== "win32" && (stat.mode & 0o111n))) throw unavailable();
  return { file, stat };
}

async function rejectProgram(handle: FileHandle) {
  const header = Buffer.alloc(4);
  await handle.read(header, 0, 4, 0);
  if (["MZ", "#!"].includes(header.toString("latin1", 0, 2))
    || /^(7f454c46|feedfa(?:ce|cf)|(?:ce|cf)faedfe|cafebabe|bebafeca)$/.test(header.toString("hex"))) throw unavailable();
}

export async function accessGenerated<T>(root: string, relative: string, kind: "directory" | "file" | "blob",
  task: (file: string, stat: BigIntStats, handle: FileHandle | undefined, check: () => Promise<void>) => Promise<T>) {
  const { file, stat } = await identify(root, relative, kind);
  const handle = kind === "directory" ? undefined : await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const check = async () => {
    if (handle && !sameFile(stat, await handle.stat({ bigint: true }))) throw unavailable();
    if (!sameFile(stat, (await identify(root, relative, kind)).stat)) throw unavailable();
  };
  try {
    await check();
    if (handle) await rejectProgram(handle);
    return await task(file, stat, handle, check);
  } finally { await handle?.close(); }
}

export async function readGenerated(root: string, relative: string, limit: number) {
  return accessGenerated(root, relative, "file", async (_file, stat, handle, check) => {
    if (stat.size > limit) throw new HubError("file_too_large", 413);
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle!.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    await check();
    return bytes;
  });
}

export async function openGeneratedAttachment(directory: string, row: { id: string; name: string; sha256: string; size: number },
  authorize: () => Promise<void>, launch: LaunchFile) {
  if (!/^att_[\w-]+$/.test(row.id) || !safeGeneratedSegment(row.name) || !safeGeneratedFile(row.name)) throw unavailable();
  await accessGenerated(directory, row.id + ".blob", "blob", async (_file, stat, handle, check) => {
    if (stat.size !== BigInt(row.size)) throw unavailable();
    const folder = await mkdtemp(path.join(await realpath(tmpdir()), "tarobird-open-"));
    const copy = path.join(folder, row.name);
    const cleanup = async () => { await unlink(copy).catch(() => {}); await rmdir(folder).catch(() => {}); };
    try {
      const output = await open(copy, "wx", 0o600);
      const hash = createHash("sha256");
      try {
        if (process.platform === "win32") await writeFile(copy + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3\r\n");
        if (process.platform === "darwin") await execute("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;" + Math.floor(Date.now() / 1000).toString(16) + ";TaroBird;", copy]);
        for await (const chunk of handle!.createReadStream({ autoClose: false, start: 0, end: Math.max(row.size - 1, 0) })) {
          hash.update(chunk);
          await output.writeFile(chunk);
        }
      } finally { await output.close(); }
      if (hash.digest("hex") !== row.sha256) throw unavailable();
      await check();
      await authorize();
      await accessGenerated(folder, row.name, "file", async file => launch(file, false));
      setTimeout(cleanup, 24 * 60 * 60_000).unref();
    } catch (error) { await cleanup(); throw error; }
  });
}
