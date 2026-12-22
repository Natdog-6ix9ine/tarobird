import type { ElementContent, Nodes, Root } from "hast";
import { WORKFLOW_RUN_ID_REGEX, type ProjectFlow, type WorkflowRef } from "../../../src/client-protocol/projects.js";

export const WORKFLOW_RUN_ID_GLOBAL = /flow_[0-9a-f]{40}/g;

const BEFORE_BOUNDARY = /[A-Za-z0-9_./:@\\-]/;
const AFTER_BOUNDARY = /[A-Za-z0-9_/:@\\-]/;
const FILE_EXT_CHAR = /[A-Za-z0-9_]/;

export function isWorkflowRunId(value: string): boolean {
  return WORKFLOW_RUN_ID_REGEX.test(value);
}

export function shortWorkflowRunId(runId: string): string {
  if (!runId.startsWith("flow_") || runId.length <= 16) return runId;
  const hex = runId.slice(5);
  return `${hex.slice(0, 6)}…${hex.slice(-4)}`;
}

export type WorkflowReferencePart = { text: string; runId?: string };

/** Splits prose into literal segments and standalone `flow_<40 hex>` references,
 * leaving URLs, file paths, filenames and longer hex tokens untouched. */
export function workflowReferenceParts(text: string, options: { stripBackticks?: boolean } = {}): WorkflowReferencePart[] {
  const result: WorkflowReferencePart[] = [];
  let at = 0;
  for (const match of text.matchAll(WORKFLOW_RUN_ID_GLOBAL)) {
    const id = match[0];
    const start = match.index;
    const end = start + id.length;
    const before = text[start - 1] ?? "";
    const after = text[end] ?? "";
    if (
      BEFORE_BOUNDARY.test(before)
      || AFTER_BOUNDARY.test(after)
      || (after === "." && text[end + 1] !== "." && FILE_EXT_CHAR.test(text[end + 1] ?? ""))
    ) {
      continue;
    }
    const wrappedInSingleBackticks =
      Boolean(options.stripBackticks)
      && before === "`"
      && after === "`"
      && text[start - 2] !== "`"
      && text[end + 1] !== "`";
    const matchStart = wrappedInSingleBackticks ? start - 1 : start;
    const matchEnd = wrappedInSingleBackticks ? end + 1 : end;
    if (matchStart < at) continue;
    if (matchStart > at) result.push({ text: text.slice(at, matchStart) });
    result.push({ text: text.slice(matchStart, matchEnd), runId: id });
    at = matchEnd;
  }
  if (at < text.length || !result.length) result.push({ text: text.slice(at) });
  return result;
}

