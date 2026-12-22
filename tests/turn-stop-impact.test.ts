import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import type { Message } from "../src/client-protocol/index.js";
import { nodeFrameReader } from "../src/client-protocol/fragments-node.js";
import { projectFlowCommandSchema, projectFlowSchema, projectFlowsSchema, type Project } from "../src/client-protocol/projects.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { writeDeviceCapabilitiesInTransaction } from "../src/hub/local-controller.js";
import { HubServer } from "../src/hub/server.js";
import { affectedBackgroundTasks, engineForegroundStopAffectsBackground, shouldConfirmTurnStop, stopScopeUnverified, turnStopImpact } from "../client/src/turn-stop.js";
import { serviceProof } from "./helpers/project-confirmation.js";

const bots = [
  { id: "claude", engine: "claude" as const },
  { id: "deepseek", engine: "deepseek" as const },
  { id: "codex", engine: "codex" as const },
];
function message(id: string, bot: string, scoped = false, phase = "working", waiting = false): Message {
  return { id, conversationId: "chat", authorType: "bot", authorId: bot, status: "streaming", createdAt: 1, blocks: [{ type: "card", elements: [], extra: { [scoped ? "scopedRun" : "nativeRun"]: { version: 1, id, revision: 1, phase, startedAt: 1, updatedAt: 1, count: 0, completed: 0, failed: 0, truncated: false, ...(waiting ? { current: { seq: 1, revision: 1, at: 1, name: "background_review_wait", kind: "text", status: "waiting" } } : {}) } } }] } as unknown as Message;
}
it("does not mistake a streaming background scope for an active foreground reply", () => {
  expect(turnStopImpact([message("background", "claude", true)], bots, "chat")).toEqual({ risk: false, identity: "[]" });
});
it("limits the warning to the same Claude Bot and conversation", () => {
  const rows = [message("front", "claude"), message("background", "claude", true), message("other", "codex")];
  expect(turnStopImpact(rows, bots, "chat").risk).toBe(true);
  expect(turnStopImpact(rows, bots, "chat", "codex").risk).toBe(false);
  expect(turnStopImpact(rows, bots, "other").risk).toBe(false);
  expect(turnStopImpact([rows[0]!, message("background", "codex", true)], bots, "chat").risk).toBe(false);
});
it("keeps a conservative warning while waiting, because the prompt may start before the stop arrives", () => {
  expect(turnStopImpact([message("wait", "claude", false, "working", true)], bots, "chat").risk).toBe(true);
});
it("ends consent when the foreground changes, not when background reports update", () => {
  const rows = [message("front", "claude"), message("background", "claude", true)];
  const original = turnStopImpact(rows, bots, "chat");
  expect(turnStopImpact([rows[0]!, message("background-new", "claude", true)], bots, "chat").identity).toBe(original.identity);
  expect(turnStopImpact([message("next", "claude"), rows[1]!], bots, "chat").identity).not.toBe(original.identity);
  expect(turnStopImpact([message("front", "claude", false, "done"), rows[1]!], bots, "chat")).toEqual({ risk: false, identity: "[]" });
});

const busRecord = (): Message => ({ id: "bus_record", conversationId: "chat", authorType: "bot", authorId: "claude", status: "streaming", version: 1, createdAt: 1, blocks: [{ type: "card", elements: [], extra: { agentBusStage: { runId: "run_one", workspaceId: "bus_one", stageId: "s1", status: "running" } } }] });

const transcriptionCard = (): Message => ({
  id: "transcribe", conversationId: "chat", authorType: "bot", authorId: "claude", status: "streaming", version: 1, createdAt: 1,
  blocks: [{ type: "card", elements: [{ type: "markdown", text: "**正在转写音频…**" }], extra: { appTranscription: { version: 1, active: true } } }],
});
it("does not mistake an active transcription card for a foreground Claude run with background task risk", () => {
  expect(turnStopImpact([transcriptionCard(), message("background", "claude", true)], bots, "chat")).toEqual({ risk: false, identity: "[]" });
});
it("does not target an independent Bus record or let its updates change foreground consent", () => {
  const record = busRecord();
  expect(turnStopImpact([record], bots, "chat")).toEqual({ risk: false, identity: "[]" });
  const ordinary: Message = { ...record, id: "ordinary", blocks: [{ type: "text", text: "普通回复" }] };
  expect(turnStopImpact([record, ordinary], bots, "chat")).toEqual(turnStopImpact([ordinary], bots, "chat"));
});
it("retains a genuine native foreground run even when its message also carries a Bus marker", () => {
  const native = message("front", "claude", false, "working", true);
  const mixed = { ...native, blocks: [...busRecord().blocks, ...native.blocks] };
  expect(turnStopImpact([mixed], bots, "chat")).toEqual(turnStopImpact([native], bots, "chat"));
  expect(turnStopImpact([mixed], bots, "chat").risk).toBe(true);
});


