import { createContext, Fragment, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Workflow } from "lucide-react";
import type { Message } from "../../../src/client-protocol/index.js";
import type { WorkflowRef } from "../../../src/client-protocol/projects.js";
import { writeClipboardText } from "../clipboard-write.js";
import { t } from "../i18n.js";
import { useNeedsYouInboxContext } from "../needs-you-inbox.js";
import { WorkflowReportsContext } from "./WorkflowReportArtifacts.js";
import {
  annotateWorkflowReferences,
  ensureProjectWorkflowLoaded,
  extractWorkflowRunIds,
  markdownWorkflowReferenceParts,
  openProjectWorkflowRun,
  resolveWorkflowCardDisplay,
  shortWorkflowRunId,
  type WorkflowCardTone,
} from "./workflow-navigation.js";
import "./workflow-ref-card.css";

export { annotateWorkflowReferences, extractWorkflowRunIds };

const ProjectBotMessageContext = createContext(false);
const BotMessageActiveContext = createContext(false);

export function ProjectBotMessageProvider({ message, children }: { message: Message; children: ReactNode }) {
  const { project } = useContext(WorkflowReportsContext);
  const isBot = message.authorType === "bot" && !message.forwardedFrom;
  const active = Boolean(
    project
    && isBot
    && message.conversationId === project.conversationId
    && (!project.botId || message.authorId === project.botId),
  );
  return (
    <BotMessageActiveContext.Provider value={isBot}>
      <ProjectBotMessageContext.Provider value={active}>{children}</ProjectBotMessageContext.Provider>
    </BotMessageActiveContext.Provider>
  );
}

export function useBotInteractiveMarkdown(allowInteractive = true): boolean {
  const isBot = useContext(BotMessageActiveContext);
  return allowInteractive && isBot;
}

export function useProjectWorkflowMarkdown(allowInteractive = true): boolean {
  const active = useContext(ProjectBotMessageContext);
  return allowInteractive && active;
}

export function renderPendingWorkflowReferences(text: string): ReactNode {
  const parts = markdownWorkflowReferenceParts(text);
  if (!parts.some(part => part.runId)) return text;
  return parts.map((part, index) =>
    part.runId ? <WorkflowRefCard key={`${part.runId}:${index}`} runId={part.runId} /> : <Fragment key={index}>{part.text}</Fragment>,
  );
}

function workflowToneLabel(tone: WorkflowCardTone, rawState?: string, runId = ""): string {
  switch (tone) {
    case "running":
      return t("运行中");
    case "completed":
      return t("已完成");
    case "failed":
      return t("失败");
    case "approval":
      return t("等待审批");
    case "paused":
      return t("已暂停");
    case "stopped":
      return t("已停止");
    case "unknown":
      return rawState || shortWorkflowRunId(runId);
  }
}

export function WorkflowRefCard({ runId, workflowRef }: { runId?: string; workflowRef?: WorkflowRef }) {
  const { project, flows, attention, openRun } = useContext(WorkflowReportsContext);
  const { pendingRunIds } = useNeedsYouInboxContext();
  const resolvedRunId = workflowRef?.runId ?? runId ?? "";
  const flow = flows.find(item => item.id === resolvedRunId);
  const display = resolveWorkflowCardDisplay(resolvedRunId, flow, workflowRef, project?.id);
  const hasPendingAttention = Boolean(
    attention?.some(item => item.flowId === resolvedRunId && item.review?.state !== "pending"),
  );
  const needsYou = Boolean(
    resolvedRunId
    && (pendingRunIds.has(resolvedRunId) || display.tone === "approval" || hasPendingAttention),
  );
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  useEffect(() => {
    if (!resolvedRunId || flow) return;
    ensureProjectWorkflowLoaded({
      runId: resolvedRunId,
      projectId: display.projectId,
      conversationId: project?.conversationId,
    });
  }, [resolvedRunId, flow, display.projectId, project?.conversationId]);

  if (!resolvedRunId) return null;

  const displayName = display.name || t("工作流");
  const stateLabel = workflowToneLabel(display.tone, display.rawState, resolvedRunId);
  const progressText =
    display.completed !== undefined && display.total !== undefined && display.total > 0
      ? `${display.completed}/${display.total}`
      : undefined;
  const summary = [displayName, stateLabel, progressText].filter(Boolean).join(" · ");
  const tooltip = `${summary} (${resolvedRunId})`;

  return (
    <span className="wf-ref-card" data-state={display.tone} data-needs-you={needsYou || undefined} data-workflow-run-id={resolvedRunId}>
      <button
        type="button"
        className="wf-ref-open"
        title={tooltip}
        onClick={event => {
          event.stopPropagation();
          if (openRun) openRun(resolvedRunId, display.projectId);
          else {
            openProjectWorkflowRun({
              runId: resolvedRunId,
              projectId: display.projectId,
              conversationId: project?.conversationId,
            });
          }
        }}
      >
        <span className="wf-ref-dot" aria-hidden="true" />
        <Workflow size={13} className="wf-ref-icon" aria-hidden="true" />
        <span className="wf-ref-name">{displayName}</span>
        {stateLabel && (
          <>
            <span className="wf-ref-sep" aria-hidden="true">·</span>
            <span className="wf-ref-state">{stateLabel}</span>
          </>
        )}
        {progressText && (
          <>
            <span className="wf-ref-sep" aria-hidden="true">·</span>
            <span className="wf-ref-progress">{progressText}</span>
          </>
        )}
        {needsYou && <span className="wf-ref-needs-you">{t("待你处理")}</span>}
      </button>
      <button
        type="button"
        className="wf-ref-copy"
        title={copied ? t("已复制") : `${t("复制")} · ${resolvedRunId}`}
        aria-label={copied ? t("已复制") : `${t("复制")} ${resolvedRunId}`}
        onClick={event => {
          event.stopPropagation();
          void writeClipboardText(resolvedRunId)
            .then(() => {
              setCopied(true);
              clearTimeout(copyTimer.current);
              copyTimer.current = setTimeout(() => setCopied(false), 1600);
            })
            .catch(() => undefined);
        }}
      >
        {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      </button>
    </span>
  );
}
