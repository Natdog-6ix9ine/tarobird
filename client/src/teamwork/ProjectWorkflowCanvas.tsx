import { repairGraphLayout } from "../../../src/client-protocol/project-layout.js";
import { useContext, useRef, useState } from "react";
import { revisionPlan, type RevisionSource } from "../../../src/client-protocol/project-revision.js";
import { CreationDialog } from "../CreationDialog.js";
import { ArrowRight, ArrowDown, Circle, Grid2X2, Play, Plus, Redo2, Save, Undo2, X } from "lucide-react";
import { Profiles } from "../Avatar.js";
import { WorkflowArtifactActions } from "./WorkflowArtifactActions.js";
import {
  groupWorkflowFamilies, PROJECT_DUPLICATE_ERROR, PROJECT_DUPLICATE_MESSAGE, PROJECT_NODE_LIMIT, PROJECT_REVIEW_LIMIT, projectGraphSchema, projectNodeRunning, returnSegment, type Project, type ProjectFlow, type ProjectFlowCommand,
  type ProjectGraph, type TeamworkEdge, type TeamworkLayoutPreset, type TeamworkNode, type projectTemplateSchema,
} from "../../../src/client-protocol/projects.js";
import { connectionOutcome, topologyRelation } from "../../../src/client-protocol/teamwork-relations.js";
import { graphNotice } from "./workflow-link-notices.js";
import { WorkflowReviewNote } from "./WorkflowAttention.js";
import { OutcomeEditor, ExecutionDetails, LinkDetails, GroupEditor, formatCardDecisionAudit, formatDecisionAudit, returnCount } from "./WorkflowDetails.js";
import { t } from "../i18n.js";
import { MarkdownText } from "../MarkdownText.js";
import { computeLayoutPreset, findOpenPositionForNewNode, resolveSoftOverlap } from "./layout.js";
import { ProjectGraphSurface } from "./ProjectGraphSurface.js";
import { availableWorkers, workerFor, WorkerPicker, type WorkerActions } from "./ProjectWorkers.js";
import type { WorkflowDraft } from "../../../src/client-protocol/workflow-draft.js";
import "./project-canvas.css";

type Draft = { name: string; steps: string[]; graph: ProjectGraph };
type Template = ReturnType<typeof projectTemplateSchema.parse>;
type Proposal = Extract<WorkflowDraft, { scope: string }>;
export type CanvasTarget = { flow: ProjectFlow } | { template: Template } | { proposal: Proposal } | { example: "brief" | "parallel" | "empty" | "discussion" };
type Props = {
  actions: WorkerActions;
  target: CanvasTarget; back: () => void; openConversation: (id: string) => void;
  project: Project; flows: ProjectFlow[]; templates: Template[]; busy: boolean; quote: (flow: ProjectFlow) => void;
  run: (command: ProjectFlowCommand, started?: (flow: ProjectFlow) => void) => void;
};

function edge(fromNodeId: string, toNodeId: string, feedback = false): TeamworkEdge {
  return { id: `${fromNodeId}-${toNodeId}`, fromNodeId, toNodeId, curveStyle: "auto", relation: feedback ? "review_loop" : "handoff", maxRounds: PROJECT_REVIEW_LIMIT };
}

function arrange(graph: ProjectGraph, layoutPreset: TeamworkLayoutPreset) {
  const nodes = computeLayoutPreset(layoutPreset, graph.nodes, graph.edges);
  return { ...graph, nodes, layoutPreset };
}

function sequential(steps: string[]): ProjectGraph {
  const nodes = steps.map((instruction, index) => ({ id: `node_${index}`, title: instruction.trim().slice(0, 36) || t("任务 {0}", index + 1), x: 0, y: 0 }));
  return arrange({ nodes, layoutPreset: "horizontal", edges: nodes.slice(1).map((node, index) => edge(nodes[index]!.id, node.id)) }, "horizontal");
}

function example(kind = "brief"): Draft {
  if (kind === "discussion") {
    const nodes = [t("提出方案"), t("独立质疑"), t("主持汇总")].map((title, index) => ({ id: `speaker_${index}`, title, x: index === 2 ? 430 : 0, y: index === 2 ? 130 : index * 260 }));
    return { name: t("多方讨论"), graph: { nodes, layoutPreset: "free", edges: [edge("speaker_0", "speaker_2"), edge("speaker_1", "speaker_2")] },
      steps: [t("提出一个可行方案，说明依据和代价。只讨论，不执行。"), t("独立指出风险、反例和替代方案。只讨论，不执行。"), t("对照两方观点，归纳共识、分歧、建议和待决定的问题。只讨论，不执行。")] };
  }
  if (kind === "empty") return { name: "", steps: [], graph: { nodes: [], edges: [], layoutPreset: "free" } };
  const parallel = kind === "parallel";
  const titles = parallel ? [t("需求分析"), t("前端开发"), t("后端开发"), t("集成测试")]
    : [t("用户洞察"), t("简报写作"), t("简报审阅"), t("发布清单")];
  const steps = parallel ? [t("明确需求与验收标准。"), t("根据需求实现前端界面。"), t("根据需求实现后端接口。"), t("汇总前后端结果，运行集成测试并报告风险。")]
    : [t("从资料中提炼用户需求和证据。"), t("根据洞察撰写简报和行动建议。"), t("检查简报的证据和结论，给出审阅意见。"), t("将通过审阅的简报整理成清单，不对外发布。")];
  const positions = [[0, 0], [384, 0], [768, 0], [1152, 0]];
  const nodes = titles.map((title, index) => ({ id: `node_${index}`, title, x: positions[index]![0]!, y: positions[index]![1]! }));
  const graph: ProjectGraph = { nodes, layoutPreset: "free", edges: [edge("node_0", "node_1"), edge("node_2", "node_3"),
    ...(parallel ? [edge("node_0", "node_2"), edge("node_1", "node_3")] : [edge("node_1", "node_2"), { ...edge("node_2", "node_1", true), fromPort: "right" as const, toPort: "right" as const }])] };
  return { name: parallel ? t("并行开发与验收") : t("产品简报"), steps, graph: parallel ? arrange(graph, "horizontal") : graph };
}

