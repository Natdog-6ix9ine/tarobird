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
import { BotManager } from "../src/hub/bot-manager.js";
import { loanSourceWorker, projectDraftCatalog, projectHasExecutionWorker } from "../src/hub/projects.js";
import { PROJECT_FRAMEWORK_PERSONAS, projectFrameworkPersonas, projectTaskRules } from "../src/hub/project-framework-personas.js";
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

const request = (requestId: string, name = "Framework", engine: CreateProject["engine"] = "deepseek", bots?: CreateProject["bots"]): CreateProject =>
  ({ requestId, name, engine, folders: [workspace], ...(bots ? { bots } : {}) });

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
    requestId: "contract", name: "Contract", engine: "claude", folders: [workspace], bots: { executor: { engine: "codex" } },
  });
  expect(parsed.bots?.executor).toEqual({ engine: "codex", model: "", effort: "" });
  expect(parsed.bots?.sa).toBeUndefined();
  expect(createProjectSchema.safeParse({
    requestId: "contract", name: "Contract", engine: "claude", folders: [workspace], bots: { unknown: { engine: "claude" } },
  }).success).toBe(false);
  expect(createProjectSchema.safeParse({
    requestId: "contract", name: "Contract", engine: "claude", folders: [workspace], bots: { sa: { engine: "claude", extra: true } },
  }).success).toBe(false);
});

it("creates a source framework project with deepseek built-in Bots, roles and Chinese personas", async () => {
  const manager = hub!["botManager"]!;
  const project = await hub!.projects.create("owner", request("roles_project"), manager, guard);
  const projectId = project.id;
  expect(project.framework).toBe("source-v1");
  expect(project.roles).toEqual({
    planning: botIdFor("owner", `planning_${projectId}`),
    requirement: botIdFor("owner", `requirement_${projectId}`),
    executor: botIdFor("owner", `executor_${projectId}`),
    creator: botIdFor("owner", `creator_${projectId}`),
  });
  // Only the reviewer is a workflow worker; role Bots live in `roles`, not `workers`.
  expect(project.workers).toEqual([{ id: project.approvalBotId, name: "审批员", approval: false }]);
  expect(projectSchema.safeParse({ ...project, bots: { executor: { engine: "deepseek", model: "", effort: "" } } }).success).toBe(false);
  expect(catalogCalls.filter(call => call.id === "deepseek")).toHaveLength(1);
  expect(catalogCalls.filter(call => call.id === "deepseek")[0]!.request).toMatchObject({ refresh: true });

  const bots = await hub!.store.bots("owner");
  expect(bots).toHaveLength(6);
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const expected = new Map<string, string>([
    [project.botId, `${project.name} · SuperAgent`],
    [project.approvalBotId!, "审批员"],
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
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).toContain("绝不合并、推送");
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).toContain("没有验证");
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).toContain("sandbox_permissions: danger-full-access");
  expect(PROJECT_FRAMEWORK_PERSONAS.creator).toContain("绝不直接创建");
  expect(PROJECT_FRAMEWORK_PERSONAS.creator).toContain('"engine":"deepseek","model":"natdog/deepseek-v4.1-flash"');

  // Retrying the same request returns the stored project unchanged and reads nothing more.
  const beforeRetry = catalogCalls.length;
  const retried = await hub!.projects.create("owner", request("roles_project"), manager, guard);
  expect(retried).toEqual(project);
  expect(catalogCalls).toHaveLength(beforeRetry);
  expect(await hub!.store.bots("owner")).toHaveLength(6);
  // Reusing a requestId with other role bots is a conflict, not a silent retry.
  await expect(hub!.projects.create("owner", request("roles_project", "Framework", "deepseek", {
    executor: { engine: "codex", model: "", effort: "" },
  }), manager, guard)).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
  expect(await hub!.store.bots("owner")).toHaveLength(6);
});

it("creates a Claude project with six Claude Bots, role permissions and Claude personas", async () => {
  const manager = hub!["botManager"]!;
  const project = await hub!.projects.create("owner", request("claude_project", "Claude Project", "claude"), manager, guard);
  const bots = await hub!.store.bots("owner");
  expect(bots).toHaveLength(6);
  for (const bot of bots) expect(bot).toMatchObject({ engine: "claude", model: "" });
  expect(catalogCalls).toEqual([]);
  const rolePermissions = await Promise.all([
    ["sa", project.botId], ["reviewer", project.approvalBotId!], ["planning", project.roles!.planning],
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
  const personas = projectFrameworkPersonas({ engine: "claude", model: "" });
  expect(personas.creator).toContain('"engine":"claude","model":""');
  expect(personas.creator).toContain('"permission":"normal"');
  expect(personas.executor).toContain("运行命令需要批准");
  expect(personas.executor).toContain("不带管道、重定向或连接符");
  expect(personas.executor).toContain("不要尝试绕过或规避拒绝");
  expect(personas.executor).not.toContain("sandbox_permissions");
  expect(await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.executor)), "utf8")).toContain(personas.executor);
  expect(await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.creator)), "utf8")).toContain(personas.creator);
});

