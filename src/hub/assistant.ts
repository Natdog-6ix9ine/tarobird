import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  ASSISTANT_PENDING_LIMIT, ASSISTANT_REQUEST_ID, ASSISTANT_ROUTER_PAYLOADS,
  type AssistantCommand, type AssistantSettingChange, type AssistantState,
} from "../client-protocol/assistant.js";
import { projectBotDraftSchema, type ProjectBotDraft } from "../client-protocol/bot-draft.js";
import type { CreateBotInput } from "../client-protocol/bots.js";
import { idSchema, type Block, type Conversation, type HubEvent } from "../client-protocol/index.js";
import { PROJECT_ROUTER_PERMISSIONS, projectRouterRequestSchema, type ProjectRouterRequest } from "../client-protocol/project-ledger.js";
import { projectRoleSettingsSchema, type ProjectRoleSettings } from "../client-protocol/project-role-settings.js";
import {
  projectApprovalSchema, projectPostSchema,
  type ProjectApproval, type ProjectPost, type ProjectRolesCommand, type ProjectRolesState,
} from "../client-protocol/project-roles.js";
import { PROJECT_HUMAN_DECISION_ERROR, type CreateProject, type Project } from "../client-protocol/projects.js";
import { readBotPersona, replaceBotPersona, withBotInstructions, writeBotInstructions } from "../runtime/bot-instructions.js";
import { assistantBotId } from "./assistant-identity.js";
import type { BotManager } from "./bot-manager.js";
import { resolveInteractiveDecisionDeviceInTransaction } from "./local-controller.js";
import { ASSISTANT_PERSONA } from "./project-framework-personas.js";
import { closedLedgerCard, ledgerCard } from "./project-ledger-cards.js";
import type { ProjectRoleApplier } from "./project-role-applier.js";
import type { CheckRoleSettings } from "./project-role-check.js";
import type { OwnerAction, ProjectRoles } from "./project-roles.js";
import { workflowProjects } from "./projects.js";
import { resolveExistingWorkspaceDirectory } from "./saved-workspaces.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

/** Starts with the ledger's prefix, so everything that leaves Host cards alone also leaves these alone. */
export const ASSISTANT_MESSAGE_PREFIX = "msg_sa2_asst_";

const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const recordKey = (owner: string) => `assistant:v1:${hash(owner)}`;
const recordSchema = z.strictObject({
  settings: projectRoleSettingsSchema,
  /** Stored, but not yet handed to the applier. */
  pending: z.boolean(),
  conversationId: idSchema,
  chats: z.number().int().positive(),
  /** The persona text the Host wrote last. An owner who edited it keeps the edit. */
  personaHash: z.string(),
});
type AssistantRecord = z.infer<typeof recordSchema>;

const changeSchema = z.discriminatedUnion("target", [
  z.strictObject({ target: z.literal("post"), post: projectPostSchema, projectId: idSchema.optional(),
    before: projectRoleSettingsSchema.nullable(), after: projectRoleSettingsSchema.nullable() }),
  z.strictObject({ target: z.literal("approval"), projectId: idSchema.optional(),
    before: projectApprovalSchema.nullable(), after: projectApprovalSchema.nullable() }),
]);
type StoredChange = z.infer<typeof changeSchema>;
const payloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("bot"), draft: projectBotDraftSchema }),
  z.strictObject({ kind: z.literal("project"), name: z.string(), folders: z.array(z.string()) }),
  z.strictObject({ kind: z.literal("settings"), changes: z.array(changeSchema) }),
]);
type Payload = z.infer<typeof payloadSchema>;
type Proposal = { payload: Payload; title: string; text: string; allow: string };
type CardRow = { id: string; owner_id: string; conversation_id: string; request_id: string; fingerprint: string; title: string; text: string;
  payload_json: string; state: "pending" | "accepted" | "done" | "failed" | "denied"; device_id: string | null; result: string | null; created_at: number };

