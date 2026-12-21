import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { Bot, Check, Maximize2, Minus, Plus, Spline, Waypoints } from "lucide-react";
import { projectNodeRunning, returnSegment } from "../../../src/client-protocol/projects.js";
import type { ProjectFlow, ProjectGraph, TeamworkEdge, TeamworkPortSide } from "../../../src/client-protocol/projects.js";
import { t } from "../i18n.js";
import { prepareMessagePlainText } from "../message-plain-text.js";
import { nodeBox, NODE_WIDTH, type Point } from "./geometry.js";
import { workflowLine, type LineMode, type LineRoute } from "./workflow-lines.js";
import { snapNodePosition } from "./layout.js";

const height = 158;
function ports(graph: ProjectGraph, id: string) {
  const options = graph.nodes.find(node => node.id === id)?.outcomes;
  if (options) return options;
  if (graph.edges.some(item => item.fromNodeId === id && item.branch)) return [{ id:"IF", name:"IF" },{ id:"ELSE", name:"ELSE" }];
  if (graph.edges.some(item => item.fromNodeId === id && item.relation === "review_loop")) return [{id:"APPROVED",name:"通过"},{id:"REVISE",name:"回流"}];
  return [{id:"",name:"完成"}];
}
const portY = (count: number, index: number) => height / 2 + (index - (count - 1) / 2) * 25;
type View = Point & { scale: number };
type Drag = { start: Point; pointer: number } & (
  { kind: "pan"; view: View } | { kind: "move"; id: string; origin: Point } | { kind: "wire"; id: string; side: TeamworkPortSide; outlet?: string }
);
type Props = {
  botLabel: (node: ProjectGraph["nodes"][number]) => string;
  modelLabel: (node: ProjectGraph["nodes"][number]) => string;
  graph: ProjectGraph; steps: string[]; flow?: ProjectFlow; fitKey: number; editable: boolean; selected?: string;
  select: (id?: string) => void; update: (graph: ProjectGraph) => void;
  connect: (from: string, to: string, fromPort?: TeamworkPortSide, toPort?: TeamworkPortSide, outlet?: string) => void;
  edgeLabel: (edge: TeamworkEdge, graph: ProjectGraph) => string;
};

function NodeSummary({ text }: { text: string }) {
  const [summary, setSummary] = useState("");
  useEffect(() => {
    let active = true;
    const conversion = prepareMessagePlainText([{ type: "text", text }]);
    void conversion.text.then(value => { if (active) setSummary(value?.trim().split("\n", 1)[0] ?? ""); });
    return () => { active = false; conversion.cancel(); };
  }, [text]);
  return <>{summary || t("节点详情")}</>;
}

function bounds(nodes: ProjectGraph["nodes"], routes: Map<string, LineRoute>) {
  const points = [...routes.values()].flatMap(route => route.points);
  const left = Math.min(...nodes.map(node => node.x), ...points.map(point => point.x));
  const top = Math.min(...nodes.map(node => node.y - (node.group ? 32 : 0)), ...points.map(point => point.y));
  const width = Math.max(...nodes.map(node => node.x + NODE_WIDTH), ...points.map(point => point.x)) - left;
  const size = Math.max(...nodes.map(node => node.y + height), ...points.map(point => point.y + 18)) - top;
  return { left, top, width, height: size };
}

