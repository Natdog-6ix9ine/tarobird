import { projectApprovalCommand } from "./project-command.js";
import type { AppApprovalMeta } from "../client-protocol/approval-card-meta.js";
import { addCodexWebSources, renderCodexWebCitations, type CodexWebCitationOptions } from "../runtime/codex-web-citations.js";
import { summarizeRun, type RunRecord } from "./run-record.js";
import type { EngineStreamEvent, EngineApprovalScopes } from "../codex/adapter.js";
import { approvalScope, approvalScopeLabel } from "./approval-scopes.js";
import { renderCodexFileCitations } from "../runtime/codex-file-citations.js";
import { isChineseLocale, type Locale } from "../runtime/locale.js";
import { hostT } from "../locales/index.js";
import { stripDeliveryTags, stripInvalidDeliveryPseudoTags } from "./shared/delivery-tags.js";
import { stripCronAddTags } from "./shared/cron-tags.js";
import {
  extractCoreToolTagMatches,
  parseCoreToolTagPayload,
  stripCoreToolTags,
} from "./shared/tool-tags.js";
import { isCoreSendToolName } from "./delivery-preflight.js";
import { channelProfile, withChannelProfile, type ChannelProfile } from "./channel-profile.js";

// ---------------------------------------------------------------------------
// Run state — a single rich card is the canonical reply. Text and tool calls
// are kept as an ordered block stream (interleaved exactly as the engine
// emitted them) so the card reads like the Claude Code / Codex terminal.
// ---------------------------------------------------------------------------

export type CoreToolStatus = "running" | "done" | "error";

export interface CoreToolEntry {
  toolUseId?: string;
  toolName: string;
  toolInput?: unknown;
  status: CoreToolStatus;
  output?: string;
}

export type CoreRunBlock =
  | { kind: "text"; content: string; streaming: boolean }
  | { kind: "tool"; tool: CoreToolEntry };

export interface CoreRunState {
  /** Exact source IDs from this run only; never share across conversations. */
  webSources?: CodexWebCitationOptions["sources"];
  nativeRun?: RunRecord;
  conversationKey: string;
  bridgeChatType?: "private" | "group";
  status:
    | "running"
    | "delivering"
    | "done"
    | "partial"
    | "error"
    | "delivery_error"
    | "interrupted"
    | "idle_timeout";
  blocks: CoreRunBlock[];
  reasoning: { content: string; active: boolean };
  /** Latest TodoWrite/Codex plan (the `{ todos: [...] }` input); rendered as the plan panel. */
  plan?: unknown;
  footer: "thinking" | "compacting" | "checkpointing" | "tool_running" | "streaming" | null;
  resultText: string;
  /** First text/tool block eligible to replace a low-information terminal result. */
  finalAnswerBlockStart?: number;
  errorText: string;
  idleTimeoutMinutes?: number;
  /**
   * When set, this run is an autonomous `/goal` pursuit; rendered as a 🎯 banner
   * so the card visibly signals "goal mode engaged" (parity with the Codex
   * thread-goal card). Claude/Antigravity `/goal` runs as a normal engine turn,
   * so without this the card is indistinguishable from any other reply.
   */
  goalObjective?: string;
  /** A native goal turn ended; this does not assert that its condition was met. */
  goalTurnEnded?: boolean;
}

export interface CoreApprovalCardInput {
  requestId: string;
  toolName: string;
  toolInput?: unknown;
  workerName?: string;
  approvalScopes?: EngineApprovalScopes;
  replyInThread?: boolean;
  locale?: Locale;
  /** When set, the card is rendered resolved (this status line replaces the buttons) — used to update the card in place after the operator decides. */
  decidedStatus?: string;
  appApproval?: AppApprovalMeta;
}

export interface CoreQueueWaitCardInput {
  profile?: ChannelProfile;
  conversationKey: string;
  bridgeChatType?: "private" | "group";
  /** Id of this queued task, so the card's button cancels just this task. */
  taskId?: string;
  waitedMs: number;
  replyInThread?: boolean;
  locale?: Locale;
}

const REASONING_MAX = 1500;
const COLLAPSE_TOOL_THRESHOLD = 3;
const TOOL_HEADER_SUMMARY_MAX = 80;
const TOOL_INPUT_FIELD_MAX = 600;
const TOOL_OUTPUT_MAX = 1200;
const TOOL_BODY_TOTAL_MAX = 2500;
const MAX_BLOCKS = 200;

export function initialCoreRunState(conversationKey: string, bridgeChatType?: "private" | "group"): CoreRunState {
  return {
    conversationKey,
    ...(bridgeChatType ? { bridgeChatType } : {}),
    status: "running",
    blocks: [],
    reasoning: { content: "", active: false },
    footer: "thinking",
    resultText: "",
    errorText: "",
  };
}

export function applyCoreEngineEvent(
  state: CoreRunState,
  event: EngineStreamEvent,
): CoreRunState {
  switch (event.type) {
    case "scoped": return state; // Recorded separately; never alter the foreground card reducer.
    case "engine_retry":
      return { ...state, blocks: closeStreamingText(state.blocks), reasoning: { ...state.reasoning, active: false }, footer: "thinking" };
    case "thinking":
      return {
        ...state,
        reasoning: {
          content: truncate(state.reasoning.content + (event.delta === false && state.reasoning.content ? "\n\n" : "") + event.text, REASONING_MAX),
          active: true,
        },
        footer: "thinking",
      };
    case "assistant_text":
      return appendAssistantText(state, event.text, event.delta === true);
    case "plan_update":
      return { ...state, plan: { todos: event.todos } };
    case "tool_use":
    case "permission_request":
      if (event.type === "permission_request" && event.toolName === "AskUserQuestion") {
        // AskUserQuestion is surfaced as its own interactive choice card and is
        // already represented by the assistant tool_use block (which resolves
        // via tool_result). Skip the duplicate permission_request block, which
        // carries no toolUseId and would otherwise spin "running" forever.
        return { ...state, reasoning: { ...state.reasoning, active: false } };
      }
      if (event.type === "tool_use" && event.toolName === "TodoWrite") {
        // The plan/checklist is meta-state shown as the dedicated plan panel —
        // not a block. Keeping it out of the block stream means repeated plan
        // updates never accumulate stale blocks and never close (chop) the
        // streaming answer text.
        return { ...state, plan: event.toolInput };
      }
      if (event.toolUseId && state.blocks.some((block) => block.kind === "tool" && block.tool.toolUseId === event.toolUseId)) {
        // Native tools can request approval before or after their start event.
        // The approval has its own action card; it is not another running tool.
        // Exact IDs also preserve distinct concurrent calls of the same name.
        return {
          ...state,
          blocks: event.type === "tool_use" ? state.blocks.map((block) => block.kind === "tool" && block.tool.toolUseId === event.toolUseId
            ? { ...block, tool: { ...block.tool, toolName: event.toolName, ...(event.toolInput === undefined ? {} : { toolInput: event.toolInput }) } }
            : block) : state.blocks,
          reasoning: { ...state.reasoning, active: false },
        };
      }
      return {
        ...state,
        blocks: capBlocks([
          ...closeStreamingText(state.blocks),
          {
            kind: "tool",
            tool: {
              ...("toolUseId" in event && event.toolUseId ? { toolUseId: event.toolUseId } : {}),
              toolName: event.toolName,
              ...(event.toolInput === undefined ? {} : { toolInput: event.toolInput }),
              status: "running" as const,
            },
          },
        ]),
        reasoning: { ...state.reasoning, active: false },
        footer: "tool_running",
      };
    case "tool_result":
      // A TodoWrite/plan is meta-state (state.plan), never a block, so its
      // result has nothing to complete. Ignore it outright — otherwise an
      // id-less plan result (some Codex payloads omit the id) would fall through
      // to applyToolResult's "most recent running tool" branch and wrongly mark
      // an unrelated, still-running tool as done.
      if (event.toolName === "TodoWrite") {
        return state;
      }
      return {
        ...state,
        blocks: applyToolResult(state.blocks, event),
        webSources: addCodexWebSources(state.webSources, event.sources),
      };
    case "tool_progress": {
      const blocks = applyToolProgress(state.blocks, event);
      if (blocks === state.blocks) {
        return state;
      }
      return {
        ...state,
        blocks,
        reasoning: { ...state.reasoning, active: false },
        footer: "tool_running",
      };
    }
    case "result":
      return finalizeWithResult(state, event.text);
    case "background_task_started":
    case "background_task_finished":
      // Bookkeeping-only event (timeline pairing for the restart busy guard);
      // nothing to render on the run card.
      return state;
    case "user_input_request":
      // Delivered as a standalone interactive card by the Lark transport.
      return state;
    case "task_notification":
      // No-op for the run card: a background-task notification is surfaced on
      // its own — a settling one finalizes the turn as the formal answer (the
      // adapter emits a `result` with the full text), a non-settling one is
      // delivered as its own standalone card. The run card used to ALSO echo a
      // 650-char "后台任务" preview here, which truncated real content and read
      // as a stray section; that preview was removed (operator request).
      return state;
    case "context_compaction":
      return { ...state, footer: event.status === "started" ? event.checkpoint ? "checkpointing" : "compacting" : state.footer === "compacting" || state.footer === "checkpointing" ? "thinking" : state.footer };
    case "background_review_wait":
    case "native_input_wait":
    case "subagent_activity":
    case "session":
    case "history_anchor":
      return state;
  }
}

function appendAssistantText(state: CoreRunState, text: string, isDelta: boolean): CoreRunState {
  if (!text) {
    return { ...state, reasoning: { ...state.reasoning, active: false }, footer: "streaming" };
  }
  const last = state.blocks[state.blocks.length - 1];
  if (last && last.kind === "text" && last.streaming) {
    // Token fragments (Codex app-server, Claude partials) concatenate with no separator so the
    // model's own spacing/newlines survive. Complete messages (legacy Claude, Codex
    // process) stay on their own line.
    const joiner = isDelta ? "" : channelProfile() === "gateway" ? "\n\n" : "\n";
    const next: CoreRunBlock = { ...last, content: last.content + joiner + text };
    return {
      ...state,
      blocks: [...state.blocks.slice(0, -1), next],
      reasoning: { ...state.reasoning, active: false },
      footer: "streaming",
    };
  }
  return {
    ...state,
    blocks: capBlocks([...state.blocks, { kind: "text", content: text, streaming: true }]),
    reasoning: { ...state.reasoning, active: false },
    footer: "streaming",
  };
}

function applyToolResult(
  blocks: CoreRunBlock[],
  event: Extract<EngineStreamEvent, { type: "tool_result" }>,
): CoreRunBlock[] {
  const status: CoreToolStatus = event.isError ? "error" : "done";
  const matchById = (block: CoreRunBlock): boolean =>
    block.kind === "tool" && event.toolUseId !== undefined && block.tool.toolUseId === event.toolUseId;

  let targetIndex = -1;
  if (event.toolUseId !== undefined) {
    targetIndex = blocks.findIndex(matchById);
    // An id was given but no block carries it — the originating tool_use was not
    // rendered as a block (e.g. a TodoWrite/plan update). Do NOT fall back to the
    // last running tool, or this result would wrongly finish an unrelated tool.
    if (targetIndex === -1) {
      return blocks;
    }
  } else {
    // No id — attach to the most recent still-running tool.
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i]!;
      if (block.kind === "tool" && block.tool.status === "running") {
        targetIndex = i;
        break;
      }
    }
  }
  if (targetIndex === -1) {
    return blocks;
  }
  const target = blocks[targetIndex]!;
  if (target.kind !== "tool") {
    return blocks;
  }
  const next = [...blocks];
  next[targetIndex] = {
    kind: "tool",
    tool: {
      ...target.tool,
      status,
      ...(event.output !== undefined ? { output: event.output } : {}),
    },
  };
  return next;
}

