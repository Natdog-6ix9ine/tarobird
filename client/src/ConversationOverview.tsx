import { ChevronDown, Maximize2, Minimize2 } from "lucide-react";
import { useEffect, useId, useRef, useSyncExternalStore, type ReactNode } from "react";
import { AgentAvatar } from "./AgentAvatar.js";
import { AvatarProvider, ConversationAvatar } from "./Avatar.js";
import type { AgentState } from "./agent-state.js";
import type { InboxHost, InboxRow } from "./conversation-inbox.js";
import { OVERVIEW_GROUPS, overviewFoldKey, overviewFolds, overviewGroups, stableOverviewOrder, subscribeOverviewFolds, toggleOverviewFold, type OverviewGroup, type OverviewPlaces } from "./conversation-overview-groups.js";
import { t } from "./i18n.js";
import "./conversation-overview.css";

/** 对话全览 (owner, 2026-11-29): every conversation as an avatar tile, by Host, then 工作中 / 已完成 · 未读 / 待机中.
 * A conversation moves between groups as its avatar state changes; there are no folders or Bot groups here. */
export type OverviewHost = InboxHost;
const GROUP_LABEL: Record<OverviewGroup, string> = { working: "工作中", done: "已完成 · 未读", idle: "待机中" };
/** Tiles do not slide between places (owner, 2026-11-29: 「动画飞来飞去」); each avatar keeps its own state motion.
 * Order inside a group is the moment the conversation entered it, so replies do not reshuffle a group. */
function useOverviewGroups(showDisconnectedBots: boolean) {
  const places = useRef<OverviewPlaces>(new Map());
  return (host: OverviewHost) => stableOverviewOrder(overviewGroups(host, showDisconnectedBots), places.current, Date.now());
}

function stateLabel(state: AgentState) {
  return state === "ask" ? t("等你处理") : state === "working" ? t("工作中") : state === "failed" ? t("回复失败") : state === "done" ? t("已完成") : t("待机中");
}

function Tile({ row, size, current, open }: { row: InboxRow; size: number; current: boolean; open: () => void }) {
  const title = row.conversation.title;
  return <button type="button" className="overview-tile" data-tile={row.key} data-conversation-id={row.conversation.id} aria-current={current ? "page" : undefined} title={title} aria-label={t("{0}，{1}", title, stateLabel(row.agent.state))} onClick={open}>
    <span className="overview-picture">
      <AgentAvatar signal={row.agent} size={size} className={`avatar ${row.conversation.type}`}><ConversationAvatar conversation={row.conversation} size={size}/></AgentAvatar>
      {row.agent.state === "ask" && <i className="overview-ask" aria-hidden="true">?</i>}
    </span>
    <span className="overview-name">{title}</span>
  </button>;
}

export type OverviewSelection = { hostId: string; conversationId: string } | undefined;

