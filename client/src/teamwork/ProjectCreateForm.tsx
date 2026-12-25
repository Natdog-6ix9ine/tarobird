import { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  PROJECT_POSTS, type ProjectApproval, type ProjectPost, type ProjectTweaks,
} from "../../../src/client-protocol/project-roles.js";
import type { ProjectRoleSettings } from "../../../src/client-protocol/project-role-settings.js";
import { PROJECT_APPROVAL_POLICY_MAX_CHARS, projectSchema, type Project } from "../../../src/client-protocol/projects.js";
import { WorkspaceAddForm, useSavedWorkspaces } from "../WorkspacePicker.js";
import type { HubConnection } from "../connection.js";
import { t, useLocale } from "../i18n.js";
import { HubHttpError } from "../http-error.js";
import { ApprovalEditor } from "./ApprovalEditor.js";
import { projectRoleDescription, projectRoleTitle } from "./ProjectBots.js";
import { useProjectRoles } from "./project-roles.js";
import { ProjectRolesSetup } from "./ProjectRolesSetup.js";
import { RoleSettingsEditor } from "./RoleSettingsEditor.js";
import "./project-settings.css";

export type ProjectCreateCenter = {
  connection: HubConnection;
  live: boolean;
  updateProject: (project: Project) => void;
  refresh: () => void;
};

function settingsLabel(settings: ProjectRoleSettings): string {
  return [settings.engine, settings.model || t("引擎默认"), settings.effort || t("引擎默认")].join(" · ");
}

/** Only values that differ from the Host defaults are stored as tweaks. */
export function buildProjectTweaks(
  defaults: { posts: Record<ProjectPost, ProjectRoleSettings>; approval: ProjectApproval },
  posts: Partial<Record<ProjectPost, ProjectRoleSettings | undefined>>,
  approval: ProjectApproval | undefined,
): ProjectTweaks | undefined {
  const tweaks: ProjectTweaks = {};
  for (const post of PROJECT_POSTS) {
    if (!Object.prototype.hasOwnProperty.call(posts, post)) continue;
    const value = posts[post];
    if (!value) continue;
    const base = defaults.posts[post];
    if (value.engine !== base.engine || value.model !== base.model || value.effort !== base.effort) tweaks[post] = value;
  }
  if (approval) {
    const policy = approval.policy.trim();
    const base = defaults.approval;
    if (approval.mode !== base.mode || policy !== base.policy.trim()) tweaks.approval = { mode: approval.mode, policy };
  }
  return Object.keys(tweaks).length ? tweaks : undefined;
}