function applyToolProgress(
  blocks: CoreRunBlock[],
  event: Extract<EngineStreamEvent, { type: "tool_progress" }>,
): CoreRunBlock[] {
  if (!event.text) {
    return blocks;
  }
  const targetIndex = blocks.findIndex((block) =>
    block.kind === "tool" && block.tool.toolUseId === event.toolUseId,
  );
  if (targetIndex === -1) {
    return blocks;
  }
  const target = blocks[targetIndex]!;
  if (target.kind !== "tool" || target.tool.status !== "running") {
    return blocks;
  }

  const combined = target.tool.output
    ? `${target.tool.output}${event.delta === false ? "\n\n" : "\n"}${event.text}`
    : event.text;
  let output = combined;
  if (output.length > TOOL_OUTPUT_MAX) {
    let start = output.length - (TOOL_OUTPUT_MAX - 2);
    if (/^[\uDC00-\uDFFF]$/.test(output[start] ?? "") && /[\uD800-\uDBFF]/.test(output[start - 1] ?? "")) {
      start += 1;
    }
    output = `…\n${output.slice(start)}`;
  }

  const next = [...blocks];
  next[targetIndex] = {
    kind: "tool",
    tool: {
      ...target.tool,
      output,
    },
  };
  return next;
}

function finalizeWithResult(state: CoreRunState, text: string): CoreRunState {
  const blocks = closeStreamingText(state.blocks);
  const hasText = blocks.some((block) => block.kind === "text" && block.content.trim().length > 0);
  // Non-streaming engines (e.g. Codex process) emit only the final result with
  // no incremental assistant_text. Seed a text block so the answer still shows.
  const finalBlocks = hasText || !text.trim()
    ? blocks
    : capBlocks([...blocks, { kind: "text", content: text, streaming: false }]);
  return {
    ...state,
    status: "done",
    blocks: finalBlocks,
    reasoning: { ...state.reasoning, active: false },
    footer: null,
    resultText: text,
  };
}

function closeStreamingText(blocks: CoreRunBlock[]): CoreRunBlock[] {
  return blocks.map((block) =>
    block.kind === "text" && block.streaming ? { ...block, streaming: false } : block,
  );
}

function capBlocks(blocks: CoreRunBlock[]): CoreRunBlock[] {
  return blocks.length > MAX_BLOCKS ? blocks.slice(blocks.length - MAX_BLOCKS) : blocks;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export function renderCoreRunCard(state: CoreRunState, locale: Locale = "zh"): Record<string, unknown> {
  const labels = runCardLabels(locale);
  const elements: unknown[] = [
    markdownElement(`**${runCardStatusLabel(state.status, labels, state.goalTurnEnded)}**`),
  ];

  // Goal banner: when this run is an autonomous /goal pursuit, show the
  // objective up top so the card reads as "goal mode" (parity with Codex /goal),
  // not just a normal reply. Persists across running → done/interrupted.
  if (state.goalObjective && state.goalObjective.trim()) {
    elements.push(markdownElement(
      hostT(locale, "🎯 **目标:** {0}", truncate(state.goalObjective.trim(), 120)),
      "run_goal_banner",
    ));
  }

  if (state.status === "done" && state.nativeRun && !state.nativeRun.continuedInMessageId) {
    const started = new Set([...(state.nativeRun.inheritedBackgroundTasks ?? []), ...state.nativeRun.entries.filter(e => e.name === "background_task_started").map(e => e.callId)]);
    for (const entry of state.nativeRun.entries) if (entry.name === "background_task_finished") started.delete(entry.callId);
    if (started.size) elements.push(markdownElement(hostT(locale, "本轮回复结束时，仍有 {0} 个后台任务未收到结束回执。后续回报将单独显示。", started.size), "run_background_note"));
  }

  if (state.status === "running") {
    // While the task runs, show the live process in full: thinking, every text
    // span, and tool panels interleaved as they happen.
    if (state.reasoning.content.trim()) {
      elements.push(collapsiblePanel({
        title: state.reasoning.active ? labels.thinkingActive : labels.thinkingDone,
        expanded: state.reasoning.active,
        color: "grey",
        body: state.reasoning.content,
      }));
    }
    const livePlan = todoPlanPanel(state, labels, true);
    if (livePlan) {
      elements.push(livePlan);
    }
    let streamTextIndex = 0;
    for (const group of groupBlocks(state.blocks)) {
      if (group.kind === "text") {
        const cleaned = cleanCardText(group.content, locale, { streaming: true, sources: state.webSources });
        if (cleaned) {
          // Cap each streamed text element — a long answer would otherwise
          // overflow Feishu's per-element limit and fail every card update.
          // Stable element_id lets the live (last) text element be updated via
          // the CardKit element-content endpoint (native typewriter) instead of
          // re-sending the whole card on every delta. EVERY group past the
          // answer budget renders the rolling tail: the live one so a full
          // patch agrees byte-for-byte with the element stream, and finished
          // ones so a tool call arriving after a long narration doesn't snap
          // the element from the newest tail back to the ancient prefix.
          elements.push(markdownElement(
            channelProfile() === "gateway" ? cleaned : exceedsCardAnswerBudget(cleaned)
              ? rollingTailContent(cleaned, locale)
              : truncate(cleaned, CORE_CARD_ANSWER_MAX),
            streamTextElementId(streamTextIndex),
          ));
          streamTextIndex += 1;
        }
      } else {
        for (const element of renderToolGroup(group.tools, false, labels)) {
          elements.push(element);
        }
      }
    }
  } else {
    // Once engine output is final, condense: show the answer prominently and fold the
    // whole process (thinking + every tool call) into one collapsed panel, so
    // the card doesn't become a giant scroll of intermediate steps.
    const answer = cleanCardText(finalAnswerText(state), locale, { sources: state.webSources });
    if (answer) {
      const gateway = channelProfile() === "gateway";
      elements.push(markdownElement(gateway ? answer : truncate(answer, COMPACT_ANSWER_MAX),
        gateway ? matchingStreamAnswerId(state, answer, locale) : undefined));
    }
    const donePlan = todoPlanPanel(state, labels, false);
    if (donePlan) {
      elements.push(donePlan);
    }
    const processPanel = condensedProcessPanel(state, labels, locale);
    if (processPanel) {
      elements.push(processPanel);
    }
  }

  if (state.status === "interrupted") {
    elements.push(noteElement(`_⏹ ${labels.interrupted}_`));
  } else if (state.status === "idle_timeout") {
    const mins = state.idleTimeoutMinutes ?? 0;
    elements.push(noteElement(`_⏱ ${labels.idleTimeout(mins)}_`));
  } else if (
    (state.status === "error" || state.status === "partial" || state.status === "delivery_error")
    && state.errorText.trim()
  ) {
    const prefix = state.status === "partial" ? `${labels.partialWarning}\n\n` : "";
    elements.push(markdownElement(`⚠️ ${truncate(prefix + state.errorText.trim(), CORE_CARD_ANSWER_MAX)}`));
  } else if (state.status === "done" && elements.length === 1 && !state.nativeRun?.continuedInMessageId) {
    elements.push(markdownElement(`_${labels.empty}_`, "run_empty_answer"));
  }

  if (state.status === "running") {
    if (state.footer) {
      elements.push({ ...noteElement(footerStatusText(state.footer, labels)), ...(state.nativeRun ? { element_id: "run_legacy_footer" } : {}) });
    }
    elements.push({ tag: "hr" });
    elements.push(stopButtonElement(state, labels));
  }

  return constrainCoreCardTables({
    ...(state.nativeRun ? { appRun: { summary: summarizeRun(state.nativeRun, state.status), ...(state.status === "done" && state.goalTurnEnded ? { goalTurnEnded: true } : {}), entries: state.nativeRun.entries } } : {}),
    schema: "2.0",
    config: {
      streaming_mode: state.status === "running",
      ...(state.status === "running" ? { streaming_config: LARK_STREAMING_CONFIG } : {}),
      update_multi: true,
      summary: { content: cardSummary(state, locale) },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements,
    },
  });
}

// Feishu's native typewriter defaults to 70ms per character (~14 chars/s) —
// far slower than the engines' token streams, so with defaults the text lags
// behind generation and the card FEELS slower than the old 400ms full-card
// jumps. 25ms × 3 chars ≈ 120 chars/s deliberately outruns generation: the
// animation always catches up within a push interval, so the last char is
// visible no later than the old full-card path while still easing in — the
// operator's requirement is efficiency first, smoothness second. "fast"
// renders any remaining backlog immediately on the next push instead of
// queuing it behind the animation. Custom params need Feishu client ≥ 7.23;
// older clients silently fall back to the defaults.
const LARK_STREAMING_CONFIG = {
  print_frequency_ms: { default: 25, android: 25, ios: 25, pc: 25 },
  print_step: { default: 3, android: 3, ios: 3, pc: 3 },
  print_strategy: "fast",
} as const;

// Per-element cap for the answer text. Feishu's real ceilings are: per-element
// ~11310 (raised over time — a 15KB / 5000-CJK single element renders fine as of
// 2026-06-26, where 9KB used to 11310) and whole-card 30KB. 5000 chars (≈15KB for
// CJK) keeps one answer element comfortably under the per-element limit while
// leaving whole-card room for the process/reasoning panels; longer answers are
// truncated in the card and the full text spills to continuation cards / a Doc.
export const CORE_CARD_ANSWER_MAX = 5000;
const COMPACT_ANSWER_MAX = CORE_CARD_ANSWER_MAX;
const PROCESS_PANEL_MAX = 3000;

// Feishu renders Markdown tables as native Table components and rejects a card
// containing a sixth table with ErrCode 11310 ("card table number over limit").
// This is a separate structural ceiling from the character/byte budgets below.
export const CORE_CARD_TABLE_MAX = 5;

interface MarkdownTableRange {
  start: number;
  end: number;
}

function splitMarkdownTableCells(line: string): string[] | null {
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  let sawPipe = false;
  for (const ch of line.trim()) {
    if (ch === "|" && !escaped) {
      cells.push(current);
      current = "";
      sawPipe = true;
    } else {
      current += ch;
    }
    escaped = ch === "\\" ? !escaped : false;
  }
  if (!sawPipe) {
    return null;
  }
  cells.push(current);
  if (cells[0]?.trim() === "") {
    cells.shift();
  }
  if (cells.at(-1)?.trim() === "") {
    cells.pop();
  }
  return cells;
}

function isMarkdownTableDelimiter(line: string): boolean {
  const cells = splitMarkdownTableCells(line);
  return cells !== null && cells.length > 0
    && cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function isMarkdownTableRow(line: string): boolean {
  return Boolean(line.trim()) && splitMarkdownTableCells(line) !== null;
}

function isMarkdownSectionHeading(line: string): boolean {
  const trimmed = line.trim();
  return /^#{1,6}\s+\S/.test(trimmed) || /^\*\*\S.*\*\*[:：]?$/.test(trimmed);
}

function markdownTableRanges(markdown: string): MarkdownTableRange[] {
  const lines = markdown.split("\n");
  const ranges: MarkdownTableRange[] = [];
  let fence: { marker: string; length: number } | null = null;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      const length = fenceMatch[1]!.length;
      if (!fence) {
        fence = { marker, length };
      } else if (marker === fence.marker && length >= fence.length && !fenceMatch[2]!.trim()) {
        fence = null;
      }
      index += 1;
      continue;
    }
    if (fence) {
      index += 1;
      continue;
    }
    const delimiter = lines[index + 1];
    if (isMarkdownTableRow(line) && delimiter !== undefined && isMarkdownTableDelimiter(delimiter)) {
      let end = index + 2;
      while (end < lines.length && isMarkdownTableRow(lines[end]!)) {
        end += 1;
      }
      ranges.push({ start: index, end });
      index = end;
      continue;
    }
    index += 1;
  }
  return ranges;
}

export function countCoreMarkdownTables(markdown: string): number {
  return markdownTableRanges(markdown).length;
}

