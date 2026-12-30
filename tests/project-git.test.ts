import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  commitTask, discardMerge, ensureRepository, finishMerge, inspectTask, integrate, prepareTask, removeWorktree, ProjectGitError,
} from "../src/hub/project-git.js";

const T = 60_000;
/** Git hides .git on Windows, and opening a hidden file with "w" fails there. */
const overwrite = (file: string, data: Buffer) => writeFile(file, data, { flag: "r+" }).then(() => truncate(file, data.length));
const roots: string[] = [];
const savedEnv = new Map<string, string | undefined>();
const isolatedKeys = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"];

beforeAll(() => {
  for (const key of isolatedKeys) savedEnv.set(key, process.env[key]);
  const nullFile = process.platform === "win32" ? "NUL" : "/dev/null";
  process.env.GIT_CONFIG_GLOBAL = nullFile;
  process.env.GIT_CONFIG_SYSTEM = nullFile;
  for (const key of isolatedKeys.slice(2)) delete process.env[key];
});

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

async function tempRoot(prefix = "project-git-"): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function git(cwd: string, args: string[], options: { expectFailure?: boolean } = {}): string {
  const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.expectFailure) throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
  return result.stdout;
}

async function initRepo(directory: string, files: Record<string, string> = { "base.txt": "base\n" }): Promise<{ root: string; base: string }> {
  await mkdir(directory, { recursive: true });
  git(directory, ["init", "-q"]);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "base"]);
  return { root: directory, base: git(directory, ["rev-parse", "HEAD"]).trim() };
}

