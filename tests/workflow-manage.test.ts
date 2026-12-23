import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  groupWorkflowFamilies,
  projectFlowCommandSchema,
  projectFlowSchema,
  projectFlowsSchema,
  type ProjectFlow,
} from "../src/client-protocol/projects.js";
import { projectTurnInstructions } from "../src/gateway/agent-instructions.js";
import { HOST_CLI_HELP, runHostCli } from "../src/host-cli/cli.js";
import { HostManagement } from "../src/host-cli/management.js";
import * as management from "../src/host-cli/management.js";
import * as hostPaths from "../src/host-cli/paths.js";
import * as setup from "../src/host-cli/setup.js";
import { deviceProof } from "../src/hub/auth.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages, messageHostId } from "../src/hub/bot-messages.js";
import { HubServer } from "../src/hub/server.js";

async function ownerToken(hub: HubServer) {
  const device = "manage_fixture", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, device);
  await hub.auth.approveLocalDesktop(pair.code);
  const challenge = await hub.auth.challenge(device, device, nonce, device);
  return (await hub.auth.authenticate(device, sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
}

function makeFlow(overrides: Partial<ProjectFlow> & { id: string; name: string }): ProjectFlow {
  return projectFlowSchema.parse({
    step: 1,
    total: 1,
    state: "completed",
    createdAt: 1000,
    ...overrides,
  });
}

describe("groupWorkflowFamilies", () => {
  it("groups revisions by rootId ?? id, tracks runCount and lastRunAt, and sorts most recent use first", () => {
    const olderRoot = makeFlow({ id: "flow_old", name: "旧流程", createdAt: 1000, finishedAt: 1500 });
    const familyRoot = makeFlow({
      id: "flow_fam_v1",
      name: "日报初版",
      createdAt: 1200,
      finishedAt: 1300,
      generation: 1,
      supersededBy: "flow_fam_v2",
    });
    const familyRun2 = makeFlow({
      id: "flow_fam_v2",
      rootId: "flow_fam_v1",
      parentId: "flow_fam_v1",
      name: "日报二版",
      createdAt: 2000,
      finishedAt: 2500,
      generation: 2,
      supersededBy: "flow_fam_v3",
    });
    const familyDraft3 = makeFlow({
      id: "flow_fam_v3",
      rootId: "flow_fam_v1",
      parentId: "flow_fam_v2",
      name: "日报三版",
      state: "draft",
      step: 0,
      createdAt: 3000,
      generation: 3,
    });

    const families = groupWorkflowFamilies([olderRoot, familyRoot, familyRun2, familyDraft3]);
    expect(families).toHaveLength(2);
    expect(families[0]).toMatchObject({
      id: "flow_fam_v1",
      name: "日报三版",
      runCount: 2,
      lastRunAt: 2500,
      lastActivityAt: 3000,
      archived: false,
      pinned: false,
    });
    expect(families[0]!.runs.map(item => item.id)).toEqual(["flow_fam_v3", "flow_fam_v2", "flow_fam_v1"]);
    expect(families[1]).toMatchObject({
      id: "flow_old",
      name: "旧流程",
      runCount: 1,
      lastRunAt: 1500,
    });
  });

  it("sorts pinned families first and filters archived families unless includeArchived is true", () => {
    const recent = makeFlow({ id: "flow_recent", name: "最近运行", createdAt: 5000, finishedAt: 5500 });
    const pinnedOld = makeFlow({ id: "flow_pinned", name: "常用置顶", createdAt: 1000, finishedAt: 1100, pinned: true });
    const archived = makeFlow({ id: "flow_archived", name: "历史归档", createdAt: 9000, finishedAt: 9500, archived: true });

    const visible = groupWorkflowFamilies([recent, pinnedOld, archived]);
    expect(visible.map(item => item.id)).toEqual(["flow_pinned", "flow_recent"]);

    const all = groupWorkflowFamilies([recent, pinnedOld, archived], { includeArchived: true });
    expect(all.map(item => item.id)).toEqual(["flow_pinned", "flow_recent", "flow_archived"]);
    expect(all[2]!.archived).toBe(true);
  });
});

describe("workflow archive, pin, save commands and SA cleanup guidance", () => {
  it("validates archive, unarchive, pin, unpin and save schemas strictly", () => {
    expect(projectFlowCommandSchema.safeParse({ action: "archive", runId: "flow_1" }).success).toBe(true);
    expect(projectFlowCommandSchema.safeParse({ action: "unarchive", runId: "flow_1" }).success).toBe(true);
    expect(projectFlowCommandSchema.safeParse({ action: "pin", runId: "flow_1" }).success).toBe(true);
    expect(projectFlowCommandSchema.safeParse({ action: "pin", runId: "flow_1", pinned: false }).success).toBe(true);
    expect(projectFlowCommandSchema.safeParse({ action: "unpin", runId: "flow_1" }).success).toBe(true);

    expect(projectFlowCommandSchema.safeParse({ action: "archive", runId: "" }).success).toBe(false);
    expect(projectFlowCommandSchema.safeParse({ action: "archive", runId: "flow_1", extra: true }).success).toBe(false);
    expect(projectFlowCommandSchema.safeParse({ action: "pin", runId: "flow_1", pinned: "yes" }).success).toBe(false);

    expect(projectFlowCommandSchema.safeParse({
      action: "save",
      requestId: "save_draft_1",
      name: "草稿修订",
      text: "",
      steps: [{ instruction: "整理摘要" }],
      graph: { nodes: [{ id: "n1", title: "整理", x: 0, y: 0 }], edges: [] },
    }).success).toBe(true);
  });

  it("includes SA cleanup guidance and CLI help for archive/unarchive/pin", () => {
    const projectId = "prj_0123456789abcdef0123456789abcdef";
    const guide = projectTurnInstructions({ id: projectId, name: "Demo", conversationId: "chat_1", autoExecute: true }, "chat_1", true)!;
    expect(guide).toContain("清理工作流");
    expect(guide).toMatch(/7\+ days.*run count 1/);
    expect(guide).toMatch(/ask the owner before archiving/i);
    expect(guide).toContain(`{"action":"archive","runId":"<runId>"}`);
    expect(HOST_CLI_HELP).toMatch(/projects workflows PROJECT.*\barchive\b.*\bunarchive\b.*\bpin\b/);
  });

  it("persists archive/pin flags non-destructively across a family, blocks archiving active runs, and works via CLI", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "workflow-manage-test-"));
    const workspace = path.join(root, "work");
    const stateDir = path.join(root, "hub");
    await mkdir(workspace);
    vi.spyOn(hostPaths, "resolveHostDirectory").mockImplementation(async dir => path.resolve(dir ?? stateDir));
    vi.spyOn(setup, "requireInitialized").mockResolvedValue(undefined as never);
    vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
    vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
    vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
      defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
        { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
        { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
      ] }));
    vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
    const hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
    try {
      const guard = async () => {};
      const manager = hub["botManager"]!;
      const host = messageHostId(hub.auth.publicKey);
      const created = await hub.projects.create("owner", { requestId: "p1", name: "测试工程", engine: "codex", folders: [workspace] }, manager, guard);
      const project = await hub.projects.worker("owner", created, { action: "create", requestId: "w1", name: "执行员", approval: false }, manager, guard);
      const botId = project.workers!.find(item => item.name === "执行员")!.id;

      vi.spyOn(BotMessages.prototype, "handoff").mockResolvedValue({} as never);
      const waitSpy = vi.spyOn(BotMessages.prototype, "waitHandoff").mockResolvedValue({ status: "completed", text: "V1 done" });

      const baseGraph = { layoutPreset: "free" as const, nodes: [{ id: "step_0", title: "汇总", botId, x: 0, y: 0 }], edges: [] };
      const v1 = projectFlowSchema.parse(await hub.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_v1",
        name: "周报",
        text: "生成周报",
        steps: [{ instruction: "第一版指令" }],
        graph: baseGraph,
      })));

      // Active run cannot be archived yet
      await expect(hub.agentWorkflows.projectRuns("owner", project, guard, host, { action: "archive", runId: v1.id }))
        .rejects.toMatchObject({ code: "project_workflow_active", status: 409 });

      await hub.agentWorkflows.tick();
      await hub.agentWorkflows.tick();
      const finishedV1 = projectFlowsSchema.parse(await hub.agentWorkflows.projectRuns("owner", project, guard, host)).items.find(item => item.id === v1.id)!;
      expect(finishedV1.state).toBe("completed");

      // Save an edited draft revision v2 in the same family without starting execution
      const v2 = projectFlowSchema.parse(await hub.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
        action: "save",
        requestId: "save_v2",
        name: "周报",
        text: "生成周报",
        steps: [{ instruction: "第二版草稿指令" }],
        graph: baseGraph,
        from: { runId: finishedV1.id, revision: finishedV1.revision ?? 0, mode: "edit", reuse: [] },
      })));
      expect(v2.state).toBe("draft");
      expect(v2.rootId).toBe(v1.id);
      expect(v2.generation).toBe(2);

      // Pinning and archiving via Host CLI forwards to the real Hub HTTP endpoint and applies across all revisions in the family
      const token = await ownerToken(hub);
      vi.spyOn(management, "withHostManagement").mockImplementation(async (_dir, callback) => {
        const client = {
          request: async (route: string, method = "GET", payload?: unknown) => {
            const response = await fetch(`${hub.url}${route}`, {
              method,
              headers: { authorization: `Bearer ${token}`, ...(payload ? { "content-type": "application/json" } : {}) },
              body: payload ? JSON.stringify(payload) : undefined,
            });
            const json = await response.json();
            if (!response.ok) throw new Error(json.error ?? `HTTP ${response.status}`);
            return json;
          },
        };
        return callback(new HostManagement(client as never));
      });
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const pinFile = path.join(root, "pin.json");
        await writeFile(pinFile, JSON.stringify({ action: "pin", runId: v1.id }));
        await runHostCli(["projects", "workflows", project.id, "--from", pinFile, "--state-dir", stateDir, "--json"]);
        expect(projectFlowSchema.parse(JSON.parse(String(logSpy.mock.lastCall?.[0])))).toMatchObject({ id: v2.id, pinned: true });

        const archiveFile = path.join(root, "archive.json");
        await writeFile(archiveFile, JSON.stringify({ action: "archive", runId: v2.id }));
        await runHostCli(["projects", "workflows", project.id, "--from", archiveFile, "--state-dir", stateDir, "--json"]);
        expect(projectFlowSchema.parse(JSON.parse(String(logSpy.mock.lastCall?.[0])))).toMatchObject({ id: v2.id, archived: true, pinned: true });

        const afterArchive = projectFlowsSchema.parse(await hub.agentWorkflows.projectRuns("owner", project, guard, host)).items;
        expect(afterArchive).toHaveLength(2);
        expect(afterArchive.every(item => item.archived === true && item.pinned === true)).toBe(true);
        expect(groupWorkflowFamilies(afterArchive)).toEqual([]);
        expect(groupWorkflowFamilies(afterArchive, { includeArchived: true })).toHaveLength(1);

        // Verify SQLite meta JSON stores optional archived flag for W4 catalogue queries
        const archivedRows = await hub.store.db.all<{ archived: number }>(
          "SELECT COALESCE(json_extract(value,'$.run.archived'),0) AS archived FROM meta WHERE key GLOB ?",
          [`agent-workflow:conversation:${project.conversationId}:*`],
        );
        expect(archivedRows).toEqual([{ archived: 1 }, { archived: 1 }]);

        const unarchiveFile = path.join(root, "unarchive.json");
        await writeFile(unarchiveFile, JSON.stringify({ action: "unarchive", runId: v2.id }));
        await runHostCli(["projects", "workflows", project.id, "--from", unarchiveFile, "--state-dir", stateDir, "--json"]);
        const afterUnarchive = projectFlowsSchema.parse(await hub.agentWorkflows.projectRuns("owner", project, guard, host)).items;
        expect(afterUnarchive.every(item => !item.archived && item.pinned === true)).toBe(true);
        expect(groupWorkflowFamilies(afterUnarchive)).toHaveLength(1);
      } finally {
        logSpy.mockRestore();
      }
      expect(waitSpy).toHaveBeenCalledTimes(1);
    } finally {
      await hub.close();
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  }, 40_000);
});