/** Splits Markdown source outside fenced code blocks into literal text and run-ID parts. */
export function markdownWorkflowReferenceParts(text: string): WorkflowReferencePart[] {
  const parts: WorkflowReferencePart[] = [];
  for (const segment of text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g)) {
    if (!segment) continue;
    if (/^(?:```|~~~)/.test(segment)) {
      parts.push({ text: segment });
      continue;
    }
    parts.push(...workflowReferenceParts(segment, { stripBackticks: true }));
  }
  return parts.length ? parts : [{ text: "" }];
}

export function extractWorkflowRunIds(text: string): string[] {
  const seen = new Set<string>();
  for (const part of markdownWorkflowReferenceParts(text)) {
    if (part.runId) seen.add(part.runId);
  }
  return [...seen];
}

/** Presentation-only HAST transform: turns standalone `flow_<40 hex>` tokens
 * (and single-ID inline code spans) into workflow-ref span markers, skipping
 * links, fenced `<pre>` blocks, math and raw code blocks. Never mutates `tree`. */
export function annotateWorkflowReferences(tree: Root): Root {
  function visit(node: Nodes): Nodes {
    if (node.type === "element") {
      if (["a", "pre", "math", "svg", "script", "style"].includes(node.tagName) || String(node.properties.className ?? "").includes("katex")) {
        return node;
      }
      if (node.tagName === "code") {
        if (node.children.length === 1 && node.children[0]?.type === "text") {
          const candidate = node.children[0].value.trim();
          if (isWorkflowRunId(candidate)) {
            return {
              type: "element",
              tagName: "span",
              properties: { dataWorkflowRunId: candidate },
              children: [],
            };
          }
        }
        return node;
      }
    }
    if (!("children" in node)) return node;
    let changed = false;
    const next = node.children.flatMap((child): ElementContent[] => {
      if (child.type === "text") {
        const parts = workflowReferenceParts(child.value);
        if (!parts.some(part => part.runId)) return [child];
        changed = true;
        return parts.map((part): ElementContent =>
          part.runId
            ? { type: "element", tagName: "span", properties: { dataWorkflowRunId: part.runId }, children: [] }
            : { type: "text", value: part.text },
        );
      }
      const transformed = visit(child) as ElementContent;
      if (transformed !== child) changed = true;
      return [transformed];
    });
    return changed ? ({ ...node, children: next } as Nodes) : node;
  }
  return visit(tree) as Root;
}

export type WorkflowCardTone = "running" | "completed" | "failed" | "approval" | "paused" | "stopped" | "unknown";

export type WorkflowCardDisplay = {
  runId: string;
  projectId?: string;
  name?: string;
  tone: WorkflowCardTone;
  rawState?: string;
  completed?: number;
  total?: number;
};

export function resolveWorkflowCardDisplay(runId: string, flow?: ProjectFlow, workflowRef?: WorkflowRef, fallbackProjectId?: string): WorkflowCardDisplay {
  const projectId = workflowRef?.projectId ?? fallbackProjectId;
  if (flow) {
    const tone: WorkflowCardTone =
      flow.issue === "approval_required" || flow.progress?.some(item => item.state === "approval" || Boolean(item.attention))
        ? "approval"
        : flow.state === "completed"
          ? "completed"
          : flow.issue === "stopped"
            ? "stopped"
            : flow.state === "paused"
              ? "paused"
              : flow.state === "failed"
                ? "failed"
                : "running";
    const completed = flow.progress
      ? flow.progress.filter(item => item.state === "completed" || item.state === "skipped").length
      : flow.step;
    const total = flow.graph?.nodes.length ?? flow.total;
    return {
      runId,
      projectId,
      name: flow.name.trim() || workflowRef?.name?.trim(),
      tone,
      completed,
      total,
    };
  }
  const rawState = workflowRef?.state?.trim();
  const tone: WorkflowCardTone =
    rawState === "approval" || rawState === "waiting_approval"
      ? "approval"
      : rawState === "completed"
        ? "completed"
        : rawState === "stopped"
          ? "stopped"
          : rawState === "paused"
            ? "paused"
            : rawState === "failed"
              ? "failed"
              : rawState === "running" || rawState === "queued" || rawState === "ready"
                ? "running"
                : "unknown";
  return {
    runId,
    projectId,
    name: workflowRef?.name?.trim(),
    tone,
    rawState,
    completed: workflowRef?.completed,
    total: workflowRef?.total,
  };
}

export type ProjectWorkflowNavigator = {
  getProjectId: () => string | undefined;
  getConversationId: () => string;
  hasProject: (projectId: string) => boolean;
  openRun: (runId: string, projectId?: string) => void;
  ensureFlow?: (runId: string, projectId?: string) => void;
};

const navigators = new Set<ProjectWorkflowNavigator>();

export function registerProjectWorkflowNavigator(navigator: ProjectWorkflowNavigator): () => void {
  navigators.add(navigator);
  return () => {
    navigators.delete(navigator);
  };
}

function findNavigator(target: { projectId?: string; conversationId?: string }): ProjectWorkflowNavigator | undefined {
  const active = [...navigators];
  if (!active.length) return undefined;
  if (target.projectId) {
    const exact = active.find(item => item.getProjectId() === target.projectId);
    if (exact) return exact;
  }
  if (target.conversationId) {
    const byChat = active.find(item => item.getConversationId() === target.conversationId);
    if (byChat) return byChat;
  }
  if (target.projectId) {
    const known = active.find(item => item.hasProject(target.projectId!));
    if (known) return known;
  }
  return active.at(-1);
}

export function openProjectWorkflowRun(target: { runId: string; projectId?: string; conversationId?: string }): boolean {
  const navigator = findNavigator(target);
  if (!navigator) return false;
  navigator.openRun(target.runId, target.projectId);
  return true;
}

export function ensureProjectWorkflowLoaded(target: { runId: string; projectId?: string; conversationId?: string }): void {
  findNavigator(target)?.ensureFlow?.(target.runId, target.projectId);
}