it("uses declared native stop scope and excludes completed and foreground steps", () => {
  const tasks = [
    { id: "agent", label: "Review", kind: "subagent" as const, mode: "background" as const, status: "running" as const, canStop: true, updatedAt: 1 },
    { id: "shell", label: "Command", kind: "shell" as const, mode: "background" as const, status: "running" as const, canStop: true, updatedAt: 1 },
    { id: "done", label: "Complete", kind: "subagent" as const, mode: "background" as const, status: "done" as const, canStop: false, updatedAt: 1 },
    { id: "child", label: "Read", kind: "subagent" as const, mode: "foreground" as const, status: "running" as const, canStop: false, parentId: "agent", updatedAt: 1 },
  ];
  expect(affectedBackgroundTasks({ supported: true, tasks, foregroundStopScope: "subagents" }).map(task => task.id)).toEqual(["agent"]);
  expect(affectedBackgroundTasks({ supported: true, tasks, foregroundStopScope: "all" }).map(task => task.id)).toEqual(["agent", "shell"]);
  for (const snapshot of [undefined, { supported: false, tasks }, { supported: true, tasks }, { supported: true, tasks, foregroundStopScope: "foreground" as const }]) expect(affectedBackgroundTasks(snapshot)).toEqual([]);
});

it("leaves a stop unverified unless the worker lists its tasks and declares its stop scope", () => {
  // No snapshot at all.
  expect(stopScopeUnverified(undefined)).toBe(true);
  // A worker without native task support.
  expect(stopScopeUnverified({ supported: false, tasks: [] })).toBe(true);
  // A list without a live worker behind it carries no scope.
  expect(stopScopeUnverified({ supported: true, tasks: [] })).toBe(true);
  // An empty list is still verified once the scope is declared.
  for (const foregroundStopScope of ["foreground", "subagents", "all"] as const) expect(stopScopeUnverified({ supported: true, tasks: [], foregroundStopScope })).toBe(false);
});

it("triggers stop-impact confirmation for DeepSeek bots with active background subagents", () => {
  expect(engineForegroundStopAffectsBackground("claude")).toBe(true);
  expect(engineForegroundStopAffectsBackground("deepseek")).toBe(true);
  expect(engineForegroundStopAffectsBackground("codex")).toBe(false);
  expect(engineForegroundStopAffectsBackground(undefined)).toBe(false);

  const rows = [message("ds-front", "deepseek"), message("ds-sub", "deepseek", true), message("other", "codex")];
  expect(turnStopImpact(rows, bots, "chat").risk).toBe(true);
  expect(turnStopImpact(rows, bots, "chat", "deepseek").risk).toBe(true);
  expect(turnStopImpact(rows, bots, "chat", "codex").risk).toBe(false);
  expect(turnStopImpact([message("ds-wait", "deepseek", false, "working", true)], bots, "chat").risk).toBe(true);
  expect(turnStopImpact([message("ds-front", "deepseek"), message("ds-sub-done", "deepseek", true, "done")], bots, "chat").risk).toBe(false);
});

it("confirms turn stop only when verified affectedBackgroundTasks is non-empty, never on unverified snapshots alone", () => {
  const runningSubagent = { id: "sub", label: "Subagent", kind: "subagent" as const, mode: "background" as const, status: "running" as const, canStop: true, updatedAt: 1 };
  // Unverified snapshots alone never trigger confirmation.
  for (const snapshot of [undefined, { supported: false, tasks: [] }, { supported: true, tasks: [runningSubagent] }]) {
    expect(stopScopeUnverified(snapshot)).toBe(true);
    expect(shouldConfirmTurnStop(affectedBackgroundTasks(snapshot))).toBe(false);
  }
  // Empty verified snapshots never trigger confirmation.
  expect(shouldConfirmTurnStop(affectedBackgroundTasks({ supported: true, foregroundStopScope: "subagents", tasks: [] }))).toBe(false);
  // Verified affected background tasks do trigger confirmation.
  expect(shouldConfirmTurnStop(affectedBackgroundTasks({ supported: true, foregroundStopScope: "subagents", tasks: [runningSubagent] }))).toBe(true);
});

