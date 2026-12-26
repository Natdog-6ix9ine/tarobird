import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CreateBotInput } from "../client-protocol/bots.js";
import { PROJECT_FRAMEWORK } from "../client-protocol/project-ledger.js";
import type { ProjectRoleSettings } from "../client-protocol/project-role-settings.js";
import { projectTweaksSchema, type ProjectRoleDefaults, type ProjectTweaks } from "../client-protocol/project-roles.js";
import {
  PROJECT_BOT_ROLES, PROJECT_HUMAN_DECISION_ERROR, projectSchema, projectWorkerLabel,
  type CreateProject, type Project, type ProjectBotCommand, type ProjectBotRole, type ProjectEdit, type ProjectWorker,
} from "../client-protocol/projects.js";
import { replaceBotPersona, withBotInstructions, writeBotInstructions } from "../runtime/bot-instructions.js";
import { defaultPermission } from "../state/permission-options.js";
import { readValidatedConfigFile, type InstanceEngine } from "../state/instance-config.js";
import type { BotManager } from "./bot-manager.js";
import { REVIEWER_BOT_PERSONA } from "./guardian-policy.js";
import { resolveInteractiveDecisionDeviceInTransaction } from "./local-controller.js";
import { projectFrameworkPersonas } from "./project-framework-personas.js";
import { createRoleSettingsCheck } from "./project-role-check.js";
import { resolveExistingWorkspaceDirectory } from "./saved-workspaces.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const prefix = (owner: string) => `projects:v1:${hash(owner)}:`;
const keyOf = (owner: string, id: string) => prefix(owner) + id;
type WorkerCreation = Extract<ProjectBotCommand, { action: "create" }>;
const workerRequest = (project: Project, input: WorkerCreation) => `worker_${hash([project.id, input.requestId])}`;
const parse = (value: string) => ({ autoExecute: false, ...projectSchema.parse(JSON.parse(value)) });
type EngineCatalog = Awaited<ReturnType<BotManager["engineCatalog"]>>;
type ProjectBotManager = Pick<BotManager, "create" | "engineAvailable"> & Partial<Pick<BotManager, "engineCatalog" | "runCreationBatch">>;
const ROLE_DEFS = [
  { role: "sa", requestId: "super_", name: (projectName: string) => `${projectName} · SuperAgent` },
  { role: "reviewer", requestId: "reviewer_", name: () => "审批员" },
  { role: "planning", requestId: "planning_", name: () => "规划" },
  { role: "requirement", requestId: "requirement_", name: () => "需求" },
  { role: "executor", requestId: "executor_", name: () => "通用执行" },
  { role: "creator", requestId: "creator_", name: () => "创建" },
] as const;

export const projectPermission = (role: ProjectBotRole, engine: InstanceEngine) =>
  role === "sa" ? defaultPermission(engine) : role === "executor" && engine === "claude" ? "claude-accept-edits" : "normal";

export async function workflowProjects(store: HubStore, owner: string) {
  const rows = await store.db.all<{ value: string }>("SELECT value FROM meta WHERE key GLOB ?", [prefix(owner) + "*"]);
  return rows.map(row => parse(row.value));
}

export function projectHasWorker(project: Project, id: string) {
  return id !== project.botId && (id === project.executorId || !!project.workers?.some(worker => worker.id === id));
}

/** The built-in reviewer or, on old projects, the Bot the owner picked as reviewer. */
export function projectReviewerId(project: Pick<Project, "reviewerId" | "approvalBotId">) {
  return project.reviewerId ?? project.approvalBotId;
}

export function projectHasExecutionWorker(project: Project, id: string) {
  return id !== projectReviewerId(project) && projectHasWorker(project, id);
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
  const worker = source && loanSourceWorker(source, botId);
  if (!source || !worker) throw new HubError("project_bot_not_borrowable", 403);
  return worker;
}

