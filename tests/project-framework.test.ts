import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROJECT_ROUTER_PERMISSIONS } from "../src/client-protocol/project-ledger.js";
import {
  PROJECT_BOT_ROLES, PROJECT_LOCKED_ENGINES, createProjectSchema, projectBotCommandSchema, projectRoleAllowsEngine, projectSchema,
  type CreateProject, type Project,
} from "../src/client-protocol/projects.js";
import { DEFAULT_PROJECT_APPROVAL, type ProjectRoleDefaults, type ProjectTweaks } from "../src/client-protocol/project-roles.js";
import type { ProjectRoleSettings } from "../src/client-protocol/project-role-settings.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { loanSourceWorker, projectDraftCatalog, projectHasExecutionWorker } from "../src/hub/projects.js";
import { PROJECT_FRAMEWORK_PERSONAS, projectCreatorExample, projectFrameworkPersonas, projectTaskRules } from "../src/hub/project-framework-personas.js";
import { HubServer } from "../src/hub/server.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { botInstructionsPath } from "../src/runtime/bot-instructions.js";

const guard = async () => {};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const frameworkHash = (owner: string, requestId: string) =>
  `client_${createHash("sha256").update(`${owner}:${requestId}`).digest("hex").slice(0, 24)}`;
const botIdFor = (owner: string, requestId: string) => frameworkHash(owner, requestId);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
let root: string, workspace: string, stateDir: string;
let hub: HubServer | undefined;
let catalogCalls: { id: string; request: { refresh?: boolean; after?: number } }[];
let catalogUnavailable: boolean;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-framework-"));
  workspace = path.join(root, "work");
  stateDir = path.join(root, "host");
  await mkdir(workspace);
  catalogCalls = [];
  catalogUnavailable = false;
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async (id, _workspace, request = {}) => {
    catalogCalls.push({ id, request });
    const models = id === "deepseek"
      ? [
        { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
        { id: "natdog/deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
      ]
      : id === "claude"
        ? [{ id: "claude-opus-5-5[1m]", label: "Opus", efforts: ["", "high", "xhigh"] }]
        : [{ id: "gpt-6-astra", label: "Astra", efforts: ["", "high", "xhigh"] }];
    return {
      id, available: true, answered: true, readAt: Date.now(), defaultModel: "", defaultEffort: "",
      models, catalogStatus: catalogUnavailable && id === "deepseek" ? "unavailable" : "ready",
    };
  });
  const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
  await runHostCli(["init", "--name", "Framework Test Host", "--state-dir", stateDir, "--json"]);
  quiet.mockRestore();
  hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
});

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const roleSettings = (engine: ProjectRoleSettings["engine"], model = "", effort: ProjectRoleSettings["effort"] = ""): ProjectRoleSettings =>
  ({ engine, model, effort });
const projectDefaults = (
  engine: ProjectRoleSettings["engine"] = "deepseek",
  posts: Partial<ProjectRoleDefaults["posts"]> = {},
  approval: ProjectRoleDefaults["approval"] = DEFAULT_PROJECT_APPROVAL,
): ProjectRoleDefaults => ({
  posts: { sa: roleSettings(engine), planning: roleSettings(engine), requirement: roleSettings(engine),
    executor: roleSettings(engine), reviewer: roleSettings(engine), ...posts },
  approval,
});
const request = (requestId: string, name = "Framework", tweaks?: ProjectTweaks): CreateProject =>
  ({ requestId, name, folders: [workspace], ...(tweaks ? { tweaks } : {}) });
const createProject = (input: CreateProject, defaults: ProjectRoleDefaults | null = projectDefaults(),
  manager: BotManager = hub!["botManager"]!) => hub!.projects.create("owner", input, defaults, manager, guard);

