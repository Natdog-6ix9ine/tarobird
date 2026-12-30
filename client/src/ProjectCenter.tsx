import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Archive, ChevronRight, Folder, MoreHorizontal, Pin, Settings } from "lucide-react";
import { type Project, type ProjectEdit } from "../../src/client-protocol/projects.js";
import { useProjectDirectory } from "./teamwork/ProjectDirectory.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { DesktopMenu, DesktopMenuPortalContext } from "./DesktopMenu.js";
import { NewBot } from "./NewBot.js";
import { ProjectNav, ProjectTabsSkeleton, ProjectViewContext } from "./ProjectViews.js";
import { t, useLocale } from "./i18n.js";
import { useNeedsYouInboxStore } from "./needs-you-inbox.js";
import { InboxActions } from "./SidebarControls.js";
import { CreateProjectForm } from "./teamwork/ProjectCreateForm.js";
import { ProjectSettings } from "./teamwork/ProjectSettings.js";
import { projectActionError } from "./teamwork/project-errors.js";
import "./projects.css";

/** `enabled` is the sticky navigation mode (a project Host); `live` gates network work and writes.
 * Offline, the last directory stays visible and nothing switches back to the legacy sidebar. */
export function useProjects(connection: HubConnection, enabled: boolean, selected: string, live = enabled) {
  const { directory, items, loaded, failed } = useProjectDirectory(connection, enabled);
  const [page, setPage] = useState<"create" | "detail">();
  const current = items.find(item => item.conversationId === selected);
  const last = useRef<string | undefined>(undefined);
  if (current) last.current = current.id;
  /** Where 工程 leads from the assistant's chat: the project that was open last, else the first one. */
  const recent = items.find(item => item.id === last.current && !item.archived) ?? items.find(item => !item.archived);
  const refresh = () => { if (live) void directory?.refresh(); };
  const updateProject = (project: Project) => directory?.accept(project);
  useEffect(() => { if (!enabled) setPage(undefined); }, [connection, enabled]);
  // Back online: refresh the directory that stayed visible while offline.
  const wasLive = useRef(live);
  useEffect(() => { if (enabled && live && !wasLive.current) void directory?.refresh(); wasLive.current = live; }, [directory, enabled, live]);
  return { enabled, live, items, current, recent, page, setPage, failed, loaded, refresh, updateProject, connection };
}

type Center = ReturnType<typeof useProjects>;

function ProjectGroups({ items, render }: { items: Project[]; render: (item: Project) => ReactNode }) {
  const storageKey = "tarobird.project-groups.v1";
  const [folded, setFolded] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      return saved === null ? ["archive"] : saved.split(",").filter(Boolean);
    } catch { return ["archive"]; }
  });
  const groups = [
    { id: "pinned", title: t("置顶"), items: items.filter(item => item.pinned && !item.archived) },
    { id: "regular", title: t("普通"), items: items.filter(item => !item.pinned && !item.archived) },
    { id: "archive", title: t("归档"), items: items.filter(item => item.archived) },
  ].filter(group => group.id === "regular" || group.items.length);
  return <>{groups.map(group => {
    const collapsed = folded.includes(group.id);
    return <section className="prj-group" key={group.id}>
      <button type="button" className="prj-section" aria-expanded={!collapsed} onClick={() => {
        const next = collapsed ? folded.filter(id => id !== group.id) : [...folded, group.id];
        setFolded(next); try { localStorage.setItem(storageKey, next.join(",")); } catch {}
      }}><ChevronRight size={14} aria-hidden="true"/>{group.title}<small>{group.items.length}</small></button>
      {!collapsed && group.items.map(render)}
    </section>;
  })}</>;
}

type ProjectEditAction = (item: Project, changes: ProjectEdit) => Promise<void>;