export function CreateProjectForm({ center, open, busy, perform }: {
  center: ProjectCreateCenter;
  open: (id: string) => void;
  busy: boolean;
  perform: (operation: () => Promise<void>) => void | Promise<void>;
}) {
  useLocale();
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [tweaks, setTweaks] = useState<Partial<Record<ProjectPost, ProjectRoleSettings | undefined>>>({});
  const [approvalTweak, setApprovalTweak] = useState<ProjectApproval>();
  const [elapsed, setElapsed] = useState(0);
  const startedAt = useRef<number | undefined>(undefined);
  const request = useRef<{ key: string; requestId: string } | undefined>(undefined);
  const saved = useSavedWorkspaces(center.connection, true);
  const roles = useProjectRoles(center.connection);
  const defaults = roles.state?.defaults ?? undefined;

  useEffect(() => {
    if (!busy) { setElapsed(0); startedAt.current = undefined; return; }
    startedAt.current = Date.now();
    setElapsed(0);
    const timer = setInterval(() => {
      if (startedAt.current !== undefined) setElapsed(Math.max(0, Math.floor((Date.now() - startedAt.current) / 1000)));
    }, 250);
    return () => clearInterval(timer);
  }, [busy]);

  const append = (path: string) => setFolders(current => [...new Set([...current, path])]);
  const tweaksValid = Object.values(tweaks).every(value => value !== undefined);
  const approvalValid = !approvalTweak || approvalTweak.policy.trim().length <= PROJECT_APPROVAL_POLICY_MAX_CHARS;
  const createDisabled = busy || !center.live || !defaults || !name.trim() || !folders.length || adding || !tweaksValid || !approvalValid;

  const submit = () => perform(async () => {
    if (!defaults) return;
    const payloadTweaks = buildProjectTweaks(defaults, tweaks, approvalTweak);
    const spec = { name: name.trim(), folders, ...(payloadTweaks ? { tweaks: payloadTweaks } : {}) };
    const key = JSON.stringify(spec);
    if (request.current?.key !== key) request.current = { key, requestId: crypto.randomUUID() };
    try {
      const created = projectSchema.parse(await center.connection.http("/api/projects", { method: "POST", body: JSON.stringify({ ...spec, requestId: request.current.requestId }) }));
      request.current = undefined;
      center.updateProject(created); center.refresh(); open(created.conversationId);
    } catch (cause) {
      if (cause instanceof HubHttpError && cause.code === "project_roles_conflict") await roles.refresh();
      throw cause;
    }
  });

  return <div className="prj-create-form prj-create-short" aria-busy={busy || undefined}>
    {!roles.state && !roles.failed && <p role="status" className="prj-create-status"><LoaderCircle className="spin" size={14} aria-hidden="true"/>{t("正在读取岗位设置…")}</p>}
    {!roles.state && roles.failed && <p role="alert">{t("暂时无法读取岗位设置。")} <button type="button" onClick={() => void roles.refresh()}>{t("重试")}</button></p>}
    {roles.state && roles.state.defaults === null && <ProjectRolesSetup connection={center.connection} roles={roles}/>}
    <fieldset disabled={busy || !center.live} className="prj-form">
      <label>{t("工程名称")}<input type="text" aria-label={t("工程名称")} maxLength={72} value={name} onChange={event => setName(event.target.value)}/></label>
      <strong>{t("工作空间")}</strong><small>{t("首个文件夹为工作目录，其余路径供参考。工程记忆单独保存。")}</small>
      {folders.map(folder => <div className="prj-row" key={folder}><span>{folder}</span><button type="button" onClick={() => setFolders(current => current.filter(value => value !== folder))}>{t("移除")}</button></div>)}
      {folders.length < 12 && <><select aria-label={t("工作目录")} value="" onChange={event => { if (event.target.value) append(event.target.value); }}>
        <option value="" disabled>{t("工作目录")}</option>{saved.items.filter(item => item.exists && !folders.includes(item.path)).map(item => <option key={item.id} value={item.path}>{item.name} · {item.path}</option>)}
      </select>
      {adding ? <WorkspaceAddForm connection={center.connection} disabled={busy} onAdded={item => { append(item.path); setAdding(false); saved.reload(); }} onCancel={() => setAdding(false)}/> : <button type="button" onClick={() => setAdding(true)}>{t("添加文件夹")}</button>}</>}
    </fieldset>
    {defaults && <>
      <section className="prj-create-defaults" aria-label={t("使用默认的 Bot 设置")}>
        <p><strong>{t("使用默认的 Bot 设置")}</strong></p>
        <ul>{PROJECT_POSTS.map(post => <li key={post} data-post={post}>
          <span>{projectRoleTitle(post)}</span><small>{settingsLabel(defaults.posts[post])}</small>
        </li>)}</ul>
      </section>
      <details className="prj-create-tweaks">
        <summary>{t("为这个工程微调")}</summary>
        <div className="prj-create-tweak-list">
          {PROJECT_POSTS.map(post => {
            const own = Object.prototype.hasOwnProperty.call(tweaks, post);
            const title = projectRoleTitle(post);
            return <div key={post} className="prj-create-tweak-row" data-post={post}>
              <div className="prj-create-tweak-head">
                <div><strong>{title}</strong><small>{projectRoleDescription(post)}</small></div>
                <span className="prj-create-tweak-state">{own ? t("微调") : t("跟随默认")}</span>
              </div>
              {own ? <>
                <RoleSettingsEditor connection={center.connection} posts={[post]} value={tweaks[post]}
                  onChange={value => setTweaks(current => ({ ...current, [post]: value }))} disabled={busy || !center.live}/>
                <button type="button" disabled={busy} onClick={() => setTweaks(current => {
                  const next = { ...current }; delete next[post]; return next;
                })}>{t("跟随默认")}</button>
              </> : <button type="button" disabled={busy || !center.live} aria-label={t("微调 {0}", title)}
                onClick={() => setTweaks(current => ({ ...current, [post]: { ...defaults.posts[post] } }))}>{t("微调")}</button>}
            </div>;
          })}
          <div className="prj-create-tweak-row" data-target="approval">
            <div className="prj-create-tweak-head">
              <div><strong>{t("审批")}</strong></div>
              <span className="prj-create-tweak-state">{approvalTweak ? t("微调") : t("跟随默认")}</span>
            </div>
            {approvalTweak ? <>
              <ApprovalEditor value={approvalTweak} onChange={setApprovalTweak} disabled={busy || !center.live}/>
              <button type="button" disabled={busy} onClick={() => setApprovalTweak(undefined)}>{t("跟随默认")}</button>
            </> : <button type="button" disabled={busy || !center.live} aria-label={t("微调审批")}
              onClick={() => setApprovalTweak({ ...defaults.approval })}>{t("微调")}</button>}
          </div>
        </div>
      </details>
    </>}
    {busy && <p role="status" className="prj-create-status prj-create-progress"><LoaderCircle className="spin" size={14} aria-hidden="true"/>{t("正在创建… 已用 {0} 秒", elapsed)}</p>}
    <button className="primary" type="button" disabled={createDisabled} onClick={() => void submit()}>{busy ? t("正在创建…") : t("创建工程并打开对话")}</button>
  </div>;
}