it("shares the project Bot role and locked engine contract", () => {
  expect(PROJECT_BOT_ROLES).toEqual(["sa", "reviewer", "planning", "requirement", "executor", "creator"]);
  expect(PROJECT_LOCKED_ENGINES).toEqual(["deepseek", "claude"]);
  for (const role of ["sa", "reviewer", "planning", "requirement"] as const) {
    expect(projectRoleAllowsEngine(role, "deepseek")).toBe(true);
    expect(projectRoleAllowsEngine(role, "claude")).toBe(true);
    for (const engine of ["codex", "kimi", "antigravity", "pi", "omp"]) expect(projectRoleAllowsEngine(role, engine)).toBe(false);
  }
  for (const engine of ["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp"]) {
    expect(projectRoleAllowsEngine("executor", engine)).toBe(true);
    expect(projectRoleAllowsEngine("creator", engine)).toBe(true);
  }
  const parsed = createProjectSchema.parse({
    requestId: "contract", name: "Contract", folders: [workspace], tweaks: { executor: { engine: "codex" } },
  });
  expect(parsed.tweaks?.executor).toEqual({ engine: "codex", model: "", effort: "" });
  expect(parsed.tweaks?.sa).toBeUndefined();
  expect(createProjectSchema.safeParse({
    requestId: "contract", name: "Contract", engine: "claude", folders: [workspace],
  }).success).toBe(false);
  expect(createProjectSchema.safeParse({
    requestId: "contract", name: "Contract", folders: [workspace], tweaks: { unknown: { engine: "claude" } },
  }).success).toBe(false);
  expect(createProjectSchema.safeParse({
    requestId: "contract", name: "Contract", folders: [workspace], tweaks: { sa: { engine: "claude", extra: true } },
  }).success).toBe(false);
  expect(createProjectSchema.safeParse({
    requestId: "contract", name: "Contract", folders: [workspace], tweaks: { approval: { mode: "auto", policy: "rule" } },
  }).success).toBe(true);
});

