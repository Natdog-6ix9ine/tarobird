import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { HubStore } from "../src/hub/store.js";
import { messageHostId } from "../src/hub/bot-messages.js";

let root: string;
let hub: HubServer | undefined;

beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "project-node-")); });
afterEach(async () => {
  await hub?.close(); hub = undefined;
  await rm(root, { recursive: true, force: true });
});

it("marks a dedicated workflow handoff chat as a project-node conversation", async () => {
  hub = await HubServer.start({ stateDir: path.join(root, "hub"), trustedBotCollaboration: true });
  for (const [id, name] of [["source", "Source"], ["target", "Target"]]) {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'codex')", [id, name, "hash"]);
    await hub.store.db.run("INSERT INTO managed_bots(bot_id,owner_id,request_id,specification_json) VALUES(?,'owner',?,'{}')", [id, `managed_${id}`]);
  }
  const sa = await hub.store.createConversation("owner", ["source"], "SuperAgent", "sa_chat");
  expect(sa).not.toHaveProperty("origin");
  const receipt = await hub.botMessages.handoff("owner", sa.id, {
    sourceBotId: "source",
    targetHostId: messageHostId(hub.auth.publicKey),
    targetBotId: "target",
    requestId: "handoff_node_1",
    text: "Do the node work",
  }, async () => {}, "Workflow · Node · 1");
  const node = await hub.store.conversationForMember("owner", receipt.conversationId);
  expect(node).toMatchObject({ origin: "project-node", type: "direct" });
  expect(await hub.store.conversations("owner")).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: sa.id }),
    expect.objectContaining({ id: receipt.conversationId, origin: "project-node" }),
  ]));
  expect((await hub.store.conversations("owner")).find(item => item.id === sa.id)).not.toHaveProperty("origin");
});

it("classifies an existing pre-marker node chat from its durable run record on open", async () => {
  let store = await HubStore.open(root);
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('sa','SuperAgent','hash'),('worker','Worker','hash')");
    const sa = await store.createConversation("owner", ["sa"], "Project", "sa_chat");
    const progressNode = await store.createConversation("owner", ["worker"], "Node progress", "node_progress");
    const sequentialNode = await store.createConversation("owner", ["worker"], "Node sequential", "node_sequential");
    expect(progressNode.origin).toBeUndefined();
    expect(sequentialNode.origin).toBeUndefined();
    await store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [
      `agent-workflow:conversation:${sa.id}:run_legacy`,
      JSON.stringify({ run: { progress: [{ conversationId: progressNode.id, state: "completed", round: 0 }], sequential: [{ conversationId: sequentialNode.id, state: "completed", round: 0 }] } }),
    ]);
    // Simulate a store opened before this marker existed: the one-time backfill has not run.
    await store.db.run("DELETE FROM meta WHERE key='conversation_origin_backfill_v1'");
    await store.db.close();
    store = await HubStore.open(root);
    expect(await store.conversationForMember("owner", progressNode.id)).toMatchObject({ origin: "project-node" });
    expect(await store.conversationForMember("owner", sequentialNode.id)).toMatchObject({ origin: "project-node" });
    expect(await store.conversationForMember("owner", sa.id)).not.toHaveProperty("origin");
  } finally { await store.db.close().catch(() => undefined); }
});
