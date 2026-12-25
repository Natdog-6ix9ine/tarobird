import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { idSchema } from "../client-protocol/id.js";
import {
  DEFAULT_PROJECT_APPROVAL, PROJECT_POSTS, PROJECT_ROLE_HISTORY_LIMIT,
  projectApprovalSchema, projectRoleChangeSchema, projectRoleDefaultsSchema,
  type ProjectApproval, type ProjectPost, type ProjectRoleChange, type ProjectRoleDefaults,
  type ProjectRolesCommand, type ProjectRolesProject, type ProjectRolesState, type ProjectTweaks,
} from "../client-protocol/project-roles.js";
import { projectRoleSettingsSchema, type ProjectRoleSettings } from "../client-protocol/project-role-settings.js";
import {
  PROJECT_HUMAN_DECISION_ERROR, projectRoleAllowsEngine, type Project,
} from "../client-protocol/projects.js";
import { resolveInteractiveDecisionDeviceInTransaction } from "./local-controller.js";
import type { DesiredBotSettings, ProjectRoleApplier } from "./project-role-applier.js";
import type { CheckRoleSettings, RoleSettingsRequest } from "./project-role-check.js";
import { projectPermission, workflowProjects } from "./projects.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

export type OwnerAction = { deviceId?: string; botProvenance: boolean };

const roleRecordSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  defaults: projectRoleDefaultsSchema.nullable(),
  history: z.array(projectRoleChangeSchema).max(PROJECT_ROLE_HISTORY_LIMIT),
  pending: z.array(idSchema),
});
type RoleRecord = z.infer<typeof roleRecordSchema>;

const sha256 = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
// The owner hash keeps every meta key independent of the raw user id, like project records.
const recordKey = (owner: string) => `project-roles:v1:${sha256(owner)}`;
const projectKey = (owner: string, id: string) => `projects:v1:${sha256(owner)}:${id}`;

async function readRoleRecord(store: HubStore, owner: string): Promise<RoleRecord> {
  const row = await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [recordKey(owner)]);
  return row ? roleRecordSchema.parse(JSON.parse(row.value)) : { revision: 0, defaults: null, history: [], pending: [] };
}

async function writeRoleRecord(store: HubStore, owner: string, record: RoleRecord): Promise<void> {
  await store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [recordKey(owner), JSON.stringify(record)]);
}

/** For project creation, inside or outside a transaction. */
export async function readProjectRoleDefaults(store: HubStore, owner: string): Promise<ProjectRoleDefaults | null> {
  return (await readRoleRecord(store, owner)).defaults;
}

const sameSettings = (left: ProjectRoleSettings | null | undefined, right: ProjectRoleSettings | null | undefined) =>
  left === right || (!!left && !!right && left.engine === right.engine && left.model === right.model && left.effort === right.effort);
const sameApproval = (left: ProjectApproval | null | undefined, right: ProjectApproval | null | undefined) =>
  left === right || (!!left && !!right && left.mode === right.mode && left.policy === right.policy);
const sameDesired = (left: DesiredBotSettings, right: DesiredBotSettings) =>
  left.engine === right.engine && left.model === right.model && left.effort === right.effort
  && left.permission === right.permission && left.conversationId === right.conversationId;

function postBotIds(project: Project): Record<ProjectPost, string | undefined> {
  return {
    sa: project.botId,
    planning: project.roles?.planning,
    requirement: project.roles?.requirement,
    executor: project.roles?.executor,
    reviewer: project.reviewerId ?? project.approvalBotId,
  };
}

function sortProjects(projects: Project[]): Project[] {
  return [...projects].sort((left, right) =>
    Number(left.archived) - Number(right.archived) || Number(right.pinned) - Number(left.pinned) || right.createdAt - left.createdAt);
}

function mappedApprovalProject(project: Project, approval: ProjectApproval): { project: Project; changed: boolean } {
  const next: Project = { ...project };
  const reviewerId = project.reviewerId ?? project.approvalBotId;
  if (approval.mode === "off") {
    delete next.approvalBotId;
    delete next.approvalMode;
    delete next.gateApprovalMode;
  } else {
    if (reviewerId) next.approvalBotId = reviewerId;
    else delete next.approvalBotId;
    next.approvalMode = approval.mode;
    next.gateApprovalMode = approval.mode;
  }
  if (approval.policy) next.approvalPolicy = approval.policy;
  else delete next.approvalPolicy;
  const changed = project.approvalBotId !== next.approvalBotId
    || project.approvalMode !== next.approvalMode
    || project.gateApprovalMode !== next.gateApprovalMode
    || project.approvalPolicy !== next.approvalPolicy;
  if (changed) next.policyGeneration = (project.policyGeneration ?? 0) + 1;
  return { project: next, changed };
}

