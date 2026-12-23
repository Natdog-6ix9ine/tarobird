import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Archive, Bot, ChevronRight, Folder, Pin, Plus, Workflow } from "lucide-react";
import { groupWorkflowFamilies, PROJECT_DUPLICATE_ERROR, PROJECT_DUPLICATE_MESSAGE, projectFlowSchema, projectFlowsSchema, projectSchema, projectTemplateSchema, type Project, type ProjectEdit, type ProjectFlow, type ProjectFlowCommand } from "../../src/client-protocol/projects.js";
import { useProjectDirectory } from "./teamwork/ProjectDirectory.js";
import type { BotCatalog } from "../../src/client-protocol/bots.js";
import { permissionOptions, type PermissionChoice, type PermissionOption } from "../../src/state/permission-options.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { WorkflowDraft } from "../../src/client-protocol/workflow-draft.js";
import { reusableBotsSchema } from "../../src/client-protocol/projects.js";
import type { HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { HubHttpError } from "./http-error.js";
import { NewBot } from "./NewBot.js";
import { WorkspaceAddForm, useSavedWorkspaces } from "./WorkspacePicker.js";
import { InboxActions } from "./SidebarControls.js";
import { ProjectTabs, ProjectTabsSkeleton, ProjectViewContext } from "./ProjectViews.js";
import { t, useLocale } from "./i18n.js";
import { flowLabel, ProjectWorkflowCanvas, type CanvasTarget } from "./teamwork/ProjectWorkflowCanvas.js";
import { registerProjectWorkflowNavigator } from "./teamwork/workflow-navigation.js";
import { useWorkflowAttention, WorkflowInbox } from "./teamwork/WorkflowAttention.js";
import { WorkerForm, changeWorker, deliveryExample, workerFor, type WorkerActions } from "./teamwork/ProjectWorkers.js";
import { ProjectReviewer, type ReviewerActions } from "./teamwork/ProjectReviewer.js";
import { ProjectObserve } from "./teamwork/ProjectObserve.js";
import "./projects.css";

/** `enabled` is the sticky navigation mode (a project Host); `live` gates network work and writes.
 * Offline, the last directory stays visible and nothing switches back to the legacy sidebar. */
export function useProjects(connection: HubConnection, enabled: boolean, selected: string, live = enabled) {
  const { directory, items, loaded, failed } = useProjectDirectory(connection, enabled);
  const attention = useWorkflowAttention(connection, enabled && live && items.length > 0);
  const [revision, setRevision] = useState(0);
  const [page, changePage] = useState<"list" | "create" | "detail" | "worker" | "workflow" | "canvas">();
  const [proposal, setProposal] = useState<{ projectId: string; draft: Extract<WorkflowDraft, { scope: string }> }>();
  const [canvasRun, setCanvasRun] = useState<{ projectId?: string; runId: string; request: number }>();
  const setPage = (next: typeof page) => { setProposal(undefined); setCanvasRun(undefined); changePage(next); };
  const clearCanvasRun = () => setCanvasRun(undefined);
  const [flowError, setFlowError] = useState(false);
  const [view, setView] = useState<{ id: string; revision: number } & ReturnType<typeof projectFlowsSchema.parse>>();
  const current = items.find(item => item.conversationId === selected);
  const flowRead = useRef<AbortController | undefined>(undefined);
  const refreshFlows = () => { flowRead.current?.abort(); setRevision(value => value + 1); };
  const acceptFlow = (projectId: string, flow: ProjectFlow) => setView(previous => {
    if (previous?.id !== projectId) return previous;
    const familyId = flow.rootId ?? flow.id;
    const exists = previous.items.some(item => item.id === flow.id);
    const items = exists
      ? previous.items.map(item => {
          if (item.id === flow.id && (item.revision ?? 0) <= (flow.revision ?? 0)) {
            return { ...flow, changedNodes: flow.changedNodes ?? item.changedNodes };
          }
          if ((item.rootId ?? item.id) === familyId) {
            return { ...item, archived: flow.archived, pinned: flow.pinned };
          }
          return item;
        })
      : [flow, ...previous.items.map(item => item.id === flow.parentId ? { ...item, supersededBy: flow.id } : item)];
    return { ...previous, items };
  });
  const refresh = () => { if (!live) return; void directory?.refresh(); refreshFlows(); };
  const id = current?.id;
  const dispatchQueue = attention.filter(item => item.dispatch && item.projectId === id).map(item => item.messageId).join(":");
  useEffect(() => { if (!enabled) setPage(undefined); setView(undefined); }, [connection, enabled]);
  // Back online: refresh the directory that stayed visible while offline.
  const wasLive = useRef(live);
  useEffect(() => { if (enabled && live && !wasLive.current) void directory?.refresh(); wasLive.current = live; }, [directory, enabled, live]);
  useEffect(() => {
    setFlowError(false);
    if (!id) { setView(undefined); return; }
    if (!live) return; // keep the last flows; poll again when the session returns
    const controller = new AbortController();
    flowRead.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let delay = 15000;
      try {
        const result = projectFlowsSchema.parse(await connection.http(`/api/projects/${id}/workflows`, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        setView({ id, revision, ...result }); setFlowError(false);
        if (result.items.some(flow => isRunning(flow) || flow.issue === "approval_required")) delay = 2500;
      } catch { if (!controller.signal.aborted) setFlowError(true); }
      if (!controller.signal.aborted) timer = setTimeout(load, delay);
    };
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [connection, id, revision, dispatchQueue, live]);
  const flows = view && view.id === id ? view.items : [];
  const templates = view && view.id === id ? view.templates : [];
  const updateProject = (project: Project) => directory?.accept(project);
  const review = (draft: Extract<WorkflowDraft, { scope: string }>) => {
    if (!current || current.archived || !enabled || !live || failed || !loaded) return;
    setCanvasRun(undefined);
    setProposal({ projectId: current.id, draft });
    changePage("canvas");
  };
  const missingRuns = useRef(new Set<string>());
  useEffect(() => { missingRuns.current.clear(); }, [id]);
  const openRun = (runId: string, targetProjectId?: string) => {
    if (!enabled) return;
    const resolvedProjectId = targetProjectId ?? current?.id;
    setProposal(undefined);
    setCanvasRun(previous => ({ projectId: resolvedProjectId, runId, request: (previous?.request ?? 0) + 1 }));
    changePage("canvas");
    if (live && (!view || view.id !== resolvedProjectId || !flows.some(item => item.id === runId))) refreshFlows();
  };
  const ensureFlow = (runId: string, targetProjectId?: string) => {
    if (!enabled || !live || !id || (targetProjectId && targetProjectId !== id)) return;
    if (!view || view.id !== id || flows.some(item => item.id === runId) || missingRuns.current.has(runId)) return;
    missingRuns.current.add(runId);
    refreshFlows();
  };
  const navState = useRef({ current, selected, items, openRun, ensureFlow });
  navState.current = { current, selected, items, openRun, ensureFlow };
  useEffect(() => {
    if (!enabled) return;
    return registerProjectWorkflowNavigator({
      getProjectId: () => navState.current.current?.id,
      getConversationId: () => navState.current.selected,
      hasProject: projectId => navState.current.items.some(item => item.id === projectId),
      openRun: (runId, projectId) => navState.current.openRun(runId, projectId),
      ensureFlow: (runId, projectId) => navState.current.ensureFlow(runId, projectId),
    });
  }, [enabled]);
  return { enabled, live, attention, items, current, page, setPage, failed, refresh, flows, templates, connection, flowError, updateProject,
    acceptFlow, refreshFlows, refreshingFlows: view?.revision !== revision,
    openRun, canvasRun, clearCanvasRun,
    review, proposal: proposal && proposal.projectId === current?.id ? proposal.draft : undefined,
    ready: !!view && view.id === id, loaded };
}

type Center = ReturnType<typeof useProjects>;
const isRunning = (flow: ProjectFlow) => flow.state === "ready" || flow.state === "queued";

function projectBots(center: Center, items: Project[]) {
  const ids = new Set(items.flatMap(item => [item.botId, ...item.executorId ? [item.executorId] : [], ...item.workers?.map(bot => bot.id) ?? []]));
  return [...ids].map(id => ({ id, bot: center.connection.state.bots.find(bot => bot.id === id) }));
}

function ProjectGroups({ items, render }: { items: Project[]; render: (item: Project) => ReactNode }) {
  const storageKey = "tarobird.project-groups.v1";
  const [folded, setFolded] = useState<string[]>(() => {
    try { return (localStorage.getItem(storageKey) ?? "").split(",").filter(Boolean); } catch { return []; }
  });
  const groups = [
    { id: "pinned", title: t("置顶"), items: items.filter(item => item.pinned && !item.archived) },
    { id: "regular", title: t("普通"), items: items.filter(item => !item.pinned && !item.archived) },
    { id: "archive", title: t("归档"), items: items.filter(item => item.archived) },
  ];
  return <>{groups.map(group => {
    const collapsed = folded.includes(group.id);
    return <section className="prj-group" key={group.id}>
      <button type="button" className="prj-section" aria-expanded={!collapsed} onClick={() => {
        const next = collapsed ? folded.filter(id => id !== group.id) : [...folded, group.id];
        setFolded(next); try { localStorage.setItem(storageKey, next.join(",")); } catch {}
      }}><ChevronRight size={14}/>{group.title}<small>{group.items.length}</small></button>
      {!collapsed && group.items.map(render)}
    </section>;
  })}</>;
}

function ProjectList({ center, open }: { center: Center; open: (id: string) => void }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const edit = async (item: Project, changes: ProjectEdit) => {
    if (working) return;
    if (!center.live) { setError(t("连接恢复后即可操作")); return; }
    setWorking(true); setError("");
    try {
      await center.connection.http(`/api/projects/${item.id}`, { method: "POST", body: JSON.stringify(changes) });
      center.refresh();
    } catch { setError(t("未能更新工程。请检查连接，并先处理未结束的工作流。")); }
    finally { setWorking(false); }
  };
  const visible = center.items;
  const bots = projectBots(center, visible);
  return <div className="prj-list">
    <div className="prj-row"><button type="button" onClick={() => center.setPage("create")}><Plus size={15}/>{t("新建工程")}</button>
      <button type="button" onClick={() => center.refresh()}>{t("刷新")}</button></div>
    {center.loaded && <div className="prj-totals"><Bot size={15}/>{t("{0} 个工程 · {1} 个 Bot · {2} 在线", visible.length, bots.length, bots.filter(item => item.bot?.online).length)}</div>}
    {center.failed && <p role="alert">{t("暂时无法读取工程。")}</p>}
    {error && <p role="alert">{error}</p>}
    <ProjectGroups items={visible} render={item => {
      const archived = item.archived;
      return <div className="prj-row prj-item" key={item.id} data-selected={item.id === center.current?.id}>
      <button type="button" className="prj-title" title={item.folders.join("\n")} disabled={archived} onClick={() => open(item.conversationId)}>
        {archived ? <Archive size={15}/> : item.pinned ? <Pin size={15}/> : <Folder size={15}/>}<span>{item.name}<small>{item.folders[0]}</small></span>
      </button>
      {!archived && <button type="button" aria-label={t("查看 {0} 的工作流", item.name)} title={t("工程工作流")} onClick={() => { open(item.conversationId); center.refresh(); center.setPage("detail"); }}><Workflow size={15}/></button>}
      {!archived && <button type="button" disabled={working || !center.live} aria-pressed={item.pinned} title={item.pinned ? t("取消置顶") : t("置顶")} onClick={() => void edit(item, { pinned: !item.pinned })}><Pin size={14}/></button>}
      <button type="button" disabled={working || !center.live} title={archived ? t("恢复") : t("归档")} onClick={() => void edit(item, { archived: !archived })}>{archived ? t("恢复") : <Archive size={14}/>}</button>
    </div>; }}/>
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

export function ProjectNavigation({ center, chats, open, children, adhd, network, pending }: { center: Center; chats: Conversation[]; open: (id: string) => void; children: ReactNode; adhd?: NavigationAction; network?: NavigationAction; pending?: PendingNavigation }) {
  const navigation = useContext(ProjectViewContext);
  if (!center.enabled && pending) return <><ProjectTabsSkeleton/>{pending === "show" ? children : <div className="prj-list prj-pending" aria-busy="true"/>}</>;
  if (!center.enabled) return <><InboxActions adhd={adhd?.open} blocked={adhd?.disabled} reason={t("请先完成各对话的发送、上传或录音。")}/>{children}</>;
  return <>
    <ProjectTabs blocked={!adhd || adhd.disabled} reason={t("请先完成各对话的发送、上传或录音。")}/>
    {navigation?.active === "overview" ? children : navigation?.active === "history" ? <BotHistory center={center} chats={chats} open={open}/> : <ProjectList center={center} open={open}/>}
    {network && <button type="button" className="prj-network" disabled={network.disabled} onClick={network.open}><Workflow size={14}/>{t("网络工作流")}</button>}
  </>;
}

export function ProjectStatus({ center }: { center: Center }) {
  const families = groupWorkflowFamilies(center.flows);
  const running = families.filter(family => isRunning(family.latest)).length;
  const waiting = center.attention.filter(item => item.projectId === center.current?.id).length;
  if (!center.current) return null;
  return <button type="button" className="prj-status" aria-live="polite" onClick={() => { center.refresh(); center.setPage("detail"); }}>
    <Workflow size={15}/>{t("工作流")}{center.ready && ` ${families.length}`}{running > 0 && ` · ${t("{0} 运行中", running)}`}{waiting > 0 && " · 待处理 " + waiting}
  </button>;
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
        <Folder size={15}/><span>{project.name}<small>SuperAgent{center.attention.some(item => item.projectId === project.id) && " · 待处理 " + center.attention.filter(item => item.projectId === project.id).length}</small></span>
      </button>
    </div>}/>
  </div>;
}

function CreateProjectForm({ center, open, busy, perform }: { center: Center; open: (id: string) => void; busy: boolean; perform: (operation: () => Promise<void>) => void }) {
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [engines, setEngines] = useState<BotCatalog["engines"]>();
  const [engine, setEngine] = useState("");
  const request = useRef<{ key: string; requestId: string }>(undefined);
  const saved = useSavedWorkspaces(center.connection, true);
  useEffect(() => {
    const abort = new AbortController();
    void center.connection.http<BotCatalog>("/api/bots/catalog?includePi=1&includeOmp=1", { signal: abort.signal }).then(catalog => {
      const available = catalog.engines.filter(value => value.available);
      if (!abort.signal.aborted) { setEngines(available); setEngine(available[0]?.id ?? ""); }
    }).catch(() => { if (!abort.signal.aborted) setEngines([]); });
    return () => abort.abort();
  }, [center.connection]);
  const append = (path: string) => setFolders(current => [...new Set([...current, path])]);
  const submit = () => perform(async () => {
    const spec = { name: name.trim(), folders, engine }, key = JSON.stringify(spec);
    if (request.current?.key !== key) request.current = { key, requestId: crypto.randomUUID() };
    const created = projectSchema.parse(await center.connection.http("/api/projects", { method: "POST", body: JSON.stringify({ ...spec, requestId: request.current.requestId }) }));
    center.updateProject(created); center.refresh(); open(created.conversationId);
  });
  return <fieldset disabled={busy || !center.live} className="prj-form">
    <label>{t("工程名称")}<input maxLength={72} value={name} onChange={event => setName(event.target.value)}/></label>
    <label>SuperAgent · {t("引擎")}<select value={engine} onChange={event => setEngine(event.target.value)}>
      {engines?.map(value => <option key={value.id} value={value.id}>{value.id}</option>)}
    </select></label>
    {engines?.length === 0 && <p role="alert">{t("未找到可用引擎。")}</p>}
    <strong>{t("工作空间")}</strong><small>{t("首个文件夹为工作目录，其余路径供参考。工程记忆单独保存。")}</small>
    {folders.map(folder => <div className="prj-row" key={folder}><span>{folder}</span><button type="button" onClick={() => setFolders(current => current.filter(value => value !== folder))}>{t("移除")}</button></div>)}
    {folders.length < 12 && <><select aria-label={t("工作目录")} value="" onChange={event => { if (event.target.value) append(event.target.value); }}>
      <option value="" disabled>{t("工作目录")}</option>{saved.items.filter(item => item.exists && !folders.includes(item.path)).map(item => <option key={item.id} value={item.path}>{item.name} · {item.path}</option>)}
    </select>
    {adding ? <WorkspaceAddForm connection={center.connection} disabled={busy} onAdded={item => { append(item.path); setAdding(false); saved.reload(); }} onCancel={() => setAdding(false)}/> : <button type="button" onClick={() => setAdding(true)}>{t("添加文件夹")}</button>}</>}
    <button className="primary" type="button" disabled={!engine || !folders.length || !name.trim() || adding} onClick={submit}>{t("创建工程并打开对话")}</button>
  </fieldset>;
}

function FamilyAction({
  children,
  className = "prj-action-btn",
  disabled,
  expanded,
  label,
  onClick,
  pressed,
  title,
}: {
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  expanded?: boolean;
  label?: string;
  onClick: () => void;
  pressed?: boolean;
  title?: string;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onClick();
    }
  };
  return (
    <div
      role="button"
      className={className}
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      aria-expanded={expanded}
      aria-pressed={pressed}
      aria-label={label}
      title={title}
      onClick={() => { if (!disabled) onClick(); }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>
  );
}

function WorkflowOverview({ center, project, show, actions, example, configure, setAutoExecute, run }: { center: Center; project: Project; show: (target: CanvasTarget) => void; actions: ReviewerActions; example: () => void; configure: (id: string) => void; setAutoExecute: (enabled: boolean) => void; run: (command: ProjectFlowCommand, started?: (flow: ProjectFlow) => void) => void }) {
  const [filter, setFilter] = useState("all");
  const [showArchived, setShowArchived] = useState(false);
  const [expandedIds, setExpandedIds] = useState<string[]>([]);
  const { templates } = center;
  const allFamilies = groupWorkflowFamilies(center.flows, { includeArchived: true });
  const archivedCount = allFamilies.filter(family => family.archived).length;
  const families = showArchived ? allFamilies : allFamilies.filter(family => !family.archived);
  const bots = projectBots(center, [project]);
  const returns = new Map<string, number>();
  for (const { latest: flow } of allFamilies) {
    const graph = flow.graph;
    if (!graph) continue;
    for (const edge of graph.edges.filter(item => item.relation === "review_loop")) {
      const reviewer = graph.nodes.findIndex(item => item.id === edge.fromNodeId);
      const author = graph.nodes.find(item => item.id === edge.toNodeId)?.botId;
      const progress = flow.progress?.[reviewer];
      if (author && progress) returns.set(author, (returns.get(author) ?? 0) + (progress.transfers?.filter(log=>log.edgeId===edge.id).length ?? 0));
    }
  }
  const groups = [
    { key: "all", label: t("全部"), items: families },
    { key: "active", label: t("运行中"), items: families.filter(family => isRunning(family.latest)) },
    { key: "attention", label: t("待处理"), items: families.filter(({ latest: flow }) => flow.progress?.some(item => item.attention || item.state === "approval" && !flow.issue) || flow.state === "paused" || flow.state === "failed" && flow.issue !== "stopped") },
    { key: "finished", label: t("已完成"), items: families.filter(family => family.latest.state === "completed") },
    { key: "stopped", label: t("已停止"), items: families.filter(family => family.latest.issue === "stopped") },
  ];
  const visible = groups.find(group => group.key === filter)?.items ?? [];
  const toggleExpand = (familyId: string) => {
    setExpandedIds(current => current.includes(familyId) ? current.filter(id => id !== familyId) : [...current, familyId]);
  };
  return <div className="prj-overview">
    <div className="prj-row"><h3>{t("工程工作流")}</h3>
      {!project.archived && <button type="button" className="primary" onClick={() => show({ example: "empty" })}><Plus size={15}/>{t("新建工作流")}</button>}
    </div>
    <div className="prj-filter-row">
      <div className="prj-filter" role="group" aria-label={t("运行记录")}>
        {groups.map(group => <button key={group.key} type="button" aria-pressed={group.key === filter} onClick={() => setFilter(group.key)}>{group.label} <b>{group.items.length}</b></button>)}
      </div>
      <label className="prj-check prj-archive-toggle">
        <input type="checkbox" checked={showArchived} onChange={event => setShowArchived(event.target.checked)}/>
        {t("显示已归档")}{archivedCount > 0 ? ` (${archivedCount})` : ""}
      </label>
    </div>
    <div className="prj-runs">
      {visible.map(family => {
        const flow = family.latest;
        const expanded = expandedIds.includes(family.id);
        return <div className="prj-family" key={family.id} data-pinned={family.pinned || undefined} data-archived={family.archived || undefined}>
          <div className="prj-family-head">
            <button className="prj-entry" type="button" onClick={() => show({ flow })}>
              {family.archived ? <Archive size={17}/> : family.pinned ? <Pin size={17}/> : <Workflow size={17}/>}
              <span>{family.name}<small>{family.lastRunAt ? new Date(family.lastRunAt).toLocaleString() : t("尚未运行")} · {t("运行 {0} 次", family.runCount)} · {flow.step}/{flow.total}</small></span>
              <strong data-state={flow.issue === "stopped" ? "stopped" : flow.state}>{flowLabel(flow)}</strong><ChevronRight size={15}/>
            </button>
            <div className="prj-family-actions">
              <FamilyAction expanded={expanded} label={t("运行历史")} title={t("运行历史")} onClick={() => toggleExpand(family.id)}>
                <ChevronRight size={13}/><span>{t("历史")} {family.runs.length}</span>
              </FamilyAction>
              {!project.archived && !family.archived && <FamilyAction disabled={actions.busy || !center.live} pressed={family.pinned}
                label={family.pinned ? t("取消置顶") : t("置顶")} title={family.pinned ? t("取消置顶") : t("置顶")}
                onClick={() => run({ action: "pin", runId: flow.id, pinned: !family.pinned })}><Pin size={14}/></FamilyAction>}
              {!project.archived && <FamilyAction disabled={actions.busy || !center.live || (!family.archived && isRunning(flow))}
                label={family.archived ? t("恢复") : t("归档")} title={family.archived ? t("恢复") : t("归档")}
                onClick={() => run({ action: family.archived ? "unarchive" : "archive", runId: flow.id })}>
                {family.archived ? t("恢复") : <Archive size={14}/>}
              </FamilyAction>}
            </div>
          </div>
          {expanded && <div className="prj-family-runs" role="list" aria-label={t("运行历史")}>
            {family.runs.map(item => <FamilyAction key={item.id} className="prj-history-run" onClick={() => show({ flow: item })}>
              <span>{t("第 {0} 版", item.generation ?? 1)} · {item.supersededBy ? t("历史") : t("当前")}<small>{new Date(item.finishedAt ?? item.createdAt).toLocaleString()} · {item.step}/{item.total}</small></span>
              <strong data-state={item.issue === "stopped" ? "stopped" : item.state}>{flowLabel(item)}</strong>
            </FamilyAction>)}
          </div>}
        </div>;
      })}
      {!visible.length && <p>{allFamilies.length ? t("此状态下没有工作流。") : t("还没有运行记录。新建工作流，或从下方示例开始。")}</p>}
    </div>
    {!project.archived && <section className="prj-reviewer">
      <label className="prj-check prj-actions"><input type="checkbox" checked={project.autoExecute === true} disabled={actions.busy || !center.live}
        onChange={event => setAutoExecute(event.target.checked)}/>{t("自动执行")}</label>
      <small>{t("开启后，SuperAgent 会直接启动明确的工程任务，风险操作仍需审批。")}</small>
    </section>}
    {!project.archived && <ProjectReviewer key={JSON.stringify([project.id, project.approvalBotId, project.approvalMode, project.gateApprovalMode, project.approvalPolicy])}
      project={project} actions={actions} bots={center.connection.state.bots}/>}
    {!project.archived && <ProjectObserve key={JSON.stringify([project.id, project.observe])}
      project={project} actions={actions} bots={center.connection.state.bots}/>}
    <div className="prj-columns">
      <section><h3>{t("工程 Bot")} · {bots.length}</h3>
        {bots.map(({ id, bot }) => <div className="prj-entry" key={id}><Bot size={17}/>
          <span><strong>{id === project.botId ? "SuperAgent" : workerFor(project, id)?.name ?? bot?.name ?? t("执行 Bot")}</strong>{workerFor(project, id)?.shared && <small>{t("通用 Bot")}</small>}
            <small>{actions.model(id)}</small>
            {!!returns.get(id) && <small>{t("被退回 {0} 次", returns.get(id) ?? 0)}</small>}
            {id !== project.botId && id !== project.approvalBotId && <label className="prj-check"><input type="checkbox" checked={!!workerFor(project, id)?.approval} disabled={actions.busy || project.archived}
              onChange={event => actions.change({ action: "approval", botId: id, approval: event.target.checked })}/>{t("启用派发前审批门禁")}</label>}</span>
          <small>{!bot ? t("状态未知") : bot.online ? t("在线") : t("离线")}</small>
          {bot && !project.archived && <button type="button" className="prj-configure" disabled={actions.busy} aria-label={t("配置 {0}", bot.name)} onClick={() => configure(id)}>{t("设置")}</button>}
        </div>)}
        {!project.executorId && !project.workers?.length && <p>{t("还没有执行 Bot，请先创建或复用一个 Bot。")}</p>}
        {!project.archived && <><WorkerForm actions={actions}/><small>{t("审批设置对新启动的工作流生效。")}</small></>}
      </section>
      <section><h3>{t("已保存的模板")} · {templates.length}</h3>
        {templates.map(template => <button className="prj-entry" type="button" key={template.id} disabled={project.archived} onClick={() => show({ template })}>
          <span>{template.name}</span><small>{t("{0} 个节点", template.steps.length)}</small><ChevronRight size={15}/>
        </button>)}
        {!templates.length && <p>{t("在画布中保存模板后，可以在这里复用。")}</p>}
        {!project.archived && <div className="prj-examples"><small>{t("内置示例")}</small>
          <button type="button" onClick={() => show({ example: "brief" })}>{t("产品简报")}</button>
          <button type="button" onClick={() => show({ example: "parallel" })}>{t("并行开发与验收")}</button>
          <button type="button" onClick={() => show({ example: "discussion" })}>{t("多方讨论")}</button>
          <div className="prj-demo"><strong>{t("需求到交付评审")}</strong><p>{t("并行分析需求、设计测试，审批后汇总。创建或复用 3 个工程 Bot，保存模板，不自动运行。")}</p>
            <button type="button" disabled={actions.busy} onClick={example}>{t("搭建并打开示例")}</button></div>
        </div>}
      </section>
    </div>
  </div>;
}

export function ProjectDialog({ center, open, quote, general, configure }: { center: Center; open: (id: string) => void; quote: (flow: ProjectFlow) => void; general: () => void; configure: (id: string) => void }) {
  useLocale();
  const navigation = useContext(ProjectViewContext);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const picking = center.page === "worker" || center.page === "workflow";
  const choices = center.items.filter(item => !item.archived);
  const [chosen, setChosen] = useState<string>();
  const [advanced, setAdvanced] = useState<{ id: string; name: string; approval: boolean; permission: PermissionChoice; pick?: (id: string) => void }>();
  const [antigravityPermissions, setAntigravityPermissions] = useState<PermissionOption[]>();
  const project = picking ? choices.find(item => item.id === (chosen ?? center.current?.id)) : center.current;
  const requestedRun = center.page === "canvas" ? center.canvasRun : undefined;
  const requestedFlow = requestedRun && (!requestedRun.projectId || requestedRun.projectId === project?.id)
    ? center.flows.find(item => item.id === requestedRun.runId)
    : undefined;
  const [target, setTarget] = useState<CanvasTarget | undefined>(() =>
    center.page !== "canvas"
      ? undefined
      : requestedRun
        ? (requestedFlow ? { flow: requestedFlow } : undefined)
        : center.proposal
          ? { proposal: center.proposal }
          : { example: "empty" },
  );
  useEffect(() => {
    if (!requestedRun?.projectId || center.current?.id === requestedRun.projectId) return;
    const match = center.items.find(item => item.id === requestedRun.projectId && !item.archived);
    if (match) open(match.conversationId);
  }, [requestedRun?.projectId, requestedRun?.request, center.current?.id, center.items, open]);
  useEffect(() => {
    if (!requestedRun) return;
    if (requestedFlow) {
      setTarget(previous => previous && "flow" in previous && previous.flow.id === requestedFlow.id ? previous : { flow: requestedFlow });
    } else if (project && (!requestedRun.projectId || requestedRun.projectId === project.id) && center.ready && !center.refreshingFlows) {
      setTarget(undefined);
      center.clearCanvasRun?.();
    }
  }, [requestedRun?.runId, requestedRun?.request, requestedRun?.projectId, requestedFlow, project?.id, center.ready, center.refreshingFlows]);
  const [catalog, setCatalog] = useState<{ id: string; bots: WorkerActions["reusable"]; failed?: boolean }>();
  const reusable = catalog?.id === project?.id ? catalog?.bots ?? [] : [];
  const detail = (center.page === "detail" || center.page === "canvas") && project;
  const [dialogOpen, setDialogOpen] = useState(false);
  useLayoutEffect(() => { setDialogOpen(true); }, []);
  const enter = (item: Project, page?: "detail" | "canvas") => {
    if (navigation?.active !== "adhd") navigation?.choose("projects");
    open(item.conversationId);
    center.setPage(page);
  };
  useEffect(() => {
    if (!project || project.archived || (!detail && center.page !== "worker")) return;
    const controller = new AbortController();
    if (project.engine === "antigravity") {
      void center.connection.http<BotCatalog>("/api/bots/catalog", { signal: controller.signal }).then(value => {
        if (!controller.signal.aborted) setAntigravityPermissions(value.engines.find(item => item.id === "antigravity")?.permissions?.choices);
      }).catch(() => { if (!controller.signal.aborted) setAntigravityPermissions(undefined); });
    }
    void center.connection.http(`/api/projects/${project.id}/bots`, { signal: controller.signal }).then(response => {
      if (!controller.signal.aborted) setCatalog({ id: project.id, bots: reusableBotsSchema.parse(response) });
    }).catch(() => { if (!controller.signal.aborted) setCatalog({ id: project.id, bots: [], failed: true }); });
    return () => controller.abort();
  }, [project?.id, project?.archived, center.connection, center.page]);
  const perform = async (operation: () => Promise<void>, action?: ProjectFlowCommand["action"]) => {
    if (busy) return;
    if (!center.live) { setError(t("连接恢复后即可操作")); return; }
    setBusy(true); setError("");
    try { await operation(); } catch (reason) {
      if (reason instanceof HubHttpError && reason.code === "project_bot_conflict") setError(t("这个 Bot 已加入工程或名称重复，请检查工程 Bot 名单。"));
      else if (reason instanceof HubHttpError && reason.code === "project_bot_not_found") setError(t("所选 Bot 已不可用，请重新选择或清除审批 Bot。"));
      else if (reason instanceof HubHttpError && reason.code === PROJECT_DUPLICATE_ERROR) setError(PROJECT_DUPLICATE_MESSAGE);
      else if (reason instanceof HubHttpError && reason.code === "project_revision_stale" && action === "resume") setError("运行状态已变化，本次未继续执行。请核对最新进度后再试。");
      else if (reason instanceof HubHttpError && reason.code === "project_revision_required") setError("Bot 配置已变化，请先检查续跑范围。");
      else if (reason instanceof HubHttpError && reason.code === "project_approval_required") setError("请先处理待审批的节点，再继续执行。");
      else if (reason instanceof HubHttpError && reason.code === "project_human_decision_required" && action === "pause") setError("此工作流有待审批的节点，请在已验证的所有者设备上操作。");
      else if (reason instanceof HubHttpError && reason.code === "project_workflow_active") setError(t("此工作流正在运行，结束后再归档。"));
      else if (reason instanceof HubHttpError && reason.code === "project_revision_busy") setError("上一轮仍在执行，请先等节点收尾或中断后再试。");
      else if (reason instanceof HubHttpError && reason.code.startsWith("project_revision_")) setError("运行记录或 Bot 配置已变化，请返回列表检查最新版本。");
      else setError(t("操作未确认。请检查连接，再重试原操作。"));
      center.refresh();
    }
    finally { setBusy(false); }
  };
  const run = (command: ProjectFlowCommand, started?: (flow: ProjectFlow) => void) => perform(async () => {
    if (!project) return;
    const response = await center.connection.http(`/api/projects/${project.id}/workflows`, { method: "POST", body: JSON.stringify(command) });
    if (command.action === "saveTemplate" || command.action === "saveDraft") projectTemplateSchema.parse(response);
    else {
      const flow = projectFlowSchema.parse(response);
      center.acceptFlow(project.id, flow);
      if (command.action === "start" || command.action === "save") started?.(flow);
    }
    center.refresh();
  }, command.action);
  const setAutoExecute = (autoExecute: boolean) => perform(async () => {
    if (!project || project.archived) return;
    const updated = await center.connection.http(`/api/projects/${project.id}`, { method: "POST", body: JSON.stringify({ autoExecute }) });
    center.updateProject(projectSchema.parse(updated));
    center.refresh();
  });
  const actions: ReviewerActions = { busy,
    reusableStatus: catalog?.id !== project?.id ? "loading" : catalog?.failed ? "failed" : "ready",
    engine: project?.engine ?? "codex",
    permissions: project?.engine === "antigravity" && antigravityPermissions ? antigravityPermissions : permissionOptions(project?.engine ?? "codex"),
    advanced: (name, approval, permission, pick) => { if (project) setAdvanced({ id: project.id, name, approval, permission, pick }); },
    model: id => {
      const bot = center.connection.state.bots.find(item => item.id === id);
      return bot ? [bot.engine, bot.model || t("引擎默认"), bot.effort].filter(Boolean).join(" · ") : t("状态未知");
    },
    reusable: reusable.filter(item => !project?.workers?.some(bot => bot.id === item.id)), change: (command, done) => perform(async () => {
    if (!project || project.archived) return;
    const updated = await changeWorker(center.connection, project.id, command);
    center.updateProject(updated); done?.(updated); center.refresh();
    if (center.page === "worker") enter(updated, "detail");
  }) };
  const example = () => perform(async () => {
    if (!project) return;
    try {
      const { template, updated } = await deliveryExample(center.connection, project);
      center.updateProject(updated); setTarget({ template });
    } finally { center.refresh(); }
  });
  const title = center.page === "worker" ? t("新建或复用 Bot") : center.page === "workflow" ? t("新建工作流") : center.page === "create" ? t("新建工程") : center.page === "list" ? t("工程") : [project?.name, t("工作流")].join("  /  ");
  return <><CreationDialog title={title}
    close={() => center.setPage(undefined)} busy={busy} closeLabel={t("关闭")} showHost={!detail} className={detail ? target ? "prj-dialog pw-dialog" : "prj-dialog prj-index" : "prj-dialog"}>
    {catalog?.failed && catalog.id === project?.id && <p role="alert">{t("无法读取通用 Bot，仍可新建工程 Bot。")}</p>}
    {detail ? dialogOpen && <>
      <WorkflowInbox items={center.attention.filter(item => item.projectId === project.id)} connection={center.connection} open={open}/>
      {error && <div role="alert">{error}</div>}
      {(center.failed || center.flowError) && <div role="alert">{t("暂时无法读取工程。")} <button onClick={center.refresh}>{t("重试")}</button></div>}
      {target ? <ProjectWorkflowCanvas key={requestedRun && "flow" in target ? `${target.flow.id}:${requestedRun.request}` : undefined} project={project} flows={center.flows} templates={center.templates} run={run} busy={busy} quote={quote} target={target} actions={actions} openConversation={open}
        back={() => { setTarget(undefined); center.clearCanvasRun?.(); setError(""); center.refresh(); }}/>
        : center.ready && !(requestedRun && !requestedFlow && (center.refreshingFlows || (requestedRun.projectId && requestedRun.projectId !== project.id))) ? <WorkflowOverview center={center} project={project} show={setTarget} actions={actions} example={example} configure={configure} setAutoExecute={setAutoExecute} run={run}/>
        : !center.flowError && <p role="status">{t("加载中…")}</p>}
    </> : <div className="prj-scroll">
      {error && <p role="alert">{error}</p>}
      {picking && <div className="prj-owner">
        {center.failed ? <p role="alert">{t("暂时无法读取工程。")} <button type="button" onClick={center.refresh}>{t("重试")}</button></p> : !center.loaded ? <p role="status">{t("加载中…")}</p> : !choices.length ? <>
          <p>{t("请先新建或恢复一个工程。")}</p>
          <button type="button" onClick={() => center.setPage("create")}>{t("新建工程")}</button>
          <button type="button" onClick={() => center.setPage("list")}>{t("打开工程列表")}</button>
        </> : <>
          <label>{t("所属工程")}<select aria-label={t("所属工程")} value={project?.id ?? ""} disabled={busy} onChange={event => { setChosen(event.target.value); setError(""); }}>
            <option disabled value="">{t("选择工程")}</option>
            {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          {project && <><small><Folder size={14}/>{project.folders[0]}</small>
            {center.page === "worker" ? <WorkerForm key={project.id} actions={actions} expanded standalone/> :
              <button className="primary" type="button" onClick={() => enter(project, "canvas")}>{t("打开工作流画布")}</button>}
          </>}
        </>}
        {center.page === "worker" && <details><summary>{t("其他选项")}</summary><button type="button" disabled={busy} onClick={general}>{t("新建通用 Bot")}</button><p>{t("通用 Bot 独立于工程，须复用后才会出现在节点列表。")}</p></details>}
      </div>}
      {center.page === "list" && <ProjectList center={center} open={open}/>}
      {center.page === "create" && <CreateProjectForm center={center} busy={busy} open={id => { if (navigation?.active !== "adhd") navigation?.choose("projects"); open(id); }} perform={perform}/>}
    </div>}
  </CreationDialog>
  {advanced && project && project.id === advanced.id && <NewBot connection={center.connection} close={() => setAdvanced(undefined)} chat={() => {}}
    proposal={{ name: advanced.name, engine: project.engine, model: "", effort: "" }}
    destination={{ project, approval: advanced.approval, permission: advanced.permission, created: updated => {
      const added = updated.workers?.find(worker => !project.workers?.some(previous => previous.id === worker.id));
      center.updateProject(updated); center.refresh(); setAdvanced(undefined);
      if (center.page === "worker") enter(updated, "detail");
      else if (added) advanced.pick?.(added.id);
    } }}/>}
  </>;
}