const ENGINE_NAMES: Record<ProjectRoleSettings["engine"], string> = {
  codex: "Codex", claude: "Claude", kimi: "Kimi", deepseek: "DeepSeek", antigravity: "Antigravity", pi: "Pi", omp: "oh-my-pi",
};
const POST_NAMES: Record<ProjectPost, string> = { sa: "SuperAgent", planning: "规划", requirement: "需求", executor: "通用执行", reviewer: "审批员" };
const APPROVAL_MODES: Record<ProjectApproval["mode"], string> = { auto: "审批员自动处理，危险操作才问你", suggest: "审批员给建议，由你决定", off: "全部由你审批" };
const FAILURES: Record<string, string> = {
  assistant_change_stale: "这项设置在你确认之前已经被改过，没有再改动。",
  bot_deleted: "这个 Bot 已经被删除。",
  bot_effort_incompatible: "这个模型不支持所选的思考强度。",
  bot_engine_unavailable: "这台电脑上没有检测到所选的引擎。",
  model_catalog_unavailable: "暂时读不到这个引擎的模型列表。",
  model_unavailable: "这个引擎没有所选的模型。",
  project_duplicate_folder: "同一个文件夹写了两次。",
  project_host_directory: "不能把 TaroBird 自己的数据目录当作工程文件夹。",
  project_not_found: "找不到这个工程。",
  project_roles_conflict: "设置刚刚被改过，请重新提出。",
  project_roles_not_set: "还没有设置工程 Bot 的默认引擎。",
  workspace_unavailable: "文件夹不存在。",
  [PROJECT_HUMAN_DECISION_ERROR]: "确认用的设备已经失效，请重新提出并确认。",
};
const failureText = (error: unknown) => {
  const code = error instanceof HubError ? error.code : undefined;
  return code ? FAILURES[code] ?? `原因代码：${code}` : "Host 处理时出错。";
};

const sameSettings = (a: ProjectRoleSettings | null, b: ProjectRoleSettings | null) =>
  a === b || !!a && !!b && a.engine === b.engine && a.model === b.model && a.effort === b.effort;
const sameApproval = (a: ProjectApproval | null, b: ProjectApproval | null) => a === b || !!a && !!b && a.mode === b.mode && a.policy === b.policy;
/** Values come from a model: keep them on one line and out of the card's Markdown. */
const plain = (value: string) => `\`${value.replace(/[`\r\n]+/g, " ").trim()}\``;
const quoted = (value: string) => value.split(/\r?\n/).map(line => `> ${line}`).join("\n");
const describe = (settings: ProjectRoleSettings) =>
  `${ENGINE_NAMES[settings.engine]} · ${settings.model ? plain(settings.model) : "默认模型"}${settings.effort ? ` · 思考强度 ${settings.effort}` : ""}`;

export type AssistantOptions = {
  store: HubStore;
  stateDir: string;
  bots: Pick<BotManager, "create" | "engineAvailable" | "engineCatalog">;
  check: CheckRoleSettings;
  applier: ProjectRoleApplier;
  roles: Pick<ProjectRoles, "state" | "command">;
  createProject: (owner: string, input: CreateProject, guard: TransactionGuard) => Promise<Project>;
  conversationCreated?: (owner: string, conversation: Conversation) => void;
  cardsChanged?: (owner: string) => void;
  now?: () => number;
};

/** The owner's one built-in assistant. It explains the software and puts cards in its chat;
 * only the Host acts, and only after the owner's click. */
export class Assistant {
  private readonly executing = new Map<string, Promise<void>>();
  private readonly commands = new Map<string, Promise<unknown>>();

  constructor(private readonly options: AssistantOptions) {}

  private get store() { return this.options.store; }
  private get db() { return this.store.db; }
  private now() { return this.options.now?.() ?? Date.now(); }

