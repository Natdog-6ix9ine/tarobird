import { createHash } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { blocksText, idSchema, type Block, type HubEvent } from "../client-protocol/index.js";
import {
  PROJECT_FRAMEWORK, PROJECT_ROUTER_PAYLOADS, PROJECT_ROUTER_PERMISSIONS, PROJECT_TASK_CONCURRENCY,
  PROJECT_TASK_MAX_ATTEMPTS, PROJECT_UNVERIFIED_LABEL, projectRolesSchema, projectRouterRequestSchema, questionLabel,
  type ProjectRouterRequest, type ProjectRouterRole, type ProjectTask, type Requirement, type RequirementQuestion,
} from "../client-protocol/project-ledger.js";
import { isRunActive, nativeRun, runSummarySchema } from "../client-protocol/run.js";
import { HubError, HubStore, newId } from "./store.js";

const definition = z.object({ id: idSchema, botId: idSchema, conversationId: idSchema, framework: z.literal(PROJECT_FRAMEWORK),
  roles: projectRolesSchema, folders: z.array(z.string()).min(1), memory: z.string(), archived: z.boolean().default(false) });
export type SourceProject = z.infer<typeof definition> & { ownerId: string };
type Source = { hostId: string; hostName: string };
type GitInput = { project: SourceProject; requirement: Requirement; task: ProjectTask };
type Worktree = Required<Pick<ProjectTask, "branch" | "worktree" | "baseCommit">>;
type MergeResult = { ok: boolean; result: string; verified?: boolean };
export type ProjectMergeApproval = { id: string; taskIds: string[]; originalText: string; ownerMessageId: string; createdAt: number; acceptedAt?: number; cancelledAt?: number };
type Decision = { id: string; requirementId: string; text: string; revision: number; createdAt: number };
type Memory = { specs: { requirementId: string; seq: number; title: string; spec: string }[]; decisions: Decision[] };
export interface ProjectLedgerOptions {
  store: HubStore;
  source: () => Promise<Source>;
  stop: (botId: string, conversationId: string, inputMessageId: string) => Promise<void>;
  /** Git adapters must recover/replay by stable task id, including a merge already applied before a restart. */
  prepareWorktree: (input: GitInput) => Promise<Worktree>;
  merge: (input: GitInput & { tasks: ProjectTask[]; approval: ProjectMergeApproval; signal: AbortSignal }) => Promise<MergeResult>;
  clock?: () => number;
}

export type ProjectLedgerState = { projectId: string; revision: number; requirements: Requirement[]; tasks: ProjectTask[];
  questions: RequirementQuestion[]; pendingApprovals: ProjectMergeApproval[] };
export type ProjectRouterResult = { ok: boolean; revision: number; code?: "stale_revision"; state?: ProjectLedgerState;
  requirement?: Requirement; question?: RequirementQuestion; task?: ProjectTask; approval?: ProjectMergeApproval;
  tasks?: ProjectTask[]; memory?: Memory; label?: string };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const projectPrefix = (owner: string) => `projects:v1:${hash(owner)}:`;
const stableInput = (value: unknown): unknown => Array.isArray(value) ? value.map(stableInput) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, stableInput(child)])) : value;
const conflict = (code: string): never => { throw new HubError(code, 409); };
const missing = (code: string): never => { throw new HubError(code, 404); };
const requirementColumns = `id,project_id AS projectId,seq,title,original_text AS originalText,spec,status,
  planning_conversation_id AS planningConversationId,requirement_conversation_id AS requirementConversationId,created_at AS createdAt,updated_at AS updatedAt`;
const taskColumns = `id,project_id AS projectId,requirement_id AS requirementId,kind,title,goal,acceptance,status,bot_id AS botId,
  conversation_id AS conversationId,input_message_id AS inputMessageId,branch,worktree,base_commit AS baseCommit,
  attempts,result,verified,created_at AS createdAt,updated_at AS updatedAt`;
