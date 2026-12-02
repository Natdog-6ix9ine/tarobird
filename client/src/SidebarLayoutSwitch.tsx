import { Bot, Check, LayoutGrid, MessagesSquare, PanelsTopLeft } from "lucide-react";
import { createContext, useContext } from "react";
import { t } from "./i18n.js";
import type { SidebarLayout } from "./storage.js";
import type { InboxFilter } from "./conversation-unread.js";
import "./sidebar-layout.css";

/** 全览 for the Host shell's sidebar; ADHD offers it too and leaves the board through its guarded exit. */
export const SidebarOverviewContext = createContext<{ active: boolean; open: () => void; close: () => void } | undefined>(undefined);

export function SidebarLayoutSwitch({ value, change, adhd }: { value: SidebarLayout; change: (value: SidebarLayout) => void; adhd?: { active?: boolean; disabled?: boolean; reason?: string; open: () => void } }) {
  const overview = useContext(SidebarOverviewContext);
  // The layout is set first: its owner may replace the whole preferences object, and leaving 全览 then updates that.
  const choose = (layout: SidebarLayout) => { change(layout); overview?.close(); };
  return <div className={`sidebar-layout-switch${overview ? " has-overview" : ""}`} role="group" aria-label={t("列表排列方式")}>
    <button type="button" disabled={!!adhd?.active && adhd.disabled} title={adhd?.active ? adhd.reason : undefined} aria-pressed={!adhd?.active && !overview?.active && value !== "conversations"} onClick={() => choose("bots")}><Bot size={14} aria-hidden="true"/>{t("按 Bot")}</button>
    <button type="button" disabled={!!adhd?.active && adhd.disabled} title={adhd?.active ? adhd.reason : undefined} aria-pressed={!adhd?.active && !overview?.active && value === "conversations"} onClick={() => choose("conversations")}><MessagesSquare size={14} aria-hidden="true"/>{t("按对话")}</button>
    {adhd && <button type="button" aria-label={t("打开 ADHD 模式")} aria-pressed={!!adhd.active} disabled={!adhd.active && adhd.disabled} title={adhd.reason} onClick={adhd.open}><PanelsTopLeft size={14} aria-hidden="true"/>ADHD</button>}
    {overview && <button type="button" aria-pressed={overview.active} disabled={!!adhd?.active && adhd.disabled} title={adhd?.active && adhd.disabled ? adhd.reason : t("对话全览")} onClick={overview.open}><LayoutGrid size={14} aria-hidden="true"/>{t("全览")}</button>}
  </div>;
}

/** 本主机 for the multi-Host sidebar, provided by the Host shell. */
export const CurrentHostFilterContext = createContext<{ on: boolean; hostName: string; show: () => void } | undefined>(undefined);

/** 全部 / 未读 / 待处理. 待处理 lists conversations where a Bot waits for the owner to answer a question.
 * With several Hosts, 本主机 is a fourth choice: every chat of the current Host. */
export function SidebarUnreadFilter({ filter, unreadCount, pendingCount, change }: { filter?: InboxFilter; unreadCount: number; pendingCount: number; change: (filter: InboxFilter | undefined) => void }) {
  const currentHost = useContext(CurrentHostFilterContext);
  // 全览 groups conversations by state itself; these filters do not apply to it.
  if (useContext(SidebarOverviewContext)?.active) return null;
  return <div className={`sidebar-unread-filter${currentHost ? " has-host-scope" : ""}`} role="group" aria-label={t("筛选会话")}>
    <button type="button" className="sidebar-filter-chip" aria-pressed={!filter && !currentHost?.on} onClick={() => change(undefined)}>{t("全部")}</button>
    <button type="button" className="sidebar-filter-chip" aria-pressed={filter === "unread"} onClick={() => change("unread")}>
      <span>{t("未读")}</span>
      {unreadCount > 0 && <>
        <span className="sidebar-unread-total" aria-hidden="true">{unreadCount}</span>
        <span className="screen-reader-only">{t("{0} 条未读", unreadCount)}</span>
      </>}
    </button>
    <button type="button" className="sidebar-filter-chip" aria-pressed={filter === "pending"} title={t("等你回答问题的对话")} onClick={() => change("pending")}>
      <span>{t("待处理")}</span>
      {pendingCount > 0 && <>
        <span className="sidebar-pending-total" aria-hidden="true">{pendingCount}</span>
        <span className="screen-reader-only">{t("{0} 个问题等你回答", pendingCount)}</span>
      </>}
    </button>
    {currentHost && <button type="button" className="sidebar-filter-chip" aria-pressed={currentHost.on} title={t("只看当前主机 {0} 的对话", currentHost.hostName)} onClick={currentHost.show}>{t("本主机")}</button>}
  </div>;
}

export function HostGroupingSwitch({ checked, change, menu = false }: { checked: boolean; change: (checked: boolean) => void; menu?: boolean }) {
  if (menu) return <button type="button" role="checkbox" aria-checked={checked} data-menu-keep onClick={() => change(!checked)}><span className="sidebar-list-toggle-mark" aria-hidden="true">{checked && <Check size={12}/>}</span><span>{t("按主机分组")}</span></button>;
  return <label className="sidebar-host-grouping"><input type="checkbox" checked={checked} onChange={event => change(event.target.checked)}/><span>{t("按主机分组")}</span></label>;
}

export function DisconnectedBotsSwitch({ checked, change, menu = false }: { checked: boolean; change: (checked: boolean) => void; menu?: boolean }) {
  if (menu) return <button type="button" role="checkbox" aria-checked={checked} data-menu-keep title={t("主机短暂断线时保留原列表，连续断线 5 分钟后才隐藏。勾选可一直显示未连接的 Bot。")} onClick={() => change(!checked)}><span className="sidebar-list-toggle-mark" aria-hidden="true">{checked && <Check size={12}/>}</span><span>{t("显示未连接 Bot")}</span></button>;
  return <label className="sidebar-host-grouping" title={t("主机短暂断线时保留原列表，连续断线 5 分钟后才隐藏。勾选可一直显示未连接的 Bot。")}><input type="checkbox" checked={checked} onChange={event => change(event.target.checked)}/><span>{t("显示未连接 Bot")}</span></label>;
}
