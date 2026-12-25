import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { deviceProof } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { projectDraftCatalog } from "../src/hub/projects.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages, botReplyText, failedBotReply } from "../src/hub/bot-messages.js";
import { startHubControl } from "../src/hub/service.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { createProjectSchema, projectSchema } from "../src/client-protocol/projects.js";
import { DEFAULT_PROJECT_APPROVAL, type ProjectRoleDefaults } from "../src/client-protocol/project-roles.js";

const answer = vi.fn(async () => undefined);
const roleDefaults = (engine: "deepseek" | "claude" = "deepseek"): ProjectRoleDefaults => ({
  posts: {
    sa: { engine, model: "", effort: "" }, planning: { engine, model: "", effort: "" }, requirement: { engine, model: "", effort: "" },
    executor: { engine, model: "", effort: "" }, reviewer: { engine, model: "", effort: "" },
  },
  approval: DEFAULT_PROJECT_APPROVAL,
});
const createFixture = (hub: HubServer, owner: string, body: unknown, defaults: ProjectRoleDefaults | null = roleDefaults()) =>
  hub.projects.create(owner, createProjectSchema.parse(body), defaults, hub["botManager"]!, answer);

it("uses final card output, not the status header or tool logs, for routing", () => {
  const reply = botReplyText([{ type: "card", extra: { nativeRun: { phase: "done" } }, elements: [
    { type: "markdown", text: "**已完成**" }, { type: "markdown", id: "md_0", text: "ELSE\nsample" },
    { type: "collapsible", text: "过程", children: [{ type: "markdown", text: "IF" }] },
  ] }]);
  expect(reply).toBe("ELSE\nsample");
  expect(failedBotReply([{ type: "card", extra: { nativeRun: { phase: "error" } }, elements: [] }])).toBe(true);
  expect(failedBotReply([{ type: "card", extra: { nativeRun: { phase: "done" } }, elements: [] }])).toBe(false);
});

