import { Fragment } from "react";
import type { CardElement, Message } from "../../../src/client-protocol/index.js";
import { parseApprovalInput } from "../../../src/client-protocol/approval-input.js";
import { redactSecrets } from "../../../src/runtime/secret-redaction.js";

function bodyText(elements: CardElement[]): string[] {
  return elements.flatMap(element => {
    if (element.disabled) return [];
    if (element.type === "markdown" && element.text?.trim()) return [element.text];
    return bodyText(element.children ?? []);
  });
}

const metadata = new Set(["method", "raw", "itemId", "turnId", "threadId", "approvalId", "sessionId", "requestId"]);
const credential = /password|passwd|passphrase|secret|token|authorization|credential|private[\s_-]?key|bearer|api[\s_-]?key|access[\s_-]?key|cookie|密码|密钥|令牌|凭据|\b(?:auth|signature|headers?|env)\b["'\s:=]|\s(?:-u|--user|--password|--key)\b/i;
const encodedKey = /(?::\/\/[^\s/]+@|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza|eyJ)[\w.+/-]{6,}|-----BEGIN [\w ]*KEY-----)/i;
const sensitive = (text: string) => credential.test(text) || encodedKey.test(text) || redactSecrets(text) !== text;
const incomplete = /已(?:被)?隐藏|已脱敏|已截断|不可见|redacted|truncated|\[hidden\]|\*{3,}|…|\.\.\.\s*(?:$|")|[\u202a-\u202e\u2066-\u2069]/i;
const legacyCommand = /^(?:pwd|Get-Location|(?:read|cat|git|ls|echo|Get-Content|Get-ChildItem)\s+\S[^\n]*)$/i;
export const approvalText = (text: string) => sensitive(text) ? "[敏感内容已隐藏]" : text;
const literal = (value: unknown): string | undefined => value == null ? undefined :
  typeof value === "string" ? value : JSON.stringify(value, null, 2);

const scopeLabels: Record<string, string> = {
  sandboxpermissions: "沙箱权限", permissions: "权限", additionalpermissions: "附加权限", scope: "范围",
  grantroot: "授权目录", filepath: "文件路径", path: "路径", paths: "路径", files: "文件", changes: "变更",
  affectedpaths: "涉及路径", writableroots: "可写目录", filesystem: "文件系统", network: "网络",
  networkapprovalcontext: "网络访问", proposedexecpolicyamendment: "命令规则", proposednetworkpolicyamendments: "网络规则",
};
const normalize = (key: string) => key.replaceAll("_", "").toLowerCase();
const scopeField = (key: string) => Object.hasOwn(scopeLabels, normalize(key));

function checkedFields(input: Record<string, unknown>) {
  const fields = Object.entries(input).filter(([key]) => !metadata.has(key));
  let conflict = false;
  const raw = input.raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (value == null || !(scopeField(key) || key === "command" || key === "cwd")) continue;
      const direct = fields.find(([name]) => normalize(name) === normalize(key));
      if (direct) {
        if (JSON.stringify(direct[1]) !== JSON.stringify(value)) conflict = true;
      } else if (scopeField(key)) fields.push([key, value]);
    }
  }
  const visible = fields.filter(([key, value]) => {
    const text = JSON.stringify({ [key]: value });
    return !sensitive(text) && !incomplete.test(text);
  });
  return { visible, conflict, redacted: visible.length !== fields.length };
}

export function readToolRequest(message?: Message) {
  const cards = message?.blocks.filter(block => block.type === "card");
  if (cards?.length !== 1) return;
  const [body, ...notes] = bodyText(cards[0].elements);
  if (!body) return;
  const parsed = parseApprovalInput(body);
  if (!parsed) {
    if (!notes.length && legacyCommand.test(body.trim()) && !sensitive(body) && !incomplete.test(body)) return { content: body, scopes: [], warning: "" };
    return;
  }
  const { tool } = parsed;
  if (sensitive(tool) || incomplete.test(tool)) return;
  const { visible, conflict, redacted } = checkedFields(parsed.input);
  const input = Object.fromEntries(visible);
  const safeNotes = notes.filter(note => !sensitive(note) && !incomplete.test(note));
  const content = [JSON.stringify(input, null, 2), ...safeNotes].join("\n");
  const command = literal(input.command);
  const shell = "command" in parsed.input || /^(?:bash|powershell|shell|shell_command|exec_command)$/i.test(tool);
  const actionable = shell ? typeof input.command === "string" && !!input.command.trim()
    : visible.some(([key, value]) => !/^(reason|description|justification|cwd|timeoutMs|timeout)$/i.test(key)
      && !["", "{}", "[]"].includes(literal(value)?.trim() ?? ""));
  const warning = conflict ? "原卡中的请求信息不一致，暂不能允许。请核对原对话。"
    : redacted || safeNotes.length < notes.length ? "敏感或不完整的参数已隐藏，无法核对完整请求，暂不能允许。"
    : !actionable ? "无法核对完整请求，暂不能允许。请刷新或查看原对话。" : "";
  const reason = literal(input.reason ?? input.justification);
  const description = literal(input.description);
  const cwd = literal(input.cwd);
  const scopes = visible.flatMap(([key, value]) => scopeField(key) && value != null
    ? [{ key, label: scopeLabels[normalize(key)], text: value === "require_escalated" ? "请求提升权限（require_escalated）" : literal(value) }] : []);
  return { tool, command, reason, description, cwd, scopes, content, warning };
}

export function WorkflowToolRequest({ request }: { request: NonNullable<ReturnType<typeof readToolRequest>> }) {
  const { tool, command, reason, description, cwd, scopes, content, warning } = request;
  return <div className="wf-tool-request">
    <h3>{warning ? "需要核对工具请求" : command ? "是否允许执行此命令？" : "是否允许此工具请求？"}</h3>
    {tool && <div className="wf-tool-name">工具 <strong>{tool}</strong></div>}
    {command && <pre aria-label="命令">{command}</pre>}
    {(reason || description || cwd || scopes.length > 0) && <dl>
      {reason && <><dt>原因</dt><dd>{reason}</dd></>}
      {description && description !== reason && <><dt>说明</dt><dd>{description}</dd></>}
      {cwd && <><dt>工作目录</dt><dd>{cwd}</dd></>}
      {scopes.map(scope => <Fragment key={scope.key}><dt>{scope.label}</dt><dd>{scope.text}</dd></Fragment>)}
    </dl>}
    {command || scopes.length ? <details><summary>{warning ? "查看可核对的参数" : "查看完整请求"}</summary><pre>{content}</pre></details>
      : content !== "{}" && <pre>{content}</pre>}
  </div>;
}