it("creates a source framework project with deepseek built-in Bots, roles and Chinese personas", async () => {
  const project = await createProject(request("roles_project"));
  const projectId = project.id;
  expect(project.framework).toBe("source-v1");
  expect(project.tweaks).toEqual({});
  expect(project.reviewerId).toBe(project.approvalBotId);
  expect(project.approvalMode).toBe("auto");
  expect(project.gateApprovalMode).toBe("auto");
  expect(project.roles).toEqual({
    planning: botIdFor("owner", `planning_${projectId}`),
    requirement: botIdFor("owner", `requirement_${projectId}`),
    executor: botIdFor("owner", `executor_${projectId}`),
    creator: botIdFor("owner", `creator_${projectId}`),
  });
  // Only the reviewer is a workflow worker; role Bots live in `roles`, not `workers`.
  expect(project.workers).toEqual([{ id: project.reviewerId, name: "审批员", approval: false }]);
  expect(projectSchema.safeParse({ ...project, bots: { executor: { engine: "deepseek", model: "", effort: "" } } }).success).toBe(false);
  expect(catalogCalls.filter(call => call.id === "deepseek")).toHaveLength(1);
  expect(catalogCalls.filter(call => call.id === "deepseek")[0]!.request).toMatchObject({ refresh: true, patient: true });

  const bots = await hub!.store.bots("owner");
  expect(bots).toHaveLength(6);
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const expected = new Map<string, string>([
    [project.botId, `${project.name} · SuperAgent`],
    [project.reviewerId!, "审批员"],
    [project.roles!.planning, "规划"],
    [project.roles!.requirement, "需求"],
    [project.roles!.executor, "通用执行"],
    [project.roles!.creator, "创建"],
  ]);
  for (const [id, name] of expected) {
    expect(byId.get(id)).toMatchObject({ name, engine: "deepseek", model: "natdog/deepseek-v4.1-flash" });
  }
  const permissions = await hub!.store.db.all<{ specification_json: string }>("SELECT specification_json FROM managed_bots");
  expect(permissions).toHaveLength(6);
  expect(permissions.map(row => JSON.parse(row.specification_json).permission).sort()).toEqual(
    ["bypass", "normal", "normal", "normal", "normal", "normal"],
  );
  for (const role of ["sa", "planning", "requirement", "executor", "creator"] as const) {
    const persona = PROJECT_FRAMEWORK_PERSONAS[role];
    const botId = role === "sa" ? project.botId : project.roles![role];
    expect(await readFile(botInstructionsPath(path.join(stateDir, "bots", botId)), "utf8")).toContain(persona);
    if (role === "sa" || role === "planning" || role === "requirement") {
      expect(persona).toContain(`${PROJECT_ROUTER_PERMISSIONS[role].join("、")}。`);
      expect(persona).toContain("app_project");
    }
  }
  expect(PROJECT_FRAMEWORK_PERSONAS.sa).toContain("status");
  expect(PROJECT_FRAMEWORK_PERSONAS.sa).toContain("不改写");
  expect(PROJECT_FRAMEWORK_PERSONAS.planning).toContain("task.dispatch");
  expect(PROJECT_FRAMEWORK_PERSONAS.planning).toContain("clarify.request");
  expect(PROJECT_FRAMEWORK_PERSONAS.requirement).toContain("question.prepare");
  expect(PROJECT_FRAMEWORK_PERSONAS.requirement).toContain("一次");
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).toContain("验收标准");
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).not.toContain("绝不合并、推送");
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).not.toContain("sandbox_permissions");
  expect(PROJECT_FRAMEWORK_PERSONAS.creator).toContain("绝不直接创建");
  expect(PROJECT_FRAMEWORK_PERSONAS.creator).not.toContain('"engine":"deepseek"');

  // Retrying the same request returns the stored project unchanged and reads nothing more.
  const beforeRetry = catalogCalls.length;
  const retried = await createProject(request("roles_project"));
  expect(retried).toEqual(project);
  expect(catalogCalls).toHaveLength(beforeRetry);
  expect(await hub!.store.bots("owner")).toHaveLength(6);
  // Reusing a requestId with other tweaks is a conflict, not a silent retry.
  await expect(createProject(request("roles_project", "Framework", {
    executor: { engine: "codex", model: "", effort: "" },
  }))).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
  expect(await hub!.store.bots("owner")).toHaveLength(6);
});

it("creates a Claude project with six Claude Bots, role permissions and Claude personas", async () => {
  const project = await createProject(request("claude_project", "Claude Project"), projectDefaults("claude"));
  const bots = await hub!.store.bots("owner");
  expect(bots).toHaveLength(6);
  for (const bot of bots) expect(bot).toMatchObject({ engine: "claude", model: "" });
  expect(catalogCalls).toEqual([]);
  const rolePermissions = await Promise.all([
    ["sa", project.botId], ["reviewer", project.reviewerId!], ["planning", project.roles!.planning],
    ["requirement", project.roles!.requirement], ["executor", project.roles!.executor], ["creator", project.roles!.creator],
  ].map(async ([role, id]) => [role, (await hub!.store.db.get<{ specification_json: string }>(
    "SELECT specification_json FROM managed_bots WHERE bot_id=?", [id],
  ))!.specification_json]));
  for (const [role, raw] of rolePermissions) {
    const spec = JSON.parse(raw) as { engine: string; model: string; permission: string; effort: string };
    expect(spec.engine).toBe("claude");
    expect(spec.model).toBe("");
    expect(spec.effort).toBe("");
    expect(spec.permission).toBe(role === "sa" ? "bypass" : role === "executor" ? "claude-accept-edits" : "normal");
  }
  const personas = projectFrameworkPersonas();
  expect(personas.creator).not.toContain('"engine":"claude"');
  expect(personas.creator).toContain("包含 name、engine、model、effort、permission、persona");
  expect(personas.executor).not.toContain("运行命令需要批准");
  expect(await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.executor)), "utf8")).toContain(personas.executor);
  expect(await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.creator)), "utf8")).toContain(personas.creator);
});

