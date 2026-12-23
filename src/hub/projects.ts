import { horizontalGraph } from "../client-protocol/project-layout.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { createBotSchema, type CreateBotInput } from "../client-protocol/bots.js";
import { projectBotCommandSchema, projectFlowCommandSchema, type ProjectFlowCommand, type ProjectRunPlan } from "../client-protocol/projects.js";
import { PROJECT_FRAMEWORK } from "../client-protocol/project-ledger.js";
import { readValidatedConfigFile } from "../state/instance-config.js";
import { resolveInteractiveDecisionDeviceInTransaction } from "./local-controller.js";
import { effectiveProjectGateMode, PROJECT_HUMAN_DECISION_ERROR, PROJECT_HUMAN_DECISION_MESSAGE, PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES, projectSchema, projectWorkerLabel, type CreateProject, type Project, type ProjectEdit, type ProjectBotCommand, type ProjectWorker } from "../client-protocol/projects.js";
import { replaceBotPersona, withBotInstructions, writeBotInstructions } from "../runtime/bot-instructions.js";
import { findDeepSeekModel } from "../codex/deepseek-models.js";
import { REVIEWER_BOT_PERSONA } from "./guardian-policy.js";
import { PROJECT_FRAMEWORK_PERSONAS } from "./project-framework-personas.js";
import { enforcePlanGates } from "./plan-risk.js";
import { defaultPermission } from "../state/permission-options.js";
import type { BotManager } from "./bot-manager.js";
import { resolveExistingWorkspaceDirectory } from "./saved-workspaces.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const prefix = (owner: string) => `projects:v1:${hash(owner)}:`;
const keyOf = (owner: string, id: string) => prefix(owner) + id;
type WorkerCreation = Extract<ProjectBotCommand, { action: "create" }>;
const workerRequest = (project: Project, input: WorkerCreation) => `worker_${hash([project.id, input.requestId])}`;
const parse = (value: string) => ({ autoExecute: false, ...projectSchema.parse(JSON.parse(value)) });
const FRAMEWORK_ENGINE = "deepseek" as const;
const FRAMEWORK_MODEL = "deepseek-v4.1-flash";
const FRAMEWORK_ROLE_BOTS = [
  { role: "planning", requestId: "planning", name: "规划" },
  { role: "requirement", requestId: "requirement", name: "需求" },
  { role: "executor", requestId: "executor", name: "通用执行" },
  { role: "creator", requestId: "creator", name: "创建" },
] as const;

export async function workflowProjects(store: HubStore, owner: string) {
  const rows = await store.db.all<{ value: string }>("SELECT value FROM meta WHERE key GLOB ?", [prefix(owner) + "*"]);
  return rows.map(row => parse(row.value));
}

export function projectHasWorker(project: Project, id: string) {
  return id !== project.botId && (id === project.executorId || !!project.workers?.some(worker => worker.id === id));
}

export function projectHasExecutionWorker(project: Project, id: string) {
  return id !== project.approvalBotId && projectHasWorker(project, id);
}

export function loanSourceWorker(source: Project, botId: string) {
  if (source.archived || !projectHasExecutionWorker(source, botId)) return;
  return source.workers?.find(worker => worker.id === botId && !worker.shared && worker.borrowable);
}

export async function requireProjectLoan(store: HubStore, owner: string, botId: string, loan: NonNullable<ProjectWorker["loan"]>) {
  const row = await store.db.get<{ value: string }>(`SELECT p.value FROM meta p JOIN managed_bots m ON m.owner_id=? AND m.bot_id=?
    JOIN bots b ON b.id=m.bot_id WHERE p.key=? AND b.deleted_at IS NULL AND COALESCE(b.role,'') NOT IN ('worker','dispatcher')`,
    [owner, botId, keyOf(owner, loan.projectId)]);
  const source = row && parse(row.value);
  const worker = source && source.id === loan.projectId && loanSourceWorker(source, botId);
  if (!worker) throw new HubError("project_bot_not_borrowable", 403);
  return worker;
}

