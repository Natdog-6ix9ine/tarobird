import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { blocksText, messageSchema } from "../src/client-protocol/index.js";
import { permissionSettingsSchema } from "../src/client-protocol/permissions.js";
import { promptQueueSnapshotSchema } from "../src/client-protocol/prompt-queue.js";
import { steerStatusSchema } from "../src/client-protocol/steering.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import { createConversationEngines } from "../src/gateway/conversation-engines.js";
import { attachGateway } from "../src/gateway/service.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";

async function authenticateOwner(hub: HubServer) {
  const device = "owner_device", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId: device, name: device, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, device);
  await hub.auth.approve(pair.code, "local-owner");
  const challenge = await hub.auth.challenge(device, device, nonce, device);
  return (await hub.auth.authenticate(device, sign(null, deviceProof(device, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
}

async function createFakeCli(dir: string, name: string): Promise<string> {
  if (process.platform === "win32") {
    const file = path.join(dir, `${name}.cmd`);
    await writeFile(file, "@echo off\r\necho ok\r\n");
    return file;
  }
  const file = path.join(dir, name);
  await writeFile(file, "#!/bin/sh\necho ok\n");
  await chmod(file, 0o755);
  return file;
}

describe("conversation engine permissions and queue-to-steer conversion", () => {
  it("inherits primary Bot default permissions for secondary conversation engines, heals legacy normal configs, and saves per-engine permissions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conv-engine-perms-"));
    const stateDir = path.join(root, "bot"), binDir = path.join(root, "bin");
    await mkdir(stateDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const claudeBin = await createFakeCli(binDir, "claude");
    const kimiBin = await createFakeCli(binDir, "kimi");
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", approvalMode: "bypass", locale: "zh" }));

    // Simulate a pre-fix auto-generated conversation-engines/claude/config.json that hardcoded approvalMode: "normal".
    const legacyClaudeDir = path.join(stateDir, "conversation-engines", "claude");
    await mkdir(legacyClaudeDir, { recursive: true });
    await writeFile(path.join(legacyClaudeDir, "config.json"), JSON.stringify({ engine: "claude", approvalMode: "normal" }));

    const conversationEngines = createConversationEngines(stateDir, {
      ...process.env,
      CLAUDE_EXECUTABLE: claudeBin,
      KIMI_EXECUTABLE: kimiBin,
    });

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot','Writer','codex',?)", [hashSecret(secret)]);
    const worker = await attachGateway({
      stateDir,
      botId: "bot",
      secret,
      engine: "codex",
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(),
      bridge: { handleAuthorizedMessage: async () => ({ text: "ok" }) },
      conversationEngines,
    });

    try {
      const token = await authenticateOwner(hub);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      // 1. Pre-fix legacy claude conversation engine config auto-heals to bypass instead of staying stuck on normal.
      const claudeGet = await fetch(`${hub.url}/api/bots/bot/permissions?engine=claude`, { headers });
      expect(claudeGet.status).toBe(200);
      const claudeSettings = permissionSettingsSchema.parse(await claudeGet.json());
      expect(claudeSettings.engine).toBe("claude");
      expect(claudeSettings.choice).toBe("bypass");

      // 2. Fresh secondary engine (kimi) inherits its own default permission (full-auto) instead of normal.
      const kimiGet = await fetch(`${hub.url}/api/bots/bot/permissions?engine=kimi`, { headers });
      expect(kimiGet.status).toBe(200);
      const kimiSettings = permissionSettingsSchema.parse(await kimiGet.json());
      expect(kimiSettings.engine).toBe("kimi");
      expect(kimiSettings.choice).toBe("full-auto");

      // 3. Updating claude conversation engine permissions persists independently of primary codex config.json.
      const claudePut = await fetch(`${hub.url}/api/bots/bot/permissions?engine=claude`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ revision: claudeSettings.revision, choice: "claude-auto" }),
      });
      expect(claudePut.status).toBe(200);
      const updatedClaude = permissionSettingsSchema.parse(await claudePut.json());
      expect(updatedClaude.choice).toBe("claude-auto");

      // Re-reading claude confirms user-chosen normal/claude-auto is NOT overwritten by legacy migration.
      await conversationEngines.ensureConfig("claude");
      const savedClaudeJson = JSON.parse(await readFile(path.join(legacyClaudeDir, "config.json"), "utf8"));
      expect(savedClaudeJson).toMatchObject({ engine: "claude", approvalMode: "normal", claudePermissionMode: "auto" });

      // Primary codex Bot config remains untouched at bypass.
      const codexSettings = permissionSettingsSchema.parse(await (await fetch(`${hub.url}/api/bots/bot/permissions`, { headers })).json());
      expect(codexSettings).toMatchObject({ engine: "codex", choice: "bypass" });
    } finally {
      await conversationEngines.close();
      await worker.disconnect();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("converts a queued prompt directly into an in-flight steer and rolls back cleanly if the active turn already ended", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "queue-to-steer-"));
    const stateDir = path.join(root, "bot");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", approvalMode: "bypass" }));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('bot','Coder','codex',?)", [hashSecret(secret)]);

    const steeredTexts: string[] = [];
    let releaseFirstTurn!: () => void;
    let firstTurnStarted!: () => void;
    const firstTurnRunning = new Promise<void>(resolve => { firstTurnStarted = resolve; });
    const holdFirstTurn = new Promise<void>(resolve => { releaseFirstTurn = resolve; });
    const handledPrompts: string[] = [];
    let allowSteer = true;

    const bridge: CoreBridgeLike = {
      supportsSteering: () => true,
      steerActiveTurn: async (input) => {
        if (!allowSteer) return false;
        steeredTexts.push(input.text);
        input.onOutcome?.({ status: "applied", via: "fold" });
        return true;
      },
      handleAuthorizedMessage: async (turn) => {
        handledPrompts.push(turn.text);
        if (handledPrompts.length === 1) {
          firstTurnStarted();
          await holdFirstTurn;
        }
        return { text: `Done: ${turn.text}` } as Awaited<ReturnType<CoreBridgeLike["handleAuthorizedMessage"]>>;
      },
    };

    const worker = await attachGateway({
      stateDir,
      botId: "bot",
      secret,
      engine: "codex",
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime: createCoreServiceRuntime(),
      bridge,
    });

    try {
      const token = await authenticateOwner(hub);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const chat = await hub.store.createConversation("owner", ["bot"], "Queue Steer Test", "create_chat");

      // Start turn 1 and wait until it is live.
      await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "msg_1", text: "First task", attachments: [] });
      await firstTurnRunning;

      // Queue two follow-up prompts while turn 1 is answering.
      const queued1 = (await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "msg_2", text: "Insert this into current answer", attachments: [] })).message;
      const queued2 = (await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "msg_3", text: "Keep this for next turn", attachments: [] })).message;

      const steerStatus = steerStatusSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=bot`, { headers })).json());
      expect(steerStatus.supported).toBe(true);
      expect(steerStatus.targetId).toBeTruthy();

      const beforeQueue = promptQueueSnapshotSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/queue?botId=bot`, { headers })).json());
      expect(beforeQueue.capabilities.steer).toBe(true);
      expect(beforeQueue.items.filter(item => item.state === "queued").map(item => ({ id: item.message.id, canSteer: item.canSteer }))).toEqual([
        { id: queued1.id, canSteer: true },
        { id: queued2.id, canSteer: true },
      ]);

      // Convert queued1 directly into an in-flight steer!
      const steerReq = {
        botId: "bot",
        requestId: "queue_steer_1",
        revision: beforeQueue.revision,
        action: { type: "steer" as const, messageId: queued1.id, targetId: steerStatus.targetId! },
      };
      const steerRes = await fetch(`${hub.url}/api/conversations/${chat.id}/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify(steerReq),
      });
      expect(steerRes.status).toBe(200);
      const afterSteerQueue = promptQueueSnapshotSchema.parse(await steerRes.json());
      expect(afterSteerQueue.items.filter(item => item.state === "queued").map(item => item.message.id)).toEqual([queued2.id]);
      expect(steeredTexts).toEqual(["Insert this into current answer"]);

      // Replaying the exact requestId is idempotent.
      const replayRes = await fetch(`${hub.url}/api/conversations/${chat.id}/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify(steerReq),
      });
      expect(replayRes.status).toBe(200);
      expect(steeredTexts).toEqual(["Insert this into current answer"]);

      // The original queued1 message bubble was transformed in place with accepted + applied steering receipt!
      await expect.poll(async () => {
        const updated = messageSchema.parse(await hub.store.messageForUser("owner", queued1.id));
        return updated.blocks.find(block => block.type === "steering");
      }).toMatchObject({ botId: "bot", targetId: steerStatus.targetId, outcome: "accepted", application: { status: "applied", via: "fold" } });

      // If steering is rejected pre-admission (e.g. not_ready / stale), queued2 rolls back cleanly into the queue without losing text!
      allowSteer = false;
      const rejectedRes = await fetch(`${hub.url}/api/conversations/${chat.id}/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          botId: "bot",
          requestId: "queue_steer_rejected",
          revision: afterSteerQueue.revision,
          action: { type: "steer", messageId: queued2.id, targetId: steerStatus.targetId! },
        }),
      });
      expect(rejectedRes.status).toBe(409);
      const rolledBackQueue = promptQueueSnapshotSchema.parse(await (await fetch(`${hub.url}/api/conversations/${chat.id}/queue?botId=bot`, { headers })).json());
      expect(rolledBackQueue.items.filter(item => item.state === "queued").map(item => item.message.id)).toEqual([queued2.id]);
      const preservedMsg2 = await hub.store.messageForUser("owner", queued2.id);
      expect(preservedMsg2.blocks.some(block => block.type === "steering")).toBe(false);
      expect(blocksText(preservedMsg2.blocks)).toBe("Keep this for next turn");

      // Finish turn 1: ONLY queued2 runs as turn 2; queued1 NEVER runs twice!
      releaseFirstTurn();
      await expect.poll(() => handledPrompts).toEqual(["First task", "Keep this for next turn"]);
    } finally {
      releaseFirstTurn?.();
      await worker.disconnect();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
