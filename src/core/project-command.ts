import { createHash } from "node:crypto";

export function projectReadOnlyCommand(tool: string | undefined, input: unknown): string | undefined {
  if (!tool || !["Bash", "bash", "shell", "shell_command", "PowerShell", "powershell"].includes(tool)) return;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const args = input as Record<string, unknown>;
  if (Object.keys(args).some(key => key !== "command" && key !== "description" && key !== "timeout")) return;
  if (args.description !== undefined && typeof args.description !== "string") return;
  if (args.timeout !== undefined && typeof args.timeout !== "number") return;
  return typeof args.command === "string" && ["pwd", "Get-Location", "echo TaroBird"].includes(args.command) ? args.command : undefined;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/**
 * Computes an authenticated binding token for one-time project tool-card approval (`allow_once`),
 * matching the exact `(tool, input)` across `renderCoreApprovalCard`, `reviewProjectCard`, and
 * `authorizeCorePendingDecision`. Preserves the legacy literal return value for the three
 * exact read-only commands (`pwd`, `Get-Location`, `echo TaroBird`) for backward compatibility.
 */
export function projectApprovalCommand(tool: string | undefined, input: unknown): string | undefined {
  const cleanTool = tool?.trim();
  if (!cleanTool || cleanTool.length > 200) return undefined;
  if (/^(?:AskUserQuestion|request_user_input|request_user_input_async|ask_question|send\.choice)$/i.test(cleanTool)) {
    return undefined;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const legacy = projectReadOnlyCommand(cleanTool, input);
  if (legacy) return legacy;
  try {
    const normalized: unknown = JSON.parse(JSON.stringify(input));
    if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) return undefined;
    if (Object.keys(normalized as Record<string, unknown>).length === 0) return undefined;
    return `sha256:${createHash("sha256").update(canonicalJson({ tool: cleanTool, input: normalized })).digest("hex")}`;
  } catch {
    return undefined;
  }
}
