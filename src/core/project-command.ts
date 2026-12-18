export function projectReadOnlyCommand(tool: string | undefined, input: unknown): string | undefined {
  if (!tool || !["Bash", "bash", "shell", "shell_command", "PowerShell", "powershell"].includes(tool)) return;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const args = input as Record<string, unknown>;
  if (Object.keys(args).some(key => key !== "command" && key !== "description" && key !== "timeout")) return;
  if (args.description !== undefined && typeof args.description !== "string") return;
  if (args.timeout !== undefined && typeof args.timeout !== "number") return;
  return typeof args.command === "string" && ["pwd", "Get-Location", "echo TaroBird"].includes(args.command) ? args.command : undefined;
}