function ProjectRow({ item, center, open, working, edit, attention }: {
  item: Project; center: Center; open: (id: string) => void; working: boolean; edit: ProjectEditAction; attention: number;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const archived = item.archived;
  const label = `${item.name}${item.folders.length ? `\n${item.folders.join("\n")}` : ""}`;
  const action = (run: () => void) => () => { setMenuOpen(false); run(); };
  return <div className="prj-row prj-item" data-selected={item.id === center.current?.id}>
    <button type="button" className="prj-title" title={label} disabled={archived} onClick={() => open(item.conversationId)}>
      {archived ? <Archive size={15} aria-hidden="true"/> : item.pinned ? <Pin size={15} aria-hidden="true"/> : <Folder size={15} aria-hidden="true"/>}
      <span className="prj-name">{item.name}</span>
    </button>
    {attention > 0 && <span className="prj-attention" title={t("{0} 项待你处理", attention)} aria-label={t("{0} 项待你处理", attention)}>{attention}</span>}
    <button ref={triggerRef} type="button" className="icon-button prj-more" aria-label={t("工程操作：{0}", item.name)} title={t("工程操作：{0}", item.name)} aria-haspopup="true" aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined} onClick={() => setMenuOpen(value => !value)}><MoreHorizontal size={16} aria-hidden="true"/></button>
    <DesktopMenuPortalContext.Provider value={true}><DesktopMenu id={menuId} label={t("工程操作")} open={menuOpen} close={() => setMenuOpen(false)} trigger={triggerRef} placement="down-end" className="prj-item-menu">
      {!archived && <button onClick={action(() => { open(item.conversationId); center.setPage("detail"); })}><Settings size={15} aria-hidden="true"/><span className="desktop-menu-label">{t("工程设置")}</span></button>}
      {!archived && <button disabled={working || !center.live} onClick={action(() => { void edit(item, { pinned: !item.pinned }); })}><Pin size={15} aria-hidden="true"/><span className="desktop-menu-label">{item.pinned ? t("取消置顶") : t("置顶")}</span></button>}
      <button disabled={working || !center.live} title={archived ? undefined : t("正在做的任务会停下，恢复工程后接着做")} onClick={action(() => { void edit(item, { archived: !archived }); })}><Archive size={15} aria-hidden="true"/><span className="desktop-menu-label">{archived ? t("恢复") : t("归档")}</span></button>
    </DesktopMenu></DesktopMenuPortalContext.Provider>
  </div>;
}

export function ProjectList({ center, open, create }: { center: Center; open: (id: string) => void; /** Shown when there are no projects yet. */ create?: () => void }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const edit: ProjectEditAction = async (item, changes) => {
    if (working) return;
    if (!center.live) { setError(t("连接恢复后即可操作")); return; }
    setWorking(true); setError("");
    try {
      await center.connection.http(`/api/projects/${item.id}`, { method: "POST", body: JSON.stringify(changes) });
      center.refresh();
    } catch (reason) { setError(projectActionError(reason)); }
    finally { setWorking(false); }
  };
  // Marks come from the active decisions the inbox already provides; the directory
  // has no per-project unread count, so no invented unread total is shown.
  const canReadInbox = center.enabled && center.live
    && typeof (center.connection as { subscribe?: unknown }).subscribe === "function"
    && typeof (center.connection as { subscribeInboxChanged?: unknown }).subscribeInboxChanged === "function";
  const inbox = useNeedsYouInboxStore(center.connection, canReadInbox);
  const attention = new Map<string, number>();
  if (canReadInbox) for (const entry of inbox.view.flatActive) {
    const project = center.items.find(item => entry.source.projectId ? item.id === entry.source.projectId
      : !!entry.source.conversationId && item.conversationId === entry.source.conversationId);
    if (project) attention.set(project.id, (attention.get(project.id) ?? 0) + 1);
  }
  const visible = center.items;
  return <div className="prj-list" data-loaded={center.loaded ? "true" : "false"} aria-busy={!center.loaded && !center.failed || undefined}>
    {center.failed && <p role="alert" className="prj-error">{t("暂时无法读取工程。")} <button type="button" onClick={() => center.refresh()}>{t("重试")}</button></p>}
    {error && <p role="alert" className="prj-error">{error}</p>}
    {center.loaded && !visible.length ? <div className="prj-empty"><p>{t("还没有工程")}</p>{create && <>
      <small>{t("选好文件夹，就可以把要做的事告诉 SuperAgent。")}</small>
      <button type="button" className="primary" onClick={create}>{t("新建第一个工程")}</button></>}</div>
      : <ProjectGroups items={visible} render={item => <ProjectRow key={item.id} item={item} center={center} open={open} working={working} edit={edit} attention={attention.get(item.id) ?? 0}/>} />}
  </div>;
}

type NavigationAction = { open: () => void; disabled?: boolean };
/** "hold": mode unknown while the first connection attempt runs (neutral placeholder); "show": still
 * unknown but the Host is unreachable or not connecting, so the cached conversation list shows under the skeleton. */
export type PendingNavigation = "hold" | "show";
function BotHistory({ center, chats, open }: { center: Center; chats: Conversation[]; open: (id: string) => void }) {
  const groups = new Map<string, Conversation[]>();
  for (const chat of chats.filter(chat => !chat.archived).sort((left, right) => right.createdAt - left.createdAt)) {
    const key = chat.type === "group" ? "" : chat.botIds[0] ?? "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(chat);
  }
  return <div className="prj-list prj-history">
    {[...groups].map(([id, entries]) => <details key={id} className="prj-group">
      <summary>{id ? center.connection.state.bots.find(bot => bot.id === id)?.name ?? t("其他 Bot") : t("群聊")} · {entries.length}</summary>
      {entries.map(chat => <button type="button" key={chat.id} title={chat.title} onClick={() => open(chat.id)}>{chat.title}</button>)}
    </details>)}
    {!groups.size && <p>{t("暂无历史对话")}</p>}
  </div>;
}