function constrainMarkdownTables(markdown: string, allowance: number): {
  markdown: string;
  retained: number;
} {
  const ranges = markdownTableRanges(markdown);
  if (ranges.length <= allowance) {
    return { markdown, retained: ranges.length };
  }
  const lines = markdown.split("\n");
  const output: string[] = [];
  let cursor = 0;
  let retained = 0;
  for (const range of ranges) {
    output.push(...lines.slice(cursor, range.start));
    const table = lines.slice(range.start, range.end);
    if (retained < allowance) {
      output.push(...table);
      retained += 1;
    } else {
      // Keep every cell visible, but prevent Feishu from promoting this block
      // into another native Table component.
      output.push("```text", ...table, "```");
    }
    cursor = range.end;
  }
  output.push(...lines.slice(cursor));
  return { markdown: output.join("\n"), retained };
}

function capConstrainedMarkdown(markdown: string): string {
  if (Buffer.byteLength(markdown, "utf8") <= ELEMENT_CONTENT_MAX_BYTES) {
    return markdown;
  }
  const closingFence = "\n```";
  const capped = truncateBytes(
    markdown,
    ELEMENT_CONTENT_MAX_BYTES - Buffer.byteLength(closingFence, "utf8"),
  );
  return (capped.match(/```/g) ?? []).length % 2 === 1
    ? `${capped}${closingFence}`
    : capped;
}

/** Defensive backstop for live cards, whose intermediate blocks are not yet
 * passed through the final-answer chunker. Extra tables become code blocks so
 * a streaming patch cannot freeze the card; final delivery still uses cards
 * split at table boundaries and therefore keeps all tables native. */
export function constrainCoreCardTables<T extends Record<string, unknown>>(card: T): T {
  if (channelProfile() === "gateway") return card;
  const priorityTableCount = (() => {
    let count = 0;
    const inspect = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(inspect);
        return;
      }
      if (!value || typeof value !== "object") {
        return;
      }
      const record = value as Record<string, unknown>;
      if (
        record.tag === "markdown"
        && typeof record.content === "string"
        && typeof record.element_id === "string"
        && /^md_\d+$/.test(record.element_id)
      ) {
        count += countCoreMarkdownTables(record.content);
      }
      Object.values(record).forEach(inspect);
    };
    inspect(card);
    return count;
  })();
  let priorityRemaining = Math.min(priorityTableCount, CORE_CARD_TABLE_MAX);
  let secondaryRemaining = CORE_CARD_TABLE_MAX - priorityRemaining;
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(visit);
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    const record = value as Record<string, unknown>;
    if (record.tag === "markdown" && typeof record.content === "string") {
      const priority = typeof record.element_id === "string" && /^md_\d+$/.test(record.element_id);
      const constrained = constrainMarkdownTables(
        record.content,
        priority ? priorityRemaining : secondaryRemaining,
      );
      if (priority) {
        priorityRemaining -= constrained.retained;
      } else {
        secondaryRemaining -= constrained.retained;
      }
      return { ...record, content: capConstrainedMarkdown(constrained.markdown) };
    }
    return Object.fromEntries(Object.entries(record).map(([key, nested]) => [key, visit(nested)]));
  };
  return visit(card) as T;
}

// The dual answer-element budget, mirroring the rule finalize's answerFitsCard
// check documents: an answer element is capped in chars (LARK_CARD_ANSWER_MAX)
// AND bytes (ELEMENT_CONTENT_MAX_BYTES). Every rolling/spill decision must test
// BOTH axes — keying on chars alone would let byte-dense content hit the byte
// cap first and freeze the preview until the char cap caught up.
export function exceedsCardAnswerBudget(cleaned: string): boolean {
  if (channelProfile() === "gateway") return false;
  return cleaned.length > CORE_CARD_ANSWER_MAX
    || Buffer.byteLength(cleaned, "utf8") > ELEMENT_CONTENT_MAX_BYTES;
}

function streamTextElementId(index: number): string {
  return `md_${index}`;
}

function matchingStreamAnswerId(state: CoreRunState, answer: string, locale: Locale): string | undefined {
  // The App keys card elements by ID. Retain a matching streamed answer when
  // the process panels fold, instead of unmounting thousands of parsed nodes
  // and showing raw Markdown while the same document is parsed again.
  let index = 0, matched: string | undefined;
  for (const group of groupBlocks(state.blocks)) {
    if (group.kind !== "text") continue;
    const text = cleanCardText(group.content, locale, { streaming: true, sources: state.webSources });
    if (!text) continue;
    if (answer.startsWith(text)) matched = streamTextElementId(index);
    index++;
  }
  return matched;
}

// Rolling-tail live preview: once a streamed text group outgrows the answer
// budget, its element stops being a frozen prefix (which made hours-long turns
// look stuck) and instead always shows the MOST RECENT slice of the narration,
// prefixed with an omission notice. Only the FINAL answer is re-delivered in
// full at finalize (continuation cards / a Doc); a mid-turn narration group
// ends up truncated in the finished card's process panel — so the notice only
// says the earlier chars are omitted, never promising full delivery later.
const LARK_STREAM_TAIL_TARGET = 4000;

export function rollingTailContent(cleaned: string, locale: Locale = "zh"): string {
  let start = Math.max(0, cleaned.length - LARK_STREAM_TAIL_TARGET);
  // Prefer starting at a line boundary so the tail doesn't open mid-word, as
  // long as that doesn't eat most of the window.
  const newline = cleaned.indexOf("\n", start);
  if (newline >= 0 && newline < cleaned.length - 200) {
    start = newline + 1;
  }
  let tail = cleaned.slice(start);
  // Fence parity: if the cut fell inside a ``` block (odd fence count in the
  // dropped prefix), reopen it so the tail renders as code; if the tail itself
  // ends with an open fence (writer mid-code), close it for this tick.
  const prefixFences = (cleaned.slice(0, start).match(/```/g) ?? []).length;
  if (prefixFences % 2 === 1) {
    tail = "```\n" + tail;
  }
  if (((tail.match(/```/g) ?? []).length) % 2 === 1) {
    tail = tail + "\n```";
  }
  const notice = hostT(locale, "_…实时预览仅显示最新输出（前 {0} 字已省略）…_", start);
  return truncateBytes(truncate(`${notice}\n\n${tail}`, CORE_CARD_ANSWER_MAX), ELEMENT_CONTENT_MAX_BYTES);
}

/**
 * The run card's live streaming text element: the LAST block group while the
 * turn is running, only when that group is text (a trailing tool group means
 * new deltas will open a NEW text element, so there is nothing live to stream
 * into). Content goes through the exact same truncation as markdownElement so
 * an element-level update and a full-card patch always agree byte-for-byte.
 */
export function liveRunCardStreamElement(
  state: CoreRunState,
  locale: Locale = "zh",
): { elementId: string; content: string; rolling: boolean } | null {
  if (state.status !== "running") {
    return null;
  }
  const groups = [...groupBlocks(state.blocks)];
  const last = groups[groups.length - 1];
  if (!last || last.kind !== "text") {
    return null;
  }
  let textIndex = -1;
  for (const group of groups) {
    if (group.kind === "text" && cleanCardText(group.content, locale, { streaming: true, sources: state.webSources })) {
      textIndex += 1;
    }
  }
  const cleaned = cleanCardText(last.content, locale, { streaming: true, sources: state.webSources });
  if (!cleaned || textIndex < 0) {
    return null;
  }
  // Rolling keys on the dual budget (chars AND bytes) — the char cap alone
  // would let byte-dense content hit ELEMENT_CONTENT_MAX_BYTES first, and the
  // monotonic guard would then freeze the byte-truncated preview until the
  // char count also crossed the cap.
  const rolling = exceedsCardAnswerBudget(cleaned);
  const rawContent = rolling
    ? rollingTailContent(cleaned, locale)
    : truncateBytes(cleaned, ELEMENT_CONTENT_MAX_BYTES);
  const renderedCard = renderCoreRunCard(state, locale) as {
    body?: { elements?: Array<Record<string, unknown>> };
  };
  const renderedContent = renderedCard.body?.elements?.find(
    (element) => element.element_id === streamTextElementId(textIndex),
  )?.content;
  const content = typeof renderedContent === "string" ? renderedContent : rawContent;
  return {
    elementId: streamTextElementId(textIndex),
    content,
    // Table limiting rewrites the live element in place, so it needs the same
    // replacement semantics/cadence as a rolling tail rather than the normal
    // append-only monotonic guard.
    rolling: rolling || content !== rawContent,
  };
}

/**
 * Trim streaming text to the last "safe" markdown boundary so a half-open
 * code fence or a mid-sentence fragment is never rendered by the typewriter:
 * cut inside an unclosed ``` fence back to before the fence, then cut at the
 * last newline / sentence-ending punctuation. When no boundary exists yet,
 * flush anyway once enough text has accumulated (long unpunctuated runs must
 * not stall the stream forever).
 */
export function trimToStreamSafeBoundary(text: string, forceFlushChars = 48): string {
  let candidate = text;
  const fenceCount = (candidate.match(/```/g) ?? []).length;
  const fenceOpen = fenceCount % 2 === 1;
  if (fenceOpen) {
    candidate = candidate.slice(0, candidate.lastIndexOf("```"));
  }
  let boundary = -1;
  for (let i = candidate.length - 1; i >= 0; i -= 1) {
    if ("\n。！？；…!?.;".includes(candidate[i])) {
      boundary = i;
      break;
    }
  }
  if (boundary >= 0) {
    return candidate.slice(0, boundary + 1);
  }
  // No boundary at all: force-flush long runs, but never while a fence is open
  // (flushing would expose the raw half-open fence).
  if (!fenceOpen && candidate.length >= forceFlushChars) {
    return candidate;
  }
  return "";
}

const LOW_INFORMATION_TERMINAL_TEXTS = new Set([
  "在跑了",
  "已经在跑了",
  "正在跑",
  "还在跑",
  "任务在跑了",
  "任务正在跑",
  "处理中",
  "正在处理",
  "还在处理",
  "我在处理",
  "我正在处理",
  "正在执行",
  "执行中",
  "运行中",
  "running",
  "still running",
  "it is running",
  "it's running",
  "in progress",
  "working on it",
]);
const SUBSTANTIVE_FINAL_FALLBACK_MIN_CHARS = 24;

function normalizedTerminalText(text: string): string {
  return cleanCardText(text)
    .trim()
    .toLowerCase()
    .replace(/[\s。.!！?？…]+$/gu, "")
    .replace(/\s+/gu, " ");
}

function isLowInformationTerminalText(text: string): boolean {
  return LOW_INFORMATION_TERMINAL_TEXTS.has(normalizedTerminalText(text));
}

/**
 * A terminal reply that carries a delivery directive is never low-information,
 * whatever its prose says. normalizedTerminalText strips send tags before the
 * set lookup, so "在跑了。[send-image:…]" classified as a placeholder and the
 * promotion replaced the WHOLE result — the tag included — so the file was
 * never delivered and no ledger row existed to redeliver it.
 */
function carriesDeliveryDirective(text: string): boolean {
  if (/\[send-(?:file|image):/u.test(text) || /```file:[^\n`]+\n/u.test(text)) {
    return true;
  }

  return extractCoreToolTagMatches(text).some((match) => {
    try {
      return isCoreSendToolName(parseCoreToolTagPayload(match.payload).name);
    } catch {
      return false;
    }
  });
}

function lastSubstantiveAssistantText(state: CoreRunState): string {
  const firstEligibleBlock = state.finalAnswerBlockStart ?? 0;
  for (let index = state.blocks.length - 1; index >= firstEligibleBlock; index -= 1) {
    const block = state.blocks[index];
    if (block?.kind !== "text") {
      continue;
    }
    const cleaned = cleanCardText(block.content, "zh", { sources: state.webSources }).trim();
    if (
      Array.from(cleaned).length >= SUBSTANTIVE_FINAL_FALLBACK_MIN_CHARS
      && !isLowInformationTerminalText(cleaned)
    ) {
      return block.content;
    }
  }
  return "";
}

/**
 * The canonical final answer. A few engines occasionally finish with a bare
 * lifecycle placeholder after already streaming the useful answer; prefer that
 * earlier user-visible assistant text, but never reasoning or tool output.
 */
function finalAnswerText(state: CoreRunState): string {
  if (state.resultText.trim()) {
    if (isLowInformationTerminalText(state.resultText) && !carriesDeliveryDirective(state.resultText)) {
      const fallback = lastSubstantiveAssistantText(state);
      if (fallback) {
        return fallback;
      }
    }
    return state.resultText;
  }
  const lastText = [...state.blocks].reverse().find(
    (block): block is Extract<CoreRunBlock, { kind: "text" }> => block.kind === "text" && block.content.trim().length > 0,
  );
  return lastText?.content ?? "";
}

/** Resolve a terminal result against assistant text emitted in the current attempt. */
export function resolveCoreFinalAnswerText(
  state: CoreRunState,
  resultText: string,
  blockStartIndex = 0,
): string {
  return finalAnswerText({
    ...state,
    resultText,
    finalAnswerBlockStart: blockStartIndex,
  });
}

/**
 * A standalone notification card for an out-of-band background-task completion —
 * a `task_notification` that arrives AFTER its originating turn's run card has
 * already finalized, so there is no live card to render into. Header + cleaned
 * markdown body in one card, matching the bot's card-based UX instead of a bare
 * plain-text message. Returns null when the body is empty or too large for a
 * single card element, so the caller keeps the chunked plain-text path and a
 * long notification is never truncated.
 */
// A fenced ```file:name\n…``` block is a "deliver this as a file" directive,
// not card prose: cleanCardText doesn't strip it (it would render as a raw code
// block), and the plain-text path delivers it correctly. Cards decline such
// bodies so the block can't be both attached AND echoed in a card.
export function hasCoreFileBlockDirective(text: string): boolean {
  return /```file:[^\n`]+\n[\s\S]*?```/.test(text);
}

export function renderCoreNotificationCard(
  headerText: string,
  bodyText: string,
  locale: Locale = "zh",
  background?: { origin: "bound" | "unattributed"; context: string; status?: string },
  profile: ChannelProfile = channelProfile(),
): Record<string, unknown> | null {
  if (profile !== channelProfile()) return withChannelProfile(profile, () => renderCoreNotificationCard(headerText, bodyText, locale, background));
  if (hasCoreFileBlockDirective(bodyText)) {
    return null;
  }
  const cleaned = cleanCardText(bodyText, locale);
  if (!cleaned) {
    return null;
  }
  if (exceedsCardAnswerBudget(cleaned)) {
    return null;
  }
  if (channelProfile() !== "gateway" && countCoreMarkdownTables(cleaned) > CORE_CARD_TABLE_MAX) {
    return null;
  }
  const status = background?.status?.trim().toLowerCase();
  const backgroundStatus = ["done", "completed", "success", "succeeded"].includes(status ?? "") ? "done"
    : ["failed", "error"].includes(status ?? "") ? "error"
    : ["interrupted", "stopped", "cancelled", "canceled", "aborted", "killed"].includes(status ?? "") ? "stopped"
    : ["running", "in_progress"].includes(status ?? "") ? "running" : "unknown";
  return {
    schema: "2.0",
    ...(background && channelProfile() === "gateway" ? { appBackgroundTask: { version: 1, origin: background.origin, status: backgroundStatus } } : {}),
    config: { update_multi: true, summary: { content: headerText } },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements: [
        markdownElement(`**${headerText}**`),
        ...(background ? [{ ...markdownElement(background.context), element_id: "background_context" }] : []),
        markdownElement(cleaned),
      ],
    },
  };
}

/**
 * A single collapsed panel summarizing a finished turn's process — thinking,
 * intermediate narration, and tool calls in order. The final answer is shown
 * above the panel, so the matching text block is skipped here (no duplication);
 * any earlier narration is preserved (foldable) rather than dropped.
 */
function condensedProcessPanel(
  state: CoreRunState,
  labels: ReturnType<typeof runCardLabels>,
  locale: Locale,
): Record<string, unknown> | undefined {
  const answer = cleanCardText(finalAnswerText(state), locale, { sources: state.webSources }).trim();
  const parts: string[] = [];
  if (state.reasoning.content.trim()) {
    parts.push(`🧠 ${truncate(state.reasoning.content.trim(), 600)}`);
  }
  let toolCount = 0;
  const answerBlocks = answerClosingBlocks(state, answer, locale);
  const finalTextBlockIndex = answerBlocks.size ? -1 : findFinalAnswerBlockIndex(state, answer, locale);
  for (const [blockIndex, block] of state.blocks.entries()) {
    if (block.kind === "tool") {
      // TodoWrite shows as the dedicated plan panel, not in the process list.
      if (block.tool.toolName === "TodoWrite") {
        continue;
      }
      toolCount += 1;
      parts.push(`- ${toolHeaderText(block.tool)}`);
      continue;
    }
    if (answerBlocks.has(blockIndex)) {
      continue;
    }
    const text = cleanCardText(block.content, locale, { sources: state.webSources }).trim();
    if (!text) {
      continue;
    }
    // The streamed block can be only a prefix of resultText when the terminal
    // result arrives after the last card patch. Strip that overlap from the
    // final text block while preserving narration that preceded it.
    if (blockIndex === finalTextBlockIndex) {
      const processText = stripFinalAnswerOverlap(text, answer);
      if (processText) {
        parts.push(truncate(processText, 400));
      }
      continue;
    }
    parts.push(truncate(text, 400));
  }
  if (parts.length === 0) {
    return undefined;
  }
  const title = toolCount > 0 ? `${labels.process} · ${labels.processSteps(toolCount)}` : labels.process;
  let body = parts.join("\n\n");
  if (channelProfile() === "gateway" && state.nativeRun && body.length > PROCESS_PANEL_MAX) {
    // Native details retain the complete bounded journal. Quoted/older cards
    // must not imply that a silent prefix truncation is the whole process.
    const notice = (shown: number) => state.nativeRun!.truncated
      ? hostT(locale, "最近的过程摘要（{0}/{1} 项）；其余已保留记录请在原消息的“运行过程”中查看。本次过程记录已达采集上限。", shown, parts.length)
      : hostT(locale, "最近的过程摘要（{0}/{1} 项）；其余已保留记录请在原消息的“运行过程”中查看。", shown, parts.length);
    const budget = PROCESS_PANEL_MAX - notice(parts.length).length - 2;
    const recent: string[] = [];
    let length = 0;
    for (const part of [...parts].reverse()) {
      const size = part.length + (recent.length ? 2 : 0);
      if (length + size > budget) break;
      recent.unshift(part); length += size;
    }
    body = `${notice(Math.max(1, recent.length))}\n\n${recent.length ? recent.join("\n\n") : truncate(parts.at(-1)!, budget - 1)}`;
  }
  return collapsiblePanel({
    title,
    expanded: false,
    color: "grey",
    body: truncate(body, PROCESS_PANEL_MAX),
  });
}

/**
 * The text blocks the answer ends with, whole. An engine may give every sentence of the turn as its reply (Kimi
 * joins the sentence before the tools and the text after them), so the answer can be more than the closing block.
 * Read from the end, paragraph by paragraph, and stop at the first block the answer does not end with: a sentence
 * the answer does not contain stays in the process. Empty when the closing block is not complete in the answer
 * (streamed in part); `findFinalAnswerBlockIndex` handles that case.
 */
function answerClosingBlocks(state: CoreRunState, answer: string, locale: Locale): Set<number> {
  const covered = new Set<number>();
  let rest = answer;
  for (let index = state.blocks.length - 1; index >= 0 && rest; index -= 1) {
    const block = state.blocks[index];
    if (block?.kind !== "text") {
      continue;
    }
    const text = cleanCardText(block.content, locale, { sources: state.webSources }).trim();
    if (!text) {
      continue;
    }
    const before = rest.endsWith(text) ? rest.slice(0, rest.length - text.length) : undefined;
    if (before === undefined || before && !/\s$/.test(before)) {
      break;
    }
    covered.add(index);
    rest = before.trimEnd();
  }
  return covered;
}

function findFinalAnswerBlockIndex(state: CoreRunState, answer: string, locale: Locale): number {
  const { blocks } = state;
  if (!answer) {
    return -1;
  }
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (block?.kind !== "text") {
      continue;
    }
    const text = cleanCardText(block.content, locale, { sources: state.webSources }).trim();
    if (text && finalAnswerOverlapLength(text, answer) > 0) {
      return index;
    }
  }
  return -1;
}

function stripFinalAnswerOverlap(text: string, answer: string): string {
  const overlap = finalAnswerOverlapLength(text, answer);
  return overlap > 0 ? text.slice(0, text.length - overlap).trim() : text;
}

function finalAnswerOverlapLength(text: string, answer: string): number {
  if (!text || !answer) {
    return 0;
  }
  if (answer.startsWith(text)) {
    return text.length;
  }
  const maxOverlap = Math.min(text.length, answer.length);
  for (let length = maxOverlap; length > 0; length -= 1) {
    if (text.endsWith(answer.slice(0, length))) {
      // Short incidental word matches are common in narration. Exact answers
      // are safe at any length; partial overlaps need enough signal.
      if (length === answer.length || length >= Math.min(24, answer.length)) {
        return length;
      }
    }
  }
  return 0;
}

/**
 * A minimal terminal card: status + final answer (+ terminal marker), with no
 * tool/reasoning history. The full run card can grow past Feishu's card-patch
 * size limit on long, tool-heavy turns, which makes every updateCard fail and
 * leaves the card frozen in its "running" state. This compact variant stays
 * small enough to always patch, so finalization (done/error/interrupted) is
 * guaranteed to land and the card never stays spinning.
 */
export function renderCoreRunCardCompact(state: CoreRunState, locale: Locale = "zh"): Record<string, unknown> {
  const labels = runCardLabels(locale);
  const elements: unknown[] = [
    markdownElement(`**${runCardStatusLabel(state.status, labels, state.goalTurnEnded)}**`),
  ];

  // Goal banner: when this run is an autonomous /goal pursuit, show the
  // objective up top so the card reads as "goal mode" (parity with Codex /goal),
  // not just a normal reply. Persists across running → done/interrupted.
  if (state.goalObjective && state.goalObjective.trim()) {
    elements.push(markdownElement(
      hostT(locale, "🎯 **目标:** {0}", truncate(state.goalObjective.trim(), 120)),
      "run_goal_banner",
    ));
  }
  const answer = cleanCardText(finalAnswerText(state), locale, { streaming: state.status === "running", sources: state.webSources });
  if (answer) {
    // Degrade commonly hits MID-RUN on exactly the long, tool-heavy turns the
    // rolling tail shipped for (their full card breaches Feishu's 30KB
    // whole-card limit) — so a running compact card keeps the rolling-tail
    // preview past the answer budget instead of re-freezing on a truncated
    // prefix. Terminal legacy compact cards keep the plain truncated answer.
    elements.push(markdownElement(
      // The native journal carries process details separately, but its summary
      // does not carry the answer. Compact fallback must retain the full native
      // answer or a successful patch would silently discard the visible tail.
      state.nativeRun ? answer : state.status === "running" && exceedsCardAnswerBudget(answer)
        ? rollingTailContent(answer, locale)
        : truncate(answer, COMPACT_ANSWER_MAX),
    ));
  }

  if (state.status === "interrupted") {
    elements.push(noteElement(`_⏹ ${labels.interrupted}_`));
  } else if (state.status === "idle_timeout") {
    elements.push(noteElement(`_⏱ ${labels.idleTimeout(state.idleTimeoutMinutes ?? 0)}_`));
  } else if (
    (state.status === "error" || state.status === "partial" || state.status === "delivery_error")
    && state.errorText.trim()
  ) {
    const prefix = state.status === "partial" ? `${labels.partialWarning}\n\n` : "";
    elements.push(markdownElement(`⚠️ ${truncate(prefix + state.errorText.trim(), 600)}`));
  } else if (state.status === "done" && !answer && !state.nativeRun?.continuedInMessageId) {
    elements.push(markdownElement(`_${labels.empty}_`, "run_empty_answer"));
  }

  if (state.status === "running") {
    // Same Stop element the full card carries: degrading a long turn must not
    // take away the operator's only in-card way to stop it.
    elements.push({ tag: "hr" });
    elements.push(stopButtonElement(state, labels));
  }

  return constrainCoreCardTables({
    ...(state.nativeRun ? { appRun: { summary: summarizeRun(state.nativeRun, state.status), ...(state.status === "done" && state.goalTurnEnded ? { goalTurnEnded: true } : {}), entries: state.nativeRun.entries } } : {}),
    schema: "2.0",
    config: {
      streaming_mode: false,
      update_multi: true,
      summary: { content: cardSummary(state, locale) },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements,
    },
  });
}

/**
 * The smallest possible terminal card: just the status (+ a note that the full
 * reply was sent as a separate message). It carries no answer/tool body, so it
 * is guaranteed to fit Feishu's element limit. finalize uses it as the last card
 * resort so the card can ALWAYS leave the "running" state, even when the full
 * and compact renders are both rejected (ErrCode 11310, element too large).
 */
export function renderCoreRunCardMinimal(state: CoreRunState, locale: Locale = "zh"): Record<string, unknown> {
  const labels = runCardLabels(locale);
  const elements: unknown[] = [markdownElement(`**${runCardStatusLabel(state.status, labels, state.goalTurnEnded)}**`)];
  if (state.status === "interrupted") {
    elements.push(noteElement(`_⏹ ${labels.interrupted}_`));
  } else if (state.status === "idle_timeout") {
    elements.push(noteElement(`_⏱ ${labels.idleTimeout(state.idleTimeoutMinutes ?? 0)}_`));
  } else if (
    (state.status === "error" || state.status === "partial" || state.status === "delivery_error")
    && state.errorText.trim()
  ) {
    const prefix = state.status === "partial" ? `${labels.partialWarning}\n\n` : "";
    elements.push(markdownElement(`⚠️ ${truncate(prefix + state.errorText.trim(), 400)}`));
  } else if (state.status === "delivering") {
    elements.push(noteElement(hostT(locale, "_完整回复正在下方交付。_"), "run_delivery_notice"));
  } else {
    elements.push(noteElement(hostT(locale, "_完整回复见下方消息。_"), "run_delivery_notice"));
  }
  return {
    ...(state.nativeRun ? { appRun: { summary: summarizeRun(state.nativeRun, state.status), ...(state.status === "done" && state.goalTurnEnded ? { goalTurnEnded: true } : {}), entries: state.nativeRun.entries } } : {}),
    schema: "2.0",
    config: {
      streaming_mode: false,
      update_multi: true,
      summary: { content: cardSummary(state, locale) },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements,
    },
  };
}

/**
 * A standalone card for a fired `notify` cron reminder. Deliberately simple
 * (heading + body) — a reminder is a one-shot push, not a run. The card's
 * `summary` carries the reminder text so the phone notification preview stays
 * meaningful: Feishu shows the summary, not the card body, in the push. Each
 * fire sends its own card (separate, never batched), so notifications are
 * preserved exactly as with the plain-text path.
 */
export function renderCoreReminderCard(body: string, locale: Locale = "zh"): Record<string, unknown> {
  const heading = hostT(locale, "⏰ 提醒");
  const text = body.trim() || hostT(locale, "（提醒）");
  return constrainCoreCardTables({
    schema: "2.0",
    config: {
      streaming_mode: false,
      update_multi: true,
      summary: { content: truncate(`⏰ ${text}`, 100) },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements: [
        markdownElement(`**${heading}**`),
        markdownElement(truncate(text, CORE_CARD_ANSWER_MAX)),
      ],
    },
  });
}

type ToolGroup = { kind: "tools"; tools: CoreToolEntry[] };
type TextGroup = { kind: "text"; content: string };

function* groupBlocks(blocks: CoreRunBlock[]): Generator<ToolGroup | TextGroup> {
  let toolBuf: CoreToolEntry[] = [];
  for (const block of blocks) {
    if (block.kind === "tool") {
      // TodoWrite is surfaced as the dedicated plan panel, not the tool list.
      if (block.tool.toolName === "TodoWrite") {
        continue;
      }
      toolBuf.push(block.tool);
      continue;
    }
    if (toolBuf.length > 0) {
      yield { kind: "tools", tools: toolBuf };
      toolBuf = [];
    }
    yield { kind: "text", content: block.content };
  }
  if (toolBuf.length > 0) {
    yield { kind: "tools", tools: toolBuf };
  }
}

function renderToolGroup(
  tools: CoreToolEntry[],
  finalized: boolean,
  labels: ReturnType<typeof runCardLabels>,
): Record<string, unknown>[] {
  if (tools.length === 0) {
    return [];
  }
  if (tools.length < COLLAPSE_TOOL_THRESHOLD) {
    return tools.map((tool) => toolPanel(tool, !finalized && tool.status === "running", labels));
  }
  if (finalized) {
    return [collapsedToolSummary(tools, labels)];
  }
  const prior = tools.slice(0, -1);
  const latest = tools[tools.length - 1]!;
  const out: Record<string, unknown>[] = [];
  if (prior.length > 0) {
    out.push(collapsedToolSummary(prior, labels));
  }
  out.push(toolPanel(latest, latest.status === "running", labels));
  return out;
}

function toolPanel(
  tool: CoreToolEntry,
  expanded: boolean,
  labels: ReturnType<typeof runCardLabels>,
): Record<string, unknown> {
  return collapsiblePanel({
    title: toolHeaderText(tool),
    expanded,
    color: tool.status === "error" ? "red" : "blue",
    body: toolBodyMd(tool, labels) || `_${labels.noOutput}_`,
  });
}

function collapsedToolSummary(
  tools: CoreToolEntry[],
  labels: ReturnType<typeof runCardLabels>,
): Record<string, unknown> {
  const lines = tools.map((tool) => `- ${toolHeaderText(tool)}`).join("\n");
  return collapsiblePanel({
    title: `${labels.tools} (${tools.length})`,
    expanded: false,
    color: "blue",
    body: lines,
  });
}

function toolHeaderText(tool: CoreToolEntry): string {
  const icon = tool.status === "done" ? "✅" : tool.status === "error" ? "❌" : "⏳";
  const display = formatToolName(tool.toolName);
  const summary = summarizeToolInput(tool.toolName, tool.toolInput);
  return summary ? `${icon} **${display}** — ${summary}` : `${icon} **${display}**`;
}

/** MCP tools arrive as `mcp__server__tool`; show them as a readable "🔌 server · tool". */
function formatToolName(name: string): string {
  if (!name.startsWith("mcp__")) {
    return name;
  }
  const rest = name.slice("mcp__".length);
  const sep = rest.indexOf("__");
  if (sep > 0) {
    const server = rest.slice(0, sep).replace(/_/g, " ");
    const tool = rest.slice(sep + 2);
    return `🔌 ${server} · ${tool}`;
  }
  return `🔌 ${rest.replace(/__/g, " · ")}`;
}

function toolBodyMd(tool: CoreToolEntry, labels: ReturnType<typeof runCardLabels>): string {
  // TodoWrite is Claude's plan/checklist — render it as ☐/✅ items, not a raw
  // JSON dump or a useless "todos updated" output.
  if (tool.toolName === "TodoWrite") {
    return renderTodoList(tool.toolInput) || `_${labels.noOutput}_`;
  }
  const parts: string[] = [];
  const inputMd = renderToolInput(tool);
  if (inputMd) {
    parts.push(inputMd);
  }
  if (tool.output && tool.output.trim()) {
    const out = truncate(tool.output, TOOL_OUTPUT_MAX);
    // Annotate the output with its line count (computed from the full output,
    // so it stays accurate even when the shown block is truncated).
    const lineCount = tool.output.replace(/\n+$/, "").split("\n").length;
    const meta = lineCount > 1 ? ` · ${labels.outputLines(lineCount)}` : "";
    parts.push(tool.status === "error"
      ? `**Error**${meta}\n\`\`\`\n${out}\n\`\`\``
      : `**Output**${meta}\n\`\`\`\n${out}\n\`\`\``);
  } else if (tool.status === "running") {
    parts.push(`_${labels.toolRunning}_`);
  }
  const body = parts.join("\n\n");
  if (body.length <= TOOL_BODY_TOTAL_MAX) {
    return body;
  }
  return `${body.slice(0, TOOL_BODY_TOTAL_MAX)}…`;
}

/** The dedicated plan panel showing the latest TodoWrite/Codex plan (always visible). */
function todoPlanPanel(
  state: CoreRunState,
  labels: ReturnType<typeof runCardLabels>,
  expanded: boolean,
): Record<string, unknown> | undefined {
  if (state.plan === undefined) {
    return undefined;
  }
  const list = renderTodoList(state.plan);
  if (!list) {
    return undefined;
  }
  const todos = state.plan && typeof state.plan === "object" && Array.isArray((state.plan as Record<string, unknown>).todos)
    ? (state.plan as Record<string, unknown>).todos as unknown[]
    : [];
  const done = todos.filter((todo) => todo && typeof todo === "object" && (todo as Record<string, unknown>).status === "completed").length;
  return collapsiblePanel({
    title: `${labels.plan} · ${done}/${todos.length}`,
    expanded,
    color: "grey",
    body: list,
  });
}

/** Render a TodoWrite todo list as a checklist (read-only display of Claude's plan). */
function renderTodoList(input: unknown): string {
  if (!input || typeof input !== "object") {
    return "";
  }
  const raw = (input as Record<string, unknown>).todos;
  const todos = Array.isArray(raw) ? raw : [];
  const lines = todos
    .map((entry) => {
      const todo = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
      const status = typeof todo.status === "string" ? todo.status : "pending";
      const content = typeof todo.content === "string" ? todo.content.trim() : "";
      const active = typeof todo.activeForm === "string" ? todo.activeForm.trim() : "";
      if (!content && !active) {
        return "";
      }
      if (status === "completed") {
        return `✅ ${content || active}`;
      }
      if (status === "in_progress") {
        return `🔄 **${active || content}**`;
      }
      return `⬜ ${content || active}`;
    })
    .filter((line) => line.length > 0);
  return lines.join("\n");
}

function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== "object") {
    return "";
  }
  const rec = input as Record<string, unknown>;
  const pick = (key: string, max = TOOL_HEADER_SUMMARY_MAX): string => {
    const value = rec[key];
    if (typeof value !== "string") {
      return "";
    }
    const oneLine = value.replace(/\s+/g, " ").trim();
    return truncate(oneLine, max);
  };
  switch (name) {
    case "CodexAgent": {
      const count = Array.isArray(rec.receiverThreadIds) ? rec.receiverThreadIds.length : 0;
      return [pick("action"), count ? `×${count}` : ""].filter(Boolean).join(" ");
    }
    case "Bash":
      return pick("command");
    case "Read":
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return shortenPath(pick("file_path"));
    case "Grep": {
      const pattern = pick("pattern", 40);
      const path = pick("path", 30);
      return path ? `${pattern} in ${shortenPath(path)}` : pattern;
    }
    case "Glob":
      return pick("pattern");
    case "WebFetch":
      return pick("url");
    case "WebSearch":
      return pick("query", 60);
    case "Agent":
    case "Task":
      return pick("description") || pick("subagent_type");
    case "TodoWrite": {
      const todos = Array.isArray(rec.todos) ? rec.todos as unknown[] : [];
      const done = todos.filter((todo) => todo && typeof todo === "object" && (todo as Record<string, unknown>).status === "completed").length;
      return todos.length > 0 ? `${done}/${todos.length}` : "";
    }
    default:
      return pick("command") || pick("file_path") || pick("path") || pick("query");
  }
}

function renderToolInput(tool: CoreToolEntry): string {
  const input = tool.toolInput;
  if (!input || typeof input !== "object") {
    return "";
  }
  const rec = input as Record<string, unknown>;
  const str = (key: string): string => (typeof rec[key] === "string" ? (rec[key] as string) : "");
  switch (tool.toolName) {
    case "Bash": {
      const cmd = str("command");
      return cmd ? `**Command**\n\`\`\`bash\n${truncate(cmd, TOOL_INPUT_FIELD_MAX)}\n\`\`\`` : "";
    }
    case "Read":
    case "Edit":
    case "Write":
    case "NotebookEdit": {
      const fp = str("file_path");
      return fp ? `**File** \`${shortenPath(fp)}\`` : "";
    }
    case "Grep": {
      const lines: string[] = [];
      if (str("pattern")) lines.push(`**Pattern** \`${str("pattern")}\``);
      if (str("path")) lines.push(`**Path** \`${shortenPath(str("path"))}\``);
      return lines.join("\n");
    }
    case "WebFetch":
      return str("url") ? `**URL** ${str("url")}` : "";
    case "WebSearch":
      return str("query") ? `**Query** \`${truncate(str("query"), TOOL_INPUT_FIELD_MAX)}\`` : "";
    default:
      return "";
  }
}

// agy ends the reply of a finished native /goal with this comment. The App's Markdown does not show it, but
// previews, notifications and a reply read by another Bot are plain text.
const AGY_GOAL_MARKER_AT_END = /\s*<!--\s*GOAL_COMPLETE\s*-->\s*$/;

export function cleanCardText(
  content: string,
  locale: Locale = "zh",
  options: CodexWebCitationOptions = {},
): string {
  const stripped = stripInvalidDeliveryPseudoTags(
    stripCronAddTags(stripCoreToolTags(stripDeliveryTags(content))),
  ).replace(AGY_GOAL_MARKER_AT_END, "");
  const text = renderCodexWebCitations(renderCodexFileCitations(stripped, locale, options), locale, options);
  // The App supports real headings and math. Feishu's compatibility downgrade
  // must not erase their semantics before the shared Markdown reader sees them.
  return normalizeCoreMarkdown(text, channelProfile() === "gateway").trim();
}

const LARK_INLINE_MATH_SYMBOLS: Readonly<Record<string, string>> = {
  rightarrow: "→",
  Rightarrow: "⇒",
  leftarrow: "←",
  Leftarrow: "⇐",
  leftrightarrow: "↔",
  Leftrightarrow: "⇔",
  to: "→",
  div: "÷",
  times: "×",
  cdot: "·",
  approx: "≈",
  sim: "∼",
  neq: "≠",
  ne: "≠",
  le: "≤",
  leq: "≤",
  ge: "≥",
  geq: "≥",
  pm: "±",
  infty: "∞",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  tau: "τ",
  phi: "φ",
  omega: "ω",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Pi: "Π",
  Sigma: "Σ",
  Phi: "Φ",
  Omega: "Ω",
  delta: "δ",
  sum: "∑",
  prod: "∏",
  int: "∫",
};

const LARK_INLINE_MATH_COMMAND_RE = new RegExp(
  `\\\\(${Object.keys(LARK_INLINE_MATH_SYMBOLS).sort((left, right) => right.length - left.length).join("|")})(?![A-Za-z])`,
  "g",
);

const LARK_SUPPORTED_MATH_COMMANDS = new Set([
  ...Object.keys(LARK_INLINE_MATH_SYMBOLS),
  "text",
  "textrm",
  "mathrm",
  "operatorname",
  "mathit",
  "mathbf",
  "textbf",
  "boldsymbol",
  "boxed",
  "overline",
  "underline",
  "frac",
  "sqrt",
  "left",
  "right",
]);

function canNormalizeCoreMath(body: string, requireCommand = false): boolean {
  // A paired-dollar match can span currency around a Windows path. Treating
  // path components as TeX commands corrupts both the path and dollar values.
  if (/[A-Za-z]:\\/.test(body)) {
    return false;
  }
  const commands = [...body.matchAll(/\\([A-Za-z]+)(?![A-Za-z])/g)].map((match) => match[1]!);
  if (commands.some((command) => !LARK_SUPPORTED_MATH_COMMANDS.has(command))) {
    return false;
  }
  if (commands.length > 0) {
    return true;
  }
  if (requireCommand) {
    return false;
  }
  // Preserve escaped prose citations such as `\[1\]`; bracketed arithmetic
  // without TeX commands still has an operator and remains readable.
  return /(?:[=<>+*/^_]|[×÷≈≤≥→←±∞√])/.test(body);
}

function normalizeCoreMathBody(body: string): string {
  let output = body;

  // Unwrap the subset agents commonly use for units and emphasis. Iterate so
  // nested forms such as `\mathbf{15.4 \text{万元/吨}}` become valid Markdown.
  for (let pass = 0; pass < 8; pass += 1) {
    const previous = output;
    output = output
      .replace(/\\(?:text|textrm|mathrm|operatorname|mathit)\s*\{([^{}]*)\}/g, "$1")
      .replace(/\\(?:mathbf|textbf|boldsymbol)\s*\{([^{}]*)\}/g, "**$1**")
      .replace(/\\(?:boxed|overline|underline)\s*\{([^{}]*)\}/g, "$1")
      .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "($1)/($2)")
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, "√($1)");
    if (output === previous) break;
  }

  output = output
    .replace(/\\(?:left|right)\b/g, "")
    .replace(LARK_INLINE_MATH_COMMAND_RE, (_match, command: string) => (
      LARK_INLINE_MATH_SYMBOLS[command] ?? command
    ))
    .replace(/\\[,;:!]\s*/g, " ")
    .replace(/\\([%#$&_{}])/g, "$1")
    .replace(/([_^])\{([^{}]+)\}/g, (_match, marker: string, value: string) => (
      value.length === 1 ? `${marker}${value}` : `${marker}(${value})`
    ))
    .replace(/[{}]/g, "")
    .replace(/~/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return output;
}

function normalizeUnsupportedCoreMath(text: string): string {
  const render = (requireCommand = false) => (match: string, body: string): string => (
    canNormalizeCoreMath(body, requireCommand) ? normalizeCoreMathBody(body) : match
  );
  return text
    .replace(/\$\$([^$\n]+)\$\$/g, render())
    // Paired dollar signs are also used for currency. Only treat the inline
    // form as math when it contains an actual TeX command. If the closing
    // delimiter is immediately followed by a digit, both dollar signs are
    // currency prefixes around a TeX arrow (for example "$5 \\to $10").
    .replace(/\$([^$\n]*\\[A-Za-z]+[^$\n]*)\$/g, (match, body: string, offset: number, source: string) => {
      if (!canNormalizeCoreMath(body, true)) return match;
      const next = source[offset + match.length] ?? "";
      if (/^\s*\d/.test(body) && /\d/.test(next)) {
        return `$${normalizeCoreMathBody(body)} $`;
      }
      return normalizeCoreMathBody(body);
    })
    .replace(/\\\(([^\n]+?)\\\)/g, render())
    .replace(/\\\[([^\n]+?)\\\]/g, render());
}

function normalizeOutsideInlineCode(line: string, preserveRichMarkdown = false): string {
  let output = "";
  let cursor = 0;
  while (cursor < line.length) {
    const open = line.indexOf("`", cursor);
    if (open === -1) {
      return output + normalizeCoreMarkdownProse(line.slice(cursor), preserveRichMarkdown);
    }
    output += normalizeCoreMarkdownProse(line.slice(cursor, open), preserveRichMarkdown);
    let markerLength = 1;
    while (line[open + markerLength] === "`") {
      markerLength += 1;
    }
    const marker = "`".repeat(markerLength);
    let close = line.indexOf(marker, open + markerLength);
    while (close !== -1 && line[close + markerLength] === "`") {
      close = line.indexOf(marker, close + markerLength + 1);
    }
    if (close === -1) {
      return output + line.slice(open);
    }
    output += line.slice(open, close + markerLength);
    cursor = close + markerLength;
  }
  return output;
}

function normalizeCoreMarkdownProse(text: string, preserveRichMarkdown = false): string {
  return (preserveRichMarkdown ? text : normalizeUnsupportedCoreMath(text))
    // CommonMark cannot open emphasis when ** is followed by punctuation and
    // preceded by ordinary text. Put the emphasis inside the quote instead.
    .replace(/\*\*“([^*\n]+)”\*\*/g, "“**$1**”")
    .replace(/\*\*‘([^*\n]+)’\*\*/g, "‘**$1**’")
    .replace(/\*\*\"([^*\n\"]+)\"\*\*/g, "\"**$1**\"");
}

type MarkdownFenceLine = {
  marker: "`" | "~";
  length: number;
  quoteDepth: number;
  trailing: string;
};

function parseMarkdownFenceLine(line: string): MarkdownFenceLine | undefined {
  const match = line.match(/^[ \t]{0,3}((?:>[ \t]?)*)(`{3,}|~{3,})(.*)$/);
  if (!match) {
    return undefined;
  }
  const run = match[2]!;
  return {
    marker: run[0] as "`" | "~",
    length: run.length,
    quoteDepth: (match[1]!.match(/>/g) ?? []).length,
    trailing: match[3] ?? "",
  };
}

export function normalizeCoreMarkdown(text: string, preserveRichMarkdown = false): string {
  const output: string[] = [];
  let fence: Omit<MarkdownFenceLine, "trailing"> | undefined;
  for (const line of text.split("\n")) {
    const fenceMatch = parseMarkdownFenceLine(line);
    if (fence) {
      if (
        fenceMatch
        && fenceMatch.marker === fence.marker
        && fenceMatch.length >= fence.length
        && fenceMatch.quoteDepth === fence.quoteDepth
        && fenceMatch.trailing.trim() === ""
      ) {
        fence = undefined;
      }
      output.push(line);
      continue;
    }
    if (fenceMatch) {
      fence = {
        marker: fenceMatch.marker,
        length: fenceMatch.length,
        quoteDepth: fenceMatch.quoteDepth,
      };
      output.push(line);
      continue;
    }

    let transformed = normalizeOutsideInlineCode(line, preserveRichMarkdown);
    if (preserveRichMarkdown) { output.push(transformed); continue; }
    transformed = transformed.replace(/^[ \t]{0,3}((?:>[ \t]?)*)#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/, (_match, quote: string, title: string) => {
      const trimmed = title.trim();
      // Don't wrap in ** when the title already contains a ** span (fully bold,
      // or an inner bold like `…的**逐笔成交明细**`) — an outer ** would create
      // unbalanced/nested markers. Drop the heading marker and keep the text.
      return trimmed.includes("**") ? `${quote}${trimmed}` : `${quote}**${trimmed}**`;
    });
    // A line of '=' characters turns the preceding line into a Setext H1 in
    // Feishu. Escape the first marker while preserving divider-like output.
    transformed = transformed.replace(/^([ \t]{0,3}(?:>[ \t]?)*)(={3,})[ \t]*$/, "$1\\$2");
    if (transformed === "" && output.at(-1) === "") {
      continue;
    }
    output.push(transformed);
  }
  return output.join("\n");
}

function runCardStatusLabel(
  status: CoreRunState["status"],
  labels: ReturnType<typeof runCardLabels>,
  goalTurnEnded = false,
): string {
  if (status === "running") return labels.running;
  if (status === "delivering") return labels.delivering;
  if (status === "partial") return labels.partial;
  if (status === "error") return labels.error;
  if (status === "delivery_error") return labels.deliveryError;
  if (status === "interrupted") return labels.interruptedTitle;
  if (status === "idle_timeout") return labels.idleTimeoutTitle;
  return goalTurnEnded ? labels.goalTurnEnded : labels.done;
}

function footerStatusText(
  footer: NonNullable<CoreRunState["footer"]>,
  labels: ReturnType<typeof runCardLabels>,
): string {
  if (footer === "thinking") return labels.footerThinking;
  if (footer === "compacting") return labels.footerCompacting;
  if (footer === "checkpointing") return labels.footerCheckpointing;
  if (footer === "tool_running") return labels.footerTool;
  return labels.footerStreaming;
}

/**
 * The 停止 button every running card carries — shared by the full and compact
 * renders so degrading mid-run never takes away the operator's stop control.
 */
function stopButtonElement(
  state: CoreRunState,
  labels: ReturnType<typeof runCardLabels>,
): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content: labels.stop },
    type: "danger",
    behaviors: [callbackBehavior({
      cctb_lark: "stop",
      conversationKey: state.conversationKey,
      ...(state.bridgeChatType ? { bridgeChatType: state.bridgeChatType } : {}),
    })],
  };
}

function runCardLabels(locale: Locale): {
  running: string;
  delivering: string;
  done: string;
  goalTurnEnded: string;
  partial: string;
  partialWarning: string;
  error: string;
  deliveryError: string;
  stop: string;
  thinkingActive: string;
  thinkingDone: string;
  tools: string;
  process: string;
  processSteps: (n: number) => string;
  outputLines: (n: number) => string;
  plan: string;
  noOutput: string;
  toolRunning: string;
  empty: string;
  interrupted: string;
  interruptedTitle: string;
  idleTimeoutTitle: string;
  idleTimeout: (mins: number) => string;
  footerThinking: string;
  footerCompacting: string;
  footerCheckpointing: string;
  footerTool: string;
  footerStreaming: string;
} {
  return {
    running: hostT(locale, "任务处理中..."),
    delivering: hostT(locale, "正在交付结果..."),
    done: hostT(locale, "已完成"),
    goalTurnEnded: hostT(locale, "本轮已结束"),
    partial: hostT(locale, "部分完成"),
    partialWarning: hostT(locale, "引擎在输出内容后失败，以上内容可能不完整。"),
    error: hostT(locale, "执行失败"),
    deliveryError: hostT(locale, "交付未完成"),
    stop: hostT(locale, "停止"),
    thinkingActive: hostT(locale, "🧠 思考中"),
    thinkingDone: hostT(locale, "🧠 思考完成 · 点击查看"),
    tools: hostT(locale, "工具调用"),
    process: hostT(locale, "过程"),
    processSteps: (n) => (n === 1 ? hostT(locale, "1 步") : hostT(locale, "{0} 步", n)),
    outputLines: (n) => (n === 1 ? hostT(locale, "1 行") : hostT(locale, "{0} 行", n)),
    plan: hostT(locale, "📋 计划"),
    noOutput: hostT(locale, "无输出"),
    toolRunning: hostT(locale, "运行中…"),
    empty: hostT(locale, "（未返回内容）"),
    interrupted: hostT(locale, "已被中断"),
    interruptedTitle: hostT(locale, "已中断"),
    idleTimeoutTitle: hostT(locale, "无响应已自动终止"),
    idleTimeout: (mins) => hostT(locale, "{0} 分钟无响应，已自动终止", mins),
    footerThinking: hostT(locale, "🧠 正在思考"),
    footerCompacting: hostT(locale, "正在压缩上下文"),
    footerCheckpointing: hostT(locale, "正在整理上下文摘要"),
    footerTool: hostT(locale, "🧰 正在调用工具"),
    footerStreaming: hostT(locale, "✍️ 正在输出"),
  };
}

export function renderCoreApprovalCard(input: CoreApprovalCardInput): Record<string, unknown> {
  // Permission details are data, not Markdown instructions. A path containing
  // markup or backticks must remain visible exactly as supplied for review.
  const details = input.toolInput === undefined ? undefined : formatJson(input.toolInput);
  let fenceWidth = 3;
  for (const match of (details ?? "").matchAll(/`+/g)) fenceWidth = Math.max(fenceWidth, match[0].length + 1);
  const fence = "`".repeat(fenceWidth);
  const toolInput = details === undefined ? "" : `\n\n${fence}json\n${details}\n${fence}`;
  const labels = approvalCardLabels(input.locale ?? "zh");
  const workerTag = input.workerName?.trim()
    ? (!isChineseLocale(input.locale) ? ` (from \`@${input.workerName.trim()}\`)` : `（来自 \`@${input.workerName.trim()}\`）`)
    : "";
  const workerSummary = input.workerName?.trim() ? `@${input.workerName.trim()} · ` : "";

  const elements: unknown[] = [
    markdownElement(`**${labels.header}**${workerTag}\n${input.toolName}${toolInput}`),
  ];
  if (input.approvalScopes?.session === "always") {
    elements.push(markdownElement(hostT(input.locale ?? "zh", "“允许后续调用”采用引擎提供的持续授权选项，生效范围不限于当前轮次。")));
  }
  if (input.decidedStatus) {
    // Resolved in place after the operator decided: show the outcome, drop the buttons.
    elements.push(markdownElement(input.decidedStatus));
  } else {
    elements.push({
      tag: "column_set",
      columns: [
        ...(approvalScope(input.approvalScopes, "once") ? [approvalButtonColumn(input.requestId, "allow_once", approvalScopeLabel(input.approvalScopes, "once", input.locale ?? "zh"), "primary", input.replyInThread, projectApprovalCommand(input.toolName, input.toolInput))] : []),
        ...(approvalScope(input.approvalScopes, "session") ? [approvalButtonColumn(input.requestId, "allow_session", approvalScopeLabel(input.approvalScopes, "session", input.locale ?? "zh"), "default", input.replyInThread)] : []),
        approvalButtonColumn(input.requestId, "deny", labels.deny, "danger", input.replyInThread),
      ],
    });
  }

  return {
    schema: "2.0",
    ...(channelProfile() === "gateway" && input.appApproval ? { appApproval: input.appApproval } : {}),
    config: {
      update_multi: true,
      summary: {
        content: input.decidedStatus
          ? `${workerSummary}${input.decidedStatus} — ${input.toolName}`
          : `${workerSummary}${labels.summary(input.toolName)}`,
      },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements,
    },
  };
}

export function renderCoreQueueWaitCard(input: CoreQueueWaitCardInput): Record<string, unknown> {
  const locale = input.locale ?? "zh";
  if (input.profile === "gateway") {
    // A message already admitted to Core (for example behind an async answer)
    // cannot be edited in the Hub's pre-dispatch panel. Keep a compact notice
    // with the real task-scoped cancel action, not a second legacy queue UI.
    const title = hostT(locale, "排队中");
    return {
      schema: "2.0", config: { update_multi: true, summary: { content: title } },
      ...(input.taskId ? { appQueue: { version: 1, state: "queued", taskId: input.taskId, conversationKey: input.conversationKey, at: Date.now() } } : {}),
      body: { direction: "vertical", padding: "8px 12px 8px 12px", elements: [
        markdownElement(`**${title}** · ${hostT(locale, "等待前面的任务结束后自动继续。")}`),
        ...(input.taskId ? [{ tag: "button", element_id: "queued_turn_cancel", text: { tag: "plain_text", content: hostT(locale, "取消排队") }, type: "default",
          behaviors: [callbackBehavior({ cctb_lark: "stop", conversationKey: input.conversationKey, taskId: input.taskId,
            ...(input.bridgeChatType ? { bridgeChatType: input.bridgeChatType } : {}), ...(input.replyInThread ? { replyInThread: true } : {}) })] }] : []),
      ] },
    };
  }
  const seconds = Math.max(1, Math.round(input.waitedMs / 1000));
  const title = hostT(locale, "正在排队等待当前任务");
  const body = hostT(
    locale,
    "同一个会话里还有任务在运行。这条消息已等待约 {0} 秒，前一个任务结束后会自动继续。\n\n不想等了？可点下面取消这条排队任务。要停止*正在运行*的任务，请发送 `/stop`。",
    seconds,
  );
  const stop = hostT(locale, "取消此排队任务");
  const keepWaiting = hostT(locale, "继续等待");
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      summary: {
        content: title,
      },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements: [
        markdownElement(`**${title}**\n${body}`),
        {
          tag: "column_set",
          columns: [
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: stop },
                  type: "danger",
                  width: "fill",
                  behaviors: [callbackBehavior({
                    cctb_lark: "stop",
                    conversationKey: input.conversationKey,
                    ...(input.taskId ? { taskId: input.taskId } : {}),
                    ...(input.bridgeChatType ? { bridgeChatType: input.bridgeChatType } : {}),
                    ...(input.replyInThread ? { replyInThread: true } : {}),
                  })],
                },
              ],
            },
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: keepWaiting },
                  type: "default",
                  width: "fill",
                  behaviors: [callbackBehavior({
                    cctb_lark: "noop",
                  })],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

/** Read-only terminal card shown in place after a queued task is cancelled from
 * its card (no buttons). Used to flip a CardKit-managed queue card to "已取消". */
export function renderCoreQueueLifecycleCard(input: Pick<CoreQueueWaitCardInput, "profile" | "taskId" | "conversationKey">, state: "started" | "skipped", text: string): Record<string, unknown> {
  return { schema: "2.0", config: { update_multi: true, streaming_mode: state === "started", summary: { content: text } },
    ...(input.profile === "gateway" && input.taskId ? { appQueue: { version: 1, state, taskId: input.taskId, conversationKey: input.conversationKey, at: Date.now() } } : {}),
    body: { direction: "vertical", padding: "8px 12px 8px 12px", elements: [markdownElement(text)] } };
}

export function renderCoreQueueCancelledCard(locale: Locale = "zh", input?: Pick<CoreQueueWaitCardInput, "profile" | "taskId" | "conversationKey">): Record<string, unknown> {
  const text = hostT(locale, "已取消此排队任务。");
  return {
    schema: "2.0",
    ...(input?.profile === "gateway" && input.taskId ? { appQueue: { version: 1, state: "cancelled", taskId: input.taskId, conversationKey: input.conversationKey, at: Date.now() } } : {}),
    config: { update_multi: true, summary: { content: text } },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements: [markdownElement(`✅ ${text}`)],
    },
  };
}

function approvalCardLabels(locale: Locale): {
  header: string;
  summary: (toolName: string) => string;
  deny: string;
} {
  return {
    header: hostT(locale, "请求审批"),
    summary: (toolName) => hostT(locale, "请求审批：{0}", toolName),
    deny: hostT(locale, "拒绝"),
  };
}

function markdownElement(content: string, elementId?: string): Record<string, unknown> {
  return {
    tag: "markdown",
    content: truncateBytes(content, ELEMENT_CONTENT_MAX_BYTES),
    ...(elementId ? { element_id: elementId } : {}),
  };
}

function noteElement(content: string, elementId?: string): Record<string, unknown> {
  return { ...markdownElement(content, elementId), text_size: "notation" };
}

function collapsiblePanel(input: {
  title: string;
  expanded: boolean;
  color: "grey" | "blue" | "red";
  body: string;
}): Record<string, unknown> {
  return {
    tag: "collapsible_panel",
    expanded: input.expanded,
    header: {
      title: { tag: "markdown", content: input.title.startsWith("**") || input.title.includes("**") ? input.title : `**${input.title}**` },
      vertical_align: "center",
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
      icon_position: "follow_text",
      icon_expanded_angle: -180,
    },
    border: { color: input.color, corner_radius: "5px" },
    vertical_spacing: "8px",
    padding: "8px 8px 8px 8px",
    elements: [{ tag: "markdown", content: truncateBytes(input.body || "_无内容_", ELEMENT_CONTENT_MAX_BYTES), text_size: "notation" }],
  };
}

function approvalButtonColumn(
  requestId: string,
  decision: "allow_once" | "allow_session" | "deny",
  text: string,
  type: "primary" | "default" | "danger",
  replyInThread: boolean | undefined,
  projectCommand?: string,
): Record<string, unknown> {
  return {
    tag: "column",
    width: "weighted",
    weight: 1,
    elements: [
      {
        tag: "button",
        text: {
          tag: "plain_text",
          content: text,
        },
        type,
        behaviors: [callbackBehavior({
          cctb_lark: "approval",
          requestId,
          decision,
          ...(projectCommand ? { projectCommand } : {}),
          ...(replyInThread ? { replyInThread: true } : {}),
        })],
      },
    ],
  };
}

function callbackBehavior(value: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "callback",
    value,
  };
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function shortenPath(p: string): string {
  if (!p) {
    return p;
  }
  const home = process.env.HOME || "";
  if (home && p.startsWith(home)) {
    return `~${p.slice(home.length)}`;
  }
  return p;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  if (end > 0 && /[\uD800-\uDBFF]/.test(s[end - 1] ?? "") && /[\uDC00-\uDFFF]/.test(s[end] ?? "")) end -= 1;
  return `${s.slice(0, end)}…`;
}

// Feishu rejects any card whose SINGLE element exceeds the per-element size cap
// (ErrCode 11310, "element exceeds the limit") — and it's measured in BYTES, not
// characters (CJK is ~3 bytes/char). Char-length caps aren't enough, and some
// panels (the collapsed tool summary, the todo plan) aggregate unboundedly, so
// e.g. max reasoning effort can overflow one element and fail the whole card.
// Byte-cap every element's content at the factory level as a final safety net.
// Per-element byte ceiling. Feishu raised the single-element limit since the
// 9000→7000 era (2026-06-02): a 15KB single CJK element now renders cleanly
// (verified live 2026-06-26). 16000 lets a full 5000-char CJK answer (≈15KB)
// through without byte-truncation; the other panels are char-capped (process
// 3000, reasoning 1500), so no second element can also reach 16KB — keeping the
// whole card under Feishu's 30KB limit. The handler also uses this to decide an
// answer is too big for the card and must spill out-of-band (Doc/overflow), so a
// long CJK answer (≈3 bytes/char) is never silently lost.
export const ELEMENT_CONTENT_MAX_BYTES = 16000;
export function truncateBytes(s: string, maxBytes: number): string {
  if (channelProfile() === "gateway") return s;
  if (Buffer.byteLength(s, "utf8") <= maxBytes) {
    return s;
  }
  const budget = maxBytes - Buffer.byteLength("…", "utf8");
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid), "utf8") <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Never cut inside a surrogate pair: a byte budget can land mid-emoji, and a
  // lone high surrogate makes the string ill-formed (Feishu may reject the
  // whole card element). Backing off one unit always fits (a pair is 4 UTF-8
  // bytes; its high half alone would have encoded to 3).
  let cut = lo;
  const last = s.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) {
    cut -= 1;
  }
  return `${s.slice(0, cut)}…`;
}

