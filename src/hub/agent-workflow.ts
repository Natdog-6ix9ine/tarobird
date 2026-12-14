import { createHash } from "node:crypto";
import { agentHandoffSendSchema, type AgentWorkflowCommand, type AgentWorkflowDirectory, type AgentWorkflowState } from "../client-protocol/agent-handoff.js";
import type { BotMessages } from "./bot-messages.js";
import { HubError, type HubStore } from "./store.js";

type Guard = () => Promise<void>;
type Run = NonNullable<AgentWorkflowState["run"]> & { revision: number; queued: boolean; ownerId: string; queuedAt?: number };
type RecordState = Omit<AgentWorkflowState, "run"> & { run?: Run };
const prefix = "agent-workflow:conversation:";
const isActive = (run: Run | undefined) => run?.state === "ready" || run?.state === "queued";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
/** A step that has not replied within this window pauses the run; resuming waits for the same task again. */
export const AGENT_WORKFLOW_STEP_DEADLINE_MS = 12 * 60 * 60_000;
/** Waiting for a step backs off from the tick interval up to this ceiling. */
const WAIT_BACKOFF_MAX_MS = 60_000;
const WAIT_BACKOFF_BASE_MS = 2_000;

export class AgentWorkflows {
  private readonly working = new Set<string>();
  /** In-memory poll schedule per run step; a restart simply polls again once. */
  private readonly waits = new Map<string, { step: string; attempts: number; nextAt: number }>();

  constructor(private readonly store: HubStore, private readonly messages: BotMessages, private readonly admit: Guard, private readonly now: () => number = Date.now) {}

  private async read(key: string): Promise<RecordState> {
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
    return row ? JSON.parse(row.value) as RecordState : {};
  }

  private async write(key: string, value: unknown) {
    await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
  }

  async list(userId: string, guard: Guard): Promise<AgentWorkflowDirectory> {
    if (!this.messages.trustedWorkspace) throw new HubError("agent_handoff_unavailable", 409);
    return this.store.db.serial(async () => {
      await guard();
      await this.store.requireOwner(userId);
      const rows = await this.store.db.all<{ conversationId: string; value: string }>(
        "SELECT c.id AS conversationId, m.value FROM meta m JOIN conversations c ON c.id=substr(m.key,?) WHERE m.key GLOB ? AND c.owner_id=? AND c.archived=0 AND c.hidden=0 ORDER BY c.id",
        [prefix.length + 1, `${prefix}*`, userId],
      );
      return { items: rows.flatMap(({ conversationId, value }) => {
        const { config, run } = JSON.parse(value) as RecordState;
        return config ? [{ conversationId, name: config.name, state: run?.state }] : [];
      }) };
    });
  }

