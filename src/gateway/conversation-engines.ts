import path from "node:path";
import { mkdir } from "node:fs/promises";
import { createBridgeDependencies, resolveClaudeExecutable } from "../core/engine-factory.js";
import { resolveBridgeConfig } from "../config.js";
import { loadInstanceConfig, withInstanceConfigPath } from "../state/instance-config.js";
import { publishExclusive } from "../state/publish-exclusive.js";
import { resolveEngineExecutable } from "../runtime/engine-process.js";
import { selectableConversationEngineSchema } from "../client-protocol/conversation-engine.js";
import { appAgentInstructions } from "./agent-instructions.js";
import { modelCatalog } from "../runtime/model-catalog.js";

export function createConversationEngines(stateDir: string, env: NodeJS.ProcessEnv) {
  const workers = new Map<string, Promise<Awaited<ReturnType<typeof open>>>>();
  function available(engine: "codex" | "claude") {
    const executable = engine === "codex" ? resolveBridgeConfig(env).codexExecutable : resolveClaudeExecutable(env);
    return !!resolveEngineExecutable(executable, env);
  }
  async function open(engine: "codex" | "claude") {
    if (!available(engine)) throw new Error("conversation_engine_unavailable");
    const directory = path.join(stateDir, "conversation-engines", engine);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "config.json");
    try {
      await publishExclusive(file, JSON.stringify({ engine, approvalMode: "normal", ...(engine === "codex" ? { codexRuntime: "app-server" } : {}) }));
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
    async choices(primary?: string) {
      const config = await loadInstanceConfig(stateDir);
      const engines = await Promise.all(selectableConversationEngineSchema.options.filter(engine => engine === primary || available(engine)).map(async id => ({
        id, models: (await modelCatalog(id, env, config.workspacePath ?? path.join(stateDir, "workspace"))).map(({ id, label }) => ({ id, ...(label ? { label } : {}) })),
      })));
      return { engines };
    },
    async get(engine: string) {
      const selected = selectableConversationEngineSchema.parse(engine);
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