// --- Long-answer overflow: continuation cards ------------------------------------
//
// A reply too long for one card used to be byte-truncated (lost) or shipped to a
// Feishu Doc. Instead, split it into card-sized chunks: the run card carries chunk 1
// and the rest follow as "continuation" cards (card 2 continues card 1) — more natural
// to read inline than opening a Doc. Only a genuinely document-sized reply (more than
// LARK_MAX_OVERFLOW_CARDS chunks) still falls back to a Doc, where a long stream of
// cards would be worse than one link.
//
// Each chunk must fit the run card's character and byte budgets AND Feishu's
// five-table structural ceiling. Headroom is left so a chunk alongside the
// card's other small elements never trips the size limit.
export const CORE_OVERFLOW_CARD_MAX_CHARS = CORE_CARD_ANSWER_MAX - 80;
export const CORE_OVERFLOW_CARD_MAX_BYTES = ELEMENT_CONTENT_MAX_BYTES - 400;
export const CORE_MAX_OVERFLOW_CARDS = 6;

// Headroom reserved while packing so the seam fence markers ("```\n" prefix /
// "\n```" suffix, ≤ 8 chars = 8 bytes) balanceChunkFenceParity may add can
// never push a balanced chunk past the card budgets.
const CHUNK_FENCE_HEADROOM = 8;
const CARD_CHUNK_CHAR_BUDGET = CORE_OVERFLOW_CARD_MAX_CHARS - CHUNK_FENCE_HEADROOM;
const CARD_CHUNK_BYTE_BUDGET = CORE_OVERFLOW_CARD_MAX_BYTES - CHUNK_FENCE_HEADROOM;

