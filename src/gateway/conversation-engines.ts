import path from "node:path";
import { mkdir } from "node:fs/promises";
import { createBridgeDependencies, resolveClaudeExecutable } from "../core/engine-factory.js";
import { resolveBridgeConfig } from "../config.js";
import { loadInstanceConfig, resolveInstanceWorkspacePath, withInstanceConfigPath, type InstanceEngine } from "../state/instance-config.js";
import { publishExclusive } from "../state/publish-exclusive.js";
import { resolveEngineExecutable } from "../runtime/engine-process.js";
import { conversationEngineSchema, legacyConversationEngineSchema } from "../client-protocol/conversation-engine.js";
import { appAgentInstructions } from "./agent-instructions.js";
import { modelCatalog } from "../runtime/model-catalog.js";
import { antigravitySupportsAcp } from "../codex/antigravity-acp-support.js";

export function createConversationEngines(stateDir: string, env: NodeJS.ProcessEnv) {
  const workers = new Map<string, Promise<Awaited<ReturnType<typeof open>>>>();
  function executable(engine: InstanceEngine) {
    const config = resolveBridgeConfig(env);
    const command = engine === "claude" ? resolveClaudeExecutable(env) : config[`${engine}Executable`];
    return resolveEngineExecutable(command, env);
  }
  async function open(engine: InstanceEngine) {
    const command = executable(engine);
    if (!command) throw new Error("conversation_engine_unavailable");
    const directory = path.join(stateDir, "conversation-engines", engine);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "config.json");
    try {
      const antigravityRuntime = engine === "antigravity" && await antigravitySupportsAcp(command, env) ? "acp" : undefined;
      await publishExclusive(file, JSON.stringify({ engine, approvalMode: "normal", antigravityRuntime, ...(engine === "codex" ? { codexRuntime: "app-server" } : {}) }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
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
