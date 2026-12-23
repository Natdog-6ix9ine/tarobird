import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROJECT_ROUTER_PERMISSIONS } from "../src/client-protocol/project-ledger.js";
import { projectBotCommandSchema, projectSchema, type Project } from "../src/client-protocol/projects.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { loanSourceWorker, projectDraftCatalog, projectHasExecutionWorker } from "../src/hub/projects.js";
import { PROJECT_FRAMEWORK_PERSONAS } from "../src/hub/project-framework-personas.js";
import { HubServer } from "../src/hub/server.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { botInstructionsPath } from "../src/runtime/bot-instructions.js";

const guard = async () => {};
let root: string, workspace: string, stateDir: string;
let hub: HubServer | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-framework-"));
  workspace = path.join(root, "work");
  stateDir = path.join(root, "host");
  await mkdir(workspace);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({
    id, available: true, answered: true, readAt: Date.now(), defaultModel: "", defaultEffort: "",
    models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "natdog/deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ],
    catalogStatus: "ready",
  }));
  const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
  await runHostCli(["init", "--name", "Framework Test Host", "--state-dir", stateDir, "--json"]);
  quiet.mockRestore();
  vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
  hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
});

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const request = (requestId: string, name = "Framework") => ({ requestId, name, engine: "codex" as const, folders: [workspace] });
const botIdFor = (owner: string, requestId: string) =>
  `client_${createHash("sha256").update(`${owner}:${requestId}`).digest("hex").slice(0, 24)}`;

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
  expect(PROJECT_FRAMEWORK_PERSONAS.creator).toContain("绝不直接创建");

  // Retrying the same request returns the stored project unchanged.
  const retried = await hub!.projects.create("owner", request("roles_project"), manager, guard);
  expect(retried).toEqual(project);
  expect(await hub!.store.bots("owner")).toHaveLength(6);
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
    botId: "sa_legacy", conversationId: "chat_legacy", pinned: false, archived: false, createdAt: 1,
    workers: [{ id: "reviewer_legacy", name: "审批员", approval: false }], approvalBotId: "reviewer_legacy",
  };
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  await hub!.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)",
    [`projects:v1:${hash("owner")}:${id}`, JSON.stringify(legacy)]);
  const listed = (await hub!.projects.list("owner", guard)).items.find(item => item.id === id);
  expect(listed).toEqual({ ...legacy, autoExecute: false });
  expect(listed?.framework).toBeUndefined();
  expect(listed?.roles).toBeUndefined();
  expect(projectSchema.parse(legacy)).toEqual(legacy);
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