function fitsCardChunkSize(s: string): boolean {
  return s.length <= CARD_CHUNK_CHAR_BUDGET
    && Buffer.byteLength(s, "utf8") <= CARD_CHUNK_BYTE_BUDGET;
}

function fitsCardChunk(s: string): boolean {
  return fitsCardChunkSize(s)
    && countCoreMarkdownTables(s) <= CORE_CARD_TABLE_MAX;
}

// Hard-split a single oversized line into budget-sized pieces without cutting a code
// point. Used only when one line alone exceeds the budget (e.g. a long URL list or a
// minified blob) and so can't sit on a line boundary.
function hardSplitCardLine(line: string): string[] {
  const pieces: string[] = [];
  let buf = "";
  let chars = 0;
  let bytes = 0;
  for (const ch of line) {
    const nextChars = chars + ch.length;
    const nextBytes = bytes + Buffer.byteLength(ch, "utf8");
    if (buf && (nextChars > CARD_CHUNK_CHAR_BUDGET || nextBytes > CARD_CHUNK_BYTE_BUDGET)) {
      pieces.push(buf);
      buf = ch;
      chars = ch.length;
      bytes = Buffer.byteLength(ch, "utf8");
    } else {
      buf += ch;
      chars = nextChars;
      bytes = nextBytes;
    }
  }
  if (buf) {
    pieces.push(buf);
  }
  return pieces;
}

