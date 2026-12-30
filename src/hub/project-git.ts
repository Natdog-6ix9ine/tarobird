import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, lstat, mkdir, open, readdir, readFile, readlink, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** Git operations for source-v1 projects: one branch + worktree per write task and
 * one temporary detached worktree per merge. Never pushes, never deletes branches,
 * never rewrites the owner's folder except for an explicit fast-forward in finishMerge. */

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const FALLBACK_NAME = "Tarobot";
const FALLBACK_EMAIL = "tarobot@localhost";
const TASK_METADATA_FILE = "sa2-task.json";

export class ProjectGitError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ProjectGitError";
  }
}

export type ProjectRepository = {
  root: string;
  branch: string | null;
  head: string | null;
  hasUncommittedChanges: boolean;
};

export type PrepareTaskInput = { folder: string; worktreeRoot: string; seq: number; shortId: string; basedOn?: string };
export type PreparedTask = { branch: string; worktree: string; baseCommit: string };

export type InspectTaskInput = { folder: string; worktree: string; baseCommit: string };
export type ProjectTaskInspection = {
  commits: { hash: string; subject: string }[];
  changedFiles: string[];
  uncommittedFiles: string[];
};

export type CommitTaskInput = InspectTaskInput & { message: string };
export type CommittedTask = ProjectTaskInspection & { committed: boolean };

export type DiscardMergeInput = { folder: string; worktreeRoot: string; mergeId: string };
export type IntegrateInput = DiscardMergeInput & { branches: string[] };
export type IntegratedMerge =
  | { status: "ready"; worktree: string; baseBranch: string; baseCommit: string; mergeCommit: string; mergedBranches: string[] }
  | { status: "conflict"; worktree: string; baseBranch: string; baseCommit: string; conflictingFiles: string[]; conflictingBranch: string;
      /** This call finished an earlier conflict before it met this one. */ progressed?: true }
  | { status: "already_merged"; baseBranch: string; baseCommit: string };

/** `mergeCommit` is the commit that was tested and approved; anything else is refused. */
export type FinishMergeInput = { folder: string; worktreeRoot: string; mergeId: string; mergeCommit: string };
export type MergeRejectedReason =
  | "merge_not_found"
  | "merge_state_invalid"
  | "integration_dirty"
  | "merge_commit_changed"
  | "base_branch_changed"
  | "base_moved"
  | "not_fast_forward"
  | "uncommitted_changes_would_be_overwritten"
  | "fast_forward_failed";
export type MergeFinished =
  | { status: "fast_forwarded"; baseBranch: string; previousHead: string; head: string; alreadyApplied: boolean }
  | { status: "rejected"; reason: MergeRejectedReason; baseBranch?: string; currentBaseHead?: string; expectedBaseHead?: string; overlappingFiles?: string[]; message?: string };

export type RemoveWorktreeInput = { folder: string; worktreeRoot: string; worktree: string };
export type RemovedWorktree =
  | { removed: true; worktree: string }
  | { removed: false; reason: "outside_root" | "main_worktree" | "not_registered" | "not_clean" | "not_found" };

type GitResult = { code: number; stdout: string; stderr: string };
type GitOptions = { identity?: boolean; input?: string };
type LinkedWorktree = { path: string; gitDir: string };
type GitLocation = string | LinkedWorktree;
type WorktreeEntry = { path: string; branch: string | null; detached: boolean };
type TaskMetadata = { branch: string; baseCommit: string; seq: number; shortId: string };
type MergeTip = { branch: string; commit: string };
type MergeConflict = { file: string; fingerprint: string; markerSize: number };
type PendingMerge = MergeTip & { conflicts?: MergeConflict[] };
type MergeMetadata = { mergeId: string; baseBranch: string; baseCommit: string; branches: string[]; checkedOut?: true; pending?: PendingMerge; readyCommit?: string };

const GLOBAL_ARGS = [
  "-c", "core.quotepath=false", "-c", "core.longpaths=true", "--no-pager", "--literal-pathspecs", "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.protectNTFS=true", "-c", "core.protectHFS=true",
  "-c", "submodule.recurse=false", "-c", "rerere.enabled=false", "-c", "merge.autoStash=false",
  "-c", "merge.verifySignatures=false", "-c", "merge.conflictStyle=merge", "-c", "commit.gpgSign=false",
  "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "gc.autoDetach=false", "-c", "protocol.allow=never",
  "-c", "worktree.useRelativePaths=false", "-c", "core.checkStat=default",
];
const GIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
/** Kept out of a first commit made by the Host (local exclude file). The files stay in place. */
const NEW_REPOSITORY_EXCLUDES = ["node_modules/", ".venv/", "__pycache__/", ".env", ".env.*", "!.env.example", "*.pem", "*.key"];

function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^git_/i.test(key) && !/^GIT_(?:AUTHOR_(?:NAME|EMAIL)|COMMITTER_(?:NAME|EMAIL)|CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM))$/.test(key)) delete env[key];
  }
  return {
    ...env, GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no", GIT_EDITOR: "false", GIT_SEQUENCE_EDITOR: "false",
    GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1",
    LC_ALL: "C", LANG: "C",
  };
}