export function projectDraftCatalog(items: Project[], botId: string, conversationId: string) {
  const project = items.find(item => item.botId === botId || item.conversationId === conversationId);
  if (!project) return;
  const bots = (project.workers ?? []).filter(worker => worker.id !== projectReviewerId(project) &&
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

  async create(owner: string, input: CreateProject, defaults: ProjectRoleDefaults | null, manager: ProjectBotManager, guard: TransactionGuard) {
    if (!defaults) throw new HubError("project_roles_not_set", 409);
    const id = `prj_${hash([owner, input.requestId]).slice(0, 32)}`;
    const key = keyOf(owner, id), receipt = `project-request:${id}`;
    const parsedTweaks = projectTweaksSchema.parse(input.tweaks ?? {});
    const tweaks: ProjectTweaks = {
      ...(parsedTweaks.sa ? { sa: parsedTweaks.sa } : {}),
      ...(parsedTweaks.planning ? { planning: parsedTweaks.planning } : {}),
      ...(parsedTweaks.requirement ? { requirement: parsedTweaks.requirement } : {}),
      ...(parsedTweaks.executor ? { executor: parsedTweaks.executor } : {}),
      ...(parsedTweaks.reviewer ? { reviewer: parsedTweaks.reviewer } : {}),
      ...(parsedTweaks.approval ? { approval: parsedTweaks.approval } : {}),
    };
    const fingerprint = hash({ requestId: input.requestId, name: input.name, folders: input.folders, tweaks });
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

    const effective = (post: Exclude<ProjectBotRole, "creator">) => tweaks[post] ?? defaults.posts[post];
    const executor = effective("executor");
    const requested: Record<ProjectBotRole, ProjectRoleSettings> = {
      sa: effective("sa"), reviewer: effective("reviewer"), planning: effective("planning"),
      requirement: effective("requirement"), executor, creator: executor,
    };
    const catalogs: Partial<Record<InstanceEngine, EngineCatalog>> = {};
    const checked = await createRoleSettingsCheck(manager.engineCatalog ? {
      engineAvailable: engine => manager.engineAvailable(engine),
      engineCatalog: async (...args) => {
        const catalog = await manager.engineCatalog!(...args);
        catalogs[args[0]] = catalog;
        return catalog;
      },
    } : { engineAvailable: engine => manager.engineAvailable(engine) })(PROJECT_BOT_ROLES.map(role => ({ role, settings: requested[role] })));
    const resolved = Object.fromEntries(PROJECT_BOT_ROLES.map((role, index) => [role, checked[index]!])) as Record<ProjectBotRole, ProjectRoleSettings>;

    // Keep the checked settings, so a tweak names the model its Bot really runs.
    const checkedTweaks: ProjectTweaks = { ...tweaks };
    for (const post of ["sa", "planning", "requirement", "executor", "reviewer"] as const) if (tweaks[post]) checkedTweaks[post] = resolved[post];

    const root = await ensureDirectory(await ensureDirectory(hostRoot, "projects"), id);
    const memory = await ensureDirectory(root, "memory");
    await ensureDirectory(root, "bots");
    for (const name of ["PROJECT", "DECISIONS"]) {
      await writeFile(path.join(memory, `${name}.md`), name === "PROJECT" ? `# ${input.name}\n` : "# Decisions\n", { flag: "wx", mode: 0o600 })
        .catch(error => { if (error.code !== "EEXIST") throw error; });
    }
    const inputs = ROLE_DEFS.map(({ role, requestId, name }) => ({
      requestId: `${requestId}${id}`, name: name(input.name), ...resolved[role],
      permission: projectPermission(role, resolved[role].engine), workspace: "",
    }));
    const createAll = async () => {
      const settled = await Promise.allSettled(inputs.map(input => manager.create(owner, input, guard, { projectWorker: true, catalogs })));
      const failed = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failed) throw failed.reason;
      return settled.map(result => (result as PromiseFulfilledResult<{ id: string }>).value);
    };
    const created = manager.runCreationBatch ? await manager.runCreationBatch(createAll) : await createAll();
    const [bot, reviewer, rolePlanning, roleRequirement, roleExecutor, roleCreator] = created;
    const roleBots = { planning: rolePlanning!, requirement: roleRequirement!, executor: roleExecutor!, creator: roleCreator! };
    const personas = projectFrameworkPersonas();
    const instructions = new Map<string, string>();
    instructions.set(bot!.id, personas.sa);
    instructions.set(reviewer!.id, REVIEWER_BOT_PERSONA);
    instructions.set(roleBots.planning.id, personas.planning);
    instructions.set(roleBots.requirement.id, personas.requirement);
    instructions.set(roleBots.executor.id, personas.executor);
    instructions.set(roleBots.creator.id, personas.creator);
    await Promise.all([...instructions].map(([botId, persona]) =>
      withBotInstructions(path.join(hostRoot, "bots", botId), async (file, document) => {
        if (!document.trim()) await writeBotInstructions(file, replaceBotPersona(document, persona));
      })));
    const approval = tweaks.approval ?? defaults.approval;
    const approvalFields = approval.mode === "off" ? {} : {
      approvalBotId: reviewer!.id, approvalMode: approval.mode, gateApprovalMode: approval.mode,
      ...(approval.policy ? { approvalPolicy: approval.policy } : {}),
    };
    return this.store.db.transaction(async () => {
      await this.authorize(owner, guard);
      const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
      if (row) return parse(row.value);
      const conversation = await this.store.createConversationInTransaction(owner, [bot!.id], input.name, `chat_${id}`,
        { type: "direct", bindDefaultEngine: true, workspacePath: folders[0] });
      if (conversation.botIds.length !== 1 || conversation.botIds[0] !== bot!.id || conversation.workspacePath !== folders[0]) throw new HubError("idempotency_conflict", 409);
      const project = projectSchema.parse({ id, name: input.name, engine: resolved.sa.engine, folders, memory, botId: bot!.id,
        conversationId: conversation.id, createdAt: Date.now(), pinned: false, archived: false, autoExecute: true, policyGeneration: 1,
        framework: PROJECT_FRAMEWORK,
        roles: { planning: roleBots.planning.id, requirement: roleBots.requirement.id, executor: roleBots.executor.id, creator: roleBots.creator.id },
        workers: [{ id: reviewer!.id, name: "审批员", approval: false }],
        reviewerId: reviewer!.id, tweaks: checkedTweaks, ...approvalFields });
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

  private async reusableInTransaction(owner: string, project: Project, includeLoans = false, requestedId?: string) {
    const reserved = new Set<string>();
    const loans = new Map<string, NonNullable<ProjectWorker["loan"]>>();
    for (const item of await workflowProjects(this.store, owner)) {
      reserved.add(item.botId);
      if (item.executorId) reserved.add(item.executorId);
      const reviewer = projectReviewerId(item);
      if (reviewer) reserved.add(reviewer);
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
    if (botId === projectReviewerId(project)) throw new HubError("project_reviewer_cannot_execute", 409);
    const requestId = workerRequest(project, input);
    const receipt = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [requestId]);
    if (receipt?.value === hash(input)) return;
    if (receipt || workers.some(item => item.name === input.name)) throw new HubError("project_bot_conflict", 409);
    await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [requestId, hash(input)]);
    workers.push({ id: botId, name: input.name, approval: input.approval, ...(input.borrowable ? { borrowable: true } : {}) });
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
        if (current.tweaks !== undefined) throw new HubError("project_roles_conflict", 409);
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
        if (input.botId === projectReviewerId(current)) throw new HubError("project_bot_not_found", 404);
        const existing = workers.find(item => item.id === input.botId && item.shared);
        if (existing?.loan) await requireProjectLoan(this.store, owner, input.botId, existing.loan);
        if (existing) return current;
        const shared = (await this.reusableInTransaction(owner, current, true, input.botId)).find(item => item.id === input.botId);
        if (!shared) throw new HubError("project_bot_not_found", 404);
        if (workers.some(item => item.name === shared.name)) throw new HubError("project_bot_conflict", 409);
        const source = shared.loan && await requireProjectLoan(this.store, owner, shared.id, shared.loan);
        workers.push({ ...shared, approval: input.approval || !!source?.approval, shared: true });
      } else if (input.action === "remove") {
        await requireOwnerDecision();
        const builtIn = [current.botId, current.executorId, projectReviewerId(current), ...Object.values(current.roles ?? {})];
        if (builtIn.includes(input.botId) || !workers.some(item => item.id === input.botId)) {
          throw new HubError("project_bot_not_found", 404);
        }
        return this.write(owner, { ...current, workers: workers.filter(item => item.id !== input.botId) });
      } else {
        if (input.botId === projectReviewerId(current)) throw new HubError("project_reviewer_cannot_execute", 409);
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
      // The built-in Bots of an archived project may have been deleted; without them it cannot work again.
      if (project.archived && "archived" in changes && !changes.archived && project.roles) {
        for (const botId of [project.botId, project.executorId, project.reviewerId, ...Object.values(project.roles)]) {
          if (botId && !await this.store.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL", [botId])) throw new HubError("project_bots_deleted", 409);
        }
      }
      return this.write(owner, { ...project, ...changes });
    });
  }
}
