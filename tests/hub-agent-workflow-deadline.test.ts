import { describe, expect, it } from "vitest";
import { AGENT_WORKFLOW_STEP_DEADLINE_MS, AgentWorkflows } from "../src/hub/agent-workflow.js";
import type { BotMessages } from "../src/hub/bot-messages.js";
import type { HubStore } from "../src/hub/store.js";

function fakeStore() {
  const meta = new Map<string, string>();
  const db = {
    get: async (sql: string, params: unknown[]) => sql.startsWith("SELECT value FROM meta") ? (meta.has(String(params[0])) ? { value: meta.get(String(params[0]))! } : undefined) : undefined,
    run: async (_sql: string, params: unknown[]) => { meta.set(String(params[0]), String(params[1])); },
    // Only the workflow scan is modelled; other periodic scans (SA reports, observe mode) see an empty table.
    all: async (sql: string) => sql.includes("$.run.state") ? [...meta.entries()].filter(([key, value]) => key.startsWith("agent-workflow:conversation:") && ["ready", "queued"].includes(JSON.parse(value).run?.state)).map(([key]) => ({ key })) : [],
    serial: <T>(run: () => Promise<T>) => run(),
    transaction: <T>(run: () => Promise<T>) => run(),
  };
  return { meta, store: { db } as unknown as HubStore };
}

const config = { name: "Flow", sourceBotId: "bot_a", steps: [{ targetHostId: "local", targetBotId: "bot_b", instruction: "" }] };

describe("agent workflow step deadline", () => {
  it("backs off while a step is pending and pauses it after the deadline", async () => {
    const { meta, store } = fakeStore();
    let now = 1_000_000, waits = 0;
    const messages = { trustedWorkspace: true, waitHandoff: async () => { waits++; return { status: "pending" }; } } as unknown as BotMessages;
    const workflows = new AgentWorkflows(store, messages, async () => undefined, () => now);
    const key = "agent-workflow:conversation:chat";
    meta.set(key, JSON.stringify({ config, run: { id: "flow_1", config, text: "task", step: 0, state: "queued", queued: true, revision: 0, ownerId: "owner", queuedAt: now } }));

    await workflows.tick();
    expect(waits).toBe(1);
    // A pending step is not polled again before its backoff delay.
    now += 500; await workflows.tick();
    expect(waits).toBe(1);
    now += 5_000; await workflows.tick();
    expect(waits).toBe(2);

    now += AGENT_WORKFLOW_STEP_DEADLINE_MS; await workflows.tick();
    expect(JSON.parse(meta.get(key)!).run).toMatchObject({ state: "paused", issue: "step_timeout" });
    expect(waits).toBe(2);
  });

  it("starts the deadline for a run saved before deadlines existed", async () => {
    const { meta, store } = fakeStore();
    const now = 5_000;
    const messages = { trustedWorkspace: true, waitHandoff: async () => ({ status: "pending" }) } as unknown as BotMessages;
    const workflows = new AgentWorkflows(store, messages, async () => undefined, () => now);
    const key = "agent-workflow:conversation:chat";
    meta.set(key, JSON.stringify({ config, run: { id: "flow_1", config, text: "task", step: 0, state: "queued", queued: true, revision: 0, ownerId: "owner" } }));
    await workflows.tick();
    expect(JSON.parse(meta.get(key)!).run).toMatchObject({ state: "queued", queuedAt: now });
  });
});
