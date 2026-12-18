import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/native.js", () => ({ nativePlatform: () => "web" }));
import { AppleWatchSession, type WatchHost } from "../src/apple-watch-session.js";
import { newWatchPreferences, watchOwner } from "../src/apple-watch-contract.js";
import type { WatchNative, WatchSnapshot } from "../src/apple-watch-wire.js";

function setup() {
  const identity = { deviceId: "device_demo", publicKey: "public_demo", hubPublicKey: "hub_demo", name: "Demo", routes: [] };
  const host = { id: "host_demo", name: "Demo Host", registrationId: "registration_demo" };
  const preferences = { ...newWatchPreferences(watchOwner(identity, "user_demo", host.registrationId)), enabled: true, selectedIds: ["conv_demo"] };
  const values = new Map([["tarobird:apple-watch:v1", JSON.stringify(preferences)]]);
  const storage = { getItem: vi.fn((key: string) => values.get(key) ?? null), setItem: vi.fn((key: string, value: string) => { values.set(key, value); }), removeItem: vi.fn((key: string) => { values.delete(key); }) };
  const choices = ["conv_demo", "conv_extra"].map(id => ({ id, type: "direct", title: "Demo", ownerId: "user_demo", botIds: ["bot_demo"], archived: false, createdAt: Date.now() }));
  const listeners = new Set<() => void>();
  const connection = {
    identity, state: { user: { id: "user_demo" }, bots: [{ id: "bot_demo", name: "Demo" }], status: "online" }, isReadOnly: false,
    subscribe: (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; },
    cache: { isClosed: false, conversations: vi.fn(async () => choices), botNames: vi.fn(async () => []),
      conversation: vi.fn(async (id: string) => choices.find(c => c.id === id)), messages: vi.fn(async () => []),
      activity: vi.fn(async () => ({})), outbox: vi.fn(async () => []), watchDeliveries: vi.fn(async () => []) },
    send: vi.fn(async () => {}),
  };
  let listener: (value: { json: string; token: string }) => void | Promise<void> = () => {};
  const published: WatchSnapshot[] = [];
  const native = { addListener: vi.fn(async (_event: string, f: typeof listener) => { listener = f; return { remove: vi.fn(async () => {}) }; }),
    status: vi.fn(async () => ({ supported: true, paired: true, installed: true, reachable: true })),
    publish: vi.fn(async ({ json }: { json: string }) => { published.push(JSON.parse(json)); }),
    complete: vi.fn(async () => {}), acknowledge: vi.fn(async () => {}), disable: vi.fn(async () => {}), suspend: vi.fn(async () => {}) } satisfies WatchNative;
  const open = vi.fn(), context = { host, connection, open } as unknown as WatchHost;
  const session = new AppleWatchSession(native, storage, () => true);
  return { session, context, connection, native, storage, preferences, published, open, values, receive: (value: unknown) => listener({ json: JSON.stringify(value), token: "invocation-demo" }) };
}
afterEach(() => vi.restoreAllMocks());

