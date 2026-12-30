import { createHash } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { parseProjectBotDraft } from "../client-protocol/bot-draft.js";
import { blocksText, idSchema, type Block, type HubEvent } from "../client-protocol/index.js";
import { hasPendingCardAction } from "../client-protocol/message-clear.js";
import {
  PROJECT_FRAMEWORK, PROJECT_ROUTER_PAYLOADS, PROJECT_ROUTER_PERMISSIONS, PROJECT_TASK_CONCURRENCY,
  PROJECT_REQUIREMENT_MAX_TASKS, PROJECT_TASK_MAX_ATTEMPTS, PROJECT_TASK_MAX_REWORKS, PROJECT_UNVERIFIED_LABEL,
  projectRolesSchema, projectRouterRequestSchema, questionLabel, requirementLabel,
  type ProjectRouterRequest, type ProjectRouterRole, type ProjectTask, type Requirement, type RequirementQuestion,
} from "../client-protocol/project-ledger.js";
import { isRunActive, nativeRun, runSummarySchema } from "../client-protocol/run.js";
import { assistantBotId } from "./assistant-identity.js";
import { botReplyText } from "./bot-messages.js";
import { projectCreatorExample, projectTaskRules } from "./project-framework-personas.js";
import { ProjectGitError } from "./project-git.js";
import { approvalButtons, closedLedgerCard, failureText, gitReason, ledgerCard, reviewReason, SENSITIVE_REVIEW, type LedgerCardInput } from "./project-ledger-cards.js";
import type { ProjectLedgerGit } from "./project-ledger-git.js";
import type { TaskReviewResult } from "./project-task-review.js";
import { HubError, HubStore, newId } from "./store.js";

const definition = z.object({ id: idSchema, botId: idSchema, conversationId: idSchema, framework: z.literal(PROJECT_FRAMEWORK),
  roles: projectRolesSchema, folders: z.array(z.string()).min(1), memory: z.string(), archived: z.boolean().default(false),
  workers: z.array(z.object({ id: idSchema, name: z.string() })).default([]), approvalBotId: idSchema.optional(), reviewerId: idSchema.optional() });
export type SourceProject = z.infer<typeof definition> & { ownerId: string };
type Source = { hostId: string; hostName: string };
export type ProjectMergeApproval = { id: string; taskIds: string[]; originalText: string; ownerMessageId: string; createdAt: number; acceptedAt?: number; cancelledAt?: number };
type Decision = { id: string; requirementId: string; text: string; revision: number; createdAt: number };
type MemoryView = { specs: { requirementId: string; seq: number; title: string; spec?: string }[]; decisions: Decision[]; note?: string };
type Memory = { specs: { requirementId: string; seq: number; title: string; spec: string }[]; decisions: Decision[] };
export type LedgerTaskCard = { ownerId: string; projectId: string; requirementText: string; messageId: string;
  task: Required<Pick<ProjectTask, "id" | "attempts" | "botId" | "conversationId" | "inputMessageId" | "title" | "goal" | "acceptance">> };
export interface ProjectLedgerOptions {
  store: HubStore;
  source: () => Promise<Source>;
  stop: (ownerId: string, botId: string, conversationId: string, inputMessageId: string) => Promise<void>;
  /** Every call must recover/replay by stable task id, including a merge already applied before a restart. */
  git: ProjectLedgerGit;
  /** Polled while the card is pending; an "owner" result shows the card in the owner's dialog. */
  review: (card: LedgerTaskCard) => Promise<TaskReviewResult>;
  clock?: () => number;
}

/** `yourRequirementId` is the one requirement the calling planning or requirement conversation belongs to. */
/** `workers` are the Bots the owner added to this project; planning may give them tasks. */
export type ProjectLedgerState = { projectId: string; yourRequirementId?: string; revision: number; workers: { id: string; name: string }[]; requirements: Requirement[]; tasks: ProjectTask[];
  questions: RequirementQuestion[]; pendingApprovals: ProjectMergeApproval[] };
/** What routers see. A tool result has to fit the engine's inline limit (50,000 bytes for dsh), so this is an index: details come from report.read and memory.read. */
export type ProjectOverview = Omit<ProjectLedgerState, "requirements" | "tasks" | "pendingApprovals"> & {
  requirements: (Pick<Requirement, "id" | "title" | "originalText" | "spec" | "status"> & { label: string })[];
  tasks: (Pick<ProjectTask, "id" | "requirementId" | "kind" | "title" | "status" | "botId" | "branch" | "basedOn" | "attempts" | "round" | "verified"> & { merged?: boolean })[];
  pendingApprovals: Pick<ProjectMergeApproval, "id" | "taskIds">[]; note: string };
export type ProjectRouterResult = { ok: boolean; revision: number; code?: "stale_revision"; state?: ProjectOverview;
  requirement?: Requirement; question?: RequirementQuestion; task?: ProjectTask; approval?: ProjectMergeApproval;
  tasks?: ProjectTask[]; memory?: MemoryView; label?: string };