export function ProjectGraphSurface({ graph, steps, flow, fitKey, editable, selected, select, update, connect, edgeLabel, botLabel, modelLabel }: Props) {
  const surface = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, scale: 1 });
  const drag = useRef<Drag | undefined>(undefined);
  const [wire, setWire] = useState<{ route: LineRoute; target?: string; outlet?: string; side: TeamworkPortSide }>();
  const [mode, setMode] = useState<LineMode>(() => {
    try { return localStorage.getItem("project.lineMode") === "fold" ? "fold" : "curve"; } catch { return "curve"; }
  });
  const [hovered, setHovered] = useState<string>();
  const [guides, setGuides] = useState<ReturnType<typeof snapNodePosition>["guides"]>([]);
  const switchMode = () => {
    const next = mode === "curve" ? "fold" : "curve";
    setMode(next);
    try { localStorage.setItem("project.lineMode", next); } catch { return; }
  };
  const [moved, setMoved] = useState<{ id: string; x: number; y: number }>();
  const [source, setSource] = useState<{ id: string; side: TeamworkPortSide; outlet?: string }>();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const nodes = useMemo(() => moved ? graph.nodes.map(node => node.id === moved.id ? { ...node, ...moved } : node) : graph.nodes, [moved, graph]);
  const [folded, setFolded] = useState<string[]>([]);
  const groups = useMemo(() => {
    const members = new Map<string, typeof nodes>();
    for (const node of nodes) if (node.group) members.set(node.group, [...members.get(node.group) ?? [], node]);
    return members;
  }, [nodes]);
  const projection = useMemo(() => {
    const anchors = new Map<string,string>();
    for (const name of folded) {
      const members = groups.get(name);
      if (members?.length) for (const node of members) anchors.set(node.id, members[0]!.id);
    }
    const visible = nodes.filter(node => !anchors.has(node.id) || anchors.get(node.id) === node.id);
    return { anchors, visible };
  }, [groups, folded, nodes]);
  const toggle = (name: string) => {
    setSource(undefined); select();
    setFolded(previous => previous.includes(name) ? previous.filter(item => item !== name) : [...previous, name]);
  };
  const boxes = useMemo(() => projection.visible.map(node => nodeBox(node,{w:NODE_WIDTH,h:height})),[projection]);
  const routes = useMemo(() => {
    const links = graph.edges.map(edge => ({...edge,
      fromNodeId: projection.anchors.get(edge.fromNodeId) ?? edge.fromNodeId,
      toNodeId: projection.anchors.get(edge.toNodeId) ?? edge.toNodeId,
    })).filter(edge => edge.fromNodeId !== edge.toNodeId);
    const result = new Map<string, LineRoute>();
    let lane = 0;
    for (const edge of links) {
      const from = nodes.find(node=>node.id===edge.fromNodeId), to = nodes.find(node=>node.id===edge.toNodeId);
      if (!from || !to) continue;
      const exits = ports(graph, from.id);
      const exit = edge.outcome ?? edge.branch ?? (edge.relation === "review_loop" ? "REVISE" : "APPROVED");
      const position = Math.max(0, exits.findIndex(item => item.id === exit));
      const groupOffset = (side:"fromNodeId"|"toNodeId") => {
        const related = links.filter(item => item[side] === edge[side]);
        return height * (related.indexOf(edge)+1) / (related.length+1);
      };
      const start = {x:from.x+NODE_WIDTH, y:from.y+(projection.anchors.has(from.id) ? groupOffset("fromNodeId") : portY(exits.length,position))};
      const end = {x:to.x, y:to.y+(projection.anchors.has(to.id) ? groupOffset("toNodeId") : height/2)};
      result.set(edge.id,workflowLine({start,end,boxes,mode,from:from.id,to:to.id,returnLane:edge.relation === "review_loop" ? lane++ : undefined}));
    }
    return result;
  }, [nodes,graph,projection,boxes,mode]);
  const box = bounds(projection.visible, routes);
  const fit = () => {
    const scale = Math.max(.2, Math.min(1.05, (size.width - 76) / box.width, (size.height - 154) / box.height));
    setView({ scale, x: (size.width - box.width * scale) / 2 - box.left * scale, y: (size.height - box.height * scale) / 2 - box.top * scale - 40 });
  };
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => { if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height }); });
    observer.observe(surface.current!); return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => { fit(); setSource(undefined); }, [fitKey, size.width, size.height, flow?.id, folded]);
  useEffect(() => { setFolded([]); }, [flow?.id]);
  useEffect(() => {
    const name = graph.nodes.find(node => node.id === selected)?.group;
    if (name && folded.includes(name)) setFolded(current => current.filter(item => item !== name));
  }, [selected, graph.nodes, folded]);
  const zoom = (factor: number, focus = { x:size.width/2, y:size.height/2 }) => setView(previous => {
    const scale = Math.min(2.5, Math.max(.12, previous.scale * factor));
    const around = (value: number, center: number) => center + (value - center) * scale / previous.scale;
    return { scale, x: around(previous.x, focus.x), y: around(previous.y, focus.y) };
  });
  useEffect(() => {
    const element = surface.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (drag.current) return;
      const frame = element.getBoundingClientRect();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.height : 1);
      zoom(Math.exp(-Math.max(-150,Math.min(150,delta)) * .0018), {x:event.clientX-frame.left,y:event.clientY-frame.top});
    };
    element.addEventListener("wheel", wheel, {passive:false});
    return () => element.removeEventListener("wheel", wheel);
  }, []);
  const point = (event: PointerEvent): Point => {
    const rect = surface.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const world = (position: Point) => ({ x: (position.x - view.x) / view.scale, y: (position.y - view.y) / view.scale });
  const begin = (event: PointerEvent, id?: string, side?: TeamworkPortSide, outlet?: string) => {
    event.stopPropagation();
    if (event.button !== 0 || drag.current) return;
    const start = point(event), pointer = event.pointerId;
    const origin = nodes.find(node => node.id === id);
    if (id && side && editable) drag.current = { kind: "wire", id, start, pointer, side, outlet };
    else if (id && origin && editable) drag.current = { kind: "move", id, origin, start, pointer };
    else if (!id) drag.current = { kind: "pan", start, pointer, view };
    if (drag.current) event.currentTarget.setPointerCapture(pointer);
  };
  const preview = (action: Extract<Drag,{kind:"wire"}>, cursor: Point) => {
    const reverse = action.side === "left";
    const origin = nodes.find(node=>node.id===action.id)!;
    const pin = (node:typeof origin, output:boolean, port?:string) => {
      const exits = ports(graph,node.id);
      return {x:node.x+(output ? NODE_WIDTH : 0), y:node.y+(output ? portY(exits.length,Math.max(0,exits.findIndex(item=>item.id===port))) : height/2)};
    };
    const fixed = pin(origin,!reverse,action.outlet);
    let best = Infinity;
    let target: string | undefined, outlet: string | undefined, free = cursor;
    for (const node of projection.visible) {
      if (node.id === action.id || projection.anchors.has(node.id)) continue;
      const inside = cursor.x >= node.x && cursor.x <= node.x+NODE_WIDTH && cursor.y >= node.y && cursor.y <= node.y+height;
      for (const option of reverse ? ports(graph,node.id) : [{id:""}]) {
        const candidate = pin(node,reverse,option.id);
        const distance = Math.hypot(candidate.x-cursor.x,candidate.y-cursor.y)*view.scale;
        if ((distance <= 24 || (inside && !reverse)) && distance < best) {
          best=distance; target=node.id; free=candidate; outlet=option.id;
        }
      }
    }
    const from = reverse ? target : action.id, to = reverse ? action.id : target;
    const returning = from && to && returnSegment(graph.edges,to,from).length > 0;
    const route = workflowLine({ start:reverse ? free : fixed, end:reverse ? fixed : free, boxes, mode, from, to,
      returnLane:returning ? graph.edges.filter(edge=>edge.relation==="review_loop").length : undefined });
    return {route, target, outlet, side:reverse ? "right" as const : "left" as const};
  };
  const move = (event: PointerEvent) => {
    const action = drag.current;
    if (action?.pointer !== event.pointerId) return;
    const pos = point(event), dx = pos.x - action.start.x, dy = pos.y - action.start.y;
    if (Math.hypot(dx, dy) < 3) return;
    if (action.kind === "pan") setView({ ...action.view, x: action.view.x + dx, y: action.view.y + dy });
    if (action.kind === "wire") setWire(preview(action,world(pos)));
    if (action.kind === "move") {
      const snapped = snapNodePosition(action.id, action.origin.x + dx / view.scale, action.origin.y + dy / view.scale, projection.visible, 6 / view.scale);
      setGuides(snapped.guides);
      setMoved({ id: action.id, x: snapped.x, y: snapped.y });
    }
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    const action = drag.current;
    if (action?.pointer !== event.pointerId) return;
    drag.current = undefined; setWire(undefined); setMoved(undefined); setGuides([]);
    if (event.type === "pointercancel") return;
    const pos = point(event), clicked = Math.hypot(pos.x - action.start.x, pos.y - action.start.y) < 4;
    if (action.kind === "pan" && clicked) { select(); setSource(undefined); }
    if (action.kind === "move" && !clicked && moved) {
      event.currentTarget.dataset.dragged = "true";
      update({ ...graph, nodes, layoutPreset: "free" });
    }
    if (action.kind === "wire") {
      const drop = preview(action,world(pos));
      if (clicked && source && action.side === "left") connect(source.id, action.id, source.side, action.side,source.outlet);
      else if (clicked && action.side === "right") { setSource({ id: action.id, side: action.side, outlet:action.outlet }); return; }
      else if (!clicked && drop.target && action.side === "right") connect(action.id,drop.target,"right","left",action.outlet);
      else if (!clicked && drop.target) connect(drop.target,action.id,"right","left",drop.outlet);
      setSource(undefined);
    }
  };
  const statuses = graph.nodes.map((node, index) => {
    if (!flow) return "draft";
    if (flow.issue === "stopped" && (flow.progress?.[index]?.issue === "interrupted" || flow.progress?.[index]?.state === "queued")) return "stopped";
    const item=flow.progress?.[index];
    if (item?.attention) return "approval";
    if (item) return item.displayState ?? (projectNodeRunning(item) ? "running" : item.state);
    return flow.state === "completed" || index+1<flow.step ? "completed" : "waiting";
  });
  const pausing = flow?.issue === "pausing" ? (flow.pauseMode === "interrupt" ? "等待中断确认" : "本节点完成后暂停") : undefined;
  const labels: Record<string, string> = { draft: t("待执行"), waiting: t("等待中"), queued: pausing ?? "排队中", running: pausing ?? t("运行中"), completed:t("已完成"), skipped:t("已跳过"), failed:t("失败"), paused:t("已暂停"), stopped:t("已停止"), approval:t("等待审批") };
  const groupStatus = (members: typeof nodes) => {
    const states = members.map<string>(member => statuses[nodes.indexOf(member)]!);
    return ["failed","approval","paused","running","queued","stopped","waiting","draft","completed"].find(state => states.includes(state)) ?? "skipped";
  };
  return <div className="pw-surface" ref={surface} data-mode={mode} data-wiring={!!wire} onPointerDown={event => begin(event)} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
    style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${Math.max(11, 23 * view.scale)}px ${Math.max(11, 23 * view.scale)}px` }}>
    <div className="pw-world" style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }}>
      <svg className="pw-wires" aria-hidden="true">
        <defs>{["normal", "done", "selected"].map(state => <marker key={state} id={`pw-tip-${state}`} orient="auto" markerUnits="userSpaceOnUse" markerWidth="19" markerHeight="12" refX="18" refY="6">
          <path className={`pw-tip ${state}`} d="M1 2 L7 6 L1 10" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" fill="none"/>
        </marker>)}</defs>
        {guides.map(guide => <line key={guide.axis} className="pw-guide" x1={guide.axis==="x"?guide.value:guide.from} y1={guide.axis==="y"?guide.value:guide.from} x2={guide.axis==="x"?guide.value:guide.to} y2={guide.axis==="y"?guide.value:guide.to}/>) }
        {graph.edges.map(item => {
          const route = routes.get(item.id);
          if (!route) return null;
          const sourceRun = flow?.progress?.[graph.nodes.findIndex(node=>node.id===item.fromNodeId)];
          const targetRun = flow?.progress?.[graph.nodes.findIndex(node=>node.id===item.toNodeId)];
          const back = item.relation === "review_loop";
          const recorded = (back ? sourceRun : targetRun)?.transfers?.some(log=>log.edgeId===item.id && (back || log.round===targetRun?.round));
          const complete = recorded ?? (back ? false : sourceRun?.state === "completed" && targetRun?.state !== "skipped" && !["waiting","approval"].includes(targetRun?.state ?? "waiting") && (!item.branch || item.branch===sourceRun.result?.trim().split(/\r?\n/)[0]?.trim().toUpperCase()));
          const state = selected === item.id ? "selected" : complete ? "done" : "normal";
          const focused = hovered === item.id || selected === item.id;
          return <g key={item.id} data-focus={focused}>
            <path className="pw-hit" data-hit={item.id} d={route.d} fill="none" stroke="transparent" strokeWidth={18} vectorEffect="non-scaling-stroke"
              onPointerEnter={()=>setHovered(item.id)} onPointerLeave={()=>setHovered(undefined)} onPointerDown={event=>event.stopPropagation()}
              onClick={()=>{setSource(undefined);select(item.id)}}/>
            <path data-edge={item.id} data-traversed={!!complete} strokeDasharray={back?"7 5":undefined} className={`pw-route ${state}`} d={route.d} fill="none" strokeWidth={focused?2.8:2} strokeLinecap="round" strokeLinejoin="round"
              markerEnd={back || focused ? `url(#pw-tip-${focused ? "selected" : state})` : undefined}/>
          </g>;
        })}
        {wire && <path className="pw-ghost" d={wire.route.d} strokeWidth={2.3} fill="none"/>}
      </svg>
      {[...groups].map(([name, members]) => {
        const first = members[0]!;
        if (!folded.includes(name)) return <button type="button" className="pw-group-toggle" key={name} style={{left:first.x,top:first.y-32}}
          onPointerDown={event=>event.stopPropagation()} onClick={()=>toggle(name)}>收起 · {name}（{members.length}）</button>;
        const status=groupStatus(members);
        return <div className="pw-card" key={name} data-pw-group={name} data-state={status} style={{left:first.x,top:first.y,width:NODE_WIDTH,height}}>
          <button type="button" className="pw-card-body" onPointerDown={event=>event.stopPropagation()} onClick={()=>toggle(name)}>
            <span className="pw-row"><small>组合 · {members.length} 个节点</small><small>{labels[status]}</small></span>
            <span className="pw-name"><strong>{name}</strong></span><span className="pw-snippet">{members.map(member=>member.title).join(" · ")}</span>
            <span className="pw-more">展开查看 · 已完成 {members.filter(member=>statuses[nodes.indexOf(member)]==="completed").length}/{members.length}</span>
          </button>
        </div>;
      })}
      {nodes.map((node, index) => {
        if (projection.anchors.has(node.id)) return null;
        const status = statuses[index]!, progress = flow?.progress?.[index];
        return <div className="pw-card" data-pw-node={node.id} key={node.id} data-state={status} data-active={selected === node.id || source?.id === node.id}
          style={{ left: node.x, top: node.y, width: NODE_WIDTH, height }}>
          <button className="pw-card-body" onPointerDown={event => { delete surface.current!.dataset.dragged; begin(event, node.id); }} onClick={event => {
            if (event.detail && surface.current?.dataset.dragged) return;
            if (source) { connect(source.id,node.id,source.side,"left",source.outlet); setSource(undefined); } else select(node.id);
          }}>
            <span className="pw-row"><small title={botLabel(node)}><i/><span>{botLabel(node)}</span></small><small>{status === "completed" && <Check size={14}/>}{progress?.attention ? "等你处理" : progress?.reused ? "已复用" : status === "approval" ? t("等待审批") : labels[status]}{progress?.round ? ` · ${progress.round + 1}` : ""}</small></span>
            <span className="pw-name"><span className={`pw-icon tone-${index % 4}`}><Bot size={21}/></span><strong>{node.title}</strong></span>
            <span className="pw-snippet">{steps[index] || t("使用工作流任务目标")}</span>
            <span className="pw-more">{progress?.result ? <NodeSummary key={progress.round} text={progress.result}/> : flow ? t("节点详情") : modelLabel(node) || t("点击编辑节点")}</span>
          </button>
          {([ {side:"left" as const,id:"",name:"输入"}, ...ports(graph,node.id).map(item=>({...item,side:"right" as const})) ]).map((item,at,all) => {
            const right=at>0, y=right?portY(all.length-1,at-1):height/2;
            const connected = graph.edges.some(link=>right ? link.fromNodeId===node.id && (item.id==="" || item.id===(link.outcome ?? link.branch ?? (link.relation==="review_loop"?"REVISE":"APPROVED"))) : link.toNodeId===node.id);
            const snapped = wire?.target===node.id && wire.side===item.side && (!right || wire.outlet===item.id);
            return <button key={item.side+item.id} className="pw-port" data-port={item.side} data-outlet={item.id} data-connected={connected} data-snap={snapped} disabled={!editable} title={item.name} aria-label={`${node.title} · ${item.name}`} style={{left:right?NODE_WIDTH:0,top:y}}
              onPointerDown={event=>begin(event,node.id,item.side,item.id)} onClick={event=>{if(event.detail!==0)return;
                if(!right && source){connect(source.id,node.id,source.side,"left",source.outlet);setSource(undefined)}
                else if(right)setSource({id:node.id,side:"right",outlet:item.id});}}>
              {right && all.length>2 && <span>{item.name}</span>}
            </button>;
          })}
        </div>;
      })}
      {graph.edges.map(item => {
        const route = routes.get(item.id);
        const compact = !item.outcome && !item.branch && item.relation!=="review_loop";
        return route && <button className="pw-label" key={item.id} data-compact={compact} data-hover={item.id===hovered} data-active={item.id === selected}
          onPointerEnter={()=>setHovered(item.id)} onPointerLeave={()=>setHovered(undefined)} style={{ left: route.labelX, top: route.labelY }}
          onPointerDown={event => event.stopPropagation()} onClick={() => { setSource(undefined); select(item.id); }}>{edgeLabel(item, graph)}</button>;
      })}
    </div>
    <div className="pw-group pw-zoom" onPointerDown={event => event.stopPropagation()}>
      <button aria-label={t("缩小")} onClick={() => zoom(.83)}><Minus size={15}/></button><button onClick={fit}>{Math.round(view.scale * 100)}%</button>
      <button aria-label={t("放大")} onClick={() => zoom(1.2)}><Plus size={15}/></button><button aria-label={t("适应画布")} onClick={fit}><Maximize2 size={15}/></button>
      <button type="button" className="pw-mode" onClick={switchMode} title={mode==="curve" ? t("切换为圆角折线") : t("切换为平滑曲线")}>
        {mode==="curve" ? <Spline size={16}/> : <Waypoints size={16}/>}{mode==="curve" ? t("平滑曲线") : t("圆角折线")}
      </button>
    </div>
    <svg className="pw-map" aria-hidden="true" viewBox={`${box.left - 70} ${box.top - 70} ${box.width + 140} ${box.height + 140}`}>
      {projection.visible.map(node=>{
        const status=node.group && projection.anchors.has(node.id) ? groupStatus(groups.get(node.group)!) : statuses[nodes.indexOf(node)];
        return <rect key={node.id} x={node.x} y={node.y} width={NODE_WIDTH} height={height} rx={15} fill={status==="completed"?"var(--pw-green)":status==="running"?"#e6ac18":status==="failed"?"var(--red)":"var(--muted)"}/>;
      })}
      <rect x={-view.x / view.scale} y={-view.y / view.scale} width={size.width / view.scale} height={size.height / view.scale} fill="none" stroke="var(--blue)" strokeWidth="1.5" vectorEffect="non-scaling-stroke"/>
    </svg>
  </div>;
}
