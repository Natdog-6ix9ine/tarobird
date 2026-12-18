import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronRight, Copy, Download, ExternalLink, FolderOpen, LoaderCircle, LockKeyhole } from "lucide-react";
import type { ProjectFlow } from "../../../src/client-protocol/projects.js";
import { safeGeneratedFile } from "../../../src/runtime/generated-file-policy.js";
import { ArtifactCard, artifactName } from "../ArtifactCard.js";
import { writeClipboardText } from "../clipboard-write.js";
import type { HubConnection } from "../connection.js";
import { downloadGeneratedFile, openGeneratedFile, useGeneratedFileMode } from "../generated-files.js";
import { t, useLocale } from "../i18n.js";
import { RuntimeHostActiveContext } from "../RuntimeHost.js";

type Props = { connection?: HubConnection; projectId: string; flow: Pick<ProjectFlow, "id" | "revision" | "artifacts">; children?: ReactNode };
type Target = "result" | "record" | "directory" | number;

function ChangedFiles({ artifacts, action }: {
  artifacts: NonNullable<ProjectFlow["artifacts"]>; action: (index: number, file: string) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const { files, totalFiles, fileStatuses, fileCounts, scanIncomplete } = artifacts;
  const partial = scanIncomplete && <small>{t("仅列出部分扫描结果。")}</small>;
  if (!files.length) return <div className="pw-changes-empty">{partial || <small>{t("未检测到文件变更")}</small>}</div>;
  const labels = { added: t("新增"), deleted: t("已删除"), modified: t("已修改") };
  const symbols = { added: "+", deleted: "−", modified: "M" };
  return <div className="pw-changes">
    <button className="pw-changes-toggle" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <span>{t("已修改 {0} 个文件", totalFiles ?? files.length)}</span>
      {fileCounts && <span className="pw-changes-counts">
        {(["added", "deleted", "modified"] as const).map(status => <span key={status} data-status={status}
          title={labels[status]} aria-label={`${labels[status]} ${fileCounts[status]}`}>{symbols[status]}{fileCounts[status]}</span>)}
      </span>}
      <ChevronRight size={16} aria-hidden="true"/>
    </button>
    {expanded && <>
      <ul tabIndex={0} aria-label={t("运行期间变更的文件")}>
        {files.map((file, index) => {
          const status = fileStatuses?.[index];
          return <li key={file} data-status={status}>
            {status && <span className="pw-change-badge" title={labels[status]} aria-label={labels[status]}>{symbols[status]}</span>}
            <bdi dir="ltr">{file}</bdi>
            {status !== "deleted" && action(index, file)}
          </li>;
        })}
      </ul>
      {partial}
    </>}
  </div>;
}

export function WorkflowArtifactActions({ connection, projectId, flow, children }: Props) {
  useLocale();
  const active = useContext(RuntimeHostActiveContext);
  const { artifacts } = flow;
  const mode = useGeneratedFileMode(artifacts ? connection : undefined);
  const [copy, setCopy] = useState<"copied" | "failed">();
  const [busy, setBusy] = useState<Target>();
  const [error, setError] = useState<string>();
  const pending = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    setBusy(undefined); setError(undefined); setCopy(undefined);
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, [active, connection, projectId, flow.id, flow.revision]);

  const copyPath = async () => {
    if (!artifacts?.dir) return;
    try { await writeClipboardText(artifacts.dir); setCopy("copied"); }
    catch { setCopy("failed"); }
  };
  const run = async (target: Target, name: string) => {
    if (pending.current || !active || !mode || !connection) return;
    const controller = new AbortController();
    pending.current = controller; setBusy(target); setError(undefined);
    const request = { projectId, runId: flow.id, revision: flow.revision, target };
    try {
      if (mode === "open") await openGeneratedFile(connection, request, controller.signal);
      else await downloadGeneratedFile(connection, request, name, controller.signal);
    } catch {
      if (!controller.signal.aborted) setError(mode === "open" ? t("操作失败") : t("附件下载失败"));
    } finally {
      if (pending.current === controller) { pending.current = undefined; setBusy(undefined); }
    }
  };
  const action = (target: Target, name: string) => {
    if (!connection || !safeGeneratedFile(name)) return <LockKeyhole size={15} aria-label={t("附件不可用")}/>;
    const directory = target === "directory", pendingAction = busy === target || !mode;
    const label = mode === "open" ? t("打开 {0}", directory ? t("产物目录") : name) : t("另存为 {0}", name);
    const Icon = pendingAction ? LoaderCircle : mode === "open" ? ExternalLink : Download;
    return <button type="button" data-primary={!directory || undefined} disabled={!active || !mode || busy !== undefined} onClick={() => void run(target, name)}
      aria-label={pendingAction ? t("正在处理…") : label} aria-busy={pendingAction}
      title={directory ? label : mode === "open" ? t("打开 {0}", artifactName(name)) : t("另存为 {0}", artifactName(name))}>
      {directory && <><FolderOpen size={16} aria-hidden="true"/>{t("产物目录")}</>}
      <Icon className={pendingAction ? "spin" : undefined} size={directory ? 14 : 17} aria-hidden="true"/>
    </button>;
  };
  const copyLabel = copy === "copied" ? t("已复制位置") : t("复制位置");
  return <>
    {artifacts && (artifacts.dir ? <div className="artifact-grid">
      <ArtifactCard name="最终结果.md">{action("result", "最终结果.md")}</ArtifactCard>
      <ArtifactCard name="运行记录.json">{action("record", "运行记录.json")}</ArtifactCard>
    </div> : <p role="alert">{t("未能保存产物。")}</p>)}
    {children}
    {artifacts && <ChangedFiles key={`${flow.id}:${flow.revision}`} artifacts={artifacts} action={action}/>}
    {artifacts?.dir && <div className="pw-artifact-folder">
      {action("directory", "workflow-outputs.zip")}
      <button type="button" onClick={copyPath} aria-label={copyLabel} title={copyLabel}>
        {copy === "copied" ? <Check size={15} aria-hidden="true"/> : <Copy size={15} aria-hidden="true"/>}
      </button>
      {copy === "failed" && <span role="alert">{t("复制失败，请选择地址手动复制。")} <code>{artifacts.dir}</code></span>}
    </div>}
    {error && <p role="alert" className="error-text">{error}</p>}
  </>;
}
