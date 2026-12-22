import { useState } from "react";
import { t } from "../i18n.js";
import {
  effectiveProjectGateMode,
  type Project,
  type ProjectCardDecisionRecord,
  type ProjectFlow,
  type ProjectGraph,
  type ProjectNodeProgress,
  type TeamworkEdge,
  type TeamworkNode,
} from "../../../src/client-protocol/projects.js";
import { WorkflowReviewNote } from "./WorkflowAttention.js";
import { approvalText } from "./WorkflowToolRequest.js";

const time = (value?: number) => (value ? new Date(value).toLocaleTimeString() : "—");

export function returnCount(graph: ProjectGraph, flow: ProjectFlow | undefined, link: TeamworkEdge) {
  const progress = flow?.progress?.[graph.nodes.findIndex(item => item.id === link.fromNodeId)];
  return progress?.transfers?.filter(item => item.edgeId === link.id).length ?? 0;
}

export function OutcomeEditor({
  node,
  graph,
  project,
  workerApproval = false,
  update,
}: {
  node: TeamworkNode;
  graph: ProjectGraph;
  project?: Project;
  workerApproval?: boolean;
  update: (next: ProjectGraph) => void;
}) {
  const exits = node.outcomes;
  const links = graph.edges.filter(item => item.fromNodeId === node.id);
  const change = (next: TeamworkNode["outcomes"]) => {
    const edges = graph.edges.map(item => {
      if (item.fromNodeId !== node.id) return item;
      const initial = links.indexOf(item);
      const outcome =
        next?.find(entry => entry.id === item.outcome)?.id
        ?? next?.[item.relation === "review_loop" ? 1 : item.branch === "IF" ? 0 : item.branch === "ELSE" ? 1 : initial]?.id
        ?? next?.[0]?.id;
      return { ...item, branch: undefined, outcome };
    });
    update({ ...graph, edges, nodes: graph.nodes.map(item => (item === node ? { ...node, outcomes: next } : item)) });
  };
  const add = (name: string, when: string) => ({ id: crypto.randomUUID(), name, when });
  const patch = (values: Partial<TeamworkNode>) =>
    update({ ...graph, nodes: graph.nodes.map(item => (item === node ? { ...item, ...values } : item)) });
  const gateMode = project ? effectiveProjectGateMode(project) : "manual";
  const effectiveGate = Boolean(node.gate || node.humanGate || workerApproval);
  const effectiveGateDescription = node.humanGate
    ? t("仅限本人确认（审批 Bot 不会自动放行或拒绝此步）")
    : !effectiveGate
      ? t("无派发门禁（上游就绪后直接派发）")
      : gateMode === "auto"
        ? t("已配置自动审阅：仅 DeepSeek 支持隔离审阅，其他引擎或审阅不可用时转本人确认。")
        : gateMode === "suggest"
          ? t("已配置审阅建议：仅 DeepSeek 支持隔离审阅，仍需本人确认。")
          : t("本人确认后才派发");
  return (
    <section className="pw-extras">
      <label>
        验收要求
        <textarea
          rows={2}
          maxLength={800}
          value={node.acceptance ?? ""}
          placeholder="可选，说明需要交付的成果"
          onChange={event => patch({ acceptance: event.target.value || undefined })}
        />
      </label>
      <label className="pw-inline">
        <input
          type="checkbox"
          checked={Boolean(node.gate || node.humanGate)}
          onChange={event => patch(event.target.checked ? { gate: true } : { gate: undefined, humanGate: undefined })}
        />
        {t("启用此步派发门禁")}
      </label>
      <label className="pw-inline">
        <input
          type="checkbox"
          checked={Boolean(node.humanGate)}
          onChange={event => patch(event.target.checked ? { gate: true, humanGate: true } : { humanGate: undefined })}
        />
        {t("此步仅限本人确认（禁用 AI 自动放行/拒绝）")}
      </label>
      <small>{effectiveGateDescription}</small>
      <strong>结果出口</strong>
      {!exits ? (
        <>
          <small>默认完成后交给全部下游；不同结果可选择不同路线。</small>
          <button type="button" onClick={() => change([add("通过", "符合验收要求"), add("需修改", "未达到验收要求")])}>
            ＋ 设置结果分支
          </button>
        </>
      ) : (
        <>
          {exits.map((entry, index) => (
            <div className="pw-outcome" key={entry.id}>
              <label>
                出口 {index + 1}
                <input
                  maxLength={28}
                  aria-label={`出口 ${index + 1} 名称`}
                  value={entry.name}
                  onChange={event => change(exits.map(item => (item === entry ? { ...item, name: event.target.value } : item)))}
                />
              </label>
              <textarea
                rows={2}
                maxLength={400}
                aria-label={`出口 ${index + 1} 条件`}
                value={entry.when}
                placeholder="满足什么条件时走这里？"
                onChange={event => change(exits.map(item => (item === entry ? { ...item, when: event.target.value } : item)))}
              />
              <small>
                {links
                  .filter(item => item.outcome === entry.id)
                  .map(item => `→ ${graph.nodes.find(target => target.id === item.toNodeId)?.title}`)
                  .join(" / ") || "从右侧圆点拖到目标节点"}
              </small>
              {exits.length > 2 && (
                <button
                  type="button"
                  disabled={links.some(item => item.outcome === entry.id)}
                  onClick={() => change(exits.filter(item => item !== entry))}
                >
                  移除未连接出口
                </button>
              )}
            </div>
          ))}
          {exits.length < 5 && (
            <button type="button" onClick={() => change([...exits, add(`结果 ${exits.length + 1}`, "")])}>
              ＋ 添加出口
            </button>
          )}
          <button
            type="button"
            disabled={links.filter(item => item.relation === "review_loop").length > 1 || new Set(links.map(item => item.toNodeId)).size !== links.length}
            onClick={() => change(undefined)}
          >
            改回普通交接
          </button>
        </>
      )}
    </section>
  );
}

