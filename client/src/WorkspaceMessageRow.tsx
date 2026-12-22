import { memo, type ReactNode } from "react";
import { Check, Copy, Forward, LoaderCircle, MessageSquare, Reply, RotateCcw } from "lucide-react";
import type { Message } from "../../src/client-protocol/index.js";
import type { HubConnection } from "./connection.js";
import { BackgroundTaskGroup, taskGroupOpenedOutsideTurn } from "./BackgroundTaskGroup.js";
import { taskGroupDisplay, type BackgroundTaskGroup as BackgroundTaskGroupModel } from "./background-task-groups.js";
import { clientNativeRun, isMessageContinued } from "./run-continuation.js";
import type { FoldedTask } from "./background-task-groups.js";
import { FoldedTaskSteps } from "./RunPresentation.js";
import { nativeRun } from "../../src/client-protocol/run.js";
import { TurnProcessContext } from "./run-reader-state.js";
import { ConversationMessageContent } from "./ConversationMessageContent.js";
import { HistoryExclusion } from "./ConversationHistoryDialog.js";
import { DispatchNotice } from "./DispatchTickets.js";
import { GoogleExport } from "./Content.js";
import { UserReplyStatus } from "./UserReplyStatus.js";
import type { UserReply } from "./user-reply-status.js";
import { WidgetComposeProvider } from "./widget-compose.js";
import { formatMessageTime } from "./conversation-inbox.js";
import { messageExcerpt } from "./MessageReference.js";
import { isAgentBusRecord } from "./agent-bus-record.js";
import { isTranscriptionMessage } from "../../src/client-protocol/voice-presentation.js";
import { t, type Locale } from "./i18n.js";
import "./workspace-message-row.css";

// Host audio transcription is not a Bot reply, so it never shows Bot typing dots.
const presence = (message: Message) =>
  message.authorType !== "bot" || isAgentBusRecord(message) || isTranscriptionMessage(message) || isMessageContinued(message)
    ? ""
    : message.status === "streaming"
      ? " is-working"
      : message.status === "pending"
        ? " is-pending"
        : "";

export type WorkspaceMessageRowProps = {
  message: Message;
  /** Stable row identity (`messageRowKey` or background group key); survives the pending to canonical ID change. */
  rowKey: string;
  /** Set while the row is an online outbox item rendered as a normal bubble. */
  pending?: { sent: boolean; syncing: boolean };
  index: number;
  start: number;
  measureRef: (node: HTMLElement | null) => void;
  connection: HubConnection;
  locale: Locale;
  localDay: number;
  phone: boolean;
  compactTime: boolean;
  live: boolean;
  isGroup: boolean;
  /** Number of Bots in the group conversation (direct chats have one). */
  groupBotCount?: number;
  archived: boolean;
  groupSending: boolean;
  retryBlocked: boolean;
  canRetryMessage: boolean;
  isTicketNoticeRow: boolean;
  copiedHere: boolean;
  focusedHere: boolean;
  focusRequest?: { conversationId: string; messageId?: string; searchQuery?: string; taskId?: string };
  sheetExpanded?: boolean;
  deletionActive: boolean;
  deletionSelected: boolean;
  renderDeletionCheck?: (id: string) => ReactNode;
  authorLabel: string;
  botLabel?: string;
  botName?: string;
  scheduledName: string;
  original?: Message;
  referenceAuthor?: string;
  draftActions?: ReactNode;
  referenceAvailable: boolean;
  backgroundGroup?: BackgroundTaskGroupModel;
  turnGroups?: BackgroundTaskGroupModel[];
  foldedTasks?: FoldedTask[];
  taskTarget?: { messageId: string; taskId: string };
  userReplies?: UserReply[];
  labels: ReadonlyMap<string, string>;
  widgetOwner: string;
  widgetActive: boolean;
  widgetScope: string;
  onLocate: (conversationId: string, messageId: string, taskId?: string) => void;
  onWidgetCompose: (message: Message, text: string) => boolean;
  onPreparePlainText: (message: Message) => void;
  onCopy: (message: Message) => void;
  onQuote: (message: Message) => void;
  onForward: (message: Message, trigger: HTMLElement) => void;
  onRetry: (message: Message) => void;
  onOpenSheet: (message: Message, trigger: HTMLElement) => void;
  onDeletionToggle: (id: string) => void;
  onDeletionClose: () => void;
};

/**
 * Memoized virtualized message row. Keeps typing in the composer, opening
 * menus, or streaming other messages from re-rendering unchanged rows.
 */
