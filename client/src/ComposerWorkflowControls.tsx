import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LoaderCircle, Pause, Play, Workflow, X } from "lucide-react";
import { projectFlowSchema, projectFlowsSchema, type ProjectFlow, type ProjectFlowCommand } from "../../src/client-protocol/projects.js";
import { DesktopMenu, DesktopMenuPortalContext } from "./DesktopMenu.js";
import type { useProjects } from "./ProjectCenter.js";
import { t, useLocale } from "./i18n.js";
import "./composer-workflow-controls.css";

type Center = ReturnType<typeof useProjects>;
type Action = Extract<ProjectFlowCommand, { action: "pause" | "resume" }>["action"];

function currentRuns(items: ProjectFlow[]) {
  return items.filter(flow => !flow.supersededBy && (flow.state === "ready" || flow.state === "queued" || flow.state === "paused"));
}

function actionFor(flow: ProjectFlow): Action | undefined {
  if (flow.progress?.some(node => node.state === "approval" || node.state === "failed" || node.issue)) return;
  if (flow.state === "ready" || flow.state === "queued") return flow.issue ? undefined : "pause";
  if (flow.state === "paused" && flow.issue === "manual_pause" && !flow.changedNodes?.length) return "resume";
}

function status(flow: ProjectFlow) {
  if (flow.issue === "pausing") return t("正在暂停");
  if (flow.issue === "stopping") return t("正在停止");
  if (flow.issue === "approval_required" || flow.progress?.some(node => node.state === "approval")) return t("等待审批");
  return t("待处理");
}

type Props = { phone: boolean; replaceSend: boolean; children: ReactNode };

export function ComposerWorkflowControls({ center, ...props }: Props & { center?: Center }) {
  const project = center?.current;
  if (!center || !project || project.archived || !center.enabled || !center.loaded || center.failed || !center.ready) return props.children;
  return <RunControl key={`${center.connection.identity.hubPublicKey}:${project.id}`} center={center} projectId={project.id} {...props}/>;
}

function RunControl({ center, projectId, phone, replaceSend, children }: Props & { center: Center; projectId: string }) {
  const { connection, refreshFlows } = center;
  const locale = useLocale();
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const menuId = useId();
  const [menu, setMenu] = useState<ProjectFlow[]>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(false);
  const runs = useMemo(() => currentRuns(center.flows), [center.flows]);
  const single = !menu && runs.length === 1 ? runs[0] : undefined;
  const pending = submitting || center.refreshingFlows;
  const actionable = runs.some(actionFor);
  const disabled = pending || center.flowError || !actionable;
  const visible = (!phone || replaceSend) && (actionable || runs.some(flow => flow.issue === "pausing" || flow.issue === "stopping"));
  const open = !!menu && visible && !disabled;
  const byId = useMemo(() => new Map(runs.map(flow => [flow.id, flow])), [runs]);
  useLayoutEffect(() => () => request.current?.abort(), [connection]);
  useLayoutEffect(() => { if (!open) setMenu(undefined); }, [open]);

  const run = async (flow: ProjectFlow) => {
    const action = actionFor(flow);
    if (!action || disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setSubmitting(true);
    setError(false);
    const url = `/api/projects/${projectId}/workflows`;
    try {
      const latest = projectFlowsSchema.parse(await connection.http(url, { signal: controller.signal }));
      const candidates = currentRuns(latest.items);
      const target = candidates.find(item => item.id === flow.id);
      if (controller.signal.aborted || connection.isReadOnly || connection.state.status !== "online") return;
      if (!target || actionFor(target) !== action || (single && candidates.length !== 1)) return;
      if (action === "resume" && target.revision !== flow.revision) return;
      const command: ProjectFlowCommand = action === "resume" ? { action, runId: target.id, revision: target.revision } : { action, runId: target.id };
      const response = projectFlowSchema.parse(await connection.http(url, { method: "POST", body: JSON.stringify(command) }));
      if (!controller.signal.aborted && response.id !== target.id) setError(true);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        refreshFlows();
        setSubmitting(false);
      }
    }
  };

  const action = single && actionFor(single);
  const pauseLabel = locale === "zh" ? t("暂停") + t("工作流") : `${t("工作流")} · ${t("暂停")}`;
  const label = center.flowError ? t("暂时无法读取工作流。") : pending ? t("处理中…") : !single
    ? `${t("工作流")} · ${runs.length} · ${t("请选择一项")}`
    : `${action === "pause" ? pauseLabel : action === "resume" ? t("继续工作流") : status(single)} · ${single.name}`;
  const Icon = pending || (single && !action) ? LoaderCircle : !single ? Workflow : action === "pause" ? Pause : Play;
  return <>
    {error && <div role="alert" className="composer-workflow-error">{t("操作未确认。请检查连接，再重试原操作。")}
      <button type="button" className="icon-button" aria-label={t("关闭")} onClick={() => setError(false)}><X size={16}/></button>
    </div>}
    {visible && <>
      <button type="button" key={single?.id ?? "picker"} ref={trigger} className={`icon-button composer-workflow-control${replaceSend ? " is-primary" : ""}`}
        title={label} aria-label={label} aria-busy={pending || undefined} disabled={disabled}
        aria-expanded={single ? undefined : open} aria-controls={open ? menuId : undefined}
        onMouseDown={event => { if (single) event.preventDefault(); }}
        onClick={event => { if (!single) setMenu(open ? undefined : runs); else if (event.detail < 2) void run(single); }}>
        <Icon aria-hidden="true" className={Icon === LoaderCircle ? "spin" : undefined} size={18}/>
        {!single && <span aria-hidden="true">{runs.length}</span>}
      </button>
      <span className="screen-reader-only" role="status">{label}</span>
      <DesktopMenuPortalContext.Provider value={true}>
        <DesktopMenu id={menuId} label={t("工作流")} trigger={trigger} open={open} placement="up-end" close={() => setMenu(undefined)} className="composer-workflow-menu">
          {open && menu.map(flow => {
            const latest = byId.get(flow.id);
            const option = actionFor(flow);
            const stale = !latest || actionFor(latest) !== option || (option === "resume" && latest.revision !== flow.revision);
            const suffix = flow.id.slice(-8);
            const reference = menu.some(item => item.id !== flow.id && item.id.endsWith(suffix)) ? flow.id : suffix;
            const ItemIcon = option === "pause" ? Pause : option === "resume" ? Play : Workflow;
            return <button type="button" key={flow.id} title={flow.id} disabled={!option || stale} onClick={() => void run(flow)}>
              <ItemIcon size={16} aria-hidden="true"/>
              <span><strong>{stale ? t("状态未知") : option === "pause" ? t("暂停") : option === "resume" ? t("继续") : status(flow)} · {flow.name}</strong>
                <small>{new Date(flow.createdAt).toLocaleString()} · {flow.step}/{flow.total} · {reference}</small></span>
            </button>;
          })}
        </DesktopMenu>
      </DesktopMenuPortalContext.Provider>
    </>}
    {(!visible || !replaceSend) && children}
  </>;
}