  private async read(owner: string): Promise<AssistantRecord | undefined> {
    const row = await this.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [recordKey(owner)]);
    return row && recordSchema.parse(JSON.parse(row.value));
  }

  private async write(owner: string, record: AssistantRecord) {
    await this.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [recordKey(owner), JSON.stringify(record)]);
  }

  private async authorize(owner: string, action: OwnerAction) {
    await this.store.requireOwner(owner);
    const device = !action.botProvenance && await resolveInteractiveDecisionDeviceInTransaction(this.db, action.deviceId, owner);
    if (!device || device.role !== "owner") throw new HubError(PROJECT_HUMAN_DECISION_ERROR, 403);
  }

  async state(owner: string, guard: TransactionGuard): Promise<AssistantState> {
    const found = await this.db.serial(async () => {
      await guard();
      await this.store.requireOwner(owner);
      const record = await this.read(owner);
      return record && { record, open: !!await this.db.get("SELECT 1 FROM conversations WHERE id=? AND archived=0", [record.conversationId]) };
    });
    if (!found) return { botId: null, conversationId: null, settings: null, waiting: false };
    const { record, open } = found, botId = assistantBotId(owner);
    return { botId, conversationId: open ? record.conversationId : null, settings: record.settings,
      waiting: record.pending || await this.options.applier.settingsWaiting(botId) };
  }

  /** One at a time per owner: a double click must not create or change anything twice. */
  async command(owner: string, command: AssistantCommand, guard: TransactionGuard, action: OwnerAction): Promise<AssistantState> {
    const run = (this.commands.get(owner) ?? Promise.resolve()).catch(() => undefined).then(() => this.runCommand(owner, command, guard, action));
    this.commands.set(owner, run);
    try { return await run; } finally { if (this.commands.get(owner) === run) this.commands.delete(owner); }
  }

  private async runCommand(owner: string, command: AssistantCommand, guard: TransactionGuard, action: OwnerAction): Promise<AssistantState> {
    const allowed = async () => { await guard(); await this.authorize(owner, action); };
    const record = await this.db.serial(async () => { await allowed(); return this.read(owner); });
    if (command.action === "setup") {
      if (!record) await this.setup(owner, command.settings, allowed, action);
      else if (!sameSettings(record.settings, await this.checked(command.settings))) throw new HubError("assistant_exists", 409);
    } else if (!record) throw new HubError("assistant_not_set_up", 409);
    else if (command.action === "settings") {
      const settings = await this.checked(command.settings);
      await this.db.transaction(async () => {
        await allowed();
        const current = await this.read(owner);
        if (current && !sameSettings(current.settings, settings)) await this.write(owner, { ...current, settings, pending: true });
      });
      await this.handover(owner);
    } else await this.openChat(owner, allowed);
    return this.state(owner, guard);
  }

  /** The assistant is locked to its one tool, which only some engines support: the same ones as planning. */
  private async checked(settings: ProjectRoleSettings) {
    return projectRoleSettingsSchema.parse((await this.options.check([{ role: "planning", settings }]))[0]);
  }

  private async setup(owner: string, wanted: ProjectRoleSettings, allowed: TransactionGuard, action: OwnerAction) {
    const settings = await this.checked(wanted);
    // Every step below can be repeated, so a failed setup is simply sent again.
    const roles = await this.options.roles.state(owner, allowed);
    if (!roles.defaults) await this.options.roles.command(owner, { action: "setup", revision: roles.revision, settings }, allowed, action);
    const saved = await this.db.serial(() => this.db.get<{ specification_json: string }>(
      "SELECT specification_json FROM managed_bots WHERE owner_id=? AND request_id=?", [owner, ASSISTANT_REQUEST_ID]));
    const spec: CreateBotInput = saved ? JSON.parse(saved.specification_json)
      : { requestId: ASSISTANT_REQUEST_ID, name: "助理", ...settings, permission: "normal", workspace: "" };
    const bot = await this.options.bots.create(owner, spec, allowed, { projectWorker: true });
    const personaHash = await this.writePersona(bot.id);
    const conversation = await this.db.transaction(async () => {
      await allowed();
      const created = await this.store.createConversationInTransaction(owner, [bot.id], "助理", "assistant_chat_1", { type: "direct", bindDefaultEngine: true });
      await this.write(owner, { settings, pending: !sameSettings(settings, projectRoleSettingsSchema.parse({ engine: spec.engine, model: spec.model, effort: spec.effort })),
        conversationId: created.id, chats: 1, personaHash });
      return created;
    });
    this.options.conversationCreated?.(owner, conversation);
    await this.handover(owner);
  }

  private async openChat(owner: string, allowed: TransactionGuard) {
    const created = await this.db.transaction(async () => {
      await allowed();
      const record = (await this.read(owner))!;
      if (await this.db.get("SELECT 1 FROM conversations WHERE id=? AND archived=0", [record.conversationId])) return;
      const chats = record.chats + 1;
      const conversation = await this.store.createConversationInTransaction(owner, [assistantBotId(owner)], "助理", `assistant_chat_${chats}`,
        { type: "direct", bindDefaultEngine: true });
      await this.write(owner, { ...record, chats, conversationId: conversation.id });
      return conversation;
    });
    if (created) this.options.conversationCreated?.(owner, created);
  }

  private async handover(owner: string) {
    const record = await this.db.serial(() => this.read(owner));
    if (!record?.pending) return;
    const { settings, conversationId } = record;
    try { await this.options.applier.applySettings(assistantBotId(owner), { ...settings, permission: "normal", conversationId }); }
    catch { return; } // Still pending: the next change or Host start tries again.
    await this.db.transaction(async () => {
      const current = await this.read(owner);
      if (current && sameSettings(current.settings, settings)) await this.write(owner, { ...current, pending: false });
    });
  }

  /** The model or effort was changed on the Bot's own settings page. False when it is another Bot. */
  async recordBotSettings(owner: string, botId: string, settings: ProjectRoleSettings): Promise<boolean> {
    if (botId !== assistantBotId(owner)) return false;
    await this.db.transaction(async () => {
      const record = await this.read(owner);
      if (record && !record.pending) await this.write(owner, { ...record, settings: projectRoleSettingsSchema.parse(settings) });
    });
    return true;
  }

  private writePersona(botId: string, last?: string): Promise<string> {
    return withBotInstructions(path.join(this.options.stateDir, "bots", botId), async (file, document) => {
      const current = readBotPersona(document);
      if (current && hash(current) !== last) return last ?? "";
      if (current !== ASSISTANT_PERSONA) await writeBotInstructions(file, replaceBotPersona(document, ASSISTANT_PERSONA));
      return hash(ASSISTANT_PERSONA);
    });
  }

  /** After a Host start: finish what the owner already confirmed, and bring the persona up to date. */
  async resume(): Promise<void> {
    const { owners, cards } = await this.db.serial(async () => ({
      owners: await this.db.all<{ id: string }>("SELECT id FROM users WHERE role='owner'"),
      cards: await this.db.all<{ id: string }>("SELECT id FROM assistant_cards WHERE state='accepted' ORDER BY created_at"),
    }));
    for (const { id: owner } of owners) {
      const record = await this.db.serial(() => this.read(owner));
      if (!record) continue;
      const personaHash = await this.writePersona(assistantBotId(owner), record.personaHash).catch(() => record.personaHash);
      if (personaHash !== record.personaHash) await this.db.transaction(async () => {
        const current = await this.read(owner);
        if (current) await this.write(owner, { ...current, personaHash });
      });
      await this.handover(owner);
    }
    for (const { id } of cards) await this.execute(id);
  }

  /** The Hub supplies the authenticated Bot and its live turn, never model-supplied IDs. */
  async route(botId: string, conversationId: string, contextMessageId: string, raw: ProjectRouterRequest): Promise<Record<string, unknown>> {
    const { requestId, operation, data } = projectRouterRequestSchema.parse(raw);
    if (!PROJECT_ROUTER_PERMISSIONS.assistant.includes(operation)) throw new HubError("project_router_forbidden", 403);
    const actor = () => this.actor(botId, conversationId, contextMessageId);
    if (operation === "app.status") {
      const { owner } = await this.db.serial(actor);
      return this.status(owner, ASSISTANT_ROUTER_PAYLOADS[operation].parse(data).engine);
    }
    const fingerprint = hash([conversationId, contextMessageId, operation, data]);
    /** Undefined: a new proposal is allowed here. Otherwise the answer to a repeated request. */
    const admit = async () => {
      const { owner, fromOwner } = await actor();
      if (!fromOwner) throw new HubError("assistant_notice_turn", 403);
      const known = await this.db.get<CardRow>("SELECT * FROM assistant_cards WHERE owner_id=? AND request_id=?", [owner, requestId]);
      if (known && known.fingerprint !== fingerprint) throw new HubError("idempotency_conflict", 409);
      if (known) return { owner, answer: { ok: true, card: known.state } };
      const waiting = await this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM assistant_cards WHERE owner_id=? AND state='pending'", [owner]);
      if (waiting!.count >= ASSISTANT_PENDING_LIMIT) throw new HubError("assistant_too_many_pending", 409);
      return { owner };
    };
    const first = await this.db.serial(admit);
    if (first.answer) return first.answer;
    const proposal = operation === "bot.propose" ? await this.proposeBot(ASSISTANT_ROUTER_PAYLOADS[operation].parse(data))
      : operation === "project.propose" ? await this.proposeProject(first.owner, ASSISTANT_ROUTER_PAYLOADS[operation].parse(data))
        : operation === "settings.propose" ? await this.proposeSettings(first.owner, ASSISTANT_ROUTER_PAYLOADS[operation].parse(data).changes) : undefined;
    if (!proposal) throw new HubError("project_router_forbidden", 403);
    const events: HubEvent[] = [];
    const answer = await this.db.transaction(async () => {
      const again = await admit();
      if (again.answer) return again.answer;
      const createdAt = this.now(), id = `${ASSISTANT_MESSAGE_PREFIX}${hash([again.owner, requestId]).slice(0, 40)}`;
      await this.store.requireHistoryUnfencedInTransaction(conversationId);
      const sent = await this.store.publishBotMessageInTransaction(botId, { id, conversationId, status: "complete", version: 1,
        blocks: this.blocks({ id, title: proposal.title, text: proposal.text, created_at: createdAt }, proposal.allow) });
      if (sent.event) events.push(sent.event);
      await this.db.run(`INSERT INTO assistant_cards(id,owner_id,conversation_id,request_id,fingerprint,title,text,payload_json,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`, [id, again.owner, conversationId, requestId, fingerprint, proposal.title, proposal.text, JSON.stringify(proposal.payload), createdAt]);
      return { ok: true, card: "pending", note: "The card is in the chat. Nothing is changed or created before the owner confirms it." };
    });
    this.store.emitCommitted(events);
    this.options.cardsChanged?.(first.owner);
    return answer;
  }

  private async actor(botId: string, conversationId: string, contextMessageId: string) {
    await this.store.requireBot(botId, conversationId);
    const conversation = await this.store.conversationInTransaction(conversationId);
    const owner = conversation.ownerId;
    if (conversation.archived || conversation.type !== "direct" || conversation.botIds.length !== 1 || botId !== assistantBotId(owner))
      throw new HubError("project_router_forbidden", 403);
    await this.store.requireOwner(owner);
    const context = await this.db.get<{ author_id: string; author_type: string; bot_source_json: string | null; discussion_json: string | null; forwarded_json: string | null }>(
      `SELECT msg.author_id,msg.author_type,msg.bot_source_json,msg.discussion_json,msg.forwarded_json FROM messages msg JOIN deliveries d ON d.message_id=msg.id
      WHERE msg.id=? AND msg.conversation_id=? AND msg.status!='deleted' AND d.bot_id=? AND d.status IN ('pending','accepted')
        AND NOT EXISTS(SELECT 1 FROM message_deletions WHERE message_id=msg.id AND user_id=?)`, [contextMessageId, conversationId, botId, owner]);
    if (!context) throw new HubError("project_router_context_required", 403);
    return { owner, fromOwner: !conversation.hidden && context.author_id === owner && context.author_type === "user"
      && !context.bot_source_json && !context.discussion_json && !context.forwarded_json };
  }

  private async status(owner: string, engine?: ProjectRoleSettings["engine"]): Promise<Record<string, unknown>> {
    if (engine) {
      const catalog = await this.options.bots.engineCatalog(engine);
      return { ok: true, engine, available: catalog.available, defaultModel: catalog.defaultModel,
        models: catalog.models.slice(0, 80).map(model => ({ id: model.id, ...(model.label ? { label: model.label } : {}), efforts: model.efforts })) };
    }
    const roles = await this.options.roles.state(owner, async () => undefined);
    return this.db.serial(async () => {
      const projects = await workflowProjects(this.store, owner);
      const builtIn = new Set(projects.flatMap(project => [project.botId, project.reviewerId, ...Object.values(project.roles ?? {})]));
      const bots = await this.db.all<{ id: string; name: string; engine: string; model: string }>(`SELECT b.id,b.name,b.engine,b.model FROM bots b
        JOIN managed_bots m ON m.bot_id=b.id WHERE m.owner_id=? AND b.deleted_at IS NULL AND COALESCE(b.role,'')!='worker' ORDER BY b.rowid`, [owner]);
      return {
        ok: true,
        engines: (Object.keys(ENGINE_NAMES) as ProjectRoleSettings["engine"][]).map(id => ({ id, available: this.options.bots.engineAvailable(id) })),
        projectDefaults: roles.defaults,
        projects: projects.slice(0, 40).map(project => {
          const state = roles.projects.find(item => item.id === project.id);
          return { id: project.id, name: project.name, folders: project.folders, archived: project.archived,
            ...(state ? { differsFromDefault: { ...Object.fromEntries(Object.entries(state.posts).filter(([, post]) => post.tweaked).map(([post, value]) => [post, value.settings])),
              ...(state.approvalTweaked ? { approval: state.approval } : {}) } } : {}) };
        }),
        bots: bots.filter(bot => !builtIn.has(bot.id) && bot.id !== assistantBotId(owner)).slice(0, 60),
        recentCards: await this.db.all("SELECT title,state,result FROM assistant_cards WHERE owner_id=? ORDER BY created_at DESC LIMIT 8", [owner]),
      };
    });
  }

  private async proposeBot(input: ProjectBotDraft): Promise<Proposal> {
    // An executor may run any engine, like a Bot the owner makes by hand.
    const [settings] = await this.options.check([{ role: "executor", settings: { engine: input.engine, model: input.model, effort: input.effort } }]);
    const draft = projectBotDraftSchema.parse({ ...input, ...settings });
    return { payload: { kind: "bot", draft }, title: `创建 Bot：${draft.name}`, allow: "创建", text: [
      `- 名称：${plain(draft.name)}`,
      `- 引擎：${describe(draft)}`,
      draft.permission === "bypass" ? "- 权限：**⚠️ 完全访问**。它运行命令、改文件都不会先问你。" : "- 权限：普通，需要批准的操作会先问你",
      draft.persona ? `\n职责和长期规则：\n\n${quoted(draft.persona)}` : "- 职责：没有写",
    ].join("\n") };
  }

  private async proposeProject(owner: string, input: { name: string; folders: string[] }): Promise<Proposal> {
    const { defaults } = await this.options.roles.state(owner, async () => undefined);
    if (!defaults) throw new HubError("project_roles_not_set", 409);
    const folders = await Promise.all(input.folders.map(resolveExistingWorkspaceDirectory));
    return { payload: { kind: "project", name: input.name, folders }, title: `创建工程：${input.name}`, allow: "创建", text: [
      `- 名称：${plain(input.name)}`,
      `- 工作文件夹：${plain(folders[0]!)}`,
      ...folders.slice(1).map(folder => `- 参考文件夹：${plain(folder)}`),
      `- Bot：按默认设置，SuperAgent 用 ${describe(defaults.posts.sa)}，通用执行用 ${describe(defaults.posts.executor)}`,
    ].join("\n") };
  }

  private async proposeSettings(owner: string, input: AssistantSettingChange[]): Promise<Proposal> {
    const state = await this.options.roles.state(owner, async () => undefined);
    if (!state.defaults) throw new HubError("project_roles_not_set", 409);
    const changes: StoredChange[] = [], lines: string[] = [], seen = new Set<string>();
    for (const change of input) {
      const post = change.target === "post" ? change.post : undefined, { projectId } = change;
      const key = `${projectId ?? ""}:${post ?? "approval"}`;
      if (seen.has(key)) throw new HubError("assistant_change_duplicate", 400);
      seen.add(key);
      const project = projectId ? state.projects.find(item => item.id === projectId) : undefined;
      if (projectId && !project) throw new HubError("project_not_found", 404);
      const place = `${project ? `工程 ${plain(project.name)}` : "默认（没有单独设置的工程都会跟着变）"} · ${post ? POST_NAMES[post] : "审批规则"}`;
      if (change.target === "post") {
        const current = project ? project.posts[change.post].settings : state.defaults.posts[change.post];
        const before = currentValue(state, { target: "post", post: change.post, projectId }) as ProjectRoleSettings | null;
        if (!change.settings && !project) throw new HubError("assistant_default_required", 400);
        const { settings } = change;
        const engineKept = settings?.engine === current.engine;
        const model = settings?.model ?? (engineKept ? current.model : "");
        const after = settings && projectRoleSettingsSchema.parse((await this.options.check([{ role: change.post, settings: {
          engine: settings.engine, model, effort: settings.effort ?? (engineKept && model === current.model ? current.effort : ""),
        } }]))[0]);
        if (sameSettings(before, after)) continue;
        changes.push({ target: "post", post: change.post, ...(projectId ? { projectId } : {}), before, after });
        lines.push(`- ${place}\n  - 现在：${describe(current)}\n  - 改为：${after ? describe(after) : `跟随默认（${describe(state.defaults.posts[change.post])}）`}`);
      } else {
        const current = project ? project.approval : state.defaults.approval;
        const before = currentValue(state, { target: "approval", projectId }) as ProjectApproval | null;
        if (!change.approval && !project) throw new HubError("assistant_default_required", 400);
        const after = change.approval && projectApprovalSchema.parse({ mode: change.approval.mode, policy: change.approval.policy ?? current.policy });
        if (sameApproval(before, after)) continue;
        changes.push({ target: "approval", ...(projectId ? { projectId } : {}), before, after });
        const next = after ?? state.defaults.approval;
        lines.push(`- ${place}\n  - 现在：${APPROVAL_MODES[current.mode]}\n  - 改为：${after ? "" : "跟随默认，"}${APPROVAL_MODES[next.mode]}`
          + (next.policy === current.policy ? "" : next.policy ? `\n\n新的审批规则全文：\n\n${quoted(next.policy)}\n` : "\n  - 清空补充的审批规则"));
      }
    }
    if (!changes.length) throw new HubError("assistant_change_empty", 409);
    return { payload: { kind: "settings", changes }, title: changes.length === 1 ? "修改设置" : `修改 ${changes.length} 项设置`, allow: "确认修改", text: lines.join("\n") };
  }

  private blocks(card: Pick<CardRow, "id" | "title" | "text" | "created_at">, allow?: string): Block[] {
    // The inbox shows only the first 4000 characters.
    const text = card.text.length > 3900 ? `内容较长，请在助理的对话里看完全文再确认。\n\n${card.text}` : card.text;
    return ledgerCard({ requestId: card.id.slice("msg_".length), title: card.title, text, ...(allow ? { allow } : {}), deny: "不要", createdAt: card.created_at });
  }

  private async close(card: CardRow, outcome: string, events: HubEvent[], deviceId?: string | null) {
    const message = await this.store.queuedMessageInTransaction(card.id);
    if (message.status === "deleted") return;
    events.push(await this.store.updateQueuedMessageInTransaction({ ...message, version: message.version + 1,
      blocks: closedLedgerCard(this.blocks(card), outcome, "answered", this.now(), deviceId ?? undefined) }));
  }

  /** The owner's click. The caller holds db.transaction, has verified the deciding device, and calls execute() after the commit. */
  async decideCardInTransaction(input: { cardId: string; requestId: string; allow: boolean; actor: { userId: string; deviceId?: string }; events: HubEvent[] }): Promise<void> {
    const { cardId, requestId, allow, actor, events } = input;
    await this.store.requireOwner(actor.userId);
    const card = await this.db.get<CardRow>("SELECT * FROM assistant_cards WHERE id=? AND owner_id=? AND state='pending'", [cardId, actor.userId]);
    if (!card || requestId !== cardId.slice("msg_".length)) throw new HubError("project_approval_stale", 409);
    await this.db.run("UPDATE assistant_cards SET state=?,device_id=? WHERE id=?", [allow ? "accepted" : "denied", actor.deviceId ?? null, cardId]);
    await this.close(card, allow ? "已确认，正在处理…" : "没有同意", events, actor.deviceId);
  }

  /** Does what an accepted card says. Safe to repeat: after a Host restart it continues where it stopped. */
  execute(cardId: string): Promise<void> {
    const running = this.executing.get(cardId);
    if (running) return running;
    const run = this.runCard(cardId).finally(() => { this.executing.delete(cardId); });
    this.executing.set(cardId, run);
    return run;
  }

  private async runCard(cardId: string) {
    const card = await this.db.serial(() => this.db.get<CardRow>("SELECT * FROM assistant_cards WHERE id=? AND state='accepted'", [cardId]));
    if (!card) return;
    let state: CardRow["state"] = "done", result: string;
    try { result = await this.perform(card, payloadSchema.parse(JSON.parse(card.payload_json))); }
    catch (error) { state = "failed"; result = `没有办成。${failureText(error)}`; }
    const events: HubEvent[] = [];
    await this.db.transaction(async () => {
      await this.db.run("UPDATE assistant_cards SET state=?,result=? WHERE id=? AND state='accepted'", [state, result, cardId]);
      await this.close(card, result, events, card.device_id);
    });
    this.store.emitCommitted(events);
  }

  private async perform(card: CardRow, payload: Payload): Promise<string> {
    const owner = card.owner_id, action: OwnerAction = { deviceId: card.device_id ?? undefined, botProvenance: false };
    const allowed = () => this.authorize(owner, action);
    const requestId = `asst_${hash(card.id).slice(0, 40)}`;
    if (payload.kind === "bot") {
      const { persona, ...settings } = payload.draft;
      const bot = await this.options.bots.create(owner, { requestId, ...settings, workspace: "" }, allowed);
      if (persona) await withBotInstructions(path.join(this.options.stateDir, "bots", bot.id), async (file, document) => {
        if (!document.trim()) await writeBotInstructions(file, replaceBotPersona(document, persona));
      });
      return "已创建，可以在 Bot 页找到它。";
    }
    if (payload.kind === "project") {
      await this.options.createProject(owner, { requestId, name: payload.name, folders: payload.folders }, allowed);
      return "工程已创建，可以在工程列表里打开它。";
    }
    let applied = 0;
    try {
      for (const change of payload.changes) { await this.applyChange(owner, change, allowed, action); applied++; }
    } catch (error) {
      if (!applied) throw error;
      throw new HubError(`前 ${applied} 项已经改好，后面的没有改：${failureText(error)}`, 409);
    }
    return "已修改。";
  }

  private async applyChange(owner: string, change: StoredChange, allowed: TransactionGuard, action: OwnerAction) {
    const state = await this.options.roles.state(owner, allowed);
    const current = currentValue(state, change);
    const same = (value: ProjectRoleSettings | ProjectApproval | null) => change.target === "post"
      ? sameSettings(current as ProjectRoleSettings | null, value as ProjectRoleSettings | null)
      : sameApproval(current as ProjectApproval | null, value as ProjectApproval | null);
    if (same(change.after)) return;
    // The card showed the owner another starting point.
    if (!same(change.before)) throw new HubError("assistant_change_stale", 409);
    const { revision } = state, { projectId } = change;
    const command: ProjectRolesCommand = change.target === "post"
      ? projectId ? { action: "tweak", revision, projectId, post: change.post, settings: change.after } : { action: "default", revision, post: change.post, settings: change.after! }
      : projectId ? { action: "tweak-approval", revision, projectId, approval: change.after } : { action: "default-approval", revision, approval: change.after! };
    await this.options.roles.command(owner, command, allowed, action);
  }
}

/** What is stored in this place: the default, or a project's own setting (null when it follows the default). */
function currentValue(state: ProjectRolesState, change: { target: "post"; post: ProjectPost; projectId?: string } | { target: "approval"; projectId?: string }) {
  if (!state.defaults) throw new HubError("project_roles_not_set", 409);
  if (!change.projectId) return change.target === "post" ? state.defaults.posts[change.post] : state.defaults.approval;
  const project = state.projects.find(item => item.id === change.projectId);
  if (!project) throw new HubError("project_not_found", 404);
  if (change.target === "approval") return project.approvalTweaked ? project.approval : null;
  return project.posts[change.post].tweaked ? project.posts[change.post].settings : null;
}