it("creates mixed engines from defaults and per-post tweaks and reads each needed catalogue once", async () => {
  const project = await createProject(request("mixed_project", "Mixed", {
    reviewer: { engine: "deepseek", model: "", effort: "" },
    planning: { engine: "claude", model: "claude-opus-5-5[1m]", effort: "high" },
    executor: { engine: "codex", model: "", effort: "" },
    approval: { mode: "suggest", policy: "只在发布前询问" },
  }), projectDefaults("claude"));
  const bots = await hub!.store.bots("owner");
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  expect(project.engine).toBe("claude");
  expect(byId.get(project.botId)).toMatchObject({ engine: "claude", model: "" });
  expect(byId.get(project.reviewerId!)).toMatchObject({ engine: "deepseek", model: "natdog/deepseek-v4.1-flash" });
  expect(byId.get(project.roles!.planning)).toMatchObject({ engine: "claude", model: "claude-opus-5-5[1m]", effort: "high" });
  expect(byId.get(project.roles!.requirement)).toMatchObject({ engine: "claude", model: "" });
  expect(byId.get(project.roles!.executor)).toMatchObject({ engine: "codex", model: "" });
  expect(byId.get(project.roles!.creator)).toMatchObject({ engine: "codex", model: "" });
  expect(project.tweaks).toEqual({
    planning: { engine: "claude", model: "claude-opus-5-5[1m]", effort: "high" },
    executor: { engine: "codex", model: "", effort: "" },
    reviewer: { engine: "deepseek", model: "natdog/deepseek-v4.1-flash", effort: "" },
    approval: { mode: "suggest", policy: "只在发布前询问" },
  });
  expect(project.approvalBotId).toBe(project.reviewerId);
  expect(project.approvalMode).toBe("suggest");
  expect(project.gateApprovalMode).toBe("suggest");
  expect(project.approvalPolicy).toBe("只在发布前询问");
  expect(catalogCalls.filter(call => call.id === "deepseek")).toHaveLength(1);
  expect(catalogCalls.filter(call => call.id === "claude")).toHaveLength(1);
  expect(catalogCalls.filter(call => call.id === "codex")).toHaveLength(0);
  const permissions = await Promise.all(Object.entries({
    sa: project.botId, reviewer: project.reviewerId!, planning: project.roles!.planning,
    requirement: project.roles!.requirement, executor: project.roles!.executor, creator: project.roles!.creator,
  }).map(async ([role, id]) => [role, JSON.parse((await hub!.store.db.get<{ specification_json: string }>(
    "SELECT specification_json FROM managed_bots WHERE bot_id=?", [id],
  ))!.specification_json).permission]));
  expect(Object.fromEntries(permissions)).toEqual({
    sa: "bypass", reviewer: "normal", planning: "normal", requirement: "normal", executor: "normal", creator: "normal",
  });
  const creatorPersona = await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.creator)), "utf8");
  expect(creatorPersona).not.toContain('"engine":"codex"');
  const executorPersona = await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.executor)), "utf8");
  expect(executorPersona).not.toContain("申请在沙箱外把同一条命令原样重跑一次");
  expect(executorPersona).not.toContain("sandbox_permissions");
});

it("keeps approval off without an approval Bot binding but still creates the built-in reviewer", async () => {
  const project = await createProject(request("approval_off", "Approval Off", {
    approval: { mode: "off", policy: "" },
  }));
  expect(project.approvalBotId).toBeUndefined();
  expect(project.approvalMode).toBeUndefined();
  expect(project.gateApprovalMode).toBeUndefined();
  expect(project.approvalPolicy).toBeUndefined();
  expect(project.reviewerId).toBe(botIdFor("owner", `reviewer_${project.id}`));
  expect(project.workers).toEqual([{ id: project.reviewerId, name: "审批员", approval: false }]);
  expect(project.tweaks).toEqual({ approval: { mode: "off", policy: "" } });
  expect(await hub!.store.bots("owner")).toHaveLength(6);
  expect((await hub!.store.bots("owner")).some(bot => bot.id === project.reviewerId)).toBe(true);
  await expect(createProject(request("approval_off", "Approval Off", {
    approval: { mode: "off", policy: "changed" },
  }))).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
});

