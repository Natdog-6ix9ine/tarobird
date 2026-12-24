import type { Block, CardElement } from "../client-protocol/index.js";
import { ProjectGitError } from "./project-git.js";

export type LedgerCardInput = { requestId: string; title: string; text: string; allow?: string; deny: string; createdAt: number };

/** Uses the native approval buttons, so the chat and the inbox can already show it. */
export function ledgerCard(input: LedgerCardInput): Block[] {
  const button = (decision: "allow_once" | "deny", text: string): CardElement => ({
    type: "button", text, actionId: `act_${decision}`, style: decision === "deny" ? "default" : "primary",
    value: { cctb_lark: "approval", requestId: input.requestId, decision },
  });
  return [{
    type: "card", title: input.title,
    elements: [{ type: "markdown", text: input.text },
      { type: "buttonGroup", children: [...(input.allow ? [button("allow_once", input.allow)] : []), button("deny", input.deny)] }],
    extra: { appApproval: { version: 1, requestId: input.requestId, kind: "approval", state: "pending",
      title: input.title.slice(0, 400), detail: input.text.slice(0, 4000), createdAt: input.createdAt } },
  }];
}

export function closedLedgerCard(blocks: Block[], outcome: string, state: "answered" | "cancelled", answeredAt: number, answeredBy?: string): Block[] {
  return blocks.map(block => block.type !== "card" ? block : {
    ...block,
    elements: [...block.elements.filter(element => element.type === "markdown"), { type: "markdown", text: `**${outcome}**` }],
    extra: { ...block.extra, appApproval: { ...(block.extra?.appApproval as object), state, answeredAt, ...(answeredBy ? { answeredBy } : {}) } },
  });
}

export type ApprovalButton = { element: CardElement; requestId: string; decision: string };

/** Enabled approval buttons of a card shown in a task conversation. */
export function approvalButtons(blocks: Block[]): ApprovalButton[] {
  const visit = (elements: CardElement[]): ApprovalButton[] => elements.flatMap(element => {
    if (element.disabled) return [];
    const value = element.value as { cctb_lark?: unknown; requestId?: unknown; decision?: unknown } | undefined;
    const own = element.type === "button" && element.actionId && value && typeof value === "object" && value.cctb_lark === "approval"
      && typeof value.requestId === "string" && value.requestId && typeof value.decision === "string"
      ? [{ element, requestId: value.requestId, decision: value.decision }] : [];
    return [...own, ...visit(element.children ?? [])];
  });
  return blocks.flatMap(block => block.type === "card" ? visit(block.elements) : []);
}

const reviewReasons: Record<string, string> = {
  "The task, approval card or policy changed, or the owner already acted. Check the original card.": "任务或审批内容已经变化，需要你确认。",
  "The approval Bot or delivery is unavailable. Check the original card.": "审批 Bot 暂时不可用。",
  "No independent approval Bot is configured for automatic review.": "本工程没有可用的审批 Bot。",
  "This card is not an active one-time tool approval.": "这不是一次性的命令审批，审批 Bot 不能代为决定。",
  "The tool approval evidence is incomplete.": "审批信息不完整。",
  "The tool approval may contain sensitive information.": "内容可能含有密钥等敏感信息。",
  "The tool approval mentions sensitive terms.": "内容提到了密码、令牌一类的词，请你看一下再决定。",
  "The review evidence was truncated.": "内容太长，审批 Bot 看不到完整信息。",
  "The card does not match the requested operation.": "审批卡片和实际操作对不上。",
  "This is not a supported shell sandbox escalation.": "这类操作不在审批 Bot 的处理范围内。",
  "This is not a supported one-time shell approval.": "这类操作不在审批 Bot 的处理范围内。",
  "This command requires an owner decision.": "这条命令按规则必须由你决定。",
  "The command or task context cannot be bound to this task's own worktree.": "这条命令可能影响任务目录以外的内容。",
  "The one-time approval did not reach the execution Bot. Check the original card.": "审批 Bot 已同意，但没有送达执行 Bot。",
  "The approval Bot timed out.": "审批 Bot 超时没有回复。",
  "The approval Bot itself needs an owner decision.": "审批 Bot 自己也需要你处理。",
  "The approval Bot's activity could not be verified.": "审批 Bot 的操作记录无法核实。",
  "The approval Bot's explanation is hidden because it mentions sensitive terms.": "审批 Bot 的理由涉及敏感词，已隐藏。",
  "No usable approval verdict was received.": "审批 Bot 没有给出有效结论。",
  "The task context may contain sensitive information.": "任务内容可能含有敏感信息。",
};
export const SENSITIVE_REVIEW = /may contain sensitive information/;
export const reviewReason = (reason: string) => reviewReasons[reason] ?? reason;

const gitReasons: Record<string, string> = {
  folder_not_found: "工程文件夹不存在。",
  git_unavailable: "这台电脑上找不到 Git。",
  git_timeout: "Git 操作超时。",
  base_branch_unavailable: "工程文件夹当前不在任何分支上。",
  base_branch_changed: "合并期间工程文件夹切换了分支。",
  branch_not_found: "任务分支已经不存在。",
  branch_missing: "任务分支已经不存在。",
  unsafe_git_config: "仓库里有会自动执行命令的 Git 配置，已停止操作。",
  worktree_unsafe_content: "任务目录里有指向目录外的链接或子仓库，不能安全提交。",
  worktree_invalid: "任务目录已损坏或被改动。",
  worktree_path_exists: "任务目录的位置已被其他文件占用。",
  base_moved: "主分支在测试期间有了新提交，需要重新集成和测试。",
  integration_dirty: "集成目录里还有没提交的改动。",
  merge_commit_changed: "测试之后集成结果又变了，需要重新测试。",
  uncommitted_changes_would_be_overwritten: "工程文件夹里有未提交的改动会被覆盖，请先提交或移走这些改动。",
  fast_forward_failed: "主分支没能更新到集成结果。",
};
export const gitReason = (code: string) => gitReasons[code] ?? `Git 操作没有完成（${code}）。`;
export const failureText = (error: unknown) => error instanceof ProjectGitError ? gitReason(error.code) : "Host 没能准备或启动这个任务。";
