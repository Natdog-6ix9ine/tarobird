import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientCache, type Identity } from "../src/storage.js";
import type { WatchCommand } from "../src/apple-watch-contract.js";
import type { ClientFrame } from "../../src/client-protocol/index.js";

const identity: Identity = { deviceId: "device_demo", publicKey: "public_demo", hubPublicKey: "hub_demo", name: "Demo", routes: [] };
const opened: ClientCache[] = [];
async function create(name = "watch_test_" + crypto.randomUUID()) {
  const cache = new ClientCache(name); opened.push(cache); await cache.initializeIdentity(identity); return cache;
}
const command = (id = "watch_demo"): WatchCommand => ({ version: 1, id, scope: "scope_demo", kind: "sendMessage", conversationId: "conv_demo", text: "Demo message", createdAt: Date.now() });
const frame = (c: WatchCommand): ClientFrame => ({ v: 1, type: "message.send", clientMsgId: c.id, conversationId: c.conversationId, text: c.text, attachments: [] });
const context = (c: WatchCommand) => ({ command: c, identity, userId: "user_demo" });
const receipts = (cache: ClientCache) => cache.watchDeliveries("scope_demo", identity, "user_demo");
afterEach(() => { vi.restoreAllMocks(); for (const cache of opened.splice(0)) cache.close(); });

describe("Watch receipts in the existing phone outbox transaction", () => {
  it("restores authoritative message delivery after reopening and never requeues an ACKed retry", async () => {
    const name = "watch_restart_" + crypto.randomUUID(), cache = await create(name), c = command();
    await cache.enqueue(frame(c), undefined, context(c));
    expect((await receipts(cache))[0]?.state).toBe("phoneAccepted");
    await cache.acknowledgeReceipt(c.id, true); cache.close();
    const reopened = await create(name);
    expect((await receipts(reopened))[0]?.state).toBe("delivered");
    await reopened.enqueue(frame(c), undefined, context(c));
    expect(await reopened.outbox()).toEqual([]);
  });
  it("distinguishes an authoritative interaction ACK from generic queue removal", async () => {
    const cache = await create();
    for (const accepted of [false, true]) {
      const c: WatchCommand = { ...command("watch_answer_" + accepted), kind: "answerQuestion", questionId: "question_demo", text: "Answer", answers: [{ selected: [0], text: "" }] };
      const f: ClientFrame = { v: 1, type: "interaction.submit", conversationId: c.conversationId, messageId: "message_demo", actionId: "askq_submit", values: { q0: "a" }, clientActionId: c.id };
      await cache.enqueue(f, undefined, context(c));
      await cache.acknowledgeReceipt(c.id, false, undefined, accepted);
      expect((await receipts(cache)).find(value => value.command.id === c.id)?.state).toBe(accepted ? "delivered" : "phoneAccepted");
    }
  });
  it("rejects ID collisions without changing the original frame or crossing owner/scope", async () => {
    const cache = await create(), c = command(); await cache.enqueue(frame(c), undefined, context(c));
    const changed = { ...c, text: "Different message" };
    await expect(cache.enqueue(frame(changed), undefined, context(changed))).rejects.toThrow("watch_command_immutable");
    expect((await cache.outbox())[0]?.frame).toEqual(frame(c));
    expect(await cache.watchDeliveries("scope_other", identity, "user_demo")).toEqual([]);
    expect(await cache.watchDeliveries("scope_demo", identity, "user_other")).toEqual([]);
    expect(await cache.watchDeliveries("scope_demo", { ...identity, deviceId: "device_other" }, "user_demo")).toEqual([]);
  });
  it("rolls back the receipt when the outbox write fails", async () => {
    const cache = await create(), c = command(), original = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === "outbox") throw new DOMException("Synthetic quota failure", "QuotaExceededError");
      return key === undefined ? original.call(this, value) : original.call(this, value, key);
    });
    await expect(cache.enqueue(frame(c), undefined, context(c))).rejects.toThrow("Synthetic quota failure");
    expect(await cache.outbox()).toEqual([]); expect(await receipts(cache)).toEqual([]);
  });
  it("keeps uncertain retries pending but persists terminal rejection", async () => {
    const cache = await create(), c = command(); await cache.enqueue(frame(c), undefined, context(c));
    await cache.retryableFailure(c.id, "Try later");
    expect((await receipts(cache))[0]?.state).toBe("phoneAccepted");
    await cache.fail(c.id, "Rejected by Host");
    expect((await receipts(cache))[0]?.state).toBe("rejected");
    await cache.acknowledgeReceipt(c.id, true);
    expect((await receipts(cache))[0]?.state).toBe("rejected");
  });
});
