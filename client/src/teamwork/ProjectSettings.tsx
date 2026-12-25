import { useEffect, useState } from "react";
import { BotCatalog } from "../../../src/client-protocol/bots.js";
import type { ProjectRoleSettings } from "../../../src/client-protocol/project-role-settings.js";
import {
  PROJECT_POSTS, type ProjectApproval, type ProjectPost,
} from "../../../src/client-protocol/project-roles.js";
import {
  projectWorkerLabel, reusableBotsSchema, type Project, type ProjectWorker,
} from "../../../src/client-protocol/projects.js";
import type { PermissionChoice, PermissionOption } from "../../../src/state/permission-options.js";
import { permissionOptions } from "../../../src/state/permission-options.js";
import type { Bot, HubConnection } from "../connection.js";
import { t, useLocale } from "../i18n.js";
import { HubHttpError } from "../http-error.js";
import { NewBot } from "../NewBot.js";
import { ApprovalEditor } from "./ApprovalEditor.js";
import { projectActionError } from "./project-errors.js";
import { ProjectBotList, projectRoleDescription, projectRoleTitle } from "./ProjectBots.js";
import { ProjectReviewer, type ReviewerActions } from "./ProjectReviewer.js";
import { useProjectRoles } from "./project-roles.js";
import { RoleSettingsEditor } from "./RoleSettingsEditor.js";
import { changeWorker, removeWorker, WorkerForm, type WorkerActions } from "./ProjectWorkers.js";
import "./project-settings.css";

export type ProjectSettingsProps = {
  connection: HubConnection;
  live: boolean;
  project: Project;
  bots: readonly Bot[];
  updateProject: (project: Project) => void;
  openBotSettings: (botId: string) => void;
  /** Opens the Bot page, where the defaults are. */
  openBots: () => void;
  /** Opens the full Bot creation dialog for this project. */
  createBot: () => void;
  close: () => void;
};

type ReusableItem = Pick<ProjectWorker, "id" | "name" | "loan">;

function settingsLabel(settings: ProjectRoleSettings): string {
  return [settings.engine, settings.model || t("引擎默认"), settings.effort || t("引擎默认")].join(" · ");
}

function approvalModeLabel(mode: ProjectApproval["mode"]): string {
  return mode === "auto" ? t("审批员决定") : mode === "suggest" ? t("审批员只给建议") : t("全部由我决定");
}

function approvalLabel(approval: ProjectApproval): string {
  return approval.policy.trim() ? `${approvalModeLabel(approval.mode)} · ${approval.policy.trim()}` : approvalModeLabel(approval.mode);
}

function botState(bot: Bot | undefined): string {
  return !bot ? t("状态未知") : bot.online ? t("在线") : t("离线");
}

function botSummary(bot: Bot | undefined): string {
  if (!bot) return t("状态未知");
  return [bot.engine, bot.model || t("引擎默认")].join(" · ");
}

