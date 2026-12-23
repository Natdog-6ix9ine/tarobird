import path from "node:path";
import { requirementLabel, type ProjectTask, type Requirement } from "../client-protocol/project-ledger.js";
import { commitTask, discardMerge, ensureRepository, finishMerge, integrate, prepareTask,
  type CommittedTask, type IntegratedMerge, type MergeFinished } from "./project-git.js";

type Location = { folders: string[]; memory: string };
type TaskInput = { project: Location; requirement: Requirement; task: ProjectTask };
export type TaskWorktree = Required<Pick<ProjectTask, "branch" | "worktree" | "baseCommit">>;

/** Git work of the ledger. Every call may be repeated with the same task after a restart. */
export interface ProjectLedgerGit {
  /** `basedOn` is the branch of the task this one builds on. */
  prepare(input: TaskInput & { basedOn?: string }): Promise<TaskWorktree>;
  commit(input: TaskInput): Promise<CommittedTask>;
  integrate(input: { project: Location; task: ProjectTask; branches: string[] }): Promise<IntegratedMerge>;
  finish(input: { project: Location; task: ProjectTask; mergeCommit: string }): Promise<MergeFinished>;
  discard(input: { project: Location; task: ProjectTask }): Promise<void>;
}

/** Worktrees stay in the Host's project directory, next to the project memory. */
const place = (project: Location) => ({ folder: project.folders[0]!, worktreeRoot: path.join(path.dirname(project.memory), "work") });
const shortId = (id: string) => id.slice(-8);

export const projectLedgerGit: ProjectLedgerGit = {
  async prepare({ project, requirement, task, basedOn }) {
    const where = place(project);
    await ensureRepository(where.folder);
    return prepareTask({ ...where, seq: requirement.seq, shortId: shortId(task.id), ...(basedOn ? { basedOn } : {}) });
  },
  commit: ({ project, requirement, task }) => commitTask({ folder: project.folders[0]!, worktree: task.worktree!, baseCommit: task.baseCommit!,
    message: `${task.title}\n\n${requirementLabel(requirement.seq)} (${task.id})` }),
  integrate: ({ project, task, branches }) => integrate({ ...place(project), branches, mergeId: shortId(task.id) }),
  finish: ({ project, task, mergeCommit }) => finishMerge({ ...place(project), mergeId: shortId(task.id), mergeCommit }),
  discard: ({ project, task }) => discardMerge({ ...place(project), mergeId: shortId(task.id) }),
};
