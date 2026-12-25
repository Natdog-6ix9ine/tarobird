import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { createBotSchema } from "../client-protocol/bots.js";
import { conversationEngineSchema, conversationModelSchema } from "../client-protocol/conversation-engine.js";
import { idSchema } from "../client-protocol/id.js";
import { modelResultSchema } from "../client-protocol/model.js";
import { permissionChoiceSchema } from "../client-protocol/permissions.js";
import { buildCoreConversationKey } from "../core/message-normalizer.js";
import { seedConversationEngineConfig } from "../gateway/conversation-engines.js";
import { EFFORT_LEVELS } from "../state/config-file-schema.js";
import {
  applyEngineSelection,
  readValidatedConfigFile,
  updateInstanceConfig,
  type InstanceEngine,
} from "../state/instance-config.js";
import { applyPermission, permissionOptions } from "../state/permission-options.js";
import { SessionStore } from "../state/session-store.js";
import { STATE_FILE_MODE } from "../state/state-permissions.js";
import type { BotManager } from "./bot-manager.js";
import type { DesiredBotSettings, ProjectRoleApplier } from "./project-role-applier.js";
import { HubError, type HubStore } from "./store.js";

/** Stored beside config.json while the Bot still runs its old engine. */
export const WAITING_SETTINGS_FILE = "pending-role-settings.json";

const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 60_000;

const waitingSettingsSchema = z.strictObject({
  engine: conversationEngineSchema,
  model: conversationModelSchema,
  effort: z.enum(["", ...EFFORT_LEVELS]),
  permission: permissionChoiceSchema,
  conversationId: idSchema.optional(),
})
  .refine(settings => permissionOptions(settings.engine).some(option => option.id === settings.permission), { message: "permissions_incompatible" })
  .refine(settings => createBotSchema.safeParse({
    requestId: "role", name: "role", engine: settings.engine, model: settings.model, effort: settings.effort,
  }).success, { message: "invalid_role_settings" });