async function ownerToken(hub: HubServer) {
  const device = "project_fixture", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, device);
  await hub.auth.approveLocalDesktop(pair.code);
  const challenge = await hub.auth.challenge(device, device, nonce, device);
  return (await hub.auth.authenticate(device, sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
}

async function startProjectHub(prefix: string, options: { folders?: string[] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, "host");
  await runHostCli(["init", "--name", "Project test", "--state-dir", stateDir, "--json"]);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "natdog/deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ] }));
  const hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  const token = await ownerToken(hub);
  const call = async (suffix: string, payload?: unknown, status = 200) => {
    const response = await fetch(`${hub.url}/api/projects${suffix}`, { method: payload ? "POST" : "GET", body: JSON.stringify(payload),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  return { root, stateDir, hub, token, call, folders: options.folders };
}

it("loans only the source owner's opted-in worker and stops offering it after revocation", async () => {
  const env = await startProjectHub("project-loan-");
  const { root, hub, call } = env;
  try {
    const create = async (name: string, requestId: string) => {
      const folder = path.join(root, requestId);
      await mkdir(folder);
      return createFixture(hub, "owner", { name, requestId, folders: [folder] });
    };
    const source = await create("海棠语言组", "source"), target = await create("小满", "target");
    const sourceBots = `/${source.id}/bots`, targetBots = `/${target.id}/bots`;
    const worker = projectSchema.parse(await call(sourceBots, { action: "create", name: "翻译员", requestId: "translate", approval: false }))
      .workers!.find(item => item.name === "翻译员")!;
    const botId = worker.id;
    const share = { action: "share", botId, borrowable: true }, reuse = { action: "reuse", botId, approval: false };
    expect(worker.borrowable).toBeFalsy();
    expect(await call(targetBots)).toEqual([]);
    await call(targetBots, reuse, 403);
    await expect(hub.projects.worker("owner", source, { action: "share", botId, borrowable: true }, hub["botManager"]!, async () => {},
      { deviceId: "project_fixture", botProvenance: true })).rejects.toMatchObject({ status: 403 });
    await call(sourceBots, share);
    const loan = { projectId: source.id, projectName: source.name };
    expect(await call(targetBots)).toEqual([{ id: botId, name: worker.name, loan }]);
    await hub.store.db.run("INSERT INTO users VALUES('different_owner','Second owner','owner')");
    const guard = async () => {};
    const foreign = await createFixture(hub, "different_owner",
      { requestId: "foreign", name: "Other owner", folders: [target.folders[0]!] });
    expect(await hub.projects.reusable("different_owner", foreign.id, guard)).toEqual([]);
    await expect(hub.projects.worker("different_owner", foreign, { action: "reuse", botId, approval: false }, hub["botManager"]!, guard))
      .rejects.toMatchObject({ code: "project_bot_not_found", status: 404 });
    expect(projectSchema.parse(await call(targetBots, reuse)).workers).toContainEqual({ ...worker, loan, shared: true });
    await call(targetBots, share, 403);
    await call(sourceBots, { ...share, borrowable: false });
    await call(targetBots, reuse, 403);
    expect(projectDraftCatalog((await hub.projects.list("owner", guard)).items, target.botId, target.conversationId)?.bots).toEqual([]);
  } finally {
    await hub.close();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it("owns one project chat, respects external folders, edits settings and archives despite old paused workflow runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-hub-"));
  const folders = [path.join(root, "source"), path.join(root, "references")];
  await Promise.all(folders.map(folder => mkdir(folder)));
  await writeFile(path.join(folders[0]!, "AGENTS.md"), "preserve this file");
  const stateDir = path.join(root, "hub");
  await runHostCli(["init", "--name", "Project test", "--state-dir", stateDir, "--json"]);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
    defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "natdog/deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ] }));
  const hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    const token = await ownerToken(hub);
    const call = async (suffix: string, payload?: unknown, expected = 200) => {
      const response = await fetch(`${hub.url}/api/projects${suffix}`, { method: payload ? "POST" : "GET", body: JSON.stringify(payload), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
      const value = await response.json();
      expect(response.status, JSON.stringify(value)).toBe(expected);
      return value;
    };
    expect((await fetch(`${hub.url}/api/projects`)).ok).toBe(false);
    const defaults = roleDefaults();
    const create = (body: Record<string, unknown>) => hub.projects.create("owner", createProjectSchema.parse(body), defaults,
      hub["botManager"]!, answer);
    const input = { requestId: "create_1", folders, name: "Sample" };
    await expect(create({ ...input, requestId: "wrong_folder", folders: [stateDir] })).rejects.toMatchObject({ status: 400 });
    await expect(create({ ...input, requestId: "duplicate", folders: [folders[0], folders[0]] })).rejects.toMatchObject({ status: 400 });
    const project = projectSchema.parse(await create(input));
    expect(await create(input)).toEqual(project);
    expect(project.approvalMode).toBe("auto");
    expect(project.autoExecute).toBe(true);
    await call(`/${project.id}`, { autoExecute: "false" }, 400);
    await call(`/${project.id}`, { autoExecute: false, pinned: true }, 400);
    expect(await call(`/${project.id}`, { autoExecute: false })).toEqual({ ...project, autoExecute: false });
    expect(await create(input)).toEqual({ ...project, autoExecute: false });
    expect(project.workers).toEqual([{ id: project.approvalBotId, name: "审批员", approval: false }]);
    expect(JSON.parse(await readFile(path.join(stateDir, "bots", project.botId, "config.json"), "utf8")).approvalMode).toBe("bypass");
    expect(JSON.parse(await readFile(path.join(stateDir, "bots", project.approvalBotId!, "config.json"), "utf8")).approvalMode).toBe("normal");
    const closeControl = await startHubControl(stateDir, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
      { enrollController: controller => hub.enrollLocalController(controller) });
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      (await LocalHostClient.connect(stateDir, { enroll: true })).close();
      const settings = path.join(stateDir, "project-edit.json");
      await writeFile(settings, JSON.stringify({ autoExecute: true }));
      await runHostCli(["projects", "edit", project.id, "--from", settings, "--state-dir", stateDir, "--json"]);
      expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual(project);
      await runHostCli(["projects", "show", project.id, "--state-dir", stateDir, "--json"]);
      expect(JSON.parse(String(output.mock.lastCall?.[0]))).toMatchObject(project);
    } finally { output.mockRestore(); await closeControl(); }
    await expect(create({ ...input, name: "Changed" })).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
    expect(await call("")).toEqual({ items: [project] });
    expect(project.folders).toEqual(await Promise.all(folders.map(folder => realpath(folder))));
    expect(await readFile(path.join(folders[0]!, "AGENTS.md"), "utf8")).toBe("preserve this file");
    expect(await readdir(folders[1]!)).toEqual([]);
    expect(await readFile(path.join(project.memory, "PROJECT.md"), "utf8")).toContain("Sample");
    expect(await hub.store.conversationForMember("owner", project.conversationId)).toMatchObject({ botIds: [project.botId], workspacePath: project.folders[0] });
    const base = `/${project.id}`;
    expect(await call(base, { pinned: true })).toMatchObject({ pinned: true });
    const settings = { engine: "codex", model: "", effort: "" };
    const createWorker = { action: "create", requestId: "reviewer", name: "Reviewer", approval: true, settings };
    await call(`${base}/bots`, { ...createWorker, settings: { ...settings, permission: "invalid" } }, 400);
    await call(`${base}/bots`, { ...createWorker, settings: { ...settings, permission: "claude-auto" } }, 400);
    await call(`${base}/bots`, { ...createWorker, settings: { ...settings, workspace: stateDir } }, 400);
    const creation = vi.spyOn(BotManager.prototype, "create");
    const updated = projectSchema.parse(await call(`${base}/bots`, createWorker));
    expect(creation.mock.lastCall?.[1]).toMatchObject({ ...settings, workspace: folders[0], permission: "normal" });
    expect(await call(`${base}/bots`, createWorker)).toEqual(updated);
    const botId = updated.workers!.find(item => item.name === "Reviewer")!.id;
    const readMode = async (id: string) => JSON.parse(await readFile(path.join(stateDir, "bots", id, "config.json"), "utf8")).approvalMode;
    expect(await readMode(botId)).toBe("normal");
    for (const permission of ["full-auto", "bypass"]) {
      const command = { ...createWorker, name: permission, requestId: permission, settings: { ...settings, permission } };
      const configured = projectSchema.parse(await call(`${base}/bots`, command));
      const worker = configured.workers!.find(item => item.name === permission)!;
      expect(worker.approval).toBe(true);
      expect(await readMode(worker.id)).toBe(permission);
      expect(await call(`${base}/bots`, command)).toEqual(configured);
      await call(`${base}/bots`, { ...command, settings }, 409);
    }
    const other = projectSchema.parse(await create({ ...input, requestId: "second_project", name: "Other" }));
    const ownerProjects = (await hub.projects.list("owner", async () => {})).items;
    expect(projectDraftCatalog(ownerProjects, other.botId, other.conversationId)).toEqual({ scope: "project", bots: [] });
    const scopedBots = projectDraftCatalog(ownerProjects, project.botId, project.conversationId)!.bots.map(worker => worker.botId);
    expect(scopedBots).toContain(botId);
    expect(scopedBots).not.toContain(other.botId);
    expect(scopedBots).not.toContain(project.botId);
    expect(await call(`/${other.id}/bots`)).toEqual([]);
    expect(await call(`/${other.id}/bots`, { action: "reuse", botId, approval: false }, 403));
    const general = await hub["botManager"]!.create("owner", { requestId: "general_bot", name: "Shared", engine: "codex", model: "", effort: "", permission: "normal", workspace: "" }, async () => {});
    expect(await call(`${base}/bots`)).toEqual([{ id: general.id, name: "Shared" }]);
    await call(`${base}/bots`, { action: "reuse", botId: general.id, approval: false });
    expect(await call(`${base}/bots`)).toEqual([]);
    expect(await call(`/${other.id}/bots`)).toEqual([{ id: general.id, name: "Shared" }]);
    // Old paused workflow meta must not block archiving the project.
    await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`agent-workflow:conversation:${project.conversationId}:old`,
      JSON.stringify({ run: { state: "paused", supersededBy: null } })]);
    expect(await call(base, { archived: true })).toMatchObject({ archived: true });
    expect(await call(base, { archived: false })).toMatchObject({ archived: false, pinned: true });
  } finally {
    await hub.close();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
