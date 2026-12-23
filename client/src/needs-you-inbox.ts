import type { ElementContent, Nodes, Root } from "hast";
import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  INBOX_PATH,
  inboxResponseSchema,
  type InboxAction,
  type InboxActionKind,
  type InboxItem,
  type InboxItemKind,
  type InboxItemState,
} from "../../src/client-protocol/inbox.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { Project, ProjectFlow } from "../../src/client-protocol/projects.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";
import { t } from "./i18n.js";

export type InboxSectionKey = "decisions" | "failed" | "results";
export type SnoozePreset = "1h" | "tomorrow";

const DECISION_KIND_SET: ReadonlySet<InboxItemKind> = new Set<InboxItemKind>([
  "approval",
  "question",
  "gate",
  "review_escalation",
]);

export function isDecisionKind(kind: InboxItemKind): boolean {
  return DECISION_KIND_SET.has(kind);
}

export function isActionableInboxState(state: InboxItemState): boolean {
  return state === "pending" || state === "engine_abandoned";
}

export function sectionForInboxKind(kind: InboxItemKind): InboxSectionKey {
  if (isDecisionKind(kind)) return "decisions";
  if (kind === "failed_run") return "failed";
  return "results";
}

export function computeSnoozeUntil(preset: SnoozePreset, now: number): number {
  if (preset === "1h") return now + 60 * 60 * 1000;
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 9, 0, 0, 0).getTime();
}

export function pruneSnoozeMap(
  snoozedUntil: Readonly<Record<string, number>>,
  now: number,
  liveIds?: ReadonlySet<string>,
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [id, until] of Object.entries(snoozedUntil)) {
    if (!Number.isFinite(until) || until <= now) continue;
    if (liveIds && !liveIds.has(id)) continue;
    next[id] = until;
  }
  return next;
}

export type InboxReducerState = {
  items: InboxItem[];
  snoozedUntil: Record<string, number>;
  fadingIds: string[];
  settledIds: string[];
  focusedId?: string;
};

export type InboxReducerEvent =
  | { type: "receive_items"; items: InboxItem[]; now: number; panelOpen?: boolean }
  | { type: "hydrate_snoozes"; snoozedUntil: Record<string, number>; now: number }
  | { type: "snooze"; id: string; until: number; now: number }
  | { type: "unsnooze"; id: string; now: number }
  | { type: "begin_fade"; id: string; now: number }
  | { type: "complete_fade"; id: string; now: number }
  | { type: "restore_item"; id: string; now: number }
  | { type: "focus"; id: string | undefined }
  | { type: "move_focus"; delta: 1 | -1; now: number };

export const initialInboxReducerState: InboxReducerState = {
  items: [],
  snoozedUntil: {},
  fadingIds: [],
  settledIds: [],
  focusedId: undefined,
};

export type InboxView = {
  decisions: InboxItem[];
  failed: InboxItem[];
  results: InboxItem[];
  snoozed: Array<{ item: InboxItem; until: number }>;
  flatActive: InboxItem[];
  navigableIds: string[];
  fadingIdSet: ReadonlySet<string>;
  focusedId: string | undefined;
  counts: {
    activeDecisions: number;
    snoozedDecisions: number;
    totalPendingDecisions: number;
    snoozedTotal: number;
  };
  pendingRunIds: ReadonlySet<string>;
};

const compareOldestFirst = (a: InboxItem, b: InboxItem): number =>
  a.createdAt - b.createdAt || a.id.localeCompare(b.id);

const compareNewestFirst = (a: InboxItem, b: InboxItem): number =>
  b.createdAt - a.createdAt || a.id.localeCompare(b.id);