export function projectDraftCatalog(items: Project[], botId: string, conversationId: string) {
  const project = items.find(item => item.botId === botId || item.conversationId === conversationId);
  if (!project) return;
  const bots = (project.workers ?? []).filter(worker => worker.id !== project.approvalBotId &&
    (!worker.loan || items.some(source => source.id === worker.loan!.projectId && loanSourceWorker(source, worker.id))))
    .map(worker => ({ botId: worker.id, name: projectWorkerLabel(worker) }));
  if (project.executorId && !bots.some(worker => worker.botId === project.executorId)) {
    bots.push({ botId: project.executorId, name: `${project.name} · Bot` });
  }
  return { scope: "project" as const, bots: project.archived || project.botId !== botId || project.conversationId !== conversationId
    ? [] : bots.filter(worker => !items.some(item => item.botId === worker.botId)) };
}

async function ensureDirectory(parent: string, name: string) {
  const dir = path.join(parent, name);
  await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new HubError("project_directory_invalid", 409);
  return dir;
}

export async function updateWorkflowFamilyFlagsInTransaction<TRun extends {
  id: string;
  ownerId: string;
  rootId?: string;
  supersededBy?: string;
  revision: number;
  archived?: boolean;
  pinned?: boolean;
}>(
  store: HubStore,
  userId: string,
  basePrefix: string,
  runId: string,
  change: { archived?: boolean; pinned?: boolean },
  canArchive?: (run: TRun) => boolean,
): Promise<TRun> {
  const targetRow = await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [basePrefix + runId]);
  const targetState = targetRow ? (JSON.parse(targetRow.value) as { run?: TRun }) : undefined;
  const targetRun = targetState?.run;
  if (!targetRun || targetRun.ownerId !== userId || targetRun.id !== runId) {
    throw new HubError("agent_workflow_run_not_found", 404);
  }
  const familyId = targetRun.rootId ?? targetRun.id;
  const rows = await store.db.all<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key GLOB ? ORDER BY rowid DESC", [basePrefix + "*"]);
  const familyEntries: { key: string; state: Record<string, unknown> & { run: TRun } }[] = [];
  for (const row of rows) {
    const parsed = JSON.parse(row.value) as Record<string, unknown> & { run?: TRun };
    if (!parsed.run || parsed.run.ownerId !== userId) continue;
    if ((parsed.run.rootId ?? parsed.run.id) === familyId) {
      familyEntries.push({ key: row.key, state: parsed as Record<string, unknown> & { run: TRun } });
    }
  }
  if (change.archived === true && canArchive) {
    for (const entry of familyEntries) {
      if (!canArchive(entry.state.run)) throw new HubError("project_workflow_active", 409);
    }
  }
  for (const entry of familyEntries) {
    const run = entry.state.run;
    if (change.archived !== undefined) {
      if (change.archived) run.archived = true;
      else delete run.archived;
    }
    if (change.pinned !== undefined) {
      if (change.pinned) run.pinned = true;
      else delete run.pinned;
    }
    run.revision = (run.revision ?? 0) + 1;
    await store.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(entry.state), entry.key]);
  }
  const head = familyEntries.find(entry => !entry.state.run.supersededBy)?.state.run ?? familyEntries[0]?.state.run ?? targetRun;
  return head;
}

export class Projects {
  constructor(private readonly store: HubStore, private readonly stateDir: string) {}

  private async authorize(owner: string, guard: TransactionGuard) {
    await guard();
    await this.store.requireOwner(owner);
  }

