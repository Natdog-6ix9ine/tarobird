import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, open as openHandle, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createBridgeDependencies, resolveClaudeExecutable } from "../core/engine-factory.js";
import { resolveBridgeConfig } from "../config.js";
import { loadInstanceConfig, resolveInstanceWorkspacePath, withInstanceConfigPath, type InstanceEngine } from "../state/instance-config.js";
import { applyPermission, currentPermission, inheritedPermission } from "../state/permission-options.js";
import { withFileMutex } from "../state/file-mutex.js";
import { publishExclusive } from "../state/publish-exclusive.js";
import { resolveEngineExecutable } from "../runtime/engine-process.js";
import { conversationEngineSchema, legacyConversationEngineSchema } from "../client-protocol/conversation-engine.js";
import { appAgentInstructions } from "./agent-instructions.js";
import { modelCatalog } from "../runtime/model-catalog.js";
import { antigravitySupportsAcp } from "../codex/antigravity-acp-support.js";

/** Save the settings of a Bot's old engine for chats that stay on that engine
 * after the Bot itself moves to another one. An existing file is never replaced. */
export async function seedConversationEngineConfig(
  stateDir: string,
  engine: InstanceEngine,
  settings: { config: Record<string, unknown>; model?: string; effort?: string },
): Promise<void> {
  const directory = path.join(stateDir, "conversation-engines", engine);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "config.json");
  const initial: Record<string, unknown> = {
    engine,
    ...(engine === "antigravity" && settings.config.antigravityRuntime === "acp" ? { antigravityRuntime: "acp" } : {}),
    ...(engine === "codex" ? { codexRuntime: settings.config.codexRuntime === "process" ? "process" : "app-server" } : {}),
    _permissionsInitialized: true,
  };
  const model = typeof settings.model === "string" ? settings.model.trim() : "";
  if (model) initial.model = model;
  const effort = typeof settings.effort === "string" ? settings.effort.trim() : "";
  if (effort) initial.effort = effort;
  applyPermission(initial, engine, currentPermission(engine, settings.config));
  try {
    await publishExclusive(file, JSON.stringify(initial, null, 2) + "\n");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function createConversationEngines(stateDir: string, env: NodeJS.ProcessEnv) {
  const workers = new Map<string, Promise<Awaited<ReturnType<typeof open>>>>();
  function executable(engine: InstanceEngine) {
    const config = resolveBridgeConfig(env);
    const command = engine === "claude" ? resolveClaudeExecutable(env) : config[`${engine}Executable`];
    return resolveEngineExecutable(command, env);
  }
  async function inheritedChoice(engine: InstanceEngine, runtime?: unknown) {
    const primaryRaw = await readFile(path.join(stateDir, "config.json"), "utf8").then(raw => JSON.parse(raw) as Record<string, unknown>, () => ({} as Record<string, unknown>));
    const primaryEngine = conversationEngineSchema.safeParse(primaryRaw.engine).data ?? "codex";
    return inheritedPermission(primaryEngine, primaryRaw, engine, runtime);
  }
  async function ensureConfig(engine: InstanceEngine) {
    const command = executable(engine);
    if (!command) throw new Error("conversation_engine_unavailable");
    const directory = path.join(stateDir, "conversation-engines", engine);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "config.json");
    try {
      const antigravityRuntime = engine === "antigravity" && await antigravitySupportsAcp(command, env) ? "acp" : undefined;
      const initial: Record<string, unknown> = { engine, ...(antigravityRuntime ? { antigravityRuntime } : {}), ...(engine === "codex" ? { codexRuntime: "app-server" } : {}), _permissionsInitialized: true };
      applyPermission(initial, engine, await inheritedChoice(engine, antigravityRuntime ?? (engine === "codex" ? "app-server" : undefined)));
      await publishExclusive(file, JSON.stringify(initial, null, 2) + "\n");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await withFileMutex(file, async () => {
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>; } catch { return; }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed._permissionsInitialized || parsed._clientPermissionsRevision || parsed.approvalMode !== "normal") return;
        const choice = await inheritedChoice(engine, engine === "antigravity" ? parsed.antigravityRuntime : parsed.codexRuntime);
        const next: Record<string, unknown> = { ...parsed, _permissionsInitialized: true };
        applyPermission(next, engine, choice);
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
          const handle = await openHandle(temporary, "r+"); try { await handle.sync(); } finally { await handle.close(); }
          await rename(temporary, file);
        } finally { await unlink(temporary).catch(() => undefined); }
      });
    }
    return file;
  }
  async function open(engine: InstanceEngine) {
    const file = await ensureConfig(engine);
    return withInstanceConfigPath(stateDir, file, async () => {
      if ((await loadInstanceConfig(stateDir)).engine !== engine) throw new Error("conversation_engine_config_mismatch");
      const { bridge } = await createBridgeDependencies(env, { transport: "gateway", configFile: file, startupInstructions: appAgentInstructions });
      return { bridge: bridge.createAuthenticatedSurface(), file, destroy: () => bridge.destroy() };
    });
  }
  return {
    async choices(primary?: string, includeAll = true) {
      const config = await loadInstanceConfig(stateDir);
      const ids = includeAll ? conversationEngineSchema.options : legacyConversationEngineSchema.options;
      const engines = await Promise.all(ids.filter(engine => engine === primary || executable(engine)).map(async id => ({
        id, models: (await modelCatalog(id, env, resolveInstanceWorkspacePath(config) ?? path.join(stateDir, "workspace"))).map(({ id, label }) => ({ id, ...(label ? { label } : {}) })),
      })));
      return { engines };
    },
    ensureConfig(engine: string) {
      return ensureConfig(conversationEngineSchema.parse(engine));
    },
    async get(engine: string) {
      const selected = conversationEngineSchema.parse(engine);
      let worker = workers.get(selected);
      if (!worker) {
        worker = open(selected).catch(error => { workers.delete(selected); throw error; });
        workers.set(selected, worker);
      }
      return worker;
    },
    async close() { await Promise.allSettled([...workers.values()].map(async worker => (await worker).destroy())); workers.clear(); },
  };
}