export function ProjectNavigation({ center, chats, open, children, adhd, assistant, pending }: { center: Center; /** The assistant's chat on this device. */ assistant?: { current: boolean; open: () => void }; chats: Conversation[]; open: (id: string) => void; children: ReactNode; adhd?: NavigationAction; pending?: PendingNavigation }) {
  const navigation = useContext(ProjectViewContext);
  if (!center.enabled && pending) return <><ProjectTabsSkeleton/>{pending === "show" ? children : <div className="prj-list prj-pending" aria-busy="true"/>}</>;
  if (!center.enabled) return <><InboxActions adhd={adhd?.open} blocked={adhd?.disabled}/>{children}</>;
  const active = navigation?.active ?? "projects";
  const choose = (view: Parameters<NonNullable<typeof navigation>["choose"]>[0]) => navigation?.choose(view);
  const openProject = (id: string) => { if (active !== "projects") choose("projects"); open(id); };
  const content = active === "overview" ? children
    : active === "history" ? <BotHistory center={center} chats={chats} open={open}/>
    : <ProjectList center={center} open={openProject}/>;
  return <ProjectNav
    active={active}
    adhdBlocked={adhd?.disabled}
    reason={t("请先完成各对话的发送、上传或录音。")}
    assistant={assistant && { connection: center.connection, open: assistant.open, current: assistant.current && active === "projects" }}
    onBots={() => choose("bots")}
    onProjects={() => {
      if (!assistant?.current || active !== "projects") choose("projects");
      else if (center.recent) openProject(center.recent.conversationId);
      else center.setPage("create");
    }}
    onNewProject={() => center.setPage("create")}
    onHistory={() => choose("history")}
    onOverview={() => { choose("overview"); }}
    onAdhd={() => adhd?.open()}
    adhd={!!adhd}
    overview={!!navigation?.overview}
  >{content}</ProjectNav>;
}

export function AdhdProjectList({ connection, hostName, query, selected, disabled, toggle }: {
  connection: HubConnection; hostName: string; query: string; selected: Set<string>;
  disabled: (id: string) => boolean; toggle: (id: string) => void;
}) {
  const center = useProjects(connection, true, "", connection.state.status === "online");
  const projects = center.items.filter(project => project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <div className="prj-list">
    <div className="prj-row"><strong>{hostName}</strong><button type="button" onClick={center.refresh}>{t("刷新")}</button></div>
    {center.failed && <p role="alert">{t("暂时无法读取工程。")}</p>}
    <ProjectGroups items={projects} render={project => <div key={project.id} className="prj-row prj-item" data-selected={selected.has(project.conversationId)}>
      <button type="button" className="prj-title" disabled={project.archived || disabled(project.conversationId)} aria-pressed={selected.has(project.conversationId)} onClick={() => toggle(project.conversationId)}>
        <Folder size={15}/><span>{project.name}<small>SuperAgent</small></span>
      </button>
    </div>}/>
  </div>;
}

export function ProjectDialog({ center, open, configure, openBots }: { center: Center; open: (id: string) => void; configure: (id: string) => void; openBots: () => void }) {
  useLocale();
  const navigation = useContext(ProjectViewContext);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [advanced, setAdvanced] = useState<string>();
  const project = center.current;
  const detail = (center.page === "detail" && project) || undefined;
  const perform = async (operation: () => Promise<void>) => {
    if (busy) return;
    if (!center.live) { setError(t("连接恢复后即可操作")); return; }
    setBusy(true); setError("");
    try { await operation(); } catch (reason) {
      setError(projectActionError(reason));
      center.refresh();
    }
    finally { setBusy(false); }
  };
  const title = center.page === "create" ? t("新建工程") : [project?.name, t("工程设置")].filter(Boolean).join("  /  ");
  return <><CreationDialog title={title}
    close={() => center.setPage(undefined)} busy={busy} closeLabel={t("关闭")} showHost={!detail} className={detail ? "prj-dialog prj-index" : "prj-dialog"}>
    {detail ? <>
      <div className="prj-overview">
        <ProjectSettings connection={center.connection} live={center.live} project={detail} bots={center.connection.state.bots}
          updateProject={center.updateProject} openBotSettings={configure} openBots={openBots}
          createBot={() => { if (!detail.archived) setAdvanced(detail.id); }}
          close={() => center.setPage(undefined)}/>
      </div>
    </> : <div className="prj-scroll">
      {error && <p role="alert">{error}</p>}
      {center.page === "create" && <CreateProjectForm center={center} busy={busy} open={id => { if (navigation?.active !== "adhd") navigation?.choose("projects"); open(id); }} perform={perform}/>}
    </div>}
  </CreationDialog>
  {advanced && project?.id === advanced && <NewBot connection={center.connection} close={() => setAdvanced(undefined)} chat={() => {}}
    proposal={{ name: "", engine: project.engine, model: "", effort: "" }}
    destination={{ project, permission: "normal", created: updated => { center.updateProject(updated); center.refresh(); setAdvanced(undefined); } }}/>}
  </>;
}
