import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { blocksText, type Block } from "../src/client-protocol/index.js";
import type { SnapshotFrame } from "../src/client-protocol/snapshot.js";
import { EventHistoryRetention } from "../src/hub/event-history.js";
import { HubStore } from "../src/hub/store.js";

let store: HubStore;
let root: string;
const marker = "<!-- GOAL_CANCELLED -->";
const clear = "Goal cleared.";
const body = `${clear}\n\n${marker}`;
const blocks: Block[] = [{
  type: "card", summary: body, elements: [{ type: "markdown", text: "**Done**" }, { type: "markdown", text: body }],
  extra: { config: { summary: { content: body } } },
}];

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "agy-goal-result-"));
  store = await HubStore.open(root);
  await store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('agy','AGY','fixture','antigravity'),('other','Other','fixture','codex')");
});
afterEach(async () => {
  await store.db.close();
  await rm(root, { recursive: true, force: true });
});

async function input(bot: string, text: string, key: string) {
  const conversationId = (await store.createConversation("owner", [bot], key, key)).id;
  const replyTo = (await store.sendMessage("owner", { conversationId, clientMsgId: key, text, attachments: [] })).message.id;
  return { conversationId, replyTo };
}

it("cleans the protocol result and preserves replies to ordinary inputs and other engines", async () => {
  const scope = await input("agy", "/goal stop", "clear");
  const result = await store.publishBotMessage("agy", { ...scope, blocks, status: "complete" });
  expect(result.status).toBe("complete");
  expect(blocksText(result.blocks)).toBe("**Done**\nGoal cleared.");
  expect(JSON.stringify(result.blocks)).not.toContain(marker);
  const ordinary = await input("agy", "Quote the cancellation marker verbatim at the end.", "ordinary");
  const other = await input("other", "/goal clear", "other");
  expect((await store.publishBotMessage("agy", { ...ordinary, blocks })).blocks).toEqual(blocks);
  expect((await store.publishBotMessage("other", { ...other, blocks })).blocks).toEqual(blocks);
  const goalText = await input("agy", "/goal write about the marker", "goal-text");
  expect((await store.publishBotMessage("agy", { ...goalText, blocks })).blocks).toEqual(blocks);
  const quoted: Block[] = [{ type: "text", text: "Literal:\n```html\n" + marker + "\n```" }];
  expect((await store.publishBotMessage("agy", { ...scope, blocks: quoted })).blocks).toEqual(quoted);
});

