import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/** Git operations for source-v1 projects: one branch + worktree per write task and
 * one temporary detached worktree per merge. Never pushes, never deletes branches,
 * never rewrites the owner's folder except for an explicit fast-forward in finishMerge. */

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const FALLBACK_NAME = "Tarobot";
const FALLBACK_EMAIL = "tarobot@localhost";
const TASK_METADATA_FILE = "sa2-task.json";
const MERGE_METADATA_FILE = "sa2-merge.json";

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

export type PrepareTaskInput = { folder: string; worktreeRoot: string; seq: number; shortId: string };
export type PreparedTask = { branch: string; worktree: string; baseCommit: string };

export type InspectTaskInput = { worktree: string; baseCommit: string };
export type ProjectTaskInspection = {
  commits: { hash: string; subject: string }[];
  changedFiles: string[];
  uncommittedFiles: string[];
};

export type PrepareMergeInput = { folder: string; worktreeRoot: string; branches: string[]; mergeId: string };
export type PreparedMerge =
  | { status: "ready"; worktree: string; baseBranch: string; baseCommit: string; mergeCommit: string; mergedBranches: string[] }
  | { status: "conflict"; baseBranch: string; baseCommit: string; conflictingFiles: string[]; conflictingBranch: string; mergedBranches: string[] };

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
type GitOptions = { identity?: boolean; disableSigning?: boolean };
type WorktreeEntry = { path: string; head: string | null; branch: string | null; detached: boolean };
type TaskMetadata = { branch: string; baseCommit: string; seq: number; shortId: string };
type MergeMetadata = { mergeId: string; baseBranch: string; baseCommit: string; branches: string[] };

const GLOBAL_ARGS = ["-c", "core.quotepath=false", "--no-pager"];
const GIT_HASH = /^[0-9a-f]{40,64}$/i;
/** Kept out of a first commit made by the Host (local exclude file). The files stay in place. */
const NEW_REPOSITORY_EXCLUDES = ["node_modules/", ".venv/", "__pycache__/", ".env", ".env.*", "!.env.example", "*.pem", "*.key"];

function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no",
    GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1",
    LC_ALL: "C", LANG: "C",
  };
}

function runGit(args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile("git", args, {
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
  });
}

/** Pass a fallback identity for a single command when git has none configured.
 * Never writes git config. */
async function identityArgs(root: string): Promise<string[]> {
  const configuredName = (await gitIn(root, ["config", "--get", "user.name"])).stdout.trim();
  const configuredEmail = (await gitIn(root, ["config", "--get", "user.email"])).stdout.trim();
  const name = configuredName || process.env.GIT_AUTHOR_NAME || process.env.GIT_COMMITTER_NAME || "";
  const email = configuredEmail || process.env.GIT_AUTHOR_EMAIL || process.env.GIT_COMMITTER_EMAIL || process.env.EMAIL || "";
  const args: string[] = [];
  if (!name) args.push("-c", `user.name=${FALLBACK_NAME}`);
  if (!email) args.push("-c", `user.email=${FALLBACK_EMAIL}`);
  return args;
}