export function ProjectSettings({ connection, live, project, bots, updateProject, openBotSettings, openBots, createBot, close }: ProjectSettingsProps) {
  useLocale();
  const roles = useProjectRoles(connection);
  const roleProject = roles.state?.projects.find(item => item.id === project.id);
  // A project follows the defaults only when it has the `tweaks` field (and is listed in the state).
  const modern = !!roleProject || project.tweaks !== undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editingPost, setEditingPost] = useState<{ post: ProjectPost; value: ProjectRoleSettings | undefined }>();
  const [editingApproval, setEditingApproval] = useState<ProjectApproval>();
  const [reusable, setReusable] = useState<{ projectId: string; items: ReusableItem[]; failed?: boolean }>();
  const [reloadReusable, setReloadReusable] = useState(0);
  const [reuseId, setReuseId] = useState("");
  const [antigravityPermissions, setAntigravityPermissions] = useState<PermissionOption[]>();
  const [advanced, setAdvanced] = useState<{ name: string; permission: PermissionChoice; pick?: (id: string) => void }>();

  useEffect(() => {
    setEditingPost(undefined);
    setEditingApproval(undefined);
    setError("");
    setReuseId("");
  }, [project.id]);

  useEffect(() => {
    if (project.archived) return;
    const controller = new AbortController();
    void connection.http(`/api/projects/${project.id}/bots`, { signal: controller.signal }).then(response => {
      if (!controller.signal.aborted) setReusable({ projectId: project.id, items: reusableBotsSchema.parse(response) });
    }).catch(() => {
      if (!controller.signal.aborted) setReusable({ projectId: project.id, items: [], failed: true });
    });
    return () => controller.abort();
  }, [connection, project.id, project.archived, reloadReusable]);

  useEffect(() => {
    if (project.archived || project.engine !== "antigravity") { setAntigravityPermissions(undefined); return; }
    const controller = new AbortController();
    void connection.http<BotCatalog>("/api/bots/catalog", { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setAntigravityPermissions(value.engines.find(item => item.id === "antigravity")?.permissions?.choices);
    }).catch(() => { if (!controller.signal.aborted) setAntigravityPermissions(undefined); });
    return () => controller.abort();
  }, [connection, project.id, project.archived, project.engine]);

  const reusableItems = reusable?.projectId === project.id ? reusable.items : [];
  const reusableStatus: "loading" | "failed" | "ready" = reusable?.projectId !== project.id ? "loading" : reusable.failed ? "failed" : "ready";

  const archived = project.archived || !!roleProject?.archived;
  const reason = archived ? t("已归档，只读。") : !live ? t("当前未连接，连接恢复后才能修改。") : undefined;
  const disabled = !!reason || busy;

  const run = async (operation: () => Promise<void>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true); setError("");
    try { await operation(); return true; }
    catch (cause) {
      setError(projectActionError(cause));
      if (cause instanceof HubHttpError && cause.code === "project_roles_conflict") await roles.refresh();
      return false;
    } finally { setBusy(false); }
  };

  const savePost = (post: ProjectPost) => run(async () => {
    const value = editingPost?.post === post ? editingPost.value : undefined;
    if (!value) return;
    await roles.change({ action: "tweak", projectId: project.id, post, settings: value });
    setEditingPost(undefined);
  });

  const restorePost = (post: ProjectPost) => run(async () => {
    await roles.change({ action: "tweak", projectId: project.id, post, settings: null });
    if (editingPost?.post === post) setEditingPost(undefined);
  });

  const saveApproval = () => run(async () => {
    if (!editingApproval) return;
    await roles.change({ action: "tweak-approval", projectId: project.id, approval: editingApproval });
    setEditingApproval(undefined);
  });

  const restoreApproval = () => run(async () => {
    await roles.change({ action: "tweak-approval", projectId: project.id, approval: null });
    setEditingApproval(undefined);
  });

  const addExisting = () => run(async () => {
    if (!reuseId) return;
    const updated = await changeWorker(connection, project.id, { action: "reuse", botId: reuseId, approval: false });
    updateProject(updated);
    setReuseId("");
    setReloadReusable(value => value + 1);
  });

  const removeAdded = (botId: string) => run(async () => {
    const updated = await removeWorker(connection, project.id, botId);
    updateProject(updated);
    setReloadReusable(value => value + 1);
  });

  const legacyActions: ReviewerActions = {
    busy: busy || !live || project.archived,
    reusableStatus,
    engine: project.engine,
    permissions: project.engine === "antigravity" && antigravityPermissions ? antigravityPermissions : permissionOptions(project.engine),
    advanced: (name, permission, pick) => { if (!project.archived && live) setAdvanced({ name, permission, pick }); },
    reusable: reusableItems.filter(item => !project.workers?.some(worker => worker.id === item.id)),
    change: (command, done) => { void run(async () => {
      if (project.archived) return;
      const updated = await changeWorker(connection, project.id, command);
      updateProject(updated); done?.(updated);
      setReloadReusable(value => value + 1);
    }); },
  };

  const workerActions: WorkerActions = legacyActions;

  if (!modern) {
    return <div className="prj-settings prj-settings-legacy">
      {reason && <p role="status" className="prj-settings-reason">{reason}</p>}
      {error && <p role="alert">{error}</p>}
      <ProjectBotList project={project} bots={bots} configure={openBotSettings} disabled={disabled}/>
      {!project.archived && <ProjectReviewer project={project} actions={legacyActions} bots={[...bots]}/>}
      {!project.archived && <section className="prj-reviewer prj-bot-add" aria-label={t("添加或复用 Bot")}>
        <h3>{t("添加或复用 Bot")}</h3>
        <WorkerForm actions={workerActions} standalone/>
        <small>{t("审批设置对新派发的任务生效。")}</small>
      </section>}
      {advanced && <NewBot connection={connection} close={() => setAdvanced(undefined)} chat={() => {}}
        proposal={{ name: advanced.name, engine: project.engine, model: "", effort: "" }}
        destination={{ project, permission: advanced.permission, created: updated => {
          const added = updated.workers?.find(worker => !project.workers?.some(previous => previous.id === worker.id));
          updateProject(updated); setReloadReusable(value => value + 1); setAdvanced(undefined);
          if (added) advanced.pick?.(added.id);
        } }}/>}
    </div>;
  }

  const builtIn = new Set<string>([
    project.botId, project.executorId, project.reviewerId, project.approvalBotId,
    ...Object.values(project.roles ?? {}),
    ...Object.values(roleProject?.posts ?? {}).map(post => post.botId),
  ].filter((id): id is string => !!id));
  const added = (project.workers ?? []).filter(worker => !builtIn.has(worker.id));
  const botById = new Map(bots.map(bot => [bot.id, bot]));
  const reusableAvailable = reusableItems.filter(item => !project.workers?.some(worker => worker.id === item.id));
  const posts = PROJECT_POSTS.map(post => ({ post, state: roleProject?.posts[post] }));

  return <div className="prj-settings">
    {reason && <p role="status" className="prj-settings-reason">{reason}</p>}
    {error && <p role="alert" className="prj-settings-error">{error}</p>}
    {busy && <p role="status" className="prj-settings-saving">{t("正在保存…")}</p>}
    {!roleProject ? <section className="prj-settings-section" aria-label={t("岗位")}>
      {roles.failed
        ? <p role="alert">{t("暂时无法读取岗位设置。")} <button type="button" onClick={() => void roles.refresh()}>{t("重试")}</button></p>
        : <p role="status">{t("正在读取岗位设置…")}</p>}
    </section> : <>
      <section className="prj-settings-section" aria-label={t("岗位")}>
        <h3>{t("岗位")}</h3>
        <ul className="prj-settings-list">
          {posts.map(({ post, state }) => {
            if (!state) return null;
            const title = projectRoleTitle(post);
            const editing = editingPost?.post === post;
            return <li key={post} className="prj-settings-row" data-post={post}>
              <div className="prj-settings-head">
                <div className="prj-settings-name"><strong>{title}</strong><small>{projectRoleDescription(post)}</small></div>
                <span className="prj-settings-tag" data-tweaked={state.tweaked}>{state.tweaked ? t("微调") : t("跟随默认")}</span>
              </div>
              {state.waiting && <p role="status" className="prj-settings-waiting">{t("等当前任务结束后生效")}</p>}
              {editing ? <div className="prj-settings-editor">
                <RoleSettingsEditor connection={connection} posts={[post]} value={editingPost.value} onChange={value => setEditingPost({ post, value })} disabled={disabled}/>
                <div className="prj-settings-actions">
                  <button type="button" className="primary" disabled={disabled || !editingPost.value} onClick={() => void savePost(post)}>{t("保存")}</button>
                  <button type="button" disabled={busy} onClick={() => setEditingPost(undefined)}>{t("取消")}</button>
                  {state.tweaked && <button type="button" disabled={disabled} onClick={() => void restorePost(post)}>{t("恢复默认")}</button>}
                </div>
              </div> : <>
                <p className="prj-settings-value">{settingsLabel(state.settings)}</p>
                <div className="prj-settings-actions">
                  <button type="button" disabled={disabled} aria-label={t("修改 {0}", title)} onClick={() => setEditingPost({ post, value: state.settings })}>{t("修改")}</button>
                  {state.tweaked && <button type="button" disabled={disabled} aria-label={t("恢复默认 {0}", title)} onClick={() => void restorePost(post)}>{t("恢复默认")}</button>}
                </div>
              </>}
            </li>;
          })}
        </ul>
      </section>
      <section className="prj-settings-section" aria-label={t("审批")}>
        <h3>{t("审批")}</h3>
        <div className="prj-settings-row prj-settings-approval" data-tweaked={roleProject.approvalTweaked}>
          <div className="prj-settings-head">
            <div className="prj-settings-name"><strong>{approvalModeLabel(roleProject.approval.mode)}</strong>
              {roleProject.approval.policy.trim() && <small className="prj-settings-policy">{roleProject.approval.policy.trim()}</small>}
            </div>
            <span className="prj-settings-tag" data-tweaked={roleProject.approvalTweaked}>{roleProject.approvalTweaked ? t("微调") : t("跟随默认")}</span>
          </div>
          {editingApproval ? <div className="prj-settings-editor">
            <ApprovalEditor value={editingApproval} onChange={setEditingApproval} disabled={disabled}/>
            <div className="prj-settings-actions">
              <button type="button" className="primary" disabled={disabled} onClick={() => void saveApproval()}>{t("保存")}</button>
              <button type="button" disabled={busy} onClick={() => setEditingApproval(undefined)}>{t("取消")}</button>
              {roleProject.approvalTweaked && <button type="button" disabled={disabled} onClick={() => void restoreApproval()}>{t("恢复默认")}</button>}
            </div>
          </div> : <div className="prj-settings-actions">
            <button type="button" disabled={disabled} aria-label={t("修改审批")} onClick={() => setEditingApproval({ ...roleProject.approval })}>{t("修改")}</button>
            {roleProject.approvalTweaked && <button type="button" disabled={disabled} aria-label={t("恢复默认审批")} onClick={() => void restoreApproval()}>{t("恢复默认")}</button>}
          </div>}
        </div>
      </section>
      <section className="prj-settings-section" aria-label={t("加入的 Bot")}>
        <h3>{t("加入的 Bot")}</h3>
        {added.length ? <ul className="prj-settings-bots" role="list">
          {added.map(worker => {
            const bot = botById.get(worker.id);
            const name = projectWorkerLabel(worker);
            return <li key={worker.id} className="prj-settings-bot" role="listitem">
              <div className="prj-settings-bot-text">
                <strong>{name}</strong>
                <small>{botSummary(bot)}</small>
              </div>
              <small className="prj-settings-bot-state" data-online={bot ? (bot.online ? "true" : "false") : "unknown"}>{botState(bot)}</small>
              <div className="prj-settings-actions">
                <button type="button" disabled={disabled || !bot} aria-label={t("设置 {0}", name)} onClick={() => openBotSettings(worker.id)}>{t("设置")}</button>
                <button type="button" disabled={disabled} aria-label={t("移出工程 {0}", name)} onClick={() => void removeAdded(worker.id)}>{t("移出工程")}</button>
              </div>
            </li>;
          })}
        </ul> : <p className="prj-settings-empty">{t("还没有添加 Bot。")}</p>}
        <div className="prj-settings-add" role="group" aria-label={t("添加 Bot")}>
          <h4>{t("添加 Bot")}</h4>
          {reusable?.projectId === project.id && reusable.failed && <p role="alert">{t("暂时无法读取可添加的 Bot。")} <button type="button" onClick={() => setReloadReusable(value => value + 1)}>{t("重试")}</button></p>}
          {reusableStatus === "loading" && <p role="status">{t("正在读取可添加的 Bot…")}</p>}
          {reusableAvailable.length > 0 && <div className="prj-settings-add-reuse">
            <label>{t("选择要添加的 Bot")}
              <select aria-label={t("选择要添加的 Bot")} value={reuseId} disabled={disabled} onChange={event => setReuseId(event.target.value)}>
                <option value="" disabled>{t("选择要添加的 Bot")}</option>
                {[...reusableAvailable].sort((left, right) => Number(!!left.loan) - Number(!!right.loan) || left.name.localeCompare(right.name)).map(item =>
                  <option key={item.id} value={item.id}>{projectWorkerLabel(item)}</option>)}
              </select>
            </label>
            <button type="button" disabled={disabled || !reuseId} onClick={() => void addExisting()}>{t("添加")}</button>
          </div>}
          <button type="button" disabled={disabled} onClick={createBot}>{t("新建")}</button>
        </div>
      </section>
    </>}
    <section className="prj-settings-section" aria-label={t("工程")}>
      <h3>{t("工程")}</h3>
      <dl className="prj-settings-project">
        <dt>{t("文件夹")}</dt>
        <dd><ul>{project.folders.map(folder => <li key={folder}>{folder}</li>)}</ul></dd>
        <dt>{t("记忆文件夹")}</dt>
        <dd>{project.memory}</dd>
      </dl>
    </section>
    <button type="button" className="prj-settings-link" onClick={() => { close(); openBots(); }}>{t("修改所有工程的默认设置")}</button>
  </div>;
}