function engineOf(value: unknown): InstanceEngine {
  return value === "claude" || value === "antigravity" || value === "kimi"
    || value === "deepseek" || value === "pi" || value === "omp"
    ? value
    : "codex";
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function writeJsonAtomically(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: STATE_FILE_MODE });
    const handle = await open(temporary, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export type BotRoleApplierOptions = {
  /** Host state directory; Bots live in `<stateDir>/bots/<id>`. */
  stateDir: string;
  store: HubStore;
  bots: BotManager;
  /** Calls an online Bot (the Hub's `callBot`). Used for model/effort changes while the worker runs. */
  callBot: (botId: string, method: string, params: unknown) => Promise<unknown>;
  /** Announces the Bot's new status to clients (the Hub's `broadcastBotStatus`). */
  announce: (botId: string) => Promise<void>;
  /** Tells clients that a conversation moved to another engine (the Hub's `broadcastConversation`). */
  conversationChanged?: (conversationId: string) => Promise<void>;
  /** First wait before an unconfirmed restart is asked for again; it doubles up to a minute. */
  retryMs?: number;
};

export class BotRoleApplier implements ProjectRoleApplier {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private readonly inFlight = new Map<string, number>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly options: BotRoleApplierOptions) {
    options.bots.setLaunchPreparer(botId => this.prepareLaunch(botId));
  }

  async applySettings(botId: string, desiredInput: DesiredBotSettings): Promise<void> {
    const id = idSchema.parse(botId);
    const desired: DesiredBotSettings = {
      ...desiredInput,
      model: desiredInput.model.trim(),
      effort: desiredInput.effort.trim() as DesiredBotSettings["effort"],
    };
    const generation = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, generation);
    this.begin(id);
    try {
      const action = await this.enqueue(id, () => this.applyLocked(id, desired));
      if (action.restart && this.generations.get(id) === generation) await this.requestRestart(id, this.options.retryMs ?? RETRY_FIRST_MS);
    } finally {
      this.end(id);
    }
  }

  /** Stops asking for restarts. Waiting files stay and are applied at the next Host start. */
  close(): void {
    this.closed = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
  }

  async settingsWaiting(botId: string): Promise<boolean> {
    const id = idSchema.parse(botId);
    if ((this.inFlight.get(id) ?? 0) > 0) return true;
    try { return await exists(this.waitingFile(id)); }
    catch { return true; }
  }

  /** Asks for a restart when idle. A worker that is starting or cut off cannot confirm it, so ask again until the waiting file is gone. */
  private async requestRestart(botId: string, retryMs: number): Promise<void> {
    const planned = this.retries.get(botId);
    if (planned) { clearTimeout(planned); this.retries.delete(botId); }
    let reason: string;
    try {
      const result = await this.options.bots.restart(botId);
      if (result.ok) return;
      reason = result.error;
    } catch (error) {
      // The Bot was deleted, or is not this Host's.
      if (error instanceof HubError && (error.status === 403 || error.status === 410)) return;
      reason = error instanceof Error ? error.message : String(error);
    }
    if (this.closed) return;
    console.error(`[bot ${botId}] role settings restart was not confirmed, asking again later: ${reason}`);
    const timer = setTimeout(() => {
      this.retries.delete(botId);
      void exists(this.waitingFile(botId)).catch(() => true).then(waiting => {
        if (waiting && !this.closed) return this.requestRestart(botId, Math.min(retryMs * 2, RETRY_MAX_MS));
      });
    }, retryMs);
    timer.unref();
    const other = this.retries.get(botId);
    if (other) clearTimeout(other);
    this.retries.set(botId, timer);
  }

  private botDir(botId: string): string { return path.join(this.options.stateDir, "bots", botId); }
  private waitingFile(botId: string): string { return path.join(this.botDir(botId), WAITING_SETTINGS_FILE); }
  private configPath(botId: string): string { return path.join(this.botDir(botId), "config.json"); }

  private begin(botId: string): void { this.inFlight.set(botId, (this.inFlight.get(botId) ?? 0) + 1); }
  private end(botId: string): void {
    const remaining = (this.inFlight.get(botId) ?? 1) - 1;
    if (remaining > 0) this.inFlight.set(botId, remaining); else this.inFlight.delete(botId);
  }

  private enqueue<T>(botId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(botId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.then(() => undefined, () => undefined);
    this.queues.set(botId, tail);
    void tail.finally(() => { if (this.queues.get(botId) === tail) this.queues.delete(botId); }).catch(() => undefined);
    return run;
  }

  private async applyLocked(botId: string, desired: DesiredBotSettings): Promise<{ restart: boolean }> {
    const stateDir = this.botDir(botId);
    const config = await readValidatedConfigFile(this.configPath(botId));
    const currentEngine = engineOf(config.engine);
    const waiting = this.waitingFile(botId);
    if (desired.engine === currentEngine) {
      // The Bot already has this engine: drop an engine change still waiting.
      if (await exists(waiting)) await unlink(waiting).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
      const currentModel = typeof config.model === "string" ? config.model.trim() : "";
      const currentEffort = typeof config.effort === "string" ? config.effort.trim() : "";
      if (currentModel === desired.model && currentEffort === desired.effort) return { restart: false };
      await this.applyModelEffort(botId, stateDir, currentEngine, desired);
      return { restart: false };
    }
    // Store the old engine's settings for chats that stay on it, then wait for a safe restart.
    await seedConversationEngineConfig(stateDir, currentEngine, {
      config: config as Record<string, unknown>,
      model: typeof config.model === "string" ? config.model : undefined,
      effort: typeof config.effort === "string" ? config.effort : undefined,
    });
    const payload = waitingSettingsSchema.parse({
      engine: desired.engine,
      model: desired.model,
      effort: desired.effort,
      permission: desired.permission,
      ...(desired.conversationId ? { conversationId: desired.conversationId } : {}),
    });
    await writeJsonAtomically(waiting, payload);
    return { restart: true };
  }

  private async applyModelEffort(botId: string, stateDir: string, engine: InstanceEngine, desired: DesiredBotSettings): Promise<void> {
    if (this.options.bots.isRunning(botId)) {
      try {
        await this.applyModelViaBot(botId, engine, desired);
        return;
      } catch (error) {
        console.error(`[bot ${botId}] model settings RPC failed, writing config directly: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await updateInstanceConfig(stateDir, config => {
      if (desired.model) config.model = desired.model; else delete config.model;
      if (desired.effort) config.effort = desired.effort; else delete config.effort;
      config._clientEffortRevision = randomUUID();
    });
    await this.options.store.botStatus(botId, { engine, model: desired.model, effort: desired.effort });
    await this.options.announce(botId);
  }

  private async applyModelViaBot(botId: string, engine: InstanceEngine, desired: DesiredBotSettings): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = modelResultSchema.parse(await this.options.callBot(botId, "model.get", {}));
      if (!current.ok) throw new Error(current.error);
      if (current.settings.engine !== engine) throw new Error("model_engine_changed");
      if (current.settings.model === desired.model && current.settings.effort === desired.effort) {
        await this.publishStatus(botId, engine, desired.model, desired.effort);
        return;
      }
      const updated = modelResultSchema.parse(await this.options.callBot(botId, "model.set", {
        revision: current.settings.revision,
        model: desired.model,
        effort: desired.effort,
      }));
      if (updated.ok) {
        await this.publishStatus(botId, updated.settings.engine, updated.settings.model, updated.settings.effort);
        return;
      }
      if (updated.error !== "model_conflict" || attempt === 1) throw new Error(updated.error);
    }
  }

  private async publishStatus(botId: string, engine: string, model: string, effort: string): Promise<void> {
    await this.options.store.botStatus(botId, { engine, model, effort });
    await this.options.announce(botId);
  }

  private prepareLaunch(botId: string): Promise<void> {
    const id = idSchema.parse(botId);
    this.begin(id);
    return this.enqueue(id, () => this.processWaitingFile(id))
      .finally(() => this.end(id));
  }

  private async processWaitingFile(botId: string): Promise<void> {
    const file = this.waitingFile(botId);
    let raw: string;
    try { raw = await readFile(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[bot ${botId}] failed to read role settings file: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    let parsed: z.infer<typeof waitingSettingsSchema>;
    try { parsed = waitingSettingsSchema.parse(JSON.parse(raw)); }
    catch (error) {
      console.error(`[bot ${botId}] ignoring damaged role settings file: ${error instanceof Error ? error.message : String(error)}`);
      await unlink(file).catch(() => undefined);
      return;
    }
    const desired: DesiredBotSettings = { ...parsed };
    try {
      await this.commitEngineChange(botId, this.botDir(botId), desired);
    } catch (error) {
      // Keep the waiting file so the next launch tries again; the Bot still starts on its current engine.
      console.error(`[bot ${botId}] failed to apply waiting role settings: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async commitEngineChange(botId: string, stateDir: string, desired: DesiredBotSettings): Promise<void> {
    await updateInstanceConfig(stateDir, async config => {
      const previousEngine = engineOf(config.engine);
      if (previousEngine !== desired.engine) {
        await seedConversationEngineConfig(stateDir, previousEngine, {
          config,
          model: typeof config.model === "string" ? config.model : undefined,
          effort: typeof config.effort === "string" ? config.effort : undefined,
        });
      }
      applyEngineSelection(config, desired.engine);
      if (desired.model) config.model = desired.model; else delete config.model;
      if (desired.effort) config.effort = desired.effort; else delete config.effort;
      applyPermission(config, desired.engine, desired.permission);
    });
    if (desired.conversationId) {
      const conversationId = desired.conversationId;
      await this.options.store.db.serial(async () => {
        await this.options.store.db.run(
          "UPDATE conversations SET execution_json=? WHERE id=? AND EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_type='bot' AND member_id=?)",
          [JSON.stringify({ engine: desired.engine }), conversationId, conversationId, botId],
        );
      });
      await new SessionStore(path.join(stateDir, "session.json")).removeByConversationKey(buildCoreConversationKey(conversationId));
      await this.options.conversationChanged?.(conversationId).catch(error => {
        console.error(`[bot ${botId}] failed to announce the moved conversation: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    await this.publishStatus(botId, desired.engine, desired.model, desired.effort);
    await unlink(this.waitingFile(botId)).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
}