/** Model output often uses single newlines as line breaks; Markdown would merge them.
 * Turn lone newlines into hard breaks, leaving code fences untouched. */
function keepLineBreaks(text: string) {
  return text.split(/(```[\s\S]*?```)/).map(part => part.startsWith("```") ? part : part.replace(/([^\n])\n(?!\n)/g, "$1  \n")).join("");
}

function issueText(issue: string) {
  const messages: Record<string, string> = {
    [PROJECT_DUPLICATE_ERROR]: PROJECT_DUPLICATE_MESSAGE,
    interrupted: "执行已中断，可从本节点继续。", stop_unconfirmed: "尚未确认节点停止。请检查原对话后重试中断，以免重复执行。",
    review_limit: "已达到回流上限，等待你决定是否继续。", approval_rejected: "此分支已拒绝派发。", upstream_rejected: "上游分支被拒绝，此节点未派发。",
    inactive_review_target: "这次未执行返工目标，请调整分支或重新判断。", connection_or_permission: "连接或权限异常，请检查后继续。",
    step_timeout: "等待节点超时，继续时将核对原请求。", missing_or_failed_reply: "执行失败或未取得完整结果，请检查节点记录。",
    invalid_or_oversize_input: "节点输入无效或过长，请缩短上游交接内容。",
    missing_branch_decision: "未得到有效分支，请重新判断。", missing_review_decision: "未得到有效审阅结论，请重新判断。",
  };
  return messages[issue] ?? issue;
}

export function flowLabel(flow: ProjectFlow) {
  if (flow.issue === "stopping") return "正在停止，等待节点确认";
  if (flow.issue === "manual_pause") return t("已暂停");
  if (flow.pauseMode === "interrupt") return "暂停中，等待中断确认";
  if (flow.progress?.some(item => item.attention)) return flow.issue === "pausing" ? "暂停中，等待你处理当前节点" : "等你处理";
  if (flow.issue === "pausing") return "暂停中，等待当前节点收尾";
  if (flow.issue === "approval_required" || flow.progress?.some(item => item.state === "approval")) return t("等待审批");
  const running = (flow.state === "queued" || flow.state === "ready") && (flow.displayState === "running" || flow.progress?.some(projectNodeRunning));
  if (flow.issue === "approval_rejected") return running ? t("运行中 · 部分分支被拒绝") : t("部分分支被拒绝");
  if (flow.issue === "stopped") return t("已停止");
  if (running) return t("运行中");
  if (flow.state === "draft") return t("草稿");
  if (flow.state === "queued") return "排队中";
  if (flow.state === "ready") return t("待执行");
  if (flow.state === "completed" && flow.outcome === "issues") return t("已完成 · 有问题");
  return flow.state === "completed" ? t("已完成") : flow.state === "paused" ? t("已暂停") : t("失败");
}

export function edgeLabel(item: TeamworkEdge, graph: ProjectGraph) {
  if (item.branch) return item.branch;
  const outcome=graph.nodes.find(node=>node.id===item.fromNodeId)?.outcomes?.find(option=>option.id===item.outcome);
  if (outcome) return (item.relation==="review_loop"?"↩ ":"")+outcome.name;
  const role = topologyRelation(item, graph.edges);
  return role === "review_loop" ? t("返工") : role === "merge" ? t("汇总") : role === "broadcast" ? t("并行") : t("交接");
}

function templateDraft(template: Template): Draft {
  return { name: template.name, steps: template.steps, graph: template.graph ? repairGraphLayout(template.graph) : sequential(template.steps) };
}

function proposalDraft(project: Project, proposal: Proposal): Draft {
  const steps = proposal.steps.map(step => step.instruction);
  const planned = proposal.scope === "project" ? proposal.graph : undefined;
  const graph = planned ? arrange({
    layoutPreset: "horizontal", edges: planned.edges,
    nodes: [...planned.nodes].sort((left, right) => left.step - right.step).map(({ step, ...node }) => ({
      ...node, title: node.title ?? (steps[step].slice(0, 36) || t("任务 {0}", step + 1)), x: 0, y: 0,
    })),
  }, "horizontal") : sequential(steps);
  const allowed = new Set(availableWorkers(project).map(bot => bot.id));
  if (proposal.scope === "project") graph.nodes.forEach((node, index) => {
    const id = proposal.steps[index]?.botId;
    if (id && id !== project.botId && allowed.has(id)) node.botId = id;
  });
  return { name: proposal.name, steps, graph };
}

