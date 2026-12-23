import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectFlowCommandSchema, projectFlowsSchema } from "../src/client-protocol/projects.js";
import { AgentWorkflows } from "../src/hub/agent-workflow.js";
import { HubAttachments } from "../src/hub/attachments.js";
import { deviceProof, HubAuth } from "../src/hub/auth.js";
import { messageHostId, type BotMessages } from "../src/hub/bot-messages.js";
import { generatedFile } from "../src/hub/generated-files.js";
import { desktopControllerMarkerKey } from "../src/hub/local-controller.js";
import { Projects } from "../src/hub/projects.js";
import { HubServer } from "../src/hub/server.js";
import { HubStore } from "../src/hub/store.js";
import { safeGeneratedFile } from "../src/runtime/generated-file-policy.js";

const session = { userId: "owner", deviceId: "desktop" };
const validate = async () => {};
const local = { session, instanceAllowed: true, edgeProxy: false, remoteAddress: "127.0.0.1", validate };
const remote = { ...local, instanceAllowed: false, session: { ...session, deviceId: "remote" }, remoteAddress: "192.0.2.9" };
const launch = vi.fn(async (_file: string, _directory: boolean) => {});
let root: string, workspace: string, host: Parameters<typeof generatedFile>[0];
let closed = false;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

beforeEach(async () => {
  closed = false;
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "generated-files-")));
  workspace = path.join(root, "work"); await mkdir(workspace);
  const state = path.join(root, "state");
  const store = await HubStore.open(state);
  const auth = await HubAuth.open(store, state);
  const attachments = new HubAttachments(store, state); await attachments.initialize();
  const messages = { trustedWorkspace: true, handoffGuard: () => validate, handoff: vi.fn(),
    waitHandoff: async () => ({ status: "completed", text: "Approved" }) } as unknown as BotMessages;
  host = { store, attachments, auth, projects: new Projects(store, state), agentWorkflows: new AgentWorkflows(store, messages, validate) };
  await store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('source','Source','test','codex')");
  await store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES('desktop','owner','Fixture','web','key',0,0,0)");
  await store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [desktopControllerMarkerKey("desktop"), JSON.stringify({ id: "desktop", publicKey: "key" })]);
  launch.mockClear();
});
afterEach(async () => {
  if (!closed) await host.store.db.close();
  await rm(root, { recursive: true, force: true });
});

async function workflow() {
  const project = await host.projects.create("owner", { requestId: "fixture", name: "Fixture", folders: [workspace], engine: "codex" },
    { engineAvailable: () => true, create: async () => ({ id: "source" }) as never }, validate);
  project.executorId = "worker";
  const key = messageHostId(host.auth.publicKey);
  await host.agentWorkflows.projectRuns("owner", project, validate, key, projectFlowCommandSchema.parse({
    action: "start", requestId: "run", name: "Demo", text: "Test", steps: [{ instruction: "Write" }],
  }));
  const nested = path.join(workspace, "notes"); await mkdir(nested);
  const file = path.join(nested, "report.md"); await writeFile(file, "verified");
  await host.agentWorkflows.tick(); await host.agentWorkflows.tick();
  const flow = projectFlowsSchema.parse(await host.agentWorkflows.projectRuns("owner", project, validate, key)).items[0]!;
  expect(flow.artifacts?.files).toEqual(["notes/report.md"]);
  return { file, dir: flow.artifacts!.dir!, request: { projectId: project.id, runId: flow.id, revision: flow.revision, target: 0 } };
}

it("opens only authorized run-relative changes, result, record and directory, without exporting bytes", async () => {
  const { request, file, dir } = await workflow();
  for (const [target, expected] of [[0, file], ["result", path.join(dir, "最终结果.md")], ["record", path.join(dir, "运行记录.json")], ["directory", dir]] as const) {
    expect(await generatedFile(host, local, { ...request, action: "open", target }, launch)).toEqual({ opened: true });
    expect(launch).toHaveBeenLastCalledWith(expected, target === "directory");
  }
});

it("rejects remote, edge, unregistered, and revoked controllers before lookup or launch", async () => {
  const request = { action: "open", attachmentId: "att_test" };
  const lookup = vi.spyOn(host.attachments, "download");
  for (const context of [remote, { ...local, remoteAddress: remote.remoteAddress }, { ...local, edgeProxy: true },
    { ...local, instanceAllowed: false }, { ...local, session: remote.session }]) {
    await expect(generatedFile(host, context, request, launch)).rejects.toMatchObject({ code: "local_controller_required" });
  }
  await host.store.db.run("UPDATE devices SET revoked=1");
  await expect(generatedFile(host, local, request, launch)).rejects.toMatchObject({ code: "local_controller_required" });
  expect(lookup).not.toHaveBeenCalled(); expect(launch).not.toHaveBeenCalled();
});

it("downloads verified bytes and only the generated directory manifest, never an arbitrary added file", async () => {
  const { request, dir } = await workflow();
  await writeFile(path.join(dir, "secret.txt"), "secret");
  await writeFile(path.join(dir, "节点", "02-Other.md"), "unlisted");
  const bytes = Buffer.from("verified");
  expect(await generatedFile(host, remote, { ...request, action: "download" }, launch)).toEqual({ data: bytes.toString("base64"), sha256: hash(bytes) });
  const result = await generatedFile(host, remote, { ...request, action: "download", target: "directory" }, launch);
  const zipped = Buffer.from(result.data!, "base64");
  expect(hash(zipped)).toBe(result.sha256);
  const zip = new AdmZip(zipped);
  expect(zip.getEntries().map(entry => entry.entryName).sort()).toEqual(["最终结果.md", "运行记录.json", "节点/01-Write.md"].sort());
  expect(zip.readAsText("最终结果.md")).toBe("Approved");
  expect(launch).not.toHaveBeenCalled();
});