it("creates mixed engines per role and reads each needed catalogue once", async () => {
  const manager = hub!["botManager"]!;
  const project = await hub!.projects.create("owner", request("mixed_project", "Mixed", "claude", {
    reviewer: { engine: "deepseek", model: "", effort: "" },
    planning: { engine: "claude", model: "claude-opus-5-5[1m]", effort: "high" },
    requirement: { engine: "claude", model: "", effort: "" },
    executor: { engine: "codex", model: "", effort: "" },
    creator: { engine: "claude", model: "", effort: "" },
  }), manager, guard);
  const bots = await hub!.store.bots("owner");
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  expect(byId.get(project.botId)).toMatchObject({ engine: "claude", model: "" });
  expect(byId.get(project.approvalBotId!)).toMatchObject({ engine: "deepseek", model: "natdog/deepseek-v4.1-flash" });
  expect(byId.get(project.roles!.planning)).toMatchObject({ engine: "claude", model: "claude-opus-5-5[1m]", effort: "high" });
  expect(byId.get(project.roles!.requirement)).toMatchObject({ engine: "claude", model: "" });
  expect(byId.get(project.roles!.executor)).toMatchObject({ engine: "codex", model: "" });
  expect(byId.get(project.roles!.creator)).toMatchObject({ engine: "claude", model: "" });
  expect(catalogCalls.filter(call => call.id === "deepseek")).toHaveLength(1);
  expect(catalogCalls.filter(call => call.id === "claude")).toHaveLength(1);
  expect(catalogCalls.filter(call => call.id === "codex")).toHaveLength(0);
  const permissions = await Promise.all(Object.entries({
    sa: project.botId, reviewer: project.approvalBotId!, planning: project.roles!.planning,
    requirement: project.roles!.requirement, executor: project.roles!.executor, creator: project.roles!.creator,
  }).map(async ([role, id]) => [role, JSON.parse((await hub!.store.db.get<{ specification_json: string }>(
    "SELECT specification_json FROM managed_bots WHERE bot_id=?", [id],
  ))!.specification_json).permission]));
  expect(Object.fromEntries(permissions)).toEqual({
    sa: "bypass", reviewer: "normal", planning: "normal", requirement: "normal", executor: "normal", creator: "normal",
  });
  const creatorPersona = await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.creator)), "utf8");
  expect(creatorPersona).toContain('"engine":"codex","model":""');
  const executorPersona = await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.executor)), "utf8");
  expect(executorPersona).toContain("申请在沙箱外把同一条命令原样重跑一次");
  expect(executorPersona).not.toContain("sandbox_permissions");
  expect(executorPersona).not.toContain("运行命令需要批准");
});

