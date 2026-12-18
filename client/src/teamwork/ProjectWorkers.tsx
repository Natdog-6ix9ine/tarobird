import { useRef, useState } from "react";
import type { PermissionChoice, PermissionOption } from "../../../src/state/permission-options.js";
import { PermissionSelect } from "../PermissionSelect.js";
import { PROJECT_REVIEW_LIMIT, projectSchema, projectTemplateSchema, projectWorkerLabel, type Project, type ProjectBotCommand, type ProjectGraph, type ProjectWorker } from "../../../src/client-protocol/projects.js";
import type { HubConnection } from "../connection.js";
import { t } from "../i18n.js";

export type WorkerActions = {
  busy: boolean;
  model: (id?: string) => string;
  engine: Project["engine"];
  permissions: PermissionOption[];
  advanced: (name: string, approval: boolean, permission: PermissionChoice, pick?: (id: string) => void) => void;
  reusable: Pick<ProjectWorker, "id" | "name" | "loan">[];
  change: (command: ProjectBotCommand, done?: (project: Project) => void) => void;
};

export async function changeWorker(connection: HubConnection, id: string, command: ProjectBotCommand) {
  return projectSchema.parse(await connection.http(`/api/projects/${id}/bots`, { method: "POST", body: JSON.stringify(command) }));
}

function displayWorker(worker: ProjectWorker) {
  return worker.loan ? { ...worker, name: projectWorkerLabel(worker) } : worker;
}

export function workerFor(project: Project, id?: string) {
  const worker = project.workers?.find(bot => bot.id === (id ?? project.executorId));
  return worker && displayWorker(worker);
}

export function availableWorkers(project: Project) {
  const workers = (project.workers ?? []).filter(worker => worker.id !== project.approvalBotId);
  if (project.executorId && project.executorId !== project.approvalBotId && !workers.some(worker => worker.id === project.executorId)) {
    workers.unshift({ id: project.executorId, name: `${project.name} · Bot`, approval: false });
  }
  return workers.map(displayWorker);
}

function LoanToggle({ worker, actions }: { worker: ProjectWorker; actions: WorkerActions }) {
  if (worker.shared || worker.loan) return null;
  return <label className="prj-check" title="仅限自己的其他工程。关闭后不再派发新任务，已派发的任务继续运行。">
    <input type="checkbox" aria-label={`${worker.name} · 可借用`} checked={!!worker.borrowable} disabled={actions.busy}
      onChange={event => actions.change({ action: "share", botId: worker.id, borrowable: event.target.checked })}/>
    可借用
  </label>;
}

export function WorkerPicker({ workers, actions, current, pick, adding }: {
  workers: ReturnType<typeof availableWorkers>; actions: WorkerActions; current?: string; pick: (id: string) => void; adding?: boolean;
}) {
  const groups = [
    { label: t("工程 Bot"), bots: workers.filter(worker => !worker.shared) },
    { label: "借用的 Bot", bots: workers.filter(worker => worker.loan) },
    { label: t("通用 Bot"), bots: workers.filter(worker => worker.shared && !worker.loan) },
  ].filter(group => group.bots.length);
  const selected = workers.find(worker => worker.id === current);
  return <div className="pw-picker">
    {!workers.length ? <p>{t("还没有执行 Bot，请先创建或复用一个 Bot。")}</p> : adding ? groups.map(group => <div key={group.label} className="pw-bot-list">
      <strong>{group.label}</strong>
      {group.bots.map(worker => <div className="prj-row" key={worker.id}>
        <button type="button" disabled={actions.busy} onClick={() => pick(worker.id)}>
          <span>{worker.name}</span><small aria-hidden="true">{actions.model(worker.id)}</small>{worker.approval && <small>{t("需审批")}</small>}
        </button>
        <LoanToggle worker={worker} actions={actions}/>
      </div>)}
    </div>) : <label>{t("执行 Bot")}
      <select aria-label={t("选择执行 Bot")} disabled={actions.busy} value={selected?.id ?? ""} onChange={event => pick(event.target.value)}>
        {!selected && <option value="" disabled>{current ? t("Bot 不可用") : t("选择执行 Bot")}</option>}
        {groups.map(group => <optgroup key={group.label} label={group.label}>{group.bots.map(worker =>
          <option key={worker.id} value={worker.id}>{worker.name}{worker.approval ? ` · ${t("需审批")}` : ""}</option>)}</optgroup>)}
      </select>
    </label>}
    {!adding && selected && <LoanToggle worker={selected} actions={actions}/>}
    <WorkerForm actions={actions} pick={pick} expanded={!workers.length || !!adding && !!actions.reusable.length}/>
  </div>;
}