export function selectInboxView(state: InboxReducerState, now: number): InboxView {
  const fadingIdSet = new Set(state.fadingIds);
  const settledIdSet = new Set(state.settledIds);
  const decisions: InboxItem[] = [];
  const failed: InboxItem[] = [];
  const results: InboxItem[] = [];
  const snoozed: Array<{ item: InboxItem; until: number }> = [];
  const pendingRunIds = new Set<string>();
  let activeDecisions = 0;
  let snoozedDecisions = 0;

  for (const item of state.items) {
    if (settledIdSet.has(item.id)) continue;
    const isFading = fadingIdSet.has(item.id);
    if (!isFading && !isActionableInboxState(item.state)) continue;

    const until = state.snoozedUntil[item.id];
    const isSnoozed = !isFading && typeof until === "number" && until > now;

    if (!isFading && isDecisionKind(item.kind) && isActionableInboxState(item.state)) {
      if (item.source.runId) pendingRunIds.add(item.source.runId);
      if (isSnoozed) snoozedDecisions++;
      else activeDecisions++;
    }

    if (isSnoozed) {
      snoozed.push({ item, until });
      continue;
    }

    const section = sectionForInboxKind(item.kind);
    if (section === "decisions") decisions.push(item);
    else if (section === "failed") failed.push(item);
    else results.push(item);
  }

  decisions.sort(compareOldestFirst);
  failed.sort(compareNewestFirst);
  results.sort(compareNewestFirst);
  snoozed.sort((a, b) => a.until - b.until || compareOldestFirst(a.item, b.item));

  const flatActive = [...decisions, ...failed, ...results];
  const navigableIds = flatActive.filter(item => !fadingIdSet.has(item.id)).map(item => item.id);
  const focusedId = state.focusedId && navigableIds.includes(state.focusedId)
    ? state.focusedId
    : navigableIds[0];

  return {
    decisions,
    failed,
    results,
    snoozed,
    flatActive,
    navigableIds,
    fadingIdSet,
    focusedId,
    counts: {
      activeDecisions,
      snoozedDecisions,
      totalPendingDecisions: activeDecisions + snoozedDecisions,
      snoozedTotal: snoozed.length,
    },
    pendingRunIds,
  };
}

function nextFocusAfterLeaving(state: InboxReducerState, leavingId: string, now: number): string | undefined {
  const before = selectInboxView(state, now).navigableIds;
  if (state.focusedId && state.focusedId !== leavingId && before.includes(state.focusedId)) {
    return state.focusedId;
  }
  const idx = before.indexOf(leavingId);
  const remaining = before.filter(id => id !== leavingId);
  if (!remaining.length) return undefined;
  if (idx < 0) return remaining[0];
  return remaining[Math.min(idx, remaining.length - 1)];
}

