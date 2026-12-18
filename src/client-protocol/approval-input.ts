export function parseApprovalInput(text: string): { tool: string; input: Record<string, unknown> } | undefined {
  const match = /^(?:\*\*[^\n]*?\*\*[^\n]*\n)?([^\n]+)\n+(`{3,})json\n([\s\S]*)\n\2$/i.exec(text.trim().replace(/\r\n/g, "\n"));
  if (!match || !match[1]?.trim() || !match[3]) return;
  try {
    const input: unknown = JSON.parse(match[3]);
    if (input && typeof input === "object" && !Array.isArray(input)) {
      return { tool: match[1].trim(), input: input as Record<string, unknown> };
    }
  } catch { return; }
}