type TxContext = {
  record: RoleRecord;
  projects: Project[];
  at: number;
  changedProjects: Map<string, Project>;
  affectedBots: Set<string>;
  recordDirty: boolean;
};

const newChangeId = () => `role_${randomUUID().replaceAll("-", "")}`;

function addChange(ctx: TxContext, change: Omit<ProjectRoleChange, "id" | "at">): void {
  const entry: ProjectRoleChange = { id: newChangeId(), at: ctx.at, ...change };
  ctx.record.history = [entry, ...ctx.record.history].slice(0, PROJECT_ROLE_HISTORY_LIMIT);
  ctx.record.revision += 1;
  ctx.recordDirty = true;
}

function markAffected(ctx: TxContext, botId: string | undefined): void {
  if (!botId) return;
  ctx.affectedBots.add(botId);
  if (!ctx.record.pending.includes(botId)) {
    ctx.record.pending.push(botId);
    ctx.recordDirty = true;
  }
}

function editProject(ctx: TxContext, project: Project): Project {
  const existing = ctx.changedProjects.get(project.id);
  if (existing) return existing;
  const next: Project = { ...project, ...(project.tweaks ? { tweaks: { ...project.tweaks } } : {}) };
  ctx.changedProjects.set(project.id, next);
  return next;
}

function applySetup(ctx: TxContext, defaults: ProjectRoleDefaults): void {
  ctx.record.defaults = defaults;
  const entries: ProjectRoleChange[] = PROJECT_POSTS.map(post => ({
    id: newChangeId(), at: ctx.at, target: post, before: null, after: defaults.posts[post],
  }));
  ctx.record.history = [...entries, ...ctx.record.history].slice(0, PROJECT_ROLE_HISTORY_LIMIT);
  ctx.record.revision += 1;
  ctx.recordDirty = true;
  for (const project of ctx.projects) {
    if (project.tweaks === undefined) continue;
    const effectiveSa = project.tweaks.sa ?? defaults.posts.sa;
    if (project.engine !== effectiveSa.engine) editProject(ctx, project).engine = effectiveSa.engine;
    const ids = postBotIds(project);
    for (const post of PROJECT_POSTS) markAffected(ctx, ids[post]);
    markAffected(ctx, project.roles?.creator);
    if (project.tweaks.approval === undefined) {
      const base = ctx.changedProjects.get(project.id) ?? project;
      const mapped = mappedApprovalProject(base, defaults.approval);
      if (mapped.changed) ctx.changedProjects.set(project.id, mapped.project);
    }
  }
}

function applyDefaultPost(ctx: TxContext, post: ProjectPost, after: ProjectRoleSettings, revertOf?: string): boolean {
  const defaults = ctx.record.defaults!;
  const before = defaults.posts[post];
  if (sameSettings(before, after)) return false;
  ctx.record.defaults = { ...defaults, posts: { ...defaults.posts, [post]: after } };
  addChange(ctx, { target: post, before, after, ...(revertOf ? { revertOf } : {}) });
  for (const project of ctx.projects) {
    if (project.tweaks === undefined || project.tweaks[post] !== undefined) continue;
    if (post === "sa" && project.engine !== after.engine) editProject(ctx, project).engine = after.engine;
    const ids = postBotIds(project);
    markAffected(ctx, ids[post]);
    if (post === "executor") markAffected(ctx, project.roles?.creator);
  }
  return true;
}

function applyDefaultApproval(ctx: TxContext, after: ProjectApproval, revertOf?: string): boolean {
  const defaults = ctx.record.defaults!;
  const before = defaults.approval;
  if (sameApproval(before, after)) return false;
  ctx.record.defaults = { ...defaults, approval: after };
  addChange(ctx, { target: "approval", before, after, ...(revertOf ? { revertOf } : {}) });
  for (const project of ctx.projects) {
    if (project.tweaks === undefined || project.tweaks.approval !== undefined) continue;
    const mapped = mappedApprovalProject(project, after);
    if (mapped.changed) ctx.changedProjects.set(project.id, mapped.project);
  }
  return true;
}