function WorkflowArtifacts({ projectId, flow }: { projectId: string; flow: ProjectFlow }) {
  const connection = useContext(Profiles)?.connection;
  return <section className="pw-artifacts" aria-label={t("产物")}>
    <h3>{t("产物")}</h3>
    <WorkflowArtifactActions connection={connection} projectId={projectId} flow={flow}>
      {flow.result && <div className="pw-output"><h4>{t("结果")}</h4><MarkdownText text={keepLineBreaks(flow.result)}/></div>}
    </WorkflowArtifactActions>
  </section>;
}

function flowDraft(source: ProjectFlow): Draft {
  const baseSteps = source.steps ?? Array.from({ length: source.total }, () => "");
  return { name: source.name, steps: baseSteps, graph: repairGraphLayout(source.graph ?? sequential(baseSteps), true) };
}

export function ProjectWorkflowCanvas({ project, flows, templates, busy, run, quote, target, back, openConversation, actions }: Props) {
  const [draft, setDraft] = useState(() => "proposal" in target ? proposalDraft(project, target.proposal) : "template" in target ? templateDraft(target.template) : example("example" in target ? target.example : "empty"));
  const [text, setText] = useState("");
  const [active, setActive] = useState<ProjectFlow | undefined>("flow" in target ? target.flow : undefined);
  const [selected, select] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState("");
  const [revision, refit] = useState(0);
  const [undo, setUndo] = useState<Draft[]>([]), [redo, setRedo] = useState<Draft[]>([]);
  const request = useRef<{ key: string; requestId: string }>(undefined);
  const [editing, setEditing] = useState<{ source: ProjectFlow; mode: RevisionSource["mode"]; nodeId?: string }>();
  const [confirming, setConfirming] = useState(false);
  const flow = editing ? undefined : flows.find(item => item.id === active?.id) ?? active;
  const inactive = flow && !["ready", "queued"].includes(flow.state);
  const revisable = !!(inactive && flow?.graph && !project.archived && !flow.supersededBy && flow.issue !== "stop_unconfirmed");
  const family = flow
    ? flows
      .filter(item => (item.rootId ?? item.id) === (flow.rootId ?? flow.id))
      .sort((left, right) => (right.generation ?? 1) - (left.generation ?? 1) || right.createdAt - left.createdAt)
    : [];
  const visibleFamilies = groupWorkflowFamilies(flows, { includeArchived: true }).filter(
    item => !item.archived || (flow && (flow.rootId ?? flow.id) === item.id),
  );
  const currentDraft = flow ? flowDraft(flow) : draft;
  const steps = currentDraft.steps;
  const graph = currentDraft.graph;
  const editable = !busy && !project.archived && (!flow || revisable);
  const index = graph.nodes.findIndex(item => item.id === selected);
  const node = graph.nodes[index], line = graph.edges.find(item => item.id === selected);
  const outgoing = graph.edges.filter(item => item.fromNodeId === line?.fromNodeId);
  const branching = graph.edges.some(item => item.fromNodeId === node?.id && item.branch);
  const reviewCount=graph.edges.filter(item=>item.relation==="review_loop").reduce((sum,item)=>sum+returnCount(graph,flow,item),0);
  const progress = flow?.progress?.[index];
  const workers = availableWorkers(project);
  const worker = (item: TeamworkNode) => workers.find(bot => bot.id === (item.botId ?? (flow || editing ? project.executorId : undefined)));
  const assignee = (item: TeamworkNode) =>
    worker(item)?.name
    ?? (flow ? workerFor(project, item.botId ?? project.executorId)?.name : undefined)
    ?? (item.botId || flow ? t("Bot 不可用") : t("待分配 Bot"));
  const unassigned = graph.nodes.filter(item => !worker(item));
  const empty = !flow && !graph.nodes.length;
  const pending = flow && (flow.issue === "approval_required" || !inactive && !flow.issue)
    ? graph.nodes.filter((_, at) => flow.progress?.[at]?.state === "approval") : [];
  const reset = () => { refit(value => value + 1); select(undefined); setAdding(false); setNotice(""); };
  const change = (next: Draft) => {
    if (!editable) return;
    const base = currentDraft;
    if (flow && revisable) {
      setEditing({ source: flow, mode: "edit" });
      setText(flow.goal ?? "");
    }
    setUndo(previous => [...previous.slice(-39), base]); setRedo([]); setDraft(next); setNotice("");
  };
  const beginGoalEdit = (nextGoal: string) => {
    if (!editable) return;
    if (flow && revisable) {
      setDraft(currentDraft);
      setEditing({ source: flow, mode: "edit" });
      setUndo([]);
      setRedo([]);
    }
    setText(nextGoal);
  };
  const update = (next: ProjectGraph) => change({ ...currentDraft, graph: next });
  const replaceNode = (values: Partial<TeamworkNode>) => update({ ...graph, nodes: graph.nodes.map(item => item === node ? { ...item, ...values } : item) });
  const load = (key: string) => {
    const template = templates.find(item => item.id === key);
    const next = template ? templateDraft(template) : example(key);
    setUndo(previous => [...previous.slice(-39), currentDraft]); setRedo([]); setEditing(undefined); setConfirming(false); setActive(undefined); setDraft(next); setText(""); reset();
  };
  const add = (botId: string) => {
    if (!editable || graph.nodes.length >= PROJECT_NODE_LIMIT) return;
    const id = crypto.randomUUID();
    const added = { id, botId, title: t("任务 {0}", steps.length + 1), ...findOpenPositionForNewNode(graph.nodes) };
    const nodes = resolveSoftOverlap([...graph.nodes, added], id);
    change({ ...currentDraft, steps: [...steps, ""], graph: { ...graph, nodes, layoutPreset: "free" } }); reset(); select(id);
  };
  const connect = (from: string, to: string, fromPort?: TeamworkEdge["fromPort"], toPort?: TeamworkEdge["toPort"], outlet?: string) => {
    if (!editable) return;
    const parent = graph.nodes.find(item => item.id === from);
    const reverse = from !== to && returnSegment(graph.edges, to, from).length > 0;
    const outcome = parent && connectionOutcome(parent, graph.edges, to, reverse, outlet);
    if (parent?.outcomes && !outcome) {
      setNotice(reverse ? t("「{0}」的出口已用完。请为返工添加独立出口。", parent.title)
        : t("「{0}」没有可连到此节点的出口。请添加出口或选择其他目标。", parent.title));
      return;
    }
    if (!outcome && ((outlet === "APPROVED" && reverse) || (outlet === "REVISE" && !reverse))) {
      setNotice(t("「{0}」的通过出口只能连接下游，返工出口只能连接上游。", parent?.title ?? from));
      return;
    }
    const added = { ...edge(from, to, reverse), id: crypto.randomUUID(), fromPort, toPort, outcome };
    const next = { ...graph, edges: [...graph.edges, added] };
    const result = projectGraphSchema.safeParse(next);
    if (!result.success) {
      const existing = graph.edges.find(item => item.fromNodeId === from && item.toNodeId === to && item.outcome === outcome);
      if (existing) select(existing.id);
      setNotice(graphNotice(next, result.error, from));
      return;
    }
    update(next);
    select(added.id);
  };
  const setBranch = (branch: string) => {
    if (!line || outgoing.length !== 2 || !editable) return;
    const opposite = branch === "IF" ? "ELSE" : "IF";
    update({ ...graph, edges: graph.edges.map(item => item.fromNodeId !== line.fromNodeId ? item : { ...item,
      branch: !branch ? undefined : item === line ? branch === "IF" ? "IF" : "ELSE" : opposite }) });
  };
  const remove = () => {
    const nodes = graph.nodes.filter(item => item !== node);
    const edges = graph.edges.filter(item => item !== line && item.fromNodeId !== node?.id && item.toNodeId !== node?.id &&
      !(item.relation === "review_loop" && item.toNodeId === line?.fromNodeId && item.fromNodeId === line?.toNodeId));
    const retained = edges.filter(item=>item.relation!=="review_loop"||returnSegment(edges,item.toNodeId,item.fromNodeId).length).map(item=>item.branch&&!edges.some(other=>item!==other&&other.fromNodeId===item.fromNodeId&&other.branch)?{...item,branch:undefined}:item);
    change({ ...currentDraft, steps: steps.filter((_, at) => at !== index), graph: { ...graph, nodes, edges: retained } }); select(undefined);
  };
  const revise = (mode: RevisionSource["mode"], nodeId?: string) => {
    if (!revisable || !flow?.graph || !flow.steps) return;
    setDraft(flowDraft(flow)); setText(flow.goal ?? "");
    setEditing({ source: flow, mode, nodeId }); setUndo([]); setRedo([]); reset();
    setConfirming(mode !== "edit");
  };
  const plan = editing ? revisionPlan(editing.source, graph, steps, text, editing.mode, editing.nodeId) : undefined;
  const names = (ids: string[]) => graph.nodes.filter(item => ids.includes(item.id)).map(item => item.title).join("、") || "无";
  const cancelEdit = () => { setEditing(undefined); setConfirming(false); setUndo([]); setRedo([]); setDraft(example("empty")); setText(""); reset(); };
  const submit = (action: "start" | "save", sourceOverride?: ProjectFlow) => {
    const baseDraft = sourceOverride ? flowDraft(sourceOverride) : currentDraft;
    const baseGraph = baseDraft.graph;
    const baseSteps = baseDraft.steps;
    const baseText = (sourceOverride ? (sourceOverride.goal ?? "") : text).trim();
    if (!baseGraph.nodes.length || unassigned.length || !baseDraft.name.trim()) return;
    if (action === "start" && !baseText) return;
    const activeEdit = sourceOverride ? { source: sourceOverride, mode: "edit" as const, nodeId: undefined } : editing;
    const activePlan = activeEdit ? revisionPlan(activeEdit.source, baseGraph, baseSteps, baseText, activeEdit.mode, activeEdit.nodeId) : undefined;
    const from = activeEdit && activePlan
      ? { runId: activeEdit.source.id, revision: activeEdit.source.revision ?? 0, mode: activeEdit.mode, nodeId: activeEdit.nodeId, reuse: activePlan.reuse }
      : undefined;
    const input = { name: baseDraft.name.trim(), text: baseText, steps: baseSteps.map(instruction => ({ instruction })), graph: baseGraph, from };
    const key = JSON.stringify([action, input]);
    if (request.current?.key !== key) request.current = { key, requestId: crypto.randomUUID() };
    run({ action, ...input, requestId: request.current.requestId }, created => {
      request.current = undefined; setActive(created); cancelEdit();
    });
  };
  const start = () => submit("start");
  const save = () => submit("save");
  const isolated = graph.nodes.length > 1 && graph.nodes.some(item => !graph.edges.some(link => link.fromNodeId === item.id || link.toNodeId === item.id));
  const parsed = projectGraphSchema.safeParse(graph);
  const missingCondition = graph.nodes.some((item, at) => !steps[at]?.trim() && graph.edges.some(edge => edge.fromNodeId === item.id && edge.branch));
  const incomplete=graph.nodes.some(item=>item.outcomes?.some(option=>!option.when.trim()||!graph.edges.some(link=>link.fromNodeId===item.id&&link.outcome===option.id)));
  const valid=editable&&!!currentDraft.name.trim()&&parsed.success&&!missingCondition;
  const saveGroup=(name:string)=>{
    const members=graph.nodes.filter(item=>item.group===name);
    const ids=new Set(members.map(item=>item.id));
    const internal=graph.edges.filter(link=>ids.has(link.fromNodeId)&&ids.has(link.toNodeId));
    const fragment={...graph,nodes:members,edges:internal};
    const result = projectGraphSchema.safeParse(fragment);
    if (!result.success) { setNotice(graphNotice(fragment, result.error)); return; }
    run({action:"saveDraft",name,steps:steps.filter((_,at)=>ids.has(graph.nodes[at].id)),graph:fragment});
  };
  const insertGroup=(id:string)=>{
    const saved=templates.find(item=>item.id===id);
    if(!saved?.graph)return;
    if(saved.graph.nodes.length+graph.nodes.length>PROJECT_NODE_LIMIT){setNotice("组合后超出节点数量上限。");return;}
    const ids=new Map(saved.graph.nodes.map(item=>[item.id,crypto.randomUUID()]));
    const left=Math.min(...saved.graph.nodes.map(item=>item.x));
    const offset=Math.max(-368,...graph.nodes.map(item=>item.x))+368-left;
    const name=(saved.name.slice(0,30)+" · "+(graph.nodes.length+1));
    const members=saved.graph.nodes.map(item=>({...item,group:name,id:ids.get(item.id)!,x:item.x+offset}));
    const links=saved.graph.edges.map(item=>({...item,id:crypto.randomUUID(),fromNodeId:ids.get(item.fromNodeId)!,toNodeId:ids.get(item.toNodeId)!}));
    change({...currentDraft,steps:[...steps,...saved.steps],graph:{...graph,nodes:[...graph.nodes,...members],edges:[...graph.edges,...links]}});reset();
  };
  const graphKey = JSON.stringify(parsed.data), stepKey = JSON.stringify(steps.map(value => value.trim()));
  const saved = valid && !flow && templates.some(template => template.name === currentDraft.name.trim() && JSON.stringify(template.steps) === stepKey && JSON.stringify(template.graph) === graphKey);
  return <div className="pw-editor">
    <div className="pw-bar">
      <button type="button" disabled={busy} onClick={back}>{t("返回列表")}</button>
      <select disabled={busy || !!editing} value={flow?.id ?? ""} aria-label={t("运行记录")} onChange={event => { setActive(flows.find(item => item.id === event.target.value)); reset(); }}>
        {!project.archived && <option value="">{t("新建工作流")}</option>}
        {flow && !flows.some(item => item.id === flow.id) && <option value={flow.id}>{flow.name}</option>}
        {visibleFamilies.map(group => {
          const item = (flow && group.runs.find(entry => entry.id === flow.id)) ?? group.latest;
          return <option key={group.id} value={item.id}>{item.name} · {flowLabel(item)} · {new Date(item.createdAt).toLocaleString()}</option>;
        })}
      </select>
      {flow && family.length > 1 && <select aria-label={t("运行历史")} value={flow.id} disabled={busy} onChange={event => { setActive(family.find(item => item.id === event.target.value)); reset(); }}>
        {family.map(item => <option key={item.id} value={item.id}>{t("第 {0} 版", item.generation ?? 1)} · {item.supersededBy ? t("历史") : t("当前")} · {flowLabel(item)}</option>)}
      </select>}
      {editing && <><strong>{t("第 {0} 版", editing.source.generation ?? 1)}</strong><button disabled={busy} onClick={cancelEdit}>{t("放弃修改")}</button></>}
      {!project.archived && !editing && <select aria-label={t("复用工作流步骤")} disabled={busy || !!(flow && !inactive)} value="" onChange={event => load(event.target.value)}>
        <option disabled value="">{t("选择步骤模板")}</option>
        {templates.map(item => <option key={item.id} value={item.id}>{item.name} · {item.steps.length}</option>)}
        <option value="brief">{t("产品简报")}</option><option value="parallel">{t("并行开发与验收")}</option><option value="discussion">{t("多方讨论")}</option><option value="empty">{t("空白工作流")}</option>
      </select>}
      {editable && <>{!empty && <button disabled={busy || graph.nodes.length >= PROJECT_NODE_LIMIT} onClick={() => { select(undefined); setAdding(true); }}><Plus size={15}/>{t("添加节点")}</button>}
        {!flow && <button disabled={!valid || saved} onClick={() => run({ action: "saveDraft", name: currentDraft.name, steps, graph })}><Save size={15}/>{saved ? t("已保存") : t("保存模板")}</button>}
        {!empty&&<GroupEditor graph={graph} update={update} save={saveGroup}/>}
        {templates.some(item=>item.graph)&&<select aria-label="插入组合节点" value="" onChange={event=>insertGroup(event.target.value)}><option disabled value="">插入组合</option>{templates.filter(item=>item.graph).map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select>}
        <div className="pw-group">{([ ["horizontal", ArrowRight, t("横向流")], ["vertical", ArrowDown, t("竖向流")], ["ring", Circle, t("环形围坐")], ["tidy", Grid2X2, t("自由微整")] ] as const).map(([preset, Icon, label]) =>
          <button key={preset} aria-label={label} title={label} onClick={() => { update(arrange(graph, preset)); reset(); }}><Icon size={15}/><span>{label}</span></button>)}</div>
        {!flow && <div className="pw-group"><button aria-label={t("撤销")} disabled={!undo.length} onClick={() => { setRedo([...redo, draft]); setDraft(undo.at(-1)!); setUndo(undo.slice(0, -1)); reset(); }}><Undo2 size={16}/></button>
          <button aria-label={t("重做")} disabled={!redo.length} onClick={() => { setUndo([...undo, draft]); setDraft(redo.at(-1)!); setRedo(redo.slice(0, -1)); reset(); }}><Redo2 size={16}/></button></div>}</>}
      <details className="pw-folders"><summary>{t("工作空间")}</summary><div>{project.folders.map(folder => <p key={folder}>{folder}</p>)}<p>{t("工程记忆")} · {project.memory}</p></div></details>
    </div>
    <div className="pw-body">
      {empty ? <div className="pw-first"><section><h3>{t("为第一个节点选择 Bot")}</h3>
        <WorkerPicker workers={workers} actions={actions} adding pick={add}/>
      </section></div> : <ProjectGraphSurface graph={graph} steps={steps} flow={flow} fitKey={revision} editable={editable && !adding} selected={selected} select={id => { if (!busy) { setAdding(false); select(id); } }} update={update} connect={connect} edgeLabel={edgeLabel}
        modelLabel={item => worker(item) ? actions.model(worker(item)?.id) : ""} botLabel={item => `${assignee(item)}${!flow && worker(item)?.approval ? ` · ${t("需审批")}` : ""}`}/>}
      {adding && <aside className="pw-inspector"><div className="prj-row"><strong>{t("选择执行 Bot")}</strong>
        <button aria-label={t("关闭")} disabled={busy} onClick={() => setAdding(false)}><X size={16}/></button></div>
        <WorkerPicker workers={workers} actions={actions} adding pick={add}/>
      </aside>}
      {!adding && (node || line) && <aside className="pw-inspector">
        <div className="prj-row"><strong>{node ? t("节点详情") : t("连线详情")}</strong><button aria-label={t("关闭")} onClick={() => select(undefined)}><X size={16}/></button></div>
        {node && <><label>{t("节点名称")}<input disabled={!editable} value={node.title} maxLength={60} onChange={event => replaceNode({ title: event.target.value })}/></label>
          {!editable ? <p>{t("执行 Bot")} · {assignee(node)}</p> : <>
            <WorkerPicker key={node.id} workers={workers} actions={actions} current={node.botId ?? (flow || editing ? project.executorId : undefined)} pick={botId => replaceNode({ botId })}/>
            {worker(node) && unassigned.length > 0 && <button type="button" disabled={busy} className="pw-assign-all" onClick={() => update({ ...graph,
              nodes: graph.nodes.map(item => worker(item) ? item : { ...item, botId: node.botId ?? project.executorId }) })}>{t("用于其余未分配节点")}</button>}
          </>}
          {worker(node) && <small>{t("当前模型")} · {actions.model(worker(node)?.id)}</small>}
          <label>上下文策略<select value={node.context ?? "auto"} disabled={!editable} onChange={event => replaceNode({ context: event.target.value as TeamworkNode["context"] })}>
            <option value="auto">自动判断</option><option value="continue">尽量延续上次执行</option><option value="fresh">每轮使用新对话</option>
          </select></label>
          {progress?.conversationId && <><small>{progress.reused ? "复用上版结果" : progress.continued ? "延续上次节点对话" : "独立节点对话"}</small>
            <button type="button" disabled={busy} onClick={() => openConversation(progress.conversationId!)}>{t("查看节点对话")}</button></>}
          {revisable && flow?.state !== "draft" && <button disabled={busy} onClick={() => revise("node", node.id)}>从此节点重跑</button>}
          <label>{branching ? t("判断条件（必填）") : t("节点提示词（可选）")}<textarea disabled={!editable} value={steps[index]} rows={4} maxLength={2000} placeholder={branching ? t("例如：验收通过走 IF，否则走 ELSE。") : t("留空沿用本次任务目标。上游结果自动传入。")}
            onChange={event => change({ ...currentDraft, steps: steps.map((value, at) => index === at ? event.target.value : value) })}/></label>
          {branching && <small>系统要求首行返回 IF 或 ELSE，无法判定时暂停。</small>}
          {editable&&<OutcomeEditor node={node} graph={graph} project={project} workerApproval={Boolean(worker(node)?.approval)} update={update}/>}
          {progress&&<ExecutionDetails progress={progress} node={node}/>}
          {progress?.state === "skipped" && <p>{t("未命中此分支，未派发。")}</p>}
          {!!progress?.reviews?.length&&<div className="pw-output"><strong>反馈 {progress.reviews.length} 条 · 回流 {graph.edges.filter(item=>item.fromNodeId===node.id&&item.relation==="review_loop").reduce((sum,item)=>sum+returnCount(graph,flow,item),0)} 次</strong>{progress.reviews.map((text,position)=><details key={position}><summary>{t("第 {0} 次反馈",position+1)}</summary><MarkdownText text={text}/></details>)}</div>}
          {editable && <label>{t("连接到")}<select value="" onChange={event => connect(node.id, event.target.value)}><option disabled value="">{t("选择节点")}</option>
            {graph.nodes.filter(item => item !== node).map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>}
          {progress?.result && <div className="pw-output"><strong>{t("节点结果")}</strong><MarkdownText text={keepLineBreaks(progress.result)}/></div>}
          {progress?.issue && <p role="alert">{issueText(progress.issue)}</p>}
        </>}
        {line && <><strong>{edgeLabel(line, graph)}</strong><p>{graph.nodes.find(item => item.id === line.fromNodeId)?.title} → {graph.nodes.find(item => item.id === line.toNodeId)?.title}</p>
          <LinkDetails link={line} graph={graph} flow={flow} editable={editable} update={update}/>
          {!line.outcome&&editable&&line.relation !== "review_loop" && (outgoing.length === 2 && outgoing.every(item => item.relation !== "review_loop") ? <>
            <label>{t("连线条件")}<select value={line.branch ?? ""} disabled={!editable} onChange={event => setBranch(event.target.value)}>
              <option value="">{t("并行执行")}</option><option value="IF">IF</option><option value="ELSE">ELSE</option>
            </select></label>
            <p>{t("选 IF 或 ELSE 后，另一条连线自动配对。请在起点节点填写判断条件。")}</p>
            <button type="button" onClick={() => select(line.fromNodeId)}>{t("查看起点节点")}</button>
          </> : <p>{t("自动传递上游结果。要分支，请从同一节点连出两条线。")}</p>)}
        </>}
        {editable && <button disabled={!!node && graph.nodes.length === 1} onClick={remove}>{node ? t("删除节点") : t("删除连线")}</button>}
      </aside>}
    </div>
    {notice ? <div role="alert">{notice}</div> : editable && !empty && !parsed.success && <div role="alert">{graphNotice(graph, parsed.error)}</div>}
    {confirming && plan && editing && <CreationDialog title="确认执行范围" closeLabel="取消" showHost={false} busy={busy} close={() => editing.mode === "edit" ? setConfirming(false) : cancelEdit()} className="pw-revision">
      <p>保留第 {editing.source.generation ?? 1} 版快照，创建新的执行记录。</p>
      <p><strong>复用结果或跳过 · {plan.reuse.length}</strong><br/>{names(plan.reuse)}</p>
      <p><strong>重新调度 · {plan.execute.length}</strong><br/>{names(plan.execute)}</p>
      {plan.execute.length > 0 && <p>已写入的文件、发送的消息和发布操作不会自动撤销。请确认重跑不会重复执行这些操作。</p>}
      <div className="pw-row"><button disabled={busy} onClick={() => editing.mode === "edit" ? setConfirming(false) : cancelEdit()}>取消</button>
        <button className="primary" disabled={busy || !!unassigned.length} onClick={start}>确认继续</button></div>
    </CreationDialog>}
    {flow ? <div className="pw-command">
      <div className="pw-row"><strong>{flow.name}</strong><span role="status">{flowLabel(flow)} · {flow.step}/{flow.total}</span>
        {!inactive && <span className="pw-readonly-hint">{t("运行中，结束后可编辑")}</span>}
        {flow.issue === "manual_pause" && flow.progress?.some(item => item.issue === "interrupted") && <span>继续时将重试已中断的节点。</span>}
        {reviewCount > 0 && <span>{t("退回 {0} 次", reviewCount)}</span>}
        {flow.issue && !["stopped", "manual_pause", "pausing", "stopping", "approval_required", "approval_rejected"].includes(flow.issue) && <span role="alert">{issueText(flow.issue)}</span>}
        {!project.archived && <button disabled={busy} onClick={() => quote(flow)}>{t("引用到工程对话")}</button>}
        {!project.archived && inactive && !templates.some(template => template.id === flow.id) && <button disabled={busy} onClick={() => run({ action: "saveTemplate", runId: flow.id })}>{t("保存步骤为模板")}</button>}
        {flow.supersededBy ? <span>{t("历史快照 · 只读")}</span> : !project.archived && <>
          {flow.state === "draft" && <>
            <textarea rows={1} aria-label={t("任务描述")} maxLength={16000} placeholder={t("输入本次任务目标，按连线执行…")} value={flow.goal ?? ""} disabled={busy} onChange={event => beginGoalEdit(event.target.value)}/>
            <button className="primary" disabled={!valid || incomplete || !(flow.goal ?? "").trim() || isolated || !!unassigned.length || adding} onClick={() => submit("start", flow)}><Play size={14}/>{t("启动工作流")}</button>
          </>}
          {(flow.state === "paused" || flow.issue === "stopped") && flow.issue !== "stop_unconfirmed" && !pending.length && <button className="primary" disabled={busy} onClick={() => flow.changedNodes?.length ? revise("edit") : run({ action: "resume", runId: flow.id, revision: flow.revision })}>
            {flow.changedNodes?.length ? "配置已变，检查续跑" : flow.issue === "review_limit" ? "允许再回流一轮" : flow.issue?.startsWith("missing_") ? "重新判断" : "继续执行"}</button>}
          {revisable && flow.state !== "draft" && <><button disabled={busy} onClick={() => revise("edit")}>{t("编辑工作流")}</button><button disabled={busy} onClick={() => revise("restart")}>{t("重新执行")}</button></>}
          {!inactive && !flow.issue && <button disabled={busy} title="不再派发新节点，等待已派发的节点完成" onClick={() => run({ action: "pause", runId: flow.id })}>暂停</button>}
          {flow.pauseMode === "drain" && <button disabled={busy} title="中断已派发的节点，继续时重试。已完成的操作不会撤销。" onClick={() => run({ action: "pause", runId: flow.id, mode: "interrupt" })}>立即暂停</button>}
          {(!inactive || flow.state === "paused") && flow.pauseMode !== "interrupt" && <button disabled={busy} onClick={() => run({ action: "stop", runId: flow.id })}>{flow.issue === "stopping" || flow.issue === "stop_unconfirmed" ? "重试中断" : "停止"}</button>}
        </>}
      </div>
      {flow.progress?.map((item, at) => {
        const targetNode = graph.nodes[at];
        if (!targetNode || (!item.review && !item.gateReview && !item.decidedBy && !item.cardDecisions?.length)) return null;
        const waitingCard = !!item.attention && item.state === "queued";
        const waitingGate = item.state === "approval" && (flow.issue === "approval_required" || (!inactive && !flow.issue) || flow.issue === "approval_rejected");
        const gateReview = item.gateReview && !item.gateReview.retired ? item.gateReview : undefined;
        const cardReview = waitingCard && item.review && !item.review.retired ? item.review : undefined;
        const autoDenied = item.issue === "approval_rejected" && gateReview?.state === "deny";
        const gateAudit = formatDecisionAudit(item.decidedBy, item.approved ? item.approvedBy : undefined);
        const latestCardAudit = item.cardDecisions?.at(-1);
        if (!waitingCard && !waitingGate && !autoDenied && !gateAudit && !latestCardAudit) return null;
        return <div className="pw-row" key={targetNode.id} onClick={() => select(targetNode.id)}>
          <strong>{targetNode.title}</strong>
          {gateAudit && <small>门禁：{gateAudit}</small>}
          {(waitingGate || autoDenied) && gateReview && <WorkflowReviewNote review={gateReview} gate resolved={autoDenied ? "denied" : undefined}/>}
          {waitingCard && <small>待处理卡片：{item.attention?.title ?? item.attention?.messageId}</small>}
          {cardReview && <WorkflowReviewNote review={cardReview}/>}
          {latestCardAudit && <small>卡片：{latestCardAudit.title ?? latestCardAudit.requestId} · {formatCardDecisionAudit(latestCardAudit)}</small>}
        </div>;
      })}
      {inactive && (flow.artifacts || flow.result) && <WorkflowArtifacts key={flow.id} projectId={project.id} flow={flow}/>}
    </div> : !project.archived && <div className="pw-command">
      <div className="pw-row"><input aria-label={t("工作流名称")} maxLength={80} placeholder={t("工作流名称")} value={draft.name} disabled={busy} onChange={event => change({ ...draft, name: event.target.value })}/>
        <textarea rows={1} aria-label={t("任务描述")} maxLength={16000} placeholder={t("输入本次任务目标，按连线执行…")} value={text} disabled={busy} onChange={event => setText(event.target.value)}/>
        <button type="button" disabled={!valid||incomplete||isolated||!!unassigned.length||adding} onClick={save}><Save size={14}/>{t("保存")}</button>
        <button className="primary" disabled={!valid||incomplete||!text.trim()||isolated||!!unassigned.length||adding} onClick={() => editing && editing.source.state !== "draft" ? setConfirming(true) : start()}><Play size={14}/>{editing && editing.source.state !== "draft" ? t("检查并继续") : t("启动工作流")}</button>{incomplete&&<small>请填写出口条件并连接所有出口</small>}</div>
      <div className="pw-row pw-help">{unassigned.length ? <button type="button" disabled={busy} onClick={() => { setAdding(false); select(unassigned[0]!.id); }}>{t("分配执行 Bot")} · {unassigned.length}</button>
        : <span>{empty ? t("为第一个节点选择 Bot") : missingCondition ? t("请在分支起点填写判断条件。") : isolated ? t("请连接孤立节点或将其删除。") : t("拖动圆点连线，反向连接可设置返工。")}</span>}<span>{t("{0} 个节点 · {1} 条连线", graph.nodes.length, graph.edges.length)}</span></div>
    </div>}
  </div>;
}