export function inboxReducer(state: InboxReducerState, event: InboxReducerEvent): InboxReducerState {
  switch (event.type) {
    case "hydrate_snoozes": {
      const snoozedUntil = pruneSnoozeMap(event.snoozedUntil, event.now);
      const next = { ...state, snoozedUntil };
      return { ...next, focusedId: selectInboxView(next, event.now).focusedId };
    }
    case "receive_items": {
      const incomingById = new Map(event.items.map(item => [item.id, item]));
      const nextFading = new Set(state.fadingIds.filter(id => incomingById.has(id) || event.panelOpen));
      const prevActionable = new Map(
        state.items
          .filter(item => isActionableInboxState(item.state) && !state.settledIds.includes(item.id))
          .map(item => [item.id, item]),
      );

      // Keep fading items in the array while they finish their fade-out animation.
      const mergedItems = [...event.items];
      if (event.panelOpen) {
        for (const [id, prev] of prevActionable) {
          const incoming = incomingById.get(id);
          if (!incoming) {
            nextFading.add(id);
            mergedItems.push({ ...prev, state: "answered" });
          } else if (incoming.state === "answered") {
            nextFading.add(id);
          }
        }
      } else {
        for (const id of [...nextFading]) {
          const incoming = incomingById.get(id);
          if (!incoming || !isActionableInboxState(incoming.state)) nextFading.delete(id);
        }
      }

      // Retain settledIds only while server still echoes the item as actionable.
      const nextSettled = state.settledIds.filter(id => {
        const incoming = incomingById.get(id);
        return Boolean(incoming && isActionableInboxState(incoming.state));
      });
      const liveIdSet = new Set(mergedItems.map(item => item.id));
      const snoozedUntil = pruneSnoozeMap(state.snoozedUntil, event.now, liveIdSet);
      const candidate: InboxReducerState = {
        items: mergedItems,
        snoozedUntil,
        fadingIds: [...nextFading],
        settledIds: nextSettled,
        focusedId: state.focusedId,
      };
      return { ...candidate, focusedId: selectInboxView(candidate, event.now).focusedId };
    }
    case "snooze": {
      if (event.until <= event.now) return state;
      const focusedId = nextFocusAfterLeaving(state, event.id, event.now);
      const snoozedUntil = { ...pruneSnoozeMap(state.snoozedUntil, event.now), [event.id]: event.until };
      return { ...state, snoozedUntil, focusedId };
    }
    case "unsnooze": {
      if (!(event.id in state.snoozedUntil)) return state;
      const snoozedUntil = { ...state.snoozedUntil };
      delete snoozedUntil[event.id];
      const next: InboxReducerState = { ...state, snoozedUntil, focusedId: state.focusedId ?? event.id };
      return { ...next, focusedId: selectInboxView(next, event.now).focusedId };
    }
    case "begin_fade": {
      if (state.fadingIds.includes(event.id)) return state;
      const focusedId = nextFocusAfterLeaving(state, event.id, event.now);
      const snoozedUntil = { ...state.snoozedUntil };
      delete snoozedUntil[event.id];
      return {
        ...state,
        snoozedUntil,
        fadingIds: [...state.fadingIds, event.id],
        focusedId,
      };
    }
    case "complete_fade": {
      const fadingIds = state.fadingIds.filter(id => id !== event.id);
      const settledIds = state.settledIds.includes(event.id)
        ? state.settledIds
        : [...state.settledIds, event.id];
      const next: InboxReducerState = { ...state, fadingIds, settledIds };
      return { ...next, focusedId: selectInboxView(next, event.now).focusedId };
    }
    case "restore_item": {
      const fadingIds = state.fadingIds.filter(id => id !== event.id);
      const settledIds = state.settledIds.filter(id => id !== event.id);
      const next: InboxReducerState = {
        ...state,
        fadingIds,
        settledIds,
        focusedId: state.focusedId ?? event.id,
      };
      return { ...next, focusedId: selectInboxView(next, event.now).focusedId };
    }
    case "focus":
      return state.focusedId === event.id ? state : { ...state, focusedId: event.id };
    case "move_focus": {
      const { navigableIds, focusedId } = selectInboxView(state, event.now);
      if (!navigableIds.length) return { ...state, focusedId: undefined };
      const currentIdx = focusedId ? navigableIds.indexOf(focusedId) : -1;
      const nextIdx = currentIdx < 0
        ? 0
        : Math.max(0, Math.min(navigableIds.length - 1, currentIdx + event.delta));
      return { ...state, focusedId: navigableIds[nextIdx] };
    }
  }
}

/** Strict API path check: inbox actions may only call relative Hub `/api/...` routes. */
export function isValidInboxEndpoint(endpoint: string | undefined): endpoint is string {
  return typeof endpoint === "string" && endpoint.startsWith("/api/") && !endpoint.startsWith("//");
}

/** Never offer an in-place answer/approval button for items an agent could answer itself
 * or when the viewer is not a writable owner session. */
