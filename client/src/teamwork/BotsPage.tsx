import { useCallback, useEffect, useState } from "react";
import { X } from "lucide-react";
import type { ProjectRoleSettings } from "../../../src/client-protocol/project-role-settings.js";
import {
  PROJECT_POSTS, type ProjectApproval, type ProjectPost, type ProjectRoleDefaults,
  type ProjectRolesProject, type ProjectRolesState,
} from "../../../src/client-protocol/project-roles.js";
import type { Project } from "../../../src/client-protocol/projects.js";
import type { Bot, HubConnection } from "../connection.js";
import { engineName } from "../EnginePicker.js";
import { HubHttpError } from "../http-error.js";
import { localeIntlTag, t, useLocale } from "../i18n.js";
import { ApprovalEditor } from "./ApprovalEditor.js";
import { useAssistant, type AssistantCenter } from "./assistant.js";
import { AssistantSettingsEditor } from "./AssistantViews.js";
import { projectRoleDescription, projectRoleTitle } from "./ProjectBots.js";
import { useProjectDirectory } from "./ProjectDirectory.js";
import { projectActionError } from "./project-errors.js";
import { useProjectRoles, type ProjectRolesCenter } from "./project-roles.js";
import { approvalModeLabel, settingsLabel } from "./role-labels.js";
import { ProjectRolesSetup } from "./ProjectRolesSetup.js";
import { RoleSettingsEditor } from "./RoleSettingsEditor.js";
import "./bots-page.css";

export type BotsPageHost = {
  id: string;
  name: string;
  online: boolean;
  /** Absent when this device has never connected in this session. */
  connection?: HubConnection;
  /** Last known list; kept while the device is offline. */
  bots: readonly Bot[];
  /** False for a paired device whose version has no projects, or when the user is not its owner. */
  projects: boolean;
};
export type BotsPageProps = {
  hosts: readonly BotsPageHost[];
  openBotSettings: (hostId: string, botId: string) => void;
  openProjectSettings: (hostId: string, projectId: string) => void;
  createBot: (hostId: string) => void;
  /** Opens the assistant's chat, or its first choice. */
  openAssistant: (hostId: string) => void;
  close: () => void;
};

type ProjectsRead = "done" | "loading" | "failed" | "offline";
type DeviceCounts = { bots: number; online: number };
type DeviceActions = {
  openBotSettings: (hostId: string, botId: string) => void;
  openProjectSettings: (hostId: string, projectId: string) => void;
  createBot: (hostId: string) => void;
  openAssistant: (hostId: string) => void;
};
type DeviceProps = DeviceActions & {
  host: BotsPageHost;
  showLabel: boolean;
  onCounts: (hostId: string, bots: number, online: number) => void;
};

export function BotsPage({ hosts, openBotSettings, openProjectSettings, createBot, openAssistant, close }: BotsPageProps) {
  useLocale();
  const [counts, setCounts] = useState<Record<string, DeviceCounts>>({});
  const [selected, setSelected] = useState("all");
  const report = useCallback((hostId: string, bots: number, online: number) => {
    setCounts(previous => {
      const current = previous[hostId];
      if (current && current.bots === bots && current.online === online) return previous;
      return { ...previous, [hostId]: { bots, online } };
    });
  }, []);
  const active = selected !== "all" && hosts.some(host => host.id === selected) ? selected : "all";
  const totalBots = hosts.reduce((sum, host) => sum + (counts[host.id]?.bots ?? 0), 0);
  const totalOnline = hosts.reduce((sum, host) => sum + (counts[host.id]?.online ?? 0), 0);
  return <section className="bots-page" aria-label={t("Bot")}>
    <header className="bots-page-header">
      <div className="bots-page-heading">
        <h1>{t("Bot")}</h1>
        <p className="bots-page-totals">{t("{0} 台设备 · {1} 个 Bot · {2} 在线", hosts.length, totalBots, totalOnline)}</p>
      </div>
      <button type="button" className="icon-button bots-page-close" aria-label={t("关闭 Bot 页面")} onClick={close}><X size={18}/></button>
    </header>
    {hosts.length > 1 && <label className="bots-device-filter">
      <span>{t("设备")}</span>
      <select aria-label={t("设备")} value={active} onChange={event => setSelected(event.target.value)}>
        <option value="all">{t("全部设备（{0} 个 Bot）", totalBots)}</option>
        {hosts.map(host => <option key={host.id} value={host.id}>{t("{0}（{1} 个 Bot）", host.name, counts[host.id]?.bots ?? 0)}</option>)}
      </select>
    </label>}
    <div className="bots-devices">
      {hosts.map(host => <div key={host.id} className="bots-device" hidden={active !== "all" && active !== host.id}>
        <HostSection host={host} showLabel={hosts.length > 1} onCounts={report}
          openBotSettings={openBotSettings} openProjectSettings={openProjectSettings} createBot={createBot} openAssistant={openAssistant}/>
      </div>)}
    </div>
  </section>;
}