function applyTweakPost(ctx: TxContext, project: Project, post: ProjectPost, afterTweak: ProjectRoleSettings | null, revertOf?: string): boolean {
  if (project.tweaks === undefined) throw new HubError("project_roles_conflict", 409);
  const beforeTweak = project.tweaks[post] ?? null;
  if (sameSettings(beforeTweak, afterTweak)) return false;
  const next = editProject(ctx, project);
  const tweaks = { ...next.tweaks } as ProjectTweaks;
  const fields = tweaks as Record<ProjectPost, ProjectRoleSettings | undefined>;
  if (afterTweak) fields[post] = afterTweak;
  else delete fields[post];
  next.tweaks = tweaks;
  const effective = afterTweak ?? ctx.record.defaults!.posts[post];
  if (post === "sa" && next.engine !== effective.engine) next.engine = effective.engine;
  addChange(ctx, { target: post, project: { id: project.id, name: project.name }, before: beforeTweak, after: afterTweak, ...(revertOf ? { revertOf } : {}) });
  const ids = postBotIds(project);
  markAffected(ctx, ids[post]);
  if (post === "executor") markAffected(ctx, project.roles?.creator);
  return true;
}

function applyTweakApproval(ctx: TxContext, project: Project, afterTweak: ProjectApproval | null, revertOf?: string): boolean {
  if (project.tweaks === undefined) throw new HubError("project_roles_conflict", 409);
  const beforeTweak = project.tweaks.approval ?? null;
  if (sameApproval(beforeTweak, afterTweak)) return false;
  const next = editProject(ctx, project);
  if (afterTweak) next.tweaks!.approval = afterTweak;
  else delete next.tweaks!.approval;
  const effective = afterTweak ?? ctx.record.defaults!.approval;
  const mapped = mappedApprovalProject(next, effective);
  if (mapped.changed) ctx.changedProjects.set(project.id, mapped.project);
  addChange(ctx, { target: "approval", project: { id: project.id, name: project.name }, before: beforeTweak, after: afterTweak, ...(revertOf ? { revertOf } : {}) });
  return true;
}

function requireTweakProject(projects: Project[], id: string): Project {
  const project = projects.find(item => item.id === id);
  if (!project || project.tweaks === undefined) throw new HubError("project_roles_conflict", 409);
  return project;
}

type Prepared =
  | { action: "setup"; defaults: ProjectRoleDefaults }
  | { action: "default"; post: ProjectPost; settings: ProjectRoleSettings }
  | { action: "default-approval"; approval: ProjectApproval }
  | { action: "tweak"; projectId: string; post: ProjectPost; settings: ProjectRoleSettings | null }
  | { action: "tweak-approval"; projectId: string; approval: ProjectApproval | null }
  | { action: "revert"; changeId: string; value: ProjectRoleSettings | ProjectApproval | null };

export class ProjectRoles {
  private readonly store: HubStore;
  private readonly check: CheckRoleSettings;
  private readonly applier: ProjectRoleApplier;
  private readonly now: () => number;

  constructor(options: { store: HubStore; check: CheckRoleSettings; applier: ProjectRoleApplier; now?: () => number }) {
    this.store = options.store;
    this.check = options.check;
    this.applier = options.applier;
    this.now = options.now ?? Date.now;
  }

  async state(owner: string, guard: TransactionGuard): Promise<ProjectRolesState> {
    const snapshot = await this.store.db.serial(async () => {
      await guard();
      await this.store.requireOwner(owner);
      return { record: await readRoleRecord(this.store, owner), projects: await workflowProjects(this.store, owner) };
    });
    return this.buildState(snapshot.record, snapshot.projects);
  }

