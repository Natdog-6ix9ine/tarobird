import type { BotCapabilities } from "../client-protocol/capabilities.js";

const supportedEngines = new Set(["codex", "claude", "deepseek", "kimi", "antigravity", "pi", "omp"]);
export const supportsExplicitSkills = (engine: string | undefined) => !!engine && supportedEngines.has(engine);

const segment = "[a-z][a-z0-9_-]{0,79}";
const skillName = `${segment}(?::${segment})?`;
const skillToken = new RegExp("(?:^|\\s)(\\$" + skillName + ")(?=\\s|$)", "g");
const fullSkillName = new RegExp("^" + skillName + "$");
export const isExplicitSkillName = (name: string): boolean => fullSkillName.test(name);

const reservedCommands = new Set(["clear", "compact", "config", "exit", "goal", "help", "login", "logout", "model", "permissions", "plan", "quit", "reset", "resume", "settings", "swarm"]);

export function selectableSkills({ engine, entries }: Pick<BotCapabilities, "engine" | "entries">) {
  const available = new Map<string, "native" | "hint">();
  if (!engine || !supportedEngines.has(engine)) return available;
  for (const entry of entries) {
    if (entry.kind !== "skill" || entry.status === "disabled") continue;
    const name = entry.invocationName ?? entry.name;
    const plugin = engine === "claude" && entry.scope === "plugin";
    if (!isExplicitSkillName(name) || name.includes(":") !== plugin) continue;
    if (engine === "deepseek" && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)) continue;
    if ((engine === "claude" || engine === "antigravity") && reservedCommands.has(name)) continue;
    if (available.get(name) !== "native") available.set(name, entry.invocationMode ?? "native");
  }
  return available;
}

export function selectableSkillNames(catalog: Pick<BotCapabilities, "engine" | "entries">) {
  return [...selectableSkills(catalog).keys()].sort();
}

export function explicitSkillTokens(text: string): { name: string; start: number; end: number }[] {
  return Array.from(text.matchAll(skillToken), match => {
    const end = match.index! + match[0].length;
    return { name: match[1]!.slice(1), start: end - match[1]!.length, end };
  });
}

export function explicitSkillNames(text: string | undefined): string[] {
  return [...new Set(explicitSkillTokens(text ?? "").map(token => token.name))].slice(0, 8);
}

export function requestedTurnSkills({ authoredText }: { authoredText?: string }): string[] {
  return !authoredText || authoredText.trimStart().startsWith("/") ? [] : explicitSkillNames(authoredText);
}