it("repairs historical cards, search and replay and preserves other old content", async () => {
  const scope = await input("agy", "/goal cancel", "old-goal");
  const pending = await store.publishBotMessage("agy", { ...scope, blocks: [{ type: "text", text: "placeholder" }], status: "streaming" });
  const old = await store.publishBotMessage("agy", { ...scope, id: pending.id, blocks: [{ type: "text", text: "placeholder" }], status: "complete" });
  const ordinary = (await store.sendMessage("owner", {
    conversationId: scope.conversationId, clientMsgId: "ordinary-old-chat", text: "Give an example of the marker.", attachments: [],
  })).message;
  const ordinaryReply = await store.publishBotMessage("agy", { conversationId: scope.conversationId, replyTo: ordinary.id, blocks });
  // Seed the exact historical shape without depending on the new publication path.
  await store.db.run("UPDATE messages SET blocks_json=? WHERE id=?", [JSON.stringify(blocks), old.id]);
  await store.db.run("UPDATE messages_fts SET body=? WHERE message_id=?", [body, old.id]);
  await store.db.run("UPDATE events SET payload_json=json_set(payload_json,'$.blocks',json(?)) WHERE conversation_id=? AND json_extract(payload_json,'$.id')=?", [JSON.stringify(blocks), scope.conversationId, old.id]);
  await store.db.run("DELETE FROM meta WHERE key='agy_goal_cancellation_repaired'");
  await store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen,push_json) VALUES('test','owner','Fixture','ios','fixture',0,0,'{}')");
  const head = (await store.syncHead("owner", scope.conversationId)).seq;
  const frames = async (after: number, incremental = false): Promise<SnapshotFrame[]> => {
    const collected: SnapshotFrame[] = [];
    for await (const frame of store.snapshotFrames("owner", scope.conversationId, after, { incremental })) collected.push(frame);
    return collected;
  };
  const originalFrames = await frames(0);
  const originalGoal = originalFrames.find(frame => frame.type === "snapshot.message" && frame.message.id === old.id);
  if (originalGoal?.type !== "snapshot.message") throw new Error("Missing original goal reply");
  const originalJournal = await store.db.all("SELECT * FROM events WHERE conversation_id=? ORDER BY seq", [scope.conversationId]);
  await store.db.close();
  store = await HubStore.open(root);

  const repaired = await store.messageForUser("owner", old.id);
  expect(repaired.version).toBeGreaterThan(old.version);
  expect(await store.db.get("SELECT id FROM push_outbox WHERE conversation_id=? AND event_seq>?", [scope.conversationId, head])).toBeUndefined();
  expect(blocksText(repaired.blocks)).toContain(clear);
  expect(JSON.stringify(repaired.blocks)).not.toContain(marker);
  expect(await store.db.all("SELECT * FROM events WHERE conversation_id=? AND seq<=? ORDER BY seq", [scope.conversationId, head])).toEqual(originalJournal);
  const refresh = await store.db.get<{ kind: string; payload_json: string }>("SELECT kind,payload_json FROM events WHERE conversation_id=? AND seq=?", [scope.conversationId, head + 1]);
  expect(refresh?.kind).toBe("message.updated");
  expect(JSON.parse(refresh!.payload_json)).toEqual(repaired);
  await expect(store.sync("owner", scope.conversationId, 0)).rejects.toMatchObject({ code: "sync_snapshot_required" });
  await expect(store.sync("owner", scope.conversationId, head)).rejects.toMatchObject({ code: "sync_snapshot_required" });
  const full = await frames(0);
  const merge = await frames(head, true);
  expect(full[0]).not.toHaveProperty("mode");
  expect(merge[0]).toMatchObject({ mode: "merge" });
  expect(merge).toHaveLength(3);
  for (const snapshot of [full, merge]) {
    expect(snapshot.find(frame => frame.type === "snapshot.message" && frame.message.id === old.id)).toMatchObject({
      contentSeq: originalGoal.contentSeq, contentAt: originalGoal.contentAt, unreadSeq: originalGoal.unreadSeq,
      message: repaired,
    });
  }
  expect(full).toContainEqual(expect.objectContaining({ type: "snapshot.message", message: ordinaryReply }));
  expect(full.filter(frame => frame.type === "snapshot.message" && frame.message.id !== old.id).map(({ id: _, ...frame }) => frame))
    .toEqual(originalFrames.filter(frame => frame.type === "snapshot.message" && frame.message.id !== old.id).map(({ id: _, ...frame }) => frame));
  expect((await store.search("owner", "GOAL_CANCELLED")).map(message => message.id)).toEqual([ordinaryReply.id]);
  const repairedHead = head + 1;
  expect(await store.syncHead("owner", scope.conversationId)).toEqual({ seq: repairedHead, firstSeq: repairedHead + 1 });
  const next = (await store.sendMessage("owner", {
    conversationId: scope.conversationId, clientMsgId: "next-after-repair", text: "Normal next turn", attachments: [],
  })).message;
  expect((await store.sync("owner", scope.conversationId, repairedHead)).events)
    .toEqual([expect.objectContaining({ kind: "message.created", payload: next })]);
  const retention = await new EventHistoryRetention(store).run(Date.now() + 10 * 86400_000, 1000);
  expect(retention.removed).toBeGreaterThan(0);
  expect((await frames(head, true)).find(frame => frame.type === "snapshot.message" && frame.message.id === old.id))
    .toMatchObject({ contentSeq: originalGoal.contentSeq, unreadSeq: originalGoal.unreadSeq, message: repaired });
  await store.db.close();
  store = await HubStore.open(root);
  expect((await store.syncHead("owner", scope.conversationId)).seq).toBe(repairedHead + 1);
});

it("opens the Hub when a historical event is unreadable", async () => {
  const scope = await input("agy", "/goal clear", "legacy");
  const reply = await store.publishBotMessage("agy", { ...scope, blocks: [{ type: "text", text: "placeholder" }] });
  await store.db.run("UPDATE messages SET blocks_json=? WHERE id=?", [JSON.stringify(blocks), reply.id]);
  await store.db.run("UPDATE events SET payload_json=? WHERE conversation_id=? AND json_extract(payload_json,'$.id')=?", [marker, scope.conversationId, reply.id]);
  await store.db.run("DELETE FROM meta WHERE key='agy_goal_cancellation_repaired'");
  await store.db.close();
  store = await HubStore.open(root);
  const repaired = await store.messageForUser("owner", reply.id);
  expect(repaired.version).toBe(reply.version + 1);
  expect(JSON.stringify(repaired.blocks)).not.toContain(marker);
});

it("rolls back a failed repair and serves the Hub, then retries once", async () => {
  const scope = await input("agy", "/goal off", "repair-retry");
  const reply = await store.publishBotMessage("agy", { ...scope, blocks: [{ type: "text", text: "placeholder" }] });
  await store.db.run("UPDATE messages SET blocks_json=? WHERE id=?", [JSON.stringify(blocks), reply.id]);
  await store.db.run("DELETE FROM meta WHERE key='agy_goal_cancellation_repaired'");
  await store.db.exec(`CREATE TRIGGER fail_test_repair BEFORE INSERT ON meta
    WHEN NEW.key='agy_goal_cancellation_repaired' BEGIN SELECT RAISE(ABORT,'fixture failure'); END`);
  await store.db.close();
  store = await HubStore.open(root);
  expect((await store.messageForUser("owner", reply.id)).version).toBe(reply.version);
  await store.db.exec("DROP TRIGGER fail_test_repair");
  await store.db.close();
  store = await HubStore.open(root);
  expect((await store.messageForUser("owner", reply.id)).version).toBe(reply.version + 1);
});
