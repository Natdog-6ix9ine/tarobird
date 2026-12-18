import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChevronRight, CornerDownRight, GitBranch, LoaderCircle } from "lucide-react";
import type { Message } from "../../src/client-protocol/index.js";
import type { HubConnection } from "./connection.js";
import { RunPresentation } from "./RunPresentation.js";
import { useRunDisclosure } from "./use-run-disclosure.js";
import { useConnectionSelection } from "./connection-selection.js";
import { taskCounts, taskPhase, type BackgroundTaskGroup as Group } from "./background-task-groups.js";
import { t, useLocale } from "./i18n.js";
import "./background-task-groups.css";

type FocusRequest = { messageId?: string; taskId?: string };
type View = { expanded: boolean; embedded: boolean; focus?: FocusRequest };
const views = new Map<string, View>();
function rememberView(key: string, view: View) { views.delete(key); views.set(key, view); while (views.size > 64) views.delete(views.keys().next().value!); }
function groupViewKey(connection: HubConnection, group: Group) {
  return JSON.stringify([connection.identity.hubPublicKey, connection.identity.deviceId, group.key]);
}
export function taskGroupOpenedOutsideTurn(connection: HubConnection, group: Group) {
  return views.get(groupViewKey(connection, group))?.embedded === false;
}

function Summary({ group, offline = false }: { group: Group; offline?: boolean }) {
  const counts = taskCounts(group);
  const waiting = group.tasks.filter(task => ["waiting_approval", "waiting_answer"].includes(taskPhase(task))).length;
  const running = counts.running - waiting;
  return <>{[
    offline && counts.running > 0 && <span key="offline" className="is-error">{t("后台任务状态待确认")}</span>,
    !offline && running > 0 && <span key="running" className="is-running">{t("{0} 运行中", running)}</span>,
    waiting > 0 && <span key="waiting" className="is-waiting">{t("{0} 等待处理", waiting)}</span>,
    counts.done > 0 && <span key="done">{t("{0} 完成", counts.done)}</span>,
    counts.error > 0 && <span key="error" className="is-error">{t("{0} 失败", counts.error)}</span>,
    counts.interrupted > 0 && <span key="interrupted">{t("{0} 中断", counts.interrupted)}</span>,
    counts.unknown > 0 && <span key="unknown">{t("{0} 待确认", counts.unknown)}</span>,
  ].filter(Boolean).map((part, i) => <span key={i}>{i > 0 && " · "}{part}</span>)}</>;
}

function TaskMember({ messageId, completed, children }: { messageId: string; completed: boolean; children: ReactNode }) {
  const restore = useRef({ reader: false, focus: false });
  const handoff = useCallback((member: HTMLDivElement | null) => {
    if (!member) return;
    if (restore.current.reader || restore.current.focus) {
      const row = member.querySelector<HTMLButtonElement>(".background-task-row");
      if (restore.current.reader && row?.getAttribute("aria-expanded") === "false") row.click();
      if (restore.current.focus) row?.focus({ preventScroll: true });
    }
    return () => {
      restore.current.reader = !!member.querySelector('.run-process-trigger[aria-expanded="true"]');
      restore.current.focus = member.contains(document.activeElement);
    };
  }, []);
  return <div ref={handoff} key={completed ? "complete" : "active"} data-background-message-id={messageId}>{children}</div>;
}