// Split an answer into card-sized chunks, preferring line boundaries so the reflow
// reads naturally. Always returns at least one chunk.
export function splitCoreAnswerIntoCardChunks(text: string): string[] {
  if (channelProfile() === "gateway") return text ? [text] : [];
  const chunks: string[] = [];
  let current = "";
  const flush = (): void => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
    }
  };
  const addLine = (line: string): void => {
    const candidate = current ? `${current}\n${line}` : line;
    if (fitsCardChunk(candidate)) {
      current = candidate;
    } else {
      // A table becomes recognizable only when its delimiter row arrives. If
      // that row would create table 6, move its header (and an immediately
      // preceding section heading) into the next chunk too.
      if (
        current
        && isMarkdownTableDelimiter(line)
        && countCoreMarkdownTables(candidate) > CORE_CARD_TABLE_MAX
      ) {
        const currentLines = current.split("\n");
        const header = currentLines.at(-1) ?? "";
        if (isMarkdownTableRow(header)) {
          currentLines.pop();
          const spacingBeforeTable: string[] = [];
          while (currentLines.at(-1) === "") {
            spacingBeforeTable.unshift(currentLines.pop()!);
          }
          const sectionHeading = currentLines.at(-1);
          let movedPrefix: string[] = [];
          if (sectionHeading && isMarkdownSectionHeading(sectionHeading)) {
            const headingPrefix = [sectionHeading, ...spacingBeforeTable];
            const tableStartWithHeading = [...headingPrefix, header, line].join("\n");
            if (fitsCardChunk(tableStartWithHeading)) {
              currentLines.pop();
              movedPrefix = headingPrefix;
            }
          }
          if (movedPrefix.length === 0) {
            currentLines.push(...spacingBeforeTable);
          }
          const tableStart = [...movedPrefix, header, line].join("\n");
          if (!fitsCardChunk(tableStart)) {
            current = [...currentLines, header].join("\n");
            flush();
            current = line;
            return;
          }
          current = currentLines.join("\n");
          flush();
          current = tableStart;
          return;
        }
      }
      flush();
      current = line;
    }
  };
  for (const line of text.split("\n")) {
    if (fitsCardChunk(line)) {
      addLine(line);
      continue;
    }
    // One line is itself too big — flush, emit full pieces as their own chunks, and
    // carry the trailing partial piece so following lines can still pack onto it.
    flush();
    const pieces = hardSplitCardLine(line);
    for (let i = 0; i < pieces.length; i++) {
      if (i < pieces.length - 1) {
        chunks.push(pieces[i]!);
      } else {
        current = pieces[i]!;
      }
    }
  }
  flush();
  return chunks.length > 0 ? balanceChunkFenceParity(chunks) : [""];
}