export function findExecutableInboxAction(
  item: InboxItem,
  kind: InboxActionKind,
  options: { isOwner: boolean; isReadOnly: boolean },
): InboxAction | undefined {
  if (!options.isOwner || options.isReadOnly) return undefined;
  const raw = item as InboxItem & {
    agentAnswerable?: boolean;
    handledByAgent?: boolean;
    reviewState?: string;
  };
  if (raw.agentAnswerable || raw.handledByAgent || raw.reviewState === "pending") {
    if (kind === "approve" || kind === "deny" || kind === "answer") return undefined;
  }
  if (kind === "approve" || kind === "deny" || kind === "answer") {
    if (item.state !== "pending" || !isDecisionKind(item.kind)) return undefined;
  } else if (kind === "retry") {
    if (item.state !== "engine_abandoned" && item.kind !== "failed_run") return undefined;
  }
  const action = item.actions?.find(candidate => candidate.kind === kind && isValidInboxEndpoint(candidate.endpoint));
  return action;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildInboxActionBody(action: InboxAction, answerText?: string): Record<string, unknown> {
  const base: Record<string, unknown> = isPlainRecord(action.body) ? structuredClone(action.body) : {};
  if (action.kind !== "answer") return base;
  const trimmed = (answerText ?? "").trim();
  if ("values" in base && isPlainRecord(base.values)) {
    const nextValues: Record<string, unknown> = { ...base.values };
    const keys = Object.keys(nextValues);
    if (!keys.length) {
      nextValues.answer = trimmed;
    } else {
      let filled = false;
      for (const key of keys) {
        if (nextValues[key] === "" || key === "answer" || key === "text") {
          nextValues[key] = trimmed;
          filled = true;
        }
      }
      if (!filled) nextValues.answer = trimmed;
    }
    base.values = nextValues;
    return base;
  }
  if ("answer" in base) {
    base.answer = trimmed;
    return base;
  }
  if ("text" in base) {
    base.text = trimmed;
    return base;
  }
  base.answer = trimmed;
  return base;
}

async function computeGatePresenceDigest(input: {
  projectId: string;
  runId: string;
  nodeId: string;
  round: number;
  approve: boolean;
  envelopeDigest: string;
}): Promise<string> {
  const payload = `project-gate-decide:v1:${input.projectId}:${input.runId}:${input.nodeId}:${input.round}:${input.approve ? "1" : "0"}:${input.envelopeDigest}`;
  const bytes = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function executeInboxActionHttp(
  connection: HubConnection,
  action: InboxAction,
  answerText?: string,
): Promise<void> {
  if (!isValidInboxEndpoint(action.endpoint)) {
    throw new Error("invalid_inbox_action_endpoint");
  }
  const body = buildInboxActionBody(action, answerText);
  const gateMatch = /^\/api\/projects\/(prj_[a-f0-9]{32})\/workflows$/.exec(action.endpoint);
  if (
    gateMatch
    && body.action === "decide"
    && typeof body.runId === "string"
    && typeof body.nodeId === "string"
    && typeof body.round === "number"
    && typeof body.approve === "boolean"
    && typeof body.envelopeDigest === "string"
    && !body.presenceToken
  ) {
    const actionDigest = await computeGatePresenceDigest({
      projectId: gateMatch[1]!,
      runId: body.runId,
      nodeId: body.nodeId,
      round: body.round,
      approve: body.approve,
      envelopeDigest: body.envelopeDigest,
    });
    const issued = await connection.http<{ presenceToken: string }>("/api/projects/presence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: timeoutSignal(10_000),
      body: JSON.stringify({ actionDigest }),
    });
    body.presenceToken = issued.presenceToken;
  }
  await connection.http(action.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: timeoutSignal(15_000),
    body: JSON.stringify(body),
  });
}

export function formatInboxWaitTime(createdAt: number, now: number): string {
  const elapsedMs = Math.max(0, now - createdAt);
  if (elapsedMs < 60_000) return t("已等待不到 1 分钟");
  if (elapsedMs < 3_600_000) return t("已等待 {0} 分钟", Math.floor(elapsedMs / 60_000));
  if (elapsedMs < 86_400_000) return t("已等待 {0} 小时", Math.floor(elapsedMs / 3_600_000));
  return t("已等待 {0} 天", Math.floor(elapsedMs / 86_400_000));
}

export type InboxSourceDirectory = {
  projects?: readonly Project[];
  flows?: readonly ProjectFlow[];
  conversations?: readonly Conversation[];
  bots?: readonly { id: string; name: string }[];
};

export function formatInboxSourceLabel(item: InboxItem, directory: InboxSourceDirectory = {}): string {
  const { source } = item;
  const project = source.projectId ? directory.projects?.find(p => p.id === source.projectId) : undefined;
  const flow = source.runId ? directory.flows?.find(f => f.id === source.runId) : undefined;
  const node = source.nodeId && flow?.graph?.nodes
    ? flow.graph.nodes.find(n => n.id === source.nodeId)
    : undefined;
  const botName = source.botName?.trim()
    || (source.botId ? directory.bots?.find(b => b.id === source.botId)?.name : undefined);
  const conversation = source.conversationId
    ? directory.conversations?.find(c => c.id === source.conversationId)
    : undefined;

  const trail: string[] = [];
  if (project?.name) trail.push(project.name);
  else if (source.projectId) trail.push(source.projectId);
  if (flow?.name) trail.push(flow.name);
  else if (source.runId) trail.push(source.runId.startsWith("flow_") && source.runId.length > 16 ? `${source.runId.slice(0, 11)}…` : source.runId);
  if (node?.title) trail.push(node.title);
  else if (source.nodeId) trail.push(source.nodeId);

  const pathPart = trail.join(" · ");
  if (pathPart && botName) return `${pathPart} / ${botName}`;
  if (pathPart) return pathPart;
  if (botName && conversation?.title && conversation.title !== botName) return `${conversation.title} / ${botName}`;
  if (botName) return botName;
  if (conversation?.title) return conversation.title;
  return t("系统任务");
}