  async getInTransaction(owner: string, id: string, guard: TransactionGuard) {
    await this.authorize(owner, guard);
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [keyOf(owner, id)]);
    if (!row) throw new HubError("project_not_found", 404);
    const project = parse(row.value);
    await this.store.requireMember(owner, project.conversationId);
    return project;
  }

  get(owner: string, id: string, guard: TransactionGuard) {
    return this.store.db.serial(() => this.getInTransaction(owner, id, guard));
  }

  list(owner: string, guard: TransactionGuard) {
    return this.store.db.serial(async () => {
      await this.authorize(owner, guard);
      const items = await workflowProjects(this.store, owner);
      items.sort((left, right) => Number(left.archived) - Number(right.archived) || Number(right.pinned) - Number(left.pinned) || right.createdAt - left.createdAt);
      return { items };
    });
  }

  async create(owner: string, input: CreateProject, manager: Pick<BotManager, "create" | "engineAvailable"> & Partial<Pick<BotManager, "engineCatalog">>, guard: TransactionGuard) {
    const id = `prj_${hash([owner, input.requestId]).slice(0, 32)}`;
    const key = keyOf(owner, id), receipt = `project-request:${id}`, fingerprint = hash(input);
    const previous = await this.store.db.transaction(async () => {
      await this.authorize(owner, guard);
      const saved = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [receipt]);
      if (saved && saved.value !== fingerprint) throw new HubError("idempotency_conflict", 409);
      if (!saved) await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [receipt, fingerprint]);
      const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
      return row && parse(row.value);
    });
    if (previous) return previous;
    const folders = await Promise.all(input.folders.map(async raw => realpath(await resolveExistingWorkspaceDirectory(raw))));
    const hostRoot = await realpath(this.stateDir);
    for (const folder of folders) {
      const relative = path.relative(hostRoot, folder);
      if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) throw new HubError("project_host_directory", 400);
    }
    if (new Set(folders.map(folder => process.platform === "win32" ? folder.toLowerCase() : folder)).size !== folders.length) throw new HubError("project_duplicate_folder", 400);
    if (!manager.engineAvailable(FRAMEWORK_ENGINE)) throw new HubError("bot_engine_unavailable", 409);
    let frameworkModel = FRAMEWORK_MODEL;
    if (manager.engineCatalog) {
      let catalog = await manager.engineCatalog(FRAMEWORK_ENGINE, undefined, { refresh: true }, true);
      if (catalog.stale) catalog = await manager.engineCatalog(FRAMEWORK_ENGINE, undefined, { after: catalog.readAt }, true);
      if (!catalog.available) throw new HubError("bot_engine_unavailable", 409);
      if (catalog.catalogStatus === "unavailable") throw new HubError("model_catalog_unavailable", 409);
      const selected = findDeepSeekModel(catalog.models, FRAMEWORK_MODEL)
        ?? catalog.models.find(model => model.modelId === FRAMEWORK_MODEL && model.provider === "natdog");
      if (!selected?.provider || !selected.modelId || !selected.id) throw new HubError("model_unavailable", 409);
      // Store the catalog's canonical id: on dsh the natdog route is "natdog/deepseek-v4.1-flash".
      frameworkModel = selected.id;
    }
    const root = await ensureDirectory(await ensureDirectory(hostRoot, "projects"), id);
    const memory = await ensureDirectory(root, "memory");
    await ensureDirectory(root, "bots");
    for (const name of ["PROJECT", "DECISIONS"]) {
      await writeFile(path.join(memory, `${name}.md`), name === "PROJECT" ? `# ${input.name}\n` : "# Decisions\n", { flag: "wx", mode: 0o600 })
        .catch(error => { if (error.code !== "EEXIST") throw error; });
    }
    const preExistingLegacy = async (requestId: string, expectedName: string, permission?: string) => {
      const botId = `client_${createHash("sha256").update(`${owner}:${requestId}`).digest("hex").slice(0, 24)}`;
      const row = await this.store.db.serial(() =>
        this.store.db.get<{ specification_json: string }>(
          "SELECT m.specification_json FROM managed_bots m JOIN bots b ON b.id=m.bot_id WHERE m.bot_id=? AND m.owner_id=? AND m.request_id=? AND b.deleted_at IS NULL",
          [botId, owner, requestId],
        ),
      );
      if (!row) return;
      let parsed: ReturnType<typeof createBotSchema.safeParse>;
      try { parsed = createBotSchema.safeParse(JSON.parse(row.specification_json)); } catch { return; }
      if (!parsed.success || parsed.data.name !== expectedName) return;
      const spec = parsed.data;
      if (spec.engine !== input.engine || spec.model !== "" || spec.effort !== "" || (spec.workspace ?? "") !== "") return;
      if (permission !== undefined && spec.permission !== undefined && spec.permission !== permission) return;
      return spec;
    };
    // V1-15: reconcile an interrupted pre-upgrade SA/reviewer creation without
    // elevating or recreating the existing Bot; new Bots always start on dsh deepseek.
    const saName = `${input.name} · SuperAgent`;
    const legacySa = await preExistingLegacy(`super_${id}`, saName);
    const bot = await manager.create(owner, legacySa ?? { requestId: `super_${id}`, name: saName, engine: FRAMEWORK_ENGINE,
      model: frameworkModel, effort: "", permission: defaultPermission(FRAMEWORK_ENGINE), workspace: "" }, guard);
    const legacyReviewer = await preExistingLegacy(`reviewer_${id}`, "审批员", "normal");
    const reviewer = await manager.create(owner, legacyReviewer ?? { requestId: `reviewer_${id}`, name: "审批员",
      engine: FRAMEWORK_ENGINE, model: frameworkModel, effort: "", permission: "normal", workspace: "" }, guard);
    const hasReviewer = reviewer.id !== bot.id;
    const roleBots = {} as Record<(typeof FRAMEWORK_ROLE_BOTS)[number]["role"], { id: string }>;
    for (const { role, requestId, name } of FRAMEWORK_ROLE_BOTS) {
      roleBots[role] = await manager.create(owner, { requestId: `${requestId}_${id}`, name, engine: FRAMEWORK_ENGINE,
        model: frameworkModel, effort: "", permission: "normal", workspace: "" }, guard);
    }
    const personas = new Map<string, string>();
    personas.set(bot.id, PROJECT_FRAMEWORK_PERSONAS.sa);
    if (hasReviewer) personas.set(reviewer.id, REVIEWER_BOT_PERSONA);
    for (const { role } of FRAMEWORK_ROLE_BOTS) personas.set(roleBots[role].id, PROJECT_FRAMEWORK_PERSONAS[role]);
    for (const [botId, persona] of personas) {
      await withBotInstructions(path.join(hostRoot, "bots", botId), async (file, document) => {
        if (!document.trim()) await writeBotInstructions(file, replaceBotPersona(document, persona));
      });
    }
    return this.store.db.transaction(async () => {
      await this.authorize(owner, guard);
      const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
      if (row) return parse(row.value);
      const conversation = await this.store.createConversationInTransaction(owner, [bot.id], input.name, `chat_${id}`,
        { type: "direct", bindDefaultEngine: true, workspacePath: folders[0] });
      if (conversation.botIds.length !== 1 || conversation.botIds[0] !== bot.id || conversation.workspacePath !== folders[0]) throw new HubError("idempotency_conflict", 409);
      const project = projectSchema.parse({ id, name: input.name, engine: input.engine, folders, memory, botId: bot.id,
        conversationId: conversation.id, createdAt: Date.now(), pinned: false, archived: false, autoExecute: true, policyGeneration: 1,
        framework: PROJECT_FRAMEWORK,
        roles: { planning: roleBots.planning.id, requirement: roleBots.requirement.id, executor: roleBots.executor.id, creator: roleBots.creator.id },
        ...(hasReviewer ? { workers: [{ id: reviewer.id, name: "审批员", approval: false }], approvalBotId: reviewer.id, approvalMode: "auto", gateApprovalMode: "auto" } : {}) });
      await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify(project)]);
      return project;
    });
  }

  private async workerInput(owner: string, project: Project, requestId: string, name: string, settings?: WorkerCreation["settings"]): Promise<CreateBotInput> {
    const engine = settings?.engine ?? project.engine;
    let model = settings?.model ?? "", effort = settings?.effort ?? "";
    if (!model) {
      const { execution } = await this.store.conversationForMember(owner, project.conversationId);
      const config = await readValidatedConfigFile(path.join(this.stateDir, "bots", project.botId, "config.json"), { forExecution: true });
      const sameEngine = config.engine === engine;
      const override = execution?.engine === engine ? execution.model?.trim() : undefined;
      model = override || (sameEngine && config.model?.trim()) || "";
      if (!effort && sameEngine && (!override || override === config.model)) effort = config.effort ?? "";
    }
    return { requestId, name, ...settings, engine, model, effort, permission: settings?.permission ?? "normal",
      workspace: await resolveExistingWorkspaceDirectory(project.folders[0]!) };
  }

  async executor(owner: string, project: Project, manager: Pick<BotManager, "create">, guard: TransactionGuard) {
    if (project.archived) throw new HubError("project_archived", 409);
    if (project.executorId) return project.executorId;
    const input = await this.workerInput(owner, project, `worker_${project.id}`, `${project.name} · Bot`);
    const bot = await manager.create(owner, input, guard, { projectWorker: true });
    return this.store.db.transaction(async () => {
      const current = await this.getInTransaction(owner, project.id, guard);
      if (current.archived) throw new HubError("project_archived", 409);
      await this.write(owner, { ...current, executorId: bot.id });
      return bot.id;
    });
  }

  private async reusableInTransaction(owner: string, project: Project, includeLoans = false, requestedId?: string) {
    const reserved = new Set<string>();
    const loans = new Map<string, NonNullable<ProjectWorker["loan"]>>();
    for (const item of await workflowProjects(this.store, owner)) {
      reserved.add(item.botId);
      if (item.executorId) reserved.add(item.executorId);
      for (const roleBotId of Object.values(item.roles ?? {})) reserved.add(roleBotId);
      for (const worker of item.workers ?? []) {
        if (worker.shared && item.id !== project.id) continue;
        reserved.add(worker.id);
        if (!includeLoans || item.id === project.id) continue;
        if (loanSourceWorker(item, worker.id)) loans.set(worker.id, { projectId: item.id, projectName: item.name });
        else if (worker.id === requestedId) throw new HubError("project_bot_not_borrowable", 403);
      }
    }
    const bots = await this.store.db.all<{ id: string; name: string }>("SELECT b.id,b.name FROM bots b JOIN managed_bots m ON m.bot_id=b.id WHERE m.owner_id=? AND b.deleted_at IS NULL AND COALESCE(b.role,'') NOT IN ('dispatcher','worker') ORDER BY b.name,b.id", [owner]);
    return bots.flatMap<Pick<ProjectWorker, "id" | "name" | "loan">>(bot => {
      const loan = loans.get(bot.id);
      if (loan && !projectHasWorker(project, bot.id)) return [{ ...bot, loan }];
      return reserved.has(bot.id) ? [] : [bot];
    });
  }

  reusable(owner: string, id: string, guard: TransactionGuard) {
    return this.store.db.serial(async () => this.reusableInTransaction(owner, await this.getInTransaction(owner, id, guard), true));
  }

  private async attachWorker(project: Project, workers: ProjectWorker[], input: WorkerCreation, botId: string) {
    const requestId = workerRequest(project, input);
    const receipt = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [requestId]);
    if (receipt?.value === hash(input)) return;
    if (receipt || workers.some(item => item.name === input.name)) throw new HubError("project_bot_conflict", 409);
    await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [requestId, hash(input)]);
    workers.push({ id: botId, name: input.name, approval: input.approval, ...(input.borrowable ? { borrowable: true } : {}) });
  }

  async run<T>(owner: string, project: Project, plan: ProjectRunPlan, manager: BotManager, guard: TransactionGuard,
    start: (command: ProjectFlowCommand, register: () => Promise<void>) => Promise<T>,
    similar?: { run: { id: string; revision: number } }) {
    if (project.archived) throw new HubError("project_archived", 409);
    const receiptKey = `project-run:${project.id}:${plan.requestId}`;
    const fingerprint = hash(plan);
    const replay = async () => {
      const saved = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [receiptKey]);
      if (saved && saved.value !== fingerprint) throw new HubError("idempotency_conflict", 409);
      return !!saved;
    };
    const retry = await this.store.db.serial(replay);
    const reusable = plan.reuseIfSimilar ? similar : undefined;
    const members = new Map(project.workers?.map(worker => [worker.name, worker.id]));
    if (project.executorId && !project.workers?.some(worker => worker.id === project.executorId)) {
      members.set(`${project.name} · Bot`, project.executorId);
    }
    const missing = new Map<string, WorkerCreation>();
    for (const { worker } of plan.nodes) {
      if (typeof worker === "string") continue;
      const { name, permission } = worker.new;
      if (members.has(name)) {
        if (!retry) throw new HubError("project_bot_conflict", 409);
        continue;
      }
      const previous = missing.get(name);
      if (previous && previous.settings?.permission !== permission) throw new HubError("project_bot_conflict", 409);
      const input = projectBotCommandSchema.parse({ action: "create", requestId: `run_${hash([plan.requestId, name])}`,
        name, approval: false, settings: { engine: project.engine, permission } });
      if (input.action === "create") missing.set(name, input);
    }
    const names = plan.nodes.map(({ worker }) => typeof worker === "string" ? worker : worker.new.name);
    if (names.some(name => !members.has(name) && !missing.has(name))) throw new HubError("project_bot_not_found", 409);
    // Host safety net: risky instructions are gated even if the plan forgot gate:true.
    const gatedNodes = plan.nodes.map(node => ({ ...node }));
    enforcePlanGates(gatedNodes);
    const command = projectFlowCommandSchema.parse({ action: "start", requestId: plan.requestId, name: plan.name, text: plan.goal,
      steps: plan.nodes.map(({ instruction }) => ({ instruction })), graph: { edges: plan.edges,
        nodes: gatedNodes.map(({ id, title, gate, humanGate }) => ({ id, title, gate, humanGate, x: 0, y: 0 })) } });
    if (command.action !== "start" || !command.graph) throw new HubError("project_plan_invalid", 400);
    const graph = command.graph = horizontalGraph(command.graph);
    if (reusable) command.from = { runId: reusable.run.id, revision: reusable.run.revision, mode: "restart", reuse: [] };
    const creates = [...missing.values()];
    const inputs = await Promise.all(creates.map(input => this.workerInput(owner, project, workerRequest(project, input), input.name, input.settings)));
    return manager.withProjectWorkers(owner, inputs, guard, async (ids, register) => {
      creates.forEach((input, index) => members.set(input.name, ids[index]!));
      graph.nodes.forEach((node, index) => { node.botId = members.get(names[index]!)!; });
      return start(command, async () => {
        if (await replay()) return;
        await register();
        const workers = [...project.workers ?? []];
        for (const [index, input] of creates.entries()) await this.attachWorker(project, workers, input, ids[index]!);
        if (creates.length) await this.write(owner, Object.assign(project, { workers }));
        await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [receiptKey, fingerprint]);
      });
    });
  }

  async worker(
    owner: string,
    project: Project,
    input: ProjectBotCommand,
    manager: Pick<BotManager, "create">,
    guard: TransactionGuard,
    actor?: { deviceId?: string; botProvenance?: boolean },
  ) {
    if (project.archived) throw new HubError("project_archived", 409);
    const existing = project.workers ?? [];
    const requestId = input.action === "create" ? workerRequest(project, input) : undefined;
    if (input.action === "create" && existing.some(item => item.name === input.name)) {
      const receipt = await this.store.db.serial(() => this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [requestId!]));
      if (receipt?.value !== hash(input)) throw new HubError("project_bot_conflict", 409);
      return project;
    }
    const bot = input.action === "create" ? await manager.create(owner,
      await this.workerInput(owner, project, requestId!, input.name, input.settings), guard, { projectWorker: true }) : undefined;
    if (bot && input.action === "create" && input.persona) {
      const persona = input.persona;
      await withBotInstructions(path.join(this.stateDir, "bots", bot.id), async (file, document) => {
        if (!document.trim()) await writeBotInstructions(file, replaceBotPersona(document, persona));
      });
    }
    return this.store.db.transaction(async () => {
      const current = await this.getInTransaction(owner, project.id, guard);
      if (current.archived) throw new HubError("project_archived", 409);
      const workers = [...current.workers ?? []];
      const requireOwnerDecision = async () => {
        const device = !actor?.botProvenance && await resolveInteractiveDecisionDeviceInTransaction(this.store.db, actor?.deviceId, owner);
        if (!device || device.role !== "owner") throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
      };
      if (input.action === "reviewer") {
        await requireOwnerDecision();
        const id = input.botId;
        if (id) {
          const worker = workers.find(item => item.id === id);
          const shared = worker ?? (await this.reusableInTransaction(owner, current)).find(item => item.id === id);
          if (!shared || id === current.botId || id === current.executorId || !await this.store.db.get(
            "SELECT 1 FROM bots b JOIN managed_bots m ON m.bot_id=b.id WHERE b.id=? AND m.owner_id=? AND b.deleted_at IS NULL AND COALESCE(b.role,'') NOT IN ('worker','dispatcher')", [id, owner])) {
            throw new HubError("project_bot_not_found", 409);
          }
          if (!worker) {
            if (workers.some(item => item.name === shared.name)) throw new HubError("project_bot_conflict", 409);
            workers.push({ ...shared, approval: false, shared: true });
          }
        }
        const nextGateMode = id
          ? (input.gateMode ?? current.gateApprovalMode)
          : undefined;
        const nextApprovalPolicy =
          (input.approvalPolicy !== undefined ? input.approvalPolicy.trim() : current.approvalPolicy) || undefined;
        const policyChanged =
          (id ?? undefined) !== current.approvalBotId
          || (id ? input.mode : undefined) !== current.approvalMode
          || nextGateMode !== current.gateApprovalMode
          || nextApprovalPolicy !== current.approvalPolicy;
        return this.write(owner, {
          ...current,
          workers,
          approvalBotId: id ?? undefined,
          approvalMode: id ? input.mode : undefined,
          gateApprovalMode: nextGateMode,
          approvalPolicy: nextApprovalPolicy,
          ...(policyChanged ? { policyGeneration: (current.policyGeneration ?? 0) + 1 } : {}),
        });
      }
      if (input.action === "observe") {
        await requireOwnerDecision();
        const selected = input.botId === null
          ? undefined
          : input.botId ?? current.observe?.botId;
        if (selected) {
          const alive = projectHasWorker(current, selected) && await this.store.db.get(
            "SELECT 1 FROM bots b JOIN managed_bots m ON m.bot_id=b.id WHERE b.id=? AND m.owner_id=? AND b.deleted_at IS NULL AND COALESCE(b.role,'') NOT IN ('worker','dispatcher')",
            [selected, owner]);
          if (!alive) throw new HubError("project_bot_not_found", 409);
        }
        const previous = current.observe;
        return this.write(owner, {
          ...current,
          observe: {
            enabled: input.enabled,
            ...(selected ? { botId: selected } : {}),
            intervalMinutes: input.intervalMinutes ?? previous?.intervalMinutes ?? PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES,
            ...(previous?.lastRunAt !== undefined ? { lastRunAt: previous.lastRunAt } : {}),
          },
        });
      }
      if (input.action === "create") {
        await this.attachWorker(current, workers, input, bot!.id);
      } else if (input.action === "share") {
        const device = !actor?.botProvenance && await resolveInteractiveDecisionDeviceInTransaction(this.store.db, actor?.deviceId, owner);
        if (!device || device.role !== "owner") throw new HubError("project_share_owner_required", 403);
        let worker = workers.find(item => item.id === input.botId);
        if (!projectHasExecutionWorker(current, input.botId) || worker?.shared) throw new HubError("project_share_source_required", 403);
        if (!worker) {
          worker = { id: input.botId, name: `${current.name} · Bot`, approval: false };
          workers.push(worker);
        }
        worker.borrowable = input.borrowable;
      } else if (input.action === "reuse") {
        const existing = workers.find(item => item.id === input.botId && item.shared);
        if (existing?.loan) await requireProjectLoan(this.store, owner, input.botId, existing.loan);
        if (existing) return current;
        const shared = (await this.reusableInTransaction(owner, current, true, input.botId)).find(item => item.id === input.botId);
        if (!shared) throw new HubError("project_bot_not_found", 404);
        if (workers.some(item => item.name === shared.name)) throw new HubError("project_bot_conflict", 409);
        const source = shared.loan && await requireProjectLoan(this.store, owner, shared.id, shared.loan);
        workers.push({ ...shared, approval: input.approval || !!source?.approval, shared: true });
      } else {
        if (input.botId === current.approvalBotId) throw new HubError("project_reviewer_cannot_execute", 409);
        const index = workers.findIndex(item => item.id === input.botId);
        if (index < 0 && current.executorId !== input.botId) throw new HubError("project_bot_not_found", 404);
        const previousApproval = index >= 0 ? workers[index]!.approval : false;
        if (previousApproval && !input.approval) await requireOwnerDecision();
        if (index < 0) workers.push({ id: input.botId, name: `${current.name} · Bot`, approval: input.approval });
        else workers[index] = { ...workers[index]!, approval: input.approval };
        if (previousApproval !== input.approval) {
          return this.write(owner, { ...current, workers, policyGeneration: (current.policyGeneration ?? 0) + 1 });
        }
      }
      return this.write(owner, { ...current, workers });
    });
  }

  private async write(owner: string, project: Project) {
    await this.store.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(project), keyOf(owner, project.id)]);
    return project;
  }

  edit(owner: string, id: string, changes: ProjectEdit, guard: TransactionGuard) {
    return this.store.db.transaction(async () => {
      const project = await this.getInTransaction(owner, id, guard);
      if ("archived" in changes && changes.archived && await this.store.db.get(
        "SELECT 1 FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.supersededBy') IS NULL AND json_extract(value,'$.run.state') IN ('ready','queued','paused')", [`agent-workflow:conversation:${project.conversationId}:*`],
      )) throw new HubError("project_active", 409);
      return this.write(owner, { ...project, ...changes });
    });
  }
}
