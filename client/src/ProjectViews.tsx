import { createContext, useContext, useId, useRef, useState, type ReactNode } from "react";
import { Bot as BotIcon, ChevronRight, Folder, Plus } from "lucide-react";
import type { HubConnection } from "./connection.js";
import { t } from "./i18n.js";
import { AssistantNavItem, type AssistantNavigation } from "./teamwork/AssistantViews.js";

/** "legacy" only after a ready frame confirmed no `projects.v1` (or a non-owner / read-only
 * connection). The capability is sticky across disconnects and hydrated from the last ready,
 * so a project Host never loses its tabs while offline or starting. */
export type ProjectNavigationMode = "projects" | "legacy" | "unknown";
export function projectNavigationMode(connection?: HubConnection): ProjectNavigationMode {
  if (!connection) return "unknown";
  if (connection.isReadOnly) return "legacy";
  const { projectsAvailable, user, projectsOwnerHint } = connection.state;
  if (projectsAvailable === undefined) return "unknown";
  if (!projectsAvailable) return "legacy";
  const owner = user ? user.role === "owner" : projectsOwnerHint;
  return owner === undefined ? "unknown" : owner ? "projects" : "legacy";
}

export function supportsProjects(connection?: HubConnection) {
  return projectNavigationMode(connection) === "projects";
}

export type ProjectSection = "projects" | "history" | "bots";
export type ProjectView = ProjectSection | "adhd" | "overview";
type Navigation = {
  active: ProjectView;
  choose: (view: ProjectView) => void;
  adhd: boolean;
  overview: boolean;
};
export const ProjectViewContext = createContext<Navigation | undefined>(undefined);

/** Neutral placeholder while the navigation mode is not yet confirmed. */
export function ProjectTabsSkeleton() {
  return <div className="prj-nav prj-tabs-pending" role="group" aria-label={t("切换视图")} aria-busy="true">
    {[0, 1, 2, 3, 4].map(index => <button key={index} type="button" disabled tabIndex={-1} aria-hidden="true"><span className="prj-tab-placeholder"/></button>)}
  </div>;
}

export type ProjectNavProps = {
  active: ProjectView;
  /** Leave guard while another view has unsaved work: blocks switching away, not the current view. */
  blocked?: boolean;
  /** Only ADHD is unavailable while the active workspace is busy. */
  adhdBlocked?: boolean;
  reason?: string;
  children?: ReactNode;
  assistant?: AssistantNavigation;
  onBots: () => void;
  onProjects: () => void;
  onNewProject?: () => void;
  onHistory: () => void;
  onOverview: () => void;
  onAdhd: () => void;
  adhd?: boolean;
  overview?: boolean;
  newProjectReason?: string;
};

const MORE_KEY = "tarobird.project-more.v1";

/** Desktop project sidebar: 助理, Bot, 工程 with its list, then a remembered 更多 disclosure. */
export function ProjectNav({ active, blocked, adhdBlocked, reason, children, assistant, onBots, onProjects, onNewProject, onHistory, onOverview, onAdhd, adhd = false, overview = false, newProjectReason }: ProjectNavProps) {
  const moreId = useId(), moreToggle = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(() => {
    try { return localStorage.getItem(MORE_KEY) === "open"; } catch { return false; }
  });
  const toggleMore = () => setMoreOpen(value => {
    const next = !value;
    try { localStorage.setItem(MORE_KEY, next ? "open" : "closed"); } catch { /* memory-only */ }
    return next;
  });
  const disabled = (view: ProjectView) => active !== view && (!!blocked
    || view === "adhd" && (adhdBlocked || !adhd)
    || view === "overview" && !overview);
  const title = (view: ProjectView) => disabled(view) ? reason : undefined;
  const moreTitle = (view: "history" | "overview" | "adhd") => disabled(view) ? reason : undefined;
  const onMoreKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    setMoreOpen(false);
    try { localStorage.setItem(MORE_KEY, "closed"); } catch { /* memory-only */ }
    moreToggle.current?.focus({ preventScroll: true });
  };
  return <div className="prj-nav" role="group" aria-label={t("切换视图")}>
    {assistant && <AssistantNavItem {...assistant} disabled={!!blocked && !assistant.current} title={reason}/>}
    <button type="button" className="prj-nav-item" aria-current={active === "bots" ? "page" : undefined} disabled={disabled("bots")} title={title("bots")} onClick={() => { if (active !== "bots") onBots(); }}>
      <BotIcon size={16} aria-hidden="true"/><span>{t("Bot")}</span>
    </button>
    <div className="prj-projects-head">
      <button type="button" className="prj-nav-item prj-projects-button" aria-current={active === "projects" && !assistant?.current ? "page" : undefined} disabled={disabled("projects")} title={title("projects")} onClick={() => { if (active !== "projects" || assistant?.current) onProjects(); }}>
        <Folder size={16} aria-hidden="true"/><span>{t("工程")}</span>
      </button>
      <button type="button" className="icon-button prj-add" aria-label={t("新建工程")} title={newProjectReason ?? t("新建工程")} disabled={!onNewProject || !!blocked} onClick={onNewProject}><Plus size={16} aria-hidden="true"/></button>
    </div>
    {children}
    <button ref={moreToggle} type="button" className="prj-more-toggle" aria-expanded={moreOpen} aria-controls={moreId} onClick={toggleMore} onKeyDown={event => { if (event.key === "Escape" && moreOpen) { event.preventDefault(); event.stopPropagation(); setMoreOpen(false); try { localStorage.setItem(MORE_KEY, "closed"); } catch { /* memory-only */ } } }}><ChevronRight size={14} aria-hidden="true"/><span>{t("更多")}</span></button>
    <div id={moreId} className="prj-more-list" hidden={!moreOpen} onKeyDown={onMoreKeyDown}>
      <button type="button" className="prj-more-item" aria-current={active === "history" ? "page" : undefined} disabled={disabled("history")} title={moreTitle("history")} onClick={() => { if (active !== "history") onHistory(); }}>{t("历史对话")}</button>
      <button type="button" className="prj-more-item" aria-current={active === "overview" ? "page" : undefined} disabled={disabled("overview")} title={moreTitle("overview")} onClick={() => { if (active !== "overview") onOverview(); }}>{t("全览")}</button>
      <button type="button" className="prj-more-item" aria-current={active === "adhd" ? "page" : undefined} disabled={disabled("adhd")} title={moreTitle("adhd")} onClick={() => { if (active !== "adhd") onAdhd(); }}>ADHD</button>
    </div>
  </div>;
}
