import { revisionPlan } from "../src/client-protocol/project-revision.js";
import { resolveInteractiveDecisionDeviceInTransaction } from "../src/hub/local-controller.js";
import { confirmedDecision, serviceProof } from "./helpers/project-confirmation.js";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blocksText, type Json } from "../src/client-protocol/index.js";
import {
  effectiveProjectGateMode,
  formatProjectSuperAgentGuidance,
  PROJECT_HUMAN_DECISION_ERROR,
  PROJECT_HUMAN_DECISION_MESSAGE,
  projectBotCommandSchema,
  projectFlowCommandSchema,
  projectFlowSchema,
  projectFlowsSchema,
  projectGraphSchema,
  type Project,
  type ProjectCardDecisionRecord,
} from "../src/client-protocol/projects.js";
import { handleCoreApprovalTextCommand, requestCoreApproval } from "../src/core/card-actions.js";
import { renderCoreApprovalCard } from "../src/core/card-renderer.js";
import { stableCoreNumericId } from "../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike, CoreChannelLike } from "../src/core/types.js";
import { projectTurnInstructions } from "../src/gateway/agent-instructions.js";
import { translateCard } from "../src/gateway/card-translator.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { attachGateway } from "../src/gateway/service.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { AgentWorkflows, computeGateDecisionActionDigest } from "../src/hub/agent-workflow.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages, messageHostId } from "../src/hub/bot-messages.js";
import {
  desktopControllerMarkerKey,
  DEVICE_CAPABILITIES_MIGRATED_KEY,
  deviceCapabilityMarkerKey,
  migrateLegacyDeviceCapabilitiesInTransaction,
  networkDeviceMarkerKey,
  readDeviceCapabilitiesInTransaction,
} from "../src/hub/local-controller.js";
import { buildNodeExecutionEnvelope } from "../src/hub/project-graph.js";
import {
  parseProjectVerdict,
  parseStrictSingleJsonObject,
  readDurableCardDecisionInTransaction,
  recordApprovalReceipt,
  retireCardDecisionForHumanInTransaction,
  settleProjectAutoActionDelivery,
  upsertCardDecisionRecord,
  writeDurableCardDecisionInTransaction,
  reviewProjectCard,
  verifyProjectAutoActionBeforeDelivery,
} from "../src/hub/project-review.js";
import { projectHasExecutionWorker } from "../src/hub/projects.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { readValidatedConfigFile } from "../src/state/instance-config.js";
import { currentPermission } from "../src/state/permission-options.js";
import { signedDeviceAction } from "./helpers/device-actions.js";

const guard = async () => {};
let root: string;
let workspace: string;
let stateDir: string;
let hub: HubServer | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-v1-fixes-"));
  workspace = path.join(root, "work");
  stateDir = path.join(root, "host");
  await mkdir(workspace);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({
    id,
    available: true,
    answered: true,
    readAt: Date.now(),
    defaultModel: "",
    defaultEffort: "",
    models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ],
    catalogStatus: "ready",
  }));
  await mkdir(stateDir, { recursive: true });
  vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
  hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
}, 30_000);

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}, 30_000);

async function until(check: () => boolean | Promise<boolean>, timeout = 8000) {
  const location = new Error().stack?.split("\n")[2];
  await vi.waitFor(async () => expect(await check(), location).toBe(true), { timeout, interval: 25 });
}

async function pairInteractiveDevice(server: HubServer, deviceId: string, userId = "owner") {
  const keys = generateKeyPairSync("ed25519");
  const nonce = randomBytes(32).toString("base64url");
  const pair = await server.auth.pair(
    {
      deviceId,
      name: `Device ${deviceId}`,
      platform: "ios",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    },
    deviceId,
  );
  if (userId === "owner") await server.auth.approveLocalDesktop(pair.code);
  else {
    const approver = await pairInteractiveDevice(server, "paired_sponsor");
    const session = await server.auth.authorize(approver.token);
    const { proof } = await signedDeviceAction(server.url, approver.token, approver.keys.privateKey, { operation: "approve", target: pair.code });
    await server.auth.approve(pair.code, "owner", userId, session, proof);
  }
  const challenge = await server.auth.challenge(deviceId, deviceId, nonce, deviceId);
  const signature = sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64");
  const session = await server.auth.authenticate(deviceId, signature);
  return { deviceId, keys, token: session.token };
}

async function wsRoundtrip(
  url: string,
  device: { deviceId: string; keys: { privateKey: ReturnType<typeof createPrivateKey>; publicKey: ReturnType<typeof createPublicKey> } },
  frame: Record<string, unknown>,
  acceptTypes: string[],
  headers?: Record<string, string>,
): Promise<Record<string, unknown>> {
  const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws", headers ? { headers } : undefined);
  const nonce = randomBytes(32).toString("base64url");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`ws_timeout waiting for ${acceptTypes.join(",")}`));
    }, 8000);
    ws.on("error", err => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on("open", () => {
      ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: device.deviceId, nonce, protocolVersions: [1], capabilities: [], cursors: {} }));
    });
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === "challenge") {
        const sig = sign(null, deviceProof(device.deviceId, String(msg.nonce), nonce), device.keys.privateKey).toString("base64");
        ws.send(JSON.stringify({ v: 1, type: "auth", signature: sig }));
      } else if (msg.type === "sync.complete") {
        ws.send(JSON.stringify(frame));
      } else if (acceptTypes.includes(String(msg.type)) || msg.type === "error") {
        clearTimeout(timer);
        ws.close();
        resolve(msg);
      }
    });
  });
}

async function openWsSession(
  url: string,
  device: { deviceId: string; keys: { privateKey: ReturnType<typeof createPrivateKey>; publicKey: ReturnType<typeof createPublicKey> } },
  headers?: Record<string, string>,
) {
  const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws", headers ? { headers } : undefined);
  const nonce = randomBytes(32).toString("base64url");
  let waiter: ((msg: Record<string, unknown>) => void) | undefined;
  let accept: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error("ws_connect_timeout")); }, 8000);
    ws.on("error", err => { clearTimeout(timer); reject(err); });
    ws.on("open", () => {
      ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: device.deviceId, nonce, protocolVersions: [1], capabilities: [], cursors: {} }));
    });
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === "challenge") {
        const sig = sign(null, deviceProof(device.deviceId, String(msg.nonce), nonce), device.keys.privateKey).toString("base64");
        ws.send(JSON.stringify({ v: 1, type: "auth", signature: sig }));
      } else if (msg.type === "sync.complete") {
        clearTimeout(timer);
        resolve();
      } else if (waiter && (accept.includes(String(msg.type)) || msg.type === "error")) {
        const done = waiter;
        waiter = undefined;
        done(msg);
      }
    });
  });
  return {
    send(frame: Record<string, unknown>, acceptTypes: string[]): Promise<Record<string, unknown>> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiter = undefined; reject(new Error(`ws_frame_timeout:${acceptTypes.join(",")}`)); }, 8000);
        accept = acceptTypes;
        waiter = msg => { clearTimeout(timer); resolve(msg); };
        ws.send(JSON.stringify(frame));
      });
    },
    close() { ws.close(); },
  };
}

function findCardButtons(elements: ReturnType<typeof translateCard>["elements"]): ReturnType<typeof translateCard>["elements"] {
  return elements.flatMap(el => (el.type === "button" ? [el] : findCardButtons(el.children ?? [])));
}

