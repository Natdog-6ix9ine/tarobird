import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { ClientCache, ConversationActivity, Identity } from "../src/storage.js";

vi.mock("../src/storage.js", () => ({ cache: {}, ClientCache: class {}, defaultPreferences: {} }));
vi.mock("../src/identity.js", () => ({ randomNonce: () => "fixture-nonce" }));
vi.mock("../src/transport.js", () => ({ hubSocket: vi.fn(), hubFetch: vi.fn(), usesPinnedTransport: () => false }));
import { HubConnection } from "../src/connection.js";
import { overviewGroup, overviewGroups } from "../src/conversation-overview-groups.js";

beforeEach(() => { vi.stubGlobal("window", new EventTarget()); vi.stubGlobal("document", new EventTarget()); });
afterEach(() => { vi.unstubAllGlobals(); });

const activity = (at: number, patch: Partial<ConversationActivity> = {}): ConversationActivity => ({ preview: "", at, unread: {}, lastContentSeq: 0, workingReplies: {}, ...patch });

function host() {
  const identity: Identity = { deviceId: "fixture", name: "Fixture", publicKey: "fixture", routes: [] };
  const connection = new HubConnection(identity, {} as ClientCache);
  const bots = [{ id: "on", name: "On", engine: "", model: "", effort: "", online: 1 }, { id: "off", name: "Off", engine: "", model: "", effort: "", online: 0 }];
  connection.state = { ...connection.state, status: "online", bots };
  const chat = (id: string, botId = "on", createdAt = 1) => ({ id, type: "direct", title: id, ownerId: "owner", botIds: [botId], archived: false, createdAt }) as Conversation;
  const conversations = [chat("asking"), chat("running"), chat("early-run"), chat("done"), chat("failed"), chat("quiet", "on", 50), chat("older", "on", 10), chat("stopped", "off"), chat("archived")];
  conversations.find(c => c.id === "archived")!.archived = true;
  const replies = (id: string, status: "complete" | "error", at: number) => ({ replies: { on: { id, status, createdAt: at, at } }, unread: { [id]: 1 } });
  const activities: Record<string, ConversationActivity> = {
    asking: activity(300, { attention: { q: { at: 300 } as never }, workingReplies: { m1: 290 } }),
    running: activity(400, { workingReplies: { m2: 400 } }),
    "early-run": activity(500, { workingReplies: { m3: 100 } }),
    done: activity(200, replies("r1", "complete", 200)),
    failed: activity(250, replies("r2", "error", 250)),
    quiet: activity(0), older: activity(0), stopped: activity(900, { workingReplies: { m4: 900 } }),
  };
  return { id: "h", name: "Host", connection, bots, conversations, activity: activities, pins: [], globalPins: [] };
}

it("puts asking with working, failures with finished, and the rest on standby", () => {
  expect(["working", "ask", "done", "failed", "idle"].map(state => overviewGroup(state as never))).toEqual(["working", "working", "done", "done", "idle"]);
});

it("orders each group by when it entered that state and hides what the sidebar hides", () => {
  const ids = (show: boolean) => Object.fromEntries(Object.entries(overviewGroups(host(), show)).map(([key, rows]) => [key, rows.map(row => row.conversation.id)]));
  // A question outranks the run it belongs to; a later message to a running chat does not move it ahead of a newer run.
  expect(ids(false)).toEqual({ working: ["running", "asking", "early-run"], done: ["failed", "done"], idle: ["quiet", "older"] });
  // Disconnected Bots' chats appear only where the sidebar shows them; archived chats never do.
  expect(ids(true).working).toEqual(["stopped", "running", "asking", "early-run"]);
});

it("keeps each tile's place while it stays in a group and puts a newcomer first", async () => {
  const { stableOverviewOrder } = await import("../src/conversation-overview-groups.js");
  const row = (key: string, state: "working" | "done" | "idle", at: number) => ({ key, agent: { state, at }, sortAt: at, conversation: { id: key } }) as never;
  const places = new Map();
  const ids = (groups: Record<string, { key: string }[]>) => Object.fromEntries(Object.entries(groups).map(([group, rows]) => [group, rows.map(item => item.key)]));
  // First sight: the state's own times.
  expect(ids(stableOverviewOrder({ working: [row("a", "working", 100), row("b", "working", 200)], done: [], idle: [row("c", "idle", 50)] }, places, 1_000)))
    .toEqual({ working: ["b", "a"], done: [], idle: ["c"] });
  // A Bot in 工作中 keeps replying: its newer time does not move it ahead.
  expect(ids(stableOverviewOrder({ working: [row("a", "working", 900), row("b", "working", 200)], done: [], idle: [row("c", "idle", 50)] }, places, 2_000)))
    .toEqual({ working: ["b", "a"], done: [], idle: ["c"] });
  // A conversation that starts working comes in first; one that finishes leaves.
  expect(ids(stableOverviewOrder({ working: [row("a", "working", 900), row("c", "working", 60)], done: [row("b", "done", 300)], idle: [] }, places, 3_000)))
    .toEqual({ working: ["c", "a"], done: ["b"], idle: [] });
});