const NO_ACTION_VALUES = new Set(["无", "暂无", "无需处理", "没有", "none", "n/a", "-"]);

export function isNonEmptyNeedsYouTarget(raw: string): boolean {
  const cleaned = raw
    .replace(/^[\s\-*•\d.)、：:]+/, "")
    .replace(/[。.!！\s]+$/, "")
    .trim()
    .toLowerCase();
  return Boolean(cleaned) && !NO_ACTION_VALUES.has(cleaned);
}

/** Matches a chat "需要你处理：…" query text to a specific inbox item if one clearly corresponds. */
export function matchInboxItemFromChatQuery(items: readonly InboxItem[], query: string, conversationId?: string): InboxItem | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const runMatch = /flow_[0-9a-f]{40}/.exec(trimmed);
  if (runMatch) {
    const byRun = items.find(item => item.source.runId === runMatch[0]);
    if (byRun) return byRun;
  }
  const quoted = [...trimmed.matchAll(/「([^」]+)」/g)].map(match => match[1]!.trim()).filter(Boolean);
  for (const token of quoted) {
    const hit = items.find(item =>
      item.title.includes(token)
      || item.detail.includes(token)
      || item.source.nodeId === token
      || item.source.botName === token,
    );
    if (hit) return hit;
  }
  const normalized = trimmed.toLowerCase();
  const byTitle = items.find(item => {
    const title = item.title.trim().toLowerCase();
    return Boolean(title) && (normalized.includes(title) || title.includes(normalized));
  });
  if (byTitle) return byTitle;
  if (conversationId) {
    const sameChat = items.filter(item => item.source.conversationId === conversationId);
    if (sameChat.length === 1) return sameChat[0];
  }
  return undefined;
}

function extractNodePlainText(node: Nodes): string {
  if (node.type === "text") return node.value;
  if ("children" in node) return node.children.map(child => extractNodePlainText(child as Nodes)).join("");
  return "";
}

const NEEDS_YOU_LINE_PREFIX = /^(\s*需要你处理\s*[：:])(.*)$/s;

/** Presentation-only HAST transform for Bot messages: wraps actionable
 * "需要你处理：…" lines (and checklist items under a "需要你处理：" heading)
 * in `span[data-needs-you-query]` markers so clicking them opens the inbox.
 * Leaves "需要你处理：无" and code/pre/links untouched. Never mutates `tree`. */