async function gitIn(root: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  const global = [...GLOBAL_ARGS];
  if (options.identity) global.push(...(await identityArgs(root)));
  if (options.disableSigning) global.push("-c", "commit.gpgsign=false");
  return runGit([...global, "-C", root, ...args]);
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

async function currentBranch(root: string): Promise<string | null> {
  const result = await gitIn(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

async function currentHead(root: string): Promise<string | null> {
  const result = await gitIn(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

async function statusPaths(root: string, untracked: "all" | "no"): Promise<string[]> {
  const args = ["status", "--porcelain=v1", "-z", `--untracked-files=${untracked}`, "--no-renames"];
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

async function worktreeGitDir(worktree: string): Promise<string> {
  let result = await gitIn(worktree, ["rev-parse", "--absolute-git-dir"]);
  if (result.code === 0 && result.stdout.trim()) return path.resolve(result.stdout.trim());
  result = await gitIn(worktree, ["rev-parse", "--git-dir"]);
  if (result.code !== 0 || !result.stdout.trim()) throw gitFailure("worktree_invalid", result, "Cannot resolve worktree git directory");
  return path.resolve(worktree, result.stdout.trim());
}

async function writeMetadata(worktree: string, file: string, data: unknown): Promise<void> {
  const directory = await worktreeGitDir(worktree);
  await writeFile(path.join(directory, file), JSON.stringify(data), "utf8");
}

async function readMetadata<T>(worktree: string, file: string): Promise<T | undefined> {
  try {
    const directory = await worktreeGitDir(worktree);
    return JSON.parse(await readFile(path.join(directory, file), "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function listWorktrees(root: string): Promise<WorktreeEntry[]> {
  const result = await gitIn(root, ["worktree", "list", "--porcelain"]);
  if (result.code !== 0) throw gitFailure("worktree_list_failed", result, "Cannot list worktrees");
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  const flush = () => { if (current) { entries.push(current); current = null; } };
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.length === 0) { flush(); continue; }
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: path.resolve(line.slice("worktree ".length)), head: null, branch: null, detached: false };
    } else if (current) {
      if (line.startsWith("HEAD ")) current.head = line.slice(5).trim() || null;
      else if (line.startsWith("branch ")) current.branch = line.slice(7).replace(/^refs\/heads\//, "");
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

async function taskBaseCommit(root: string, branch: string, worktree: string): Promise<string> {
  const metadata = await readMetadata<TaskMetadata>(worktree, TASK_METADATA_FILE);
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

async function abortMerge(worktree: string): Promise<void> {
  const inMerge = await gitIn(worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  if (inMerge.code === 0) await gitIn(worktree, ["merge", "--abort"]);
}

async function removeIntegrationWorktree(root: string, worktree: string): Promise<void> {
  const remove = await gitIn(root, ["worktree", "remove", "--force", worktree]);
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
  const commit = await gitIn(root, ["commit", "--allow-empty", "-m", "Initial commit"], { identity: true, disableSigning: true });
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

/** Create (or recover) the task branch and its worktree from the current HEAD. */
export async function prepareTask(input: PrepareTaskInput): Promise<PreparedTask> {
  const { folder, worktreeRoot, seq, shortId } = input;
  validateSeq(seq);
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
      const baseCommit = await taskBaseCommit(root, branch, worktree);
      return { branch, worktree: path.resolve(existing.path), baseCommit };
    }
    await ensureUnoccupied(worktree);
    try { await mkdir(worktreeBase, { recursive: true }); }
    catch (error) { throw new ProjectGitError("worktree_root_failed", `Cannot create worktree root: ${error instanceof Error ? error.message : String(error)}`); }
    const existingBranch = await branchCommit(root, branch);
    if (existingBranch) {
      const add = await gitIn(root, ["worktree", "add", worktree, branch]);
      if (add.code !== 0) throw gitFailure("worktree_add_failed", add, "Cannot add task worktree");
      const baseCommit = (await mergeBase(root, branchRef(branch), head)) ?? existingBranch;
      await writeMetadata(worktree, TASK_METADATA_FILE, { branch, baseCommit, seq, shortId } satisfies TaskMetadata);
      return { branch, worktree, baseCommit };
    }
    const add = await gitIn(root, ["worktree", "add", "-b", branch, worktree, head]);
    if (add.code !== 0) throw gitFailure("worktree_add_failed", add, "Cannot create task branch and worktree");
    await writeMetadata(worktree, TASK_METADATA_FILE, { branch, baseCommit: head, seq, shortId } satisfies TaskMetadata);
    return { branch, worktree, baseCommit: head };
  });
}

/** Commits since the base, files changed by those commits, and uncommitted files. */
export async function inspectTask(input: InspectTaskInput): Promise<ProjectTaskInspection> {
  const worktree = path.resolve(input.worktree);
  const baseCommit = input.baseCommit;
  if (!GIT_HASH.test(baseCommit)) throw new ProjectGitError("invalid_input", "baseCommit must be a full commit hash");
  const key = await repositoryKey(worktree);
  return withRepositoryLock(key, async () => {
    const info = await stat(worktree).catch(() => undefined);
    if (!info?.isDirectory()) throw new ProjectGitError("worktree_not_found", `Worktree does not exist: ${worktree}`);
    const verified = await gitIn(worktree, ["rev-parse", "--verify", "--quiet", `${baseCommit}^{commit}`]);
    if (verified.code !== 0) throw new ProjectGitError("base_commit_not_found", `Base commit not found: ${baseCommit}`);
    const head = await currentHead(worktree);
    if (!head) throw new ProjectGitError("no_commits", "Worktree has no HEAD commit");
    const log = await gitIn(worktree, ["log", "--format=%H %s", `${baseCommit}..HEAD`]);
    if (log.code !== 0) throw gitFailure("git_log_failed", log, "Cannot list task commits");
    const commits = log.stdout.split(/\r?\n/).filter(line => line.length > 0).map(line => {
      const split = line.indexOf(" ");
      return split < 0 ? { hash: line, subject: "" } : { hash: line.slice(0, split), subject: line.slice(split + 1) };
    });
    const diff = await gitIn(worktree, ["diff", "--name-only", "--no-renames", "-z", `${baseCommit}..HEAD`]);
    if (diff.code !== 0) throw gitFailure("git_diff_failed", diff, "Cannot list changed files");
    const uncommittedFiles = await statusPaths(worktree, "all");
    return { commits, changedFiles: splitNul(diff.stdout), uncommittedFiles };
  });
}

async function clearStaleIntegrationWorktree(root: string, worktree: string, worktreeBase: string): Promise<void> {
  const entries = await listWorktrees(root);
  const existing = entries.find(entry => samePath(entry.path, worktree));
  if (!existing) return;
  if (!isStrictlyInside(worktreeBase, existing.path) || !existing.detached) {
    throw new ProjectGitError("worktree_conflict", `A worktree not owned by this merge already exists: ${worktree}`);
  }
  await abortMerge(worktree);
  await removeIntegrationWorktree(root, worktree);
}

/** Create a temporary detached integration worktree from the base HEAD and merge the
 * branches in order. On conflict the integration worktree is discarded and the
 * conflicting files are returned; the owner's folder is never touched. */
export async function prepareMerge(input: PrepareMergeInput): Promise<PreparedMerge> {
  const { folder, worktreeRoot, branches, mergeId } = input;
  validateSegment(mergeId, "mergeId");
  if (!Array.isArray(branches) || branches.length === 0) throw new ProjectGitError("invalid_input", "At least one branch is required");
  if (branches.length > 64) throw new ProjectGitError("invalid_input", "Too many branches to merge");
  for (const branch of branches) validateBranchName(branch);
  const directory = await folderDirectory(folder);
  const worktreeBase = path.resolve(worktreeRoot);
  const worktree = path.join(worktreeBase, `merge-${mergeId}`);
  if (!isStrictlyInside(worktreeBase, worktree)) throw new ProjectGitError("invalid_input", "Merge worktree must be inside worktreeRoot");
  const key = await repositoryKey(directory);
  return withRepositoryLock(key, async () => {
    const root = await resolveRoot(directory);
    if (samePath(worktree, root)) throw new ProjectGitError("invalid_input", "Merge worktree cannot be the owner's repository");
    const baseHead = await currentHead(root);
    if (!baseHead) throw new ProjectGitError("no_commits", "Repository has no HEAD commit");
    const baseBranch = await currentBranch(root);
    if (!baseBranch) throw new ProjectGitError("base_branch_unavailable", "The project folder is not on a branch");
    for (const branch of branches) {
      if (!(await branchCommit(root, branch))) throw new ProjectGitError("branch_not_found", `Branch not found: ${branch}`);
    }
    await clearStaleIntegrationWorktree(root, worktree, worktreeBase);
    await ensureUnoccupied(worktree);
    try { await mkdir(worktreeBase, { recursive: true }); }
    catch (error) { throw new ProjectGitError("worktree_root_failed", `Cannot create worktree root: ${error instanceof Error ? error.message : String(error)}`); }
    const add = await gitIn(root, ["worktree", "add", "--detach", worktree, baseHead]);
    if (add.code !== 0) throw gitFailure("worktree_add_failed", add, "Cannot create integration worktree");
    await writeMetadata(worktree, MERGE_METADATA_FILE, { mergeId, baseBranch, baseCommit: baseHead, branches } satisfies MergeMetadata);
    const mergedBranches: string[] = [];
    for (const branch of branches) {
      const merge = await gitIn(worktree, ["merge", "--no-ff", "--no-edit", branchRef(branch)], { identity: true, disableSigning: true });
      if (merge.code === 0) { mergedBranches.push(branch); continue; }
      const unmerged = await gitIn(worktree, ["diff", "--name-only", "--diff-filter=U", "-z"]);
      const conflictingFiles = unmerged.code === 0 ? splitNul(unmerged.stdout) : [];
      const inMerge = await gitIn(worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
      if (conflictingFiles.length > 0 || inMerge.code === 0) {
        await abortMerge(worktree);
        await removeIntegrationWorktree(root, worktree);
        return { status: "conflict", baseBranch, baseCommit: baseHead, conflictingFiles, conflictingBranch: branch, mergedBranches };
      }
      await abortMerge(worktree);
      await removeIntegrationWorktree(root, worktree);
      throw gitFailure("merge_failed", merge, `Cannot merge branch ${branch}`);
    }
    const mergeCommit = await currentHead(worktree);
    if (!mergeCommit) throw new ProjectGitError("git_merge_failed", "Integration worktree has no HEAD");
    return { status: "ready", worktree, baseBranch, baseCommit: baseHead, mergeCommit, mergedBranches };
  });
}

/** Fast-forward the base branch to the tested merge commit, only when the base has not
 * moved and the owner's uncommitted changes would not be overwritten. */
export async function finishMerge(input: FinishMergeInput): Promise<MergeFinished> {
  const { folder, worktreeRoot, mergeId } = input;
  validateSegment(mergeId, "mergeId");
  if (!GIT_HASH.test(input.mergeCommit)) throw new ProjectGitError("invalid_input", "mergeCommit must be a full commit hash");
  const directory = await folderDirectory(folder);
  const worktreeBase = path.resolve(worktreeRoot);
  const worktree = path.join(worktreeBase, `merge-${mergeId}`);
  if (!isStrictlyInside(worktreeBase, worktree)) throw new ProjectGitError("invalid_input", "Merge worktree must be inside worktreeRoot");
  const key = await repositoryKey(directory);
  return withRepositoryLock(key, async () => {
    const root = await resolveRoot(directory);
    if (samePath(worktree, root)) throw new ProjectGitError("invalid_input", "Merge worktree cannot be the owner's repository");
    const entries = await listWorktrees(root);
    if (!entries.some(entry => samePath(entry.path, worktree))) return { status: "rejected", reason: "merge_not_found" };
    const metadata = await readMetadata<MergeMetadata>(worktree, MERGE_METADATA_FILE);
    if (!metadata || metadata.mergeId !== mergeId || typeof metadata.baseBranch !== "string" || !GIT_HASH.test(metadata.baseCommit)) {
      return { status: "rejected", reason: "merge_state_invalid" };
    }
    try { validateBranchName(metadata.baseBranch); }
    catch { return { status: "rejected", reason: "merge_state_invalid" }; }
    const inMerge = await gitIn(worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
    const trackedChanges = await statusPaths(worktree, "no");
    if (inMerge.code === 0 || trackedChanges.length > 0) return { status: "rejected", reason: "integration_dirty", baseBranch: metadata.baseBranch };
    const mergeCommit = await currentHead(worktree);
    if (!mergeCommit || !GIT_HASH.test(mergeCommit)) return { status: "rejected", reason: "merge_state_invalid" };
    if (mergeCommit.toLowerCase() !== input.mergeCommit.toLowerCase()) return { status: "rejected", reason: "merge_commit_changed", baseBranch: metadata.baseBranch };
    const branchNow = await currentBranch(root);
    const currentBaseHead = await currentHead(root);
    if (!branchNow || branchNow !== metadata.baseBranch || !currentBaseHead) {
      return { status: "rejected", reason: "base_branch_changed", baseBranch: metadata.baseBranch, ...(currentBaseHead ? { currentBaseHead } : {}) };
    }
    if (currentBaseHead.toLowerCase() === mergeCommit.toLowerCase()) {
      await removeIntegrationWorktree(root, worktree).catch(() => undefined);
      return { status: "fast_forwarded", baseBranch: metadata.baseBranch, previousHead: metadata.baseCommit, head: mergeCommit, alreadyApplied: true };
    }
    if (currentBaseHead.toLowerCase() !== metadata.baseCommit.toLowerCase()) {
      return { status: "rejected", reason: "base_moved", baseBranch: metadata.baseBranch, currentBaseHead, expectedBaseHead: metadata.baseCommit };
    }
    const ancestor = await gitIn(root, ["merge-base", "--is-ancestor", metadata.baseCommit, mergeCommit]);
    if (ancestor.code !== 0) {
      return { status: "rejected", reason: "not_fast_forward", baseBranch: metadata.baseBranch, currentBaseHead, expectedBaseHead: metadata.baseCommit };
    }
    const changed = await gitIn(root, ["diff", "--name-only", "--no-renames", "-z", metadata.baseCommit, mergeCommit]);
    if (changed.code !== 0) throw gitFailure("git_diff_failed", changed, "Cannot compare base and merge commit");
    const changedPaths = splitNul(changed.stdout);
    const dirtyPaths = await statusPaths(root, "all");
    const overlappingFiles = dirtyPaths.filter(file => changedPaths.some(changedPath => pathOverlaps(file, changedPath)));
    if (overlappingFiles.length > 0) {
      return { status: "rejected", reason: "uncommitted_changes_would_be_overwritten", baseBranch: metadata.baseBranch, currentBaseHead, expectedBaseHead: metadata.baseCommit, overlappingFiles };
    }
    const ff = await gitIn(root, ["merge", "--ff-only", mergeCommit], { identity: true, disableSigning: true });
    if (ff.code !== 0) {
      return { status: "rejected", reason: "fast_forward_failed", baseBranch: metadata.baseBranch, currentBaseHead, expectedBaseHead: metadata.baseCommit, message: summarize(ff) };
    }
    await removeIntegrationWorktree(root, worktree).catch(() => undefined);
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
    const info = await stat(worktree).catch(() => undefined);
    if (!info?.isDirectory()) return { removed: false, reason: "not_found" };
    if (!entry) return { removed: false, reason: "not_registered" };
    const inMerge = await gitIn(worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
    const dirty = await statusPaths(worktree, "all");
    if (inMerge.code === 0 || dirty.length > 0) return { removed: false, reason: "not_clean" };
    const remove = await gitIn(root, ["worktree", "remove", worktree]);
    if (remove.code !== 0) {
      if (/modified or untracked/i.test(remove.stderr)) return { removed: false, reason: "not_clean" };
      throw gitFailure("worktree_remove_failed", remove, "Cannot remove worktree");
    }
    return { removed: true, worktree };
  });
}