it("refuses codex as SuperAgent before creating anything", async () => {
  const manager = hub!["botManager"]!;
  const projectId = `prj_${hash(["owner", "codex_sa"]).slice(0, 32)}`;
  await expect(hub!.projects.create("owner", request("codex_sa", "Codex SA", "codex"), manager, guard))
    .rejects.toMatchObject({ code: "project_role_engine_unsupported", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
  expect((await hub!.store.db.get<{ count: number }>("SELECT count(*) AS count FROM managed_bots"))?.count).toBe(0);
  await expect(access(path.join(stateDir, "projects", projectId))).rejects.toThrow();
  expect(catalogCalls).toEqual([]);
  // A per-role override cannot unlock a locked role either.
  await expect(hub!.projects.create("owner", request("codex_sa_override", "Codex SA Override", "claude", {
    sa: { engine: "codex", model: "", effort: "" },
  }), manager, guard)).rejects.toMatchObject({ code: "project_role_engine_unsupported", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
  // Creator is not locked, but SA and reviewer still must be deepseek or claude.
  await expect(hub!.projects.create("owner", request("kimi_reviewer", "Kimi Reviewer", "claude", {
    reviewer: { engine: "kimi", model: "", effort: "" },
  }), manager, guard)).rejects.toMatchObject({ code: "project_role_engine_unsupported", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
});

it("allows codex as executor with the normal permission", async () => {
  const manager = hub!["botManager"]!;
  const project = await hub!.projects.create("owner", request("codex_executor", "Codex Executor", "claude", {
    executor: { engine: "codex", model: "", effort: "high" },
  }), manager, guard);
  const executor = await hub!.store.db.get<{ specification_json: string }>(
    "SELECT specification_json FROM managed_bots WHERE bot_id=?", [project.roles!.executor],
  );
  expect(JSON.parse(executor!.specification_json)).toMatchObject({ engine: "codex", model: "", effort: "high", permission: "normal" });
  expect(await readFile(botInstructionsPath(path.join(stateDir, "bots", project.roles!.creator)), "utf8"))
    .toContain('"engine":"codex","model":""');
});

it("validates catalogue and explicit models before creating anything", async () => {
  const manager = hub!["botManager"]!;
  const explicit = request("missing_model", "Missing Model", "claude", {
    executor: { engine: "deepseek", model: "natdog/missing-model", effort: "" },
  });
  await expect(hub!.projects.create("owner", explicit, manager, guard))
    .rejects.toMatchObject({ code: "model_unavailable", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);
  expect((await hub!.store.db.get<{ count: number }>("SELECT count(*) AS count FROM managed_bots"))?.count).toBe(0);

  const missingClaude = request("missing_claude", "Missing Claude", "claude", {
    planning: { engine: "claude", model: "claude-not-there", effort: "" },
  });
  await expect(hub!.projects.create("owner", missingClaude, manager, guard))
    .rejects.toMatchObject({ code: "model_unavailable", status: 409 });
  expect(await hub!.store.bots("owner")).toEqual([]);

  catalogUnavailable = true;
  try {
    await expect(hub!.projects.create("owner", request("no_catalog", "No Catalog", "deepseek"), manager, guard))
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
    await expect(hub!.projects.create("owner", input, manager, guard)).rejects.toThrow("interrupted");
    spy.mockRestore();
    const project = await hub!.projects.create("owner", input, manager, guard);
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

it("returns an old stored project for its original raw request fingerprint", async () => {
  const requestId = "legacy_request";
  const id = `prj_${hash(["owner", requestId]).slice(0, 32)}`;
  const legacy: Project = {
    id, name: "Legacy", engine: "codex", folders: [workspace], memory: path.join(stateDir, "projects", id, "memory"),
    botId: "sa_legacy", conversationId: "chat_legacy", pinned: false, archived: false, createdAt: 1,
    workers: [{ id: "reviewer_legacy", name: "审批员", approval: false }], approvalBotId: "reviewer_legacy",
  };
  const raw = { requestId, name: "Legacy", engine: "codex", folders: [workspace] };
  await hub!.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)",
    [`projects:v1:${hash("owner")}:${id}`, JSON.stringify({ ...legacy, autoExecute: false })]);
  await hub!.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`project-request:${id}`, hash(raw)]);
  const previous = await hub!.projects.create("owner", raw as never, hub!["botManager"]!, guard);
  expect(previous).toEqual({ ...legacy, autoExecute: false });
  expect(await hub!.store.bots("owner")).toEqual([]);
});

it("does not offer role Bots for reuse or lending in other projects", async () => {
  const manager = hub!["botManager"]!;
  const source = await hub!.projects.create("owner", request("role_source", "Source"), manager, guard);
  const target = await hub!.projects.create("owner", request("role_target", "Target"), manager, guard);
  const general = await manager.create("owner", { requestId: "general_bot", name: "通用助手", engine: "deepseek",
    model: "natdog/deepseek-v4.1-flash", effort: "", permission: "normal", workspace: "" }, guard);
  const roleIds = [
    ...Object.values(source.roles!),
    ...Object.values(target.roles!),
  ];
  expect(new Set(roleIds).size).toBe(8);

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
    action: "share", botId: source.roles!.executor, borrowable: true,
  }), manager, guard)).rejects.toMatchObject({ status: 403 });
  await expect(hub!.projects.worker("owner", source, projectBotCommandSchema.parse({
    action: "reuse", botId: source.roles!.planning, approval: false,
  }), manager, guard)).rejects.toMatchObject({ code: "project_bot_not_found", status: 404 });
});

it("fails before creating any Bot when deepseek is unavailable on the Host", async () => {
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(false);
  await expect(hub!.projects.create("owner", request("no_deepseek", "No DeepSeek"), hub!["botManager"]!, guard))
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
  const project = await hub!.projects.create("owner", request("cold_deepseek", "Cold"), hub!["botManager"]!, guard);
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
  await hub!.projects.create("owner", request("delayed_manager", "Delayed"), fake as never, guard);
  const elapsed = performance.now() - started;
  expect(reads).toEqual(["deepseek"]);
  expect(maxActive).toBe(6);
  console.info(`delayed manager measurement: catalogue reads=${reads.length}, max concurrent creations=${maxActive}, elapsed=${Math.round(elapsed)}ms (sequential lower bound ${120 + 6 * 60}ms)`);
});

it("only appends task rules for the engine of the Bot receiving the task", () => {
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
  expect(PROJECT_FRAMEWORK_PERSONAS.executor).toContain(deepseek);
});
