export const PROJECT_TEXT_APPROVAL_NOTICE = "该审批需要你在 App 的审批卡片或「需要你处理」中点击确认。";

type CoreApprovalChoice = "once" | "session" | "deny";

export function normalizeCoreSlashCommandMention(text: string): string {
  return text.replace(
    /^(\/[a-z][\w.-]*)(@[a-z0-9_][\w.-]*)?(?=\s|$)/i,
    "$1",
  );
}

export function parseCoreApprovalTextCommand(text: string, allowNaturalAliases = false):
  | { kind: "id"; requestId: string; choice: CoreApprovalChoice }
  | { kind: "chat"; choice: CoreApprovalChoice }
  | null {
  const trimmed = normalizeCoreSlashCommandMention(text.trim());
  const internal = trimmed.match(/^\/approval\s+([A-Za-z0-9_-]+)\s+(once|session|deny)$/i);
  if (internal) {
    return {
      kind: "id",
      requestId: internal[1]!,
      choice: internal[2]!.toLowerCase() as CoreApprovalChoice,
    };
  }

  if (/^\/approve-session$/i.test(trimmed)) return { kind: "chat", choice: "session" };
  const approveSessionById = trimmed.match(/^\/approve-session\s+([A-Za-z0-9_-]+)$/i);
  if (approveSessionById) {
    return {
      kind: "id",
      requestId: approveSessionById[1]!,
      choice: "session",
    };
  }

  const approveById = trimmed.match(/^\/approve\s+([A-Za-z0-9_-]+)$/i);
  if (approveById && !/^(?:session|turn|always)$/i.test(approveById[1]!)) {
    return {
      kind: "id",
      requestId: approveById[1]!,
      choice: "once",
    };
  }

  const approve = trimmed.match(/^\/approve(?:\s+(.+))?$/i);
  if (approve) {
    const args = approve[1]?.toLowerCase() ?? "";
    return {
      kind: "chat",
      choice: /\b(?:session|turn|always)\b/i.test(args) ? "session" : "once",
    };
  }

  const denyById = trimmed.match(/^\/deny\s+([A-Za-z0-9_-]+)$/i);
  if (denyById) {
    return {
      kind: "id",
      requestId: denyById[1]!,
      choice: "deny",
    };
  }

  if (allowNaturalAliases) {
    const normalizedAlias = trimmed.replace(/[。！!.]+$/u, "").trim();
    if (/^(?:批准本会话|本会话允许|本会话批准|始终允许|总是允许)$/u.test(normalizedAlias)) {
      return { kind: "chat", choice: "session" };
    }
    if (/^(?:批准|允许|允许本次|允许一次|同意)$/u.test(normalizedAlias)) {
      return { kind: "chat", choice: "once" };
    }
    if (/^(?:拒绝|不批准|不允许|不同意)$/u.test(normalizedAlias)) {
      return { kind: "chat", choice: "deny" };
    }
  }
  if (/^\/deny$/i.test(trimmed)) {
    return {
      kind: "chat",
      choice: "deny",
    };
  }

  return null;
}