export function annotateNeedsYouLines(tree: Root): Root {
  function wrapBlockChildren(children: ElementContent[], query: string): ElementContent[] {
    return [{
      type: "element",
      tagName: "span",
      properties: { dataNeedsYouQuery: query },
      children,
    }];
  }

  function transformList(listNode: Extract<Nodes, { type: "element" }>): Extract<Nodes, { type: "element" }> {
    let changed = false;
    const nextChildren = listNode.children.map((li): ElementContent => {
      if (li.type !== "element" || li.tagName !== "li") return li;
      const itemText = extractNodePlainText(li).trim();
      if (!isNonEmptyNeedsYouTarget(itemText)) return li;
      changed = true;
      return {
        ...li,
        children: wrapBlockChildren(li.children, itemText),
      };
    });
    return changed ? { ...listNode, children: nextChildren } : listNode;
  }

  function transformContainer(children: ElementContent[]): { children: ElementContent[]; changed: boolean } {
    let changed = false;
    const result: ElementContent[] = [];
    for (let index = 0; index < children.length; index++) {
      const child = children[index]!;
      if (child.type === "element") {
        if (["a", "pre", "code", "math", "svg", "script", "style"].includes(child.tagName)) {
          result.push(child);
          continue;
        }
        if (child.tagName === "p" || /^h[1-6]$/.test(child.tagName)) {
          const fullText = extractNodePlainText(child).trim();
          const prefixMatch = NEEDS_YOU_LINE_PREFIX.exec(fullText);
          if (prefixMatch) {
            const remainder = prefixMatch[2]!.trim();
            if (remainder && isNonEmptyNeedsYouTarget(remainder)) {
              // Handle multi-line paragraphs where one or more lines start with 需要你处理：
              changed = true;
              result.push({
                ...child,
                children: wrapBlockChildren(child.children, remainder),
              });
              continue;
            }
            if (!remainder) {
              // Heading-only "需要你处理：" followed by a list of actionable items
              // (remark-rehype puts whitespace text nodes like "\n" between block elements).
              let nextIdx = index + 1;
              while (
                nextIdx < children.length
                && children[nextIdx]?.type === "text"
                && !(children[nextIdx] as { type: "text"; value: string }).value.trim()
              ) {
                nextIdx++;
              }
              const nextSibling = children[nextIdx];
              if (nextSibling?.type === "element" && (nextSibling.tagName === "ul" || nextSibling.tagName === "ol")) {
                const transformedList = transformList(nextSibling);
                if (transformedList !== nextSibling) {
                  changed = true;
                  const firstActionable = transformedList.children
                    .filter(li => li.type === "element" && li.tagName === "li")
                    .map(li => extractNodePlainText(li as Nodes).trim())
                    .find(text => isNonEmptyNeedsYouTarget(text)) ?? "*";
                  result.push({
                    ...child,
                    children: wrapBlockChildren(child.children, firstActionable),
                  });
                  for (let gap = index + 1; gap < nextIdx; gap++) result.push(children[gap]!);
                  result.push(transformedList as ElementContent);
                  index = nextIdx;
                  continue;
                }
              }
            }
          }
          // Check paragraphs with multiple lines (e.g. "总结...\n需要你处理：审批节点")
          const inner = transformInlineLines(child.children);
          if (inner.changed) {
            changed = true;
            result.push({ ...child, children: inner.children });
            continue;
          }
        }
        if ("children" in child && child.children.length) {
          const nested = transformContainer(child.children);
          if (nested.changed) {
            changed = true;
            result.push({ ...child, children: nested.children });
            continue;
          }
        }
      }
      result.push(child);
    }
    return { children: changed ? result : children, changed };
  }

  function transformInlineLines(children: ElementContent[]): { children: ElementContent[]; changed: boolean } {
    let changed = false;
    const out: ElementContent[] = [];
    for (const child of children) {
      if (child.type === "text" && child.value.includes("需要你处理")) {
        const lines = child.value.split(/(\r?\n)/);
        let localChanged = false;
        const pieces: ElementContent[] = [];
        for (const piece of lines) {
          const match = NEEDS_YOU_LINE_PREFIX.exec(piece);
          if (match && isNonEmptyNeedsYouTarget(match[2]!)) {
            localChanged = true;
            pieces.push({
              type: "element",
              tagName: "span",
              properties: { dataNeedsYouQuery: match[2]!.trim() },
              children: [{ type: "text", value: piece }],
            });
          } else {
            pieces.push({ type: "text", value: piece });
          }
        }
        if (localChanged) {
          changed = true;
          out.push(...pieces);
          continue;
        }
      }
      out.push(child);
    }
    return { children: changed ? out : children, changed };
  }

  const transformed = transformContainer(tree.children as ElementContent[]);
  return transformed.changed ? { ...tree, children: transformed.children } : tree;
}

const SNOOZE_STORAGE_PREFIX = "tarobird.inbox.snooze.v1:";

function readStoredSnoozes(scopeKey: string, now: number): Record<string, number> {
  try {
    const raw = localStorage.getItem(SNOOZE_STORAGE_PREFIX + scopeKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return {};
    const record: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value > now) {
        record[key] = value;
      }
    }
    return record;
  } catch {
    return {};
  }
}

function writeStoredSnoozes(scopeKey: string, snoozedUntil: Record<string, number>): void {
  try {
    const key = SNOOZE_STORAGE_PREFIX + scopeKey;
    if (!Object.keys(snoozedUntil).length) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(snoozedUntil));
  } catch {
    // Ignore private-browsing / quota errors.
  }
}

declare global {
  interface Window {
    __TAROBIRD_INBOX_FIXTURE__?: InboxItem[];
  }
}

class ConnectionInboxStore {
  private state: InboxReducerState;
  private listeners = new Set<() => void>();
  private request?: AbortController;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private fadeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private unsupportedEpoch?: number;
  private panelOpenCount = 0;
  private loading = false;
  private lastError = "";
  private cleanups: Array<() => void> = [];
  readonly scopeKey: string;