describe("Apple Watch phone session", () => {
  it("P1g V5-D: binds the displayed question version and explains unavailable versions", async () => {
    const fixture = setup();
    const display = (version?: number) => fixture.connection.cache.messages.mockResolvedValue([{
      id: "question_msg", authorType: "bot", conversationId: "conv_demo", version, status: "complete", blocks: [{ type: "card", elements: [{
        type: "form", extra: { tarocub_questions: { version: 1, requestId: "ask", questions: [
          { header: "Plan", question: "Proceed?", options: [{ label: "Yes" }], multiSelect: false, required: true, allowFreeText: false },
        ] } }, children: [{ name: "askq_submit", actionId: "submit", extra: { form_action_type: "submit" } }],
      }] }],
    } as never]);
    display(7);
    await fixture.session.setHost(fixture.context);
    const form = fixture.published.at(-1)!.questions[0]!;
    const answer = (id: string) => fixture.receive({ version: 1, id, scope: fixture.preferences.scope, kind: "answerQuestion", conversationId: "conv_demo",
      questionId: form.id, answers: [{ selected: [0], text: "" }], text: "", createdAt: Date.now() });
    await answer("submit_current");
    expect(fixture.connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: "interaction.submit", messageVersion: 7 }), undefined, expect.anything());
    display(8);
    await answer("submit_old");
    expect(fixture.connection.send).toHaveBeenCalledTimes(1);
    display();
    await fixture.session.setHost(fixture.context);
    expect(fixture.published.at(-1)!.questions[0]?.phoneOnlyReason).toMatch(/版本.*手机/);
    await fixture.session.setHost();
  });

  it("marks only the displayed sequence, leaving later messages unread and bypassing the outbox", async () => {
    const f = setup();
    f.connection.cache.activity.mockResolvedValue({ conv_demo: { lastContentSeq: 43, unread: { user_demo: 2 } } });
    await f.session.setHost(f.context);
    await f.receive({ version: 1, id: "read_demo", scope: f.preferences.scope, kind: "markRead", conversationId: "conv_demo", text: "", readSeq: 42, createdAt: Date.now() });
    expect(f.connection.send).toHaveBeenCalledExactlyOnceWith({ v: 1, type: "read.mark", conversationId: "conv_demo", seq: 42 });
    expect(f.native.complete).toHaveBeenCalledWith(expect.objectContaining({ json: expect.stringContaining("phoneAccepted") }));
    f.connection.send.mockClear();
    await f.receive({ version: 1, id: "read_future", scope: f.preferences.scope, kind: "markRead", conversationId: "conv_demo", text: "", readSeq: 44, createdAt: Date.now() });
    expect(f.connection.send).not.toHaveBeenCalled();
    await f.session.setHost();
  });
  it("revokes a removed Host but preserves authorization while its view reloads", async () => {
    const f = setup(); await f.session.setHost(f.context);
    await f.session.setHost(undefined, { preserveAuthorization: true });
    expect(f.native.disable).not.toHaveBeenCalled();
    await f.session.setHost(f.context);
    expect(f.published.at(-1)?.scope).toBe(f.preferences.scope);
    await f.session.setHost();
    expect(f.native.disable).toHaveBeenCalledOnce();
    expect(f.values.has("tarobird:apple-watch:v1")).toBe(false);
  });
  it("keeps same-identity startup cache but revokes unreadable authorization without a hydrated user", async () => {
    const f = setup();
    f.connection.state.user = undefined as never;
    await f.session.setHost(f.context);
    expect(f.native.disable).not.toHaveBeenCalled();
    f.connection.isReadOnly = true;
    await f.session.setHost(f.context);
    expect(f.native.disable).toHaveBeenCalledOnce();
    expect(f.values.has("tarobird:apple-watch:v1")).toBe(false);
  });
  it("can disable after a selected conversation is archived without trapping its authorization", async () => {
    const f = setup(); await f.session.setHost(f.context);
    f.connection.cache.conversations.mockResolvedValue([]);
    await f.session.sync();
    expect(f.session.getSnapshot()).toMatchObject({ selectedIds: ["conv_demo"], choices: [] });
    expect(f.published.at(-1)?.conversations).toEqual([]);
    await f.session.save(false, ["conv_demo"]);
    expect(f.native.disable).toHaveBeenCalledOnce();
    expect(f.session.getSnapshot()).toMatchObject({ enabled: false, selectedIds: [] });
    await f.session.setHost();
  });
  it("restores a selected scope across startup and same-Host reconnect without erasing Watch drafts", async () => {
    const f = setup(); await f.session.setHost(f.context); await f.session.setHost(f.context);
    expect(f.native.disable).not.toHaveBeenCalled(); expect(f.native.suspend).toHaveBeenCalledTimes(2);
    expect(f.published.map(s => s.scope)).toEqual([f.preferences.scope, f.preferences.scope]);
    expect(f.session.getSnapshot()).toMatchObject({ enabled: true, authorized: true, selectedIds: ["conv_demo"] });
    await f.session.setHost();
  });
  it("preserves queued work when adding a conversation and rotates authority when removing one", async () => {
    const f = setup(); await f.session.setHost(f.context);
    await f.session.save(true, ["conv_demo", "conv_extra"]);
    expect(f.published.at(-1)?.scope).toBe(f.preferences.scope);
    await f.session.save(true, ["conv_extra"]);
    expect(f.published.at(-1)?.scope).not.toBe(f.preferences.scope);
    await f.session.save(false, ["conv_extra"]);
    expect(f.native.disable).toHaveBeenCalledOnce(); expect(f.session.getSnapshot().enabled).toBe(false);
    await f.session.setHost();
  });
  it("revokes old authorization on identity changes and never inherits another Host's opt-in", async () => {
    const f = setup(); await f.session.setHost(f.context);
    f.connection.state.user.id = "user_other"; await f.session.setHost(f.context);
    expect(f.native.disable).toHaveBeenCalledOnce(); expect(f.session.getSnapshot()).toMatchObject({ enabled: false, selectedIds: [] });
    expect(JSON.parse(f.values.get("tarobird:apple-watch:v1")!).scope).not.toBe(f.preferences.scope);
    await f.session.setHost();
  });
  it("keeps the saved authorization and scope when a settings write fails", async () => {
    const f = setup(); await f.session.setHost(f.context);
    f.storage.setItem.mockImplementation(() => { throw new Error("quota"); });
    await f.session.save(false, []);
    expect(f.session.getSnapshot()).toMatchObject({ enabled: true, error: "storage", selectedIds: ["conv_demo"] });
    expect(f.native.disable).not.toHaveBeenCalled();
    expect(JSON.parse(f.values.get("tarobird:apple-watch:v1")!).scope).toBe(f.preferences.scope);
    await f.session.setHost();
  });
  it("fences a command if the selected Host changes during conversation validation", async () => {
    const f = setup(); await f.session.setHost(f.context);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    f.connection.cache.conversation.mockImplementation(async () => { await blocked; return { id: "conv_demo", type: "direct", title: "Demo", ownerId: "user_demo", botIds: ["bot_demo"], archived: false, createdAt: 0 }; });
    const command = f.receive({ version: 1, id: "command_demo", scope: f.preferences.scope, kind: "sendMessage", conversationId: "conv_demo", text: "Demo request", createdAt: Date.now() });
    await vi.waitFor(() => expect(f.connection.cache.conversation).toHaveBeenCalled());
    await f.session.setHost(); release(); await command;
    expect(f.connection.send).not.toHaveBeenCalled();
  });
  it("does not open a handoff after its Host changed while validating", async () => {
    const f = setup(); await f.session.setHost(f.context);
    f.values.set("tarobird:apple-watch-handoff:v1", JSON.stringify({ id: "conv_demo", scope: f.preferences.scope, expiresAt: Date.now() + 60_000 }));
    let release!: () => void; const blocked = new Promise<void>(resolve => { release = resolve; });
    f.connection.cache.conversation.mockImplementation(async () => { await blocked; return { id: "conv_demo", type: "direct", title: "Demo", ownerId: "user_demo", botIds: ["bot_demo"], archived: false, createdAt: 0 }; });
    const pending = f.session.consumeHandoff(); await f.session.setHost(); release(); await pending;
    expect(f.open).not.toHaveBeenCalled();
  });
});