export const WorkspaceMessageRow = memo(function WorkspaceMessageRow({
  message,
  rowKey,
  pending,
  index,
  start,
  measureRef,
  connection,
  locale,
  localDay,
  phone,
  compactTime,
  live,
  isGroup,
  groupBotCount,
  archived,
  groupSending,
  retryBlocked,
  canRetryMessage,
  isTicketNoticeRow,
  copiedHere,
  focusedHere,
  focusRequest,
  sheetExpanded,
  deletionActive,
  deletionSelected,
  renderDeletionCheck,
  authorLabel,
  botLabel,
  botName,
  scheduledName,
  original,
  referenceAuthor,
  draftActions,
  referenceAvailable,
  backgroundGroup,
  turnGroups,
  foldedTasks,
  taskTarget,
  userReplies,
  labels,
  widgetOwner,
  widgetActive,
  widgetScope,
  onLocate,
  onWidgetCompose,
  onPreparePlainText,
  onCopy,
  onQuote,
  onForward,
  onRetry,
  onOpenSheet,
  onDeletionToggle,
  onDeletionClose,
}: WorkspaceMessageRowProps) {
  // Invalidates memo once per calendar day so relative timestamps update across local midnight.
  void localDay;
  if (isTicketNoticeRow) {
    return (
      <article
        ref={measureRef}
        data-index={index}
        data-message-id={message.id}
        data-row-key={rowKey}
        className="message dispatch-notice-row"
        style={{ transform: `translateY(${start}px)` }}
      >
        <DispatchNotice message={message} />
      </article>
    );
  }

  const scheduled = message.groupDiscussion?.role === "input";
  const hasBackgroundGroup = !!backgroundGroup;
  const continued = isMessageContinued(message);
  const completed = turnGroups && (continued || message.status === "complete" && message.blocks.some(block => block.type === "card" && clientNativeRun(block)?.phase === "done"));
  const target = focusRequest?.taskId ?? focusRequest?.messageId;
  const folded: ReactNode[] = [], visible: ReactNode[] = [];
  for (const group of turnGroups ?? []) {
    const embedded = !!completed && taskGroupDisplay(group) === "done" && !taskGroupOpenedOutsideTurn(connection, group)
      && !group.tasks.some(task => task.message.id === target);
    (embedded ? folded : visible).push(<BackgroundTaskGroup key={group.key} embedded={embedded} group={group} connection={connection} original={original} locate={onLocate} focusRequest={focusRequest}/>);
  }
  // An outbox bubble is not a stored message yet: no selection, sheet, or actions.
  const selecting = !pending && deletionActive;
  // Direct chats and project SuperAgent chats have one assistant: its name adds
  // noise above every reply. Groups keep the author line only when several Bots
  // are talking, where it tells replies apart.
  const singleAuthor = message.authorType === "bot" && !(isGroup && (groupBotCount ?? 2) > 1);

  return (
    <article
      ref={measureRef}
      data-index={index}
      data-message-id={message.id}
      data-row-key={rowKey}
      tabIndex={0}
      role={selecting ? "checkbox" : undefined}
      aria-checked={selecting ? deletionSelected : undefined}
      aria-label={selecting ? t("选择消息：{0}", messageExcerpt(message).slice(0, 80) || authorLabel) : undefined}
      aria-haspopup={!pending && phone && !deletionActive && !scheduled && !hasBackgroundGroup ? "dialog" : undefined}
      aria-expanded={!pending && phone && !deletionActive && !scheduled && !hasBackgroundGroup ? sheetExpanded : undefined}
      onKeyDown={(event) => {
        if (pending) return;
        if (deletionActive) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            onDeletionToggle(message.id);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onDeletionClose();
          }
          return;
        }
        if (
          phone &&
          !hasBackgroundGroup &&
          event.target === event.currentTarget &&
          (event.key === "Enter" || event.key === " " || event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))
        ) {
          event.preventDefault();
          event.stopPropagation();
          onOpenSheet(message, event.currentTarget);
        }
      }}
      onClick={(event) => {
        if (pending) return;
        if (deletionActive) {
          event.preventDefault();
          event.stopPropagation();
          onDeletionToggle(message.id);
          return;
        }
        if (phone && !hasBackgroundGroup && event.detail === 0 && event.target === event.currentTarget) {
          onOpenSheet(message, event.currentTarget);
        }
      }}
      className={`message ${message.authorType}${pending ? " is-pending-outbox" : ""} ${scheduled ? "is-discussion-input" : ""} ${
        selecting ? `is-selecting ${deletionSelected ? "is-selected" : ""}` : ""
      } ${focusedHere ? "focused-message" : ""}${singleAuthor ? " is-single-author" : ""}`}
      style={{ transform: `translateY(${start}px)` }}
    >
      {selecting && renderDeletionCheck?.(message.id)}
      <div className="message-selection-content" inert={selecting || undefined}>
        <div className={`message-body${live ? presence(message) : ""}`}>
          <div className="message-meta">
            <strong>{message.botSource?.botName ?? botLabel ?? botName ?? authorLabel}</strong>
            <time>{formatMessageTime(message.createdAt, locale, compactTime)}</time>
            <HistoryExclusion message={message} />
            {pending ? (
              <span className="user-reply-status message-send-status" role="status">
                <span className={`user-reply-state${pending.sent ? " is-done" : " is-sending"}`}>
                  {pending.sent ? <Check /> : <LoaderCircle className="reply-status-spinner" />}
                  <span>{pending.sent ? t("已发送") : pending.syncing ? t("正在同步发送状态…") : t("发送中…")}</span>
                </span>
              </span>
            ) : (
              message.authorType === "user" && <UserReplyStatus replies={userReplies} group={isGroup} labels={labels} />
            )}
            {phone && (
              <span className="message-action-status" aria-live="polite">
                {copiedHere ? t("已复制") : ""}
              </span>
            )}
            {!pending && !phone && !scheduled && !hasBackgroundGroup && (
              <div className="message-actions">
                <button
                  aria-label={t("复制消息")}
                  onPointerDown={() => onPreparePlainText(message)}
                  onClick={() => onCopy(message)}
                >
                  <Copy size={13} />
                </button>
                <button
                  aria-label={t("引用回复")}
                  title={t("引用回复")}
                  disabled={groupSending || archived}
                  onClick={() => onQuote(message)}
                >
                  <MessageSquare size={13} />
                  <span>{t("引用")}</span>
                </button>
                <button
                  aria-label={t("转发消息")}
                  title={!continued && message.status === "streaming" ? t("生成完成后可转发") : t("转发消息")}
                  disabled={!continued && !["complete", "error"].includes(message.status)}
                  onClick={(event) => onForward(message, event.currentTarget)}
                >
                  <Forward size={13} />
                  <span>{t("转发")}</span>
                </button>
                {message.authorType === "bot" && message.replyTo && (
                  <button
                    aria-label={t("查看回复对应的消息")}
                    title={t("查看回复对应的消息")}
                    disabled={!original || original.conversationId !== message.conversationId || original.status === "deleted"}
                    onClick={() => onLocate(message.conversationId, message.replyTo!)}
                  >
                    <Reply size={13} />
                  </button>
                )}
                <GoogleExport connection={connection} messageId={message.id} />
                {canRetryMessage && (
                  <button
                    aria-label={t("重新发送消息")}
                    disabled={retryBlocked}
                    title={retryBlocked ? t("对话已归档，恢复后可重新发送。") : t("重新发送消息")}
                    onClick={() => onRetry(message)}
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
              </div>
            )}
          </div>
          {message.botSource && (
            <div className="bot-message-source" title={`${message.botSource.hostId}/${message.botSource.botId}`}>
              <span>{t("来自 {0} · {1}", message.botSource.hostName, message.botSource.botName)}</span>
              <small>{t("转发 {0} 层", message.botSource.hops)}</small>
            </div>
          )}
          <WidgetComposeProvider owner={widgetOwner} active={widgetActive} scope={widgetScope} message={message} compose={onWidgetCompose}>
            {backgroundGroup ? (
              <BackgroundTaskGroup
                group={backgroundGroup}
                connection={connection}
                original={original}
                locate={onLocate}
                focusRequest={focusRequest}
              />
            ) : (
              <TurnProcessContext.Provider value={foldedTasks?.length ? <>{folded}<FoldedTaskSteps tasks={foldedTasks} connection={connection}/></> : folded.length ? folded : null}>
              <ConversationMessageContent
                taskTarget={taskTarget}
                focusRequest={focusRequest}
                message={message}
                original={original}
                referenceAuthor={referenceAuthor}
                referenceAvailable={referenceAvailable}
                scheduledName={scheduledName}
                connection={connection}
                locate={onLocate}
              />
              </TurnProcessContext.Provider>
            )}
            {visible}
          </WidgetComposeProvider>
          {draftActions}
        </div>
      </div>
    </article>
  );
});