  async command(owner: string, command: ProjectRolesCommand, guard: TransactionGuard, action: OwnerAction): Promise<ProjectRolesState> {
    const preflight = await this.store.db.serial(async () => {
      await guard();
      await this.authorizeAction(owner, action);
      return { record: await readRoleRecord(this.store, owner), projects: await workflowProjects(this.store, owner) };
    });
    if (command.revision !== preflight.record.revision) throw new HubError("project_roles_conflict", 409);
    if (command.action === "setup") {
      if (preflight.record.defaults) throw new HubError("project_roles_conflict", 409);
    } else if (!preflight.record.defaults) {
      throw new HubError("project_roles_not_set", 409);
    }
    const prepared = await this.prepare(command, preflight.record, preflight.projects);
    const at = this.now();
    await this.store.db.transaction(async () => {
      await guard();
      await this.authorizeAction(owner, action);
      const record = await readRoleRecord(this.store, owner);
      if (record.revision !== command.revision) throw new HubError("project_roles_conflict", 409);
      if (command.action === "setup") {
        if (record.defaults) throw new HubError("project_roles_conflict", 409);
      } else if (!record.defaults) {
        throw new HubError("project_roles_not_set", 409);
      }
      const projects = await workflowProjects(this.store, owner);
      const ctx: TxContext = { record, projects, at, changedProjects: new Map(), affectedBots: new Set(), recordDirty: false };
      applyPrepared(ctx, prepared);
      for (const project of ctx.changedProjects.values()) {
        await this.store.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(project), projectKey(owner, project.id)]);
      }
      if (ctx.recordDirty) await writeRoleRecord(this.store, owner, record);
    });
    await this.handover(owner);
    return this.readState(owner);
  }

  /** A Bot's model or effort was changed on its own settings page: keep it as the project's tweak. False when the Bot fills no post. */
  async recordBotSettings(owner: string, botId: string, settings: ProjectRoleSettings): Promise<boolean> {
    const normalized = projectRoleSettingsSchema.parse(settings);
    const filled = await this.store.db.transaction(async () => {
      await this.store.requireOwner(owner);
      const record = await readRoleRecord(this.store, owner);
      const projects = await workflowProjects(this.store, owner);
      let target: { project: Project; post: ProjectPost } | undefined;
      for (const project of sortProjects(projects)) {
        if (project.tweaks === undefined) continue;
        const ids = postBotIds(project);
        for (const post of PROJECT_POSTS) {
          if (ids[post] === botId) { target = { project, post }; break; }
        }
        if (target) break;
      }
      if (!target) return false;
      if (!projectRoleAllowsEngine(target.post, normalized.engine)) throw new HubError("project_role_engine_unsupported", 409);
      const desiredTweak = record.defaults && sameSettings(normalized, record.defaults.posts[target.post]) ? null : normalized;
      const ctx: TxContext = { record, projects, at: this.now(), changedProjects: new Map(), affectedBots: new Set(), recordDirty: false };
      const changed = applyTweakPost(ctx, target.project, target.post, desiredTweak);
      if (!changed) return true;
      for (const project of ctx.changedProjects.values()) {
        await this.store.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(project), projectKey(owner, project.id)]);
      }
      if (ctx.recordDirty) await writeRoleRecord(this.store, owner, record);
      return true;
    });
    if (filled) await this.handover(owner);
    return filled;
  }

  /** Creating a project takes a while. Bring it up to the defaults that were changed in the meantime; `used` are the ones it was created with. */
  async projectCreated(owner: string, projectId: string, used: ProjectRoleDefaults): Promise<void> {
    const changed = await this.store.db.transaction(async () => {
      const record = await readRoleRecord(this.store, owner);
      const defaults = record.defaults;
      if (!defaults) return false;
      const project = (await workflowProjects(this.store, owner)).find(item => item.id === projectId);
      if (!project?.tweaks) return false;
      const ctx: TxContext = { record, projects: [project], at: this.now(), changedProjects: new Map(), affectedBots: new Set(), recordDirty: false };
      const ids = postBotIds(project);
      for (const post of PROJECT_POSTS) {
        if (project.tweaks[post] || sameSettings(used.posts[post], defaults.posts[post])) continue;
        if (post === "sa" && project.engine !== defaults.posts.sa.engine) editProject(ctx, project).engine = defaults.posts.sa.engine;
        markAffected(ctx, ids[post]);
        if (post === "executor") markAffected(ctx, project.roles?.creator);
      }
      if (!project.tweaks.approval && !sameApproval(used.approval, defaults.approval)) {
        const mapped = mappedApprovalProject(ctx.changedProjects.get(project.id) ?? project, defaults.approval);
        if (mapped.changed) ctx.changedProjects.set(project.id, mapped.project);
      }
      for (const item of ctx.changedProjects.values()) {
        await this.store.db.run("UPDATE meta SET value=? WHERE key=?", [JSON.stringify(item), projectKey(owner, item.id)]);
      }
      if (ctx.recordDirty) await writeRoleRecord(this.store, owner, record);
      return ctx.recordDirty;
    });
    if (changed) await this.handover(owner);
  }

  /** After a Host start: hand over settings that were stored but not yet given to the applier. */
  async resume(): Promise<void> {
    const owners = await this.store.db.serial(() => this.store.db.all<{ id: string }>("SELECT id FROM users WHERE role='owner'"));
    await Promise.all(owners.map(owner => this.handover(owner.id)));
  }

  private async authorizeAction(owner: string, action: OwnerAction): Promise<void> {
    const device = !action.botProvenance && await resolveInteractiveDecisionDeviceInTransaction(this.store.db, action.deviceId, owner);
    if (!device || device.role !== "owner") throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
  }

  private async readState(owner: string): Promise<ProjectRolesState> {
    const snapshot = await this.store.db.serial(async () => ({
      record: await readRoleRecord(this.store, owner), projects: await workflowProjects(this.store, owner),
    }));
    return this.buildState(snapshot.record, snapshot.projects);
  }

  private async buildState(record: RoleRecord, projects: Project[]): Promise<ProjectRolesState> {
    const defaults = record.defaults;
    const pending = new Set(record.pending);
    const listed: ProjectRolesProject[] = [];
    if (defaults) {
      for (const project of sortProjects(projects)) {
        if (project.tweaks === undefined) continue;
        const ids = postBotIds(project);
        if (PROJECT_POSTS.some(post => !ids[post])) continue;
        const posts = {} as ProjectRolesProject["posts"];
        for (const post of PROJECT_POSTS) {
          const tweak = project.tweaks[post];
          const botId = ids[post]!;
          posts[post] = {
            botId,
            settings: tweak ?? defaults.posts[post],
            tweaked: tweak !== undefined,
            waiting: pending.has(botId) || await this.applier.settingsWaiting(botId),
          };
        }
        const approvalTweak = project.tweaks.approval;
        listed.push({
          id: project.id, name: project.name, archived: project.archived, posts,
          approval: approvalTweak ?? defaults.approval, approvalTweaked: approvalTweak !== undefined,
        });
      }
    }
    return { revision: record.revision, defaults, projects: listed, history: record.history };
  }

  private async checkSettings(requests: readonly RoleSettingsRequest[]): Promise<ProjectRoleSettings[]> {
    for (const { role, settings } of requests) {
      if (!projectRoleAllowsEngine(role, settings.engine)) throw new HubError("project_role_engine_unsupported", 409);
    }
    const resolved = await this.check(requests);
    if (resolved.length !== requests.length) throw new Error("project_role_check_result_invalid");
    return resolved.map(item => projectRoleSettingsSchema.parse(item));
  }

  private async checkPost(post: ProjectPost, settings: ProjectRoleSettings): Promise<ProjectRoleSettings> {
    const requests: RoleSettingsRequest[] = [{ role: post, settings }];
    if (post === "executor") requests.push({ role: "creator", settings });
    const [resolved] = await this.checkSettings(requests);
    return resolved!;
  }

  private async prepare(command: ProjectRolesCommand, record: RoleRecord, projects: Project[]): Promise<Prepared> {
    if (command.action === "setup") {
      const requests: RoleSettingsRequest[] = [...PROJECT_POSTS, "creator" as const].map(role => ({ role, settings: command.settings }));
      const resolved = await this.checkSettings(requests);
      const posts = {} as ProjectRoleDefaults["posts"];
      PROJECT_POSTS.forEach((post, index) => { posts[post] = resolved[index]!; });
      return { action: "setup", defaults: { posts, approval: { ...DEFAULT_PROJECT_APPROVAL } } };
    }
    if (command.action === "default") {
      return { action: "default", post: command.post, settings: await this.checkPost(command.post, command.settings) };
    }
    if (command.action === "default-approval") {
      return { action: "default-approval", approval: projectApprovalSchema.parse(command.approval) };
    }
    if (command.action === "tweak") {
      requireTweakProject(projects, command.projectId);
      return {
        action: "tweak", projectId: command.projectId, post: command.post,
        settings: command.settings === null ? null : await this.checkPost(command.post, command.settings),
      };
    }
    if (command.action === "tweak-approval") {
      requireTweakProject(projects, command.projectId);
      return {
        action: "tweak-approval", projectId: command.projectId,
        approval: command.approval === null ? null : projectApprovalSchema.parse(command.approval),
      };
    }
    const entry = record.history.find(item => item.id === command.changeId);
    if (!entry) throw new HubError("project_roles_conflict", 409);
    if (!entry.project) {
      if (entry.before === null) throw new HubError("project_roles_conflict", 409);
      if (entry.target === "approval") return { action: "revert", changeId: entry.id, value: projectApprovalSchema.parse(entry.before) };
      return { action: "revert", changeId: entry.id, value: await this.checkPost(entry.target, projectRoleSettingsSchema.parse(entry.before)) };
    }
    requireTweakProject(projects, entry.project.id);
    if (entry.before === null) return { action: "revert", changeId: entry.id, value: null };
    if (entry.target === "approval") return { action: "revert", changeId: entry.id, value: projectApprovalSchema.parse(entry.before) };
    return { action: "revert", changeId: entry.id, value: await this.checkPost(entry.target, projectRoleSettingsSchema.parse(entry.before)) };
  }

  private desiredSettings(record: RoleRecord, projects: Project[]): Map<string, DesiredBotSettings> {
    const desired = new Map<string, DesiredBotSettings>();
    const defaults = record.defaults;
    if (!defaults) return desired;
    for (const project of projects) {
      if (project.tweaks === undefined) continue;
      const ids = postBotIds(project);
      for (const post of PROJECT_POSTS) {
        const botId = ids[post];
        if (!botId) continue;
        desired.set(botId, this.desiredFor(post, project.tweaks[post] ?? defaults.posts[post], project));
      }
      const creatorId = project.roles?.creator;
      if (creatorId) {
        const executor = project.tweaks.executor ?? defaults.posts.executor;
        desired.set(creatorId, this.desiredFor("executor", executor, project));
      }
    }
    return desired;
  }

  private desiredFor(post: ProjectPost, settings: ProjectRoleSettings, project: Project): DesiredBotSettings {
    return {
      engine: settings.engine, model: settings.model, effort: settings.effort,
      permission: projectPermission(post, settings.engine),
      ...(post === "sa" ? { conversationId: project.conversationId } : {}),
    };
  }

  private async handover(owner: string): Promise<void> {
    const snapshot = await this.store.db.serial(async () => {
      const record = await readRoleRecord(this.store, owner);
      if (!record.pending.length) return undefined;
      const projects = await workflowProjects(this.store, owner);
      return { pending: [...new Set(record.pending)], desired: this.desiredSettings(record, projects) };
    });
    if (!snapshot) return;
    await Promise.all(snapshot.pending.map(async botId => {
      const desired = snapshot.desired.get(botId);
      if (!desired) {
        await this.clearPending(owner, botId).catch(() => undefined);
        return;
      }
      try {
        await this.applier.applySettings(botId, desired);
      } catch {
        return;
      }
      await this.clearPending(owner, botId, desired).catch(() => undefined);
    }));
  }

  private async clearPending(owner: string, botId: string, applied?: DesiredBotSettings): Promise<void> {
    await this.store.db.transaction(async () => {
      const record = await readRoleRecord(this.store, owner);
      if (!record.pending.includes(botId)) return;
      const projects = await workflowProjects(this.store, owner);
      const current = this.desiredSettings(record, projects).get(botId);
      if (applied) {
        if (!current || !sameDesired(current, applied)) return;
      } else if (current) return;
      record.pending = record.pending.filter(id => id !== botId);
      await writeRoleRecord(this.store, owner, record);
    });
  }
}

