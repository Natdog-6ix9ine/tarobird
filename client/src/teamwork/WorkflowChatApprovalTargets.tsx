import type { ProjectExecutionEnvelope } from "../../../src/client-protocol/projects.js";
import { getLocale } from "../i18n.js";
import { approvalText } from "./WorkflowToolRequest.js";

const inventoryInput = (input: ProjectExecutionEnvelope["inputs"][number]) =>
  /inventory|盘点|清单|核对|过时/i.test(`${input.fromNodeId ?? ""} ${input.title}`);

/** Display evidence only. This summary never changes the dispatch envelope or a decision. */
export function workflowDeletionTargets(envelope: ProjectExecutionEnvelope): string[] {
  const paths = new Set<string>();
  const add = (value: string) => {
    const path = value.trim().replace(/^`([^`]+)`$/, "$1");
    if (!path || /[\x00-\x1f\x7f:*?<>|`\u202a-\u202e\u2066-\u2069]/.test(path)
      || /^[\\/]/.test(path) || /(^|[\\/])\.{1,2}([\\/]|$)/.test(path)
      || /[\\/]$/.test(path) || approvalText(path) !== path) return false;
    paths.add(path);
    return true;
  };
  for (const input of envelope.inputs.filter(inventoryInput)) {
    if (input.omittedResult || input.payloadMode === "summary" || input.payloadMode === "none") continue;
    let candidates = false;
    let excluded = false;
    let table = false;
    for (const raw of input.text.split(/\r?\n/)) {
      const line = raw.trim();
      const heading = line.replace(/^[#*\s\d.、]+/, "");
      if (/^(?:已排除|未纳入|保留清单|保留文件|excluded|kept)/i.test(heading)) {
        excluded = true;
        candidates = table = false;
      } else if (/^(?:候选删除|待删除清单|符合条件|过时文档|deletion candidates|obsolete files)/i.test(heading)) {
        candidates = true;
        excluded = false;
      } else if (/^#{1,6}\s/.test(line)) {
        candidates = excluded = table = false;
      }
      const explicit = line.match(/^(?:[-*]\s+)?待删除[：:]\s*(.+)$/);
      if (!excluded && explicit) {
        if (!add(explicit[1]!)) return [];
        continue;
      }
      if (line.startsWith("|")) {
        const first = line.split("|")[1]?.trim() ?? "";
        if (!excluded && /^(?:相对路径|文件路径|路径|relative path|path)$/i.test(first)) table = true;
        else if (candidates && /^(?:名称|文件|name|file)$/i.test(first)) table = true;
        else if (table && !/^:?-+:?$/.test(first) && !add(first)) return [];
      } else {
        table = false;
        const item = !excluded && candidates && line.match(/^(?:\d+[.)]|[-*])\s+(`[^`]+`)(?:\s|$)/);
        if (item && !add(item[1]!)) return [];
      }
    }
  }
  return [...paths];
}

export function WorkflowChatApprovalTargets({ envelope, title }: { envelope?: ProjectExecutionEnvelope; title: string }) {
  if (!envelope || !/删除|\b(?:delete|remove)\b/i.test(title)) return null;
  const inputs = envelope.inputs.filter(inventoryInput);
  const paths = workflowDeletionTargets(envelope);
  return <>
    {paths.length > 0 && <div className="wf-chat-delete-targets">{getLocale() === "zh" ? "将删除：" : "Will delete: "}{paths.join("、")}</div>}
    {inputs.map((input, index) => <details key={index}>
      <summary>{approvalText(input.title)}</summary>
      <div className="wf-approval-text">{approvalText(input.text)}</div>
    </details>)}
  </>;
}
