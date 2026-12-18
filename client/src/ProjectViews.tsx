import { createContext, useContext } from "react";
import type { HubConnection } from "./connection.js";
import { t } from "./i18n.js";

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

export type ProjectSection = "projects" | "history";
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
  return <div className="view-tabs prj-tabs prj-tabs-pending" role="group" aria-label={t("切换视图")} aria-busy="true">
    {[0, 1, 2, 3].map(index => <button key={index} type="button" disabled tabIndex={-1} aria-hidden="true"><span className="prj-tab-placeholder"/></button>)}
  </div>;
}

export function ProjectTabs({ blocked, reason, leave }: {
  blocked?: boolean;
  reason?: string;
  leave?: (view: Exclude<ProjectView, "adhd">) => void;
}) {
  const navigation = useContext(ProjectViewContext);
  if (!navigation) return null;
  const tabs = [["projects", t("工程")], ["adhd", "ADHD"], ["overview", t("全览")], ["history", t("历史对话")]] as const;
  return <div className="view-tabs prj-tabs" role="group" aria-label={t("切换视图")}>
    {tabs.map(([view, label]) => {
      const current = navigation.active === view;
      const disabled = !current && (!!leave && blocked || view === "adhd" && (blocked || !navigation.adhd) || view === "overview" && !navigation.overview);
      return <button key={view} type="button" aria-pressed={current} disabled={disabled} title={disabled ? reason : undefined} onClick={() => {
        if (current) return;
        if (leave && view !== "adhd") leave(view);
        else navigation.choose(view);
      }}>{label}</button>;
    })}
  </div>;
}