/** One Host: its name, then its three groups. Each Host keeps its own avatar provider and connection. */
function HostSection({ host, groups, size, current, open, lanes, trailing }: { host: OverviewHost; groups: Record<OverviewGroup, InboxRow[]>; size: number; current: OverviewSelection; open: (hostId: string, conversationId: string) => void; lanes?: boolean; trailing?: ReactNode }) {
  const total = OVERVIEW_GROUPS.reduce((sum, key) => sum + groups[key].length, 0);
  const folds = useSyncExternalStore(subscribeOverviewFolds, overviewFolds, overviewFolds), id = useId();
  return <section className="overview-host" aria-label={host.name} data-host-id={host.id}>
    <div className="overview-host-head"><strong>{host.name}</strong><span>{t("{0} 个对话", total)}</span>{trailing}</div>
    <AvatarProvider connection={host.connection} conversations={host.conversations} directory={host.bots}>
      {total === 0 && <p className="overview-empty">{t("暂无对话")}</p>}
      {OVERVIEW_GROUPS.map(key => { const foldKey = overviewFoldKey(host.id, key), folded = folds.has(foldKey); return groups[key].length > 0 && <div key={key} className="overview-group" role="group" aria-label={`${host.name} · ${t(GROUP_LABEL[key])}`} data-group={key} data-folded={folded || undefined}>
        {/* Each group folds and unfolds with one tap (owner, 2026-11-29), remembered on this device. */}
        <button type="button" className="overview-group-head" aria-expanded={!folded} aria-controls={`${id}-${key}`} title={folded ? t("展开") : t("收起")} onClick={() => toggleOverviewFold(foldKey)}>
          <ChevronDown size={13} className="overview-fold" aria-hidden="true"/><i data-group={key} aria-hidden="true"/><b>{t(GROUP_LABEL[key])}</b><span>{groups[key].length}</span>
        </button>
        <div id={`${id}-${key}`} hidden={folded} className={`overview-grid${lanes ? " is-lane" : ""}`}>{groups[key].map(row => <Tile key={row.key} row={row} size={size}
          current={current?.hostId === host.id && current.conversationId === row.conversation.id} open={() => open(host.id, row.conversation.id)}/>)}</div>
      </div>; })}
    </AvatarProvider>
  </section>;
}

/** A: the sidebar list. The expand button sits on the first Host's line instead of taking a row of its own. */
export function OverviewSidebar({ hosts, showDisconnectedBots, current, open, expand }: { hosts: OverviewHost[]; showDisconnectedBots: boolean; current: OverviewSelection; open: (hostId: string, conversationId: string) => void; expand: () => void }) {
  const groupsOf = useOverviewGroups(showDisconnectedBots);
  // The same scroll container as the other sidebar lists, so long lists scroll and keep their place the same way.
  return <div className="host-directory"><div className="conversation-overview is-sidebar">
    {hosts.map((host, index) => <HostSection key={host.id} host={host} groups={groupsOf(host)} size={36} current={current} open={open}
      trailing={index === 0 ? <button type="button" className="icon-button overview-expand" aria-label={t("展开对话全览")} title={t("展开对话全览")} onClick={expand}><Maximize2 size={15}/></button> : undefined}/>)}
    {!hosts.length && <p className="overview-empty">{t("暂无对话")}</p>}
  </div></div>;
}

/** B, the sidebar beside the board: each Host's counts. */
export function OverviewSummary({ hosts, showDisconnectedBots }: { hosts: OverviewHost[]; showDisconnectedBots: boolean }) {
  return <div className="overview-summary">{hosts.map(host => {
    const groups = overviewGroups(host, showDisconnectedBots);
    return <p key={host.id}><strong>{host.name}</strong><span>{OVERVIEW_GROUPS.map(key => `${t(GROUP_LABEL[key])} ${groups[key].length}`).join(" · ")}</span></p>;
  })}</div>;
}

/** B: the main area. One full-width card per Host, the three groups as lanes, so every Host lines up the same way. */
export function OverviewBoard({ hosts, showDisconnectedBots, open, collapse }: { hosts: OverviewHost[]; showDisconnectedBots: boolean; open: (hostId: string, conversationId: string) => void; collapse: () => void }) {
  const back = useRef<HTMLButtonElement>(null), groupsOf = useOverviewGroups(showDisconnectedBots);
  // The expand button was in the sidebar it replaces: start keyboard focus here, and let Escape go back.
  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
      event.preventDefault(); collapse();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [collapse]);
  return <main className="conversation-overview is-board" aria-label={t("对话全览")}>
    <header className="overview-board-head">
      <button ref={back} type="button" className="overview-collapse" onClick={collapse}><Minimize2 size={14}/>{t("收起到侧栏")}</button>
    </header>
    {hosts.map(host => <HostSection key={host.id} host={host} groups={groupsOf(host)} size={52} current={undefined} open={open} lanes/>)}
    {!hosts.length && <p className="overview-empty">{t("暂无对话")}</p>}
  </main>;
}