function applyPrepared(ctx: TxContext, prepared: Prepared): void {
  switch (prepared.action) {
    case "setup": applySetup(ctx, prepared.defaults); return;
    case "default": applyDefaultPost(ctx, prepared.post, prepared.settings); return;
    case "default-approval": applyDefaultApproval(ctx, prepared.approval); return;
    case "tweak": {
      const project = requireTweakProject(ctx.projects, prepared.projectId);
      applyTweakPost(ctx, project, prepared.post, prepared.settings);
      return;
    }
    case "tweak-approval": {
      const project = requireTweakProject(ctx.projects, prepared.projectId);
      applyTweakApproval(ctx, project, prepared.approval);
      return;
    }
    case "revert": {
      const entry = ctx.record.history.find(item => item.id === prepared.changeId);
      if (!entry) throw new HubError("project_roles_conflict", 409);
      if (!entry.project) {
        if (entry.before === null) throw new HubError("project_roles_conflict", 409);
        if (entry.target === "approval") applyDefaultApproval(ctx, prepared.value as ProjectApproval, entry.id);
        else applyDefaultPost(ctx, entry.target, prepared.value as ProjectRoleSettings, entry.id);
      } else {
        const project = requireTweakProject(ctx.projects, entry.project.id);
        if (entry.target === "approval") applyTweakApproval(ctx, project, prepared.value as ProjectApproval | null, entry.id);
        else applyTweakPost(ctx, project, entry.target, prepared.value as ProjectRoleSettings | null, entry.id);
      }
      return;
    }
  }
}