function HostSection(props: DeviceProps) {
  return props.host.connection
    ? <ConnectedDevice {...props} connection={props.host.connection}/>
    : <DeviceView {...props} connection={undefined} roles={undefined} projects={[]} projectsRead="offline"/>;
}

function ConnectedDevice({ host, connection, ...props }: DeviceProps & { connection: HubConnection }) {
  const roles = useProjectRoles(connection, host.projects);
  const directory = useProjectDirectory(connection, host.projects);
  const assistant = useAssistant(connection, host.projects);
  return <DeviceView {...props} host={host} connection={connection} assistant={assistant} roles={roles} projects={directory.items}
    projectsRead={directory.loaded ? "done" : !host.online ? "offline" : directory.failed ? "failed" : "loading"} retryProjects={() => void directory.directory?.refresh()}/>;
}

function DeviceView({ host, connection, assistant, roles, projects, projectsRead, retryProjects, showLabel, onCounts, openBotSettings, openProjectSettings, createBot, openAssistant }: DeviceProps & {
  connection?: HubConnection;
  assistant?: AssistantCenter;
  roles?: ProjectRolesCenter;
  projects: readonly Project[];
  projectsRead: ProjectsRead;
  retryProjects?: () => void;
}) {
  const state = roles?.state;
  const background = backgroundBotIds(projects, state);
  const assistantId = assistant?.state?.botId;
  if (assistantId) background.add(assistantId);
  // The assistant is read separately; until then it would look like one of the owner's Bots.
  const assistantPending = !!assistant && host.online && !assistant.state && !assistant.failed && !assistant.unsupported;
  const read = !host.projects ? "done" : projectsRead === "done" && assistantPending ? "loading" : projectsRead;
  // Without the projects nobody can tell the owner's Bots from the built-in ones. An offline device still shows its last list.
  const personalBots = read === "loading" || read === "failed" ? [] : host.bots.filter(bot => !bot.deletedAt && bot.role !== "worker" && !background.has(bot.id));
  const onlineIds = new Set(host.bots.filter(bot => !bot.deletedAt && bot.online).map(bot => bot.id));
  const postIds = postBotIds(projects, state);
  const postsOnline = host.online && host.projects
    ? PROJECT_POSTS.filter(post => [...postIds[post]].some(id => onlineIds.has(id))).length
    : 0;
  const onlineCount = host.online ? personalBots.filter(bot => bot.online).length + postsOnline + (assistantId && onlineIds.has(assistantId) ? 1 : 0) : 0;
  const botCount = (host.projects ? PROJECT_POSTS.length : 0) + personalBots.length + (assistantId ? 1 : 0);
  useEffect(() => { onCounts(host.id, botCount, onlineCount); }, [onCounts, host.id, botCount, onlineCount]);
  const disabled = !host.online;
  return <section className="bots-host" aria-label={showLabel ? host.name : undefined}>
    {showLabel && <header className="bots-host-header">
      <h2>{host.name}</h2>
      {!host.online && <span className="bots-host-offline">{t("离线")}</span>}
    </header>}
    {connection && assistant && host.projects && !assistant.unsupported && <AssistantGroup connection={connection} assistant={assistant} online={host.online} open={() => openAssistant(host.id)}/>}
    {host.projects && <RolesGroup host={host} connection={connection} roles={roles} disabled={disabled} openProjectSettings={openProjectSettings}/>}
    <PersonalBotsGroup host={host} bots={personalBots} projects={projects} read={read} retry={retryProjects} disabled={disabled}
      openBotSettings={openBotSettings} createBot={createBot}/>
    {host.projects && state && <ChangeHistory roles={roles!} disabled={disabled}/>}
  </section>;
}