export function LinkDetails({
  link,
  graph,
  flow,
  editable = !flow,
  update,
}: {
  link: TeamworkEdge;
  graph: ProjectGraph;
  flow?: ProjectFlow;
  editable?: boolean;
  update: (next: ProjectGraph) => void;
}) {
  const parent = graph.nodes.find(item => item.id === link.fromNodeId);
  const patch = (values: Partial<TeamworkEdge>) =>
    update({ ...graph, edges: graph.edges.map(item => (item === link ? { ...item, ...values } : item)) });
  const entries = flow?.progress?.flatMap(item => item.transfers?.filter(entry => entry.edgeId === link.id) ?? []) ?? [];
  const condition = parent?.outcomes?.find(item => item.id === link.outcome);
  return (
    <section className="pw-extras">
      {condition && (
        <p>
          {condition.name} · {condition.when}
        </p>
      )}
      {editable && parent?.outcomes && (
        <label>
          来源出口
          <select value={link.outcome} onChange={event => patch({ outcome: event.target.value })}>
            {parent.outcomes.map(item => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        交接内容
        <select disabled={!editable} value={link.payload ?? "full"} onChange={event => patch({ payload: event.target.value as TeamworkEdge["payload"] })}>
          <option value="full">全部文本</option>
          <option value="summary">前 600 字</option>
          <option value="none">仅触发，不传文本</option>
        </select>
      </label>
      {(editable || link.note) && (
        <label>
          交接补充
          <textarea
            rows={3}
            disabled={!editable}
            maxLength={800}
            value={link.note ?? ""}
            onChange={event => patch({ note: event.target.value || undefined })}
            placeholder="可选，仅经过这条线时生效"
          />
        </label>
      )}
      {flow && (
        <>
          <strong>实际交接 · {entries.length} 次</strong>
          {!entries.length && <small>未派发或旧记录没有交接快照</small>}
          {entries.map((entry, index) => (
            <details key={index} open={index === entries.length - 1}>
              <summary>
                第 {entry.round + 1} 轮 · {time(entry.at)}
              </summary>
              <pre>
                {entry.text || "（未传递正文）"}
                {entry.text.length >= 4000 ? "…（快照上限 4000 字）" : ""}
              </pre>
            </details>
          ))}
        </>
      )}
    </section>
  );
}

const receiptOutcomeText: Record<ProjectCardDecisionRecord["receiptOutcome"], string> = {
  confirmed: "已确认送达",
  pending: "投递中",
  failed: "投递失败",
  cancelled: "已撤销",
  reconciling: "回执对账中",
};

export function formatDecisionAudit(decidedBy: ProjectNodeProgress["decidedBy"], approvedBy?: string) {
  if (decidedBy) {
    const action = decidedBy.action === "approve" ? "批准派发" : "拒绝此节点";
    const outcome = decidedBy.receiptOutcome ? ` · ${receiptOutcomeText[decidedBy.receiptOutcome]}` : "";
    const stamp = decidedBy.at ? ` · ${time(decidedBy.at)}` : "";
    if (decidedBy.kind === "human") {
      return `本人设备${decidedBy.deviceId ? ` (${approvalText(decidedBy.deviceId)})` : ""} · ${action}${stamp}${outcome}`;
    }
    const reviewer = approvalText(decidedBy.bot ?? decidedBy.botId ?? "审批员");
    return `自动审批 (reviewer-auto · ${reviewer}) · ${action}${stamp}${outcome}`;
  }
  if (!approvedBy) return undefined;
  return approvedBy === "owner" ? "人工批准" : `${approvalText(approvedBy)} 自动批准`;
}

export function formatCardDecisionAudit(record: ProjectCardDecisionRecord): string {
  const actor =
    record.actor === "human"
      ? `本人设备${record.deviceId ? ` (${approvalText(record.deviceId)})` : ""}`
      : `自动审批 (${approvalText(record.bot ?? record.botId ?? "审批员")})`;
  const action = record.action === "approve" ? "允许本次" : record.action === "reject" ? "拒绝" : "提交回答";
  return `${actor} · ${action} · ${time(record.at)} · ${receiptOutcomeText[record.receiptOutcome]}`;
}

export function ExecutionDetails({ progress, node }: { progress: ProjectNodeProgress; node: TeamworkNode }) {
  const outcome = node.outcomes?.find(item => item.id === progress.selected);
  const gateReview = progress.gateReview && !progress.gateReview.retired ? progress.gateReview : undefined;
  const activeCardReview = progress.attention && progress.review && !progress.review.retired ? progress.review : undefined;
  const resolvedGate =
    gateReview
      ? gateReview.state === "allow" && progress.approved && (progress.decidedBy?.kind === "reviewer-auto" || progress.approvedBy === gateReview.bot)
        ? "approved"
        : gateReview.state === "deny" && progress.issue === "approval_rejected"
          ? "denied"
          : undefined
      : undefined;
  const gateAudit = formatDecisionAudit(progress.decidedBy, progress.approved ? progress.approvedBy : undefined);
  return (
    <section className="pw-extras">
      <strong>运行记录 · 第 {progress.round + 1} 轮</strong>
      {progress.submittedAt && (
        <small>
          派发 {time(progress.submittedAt)}　检测到执行 {time(progress.startedAt)}
          <br />
          结束 {time(progress.finishedAt)}
          {progress.finishedAt ? `　历时 ${Math.max(0, Math.round((progress.finishedAt - progress.submittedAt) / 1000))} 秒` : ""}
        </small>
      )}
      {(gateAudit || gateReview) && (
        <div className="pw-audit-group">
          <strong>派发门禁记录</strong>
          {gateAudit && <p>{gateAudit}{progress.decidedBy?.reason ? `（${approvalText(progress.decidedBy.reason)}）` : ""}</p>}
          {gateReview && <WorkflowReviewNote review={gateReview} gate resolved={resolvedGate} />}
        </div>
      )}
      {(progress.attention || (progress.cardDecisions && progress.cardDecisions.length > 0)) && (
        <div className="pw-audit-group">
          <strong>工具与问题卡片记录</strong>
          {progress.attention && (
            <div className="pw-card-audit-item">
              <small>当前待处理：{approvalText(progress.attention.title ?? progress.attention.messageId)}</small>
              {progress.attention.reconciling && <small role="status">自动单次批准回执对账中，暂缓重复提交。</small>}
              {activeCardReview && <WorkflowReviewNote review={activeCardReview} />}
            </div>
          )}
          {progress.cardDecisions?.map(record => (
            <div className="pw-card-audit-item" key={`${record.requestId}-${record.at}`}>
              <small>
                <strong>{approvalText(record.title ?? record.requestId)}</strong> · {formatCardDecisionAudit(record)}
              </small>
              {record.reason && <small>{approvalText(record.reason)}</small>}
            </div>
          ))}
        </div>
      )}
      {progress.selected && (
        <p>
          命中：{outcome?.name ?? progress.selected}
          {outcome && ` · ${outcome.when}`}
        </p>
      )}
      {node.acceptance && <p>验收要求：{node.acceptance}</p>}
      {progress.history?.map(item => {
        const priorAudit = formatDecisionAudit(item.decidedBy, item.approved ? item.approvedBy : undefined);
        return (
          <details key={item.round}>
            <summary>
              第 {item.round + 1} 轮快照 · {time(item.at)}
              {priorAudit ? ` · ${priorAudit}` : ""}
            </summary>
            {item.cardDecisions && item.cardDecisions.length > 0 && (
              <div>
                {item.cardDecisions.map(cardRec => (
                  <small key={`${cardRec.requestId}-${cardRec.at}`}>
                    卡片 {approvalText(cardRec.title ?? cardRec.requestId)}：{formatCardDecisionAudit(cardRec)}
                    <br />
                  </small>
                ))}
              </div>
            )}
            <pre>{item.text}</pre>
          </details>
        );
      })}
    </section>
  );
}

export function GroupEditor({
  graph,
  update,
  save,
}: {
  graph: ProjectGraph;
  update: (value: ProjectGraph) => void;
  save: (group: string) => void;
}) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [name, setName] = useState("");
  const groups = [...new Set(graph.nodes.map(node => node.group).filter((item): item is string => !!item))];
  return (
    <details className="pw-groups">
      <summary>组合节点</summary>
      <div>
        {groups.map(group => (
          <div className="prj-row" key={group}>
            <strong>{group}</strong>
            <button type="button" onClick={() => save(group)}>
              存为模板
            </button>
            <button
              type="button"
              onClick={() => update({ ...graph, nodes: graph.nodes.map(item => (item.group === group ? { ...item, group: undefined } : item)) })}
            >
              解组
            </button>
          </div>
        ))}
        <input aria-label="组合名称" placeholder="组合名称" maxLength={40} value={name} onChange={event => setName(event.target.value)} />
        {graph.nodes.map(item => (
          <label key={item.id} className="pw-inline">
            <input
              type="checkbox"
              disabled={!!item.group}
              checked={chosen.includes(item.id)}
              onChange={event => setChosen(event.target.checked ? [...chosen, item.id] : chosen.filter(id => id !== item.id))}
            />
            {item.title}
          </label>
        ))}
        <button
          type="button"
          disabled={!name.trim() || groups.includes(name.trim()) || graph.nodes.filter(item => !item.group && chosen.includes(item.id)).length < 2}
          onClick={() => {
            update({ ...graph, nodes: graph.nodes.map(item => (chosen.includes(item.id) && !item.group ? { ...item, group: name.trim() } : item)) });
            setChosen([]);
            setName("");
          }}
        >
          组合选中节点
        </button>
      </div>
    </details>
  );
}