it("refuses to create a project without role defaults", async () => {
  await expect(hub!.projects.create("owner", request("no_defaults"), null, hub!["botManager"]!, guard))
    .rejects.toMatchObject({ code: "project_roles_not_set", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
  expect(catalogCalls).toEqual([]);
});

it("refuses codex as SuperAgent before creating anything", async () => {
  const projectId = `prj_${hash(["owner", "codex_sa"]).slice(0, 32)}`;
  await expect(createProject(request("codex_sa", "Codex SA"), projectDefaults("codex")))
    .rejects.toMatchObject({ code: "project_role_engine_unsupported", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
  expect((await hub!.store.db.get<{ count: number }>("SELECT count(*) AS count FROM managed_bots"))?.count).toBe(0);
  await expect(access(path.join(stateDir, "projects", projectId))).rejects.toThrow();
  expect(catalogCalls).toEqual([]);
  // A per-post tweak cannot unlock a locked post either.
  await expect(createProject(request("codex_sa_override", "Codex SA Override", {
    sa: { engine: "codex", model: "", effort: "" },
  }), projectDefaults("claude"))).rejects.toMatchObject({ code: "project_role_engine_unsupported", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
  // Creator is not locked, but SA and reviewer still must be deepseek or claude.
  await expect(createProject(request("kimi_reviewer", "Kimi Reviewer", {
    reviewer: { engine: "kimi", model: "", effort: "" },
  }), projectDefaults("claude"))).rejects.toMatchObject({ code: "project_role_engine_unsupported", status: 409 });
  await expect(createProject(request("codex_planning", "Codex Planning", {
    planning: { engine: "codex", model: "", effort: "" },
  }), projectDefaults("claude"))).rejects.toMatchObject({ code: "project_role_engine_unsupported", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
});

it("allows codex as executor with the normal permission and uses its settings for the creator", async () => {
  const project = await createProject(request("codex_executor", "Codex Executor", {
    executor: { engine: "codex", model: "", effort: "high" },
  }), projectDefaults("claude"));
  const executor = await hub!.store.db.get<{ specification_json: string }>(
    "SELECT specification_json FROM managed_bots WHERE bot_id=?", [project.roles!.executor],
  );
  expect(JSON.parse(executor!.specification_json)).toMatchObject({ engine: "codex", model: "", effort: "high", permission: "normal" });
  const creator = await hub!.store.db.get<{ specification_json: string }>(
    "SELECT specification_json FROM managed_bots WHERE bot_id=?", [project.roles!.creator],
  );
  expect(JSON.parse(creator!.specification_json)).toMatchObject({ engine: "codex", model: "", effort: "high", permission: "normal" });
});

it("validates catalogue and explicit models before creating anything", async () => {
  const explicit = request("missing_model", "Missing Model", {
    executor: { engine: "deepseek", model: "natdog/missing-model", effort: "" },
  });
  await expect(createProject(explicit, projectDefaults("claude")))
    .rejects.toMatchObject({ code: "model_unavailable", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
  expect((await hub!.store.db.get<{ count: number }>("SELECT count(*) AS count FROM managed_bots"))?.count).toBe(0);

  const missingClaude = request("missing_claude", "Missing Claude", {
    planning: { engine: "claude", model: "claude-not-there", effort: "" },
  });
  await expect(createProject(missingClaude, projectDefaults("claude")))
    .rejects.toMatchObject({ code: "model_unavailable", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);

  catalogUnavailable = true;
  try {
    await expect(createProject(request("no_catalog", "No Catalog")))
      .rejects.toMatchObject({ code: "model_catalog_unavailable", status: 409 });
    expect(await hub!.store.bots("owner")).toEqual([]);
    expect((await hub!.store.db.get<{ count: number }>("SELECT count(*) AS count FROM managed_bots"))?.count).toBe(0);
  } finally {
    catalogUnavailable = false;
  }
});

it("resumes an interrupted creation at every Bot step without duplicates", async () => {
  const manager = hub!["botManager"]!;
  for (const [index, cut] of [1, 2, 3, 4, 5, 6].entries()) {
    const input = request(`interrupted_${cut}`, `Cut ${cut}`);
    const original = manager.create.bind(manager);
    let calls = 0, interrupted = false;
    const spy = vi.spyOn(manager, "create").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === cut && !interrupted) { interrupted = true; throw new Error("interrupted"); }
      return original(...args);
    });
    await expect(createProject(input)).rejects.toThrow("interrupted");
    spy.mockRestore();
    const project = await createProject(input);
    expect(project.framework).toBe("source-v1");
    expect(project.roles?.planning).toBeTruthy();
    expect(await hub!.store.bots("owner")).toHaveLength((index + 1) * 6);
    expect((await hub!.store.bots("owner")).filter(bot => bot.name === "规划")).toHaveLength(index + 1);
    expect((await hub!.store.bots("owner")).filter(bot => bot.name === "创建")).toHaveLength(index + 1);
  }
}, 30_000);

it("keeps old stored projects without framework or roles unchanged", async () => {
  const id = `prj_${"a".repeat(32)}`;
  const legacy: Project = {
    id, name: "Legacy", engine: "codex", folders: [workspace], memory: path.join(stateDir, "projects", id, "memory"),
    botId: "sa_legacy", conversationId: "chat_legacy", pinned: false, archived: false, createdAt: 1, executorId: "exec_legacy",
    workers: [{ id: "reviewer_legacy", name: "审批员", approval: false }], approvalBotId: "reviewer_legacy",
    gateApprovalMode: "suggest", observe: { enabled: true, intervalMinutes: 120 },
  };
  await hub!.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)",
    [`projects:v1:${hash("owner")}:${id}`, JSON.stringify(legacy)]);
  const listed = (await hub!.projects.list("owner", guard)).items.find(item => item.id === id);
  expect(listed).toEqual({ ...legacy, autoExecute: false });
  expect(listed?.framework).toBeUndefined();
  expect(listed?.roles).toBeUndefined();
  expect(projectSchema.parse(legacy)).toEqual(legacy);
  expect(projectSchema.safeParse({ ...legacy, bots: { executor: { engine: "deepseek", model: "", effort: "" } } }).success).toBe(false);
});

it("keeps the same project when the defaults changed and rejects another request under the same id", async () => {
  const input = request("stable_request", "Stable");
  const project = await createProject(input, projectDefaults("deepseek"));
  const before = catalogCalls.length;
  expect(await createProject(input, projectDefaults("claude"))).toEqual(project);
  expect(catalogCalls).toHaveLength(before);
  expect(await hub!.store.bots("owner")).toHaveLength(6);
  await expect(createProject(request("stable_request", "Changed"), projectDefaults()))
    .rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
  const otherFolder = path.join(root, "other");
  await mkdir(otherFolder);
  await expect(createProject({ requestId: "stable_request", name: "Stable", folders: [otherFolder] }, projectDefaults()))
    .rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
  await expect(createProject(request("stable_request", "Stable", {
    executor: { engine: "codex", model: "", effort: "" },
  }), projectDefaults())).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
});

it("does not offer role Bots or the built-in reviewer for reuse or lending in other projects", async () => {
  const manager = hub!["botManager"]!;
  const source = await createProject(request("role_source", "Source"));
  const target = await createProject(request("role_target", "Target"));
  const general = await manager.create("owner", { requestId: "general_bot", name: "通用助手", engine: "deepseek",
    model: "natdog/deepseek-v4.1-flash", effort: "", permission: "normal", workspace: "" }, guard);
  const roleIds = [
    ...Object.values(source.roles!),
    ...Object.values(target.roles!),
    source.reviewerId!,
    target.reviewerId!,
  ];
  expect(new Set(roleIds).size).toBe(10);

  const reusable = await hub!.projects.reusable("owner", target.id, guard);
  expect(reusable.map(item => item.id)).toContain(general.id);
  for (const roleId of roleIds) expect(reusable.some(item => item.id === roleId)).toBe(false);

  expect(projectDraftCatalog([source], source.botId, source.conversationId)?.bots).toEqual([]);
  for (const roleId of roleIds) {
    expect(projectHasExecutionWorker(source, roleId)).toBe(false);
    expect(loanSourceWorker(source, roleId)).toBeUndefined();
  }
  await expect(hub!.projects.worker("owner", source, projectBotCommandSchema.parse({
    action: "reuse", botId: source.roles!.executor, approval: false,
  }), manager, guard)).rejects.toMatchObject({ code: "project_bot_not_found", status: 404 });
  await expect(hub!.projects.worker("owner", source, projectBotCommandSchema.parse({
    action: "reuse", botId: source.reviewerId, approval: false,
  }), manager, guard)).rejects.toMatchObject({ code: "project_bot_not_found", status: 404 });
  await expect(hub!.projects.worker("owner", source, projectBotCommandSchema.parse({
    action: "share", botId: source.reviewerId, borrowable: true,
  }), manager, guard)).rejects.toMatchObject({ status: 403 });
  await expect(hub!.projects.worker("owner", source, projectBotCommandSchema.parse({
    action: "share", botId: source.roles!.executor, borrowable: true,
  }), manager, guard)).rejects.toMatchObject({ status: 403 });
  await expect(hub!.projects.worker("owner", source, projectBotCommandSchema.parse({
    action: "reuse", botId: source.roles!.planning, approval: false,
  }), manager, guard)).rejects.toMatchObject({ code: "project_bot_not_found", status: 404 });
});

it("keeps the reviewer protected from worker reuse and approval changes while approvals are off", async () => {
  const manager = hub!["botManager"]!;
  const off = await createProject(request("reviewer_off", "Reviewer Off", { approval: { mode: "off", policy: "" } }));
  const other = await createProject(request("reviewer_other", "Reviewer Other"));
  expect(off.approvalBotId).toBeUndefined();
  expect(off.reviewerId).toBeTruthy();
  expect(projectHasExecutionWorker(off, off.reviewerId!)).toBe(false);
  expect(loanSourceWorker(off, off.reviewerId!)).toBeUndefined();
  expect(projectDraftCatalog([off], off.botId, off.conversationId)?.bots).toEqual([]);
  expect((await hub!.projects.reusable("owner", other.id, guard)).some(item => item.id === off.reviewerId)).toBe(false);
  await expect(hub!.projects.worker("owner", off, projectBotCommandSchema.parse({
    action: "reuse", botId: off.reviewerId, approval: false,
  }), manager, guard)).rejects.toMatchObject({ code: "project_bot_not_found", status: 404 });
  await expect(hub!.projects.worker("owner", off, projectBotCommandSchema.parse({
    action: "share", botId: off.reviewerId, borrowable: true,
  }), manager, guard)).rejects.toMatchObject({ status: 403 });
  await expect(hub!.projects.worker("owner", off, projectBotCommandSchema.parse({
    action: "approval", botId: off.reviewerId, approval: true,
  }), manager, guard)).rejects.toMatchObject({ code: "project_reviewer_cannot_execute", status: 409 });
});

it("refuses the legacy reviewer command on projects that follow the defaults", async () => {
  const manager = hub!["botManager"]!;
  const project = await createProject(request("legacy_reviewer_command"));
  await expect(hub!.projects.worker("owner", project, projectBotCommandSchema.parse({
    action: "reviewer", botId: null, mode: "suggest",
  }), manager, guard, { deviceId: "device", botProvenance: false })).rejects.toMatchObject({ code: "project_roles_conflict", status: 409 });
});

it("fails before creating any Bot when a default engine is unavailable on the Host", async () => {
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(false);
  await expect(createProject(request("no_deepseek", "No DeepSeek")))
    .rejects.toMatchObject({ code: "bot_engine_unavailable", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
  expect((await hub!.store.db.get<{ count: number }>("SELECT count(*) AS count FROM managed_bots"))?.count).toBe(0);
});

it("reads a cold deepseek catalogue once more before refusing", async () => {
  catalogUnavailable = true;
  const read = vi.mocked(BotManager.prototype.engineCatalog).getMockImplementation()!;
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async function (this: BotManager, ...args) {
    const result = await read.apply(this, args);
    catalogUnavailable = false;
    return result;
  });
  const project = await createProject(request("cold_deepseek", "Cold"));
  expect(project.roles).toBeTruthy();
  expect(catalogCalls.filter(call => call.id === "deepseek")).toHaveLength(2);
});

it("reads one catalogue per engine and creates Bots concurrently with a delayed manager", async () => {
  const reads: string[] = [];
  let active = 0, maxActive = 0;
  const fake = {
    engineAvailable: () => true,
    engineCatalog: async (engine: string) => {
      reads.push(engine);
      await delay(120);
      return {
        id: engine, available: true, answered: true, readAt: Date.now(), defaultModel: "", defaultEffort: "", catalogStatus: "ready",
        models: [{ id: "natdog/deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] }],
      };
    },
    create: async (_owner: string, input: { requestId: string; name: string }) => {
      active += 1; maxActive = Math.max(maxActive, active);
      await delay(60);
      const id = `fake_${input.requestId}`;
      await hub!.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort,online) VALUES(?,?,?,?,?,?,?)",
        [id, input.name, "hash", "deepseek", "natdog/deepseek-v4.1-flash", "", 1]);
      active -= 1;
      return { id };
    },
  };
  const started = performance.now();
  await createProject(request("delayed_manager", "Delayed"), projectDefaults(), fake as never);
  const elapsed = performance.now() - started;
  expect(reads).toEqual(["deepseek"]);
  expect(maxActive).toBe(6);
  console.info(`delayed manager measurement: catalogue reads=${reads.length}, max concurrent creations=${maxActive}, elapsed=${Math.round(elapsed)}ms (sequential lower bound ${120 + 6 * 60}ms)`);
});

it("sends task rules and the creator example from the current settings instead of the personas", () => {
  const deepseek = projectTaskRules("deepseek");
  expect(deepseek).toContain("sandbox_permissions: danger-full-access");
  expect(deepseek).toContain("不带管道、重定向或连接符");
  const claude = projectTaskRules("claude");
  expect(claude).toContain("运行命令需要批准");
  expect(claude).toContain("不带管道、重定向或连接符");
  expect(claude).toContain("不要尝试绕过或规避拒绝");
  expect(claude).not.toContain("sandbox_permissions");
  expect(claude).not.toContain("danger-full-access");
  const codex = projectTaskRules("codex");
  expect(codex).toContain("申请在沙箱外把同一条命令原样重跑一次");
  expect(projectTaskRules("kimi")).toContain("遵循当前引擎的权限和审批方式");
  expect(codex).not.toContain("sandbox_permissions");
  expect(codex).not.toContain("运行命令需要批准");
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).not.toContain(deepseek);
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).not.toContain("sandbox_permissions");
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).not.toContain("运行命令需要批准");
  expect(PROJECT_FRAMEWORK_PERSONAS.creator).not.toContain('"engine"');
  expect(projectCreatorExample("codex", "gpt-6-astra")).toContain('"engine":"codex","model":"gpt-6-astra"');
  expect(projectCreatorExample("claude", "")).toContain('"engine":"claude","model":""');
});