/** The built-in assistant: only its engine and model can be changed. */
function AssistantGroup({ connection, assistant, online, open }: { connection: HubConnection; assistant: AssistantCenter; online: boolean; open: () => void }) {
  const { state, failed, store } = assistant, saved = state?.settings ?? undefined;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ProjectRoleSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toggle = () => { setDraft(saved); setError(""); setEditing(value => !value); };
  const save = async () => {
    if (!draft || busy || !store) return;
    setBusy(true); setError("");
    try { await store.command({ action: "settings", settings: draft }); setEditing(false); }
    catch (reason) { setError(projectActionError(reason)); }
    finally { setBusy(false); }
  };
  return <section className="bots-group bots-assistant" aria-label={t("助理")}>
    <div className="bots-group-head">
      <h3>{t("助理")}</h3>
      {state && <button type="button" disabled={!online} onClick={open}>{state.botId ? t("打开对话") : t("设置助理")}</button>}
    </div>
    {!state ? (!online ? <p className="muted">{t("离线，无法读取助理设置。")}</p>
      : failed ? <p role="alert" className="bots-error">{t("读取失败，请重试。")}
        <button type="button" className="bots-inline-button" onClick={() => void store?.refresh()}>{t("重试")}</button></p>
      : <p className="muted" role="status">{t("正在读取…")}</p>)
      : !saved ? <p className="muted">{t("教你用软件、改设置，也帮你建工程和 Bot。选好引擎和模型就能用。")}</p>
      : <div className="bots-post">
        <button type="button" className="bots-post-toggle" aria-expanded={editing} onClick={toggle}>
          <span className="bots-post-name">{t("助理")}</span>
          <span className="bots-post-desc">{t("教你用软件、改设置，也帮你建工程和 Bot")}</span>
          <span className="bots-post-summary">{settingsLabel(saved)}</span>
          {state.waiting && <span className="bots-post-counts">{t("等当前任务结束后生效")}</span>}
        </button>
        {editing && <div className="bots-post-panel">
          <AssistantSettingsEditor connection={connection} value={draft} onChange={setDraft} disabled={!online || busy}/>
          {error && <p className="bots-error" role="alert">{error}</p>}
          <div className="bots-post-actions">
            <button type="button" className="primary" disabled={!online || busy || !draft || sameSettings(draft, saved)} onClick={() => void save()}>{busy ? t("正在保存…") : t("保存")}</button>
            <button type="button" disabled={busy} onClick={toggle}>{t("取消")}</button>
          </div>
        </div>}
      </div>}
  </section>;
}

function RolesGroup({ host, connection, roles, disabled, openProjectSettings }: {
  host: BotsPageHost;
  connection?: HubConnection;
  roles?: ProjectRolesCenter;
  disabled: boolean;
  openProjectSettings: (hostId: string, projectId: string) => void;
}) {
  const state = roles?.state;
  return <section className="bots-group bots-posts" aria-label={t("工程岗位")}>
    <h3>{t("工程岗位")}</h3>
    {!roles || !state ? (
      !host.online ? <p className="muted">{t("离线，无法读取岗位设置。")}</p>
        : roles?.failed ? <p role="alert" className="bots-error">{t("读取失败，请重试。")}
          <button type="button" className="bots-inline-button" onClick={() => void roles.refresh()}>{t("重试")}</button></p>
        : <p className="muted" role="status">{t("正在读取…")}</p>
    ) : state.defaults === null ? (
      host.online && connection
        ? <ProjectRolesSetup connection={connection} roles={roles}/>
        : <p className="muted">{t("离线时不能修改。")}</p>
    ) : (
      <div className="bots-post-list">
        {PROJECT_POSTS.map(post => <PostRow key={post} hostId={host.id} post={post} defaults={state.defaults!}
          projects={state.projects} connection={connection} roles={roles} disabled={disabled}
          openProjectSettings={openProjectSettings}/>)}
      </div>
    )}
  </section>;
}