export const BackgroundTaskGroup = memo(function BackgroundTaskGroup({ group, connection, focusRequest, original, locate, embedded = false }: { embedded?: boolean; original?: Message; locate?: (conversationId: string, messageId: string) => void; focusRequest?: FocusRequest; group: Group; connection: HubConnection }) {
  useLocale();
  const { online } = useConnectionSelection(connection, value => ({ online: value.state.status === "online" && !!value.state.bots.find(bot => bot.id === group.anchor.authorId)?.online }));
  const backgroundSource = useMemo(() => group.anchor.replyTo && locate ? { original, open: () => locate(group.anchor.conversationId, group.anchor.replyTo!) } : undefined, [original, locate, group.anchor.conversationId, group.anchor.replyTo]);
  const active = taskCounts(group).running > 0;
  const viewKey = groupViewKey(connection, group);
  const remembered = views.get(viewKey);
  const [choice, setChoice] = useState<{ key: string; expanded: boolean }>();
  const expanded = choice?.key === viewKey ? choice.expanded : remembered?.expanded ?? false;
  const showRows = useRunDisclosure(expanded);
  const rowsId = useId();
  function choose(next: boolean, focus = remembered?.focus) {
    rememberView(viewKey, { expanded: next, embedded, focus });
    setChoice({ key: viewKey, expanded: next });
  }
  const heading = useRef<HTMLButtonElement>(null), rows = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const target = focusRequest?.taskId ?? focusRequest?.messageId;
    if (!target || remembered?.focus === focusRequest || !group.tasks.some(task => task.message.id === target)) return;
    choose(true, focusRequest);
    const focus = () => {
      const button = rows.current?.querySelector<HTMLButtonElement>(`[data-background-message-id="${CSS.escape(target)}"] .background-task-row`);
      if (!button || button.closest("[inert]")) return;
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: "nearest", behavior: "instant" });
    };
    const timer = window.setTimeout(focus, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 190);
    return () => clearTimeout(timer);
  }, [focusRequest, viewKey]);
  return <section className={`background-task-group${expanded ? " is-expanded" : " is-collapsed"}`} data-background-group-id={group.anchor.id} aria-label={t("后台任务组")} onContextMenu={event => event.stopPropagation()}>
    <button type="button" className="background-group-heading" ref={heading} aria-controls={rowsId} aria-expanded={expanded} onClick={() => choose(!expanded)}>
      <CornerDownRight size={14} aria-hidden="true"/>
      {active && online && <LoaderCircle className="spin" size={13} aria-hidden="true"/>}
      <span className="background-group-title">{t("{0} 个后台任务", group.tasks.length)} · <Summary group={group} offline={!online}/></span>
      <ChevronRight size={14} aria-hidden="true"/>
    </button>
    <div ref={rows} id={rowsId} className="background-disclosure" inert={!expanded}>
      <div className="background-group-rows">
        {showRows && group.tasks.map(task => <TaskMember key={JSON.stringify([task.message.id, task.run.id])} messageId={task.message.id} completed={taskPhase(task) === "done" && task.message.status === "complete"}>
          <RunPresentation compact compactReturnFocus={heading} backgroundSource={backgroundSource} run={task.run} block={task.block} message={task.message} connection={connection}/>
        </TaskMember>)}
      </div>
    </div>
  </section>;
});

/** Observe actual rectangles inside this conversation's scrollport. Virtualized
 * unmounted cards count as offscreen; overscan alone never means visible. */
export function BackgroundTaskDock({ groups, connection, viewport, active, locate, children }: { groups: Group[]; connection: HubConnection; viewport: RefObject<HTMLDivElement | null>; active: boolean; locate: (conversationId: string, messageId: string) => void; children?: (dock: ReactNode, hasActiveGroups: boolean) => ReactNode }) {
  useLocale(); const state = useConnectionSelection(connection, value => ({ online: value.state.status === "online", bots: value.state.bots }));
  const running = groups.filter(group => taskCounts(group).running > 0), signature = running.map(group => group.anchor.id).join("\0");
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  useLayoutEffect(() => {
    const root = viewport.current;
    if (!active || !root || !signature) { setVisible(previous => previous.size ? new Set() : previous); return; }
    const ids = new Set(signature.split("\0")); let frame = 0;
    const check = () => {
      frame = 0; const bounds = root.getBoundingClientRect(), next = new Set<string>();
      root.querySelectorAll<HTMLElement>("[data-background-group-id]").forEach(element => {
        const id = element.dataset.backgroundGroupId!, rect = element.getBoundingClientRect();
        if (ids.has(id) && rect.height > 0 && rect.bottom > bounds.top + 1 && rect.top < bounds.bottom - 1 && rect.right > bounds.left && rect.left < bounds.right) next.add(id);
      });
      setVisible(previous => previous.size === next.size && [...previous].every(id => next.has(id)) ? previous : next);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(check); };
    check(); root.addEventListener("scroll", schedule, { passive: true });
    const resize = new ResizeObserver(schedule); resize.observe(root);
    const mutation = new MutationObserver(schedule); mutation.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "hidden"] });
    window.addEventListener("resize", schedule);
    return () => { root.removeEventListener("scroll", schedule); window.removeEventListener("resize", schedule); resize.disconnect(); mutation.disconnect(); cancelAnimationFrame(frame); };
  }, [active, signature, viewport]);
  const offscreen = running.filter(group => !visible.has(group.anchor.id)), group = offscreen[0];
  const online = state.online && !!state.bots.find(bot => bot.id === group?.anchor.authorId)?.online;
  const dock = active && group ? <button type="button" className="background-task-dock" aria-label={t("定位后台任务组")} onClick={() => locate(group.anchor.conversationId, group.anchor.id)}>
    <GitBranch size={14}/><span><small className="background-dock-scope">{t("本组")}</small>{online ? <Summary group={group}/> : t("后台任务状态待确认")}</span>
    {offscreen.length > 1 && <small>{t("另 {0} 组", offscreen.length - 1)}</small>}
    <ChevronRight size={14}/>
  </button> : null;
  // Compose the existing read-only locator with native management. Counts and
  // control handles never cross this boundary; the two sources are not joined.
  return children ? children(dock, running.length > 0) : dock;
}