it("rejects paths, unknown indices, stale revisions, non-owners, and changed workspace permissions", async () => {
  const { request } = await workflow();
  const body = { ...request, action: "download" };
  for (const extra of [{ path: "report.md" }, { target: "../secrets.md" }, { target: 1 }, { runId: "other" }, { revision: 999 }]) {
    await expect(generatedFile(host, remote, { ...body, ...extra }, launch)).rejects.toThrow();
  }
  await host.store.db.run("INSERT INTO users VALUES('member','Member','member')");
  await expect(generatedFile(host, { ...remote, session: { ...session, userId: "member" } }, body, launch)).rejects.toThrow();
  let checks = 0;
  await expect(generatedFile(host, { ...local, validate: async () => { if (++checks > 3) throw new Error("revoked"); } },
    { ...body, action: "open" }, launch)).rejects.toThrow();
  expect(launch).not.toHaveBeenCalled();
});

it("refuses renamed programs, hard links, executable modes and junctions after scanning", async () => {
  const { request, file } = await workflow();
  const blocked = async () => {
    for (const action of ["open", "download"]) await expect(generatedFile(host, local, { ...request, action }, launch)).rejects.toThrow();
  };
  await writeFile(file, "MZ binary"); await blocked();
  await writeFile(file, "data");
  if (process.platform !== "win32") { await chmod(file, 0o755); await blocked(); await chmod(file, 0o600); }
  const outside = path.join(root, "report.md"); await link(file, outside); await blocked();
  await unlink(file); await rmdir(path.dirname(file)); await symlink(root, path.dirname(file), "junction"); await blocked();
  expect(launch).not.toHaveBeenCalled();
});

it("opens a private, digest-checked copy of a visible Bot attachment without changing its blob", async () => {
  const { store, attachments } = host;
  const conversationId = (await store.createConversation("owner", ["source"], "Chat", "chat")).id;
  const name = "报告 & notes.md", data = Buffer.from("content"), id = "att_sample";
  const source = path.join(attachments.directory, id + ".blob"); await writeFile(source, data);
  await store.db.run("INSERT INTO attachments VALUES(?,?,'owner',?,?,'text/markdown',?,?,1,0)", [id, conversationId, hash(data), data.length, name, id + ".blob"]);
  const request = { action: "open", attachmentId: id };
  await expect(generatedFile(host, local, request, launch)).rejects.toMatchObject({ code: "attachment_not_found" });
  const message = await store.publishBotMessage("source", { conversationId, blocks: [{ type: "file", attachmentId: id, name, size: data.length, mime: "text/markdown" }] });
  await generatedFile(host, local, request, launch);
  const file = launch.mock.calls[0]![0];
  expect(path.basename(file)).toBe(name); expect(file).not.toBe(source);
  expect(await readFile(file)).toEqual(data);
  if (process.platform === "win32") expect(await readFile(file + ":Zone.Identifier", "utf8")).toContain("ZoneId=3");
  await unlink(file); await rmdir(path.dirname(file));
  expect(await readFile(source)).toEqual(data);
  await writeFile(source, "changed");
  await expect(generatedFile(host, local, request, launch)).rejects.toThrow();
  await store.publishBotMessage("source", { conversationId, id: message.id, status: "deleted", version: 2, blocks: [] });
  await expect(generatedFile(host, local, request, launch)).rejects.toThrow();
  expect(launch).toHaveBeenCalledTimes(1);
});

it("enforces the HTTP boundary even for an owner paired over loopback", async () => {
  const { request } = await workflow();
  await host.store.db.close(); closed = true;
  const hub = await HubServer.start({ stateDir: path.join(root, "state") });
  try {
    const endpoint = hub.url + "/api/generated-files";
    expect((await fetch(endpoint, { method: "POST" })).status).toBe(401);
    const deviceId = "paired_device", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
    const pair = await hub.auth.pair({ deviceId, name: deviceId, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, deviceId);
    await hub.auth.approve(pair.code, "local-owner");
    const challenge = await hub.auth.challenge(deviceId, deviceId, nonce, deviceId);
    const proof = sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64");
    const { token } = await hub.auth.authenticate(deviceId, proof);
    const post = (action: string) => fetch(endpoint, { method: "POST", body: JSON.stringify({ ...request, action }),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" } });
    expect((await post("open")).status).toBe(403);
    const response = await post("download");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: Buffer.from("verified").toString("base64"), sha256: hash(Buffer.from("verified")) });
  } finally { await hub.close(); }
}, 20000);

it("rejects device paths, executable or credential names, traversal, bidi and Windows aliases", () => {
  for (const name of ["file.exe", "notes.cmd", "a.lnk", "a.url", "script.ps1", "file.sh", "a.js", "b.app/file.md", "NUL.pdf", "../evil.md",
    "C:/work/notes.txt", "\\\\server\\report.txt", "report.txt:copy.pdf", "file.pdf.", "file.pdf ", "doc\u202egnp.pdf", ".env.json", ".codex/auth.json"]) {
    expect(safeGeneratedFile(name), name).toBe(false);
  }
  expect(safeGeneratedFile("报告/本周预算.XLSX")).toBe(true);
});