const questionColumns = `id,project_id AS projectId,requirement_id AS requirementId,round,text,options_json AS options,
  recommendation,status,answer,created_at AS createdAt,updated_at AS updatedAt`;
const approvalColumns = `id,task_ids_json AS taskIds,original_text AS originalText,owner_message_id AS ownerMessageId,
  created_at AS createdAt,accepted_at AS acceptedAt,cancelled_at AS cancelledAt`;
type WorkingTask = ProjectTask & { stopRequested: number; approvalId: string | null };
type StopIntent = { id: string; botId?: string; conversationId?: string; inputMessageId?: string };
type Notice = { id: string; project_id: string; requirement_id: string | null; target: "owner" | "planning"; body: string };
type Context = { author_id: string; author_type: string; bot_source_json: string | null; discussion_json: string | null;
  forwarded_json: string | null; blocks_json: string; rowid: number };
const withoutNulls = <RecordType extends object>(row: RecordType) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as RecordType;
const taskRecord = (row: ProjectTask): ProjectTask => withoutNulls({ ...row, verified: !!row.verified });
const questionRecord = (row: RequirementQuestion): RequirementQuestion => withoutNulls({ ...row, options: JSON.parse(row.options as unknown as string) });
const approvalRecord = (row: ProjectMergeApproval): ProjectMergeApproval => withoutNulls({ ...row, taskIds: JSON.parse(row.taskIds as unknown as string) });
const runPhases = runSummarySchema.shape.phase.options.filter(isRunActive);
const phaseParams = runPhases.map(() => "?").join(",");
const retryableNotice = new Set(["conversation_archived", "bot_deleted", "bot_forbidden", "conversation_forbidden", "history_operation_pending"]);
const work = new WeakMap<HubStore, Map<string, AbortController>>();

export class ProjectLedger {
  private readonly active: Map<string, AbortController>;

  constructor(private readonly options: ProjectLedgerOptions) {
    this.active = work.get(options.store) ?? new Map();
    work.set(options.store, this.active);
  }

  private get store() { return this.options.store; }
  private get db() { return this.store.db; }
  private now() { return this.options.clock?.() ?? Date.now(); }

  private async project(owner: string, selector: { id: string } | { conversationId: string }): Promise<SourceProject> {
    const prefix = projectPrefix(owner);
    const row = "id" in selector
      ? await this.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [prefix + selector.id])
      : await this.db.get<{ value: string }>(`SELECT value FROM meta WHERE key GLOB ? AND json_extract(value,'$.conversationId')=?
        AND json_extract(value,'$.framework')=?`, [prefix + "*", selector.conversationId, PROJECT_FRAMEWORK]);
    const project = row ? definition.safeParse(JSON.parse(row.value)).data : undefined;
    if (!project || project.archived) return missing("source_project_not_found");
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