  constructor(readonly connection: HubConnection) {
    this.scopeKey = `${connection.identity.hubPublicKey ?? "local"}:${connection.identity.deviceId}`;
    this.state = {
      ...initialInboxReducerState,
      snoozedUntil: readStoredSnoozes(this.scopeKey, Date.now()),
    };
  }

  getSnapshot = () => this.state;
  isLoading = () => this.loading;
  getError = () => this.lastError;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.stop();
    };
  };

  private emit(): void {
    this.listeners.forEach(listener => listener());
  }

  private dispatch(event: InboxReducerEvent): void {
    const prev = this.state;
    const next = inboxReducer(prev, event);
    if (next === prev) return;
    this.state = next;
    if (next.snoozedUntil !== prev.snoozedUntil) {
      writeStoredSnoozes(this.scopeKey, next.snoozedUntil);
      this.scheduleNextSnoozeWakeup();
    }
    this.emit();
  }

  private scheduleNextSnoozeWakeup(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    const times = Object.values(this.state.snoozedUntil);
    if (!times.length) return;
    const soonest = Math.min(...times);
    const delay = Math.max(250, Math.min(2_147_000_000, soonest - Date.now() + 50));
    this.expiryTimer = setTimeout(() => {
      this.dispatch({ type: "hydrate_snoozes", snoozedUntil: this.state.snoozedUntil, now: Date.now() });
    }, delay);
  }

  private start(): void {
    this.scheduleNextSnoozeWakeup();
    let prevStatus = this.connection.state.status;
    let prevRole = this.connection.state.user?.role;
    const offConn = this.connection.subscribe(() => {
      const nextStatus = this.connection.state.status;
      const nextRole = this.connection.state.user?.role;
      if ((nextStatus === "online" && prevStatus !== "online") || (nextRole === "owner" && prevRole !== "owner")) {
        void this.refresh();
      }
      prevStatus = nextStatus;
      prevRole = nextRole;
    });
    const offInbox = this.connection.subscribeInboxChanged(() => {
      this.unsupportedEpoch = undefined;
      void this.refresh(true);
    });
    const onFocus = () => {
      if (document.visibilityState === "visible") void this.refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    this.cleanups = [
      offConn,
      offInbox,
      () => window.removeEventListener("focus", onFocus),
      () => document.removeEventListener("visibilitychange", onFocus),
    ];
    void this.refresh();
  }

  private stop(): void {
    this.cleanups.forEach(fn => fn());
    this.cleanups = [];
    this.request?.abort();
    this.request = undefined;
    clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    for (const timer of this.fadeTimers.values()) clearTimeout(timer);
    this.fadeTimers.clear();
  }

  setPanelOpen(open: boolean): void {
    this.panelOpenCount = Math.max(0, this.panelOpenCount + (open ? 1 : -1));
    if (open) {
      this.unsupportedEpoch = undefined;
      void this.refresh(true);
    }
  }

  focus(id: string | undefined): void {
    this.dispatch({ type: "focus", id });
  }

  moveFocus(delta: 1 | -1): void {
    this.dispatch({ type: "move_focus", delta, now: Date.now() });
  }

  snooze(id: string, preset: SnoozePreset): void {
    const now = Date.now();
    this.dispatch({ type: "snooze", id, until: computeSnoozeUntil(preset, now), now });
  }

  unsnooze(id: string): void {
    this.dispatch({ type: "unsnooze", id, now: Date.now() });
  }

  markAnsweredWithFade(id: string, durationMs = 220): void {
    const now = Date.now();
    this.dispatch({ type: "begin_fade", id, now });
    const existing = this.fadeTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.fadeTimers.delete(id);
      this.dispatch({ type: "complete_fade", id, now: Date.now() });
      void this.refresh(true);
    }, durationMs);
    this.fadeTimers.set(id, timer);
  }

  async refresh(force = false): Promise<void> {
    clearTimeout(this.pollTimer);
    this.pollTimer = undefined;

    if (typeof window !== "undefined" && Array.isArray(window.__TAROBIRD_INBOX_FIXTURE__)) {
      const parsed = inboxResponseSchema.safeParse({ items: window.__TAROBIRD_INBOX_FIXTURE__ });
      if (parsed.success) {
        this.lastError = "";
        this.dispatch({
          type: "receive_items",
          items: parsed.data.items,
          now: Date.now(),
          panelOpen: this.panelOpenCount > 0,
        });
        return;
      }
    }

    if (
      this.connection.isClosed
      || this.connection.isReadOnly
      || this.connection.state.status !== "online"
      || (this.connection.state.user && this.connection.state.user.role !== "owner")
    ) {
      return;
    }

    if (!force && this.unsupportedEpoch === this.connection.sessionEpoch) {
      return;
    }

    this.request?.abort();
    const controller = new AbortController();
    this.request = controller;
    const signal = anySignal([controller.signal, timeoutSignal(12_000)]);
    this.loading = true;
    this.emit();

    let nextDelay: number | undefined = 20_000;
    try {
      const raw = await this.connection.http(INBOX_PATH, { signal });
      if (signal.aborted) return;
      const parsed = inboxResponseSchema.parse(raw);
      this.unsupportedEpoch = undefined;
      this.lastError = "";
      this.dispatch({
        type: "receive_items",
        items: parsed.items,
        now: Date.now(),
        panelOpen: this.panelOpenCount > 0,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HubHttpError && [401, 403, 404].includes(error.status)) {
        if (error.status === 404) this.unsupportedEpoch = this.connection.sessionEpoch;
        nextDelay = undefined;
        this.lastError = "";
        this.dispatch({
          type: "receive_items",
          items: [],
          now: Date.now(),
          panelOpen: this.panelOpenCount > 0,
        });
      } else {
        this.lastError = error instanceof Error ? error.message : t("暂时无法读取待处理事项");
        nextDelay = 30_000;
      }
    } finally {
      if (this.request === controller) {
        this.loading = false;
        this.emit();
        if (!controller.signal.aborted && this.listeners.size > 0 && nextDelay !== undefined) {
          this.pollTimer = setTimeout(() => { void this.refresh(); }, nextDelay);
        }
      }
    }
  }
}