async function commitFile(repo: string, name: string, content: string, message = `change ${name}`): Promise<string> {
  const file = path.join(repo, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

describe("project-git", () => {
  it("initialises a non-repository folder with a first commit and a per-command fallback identity", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "我的 项目");
    await mkdir(path.join(folder, "sub dir"), { recursive: true });
    await writeFile(path.join(folder, "说明 文件.txt"), "hello 世界\n");
    await writeFile(path.join(folder, "sub dir", "a.txt"), "a\n");

    const repo = await ensureRepository(folder);
    expect(repo.root).toBe(path.resolve(folder));
    expect(repo.branch).toBeTruthy();
    expect(repo.branch).toBe(git(folder, ["symbolic-ref", "--short", "HEAD"]).trim());
    expect(repo.head).toMatch(/^[0-9a-f]{40,64}$/);
    expect(repo.hasUncommittedChanges).toBe(false);
    expect(git(folder, ["status", "--porcelain"])).toBe("");
    expect(git(folder, ["show", `${repo.head}:说明 文件.txt`])).toBe("hello 世界\n");
    expect(git(folder, ["show", `${repo.head}:sub dir/a.txt`])).toBe("a\n");
    expect(git(folder, ["log", "-1", "--format=%an|%ae"])).toBe("Tarobot|tarobot@localhost\n");

    const config = await readFile(path.join(folder, ".git", "config"), "utf8");
    expect(config).not.toMatch(/user\.(name|email)|\[user\]/);
    expect(git(folder, ["config", "--local", "--get", "user.name"], { expectFailure: true }).trim()).toBe("");
    expect(git(folder, ["config", "--local", "--get", "user.email"], { expectFailure: true }).trim()).toBe("");

    const again = await ensureRepository(folder);
    expect(again).toEqual(repo);
    expect(git(folder, ["rev-list", "--count", "HEAD"]).trim()).toBe("1");
  }, T);

  it("initialises an empty folder with an empty first commit", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "empty");
    await mkdir(folder);
    const repo = await ensureRepository(folder);
    expect(repo.root).toBe(path.resolve(folder));
    expect(repo.head).toMatch(/^[0-9a-f]{40,64}$/);
    expect(repo.hasUncommittedChanges).toBe(false);
    expect(git(folder, ["rev-list", "--count", "HEAD"]).trim()).toBe("1");
  }, T);

  it("finishes an interrupted initialisation and keeps secrets and dependencies out of the first commit", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "interrupted");
    await mkdir(path.join(folder, "node_modules", "dep"), { recursive: true });
    await writeFile(path.join(folder, "node_modules", "dep", "index.js"), "x\n");
    await writeFile(path.join(folder, ".env"), "PLACEHOLDER=1\n");
    await writeFile(path.join(folder, ".env.example"), "PLACEHOLDER=\n");
    await writeFile(path.join(folder, "app.js"), "app\n");
    git(folder, ["init", "-q"]);

    const repo = await ensureRepository(folder);
    expect(repo.head).toMatch(/^[0-9a-f]{40,64}$/);
    expect(repo.hasUncommittedChanges).toBe(false);
    expect(git(folder, ["ls-files"]).trim().split("\n")).toEqual([".env.example", "app.js"]);
    expect(await readFile(path.join(folder, ".env"), "utf8")).toBe("PLACEHOLDER=1\n");
  }, T);

  it("refuses a merge commit other than the one that was tested", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo);
    const task = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 1, shortId: "extra1" });
    await commitFile(task.worktree, "alpha.txt", "alpha\n");
    const prepared = await integrate({ folder: repo, worktreeRoot: worktrees, branches: [task.branch], mergeId: "extra" });
    if (prepared.status !== "ready") throw new Error("expected ready merge");
    await commitFile(prepared.worktree, "late.txt", "added after approval\n");
    expect(await finishMerge({ folder: repo, worktreeRoot: worktrees, mergeId: "extra", mergeCommit: prepared.mergeCommit }))
      .toMatchObject({ status: "rejected", reason: "merge_commit_changed" });
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(base);
  }, T);

  it("leaves an existing repository and its uncommitted changes intact", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "repo");
    const { base } = await initRepo(repo);
    await writeFile(path.join(repo, "base.txt"), "modified locally\n");
    await writeFile(path.join(repo, "untracked.txt"), "new file\n");
    await writeFile(path.join(repo, "staged.txt"), "staged\n");
    git(repo, ["add", "staged.txt"]);
    const beforeStatus = git(repo, ["status", "--porcelain=v1"]);
    const beforeHead = git(repo, ["rev-parse", "HEAD"]).trim();
    const beforeBranch = git(repo, ["branch", "--show-current"]).trim();

    const result = await ensureRepository(repo);
    expect(result).toEqual({ root: path.resolve(repo), branch: beforeBranch, head: base, hasUncommittedChanges: true });
    expect(beforeHead).toBe(base);
    expect(git(repo, ["status", "--porcelain=v1"])).toBe(beforeStatus);
    expect(await readFile(path.join(repo, "base.txt"), "utf8")).toBe("modified locally\n");
    expect(await readFile(path.join(repo, "untracked.txt"), "utf8")).toBe("new file\n");
    expect(git(repo, ["stash", "list"])).toBe("");
    expect(git(repo, ["rev-list", "--count", "HEAD"]).trim()).toBe("1");

    const nested = path.join(repo, "nested", "dir");
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, "note.txt"), "nested\n");
    const fromSubfolder = await ensureRepository(nested);
    expect(fromSubfolder.root).toBe(path.resolve(repo));
    expect(fromSubfolder.branch).toBe(beforeBranch);
    expect(fromSubfolder.head).toBe(base);
    expect(fromSubfolder.hasUncommittedChanges).toBe(true);
    expect(git(repo, ["status", "--porcelain=v1"])).toContain("nested/");
    expect(await readFile(path.join(repo, "base.txt"), "utf8")).toBe("modified locally\n");
  }, T);

  it("starts a task from another task's unmerged branch, and from HEAD once that work is merged", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo, { "shared.txt": "base\n" });
    const where = { folder: repo, worktreeRoot: worktrees };
    const first = await prepareTask({ ...where, seq: 1, shortId: "first1" });
    const work = await commitFile(first.worktree, "alpha.txt", "alpha\n", "add alpha");

    const input = { ...where, seq: 2, shortId: "second", basedOn: first.branch };
    const second = await prepareTask(input);
    expect(second.baseCommit).toBe(work);
    expect(await readFile(path.join(second.worktree, "alpha.txt"), "utf8")).toBe("alpha\n");
    await commitFile(second.worktree, "beta.txt", "beta\n", "add beta");
    expect(await prepareTask(input)).toEqual(second);
    expect((await inspectTask({ folder: repo, worktree: second.worktree, baseCommit: second.baseCommit })).changedFiles).toEqual(["beta.txt"]);
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(base);
    await expect(prepareTask({ ...where, seq: 3, shortId: "third3", basedOn: "sa2/9-absent" })).rejects.toMatchObject({ code: "branch_not_found" });

    const merged = await integrate({ ...where, branches: [first.branch, second.branch], mergeId: "both" });
    if (merged.status !== "ready") throw new Error("expected ready merge");
    expect(await finishMerge({ ...where, mergeId: "both", mergeCommit: merged.mergeCommit })).toMatchObject({ status: "fast_forwarded" });
    const third = await prepareTask({ ...where, seq: 3, shortId: "third3", basedOn: first.branch });
    expect(third.baseCommit).toBe(git(repo, ["rev-parse", "HEAD"]).trim());
    expect(await readFile(path.join(third.worktree, "beta.txt"), "utf8")).toBe("beta\n");
  }, T);

  it("prepares two parallel task worktrees and inspects commits, changed files and uncommitted files", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo, { "shared.txt": "base\n" });

    const [first, second] = await Promise.all([
      prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 1, shortId: "aaa111" }),
      prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 2, shortId: "bbb222" }),
    ]);
    expect(first).toEqual({ branch: "sa2/1-aaa111", worktree: path.join(worktrees, "task-1-aaa111"), baseCommit: base });
    expect(second).toEqual({ branch: "sa2/2-bbb222", worktree: path.join(worktrees, "task-2-bbb222"), baseCommit: base });
    expect(first.worktree).not.toBe(second.worktree);
    expect(git(first.worktree, ["branch", "--show-current"]).trim()).toBe(first.branch);
    expect(git(second.worktree, ["branch", "--show-current"]).trim()).toBe(second.branch);
    expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(3);
    expect(await inspectTask({ folder: repo, worktree: first.worktree, baseCommit: base })).toEqual({ commits: [], changedFiles: [], uncommittedFiles: [] });

    const firstCommit = await commitFile(first.worktree, "alpha.txt", "alpha\n", "add alpha");
    await commitFile(second.worktree, "beta.txt", "beta\n", "add beta");
    const inspected = await inspectTask({ folder: repo, worktree: first.worktree, baseCommit: base });
    expect(inspected).toEqual({ commits: [{ hash: firstCommit, subject: "add alpha" }], changedFiles: ["alpha.txt"], uncommittedFiles: [] });

    await writeFile(path.join(first.worktree, "draft.txt"), "draft\n");
    await writeFile(path.join(first.worktree, "alpha.txt"), "alpha changed\n");
    const dirty = await inspectTask({ folder: repo, worktree: first.worktree, baseCommit: base });
    expect(dirty.commits).toEqual(inspected.commits);
    expect(dirty.changedFiles).toEqual(["alpha.txt"]);
    expect(dirty.uncommittedFiles.sort()).toEqual(["alpha.txt", "draft.txt"]);

    // The owner's folder is untouched by both tasks.
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(base);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(await readFile(path.join(repo, "shared.txt"), "utf8")).toBe("base\n");
    expect(git(second.worktree, ["show", "HEAD:beta.txt"])).toBe("beta\n");
  }, T);

  it("commits added, modified and deleted files on the task branch and is a no-op on retry", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "repo");
    const worktreeRoot = path.join(root, "worktrees");
    const { base } = await initRepo(folder, {
      "keep.txt": "initial\n", "remove.txt": "remove\n", "tracked.key": "tracked fixture\n",
      ".gitignore": "ignored/.env.example\n",
    });
    const task = await prepareTask({ folder, worktreeRoot, seq: 1, shortId: "commit" });
    const input = { folder, ...task, message: "Executor changes" };
    expect(await commitTask(input)).toEqual({ committed: false, commits: [], changedFiles: [], uncommittedFiles: [] });

    const files = {
      "keep.txt": "changed\n", "new file.txt": "new\n", "tracked.key": "changed tracked fixture\n",
      ".env": "FIXTURE=1\n", ".env.example": "FIXTURE=\n", "nested/.env.test": "FIXTURE=2\n",
      "node_modules/dep/a.js": "sample\n", "nested/private.pem": "fixture\n", "ignored/.env.example": "ignored\n",
    };
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(task.worktree, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    await rm(path.join(task.worktree, "remove.txt"));
    const first = await commitTask(input);
    expect(first).toEqual({
      committed: true, commits: [{ hash: git(task.worktree, ["rev-parse", "HEAD"]).trim(), subject: input.message }],
      changedFiles: [".env.example", "keep.txt", "new file.txt", "remove.txt", "tracked.key"],
      uncommittedFiles: [".env", "nested/.env.test", "nested/private.pem", "node_modules/dep/a.js"],
    });
    expect(await commitTask(input)).toEqual({ ...first, committed: false });
    expect(git(task.worktree, ["branch", "--show-current"]).trim()).toBe(task.branch);
    expect(git(folder, ["rev-parse", "HEAD"]).trim()).toBe(base);
  }, T);

  it("refuses a task .git pointer redirected to another registered worktree", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "repo");
    const worktreeRoot = path.join(root, "worktrees");
    const { base } = await initRepo(folder);
    const input = { folder, worktreeRoot, seq: 1, shortId: "redirect" };
    const one = await prepareTask(input);
    const two = await prepareTask({ ...input, seq: 2 });
    await overwrite(path.join(one.worktree, ".git"), await readFile(path.join(two.worktree, ".git")));
    await writeFile(path.join(one.worktree, "change.txt"), "executor write\n");

    await expect(commitTask({ folder, ...one, message: "Refuse" })).rejects.toMatchObject({ code: "worktree_invalid" });
    await expect(inspectTask({ folder, ...one })).rejects.toMatchObject({ code: "worktree_invalid" });
    await expect(prepareTask(input)).rejects.toMatchObject({ code: "worktree_invalid" });
    expect(git(two.worktree, ["rev-parse", "HEAD"]).trim()).toBe(base);
    expect(git(two.worktree, ["status", "--porcelain"])).toBe("");
  }, T);

  it("refuses nested Git markers and never stages the contents of an outside directory link", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "repo");
    const outside = path.join(root, "outside");
    const worktreeRoot = path.join(root, "worktrees");
    await initRepo(folder);
    await initRepo(outside, { "outside.txt": "outside fixture\n" });
    const task = await prepareTask({ folder, worktreeRoot, seq: 1, shortId: "nested" });
    const input = { folder, ...task, message: "Check workspace" };
    const nested = path.join(task.worktree, "nested");
    await mkdir(nested);
    const marker = path.join(nested, ".git");
    await writeFile(marker, `gitdir: ${path.join(outside, ".git")}\n`);
    await expect(commitTask(input)).rejects.toMatchObject({ code: "worktree_unsafe_content" });
    await rm(marker);
    await symlink(outside, path.join(task.worktree, "outside"), process.platform === "win32" ? "junction" : "dir");
    if (process.platform === "win32") {
      await expect(commitTask(input)).rejects.toMatchObject({ code: "worktree_unsafe_content" });
    } else {
      expect(await commitTask(input)).toMatchObject({ committed: true, changedFiles: ["outside"] });
      expect(git(task.worktree, ["ls-tree", "HEAD", "outside"])).toMatch(/^120000 blob /);
    }
    expect(git(outside, ["status", "--porcelain"])).toBe("");
  }, T);

  it("commits a task whose installed dependencies contain directory links, without staging them", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "repo");
    const outside = path.join(root, "outside");
    await initRepo(folder);
    await initRepo(outside, { "outside.txt": "outside fixture\n" });
    const task = await prepareTask({ folder, worktreeRoot: path.join(root, "worktrees"), seq: 1, shortId: "deps" });
    await mkdir(path.join(task.worktree, "node_modules"));
    await symlink(outside, path.join(task.worktree, "node_modules", "linked"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(path.join(task.worktree, "change.txt"), "work\n");
    expect(await commitTask({ folder, ...task, message: "Work" })).toMatchObject({ committed: true, changedFiles: ["change.txt"] });
    expect(await readFile(path.join(outside, "outside.txt"), "utf8")).toBe("outside fixture\n");
  }, T);

  it("does not run Git filters, fsmonitor or hooks for executor files", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "repo");
    const worktreeRoot = path.join(root, "worktrees");
    await initRepo(folder);
    const task = await prepareTask({ folder, worktreeRoot, seq: 1, shortId: "drivers" });
    const hooks = path.join(root, "hooks");
    await mkdir(hooks);
    await writeFile(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    git(folder, ["config", "core.hooksPath", hooks]);
    await writeFile(path.join(hooks, "monitor"), "#!/bin/sh\necho ran > monitor-ran.txt\nexit 42\n", { mode: 0o755 });
    git(folder, ["config", "core.fsmonitor", path.join(hooks, "monitor")]);
    git(folder, ["config", "filter.fixture.clean", "printf filtered"]);
    git(folder, ["config", "filter.fixture.process", "exit 42"]);
    await writeFile(path.join(task.worktree, ".gitattributes"), "*.txt filter=fixture\n");
    await writeFile(path.join(task.worktree, "fixture.txt"), "original\n");
    expect(await commitTask({ folder, ...task, message: "Commit without external commands" })).toMatchObject({ committed: true });
    expect(git(task.worktree, ["show", "HEAD:fixture.txt"])).toBe("original\n");
    expect(await stat(path.join(task.worktree, "monitor-ran.txt")).catch(() => undefined)).toBeUndefined();
  }, T);

  it("returns the existing task worktree for the same input and recovers partial preparation", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo);

    const first = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 4, shortId: "task99" });
    const repeat = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 4, shortId: "task99" });
    expect(repeat).toEqual(first);
    expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(2);

    // The owner moves forward after the task was prepared; the recovered base stays the original one.
    await commitFile(repo, "owner.txt", "owner\n", "owner moves");
    const afterMove = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 4, shortId: "task99" });
    expect(afterMove.worktree).toBe(first.worktree);
    expect(afterMove.baseCommit).toBe(base);

    // Crash after branch creation, before worktree creation: attach the existing branch.
    git(repo, ["branch", "sa2/5-crash0", base]);
    const recovered = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 5, shortId: "crash0" });
    expect(recovered).toEqual({ branch: "sa2/5-crash0", worktree: path.join(worktrees, "task-5-crash0"), baseCommit: base });
    expect(git(recovered.worktree, ["branch", "--show-current"]).trim()).toBe("sa2/5-crash0");

    // A clean removal keeps the branch; preparing the same input reattaches it without losing commits.
    await commitFile(first.worktree, "alpha.txt", "alpha\n", "add alpha");
    const branchTip = git(first.worktree, ["rev-parse", "HEAD"]).trim();
    expect(await removeWorktree({ folder: repo, worktreeRoot: worktrees, worktree: first.worktree })).toEqual({ removed: true, worktree: path.resolve(first.worktree) });
    expect(git(repo, ["rev-parse", "--verify", `refs/heads/${first.branch}`]).trim()).toBe(branchTip);
    const reattached = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 4, shortId: "task99" });
    expect(reattached).toEqual({ branch: first.branch, worktree: path.resolve(first.worktree), baseCommit: base });
    expect(git(reattached.worktree, ["rev-parse", "HEAD"]).trim()).toBe(branchTip);

    // Concurrent identical preparation creates a single worktree.
    const [one, two] = await Promise.all([
      prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 6, shortId: "same00" }),
      prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 6, shortId: "same00" }),
    ]);
    expect(one).toEqual(two);
    expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(4);
  }, T);

  it("merges branches on a temporary integration worktree and fast-forwards the base", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo, { "shared.txt": "base\n", "other.txt": "other base\n" });
    const branchName = git(repo, ["branch", "--show-current"]).trim();
    const one = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 1, shortId: "one01" });
    const two = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 2, shortId: "two02" });
    await commitFile(one.worktree, "alpha.txt", "alpha\n", "add alpha");
    await commitFile(two.worktree, "shared.txt", "shared from two\n", "change shared");

    const prepared = await integrate({ folder: repo, worktreeRoot: worktrees, branches: [one.branch, two.branch], mergeId: "merge-1" });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") throw new Error("expected ready merge");
    expect(prepared).toMatchObject({ baseBranch: branchName, baseCommit: base, mergedBranches: [one.branch, two.branch] });
    expect(prepared.mergeCommit).not.toBe(base);
    expect(prepared.worktree).toBe(path.join(worktrees, "merge-merge-1"));
    expect(git(prepared.worktree, ["rev-parse", "HEAD"]).trim()).toBe(prepared.mergeCommit);
    expect(await readFile(path.join(prepared.worktree, "alpha.txt"), "utf8")).toBe("alpha\n");
    expect(await readFile(path.join(prepared.worktree, "shared.txt"), "utf8")).toBe("shared from two\n");
    // Host merge commits use the fallback identity and never write git config.
    expect(git(prepared.worktree, ["log", "-1", "--format=%an|%ae"]).trim()).toBe("Tarobot|tarobot@localhost");
    expect(await readFile(path.join(repo, ".git", "config"), "utf8")).not.toMatch(/user\.(name|email)|\[user\]/);

    // Owner folder is untouched until finishMerge.
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(base);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(await readFile(path.join(repo, "shared.txt"), "utf8")).toBe("base\n");

    const finished = await finishMerge({ folder: repo, worktreeRoot: worktrees, mergeId: "merge-1", mergeCommit: prepared.mergeCommit });
    expect(finished).toEqual({ status: "fast_forwarded", baseBranch: branchName, previousHead: base, head: prepared.mergeCommit, alreadyApplied: false });
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(prepared.mergeCommit);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(await readFile(path.join(repo, "alpha.txt"), "utf8")).toBe("alpha\n");
    expect(await readFile(path.join(repo, "shared.txt"), "utf8")).toBe("shared from two\n");
    expect(await stat(prepared.worktree).catch(() => undefined)).toBeUndefined();

    // Branches are never deleted.
    expect(git(repo, ["rev-parse", "--verify", `refs/heads/${one.branch}`]).trim()).toBeTruthy();
    expect(git(repo, ["rev-parse", "--verify", `refs/heads/${two.branch}`]).trim()).toBeTruthy();
    expect(await finishMerge({ folder: repo, worktreeRoot: worktrees, mergeId: "merge-1", mergeCommit: prepared.mergeCommit })).toEqual({ status: "rejected", reason: "merge_not_found" });
  }, T);

  it("uses the repository identity for merge commits when one is configured", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    await initRepo(repo);
    git(repo, ["config", "user.name", "Configured Owner"]);
    git(repo, ["config", "user.email", "owner@example.com"]);
    const task = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 3, shortId: "ident1" });
    await commitFile(task.worktree, "alpha.txt", "alpha\n");
    const prepared = await integrate({ folder: repo, worktreeRoot: worktrees, branches: [task.branch], mergeId: "ident-merge" });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") throw new Error("expected ready merge");
    expect(git(prepared.worktree, ["log", "-1", "--format=%an|%ae"]).trim()).toBe("Configured Owner|owner@example.com");
    expect(git(repo, ["config", "--local", "--get", "user.name"]).trim()).toBe("Configured Owner");
    expect(git(repo, ["config", "--local", "--get", "user.email"]).trim()).toBe("owner@example.com");
    const finished = await finishMerge({ folder: repo, worktreeRoot: worktrees, mergeId: "ident-merge", mergeCommit: prepared.mergeCommit });
    expect(finished.status).toBe("fast_forwarded");
  }, T);

  it("refuses to invoke an external merge driver even when selected by tracked attributes", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "repo");
    const worktreeRoot = path.join(root, "worktrees");
    const { base } = await initRepo(folder, { ".gitattributes": "*.txt merge=fixture\n", "file.txt": "base\n" });
    const task = await prepareTask({ folder, worktreeRoot, seq: 1, shortId: "merge-driver" });
    await commitFile(task.worktree, "file.txt", "task\n");
    git(folder, ["config", "merge.fixture.driver", "echo called > merge-driver-ran.txt"]);
    const input = { folder, worktreeRoot, mergeId: "driver", branches: [task.branch] };
    await expect(integrate(input)).rejects.toMatchObject({ code: "unsafe_git_config" });
    expect(git(folder, ["rev-parse", "HEAD"]).trim()).toBe(base);
    expect(await stat(path.join(worktreeRoot, "merge-driver", "merge-driver-ran.txt")).catch(() => undefined)).toBeUndefined();
    await discardMerge(input);
  }, T);

  it("keeps the integration worktree through conflict resolution, retest fixes and finish", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo, { ".gitattributes": "*.txt conflict-marker-size=10\n", "conflict.txt": "base\n" });
    const branchName = git(repo, ["branch", "--show-current"]).trim();
    const one = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 1, shortId: "conf1" });
    const two = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 2, shortId: "conf2" });
    await commitFile(one.worktree, "conflict.txt", "one\n", "one side");
    await commitFile(two.worktree, "conflict.txt", "two\n", "two side");

    const input = { folder: repo, worktreeRoot: worktrees, branches: [one.branch, two.branch], mergeId: "conflict-merge" };
    const worktree = path.join(worktrees, "merge-conflict-merge");
    const prepared = await integrate(input);
    expect(prepared).toEqual({
      status: "conflict", worktree, baseBranch: branchName, baseCommit: base,
      conflictingFiles: ["conflict.txt"], conflictingBranch: two.branch,
    });
    expect(await readFile(path.join(worktree, "conflict.txt"), "utf8")).toContain("<<<<<<<<<< HEAD");
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(base);
    expect(await finishMerge({ ...input, mergeCommit: base })).toMatchObject({ status: "rejected", reason: "integration_dirty" });
    const marker = path.join(worktree, ".git");
    const original = await readFile(marker);
    await overwrite(marker, await readFile(path.join(one.worktree, ".git")));
    await expect(integrate(input)).rejects.toMatchObject({ code: "worktree_invalid" });
    await expect(discardMerge(input)).rejects.toMatchObject({ code: "worktree_invalid" });
    await overwrite(marker, original);
    expect(await integrate(input)).toEqual(prepared);
    git(worktree, ["add", "conflict.txt"]);
    expect(await integrate(input)).toEqual(prepared);
    await writeFile(path.join(worktree, "conflict.txt"), "resolved\n");
    const retry = await integrate(input);
    if (retry.status !== "ready") throw new Error("expected ready merge");
    expect(retry.mergedBranches).toEqual(input.branches);
    expect(await integrate(input)).toEqual(retry);
    expect(await readFile(path.join(worktree, "conflict.txt"), "utf8")).toBe("resolved\n");
    await writeFile(path.join(worktree, "test-fix.txt"), "fix\n");
    expect(await finishMerge({ ...input, mergeCommit: retry.mergeCommit })).toMatchObject({ status: "rejected", reason: "integration_dirty" });
    const fixed = await integrate(input);
    if (fixed.status !== "ready") throw new Error("expected ready merge with test fix");
    expect(fixed.mergeCommit).not.toBe(retry.mergeCommit);
    expect(await finishMerge({ ...input, mergeCommit: fixed.mergeCommit })).toMatchObject({ status: "fast_forwarded", head: fixed.mergeCommit });
    expect(await readFile(path.join(repo, "conflict.txt"), "utf8")).toBe("resolved\n");
    expect(await integrate(input)).toEqual({ status: "already_merged", baseBranch: branchName, baseCommit: fixed.mergeCommit });
  }, T);

  it("says when one conflict was solved and the next branch conflicts as well", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "repo");
    const worktreeRoot = path.join(root, "worktrees");
    await initRepo(folder, { "file.txt": "base\n" });
    const branches: string[] = [];
    for (const [index, name] of ["one", "two", "three"].entries()) {
      const task = await prepareTask({ folder, worktreeRoot, seq: index + 1, shortId: name });
      await commitFile(task.worktree, "file.txt", `${name}\n`);
      branches.push(task.branch);
    }
    const input = { folder, worktreeRoot, mergeId: "steps", branches };
    const first = await integrate(input);
    if (first.status !== "conflict") throw new Error("expected a conflict");
    expect(first).toMatchObject({ conflictingBranch: branches[1] });
    expect(first).not.toHaveProperty("progressed");
    await writeFile(path.join(first.worktree, "file.txt"), "one and two\n");
    expect(await integrate(input)).toMatchObject({ status: "conflict", conflictingBranch: branches[2], progressed: true });
    expect(await integrate(input)).not.toHaveProperty("progressed");
    await writeFile(path.join(first.worktree, "file.txt"), "all three\n");
    expect(await integrate(input)).toMatchObject({ status: "ready" });
  }, T);

  it("refuses untouched binary conflicts and explicitly discards only the requested merge", async () => {
    const root = await tempRoot();
    const folder = path.join(root, "repo");
    const worktreeRoot = path.join(root, "worktrees");
    const { base } = await initRepo(folder, { ".gitattributes": "*.bin -merge -text\n", "file.bin": "base\0" });
    const first = await prepareTask({ folder, worktreeRoot, seq: 1, shortId: "binary1" });
    const second = await prepareTask({ folder, worktreeRoot, seq: 2, shortId: "binary2" });
    const firstTip = await commitFile(first.worktree, "file.bin", "first\0");
    const secondTip = await commitFile(second.worktree, "file.bin", "second\0");
    const input = { folder, worktreeRoot, mergeId: "binary", branches: [first.branch, second.branch] };
    const result = await integrate(input);
    if (result.status !== "conflict") throw new Error("expected binary conflict");
    expect(result.conflictingFiles).toEqual(["file.bin"]);
    expect(await readFile(path.join(result.worktree, "file.bin"), "utf8")).toBe("first\0");
    expect(await integrate(input)).toEqual(result);

    await discardMerge(input);
    await discardMerge(input);
    expect(await stat(result.worktree).catch(() => undefined)).toBeUndefined();
    expect(git(folder, ["rev-parse", "HEAD", first.branch, second.branch]).trim().split(/\r?\n/)).toEqual([base, firstTip, secondTip]);
    expect(git(folder, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(3);
  }, T);

  it("refuses a moved base until it is integrated and retested", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo);
    const branchName = git(repo, ["branch", "--show-current"]).trim();
    const task = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 1, shortId: "moved1" });
    await commitFile(task.worktree, "alpha.txt", "alpha\n");
    const input = { folder: repo, worktreeRoot: worktrees, branches: [task.branch], mergeId: "moved-merge" };
    const prepared = await integrate(input);
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") throw new Error("expected ready merge");

    const movedHead = await commitFile(repo, "alpha.txt", "owner\n", "owner moved base");
    const finished = await finishMerge({ folder: repo, worktreeRoot: worktrees, mergeId: "moved-merge", mergeCommit: prepared.mergeCommit });
    expect(finished).toEqual({
      status: "rejected", reason: "base_moved", baseBranch: branchName,
      currentBaseHead: movedHead, expectedBaseHead: base,
    });
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(movedHead);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(await readFile(path.join(repo, "alpha.txt"), "utf8")).toBe("owner\n");
    const conflict = await integrate(input);
    expect(conflict).toEqual({
      status: "conflict", worktree: prepared.worktree, baseBranch: branchName, baseCommit: movedHead,
      conflictingFiles: ["alpha.txt"], conflictingBranch: branchName,
    });
    await writeFile(path.join(prepared.worktree, "alpha.txt"), "alpha and owner\n");
    const resumed = await integrate(input);
    if (resumed.status !== "ready") throw new Error("expected integrated base");
    expect(resumed).toMatchObject({ worktree: prepared.worktree, baseCommit: movedHead });
    expect(resumed.mergeCommit).not.toBe(prepared.mergeCommit);
    expect(await finishMerge({ ...input, mergeCommit: resumed.mergeCommit })).toMatchObject({ status: "fast_forwarded", previousHead: movedHead });
    expect(await readFile(path.join(repo, "alpha.txt"), "utf8")).toBe("alpha and owner\n");
  }, T);

  it("refuses to fast-forward over uncommitted files that would be overwritten but preserves unrelated edits", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo, { "shared.txt": "base\n", "other.txt": "other base\n" });
    const branchName = git(repo, ["branch", "--show-current"]).trim();
    const task = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 1, shortId: "dirty1" });
    await commitFile(task.worktree, "shared.txt", "branch shared\n", "change shared");
    const prepared = await integrate({ folder: repo, worktreeRoot: worktrees, branches: [task.branch], mergeId: "dirty-merge" });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") throw new Error("expected ready merge");

    await writeFile(path.join(repo, "shared.txt"), "local edit\n");
    await writeFile(path.join(repo, "other.txt"), "local other\n");
    const rejected = await finishMerge({ folder: repo, worktreeRoot: worktrees, mergeId: "dirty-merge", mergeCommit: prepared.mergeCommit });
    expect(rejected).toEqual({
      status: "rejected", reason: "uncommitted_changes_would_be_overwritten", baseBranch: branchName,
      currentBaseHead: base, expectedBaseHead: base, overlappingFiles: ["shared.txt"],
    });
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(base);
    expect(await readFile(path.join(repo, "shared.txt"), "utf8")).toBe("local edit\n");
    expect(await readFile(path.join(repo, "other.txt"), "utf8")).toBe("local other\n");
    expect(await stat(prepared.worktree).then(info => info.isDirectory())).toBe(true);

    // Remove the overlapping local edit: the unrelated local edit survives the fast-forward.
    await writeFile(path.join(repo, "shared.txt"), "base\n");
    const finished = await finishMerge({ folder: repo, worktreeRoot: worktrees, mergeId: "dirty-merge", mergeCommit: prepared.mergeCommit });
    expect(finished).toEqual({ status: "fast_forwarded", baseBranch: branchName, previousHead: base, head: prepared.mergeCommit, alreadyApplied: false });
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(prepared.mergeCommit);
    expect(await readFile(path.join(repo, "shared.txt"), "utf8")).toBe("branch shared\n");
    expect(await readFile(path.join(repo, "other.txt"), "utf8")).toBe("local other\n");
    expect(git(repo, ["status", "--porcelain"])).toContain("other.txt");
  }, T);

  it("removes only clean registered worktrees under worktreeRoot and never deletes branches", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "project");
    const worktrees = path.join(root, "worktrees");
    const { base } = await initRepo(repo);
    const task = await prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 1, shortId: "remove" });

    expect(await removeWorktree({ folder: repo, worktreeRoot: worktrees, worktree: repo })).toEqual({ removed: false, reason: "main_worktree" });
    expect(await removeWorktree({ folder: repo, worktreeRoot: worktrees, worktree: worktrees })).toEqual({ removed: false, reason: "outside_root" });

    const outside = path.join(root, "outside-tree");
    git(repo, ["worktree", "add", "-q", "-b", "outside-branch", outside, base]);
    expect(await removeWorktree({ folder: repo, worktreeRoot: worktrees, worktree: outside })).toEqual({ removed: false, reason: "outside_root" });
    expect(await stat(outside).then(info => info.isDirectory())).toBe(true);

    const unregistered = path.join(worktrees, "not-a-worktree");
    await mkdir(unregistered, { recursive: true });
    expect(await removeWorktree({ folder: repo, worktreeRoot: worktrees, worktree: unregistered })).toEqual({ removed: false, reason: "not_registered" });
    expect(await stat(unregistered).then(info => info.isDirectory())).toBe(true);
    expect(await removeWorktree({ folder: repo, worktreeRoot: worktrees, worktree: path.join(worktrees, "missing") })).toEqual({ removed: false, reason: "not_found" });

    await writeFile(path.join(task.worktree, "draft.txt"), "draft\n");
    expect(await removeWorktree({ folder: repo, worktreeRoot: worktrees, worktree: task.worktree })).toEqual({ removed: false, reason: "not_clean" });
    expect(await stat(task.worktree).then(info => info.isDirectory())).toBe(true);
    await rm(path.join(task.worktree, "draft.txt"));

    expect(await removeWorktree({ folder: repo, worktreeRoot: worktrees, worktree: task.worktree })).toEqual({ removed: true, worktree: path.resolve(task.worktree) });
    expect(await stat(task.worktree).catch(() => undefined)).toBeUndefined();
    expect(git(repo, ["rev-parse", "--verify", `refs/heads/${task.branch}`]).trim()).toBeTruthy();
    expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(2);
  }, T);

  it("supports Windows paths containing spaces and Chinese characters end to end", async () => {
    const root = await tempRoot("项目 空间-");
    const folder = path.join(root, "业主 项目 空间");
    const worktrees = path.join(root, "工作树 空间");
    await mkdir(path.join(folder, "资料 目录"), { recursive: true });
    await writeFile(path.join(folder, "资料 目录", "初始 文件.txt"), "初始内容\n");

    const repo = await ensureRepository(folder);
    expect(repo.hasUncommittedChanges).toBe(false);
    expect(git(folder, ["show", `${repo.head}:资料 目录/初始 文件.txt`])).toBe("初始内容\n");

    const task = await prepareTask({ folder, worktreeRoot: worktrees, seq: 7, shortId: "cn01" });
    expect(task.worktree).toBe(path.join(worktrees, "task-7-cn01"));
    const committed = await commitFile(task.worktree, "说明 文档.txt", "中文内容\n", "添加 说明");
    await writeFile(path.join(task.worktree, "未提交 文件.txt"), "草稿\n");
    const inspected = await inspectTask({ folder, worktree: task.worktree, baseCommit: task.baseCommit });
    expect(inspected.commits).toEqual([{ hash: committed, subject: "添加 说明" }]);
    expect(inspected.changedFiles).toEqual(["说明 文档.txt"]);
    expect(inspected.uncommittedFiles).toEqual(["未提交 文件.txt"]);
    await rm(path.join(task.worktree, "未提交 文件.txt"));

    const prepared = await integrate({ folder, worktreeRoot: worktrees, branches: [task.branch], mergeId: "merge-cn-1" });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") throw new Error("expected ready merge");
    expect(prepared.worktree).toBe(path.join(worktrees, "merge-merge-cn-1"));
    expect(await readFile(path.join(prepared.worktree, "说明 文档.txt"), "utf8")).toBe("中文内容\n");
    const finished = await finishMerge({ folder, worktreeRoot: worktrees, mergeId: "merge-cn-1", mergeCommit: prepared.mergeCommit });
    expect(finished.status).toBe("fast_forwarded");
    expect(await readFile(path.join(folder, "说明 文档.txt"), "utf8")).toBe("中文内容\n");
    expect(git(folder, ["status", "--porcelain"])).toBe("");

    expect(await removeWorktree({ folder, worktreeRoot: worktrees, worktree: task.worktree })).toEqual({ removed: true, worktree: path.resolve(task.worktree) });
    expect(git(folder, ["rev-parse", "--verify", `refs/heads/${task.branch}`]).trim()).toBeTruthy();
  }, T);

  it("rejects unsafe inputs without touching the repository", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "repo");
    const worktrees = path.join(root, "worktrees");
    await initRepo(repo);
    const head = git(repo, ["rev-parse", "HEAD"]).trim();

    await expect(prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 1, shortId: "../escape" })).rejects.toBeInstanceOf(ProjectGitError);
    await expect(prepareTask({ folder: repo, worktreeRoot: worktrees, seq: 0, shortId: "zero" })).rejects.toBeInstanceOf(ProjectGitError);
    await expect(integrate({ folder: repo, worktreeRoot: worktrees, branches: [], mergeId: "empty" })).rejects.toBeInstanceOf(ProjectGitError);
    await expect(integrate({ folder: repo, worktreeRoot: worktrees, branches: ["--upload-pack=evil"], mergeId: "badbr" })).rejects.toBeInstanceOf(ProjectGitError);
    await expect(integrate({ folder: repo, worktreeRoot: worktrees, branches: ["missing-branch"], mergeId: "missing" })).rejects.toMatchObject({ code: "branch_not_found" });
    await expect(finishMerge({ folder: repo, worktreeRoot: worktrees, mergeId: "../escape", mergeCommit: head })).rejects.toBeInstanceOf(ProjectGitError);
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(head);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(await stat(path.join(root, "escape")).catch(() => undefined)).toBeUndefined();
  }, T);
});
