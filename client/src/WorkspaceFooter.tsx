import type { RefObject } from "react";
import { Activity, Archive, CalendarClock, Check, ChevronsUpDown, Cpu, FolderOpen, Monitor, MonitorCog, PanelsTopLeft, Plug, Plus, Puzzle, Settings, Wifi } from "lucide-react";
import { Avatar } from "./Avatar.js";
import { DesktopMenu } from "./DesktopMenu.js";
import { t, useLocale } from "./i18n.js";
import { hasScreenViewer } from "./mobile-screen-viewer-transport.js";

export type WorkspaceTool = "profile" | "settings" | "network" | "connection" | "screen" | "files" | "capabilities" | "schedules" | "operations" | "resources" | "archives" | "plugins";
type Props = {
  hostName: string; status: string; userId?: string; archivedCount: number;
  menuId: string; menuOpen: boolean; trigger: RefObject<HTMLButtonElement | null>;
  toggleMenu: () => void; closeMenu: () => void; open: (tool: WorkspaceTool) => void;
  openAdhd?: () => void; adhdBlocked?: boolean; hasNetwork?: boolean;
  resourcesAvailable?: boolean;
  /** Paired hosts (only with more than one); choosing one switches the App to it. */
  hosts?: { id: string; name: string; status: string; current: boolean }[]; selectHost?: (id: string) => void;
};

/** One footer for the ordinary inbox and ADHD; actions retain their owning host. */
export function WorkspaceFooter({ hostName, status, userId, archivedCount, menuId, menuOpen, trigger, toggleMenu, closeMenu, open, openAdhd, adhdBlocked, hasNetwork, resourcesAvailable, hosts, selectHost }: Props) {
  useLocale();
  const label = (value: string) => value === "online" ? t("已连接") : value === "connecting" ? t("连接中") : t("离线");
  const statusLabel = label(status);
  const switching = !!selectHost && !!hosts && hosts.length > 1;
  return <div className="sidebar-footer">
    {userId && <button className="icon-button" data-settings-entry="profile" aria-label={t("个人头像")} title={t("个人头像")} onClick={event => { event.currentTarget.focus(); open("profile"); }}><Avatar kind="user" id={userId} name={t("我")} size={26}/></button>}
    <button ref={trigger} className="workspace-trigger" aria-label={t("工作台：{0}，{1}", hostName, statusLabel)} aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined} onClick={toggleMenu}><span className="workspace-trigger-text"><small>{t("工作台")}</small><span><i className={`status-dot ${status}`}/><span>{hostName}</span></span></span><ChevronsUpDown size={14}/></button>
    <DesktopMenu id={menuId} label={t("工作台")} open={menuOpen} close={closeMenu} trigger={trigger} placement="up-start" className="workspace-menu">
      {switching ? <>
        <p className="desktop-menu-heading"><span>{t("切换主机")}</span></p>
        {hosts!.map(host => <button key={host.id} className={`workspace-host-option${host.current ? " is-current" : ""}`} aria-current={host.current || undefined} onClick={() => selectHost!(host.id)}>
          <i className={`status-dot ${host.status}`}/><span className="desktop-menu-label">{host.name}</span>
          <span className="desktop-menu-value">{host.current ? <>{t("当前")}<Check size={13} aria-hidden="true"/></> : host.status === "online" ? "" : label(host.status)}</span>
        </button>)}
        <hr/>
      </> : <p className="desktop-menu-heading"><i className={`status-dot ${status}`}/><span>{t("当前主机：{0}", hostName)}</span><span className="desktop-menu-value">{statusLabel}</span></p>}
      {openAdhd && <button disabled={adhdBlocked} onClick={openAdhd}><PanelsTopLeft size={16}/><span className="desktop-menu-label">{t("ADHD 多对话面板")}</span></button>}
      <button onClick={() => open("files")}><FolderOpen size={16}/><span className="desktop-menu-label">{t("文件中心")}</span></button>
      <button onClick={() => open("capabilities")}><Plug size={16}/><span className="desktop-menu-label">{t("Skills 与 MCP")}</span></button>
      <button onClick={() => open("plugins")}><Puzzle size={16}/><span className="desktop-menu-label">{t("插件市场")}</span></button>
      <button onClick={() => open("schedules")}><CalendarClock size={16}/><span className="desktop-menu-label">{t("定时任务")}</span></button>
      <button onClick={() => open("operations")}><Activity size={16}/><span className="desktop-menu-label">{t("运行状态")}</span></button>
      {resourcesAvailable && <button onClick={() => open("resources")}><Cpu size={16}/><span className="desktop-menu-label">{t("资源管理")}</span></button>}
      <button onClick={() => open("archives")}><Archive size={16}/><span className="desktop-menu-label">{t("已归档对话")}</span>{archivedCount > 0 && <span className="desktop-menu-value">{archivedCount}</span>}</button>
      <hr/><button data-settings-entry={hasNetwork ? "network" : "connection"} onClick={() => open(hasNetwork ? "network" : "connection")}><Wifi size={16}/><span className="desktop-menu-label">{hasNetwork ? t("网络与连接") : t("连接状态与线路")}</span></button>
      {hasScreenViewer() && <button data-settings-entry="screen" onClick={() => open("screen")}><MonitorCog size={16}/><span className="desktop-menu-label">{t("屏幕控制设置")}</span></button>}
    </DesktopMenu>
    <button className="icon-button" data-settings-entry="settings" aria-label={t("设置")} onClick={event => { event.currentTarget.focus(); open("settings"); }}><Settings size={19}/></button>
  </div>;
}
