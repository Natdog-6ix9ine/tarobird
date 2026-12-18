import path from "node:path";
import { readTurnCapabilities, type CapabilityEngine } from "../runtime/bot-capabilities.js";
import { explicitSkillTokens, requestedTurnSkills, selectableSkills } from "../runtime/explicit-skills.js";
import { instanceStateDirForConfig } from "../state/instance-config.js";
import type { CodexUserMessageInput } from "./adapter.js";

type SkillTurn = Pick<CodexUserMessageInput, "authoredText" | "text" | "workspaceOverride" | "abortSignal">;
type SkillScope = { workspacePath?: string; childEnv?: NodeJS.ProcessEnv; configPath?: string; stateDir?: string };
type Commands = () => Promise<readonly { name: string; source: string }[]>;

export async function skillPrompt(engine: Exclude<CapabilityEngine, "codex">, input: SkillTurn, scope: SkillScope, nativeCommands?: Commands) {
  const authored = input.authoredText;
  const workspace = input.workspaceOverride ?? scope.workspacePath;
  if (!workspace || !authored) return;
  const requested = requestedTurnSkills(input);
  if (!requested.length) return;
  const stateDir = scope.stateDir ?? (scope.configPath ? instanceStateDirForConfig(scope.configPath) : undefined);
  const catalog = await readTurnCapabilities(engine, workspace, scope.childEnv ?? process.env, stateDir).catch(() => undefined);
  input.abortSignal?.throwIfAborted();
  if (!catalog) return;
  const available = selectableSkills(catalog);
  const names = requested.filter(name => available.has(name));
  if (!names.length) return;
  const commands = await nativeCommands?.().catch(() => []);
  input.abortSignal?.throwIfAborted();
  const calls: string[] = [], hints: string[] = [], selected = new Set<string>();
  for (const name of names) {
    if (available.get(name) === "hint") {
      if (!stateDir) continue;
      const file = path.join(stateDir, "workspace", ".agents", "skills", name, "SKILL.md");
      hints.push("If permitted, read and use the Bot-owned skill at " + JSON.stringify(file) + ".");
    } else {
      const command = ["pi", "omp", "kimi"].includes(engine) ? "skill:" + name : name;
      if ((engine === "pi" || engine === "omp") && commands?.find(candidate => candidate.name === command)?.source !== "skill") continue;
      if (calls.length && engine !== "deepseek" && engine !== "omp") hints.push("Also use the skill " + name + " for this request.");
      else calls.push("/" + command);
    }
    selected.add(name);
  }
  if (!selected.size) return;
  let args = input.text;
  if (args.startsWith(authored)) {
    for (const token of explicitSkillTokens(authored).reverse()) {
      if (!selected.has(token.name)) continue;
      const trailingSpace = token.start > 0 && args[token.end] === " " ? 1 : 0;
      args = args.slice(0, token.start) + args.slice(token.end + trailingSpace);
    }
    args = args.trimStart();
  }
  return [calls.join(" "), [...hints, args].filter(Boolean).join("\n")].filter(Boolean).join(" ");
}