  private async state(projectId: string): Promise<ProjectLedgerState> {
    return { projectId, revision: (await this.revision(projectId)).revision,
      requirements: (await this.db.all<Requirement>(`SELECT ${requirementColumns} FROM sa2_requirements WHERE project_id=? ORDER BY seq`, [projectId])).map(withoutNulls),
      tasks: (await this.db.all<ProjectTask>(`SELECT ${taskColumns} FROM sa2_tasks WHERE project_id=? ORDER BY rowid`, [projectId])).map(taskRecord),
      questions: (await this.db.all<RequirementQuestion>(`SELECT ${questionColumns} FROM sa2_questions WHERE project_id=? ORDER BY rowid`, [projectId])).map(questionRecord),
      pendingApprovals: (await this.db.all<ProjectMergeApproval>(`SELECT ${approvalColumns} FROM sa2_merge_approvals
        WHERE project_id=? AND accepted_at IS NULL AND cancelled_at IS NULL ORDER BY rowid`, [projectId])).map(approvalRecord) };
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

  /** K5 supplies the authenticated Bot and current Gateway turn context, not model-supplied IDs. */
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
      const result = await this.operate({ project, bound, context, contextMessageId, operation, data, events, stops, source });
      await this.db.run("INSERT INTO sa2_requests VALUES(?,?,?,?)", [projectId, requestId, fingerprint, JSON.stringify(result)]);
      return result;
    });
    this.store.emitCommitted(events);
    for (const stop of stops) void this.stopTurn(stop);
    return result;
  }

  private async operate(input: { project: SourceProject; bound?: Requirement; context: Context; contextMessageId: string;
    operation: ProjectRouterRequest["operation"]; data: ProjectRouterRequest["data"]; events: HubEvent[]; stops: StopIntent[]; source?: Source }): Promise<ProjectRouterResult> {
    const { project, bound, context, contextMessageId, operation, data, events, stops, source } = input;
    const projectId = project.id;
    const time = this.now();
    const rev = await this.revision(projectId);
    const changed = async (fields: Partial<ProjectRouterResult> = {}, decision = false): Promise<ProjectRouterResult> =>
      ({ ok: true, revision: await this.bump(projectId, decision), ...fields });
    switch (operation) {
      case "status":
        PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        return { ok: true, revision: rev.revision, state: await this.state(projectId) };
      case "report.read": {
        const { taskId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        return { ok: true, revision: rev.revision, task: await this.task(projectId, taskId) };
      }
      case "memory.read":
        PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        return { ok: true, revision: rev.revision, memory: await this.memory(projectId) };
      case "requirement.submit": {
        const { title } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const originalText = this.ownerText(context, project);
        const { seq } = (await this.db.get<{ seq: number }>("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM sa2_requirements WHERE project_id=?", [projectId]))!;
        const id = newId("req");
        const conversation = await this.hidden(project, project.roles.planning, title, `sa2_plan_${id}`);
        await this.db.run(`INSERT INTO sa2_requirements(id,project_id,seq,title,original_text,status,planning_conversation_id,created_at,updated_at)
          VALUES(?,?,?,?,?,'planning',?,?,?)`, [id, projectId, seq, title, originalText, conversation, time, time]);
        await this.notice(projectId, `intake_${id}`, "planning", originalText, id);
        return changed({ requirement: await this.requirement(projectId, id) });
      }
      case "requirement.park":
      case "requirement.resume": {
        const { requirementId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = await this.requirement(projectId, requirementId);
        const park = operation === "requirement.park";
        if (park ? !["planning", "clarifying", "ready"].includes(requirement.status) : requirement.status !== "parked") return conflict("project_requirement_state_conflict");
        await this.updateRequirement(requirementId, park ? "parked" : requirement.spec === undefined ? "planning" : "ready");
        if (park) {
          await this.withdraw(requirementId);
          await this.dropReviewNotices(requirementId);
        } else await this.notice(projectId, `resume_${requirementId}_${rev.revision}`, "planning", "The owner resumed this requirement. Recheck current project state.", requirementId);
        return changed({ requirement: await this.requirement(projectId, requirementId) });
      }
      case "clarify.request": {
        const { focus } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = this.editable(bound);
        const conversation = requirement.requirementConversationId ?? await this.hidden(project, project.roles.requirement, requirement.title, `sa2_clarify_${requirement.id}`, project.folders[0]);
        await this.db.run("UPDATE sa2_requirements SET status='clarifying',requirement_conversation_id=?,updated_at=? WHERE id=?", [conversation, time, requirement.id]);
        await this.sendToBot(project, source!, conversation, project.roles.requirement, newId("sa2_focus"), `${focus}\n\n${requirement.originalText}`, events);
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
          await this.db.run("UPDATE sa2_questions SET status=?,review_revision=?,updated_at=? WHERE id=?",
            [keep.includes(id) ? "prepared" : "withdrawn", rev.decisionRevision, time, id]);
        }
        if (keep.length || withdraw.length) await this.dropReviewNotices(requirement.id);
        return changed();
      }
      case "answer.submit": {
        const { questionId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const answer = this.ownerText(context, project);
        const question = await this.question(projectId, questionId);
        if (question.status !== "asked" || !await this.db.get(`SELECT 1 FROM sa2_questions q JOIN messages m ON m.id=q.asked_message_id
          WHERE q.id=? AND m.rowid<?`, [question.id, context.rowid])) return conflict("project_question_not_awaiting_answer");
        const requirement = await this.requirement(projectId, question.requirementId);
        await this.db.run("UPDATE sa2_questions SET status='answered',answer=?,updated_at=? WHERE id=?", [answer, time, questionId]);
        await this.sendToBot(project, source!, requirement.requirementConversationId!, project.roles.requirement, `sa2_answer_${questionId}`, answer, events);
        return changed({ question: await this.question(projectId, questionId) });
      }
      case "spec.propose": {
        const { spec } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = this.editable(bound);
        if (requirement.status !== "clarifying") return conflict("project_requirement_state_conflict");
        await this.notice(projectId, newId("sa2_spec"), "planning", `Proposed specification:\n\n${spec}`, requirement.id);
        return changed();
      }
      case "spec.save": {
        const { spec } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const requirement = this.editable(bound);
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
        if (expectedRevision !== rev.revision) return { ok: false, code: "stale_revision", revision: rev.revision, state: await this.state(projectId) };
        if (!bound || !["ready", "dispatched", "done"].includes(bound.status)) return conflict("project_requirement_state_conflict");
        const queued = [];
        for (const task of tasks) queued.push(await this.queueTask(project, bound, task));
        await this.updateRequirement(bound.id, "dispatched");
        return changed({ tasks: queued });
      }
      case "task.stop": {
        const { taskId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const task = await this.task(projectId, taskId);
        if (task.requirementId !== bound?.id) return missing("project_task_not_found");
        await this.stopTask(task, events, stops);
        return changed({ task: await this.task(projectId, taskId) });
      }
      case "stop.request": {
        const { requirementId } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        await this.requirement(projectId, requirementId);
        await this.stopRequirement(projectId, requirementId, events, stops);
        return changed({ requirement: await this.requirement(projectId, requirementId) });
      }
      case "merge.request": {
        const { taskIds } = PROJECT_ROUTER_PAYLOADS[operation].parse(data);
        const originalText = this.ownerText(context, project);
        await this.mergeSources(projectId, taskIds);
        const id = newId("sa2_approval");
        await this.db.run("INSERT INTO sa2_merge_approvals(id,project_id,task_ids_json,owner_message_id,original_text,created_at) VALUES(?,?,?,?,?,?)",
          [id, projectId, JSON.stringify(taskIds), contextMessageId, originalText, time]);
        return changed({ approval: await this.approval(projectId, id) });
      }
    }
  }

  private editable(requirement?: Requirement) {
    if (!requirement || !["planning", "clarifying", "ready"].includes(requirement.status)) return conflict("project_requirement_state_conflict");
    return requirement;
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

  private async queueTask(project: SourceProject, requirement: Requirement, task: Pick<ProjectTask, "kind" | "title" | "goal" | "acceptance">, approvalId?: string) {
    const id = newId("sa2_task"), now = this.now();
    const botId = task.kind === "create_bot" ? project.roles.creator : project.roles.executor;
    await this.db.run(`INSERT INTO sa2_tasks(id,project_id,requirement_id,kind,title,goal,acceptance,status,bot_id,approval_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?)`, [id, project.id, requirement.id, task.kind, task.title, task.goal, task.acceptance, botId, approvalId ?? null, now, now]);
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

  /** Host owner endpoint only. No router operation calls this method. */
  async acceptMerge(ownerId: string, projectId: string, approvalId: string): Promise<ProjectTask> {
    return this.db.transaction(async () => {
      await this.store.requireOwner(ownerId);
      const project = await this.project(ownerId, { id: projectId });
      const approval = await this.approval(projectId, approvalId);
      if (approval.cancelledAt !== undefined) return conflict("project_merge_approval_cancelled");
      const existing = await this.db.get<ProjectTask>(`SELECT ${taskColumns} FROM sa2_tasks WHERE project_id=? AND approval_id=?`, [projectId, approvalId]);
      if (existing) return taskRecord(existing);
      const tasks = await this.mergeSources(projectId, approval.taskIds);
      const requirement = await this.requirement(projectId, tasks[0]!.requirementId);
      const queued = await this.queueTask(project, requirement, { kind: "merge", title: "Merge approved tasks",
        goal: `Integrate the approved tasks: ${approval.taskIds.join(", ")}`, acceptance: "Retest the integrated result before updating the base branch." }, approvalId);
      await this.db.run("UPDATE sa2_merge_approvals SET accepted_at=? WHERE id=?", [this.now(), approvalId]);
      await this.bump(projectId);
      return queued;
    });
  }

  private async stopTask(task: ProjectTask, events: HubEvent[], stops: StopIntent[]) {
    if (task.status === "working" || task.status === "queued" && task.kind === "merge" && task.attempts > 0) {
      await this.db.run("UPDATE sa2_tasks SET stop_requested=1,updated_at=? WHERE id=?", [this.now(), task.id]);
      if (task.inputMessageId && task.botId && task.conversationId) {
        const cancelled = await this.db.run(`UPDATE deliveries SET status='cancelled'
          WHERE message_id=? AND bot_id=? AND status='pending' AND dispatched=0`, [task.inputMessageId, task.botId]);
        if (cancelled.changes) {
          events.push(await this.store.queueEventInTransaction(task.conversationId, task.botId));
          return;
        }
      }
      stops.push(task);
    } else if (["queued", "waiting_owner", "needs_decision"].includes(task.status)) {
      await this.db.run("UPDATE sa2_tasks SET status='cancelled',updated_at=? WHERE id=?", [this.now(), task.id]);
      await this.finishRequirement(task.requirementId);
    }
  }

  private async stopRequirement(projectId: string, requirementId: string, events: HubEvent[], stops: StopIntent[]) {
    await this.updateRequirement(requirementId, "cancelled");
    await this.withdraw(requirementId);
    await this.dropReviewNotices(requirementId);
    const tasks = await this.db.all<ProjectTask>(`SELECT ${taskColumns} FROM sa2_tasks WHERE project_id=? AND requirement_id=?`, [projectId, requirementId]);
    for (const task of tasks) await this.stopTask(taskRecord(task), events, stops);
    const approvals = await this.db.all<{ id: string; accepted_at: number | null }>(`SELECT a.id,a.accepted_at FROM sa2_merge_approvals a
      WHERE a.project_id=? AND a.cancelled_at IS NULL AND EXISTS (SELECT 1 FROM json_each(a.task_ids_json) ids
        JOIN sa2_tasks source ON source.id=ids.value WHERE source.requirement_id=?)`, [projectId, requirementId]);
    for (const approval of approvals) {
      if (approval.accepted_at === null) await this.db.run("UPDATE sa2_merge_approvals SET cancelled_at=? WHERE id=?", [this.now(), approval.id]);
      else {
        const merge = await this.db.get<ProjectTask>(`SELECT ${taskColumns} FROM sa2_tasks WHERE approval_id=? AND requirement_id!=?`, [approval.id, requirementId]);
        if (merge) await this.stopTask(taskRecord(merge), events, stops);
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

  private async turnTransaction<T>(operation: (events: HubEvent[]) => Promise<T>) {
    const events: HubEvent[] = [];
    const result = await this.db.transaction(() => operation(events));
    this.store.emitCommitted(events);
    return result;
  }

  private async ownerNotice(project: SourceProject, key: string, text: string, events: HubEvent[]) {
    const conversation = await this.store.conversationInTransaction(project.conversationId);
    if (conversation.archived) throw new HubError("conversation_archived", 409);
    await this.store.requireHistoryUnfencedInTransaction(project.conversationId);
    const sent = await this.store.publishBotMessageInTransaction(project.botId, {
      id: `msg_sa2_${hash(key).slice(0, 40)}`, conversationId: project.conversationId,
      status: "complete", version: 1, blocks: [{ type: "text", text }],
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
            if (requirement.status !== "cancelled") await this.sendToBot(project, source, requirement.planningConversationId!, project.roles.planning,
              `sa2_notice_${hash(notice.id).slice(0, 40)}`, notice.body, events);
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
        const { question_slot: slot } = (await this.db.get<{ question_slot: string | null }>("SELECT question_slot FROM sa2_projects WHERE project_id=?", [project.id]))!;
        const head = slot ? await this.requirement(project.id, slot) : await this.db.get<Requirement>(`SELECT ${requirementColumns} FROM sa2_requirements
          WHERE project_id=? AND status IN ('planning','clarifying') ORDER BY seq LIMIT 1`, [project.id]);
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
            `Decisions changed since ${label} was prepared. Read project memory and call question.review to keep or withdraw ${question.id}.`, head.id);
          if (notice.changes) await this.bump(project.id);
          return;
        }
        const body = [label, question.text, ...question.options.map((option, index) => `${index + 1}. ${option}`), question.recommendation].filter(Boolean).join("\n");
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
      const project = await this.db.serial(() => this.project(row.owner_id, { id: row.project_id })).catch(error => {
        if (!(error instanceof HubError && ["source_project_not_found", "conversation_forbidden"].includes(error.code))) throw error;
      });
      if (!project) return;
      const turns = await this.db.serial(() => this.db.all<{ id: string }>("SELECT id FROM sa2_tasks WHERE project_id=? AND status='working' AND input_message_id IS NOT NULL", [project.id]));
      const stopping = [];
      for (const { id } of turns) {
        const turn = await this.db.transaction(() => this.settle(project, id));
        if (turn) stopping.push(this.stopTurn(turn));
      }
      await this.advanceQuestions(project);
      await this.flushPendingNotices(project, source);
      const tasks = await this.claim(project);
      await Promise.all([this.writeMemory(project), ...stopping, ...tasks.map(task => this.start(project, task, source))]);
      await this.flushPendingNotices(project, source);
    }));
  }

  private async workingTask(id: string) {
    return this.db.get<WorkingTask>(`SELECT ${taskColumns},stop_requested AS stopRequested,approval_id AS approvalId FROM sa2_tasks WHERE id=? AND status='working'`, [id]);
  }

  private async claim(project: SourceProject) {
    return this.db.transaction(async () => {
      const running = await this.db.all<WorkingTask>(`SELECT ${taskColumns},stop_requested AS stopRequested,approval_id AS approvalId
        FROM sa2_tasks WHERE project_id=? AND status='working'`, [project.id]);
      const toStart = running.filter(task => !task.inputMessageId);
      let slots = PROJECT_TASK_CONCURRENCY - running.length;
      const nextMerge = running.some(task => task.kind === "merge") ? undefined : await this.db.get<{ id: string }>(
        "SELECT id FROM sa2_tasks WHERE project_id=? AND status='queued' AND kind='merge' ORDER BY rowid LIMIT 1", [project.id]);
      const queued = slots > 0 ? await this.db.all<{ id: string }>(`SELECT id FROM sa2_tasks WHERE project_id=? AND status='queued'
        AND (kind!='merge' OR id=?) ORDER BY rowid LIMIT ?`, [project.id, nextMerge?.id ?? null, slots]) : [];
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
    const existing = this.active.get(snapshot.id);
    if (existing) {
      if (snapshot.stopRequested) existing.abort();
      return;
    }
    const controller = new AbortController();
    this.active.set(snapshot.id, controller);
    const sameAttempt = (current?: WorkingTask): current is WorkingTask => !!current && current.attempts === snapshot.attempts && !current.inputMessageId;
    try {
      const current = await this.db.serial(() => this.workingTask(snapshot.id));
      if (!sameAttempt(current)) return;
      if (current.stopRequested) controller.abort();
      const requirement = await this.db.serial(() => this.requirement(project.id, current.requirementId));
      const { stopRequested: _stop, approvalId, ...fields } = current;
      const task = taskRecord(fields);
      if (task.kind === "merge") {
        const merge = await this.db.transaction(async () => {
          if (!approvalId) return conflict("project_merge_approval_required");
          const approval = await this.approval(project.id, approvalId);
          if (approval.acceptedAt === undefined || approval.cancelledAt !== undefined) return conflict("project_merge_approval_required");
          const fresh = await this.workingTask(task.id);
          if (!sameAttempt(fresh)) return;
          if (fresh.stopRequested) controller.abort();
          const conversationId = task.conversationId ?? await this.hidden(project, task.botId!, task.title, `sa2_work_${task.id}`);
          if (!task.conversationId) {
            await this.db.run("UPDATE sa2_tasks SET conversation_id=?,updated_at=? WHERE id=?", [conversationId, this.now(), task.id]);
            await this.bump(project.id);
          }
          return { approval, conversationId, tasks: await Promise.all(approval.taskIds.map(id => this.task(project.id, id))) };
        });
        if (!merge) return;
        const result = await this.options.merge({ project, requirement, task: { ...task, conversationId: merge.conversationId },
          tasks: merge.tasks, approval: merge.approval, signal: controller.signal });
        await this.db.transaction(async () => {
          const fresh = await this.workingTask(task.id);
          if (sameAttempt(fresh)) await this.finishTask(fresh, result.ok ? "done" : fresh.stopRequested ? "cancelled" : "retry", result.result, result.ok && result.verified === true);
        });
        return;
      }
      const prepared = !current.stopRequested && task.kind === "write" && !task.worktree
        ? await this.options.prepareWorktree({ project, requirement, task }) : undefined;
      await this.turnTransaction(async events => {
        const fresh = await this.workingTask(task.id);
        if (!sameAttempt(fresh)) return;
        if (fresh.stopRequested) {
          await this.finishTask(fresh, "cancelled");
          return;
        }
        const workspace = prepared?.worktree ?? task.worktree ?? project.folders[0];
        const conversation = task.conversationId ?? await this.hidden(project, task.botId!, task.title, `sa2_work_${task.id}`, workspace);
        const text = `${task.title}\n\nGoal:\n${task.goal}\n\nAcceptance:\n${task.acceptance}${task.result ? `\n\nPrevious attempt:\n${task.result}` : ""}`;
        const inputId = await this.sendToBot(project, source, conversation, task.botId!, `sa2_run_${task.id}_${task.attempts}`, text, events);
        await this.db.run(`UPDATE sa2_tasks SET conversation_id=?,input_message_id=?,branch=?,worktree=?,base_commit=?,updated_at=? WHERE id=?`,
          [conversation, inputId, prepared?.branch ?? task.branch ?? null, prepared?.worktree ?? task.worktree ?? null,
            prepared?.baseCommit ?? task.baseCommit ?? null, this.now(), task.id]);
        await this.bump(project.id);
      });
    } catch {
      await this.db.transaction(async () => {
        const fresh = await this.workingTask(snapshot.id);
        if (sameAttempt(fresh)) await this.finishTask(fresh, fresh.stopRequested && fresh.kind !== "merge" ? "cancelled" : "retry",
          fresh.kind === "merge" ? "The merge adapter could not confirm the outcome." : "The Host could not prepare or start the task.");
      });
    } finally { this.active.delete(snapshot.id); }
  }

  private async activeReplies(task: WorkingTask) {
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
        const text = blocksText(blocks).trim();
        if (text) result = `${result ? `${result}\n\n` : ""}${text}`.slice(-20_000);
      }
      if (rows.length < 32) return { result, failed };
      after = rows.at(-1);
    }
  }

  private async settle(project: SourceProject, id: string) {
    const task = await this.workingTask(id);
    if (!task?.inputMessageId || task.projectId !== project.id) return;
    const delivery = await this.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=? AND bot_id=?", [task.inputMessageId, task.botId!]);
    const stop = task.stopRequested ? task : undefined;
    if (!delivery || delivery.status === "pending" || await this.activeReplies(task)) return stop;
    if (!["accepted", "failed", "cancelled"].includes(delivery.status)) return stop;
    const summary = await this.replySummary(task);
    const outcome = stop ? "cancelled" : delivery.status === "accepted" && !summary.failed ? "done" : "retry";
    await this.finishTask(task, outcome, summary.result);
    return;
  }

  private async stopTurn(task: StopIntent) {
    this.active.get(task.id)?.abort();
    if (!task.botId || !task.conversationId || !task.inputMessageId) return;
    const key = `stop:${task.id}`;
    if (this.active.has(key)) return;
    this.active.set(key, new AbortController());
    try { await this.options.stop(task.botId, task.conversationId, task.inputMessageId); }
    catch { /* Retry from the durable intent; the RPC is not terminal evidence. */ }
    finally { this.active.delete(key); }
  }

  private async finishTask(task: WorkingTask, outcome: "done" | "cancelled" | "retry", detail?: string, verified = false) {
    const status = outcome === "retry" ? task.attempts >= PROJECT_TASK_MAX_ATTEMPTS ? "needs_decision" : "queued" : outcome;
    const label = `${PROJECT_UNVERIFIED_LABEL}\n\n`;
    const result = outcome === "done" && !verified ? `${label}${(detail ?? "").slice(-(20_000 - label.length))}` : detail?.slice(-20_000);
    await this.db.run(`UPDATE sa2_tasks SET status=?,result=?,verified=?,stop_requested=?,updated_at=?${status === "queued" ? ",input_message_id=NULL" : ""} WHERE id=?`,
      [status, result || null, Number(verified), status === "queued" && task.kind === "merge" ? task.stopRequested : 0, this.now(), task.id]);
    if (status !== "queued") {
      const caption = status === "needs_decision" ? `Needs an owner decision after ${task.attempts} attempts` : status === "done" ? "Task completed" : "Task cancelled";
      await this.notice(task.projectId, `result_${task.id}_${task.attempts}`, "owner", `${caption}: ${task.title} (${task.id})${result ? `\n\n${result}` : ""}`);
    }
    await this.finishRequirement(task.requirementId);
    await this.bump(task.projectId);
  }

  private async writeMemory(project: SourceProject) {
    const key = `memory:${project.id}`;
    if (this.active.has(key)) return;
    this.active.set(key, new AbortController());
    const destination = path.join(project.memory, "SOURCE-LEDGER.md");
    const temp = path.join(project.memory, `.${newId("source_ledger")}.tmp`);
    try {
      const snapshot = await this.db.serial(async () => {
        const dirty = await this.db.get<{ decision_revision: number }>("SELECT decision_revision FROM sa2_projects WHERE project_id=? AND memory_revision<decision_revision", [project.id]);
        return dirty && { revision: dirty.decision_revision, memory: await this.memory(project.id) };
      });
      if (!snapshot) return;
      const document = ["# Source project ledger", "## Specifications", ...snapshot.memory.specs.map(spec => `### ${spec.seq}. ${spec.title}\n\n${spec.spec}`),
        "## Decisions", ...snapshot.memory.decisions.map(decision => `- ${decision.requirementId}: ${decision.text}`)].join("\n\n") + "\n";
      await writeFile(temp, document, { flag: "wx", mode: 0o600 });
      await rename(temp, destination);
      await this.db.transaction(() => this.db.run("UPDATE sa2_projects SET memory_revision=? WHERE project_id=?", [snapshot.revision, project.id]));
    } finally {
      try { await unlink(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      finally { this.active.delete(key); }
    }
  }
}