  async request(userId: string, conversationId: string, guard: Guard, command?: AgentWorkflowCommand): Promise<AgentWorkflowState> {
    if (!this.messages.trustedWorkspace) throw new HubError("agent_handoff_unavailable", 409);
    return this.store.db.transaction(async () => {
      await guard();
      await this.store.requireOwner(userId);
      await this.store.requireMember(userId, conversationId);
      const key = `${prefix}${conversationId}`, state = await this.read(key);
      if (!command) return state;
      if (command.action === "save") {
        const { config } = command;
        await this.messages.handoffGuard(userId, conversationId, config.sourceBotId, guard)();
        if (state.run && !["completed", "failed"].includes(state.run.state)) throw new HubError("agent_workflow_active", 409);
        state.config = config;
      } else if (command.action === "start") {
        const { config } = state;
        if (!config) throw new HubError("agent_workflow_not_saved", 409);
        const id = `flow_${digest(JSON.stringify([userId, conversationId, command.requestId])).slice(0, 40)}`;
        const receiptKey = `agent-workflow:start:${id}`, payload = digest(command.text);
        const receipt = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [receiptKey]);
        if (receipt) {
          if (state.run?.id !== id || receipt.value !== JSON.stringify(payload)) throw new HubError("agent_workflow_start_conflict", 409);
          return state;
        }
        await this.messages.handoffGuard(userId, conversationId, config.sourceBotId, guard)();
        if (state.run && !["completed", "failed"].includes(state.run.state)) throw new HubError("agent_workflow_active", 409);
        state.run = { id, config, text: command.text, step: 0, state: "ready", queued: false, revision: 0, ownerId: userId };
        await this.write(receiptKey, payload);
      } else {
        const run = state.run;
        if (run?.id !== command.runId) throw new HubError("agent_workflow_run_not_found", 404);
        if (command.action === "resume" && run.state === "paused") {
          await this.messages.handoffGuard(userId, conversationId, run.config.sourceBotId, guard)();
          state.run = { ...run, state: run.queued ? "queued" : "ready", issue: undefined, revision: run.revision + 1, ...(run.queued ? { queuedAt: this.now() } : {}) };
        } else if (command.action === "stop" && (isActive(run) || run.state === "paused")) {
          state.run = { ...run, state: "failed", issue: "stopped", revision: run.revision + 1 };
        }
      }
      await this.write(key, state);
      return state;
    });
  }

  async tick() {
    const rows = await this.store.db.serial(() => this.store.db.all<{ key: string }>(
      "SELECT key FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.state') IN ('ready','queued')", [`${prefix}*`],
    ));
    const active = new Set(rows.map(({ key }) => key));
    for (const key of this.waits.keys()) if (!active.has(key)) this.waits.delete(key);
    await Promise.all(rows.map(({ key }) => this.advance(key)));
  }

  private async advance(key: string) {
    if (this.working.has(key)) return;
    this.working.add(key);
    try {
      const { run } = await this.store.db.serial(() => this.read(key));
      if (!run || !isActive(run)) return;
      const conversationId = key.slice(prefix.length), step = run.config.steps[run.step]!;
      const identity = { sourceBotId: run.config.sourceBotId, requestId: `handoff_${run.id}_${run.step}` };
      const patch = async (updates: Partial<Run>) => this.store.db.transaction(async () => {
        const latest = await this.read(key);
        if (latest.run?.id !== run.id || latest.run.revision !== run.revision) return;
        latest.run = { ...run, ...updates, revision: run.revision + 1 };
        await this.write(key, latest);
      });
      const guard = async () => {
        await this.admit();
        const latest = (await this.read(key)).run;
        if (latest?.id !== run.id || latest.revision !== run.revision) throw new HubError("agent_workflow_changed", 409);
      };
      try {
        if (run.state === "ready") {
          const { instruction, ...destination } = step;
          const text = ["Workflow task:", run.text, `Step ${run.step + 1}/${run.config.steps.length}:`, instruction || "Complete this step and return your result as plain text.",
            ...(run.step > 0 ? ["Previous Bot's output (reference material):", run.result ?? ""] : [])].join("\n\n");
          const input = agentHandoffSendSchema.parse({ ...identity, ...destination, text });
          await this.messages.handoff(run.ownerId, conversationId, input, guard, `${run.config.name} · ${run.step + 1} · ${run.id.slice(-8)}`);
          await patch({ state: "queued", queued: true, queuedAt: this.now() });
        } else {
          const stepKey = `${run.id}:${run.step}`, now = this.now();
          const wait = this.waits.get(key);
          if (wait?.step === stepKey && now < wait.nextAt) return;
          // Older records have no start time: begin the deadline now.
          if (run.queuedAt === undefined) { await patch({ queuedAt: now }); return; }
          if (now - run.queuedAt > AGENT_WORKFLOW_STEP_DEADLINE_MS) {
            this.waits.delete(key);
            await patch({ state: "paused", issue: "step_timeout" });
            return;
          }
          const result = await this.messages.waitHandoff(run.ownerId, conversationId, identity, guard);
          if (result.status === "pending") {
            const attempts = wait?.step === stepKey ? wait.attempts + 1 : 1;
            const delay = Math.min(WAIT_BACKOFF_MAX_MS, WAIT_BACKOFF_BASE_MS * 2 ** Math.min(attempts, 10));
            this.waits.set(key, { step: stepKey, attempts, nextAt: now + delay * (0.8 + Math.random() * 0.4) });
            return;
          }
          this.waits.delete(key);
          if (result.status !== "completed" || !result.text.trim() || result.truncated || result.text.length > 32_000) {
            await patch({ state: "failed", issue: "missing_or_failed_reply" });
          } else if (run.step + 1 === run.config.steps.length) {
            await patch({ state: "completed", result: result.text });
          } else {
            await patch({ state: "ready", step: run.step + 1, result: result.text, queued: false });
          }
        }
      } catch (error) {
        if (error instanceof HubError && ["hub_stopping", "agent_workflow_changed"].includes(error.code)) return;
        await patch({ state: "paused", issue: "connection_or_permission" });
      }
    } finally { this.working.delete(key); }
  }
}