function PostRow({ hostId, post, defaults, projects, connection, roles, disabled, openProjectSettings }: {
  hostId: string;
  post: ProjectPost;
  defaults: ProjectRoleDefaults;
  projects: readonly ProjectRolesProject[];
  connection?: HubConnection;
  roles: ProjectRolesCenter;
  disabled: boolean;
  openProjectSettings: (hostId: string, projectId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ProjectRoleSettings | undefined>(defaults.posts[post]);
  const [approvalDraft, setApprovalDraft] = useState<ProjectApproval>(defaults.approval);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<{ summary: string; waiting: string[] }>();
  const active = projects.filter(project => !project.archived);
  const tweaked = active.filter(project => project.posts[post].tweaked).length;
  const approvalTweaked = active.filter(project => project.approvalTweaked).length;
  const saved = defaults.posts[post];
  const postChanged = !!draft && !sameSettings(draft, saved);
  const approvalChanged = post === "reviewer" && !sameApproval(approvalDraft, defaults.approval);
  const canSave = !disabled && !busy && !!draft && (postChanged || approvalChanged);

  const toggle = () => {
    if (open) {
      setOpen(false);
      setError(undefined);
      return;
    }
    setDraft(defaults.posts[post]);
    setApprovalDraft(defaults.approval);
    setError(undefined);
    setNotice(undefined);
    setOpen(true);
  };
  const cancel = () => {
    setDraft(defaults.posts[post]);
    setApprovalDraft(defaults.approval);
    setError(undefined);
    setOpen(false);
  };
  const save = async () => {
    if (!canSave || !draft) return;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      let next: ProjectRolesState | undefined = roles.state;
      const parts: string[] = [];
      if (postChanged) {
        next = await roles.change({ action: "default", post, settings: draft });
        parts.push(settingsLabel(draft));
      }
      if (approvalChanged) {
        next = await roles.change({ action: "default-approval", approval: approvalDraft });
        parts.push(approvalSummary(approvalDraft));
      }
      const waiting = postChanged
        ? (next?.projects ?? []).filter(project => !project.archived && project.posts[post].waiting).map(project => project.name)
        : [];
      setNotice({ summary: parts.join("；"), waiting });
      setOpen(false);
    } catch (reason) {
      if (reason instanceof HubHttpError && reason.code === "project_roles_conflict") void roles.refresh();
      setError(projectActionError(reason));
    } finally {
      setBusy(false);
    }
  };

  return <div className="bots-post" data-post={post}>
    <button type="button" className="bots-post-toggle" aria-expanded={open} onClick={toggle}>
      <span className="bots-post-name">{projectRoleTitle(post)}</span>
      <span className="bots-post-desc">{projectRoleDescription(post)}</span>
      <span className="bots-post-summary">{settingsLabel(saved)}</span>
      <span className="bots-post-counts">{t("{0} 个工程使用 · {1} 个有微调", active.length, tweaked)}</span>
    </button>
    {notice && <p className="bots-post-notice" role="status">
      {t("已保存：{0}", notice.summary)}
      {notice.waiting.length > 0 && ` ${t("{0} 个工程等当前任务结束后生效：{1}", notice.waiting.length, notice.waiting.join("、"))}`}
    </p>}
    {open && <div className="bots-post-panel">
      <p className="bots-default-effect">{t("会用于 {0} 个没有微调的工程，正在进行的任务不受影响。", active.length - tweaked)}</p>
      {connection && <RoleSettingsEditor connection={connection} posts={[post]} value={draft} onChange={setDraft} disabled={disabled || busy}/>}
      {post === "reviewer" && <>
        <h4 className="bots-subheading">{t("审批设置")}</h4>
        <p className="bots-default-effect">{t("会用于 {0} 个没有微调的工程，正在进行的任务不受影响。", active.length - approvalTweaked)}</p>
        <ApprovalEditor value={approvalDraft} onChange={setApprovalDraft} disabled={disabled || busy}/>
      </>}
      {error && <p className="bots-error" role="alert">{error}</p>}
      <div className="bots-post-actions">
        <button type="button" className="primary" disabled={!canSave} onClick={() => void save()}>{busy ? t("正在保存…") : t("保存")}</button>
        <button type="button" disabled={busy} onClick={cancel}>{t("取消")}</button>
      </div>
      <h4 className="bots-subheading">{t("工程")}</h4>
      {active.length === 0 ? <p className="muted">{t("暂无工程")}</p> :
        <ul className="bots-project-list">{active.map(project => <li key={project.id} className="bots-project-row">
          <strong className="bots-project-name">{project.name}</strong>
          <span className="bots-project-setting">{project.posts[post].tweaked
            ? t("微调：{0}", settingsLabel(project.posts[post].settings))
            : t("跟随默认")}</span>
          {post === "reviewer" && project.approvalTweaked && <span className="bots-project-approval">{t("审批设置：微调")}</span>}
          {project.posts[post].waiting && <span className="bots-project-waiting">{t("等当前任务结束后生效")}</span>}
          <button type="button" className="bots-project-open" disabled={disabled}
            onClick={() => openProjectSettings(hostId, project.id)}>{t("工程设置")}</button>
        </li>)}</ul>}
    </div>}
  </div>;
}

function PersonalBotsGroup({ host, bots, projects, read, retry, disabled, openBotSettings, createBot }: {
  host: BotsPageHost;
  bots: readonly Bot[];
  projects: readonly Project[];
  read: ProjectsRead;
  retry?: () => void;
  disabled: boolean;
  openBotSettings: (hostId: string, botId: string) => void;
  createBot: (hostId: string) => void;
}) {
  return <section className="bots-group bots-personal" aria-label={t("我的 Bot")}>
    <div className="bots-group-head">
      <h3>{t("我的 Bot")}</h3>
      <button type="button" disabled={disabled} onClick={() => createBot(host.id)}>{t("新建 Bot")}</button>
    </div>
    {read === "offline" && bots.length > 0 && <p className="muted">{t("设备离线，列表里可能也有工程自带的 Bot。")}</p>}
    {read === "loading" ? <p className="muted" role="status">{t("正在读取…")}</p>
      : read === "failed" ? <p role="alert" className="bots-error">{t("读取失败，请重试。")}
        {retry && <button type="button" className="bots-inline-button" onClick={retry}>{t("重试")}</button>}</p>
      : bots.length === 0 ? <p className="muted">{t("暂无 Bot")}</p> :
      <ul className="bots-personal-list">{bots.map(bot => {
        const worksIn = projects
          .filter(project => !project.archived && project.workers?.some(worker => worker.id === bot.id))
          .map(project => project.name);
        const online = host.online && !!bot.online;
        return <li key={bot.id} className="bots-personal-row">
          <div className="bots-personal-main">
            <strong className="bots-personal-name">{bot.name}</strong>
            <span className="bots-personal-model">{engineName(bot.engine)} · {bot.model || t("引擎默认模型")}</span>
            <span className="bots-personal-state" data-online={online ? "true" : "false"}>{online ? t("在线") : t("离线")}</span>
            <span className="bots-personal-projects">{worksIn.length ? t("工程：{0}", worksIn.join("、")) : t("未加入工程")}</span>
          </div>
          <button type="button" disabled={disabled} aria-label={t("设置 {0}", bot.name)}
            onClick={() => openBotSettings(host.id, bot.id)}>{t("设置")}</button>
        </li>;
      })}</ul>}
  </section>;
}

function ChangeHistory({ roles, disabled }: { roles: ProjectRolesCenter; disabled: boolean }) {
  const locale = useLocale();
  const [confirming, setConfirming] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const history = roles.state?.history ?? [];
  const reverted = new Set(history.map(change => change.revertOf).filter((id): id is string => !!id));
  const projectIds = new Set(roles.state?.projects.map(project => project.id));
  const revert = async (changeId: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await roles.change({ action: "revert", changeId });
      setConfirming(undefined);
    } catch (reason) {
      if (reason instanceof HubHttpError && reason.code === "project_roles_conflict") void roles.refresh();
      setError(projectActionError(reason));
    } finally {
      setBusy(false);
    }
  };
  return <details className="bots-history">
    <summary>{t("修改记录")}<span className="bots-history-count">{history.length}</span></summary>
    {history.length === 0 ? <p className="muted">{t("暂无修改记录")}</p> :
      <ol className="bots-history-list">{history.map(change => <li key={change.id} className="bots-history-row">
        <div className="bots-history-main">
          <time dateTime={new Date(change.at).toISOString()}>{new Date(change.at).toLocaleString(localeIntlTag(locale), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
          <strong>{change.project ? change.project.name : t("默认")}</strong>
          <span>{change.target === "approval" ? t("审批设置") : projectRoleTitle(change.target)}</span>
          <span className="bots-history-diff">{changeValueText(change.before, !!change.project)} → {changeValueText(change.after, !!change.project)}</span>
        </div>
        {reverted.has(change.id)
          ? <span className="bots-history-reverted">{t("已撤回")}</span>
          : !(change.project ? projectIds.has(change.project.id) : change.before) ? null
          : confirming === change.id
            ? <span className="bots-history-confirm">
              <span>{t("要撤回这次修改吗？")}</span>
              <button type="button" className="primary" disabled={busy || disabled} onClick={() => void revert(change.id)}>{t("确认")}</button>
              <button type="button" disabled={busy} onClick={() => setConfirming(undefined)}>{t("取消")}</button>
            </span>
            : <button type="button" className="bots-history-revert" disabled={disabled || busy}
              onClick={() => { setError(undefined); setConfirming(change.id); }}>{t("撤回")}</button>}
      </li>)}</ol>}
    {error && <p className="bots-error" role="alert">{error}</p>}
  </details>;
}

/** The built-in Bots of the projects. Bots added to a project later belong to the owner. */
function backgroundBotIds(projects: readonly Project[], state: ProjectRolesState | undefined): Set<string> {
  const ids = new Set<string>();
  for (const project of projects) {
    const builtIn = [project.botId, project.executorId, project.reviewerId, ...Object.values(project.roles ?? {})];
    // An older project may use one of the owner's Bots as its reviewer.
    if (!project.workers?.some(worker => worker.id === project.approvalBotId && worker.shared)) builtIn.push(project.approvalBotId);
    for (const id of builtIn) if (id) ids.add(id);
  }
  for (const project of state?.projects ?? []) {
    for (const post of PROJECT_POSTS) ids.add(project.posts[post].botId);
  }
  return ids;
}

function postBotIds(projects: readonly Project[], state: ProjectRolesState | undefined): Record<ProjectPost, Set<string>> {
  const ids: Record<ProjectPost, Set<string>> = {
    sa: new Set(), planning: new Set(), requirement: new Set(), executor: new Set(), reviewer: new Set(),
  };
  for (const project of projects) {
    if (project.archived) continue;
    ids.sa.add(project.botId);
    if (project.roles?.planning) ids.planning.add(project.roles.planning);
    if (project.roles?.requirement) ids.requirement.add(project.roles.requirement);
    const executor = project.roles?.executor ?? project.executorId;
    if (executor) ids.executor.add(executor);
    if (project.reviewerId) ids.reviewer.add(project.reviewerId);
    if (project.approvalBotId) ids.reviewer.add(project.approvalBotId);
  }
  for (const project of state?.projects ?? []) {
    if (project.archived) continue;
    for (const post of PROJECT_POSTS) ids[post].add(project.posts[post].botId);
  }
  return ids;
}

function sameSettings(left: ProjectRoleSettings, right: ProjectRoleSettings): boolean {
  return left.engine === right.engine && left.model === right.model && left.effort === right.effort;
}

function sameApproval(left: ProjectApproval, right: ProjectApproval): boolean {
  return left.mode === right.mode && left.policy === right.policy;
}

function approvalSummary(approval: ProjectApproval): string {
  const label = approvalModeLabel(approval.mode);
  return approval.policy ? `${label} · ${approval.policy}` : label;
}

function changeValueText(value: ProjectRoleSettings | ProjectApproval | null, project: boolean): string {
  if (!value) return project ? t("跟随默认") : t("未设置");
  if ("mode" in value) return approvalSummary(value);
  return settingsLabel(value);
}
