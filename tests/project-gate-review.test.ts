import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectBotCommandSchema, type Project } from "../src/client-protocol/projects.js";
import { projectTurnInstructions } from "../src/gateway/agent-instructions.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { PROJECT_FRAMEWORK_PERSONAS } from "../src/hub/project-framework-personas.js";
import { HubServer } from "../src/hub/server.js";
import { botInstructionsPath } from "../src/runtime/bot-instructions.js";
import { readValidatedConfigFile, type InstanceEngine } from "../src/state/instance-config.js";
import { currentPermission, defaultPermission } from "../src/state/permission-options.js";

const guard = async () => {};
let root: string, workspace: string, stateDir: string;
let hub: HubServer | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-gate-review-"));
  workspace = path.join(root, "work");
  stateDir = path.join(root, "host");
  await mkdir(workspace);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({
    id, available: true, answered: true, readAt: Date.now(), defaultModel: "", defaultEffort: "",
    models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ],
    catalogStatus: "ready",
  }));
  const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
  await runHostCli(["init", "--name", "Gate Test Host", "--state-dir", stateDir, "--json"]);
  quiet.mockRestore();
  const workflows = HubServer.prototype as unknown as { startAgentWorkflows?: () => void };
  if (typeof workflows.startAgentWorkflows === "function") vi.spyOn(workflows, "startAgentWorkflows").mockImplementation(() => {});
  hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
});

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function savedPermission(botId: string, engine: InstanceEngine) {
  const config = await readValidatedConfigFile(path.join(stateDir, "bots", botId, "config.json"), { forExecution: true });
  return currentPermission(engine, config);
}

it("creates new project built-in Bots on deepseek while keeping executor, reviewer and default workers normal", async () => {
  const engines: InstanceEngine[] = ["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp"];
  const manager = hub!["botManager"]!;
  for (const engine of engines) {
    const project = await hub!.projects.create("owner", { requestId: `sa_${engine}`, name: `Proj ${engine}`, engine, folders: [workspace] }, manager, guard);
    expect(project.framework).toBe("source-v1");
    const saConfig = await readValidatedConfigFile(path.join(stateDir, "bots", project.botId, "config.json"), { forExecution: true });
    expect(saConfig).toMatchObject({ engine: "deepseek", model: "deepseek-v4.1-flash" });
    expect(await savedPermission(project.botId, "deepseek")).toBe("bypass");
    expect(defaultPermission(engine)).toBe(engine === "kimi" ? "full-auto" : "bypass");

    expect(project.approvalMode).toBe("auto");
    expect(project.approvalBotId).toBeTruthy();
    expect(project.approvalBotId).not.toBe(project.botId);
    expect(project.workers).toEqual([{ id: project.approvalBotId, name: "审批员", approval: false }]);
    const reviewerConfig = await readValidatedConfigFile(path.join(stateDir, "bots", project.approvalBotId!, "config.json"), { forExecution: true });
    expect(reviewerConfig).toMatchObject({ engine: "deepseek", model: "deepseek-v4.1-flash" });
    expect(await savedPermission(project.approvalBotId!, "deepseek")).toBe("normal");
    const reviewerInstructions = await readFile(botInstructionsPath(path.join(stateDir, "bots", project.approvalBotId!)), "utf8");
    expect(reviewerInstructions).toMatch(/You may run read-only checks only; never modify anything/i);

    const saInstructions = await readFile(botInstructionsPath(path.join(stateDir, "bots", project.botId)), "utf8");
    expect(saInstructions).toContain(PROJECT_FRAMEWORK_PERSONAS.sa);
    expect(saInstructions).toContain("app_project");
    expect(saInstructions).toContain("不改写、不总结");
    const turnGuide = projectTurnInstructions(project, project.conversationId);
    expect(turnGuide).toMatch(/tarobot projects bots.*--from FILE.*settings\.permission.*"bypass".*"normal".*approval reviewer/i);
    expect(turnGuide).toContain("Never approve, reject, or click approvals on behalf of the owner.");

    // Idempotent project creation retry does not duplicate workers or change IDs.
    const retried = await hub!.projects.create("owner", { requestId: `sa_${engine}`, name: `Proj ${engine}`, engine, folders: [workspace] }, manager, guard);
    expect(retried).toEqual(project);
  }

  const codexProject = (await hub!.projects.list("owner", guard)).items.find(item => item.engine === "codex")!;
  const executorId = await hub!.projects.executor("owner", codexProject, manager, guard);
  expect(await savedPermission(executorId, "codex")).toBe("normal");

  const defaultWorker = await hub!.projects.worker("owner", await hub!.projects.get("owner", codexProject.id, guard),
    projectBotCommandSchema.parse({ action: "create", requestId: "w_default", name: "DefaultWorker", approval: false }), manager, guard);
  const defaultWorkerId = defaultWorker.workers!.find(item => item.name === "DefaultWorker")!.id;
  expect(await savedPermission(defaultWorkerId, "codex")).toBe("normal");

  const bypassWorker = await hub!.projects.worker("owner", defaultWorker,
    projectBotCommandSchema.parse({ action: "create", requestId: "w_bypass", name: "BypassWorker", approval: false,
      settings: { engine: "codex", model: "", effort: "", permission: "bypass" } }), manager, guard);
  const bypassWorkerId = bypassWorker.workers!.find(item => item.name === "BypassWorker")!.id;
  expect(await savedPermission(bypassWorkerId, "codex")).toBe("bypass");
}, 120_000);

it("leaves pre-existing saved projects without an auto-provisioned reviewer untouched", async () => {
  const manager = hub!["botManager"]!;
  const created = await hub!.projects.create("owner", { requestId: "legacy_seed", name: "Legacy", engine: "codex", folders: [workspace] }, manager, guard);
  const legacy: Project = { ...created, workers: undefined, approvalBotId: undefined, approvalMode: undefined };
  await hub!.store.db.run("UPDATE meta SET value=? WHERE key GLOB ?", [JSON.stringify(legacy), `*:${created.id}`]);
  const loaded = await hub!.projects.get("owner", created.id, guard);
  expect(loaded.approvalBotId).toBeUndefined();
  expect(loaded.approvalMode).toBeUndefined();
  expect(loaded.workers).toBeUndefined();
});