// Fence parity at chunk seams — the same balancing rollingTailContent applies
// to its cut. Splitting on line boundaries alone lets a ``` code block span a
// seam: card N would end with an unclosed fence (everything after renders as
// code) and card N+1 would open mid-block (code renders as prose and gets
// heading-downgraded). Close the block at the end of any chunk that leaves one
// open and reopen it at the top of the next. A single chunk has no seam and is
// returned untouched. Packing reserves CHUNK_FENCE_HEADROOM, so the added
// markers never push a chunk past the card caps.
function balanceChunkFenceParity(chunks: string[]): string[] {
  if (chunks.length <= 1) {
    return chunks;
  }
  let insideFence = false;
  return chunks.map((chunk) => {
    const fenceCount = (chunk.match(/```/g) ?? []).length;
    const openAtEnd = fenceCount % 2 === 1 ? !insideFence : insideFence;
    let balanced = chunk;
    if (insideFence) {
      balanced = `\`\`\`\n${balanced}`;
    }
    if (openAtEnd) {
      balanced = `${balanced}\n\`\`\``;
    }
    insideFence = openAtEnd;
    return balanced;
  });
}

// A terminal card carrying one continuation chunk of a long answer. The heading marks
// its place in the sequence ("接上 · 2/3") so the operator reads card to card.
export function renderCoreContinuationCard(
  body: string,
  index: number,
  total: number,
  locale: Locale = "zh",
): Record<string, unknown> {
  const heading = hostT(locale, "↪ 接上 · {0}/{1}", index, total);
  // Same text cleaning the run card applies (strip delivery/tool/cron tags, downgrade
  // markdown headings): without it a chunk starting with "## " would render as a giant
  // Feishu title and any [send-file:]/tool/cron tag would leak as literal text — making
  // continuation cards inconsistent with the run card that carries chunk 1.
  const cleaned = cleanCardText(body, locale);
  return constrainCoreCardTables({
    schema: "2.0",
    config: {
      streaming_mode: false,
      update_multi: true,
      summary: { content: truncate(heading, 100) },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      elements: [
        noteElement(heading),
        markdownElement(cleaned || hostT(locale, "（空）")),
      ],
    },
  });
}

function cardSummary(state: CoreRunState, locale: Locale): string {
  if (state.status === "running") {
    return hostT(locale, "任务处理中");
  }
  if (state.status === "delivering") {
    return hostT(locale, "正在交付结果");
  }
  if (state.status === "error") {
    return hostT(locale, "执行失败");
  }
  if (state.status === "partial") {
    return hostT(locale, "部分完成");
  }
  if (state.status === "delivery_error") {
    return hostT(locale, "交付未完成");
  }
  if (state.status === "interrupted") {
    return hostT(locale, "已中断");
  }
  if (state.status === "idle_timeout") {
    return hostT(locale, "无响应已终止");
  }
  if (state.goalTurnEnded) return hostT(locale, "本轮已结束");
  const text = cleanCardText(finalAnswerText(state), locale, { sources: state.webSources });
  return text.trim().slice(0, 80) || hostT(locale, "已完成");
}