const stores = new WeakMap<HubConnection, ConnectionInboxStore>();

export function getConnectionInboxStore(connection: HubConnection): ConnectionInboxStore {
  let store = stores.get(connection);
  if (!store) {
    store = new ConnectionInboxStore(connection);
    stores.set(connection, store);
  }
  return store;
}

const noopSubscribe = () => () => {};
const emptyStateSnapshot = () => initialInboxReducerState;

export function useNeedsYouInboxStore(connection: HubConnection | undefined, enabled = true) {
  const store = connection && enabled ? getConnectionInboxStore(connection) : undefined;
  const state = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? emptyStateSnapshot,
    store?.getSnapshot ?? emptyStateSnapshot,
  );
  const view = useMemo(() => selectInboxView(state, Date.now()), [state]);
  return {
    store,
    state,
    view,
    loading: store?.isLoading() ?? false,
    error: store?.getError() ?? "",
  };
}

/** Subscribes to active pending-decision counts across multiple Host connections for the OS/tab badge. */
export function useConnectionsInboxPendingCount(connections: readonly HubConnection[]): number {
  const key = connections.map(conn => conn.identity.deviceId + ":" + (conn.identity.hubPublicKey ?? "")).join("|");
  const activeStores = useMemo(() => connections.map(conn => getConnectionInboxStore(conn)), [key]);
  const subscribe = useCallback((notify: () => void) => {
    const unsubs = activeStores.map(store => store.subscribe(notify));
    return () => { unsubs.forEach(fn => fn()); };
  }, [activeStores]);
  const getSnapshot = useCallback(() => {
    const now = Date.now();
    return activeStores.reduce((sum, store) => sum + selectInboxView(store.getSnapshot(), now).counts.activeDecisions, 0);
  }, [activeStores]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

export type NeedsYouInboxContextValue = {
  enabled: boolean;
  openInbox: (focusQueryOrId?: string) => void;
  pendingRunIds: ReadonlySet<string>;
  activeDecisionCount: number;
  snoozedDecisionCount: number;
};

const EMPTY_SET: ReadonlySet<string> = new Set();

export const NeedsYouInboxContext = createContext<NeedsYouInboxContextValue>({
  enabled: false,
  openInbox: () => {},
  pendingRunIds: EMPTY_SET,
  activeDecisionCount: 0,
  snoozedDecisionCount: 0,
});

export function useNeedsYouInboxContext(): NeedsYouInboxContextValue {
  return useContext(NeedsYouInboxContext);
}
