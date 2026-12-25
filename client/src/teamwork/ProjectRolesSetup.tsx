import { useId, useMemo, useState } from "react";
import { PROJECT_LOCKED_ENGINES } from "../../../src/client-protocol/projects.js";
import { PROJECT_POSTS } from "../../../src/client-protocol/project-roles.js";
import type { ProjectRoleSettings } from "../../../src/client-protocol/project-role-settings.js";
import { engineName } from "../EnginePicker.js";
import { HubHttpError } from "../http-error.js";
import { formatList, t } from "../i18n.js";
import type { HubConnection } from "../connection.js";
import { projectActionError } from "./project-errors.js";
import type { ProjectRolesCenter } from "./project-roles.js";
import { RoleSettingsEditor } from "./RoleSettingsEditor.js";
import { firstUsableRoleEngine, useRoleCatalog } from "./role-settings-catalog.js";

export type ProjectRolesSetupProps = {
  connection: HubConnection;
  roles: ProjectRolesCenter;
  /** Called after the first choice is stored. */
  done?: () => void;
};

/** First choice of engine and model for all five posts; shown while the Host has no defaults. */
export function ProjectRolesSetup({ connection, roles, done }: ProjectRolesSetupProps) {
  const headingId = useId();
  const snapshot = useRoleCatalog(connection);
  const [draft, setDraft] = useState<ProjectRoleSettings | undefined | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const preset = useMemo<ProjectRoleSettings | undefined>(() => {
    if (snapshot.status !== "ready" || !snapshot.catalog) return undefined;
    const engine = firstUsableRoleEngine(snapshot.catalog.engines, PROJECT_POSTS);
    return engine ? { engine: engine.id, model: "", effort: "" } : undefined;
  }, [snapshot.status, snapshot.catalog]);

  const missingNames = useMemo(() => {
    if (snapshot.status !== "ready" || !snapshot.catalog || preset) return [];
    const missing = PROJECT_LOCKED_ENGINES.filter(id => {
      const entry = snapshot.catalog!.engines.find(item => item.id === id);
      return !entry || !entry.available
        || (id === "deepseek" && entry.catalogStatus !== undefined && entry.catalogStatus !== "ready");
    });
    return (missing.length ? missing : PROJECT_LOCKED_ENGINES).map(engineName);
  }, [snapshot.status, snapshot.catalog, preset]);

  const value = draft === null ? preset : draft;

  const save = async () => {
    if (!value || saving) return;
    setSaving(true);
    setError("");
    try {
      await roles.change({ action: "setup", settings: value });
      done?.();
    } catch (reason) {
      setError(projectActionError(reason));
      if (reason instanceof HubHttpError && reason.code === "project_roles_conflict") {
        try { void Promise.resolve(roles.refresh()).catch(() => {}); } catch { /* refresh errors are reported by the hook */ }
      }
    } finally {
      setSaving(false);
    }
  };

  return <section className="role-setup" aria-labelledby={headingId} aria-busy={saving || undefined}>
    <h3 id={headingId}>{t("先选一次引擎和模型")}</h3>
    <p className="role-setup-lead">{t("五个工程岗位都先用这一套，之后可以逐个改。")}</p>
    <RoleSettingsEditor
      connection={connection}
      posts={PROJECT_POSTS}
      value={value}
      onChange={setDraft}
      disabled={saving}
    />
    {missingNames.length > 0 && <p role="status" className="role-setup-missing">
      {t("没有五个岗位都能用的可用引擎。请检查 {0} 的安装和模型配置。", formatList(missingNames))}
    </p>}
    {error && <p role="alert" className="role-setup-error">{error}</p>}
    <div className="role-setup-actions">
      <button type="button" className="primary role-setup-submit" disabled={saving || !value} onClick={() => void save()}>
        {saving ? t("正在保存…") : t("开始使用")}
      </button>
    </div>
  </section>;
}
