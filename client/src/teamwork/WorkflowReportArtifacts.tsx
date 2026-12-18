import { createContext, useContext, type ReactNode } from "react";
import type { Project, ProjectFlow, WorkflowAttention } from "../../../src/client-protocol/projects.js";
import type { Message } from "../../../src/client-protocol/index.js";
import type { HubConnection } from "../connection.js";
import { t } from "../i18n.js";
import { WorkflowArtifactActions } from "./WorkflowArtifactActions.js";
import { WorkflowChatApproval } from "./WorkflowAttention.js";

export const WorkflowReportsContext = createContext<{ project?: Project; flows: ProjectFlow[]; attention?: WorkflowAttention[] }>({ flows: [] });

function reportPath(path: string) {
  const value = path.replace(/[\r\n\u2028\u2029]/g, " ");
  const fence = "`".repeat(1 + Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length)));
  return `${fence}${value}${fence}`;
}

function withoutLegacyArtifactList(text: string, flow: ProjectFlow) {
  if (!flow.artifacts?.dir) return text;
  const { dir, files, scanIncomplete } = flow.artifacts;
  const list = files.slice(0, 10).map(file => `- ${reportPath(file.length > 256 ? `…${file.slice(-255)}` : file)}`);
  if (files.length > 10) list.push(`等 ${files.length} 个`);
  if (scanIncomplete) list.push("仅列出部分扫描结果。");
  const manifest = `\n\n产物目录：${reportPath(dir)}\n\n运行期间变更的文件：${list.length ? `\n${list.join("\n")}` : "无"}`;
  const start = text.lastIndexOf(manifest);
  if (start < 0) return text;
  const rest = text.slice(start + manifest.length);
  if (rest && !rest.startsWith("\n\n")) return text;
  return text.slice(0, start) + (rest === "\n\n工作流更新 · 1｜在工程对话上方打开「工作流」，查看「产物」或处理待办。" ? "" : rest);
}

export function WorkflowReportArtifacts({ message, connection, children }: {
  message: Message; connection: HubConnection; children?: (display: Message) => ReactNode;
}) {
  const { project, flows, attention = [] } = useContext(WorkflowReportsContext);
  if (!project || project.botId !== message.authorId || project.conversationId !== message.conversationId || message.forwardedFrom || message.historyContext) return children?.(message) ?? null;
  const block = message.blocks[0];
  const ref = block?.type === "text" && block.workflowRuns?.length === 1 ? block.workflowRuns[0] : undefined;
  if (ref?.gate && message.blocks.length === 1 && message.status === "complete" && message.authorType === "bot" && !message.replyTo) {
    const flow = flows.find(candidate => candidate.id === ref.id && (candidate.revision ?? 0) >= ref.revision);
    if (flow) return <WorkflowChatApproval key={message.id} connection={connection} project={project} flow={flow} gate={ref.gate} attention={attention}/>;
  }
  const reports = new Set<ProjectFlow>();
  const blocks = message.blocks.map(block => {
    if (block.type !== "text" || !block.workflowRuns?.length) return block;
    let text = block.text;
    for (const ref of block.workflowRuns) {
      const flow = flows.find(item => item.id === ref.id && item.revision === ref.revision && item.artifacts);
      if (!flow) continue;
      reports.add(flow);
      if (!flow.artifacts?.fileStatuses) text = withoutLegacyArtifactList(text, flow);
    }
    return text === block.text ? block : { ...block, text };
  });
  return <>{children?.({ ...message, blocks })}{[...reports].map(flow => {
    return <details className="pw-artifacts" key={flow.id} open={reports.size === 1}>
      <summary>{t("产物")} · {flow.name}</summary>
      <WorkflowArtifactActions connection={connection} projectId={project.id} flow={flow}/>
    </details>;
  })}</>;
}
