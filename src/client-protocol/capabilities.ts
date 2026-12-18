import { z } from "zod";

export const botCapabilitiesSchema = z.object({
  generatedAt: z.iso.datetime(),
  engine: z.enum(["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp"]).nullable(),
  workspace: z.string().nullable(),
  runtime: z.literal("unverified"),
  coverage: z.literal("partial"),
  entries: z.array(z.object({
    id: z.string(), kind: z.enum(["skill", "mcp"]), name: z.string(), description: z.string(),
    invocationName: z.string().optional(),
    invocationMode: z.literal("hint").optional(),
    scope: z.enum(["user", "workspace", "plugin", "bridge", "system", "bot"]),
    source: z.string(), status: z.enum(["discovered", "configured", "disabled"]),
    transport: z.enum(["stdio", "http", "sse", "ws", "sdk", "unknown"]).optional(),
  })).max(1000),
  sources: z.array(z.object({ source: z.string(), kind: z.enum(["skill", "mcp", "config"]), status: z.enum(["read", "missing", "unreadable", "limited"]) })).max(200),
  warnings: z.array(z.enum(["runtime_unverified", "partial_catalog", "offline_workspace_only", "config_unreadable", "workspace_unknown", "scan_limited", "deepseek_dynamic_config"])),
});
export type BotCapabilities = z.infer<typeof botCapabilitiesSchema>;
export type BotCapability = BotCapabilities["entries"][number];

export const BOT_CAPABILITY_PROFILE_FILE = "capability-profile.json";
const toolName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/);
export const botCapabilityProfileSchema = z.object({ skills: z.array(toolName).max(64), enabledMcp: z.array(toolName).max(64), disabledMcp: z.array(toolName).max(1000) }).strict();
export type BotCapabilityProfile = z.infer<typeof botCapabilityProfileSchema>;

export function capabilityProfile(entries: BotCapability[], ids: string[]): BotCapabilityProfile | undefined {
  const unique = [...new Set(ids)];
  const eligible = entries.filter(entry => entry.status !== "disabled" && toolName.safeParse(entry.name).success);
  const selected = unique.map(id => eligible.find(entry => entry.id === id));
  if (selected.some(entry => !entry)) return;
  const names = (kind: BotCapability["kind"]) => [...new Set(selected.flatMap(entry => entry?.kind === kind ? [entry.name] : []))];
  const skills = names("skill"), enabledMcp = names("mcp");
  const disabledMcp = enabledMcp.length ? [...new Set(eligible.flatMap(entry => entry.kind === "mcp" && !enabledMcp.includes(entry.name) ? [entry.name] : []))] : [];
  return botCapabilityProfileSchema.parse({ skills, enabledMcp, disabledMcp });
}