export function WorkerForm({ actions, pick, expanded, standalone }: { actions: WorkerActions; pick?: (id: string) => void; expanded?: boolean; standalone?: boolean }) {
  const [reuse, setReuse] = useState("");
  const [name, setName] = useState("");
  const [approval, setApproval] = useState(false);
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
    {reuse ? <p>{loan ? `借自「${loan.projectName}」工程。保留原工作目录和权限，工作流结果保存在本工程。` : t("通用 Bot 保留原工作目录。审批设置只对本工程生效。")}</p> :
      <label>{standalone && t("Bot 名称")}<input aria-label={t("Bot 名称")} maxLength={100} value={name} placeholder={t("例如：交付评审")} disabled={actions.busy} onChange={event => setName(event.target.value)}/></label>}
    {!reuse && <PermissionSelect value={permission} choices={actions.permissions} defaultChoice="normal" disabled={actions.busy} change={setPermission} project/>}
    <label className="prj-check"><input type="checkbox" checked={approval} disabled={actions.busy} onChange={event => setApproval(event.target.checked)}/>启用派发前审批门禁</label>
    {approval && <small>按工程门禁策略执行：自动模式下由审批 Bot 先审并可直接放行或拒绝，高风险项转你确认；需每次本人确认请在节点勾选“此步仅限本人确认”或将门禁设为人工模式。</small>}
    {!reuse && <button className="prj-advanced" type="button" aria-label={t("高级配置")} disabled={actions.busy} onClick={() => actions.advanced(name.trim(), approval, permission, pick)}>{t("模型、人设与 Skills")}</button>}
    <button type="button" className={standalone ? "primary" : undefined} disabled={(!name.trim() && !reuse) || actions.busy} onClick={() => {
      if (reuse) {
        actions.change({ action: "reuse", botId: reuse, approval }, () => {
          pick?.(reuse); setReuse(""); setApproval(false); setPermission("normal"); if (details.current) details.current.open = false;
        });
        return;
      }
      const key = JSON.stringify([name.trim(), approval, actions.engine, permission]);
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
      actions.change({ action: "create", name: name.trim(), approval, requestId: request.current.id,
        settings: { engine: actions.engine, model: "", effort: "", permission } }, updated => {
        const bot = updated.workers?.find(item => item.name === name.trim());
        if (bot) pick?.(bot.id);
        request.current = undefined; setName(""); setApproval(false); setPermission("normal");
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

export async function deliveryExample(connection: HubConnection, project: Project) {
  const roles = [t("需求分析"), t("测试设计"), t("交付评审")];
  const titles = [t("梳理验收标准"), t("设计测试用例"), t("汇总交付清单")];
  const steps = [t("根据目标列出用户场景和可验证的验收标准。只输出建议，不修改文件。"),
    t("独立设计正常、异常及边界测试，列明预期结果。不要声称已实测。"),
    t("对照两份输入，逐项匹配验收标准与测试用例，列出覆盖缺口和待确认项。只生成清单，不执行发布。")];
  const nodes: ProjectGraph["nodes"] = [];
  let updated = project;
  for (const [index, name] of roles.entries()) {
    const approval = index === 2;
    const existing = availableWorkers(updated).find(item => !item.shared && item.name === name && item.approval === approval);
    const label = existing || !updated.workers?.some(item => item.name === name) ? name : `${name} · ${t("示例")}`;
    if (!existing) updated = await changeWorker(connection, project.id, { action: "create", name: label, approval, requestId: `delivery_v1_${index}_${label === name ? 0 : 1}` });
    const worker = availableWorkers(updated).find(item => item.name === label && item.approval === approval);
    if (!worker) throw new Error("project_example_conflict");
    nodes.push({ id: `delivery_${index}`, title: titles[index]!, botId: worker.id, x: index === 2 ? 440 : 0, y: index === 2 ? 125 : index * 250 });
  }
  const graph: ProjectGraph = { nodes, layoutPreset: "free", edges: nodes.slice(0, 2).map(node => ({ id: `to_${node.id}`, fromNodeId: node.id,
    toNodeId: nodes[2]!.id, fromPort: "right", toPort: "left", curveStyle: "bezier", relation: "merge", maxRounds: PROJECT_REVIEW_LIMIT })) };
  const body = JSON.stringify({ action: "saveDraft", name: t("需求到交付评审"), steps, graph });
  const template = projectTemplateSchema.parse(await connection.http(`/api/projects/${project.id}/workflows`, { method: "POST", body }));
  return { template, updated };
}