/** Read again each time, so a retry needs no stored answer. */
const READS: readonly string[] = ["status", "report.read", "memory.read"];
const OVERVIEW_REQUIREMENTS = 20;
const MEMORY_SPEC_CHARS = 10_000;
const MEMORY_DECISION_CHARS = 3000;
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…（已截短）` : value;
/** Index of the first row that still fits when the newest rows are kept. */
const newestFrom = (lengths: number[], budget: number) => {
  let start = lengths.length;
  for (let left = budget; start > 0 && (left -= lengths[start - 1]!) >= 0;) start--;
  return start;
};

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const noticeKey = (noticeId: string) => `sa2_notice_${hash(noticeId).slice(0, 40)}`;
const projectPrefix = (owner: string) => `projects:v1:${hash(owner)}:`;
const stableInput = (value: unknown): unknown => Array.isArray(value) ? value.map(stableInput) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, stableInput(child)])) : value;
const conflict = (code: string): never => { throw new HubError(code, 409); };
const missing = (code: string): never => { throw new HubError(code, 404); };
const requirementColumns = `id,project_id AS projectId,seq,title,original_text AS originalText,spec,status,
  planning_conversation_id AS planningConversationId,requirement_conversation_id AS requirementConversationId,created_at AS createdAt,updated_at AS updatedAt`;
const taskColumns = `id,project_id AS projectId,requirement_id AS requirementId,kind,title,goal,acceptance,status,bot_id AS botId,
  conversation_id AS conversationId,input_message_id AS inputMessageId,branch,worktree,base_commit AS baseCommit,based_on AS basedOn,
  attempts,round,result,verified,created_at AS createdAt,updated_at AS updatedAt`;
const questionColumns = `id,project_id AS projectId,requirement_id AS requirementId,round,text,options_json AS options,
  recommendation,status,answer,created_at AS createdAt,updated_at AS updatedAt`;
const approvalColumns = `id,task_ids_json AS taskIds,original_text AS originalText,owner_message_id AS ownerMessageId,
  created_at AS createdAt,accepted_at AS acceptedAt,cancelled_at AS cancelledAt`;
type WorkingTask = ProjectTask & { stopRequested: number; approvalId: string | null };
type StopIntent = { id: string; ownerId: string; botId?: string; conversationId?: string; inputMessageId?: string };
type Notice = { id: string; project_id: string; requirement_id: string | null; target: "owner" | "planning"; body: string };
/** How long the words of the owner wait for the end of the SA's turn. */
const INTAKE_WAIT_MS = 120_000;
type Outcome = "done" | "cancelled" | "retry" | "decision" | "progress";
type Ended = { task: WorkingTask; outcome: Outcome; detail: string };
type LedgerCard = { id: string; project_id: string; kind: "merge" | "approval"; task_id: string | null; approval_id: string | null;
  source_message_id: string | null; request_id: string | null; state: string };
/** Database evidence that the owner decided this card on an authenticated device. */
type DecisionActor = { userId: string; role: "owner" | "member"; deviceId?: string; interactiveDecision: boolean };
type Context = { author_id: string; author_type: string; bot_source_json: string | null; discussion_json: string | null;
  forwarded_json: string | null; blocks_json: string; rowid: number };
const withoutNulls = <RecordType extends object>(row: RecordType) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as RecordType;
const taskRecord = (row: ProjectTask): ProjectTask => withoutNulls({ ...row, verified: !!row.verified });
const questionRecord = (row: RequirementQuestion): RequirementQuestion => withoutNulls({ ...row, options: JSON.parse(row.options as unknown as string) });
const approvalRecord = (row: ProjectMergeApproval): ProjectMergeApproval => withoutNulls({ ...row, taskIds: JSON.parse(row.taskIds as unknown as string) });
const runPhases = runSummarySchema.shape.phase.options.filter(isRunActive);
const phaseParams = runPhases.map(() => "?").join(",");
const retryableNotice = new Set(["conversation_archived", "bot_deleted", "bot_forbidden", "conversation_forbidden", "history_operation_pending"]);
const live = "('working','waiting_owner')";
const MERGE_VERDICT = /集成结果[：:][ *]*(不通过|通过)/g;
/** An executor that got stuck still ends its turn normally, so it has to say so itself. */
const TASK_VERDICT = /任务结果[：:][ *]*(未完成|完成)/g;
const NUDGE = "上一轮没有推进这个需求就结束了（可能是中断）。请用 status 和 memory.read 查看当前状态，然后用工具完成你这一步；有等你核对的问题就用 question.review。";
const MAX_NUDGES = 2;
/** Message ids of everything the ledger posts in the owner's dialog. */
export const LEDGER_MESSAGE_PREFIX = "msg_sa2_";
const work = new WeakMap<HubStore, Set<string>>();

export class ProjectLedger {
  private readonly active: Set<string>;

  constructor(private readonly options: ProjectLedgerOptions) {
    this.active = work.get(options.store) ?? new Set();
    work.set(options.store, this.active);
  }

  private get store() { return this.options.store; }
  private get db() { return this.store.db; }
  private now() { return this.options.clock?.() ?? Date.now(); }

  private async project(owner: string, selector: { id: string } | { conversationId: string }, archived = false): Promise<SourceProject> {
    const prefix = projectPrefix(owner);
    const row = "id" in selector
      ? await this.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [prefix + selector.id])
      : await this.db.get<{ value: string }>(`SELECT value FROM meta WHERE key GLOB ? AND json_extract(value,'$.conversationId')=?
        AND json_extract(value,'$.framework')=?`, [prefix + "*", selector.conversationId, PROJECT_FRAMEWORK]);
    const project = row ? definition.safeParse(JSON.parse(row.value)).data : undefined;
    if (!project || project.archived !== archived) return missing("source_project_not_found");
    await this.store.requireMember(owner, project.conversationId);
    return { ...project, ownerId: owner };
  }

  private async revision(projectId: string) {
    return (await this.db.get<{ revision: number; decisionRevision: number }>(
      "SELECT revision,decision_revision AS decisionRevision FROM sa2_projects WHERE project_id=?", [projectId])) ?? { revision: 0, decisionRevision: 0 };
  }

  private async bump(projectId: string, decision = false) {
    await this.db.run(`UPDATE sa2_projects SET revision=revision+1${decision ? ",decision_revision=revision+1" : ""} WHERE project_id=?`, [projectId]);
    return (await this.revision(projectId)).revision;
  }

  private async requirement(projectId: string, id: string) {
    const row = await this.db.get<Requirement>(`SELECT ${requirementColumns} FROM sa2_requirements WHERE project_id=? AND id=?`, [projectId, id]);
    return row ? withoutNulls(row) : missing("project_requirement_not_found");
  }

  private async task(projectId: string, taskId: string) {
    const row = await this.db.get<ProjectTask>(`SELECT ${taskColumns} FROM sa2_tasks WHERE project_id=? AND id=?`, [projectId, taskId]);
    return row ? taskRecord(row) : missing("project_task_not_found");
  }

  private async question(projectId: string, questionId: string) {
    const row = await this.db.get<RequirementQuestion>(`SELECT ${questionColumns} FROM sa2_questions WHERE project_id=? AND id=?`, [projectId, questionId]);
    return row ? questionRecord(row) : missing("project_question_not_found");
  }

  private async approval(projectId: string, approvalId: string) {
    const row = await this.db.get<ProjectMergeApproval>(`SELECT ${approvalColumns} FROM sa2_merge_approvals WHERE project_id=? AND id=?`, [projectId, approvalId]);
    return row ? approvalRecord(row) : missing("project_merge_approval_not_found");
  }

  private async state(projectId: string, yours?: string): Promise<ProjectLedgerState> {
    return { projectId, ...(yours ? { yourRequirementId: yours } : {}), revision: (await this.revision(projectId)).revision,
      workers: await this.taskWorkers(projectId), requirements: (await this.db.all<Requirement>(`SELECT ${requirementColumns} FROM sa2_requirements WHERE project_id=? ORDER BY seq`, [projectId])).map(withoutNulls),
      tasks: (await this.db.all<ProjectTask>(`SELECT ${taskColumns} FROM sa2_tasks WHERE project_id=? ORDER BY rowid`, [projectId])).map(taskRecord),
      questions: (await this.db.all<RequirementQuestion>(`SELECT ${questionColumns} FROM sa2_questions WHERE project_id=? ORDER BY rowid`, [projectId])).map(questionRecord),
      pendingApprovals: (await this.db.all<ProjectMergeApproval>(`SELECT ${approvalColumns} FROM sa2_merge_approvals
        WHERE project_id=? AND accepted_at IS NULL AND cancelled_at IS NULL ORDER BY rowid`, [projectId])).map(approvalRecord) };
  }

  /** Bots the owner added besides the built-in roles. The approval Bot stays independent of the work it reviews. */
  private async taskWorkers(projectId: string) {
    const row = await this.db.get<{ value: string }>(`SELECT m.value FROM meta m JOIN sa2_projects p ON p.project_id=?
      WHERE m.key GLOB 'projects:v1:*' AND json_extract(m.value,'$.id')=p.project_id`, [projectId]);
    const project = row ? definition.safeParse(JSON.parse(row.value)).data : undefined;
    const taken = new Set([project?.botId, project?.approvalBotId, project?.reviewerId, ...Object.values(project?.roles ?? {})]);
    const workers = [];
    for (const { id, name } of project?.workers ?? []) {
      if (!taken.has(id) && await this.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL AND COALESCE(role,'') NOT IN ('worker','dispatcher')", [id])) workers.push({ id, name });
    }
    return workers;
  }

  private async overview(projectId: string, yours?: string): Promise<ProjectOverview> {
    const state = await this.state(projectId, yours);
    const merged = new Set<string>();
    for (const task of state.tasks) if (task.kind === "write" && task.status === "done" && await this.isMerged(task.id)) merged.add(task.id);
    // Finished requirements leave the list only when nothing of theirs is still waiting to be merged.
    const recent = new Set(state.requirements.slice(-OVERVIEW_REQUIREMENTS).map(({ id }) => id));
    const open = new Set(state.tasks.filter(task => task.kind === "write" && task.status === "done" && !merged.has(task.id)).map(task => task.requirementId));
    const shown = state.requirements.filter(({ id, status }) => id === yours || recent.has(id) || open.has(id) || !["done", "cancelled"].includes(status));
    const visible = new Set(shown.map(({ id }) => id));
    const hidden = state.requirements.length - shown.length;
    return { projectId, ...(yours ? { yourRequirementId: yours } : {}), revision: state.revision, workers: state.workers,
      requirements: shown.map(({ id, seq, title, originalText, spec, status }) => ({ id, label: requirementLabel(seq), title, status,
        originalText: clip(originalText, id === yours ? 4000 : 160), ...(id === yours && spec ? { spec: clip(spec, 5000) } : {}) })),
      tasks: state.tasks.filter(task => visible.has(task.requirementId)).map(({ id, requirementId, kind, title, status, botId, branch, basedOn, attempts, round, verified }) =>
        ({ id, requirementId, kind, title, status, ...(botId ? { botId } : {}), ...(branch ? { branch } : {}), ...(basedOn ? { basedOn } : {}), attempts, round, verified,
          ...(kind === "write" && status === "done" ? { merged: merged.has(id) } : {}) })),
      // The SA would pass on every question it can see, so it gets only those the owner was already asked. Old answers of other requirements are in their specifications.
      questions: state.questions.filter(({ requirementId, status }) => requirementId === yours || status === "asked" || (yours && status === "prepared"))
        .map(question => question.answer ? { ...question, answer: clip(question.answer, 1000) } : question),
      pendingApprovals: state.pendingApprovals.map(({ id, taskIds }) => ({ id, taskIds })),
      note: `这里只是清单。任务的目标、验收标准和结果用 report.read 看，需求规格和决定用 memory.read 看。${hidden ? `另有 ${hidden} 个更早已结束的需求没有列出。` : ""}` };
  }

  private async memoryView(projectId: string, requirementId?: string): Promise<MemoryView> {
    const { specs, decisions } = await this.memory(projectId);
    if (requirementId) {
      await this.requirement(projectId, requirementId);
      return { specs: specs.filter(spec => spec.requirementId === requirementId), decisions: decisions.filter(decision => decision.requirementId === requirementId) };
    }
    const full = newestFrom(specs.map(({ spec }) => spec.length), MEMORY_SPEC_CHARS);
    const kept = newestFrom(decisions.map(({ text }) => text.length), MEMORY_DECISION_CHARS);
    return { specs: specs.map(({ spec, ...rest }, index) => index < full ? rest : { ...rest, spec }), decisions: decisions.slice(kept),
      ...(full || kept ? { note: "只列出最近的规格全文和决定。要看其他需求的，用 memory.read 并带上它的 requirementId。" } : {}) };
  }

  private async memory(projectId: string): Promise<Memory> {
    return { specs: await this.db.all<Memory["specs"][number]>(`SELECT id AS requirementId,seq,title,spec FROM sa2_requirements
      WHERE project_id=? AND spec IS NOT NULL ORDER BY seq`, [projectId]),
    decisions: await this.db.all<Decision>(`SELECT decisions.id,requirement_id AS requirementId,decisions.text,revision,decisions.created_at AS createdAt
      FROM sa2_decisions decisions JOIN sa2_requirements requirements ON requirements.id=decisions.requirement_id
      WHERE requirements.project_id=? ORDER BY revision`, [projectId]) };
  }

  private async actor(botId: string, conversationId: string, contextMessageId: string) {
    await this.store.requireBot(botId, conversationId);
    const conversation = await this.store.conversationInTransaction(conversationId);
    if (conversation.archived || conversation.type !== "direct" || conversation.botIds.length !== 1) throw new HubError("project_router_forbidden", 403);
    await this.store.requireOwner(conversation.ownerId);
    const bound = await this.db.get<Requirement>(`SELECT ${requirementColumns} FROM sa2_requirements
      WHERE planning_conversation_id=? OR requirement_conversation_id=?`, [conversationId, conversationId]);
    const project = await this.project(conversation.ownerId, bound ? { id: bound.projectId } : { conversationId });
    const role: ProjectRouterRole = !bound ? "sa" : bound.planningConversationId === conversationId ? "planning" : "requirement";
    if (botId !== (role === "sa" ? project.botId : project.roles[role])) throw new HubError("project_router_forbidden", 403);
    const context = await this.db.get<Context>(`SELECT msg.rowid,msg.author_id,msg.author_type,msg.bot_source_json,msg.discussion_json,
      msg.forwarded_json,msg.blocks_json FROM messages msg JOIN deliveries d ON d.message_id=msg.id
      WHERE msg.id=? AND msg.conversation_id=? AND msg.status!='deleted' AND d.bot_id=? AND d.status IN ('pending','accepted')
        AND NOT EXISTS(SELECT 1 FROM message_deletions WHERE message_id=msg.id AND user_id=?)`, [contextMessageId, conversationId, botId, project.ownerId]);
    if (!context) throw new HubError("project_router_context_required", 403);
    return { project, role, bound: bound ? withoutNulls(bound) : undefined, context };
  }

  private ownerText(context: Context, project: SourceProject) {
    if (context.author_id !== project.ownerId || context.author_type !== "user" || context.bot_source_json || context.discussion_json || context.forwarded_json)
      throw new HubError("project_owner_message_required", 403);
    const text = (JSON.parse(context.blocks_json) as Block[]).flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    if (!text.trim() || text.length > 200_000) throw new HubError("project_owner_text_required", 400);
    return text;
  }

  /** The Hub supplies the authenticated Bot and its live turn, never model-supplied IDs. */
  async route(botId: string, conversationId: string, contextMessageId: string, raw: ProjectRouterRequest): Promise<ProjectRouterResult> {
    const { requestId, operation, data } = projectRouterRequestSchema.parse(raw);
    const fingerprint = hash([botId, conversationId, contextMessageId, operation, stableInput(data)]);
    const source = operation === "clarify.request" || operation === "answer.submit" ? await this.options.source() : undefined;
    const events: HubEvent[] = [];
    const stops: StopIntent[] = [];
    const result = await this.db.transaction(async (): Promise<ProjectRouterResult> => {
      const { project, role, bound, context } = await this.actor(botId, conversationId, contextMessageId);
      if (!PROJECT_ROUTER_PERMISSIONS[role].includes(operation)) throw new HubError("project_router_forbidden", 403);
      const projectId = project.id;
      const previous = await this.db.get<{ fingerprint: string; response_json: string }>(
        "SELECT fingerprint,response_json FROM sa2_requests WHERE project_id=? AND request_id=?", [projectId, requestId]);
      if (previous) {
        if (previous.fingerprint !== fingerprint) return conflict("idempotency_conflict");
        return JSON.parse(previous.response_json);
      }
      await this.db.run("INSERT OR IGNORE INTO sa2_projects(project_id,owner_id) VALUES(?,?)", [projectId, project.ownerId]);
      const result = await this.operate({ project, role, bound, context, contextMessageId, operation, data, events, stops, source });
      if (!READS.includes(operation)) await this.db.run("INSERT INTO sa2_requests VALUES(?,?,?,?)", [projectId, requestId, fingerprint, JSON.stringify(result)]);
      return result;
    });
    this.store.emitCommitted(events);
    for (const stop of stops) void this.stopTurn(stop);
    return result;
  }

  private async operate(input: { project: SourceProject; role: ProjectRouterRole; bound?: Requirement; context: Context; contextMessageId: string;
    operation: ProjectRouterRequest["operation"]; data: ProjectRouterRequest["data"]; events: HubEvent[]; stops: StopIntent[]; source?: Source }): Promise<ProjectRouterResult> {
    const { project, role, bound, context, contextMessageId, operation, data, events, stops, source } = input;
    const projectId = project.id;
    const time = this.now();
    const rev = await this.revision(projectId);
    const changed = async (fields: Partial<ProjectRouterResult> = {}, decision = false): Promise<ProjectRouterResult> =>
      ({ ok: true, revision: await this.bump(projectId, decision), ...fields });
    switch (operation) {
      default: throw new HubError("project_router_forbidden", 403);
      case "status":
        PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        return { ok: true, revision: rev.revision, state: await this.overview(projectId, bound?.id) };
      case "report.read": {
        const { taskId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const task = await this.task(projectId, taskId);
        // The verdict and test results are at the end of a report.
        if (task.result && task.result.length > 10_000) task.result = `（前面已截短）…${task.result.slice(-10_000)}`;
        return { ok: true, revision: rev.revision, task };
      }
      case "memory.read": {
        const { requirementId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        return { ok: true, revision: rev.revision, memory: await this.memoryView(projectId, requirementId) };
      }
      case "requirement.submit": {
        const { title } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const originalText = this.ownerText(context, project);
        const { seq } = (await this.db.get<{ seq: number }>("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM sa2_requirements WHERE project_id=?", [projectId]))!;
        const id = newId("req");
        const conversation = await this.hidden(project, project.roles.planning, title, `sa2_plan_${id}`);
        await this.db.run(`INSERT INTO sa2_requirements(id,project_id,seq,title,original_text,status,planning_conversation_id,created_at,updated_at)
          VALUES(?,?,?,?,?,'planning',?,?,?)`, [id, projectId, seq, title, originalText, conversation, time, time]);
        await this.notice(projectId, `intake_${id}_${contextMessageId}`, "planning", originalText, id);
        return changed({ requirement: await this.requirement(projectId, id) });
      }
      case "requirement.amend": {
        const { requirementId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const words = this.ownerText(context, project);
        const requirement = await this.requirement(projectId, requirementId);
        if (requirement.status === "cancelled") return conflict("project_requirement_state_conflict");
        // A parked requirement keeps the words until it is resumed. Dispatched work keeps running; "ready" lets planning clarify, revise the spec, rework or dispatch.
        if (["dispatched", "done"].includes(requirement.status)) await this.updateRequirement(requirementId, "ready");
        await this.db.run("UPDATE sa2_tasks SET reworks=0 WHERE requirement_id=?", [requirementId]);
        await this.notice(projectId, `amend_${requirementId}_${contextMessageId}`, "planning",
          `主人对这个需求提出了补充或修改，原话如下。请先看当前状态，再决定修改规格、继续澄清、用 task.rework 退回原任务，或派发新任务。\n\n${words}`, requirementId);
        return changed({ requirement: await this.requirement(projectId, requirementId) });
      }
      case "requirement.park":
      case "requirement.resume": {
        const { requirementId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = await this.requirement(projectId, requirementId);
        const park = operation === "requirement.park";
        const open = ["planning", "clarifying", "ready"].includes(requirement.status);
        if (!park && !["parked", "cancelled"].includes(requirement.status) && await this.retryMerge(requirementId)) {
          this.ownerText(context, project);
          return changed({ requirement });
        }
        // "Continue" also wakes a requirement that stopped without being parked. One that waits for an answer needs the answer instead.
        if (park ? !open : requirement.status !== "parked" && (!open
          || await this.db.get("SELECT 1 FROM sa2_questions WHERE requirement_id=? AND status='asked'", [requirementId]))) return conflict("project_requirement_state_conflict");
        await this.updateRequirement(requirementId, park ? "parked" : open ? requirement.status : requirement.spec === undefined ? "planning" : "ready");
        if (park) {
          await this.withdraw(requirementId);
          await this.dropReviewNotices(requirementId);
        } else await this.notice(projectId, `resume_${requirementId}_${rev.revision}`, "planning", "主人让这个需求继续。请重新查看当前状态，再推进下一步。", requirementId);
        return changed({ requirement: await this.requirement(projectId, requirementId) });
      }
      case "clarify.request": {
        const { focus } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = await this.plannable(bound);
        const conversation = requirement.requirementConversationId ?? await this.hidden(project, project.roles.requirement, requirement.title, `sa2_clarify_${requirement.id}`, project.folders[0]);
        await this.db.run("UPDATE sa2_requirements SET status='clarifying',requirement_conversation_id=?,updated_at=? WHERE id=?", [conversation, time, requirement.id]);
        await this.sendToBot(project, source!, conversation, project.roles.requirement, newId("sa2_focus"),
          `${focus}\n\n${await this.scopeNote(requirement, await this.intakeContext(requirement.id))}${requirement.originalText}`, events);
        return changed({ requirement: await this.requirement(projectId, requirement.id) });
      }
      case "question.prepare": {
        const { text, options, recommendation } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = this.editable(bound);
        if (requirement.status !== "clarifying") return conflict("project_requirement_state_conflict");
        if (await this.db.get("SELECT 1 FROM sa2_questions WHERE requirement_id=? AND status IN ('prepared','asked')", [requirement.id])) return conflict("project_question_already_open");
        const { round } = (await this.db.get<{ round: number }>("SELECT COALESCE(MAX(round),0)+1 AS round FROM sa2_questions WHERE requirement_id=?", [requirement.id]))!;
        const id = newId("question");
        await this.db.run(`INSERT INTO sa2_questions(id,project_id,requirement_id,round,text,options_json,recommendation,status,review_revision,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,'prepared',?,?,?)`, [id, projectId, requirement.id, round, text, JSON.stringify(options), recommendation ?? null, rev.decisionRevision, time, time]);
        return changed({ question: await this.question(projectId, id), label: questionLabel(requirement.seq, round) });
      }
      case "question.review": {
        const { keep, withdraw } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = this.editable(bound);
        if (requirement.status !== "clarifying" || new Set([...keep, ...withdraw]).size !== keep.length + withdraw.length) return conflict("project_question_review_conflict");
        for (const id of [...keep, ...withdraw]) {
          const question = await this.question(projectId, id);
          if (question.requirementId !== requirement.id || question.status !== "prepared") return conflict("project_question_review_conflict");
          if (withdraw.includes(id)) {
            await this.db.run("UPDATE sa2_questions SET status='withdrawn',updated_at=? WHERE id=?", [time, id]);
            continue;
          }
          // A turn that began before the newest decision cannot vouch for the question; the review sent for that decision will.
          const told = await this.db.get("SELECT 1 FROM messages WHERE conversation_id=? AND client_msg_id=? AND rowid<=?",
            [requirement.planningConversationId!, noticeKey(`review_${id}_${rev.decisionRevision}`), context.rowid]);
          if (told) await this.db.run("UPDATE sa2_questions SET review_revision=?,updated_at=? WHERE id=?", [rev.decisionRevision, time, id]);
        }
        return changed();
      }
      case "answer.submit": {
        const { requirementId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const answer = this.ownerText(context, project);
        const requirement = await this.requirement(projectId, requirementId);
        const asked = await this.db.get<{ id: string }>(`SELECT q.id FROM sa2_questions q JOIN messages m ON m.id=q.asked_message_id
          WHERE q.requirement_id=? AND q.status='asked' AND m.rowid<?`, [requirement.id, context.rowid]);
        if (!asked) return conflict("project_question_not_awaiting_answer");
        const questionId = asked.id;
        await this.db.run("UPDATE sa2_questions SET status='answered',answer=?,updated_at=? WHERE id=?", [answer, time, questionId]);
        await this.sendToBot(project, source!, requirement.requirementConversationId!, project.roles.requirement, `sa2_answer_${questionId}`, answer, events);
        return changed({ question: await this.question(projectId, questionId) });
      }
      case "spec.propose": {
        const { spec } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = this.editable(bound);
        if (requirement.status !== "clarifying") return conflict("project_requirement_state_conflict");
        await this.notice(projectId, newId("sa2_spec"), "planning", `需求 Bot 提交的规格草案，请核对后用 spec.save 保存：\n\n${spec}`, requirement.id);
        return changed();
      }
      case "spec.save": {
        const { spec } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = await this.plannable(bound);
        await this.db.run("UPDATE sa2_requirements SET status='ready',spec=?,updated_at=? WHERE id=?", [spec, time, requirement.id]);
        await this.withdraw(requirement.id);
        await this.dropReviewNotices(requirement.id);
        return changed({ requirement: await this.requirement(projectId, requirement.id) }, true);
      }
      case "decision.record": {
        const { text } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        if (!bound || bound.status === "cancelled" || bound.status === "parked") return conflict("project_requirement_state_conflict");
        await this.db.run("INSERT INTO sa2_decisions VALUES(?,?,?,?,?)", [newId("decision"), bound.id, rev.revision + 1, text, time]);
        return changed({}, true);
      }
      case "task.dispatch": {
        const { expectedRevision, tasks } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        if (expectedRevision !== rev.revision) return { ok: false, code: "stale_revision", revision: rev.revision, state: await this.overview(projectId, bound?.id) };
        if (bound?.status === "planning") return conflict("project_requirement_spec_missing");
        if (!bound || !["ready", "dispatched", "done"].includes(bound.status)) return conflict("project_requirement_state_conflict");
        const { count } = (await this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM sa2_tasks WHERE requirement_id=? AND kind!='merge'", [bound.id]))!;
        if (count + tasks.length > PROJECT_REQUIREMENT_MAX_TASKS) return conflict("project_requirement_task_limit");
        // Planning likes to add work for a Bot that does not exist yet. Only new words from the owner (status "ready") open the requirement for more.
        const kinds = new Set(tasks.map(task => task.kind as string));
        if (bound.status !== "ready") for (const { kind } of await this.db.all<{ kind: string }>(
          "SELECT DISTINCT kind FROM sa2_tasks WHERE requirement_id=? AND kind!='merge' AND status NOT IN ('failed','cancelled')", [bound.id])) kinds.add(kind);
        if (kinds.has("create_bot") && kinds.size > 1) return conflict("project_task_bot_unconfirmed");
        const workers = await this.taskWorkers(projectId);
        for (const { kind, basedOn, botId, goal, acceptance } of tasks) {
          if (botId && (kind === "create_bot" || !workers.some(worker => worker.id === botId))) return conflict("project_task_bot_invalid");
          if (!basedOn) {
            if (kind === "write" && await this.namesUnmergedTask(projectId, `${goal}\n${acceptance}`)) return conflict("project_task_base_missing");
            continue;
          }
          const base = await this.task(projectId, basedOn);
          if (kind !== "write" || base.kind !== "write" || ["failed", "cancelled"].includes(base.status)) return conflict("project_task_base_invalid");
        }
        const queued = [];
        for (const task of tasks) queued.push(await this.queueTask(project, bound, task));
        await this.updateRequirement(bound.id, "dispatched");
        return changed({ tasks: queued });
      }
      case "task.rework": {
        const { expectedRevision, taskId, title, goal, acceptance } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        if (expectedRevision !== rev.revision) return { ok: false, code: "stale_revision", revision: rev.revision, state: await this.overview(projectId, bound?.id) };
        if (!bound || !["ready", "dispatched", "done"].includes(bound.status)) return conflict("project_requirement_state_conflict");
        const task = await this.task(projectId, taskId);
        if (task.requirementId !== bound.id) return missing("project_task_not_found");
        if (task.kind === "merge" || !["done", "needs_decision", "failed"].includes(task.status)) return conflict("project_task_state_conflict");
        const merging = await this.db.get(`SELECT 1 FROM sa2_merge_approvals a JOIN sa2_tasks m ON m.approval_id=a.id
          WHERE m.status IN ('queued','working','waiting_owner') AND EXISTS(SELECT 1 FROM json_each(a.task_ids_json) WHERE value=?)`, [taskId]);
        if (merging) return conflict("project_task_merging");
        const reworked = await this.db.run(`UPDATE sa2_tasks SET status='queued',title=?,goal=?,acceptance=?,attempts=0,round=round+1,reworks=reworks+1,
          verified=0,input_message_id=NULL,updated_at=? WHERE id=? AND reworks<?`, [title ?? task.title, goal, acceptance, time, taskId, PROJECT_TASK_MAX_REWORKS]);
        if (!reworked.changes) return conflict("project_task_rework_limit");
        await this.dropStuckMerges(projectId, "EXISTS(SELECT 1 FROM json_each(a.task_ids_json) WHERE value=?)", taskId);
        for (const { id } of await this.db.all<{ id: string }>(`SELECT id FROM sa2_merge_approvals a WHERE project_id=? AND accepted_at IS NULL AND cancelled_at IS NULL
          AND EXISTS(SELECT 1 FROM json_each(a.task_ids_json) WHERE value=?)`, [projectId, taskId])) await this.cancelApproval(id);
        await this.updateRequirement(bound.id, "dispatched");
        return changed({ task: await this.task(projectId, taskId) });
      }
      case "task.stop": {
        const { taskId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const task = await this.task(projectId, taskId);
        if (task.requirementId !== bound?.id) return missing("project_task_not_found");
        await this.stopTask(project, task, events, stops);
        return changed({ task: await this.task(projectId, taskId) });
      }
      case "stop.request": {
        const { requirementId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        await this.requirement(projectId, requirementId);
        await this.stopRequirement(project, requirementId, events, stops);
        return changed({ requirement: await this.requirement(projectId, requirementId) });
      }
      case "merge.request": {
        const { taskIds } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const originalText = this.ownerText(context, project);
        const sources = await this.mergeSources(projectId, taskIds);
        // One card per set of work: a repeated request keeps the card, a wider one replaces it.
        const waiting = (await this.db.all<ProjectMergeApproval>(`SELECT ${approvalColumns} FROM sa2_merge_approvals
          WHERE project_id=? AND accepted_at IS NULL AND cancelled_at IS NULL`, [projectId])).map(approvalRecord)
          .filter(approval => approval.taskIds.every(taskId => taskIds.includes(taskId)));
        const same = waiting.find(approval => approval.taskIds.length === taskIds.length);
        if (same) return { ok: true, revision: rev.revision, approval: same };
        for (const approval of waiting) await this.cancelApproval(approval.id);
        const id = newId("sa2_approval");
        await this.db.run("INSERT INTO sa2_merge_approvals(id,project_id,task_ids_json,owner_message_id,original_text,created_at) VALUES(?,?,?,?,?,?)",
          [id, projectId, JSON.stringify(taskIds), contextMessageId, originalText, time]);
        const lines = [];
        for (const task of sources) lines.push(`- ${requirementLabel((await this.requirement(projectId, task.requirementId)).seq)}：${task.title}（${task.branch}）`);
        const carried = await this.carriedTasks(projectId, sources);
        if (carried.length) lines.push("", "它们是在下面这些还没合并的改动上做的，会一起合并进去：", "",
          ...carried.map(task => `- ${task.title}（${task.branch}）`));
        await this.postCard(project, { id: `merge_${id}`, kind: "merge", approvalId: id }, { requestId: id, title: "确认合并",
          text: `把下面的改动合并到工程文件夹当前的分支：\n\n${lines.join("\n")}\n\nHost 会先在单独的目录里集成并重新测试，通过后才更新你的分支。`,
          allow: "合并", deny: "暂不合并", createdAt: time }, events);
        return changed({ approval: await this.approval(projectId, id) });
      }
    }
  }

  private editable(requirement?: Requirement) {
    if (!requirement || !["planning", "clarifying", "ready"].includes(requirement.status)) return conflict("project_requirement_state_conflict");
    return requirement;
  }

  /** An investigation only prepares the work: planning may still ask the owner or revise the spec after it, without new words from the owner. */
  private async plannable(requirement?: Requirement) {
    if (requirement && ["dispatched", "done"].includes(requirement.status)
      && !await this.db.get("SELECT 1 FROM sa2_tasks WHERE requirement_id=? AND kind!='read' AND status NOT IN ('failed','cancelled')", [requirement.id])) return requirement;
    return this.editable(requirement);
  }

  private async updateRequirement(id: string, status: Requirement["status"]) {
    await this.db.run("UPDATE sa2_requirements SET status=?,updated_at=? WHERE id=?", [status, this.now(), id]);
  }

  private async withdraw(requirementId: string) {
    await this.db.run("UPDATE sa2_questions SET status='withdrawn',updated_at=? WHERE requirement_id=? AND status IN ('asked','prepared')", [this.now(), requirementId]);
    await this.db.run("UPDATE sa2_projects SET question_slot=NULL WHERE question_slot=?", [requirementId]);
  }

  private async dropReviewNotices(requirementId: string) {
    await this.db.run("DELETE FROM sa2_notices WHERE requirement_id=? AND id GLOB 'review_*' AND delivered_at IS NULL", [requirementId]);
  }

  private async hidden(project: SourceProject, botId: string, title: string, key: string, workspacePath?: string) {
    const conversation = await this.store.createConversationInTransaction(project.ownerId, [botId], title, key,
      { dispatchWorker: true, bindDefaultEngine: true, ...(workspacePath ? { workspacePath } : {}) });
    if (conversation.botIds.length !== 1 || conversation.botIds[0] !== botId) return conflict("idempotency_conflict");
    await this.db.run("UPDATE conversations SET hidden=1 WHERE id=?", [conversation.id]);
    return conversation.id;
  }

  private async sendToBot(project: SourceProject, source: Source, conversationId: string, botId: string, key: string, text: string, events: HubEvent[]) {
    const sender = await this.db.get<{ name: string }>("SELECT name FROM bots WHERE id=?", [project.botId]);
    const sent = await this.store.sendMessageInTransaction(project.ownerId, { conversationId, clientMsgId: key, text, attachments: [],
      mentions: [botId], previewUrl: null, botSource: { hostId: source.hostId, hostName: source.hostName.slice(0, 256),
        botId: project.botId, botName: (sender?.name ?? project.botId).slice(0, 256), requestId: key, hops: 1 } });
    if (sent.event) events.push(sent.event);
    return sent.message.id;
  }

  private async queueTask(project: SourceProject, requirement: Requirement, task: Pick<ProjectTask, "kind" | "title" | "goal" | "acceptance" | "basedOn" | "botId">, approvalId?: string) {
    const id = newId("sa2_task"), now = this.now();
    // Only projects from before the assistant have their own creator Bot.
    const botId = task.kind === "create_bot" ? project.roles.creator ?? assistantBotId(project.ownerId) : task.botId ?? project.roles.executor;
    await this.db.run(`INSERT INTO sa2_tasks(id,project_id,requirement_id,kind,title,goal,acceptance,status,bot_id,based_on,approval_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?,?)`, [id, project.id, requirement.id, task.kind, task.title, task.goal, task.acceptance, botId, task.basedOn ?? null, approvalId ?? null, now, now]);
    return this.task(project.id, id);
  }

  private async mergeSources(projectId: string, ids: string[]) {
    if (new Set(ids).size !== ids.length) return conflict("project_merge_tasks_invalid");
    const tasks = [];
    for (const id of ids) {
      const task = await this.task(projectId, id);
      if (task.kind !== "write" || task.status !== "done" || !task.branch || !task.worktree || !task.baseCommit
        || (await this.requirement(projectId, task.requirementId)).status === "cancelled") return conflict("project_merge_task_not_ready");
      tasks.push(task);
    }
    return tasks;
  }

  /** Merges that wait for the owner end when their work changes or a new merge covers them. */
  private async dropStuckMerges(projectId: string, matches: string, value: string) {
    const stuck = await this.db.all<{ id: string; requirement_id: string }>(`SELECT m.id,m.requirement_id FROM sa2_tasks m JOIN sa2_merge_approvals a ON a.id=m.approval_id
      WHERE m.project_id=? AND m.kind='merge' AND m.status='needs_decision' AND ${matches}`, [projectId, value]);
    for (const { id, requirement_id } of stuck) {
      await this.db.run("UPDATE sa2_tasks SET status='cancelled',updated_at=? WHERE id=?", [this.now(), id]);
      await this.finishRequirement(requirement_id);
    }
  }

  /** The owner's approval stays valid for a merge that got stuck: returning one of its tasks cancels it. */
  private async retryMerge(requirementId: string) {
    const retried = await this.db.run(`UPDATE sa2_tasks SET status='queued',attempts=0,round=round+1,input_message_id=NULL,updated_at=?
      WHERE kind='merge' AND status='needs_decision' AND approval_id IN (SELECT a.id FROM sa2_merge_approvals a,json_each(a.task_ids_json) ids
        JOIN sa2_tasks source ON source.id=ids.value WHERE source.requirement_id=?)`, [this.now(), requirementId]);
    return retried.changes > 0;
  }

  /** Work that was returned and changed after its merge counts as unmerged again. */
  private async isMerged(taskId: string): Promise<boolean> {
    const own = await this.db.get(`SELECT 1 FROM sa2_tasks m JOIN sa2_merge_approvals a ON a.id=m.approval_id
      WHERE m.status='done' AND m.created_at>=(SELECT updated_at FROM sa2_tasks WHERE id=?)
      AND EXISTS(SELECT 1 FROM json_each(a.task_ids_json) WHERE value=?)`, [taskId, taskId]);
    if (own) return true;
    // It also reached the main branch inside merged work that started from its finished state.
    for (const { id } of await this.db.all<{ id: string }>(`SELECT t.id FROM sa2_tasks t JOIN conversations c ON c.id=t.conversation_id
      WHERE t.based_on=? AND c.created_at>=(SELECT updated_at FROM sa2_tasks WHERE id=?)`, [taskId, taskId])) if (await this.isMerged(id)) return true;
    return false;
  }

  /** A task that is told to use another task's branch cannot see it unless it also starts from there. */
  private async namesUnmergedTask(projectId: string, text: string) {
    const others = await this.db.all<{ id: string; branch: string | null }>(
      "SELECT id,branch FROM sa2_tasks WHERE project_id=? AND kind='write' AND status NOT IN ('failed','cancelled')", [projectId]);
    for (const { id, branch } of others) {
      if ((text.includes(id) || (branch && text.includes(branch))) && !await this.isMerged(id)) return true;
    }
    return false;
  }

  /** Unmerged work that comes along because a source task was built on top of it. */
  private async carriedTasks(projectId: string, sources: ProjectTask[]) {
    const seen = new Set(sources.map(task => task.id)), carried: ProjectTask[] = [];
    for (const source of sources) {
      for (let id = source.basedOn; id && !seen.has(id);) {
        seen.add(id);
        if (await this.isMerged(id)) break;
        const task = await this.task(projectId, id);
        carried.push(task);
        id = task.basedOn;
      }
    }
    return carried;
  }

  /** The owner's click on a ledger card. The caller holds db.transaction and has verified the deciding device. */
  async decideCardInTransaction(input: { cardId: string; requestId: string; allow: boolean; actor: DecisionActor; events: HubEvent[] }): Promise<{ deliverTo?: string }> {
    const { cardId, requestId, allow, actor, events } = input;
    await this.store.requireOwner(actor.userId);
    const card = await this.db.get<LedgerCard>(`SELECT c.* FROM sa2_cards c JOIN sa2_projects p ON p.project_id=c.project_id
      WHERE c.id=? AND p.owner_id=? AND c.state='pending'`, [cardId, actor.userId]);
    if (!card || requestId !== (card.approval_id ?? card.request_id)) return conflict("project_approval_stale");
    const project = await this.project(actor.userId, { id: card.project_id });
    let deliverTo: string | undefined;
    if (card.kind === "merge") {
      if (allow) await this.acceptMerge(project, card.approval_id!);
      else await this.db.run("UPDATE sa2_merge_approvals SET cancelled_at=? WHERE id=?", [this.now(), card.approval_id!]);
    } else {
      const task = await this.workingTask(card.task_id!);
      const source = await this.store.queuedMessageInTransaction(card.source_message_id!);
      const element = approvalButtons(source.blocks).find(button => button.requestId === requestId && button.decision === (allow ? "allow_once" : "deny"))?.element;
      if (!task?.conversationId || !task.botId || task.stopRequested || source.status === "deleted" || source.replyTo !== task.inputMessageId || !element?.actionId)
        return conflict("project_approval_stale");
      const target = { conversationId: task.conversationId, messageId: source.id, messageVersion: source.version, actionId: element.actionId };
      const clientActionId = `sa2_decision_${hash(card.id).slice(0, 40)}`;
      await this.store.enqueueActionInTransaction(actor.userId, clientActionId, { v: 1, type: "interaction.submit", ...target, values: {}, clientActionId },
        task.botId, task.conversationId, { ...target, userId: actor.userId, tag: "button", name: element.name ?? element.actionId, value: element.value ?? {},
          values: {}, decisionActor: actor });
      deliverTo = task.botId;
    }
    await this.closeCard(card, card.kind === "merge" ? allow ? "已确认合并" : "暂不合并" : allow ? "已允许一次" : "已拒绝", "answered", events, actor.deviceId);
    if (card.task_id) await this.syncWaiting(card.task_id);
    await this.bump(project.id);
    return { deliverTo };
  }

  private async acceptMerge(project: SourceProject, approvalId: string) {
    const approval = await this.approval(project.id, approvalId);
    if (approval.cancelledAt !== undefined || approval.acceptedAt !== undefined) return conflict("project_approval_stale");
    const tasks = await this.mergeSources(project.id, approval.taskIds);
    const requirement = await this.requirement(project.id, tasks[0]!.requirementId);
    await this.queueTask(project, requirement, { kind: "merge", title: `合并：${tasks.map(task => task.title).join("、")}`.slice(0, 120),
      goal: `集成已批准的任务：${approval.taskIds.join("、")}`, acceptance: "集成结果重新测试通过后，才更新主分支。" }, approvalId);
    await this.dropStuckMerges(project.id, "NOT EXISTS(SELECT 1 FROM json_each(a.task_ids_json) WHERE value NOT IN (SELECT value FROM json_each(?)))", JSON.stringify(approval.taskIds));
    await this.db.run("UPDATE sa2_merge_approvals SET accepted_at=? WHERE id=?", [this.now(), approvalId]);
  }

  private async cancelApproval(approvalId: string) {
    await this.db.run("UPDATE sa2_merge_approvals SET cancelled_at=? WHERE id=? AND accepted_at IS NULL", [this.now(), approvalId]);
  }

  private async postCard(project: SourceProject, card: { id: string; kind: LedgerCard["kind"]; taskId?: string; approvalId?: string; sourceMessageId?: string; requestId?: string },
    content: LedgerCardInput, events: HubEvent[]) {
    const id = await this.ownerNotice(project, card.id, ledgerCard(content), events);
    await this.db.run("INSERT INTO sa2_cards(id,project_id,kind,task_id,approval_id,source_message_id,request_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
      [id, project.id, card.kind, card.taskId ?? null, card.approvalId ?? null, card.sourceMessageId ?? null, card.requestId ?? null, content.createdAt]);
  }

  private async closeCard(card: LedgerCard, outcome: string, state: "answered" | "cancelled", events: HubEvent[], deviceId?: string) {
    await this.db.run("UPDATE sa2_cards SET state=? WHERE id=?", [state, card.id]);
    const message = await this.store.queuedMessageInTransaction(card.id);
    if (message.status === "deleted") return;
    events.push(await this.store.updateQueuedMessageInTransaction({ ...message, version: message.version + 1,
      blocks: closedLedgerCard(message.blocks, outcome, state, this.now(), deviceId) }));
  }

  private async syncWaiting(taskId: string) {
    return this.db.run(`UPDATE sa2_tasks SET status=CASE status WHEN 'working' THEN 'waiting_owner' ELSE 'working' END,updated_at=? WHERE id=? AND status IN ${live}
      AND (status='waiting_owner')!=EXISTS(SELECT 1 FROM sa2_cards WHERE task_id=? AND state='pending')`, [this.now(), taskId, taskId]);
  }

  /** Close cards whose approval was handled elsewhere, cancelled, or lost with its turn. */
  private async closeStaleCards(project: SourceProject) {
    const cards = await this.db.serial(() => this.db.all<LedgerCard>("SELECT * FROM sa2_cards WHERE project_id=? AND state='pending'", [project.id]));
    for (const { id } of cards) await this.turnTransaction(async events => {
      const card = await this.db.get<LedgerCard>("SELECT * FROM sa2_cards WHERE id=? AND state='pending'", [id]);
      if (!card) return;
      if (card.kind === "merge") {
        if ((await this.approval(project.id, card.approval_id!)).cancelledAt === undefined) return;
      } else {
        const task = await this.workingTask(card.task_id!);
        const source = await this.store.queuedMessageInTransaction(card.source_message_id!);
        if (task && !task.stopRequested && source.replyTo === task.inputMessageId && source.status !== "deleted"
          && approvalButtons(source.blocks).some(button => button.requestId === card.request_id)) return;
      }
      await this.closeCard(card, "这项确认已失效", "cancelled", events);
      if (card.task_id) await this.syncWaiting(card.task_id);
      await this.bump(project.id);
    });
  }

  /** Approvals raised inside a hidden task conversation: the approval Bot first, then the owner. */
  private async reviewCards(project: SourceProject, id: string) {
    const found = await this.db.serial(async () => {
      const task = await this.workingTask(id);
      if (!task?.inputMessageId || !task.botId || !task.conversationId || task.stopRequested) return;
      const rows = await this.db.all<{ id: string; blocks_json: string }>(`SELECT id,blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=?
        AND reply_to=? AND status NOT IN ('deleted','error') AND (instr(blocks_json,'cctb_lark')>0 OR instr(blocks_json,'tarocub_questions')>0)
        AND NOT EXISTS(SELECT 1 FROM sa2_cards WHERE source_message_id=messages.id)`, [task.conversationId, task.botId, task.inputMessageId]);
      const cards = rows.map(row => ({ id: row.id, blocks: JSON.parse(row.blocks_json) as Block[] })).filter(row => hasPendingCardAction(row.blocks));
      return cards.length ? { task, cards, requirement: await this.requirement(project.id, task.requirementId) } : undefined;
    });
    if (!found) return;
    const { task, cards, requirement } = found;
    for (const { id: messageId, blocks } of cards) {
      const [button] = approvalButtons(blocks);
      if (!button) {
        // A question to the owner belongs to planning: end this turn and hand the question over.
        const question = blocksText(blocks).trim();
        await this.stopTurn({ ...task, ownerId: project.ownerId });
        await this.finish({ task, outcome: "decision", detail: `执行 Bot 提出了需要主人决定的问题：\n\n${question}` });
        return;
      }
      const verdict = await this.options.review({ ownerId: project.ownerId, projectId: project.id, requirementText: requirement.originalText, messageId,
        task: { id: task.id, attempts: task.attempts, botId: task.botId!, conversationId: task.conversationId!, inputMessageId: task.inputMessageId!,
          title: task.title, goal: task.goal, acceptance: task.acceptance } });
      if (verdict.state !== "owner") continue;
      try {
        await this.turnTransaction(async events => {
          const current = await this.workingTask(id);
          const source = await this.store.queuedMessageInTransaction(messageId);
          const buttons = approvalButtons(source.blocks).filter(item => item.requestId === button.requestId);
          if (!current || current.stopRequested || current.inputMessageId !== task.inputMessageId || source.status === "deleted" || !buttons.length
            || await this.db.get("SELECT 1 FROM sa2_cards WHERE source_message_id=? AND request_id=?", [messageId, button.requestId])) return;
          const sensitive = SENSITIVE_REVIEW.test(verdict.reason);
          const shown = sensitive ? "内容没有显示在这里，只能拒绝。" : blocksText(source.blocks).trim().slice(0, 3000);
          await this.postCard(project, { id: `card_${messageId}_${button.requestId}`, kind: "approval", taskId: id, sourceMessageId: messageId, requestId: button.requestId },
            { requestId: button.requestId, title: `需要你批准：${task.title}`,
              text: `${requirementLabel(requirement.seq)} 的执行 Bot 请求执行一项操作。\n\n原因：${reviewReason(verdict.reason)}\n\n${shown}`,
              ...(!sensitive && buttons.some(item => item.decision === "allow_once") ? { allow: "允许一次" } : {}), deny: "拒绝", createdAt: this.now() }, events);
          await this.syncWaiting(id);
          await this.bump(project.id);
        });
      } catch (error) {
        if (!(error instanceof HubError && retryableNotice.has(error.code))) throw error;
      }
    }
  }

  private async stopTask(project: SourceProject, task: ProjectTask, events: HubEvent[], stops: StopIntent[]) {
    if (["working", "waiting_owner"].includes(task.status)) {
      await this.db.run("UPDATE sa2_tasks SET stop_requested=1,updated_at=? WHERE id=?", [this.now(), task.id]);
      if (await this.cancelUndispatched(task, events)) return;
      stops.push({ ...task, ownerId: project.ownerId });
    } else if (["queued", "needs_decision"].includes(task.status)) {
      await this.db.run("UPDATE sa2_tasks SET status='cancelled',updated_at=? WHERE id=?", [this.now(), task.id]);
      await this.finishRequirement(task.requirementId);
    }
  }

  /** An input that no Bot has received yet is simply withdrawn. */
  private async cancelUndispatched(task: ProjectTask, events: HubEvent[]) {
    if (!task.inputMessageId || !task.botId || !task.conversationId) return false;
    const cancelled = await this.db.run(`UPDATE deliveries SET status='cancelled'
      WHERE message_id=? AND bot_id=? AND status='pending' AND dispatched=0`, [task.inputMessageId, task.botId]);
    if (cancelled.changes) events.push(await this.store.queueEventInTransaction(task.conversationId, task.botId));
    return cancelled.changes > 0;
  }

  private async stopRequirement(project: SourceProject, requirementId: string, events: HubEvent[], stops: StopIntent[]) {
    await this.updateRequirement(requirementId, "cancelled");
    await this.withdraw(requirementId);
    await this.dropReviewNotices(requirementId);
    const tasks = await this.db.all<ProjectTask>(`SELECT ${taskColumns} FROM sa2_tasks WHERE project_id=? AND requirement_id=?`, [project.id, requirementId]);
    for (const task of tasks) await this.stopTask(project, taskRecord(task), events, stops);
    const approvals = await this.db.all<{ id: string; accepted_at: number | null }>(`SELECT a.id,a.accepted_at FROM sa2_merge_approvals a
      WHERE a.project_id=? AND a.cancelled_at IS NULL AND EXISTS (SELECT 1 FROM json_each(a.task_ids_json) ids
        JOIN sa2_tasks source ON source.id=ids.value WHERE source.requirement_id=?)`, [project.id, requirementId]);
    for (const approval of approvals) {
      if (approval.accepted_at === null) await this.cancelApproval(approval.id);
      else {
        const merge = await this.db.get<ProjectTask>(`SELECT ${taskColumns} FROM sa2_tasks WHERE approval_id=? AND requirement_id!=?`, [approval.id, requirementId]);
        if (merge) await this.stopTask(project, taskRecord(merge), events, stops);
      }
    }
  }

  private async finishRequirement(requirementId: string) {
    await this.db.run(`UPDATE sa2_requirements SET status='done',updated_at=? WHERE id=? AND status='dispatched'
      AND NOT EXISTS(SELECT 1 FROM sa2_tasks WHERE requirement_id=? AND status NOT IN ('done','failed','cancelled'))`, [this.now(), requirementId, requirementId]);
  }

  private async notice(projectId: string, id: string, target: Notice["target"], body: string, requirementId?: string) {
    return this.db.run("INSERT OR IGNORE INTO sa2_notices(id,project_id,target,requirement_id,body) VALUES(?,?,?,?,?)",
      [id, projectId, target, requirementId ?? null, body]);
  }

  /** The owner's message that a notice passes on, if it does. */
  private noticeContext({ id, requirement_id: requirementId }: Pick<Notice, "id" | "requirement_id">) {
    const prefix = ["intake", "amend"].map(kind => `${kind}_${requirementId}_`).find(start => id.startsWith(start));
    return prefix && id.slice(prefix.length);
  }

  private async intakeContext(requirementId: string) {
    const intake = await this.db.get<Notice>("SELECT * FROM sa2_notices WHERE requirement_id=? AND id GLOB 'intake_*'", [requirementId]);
    return intake && this.noticeContext(intake);
  }

  /** One message can hold several requirements, and every planner gets all of it: say which part is whose. */
  private async scopeNote(requirement: Requirement, context?: string) {
    if (!context) return "";
    const others = await this.db.all<{ seq: number; title: string }>(`SELECT DISTINCT r.seq,r.title FROM sa2_notices n JOIN sa2_requirements r ON r.id=n.requirement_id
      WHERE r.project_id=? AND r.id!=? AND n.id IN ('intake_'||r.id||'_'||?,'amend_'||r.id||'_'||?) ORDER BY r.seq`, [requirement.projectId, requirement.id, context, context]);
    if (!others.length) return "";
    return `主人的这条消息里有几件事，已经分成几个需求。你只负责「${requirement.title}」这一件；下面这些由各自的需求去做，不要写进规格，也不要派发：\n${
      others.map(({ seq, title }) => `- ${requirementLabel(seq)}「${title}」`).join("\n")}\n\n`;
  }

  private async turnTransaction<T>(operation: (events: HubEvent[]) => Promise<T>) {
    const events: HubEvent[] = [];
    const result = await this.db.transaction(() => operation(events));
    this.store.emitCommitted(events);
    return result;
  }

  private async ownerNotice(project: SourceProject, key: string, content: string | Block[], events: HubEvent[]) {
    const conversation = await this.store.conversationInTransaction(project.conversationId);
    if (conversation.archived) throw new HubError("conversation_archived", 409);
    await this.store.requireHistoryUnfencedInTransaction(project.conversationId);
    const sent = await this.store.publishBotMessageInTransaction(project.botId, {
      id: `${LEDGER_MESSAGE_PREFIX}${hash(key).slice(0, 40)}`, conversationId: project.conversationId,
      status: "complete", version: 1, blocks: typeof content === "string" ? [{ type: "text", text: content }] : content,
    });
    if (sent.event) events.push(sent.event);
    return sent.message.id;
  }

  private async flushPendingNotices(project: SourceProject, source: Source) {
    const pending = await this.db.serial(() => this.db.all<{ id: string }>("SELECT id FROM sa2_notices WHERE project_id=? AND delivered_at IS NULL ORDER BY rowid", [project.id]));
    for (const { id } of pending) {
      try {
        await this.turnTransaction(async events => {
          const notice = await this.db.get<Notice>("SELECT * FROM sa2_notices WHERE id=? AND delivered_at IS NULL", [id]);
          if (!notice) return;
          if (notice.target === "owner") await this.ownerNotice(project, notice.id, notice.body, events);
          else {
            const requirement = await this.requirement(project.id, notice.requirement_id!);
            if (requirement.status === "parked") return;
            // Until the SA's turn ends it can still submit more from the same message.
            const context = this.noticeContext(notice);
            if (context && await this.db.get("SELECT 1 FROM messages WHERE conversation_id=? AND author_id=? AND reply_to=? AND status IN ('pending','streaming') AND created_at>?",
              [project.conversationId, project.botId, context, this.now() - INTAKE_WAIT_MS])) return;
            if (requirement.status !== "cancelled") await this.sendToBot(project, source, requirement.planningConversationId!, project.roles.planning,
              noticeKey(notice.id), `[${requirementLabel(requirement.seq)}「${requirement.title}」 ${requirement.id}]\n\n${await this.scopeNote(requirement, context)}${notice.body}`, events);
          }
          await this.db.run("UPDATE sa2_notices SET delivered_at=? WHERE id=?", [this.now(), notice.id]);
          await this.bump(project.id);
        });
      } catch (error) {
        if (!(error instanceof HubError && retryableNotice.has(error.code))) throw error;
      }
    }
  }

  private async advanceQuestions(project: SourceProject) {
    try {
      await this.turnTransaction(async events => {
        if (await this.db.get("SELECT 1 FROM sa2_questions WHERE project_id=? AND status='asked'", [project.id])) return;
        let { question_slot: slot } = (await this.db.get<{ question_slot: string | null }>("SELECT question_slot FROM sa2_projects WHERE project_id=?", [project.id]))!;
        if (slot && await this.isStalled(await this.requirement(project.id, slot))) {
          await this.db.run("UPDATE sa2_projects SET question_slot=NULL WHERE project_id=?", [project.id]);
          slot = null;
        }
        let head = slot ? await this.requirement(project.id, slot) : undefined;
        // Questions keep the order of the requirements, but one that stopped until the owner says "continue" does not hold up the others.
        if (!slot) for (const open of await this.db.all<Requirement>(`SELECT ${requirementColumns} FROM sa2_requirements
          WHERE project_id=? AND status IN ('planning','clarifying') ORDER BY seq`, [project.id])) if (!await this.isStalled(open)) { head = open; break; }
        if (!head || head.status !== "clarifying") return;
        const row = await this.db.get<RequirementQuestion & { reviewRevision: number }>(`SELECT ${questionColumns},review_revision AS reviewRevision
          FROM sa2_questions WHERE requirement_id=? AND status='prepared' ORDER BY round LIMIT 1`, [head.id]);
        if (!row) return;
        const { reviewRevision, ...questionRow } = row;
        const question = questionRecord(questionRow);
        const label = questionLabel(head.seq, question.round);
        const { decisionRevision } = await this.revision(project.id);
        if (!slot && reviewRevision < decisionRevision) {
          const notice = await this.notice(project.id, `review_${question.id}_${decisionRevision}`, "planning",
            `${label} 准备好之后，工程里又有了新决定。请用 memory.read 核对，再用 question.review 保留或撤回 ${question.id}。`
              + "新决定已经回答了它，或者选项和新决定矛盾，就撤回；撤回后信息够了就用 spec.save 定稿并派发，不够就用 clarify.request 说明新情况，让需求 Bot 重新问。", head.id);
          if (notice.changes) await this.bump(project.id);
          return;
        }
        const plain = (value: string) => value.replace(/\s*[(（](?:recommended|推荐)[)）]\s*$/i, "");
        const options = question.options.map(plain).map((option, index) => `${index + 1}. ${option}`).join("\n");
        const body = [`**${label}**`, question.text, options, question.recommendation && `推荐：${plain(question.recommendation)}`,
          options && "回复编号，或者直接说你的想法。"].filter(Boolean).join("\n\n");
        const messageId = await this.ownerNotice(project, question.id, body, events);
        await this.db.run("UPDATE sa2_questions SET status='asked',asked_message_id=?,updated_at=? WHERE id=?", [messageId, this.now(), question.id]);
        if (!slot) await this.db.run("UPDATE sa2_projects SET question_slot=? WHERE project_id=?", [head.id, project.id]);
        await this.bump(project.id);
      });
    } catch (error) {
      if (!(error instanceof HubError && retryableNotice.has(error.code))) throw error;
    }
  }

  async sweep(): Promise<void> {
    const projects = await this.db.serial(() => this.db.all<{ project_id: string; owner_id: string }>("SELECT project_id,owner_id FROM sa2_projects"));
    if (!projects.length) return;
    const source = await this.options.source();
    await Promise.all(projects.map(async row => {
      const find = (archived: boolean) => this.db.serial(() => this.project(row.owner_id, { id: row.project_id }, archived)).catch(error => {
        if (!(error instanceof HubError && ["source_project_not_found", "conversation_forbidden"].includes(error.code))) throw error;
      });
      const project = await find(false);
      if (!project) {
        const archived = await find(true);
        if (archived) await this.pauseArchived(archived);
        return;
      }
      const turns = await this.db.serial(() => this.db.all<{ id: string }>("SELECT id FROM sa2_tasks WHERE project_id=? AND status IN ('working','waiting_owner') AND input_message_id IS NOT NULL", [project.id]));
      const settling = turns.map(({ id }) => this.settle(project, id));
      await Promise.all(settling);
      await this.closeStaleCards(project);
      await this.recoverRouters(project, source);
      await this.advanceQuestions(project);
      await this.flushPendingNotices(project, source);
      const tasks = await this.claim(project);
      await Promise.all([this.writeMemory(project), ...tasks.map(task => this.start(project, task, source))]);
      await this.flushPendingNotices(project, source);
    }));
  }

  /** Archiving puts work away: running turns stop, and their tasks go back in the queue so that they continue when the project is restored. */
  private async pauseArchived(project: SourceProject) {
    const tasks = await this.db.serial(() => this.db.all<{ id: string; stopping: number }>(
      `SELECT id,stop_requested AS stopping FROM sa2_tasks WHERE project_id=? AND status IN ${live} AND input_message_id IS NOT NULL`, [project.id]));
    await Promise.all(tasks.map(({ id, stopping }) => stopping ? this.settle(project, id) : this.pauseTask(project, id)));
    if (tasks.length) await this.closeStaleCards(project);
  }

  private async pauseTask(project: SourceProject, id: string) {
    if (this.active.has(id)) return;
    this.active.add(id);
    try {
      const running = await this.turnTransaction(async events => {
        const turn = await this.endedTurn(id);
        // Work that is complete stays as it is and is settled when the project is restored.
        if (!turn || turn.stop || turn.ended?.outcome === "done") return;
        if (turn.running) {
          const task = (await this.workingTask(id))!;
          return await this.cancelUndispatched(task, events) ? undefined : task;
        }
        // This try does not count. A new round keeps the next input apart from the one that was stopped.
        await this.db.run("UPDATE sa2_tasks SET status='queued',attempts=MAX(attempts-1,0),round=round+1,input_message_id=NULL,updated_at=? WHERE id=?", [this.now(), id]);
        await this.bump(project.id);
      });
      if (running) await this.stopTurn({ ...running, ownerId: project.ownerId });
    } finally { this.active.delete(id); }
  }

  private async workingTask(id: string) {
    return this.db.get<WorkingTask>(`SELECT ${taskColumns},stop_requested AS stopRequested,approval_id AS approvalId FROM sa2_tasks WHERE id=? AND status IN ${live}`, [id]);
  }

  private async claim(project: SourceProject) {
    return this.db.transaction(async () => {
      const running = await this.db.all<WorkingTask>(`SELECT ${taskColumns},stop_requested AS stopRequested,approval_id AS approvalId
        FROM sa2_tasks WHERE project_id=? AND status IN ${live}`, [project.id]);
      const toStart = running.filter(task => !task.inputMessageId);
      let slots = PROJECT_TASK_CONCURRENCY - running.filter(task => task.status === "working").length;
      const nextMerge = running.some(task => task.kind === "merge") ? undefined : await this.db.get<{ id: string }>(
        "SELECT id FROM sa2_tasks WHERE project_id=? AND status='queued' AND kind='merge' ORDER BY rowid LIMIT 1", [project.id]);
      // A task that builds on another one waits for it, and cannot start any more once that one was stopped.
      const orphans = await this.db.all<WorkingTask & { baseTitle: string }>(`SELECT ${taskColumns},stop_requested AS stopRequested,approval_id AS approvalId,
        (SELECT title FROM sa2_tasks b WHERE b.id=t.based_on) AS baseTitle FROM sa2_tasks t WHERE project_id=? AND status='queued' AND worktree IS NULL
        AND EXISTS(SELECT 1 FROM sa2_tasks b WHERE b.id=t.based_on AND b.status IN ('failed','cancelled'))`, [project.id]);
      for (const { baseTitle, ...task } of orphans) await this.finishTask(task, "decision", `它要在「${baseTitle}」的基础上做，但那个任务已经停止，所以没有开始。`);
      const queued = slots > 0 ? await this.db.all<{ id: string }>(`SELECT id FROM sa2_tasks t WHERE project_id=? AND status='queued'
        AND (kind!='merge' OR id=?) AND (based_on IS NULL OR worktree IS NOT NULL OR EXISTS(SELECT 1 FROM sa2_tasks b WHERE b.id=t.based_on AND b.status='done'))
        ORDER BY rowid LIMIT ?`, [project.id, nextMerge?.id ?? null, slots]) : [];
      let changed = false;
      for (const task of queued) {
        if (!slots) break;
        const claimed = await this.db.run("UPDATE sa2_tasks SET status='working',attempts=attempts+1,updated_at=? WHERE id=? AND attempts<?", [this.now(), task.id, PROJECT_TASK_MAX_ATTEMPTS]);
        if (!claimed.changes) continue;
        changed = true;
        toStart.push((await this.workingTask(task.id))!);
        slots--;
      }
      if (changed) await this.bump(project.id);
      return toStart;
    });
  }

  private async start(project: SourceProject, snapshot: WorkingTask, source: Source) {
    if (this.active.has(snapshot.id)) return;
    this.active.add(snapshot.id);
    const sameAttempt = (current?: WorkingTask): current is WorkingTask => !!current && current.round === snapshot.round
      && current.attempts === snapshot.attempts && !current.inputMessageId;
    const finish = (outcome: Outcome, detail?: string) => this.db.transaction(async () => {
      const fresh = await this.workingTask(snapshot.id);
      if (sameAttempt(fresh)) await this.finishTask(fresh, fresh.stopRequested ? "cancelled" : outcome, detail);
    });
    try {
      const prepared = await this.db.serial(async () => {
        const task = await this.workingTask(snapshot.id);
        if (!sameAttempt(task)) return;
        return { task, requirement: await this.requirement(project.id, task.requirementId), sources: task.kind === "merge" ? await this.mergeTasks(task) : [],
          base: task.basedOn ? await this.task(project.id, task.basedOn) : undefined };
      });
      if (!prepared) return;
      const { task, requirement, sources, base } = prepared;
      if (task.stopRequested) return await finish("cancelled");
      const assistant = task.botId === assistantBotId(project.ownerId);
      if (assistant && !await this.db.serial(() => this.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL", [task.botId!])))
        return await finish("decision", "还没有设置助理，新 Bot 的草案由它来写。请先在左侧打开「助理」，选好引擎和模型，再回来说“重试”。");
      let place: Partial<Pick<ProjectTask, "branch" | "worktree" | "baseCommit">> = task;
      let text = `${task.title}\n\n目标：\n${task.goal}\n\n验收标准：\n${task.acceptance}`;
      if (task.kind === "merge") {
        const branches = sources.map(source => source.branch!);
        const integrated = await this.options.git.integrate({ project, task, branches });
        if (integrated.status === "already_merged") return await finish("done", `这些改动已经在 ${integrated.baseBranch} 分支里。`);
        place = { worktree: integrated.worktree, baseCommit: integrated.baseCommit };
        text = `${task.title}\n\n当前工作目录是集成目录，里面正在把 ${branches.join("、")} 合并到 ${integrated.baseBranch}。\n\n`
          + (integrated.status === "conflict" ? `先解决这些文件的冲突，保留双方的意图，不留冲突标记：\n${integrated.conflictingFiles.map(name => `- ${name}`).join("\n")}\n\n` : "")
          + `主人已经批准的内容如下，以目标和验收标准为准，标题可能是旧的：\n\n${sources.map(source =>
            `### ${source.title}（${source.branch}）\n目标：${clip(source.goal, 1500)}\n验收标准：${clip(source.acceptance, 1000)}`).join("\n\n")}\n\n`
          + "只为解决冲突和修好集成引起的失败而改文件，其他内容一律保持原样；觉得内容不对就写进报告，不要自己改。\n\n"
          + "运行工程已有的测试和构建；没有测试就实际运行或检查受影响的功能。不要运行 git commit、merge 或 push，Host 会提交。\n\n"
          + "报告做了哪些检查和结果。最后单独一行写「集成结果：通过」或「集成结果：不通过」。";
      } else if (task.kind === "write") {
        if (!task.worktree) place = await this.options.git.prepare({ project, requirement, task, ...(base ? { basedOn: base.branch! } : {}) });
        text += `\n\n工作目录：${place.worktree}（分支 ${place.branch}）`;
        if (base) text += `\n这个目录里已经有「${base.title}」的改动，在它的基础上做。`;
      }
      if (task.kind === "write" || task.kind === "read")
        text += "\n\n报告最后单独一行写「任务结果：完成」或「任务结果：未完成」。有验收标准没满足，或者被卡住没法继续，就写未完成，并说明需要主人决定什么。";
      if (task.kind === "create_bot") {
        const executor = await this.db.get<{ engine: string; model: string }>("SELECT engine,model FROM bots WHERE id=?", [project.roles.executor]);
        text += `\n\n${projectCreatorExample(executor?.engine ?? "", executor?.model ?? "")}`;
      } else {
        const rulesBot = await this.db.get<{ engine: string }>("SELECT engine FROM bots WHERE id=?", [task.botId ?? project.roles.executor]);
        text += `\n\n执行规则：\n${projectTaskRules(rulesBot?.engine ?? "")}`;
      }
      if (task.result) text += `\n\n上一次的结果：\n${task.result}`;
      await this.turnTransaction(async events => {
        const fresh = await this.workingTask(task.id);
        if (!sameAttempt(fresh)) return;
        if (fresh.stopRequested) return this.finishTask(fresh, "cancelled");
        const conversation = task.conversationId ?? await this.hidden(project, task.botId!, task.title, `sa2_work_${task.id}`,
          assistant ? undefined : place.worktree ?? project.folders[0]);
        const inputId = await this.sendToBot(project, source, conversation, task.botId!, `sa2_run_${task.id}_${task.round}_${task.attempts}`, text, events);
        await this.db.run(`UPDATE sa2_tasks SET conversation_id=?,input_message_id=?,branch=?,worktree=?,base_commit=?,updated_at=? WHERE id=?`,
          [conversation, inputId, place.branch ?? null, place.worktree ?? null, place.baseCommit ?? null, this.now(), task.id]);
        await this.bump(project.id);
      });
    } catch (error) {
      await finish(error instanceof ProjectGitError && error.code !== "git_timeout" ? "decision" : "retry", failureText(error));
    } finally { this.active.delete(snapshot.id); }
  }

  private async mergeTasks(task: WorkingTask) {
    const approval = task.approvalId ? await this.approval(task.projectId, task.approvalId) : undefined;
    if (!approval?.acceptedAt || approval.cancelledAt !== undefined) return conflict("project_merge_approval_required");
    const sources = [];
    for (const id of approval.taskIds) sources.push(await this.task(task.projectId, id));
    return sources;
  }

  /** A router turn can end without its tool call: an interrupted run, or a model that forgot. Without this the requirement would wait forever. */
  private async recoverRouters(project: SourceProject, source: Source) {
    const waiting = await this.db.serial(() => this.db.all<{ id: string }>(`SELECT id FROM sa2_requirements r WHERE project_id=? AND status IN ('planning','clarifying','ready')
      AND NOT EXISTS(SELECT 1 FROM sa2_questions q JOIN sa2_projects p ON p.project_id=q.project_id WHERE q.requirement_id=r.id AND (q.status='asked' OR q.status='prepared'
        AND NOT (p.question_slot IS NULL AND q.review_revision<p.decision_revision
          AND EXISTS(SELECT 1 FROM sa2_notices WHERE id='review_'||q.id||'_'||p.decision_revision AND delivered_at IS NOT NULL))))
      AND NOT EXISTS(SELECT 1 FROM sa2_notices WHERE requirement_id=r.id AND delivered_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM sa2_tasks WHERE requirement_id=r.id AND status IN ('queued','working','waiting_owner'))`, [project.id]));
    for (const { id } of waiting) await this.turnTransaction(async events => {
      const requirement = await this.requirement(project.id, id);
      const inputs = await this.routerInputs(requirement, MAX_NUDGES + 1);
      for (const input of inputs) {
        if (input.status === "pending" || await this.activeReplies({ conversationId: input.conversation_id, botId: input.bot_id, inputMessageId: input.id })) return;
      }
      const [last] = inputs;
      if (!last) return;
      if (inputs.length > MAX_NUDGES && inputs.slice(0, MAX_NUDGES).every(input => blocksText(JSON.parse(input.blocks_json) as Block[]) === NUDGE)) {
        await this.notice(project.id, `stalled_${last.id}`, "owner",
          `${requirementLabel(requirement.seq)}「${requirement.title}」停住了：${last.bot_id === project.roles.planning ? "规划" : "需求"} Bot 连续几轮没有推进。回复“继续”就会重新开始，也可以补充要求，或者让我停止这个需求。`);
        return;
      }
      await this.sendToBot(project, source, last.conversation_id, last.bot_id, `sa2_nudge_${last.id}`, NUDGE, events);
    }).catch(error => { if (!(error instanceof HubError && retryableNotice.has(error.code))) throw error; });
  }

  private routerInputs(requirement: Requirement, limit: number) {
    return this.db.all<{ id: string; conversation_id: string; bot_id: string; status: string; blocks_json: string }>(
      `SELECT m.id,m.conversation_id,m.blocks_json,d.bot_id,d.status FROM messages m JOIN deliveries d ON d.message_id=m.id
        WHERE m.conversation_id IN (?,?) ORDER BY m.rowid DESC LIMIT ?`,
      [requirement.planningConversationId!, requirement.requirementConversationId ?? null, limit]);
  }

  /** The owner was told that it stopped, and nothing was sent to its routers since. */
  private async isStalled(requirement: Requirement) {
    const [last] = await this.routerInputs(requirement, 1);
    return !!last && !!await this.db.get("SELECT 1 FROM sa2_notices WHERE id=?", [`stalled_${last.id}`]);
  }

  private async activeReplies(task: Pick<ProjectTask, "conversationId" | "botId" | "inputMessageId">) {
    return this.db.get(`SELECT 1 FROM messages m WHERE m.conversation_id=? AND m.author_type='bot' AND m.author_id=? AND m.reply_to=? AND m.status!='deleted'
      AND (m.status IN ('pending','streaming') OR EXISTS(SELECT 1 FROM json_each(m.blocks_json) b WHERE json_extract(b.value,'$.type')='card'
      AND (json_extract(b.value,'$.extra.nativeRun.phase') IN (${phaseParams}) OR json_extract(b.value,'$.extra.scopedRun.phase') IN (${phaseParams})))) LIMIT 1`,
    [task.conversationId!, task.botId!, task.inputMessageId!, ...runPhases, ...runPhases]);
  }

  private async replySummary(task: WorkingTask) {
    let after: { id: string; created_at: number } | undefined;
    let result = "", failed = false;
    for (;;) {
      type Reply = { id: string; created_at: number; status: string; blocks_json: string };
      const rows: Reply[] = await this.db.all<Reply>(`SELECT id,created_at,status,blocks_json FROM messages
        WHERE conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status!='deleted'
        ${after ? "AND (created_at,id)>(?,?)" : ""} ORDER BY created_at,id LIMIT 32`,
      [task.conversationId!, task.botId!, task.inputMessageId!, ...(after ? [after.created_at, after.id] : [])]);
      for (const reply of rows) {
        const blocks = JSON.parse(reply.blocks_json) as Block[];
        failed ||= reply.status === "error";
        for (const block of blocks) {
          const phase = block.type === "card" ? nativeRun(block)?.phase : undefined;
          if (phase) failed ||= phase !== "done";
        }
        // Steps and answered approval cards stay in the task conversation; the report is the answer itself.
        const text = botReplyText(blocks.filter(block => block.type !== "card" || !block.extra?.appApproval)).trim();
        if (text) result = `${result ? `${result}\n\n` : ""}${text}`.slice(-20_000);
      }
      if (rows.length < 32) return { result, failed };
      after = rows.at(-1);
    }
  }

  private async settle(project: SourceProject, id: string) {
    if (this.active.has(id)) return;
    this.active.add(id);
    try {
      const turn = await this.db.serial(() => this.endedTurn(id));
      if (!turn) return;
      if (turn.stop) return await this.stopTurn({ ...turn.stop, ownerId: project.ownerId });
      if (turn.running) return await this.reviewCards(project, id);
      await this.finish(await this.conclude(project, turn.ended!));
    } finally { this.active.delete(id); }
  }

  private async endedTurn(id: string): Promise<{ stop?: WorkingTask; running?: true; ended?: Ended } | undefined> {
    const task = await this.workingTask(id);
    if (!task?.inputMessageId) return;
    const delivery = await this.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=? AND bot_id=?", [task.inputMessageId, task.botId!]);
    if (!delivery || !["accepted", "failed", "cancelled"].includes(delivery.status) || await this.activeReplies(task))
      return task.stopRequested ? { stop: task } : { running: true };
    const summary = await this.replySummary(task);
    return { ended: { task, detail: summary.result, outcome: task.stopRequested ? "cancelled" : delivery.status === "accepted" && !summary.failed ? "done" : "retry" } };
  }

  /** Git work that turns a finished executor turn into a result. Repeatable: a crash before finish() runs it again. */
  private async conclude(project: SourceProject, ended: Ended): Promise<Ended> {
    const { task, detail } = ended;
    const as = (outcome: Outcome, note: string): Ended => ({ task, outcome, detail: detail ? `${note}\n\n${detail}` : note });
    try {
      if (task.kind === "merge") {
        if (ended.outcome === "cancelled") await this.options.git.discard({ project, task }).catch(() => undefined);
        return ended.outcome === "done" ? await this.concludeMerge(project, ended, as) : ended;
      }
      if (ended.outcome !== "done") return ended;
      if (task.kind === "create_bot") {
        const draft = parseProjectBotDraft(detail);
        return draft ? { task, outcome: "done", detail: `${detail.slice(0, detail.indexOf("```tarobird-bot")).trim()}\n\n\`\`\`tarobird-bot\n${JSON.stringify(draft)}\n\`\`\``.trim() }
          : as("retry", "没有给出可用的 Bot 草案：需要且只能有一个 tarobird-bot 代码块。");
      }
      const unfinished = [...detail.matchAll(TASK_VERDICT)].at(-1)?.[1] === "未完成";
      if (task.kind !== "write") return unfinished ? { task, outcome: "decision", detail } : ended;
      const requirement = await this.db.serial(() => this.requirement(project.id, task.requirementId));
      const { commits, changedFiles } = await this.options.git.commit({ project, requirement, task });
      const outcome = unfinished ? "decision" : "done";
      if (!commits.length) return as(outcome, "没有产生代码改动。");
      const shown = changedFiles.slice(0, 20).map(name => `- ${name}`).join("\n");
      return { task, outcome, detail: `${detail}\n\n已提交到分支 ${task.branch}，改动 ${changedFiles.length} 个文件：\n${shown}${changedFiles.length > 20 ? "\n- …" : ""}`.trim() };
    } catch (error) {
      return as(error instanceof ProjectGitError && error.code !== "git_timeout" && task.kind === "merge" ? "decision" : "retry", failureText(error));
    }
  }

  private async concludeMerge(project: SourceProject, { task, detail }: Ended, as: (outcome: Outcome, note: string) => Ended): Promise<Ended> {
    const branches = (await this.db.serial(() => this.mergeTasks(task))).map(source => source.branch!);
    const integrated = await this.options.git.integrate({ project, task, branches });
    if (integrated.status === "already_merged") return as("done", `已合并到 ${integrated.baseBranch} 分支。`);
    if (integrated.status === "conflict") return integrated.progressed
      ? as("progress", `上一处冲突已经解决。接着合并 ${integrated.conflictingBranch}，它也有冲突：${integrated.conflictingFiles.join("、")}`)
      : as("retry", `还有冲突没有解决：${integrated.conflictingFiles.join("、")}`);
    if ([...detail.matchAll(MERGE_VERDICT)].at(-1)?.[1] !== "通过") return as("retry", "集成后的检查没有通过，或者没有写明结论。");
    if (integrated.baseCommit !== task.baseCommit) return as("retry", gitReason("base_moved"));
    if ((await this.db.serial(() => this.workingTask(task.id)))?.stopRequested) return { task, outcome: "cancelled", detail };
    const finished = await this.options.git.finish({ project, task, mergeCommit: integrated.mergeCommit });
    if (finished.status === "fast_forwarded") return as("done", `已合并到 ${finished.baseBranch} 分支（${finished.head.slice(0, 8)}）。`);
    const files = finished.overlappingFiles?.length ? `\n${finished.overlappingFiles.map(name => `- ${name}`).join("\n")}` : "";
    return as(["base_moved", "integration_dirty", "merge_commit_changed"].includes(finished.reason) ? "retry" : "decision", gitReason(finished.reason) + files);
  }

  private async finish({ task, outcome, detail }: Ended) {
    await this.db.transaction(async () => {
      const fresh = await this.workingTask(task.id);
      if (fresh?.inputMessageId !== task.inputMessageId) return;
      // The owner's stop also wins over work that ended at the same moment. Only a merge that already moved the branch stays done.
      const stopped = fresh!.stopRequested && !(task.kind === "merge" && outcome === "done");
      await this.finishTask(fresh!, stopped ? "cancelled" : outcome, detail);
    });
  }

  private async stopTurn(task: StopIntent) {
    if (!task.botId || !task.conversationId || !task.inputMessageId) return;
    const key = `stop:${task.id}`;
    if (this.active.has(key)) return;
    this.active.add(key);
    try { await this.options.stop(task.ownerId, task.botId, task.conversationId, task.inputMessageId); }
    catch { /* Retry from the durable intent; the RPC is not terminal evidence. */ }
    finally { this.active.delete(key); }
  }

  private async finishTask(task: WorkingTask, outcome: Outcome, detail?: string) {
    // A merge that solved one conflict and met the next one is not failing: it gets fresh tries.
    const progress = outcome === "progress";
    const status = progress ? "queued" : outcome === "decision" ? "needs_decision" : outcome === "retry" ? task.attempts >= PROJECT_TASK_MAX_ATTEMPTS ? "needs_decision" : "queued" : outcome;
    const label = `${PROJECT_UNVERIFIED_LABEL}\n\n`;
    const result = outcome === "done" && task.kind !== "create_bot" ? `${label}${(detail ?? "").slice(-(20_000 - label.length))}` : detail?.slice(-20_000);
    await this.db.run(`UPDATE sa2_tasks SET status=?,result=?,stop_requested=0,updated_at=?${status === "queued" ? ",input_message_id=NULL" : ""}${progress ? ",attempts=0,round=round+1" : ""} WHERE id=?`,
      [status, result || null, this.now(), task.id]);
    if (status !== "queued") {
      const { seq } = await this.requirement(task.projectId, task.requirementId);
      const key = `${task.id}_${task.round}_${task.attempts}`;
      const caption = status === "needs_decision" ? `任务需要你决定（已尝试 ${task.attempts} 次）` : status === "done" ? task.kind === "create_bot" ? "Bot 草案待你确认" : "任务完成" : "任务已停止";
      const next = status === "needs_decision" && task.kind === "merge" ? "\n\n处理好以后回复“继续”，就会重新合并。" : status === "needs_decision" ? "\n\n告诉我怎么处理就行，比如修改要求、重试或停止。" : status !== "done" ? "" : task.kind === "write" ? "\n\n要合并到主分支，直接告诉我。" : task.kind === "create_bot" ? "\n\n你确认创建以后，直接告诉我要它做什么。" : "";
      await this.notice(task.projectId, `result_${key}`, "owner", `${requirementLabel(seq)} · ${caption}：${task.title}${result ? `\n\n${result}` : ""}${next}`);
      if (status !== "cancelled") await this.notice(task.projectId, `outcome_${key}`, "planning",
        `任务 ${task.id}「${task.title}」${status !== "done" ? "没有完成，正在等主人决定" : task.kind === "create_bot" ? "的草案已经交给主人确认，Bot 还没有创建" : "已完成"}。\n\n${result ?? ""}\n\n`
        + (status === "done" && task.kind === "create_bot" ? "草案符合主人的要求就直接结束，不要派发别的任务。主人确认创建以后，会自己说要它做什么。" : status === "done" && task.kind === "read" ? "主人只是想知道结果，就直接结束。主人要的是改动，那这次调查只是第一步，现在接着推进：需要主人决定的事用 clarify.request 交给需求 Bot 去问，已经清楚的就用 task.dispatch 派发。" : status === "done" ? "结果满足规格就不用再做什么，直接结束。确实缺了规格里的内容，才用 task.rework 退回；后续依赖它的任务可以现在派发。" : "主人已收到通知，等主人的话转过来再处理。"), task.requirementId);
    }
    await this.finishRequirement(task.requirementId);
    await this.bump(task.projectId);
  }

  private async writeMemory(project: SourceProject) {
    const key = `memory:${project.id}`;
    if (this.active.has(key)) return;
    this.active.add(key);
    const destination = path.join(project.memory, "SOURCE-LEDGER.md");
    const temp = path.join(project.memory, `.${newId("source_ledger")}.tmp`);
    try {
      const snapshot = await this.db.serial(async () => {
        const dirty = await this.db.get<{ decision_revision: number }>("SELECT decision_revision FROM sa2_projects WHERE project_id=? AND memory_revision<decision_revision", [project.id]);
        return dirty && { revision: dirty.decision_revision, memory: await this.memory(project.id) };
      });
      if (!snapshot) return;
      const document = ["# 工程账本", "## 需求规格", ...snapshot.memory.specs.map(spec => `### ${requirementLabel(spec.seq)}：${spec.title}\n\n${spec.spec}`),
        "## 决定", ...snapshot.memory.decisions.map(decision => `- ${decision.requirementId}: ${decision.text}`)].join("\n\n") + "\n";
      await writeFile(temp, document, { flag: "wx", mode: 0o600 });
      await rename(temp, destination);
      await this.db.transaction(() => this.db.run("UPDATE sa2_projects SET memory_revision=? WHERE project_id=?", [snapshot.revision, project.id]));
    } finally {
      try { await unlink(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      finally { this.active.delete(key); }
    }
  }
}