it("project SA turn.stop targets only the SA conversation Bot and never pauses or stops project workflows", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sa-stop-workflow-"));
  const hub = await HubServer.start({ stateDir: root, trustedBotCollaboration: true });
  const sockets: WebSocket[] = [];
  const openSocket = async (url: string) => {
    const ws = new WebSocket(url), frames: any[] = [], reader = nodeFrameReader();
    sockets.push(ws);
    ws.on("message", raw => { const frame = reader.read(raw.toString()); if (frame) frames.push(frame); });
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const next = async (type: string) => {
      const deadline = Date.now() + 4000;
      for (;;) {
        const idx = frames.findIndex(f => f.type === type);
        if (idx >= 0) return frames.splice(idx, 1)[0];
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${type}`);
        await new Promise(r => setTimeout(r, 10));
      }
    };
    return { ws, frames, next, send: (frame: object) => ws.send(JSON.stringify({ v: 1, ...frame })) };
  };
  try {
    const saSecret = "sa-secret-" + "s".repeat(32), workerSecret = "worker-secret-" + "w".repeat(32);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('sa','SuperAgent',?,'claude'),('worker','NodeWorker',?,'codex')", [hashSecret(saSecret), hashSecret(workerSecret)]);
    await hub.store.db.run("INSERT INTO managed_bots VALUES('sa','owner','sa',?),('worker','owner','worker',?)", [
      JSON.stringify({ requestId: "sa", name: "SuperAgent", engine: "claude", model: "", effort: "", permission: "normal", workspace: "" }),
      JSON.stringify({ requestId: "worker", name: "NodeWorker", engine: "codex", model: "", effort: "", permission: "normal", workspace: "" }),
    ]);
    const saChat = await hub.store.createConversation("owner", ["sa"], "工程主对话", "project-sa");
    const project: Project = {
      id: "prj_1", name: "工程", botId: "sa", executorId: "worker", conversationId: saChat.id,
      engine: "claude", folders: [root], memory: root, pinned: false, archived: false, createdAt: 1,
      approvalBotId: "reviewer", approvalMode: "auto", workers: [{ id: "reviewer", name: "Reviewer", approval: false }],
    };
    const ownerKey = createHash("sha256").update(JSON.stringify("owner")).digest("hex");
    await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`projects:v1:${ownerKey}:${project.id}`, JSON.stringify(project)]);

    // Connect both SA and workflow worker instances to observe stop RPCs.
    const saStops: unknown[] = [], workerStops: unknown[] = [];
    for (const [botId, engine, secret, recorded] of [["sa", "claude", saSecret, saStops], ["worker", "codex", workerSecret, workerStops]] as const) {
      const peer = await openSocket(`${hub.instanceUrl.replace(/^http/, "ws")}/instance`);
      peer.send({ type: "instance.hello", botId, secret, engine, model: "", effort: "", capabilities: ["bot-messages.v1"] });
      await peer.next("instance.ready");
      peer.ws.on("message", raw => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "instance.call" && msg.method === "stop") {
          recorded.push(msg.params);
          peer.send({ type: "instance.result", id: msg.id, result: { stopped: true } });
        }
      });
    }

    // Start an active workflow in the project.
    const workflows = (hub as any).agentWorkflows;
    const botMessages = (hub as any).botMessages;
    await writeDeviceCapabilitiesInTransaction(hub.store.db, { id: "owner_dev", publicKey: "pk_owner_dev", pairing: true, controller: false, interactiveDecision: true, source: "interactive-pairing" });
    await hub.store.db.run("INSERT OR IGNORE INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES('owner_dev','owner','Owner','web','pk_owner_dev',0,1,1)");
    const graph = { nodes: [{ id: "step1", title: "节点一", x: 0, y: 0 }], edges: [] };
    const startCmd = projectFlowCommandSchema.parse({ action: "start", requestId: "wf_start", name: "测试工作流", text: "执行节点任务", graph, steps: [{ instruction: "节点一" }] });
    const verified = await serviceProof(workflows, startCmd, { deviceId: "owner_dev" });
    const hostId = botMessages.ownSource().hostId;
    const flow = projectFlowSchema.parse(await workflows.projectRuns("owner", project, async () => {}, hostId, verified.command, verified.actor));
    expect(flow.state).toBe("ready");

    const projectRunsSpy = vi.spyOn(workflows, "projectRuns");
    const interruptSpy = vi.spyOn(botMessages, "interruptHandoff");

    // Pair an owner client and send turn.stop on the project SA conversation.
    const key = generateKeyPairSync("ed25519");
    const pair = await hub.auth.pair({ deviceId: "client_dev", name: "Client", platform: "web", publicKey: key.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, "127.0.0.1");
    await hub.auth.approve(pair.code, "local-owner");
    const client = await openSocket(`${hub.url.replace(/^http/, "ws")}/ws`);
    const nonce = randomBytes(32).toString("base64url");
    client.send({ type: "hello", deviceId: "client_dev", nonce, protocolVersions: [1], capabilities: ["cards.v1"], cursors: {} });
    const challenge = await client.next("challenge");
    client.send({ type: "auth", signature: sign(null, deviceProof("client_dev", challenge.nonce, nonce), key.privateKey).toString("base64") });
    await client.next("ready");
    await client.next("sync.complete");

    client.send({ type: "turn.stop", conversationId: saChat.id });
    await vi.waitFor(() => expect(saStops).toEqual([{ conversationId: saChat.id, userId: "owner" }]));
    expect(workerStops).toEqual([]);
    expect(interruptSpy).not.toHaveBeenCalled();
    expect(projectRunsSpy.mock.calls.filter(call => call[4] && ["pause", "stop"].includes((call[4] as any).action))).toEqual([]);

    const currentFlow = projectFlowsSchema.parse(await workflows.projectRuns("owner", project, async () => {}, hostId)).items.find(item => item.id === flow.id);
    expect(currentFlow?.state).toBe("ready");
  } finally {
    vi.restoreAllMocks();
    for (const ws of sockets) ws.terminate();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