describe("P1c V1 security & correctness regression suite", { timeout: 30_000 }, () => {
  async function approvalFixture() {
    const server = hub!;
    const manager = server["botManager"]!;
    const created = await server.projects.create("owner", { requestId: "probe", name: "Probe", engine: "deepseek", folders: [workspace] }, manager, guard);
    const project = await server.projects.worker("owner", created, projectBotCommandSchema.parse({ action: "create", requestId: "worker", name: "Writer", approval: false }), manager, guard);
    const botId = project.workers!.find(worker => worker.name === "Writer")!.id;
    return { server, project, botId, db: server.store.db, host: messageHostId(server.auth.publicKey) };
  }

  it.each(["graph", "sequential", "question", "concurrent"])("P1g V5-A/C/E: signed text while waiting (%s)", async scenario => {
    const { server, project, botId, db, host } = await approvalFixture();
    const owner = await pairInteractiveDevice(server, "probe_owner");
    const plain = scenario === "concurrent";
    const question = scenario === "question";
    const requestId = scenario === "sequential" ? "handoff_probe_0" : "handoff_probe_0_0";
    let conversationId: string;
    let sender = owner;
    if (plain) {
      await db.run("INSERT INTO users(id,name,role) VALUES('member_u','Member','member')");
      sender = await pairInteractiveDevice(server, "probe_member", "member_u");
      conversationId = (await server.store.createConversation("owner", [botId], "Plain", "plain")).id;
      await db.run("INSERT INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,?,?)", [conversationId, "user", "member_u"]);
    } else {
      const receipt = await server.botMessages.handoff("owner", project.conversationId, { sourceBotId: project.botId,
        targetHostId: host, targetBotId: botId, text: "Run task", requestId }, guard, "Task");
      conversationId = receipt.conversationId;
      if (!question) await db.run("DELETE FROM meta WHERE key=?", ["project-workflow-input:v1:" + receipt.messageId]);
      const run = { id: "probe", ownerId: "owner", state: "queued", revision: 1, config: { sourceBotId: project.botId, steps: [{ targetBotId: botId }] },
        [scenario === "sequential" ? "sequential" : "progress"]: [{ state: "queued", round: 0, conversationId, request: requestId }] };
      await db.run("INSERT INTO meta(key,value) VALUES(?,?)", ["agent-workflow:conversation:" + project.conversationId + ":probe", JSON.stringify({ run })]);
    }
    const botStateDir = path.join(stateDir, "bots", botId);
    const runtime = createCoreServiceRuntime();
    const decisions: unknown[] = [];
    const channel = await attachGateway({ stateDir: botStateDir, botId, url: server.instanceUrl.replace(/^http/, "ws") + "/instance",
      secret: (await readFile(path.join(botStateDir, "gateway.key"), "utf8")).trim(), runtime, engine: "deepseek",
      bridge: { handleAuthorizedMessage: async input => {
        await Promise.all((plain ? [0, 1, 2, 3] : [0]).map(async index => {
          decisions[index] = await input.onApprovalRequest!({ engine: "codex", toolName: question ? "AskUserQuestion" : "Bash",
            toolInput: question ? { questions: [{ header: "Plan", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] }
              : { command: "echo " + index }, approvalScopes: { once: "once" } });
        }));
        return { text: "DONE" };
      } },
    });
    let sequence = 0;
    const send = (text: string, device = sender) => wsRoundtrip(server.url, device, { v: 1, type: "message.send", conversationId,
      clientMsgId: "probe_" + sequence++, text, attachments: [] }, ["message.ack"]);
    try {
      await until(async () => (await server.store.bots("owner")).some(bot => bot.id === botId && bot.online === 1));
      if (plain) await send("Run task");
      else await server["dispatchPending"](botId);
      await until(async () => (await db.all("SELECT id FROM messages WHERE conversation_id=? AND author_type='bot' AND blocks_json LIKE ?", [conversationId, question ? "%ask_user_question%" : "%allow_once%"])).length === (plain ? 4 : 1));
      const ids = [...runtime.pendingApprovals.keys()];
      expect(ids).toHaveLength(plain ? 4 : 1);
      if (plain) {
        runtime.pendingApprovals.get(ids[0]!)!.requesterUserId = stableCoreNumericId("user:gwuser_owner");
        await send("批准");
        await until(() => decisions[1] !== undefined, 2000);
        expect([...runtime.pendingApprovals.keys()]).toEqual([ids[0], ids[2], ids[3]]);
        await send("/approve " + ids[2]);
        await until(() => decisions[2] !== undefined);
        await send("批准", owner);
        await until(() => decisions[0] !== undefined);
        await send("批准");
        await until(() => decisions[3] !== undefined);
        expect(decisions).toEqual(Array(4).fill({ behavior: "allow", scope: "once" }));
      } else {
        const queued = question ? await send("Still editing") : undefined;
        const ack = await send(question ? "拒绝" : "批准");
        const reply = () => db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE author_type='bot' AND reply_to=?", [String(ack.messageId)]);
        await until(async () => !!decisions.length || !!await reply(), 2000);
        expect(decisions).toEqual([]);
        expect(blocksText(JSON.parse((await reply())!.blocks_json))).toContain("App 的工作流待审批面板");
        expect(runtime.pendingApprovals.get(ids[0]!)?.projectWorkflow).toMatchObject({ projectId: project.id, handoff: { requestId } });
        expect(await server.store.pendingActions(botId)).toEqual([]);
        if (queued) expect(await db.get("SELECT dispatched FROM deliveries WHERE message_id=?", [String(queued.messageId)])).toEqual({ dispatched: 0 });
      }
    } finally {
      for (const pending of runtime.pendingApprovals.values()) pending.abortHandler?.();
      await channel.disconnect();
    }
  });

  async function duplicateFixture() {
    const { server, project, botId, host } = await approvalFixture();
    const owner = await pairInteractiveDevice(server, "gate_owner");
    const flows = server.agentWorkflows;
    const list = async () => projectFlowsSchema.parse(await flows.projectRuns("owner", project, guard, host)).items;
    const start = async (requestId: string, nodes: { humanGate?: boolean; instruction?: string; botId?: string; acceptance?: string }[],
      parent?: { id: string; revision?: number }, text = "Publish") => projectFlowSchema.parse(await flows.projectRuns("owner", project, guard, host,
      projectFlowCommandSchema.parse({ action: "start", requestId, name: "Publish", text,
        steps: nodes.map(node => ({ instruction: node.instruction ?? "Publish document" })),
        graph: { nodes: nodes.map((node, index) => ({ id: "step" + index, title: "Step " + index, botId: node.botId ?? botId,
          humanGate: node.humanGate, acceptance: node.acceptance, x: index * 300, y: 0 })), edges: [] },
        ...(parent ? { from: { runId: parent.id, revision: parent.revision, mode: "edit", reuse: [] } } : {}),
      }), parent ? owner : undefined));
    const advance = (id: string) => flows["advance"]("agent-workflow:conversation:" + project.conversationId + ":" + id);
    const decide = async (runId: string, approve: boolean) => {
      const proof = await serviceProof(flows, projectFlowCommandSchema.parse({ action: "decide", runId, nodeId: "step0", round: 0, approve }), owner);
      await flows.projectRuns("owner", project, guard, host, proof.command, proof.actor);
    };
    return { server, project, botId, host, owner, start, advance, list, decide, send: vi.spyOn(server.botMessages, "handoff") };
  }

  const refused = { state: "failed", issue: "project_pending_duplicate" };
  it.each(["IF", "ELSE", "reject"])("P1i V7-A: an inactive branch retains its owner obligation (%s)", async route => {
    const { server, project, botId, host, owner, start, advance, list, decide } = await duplicateFixture();
    const flows = server.agentWorkflows;
    const first = await start("first", [{ humanGate: true }]);
    await advance(first.id);
    const parent = (await list())[0]!;
    const reject = route === "reject";
    const steps = reject ? ["Publish document", "Route"] : ["Publish document", "Route", "Other"];
    const edited = projectFlowSchema.parse(await flows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
      action: "start", name: "Publish", text: "Publish", requestId: "edit", steps: steps.map(instruction => ({ instruction })),
      from: { runId: first.id, revision: parent.revision, mode: "edit", reuse: [] },
      graph: { nodes: steps.map((_, index) => ({ id: "step" + index, title: "Step " + index, botId,
        humanGate: index === 0 || reject, x: 300 * index, y: 0 })),
        edges: (reject ? [0] : [0, 2]).map(index => ({ id: "path" + index, fromNodeId: "step1", toNodeId: "step" + index,
          relation: "handoff", curveStyle: "auto", maxRounds: 5, branch: reject ? undefined : index === 0 ? "IF" : "ELSE" })) },
    })));
    await advance(edited.id);
    if (reject) {
      const proof = await serviceProof(flows, projectFlowCommandSchema.parse({ action: "decide", runId: edited.id, nodeId: "step1", round: 0, approve: false }), owner);
      await flows.projectRuns("owner", project, guard, host, proof.command, proof.actor);
    } else {
      vi.spyOn(server.botMessages, "waitHandoff").mockResolvedValue({ status: "completed", text: route });
      await advance(edited.id);
    }
    await expect(start("copy", [{}])).rejects.toMatchObject({ code: "project_pending_duplicate" });
    await advance(edited.id);
    expect((await list()).find(item => item.id === edited.id)?.progress?.[0]).toMatchObject({ state: "approval" });
    await decide(edited.id, route === "ELSE");
    await advance(edited.id);
    expect((await list()).find(item => item.id === edited.id)?.progress?.[0].conversationId).toBeUndefined();
    await start("fresh", [{}]);
  });

  it.each(["approve", "reject", "stop"].flatMap(outcome => [false, true].map(early => ({ outcome, early }))))(
    "P1i V7-B: sibling confirmation cannot erase a refusal before $outcome (early: $early)", async ({ outcome, early }) => {
    const { server, project, botId, host, owner, start, advance, list, decide, send } = await duplicateFixture();
    const first = await start("first", [{ humanGate: true }]);
    const copy = projectFlowSchema.parse(await server.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
      action: "start", requestId: "sibling", name: "Publish", text: "Publish",
      steps: ["Check directory", "Prepare", "Publish document"].map(instruction => ({ instruction })),
      graph: { nodes: ["check", "prepare", "publish"].map((id, index) => ({ id, title: id, botId, x: 300 * index, y: 0 })),
        edges: [{ id: "ready", fromNodeId: "prepare", toNodeId: "publish", relation: "handoff", curveStyle: "auto", maxRounds: 5 }] },
    })));
    let clock = Date.now();
    const requestId = "sibling_card";
    const store = server.store;
    const receipts: boolean[] = [];
    const flows = new AgentWorkflows(store, server.botMessages, guard, () => clock, undefined, async worker => {
      const [action] = await store.pendingActions(worker);
      const params = JSON.parse(action!.params_json);
      receipts.push(await verifyProjectAutoActionBeforeDelivery(store, action!.id, conversationId, params, stateDir));
      for (const outcome of ["resolving", "applied"]) receipts.push(await recordApprovalReceipt(store, worker,
        { deliveryId: action!.id, requestId, messageId: message.id, outcome }, stateDir));
    }, stateDir);
    const step = () => { clock += 6000; return flows["advance"]("agent-workflow:conversation:" + project.conversationId + ":" + copy.id); };
    const progress = async () => (await list()).find(run => run.id === copy.id)!.progress!;
    await step();
    const conversationId = (await progress())[0]!.conversationId!;
    const message = await store.publishBotMessage(botId, { conversationId, blocks: [translateCard(renderCoreApprovalCard({
      requestId, toolName: "Bash", toolInput: { command: "pwd" },
    }))] });
    let prepared = !early;
    vi.spyOn(server.botMessages, "waitHandoff").mockImplementation(async (_owner, _chat, identity) =>
      identity.requestId.startsWith("handoff_review_") ? { status: "completed", text: JSON.stringify({ decision: "allow", reason: "Read only" }) } :
      identity.requestId.endsWith("_0_0") ? { status: "pending", text: "", attention: { messageId: message.id, version: message.version } } :
      prepared ? { status: "completed", text: "Ready" } : { status: "pending", text: "" });
    if (early) {
      await step();
      await step();
      expect(receipts).toEqual([true, true, true]);
      prepared = true;
    }
    await step();
    expect((await progress()).map(node => node.state)).toEqual(["queued", "completed", "waiting"]);
    await advance(first.id);
    await step();
    expect(receipts).toEqual([true, true, true]);
    expect((await progress())[0]!.cardDecisions).toMatchObject([{ receiptOutcome: "confirmed" }]);
    expect.soft((await progress())[2]).toMatchObject(refused);
    if (outcome === "stop") await flows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({ action: "stop", runId: first.id }), owner);
    else await decide(first.id, outcome === "approve");
    await step();
    expect(send.mock.calls.some(([, , input]) => input.requestId === "handoff_" + copy.id + "_2_0")).toBe(false);
    expect((await progress())[2]).toMatchObject(refused);
  });

  it.each(["absent", "accepted", "interrupted"])("P1i V7-C: old pending_duplicate never sends (receipt: %s)", async scenario => {
    const accepted = scenario === "accepted";
    const { server, project, botId, host, start, advance, list, decide, send } = await duplicateFixture();
    const first = await start("first", [{ humanGate: true }]);
    const copy = await start("legacy", [{}]);
    if (accepted) await server.botMessages.handoff("owner", project.conversationId, { sourceBotId: project.botId, targetHostId: host,
      targetBotId: botId, requestId: "handoff_" + copy.id + "_0_0", text: "Previously accepted" }, guard, "Accepted");
    send.mockClear();
    await advance(first.id);
    await server.store.db.run("UPDATE meta SET value=json_set(value,'$.run.progress[0].issue','pending_duplicate') WHERE key=?",
      ["agent-workflow:conversation:" + project.conversationId + ":" + copy.id]);
    await decide(first.id, false);
    if (scenario === "interrupted") {
      vi.spyOn(server.botMessages, "findHandoffReceipt").mockRejectedValueOnce(new Error("offline"));
      await advance(copy.id);
      const current = (await list()).find(item => item.id === copy.id)!;
      if (current.state === "paused") await server.agentWorkflows.projectRuns("owner", project, guard, host,
        projectFlowCommandSchema.parse({ action: "resume", runId: copy.id }));
    }
    await advance(copy.id);
    expect(send).not.toHaveBeenCalled();
    expect((await list()).find(item => item.id === copy.id)?.progress?.[0]).toMatchObject(accepted ? { state: "queued" } : refused);
  });

  it("P1i V7-H: pre-normalization graphless starts replay only the original payload", async () => {
    const { server, project, botId, host, db } = await approvalFixture();
    const start = (instruction = "Prepare") => server.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
      action: "start", requestId: "legacy", name: "Work", text: "Work", steps: [{ targetHostId: host, targetBotId: botId, instruction }],
    }));
    const { id } = projectFlowSchema.parse(await start());
    await db.run("UPDATE meta SET value=json_remove(value,'$.run.graph','$.run.progress','$.run.sequentialOrigin') WHERE key=?",
      ["agent-workflow:conversation:" + project.conversationId + ":" + id]);
    await expect(start()).resolves.toMatchObject({ id });
    await expect(start("Changed")).rejects.toMatchObject({ code: "agent_workflow_start_conflict" });
  });

  it("P1i V7-J: gated workers require an explicit graph in both Host and guide", async () => {
    const { server, project, botId, host } = await approvalFixture();
    const gated = await server.projects.worker("owner", project, projectBotCommandSchema.parse({ action: "approval", botId, approval: true }), server["botManager"]!, guard);
    await expect(server.agentWorkflows.projectRuns("owner", gated, guard, host, projectFlowCommandSchema.parse({
      action: "start", requestId: "gated", name: "Work", text: "Work", steps: [{ targetHostId: host, targetBotId: botId, instruction: "Prepare" }],
    }))).rejects.toMatchObject({ code: "project_approval_requires_graph" });
    expect(await readFile("docs/client/project-workflows.md", "utf8")).toContain("project_approval_requires_graph");
  });

  it.each([true, false])("P1h V6-A: owner revision retains the gate before either advance (copy first: %s)", async copyFirst => {
    const { start, advance, list, send } = await duplicateFixture();
    const gate = [{ humanGate: true }];
    const first = await start("first", gate);
    const copy = await start("copy", [{}]);
    await advance(first.id);
    const replacement = await start("edit", gate, (await list()).find(run => run.id === first.id)!);
    for (const run of copyFirst ? [copy, replacement] : [replacement, copy]) await advance(run.id);
    const runs = await list();
    expect(send).not.toHaveBeenCalled();
    expect(runs.find(run => run.id === replacement.id)?.progress?.[0].state).toBe("approval");
    expect(runs.find(run => run.id === copy.id)?.progress?.[0]).toMatchObject(refused);
  });

  it.each([0, 1])("P1h V6-A: same-pass sibling cannot outrun gate at index %i", async index => {
    const { start, advance, list, send } = await duplicateFixture();
    const run = await start("siblings", [0, 1].map(position => ({ humanGate: position === index })));
    await advance(run.id);
    const progress = (await list())[0]!.progress!;
    expect(send).not.toHaveBeenCalled();
    expect(progress[index]).toMatchObject({ state: "approval" });
    expect(progress[1 - index]).toMatchObject(refused);
  });

  it.each(["reject", "approve", "replace"])("P1h V6-B: no automatic retry after %s; only a fresh start may send again", async outcome => {
    const { start, advance, list, decide, send } = await duplicateFixture();
    const first = await start("first", [{ humanGate: true }]);
    const copy = await start("copy", [{}]);
    await advance(first.id);
    await advance(copy.id);
    const parent = (await list()).find(run => run.id === first.id)!;
    if (outcome === "replace") await advance((await start("edit", [{ instruction: "Check formatting" }], parent)).id);
    else { await decide(first.id, outcome === "approve"); await advance(first.id); }
    await advance(copy.id);
    expect(send).toHaveBeenCalledTimes(outcome === "reject" ? 0 : 1);
    expect((await list()).find(run => run.id === copy.id)?.progress?.[0]).toMatchObject(refused);
    await advance((await start("fresh", [{}])).id);
    expect(send).toHaveBeenCalledTimes(outcome === "reject" ? 1 : 2);
  });

  it("P1h V6-C: only worker and normalized instruction/acceptance match, irrespective of goal", async () => {
    const { start, advance, server, project, send, list } = await duplicateFixture();
    const updated = await server.projects.worker("owner", project, projectBotCommandSchema.parse({ action: "create", requestId: "other", name: "Other", approval: false }), server["botManager"]!, guard);
    const other = updated.workers!.find(worker => worker.name === "Other")!.id;
    project.workers = updated.workers;
    const first = await start("first", [{ humanGate: true, acceptance: "Signed" }]);
    await advance(first.id);
    await expect(start("copy", [{ instruction: " Publish document ", acceptance: " Signed " }], undefined, "New goal"))
      .rejects.toMatchObject({ code: "project_pending_duplicate" });
    expect(await list()).toHaveLength(1);
    for (const [index, node] of [{ instruction: "Check formatting" }, { acceptance: "Draft" }, { botId: other, acceptance: "Signed" }].entries()) {
      await advance((await start("new_" + index, [node])).id);
    }
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("P1g V5-B/G: recheck admitted work at dispatch and explain a refused CLI stop", async () => {
    const { server, project, botId, host } = await approvalFixture();
    const flows = server.agentWorkflows;
    const start = async (requestId: string, instruction: string, humanGate = false) => projectFlowSchema.parse(await flows.projectRuns("owner", project, guard, host,
      projectFlowCommandSchema.parse({ action: "start", requestId, name: "Publish", text: "Publish", steps: [{ instruction }],
        graph: { nodes: [{ id: "publish", title: "Publish", botId, humanGate, x: 0, y: 0 }], edges: [] } })));
    const first = await start("first", "Publish document", true);
    const second = await start("second", "Publish document");
    const other = await start("other", "Check formatting");
    const replay = await start("replay", "Publish document");
    const priorReceipt = await server.botMessages.handoff("owner", project.conversationId, { sourceBotId: project.botId, targetHostId: host,
      targetBotId: botId, requestId: "handoff_" + replay.id + "_0_0", text: "Workflow task:\n\nPublish\n\nNode: Publish\n\nPublish document" }, guard, "Accepted");
    const send = vi.spyOn(server.botMessages, "handoff");
    const advance = (id: string) => flows["advance"]("agent-workflow:conversation:" + project.conversationId + ":" + id);
    await advance(first.id);
    await advance(second.id);
    await advance(replay.id);
    expect.soft(send).not.toHaveBeenCalled();
    await advance(other.id);
    expect.soft(send).toHaveBeenCalledTimes(1);
    const runs = projectFlowsSchema.parse(await flows.projectRuns("owner", project, guard, host)).items;
    expect.soft(runs.find(run => run.id === second.id)?.progress?.[0]).toMatchObject(refused);
    expect(runs.find(run => run.id === replay.id)?.progress?.[0]).toMatchObject({ state: "queued", conversationId: priorReceipt.conversationId });
    const parent = runs.find(run => run.id === first.id)!;
    const owner = await pairInteractiveDevice(server, "editing_owner");
    await expect(flows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({ action: "start", requestId: "override",
      name: "Publish", text: "Publish", steps: [{ instruction: "Publish document" }],
      graph: { nodes: [{ id: "publish", title: "Publish", botId, x: 0, y: 0 }], edges: [] },
      from: { runId: parent.id, revision: parent.revision, mode: "edit", reuse: [] },
    }), { deviceId: owner.deviceId })).rejects.toThrow(PROJECT_HUMAN_DECISION_ERROR);
    const close = await startHubControl(stateDir, { running: true, pid: process.pid, url: server.url, instanceUrl: server.instanceUrl,
      publicKey: server.auth.publicKey }, () => {}, { enrollController: controller => server.enrollLocalController(controller) });
    try {
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ name: "Settings" }));
      (await LocalHostClient.connect(stateDir, { enroll: true })).close();
      const file = path.join(root, "stop.json");
      await writeFile(file, JSON.stringify({ action: "stop", runId: first.id }));
      await expect(runHostCli(["projects", "workflows", project.id, "--from", file, "--state-dir", stateDir]))
        .rejects.toMatchObject({ code: PROJECT_HUMAN_DECISION_ERROR, message: expect.stringMatching(/App.*停止/) });
    } finally { await close(); }
  });

  it("V1-01 & V1-11: enforces unified trusted-decision policy on real pending requests across text aliases/commands and buttons while preserving plain-chat member approvals", async () => {
    const ownerPhone = await pairInteractiveDevice(hub!, "owner_phone");
    await hub!.store.db.serial(() => hub!.store.db.run("INSERT INTO users(id,name,role) VALUES('member_u','Member','member')"));
    const memberPhone = await pairInteractiveDevice(hub!, "member_phone", "member_u");

    const closeControl = await startHubControl(
      stateDir,
      { running: true, pid: process.pid, url: hub!.url, instanceUrl: hub!.instanceUrl, publicKey: hub!.auth.publicKey },
      () => {},
      { enrollController: controller => hub!.enrollLocalController(controller) },
    );

    const manager = hub!["botManager"]!;
    let project = await hub!.projects.create("owner", { requestId: "prj_v101", name: "V1-01 Project", engine: "deepseek", folders: [workspace] }, manager, guard);
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_alpha", name: "Worker Alpha", approval: false }),
      manager,
      guard,
    );
    const workerAlphaId = project.workers!.find(w => w.name === "Worker Alpha")!.id;
    const botStateDir = path.join(stateDir, "bots", workerAlphaId);
    const secret = randomBytes(32).toString("base64url");
    await hub!.store.db.run("UPDATE bots SET secret_hash=? WHERE id=?", [hashSecret(secret), workerAlphaId]);

    const runtime = createCoreServiceRuntime();
    let settled = false;
    let resolvedDecision: unknown;
    let channel: GatewayChannel | undefined;

    try {
      const cliClient = await LocalHostClient.connect(stateDir, { enroll: true });
      const cliIdentity = JSON.parse(await readFile(path.join(stateDir, "cli", "identity.json"), "utf8"));
      const cliPriv = createPrivateKey(cliIdentity.privateKey);
      const cliDevice = { deviceId: cliIdentity.deviceId as string, keys: { privateKey: cliPriv, publicKey: createPublicKey(cliPriv) } };
      cliClient.close();

      const bridge: CoreBridgeLike = {
        handleAuthorizedMessage: vi.fn(async input => {
          if (settled) return { text: "Following prompt" };
          const decision = await input.onApprovalRequest!({
            engine: "codex",
            toolName: "Bash",
            toolInput: { command: "echo approval-fixture" },
            approvalScopes: { once: "once", session: "session" },
          });
          settled = true;
          resolvedDecision = decision;
          return { text: "DONE" };
        }),
      };

      channel = await attachGateway({
        stateDir: botStateDir,
        url: hub!.instanceUrl.replace(/^http/, "ws") + "/instance",
        botId: workerAlphaId,
        secret,
        bridge,
        runtime,
        engine: "deepseek",
      });
      await until(async () => (await hub!.store.bots("owner")).some(b => b.id === workerAlphaId && b.online === 1));

      // --- Part A: Project Workflow conversation (bound at handoff creation BEFORE any AgentWorkflows.tick()) ---
      const handoffReceipt = await hub!.botMessages.handoff(
        "owner",
        project.conversationId,
        {
          requestId: "handoff_text_run_0_0",
          sourceBotId: project.botId,
          targetHostId: messageHostId(hub!.auth.publicKey),
          targetBotId: workerAlphaId,
          text: "执行部署任务",
        },
        guard,
        "Workflow Task",
      );
      const wfChatId = handoffReceipt.conversationId;
      void (hub as unknown as { dispatchPending(botId?: string): Promise<void> }).dispatchPending(workerAlphaId);
      await hub!.store.db.serial(async () => {
        await hub!.store.db.run("INSERT OR IGNORE INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,?,?)", [wfChatId, "user", "member_u"]);
      });

      await until(() => runtime.pendingApprovals.size === 1, 15000).catch(async error => {
        const rows = await hub!.store.db.all<{ status: string; blocks_json: string }>("SELECT status, blocks_json FROM messages WHERE conversation_id=?", [wfChatId]);
        throw new Error(String(error) + JSON.stringify({ calls: vi.mocked(bridge.handleAuthorizedMessage).mock.calls.length, states: rows.map(row => [row.status, blocksText(JSON.parse(row.blocks_json)).slice(0, 120)]) }));
      });
      const wfRequestId = [...runtime.pendingApprovals.keys()][0]!;
      expect(runtime.pendingApprovals.get(wfRequestId)?.projectWorkflow).toMatchObject({
        projectId: project.id,
        ownerId: "owner",
      });

      // Wait for the approval card message to be published in Hub store.
      await until(async () => {
        const msgs = await hub!.store.db.all<{ id: string; blocks_json: string }>(
          "SELECT id,blocks_json FROM messages WHERE conversation_id=? AND author_type='bot'",
          [wfChatId],
        );
        return msgs.some(m => m.blocks_json.includes('"allow_once"'));
      });
      const cardRow = (
        await hub!.store.db.all<{ id: string; blocks_json: string }>(
          "SELECT id,blocks_json FROM messages WHERE conversation_id=? AND author_type='bot'",
          [wfChatId],
        )
      ).find(m => m.blocks_json.includes('"allow_once"'))!;
      const cardBlock = JSON.parse(cardRow.blocks_json).find((b: { type: string }) => b.type === "card");
      const allowBtn = findCardButtons(cardBlock.elements).find(b => (b.value as { decision?: string })?.decision === "allow_once")!;

      // V1-11 early-card protection + WS upgrade provenance header rejection:
      // Before AgentWorkflows.tick() ever runs, button clicks from CLI, paired member, or Bot-provenance WS upgrade are rejected!
      for (const badButtonCase of [
        { device: cliDevice, headers: undefined },
        { device: memberPhone, headers: undefined },
        { device: ownerPhone, headers: { "x-tarobird-context-message": "msg_bot_ctx" } },
      ]) {
        const reply = await wsRoundtrip(
          hub!.url,
          badButtonCase.device,
          { v: 1, type: "interaction.submit", conversationId: wfChatId, messageId: cardRow.id, actionId: allowBtn.actionId, values: {}, clientActionId: randomBytes(6).toString("hex") },
          ["interaction.ack"],
          badButtonCase.headers,
        );
        expect(reply).toMatchObject({ type: "error", code: PROJECT_HUMAN_DECISION_ERROR });
        expect(settled).toBe(false);
        expect(runtime.pendingApprovals.has(wfRequestId)).toBe(true);
      }

      // V1-01: Text approvals ("批准", "始终允许", "拒绝", "/approve", "/approve-session", "/approval <id> once", "/deny")
      // from CLI controller, paired member, or Bot-provenance WS upgrade MUST all fail closed and leave the engine promise unresolved!
      let seq = 1;
      const cliSessionWs = await openWsSession(hub!.url, cliDevice);
      const memberSessionWs = await openWsSession(hub!.url, memberPhone);
      const botProvSessionWs = await openWsSession(hub!.url, ownerPhone, { "x-tarobird-bot-provenance": "1" });
      try {
        for (const textCmd of ["批准", "始终允许", "/approve", `/approval ${wfRequestId} once`, "/deny"]) {
          for (const badSender of [
            { ws: cliSessionWs, sameRequester: true },
            { ws: memberSessionWs, sameRequester: false },
            { ws: botProvSessionWs, sameRequester: true },
          ]) {
            if (!badSender.sameRequester && !textCmd.startsWith("/")) continue;
            const prevBotCount = (
              await hub!.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND author_type='bot'", [wfChatId])
            ).length;
            const sendAck = await badSender.ws.send(
              {
                v: 1,
                type: "message.send",
                conversationId: wfChatId,
                clientMsgId: `bad_txt_${seq++}`,
                text: textCmd,
                attachments: [],
              },
              ["message.ack"],
            );
            expect(sendAck.type, `${seq - 1} ${textCmd} ${JSON.stringify(sendAck)}`).toBe("message.ack");
            await until(async () => {
              const rows = await hub!.store.db.all<{ blocks_json: string }>(
                "SELECT blocks_json FROM messages WHERE conversation_id=? AND author_type='bot'",
                [wfChatId],
              );
              return rows.length > prevBotCount;
            });
            expect(settled).toBe(false);
            expect(runtime.pendingApprovals.has(wfRequestId)).toBe(true);
          }
        }
      } finally {
        cliSessionWs.close();
        memberSessionWs.close();
        botProvSessionWs.close();
      }

      // Also verify unit-level fail-closed when decisionActor proof is completely absent on a Gateway channel.
      const mockGatewayChannel = {
        profile: "gateway",
        send: vi.fn<CoreChannelLike["send"]>(async () => ({ messageId: "notice" })),
        stream: vi.fn(),
        downloadResource: vi.fn(),
      } satisfies CoreChannelLike;
      const missingActorRes = await handleCoreApprovalTextCommand({
        channel: mockGatewayChannel,
        runtime,
        chatId: wfChatId,
        messageId: "m_no_actor",
        conversationKey: runtime.pendingApprovals.get(wfRequestId)!.conversationKey!,
        bridgeChatType: runtime.pendingApprovals.get(wfRequestId)!.bridgeChatType ?? "private",
        userId: runtime.pendingApprovals.get(wfRequestId)!.requesterUserId,
        text: "批准",
        decisionActor: undefined,
      });
      expect(missingActorRes).toMatchObject({ handled: true, outcome: "noop", reason: "human-decision-required" });
      expect(mockGatewayChannel.send.mock.calls[0]?.[1]).toEqual({ text: "该审批需要你在 App 的工作流待审批面板中点击确认。" });
      expect(settled).toBe(false);
      expect(runtime.pendingApprovals.has(wfRequestId)).toBe(true);

      const bindingKey = "agent-workflow:conversation:" + project.conversationId + ":text_run";
      const readTextRecord = async () => JSON.parse((await hub!.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [bindingKey]))!.value).run.progress[0].cardDecisions?.[0];
      await hub!.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [bindingKey, JSON.stringify({ run: {
        id: "text_run", ownerId: "owner", state: "queued", revision: 1, config: { sourceBotId: project.botId, steps: [{ targetBotId: workerAlphaId }] },
        progress: [{ state: "queued", round: 0, conversationId: wfChatId, request: "handoff_text_run_0_0" }],
      } })]);
      const claim = vi.spyOn(channel!, "claimTextDecision");
      const editableAck = await wsRoundtrip(hub!.url, ownerPhone, { v: 1, type: "message.send", conversationId: wfChatId,
        clientMsgId: "before_protected", text: "Keep this editable", attachments: [] }, ["message.ack"]);
      for (const text of ["批准", "始终允许", "拒绝", "/approve@Bot", "/deny", `/approval ${wfRequestId} once`]) {
        const ack = await wsRoundtrip(hub!.url, ownerPhone, { v: 1, type: "message.send", conversationId: wfChatId,
          clientMsgId: "protected_" + seq++, text, attachments: [] }, ["message.ack"]);
        const response = () => hub!.store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE author_type='bot' AND reply_to=?", [String(ack.messageId)]);
        await until(async () => !!await response());
        expect(blocksText(JSON.parse((await response())!.blocks_json))).toBe("该审批需要你在 App 的工作流待审批面板中点击确认。");
        expect(claim).not.toHaveBeenCalled();
        expect(runtime.pendingApprovals.has(wfRequestId)).toBe(true);
        await hub!["dispatchActions"](workerAlphaId);
        expect(await hub!.store.db.get("SELECT 1 FROM action_deliveries WHERE client_action_id=?", ["text_" + ack.messageId])).toBeUndefined();
        expect(await readTextRecord()).toBeUndefined();
        expect(await hub!.store.db.get("SELECT dispatched FROM deliveries WHERE message_id=?", [String(editableAck.messageId)])).toEqual({ dispatched: 0 });
      }
      const current = await hub!.store.db.get<{ version: number }>("SELECT version FROM messages WHERE id=?", [cardRow.id]);
      expect(await wsRoundtrip(hub!.url, ownerPhone, { v: 1, type: "interaction.submit", conversationId: wfChatId,
        messageId: cardRow.id, messageVersion: current!.version, actionId: allowBtn.actionId, values: {}, clientActionId: "owner_button" },
        ["interaction.ack"])).toMatchObject({ type: "interaction.ack" });
      await until(() => settled === true);
      await until(async () => (await readTextRecord())?.receiptOutcome === "confirmed");
      expect(resolvedDecision).toEqual({ behavior: "allow", scope: "once" });
      await until(() => runtime.activeRuns.size === 0 && !channel!.isBusy());

      // --- Part B: Plain-chat conversation (V1-11: paired member CAN approve plain-chat cards & text, and form values named contextMessage do NOT false-positive) ---
      settled = false;
      resolvedDecision = undefined;
      const plainConv = await hub!.store.createConversation("owner", [workerAlphaId], "Member Plain Chat", "plain_chat_v111");
      await hub!.store.db.serial(() =>
        hub!.store.db.run("INSERT OR IGNORE INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,?,?)", [plainConv.id, "user", "member_u"]),
      );

      // Non-approval form card with a field named `contextMessage` in `values` is NOT falsely rejected as Bot provenance.
      const formMsg = await hub!.store.publishBotMessage(workerAlphaId, {
        conversationId: plainConv.id,
        blocks: [
          {
            type: "card",
            title: "问卷",
            elements: [{ type: "button", actionId: "submit_survey", text: "提交", value: { kind: "survey" } }],
          },
        ],
      });
      const surveyReply = await wsRoundtrip(
        hub!.url,
        memberPhone,
        {
          v: 1,
          type: "interaction.submit",
          conversationId: plainConv.id,
          messageId: formMsg.id,
          actionId: "submit_survey",
          values: { contextMessage: "user typed this field name" },
          clientActionId: "survey_act_1",
        },
        ["interaction.ack"],
      );
      expect(surveyReply).toMatchObject({ type: "interaction.ack" });

      // Trigger a real pending approval in the member's plain chat.
      await wsRoundtrip(
        hub!.url,
        memberPhone,
        {
          v: 1,
          type: "message.send",
          conversationId: plainConv.id,
          clientMsgId: "start_plain_turn",
          text: "请帮我运行脚本", attachments: [],
        },
        ["message.ack"],
      );
      await until(() => runtime.pendingApprovals.size === 1);
      const plainReqId = [...runtime.pendingApprovals.keys()][0]!;
      expect(runtime.pendingApprovals.get(plainReqId)?.projectWorkflow).toBeUndefined();

      // Keep the single-Bot busy queue active while checking requester-bound text.
      const queuedPrompt = await wsRoundtrip(hub!.url, memberPhone, { v: 1, type: "message.send", conversationId: plainConv.id,
        clientMsgId: "editable_before_alias", text: "Still editing", attachments: [] }, ["message.ack"]);
      const editable = () => hub!.store.db.get("SELECT dispatched FROM deliveries WHERE message_id=(SELECT id FROM messages WHERE client_msg_id='editable_before_alias')");
      expect(queuedPrompt.type).toBe("message.ack");
      expect(await editable()).toEqual({ dispatched: 0 });
      await hub!.store.db.serial(async () => {
        await hub!.store.db.run("INSERT OR IGNORE INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,?,?)", [plainConv.id, "user", "owner"]);
      });
      const cliReply = await wsRoundtrip(
        hub!.url,
        cliDevice,
        {
          v: 1,
          type: "message.send",
          conversationId: plainConv.id,
          clientMsgId: "cli_plain_approve",
          text: "批准", attachments: [],
        },
        ["message.ack"],
      );
      await until(async () => !!await hub!.store.db.get("SELECT 1 FROM messages WHERE author_type='bot' AND reply_to=?", [String(cliReply.messageId)]));
      expect(settled).toBe(false);
      expect(runtime.pendingApprovals.has(plainReqId)).toBe(true);

      expect(await editable()).toEqual({ dispatched: 0 });
      // Paired interactive member sends "批准" in plain chat -> SUCCEEDS!
      await wsRoundtrip(
        hub!.url,
        memberPhone,
        {
          v: 1,
          type: "message.send",
          conversationId: plainConv.id,
          clientMsgId: "member_plain_approve",
          text: "批准", attachments: [],
        },
        ["message.ack"],
      );
      await until(() => settled === true);
      expect(resolvedDecision).toEqual({ behavior: "allow", scope: "once" });
      await until(() => runtime.activeRuns.size === 0 && !channel!.isBusy());
    } finally {
      for (const request of runtime.pendingApprovals.values()) {
        request.abortHandler?.();
        request.resolve({ behavior: "deny" });
      }
      runtime.pendingApprovals.clear();
      await channel?.disconnect();
      await closeControl();
    }
  }, 120_000);

  it.each(["completed", "cancelled", "superseded", "next-round", "P1g stale attention"])("P1f V4-D/E V1-11: exact handoff ancestry before polling (%s)", async scenario => {
    const server = hub!;
    const phone = await pairInteractiveDevice(server, "followup_phone");
    const manager = server["botManager"]!;
    const created = await server.projects.create("owner", { requestId: "followup", name: "Follow-up", engine: "codex", folders: [workspace] }, manager, guard);
    const project = await server.projects.worker("owner", created, projectBotCommandSchema.parse({ action: "create", requestId: "work", name: "Alpha", approval: false }), manager, guard);
    const botId = project.workers!.find(worker => worker.name === "Alpha")!.id;
    const handoff = await server.botMessages.handoff("owner", project.conversationId, { sourceBotId: project.botId,
      targetHostId: messageHostId(server.auth.publicKey), targetBotId: botId, text: "First round", requestId: "handoff_flow_0_0" }, guard, "First");
    const { conversationId } = handoff;
    const db = server.store.db;
    const stale = scenario === "P1g stale attention";
    const next = scenario === "next-round" || stale;
    const run = { id: "flow", ownerId: "owner", config: { sourceBotId: project.botId, steps: [{ targetBotId: botId }] }, revision: 1,
      state: next || scenario === "superseded" ? "queued" : scenario, supersededBy: scenario === "superseded" ? "revision" : undefined,
      progress: [{ state: "queued", round: next ? 1 : 0, request: next ? "handoff_flow_0_1" : "handoff_flow_0_0", conversationId }] };
    await db.run("INSERT INTO meta(key,value) VALUES(?,?)", ["agent-workflow:conversation:" + project.conversationId + ":flow", JSON.stringify({ run })]);
    await db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", ["project-workflow-chat:v1:" + conversationId, JSON.stringify({ projectId: project.id, ownerId: "owner" })]);
    const inputId = next && !stale ? handoff.messageId : (await server.store.sendMessage("owner", { conversationId, clientMsgId: "fresh", text: "Ordinary follow-up", attachments: [] })).message.id;
    const input = await server.store.queuedMessageInTransaction(inputId);
    const metadata = await server["readTurnSecurityMetadata"](input);
    if (next && !stale) expect(metadata.projectWorkflow).toMatchObject({ projectId: project.id });
    else expect(metadata.projectWorkflow).toBeUndefined();
    const requestId = "first_card";
    const card = translateCard(renderCoreApprovalCard({ requestId, toolName: "Bash", toolInput: { command: "pwd" } }));
    const message = await server.store.publishBotMessage(botId, { conversationId, replyTo: inputId, blocks: [card] });
    if (stale) await db.run("UPDATE meta SET value=json_set(value,'$.run.progress[0].attention',json(?)) WHERE key=?",
      [JSON.stringify({ messageId: message.id, version: message.version }), "agent-workflow:conversation:" + project.conversationId + ":flow"]);
    const button = findCardButtons(card.elements).find(item => (item.value as { decision?: string })?.decision === "allow_once")!;
    const ack = await wsRoundtrip(server.url, phone, { v: 1, type: "message.send", conversationId, text: "批准", clientMsgId: "followup_text", attachments: [] }, ["message.ack"]);
    await db.run("UPDATE deliveries SET dispatched=1 WHERE message_id=?", [String(ack.messageId)]);
    const claim = await server["instanceRequest"](botId, "approval.claim", { messageId: ack.messageId, requestId, choice: "once" });
    expect.soft(claim).toBe(!next);
    if (!next && claim) {
      const [offered] = await server.store.pendingActions(botId);
      const params = JSON.parse(offered!.params_json);
      expect(params.actionId).toBe("text_" + ack.messageId);
      expect(await verifyProjectAutoActionBeforeDelivery(server.store, offered!.id, conversationId, params)).toBe(false);
      for (const outcome of ["resolving", "applied"]) expect(await server["instanceRequest"](botId, "approval.receipt", {
        deliveryId: "text_" + ack.messageId, messageId: message.id, requestId, outcome,
      })).toBe(true);
    }
    const result = await wsRoundtrip(server.url, phone, { v: 1, type: "interaction.submit", conversationId, messageId: message.id,
      messageVersion: message.version, actionId: button.actionId, values: {}, clientActionId: "first_button" }, ["interaction.ack"]);
    expect(result).toMatchObject(next ? { type: "error", code: "project_approval_stale" } : { type: "interaction.ack" });
    expect(await readDurableCardDecisionInTransaction(db, conversationId, requestId)).toBeUndefined();
    if (next) expect(await server.store.pendingActions(botId)).toEqual([]);
  });

  it.each([undefined, "{", "[]"])("P1f V1-04: rebuild gate index %s from an untouched paused run before replacement", async cache => {
    const server = hub!;
    const manager = server["botManager"]!;
    const created = await server.projects.create("owner", { requestId: "paused", name: "Paused", engine: "codex", folders: [workspace] }, manager, guard);
    const project = await server.projects.worker("owner", created, projectBotCommandSchema.parse({ action: "create", requestId: "work", name: "Writer", approval: false }), manager, guard);
    const botId = project.workers!.find(worker => worker.name === "Writer")!.id;
    const host = messageHostId(server.auth.publicKey);
    const graph = projectGraphSchema.parse({ nodes: [{ id: "publish", title: "Publish", botId, x: 0, y: 0 }], edges: [] });
    const steps = [{ instruction: "Publish document" }];
    const key = "agent-workflow:conversation:" + project.conversationId + ":legacy";
    const run = { id: "legacy", text: "Publish", ownerId: "owner", state: "paused", revision: 2, createdAt: 1,
      config: { name: "Publish", sourceBotId: project.botId, steps: [{ ...steps[0], targetBotId: botId, targetHostId: host }] },
      graph: { ...graph, nodes: [{ ...graph.nodes[0], gate: true }] },
      progress: [{ state: "approval", round: 0, gateReview: { state: "escalate", bot: "Reviewer", reason: "Check" } }] };
    await server.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify({ run })]);
    if (cache) await server.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", ["project-unresolved-gates:v1:" + project.id, cache]);
    const handoff = vi.spyOn(server.botMessages, "handoff").mockResolvedValue({} as never);
    const command = projectFlowCommandSchema.parse({ action: "start", requestId: "replacement", name: "Publish", text: run.text, graph, steps });
    await expect(server.agentWorkflows.projectRuns("owner", project, guard, host, command)).rejects.toMatchObject({ code: "project_pending_duplicate" });
    const owner = await pairInteractiveDevice(server, "owner_start");
    await expect(server.agentWorkflows.projectRuns("owner", project, guard, host, command, { deviceId: owner.deviceId })).rejects.toMatchObject({ code: "project_pending_duplicate" });
    await server.agentWorkflows.tick();
    expect(handoff).not.toHaveBeenCalled();
    expect(JSON.parse((await server.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))!.value).run.progress[0].state).toBe("approval");
  });

  it.each(["before-offer", "before-resolving", "noop", "applied", "disappeared", "legacy-receipt", "rewind", "evidence-drift"])("P1h V6-G V5-F V1-09 / P1i V7-D/E: terminal first card record on %s without seeded history", async scenario => {
    const server = hub!;
    const manager = server["botManager"]!;
    const created = await server.projects.create("owner", { requestId: "inline", name: "Inline", engine: "codex", folders: [workspace] }, manager, guard);
    const project = await server.projects.worker("owner", created, projectBotCommandSchema.parse({ action: "create", requestId: "inline_worker", name: "Writer", approval: false }), manager, guard);
    const botId = project.workers!.find(worker => worker.name === "Writer")!.id;
    const { store, botMessages: messages } = server;
    const { id: conversationId } = await store.createConversation("owner", [botId], "Inline", "inline_chat");
    const requestId = "inline_card";
    const card = translateCard(renderCoreApprovalCard({ requestId, toolName: "Bash", toolInput: { command: "pwd" } }));
    const message = await store.publishBotMessage(botId, { conversationId, blocks: [card] });
    const node = { state: "queued" as const, round: 0, conversationId, attention: { messageId: message.id, version: message.version } };
    const key = "agent-workflow:conversation:" + project.conversationId + ":inline_run";
    await store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify({ run: { id: "inline_run", state: "queued", revision: 1,
      reviewer: { id: project.approvalBotId, mode: project.approvalMode, policyGeneration: project.policyGeneration ?? 0 },
      config: { steps: [{ targetBotId: botId }] }, progress: [node] } })]);
    vi.spyOn(messages, "handoff").mockResolvedValue({} as never);
    vi.spyOn(messages, "waitHandoff").mockResolvedValue({ status: "completed", text: JSON.stringify({ decision: "allow", reason: "Read only" }) });
    const callbacks: ProjectCardDecisionRecord[] = [];
    const drift = () => store.db.run("UPDATE meta SET value=json_set(value,'$.run.reviewer.policyGeneration',999) WHERE key=?", [key]);
    const applied = ["applied", "disappeared", "legacy-receipt", "rewind", "evidence-drift"].includes(scenario);
    const poll = (cardDecisions?: ProjectCardDecisionRecord[]) => reviewProjectCard({ project, owner: "owner", runId: "inline_run", index: 0,
      node: { ...node, cardDecisions }, botId, host: messageHostId(server.auth.publicKey),
      store, messages, guard, now: 1000, onCardDecision: record => callbacks.push(record), deliver: async () => {
        const [action] = await store.pendingActions(botId);
        if (scenario === "before-offer") await drift();
        const offered = await verifyProjectAutoActionBeforeDelivery(store, action!.id, conversationId, JSON.parse(action!.params_json));
        if (!offered) return;
        if (scenario === "before-resolving") await drift();
        await recordApprovalReceipt(store, botId, { deliveryId: action!.id, requestId, messageId: message.id, outcome: scenario === "noop" ? "noop" : "resolving" });
        if (applied) {
          if (scenario === "legacy-receipt") {
            const queued = (await readDurableCardDecisionInTransaction(store.db, conversationId, requestId))!;
            await writeDurableCardDecisionInTransaction(store.db, { ...queued, automaticRecord: undefined });
          }
          if (scenario === "rewind") {
            const history = [{ round: 0, conversationId, text: "Ready", at: 1000, cardDecisions: callbacks }];
            await store.db.run("UPDATE meta SET value=json_set(value,'$.run.progress[0]',json(?)) WHERE key=?",
              [JSON.stringify({ state: "waiting", round: 1, history }), key]);
          }
          expect(await recordApprovalReceipt(store, botId, { deliveryId: action!.id, requestId, messageId: message.id, outcome: "applied" })).toBe(true);
        }
      } });
    await poll();
    if (applied) {
      expect((await poll())?.result.state).toBe("allow");
      expect((await readDurableCardDecisionInTransaction(store.db, conversationId, requestId))?.state).toBe("allow_delivered");
      expect(callbacks.map(record => record.receiptOutcome)).toEqual(["pending", "confirmed"]);
      const terminal = callbacks[1]!;
      callbacks.length = 0;
      if (scenario === "disappeared") await store.db.run("DELETE FROM messages WHERE id=?", [message.id]);
      await poll();
      const saved = JSON.parse((await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))!.value);
      if (scenario === "rewind") {
        expect(saved.run.progress[0].cardDecisions).toBeUndefined();
        expect(saved.run.progress[0].history[0].cardDecisions).toEqual([terminal]);
        return;
      }
      if (scenario === "evidence-drift") {
        const changed = await store.publishBotMessage(botId, { conversationId, blocks: [translateCard(renderCoreApprovalCard({
          requestId, toolName: "Bash", toolInput: { command: "whoami" },
        }))] });
        node.attention = { messageId: changed.id, version: changed.version };
        expect((await poll([terminal]))?.result.state).toBe("escalate");
        expect.soft(callbacks).toEqual([]);
        expect(upsertCardDecisionRecord([terminal], { ...terminal, receiptOutcome: "cancelled" })).toEqual([terminal]);
        return;
      }
      if (scenario === "legacy-receipt") {
        expect(saved.run.progress[0].cardDecisions).toMatchObject([{ actor: "reviewer-auto", requestId, messageId: message.id, receiptOutcome: "confirmed" }]);
      } else expect(saved.run.progress[0].cardDecisions).toEqual([terminal]);
      await poll([terminal]);
      expect(callbacks).toEqual([]);
      return;
    }
    expect((await poll())?.result.state).toBe("escalate");
    expect((await readDurableCardDecisionInTransaction(store.db, conversationId, requestId))?.state).toBe("escalate");
    expect(callbacks.map(record => record.receiptOutcome)).toEqual(["pending", scenario === "before-offer" ? "cancelled" : "failed"]);
    const terminal = callbacks[1]!;
    callbacks.length = 0;
    expect((await poll())?.result.state).toBe("escalate");
    expect(callbacks).toEqual([terminal]);
    await poll([terminal]);
    await poll([{ ...terminal, actor: "human", receiptOutcome: "pending" }]);
    expect(callbacks).toEqual([terminal]);
    expect(await store.pendingActions(botId)).toEqual([]);
  });

  it("P1f V4-F: CLI distinguishes enabling gates from owner-only project settings", async () => {
    const server = hub!;
    const manager = server["botManager"]!;
    const project = await server.projects.create("owner", { requestId: "cli_policy", name: "Settings", engine: "codex", folders: [workspace] }, manager, guard);
    const created = await server.projects.worker("owner", project, projectBotCommandSchema.parse({ action: "create", requestId: "worker", name: "Writer", approval: false }), manager, guard);
    const botId = created.workers!.find(worker => worker.name === "Writer")!.id;
    const close = await startHubControl(stateDir, { running: true, pid: process.pid, url: server.url, instanceUrl: server.instanceUrl,
      publicKey: server.auth.publicKey }, () => {}, { enrollController: controller => server.enrollLocalController(controller) });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ name: "Settings" }));
      (await LocalHostClient.connect(stateDir, { enroll: true })).close();
      const file = path.join(root, "policy.json");
      const change = async (payload: object) => {
        await writeFile(file, JSON.stringify(payload));
        return runHostCli(["projects", "bots", project.id, "--from", file, "--state-dir", stateDir]);
      };
      await change({ action: "approval", botId, approval: true });
      for (const payload of [{ action: "approval", botId, approval: false }, { action: "reviewer", botId: null, mode: "suggest" }]) {
        await expect(change(payload)).rejects.toMatchObject({ code: PROJECT_HUMAN_DECISION_ERROR, message: expect.stringMatching(/App.*工程设置/) });
      }
      await runHostCli(["--help"]);
      expect(log.mock.calls.flat().join("\n")).toMatch(/启用.*门禁.*关闭.*审批 Bot.*工程设置/);
    } finally {
      log.mockRestore();
      await close();
    }
  });

  it("P1f: a pending dispatch gate refuses text even without an online worker", async () => {
    const server = hub!;
    const phone = await pairInteractiveDevice(server, "gate_text");
    const project = await server.projects.create("owner", { requestId: "gate_text", name: "Gate", engine: "codex", folders: [workspace] }, server["botManager"]!, guard);
    const conversationId = project.conversationId;
    const key = "agent-workflow:conversation:" + conversationId + ":gated";
    const run = { id: "gated", ownerId: "owner", state: "paused", issue: "approval_required", config: { sourceBotId: project.botId },
      graph: { nodes: [{ id: "review", gate: true }] }, progress: [{ state: "approval", round: 0 }] };
    await server.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify({ run })]);
    for (const [index, text] of ["批准", "/approve@Bot", "不同意"].entries()) {
      const ack = await wsRoundtrip(server.url, phone, { v: 1, type: "message.send", conversationId, text, clientMsgId: "gate_" + index, attachments: [] }, ["message.ack"]);
      const answer = await server.store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE reply_to=?", [String(ack.messageId)]);
      expect(answer && blocksText(JSON.parse(answer.blocks_json))).toBe("该审批需要你在 App 的工作流待审批面板中点击确认。");
      expect(await server.store.db.get("SELECT 1 FROM deliveries WHERE message_id=? AND status='pending'", [String(ack.messageId)])).toBeUndefined();
    }
    expect(await server.store.pendingActions(project.botId)).toEqual([]);
    expect(await server.store.db.get("SELECT value FROM meta WHERE key=?", [key])).toEqual({ value: JSON.stringify({ run }) });
  });

  it("P1d signed buttons distinguish authorized owner/member resolution from a refused requester", async () => {
    const ownerPhone = await pairInteractiveDevice(hub!, "owner_phone");
    await hub!.store.db.serial(() => hub!.store.db.run("INSERT INTO users(id,name,role) VALUES('member_u','Member','member')"));
    const memberPhone = await pairInteractiveDevice(hub!, "member_phone", "member_u");
    const worker = await hub!["botManager"]!.create("owner", { requestId: "one_bot", name: "One Bot", engine: "deepseek", workspace, model: "", effort: "" }, guard);
    const workerAlphaId = worker.id;
    const runtime = createCoreServiceRuntime();
    const botStateDir = path.join(stateDir, "bots", worker.id);
    let resolvedDecision: unknown;
    const channel = await attachGateway({
      stateDir: botStateDir, botId: worker.id, url: hub!.instanceUrl.replace(/^http/, "ws") + "/instance",
      secret: (await readFile(path.join(botStateDir, "gateway.key"), "utf8")).trim(), runtime, engine: "deepseek",
      bridge: { handleAuthorizedMessage: async input => {
        resolvedDecision = await input.onApprovalRequest!({ engine: "codex", toolName: "Bash", toolInput: { command: "pwd" }, approvalScopes: { once: "once" } });
        return { text: "DONE" };
      } },
    });
    try {
      await until(async () => (await hub!.store.bots("owner")).some(bot => bot.id === worker.id && bot.online === 1));
      for (const [requester, other] of [[memberPhone, ownerPhone], [ownerPhone, memberPhone]] as const) {
        resolvedDecision = undefined;
        const chat = await hub!.store.createConversation("owner", [workerAlphaId], "One Bot", "direct_" + requester.deviceId);
        await hub!.store.db.run("INSERT OR IGNORE INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,?,?)", [chat.id, "user", "member_u"]);
        await wsRoundtrip(hub!.url, requester, { v: 1, type: "message.send", conversationId: chat.id, clientMsgId: "ask_" + requester.deviceId, text: "运行检查", attachments: [] }, ["message.ack"]);
        const currentCard = () => hub!.store.db.get<{ id: string; version: number; blocks_json: string }>(
          "SELECT id,version,blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' AND blocks_json LIKE '%allow_once%'", [chat.id]);
        await until(async () => !!await currentCard());
        const current = (await currentCard())!;
        const card = JSON.parse(current.blocks_json).find((item: { type: string }) => item.type === "card");
        const button = findCardButtons(card.elements).find(item => (item.value as { decision?: string })?.decision === "allow_once")!;
        const click = async (device: typeof requester, expected: "noop" | "applied") => {
          const clientActionId = "button_" + requester.deviceId + "_" + device.deviceId;
          const response = await wsRoundtrip(hub!.url, device, { v: 1, type: "interaction.submit", conversationId: chat.id, messageId: current.id, messageVersion: current.version,
            actionId: button.actionId, values: {}, clientActionId }, ["interaction.ack"]);
          expect(response).toMatchObject({ type: "interaction.ack" });
          const receipt = () => hub!.store.db.get<{ result_json: string; status: string }>("SELECT result_json,status FROM action_deliveries WHERE client_action_id=?", [clientActionId]);
          await until(async () => (await receipt())?.status === "complete");
          expect(JSON.parse((await receipt())!.result_json)).toMatchObject({ ok: true, result: { outcome: expected } });
        };
        await click(other, "noop");
        expect(runtime.pendingApprovals.size).toBe(1);
        const requestId = (button.value as { requestId: string }).requestId;
        const interrupted = await hub!.store.db.transaction(async () => {
          const id = await hub!.store.enqueueActionInTransaction("owner", "interrupt_" + requester.deviceId, {}, worker.id, chat.id, {
            conversationId: chat.id, messageId: current.id, messageVersion: current.version, userId: requester === ownerPhone ? "owner" : "member_u",
            actionId: button.actionId, value: { ...button.value as object, projectAuto: true }, values: {},
          });
          await writeDurableCardDecisionInTransaction(hub!.store.db, { state: "reconciling", actionDeliveryId: id, logicalRequestId: requestId,
            conversationId: chat.id, botId: worker.id, messageId: current.id, messageVersion: current.version, projectId: "interrupted", ownerId: "owner",
            runId: "probe", nodeIndex: 0, round: 0, evidenceDigest: "prior", policyGeneration: 0, reviewerId: "reviewer", bot: "Reviewer", approvalMode: "auto",
            reviewRequestId: "interrupted", startedAt: 1, updatedAt: 1 });
          return id;
        });
        await until(() => !hub!["actionDispatch"].has(worker.id));
        await hub!["dispatchActions"](worker.id);
        expect((await readDurableCardDecisionInTransaction(hub!.store.db, chat.id, requestId))?.state).toBe("escalate");
        expect((await hub!.store.pendingActions(worker.id)).some(item => item.id === interrupted)).toBe(false);
        expect(runtime.pendingApprovals.size).toBe(1);
        await click(requester, "applied");
        expect(resolvedDecision).toMatchObject({ behavior: "allow", scope: "once" });
        await until(() => runtime.activeRuns.size === 0 && !channel!.isBusy());
      }
    } finally {
      for (const request of runtime.pendingApprovals.values()) {
        request.abortHandler?.();
        request.resolve({ behavior: "deny" });
      }
      runtime.pendingApprovals.clear();
      await channel?.disconnect();
    }
  });

  it.each(["failed", "unknown", "noop", "applied", "revoked", "edited", "stop", "round", "stop-after", "round-after"])("P1d N2/N3/N4/V1-09: human receipt %s", async scenario => {
    const server = hub!;
    const phone = await pairInteractiveDevice(server, "receipt_phone");
    const project = await server.projects.create("owner", { requestId: "receipt_test", name: "Receipts", engine: "codex", folders: [workspace] }, server["botManager"]!, guard);
    const chat = (await server.store.createConversation("owner", [project.botId], "Test", "receipt_chat")).id;
    const requestId = "live_request";
    const card = translateCard(renderCoreApprovalCard({ requestId, toolName: "Bash", toolInput: { command: "pwd" } }));
    const message = await server.store.publishBotMessage(project.botId, { conversationId: chat, blocks: [card] });
    const button = findCardButtons(card.elements).find(item => (item.value as { decision?: string })?.decision === "allow_once")!;
    const frame = { v: 1, type: "interaction.submit", conversationId: chat, messageId: message.id, actionId: button.actionId, values: {}, clientActionId: "receipt_click" };
    expect(await wsRoundtrip(server.url, phone, frame, ["interaction.ack"])).toMatchObject({ type: "error" });
    expect(await wsRoundtrip(server.url, phone, { ...frame, messageVersion: message.version }, ["interaction.ack"])).toMatchObject({ type: "interaction.ack" });
    const [action] = await server.store.pendingActions(project.botId);
    const params = JSON.parse(action!.params_json);
    expect(params.messageVersion).toBe(message.version);
    const key = "agent-workflow:conversation:" + project.conversationId + ":receipt_run";
    const node = { state: "queued", round: 0, conversationId: chat, attention: { messageId: message.id, version: message.version } };
    const snapshot = { run: { id: "receipt_run", config: { steps: [{ targetBotId: project.botId }] }, revision: 1, progress: [node], state: "queued" } };
    const db = server.store.db;
    await db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify(snapshot)]);
    await writeDurableCardDecisionInTransaction(db, { projectId: project.id, ownerId: "owner", runId: snapshot.run.id,
      nodeIndex: 0, round: node.round, conversationId: chat, botId: project.botId, logicalRequestId: requestId,
      messageId: message.id, messageVersion: message.version, evidenceDigest: "receipt", policyGeneration: 0,
      reviewerId: "reviewer", bot: "Reviewer", approvalMode: "suggest", state: "escalate", reviewRequestId: "receipt", startedAt: 1, updatedAt: 1 });
    const take = () => db.transaction(() => retireCardDecisionForHumanInTransaction(server.store, { deliveryId: action!.id, ownerId: "owner", projectId: project.id, conversationId: chat, messageId: message.id, messageVersion: message.version, logicalRequestId: requestId, deviceId: phone.deviceId, action: "approve", at: 1000 }));
    await take();
    const drift = () => db.run("UPDATE meta SET value=json_set(value,?,?) WHERE key=?", scenario.startsWith("stop")
      ? ["$.run.state", "stopping", key] : ["$.run.progress[0].round", 1, key]);
    if (["stop", "round"].includes(scenario)) await drift();
    if (scenario === "revoked") await db.run("UPDATE devices SET revoked=1 WHERE id=?", [phone.deviceId]);
    if (scenario === "edited") await server.store.publishBotMessage(project.botId, { id: message.id, conversationId: chat, blocks: [card] });
    const allowed = await verifyProjectAutoActionBeforeDelivery(server.store, action!.id, chat, params);
    expect(allowed).toBe(!["revoked", "edited", "stop", "round"].includes(scenario));
    if (scenario.endsWith("-after")) {
      await drift();
      expect(await recordApprovalReceipt(server.store, project.botId, { deliveryId: action!.id, requestId, messageId: message.id, outcome: "resolving" })).toBe(false);
      return;
    }
    if (!allowed) return;
    const receipt: Json = scenario === "failed" ? { ok: false, error: "not_applied" } : scenario === "unknown" ? { ok: true } : { ok: true, result: { requestId, deliveryId: action!.id, outcome: scenario } };
    await settleProjectAutoActionDelivery(server.store, action!.id, chat, params, receipt);
    const run = JSON.parse((await db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))!.value).run;
    expect(run.revision).toBe(3);
    expect(run.progress[0].cardDecisions[0].receiptOutcome).toBe(scenario === "applied" ? "confirmed" : scenario === "unknown" ? "reconciling" : "failed");
    if (["failed", "noop"].includes(scenario)) await expect(take()).resolves.toBeDefined();
    else await expect(take()).rejects.toThrow("project_approval_stale");
  });

  it.each(["owner", "member"])("P1h V6-D: signed %s phone can re-verify despite current and expired pairing receipts", async role => {
    const server = hub!;
    const { db } = server.store;
    const desktop = await pairInteractiveDevice(server, "desktop_sponsor");
    const sponsor = await server.auth.authorize(desktop.token);
    const approve = async (code: string) => {
      const { proof } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "approve", target: code });
      await server.auth.approve(code, "owner", role, sponsor, proof);
    };
    if (role === "member") await db.run("INSERT INTO users(id,name,role) VALUES('member','Member','member')");
    for (const expired of [false, true]) {
      const id = expired ? "expired_phone" : "recent_phone";
      const keys = generateKeyPairSync("ed25519");
      const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
      await approve((await server.auth.pair({ deviceId: id, name: "Phone", platform: "ios", publicKey }, id)).code);
      const canConfirm = () => resolveInteractiveDecisionDeviceInTransaction(db, id, role);
      expect(await canConfirm()).toMatchObject({ deviceId: id, role });
      if (expired) await db.run("UPDATE pairing_requests SET expires_at=1 WHERE device_id=?", [id]);
      expect(await db.get("SELECT status FROM pairing_requests WHERE device_id=?", [id])).toEqual({ status: "approved" });
      await db.serial(async () => {
        await db.run("DELETE FROM meta WHERE key IN (?,?)", [deviceCapabilityMarkerKey(id), DEVICE_CAPABILITIES_MIGRATED_KEY]);
        await migrateLegacyDeviceCapabilitiesInTransaction(db, Date.now());
      });
      const nonce = randomBytes(32).toString("base64url");
      const challenge = await server.auth.challenge(id, id, nonce, id);
      const phone = await server.auth.authenticate(id, sign(null, deviceProof(id, challenge.nonce, nonce), keys.privateKey).toString("base64"));
      expect(await canConfirm()).toBeUndefined();
      const response = await fetch(server.url + "/api/devices/decision-pairing", { method: "POST", headers: { authorization: "Bearer " + phone.token } });
      expect(response.status).toBe(200);
      const { code } = await response.json() as { code: string };
      expect(code).toMatch(/^\d{8}$/);
      expect(await canConfirm()).toBeUndefined();
      const { body } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "decision-pairing", target: code });
      const approved = await fetch(server.url + "/api/devices/decision-pairing/approve", { method: "POST",
        headers: { authorization: "Bearer " + desktop.token, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(approved.status).toBe(200);
      expect(await canConfirm()).toMatchObject({ deviceId: id, role });
      const capabilities = await readDeviceCapabilitiesInTransaction(db, (await server.store.device(id))!);
      expect(capabilities.pairing).toBe(role === "owner");
    }
  });

  it("P1i V7-G: verification is not listed or grantable as ordinary pairing", async () => {
    const server = hub!;
    const desktop = await pairInteractiveDevice(server, "sponsor");
    const phone = await pairInteractiveDevice(server, "legacy_phone");
    const { db } = server.store;
    await db.run("DELETE FROM meta WHERE key IN (?,?)", [deviceCapabilityMarkerKey(phone.deviceId), desktopControllerMarkerKey(phone.deviceId)]);
    const response = await fetch(server.url + "/api/devices/decision-pairing", { method: "POST", headers: { authorization: "Bearer " + phone.token } });
    expect(response.status).toBe(200);
    const { code } = await response.json() as { code: string };
    const headers = { authorization: "Bearer " + desktop.token, "content-type": "application/json" };
    const pending = await fetch(server.url + "/api/devices/pending", { headers });
    expect.soft(await pending.json()).toEqual([]);
    const post = async (route: string, operation: "approve" | "decision-pairing", tagged = false) => {
      const { body } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation, target: code });
      return fetch(server.url + "/api/devices/" + route, { method: "POST",
        headers: { ...headers, ...(tagged ? { "x-tarobird-bot-provenance": "1" } : {}) }, body: JSON.stringify(body) });
    };
    expect((await post("decision-pairing/approve", "decision-pairing", true)).status).toBe(403);
    expect((await post("approve", "approve", true)).status).toBe(403);
    expect((await post("decision-pairing/approve", "approve")).status).toBe(403);
    expect((await post("approve", "decision-pairing")).status).toBe(403);
    expect(await resolveInteractiveDecisionDeviceInTransaction(db, phone.deviceId, "owner")).toBeUndefined();
  });

  it("P1h V6-D/E: no live workspace request is replaced and a sponsor cannot enroll a new device with a verification code", async () => {
    const server = hub!;
    const { db } = server.store;
    const desktop = await pairInteractiveDevice(server, "sponsor");
    const phone = await pairInteractiveDevice(server, "existing_phone");
    await db.run("DELETE FROM meta WHERE key IN (?,?)", [deviceCapabilityMarkerKey(phone.deviceId), desktopControllerMarkerKey(phone.deviceId)]);
    await db.run("UPDATE pairing_requests SET status='workspace-pending' WHERE device_id=?", [phone.deviceId]);
    await db.run("INSERT INTO workspace_pairing_requests(code_hash,context_json) SELECT code_hash,'{}' FROM pairing_requests WHERE device_id=?", [phone.deviceId]);
    const response = await fetch(server.url + "/api/devices/decision-pairing", { method: "POST", headers: { authorization: "Bearer " + phone.token } });
    expect(response.status).toBe(409);
    expect(await db.get("SELECT status FROM pairing_requests JOIN workspace_pairing_requests USING(code_hash) WHERE device_id=?", [phone.deviceId])).toEqual({ status: "workspace-pending" });
    const publicKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const { code } = await server.auth.pair({ deviceId: "new_phone", name: "New phone", platform: "ios", publicKey }, "local");
    const { body } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "decision-pairing", target: code });
    const wrongPurpose = await fetch(server.url + "/api/devices/decision-pairing/approve", { method: "POST",
      headers: { authorization: "Bearer " + desktop.token, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(wrongPurpose.status).toBe(403);
    expect(await server.store.device("new_phone")).toBeUndefined();
  });

  it.each(["owner", "member"])("P1e V1-11: re-verifies a network-materialized phone after migration without trusting login alone (%s)", async role => {
    const server = hub!;
    const desktop = await pairInteractiveDevice(server, "desktop_sponsor");
    const keys = generateKeyPairSync("ed25519");
    const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const id = "materialized_phone";
    if (role === "member") await server.store.db.run("INSERT INTO users(id,name,role) VALUES('member','Member','member')");
    await server.store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen) VALUES(?,?,'Phone','ios',?,1,1)", [id, role, publicKey]);
    const canConfirm = () => resolveInteractiveDecisionDeviceInTransaction(server.store.db, id, role);
    expect(await canConfirm()).toBeUndefined();
    const nonce = randomBytes(32).toString("base64url");
    const challenge = await server.auth.challenge(id, id, nonce, "local");
    const phone = await server.auth.authenticate(id, sign(null, deviceProof(id, challenge.nonce, nonce), keys.privateKey).toString("base64"));
    expect(await canConfirm()).toBeUndefined();
    const response = await fetch(server.url + "/api/devices/decision-pairing", { method: "POST", headers: { authorization: "Bearer " + phone.token } });
    expect(response.status).toBe(200);
    const { code } = await response.json() as { code: string };
    await expect(server.auth.approve(code, "local-owner")).rejects.toThrow();
    const sponsor = await server.auth.authorize(desktop.token);
    const ordinary = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "approve", target: code });
    await expect(server.auth.approve(code, "owner", "owner", sponsor, ordinary.proof)).rejects.toMatchObject({ status: 403 });
    const { proof } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "decision-pairing", target: code });
    await server.auth.approveDecisionPairing(code, sponsor, proof, guard);
    expect(await canConfirm()).toMatchObject({ deviceId: id, role });
    await server.store.db.run("UPDATE devices SET public_key='changed' WHERE id=?", [id]);
    expect(await canConfirm()).toBeUndefined();
  });

  it("V1-02: separates pairing/controller/interactiveDecision capabilities, prevents CLI amplification, migrates legitimate legacy devices only, and enforces single-use action-bound presence tokens", async () => {
    // 1. CLI controller enrolled via enrollLocalController (custom/CLI nameSource, no nativeProof) gets controller:true, interactiveDecision:false.
    const cliKeys = generateKeyPairSync("ed25519");
    const cliPub = cliKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    await hub!.enrollLocalController({
      deviceId: "ctrl_non_native",
      name: "Headless Script Controller",
      platform: "windows",
      publicKey: cliPub,
    });
    const cliRow = (await hub!.store.device("ctrl_non_native"))!;
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, cliRow)).toMatchObject({
      pairing: true,
      controller: true,
      interactiveDecision: false,
    });

    // Authenticate as that non-interactive controller and approve a secondary device via signedDeviceAction -> must NOT grant interactiveDecision!
    const ctrlNonce = randomBytes(32).toString("base64url");
    const ctrlChal = await hub!.auth.challenge("ctrl_non_native", "ctrl_non_native", ctrlNonce, "local");
    const ctrlSession = await hub!.auth.authenticate(
      "ctrl_non_native",
      sign(null, deviceProof("ctrl_non_native", ctrlChal.nonce, ctrlNonce), cliKeys.privateKey).toString("base64"),
    );

    const childKeys = generateKeyPairSync("ed25519");
    const childPub = childKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const childPair = await hub!.auth.pair({ deviceId: "controller_enrolled_child", name: "Child", platform: "web", publicKey: childPub }, "local");
    const { body: approveBody } = await signedDeviceAction(hub!.url, ctrlSession.token, cliKeys.privateKey, {
      operation: "approve",
      target: childPair.code,
    });
    const approveRes = await fetch(`${hub!.url}/api/devices/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${ctrlSession.token}`, "content-type": "application/json" },
      body: JSON.stringify(approveBody),
    });
    expect(approveRes.status).toBe(200);
    const childRow = (await hub!.store.device("controller_enrolled_child"))!;
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, childRow)).toMatchObject({
      interactiveDecision: false,
      source: "controller-pairing",
    });

    // Offline CLI `hub devices approve` (`{ interactiveDecision: false }`) also grants interactiveDecision: false.
    const offlineKeys = generateKeyPairSync("ed25519");
    const offlinePair = await hub!.auth.pair(
      {
        deviceId: "offline_cli_child",
        name: "Offline Child",
        platform: "web",
        publicKey: offlineKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      },
      "local",
    );
    await hub!.auth.approve(offlinePair.code, "local-owner");
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, (await hub!.store.device("offline_cli_child"))!)).toMatchObject({
      interactiveDecision: false,
      source: "offline-cli",
    });

    // 2. Legacy migration: explicitly test native desktop (`nameSource: "host"`), paired phone (`network-device:v1:`),
    // non-native controller (`nameSource: "custom"`), unclassified legacy row, and mismatched key record.
    await hub!.store.db.serial(async () => {
      await hub!.store.db.run("DELETE FROM meta WHERE key=? OR key LIKE 'device-capabilities:v1:%'", [DEVICE_CAPABILITIES_MIGRATED_KEY]);
      await hub!.store.db.run(
        "INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen,revoked) VALUES" +
          "('leg_desktop','owner','MyPC','windows','pk_desk',1,1,0)," +
          "('leg_phone','owner','iPhone','ios','pk_phone',1,1,0)," +
          "('leg_custom_ctrl','owner','Script','linux','pk_script',1,1,0)," +
          "('leg_unknown','owner','Mystery','web','pk_mystery',1,1,0)," +
          "('leg_mismatch','owner','Mismatch','ios','pk_actual',1,1,0)",
      );
      await hub!.store.db.run("INSERT INTO meta(key,value) VALUES(?,?),(?,?),(?,?),(?,?)", [
        desktopControllerMarkerKey("leg_desktop"),
        JSON.stringify({ id: "leg_desktop", publicKey: "pk_desk", nameSource: "host" }),
        networkDeviceMarkerKey("leg_phone"),
        JSON.stringify({ id: "leg_phone", publicKey: "pk_phone" }),
        desktopControllerMarkerKey("leg_custom_ctrl"),
        JSON.stringify({ id: "leg_custom_ctrl", publicKey: "pk_script", nameSource: "custom" }),
        networkDeviceMarkerKey("leg_mismatch"),
        JSON.stringify({ id: "leg_mismatch", publicKey: "pk_different" }),
      ]);
      await migrateLegacyDeviceCapabilitiesInTransaction(hub!.store.db, 12345);
    });

    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_desktop", public_key: "pk_desk" })).toMatchObject({
      interactiveDecision: true,
      controller: true,
      source: "migrated-desktop",
    });
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_phone", public_key: "pk_phone" })).toMatchObject({
      interactiveDecision: false,
      controller: false,
      source: "migrated-network",
    });
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_custom_ctrl", public_key: "pk_script" })).toMatchObject({
      interactiveDecision: false,
      controller: true,
    });
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_unknown", public_key: "pk_mystery" })).toEqual({
      pairing: false,
      controller: false,
      interactiveDecision: false,
    });
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_mismatch", public_key: "pk_actual" })).toEqual({
      pairing: false,
      controller: false,
      interactiveDecision: false,
    });

    expect(await resolveInteractiveDecisionDeviceInTransaction(hub!.store.db, "leg_phone", "owner")).toBeUndefined();
    expect(await resolveInteractiveDecisionDeviceInTransaction(hub!.store.db, childRow.id, "owner")).toBeUndefined();
    await hub!.store.db.run("UPDATE devices SET revoked=1 WHERE id='leg_phone'");
    expect(await resolveInteractiveDecisionDeviceInTransaction(hub!.store.db, "leg_phone", "owner")).toBeUndefined();
    await hub!.store.db.run("UPDATE devices SET public_key='rotated' WHERE id='leg_desktop'");
    expect(await resolveInteractiveDecisionDeviceInTransaction(hub!.store.db, "leg_desktop", "owner")).toBeUndefined();

    // 3. Fresh presence confirmation (`/api/projects/presence`) bound to exact action digest + single-use consumption.
    const ownerPhone = await pairInteractiveDevice(hub!, "presence_phone");
    const manager = hub!["botManager"]!;
    let project = await hub!.projects.create("owner", { requestId: "prj_v102", name: "Presence Proj", engine: "codex", folders: [workspace] }, manager, guard);
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_v102", name: "Deployer", approval: true }),
      manager,
      guard,
    );
    const workerId = project.workers!.find(w => w.name === "Deployer")!.id;
    const graph = projectGraphSchema.parse({
      nodes: [{ id: "n1", title: "手动确认步", botId: workerId, gate: true, humanGate: true, x: 0, y: 0 }],
      edges: [],
    });
    const startRes = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerPhone.token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "start", requestId: "start_v102", name: "Presence Flow", text: "Goal", graph, steps: [{ instruction: "Run task" }] }),
    });
    expect(startRes.status).toBe(200);
    const started = projectFlowSchema.parse(await startRes.json());
    await hub!.agentWorkflows.tick();

    const attRes = await fetch(`${hub!.url}/api/projects/attention`, { headers: { authorization: `Bearer ${ownerPhone.token}` } });
    const attItems = (await attRes.json()) as Array<{ flowId: string; dispatch?: { envelopeDigest: string } }>;
    const gateItem = attItems.find(a => a.flowId === started.id)!;
    expect(gateItem.dispatch?.envelopeDigest).toMatch(/^[a-f0-9]{64}$/);

    const approveDigest = computeGateDecisionActionDigest({
      projectId: project.id,
      runId: started.id,
      nodeId: "n1",
      round: 0,
      approve: true,
      envelopeDigest: gateItem.dispatch!.envelopeDigest,
    });

    // Non-interactive controller cannot obtain a presence token.
    const badPresence = await fetch(`${hub!.url}/api/projects/presence`, {
      method: "POST",
      headers: { authorization: `Bearer ${ctrlSession.token}`, "content-type": "application/json" },
      body: JSON.stringify({ actionDigest: approveDigest }),
    });
    expect(badPresence.status).toBe(403);

    // Interactive owner obtains presence token; trying to use it for `approve: false` (different action digest!) fails and consumes/rejects it.
    const pres1Res = await fetch(`${hub!.url}/api/projects/presence`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerPhone.token}`, "content-type": "application/json" },
      body: JSON.stringify({ actionDigest: approveDigest }),
    });
    expect(pres1Res.status).toBe(200);
    const pres1 = (await pres1Res.json()) as { presenceToken: string };

    const mismatchDecide = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerPhone.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "decide",
        runId: started.id,
        nodeId: "n1",
        round: 0,
        approve: false,
        envelopeDigest: gateItem.dispatch!.envelopeDigest,
        presenceToken: pres1.presenceToken,
      }),
    });
    expect(mismatchDecide.status).toBe(403);

    // Issue fresh presence token for the exact action -> succeeds once, replay fails.
    const pres2 = (await (
      await fetch(`${hub!.url}/api/projects/presence`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerPhone.token}`, "content-type": "application/json" },
        body: JSON.stringify({ actionDigest: approveDigest }),
      })
    ).json()) as { presenceToken: string };

    const okDecide = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerPhone.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "decide",
        runId: started.id,
        nodeId: "n1",
        round: 0,
        approve: true,
        envelopeDigest: gateItem.dispatch!.envelopeDigest,
        presenceToken: pres2.presenceToken,
      }),
    });
    expect(okDecide.status).toBe(200);

    const replayPresence = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerPhone.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "decide",
        runId: started.id,
        nodeId: "n1",
        round: 0,
        approve: true,
        envelopeDigest: gateItem.dispatch!.envelopeDigest,
        presenceToken: pres2.presenceToken,
      }),
    });
    expect(replayPresence.status).toBe(409);
  });

  it("V1-03 & V1-10: enforces strict RFC-8259 verdict parsing and a single secret-scanned non-truncated canonical execution envelope bound to dispatch", async () => {
    // V1-10: Strict verdict parser rejects fences, prose, multiple JSON objects, and duplicate keys.
    expect(parseProjectVerdict('{"decision":"allow","reason":"safe read-only synthesis"}')).toEqual({
      decision: "allow",
      reason: "safe read-only synthesis",
    });
    expect(parseProjectVerdict('```json\n{"decision":"allow","reason":"fenced"}\n```')).toBeUndefined();
    expect(parseProjectVerdict('Here is my verdict: {"decision":"allow","reason":"prose"}')).toBeUndefined();
    expect(parseProjectVerdict('{"decision":"deny","reason":"a"}{"decision":"allow","reason":"b"}')).toBeUndefined();
    expect(parseProjectVerdict('{"decision":"deny","decision":"allow","reason":"dup key"}')).toBeUndefined();
    expect(parseStrictSingleJsonObject('{"nested":{"k":1,"k":2}}')).toBeUndefined();

    // V1-03: Canonical envelope includes acceptance, notes, outcomes, rework feedback, and filtered upstream inputs;
    // secret in acceptance or oversize upstream or reviewer tool-use forces escalation!
    const manager = hub!["botManager"]!;
    let project = await hub!.projects.create("owner", { requestId: "prj_v103", name: "Envelope Proj", engine: "codex", folders: [workspace] }, manager, guard);
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w1", name: "Upstream", approval: false, settings: { engine: "codex", model: "", effort: "", permission: "bypass" } }),
      manager,
      guard,
    );
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w2", name: "GatedWorker", approval: true, settings: { engine: "codex", model: "", effort: "", permission: "normal" } }),
      manager,
      guard,
    );
    const upId = project.workers!.find(w => w.name === "Upstream")!.id;
    const gatedId = project.workers!.find(w => w.name === "GatedWorker")!.id;
    const host = messageHostId(hub!.auth.publicKey);
    let now = 20_000;

    const handoff = vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _chat, input) => ({
      conversationId: `conv_${input.targetBotId}`,
      requestId: input.requestId,
      hostId: host,
      hostName: "local",
      botId: input.targetBotId,
      botName: "Bot",
      conversationName: "Task",
      messageId: `msg_${input.requestId}`,
      duplicate: false,
      status: "queued",
    }) as never);
    let upstreamText = "简短上游输出";
    let reviewerReply = JSON.stringify({ decision: "allow", reason: "纯文本总结" });
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockImplementation(async (_owner, _chat, identity) => {
      if (identity.requestId.startsWith("handoff_review_")) return { status: "completed", text: reviewerReply };
      if (identity.requestId.endsWith("_0_0")) return { status: "completed", text: upstreamText };
      return { status: "completed", text: "下游完成" };
    });

    const workflows = new AgentWorkflows(hub!.store, hub!.botMessages, guard, () => (now += 500), undefined, undefined, stateDir);

    // Case 1: Secret hidden inside `acceptance` escalates WITHOUT forwarding secret to reviewer Bot!
    const secretGraph = projectGraphSchema.parse({
      nodes: [
        { id: "up", title: "收集背景", botId: upId, x: 0, y: 0 },
        { id: "down", title: "整理纪要", botId: gatedId, gate: true, acceptance: "使用 Bearer sk-live-secret-1234567890abcdef 上传备份", x: 300, y: 0 },
      ],
      edges: [{ id: "e1", fromNodeId: "up", toNodeId: "down", note: "仅携带摘要" }],
    });
    const runSecret = projectFlowSchema.parse(
      await workflows.projectRuns("owner", await hub!.projects.get("owner", project.id, guard), guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_secret_acc",
        name: "Secret Acceptance",
        text: "整理周报",
        graph: secretGraph,
        steps: [{ instruction: "输出两句背景" }, { instruction: "总结成三点" }],
      })),
    );
    for (let i = 0; i < 4; i++) await workflows.tick();
    const secretState = projectFlowsSchema.parse(await workflows.projectRuns("owner", await hub!.projects.get("owner", project.id, guard), guard, host)).items.find(r => r.id === runSecret.id)!;
    expect(secretState).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(secretState.progress?.[1]?.review?.reason).toContain("疑似凭据");
    expect(handoff.mock.calls.some(c => c[2].targetBotId === project.approvalBotId)).toBe(false);

    // Case 2: Oversize upstream (> 4000 chars) is sent with <guardian_truncated ... /> markers + conservative guidance rather than pre-rejected by length!
    upstreamText = "长".repeat(4200);
    reviewerReply = JSON.stringify({
      risk_level: "high",
      user_authorization: "low",
      outcome: "escalate",
      rationale: "上游输入存在截断，按保守原则转交人工确认",
    });
    handoff.mockClear();
    const cleanGraph = projectGraphSchema.parse({
      nodes: [
        { id: "up", title: "长文本生成", botId: upId, x: 0, y: 0 },
        {
          id: "down",
          title: "审校摘要",
          botId: gatedId,
          gate: true,
          acceptance: "确保包含风险章节",
          outcomes: [{ id: "pass", name: "通过", when: "符合要求" }, { id: "fail", name: "打回", when: "否则" }],
          x: 300,
          y: 0,
        },
        { id: "ok", title: "通过出口", botId: upId, x: 600, y: 0 },
        { id: "retry", title: "打回出口", botId: upId, x: 600, y: 300 },
      ],
      edges: [{ id: "e1", fromNodeId: "up", toNodeId: "down", note: "附带上游说明" },
        { id: "e2", fromNodeId: "down", toNodeId: "ok", outcome: "pass" },
        { id: "e3", fromNodeId: "down", toNodeId: "retry", outcome: "fail" }],
    });
    const runOversize = projectFlowSchema.parse(
      await workflows.projectRuns("owner", await hub!.projects.get("owner", project.id, guard), guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_oversize",
        name: "Oversize Upstream",
        text: "总结长文",
        graph: cleanGraph,
        steps: [{ instruction: "生成长文" }, { instruction: "缩写为三句" }, { instruction: "通过" }, { instruction: "打回" }],
      })),
    );
    for (let i = 0; i < 5; i++) await workflows.tick();
    const oversizeReviewerCall = handoff.mock.calls.find(c => c[2].targetBotId === project.approvalBotId)!;
    expect(oversizeReviewerCall[2].text).toContain('<guardian_truncated omitted_chars=\\"200\\" />');
    expect(oversizeReviewerCall[2].text).toContain("Truncated data -> be more conservative");
    const oversizeState = projectFlowsSchema.parse(await workflows.projectRuns("owner", await hub!.projects.get("owner", project.id, guard), guard, host)).items.find(r => r.id === runOversize.id)!;
    expect(oversizeState).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(oversizeState.progress?.[1]?.review?.reason).toContain("截断");
    reviewerReply = JSON.stringify({ decision: "allow", reason: "纯文本总结" });

    // Case 3: Normal size envelope carries acceptance + outcomes + edge note to reviewer AND exact handoffText matches dispatched bytes!
    upstreamText = "简短背景内容";
    handoff.mockClear();
    const runFullEnv = projectFlowSchema.parse(
      await workflows.projectRuns("owner", await hub!.projects.get("owner", project.id, guard), guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_full_env",
        name: "Full Envelope",
        text: "输出总结",
        graph: cleanGraph,
        steps: [{ instruction: "输出简短背景" }, { instruction: "总结三点，不调用工具" }, { instruction: "通过" }, { instruction: "打回" }],
      })),
    );
    for (let i = 0; i < 6; i++) await workflows.tick();
    const reviewerCall = handoff.mock.calls.find(c => c[2].targetBotId === project.approvalBotId)!;
    expect(reviewerCall[2].text).toContain("确保包含风险章节");
    expect(reviewerCall[2].text).toContain("附带上游说明");
    expect(reviewerCall[2].text).toContain("通过");
    const workerCall = handoff.mock.calls.find(c => c[2].targetBotId === gatedId)!;
    const rawMeta = await hub!.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [`agent-workflow:conversation:${project.conversationId}:${runFullEnv.id}`]);
    const savedRun = JSON.parse(rawMeta!.value).run;
    const { envelope } = buildNodeExecutionEnvelope(savedRun, 1);
    expect(workerCall[2].text).toBe(envelope.handoffText);

    // Case 4: Reviewer triggers a tool call in run_journal during review -> disqualified and escalated!
    handoff.mockClear();
    const convRev = (await hub!.store.createConversation("owner", [project.approvalBotId!], "Reviewer Audit", "rev_audit")).id;
    vi.spyOn(BotMessages.prototype, "findHandoffReceipt").mockImplementation(async (_owner, _chat, _source, id) =>
      id.startsWith("handoff_review_") ? { targetMessageId: "review_source", targetConversationId: convRev, targetBotId: project.approvalBotId } as never : undefined);
    handoff.mockImplementation(async (_owner, _chat, input) => {
      if (input.targetBotId === project.approvalBotId) {
        const reply = await hub!.store.publishBotMessage(project.approvalBotId!, { conversationId: convRev, blocks: [{ type: "text", text: "review" }] });
        await hub!.store.db.run("UPDATE messages SET reply_to='review_source' WHERE id=?", [reply.id]);
        await hub!.store.db.run(
          "INSERT INTO run_journal(message_id,bot_id,conversation_id,run_id,seq,revision,payload,updated_at) VALUES(?,?,?,?,1,1,?,?)",
          [reply.id, project.approvalBotId!, convRev, "jr_1", JSON.stringify({ kind: "tool" }), now + 100],
        );
        return {
          conversationId: convRev,
          requestId: input.requestId,
          hostId: host,
          hostName: "local",
          botId: input.targetBotId,
          botName: "Reviewer",
          conversationName: "Review",
          messageId: `msg_${input.requestId}`,
          duplicate: false,
          status: "queued",
        } as never;
      }
      return {
        conversationId: `conv_${input.targetBotId}`,
        requestId: input.requestId,
        hostId: host,
        hostName: "local",
        botId: input.targetBotId,
        botName: "Bot",
        conversationName: "Task",
        messageId: `msg_${input.requestId}`,
        duplicate: false,
        status: "queued",
      } as never;
    });
    const runToolDisq = projectFlowSchema.parse(
      await workflows.projectRuns("owner", await hub!.projects.get("owner", project.id, guard), guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_tool_disq",
        name: "Reviewer Tool Use",
        text: "输出总结",
        graph: cleanGraph,
        steps: [{ instruction: "输出简短背景" }, { instruction: "总结三点" }, { instruction: "通过" }, { instruction: "打回" }],
      })),
    );
    for (let i = 0; i < 5; i++) await workflows.tick();
    const disqState = projectFlowsSchema.parse(await workflows.projectRuns("owner", await hub!.projects.get("owner", project.id, guard), guard, host)).items.find(r => r.id === runToolDisq.id)!;
    expect(disqState).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(disqState.progress?.[1]?.review?.reason).toContain("工具调用");
  });

  it.each(["inspect", "dispatch"])("P1e V1-07: detects permission drift after human %s", async phase => {
    const server = hub!, manager = server["botManager"]!, actor = await pairInteractiveDevice(server, "gate_owner");
    const created = await server.projects.create("owner", { requestId: "drift", name: "Gate", engine: "codex", folders: [workspace] }, manager, guard);
    const project = await server.projects.worker("owner", created, projectBotCommandSchema.parse({ action: "create", requestId: "exec", name: "Worker", approval: true, settings: { engine: "codex", model: "", effort: "", permission: "normal" } }), manager, guard);
    const botId = project.workers!.find(worker => worker.name === "Worker")!.id;
    const host = messageHostId(server.auth.publicKey), wf = new AgentWorkflows(server.store, server.botMessages, guard);
    const handoff = vi.spyOn(server.botMessages, "handoff").mockResolvedValue({} as never);
    const run = projectFlowSchema.parse(await wf.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({ action: "start", requestId: "protect", name: "Task", text: "Goal",
      graph: { nodes: [{ id: "step", title: "Task", botId, humanGate: true, gate: true, x: 0, y: 0 }], edges: [] }, steps: [{ instruction: "Summarize" }] })));
    await wf.tick();
    const decision = await serviceProof(wf, projectFlowCommandSchema.parse({ action: "decide", runId: run.id, nodeId: "step", round: 0, approve: true }), actor);
    const decide = () => wf.projectRuns("owner", project, guard, host, decision.command, decision.actor);
    if (phase === "dispatch") await decide();
    await server.store.db.run("UPDATE managed_bots SET specification_json=json_set(specification_json,'$.permission','bypass') WHERE bot_id=?", [botId]);
    if (phase === "inspect") await expect(decide()).rejects.toThrow("project_approval_stale");
    await wf.tick();
    expect(handoff).not.toHaveBeenCalled();
    expect((await wf.attention("owner", guard)).some(item => item.flowId === run.id)).toBe(true);
  });

  it.each([true, false])("P1e N5/V1-12: legacy suggest run, saved node %s", async saved => {
    const server = hub!, db = server.store.db, manager = server["botManager"]!;
    const created = await server.projects.create("owner", { requestId: "legacy", name: "Legacy", engine: "codex", folders: [workspace] }, manager, guard);
    const project = await server.projects.worker("owner", created, projectBotCommandSchema.parse({ action: "create", requestId: "exec", name: "Worker", approval: false, settings: { engine: "codex", model: "", effort: "", permission: "normal" } }), manager, guard);
    const botId = project.workers!.find(worker => worker.name === "Worker")!.id;
    const chat = (await server.store.createConversation("owner", [botId], "Legacy", "legacy_chat")).id;
    const card = translateCard(renderCoreApprovalCard({ requestId: "legacy_request", toolName: "Bash", toolInput: { command: "pwd" } }));
    const message = await server.store.publishBotMessage(botId, { conversationId: chat, blocks: [card] });
    const attention = { messageId: message.id, version: message.version, title: "Approval" };
    const key = "agent-workflow:conversation:" + project.conversationId + ":legacy_run";
    const targetHostId = messageHostId(server.auth.publicKey);
    const run = { id: "legacy_run", ownerId: "owner", text: "Task", createdAt: 100, revision: 1, step: 0, state: "queued", queued: true, queuedAt: 100,
      reviewer: { id: project.approvalBotId, mode: "suggest", policyGeneration: 0 },
      config: { name: "Run", sourceBotId: project.botId, steps: [{ instruction: "Summarize", targetHostId, targetBotId: botId }] },
      sequential: saved ? [{ state: "queued", round: 0, conversationId: chat, submittedAt: 100 }] : undefined };
    await db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify({ run })]);
    vi.spyOn(server.botMessages, "findHandoffReceipt").mockResolvedValue({ targetHostId, targetBotId: botId, targetConversationId: chat, sentAt: 100 } as never);
    vi.spyOn(server.botMessages, "handoff").mockResolvedValue({} as never);
    vi.spyOn(server.botMessages, "waitHandoff").mockImplementation(async (_owner, _chat, identity) => identity.requestId.startsWith("handoff_review_")
      ? { status: "completed", text: JSON.stringify({ decision: "allow", reason: "safe" }) } : { status: "pending", text: "", attention });
    let now = 100;
    const wf = new AgentWorkflows(server.store, server.botMessages, guard, () => now += 2000, undefined, guard);
    await wf["advance"](key);
    await wf["advance"](key);
    const result = JSON.parse((await db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))!.value).run;
    expect(result.sequential?.[0]).toMatchObject({ conversationId: chat, attention });
    expect(await server.store.pendingActions(botId)).toHaveLength(0);
  });

  it("P1e V3-A: preserves the worker gate across a temporary reviewer appointment", async () => {
    const server = hub!, manager = server["botManager"]!, actor = await pairInteractiveDevice(server, "gate_owner");
    let project = await server.projects.create("owner", { requestId: "gate_restore", name: "Gate", engine: "codex", folders: [workspace] }, manager, guard);
    const edit = async (input: unknown) => project = await server.projects.worker("owner", project, projectBotCommandSchema.parse(input), manager, guard, actor);
    await edit({ action: "create", requestId: "exec", name: "Worker", approval: true, settings: { engine: "codex", model: "", effort: "", permission: "normal" } });
    const botId = project.workers!.find(worker => worker.name === "Worker")!.id;
    await edit({ action: "reviewer", botId, mode: "suggest" });
    expect(projectHasExecutionWorker(project, botId)).toBe(false);
    await edit({ action: "reviewer", botId: null, mode: "suggest" });
    expect(project.workers!.find(worker => worker.id === botId)?.approval).toBe(true);
  });

  it.each(["stop", "round", "version", "policy", "before-offer", "readback"])("P1e V1-05/V1-09/V3-D: automatic %s", async scenario => {
    const server = hub!, manager = server["botManager"]!, db = server.store.db;
    const created = await server.projects.create("owner", { requestId: "card_probe", name: "Card", engine: "codex", folders: [workspace] }, manager, guard);
    const project = await server.projects.worker("owner", created, projectBotCommandSchema.parse({ action: "create", requestId: "exec", name: "Worker", approval: false, settings: { engine: "codex", model: "", effort: "", permission: "normal" } }), manager, guard);
    const botId = project.workers!.find(worker => worker.name === "Worker")!.id;
    const conversationId = (await server.store.createConversation("owner", [botId], "Race", "card_chat")).id;
    const requestId = "card_request", runId = "card_run";
    const card = translateCard(renderCoreApprovalCard({ requestId, toolName: "Bash", toolInput: { command: "pwd" } }));
    const message = await server.store.publishBotMessage(botId, { conversationId, blocks: [card] });
    const node = { state: "queued" as const, round: 0, conversationId, attention: { messageId: message.id, version: message.version } };
    vi.spyOn(server.botMessages, "handoff").mockResolvedValue({} as never);
    vi.spyOn(server.botMessages, "waitHandoff").mockResolvedValue({ status: "completed", text: JSON.stringify({ decision: "allow", reason: "safe" }) });
    const review = (current = node) => reviewProjectCard({ project, owner: "owner", runId, index: 0, node: current, botId,
      host: messageHostId(server.auth.publicKey), store: server.store, messages: server.botMessages, guard, now: 1000, deliver: guard });
    await review();
    const task = await review();
    const key = "agent-workflow:conversation:" + project.conversationId + ":" + runId;
    const run = { id: runId, revision: 1, state: "queued", config: { steps: [{ targetBotId: botId }] },
      reviewer: { id: project.approvalBotId, mode: project.approvalMode, policyGeneration: project.policyGeneration ?? 0 },
      progress: [{ ...node, review: task, cardDecisions: [{ requestId, messageId: message.id, receiptOutcome: "pending" }] }] };
    const save = () => db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify({ run })]);
    await save();
    const [action] = await server.store.pendingActions(botId);
    const offer = () => verifyProjectAutoActionBeforeDelivery(server.store, action!.id, conversationId, JSON.parse(action!.params_json));
    if (scenario !== "before-offer") expect(await offer()).toBe(true);
    if (scenario === "stop") run.state = "stopping";
    if (scenario === "round") node.round = ++run.progress[0]!.round;
    if (scenario === "version") await server.store.publishBotMessage(botId, { id: message.id, conversationId, blocks: [card] });
    if (scenario === "policy" || scenario === "before-offer") await server.projects.worker("owner", project,
      projectBotCommandSchema.parse({ action: "reviewer", botId: project.approvalBotId, mode: "suggest" }), manager, guard, await pairInteractiveDevice(server, "policy_owner"));
    if (scenario === "readback") {
      run.progress[0]!.review = await review();
      expect(run.progress[0]!.review?.reconciling).toBe(true);
      Object.assign(run.progress[0]!.attention, { reconciling: true });
    }
    await save();
    const receipt = (outcome: string) => recordApprovalReceipt(server.store, botId, { requestId, deliveryId: action!.id, messageId: message.id, outcome });
    if (scenario === "before-offer") expect(await offer()).toBe(false);
    else if (scenario === "readback") expect(await receipt("still_pending")).toBe(true);
    else expect(await receipt("resolving")).toBe(false);
    const saved = JSON.parse((await db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]))!.value).run.progress[0];
    expect(saved.cardDecisions[0].receiptOutcome).toBe("failed");
    expect((await readDurableCardDecisionInTransaction(db, conversationId, requestId))?.state).toBe("escalate");
    expect(await server.store.pendingActions(botId)).toHaveLength(0);
    if (scenario === "readback") {
      expect((await review(saved))?.reconciling).not.toBe(true);
      expect(saved.attention.reconciling).not.toBe(true);
    }
  });

  it("V1-04: blocks unauthorized dropping/weakening of unresolved escalated gates across revisions, templates, stop, and worker policy endpoints while carrying escalation across equivalent revisions", async () => {
    const ownerPhone = await pairInteractiveDevice(hub!, "owner_v104");
    const cliKeys = generateKeyPairSync("ed25519");
    await hub!.enrollLocalController({
      deviceId: "cli_v104",
      name: "CLI",
      platform: "windows",
      publicKey: cliKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    });
    const cliNonce = randomBytes(32).toString("base64url");
    const cliChal = await hub!.auth.challenge("cli_v104", "cli_v104", cliNonce, "local");
    const cliSession = await hub!.auth.authenticate(
      "cli_v104",
      sign(null, deviceProof("cli_v104", cliChal.nonce, cliNonce), cliKeys.privateKey).toString("base64"),
    );

    const manager = hub!["botManager"]!;
    let project = await hub!.projects.create("owner", { requestId: "prj_v104", name: "Revision Guard", engine: "codex", folders: [workspace] }, manager, guard);
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_a", name: "Writer", approval: false, settings: { engine: "codex", model: "", effort: "", permission: "bypass" } }),
      manager,
      guard,
    );
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_b", name: "Publisher", approval: true, settings: { engine: "codex", model: "", effort: "", permission: "normal" } }),
      manager,
      guard,
    );
    const writerId = project.workers!.find(w => w.name === "Writer")!.id;
    const publisherId = project.workers!.find(w => w.name === "Publisher")!.id;

    const host = messageHostId(hub!.auth.publicKey);
    vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _chat, input) => ({
      conversationId: `conv_${input.targetBotId}`,
      requestId: input.requestId,
      hostId: host,
      hostName: "local",
      botId: input.targetBotId,
      botName: "Bot",
      conversationName: "Task",
      messageId: `msg_${input.requestId}`,
      duplicate: false,
      status: "queued",
    }) as never);
    let reviewerVerdict = JSON.stringify({ decision: "escalate", reason: "生产发布需人工确认" });
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockImplementation(async (_owner, _chat, identity) =>
      identity.requestId.startsWith("handoff_review_")
        ? { status: "completed", text: reviewerVerdict }
        : { status: "completed", text: "草稿已就绪" },
    );

    const baseGraph = projectGraphSchema.parse({
      nodes: [
        { id: "draft", title: "草稿", botId: writerId, x: 0, y: 0 },
        { id: "pub", title: "发布", botId: publisherId, gate: true, x: 300, y: 0 },
        { id: "tail", title: "归档", botId: writerId, x: 600, y: 0 },
      ],
      edges: [
        { id: "e1", fromNodeId: "draft", toNodeId: "pub" },
        { id: "e2", fromNodeId: "pub", toNodeId: "tail" },
      ],
    });
    const baseSteps = [{ instruction: "写草稿" }, { instruction: "发布到外部" }, { instruction: "归档版本一" }];

    const startRes = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliSession.token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "start", requestId: "start_v104", name: "Release Flow", text: "发布流程", graph: baseGraph, steps: baseSteps }),
    });
    expect(startRes.status).toBe(200);
    const run = projectFlowSchema.parse(await startRes.json());
    for (let i = 0; i < 4; i++) await hub!.agentWorkflows.tick();

    // 1. CLI controller cannot weaken worker `approval: false` or mutate `reviewer` mode via `/bots`!
    for (const badBotMutation of [
      { action: "approval", botId: publisherId, approval: false },
      { action: "reviewer", botId: project.approvalBotId!, mode: "auto", gateMode: "auto" },
    ]) {
      const res = await fetch(`${hub!.url}/api/projects/${project.id}/bots`, {
        method: "POST",
        headers: { authorization: `Bearer ${cliSession.token}`, "content-type": "application/json" },
        body: JSON.stringify(badBotMutation),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: PROJECT_HUMAN_DECISION_ERROR });
    }

    // 2. CLI controller cannot `stop` the paused run holding an unresolved escalated gate, nor drop `pub` or weaken `gate: false` via `edit` or template replay!
    await expect(hub!.projects.worker("owner", project, projectBotCommandSchema.parse({ action: "approval", botId: publisherId, approval: false }), manager, guard))
      .rejects.toThrow(PROJECT_HUMAN_DECISION_ERROR);
    const stopRes = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliSession.token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "stop", runId: run.id }),
    });
    expect(stopRes.status).toBe(403);

    const source = projectFlowsSchema.parse(await hub!.agentWorkflows.projectRuns("owner", project, guard, messageHostId(hub!.auth.publicKey))).items.find(item => item.id === run.id)!;
    for (const mode of ["edit", "node", "restart", "template"] as const) {
      const moved = [baseSteps[0]!, { instruction: "无关工作" }, baseSteps[1]!];
      const nodeId = mode === "node" ? "pub" : undefined;
      const from = mode === "template" ? undefined : { mode, runId: source.id, revision: source.revision!, nodeId,
        reuse: revisionPlan(source, baseGraph, moved.map(step => step.instruction), "发布流程", mode, nodeId).reuse };
      const result = await fetch(hub!.url + "/api/projects/" + project.id + "/workflows", {
        method: "POST", headers: { authorization: "Bearer " + cliSession.token, "content-type": "application/json" },
        body: JSON.stringify({ action: "start", requestId: "move_" + mode, name: "Release Flow", text: "发布流程", graph: mode === "template" ? { ...baseGraph, nodes: baseGraph.nodes.map(node => ({ ...node, botId: publisherId })) } : baseGraph, steps: moved, from }),
      });
      expect(await result.json(), mode).toEqual({ error: mode === "template" ? "project_pending_duplicate" : PROJECT_HUMAN_DECISION_ERROR });
    }
    const weakenedGraph = projectGraphSchema.parse({
      ...baseGraph,
      nodes: [baseGraph.nodes[0]!, { ...baseGraph.nodes[1]!, gate: false, botId: writerId }, baseGraph.nodes[2]!],
    });
    for (const mode of ["restart", "node"] as const) {
      const nodeId = mode === "node" ? "pub" : undefined;
      const { reuse } = revisionPlan(source, weakenedGraph, baseSteps.map(step => step.instruction), "发布流程", mode, nodeId);
      const response = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
        method: "POST", headers: { authorization: `Bearer ${cliSession.token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "start", requestId: mode + "_weaken", name: "Release Flow", text: "发布流程",
          graph: weakenedGraph, steps: baseSteps, from: { runId: run.id, revision: source.revision!, mode, nodeId, reuse } }),
      });
      expect(await response.json(), mode).toEqual({ error: PROJECT_HUMAN_DECISION_ERROR });
      expect(response.status).toBe(403);
    }
    const key = "agent-workflow:conversation:" + project.conversationId + ":";
    const saved = JSON.parse((await hub!.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key + run.id]))!.value);
    const unrelated = { ...saved.run, id: "other_run", state: "completed", issue: undefined,
      progress: saved.run.progress.map(() => ({ state: "completed", round: 0, result: "done" })) };
    await hub!.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key + unrelated.id, JSON.stringify({ run: unrelated })]);
    const duplicateGraph = { ...baseGraph, nodes: baseGraph.nodes.map(node => ({ ...node, gate: false })) };
    await expect(hub!.agentWorkflows.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
      action: "start", requestId: "cross_run", name: "Release Flow", text: "发布流程", graph: duplicateGraph, steps: baseSteps,
      from: { runId: unrelated.id, revision: unrelated.revision, mode: "restart", reuse: [] },
    }))).rejects.toMatchObject({ code: "project_pending_duplicate" });
    const weakenEditRes = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliSession.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "start",
        requestId: "edit_weaken",
        name: "Release Flow",
        text: "发布流程",
        graph: weakenedGraph,
        steps: baseSteps,
        from: { runId: run.id, revision: source.revision!, mode: "edit", reuse: ["draft"] },
      }),
    });
    expect(weakenEditRes.status).toBe(403);
    expect(await weakenEditRes.json()).toEqual({ error: PROJECT_HUMAN_DECISION_ERROR });

    // Save template from the run, then verify starting from `templateId` with weakened `gate: false` is ALSO blocked for CLI!
    const tplRes = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliSession.token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "saveTemplate", runId: run.id }),
    });
    expect(tplRes.status).toBe(200);
    expect(await tplRes.json()).toMatchObject({ id: run.id, graph: baseGraph });

    const tplWeakenRes = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliSession.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "start",
        requestId: "tpl_replay_weaken",
        name: "Release From Tpl",
        text: "发布流程",
        graph: duplicateGraph,
        steps: baseSteps,
      }),
    });
    expect(tplWeakenRes.status).toBe(409);
    expect(await tplWeakenRes.json()).toEqual({ error: "project_pending_duplicate" });

    // 3. Equivalent revision (updating downstream `tail` instruction while keeping `pub` gated with identical envelope)
    // is permitted AND carries `lockedEscalation` forward so `pub` CANNOT get a fresh AI auto-allow!
    reviewerVerdict = JSON.stringify({ decision: "allow", reason: "should never be called on inherited escalation" });
    const equivEditRes = await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliSession.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "start",
        requestId: "edit_equiv",
        name: "Release Flow v2",
        text: "发布流程",
        graph: baseGraph,
        steps: [baseSteps[0]!, baseSteps[1]!, { instruction: "归档版本二" }],
        from: { runId: run.id, revision: source.revision!, mode: "edit", reuse: ["draft"] },
      }),
    });
    expect(equivEditRes.status).toBe(200);
    const revisedRun = projectFlowSchema.parse(await equivEditRes.json());
    for (let i = 0; i < 4; i++) await hub!.agentWorkflows.tick();

    const afterTick = projectFlowsSchema.parse(
      await (await fetch(`${hub!.url}/api/projects/${project.id}/workflows`, { headers: { authorization: `Bearer ${ownerPhone.token}` } })).json(),
    ).items.find(r => r.id === revisedRun.id)!;
    expect(afterTick).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(afterTick.progress?.[1]?.state).toBe("approval");
    expect(afterTick.progress?.[1]?.review?.state).toBe("escalate");
  });

  it("V1-05 & V1-07: cancels queued auto-actions on escalation/policy drift, prevents re-render/evidence bypasses, rechecks live worker config at gate commit, and reconciles crash receipts", async () => {
    const manager = hub!["botManager"]!;
    let project = await hub!.projects.create("owner", { requestId: "prj_v105", name: "Outbox & TOCTOU", engine: "codex", folders: [workspace] }, manager, guard);
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_card", name: "CardWorker", approval: false, settings: { engine: "codex", model: "", effort: "", permission: "normal" } }),
      manager,
      guard,
    );
    const workerId = project.workers!.find(w => w.name === "CardWorker")!.id;
    const host = messageHostId(hub!.auth.publicKey);

    // --- V1-05: Offline worker queued tool-card auto-approval is atomically revoked on 15s delivery timeout ---
    const cardChat = (await hub!.store.createConversation("owner", [workerId], "Card Race", "card_race")).id;
    const rawCard = translateCard(renderCoreApprovalCard({ requestId: "req_logical_1", toolName: "Bash", toolInput: { command: "pwd" } }));
    const msg1 = await hub!.store.publishBotMessage(workerId, { conversationId: cardChat, blocks: [rawCard] });

    const nodeRun = {
      state: "queued" as const,
      round: 0,
      conversationId: cardChat,
      attention: { messageId: msg1.id, version: msg1.version },
    };

    vi.spyOn(BotMessages.prototype, "handoff").mockResolvedValue({} as never);
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockResolvedValue({ status: "completed", text: JSON.stringify({ decision: "allow", reason: "只读" }) });
    const review = (node: typeof nodeRun) => reviewProjectCard({
      project, owner: "owner", runId: "run_card_1", index: 0, node, botId: workerId, host,
      store: hub!.store, messages: hub!.botMessages, guard, now: 1000, deliver: guard,
    });
    await review(nodeRun);
    const firstReview = await reviewProjectCard({
      deliver: guard,
      project: await hub!.projects.get("owner", project.id, guard),
      owner: "owner",
      runId: "run_card_1",
      index: 0,
      node: nodeRun,
      botId: workerId,
      host,
      store: hub!.store,
      messages: hub!.botMessages,
      guard,
      now: 1000,
    });
    // V1-05: Until the offline worker acknowledges delivery, review state remains "pending" (`allow_queued`) while action_deliveries holds 1 queued item.
    expect(firstReview?.result.state).toBe("pending");
    expect(await hub!.store.pendingActions(workerId)).toHaveLength(1);
    expect((await readDurableCardDecisionInTransaction(hub!.store.db, cardChat, "req_logical_1"))?.state).toBe("allow_queued");

    // Worker stays offline past 15s -> reviewProjectCard escalates AND atomically cancels `action_deliveries`!
    const timedOutReview = await reviewProjectCard({
      project: await hub!.projects.get("owner", project.id, guard),
      owner: "owner",
      runId: "run_card_1",
      index: 0,
      node: { ...nodeRun, review: firstReview },
      botId: workerId,
      host,
      store: hub!.store,
      messages: hub!.botMessages,
      guard,
      now: 17_000,
    });
    expect(timedOutReview?.result.state).toBe("escalate");
    expect(await hub!.store.pendingActions(workerId)).toHaveLength(0);
    const durableAfterTimeout = await readDurableCardDecisionInTransaction(hub!.store.db, cardChat, "req_logical_1");
    expect(durableAfterTimeout?.state).toBe("escalate");

    // Re-render of the SAME logical requestId (bumped message version, identical evidence) stays locked to `escalate`!
    const rerendered = await hub!.store.publishBotMessage(workerId, { id: msg1.id, conversationId: cardChat, blocks: [rawCard], status: "complete" });
    expect(rerendered.version).toBeGreaterThan(msg1.version);
    const afterRerender = await reviewProjectCard({
      project: await hub!.projects.get("owner", project.id, guard),
      owner: "owner",
      runId: "run_card_1",
      index: 0,
      node: { ...nodeRun, attention: { messageId: msg1.id, version: rerendered.version }, review: timedOutReview },
      botId: workerId,
      host,
      store: hub!.store,
      messages: hub!.botMessages,
      guard,
      now: 18_000,
    });
    expect(afterRerender?.result.state).toBe("escalate");
    expect(await hub!.store.pendingActions(workerId)).toHaveLength(0);

    // Pre-delivery recheck (`verifyProjectAutoActionBeforeDelivery`): enqueue a fresh allowlisted card, then bump `policyGeneration` before delivery -> cancelled!
    for (const accepted of [true, false]) {
      const logicalRequestId = accepted ? "late_positive" : "late_negative";
      const card = translateCard(renderCoreApprovalCard({ requestId: logicalRequestId, toolName: "Bash", toolInput: { command: "pwd" } }));
      const message = await hub!.store.publishBotMessage(workerId, { conversationId: cardChat, blocks: [card] });
      const pending = { ...nodeRun, attention: { messageId: message.id, version: message.version } };
      await review(pending);
      await review(pending);
      const decision = (await readDurableCardDecisionInTransaction(hub!.store.db, cardChat, logicalRequestId))!;
      expect(decision.state).toBe("allow_queued");
      const [action] = await hub!.store.pendingActions(workerId);
      expect(action!.id).toBe(decision.actionDeliveryId);
      const params = JSON.parse(action!.params_json);
      await writeDurableCardDecisionInTransaction(hub!.store.db, { ...decision, state: "reconciling" });
      expect(await verifyProjectAutoActionBeforeDelivery(hub!.store, action!.id, cardChat, params)).toBe(false);
      expect((await review(pending))?.reconciling).toBe(true);
      await expect(retireCardDecisionForHumanInTransaction(hub!.store, { ownerId: "owner", projectId: project.id, conversationId: cardChat, messageId: message.id, messageVersion: message.version, logicalRequestId, deliveryId: "already_claimed", deviceId: "phone", action: "approve", at: 25_000 })).rejects.toThrow("project_approval_stale");
      await settleProjectAutoActionDelivery(hub!.store, action!.id, cardChat, params, accepted ? { ok: true, result: { requestId: logicalRequestId, deliveryId: action!.id, outcome: "applied" } } : { ok: false, error: "not_applied" });
      expect((await readDurableCardDecisionInTransaction(hub!.store.db, cardChat, logicalRequestId))?.state).toBe(accepted ? "allow_delivered" : "escalate");
      expect(await hub!.store.pendingActions(workerId)).toHaveLength(0);
    }
    for (const collection of ["sequential", "progress"]) {
      const logicalRequestId = "sibling_" + collection;
      const card = translateCard(renderCoreApprovalCard({ requestId: logicalRequestId, toolName: "Bash", toolInput: { command: "pwd" } }));
      const message = await hub!.store.publishBotMessage(workerId, { conversationId: cardChat, blocks: [card] });
      const pending = { ...nodeRun, attention: { messageId: message.id, version: message.version } };
      const key = "agent-workflow:conversation:" + project.conversationId + ":run_card_1";
      await hub!.store.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify({ run: {
        id: "run_card_1", state: "queued", revision: 5, issue: collection === "progress" ? "approval_rejected" : undefined,
        reviewer: { id: project.approvalBotId, mode: project.approvalMode, policyGeneration: project.policyGeneration ?? 0 },
        config: { steps: [{ targetBotId: workerId }] }, [collection]: [pending],
      } })]);
      await review(pending);
      await review(pending);
      const [action] = await hub!.store.pendingActions(workerId);
      const params = JSON.parse(action!.params_json);
      expect(await verifyProjectAutoActionBeforeDelivery(hub!.store, action!.id, cardChat, params), collection).toBe(true);
      expect(await verifyProjectAutoActionBeforeDelivery(hub!.store, action!.id, cardChat, params)).toBe(false);
      expect((await readDurableCardDecisionInTransaction(hub!.store.db, cardChat, logicalRequestId))?.state).toBe("escalate");
      const deliveryId = await hub!.store.db.transaction(() => hub!.store.enqueueActionInTransaction("owner", "take_" + collection, {}, workerId, cardChat, {
        messageId: message.id, messageVersion: message.version, value: { cctb_lark: "approval", requestId: logicalRequestId },
      }));
      await expect(retireCardDecisionForHumanInTransaction(hub!.store, { ownerId: "owner", projectId: project.id, conversationId: cardChat, messageId: message.id, messageVersion: message.version, logicalRequestId, deliveryId, deviceId: "phone", action: "approve", at: 25_000 })).resolves.toBeDefined();
      await settleProjectAutoActionDelivery(hub!.store, deliveryId, cardChat, { value: { cctb_lark: "approval", requestId: logicalRequestId } }, { ok: false, error: "not_applied" });
    }
    const rawCard2 = translateCard(renderCoreApprovalCard({ requestId: "req_logical_2", toolName: "Bash", toolInput: { command: "Get-Location" } }));
    const msg2 = await hub!.store.publishBotMessage(workerId, { conversationId: cardChat, blocks: [rawCard2] });
    await review({ ...nodeRun, attention: { messageId: msg2.id, version: msg2.version } });
    await reviewProjectCard({
      deliver: guard,
      project: await hub!.projects.get("owner", project.id, guard),
      owner: "owner",
      runId: "run_card_1",
      index: 0,
      node: { state: "queued", round: 0, conversationId: cardChat, attention: { messageId: msg2.id, version: msg2.version } },
      botId: workerId,
      host,
      store: hub!.store,
      messages: hub!.botMessages,
      guard,
      now: 20_000,
    });
    const pendingBeforePolicyBump = await hub!.store.pendingActions(workerId);
    expect(pendingBeforePolicyBump).toHaveLength(1);

    // Simulate owner bumping project policyGeneration (e.g., switching mode to suggest) before dispatchActions runs.
    await hub!.projects.worker(
      "owner",
      await hub!.projects.get("owner", project.id, guard),
      projectBotCommandSchema.parse({ action: "reviewer", botId: project.approvalBotId!, mode: "suggest" }),
      manager,
      guard,
      await pairInteractiveDevice(hub!, "policy_actor"),
    );
    const allowedToDeliver = await verifyProjectAutoActionBeforeDelivery(hub!.store, pendingBeforePolicyBump[0]!.id, cardChat, JSON.parse(pendingBeforePolicyBump[0]!.params_json));
    expect(allowedToDeliver).toBe(false);
    expect(await hub!.store.pendingActions(workerId)).toHaveLength(0);

    // --- V1-07: Live worker permission mutation (`normal` -> `bypass`) during in-flight gate review aborts auto-dispatch & escalates! ---
    let project2 = await hub!.projects.create("owner", { requestId: "prj_v107", name: "TOCTOU Gate", engine: "codex", folders: [workspace] }, manager, guard);
    project2 = await hub!.projects.worker(
      "owner",
      project2,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_g", name: "Gated", approval: true, settings: { engine: "codex", model: "", effort: "", permission: "normal" } }),
      manager,
      guard,
    );
    const gatedBotId = project2.workers!.find(w => w.name === "Gated")!.id;
    let clock = 50_000;
    const handoffSpy = vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _chat, input) => ({
      conversationId: `conv_${input.targetBotId}`,
      requestId: input.requestId,
      hostId: host,
      hostName: "local",
      botId: input.targetBotId,
      botName: "Bot",
      conversationName: "Task",
      messageId: `msg_${input.requestId}`,
      duplicate: false,
      status: "queued",
    }) as never);
    let reviewReady = false;
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockImplementation(async (_owner, _chat, identity) => {
      if (identity.requestId.startsWith("handoff_review_")) {
        return reviewReady ? { status: "completed", text: '{"decision":"allow","reason":"safe"}' } : { status: "pending", text: "" };
      }
      return { status: "completed", text: "done" };
    });

    const wf = new AgentWorkflows(hub!.store, hub!.botMessages, guard, () => (clock += 500), undefined, undefined, stateDir);
    const g2 = projectGraphSchema.parse({
      nodes: [{ id: "g_node", title: "受控步骤", botId: gatedBotId, gate: true, x: 0, y: 0 }],
      edges: [],
    });
    const runToc = projectFlowSchema.parse(
      await wf.projectRuns("owner", await hub!.projects.get("owner", project2.id, guard), guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_toctou",
        name: "TOCTOU Run",
        text: "总结",
        graph: g2,
        steps: [{ instruction: "输出两句总结" }],
      })),
    );
    await wf.tick(); // Enters approval
    await wf.tick(); // Starts reviewer handoff while worker config.json is "normal"

    // Mutate worker's live config.json on disk from "normal" to "bypass" while reviewer is still running!
    const cfgPath = path.join(stateDir, "bots", gatedBotId, "config.json");
    const cfgJson = JSON.parse(await readFile(cfgPath, "utf8"));
    await writeFile(cfgPath, JSON.stringify({ ...cfgJson, codex: { ...(cfgJson.codex ?? {}), permissionMode: "bypass" }, approvalMode: "bypass" }));
    expect(currentPermission("codex", await readValidatedConfigFile(cfgPath, { forExecution: true }))).toBe("bypass");

    reviewReady = true;
    await wf.tick(); // Reviewer returns "allow", but final gate commit transaction detects live worker drift and escalates!
    const tocStatus = projectFlowsSchema.parse(await wf.projectRuns("owner", await hub!.projects.get("owner", project2.id, guard), guard, host)).items.find(r => r.id === runToc.id)!;
    expect(tocStatus).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(tocStatus.progress?.[0]?.review?.state).toBe("escalate");
    expect(handoffSpy.mock.calls.some(c => c[2].targetBotId === gatedBotId)).toBe(false);
  });

  it("V1-06: keeps manual gates for pre-existing projects until explicit opt-in while defaulting new projects to auto gate review", async () => {
    const manager = hub!["botManager"]!;
    const created = await hub!.projects.create("owner", { requestId: "prj_v106", name: "Legacy Auto Card", engine: "codex", folders: [workspace] }, manager, guard);
    expect(created.approvalMode).toBe("auto");
    expect(created.gateApprovalMode).toBe("auto");
    expect(effectiveProjectGateMode(created)).toBe("auto");

    let withWorker = await hub!.projects.worker(
      "owner",
      created,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_v106", name: "Worker", approval: true }),
      manager,
      guard,
    );
    // Simulate a pre-P1c saved project record that had `approvalMode: "auto"` (for tool cards) but no `gateApprovalMode`.
    const legacySaved: Project = { ...withWorker, gateApprovalMode: undefined };
    await hub!.store.db.run("UPDATE meta SET value=? WHERE key GLOB ?", [JSON.stringify(legacySaved), `*:${created.id}`]);
    const loadedLegacy = await hub!.projects.get("owner", created.id, guard);
    expect(loadedLegacy.approvalMode).toBe("auto");
    expect(loadedLegacy.gateApprovalMode).toBeUndefined();
    expect(effectiveProjectGateMode(loadedLegacy)).toBe("manual");

    const workerId = loadedLegacy.workers!.find(w => w.name === "Worker")!.id;
    const host = messageHostId(hub!.auth.publicKey);
    const handoffSpy = vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _chat, input) => ({
      conversationId: `conv_${input.targetBotId}`,
      requestId: input.requestId,
      hostId: host,
      hostName: "local",
      botId: input.targetBotId,
      botName: "Bot",
      conversationName: "Task",
      messageId: `msg_${input.requestId}`,
      duplicate: false,
      status: "queued",
    }) as never);

    const wf = new AgentWorkflows(hub!.store, hub!.botMessages, guard, () => 10_000, undefined, undefined, stateDir);
    const graph = projectGraphSchema.parse({
      nodes: [{ id: "g1", title: "旧工程门禁步", botId: workerId, gate: true, x: 0, y: 0 }],
      edges: [],
    });
    const run = projectFlowSchema.parse(
      await wf.projectRuns("owner", loadedLegacy, guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_legacy_gate",
        name: "Legacy Manual Gate",
        text: "汇总",
        graph,
        steps: [{ instruction: "无害总结" }],
      })),
    );
    await wf.tick();
    await wf.tick();

    // Must pause in manual approval WITHOUT calling reviewer Bot!
    const paused = projectFlowsSchema.parse(await wf.projectRuns("owner", loadedLegacy, guard, host)).items.find(r => r.id === run.id)!;
    expect(paused).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(paused.progress?.[0]?.review).toBeUndefined();
    expect(handoffSpy).not.toHaveBeenCalled();

    const update = (gateMode?: "manual" | "auto") => projectBotCommandSchema.parse({ action: "reviewer", botId: loadedLegacy.approvalBotId!, mode: "auto", gateMode });
    await expect(hub!.projects.worker("owner", loadedLegacy, update("auto"), manager, guard)).rejects.toThrow(PROJECT_HUMAN_DECISION_ERROR);
    const actor = await pairInteractiveDevice(hub!, "policy_desktop");
    const manual = await hub!.projects.worker("owner", loadedLegacy, update("manual"), manager, guard, actor);
    const preserved = await hub!.projects.worker("owner", manual, update(), manager, guard, actor);
    expect(preserved.gateApprovalMode).toBe("manual");
    // Explicit opt-in sets `gateApprovalMode: "auto"`.
    withWorker = await hub!.projects.worker(
      "owner",
      loadedLegacy,
      projectBotCommandSchema.parse({ action: "reviewer", botId: loadedLegacy.approvalBotId!, mode: "auto", gateMode: "auto" }),
      manager,
      guard,
      await pairInteractiveDevice(hub!, "policy_actor"),
    );
    expect(withWorker.gateApprovalMode).toBe("auto");
    expect(effectiveProjectGateMode(withWorker)).toBe("auto");
  });

  it("V1-08 & V1-09: scopes gate denial to dependent branches while independent branches complete with partial report, and maintains separate per-gate and per-card decision histories", async () => {
    const ownerPhone = await pairInteractiveDevice(hub!, "owner_v108");
    const manager = hub!["botManager"]!;
    let project = await hub!.projects.create("owner", { requestId: "prj_v108", name: "Branch & Audit", engine: "codex", folders: [workspace] }, manager, guard);
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_exec", name: "Exec", approval: false }),
      manager,
      guard,
    );
    // Use suggest mode for gates so both gated branches pause for explicit owner decision while preserving reviewer advice records.
    project = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "reviewer", botId: project.approvalBotId!, mode: "suggest", gateMode: "suggest" }),
      manager,
      guard,
      await pairInteractiveDevice(hub!, "policy_actor"),
    );
    const execId = project.workers!.find(w => w.name === "Exec")!.id;
    const host = messageHostId(hub!.auth.publicKey);
    let clock = 30_000;

    const cardChatC = (await hub!.store.createConversation("owner", [execId], "Branch C Chat", "chat_branch_c")).id;
    vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _chat, input) => ({
      conversationId: input.requestId.endsWith("_2_0") ? cardChatC : `conv_${input.requestId}`,
      requestId: input.requestId,
      hostId: host,
      hostName: "local",
      botId: input.targetBotId,
      botName: "Exec",
      conversationName: "Task",
      messageId: `msg_${input.requestId}`,
      duplicate: false,
      status: "queued",
    }) as never);

    let branchCard: { messageId: string; version: number } | undefined;
    let finishBranchC = false;
    let duringPoll: (() => Promise<void>) | undefined;
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockImplementation(async (_owner, _chat, identity) => {
      if (identity.requestId.startsWith("handoff_review_")) {
        return { status: "completed", text: '{"decision":"allow","reason":"建议放行"}' };
      }
      if (identity.requestId.endsWith("_2_0") && !finishBranchC) {
        await duringPoll?.();
        return { status: "pending", text: "", attention: branchCard };
      }
      return { status: "completed", text: `已完成输出(${identity.requestId})` };
    });

    const wf = new AgentWorkflows(hub!.store, hub!.botMessages, guard, () => (clock += 500), undefined, undefined, stateDir);
    // Graph:
    // branchA (index 0, gated) -> joinAB (index 3)
    // branchB (index 1, ungated) -> joinAB (index 3)
    // branchC (index 2, gated, independent)
    const graph = projectGraphSchema.parse({
      nodes: [
        { id: "branchA", title: "分支A(将被拒绝)", botId: execId, gate: true, x: 0, y: 0 },
        { id: "branchB", title: "分支B(独立完成)", botId: execId, x: 0, y: 200 },
        { id: "branchC", title: "分支C(门禁通过)", botId: execId, gate: true, x: 0, y: 400 },
        { id: "joinAB", title: "汇合AB(应跳过)", botId: execId, x: 320, y: 100 },
      ],
      edges: [
        { id: "e_a_j", fromNodeId: "branchA", toNodeId: "joinAB" },
        { id: "e_b_j", fromNodeId: "branchB", toNodeId: "joinAB" },
      ],
    });
    const started = projectFlowSchema.parse(
      await wf.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_v108",
        name: "Parallel Branches",
        text: "多分支验证",
        graph,
        steps: [
          { instruction: "执行分支A" },
          { instruction: "执行分支B" },
          { instruction: "执行分支C" },
          { instruction: "汇合AB" },
        ],
      })),
    );
    for (let i = 0; i < 4; i++) await wf.tick();

    const decide = async (decision: Parameters<typeof confirmedDecision>[2] & { action: "decide" }) => {
      const body = await confirmedDecision(hub!, ownerPhone.token, decision);
      const response = await fetch(hub!.url + "/api/projects/" + project.id + "/workflows", { method: "POST", headers: { authorization: "Bearer " + ownerPhone.token }, body: JSON.stringify(body) });
      expect(response.status, await response.text()).toBe(200);
    };
    // Deny branchA: branchA fails (`approval_rejected`), joinAB skips (`upstream_rejected`), branchB completes, branchC remains waiting in `approval_required`!
    await decide({ action: "decide", runId: started.id, nodeId: "branchA", round: 0, approve: false });
    await wf.tick();

    const mid = projectFlowsSchema.parse(await wf.projectRuns("owner", project, guard, host)).items.find(r => r.id === started.id)!;
    expect(mid).toMatchObject({ state: "paused", issue: "approval_required" });
    expect(mid.progress?.[0]).toMatchObject({
      state: "failed",
      issue: "approval_rejected",
      decidedBy: { kind: "human", action: "reject", deviceId: ownerPhone.deviceId },
      gateReview: { state: "allow", retired: true },
    });
    expect(mid.progress?.[1]).toMatchObject({ state: "completed" });
    expect(mid.progress?.[2]).toMatchObject({ state: "approval" });
    expect(mid.progress?.[3]).toMatchObject({ state: "skipped", issue: "upstream_rejected" });

    // Approve branchC -> branchC dispatches, emits a tool card, gets reviewer advice, then human takes over the card (`retireCardDecisionForHumanInTransaction`), preserving separate `gateReview` and `cardDecisions`!
    await decide({ action: "decide", runId: started.id, nodeId: "branchC", round: 0, approve: true });
    await wf.tick(); // Dispatches branchC (`running`)

    const cardMsg = await hub!.store.publishBotMessage(execId, {
      conversationId: cardChatC,
      blocks: [translateCard(renderCoreApprovalCard({ requestId: "tool_c_1", toolName: "Bash", toolInput: { command: "git status" } }))],
    });
    branchCard = { messageId: cardMsg.id, version: cardMsg.version };
    clock += 6000;
    await wf.tick(); // Discovers card, starts reviewer suggest task
    await wf.tick(); // Reviewer suggest completes -> recorded in cardDecisions

    duringPoll = async () => {
      duringPoll = undefined;
      const button = findCardButtons(cardMsg.blocks.flatMap(block => block.type === "card" ? block.elements : []))
        .find(item => (item.value as { decision?: string })?.decision === "allow_once")!;
      const params = { messageId: cardMsg.id, messageVersion: cardMsg.version, actionId: button.actionId, value: button.value, userId: "owner",
        decisionActor: { deviceId: ownerPhone.deviceId, userId: "owner", role: "owner", interactiveDecision: true } };
      const deliveryId = await hub!.store.db.transaction(async () => {
        const id = await hub!.store.enqueueActionInTransaction("owner", "branch_take", {}, execId, cardChatC, params);
        await retireCardDecisionForHumanInTransaction(hub!.store, { ownerId: "owner", projectId: project.id, conversationId: cardChatC, messageId: cardMsg.id, messageVersion: cardMsg.version, logicalRequestId: "tool_c_1", deliveryId: id, deviceId: ownerPhone.deviceId, action: "approve", at: clock + 100 });
        return id;
      });
      expect((await readDurableCardDecisionInTransaction(hub!.store.db, cardChatC, "tool_c_1"))?.state).toBe("reconciling");
      expect(await verifyProjectAutoActionBeforeDelivery(hub!.store, deliveryId, cardChatC, params)).toBe(true);
      for (const outcome of ["resolving", "applied"]) {
        expect(await recordApprovalReceipt(hub!.store, execId, { deliveryId, messageId: cardMsg.id, requestId: "tool_c_1", outcome })).toBe(true);
      }
    };

    clock += 6000;
    await wf.tick();
    expect(duringPoll).toBeUndefined();
    finishBranchC = true;
    clock += 6000;
    await wf.tick();
    await wf.tick();

    const finalState = projectFlowsSchema.parse(await wf.projectRuns("owner", project, guard, host)).items.find(r => r.id === started.id)!;
    expect(finalState.state).toBe("failed");
    expect(finalState.issue).toBe("approval_rejected");
    expect(finalState.result).toContain("# 部分完成 · 含已拒绝分支");
    expect(finalState.result).toContain("分支B(独立完成)");
    expect(finalState.result).toContain("分支C(门禁通过)");

    // V1-09: Verify branchC retains BOTH its separate `gateReview`/`decidedBy` AND its `cardDecisions` record!
    const branchCProgress = finalState.progress?.[2]!;
    expect(branchCProgress.decidedBy).toMatchObject({ kind: "human", action: "approve", deviceId: ownerPhone.deviceId });
    expect(branchCProgress.gateReview).toMatchObject({ state: "allow", retired: true });
    expect(branchCProgress.cardDecisions?.length).toBeGreaterThanOrEqual(1);
    const durableCardC = await readDurableCardDecisionInTransaction(hub!.store.db, cardChatC, "tool_c_1");
    expect(durableCardC?.state).toBe("human_decided");
  });

  it("V1-12, V1-13, V1-14, V1-15 & S1–S4: normalizes sequential runs, enforces unconditional decide actor, excludes reviewer from execution, reconciles pre-upgrade SA safely, and aligns guidance/headers", async () => {
    const manager = hub!["botManager"]!;
    const project = await hub!.projects.create("owner", { requestId: "prj_v112", name: "Seq & Roles", engine: "codex", folders: [workspace] }, manager, guard);
    const host = messageHostId(hub!.auth.publicKey);

    // V1-14: Project with only auto-provisioned `approvalBotId` in `workers` has NO execution worker,
    // and `saveDraft`, `start`, and `worker({ action: "approval" })` reject `approvalBotId`!
    expect(projectHasExecutionWorker(project, project.approvalBotId!)).toBe(false);
    await expect(
      hub!.projects.worker("owner", project, projectBotCommandSchema.parse({ action: "approval", botId: project.approvalBotId!, approval: true }), manager, guard),
    ).rejects.toMatchObject({ code: "project_reviewer_cannot_execute" });

    let seqClock = 40_000;
    const wf = new AgentWorkflows(hub!.store, hub!.botMessages, guard, () => seqClock += 6000, undefined, guard, stateDir);
    await expect(
      wf.projectRuns("owner", project, guard, host, projectFlowCommandSchema.parse({
        action: "saveDraft", name: "Bad",
        graph: { nodes: [{ id: "n1", title: "Bad", botId: project.approvalBotId!, x: 0, y: 0 }], edges: [] },
        steps: ["try reviewer as worker"],
      })),
    ).rejects.toMatchObject({ code: "project_reviewer_cannot_execute" });

    // Create a real worker and verify V1-12: graphless sequential workflow normalizes to graph execution AND routes mid-turn tool cards through attention & reviewProjectCard!
    const withExec = await hub!.projects.worker(
      "owner",
      project,
      projectBotCommandSchema.parse({ action: "create", requestId: "w_seq", name: "SeqWorker", approval: false }),
      manager,
      guard,
    );
    expect(projectHasExecutionWorker(withExec, withExec.workers!.find(w => w.name === "SeqWorker")!.id)).toBe(true);
    const seqWorkerId = withExec.workers!.find(w => w.name === "SeqWorker")!.id;
    const approver = await pairInteractiveDevice(hub!, "race_approver");
    const originalGet = hub!.projects.get.bind(hub!.projects);
    const raced = vi.spyOn(hub!.projects, "get").mockImplementationOnce(async (...args) => {
      const stale = await originalGet(...args);
      await hub!.projects.worker("owner", stale, projectBotCommandSchema.parse({ action: "reviewer", botId: seqWorkerId, mode: "suggest" }), manager, guard, approver);
      return stale;
    });
    const race = await fetch(hub!.url + "/api/projects/" + project.id + "/workflows", {
      method: "POST", headers: { authorization: "Bearer " + approver.token, "content-type": "application/json" },
      body: JSON.stringify({ action: "saveDraft", name: "Race", steps: ["write"], graph: { nodes: [{ id: "race", title: "Race", botId: seqWorkerId, x: 0, y: 0 }], edges: [] } }),
    });
    expect(await race.json()).toEqual({ error: "project_reviewer_cannot_execute" });
    raced.mockRestore();
    Object.assign(withExec, await hub!.projects.worker("owner", withExec, projectBotCommandSchema.parse({ action: "reviewer", botId: project.approvalBotId!, mode: "auto" }), manager, guard, approver));
    const seqChat = (await hub!.store.createConversation("owner", [seqWorkerId], "Seq Chat", "seq_chat")).id;

    vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _chat, input) => ({
      conversationId: seqChat,
      requestId: input.requestId,
      hostId: host,
      hostName: "local",
      botId: input.targetBotId,
      botName: "SeqWorker",
      conversationName: "Seq",
      messageId: `msg_${input.requestId}`,
      duplicate: false,
      status: "queued",
    }) as never);
    let seqCard: { messageId: string; version: number } | undefined;
    let seqDone = false;
    vi.spyOn(BotMessages.prototype, "waitHandoff").mockImplementation(async (_owner, _chat, identity) =>
      identity.requestId.startsWith("handoff_review_") ? { status: "completed", text: JSON.stringify({ decision: "allow", reason: "只读" }) } :
      seqDone ? { status: "completed", text: "sequential finished" } : { status: "pending", text: "", attention: seqCard },
    );

    const seqRun = projectFlowSchema.parse(
      await wf.projectRuns("owner", withExec, guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_seq_norm",
        name: "Graphless Flow",
        text: "顺序执行",
        steps: [{ targetHostId: host, targetBotId: seqWorkerId, instruction: "第一步" }, { targetHostId: host, targetBotId: seqWorkerId, instruction: "第二步" }],
      })),
    );
    expect(seqRun.graph?.nodes).toHaveLength(2);
    await wf.tick(); // Dispatches step 0

    // Publish an allowlisted read-only tool card (`pwd`) during the sequential run -> `attention()` surfaces it and `reviewProjectCard` auto-approves it!
    const seqMsg = await hub!.store.publishBotMessage(seqWorkerId, {
      conversationId: seqChat,
      blocks: [translateCard(renderCoreApprovalCard({ requestId: "seq_tool_1", toolName: "Bash", toolInput: { command: "pwd" } }))],
    });
    seqCard = { messageId: seqMsg.id, version: seqMsg.version };
    await wf.tick();
    await wf.tick();
    expect(await hub!.store.pendingActions(seqWorkerId)).toHaveLength(1);
    seqDone = true;
    await wf.tick();
    await wf.tick();
    await wf.tick();
    const seqFinished = projectFlowsSchema.parse(await wf.projectRuns("owner", withExec, guard, host)).items.find(r => r.id === seqRun.id)!;
    expect(seqFinished.state).toBe("completed");

    // V1-13: Direct `projectRuns(..., { action: "decide", ... })` without a verified interactive actor fails closed unconditionally!
    const gatedGraph = projectGraphSchema.parse({
      nodes: [{ id: "g_only", title: "门禁", botId: seqWorkerId, gate: true, humanGate: true, x: 0, y: 0 }],
      edges: [],
    });
    const gatedRun = projectFlowSchema.parse(
      await wf.projectRuns("owner", withExec, guard, host, projectFlowCommandSchema.parse({
        action: "start",
        requestId: "run_v113",
        name: "Unconditional Actor",
        text: "Goal",
        graph: gatedGraph,
        steps: [{ instruction: "Task" }],
      })),
    );
    await wf.tick();
    await expect(
      wf.projectRuns(
        "owner",
        withExec,
        guard,
        host,
        projectFlowCommandSchema.parse({ action: "decide", runId: gatedRun.id, nodeId: "g_only", round: 0, approve: true }),
        undefined,
      ),
    ).rejects.toMatchObject({ code: PROJECT_HUMAN_DECISION_ERROR, status: 403 });

    // V1-15: Pre-upgrade partial SA (`super_<id>` created with `"normal"` permission and no committed project row)
    // reconciles on `projects.create` retry WITHOUT silently elevating `"normal"` to `"bypass"`!
    const retryReq = "pre_upgrade_partial_sa";
    const expectedProjId = "prj_" + createHash("sha256").update(JSON.stringify(["owner", retryReq])).digest("hex").slice(0, 32);
    const { id: expectedSaId } = await manager.create("owner", { requestId: "super_" + expectedProjId, name: "Reconciled Proj · SuperAgent", engine: "codex", model: "", effort: "", workspace: "", permission: "normal" }, guard);
    expect(currentPermission("codex", await readValidatedConfigFile(path.join(stateDir, "bots", expectedSaId, "config.json"), { forExecution: true }))).toBe("normal");

    const reconciledProject = await hub!.projects.create(
      "owner",
      { requestId: retryReq, name: "Reconciled Proj", engine: "codex", folders: [workspace] },
      manager,
      guard,
    );
    expect(reconciledProject.id).toBe(expectedProjId);
    expect(reconciledProject.botId).toBe(expectedSaId);
    expect(currentPermission("codex", await readValidatedConfigFile(path.join(stateDir, "bots", expectedSaId, "config.json"), { forExecution: true }))).toBe("normal");

    // S1–S4: Verify exact mandated human-decision copy, shared guidance with & without reviewer, CLI help without `decide`, and `x-tarobird-*` header support.
    expect(PROJECT_HUMAN_DECISION_MESSAGE).toBe(
      "该审批只能由你本人在已配对的桌面或手机 App 的工作流待审批面板中确认。Bot 和命令行均不能代为批准或拒绝。",
    );
    const guideWithRev = formatProjectSuperAgentGuidance(project.id, { hasReviewer: true }).join("\n");
    const guideNoRev = formatProjectSuperAgentGuidance(project.id, { hasReviewer: false }).join("\n");
    expect(guideWithRev).toContain(PROJECT_HUMAN_DECISION_MESSAGE);
    expect(guideNoRev).toContain("no configured AI approval reviewer");
    expect(projectTurnInstructions({ ...reconciledProject, approvalBotId: undefined }, reconciledProject.conversationId)).toContain(
      "no configured AI approval reviewer",
    );

    const helpLines: string[] = [];
    const spyLog = vi.spyOn(console, "log").mockImplementation((...args) => helpLines.push(args.join(" ")));
    await runHostCli(["--help"]);
    spyLog.mockRestore();
    expect(helpLines.join("\n")).not.toMatch(/\bdecide\b/);
  });
});