function runGit(args: string[], input?: string): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, {
      env: gitEnvironment(),
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: GIT_MAX_OUTPUT_BYTES,
      windowsHide: true,
      shell: false,
    }, (error, stdout, stderr) => {
      if (error) {
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
        if (failure.code === "ENOENT") {
          reject(new ProjectGitError("git_unavailable", `git executable not found: ${failure.message}`));
          return;
        }
        if (typeof failure.code === "string") {
          reject(new ProjectGitError("git_failed", failure.message));
          return;
        }
        if (failure.killed && failure.signal) {
          reject(new ProjectGitError("git_timeout", `git timed out after ${GIT_TIMEOUT_MS} ms`));
          return;
        }
      }
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

/** Pass a fallback identity for a single command when git has none configured.
 * Never writes git config. */
async function identityArgs(root: GitLocation): Promise<string[]> {
  const configuredName = (await gitIn(root, ["config", "--get", "user.name"])).stdout.trim();
  const configuredEmail = (await gitIn(root, ["config", "--get", "user.email"])).stdout.trim();
  const name = configuredName || process.env.GIT_AUTHOR_NAME || process.env.GIT_COMMITTER_NAME || "";
  const email = configuredEmail || process.env.GIT_AUTHOR_EMAIL || process.env.GIT_COMMITTER_EMAIL || process.env.EMAIL || "";
  const args: string[] = [];
  if (!name) args.push("-c", `user.name=${FALLBACK_NAME}`);
  if (!email) args.push("-c", `user.email=${FALLBACK_EMAIL}`);
  return args;
}

async function gitIn(root: GitLocation, args: string[], options: GitOptions = {}): Promise<GitResult> {
  const global = [...GLOBAL_ARGS];
  if (options.identity) global.push(...(await identityArgs(root)));
  if (["status", "add", "commit", "merge", "worktree", "diff"].includes(args[0])) {
    const drivers = await gitIn(root, ["config", "--null", "--name-only", "--get-regexp", "^(filter\\..*\\.(clean|smudge|process)|merge\\..*\\.driver)$"]);
    if (drivers.code > 1) throw gitFailure("unsafe_git_config", drivers, "Cannot check external Git drivers");
    for (const name of new Set(splitNul(drivers.stdout))) {
      if (name.startsWith("merge.")) {
        if (args[0] === "merge" && !args.includes("--ff-only")) {
          throw new ProjectGitError("unsafe_git_config", "Integration cannot use a repository with configured external merge drivers");
        }
      } else {
        if (/[=\r\n]/.test(name)) throw new ProjectGitError("unsafe_git_config", "Cannot disable an external Git filter");
        global.push("-c", `${name}=`);
      }
    }
  }
  const location = typeof root === "string" ? ["-C", root] : ["-C", root.path, `--git-dir=${root.gitDir}`, `--work-tree=${root.path}`];
  return runGit([...global, ...location, ...args], options.input);
}

function summarize(result: GitResult): string {
  return (result.stderr || result.stdout).trim().split(/\r?\n/).slice(0, 4).join(" | ").slice(0, 1000);
}

function gitFailure(code: string, result: GitResult, context: string): ProjectGitError {
  const detail = summarize(result);
  return new ProjectGitError(code, detail ? `${context}: ${detail}` : context);
}

function splitNul(value: string): string[] {
  return value.split("\0").filter(entry => entry.length > 0);
}

/** `git status --porcelain=v1 -z --no-renames` records are `XY path\0`. */
function splitStatus(value: string): string[] {
  return value.split("\0").filter(entry => entry.length > 0).map(entry => entry.slice(3));
}

function normalizedKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(left: string, right: string): boolean {
  return normalizedKey(left) === normalizedKey(right);
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function validateSegment(value: string, label: string): void {
  if (typeof value !== "string" || value.length > 64 || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value)) {
    throw new ProjectGitError("invalid_input", `${label} must be 1-64 letters, digits, dots, dashes or underscores and end with a letter or digit`);
  }
}

function validateSeq(seq: number): void {
  if (!Number.isSafeInteger(seq) || seq <= 0) throw new ProjectGitError("invalid_input", "seq must be a positive integer");
}

function validateBranchName(branch: string): void {
  const invalid = typeof branch !== "string" || branch.length === 0 || branch.length > 200 || branch === "@" ||
    branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".") ||
    branch.endsWith(".lock") || branch.includes("..") || branch.includes("//") || branch.includes("@{") ||
    /[\s~^:?*\[\\\x00-\x1f\x7f]/.test(branch) ||
    branch.split("/").some(part => part.length === 0 || part.startsWith(".") || part.endsWith(".lock") || part.endsWith("."));
  if (invalid) throw new ProjectGitError("invalid_branch", `Invalid branch name: ${branch}`);
}

function branchRef(branch: string): string {
  return `refs/heads/${branch}`;
}

async function folderDirectory(folder: string): Promise<string> {
  const resolved = path.resolve(folder);
  const info = await stat(resolved).catch(() => undefined);
  if (!info?.isDirectory()) throw new ProjectGitError("folder_not_found", `Folder does not exist or is not a directory: ${resolved}`);
  return resolved;
}

// One operation at a time per repository (keyed by the shared git common directory,
// or by the input path while a folder is not a repository yet).
const repositoryLocks = new Map<string, Promise<void>>();

async function repositoryKey(folder: string): Promise<string> {
  let result = await gitIn(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (result.code !== 0) result = await gitIn(folder, ["rev-parse", "--git-common-dir"]);
  const common = result.code === 0 ? result.stdout.trim().split(/\r?\n/)[0] : "";
  if (common) return `git:${normalizedKey(path.resolve(folder, common))}`;
  return `path:${normalizedKey(folder)}`;
}

async function withRepositoryLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = repositoryLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const chained = previous.then(() => current);
  repositoryLocks.set(key, chained);
  try {
    await previous;
    return await action();
  } finally {
    release();
    if (repositoryLocks.get(key) === chained) repositoryLocks.delete(key);
  }
}

async function resolveRoot(folder: string): Promise<string> {
  const resolved = await folderDirectory(folder);
  const result = await gitIn(resolved, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) throw gitFailure("not_a_repository", result, `Not a git repository: ${resolved}`);
  return path.resolve(result.stdout.trim());
}

async function currentBranch(root: GitLocation): Promise<string | null> {
  const result = await gitIn(root, ["symbolic-ref", "--quiet", "HEAD"]);
  const ref = result.stdout.trim();
  return result.code === 0 && ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

async function currentHead(root: GitLocation): Promise<string | null> {
  const result = await gitIn(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

async function statusPaths(root: GitLocation, untracked: "all" | "no"): Promise<string[]> {
  const args = ["status", "--porcelain=v1", "-z", `--untracked-files=${untracked}`, "--no-renames", "--ignore-submodules=all"];
  const result = await gitIn(root, args);
  if (result.code !== 0) throw gitFailure("git_status_failed", result, "Cannot read repository status");
  return splitStatus(result.stdout);
}

async function branchCommit(root: string, branch: string): Promise<string | null> {
  const result = await gitIn(root, ["rev-parse", "--verify", "--quiet", `${branchRef(branch)}^{commit}`]);
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

async function mergeBase(root: string, left: string, right: string): Promise<string | null> {
  const result = await gitIn(root, ["merge-base", left, right]);
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

async function ensureUnoccupied(target: string): Promise<void> {
  const existing = await lstat(target).catch(() => undefined);
  if (existing) throw new ProjectGitError("worktree_path_exists", `Worktree path already exists: ${target}`);
}

async function entryInfo(file: string) {
  try { return await lstat(file); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

async function openRegular(file: string, expected: Awaited<ReturnType<typeof lstat>>) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await handle.stat();
    if (actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino) return handle;
    throw new ProjectGitError("worktree_unsafe_content", "File changed while being checked");
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readGitPointer(file: string): Promise<string | undefined> {
  const info = await entryInfo(file);
  if (!info?.isFile() || info.size > 64 * 1024) return undefined;
  const handle = await openRegular(file, info);
  try {
    const buffer = Buffer.alloc(64 * 1024 + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead === buffer.length) return undefined;
    const contents = buffer.toString("utf8", 0, bytesRead).replace(/\r?\n$/, "");
    return contents.includes("\0") ? undefined : contents;
  } finally { await handle.close(); }
}

async function commonGitDir(root: string): Promise<string> {
  const result = await gitIn(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (result.code !== 0 || !result.stdout.trim()) throw gitFailure("worktree_invalid", result, "Cannot resolve project worktree registry");
  return path.resolve(result.stdout.trim());
}

function matchesGitPointer(value: string, from: string, expected: string): boolean {
  const spelling = (file: string) => process.platform === "win32" ? file.replace(/\//g, "\\").toLowerCase() : file;
  return spelling(value) === spelling(expected) || spelling(value) === spelling(path.relative(from, expected));
}

/** Discover the admin directory from the owner's repository, then check both pointers.
 * Subsequent Git commands pin that directory explicitly rather than trusting .git again. */
async function verifyLinkedWorktree(root: string, worktree: string): Promise<LinkedWorktree> {
  const invalid = () => new ProjectGitError("worktree_invalid", `Not an intact linked worktree of the project: ${worktree}`);
  try {
    if (samePath(root, worktree) || !(await entryInfo(worktree))?.isDirectory()) throw invalid();
    const common = await commonGitDir(root);
    const registry = path.join(common, "worktrees");
    if (!(await entryInfo(registry))?.isDirectory()) throw invalid();
    const marker = path.join(worktree, ".git");
    for (const entry of await readdir(registry, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const gitDir = path.join(registry, entry.name);
      const backlink = await readGitPointer(path.join(gitDir, "gitdir"));
      if (!backlink || !samePath(path.resolve(gitDir, backlink), marker)) continue;
      const commonPointer = await readGitPointer(path.join(gitDir, "commondir"));
      const forward = await readGitPointer(marker);
      if (commonPointer && samePath(path.resolve(gitDir, commonPointer), common) && forward?.startsWith("gitdir: ") &&
          matchesGitPointer(forward.slice(8), worktree, gitDir)) return { path: worktree, gitDir };
      throw invalid();
    }
  } catch (error) {
    if (error instanceof ProjectGitError && error.code !== "worktree_unsafe_content") throw error;
    throw invalid();
  }
  throw invalid();
}

/** Git can probe nested repositories during ordinary status/staging. Check before it
 * walks the tree; POSIX symlinks are Git link blobs, not directories to descend into. */
async function assertSafeWorktree(worktree: LinkedWorktree): Promise<void> {
  const result = await gitIn(worktree, ["ls-files", "--stage", "-z"]);
  if (result.code !== 0) throw gitFailure("git_index_failed", result, "Cannot inspect linked worktree index");
  const tracked = splitNul(result.stdout);
  if (tracked.some(entry => entry.startsWith("160000 "))) {
    throw new ProjectGitError("worktree_unsafe_content", "Gitlinks are not supported in executor worktrees");
  }
  await assertSafeFiles(worktree, !tracked.some(entry => entry.slice(entry.indexOf("\t") + 1).split("/").some(part => INSTALLED_DEPENDENCIES.test(part))));
}

/** Package managers link folders inside node_modules. Those files are never staged
 * unless the repository tracks them, so an untracked install is not inspected. */
const INSTALLED_DEPENDENCIES = /^(?:node_modules|\.venv)$/i;

async function assertSafeFiles(worktree: LinkedWorktree, skipDependencies: boolean): Promise<void> {
  const stack = [worktree.path];
  while (stack.length > 0) {
    const directory = stack.pop()!;
    if (!(await entryInfo(directory))?.isDirectory()) throw new ProjectGitError("worktree_unsafe_content", "Worktree directory was replaced");
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (directory === worktree.path && entry.name === ".git") continue;
      if (skipDependencies && INSTALLED_DEPENDENCIES.test(entry.name)) continue;
      if (/^(?:\.git|git~1)[ .]*$/i.test(entry.name) ||
          (process.platform === "win32" && entry.isSymbolicLink()) ||
          (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink())) {
        throw new ProjectGitError("worktree_unsafe_content", "Worktree contains a nested Git marker, reparse point or special file");
      }
      if (entry.isDirectory()) stack.push(path.join(directory, entry.name));
    }
  }
}

async function assertNoGitlinks(root: string, commit: string): Promise<void> {
  const result = await gitIn(root, ["ls-tree", "-rz", commit]);
  if (result.code !== 0) throw gitFailure("git_index_failed", result, "Cannot inspect commit tree");
  if (splitNul(result.stdout).some(entry => entry.startsWith("160000 "))) {
    throw new ProjectGitError("worktree_unsafe_content", "Gitlinks are not supported in executor worktrees");
  }
}

async function worktreeGitDir(worktree: string): Promise<string> {
  let result = await gitIn(worktree, ["rev-parse", "--absolute-git-dir"]);
  if (result.code === 0 && result.stdout.trim()) return path.resolve(result.stdout.trim());
  result = await gitIn(worktree, ["rev-parse", "--git-dir"]);
  if (result.code !== 0 || !result.stdout.trim()) throw gitFailure("worktree_invalid", result, "Cannot resolve worktree git directory");
  return path.resolve(worktree, result.stdout.trim());
}

async function writeMetadata(file: string, data: unknown): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(data), { encoding: "utf8", flag: "wx" });
  await rename(temp, file);
}

async function readMetadata<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function listWorktrees(root: string): Promise<WorktreeEntry[]> {
  const result = await gitIn(root, ["worktree", "list", "--porcelain", "-z"]);
  if (result.code !== 0) throw gitFailure("worktree_list_failed", result, "Cannot list worktrees");
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  const flush = () => { if (current) { entries.push(current); current = null; } };
  for (const line of result.stdout.split("\0")) {
    if (line.length === 0) { flush(); continue; }
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: path.resolve(line.slice("worktree ".length)), branch: null, detached: false };
    } else if (current) {
      if (line.startsWith("branch ")) current.branch = line.slice(7).replace(/^refs\/heads\//, "");
      else if (line === "detached") current.detached = true;
    }
  }
  flush();
  return entries;
}

async function describeRepository(root: string): Promise<ProjectRepository> {
  const branch = await currentBranch(root);
  const head = await currentHead(root);
  const dirty = await statusPaths(root, "all");
  return { root, branch, head, hasUncommittedChanges: dirty.length > 0 };
}

async function taskBaseCommit(root: string, branch: string, worktree: LinkedWorktree): Promise<string> {
  const metadata = await readMetadata<TaskMetadata>(path.join(worktree.gitDir, TASK_METADATA_FILE));
  if (metadata?.branch === branch && GIT_HASH.test(metadata.baseCommit)) {
    const valid = await gitIn(root, ["rev-parse", "--verify", "--quiet", `${metadata.baseCommit}^{commit}`]);
    if (valid.code === 0) return metadata.baseCommit;
  }
  const tip = await branchCommit(root, branch);
  const head = await currentHead(root);
  if (tip && head) {
    const base = await mergeBase(root, branchRef(branch), head);
    return base ?? tip;
  }
  if (tip) return tip;
  throw new ProjectGitError("branch_missing", `Task branch not found: ${branch}`);
}

async function removeIntegrationWorktree(root: string, worktree: LinkedWorktree): Promise<void> {
  const verified = await verifyLinkedWorktree(root, worktree.path);
  const remove = await gitIn(root, ["worktree", "remove", "--force", verified.path]);
  if (remove.code !== 0) throw gitFailure("worktree_remove_failed", remove, "Cannot remove integration worktree");
}

function pathOverlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

async function createFirstCommit(root: string): Promise<void> {
  const info = path.join(await worktreeGitDir(root), "info");
  await mkdir(info, { recursive: true });
  await appendFile(path.join(info, "exclude"), `\n${NEW_REPOSITORY_EXCLUDES.join("\n")}\n`, "utf8");
  const add = await gitIn(root, ["add", "-A"]);
  if (add.code !== 0) throw gitFailure("git_add_failed", add, "Cannot stage the first commit");
  const commit = await gitIn(root, ["commit", "--allow-empty", "-m", "Initial commit"], { identity: true });
  if (commit.code !== 0) throw gitFailure("git_commit_failed", commit, "Cannot create the first commit");
}

/** Ensure the folder is a repository with at least one commit, which worktrees need.
 * A repository that already has commits, and its uncommitted changes, are untouched. A
 * repository without any commit (also: an interrupted initialisation) gets its first one. */
export async function ensureRepository(folder: string): Promise<ProjectRepository> {
  const resolved = await folderDirectory(folder);
  const key = await repositoryKey(resolved);
  return withRepositoryLock(key, async () => {
    const directory = await folderDirectory(folder);
    const existing = await gitIn(directory, ["rev-parse", "--show-toplevel"]);
    let root: string;
    if (existing.code === 0 && existing.stdout.trim()) {
      root = path.resolve(existing.stdout.trim());
    } else if (/not a git repository/i.test(existing.stderr)) {
      const init = await gitIn(directory, ["init", "--quiet"]);
      if (init.code !== 0) throw gitFailure("git_init_failed", init, "Cannot initialise git repository");
      const top = await gitIn(directory, ["rev-parse", "--show-toplevel"]);
      if (top.code !== 0 || !top.stdout.trim()) throw gitFailure("git_init_failed", top, "Cannot resolve repository root");
      root = path.resolve(top.stdout.trim());
    } else {
      throw gitFailure("git_failed", existing, "Cannot inspect repository");
    }
    if (!(await currentHead(root))) await createFirstCommit(root);
    return describeRepository(root);
  });
}

/** Create (or recover) the task branch and its worktree from the current HEAD, or from the
 * branch in `basedOn` while HEAD does not contain that work yet. */
export async function prepareTask(input: PrepareTaskInput): Promise<PreparedTask> {
  const { folder, worktreeRoot, seq, shortId, basedOn } = input;
  validateSeq(seq);
  if (basedOn !== undefined) validateBranchName(basedOn);
  validateSegment(shortId, "shortId");
  const branch = `sa2/${seq}-${shortId}`;
  validateBranchName(branch);
  const directory = await folderDirectory(folder);
  const worktreeBase = path.resolve(worktreeRoot);
  const worktree = path.join(worktreeBase, `task-${seq}-${shortId}`);
  if (!isStrictlyInside(worktreeBase, worktree)) throw new ProjectGitError("invalid_input", "Task worktree must be inside worktreeRoot");
  const key = await repositoryKey(directory);
  return withRepositoryLock(key, async () => {
    const root = await resolveRoot(directory);
    if (samePath(worktree, root)) throw new ProjectGitError("invalid_input", "Task worktree cannot be the owner's repository");
    const head = await currentHead(root);
    if (!head) throw new ProjectGitError("no_commits", "Repository has no HEAD commit");
    const entries = await listWorktrees(root);
    const existing = entries.find(entry => samePath(entry.path, worktree));
    if (existing) {
      if (existing.branch !== branch) throw new ProjectGitError("worktree_conflict", `Worktree already exists for another branch: ${worktree}`);
      const baseCommit = await taskBaseCommit(root, branch, await verifyLinkedWorktree(root, worktree));
      return { branch, worktree: path.resolve(existing.path), baseCommit };
    }
    await ensureUnoccupied(worktree);
    const existingBranch = await branchCommit(root, branch);
    let start = head;
    if (basedOn !== undefined) {
      const tip = await branchCommit(root, basedOn);
      if (!tip) throw new ProjectGitError("branch_not_found", `Branch not found: ${basedOn}`);
      if (!(await isAncestor(root, tip, head))) start = tip;
    }
    await assertNoGitlinks(root, existingBranch ?? start);
    try { await mkdir(worktreeBase, { recursive: true }); }
    catch (error) { throw new ProjectGitError("worktree_root_failed", `Cannot create worktree root: ${error instanceof Error ? error.message : String(error)}`); }
    const args = existingBranch ? [worktree, branch] : ["-b", branch, worktree, start];
    const add = await gitIn(root, ["worktree", "add", ...args]);
    if (add.code !== 0) throw gitFailure("worktree_add_failed", add, "Cannot create task worktree");
    const baseCommit = existingBranch ? (await mergeBase(root, existingBranch, start)) ?? existingBranch : start;
    const linked = await verifyLinkedWorktree(root, worktree);
    await writeMetadata(path.join(linked.gitDir, TASK_METADATA_FILE), { branch, baseCommit, seq, shortId } satisfies TaskMetadata);
    return { branch, worktree, baseCommit };
  });
}

async function withTaskWorktree<T>(input: InspectTaskInput, action: (worktree: LinkedWorktree) => Promise<T>): Promise<T> {
  if (!GIT_HASH.test(input.baseCommit)) throw new ProjectGitError("invalid_input", "baseCommit must be a full commit hash");
  const directory = await folderDirectory(input.folder);
  return withRepositoryLock(await repositoryKey(directory), async () => {
    const worktree = await verifyLinkedWorktree(await resolveRoot(directory), path.resolve(input.worktree));
    const verified = await gitIn(worktree, ["rev-parse", "--verify", "--quiet", `${input.baseCommit}^{commit}`]);
    if (verified.code !== 0) throw new ProjectGitError("base_commit_not_found", `Base commit not found: ${input.baseCommit}`);
    await assertSafeWorktree(worktree);
    return action(worktree);
  });
}

async function inspectLinkedTask(worktree: LinkedWorktree, baseCommit: string): Promise<ProjectTaskInspection> {
  if (!(await currentHead(worktree))) throw new ProjectGitError("no_commits", "Worktree has no HEAD commit");
  const log = await gitIn(worktree, ["log", "--format=%H %s", `${baseCommit}..HEAD`]);
  if (log.code !== 0) throw gitFailure("git_log_failed", log, "Cannot list task commits");
  const commits = log.stdout.split(/\r?\n/).filter(Boolean).map(line => {
    const split = line.indexOf(" ");
    return split < 0 ? { hash: line, subject: "" } : { hash: line.slice(0, split), subject: line.slice(split + 1) };
  });
  const diff = await gitIn(worktree, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", `${baseCommit}..HEAD`]);
  if (diff.code !== 0) throw gitFailure("git_diff_failed", diff, "Cannot list changed files");
  return { commits, changedFiles: splitNul(diff.stdout), uncommittedFiles: await statusPaths(worktree, "all") };
}

export async function inspectTask(input: InspectTaskInput): Promise<ProjectTaskInspection> {
  return withTaskWorktree(input, worktree => inspectLinkedTask(worktree, input.baseCommit));
}

async function stageableUntracked(worktree: LinkedWorktree): Promise<string[]> {
  const args = ["ls-files", "--others", "-z"];
  const visible = await gitIn(worktree, [...args, "--exclude-standard"]);
  if (visible.code !== 0) throw gitFailure("git_index_failed", visible, "Cannot list untracked files");
  if (!visible.stdout) return [];
  const excluded = await gitIn(worktree, [...args, "--ignored", ...NEW_REPOSITORY_EXCLUDES.flatMap(pattern => ["--exclude", pattern])]);
  if (excluded.code !== 0) throw gitFailure("git_index_failed", excluded, "Cannot check Host staging exclusions");
  const blocked = new Set(splitNul(excluded.stdout));
  return splitNul(visible.stdout).filter(file => !blocked.has(file));
}

async function stageChanges(worktree: LinkedWorktree): Promise<void> {
  const untracked = await stageableUntracked(worktree);
  const tracked = await gitIn(worktree, ["add", "-u"]);
  if (tracked.code !== 0) throw gitFailure("git_add_failed", tracked, "Cannot stage tracked changes");
  if (untracked.length > 0) {
    const added = await gitIn(worktree, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: `${untracked.join("\0")}\0` });
    if (added.code !== 0) throw gitFailure("git_add_failed", added, "Cannot stage untracked changes");
  }
}

async function commitChanges(worktree: LinkedWorktree, message: string, merge = false): Promise<boolean> {
  await stageChanges(worktree);
  if (!merge) {
    const staged = await gitIn(worktree, ["diff", "--cached", "--quiet", "--no-ext-diff", "--no-textconv"]);
    if (staged.code === 0) return false;
    if (staged.code !== 1) throw gitFailure("git_diff_failed", staged, "Cannot inspect staged changes");
  }
  const result = await gitIn(worktree, ["commit", "--no-edit", "--cleanup=verbatim", "--file=-"], {
    identity: true, input: message.endsWith("\n") ? message : `${message}\n`,
  });
  if (result.code !== 0) throw gitFailure("git_commit_failed", result, "Cannot commit executor changes");
  return true;
}

async function mergeHead(worktree: LinkedWorktree): Promise<string | null> {
  const result = await gitIn(worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  return result.code === 0 ? result.stdout.trim() : null;
}

/** Commit the executor's turn on its assigned branch; a clean retry is a no-op. */
export async function commitTask(input: CommitTaskInput): Promise<CommittedTask> {
  if (typeof input.message !== "string" || !input.message.trim() || input.message.includes("\0")) {
    throw new ProjectGitError("invalid_input", "A non-empty commit message is required");
  }
  return withTaskWorktree(input, async worktree => {
    if (!(await currentBranch(worktree)) || await mergeHead(worktree)) {
      throw new ProjectGitError("task_state_invalid", "Task worktree must be on a branch with no merge in progress");
    }
    const committed = await commitChanges(worktree, input.message);
    return { committed, ...(await inspectLinkedTask(worktree, input.baseCommit)) };
  });
}

async function isAncestor(root: GitLocation, commit: string, head: string): Promise<boolean> {
  const result = await gitIn(root, ["merge-base", "--is-ancestor", commit, head]);
  if (result.code > 1) throw gitFailure("git_merge_failed", result, "Cannot test merge ancestry");
  return result.code === 0;
}

async function unmergedPaths(worktree: LinkedWorktree): Promise<string[]> {
  const result = await gitIn(worktree, ["ls-files", "--unmerged", "-z"]);
  if (result.code !== 0) throw gitFailure("git_index_failed", result, "Cannot read unmerged index entries");
  return [...new Set(splitNul(result.stdout).map(entry => entry.slice(entry.indexOf("\t") + 1)))];
}

async function conflictContents(worktree: LinkedWorktree, file: string, markerSize: number): Promise<{ fingerprint: string; hasMarkers: boolean }> {
  const parts = file.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git" ||
      (process.platform === "win32" && /[\\:]/.test(part)))) {
    throw new ProjectGitError("worktree_unsafe_content", "Unsafe conflict path");
  }
  let target = worktree.path;
  for (const part of parts.slice(0, -1)) {
    target = path.join(target, part);
    if (!(await entryInfo(target))?.isDirectory()) return { fingerprint: "missing", hasMarkers: false };
  }
  target = path.join(target, parts[parts.length - 1]);
  const info = await entryInfo(target);
  if (!info || info.isDirectory()) return { fingerprint: "missing", hasMarkers: false };
  if (info.isSymbolicLink()) return { fingerprint: `link:${await readlink(target)}`, hasMarkers: false };
  if (!info.isFile()) throw new ProjectGitError("worktree_unsafe_content", "Conflict path is not a regular file");
  const handle = await openRegular(target, info);
  const hash = createHash("sha256");
  const marker = new RegExp(`^([<=>|])\\1{${markerSize - 1}}(?:[ \r]|$)`);
  let hasMarkers = false;
  let prefix = "";
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      if (!hasMarkers) {
        const lines = (chunk as Buffer).toString("latin1").split("\n");
        for (const [index, line] of lines.entries()) {
          prefix = (prefix + line).slice(0, markerSize + 1);
          if (index < lines.length - 1) {
            hasMarkers ||= marker.test(prefix);
            prefix = "";
          }
        }
      }
    }
    return { fingerprint: hash.digest("hex"), hasMarkers: hasMarkers || marker.test(prefix) };
  } finally { await handle.close(); }
}

async function snapshotConflicts(worktree: LinkedWorktree, files: string[]): Promise<MergeConflict[]> {
  if (files.length === 0) return [];
  const attrs = await gitIn(worktree, ["check-attr", "-z", "--stdin", "conflict-marker-size"], { input: `${files.join("\0")}\0` });
  if (attrs.code !== 0) throw gitFailure("git_merge_failed", attrs, "Cannot read conflict marker sizes");
  const values = attrs.stdout.split("\0");
  const sizes = new Map<string, number>();
  for (let index = 0; index + 2 < values.length; index += 3) sizes.set(values[index], Number(values[index + 2]));
  const conflicts: MergeConflict[] = [];
  for (const file of files) {
    const size = sizes.get(file) ?? 0;
    const markerSize = Number.isInteger(size) && size > 0 && size <= 0x7fffffff ? size : 7;
    const { fingerprint } = await conflictContents(worktree, file, markerSize);
    conflicts.push({ file, fingerprint, markerSize });
  }
  return conflicts;
}

async function resumePendingMerge(worktree: LinkedWorktree, receipt: string, metadata: MergeMetadata): Promise<string[]> {
  const tip = await mergeHead(worktree);
  const pending = metadata.pending;
  const unmerged = new Set(await unmergedPaths(worktree));
  if (!tip) {
    if (unmerged.size > 0) throw new ProjectGitError("merge_state_invalid", "Unmerged index with no merge in progress");
    return [];
  }
  if (!pending || pending.commit !== tip) throw new ProjectGitError("merge_state_invalid", "Unexpected merge in progress");
  if (!pending.conflicts) {
    pending.conflicts = await snapshotConflicts(worktree, [...unmerged]);
    await writeMetadata(receipt, metadata);
    if (unmerged.size > 0) return [...unmerged];
  }
  const unresolved: string[] = [];
  for (const conflict of pending.conflicts) {
    const current = await conflictContents(worktree, conflict.file, conflict.markerSize);
    const stillUnmerged = unmerged.delete(conflict.file);
    if (current.hasMarkers || (stillUnmerged && current.fingerprint === conflict.fingerprint)) unresolved.push(conflict.file);
  }
  if (unmerged.size > 0) throw new ProjectGitError("merge_state_invalid", "Unexpected unmerged paths");
  if (unresolved.length === 0) await commitChanges(worktree, `Merge branch '${pending.branch}'`, true);
  return unresolved;
}

function integrationPath(worktreeRoot: string, mergeId: string): string {
  validateSegment(mergeId, "mergeId");
  return path.resolve(worktreeRoot, `merge-${mergeId}`);
}

/** Keep the receipt in the owner's Git directory, including before worktree creation. */
async function integrationReceipt(root: string, target: string): Promise<string> {
  const key = createHash("sha256").update(normalizedKey(target)).digest("hex");
  return path.join(await commonGitDir(root), `sa2-merge-${key}.json`);
}

async function removeIntegration(root: string, worktree: LinkedWorktree, receipt: string): Promise<void> {
  await removeIntegrationWorktree(root, worktree);
  await unlink(receipt);
}

/** Resume an integration without replacing the worktree or touching the owner's base. */
export async function integrate(input: IntegrateInput): Promise<IntegratedMerge> {
  const { folder, worktreeRoot, branches, mergeId } = input;
  const target = integrationPath(worktreeRoot, mergeId);
  if (!Array.isArray(branches) || branches.length === 0 || branches.length > 64) {
    throw new ProjectGitError("invalid_input", "Expected 1-64 branches to merge");
  }
  for (const branch of branches) validateBranchName(branch);
  const directory = await folderDirectory(folder);
  return withRepositoryLock(await repositoryKey(directory), async () => {
    const root = await resolveRoot(directory);
    if (samePath(root, target)) throw new ProjectGitError("invalid_input", "Merge worktree cannot be the owner's repository");
    const receipt = await integrationReceipt(root, target);
    const baseBranch = await currentBranch(root);
    if (!baseBranch) throw new ProjectGitError("base_branch_unavailable", "The project folder is not on a branch");
    const baseCommit = await currentHead(root);
    if (!baseCommit) throw new ProjectGitError("no_commits", "Repository has no HEAD commit");
    const tips: MergeTip[] = [];
    for (const branch of branches) {
      const commit = await branchCommit(root, branch);
      if (!commit) throw new ProjectGitError("branch_not_found", `Branch not found: ${branch}`);
      tips.push({ branch, commit });
    }
    const existing = (await listWorktrees(root)).find(entry => samePath(entry.path, target));
    let worktree: LinkedWorktree;
    let metadata: MergeMetadata;
    if (existing) {
      worktree = await verifyLinkedWorktree(root, target);
      const saved = await readMetadata<MergeMetadata>(receipt);
      if (!existing.detached || !saved || saved.mergeId !== mergeId || !GIT_HASH.test(saved.baseCommit) ||
          !Array.isArray(saved.branches) || saved.branches.length !== branches.length ||
          saved.branches.some((branch, index) => branch !== branches[index])) {
        throw new ProjectGitError("merge_state_invalid", "Integration worktree does not match the requested merge");
      }
      if (saved.baseBranch !== baseBranch) throw new ProjectGitError("base_branch_changed", "The project folder is on a different base branch");
      metadata = saved;
    } else {
      await ensureUnoccupied(target);
      let alreadyMerged = true;
      for (const tip of tips) {
        if (!(await isAncestor(root, tip.commit, baseCommit))) { alreadyMerged = false; break; }
      }
      if (alreadyMerged) return { status: "already_merged", baseBranch, baseCommit };
      await assertNoGitlinks(root, baseCommit);
      try { await mkdir(path.resolve(worktreeRoot), { recursive: true }); }
      catch { throw new ProjectGitError("worktree_root_failed", "Cannot create integration worktree root"); }
      metadata = { mergeId, baseBranch, baseCommit, branches };
      await writeMetadata(receipt, metadata);
      const add = await gitIn(root, ["worktree", "add", "--detach", target, baseCommit]);
      if (add.code !== 0) throw gitFailure("worktree_add_failed", add, "Cannot create integration worktree");
      worktree = await verifyLinkedWorktree(root, target);
    }
    await assertSafeWorktree(worktree);
    if (!metadata.checkedOut) {
      if (await currentHead(worktree) !== metadata.baseCommit || await mergeHead(worktree) || (await statusPaths(worktree, "all")).length > 0) {
        throw new ProjectGitError("merge_state_invalid", "Integration checkout did not complete cleanly");
      }
      metadata.checkedOut = true;
      await writeMetadata(receipt, metadata);
    }
    const solving = !!metadata.pending?.conflicts?.length && !!(await mergeHead(worktree));
    const conflict = (conflictingFiles: string[], conflictingBranch: string, progressed = false): IntegratedMerge =>
      ({ status: "conflict", worktree: target, baseBranch, baseCommit, conflictingFiles, conflictingBranch, ...(progressed ? { progressed } : {}) });
    const remaining = await resumePendingMerge(worktree, receipt, metadata);
    if (remaining.length > 0) return conflict(remaining, metadata.pending!.branch);
    await commitChanges(worktree, "Apply integration test fixes");
    for (const tip of [{ branch: baseBranch, commit: baseCommit }, ...tips]) {
      if (await isAncestor(worktree, tip.commit, "HEAD")) continue;
      await assertNoGitlinks(root, tip.commit);
      metadata.pending = tip;
      delete metadata.readyCommit;
      await writeMetadata(receipt, metadata);
      const merge = await gitIn(worktree, ["merge", "-s", "ort", "--no-commit", "--no-ff", "--no-edit", "--no-overwrite-ignore", tip.commit], { identity: true });
      if (!(await mergeHead(worktree))) {
        if (merge.code !== 0) throw gitFailure("git_merge_failed", merge, `Cannot merge branch ${tip.branch}`);
        throw new ProjectGitError("merge_state_invalid", "Git did not record the expected pending merge");
      }
      const conflictingFiles = await resumePendingMerge(worktree, receipt, metadata);
      if (conflictingFiles.length > 0) return conflict(conflictingFiles, tip.branch, solving);
    }
    const mergeCommit = await currentHead(worktree);
    if (!mergeCommit) throw new ProjectGitError("no_commits", "Integration worktree has no HEAD commit");
    delete metadata.pending;
    metadata.baseCommit = baseCommit;
    metadata.readyCommit = mergeCommit;
    await writeMetadata(receipt, metadata);
    return { status: "ready", worktree: target, baseBranch, baseCommit, mergeCommit, mergedBranches: [...branches] };
  });
}

/** Remove only an integration owned by this merge ID, without changing any branch. */
export async function discardMerge(input: DiscardMergeInput): Promise<void> {
  const target = integrationPath(input.worktreeRoot, input.mergeId);
  const directory = await folderDirectory(input.folder);
  return withRepositoryLock(await repositoryKey(directory), async () => {
    const root = await resolveRoot(directory);
    const existing = (await listWorktrees(root)).find(entry => samePath(entry.path, target));
    const receipt = await integrationReceipt(root, target);
    if (!existing && !(await entryInfo(target))) {
      if (await entryInfo(receipt)) await unlink(receipt);
      return;
    }
    const worktree = await verifyLinkedWorktree(root, target);
    const metadata = await readMetadata<MergeMetadata>(receipt);
    if (!existing?.detached || metadata?.mergeId !== input.mergeId) {
      throw new ProjectGitError("merge_state_invalid", "Worktree is not owned by this merge");
    }
    await assertSafeFiles(worktree, true);
    await removeIntegration(root, worktree, receipt);
  });
}

/** Fast-forward the base branch to the tested merge commit, only when the base has not
 * moved and the owner's uncommitted changes would not be overwritten. */
export async function finishMerge(input: FinishMergeInput): Promise<MergeFinished> {
  const { folder, worktreeRoot, mergeId } = input;
  validateSegment(mergeId, "mergeId");
  if (!GIT_HASH.test(input.mergeCommit)) throw new ProjectGitError("invalid_input", "mergeCommit must be a full commit hash");
  const directory = await folderDirectory(folder);
  const target = integrationPath(worktreeRoot, mergeId);
  const key = await repositoryKey(directory);
  return withRepositoryLock(key, async () => {
    const root = await resolveRoot(directory);
    if (samePath(target, root)) throw new ProjectGitError("invalid_input", "Merge worktree cannot be the owner's repository");
    const entries = await listWorktrees(root);
    const entry = entries.find(item => samePath(item.path, target));
    if (!entry) return { status: "rejected", reason: "merge_not_found" };
    const worktree = await verifyLinkedWorktree(root, target);
    const receipt = await integrationReceipt(root, target);
    const metadata = await readMetadata<MergeMetadata>(receipt);
    if (!entry.detached || !metadata || metadata.mergeId !== mergeId || typeof metadata.baseBranch !== "string" || !GIT_HASH.test(metadata.baseCommit)) {
      return { status: "rejected", reason: "merge_state_invalid" };
    }
    try { validateBranchName(metadata.baseBranch); }
    catch { return { status: "rejected", reason: "merge_state_invalid" }; }
    await assertSafeWorktree(worktree);
    if (await mergeHead(worktree) || (await statusPaths(worktree, "no")).length || (await stageableUntracked(worktree)).length) {
      return { status: "rejected", reason: "integration_dirty", baseBranch: metadata.baseBranch };
    }
    const mergeCommit = await currentHead(worktree);
    if (!mergeCommit || !GIT_HASH.test(mergeCommit)) return { status: "rejected", reason: "merge_state_invalid" };
    if (mergeCommit.toLowerCase() !== input.mergeCommit.toLowerCase()) return { status: "rejected", reason: "merge_commit_changed", baseBranch: metadata.baseBranch };
    if (mergeCommit !== metadata.readyCommit) return { status: "rejected", reason: "merge_state_invalid", baseBranch: metadata.baseBranch };
    const branchNow = await currentBranch(root);
    const currentBaseHead = await currentHead(root);
    if (!branchNow || branchNow !== metadata.baseBranch || !currentBaseHead) {
      return { status: "rejected", reason: "base_branch_changed", baseBranch: metadata.baseBranch, ...(currentBaseHead ? { currentBaseHead } : {}) };
    }
    if (currentBaseHead.toLowerCase() === mergeCommit.toLowerCase()) {
      await removeIntegration(root, worktree, receipt).catch(() => undefined);
      return { status: "fast_forwarded", baseBranch: metadata.baseBranch, previousHead: metadata.baseCommit, head: mergeCommit, alreadyApplied: true };
    }
    if (currentBaseHead.toLowerCase() !== metadata.baseCommit.toLowerCase()) {
      return { status: "rejected", reason: "base_moved", baseBranch: metadata.baseBranch, currentBaseHead, expectedBaseHead: metadata.baseCommit };
    }
    const ancestor = await gitIn(root, ["merge-base", "--is-ancestor", metadata.baseCommit, mergeCommit]);
    if (ancestor.code !== 0) {
      return { status: "rejected", reason: "not_fast_forward", baseBranch: metadata.baseBranch, currentBaseHead, expectedBaseHead: metadata.baseCommit };
    }
    const changed = await gitIn(root, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", metadata.baseCommit, mergeCommit]);
    if (changed.code !== 0) throw gitFailure("git_diff_failed", changed, "Cannot compare base and merge commit");
    const changedPaths = splitNul(changed.stdout);
    const dirtyPaths = await statusPaths(root, "all");
    const overlappingFiles = dirtyPaths.filter(file => changedPaths.some(changedPath => pathOverlaps(file, changedPath)));
    if (overlappingFiles.length > 0) {
      return { status: "rejected", reason: "uncommitted_changes_would_be_overwritten", baseBranch: metadata.baseBranch, currentBaseHead, expectedBaseHead: metadata.baseCommit, overlappingFiles };
    }
    const ff = await gitIn(root, ["merge", "--ff-only", "--no-overwrite-ignore", mergeCommit], { identity: true });
    if (ff.code !== 0) {
      return { status: "rejected", reason: "fast_forward_failed", baseBranch: metadata.baseBranch, currentBaseHead, expectedBaseHead: metadata.baseCommit, message: summarize(ff) };
    }
    await removeIntegration(root, worktree, receipt).catch(() => undefined);
    return { status: "fast_forwarded", baseBranch: metadata.baseBranch, previousHead: metadata.baseCommit, head: mergeCommit, alreadyApplied: false };
  });
}

/** Remove a clean worktree registered under worktreeRoot. Never deletes a branch. */
export async function removeWorktree(input: RemoveWorktreeInput): Promise<RemovedWorktree> {
  const { folder, worktreeRoot } = input;
  const directory = await folderDirectory(folder);
  const worktreeBase = path.resolve(worktreeRoot);
  const worktree = path.resolve(input.worktree);
  const key = await repositoryKey(directory);
  return withRepositoryLock(key, async () => {
    const root = await resolveRoot(directory);
    if (samePath(worktree, root)) return { removed: false, reason: "main_worktree" };
    if (samePath(worktree, worktreeBase) || !isStrictlyInside(worktreeBase, worktree)) return { removed: false, reason: "outside_root" };
    const entries = await listWorktrees(root);
    const entry = entries.find(item => samePath(item.path, worktree));
    if (!(await entryInfo(worktree))) return { removed: false, reason: "not_found" };
    if (!entry) return { removed: false, reason: "not_registered" };
    const linked = await verifyLinkedWorktree(root, worktree);
    await assertSafeWorktree(linked);
    if (await mergeHead(linked) || (await statusPaths(linked, "all")).length > 0) return { removed: false, reason: "not_clean" };
    await removeIntegrationWorktree(root, linked);
    return { removed: true, worktree };
  });
}
