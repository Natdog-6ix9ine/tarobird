import { lstat, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { PROJECT_FILE_LIMIT, type ProjectFlow } from "../client-protocol/projects.js";
import { resolveExistingWorkspaceDirectory } from "./saved-workspaces.js";
import { createWorkspaceGitRunner, resolveWorkspaceGit, unsafeWorkspaceGitConfig } from "./workspace-diff.js";

type Artifacts = NonNullable<ProjectFlow["artifacts"]>;
type Status = NonNullable<Artifacts["fileStatuses"]>[number];
type Entry = { path: string; status: Status; stamp?: string; mtime?: number };
export type WorkspaceSnapshot = { mode: "git" | "mtime"; entries: Entry[]; incomplete?: boolean };
const excluded = new Set([".git", "node_modules", "workflow-outputs", "dist", "build", "out", "coverage", "test-results", ".cache"]);

export async function checkedDirectory(directory: string) {
  if (!(await lstat(directory)).isDirectory() || path.relative(directory, await realpath(directory))) throw new Error("unsafe_output_directory");
  return directory;
}

async function fileEntry(root: string, name: string, status: Status): Promise<Entry | undefined> {
  const stat = await lstat(path.join(root, name)).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return { path: name, status: "deleted" };
  if (stat.isFile()) return { path: name, status, stamp: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`, mtime: Math.floor(stat.mtimeMs) };
}

async function scanByTime(root: string): Promise<WorkspaceSnapshot> {
  const snapshot: WorkspaceSnapshot = { mode: "mtime", entries: [] };
  const pending = [{ directory: root, depth: 0 }];
  const deadline = performance.now() + 750;
  let remaining = 5000;
  for (const { directory, depth } of pending) {
    try {
      for await (const entry of await opendir(await checkedDirectory(directory))) {
        if (--remaining < 0 || performance.now() >= deadline) return { ...snapshot, incomplete: true };
        if (entry.isSymbolicLink() || excluded.has(entry.name.toLowerCase())) continue;
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (depth < 6) pending.push({ directory: file, depth: depth + 1 });
          else snapshot.incomplete = true;
        } else if (entry.isFile() && !/\.log$/i.test(entry.name)) {
          const item = await fileEntry(root, path.relative(root, file).split(path.sep).join("/"), "modified");
          if (item?.stamp) snapshot.entries.push(item);
        }
      }
    } catch { snapshot.incomplete = true; }
  }
  return snapshot;
}

async function scan(root: string): Promise<WorkspaceSnapshot> {
  for (let directory = root; ; directory = path.dirname(directory)) {
    const metadata = await lstat(path.join(directory, ".git")).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (metadata) break;
    if (directory === path.dirname(directory)) return scanByTime(root);
  }
  const signal = AbortSignal.timeout(5000);
  const git = createWorkspaceGitRunner(await resolveWorkspaceGit(root, process.env, { signal }));
  const prefix = await git(root, ["rev-parse", "--show-prefix"], signal, 8192);
  if (prefix.code && /not a git repository/i.test(prefix.stderr)) return scanByTime(root);
  if (prefix.code) throw new Error("git_root_unavailable");
  const base = prefix.stdout.toString("utf8").replace(/\r?\n$/, "");
  const config = await git(root, ["config", "--null", "--list", "--includes"], signal, 128 * 1024);
  if (config.code || unsafeWorkspaceGitConfig(config.stdout)) throw new Error("unsafe_git_config");
  const result = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all", "--", "."], signal, 2 * 1024 * 1024);
  if (result.code) throw new Error("git_status_unavailable");
  const entries = new Map<string, Entry>();
  const records = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout).split("\0");
  for (const record of records) {
    if (!record || !record.slice(3).startsWith(base)) continue;
    const name = record.slice(3 + base.length);
    if (!name || name.endsWith("/") || /^(?:workflow-outputs|node_modules)\//i.test(name) || name.split("/").includes("..")) continue;
    if (entries.size >= 5000 || signal.aborted) return { mode: "git", entries: [...entries.values()], incomplete: true };
    const item = await fileEntry(root, name, /[?A]/.test(record.slice(0, 2)) ? "added" : "modified");
    if (item) entries.set(name, item);
  }
  return { mode: "git", entries: [...entries.values()], incomplete: result.pathUnavailable };
}

export async function workspaceSnapshot(folder: string): Promise<WorkspaceSnapshot> {
  try {
    return await scan(await checkedDirectory(await resolveExistingWorkspaceDirectory(folder)));
  } catch {
    return { mode: "git", entries: [], incomplete: true };
  }
}

function changeStatus(prior: Entry | undefined, current: Entry): Status {
  if (!current.stamp) return "deleted";
  if (!prior) return current.status;
  return prior.stamp ? "modified" : "added";
}

export async function changedFiles(root: string, start: number, end: number, before?: WorkspaceSnapshot): Promise<Artifacts> {
  const after = await workspaceSnapshot(root);
  if (before && before.mode !== after.mode) return { files: [], scanIncomplete: true };
  const original = new Map(before?.entries.map(item => [item.path, item]));
  const changes = new Map<string, Status>();
  for (const item of after.entries) {
    const prior = original.get(item.path);
    original.delete(item.path);
    if (prior && prior.stamp === item.stamp) continue;
    if ((after.mode === "mtime" || !before) && (item.mtime === undefined || item.mtime < start || item.mtime > end)) continue;
    if (!prior && before?.incomplete) continue;
    changes.set(item.path, !prior && before && after.mode === "mtime" ? "added" : changeStatus(prior, item));
  }
  if (!after.incomplete) for (const prior of original.values()) {
    if (after.mode === "mtime") changes.set(prior.path, "deleted");
    else {
      const current = await fileEntry(root, prior.path, "modified").catch(() => undefined);
      if (current && current.stamp !== prior.stamp) changes.set(prior.path, changeStatus(prior, current));
    }
  }
  const files = [...changes.keys()].sort().slice(0, PROJECT_FILE_LIMIT);
  const fileCounts = { added: 0, modified: 0, deleted: 0 };
  for (const status of changes.values()) fileCounts[status]++;
  return { files, fileStatuses: files.map(file => changes.get(file)!), fileCounts, totalFiles: changes.size,
    ...(before?.incomplete || after.incomplete || changes.size > files.length ? { scanIncomplete: true } : {}) };
}
