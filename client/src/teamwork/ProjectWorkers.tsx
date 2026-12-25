import { useRef, useState } from "react";
import type { PermissionChoice, PermissionOption } from "../../../src/state/permission-options.js";
import { PermissionSelect } from "../PermissionSelect.js";
import { projectSchema, projectWorkerLabel, type Project, type ProjectBotCommand, type ProjectWorker } from "../../../src/client-protocol/projects.js";
import type { HubConnection } from "../connection.js";
import { t } from "../i18n.js";

export type WorkerActions = {
  busy: boolean;
  engine: Project["engine"];
  permissions: PermissionOption[];
  advanced: (name: string, permission: PermissionChoice, pick?: (id: string) => void) => void;
  reusable: Pick<ProjectWorker, "id" | "name" | "loan">[];
  change: (command: ProjectBotCommand, done?: (project: Project) => void) => void;
};

export async function changeWorker(connection: HubConnection, id: string, command: ProjectBotCommand) {
  return projectSchema.parse(await connection.http(`/api/projects/${id}/bots`, { method: "POST", body: JSON.stringify(command) }));
}

/** Takes a Bot added to the project out of the project; the Bot itself stays. */
export async function removeWorker(connection: HubConnection, projectId: string, botId: string) {
  return projectSchema.parse(await connection.http(`/api/projects/${projectId}/bots`, {
    method: "POST", body: JSON.stringify({ action: "remove", botId }),
  }));
}

export function WorkerForm({ actions, pick, expanded, standalone }: { actions: WorkerActions; pick?: (id: string) => void; expanded?: boolean; standalone?: boolean }) {
  const [reuse, setReuse] = useState("");
  const [name, setName] = useState("");
  const [permission, setPermission] = useState<PermissionChoice>("normal");
  const request = useRef<{ key: string; id: string }>(undefined);
  const details = useRef<HTMLDetailsElement>(null);
  const [disclosed, setDisclosed] = useState(false);
  const loan = actions.reusable.find(item => item.id === reuse)?.loan;
  const general = actions.reusable.filter(item => !item.loan);
  const loans = actions.reusable.filter(item => item.loan);
  const fields = (standalone || expanded || disclosed) && <>
    {actions.reusable.length > 0 && <select aria-label={t("复用通用 Bot")} value={reuse} disabled={actions.busy} onChange={event => setReuse(event.target.value)}>
      <option value="">{t("新建工程 Bot")}</option>
      {!!general.length && <optgroup label={t("复用通用 Bot")}>{general.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</optgroup>}
      {!!loans.length && <optgroup label="可借用">{loans.map(item => <option key={item.id} value={item.id}>{projectWorkerLabel(item)}</option>)}</optgroup>}
    </select>}
    {reuse ? <p>{loan ? t("借自「{0}」工程。保留原工作目录和权限，结果保存在本工程。", loan.projectName) : t("通用 Bot 保留原工作目录，复用后成为本工程的工程 Bot。")}</p> :
      <label>{standalone && t("Bot 名称")}<input aria-label={t("Bot 名称")} maxLength={100} value={name} placeholder={t("例如：交付评审")} disabled={actions.busy} onChange={event => setName(event.target.value)}/></label>}
    {!reuse && <PermissionSelect value={permission} choices={actions.permissions} defaultChoice="normal" disabled={actions.busy} change={setPermission} project/>}
    {!reuse && <button className="prj-advanced" type="button" aria-label={t("高级配置")} disabled={actions.busy} onClick={() => actions.advanced(name.trim(), permission, pick)}>{t("模型、人设与 Skills")}</button>}
    <button type="button" className={standalone ? "primary" : undefined} disabled={(!name.trim() && !reuse) || actions.busy} onClick={() => {
      if (reuse) {
        actions.change({ action: "reuse", botId: reuse, approval: false }, () => {
          pick?.(reuse); setReuse(""); setPermission("normal"); if (details.current) details.current.open = false;
        });
        return;
      }
      const key = JSON.stringify([name.trim(), actions.engine, permission]);
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
      actions.change({ action: "create", name: name.trim(), approval: false, requestId: request.current.id,
        settings: { engine: actions.engine, model: "", effort: "", permission } }, updated => {
        const bot = updated.workers?.find(item => item.name === name.trim());
        if (bot) pick?.(bot.id);
        request.current = undefined; setName(""); setPermission("normal");
        if (details.current) details.current.open = false;
      });
    }}>{loan ? "借用 Bot" : reuse ? t("复用通用 Bot") : pick ? t("创建并选用") : t("创建")}</button>
  </>;
  if (standalone) return <div className="prj-worker-form">{fields}</div>;
  return <details ref={details} className="prj-worker-form" open={expanded} onToggle={event => setDisclosed(event.currentTarget.open)}>
    <summary>{actions.reusable.length ? t("新建或复用 Bot") : t("新建工程 Bot")}</summary>
    {fields}
  </details>;
}
