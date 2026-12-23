import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  ExternalLink,
  HelpCircle,
  Inbox,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Workflow,
  X,
} from "lucide-react";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { InboxAction, InboxItem, InboxItemKind } from "../../src/client-protocol/inbox.js";
import { useBackAction } from "./back-navigation.js";
import type { HubConnection } from "./connection.js";
import { t, useLocale } from "./i18n.js";
import {
  executeInboxActionHttp,
  findExecutableInboxAction,
  formatInboxSourceLabel,
  formatInboxWaitTime,
  isNonEmptyNeedsYouTarget,
  useNeedsYouInboxContext,
  useNeedsYouInboxStore,
  type InboxSourceDirectory,
} from "./needs-you-inbox.js";
import "./needs-you-inbox.css";

function badgeCountLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export function NeedsYouInboxTrigger({
  compact = false,
  triggerRef,
}: {
  compact?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  useLocale();
  const { enabled, openInbox, activeDecisionCount, snoozedDecisionCount } = useNeedsYouInboxContext();
  if (!enabled) return null;

  const shortcutHint = " (⌘K / Ctrl+K)";
  const tooltip = activeDecisionCount > 0
    ? t("需要你处理（{0} 项待决定）", activeDecisionCount) + shortcutHint
    : snoozedDecisionCount > 0
      ? t("需要你处理（{0} 项已延后）", snoozedDecisionCount) + shortcutHint
      : t("需要你处理") + shortcutHint;

  return (
    <button
      ref={triggerRef}
      type="button"
      className={`nyi-trigger${compact ? " is-compact" : ""}${activeDecisionCount > 0 ? " has-active" : ""}`}
      title={tooltip}
      aria-keyshortcuts="Meta+K Control+K"
      onClick={() => openInbox()}
    >
      <ClipboardCheck size={compact ? 15 : 15} aria-hidden="true" />
      <span className="nyi-trigger-label">{t("需要你处理")}</span>
      {activeDecisionCount > 0 && (
        <span className="nyi-trigger-badge" data-badge-tone="active" aria-hidden="true">
          {badgeCountLabel(activeDecisionCount)}
        </span>
      )}
      {snoozedDecisionCount > 0 && (
        <span className="nyi-trigger-badge is-muted" data-badge-tone="muted" aria-hidden="true">
          {badgeCountLabel(snoozedDecisionCount)}
        </span>
      )}
    </button>
  );
}

export function NeedsYouChatLink({ query, children }: { query: string; children: ReactNode }) {
  const { enabled, openInbox } = useNeedsYouInboxContext();
  if (!enabled) return <>{children}</>;
  return (
    <button
      type="button"
      className="nyi-chat-link"
      title={t("在「需要你处理」中查看")}
      onClick={event => {
        event.stopPropagation();
        openInbox(query);
      }}
    >
      <span className="nyi-chat-link-body">{children}</span>
      <span className="nyi-chat-link-tag" aria-hidden="true">{t("去处理")}</span>
    </button>
  );
}

const PENDING_NEEDS_YOU_LINE = /^(\s*需要你处理\s*[：:])(.*)$/;

export function renderPendingNeedsYouLines(text: string, wrapSegment?: (line: string) => ReactNode): ReactNode {
  const renderPart = wrapSegment ?? ((segment: string) => segment);
  if (!text.includes("需要你处理")) return renderPart(text);
  const lines = text.split(/(\r?\n)/);
  let matched = false;
  const nodes = lines.map((piece, index) => {
    const m = PENDING_NEEDS_YOU_LINE.exec(piece);
    if (m && isNonEmptyNeedsYouTarget(m[2]!)) {
      matched = true;
      return (
        <NeedsYouChatLink key={`nyi:${index}`} query={m[2]!.trim()}>
          {renderPart(piece)}
        </NeedsYouChatLink>
      );
    }
    return <Fragment key={index}>{renderPart(piece)}</Fragment>;
  });
  return matched ? nodes : renderPart(text);
}

function kindLabel(kind: InboxItemKind): string {
  switch (kind) {
    case "approval":
      return t("审批");
    case "question":
      return t("提问");
    case "gate":
      return t("派发门禁");
    case "review_escalation":
      return t("AI 升级复核");
    case "failed_run":
      return t("运行失败");
    case "result":
      return t("未读结果");
  }
}

function KindIcon({ kind }: { kind: InboxItemKind }) {
  switch (kind) {
    case "approval":
    case "gate":
      return <ClipboardCheck size={14} aria-hidden="true" />;
    case "review_escalation":
      return <ShieldAlert size={14} aria-hidden="true" />;
    case "question":
      return <HelpCircle size={14} aria-hidden="true" />;
    case "failed_run":
      return <AlertTriangle size={14} aria-hidden="true" />;
    case "result":
      return <CheckCircle2 size={14} aria-hidden="true" />;
  }
}

function normalizeRiskTone(level: string): "high" | "medium" | "low" {
  const lower = level.trim().toLowerCase();
  if (lower === "high" || lower === "critical" || lower === "severe" || lower.includes("高")) return "high";
  if (lower === "medium" || lower === "moderate" || lower.includes("中")) return "medium";
  return "low";
}

function formatRiskLabel(level: string): string {
  const lower = level.trim().toLowerCase();
  if (lower === "high" || lower === "critical" || lower === "severe") return t("高风险");
  if (lower === "medium" || lower === "moderate") return t("中风险");
  if (lower === "low") return t("低风险");
  return level;
}

function formatSnoozeWakeTime(until: number, now: number): string {
  const target = new Date(until);
  const current = new Date(now);
  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  const sameDay =
    target.getFullYear() === current.getFullYear()
    && target.getMonth() === current.getMonth()
    && target.getDate() === current.getDate();
  return sameDay ? t("延后至 {0}", `${hh}:${mm}`) : t("延后至明天 {0}", `${hh}:${mm}`);
}

export function NeedsYouInboxDialog({
  connection,
  directory,
  returnFocus,
  close,
  canOpenWorkflow,
  onOpenWorkflow,
  onOpenConversation,
}: {
  connection: HubConnection;
  directory: InboxSourceDirectory;
  returnFocus?: RefObject<HTMLElement | null>;
  close: () => void;
  canOpenWorkflow: boolean;
  onOpenWorkflow: (runId: string, projectId?: string, conversationId?: string) => void;
  onOpenConversation: (conversationId: string) => void;
}) {
  useLocale();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { store, view, loading, error: loadError } = useNeedsYouInboxStore(connection, true);
  const [now, setNow] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string>();
  const [actionError, setActionError] = useState("");
  const [draftAnswers, setDraftAnswers] = useState<Record<string, string>>({});
  const [snoozeMenuId, setSnoozeMenuId] = useState<string>();

  const isOwner = !connection.state.user || connection.state.user.role === "owner";
  const isReadOnly = connection.isReadOnly;
  const access = { isOwner, isReadOnly };

  const dismiss = () => {
    if (busyId) return;
    close();
    requestAnimationFrame(() => {
      returnFocus?.current?.focus({ preventScroll: true });
    });
  };

  useBackAction(dialogRef, dismiss, 220);

  useEffect(() => {
    store?.setPanelOpen(true);
    return () => {
      store?.setPanelOpen(false);
    };
  }, [store]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    listRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog?.open && !dialog.contains(document.activeElement)) {
      listRef.current?.focus({ preventScroll: true });
    }
    if (!view.focusedId || !listRef.current) return;
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
    const row = listRef.current.querySelector<HTMLElement>(`[data-nyi-item-id="${CSS.escape(view.focusedId)}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [view.focusedId, view.flatActive.length]);

  const fadeDuration = () =>
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 60 : 220;

  const performAction = async (item: InboxItem, action: InboxAction, answerText?: string) => {
    if (busyId || !store) return;
    setActionError("");
    setBusyId(item.id);
    try {
      await executeInboxActionHttp(connection, action, answerText);
      if (action.kind === "answer") {
        setDraftAnswers(prev => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      }
      setSnoozeMenuId(prev => (prev === item.id ? undefined : prev));
      listRef.current?.focus({ preventScroll: true });
      store.markAnsweredWithFade(item.id, fadeDuration());
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : t("操作未完成，请重试"));
    } finally {
      setBusyId(undefined);
    }
  };

  const handleOpenItem = async (item: InboxItem, target: "auto" | "workflow" | "conversation" = "auto") => {
    if (busyId) return;
    const openAction = item.actions?.find(candidate => candidate.kind === "open" && candidate.endpoint.startsWith("/api/"));
    if (openAction && isOwner && !isReadOnly) {
      void executeInboxActionHttp(connection, openAction).then(() => {
        if (item.kind === "result") store?.markAnsweredWithFade(item.id, 60);
        else void store?.refresh(true);
      }).catch(() => undefined);
    }
    const { runId, projectId, conversationId } = item.source;
    const wantsWorkflow = target === "workflow" || (target === "auto" && Boolean(runId) && (canOpenWorkflow || !conversationId));
    if (wantsWorkflow && runId) {
      close();
      onOpenWorkflow(runId, projectId, conversationId);
      return;
    }
    if (conversationId) {
      close();
      onOpenConversation(conversationId);
      return;
    }
    if (runId) {
      close();
      onOpenWorkflow(runId, projectId, conversationId);
    }
  };

  const onDialogKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (event.nativeEvent.isComposing || event.altKey) return;
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }
    if (event.metaKey || event.ctrlKey) return;

    const target = event.target as HTMLElement | null;
    const inTextField =
      target instanceof HTMLInputElement
      || target instanceof HTMLTextAreaElement
      || target instanceof HTMLSelectElement
      || Boolean(target?.isContentEditable);
    if (inTextField) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        target?.blur();
        listRef.current?.focus({ preventScroll: true });
      }
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      store?.moveFocus(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      store?.moveFocus(-1);
      return;
    }

    const focusedItem = view.focusedId ? view.flatActive.find(item => item.id === view.focusedId) : undefined;
    if (!focusedItem || view.fadingIdSet.has(focusedItem.id) || busyId === focusedItem.id) return;

    if (event.key === "1") {
      const approve = findExecutableInboxAction(focusedItem, "approve", access);
      if (approve) {
        event.preventDefault();
        void performAction(focusedItem, approve);
      }
      return;
    }
    if (event.key === "2") {
      const deny = findExecutableInboxAction(focusedItem, "deny", access);
      if (deny) {
        event.preventDefault();
        void performAction(focusedItem, deny);
      }
      return;
    }
    if (event.key === "Enter") {
      if (target instanceof HTMLButtonElement || target?.tagName === "SUMMARY") return;
      if (focusedItem.source.runId || focusedItem.source.conversationId) {
        event.preventDefault();
        void handleOpenItem(focusedItem, "auto");
      }
    }
  };

  const renderItemCard = (item: InboxItem, options: { snoozedUntil?: number } = {}) => {
    const isSnoozed = options.snoozedUntil !== undefined;
    const isFocused = !isSnoozed && view.focusedId === item.id;
    const isFading = view.fadingIdSet.has(item.id);
    const isBusy = busyId === item.id;
    const sourceLabel = formatInboxSourceLabel(item, directory);
    const waitText = formatInboxWaitTime(item.createdAt, now);

    const approveAction = findExecutableInboxAction(item, "approve", access);
    const denyAction = findExecutableInboxAction(item, "deny", access);
    const answerAction = findExecutableInboxAction(item, "answer", access);
    const retryAction = findExecutableInboxAction(item, "retry", access);
    const showCommandBlock = item.kind === "approval" || item.kind === "gate" || item.kind === "review_escalation";
    const hasWorkflowTarget = Boolean(item.source.runId) && (canOpenWorkflow || !item.source.conversationId);
    const hasConversationTarget = Boolean(item.source.conversationId);

    return (
      <article
        key={item.id}
        className={`nyi-item${isFocused ? " is-focused" : ""}${isFading ? " is-fading" : ""}${isSnoozed ? " is-snoozed" : ""}`}
        data-nyi-item-id={isSnoozed ? undefined : item.id}
        data-kind={item.kind}
        data-state={item.state}
        data-focused={isFocused || undefined}
        data-fading={isFading || undefined}
        onClick={() => {
          if (!isSnoozed && !isFading) store?.focus(item.id);
        }}
      >
        <div className="nyi-item-meta">
          <span className="nyi-kind-tag" data-kind={item.kind}>
            <KindIcon kind={item.kind} />
            <span>{kindLabel(item.kind)}</span>
          </span>
          <span className="nyi-source" title={sourceLabel}>{sourceLabel}</span>
          <time className="nyi-wait" title={t("持续保留，不会自动过期")}>
            <Clock size={12} aria-hidden="true" />
            <span>{isSnoozed ? formatSnoozeWakeTime(options.snoozedUntil!, now) : waitText}</span>
          </time>
        </div>

        <h4 className="nyi-item-title">{item.title}</h4>

        {item.detail.trim() !== "" && (
          showCommandBlock ? (
            <pre className="nyi-item-command"><code>{item.detail}</code></pre>
          ) : (
            <p className="nyi-item-detail">{item.detail}</p>
          )
        )}

        {item.risk && (
          <div className="nyi-risk" data-risk={normalizeRiskTone(item.risk.level)}>
            <span className="nyi-risk-level">{formatRiskLabel(item.risk.level)}</span>
            <span className="nyi-risk-rationale">{item.risk.rationale}</span>
          </div>
        )}

        {item.state === "engine_abandoned" && (
          <div className="nyi-abandoned-banner" role="status">
            {t("引擎已放弃等待，点击「重新发起」继续原任务")}
          </div>
        )}

        {answerAction && !isSnoozed && (
          <form
            className="nyi-answer-form"
            onSubmit={event => {
              event.preventDefault();
              const text = (draftAnswers[item.id] ?? "").trim();
              if (!text) return;
              void performAction(item, answerAction, text);
            }}
          >
            <input
              type="text"
              className="nyi-answer-input"
              aria-label={t("回答内容")}
              placeholder={t("直接输入回答…")}
              value={draftAnswers[item.id] ?? ""}
              disabled={isBusy || isFading}
              onFocus={() => store?.focus(item.id)}
              onChange={event => {
                const value = event.target.value;
                setDraftAnswers(prev => ({ ...prev, [item.id]: value }));
              }}
            />
            <button
              type="submit"
              className="nyi-btn nyi-btn-primary"
              disabled={isBusy || isFading || !(draftAnswers[item.id] ?? "").trim()}
            >
              {t("回答")}
            </button>
          </form>
        )}

        <div className="nyi-item-actions">
          {approveAction && (
            <button
              type="button"
              className="nyi-btn nyi-btn-allow"
              disabled={isBusy || isFading}
              onClick={event => {
                event.stopPropagation();
                void performAction(item, approveAction);
              }}
            >
              <span>{t("允许")}</span>
              <kbd aria-hidden="true">1</kbd>
            </button>
          )}
          {denyAction && (
            <button
              type="button"
              className="nyi-btn nyi-btn-deny"
              disabled={isBusy || isFading}
              onClick={event => {
                event.stopPropagation();
                void performAction(item, denyAction);
              }}
            >
              <span>{t("拒绝")}</span>
              <kbd aria-hidden="true">2</kbd>
            </button>
          )}
          {item.state === "engine_abandoned" && retryAction && (
            <button
              type="button"
              className="nyi-btn nyi-btn-primary"
              disabled={isBusy || isFading}
              onClick={event => {
                event.stopPropagation();
                void performAction(item, retryAction);
              }}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{t("重新发起")}</span>
            </button>
          )}
          {hasWorkflowTarget && (
            <button
              type="button"
              className="nyi-btn nyi-btn-ghost"
              disabled={isBusy || isFading}
              onClick={event => {
                event.stopPropagation();
                void handleOpenItem(item, "workflow");
              }}
            >
              <Workflow size={13} aria-hidden="true" />
              <span>{t("打开工作流")}</span>
            </button>
          )}
          {hasConversationTarget && (
            <button
              type="button"
              className="nyi-btn nyi-btn-ghost"
              disabled={isBusy || isFading}
              onClick={event => {
                event.stopPropagation();
                void handleOpenItem(item, "conversation");
              }}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>{t("打开对话")}</span>
            </button>
          )}

          {isSnoozed ? (
            <button
              type="button"
              className="nyi-btn nyi-btn-subtle nyi-unsnooze"
              disabled={isBusy}
              onClick={event => {
                event.stopPropagation();
                store?.unsnooze(item.id);
              }}
            >
              {t("取消延后")}
            </button>
          ) : (
            <div className="nyi-snooze-wrap">
              <button
                type="button"
                className="nyi-btn nyi-btn-subtle"
                aria-expanded={snoozeMenuId === item.id}
                disabled={isBusy || isFading}
                onClick={event => {
                  event.stopPropagation();
                  setSnoozeMenuId(prev => (prev === item.id ? undefined : item.id));
                }}
              >
                {t("稍后")}
              </button>
              {snoozeMenuId === item.id && (
                <div className="nyi-snooze-menu" role="group" aria-label={t("选择延后时长")}>
                  <button
                    type="button"
                    className="nyi-btn nyi-btn-chip"
                    onClick={event => {
                      event.stopPropagation();
                      setSnoozeMenuId(undefined);
                      listRef.current?.focus({ preventScroll: true });
                      store?.snooze(item.id, "1h");
                    }}
                  >
                    {t("1 小时")}
                  </button>
                  <button
                    type="button"
                    className="nyi-btn nyi-btn-chip"
                    onClick={event => {
                      event.stopPropagation();
                      setSnoozeMenuId(undefined);
                      listRef.current?.focus({ preventScroll: true });
                      store?.snooze(item.id, "tomorrow");
                    }}
                  >
                    {t("明天")}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </article>
    );
  };

  const sections: Array<{ key: "decisions" | "failed" | "results"; title: string; items: InboxItem[] }> = [
    { key: "decisions", title: t("待审批/待回答"), items: view.decisions },
    { key: "failed", title: t("失败"), items: view.failed },
    { key: "results", title: t("已完成未读"), items: view.results },
  ];
  const hasAnyActive = sections.some(section => section.items.length > 0);
  const hasSnoozed = view.snoozed.length > 0;

  return (
    <dialog
      ref={dialogRef}
      className="nyi-dialog"
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }}
      onKeyDown={onDialogKeyDown}
      onClick={event => {
        if (event.target === event.currentTarget) dismiss();
      }}
    >
      <div className="nyi-panel" onClick={event => event.stopPropagation()}>
        <header className="nyi-header">
          <div className="nyi-header-title">
            <ClipboardCheck size={18} aria-hidden="true" />
            <h2 id={titleId}>{t("需要你处理")}</h2>
            {view.counts.activeDecisions > 0 && (
              <span className="nyi-section-count is-active" data-badge-tone="active">
                {view.counts.activeDecisions}
              </span>
            )}
            {view.counts.snoozedDecisions > 0 && (
              <span className="nyi-section-count is-muted" data-badge-tone="muted">
                {view.counts.snoozedDecisions}
              </span>
            )}
          </div>
          <div className="nyi-header-controls">
            <button
              type="button"
              className="nyi-icon-btn"
              aria-label={t("刷新")}
              title={t("刷新")}
              disabled={loading || Boolean(busyId)}
              onClick={() => { void store?.refresh(true); }}
            >
              <RefreshCw size={16} className={loading ? "spin" : undefined} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="nyi-icon-btn"
              aria-label={t("关闭")}
              title={t("关闭")}
              disabled={Boolean(busyId)}
              onClick={dismiss}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="nyi-shortcuts" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> {t("选择")}</span>
          <span><kbd>1</kbd> {t("允许")}</span>
          <span><kbd>2</kbd> {t("拒绝")}</span>
          <span><kbd>Enter</kbd> {t("打开")}</span>
          <span><kbd>Esc</kbd> {t("关闭")}</span>
        </div>

        <div ref={listRef} tabIndex={-1} className="nyi-body">
          {(actionError || loadError) && (
            <div className="nyi-alert" role="alert">
              <span>{actionError || loadError}</span>
              {actionError && (
                <button type="button" className="nyi-btn nyi-btn-subtle" onClick={() => setActionError("")}>
                  {t("知道了")}
                </button>
              )}
            </div>
          )}

          {!hasAnyActive && !hasSnoozed && (
            <div className="nyi-empty" role="status">
              <Inbox size={30} aria-hidden="true" />
              <strong>{t("当前没有需要你处理的事项")}</strong>
              <p>{t("所有待审批操作、提问、运行失败与新完成结果都会汇总在这里，不会自动过期。")}</p>
            </div>
          )}

          {sections.map(section =>
            section.items.length > 0 ? (
              <section
                key={section.key}
                className="nyi-section"
                data-nyi-section={section.key}
                aria-label={section.title}
              >
                <header className="nyi-section-header">
                  <h3>{section.title}</h3>
                  <span className="nyi-section-count">{section.items.length}</span>
                </header>
                <div className="nyi-section-list">
                  {section.items.map(item => renderItemCard(item))}
                </div>
              </section>
            ) : null,
          )}

          {hasSnoozed && (
            <details className="nyi-snoozed-group" data-nyi-section="snoozed">
              <summary className="nyi-snoozed-summary">
                <span>{t("稍后处理")}</span>
                <span className="nyi-section-count is-muted" data-badge-tone="muted">
                  {view.snoozed.length}
                </span>
              </summary>
              <div className="nyi-section-list nyi-snoozed-list">
                {view.snoozed.map(({ item, until }) => renderItemCard(item, { snoozedUntil: until }))}
              </div>
            </details>
          )}
        </div>
      </div>
    </dialog>
  );
}
