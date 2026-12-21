import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../i18n.js";
import type { HubConnection } from "../connection.js";
import type { Message } from "../../../src/client-protocol/index.js";
import { workflowAttentionSchema, type Project, type ProjectFlow, type WorkflowAttention } from "../../../src/client-protocol/projects.js";
import { anySignal, timeoutSignal } from "../abort-signals.js";
import { HubHttpError } from "../http-error.js";
import { isUnavailableCardAction } from "../outbox-failure.js";
import { findApprovalAllowAction } from "../workspace-visuals.js";
import { ApprovalQueue, WorkflowApprovalDialog, WorkflowApprovalQueue } from "./WorkflowApprovalDialog.js";
import { WorkflowDispatchApproval } from "./WorkflowDispatchApproval.js";
import { approvalText, readToolRequest, WorkflowToolRequest } from "./WorkflowToolRequest.js";
import { WorkflowChatApprovalTargets } from "./WorkflowChatApprovalTargets.js";

const empty: WorkflowAttention[] = [];
const path = "/api/projects/attention";
const cardId = (item: WorkflowAttention) => JSON.stringify([item.conversationId, item.botId, item.messageId, item.version]);
const queueId = (item: WorkflowAttention) => cardId(item) + (item.review?.state === "pending" ? ":bot" : ":human");
const bounded = (signal: AbortSignal) => anySignal([signal, timeoutSignal(12000)]);

function ordered(previous: WorkflowAttention[], incoming: WorkflowAttention[]) {
  const latest = new Map<string, WorkflowAttention>();
  for (const item of incoming) {
    const existing = latest.get(item.messageId);
    if (!existing || (existing.version ?? -1) < (item.version ?? -1)) latest.set(item.messageId, item);
  }
  const kept: WorkflowAttention[] = [];
  for (const item of previous) {
    const next = latest.get(item.messageId);
    if (next && cardId(item) === cardId(next)) {
      kept.push(next);
      latest.delete(item.messageId);
    }
  }
  return kept.concat([...latest.values()]);
}

class AttentionMonitor {
  readonly queue = new ApprovalQueue();
  private listeners = new Set<() => void>();
  private items = empty;
  private timer?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private failures = 0;
  private retired = new Map<string, string | undefined>();
  private sending = new Set<string>();

  constructor(readonly connection: HubConnection, readonly owner?: string) {}

  snapshot = () => this.items;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.timer = setTimeout(this.poll, 0);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      clearTimeout(this.timer);
      this.request?.abort();
      this.items = empty;
      this.failures = 0;
    };
  };

  private publish(items: WorkflowAttention[]) {
    if (JSON.stringify(items) === JSON.stringify(this.items)) return;
    this.items = items;
    this.listeners.forEach(notify => notify());
  }

  private async reconcile(incoming: WorkflowAttention[], signal: AbortSignal) {
    const live = new Map(incoming.map(item => [cardId(item), item]));
    const waiting = [...this.retired].filter(([id, action]) => action && live.has(id));
    if (waiting.length) {
      const outbox = await this.connection.cache.outbox().catch(() => undefined);
      if (signal.aborted) return;
      if (outbox) for (const [id, action] of waiting) {
        const entry = outbox.find(item => item.id === action);
        const item = live.get(id)!;
        const decision = item.cardDecision;
        const failed = !entry && !item.reconciling && decision?.actor === "human" && decision.receiptOutcome === "failed"
          && decision.messageId === item.messageId && decision.version === item.version && decision.clientActionId === action;
        if (failed || (entry?.error && !isUnavailableCardAction(entry))) this.retired.delete(id);
        else if (entry?.error) this.retired.set(id, undefined);
      }
    }
    for (const id of this.retired.keys()) if (!live.has(id)) this.retired.delete(id);
    const items = ordered(this.items, incoming).filter(item => !this.retired.has(cardId(item)));
    this.queue.retain(new Set(items.map(queueId)));
    this.publish(items);
  }

  private poll = async () => {
    const controller = this.request = new AbortController();
    const signal = bounded(controller.signal);
    let delay = 3500;
    try {
      const next = workflowAttentionSchema.parse(await this.connection.http(path, { signal }));
      if (signal.aborted || this.owner !== this.connection.state.user?.id) return;
      await this.reconcile(next, signal);
      this.failures = 0;
      if (next.length) delay = 1800;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HubHttpError && [401, 403, 404].includes(error.status)) this.publish(empty);
      delay = Math.min(30000, 3500 * 2 ** this.failures++);
    } finally {
      if (!controller.signal.aborted && this.listeners.size) this.timer = setTimeout(this.poll, delay);
    }
  };

  retire(item: WorkflowAttention, action?: string) {
    const id = cardId(item);
    this.retired.set(id, action);
    this.publish(this.items.filter(entry => cardId(entry) !== id));
  }

  async submit(item: WorkflowAttention, actionId: string) {
    const id = cardId(item);
    if (this.sending.has(id) || this.retired.has(id) || this.connection.isReadOnly || this.owner !== this.connection.state.user?.id) return false;
    this.sending.add(id);
    const clientActionId = "action_" + crypto.randomUUID();
    try {
      await this.connection.send({ v: 1, type: "interaction.submit", conversationId: item.conversationId,
        messageId: item.messageId, messageVersion: item.version, actionId, values: {}, clientActionId });
      this.retire(item, clientActionId);
      return true;
    } finally { this.sending.delete(id); }
  }
}

const monitors = new WeakMap<HubConnection, AttentionMonitor>();
function monitor(connection: HubConnection) {
  const owner = connection.state.user?.id;
  let shared = monitors.get(connection);
  if (!shared || shared.owner !== owner) {
    shared = new AttentionMonitor(connection, owner);
    monitors.set(connection, shared);
  }
  return shared;
}
const idle = () => () => {};
const noItems = () => empty;
export function useWorkflowAttention(connection: HubConnection, enabled: boolean) {
  const shared = enabled ? monitor(connection) : undefined;
  return useSyncExternalStore(shared?.subscribe ?? idle, shared?.snapshot ?? noItems);
}

async function original(shared: AttentionMonitor, item: WorkflowAttention, signal: AbortSignal) {
  try {
    const card = await shared.connection.http<Message>(`${path}/${encodeURIComponent(item.messageId)}`, { signal: bounded(signal) });
    if (signal.aborted) return;
    if (card.id === item.messageId && card.authorId === item.botId && card.conversationId === item.conversationId
      && card.authorType === "bot" && !card.historyContext && !card.forwardedFrom && card.status !== "deleted" && card.status !== "error"
      && (item.version === undefined || card.version === item.version)) return card;
  } catch (error) {
    if (signal.aborted) return;
    if (!(error instanceof HubHttpError && error.code === "project_approval_stale")) throw error;
  }
  shared.retire(item);
}

const cardAdvice = { pending: "正在审核，你可以接管", allow: "建议允许本次", deny: "建议拒绝", escalate: "请人工判断" };
const gateAdvice = { pending: "正在审核，你可以接管", allow: "建议批准派发", deny: "建议拒绝派发", escalate: "请人工判断" };

export function WorkflowReviewNote({ review, gate = false, resolved }: {
  review: NonNullable<WorkflowAttention["review"]>; gate?: boolean; resolved?: "approved" | "denied";
}) {
  if (review.retired) return null;
  const status = resolved === "approved" ? "已自动批准派发" : resolved === "denied" ? "已拒绝此节点" : (gate ? gateAdvice : cardAdvice)[review.state];
  return <div className="wf-approval-review" data-state={review.state}>
    <strong>审批 Bot · {approvalText(review.bot)} · {status}</strong>
    {review.reason && <div>{approvalText(review.reason)}</div>}
  </div>;
}

type RequestProps = {
  item: WorkflowAttention; shared: AttentionMonitor; open: (id: string) => void;
  close: () => void; later: () => void; count: number;
};

function Request({ item, shared, open, close, ...controls }: RequestProps) {
  const [card, setCard] = useState<Message>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const request = useRef<AbortController | null>(null);
  const id = cardId(item);
  useLayoutEffect(() => {
    const controller = request.current = new AbortController();
    const { signal } = controller;
    setNotice("");
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const message = await original(shared, item, signal);
        if (message && !signal.aborted) setCard(message);
      } catch {
        if (!signal.aborted) setNotice("未能核对原卡，请刷新或查看原对话。");
      }
    });
    return () => controller.abort();
  }, [shared, id, attempt]);

  const details = useMemo(() => readToolRequest(card), [card]);
  const actions = {
    deny: findApprovalAllowAction(card, "deny"),
    allow_once: details && !details.warning ? findApprovalAllowAction(card) : undefined,
  };
  const respond = async (decision: "allow_once" | "deny") => {
    const signal = request.current?.signal;
    if (busy || !signal || signal.aborted || shared.connection.isReadOnly || !card || !actions[decision]) return;
    setBusy(true);
    try {
      const fresh = await original(shared, item, signal);
      if (signal.aborted || !fresh) return;
      const actionId = findApprovalAllowAction(fresh, decision);
      if (!actionId || actionId !== actions[decision] || fresh.version !== card.version
        || JSON.stringify(fresh.blocks) !== JSON.stringify(card.blocks)) {
        setCard(undefined);
        setNotice("请求已变更，请刷新并重新核对。");
      } else if (!await shared.submit(item, actionId) && !signal.aborted) {
        setNotice("请等待当前操作确认，或查看原对话。");
      }
    } catch {
      if (signal.aborted) return;
      setCard(undefined);
      setNotice("操作未确认，请刷新或查看原对话。");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const review = item.review && !item.review.retired ? item.review : undefined;
  const reconciling = Boolean(item.reconciling);
  const warning = notice || details?.warning || (card && !details ? "无法核对完整请求，暂不能允许。请刷新或查看原对话。" : "");
  return <WorkflowApprovalDialog {...controls} inbox close={close} title="工作流待处理" busy={busy} actions={<>
    <button type="button" disabled={busy} onClick={() => { close(); open(item.conversationId); }}>原对话</button>
    {!reconciling && (["deny", "allow_once"] as const).map(decision => actions[decision] && <button type="button" key={decision}
      className={decision === "deny" ? "wf-deny" : "wf-allow"} disabled={busy || shared.connection.isReadOnly}
      onClick={() => void respond(decision)}>{decision === "deny" ? "拒绝" : "允许本次"}</button>)}
  </>}>
    <div className="wf-approval-path">{approvalText(item.project)} / {approvalText(item.flow)} #{item.flowId.slice(-6)} / {approvalText(item.node)} · {approvalText(item.bot)}</div>
    {details && <WorkflowToolRequest request={details}/>}
    {reconciling && <div role="status">{t("正在等待执行端回执，暂缓重复提交。")}</div>}
    {busy ? <div role="status">正在提交…</div>
      : warning ? <div role="status">{warning} <button type="button" onClick={() => { setCard(undefined); setAttempt(value => value + 1); }}>刷新</button></div>
      : !card ? <div role="status">正在核对原卡…</div>
      : !reconciling && !actions.allow_once && !actions.deny && <div role="status">请在原对话中处理此请求。</div>}
    {card && review && <WorkflowReviewNote review={review}/>}
    {item.cardDecision && <div className="wf-card-audit">{item.cardDecision.actor === "human" ? t("本人操作") : t("自动审批")} · {item.cardDecision.receiptOutcome}</div>}
  </WorkflowApprovalDialog>;
}

export function WorkflowChatApproval({ connection, project, flow, gate, attention }: {
  connection: HubConnection; project: Project; flow: ProjectFlow; gate: { nodeId: string; round: number }; attention: WorkflowAttention[];
}) {
  const [choice, choose] = useState<{ approve: boolean; digest: string }>();
  const index = flow.graph?.nodes.findIndex(node => node.id === gate.nodeId) ?? -1;
  const node = flow.graph?.nodes[index];
  const current = flow.progress?.[index];
  const progress = current?.round === gate.round ? current : current?.history?.find(entry => entry.round === gate.round);
  if (!node || !progress) return <span role="status">{t("审批已结束")}</span>;
  const pending = !project.archived && !flow.supersededBy && !flow.finishedAt && current === progress && current.state === "approval"
    && (flow.state === "ready" || flow.state === "queued" || (flow.state === "paused" && (flow.issue === "approval_required" || flow.issue === "approval_rejected")));
  const item = pending ? attention.find(entry => entry.projectId === project.id && entry.conversationId === project.conversationId
    && entry.flowId === flow.id && entry.dispatch?.nodeId === gate.nodeId && entry.dispatch.round === gate.round
    && entry.botId === node.botId && (!entry.dispatch.botId || entry.dispatch.botId === entry.botId) && entry.version === gate.round) : undefined;
  const envelope = item?.dispatch;
  const review = item?.review ?? progress.gateReview;
  const decision = progress.decidedBy;
  const worker = item?.bot ?? project.workers?.find(bot => bot.id === node.botId)?.name ?? project.name;
  const digest = connection.state.user?.role === "owner" && !connection.isReadOnly && review?.state !== "pending"
    && envelope?.envelopeDigest && /^[0-9a-f]{64}$/.test(envelope.envelopeDigest) ? envelope.envelopeDigest : undefined;
  const summary = approvalText(envelope?.instruction || envelope?.goal || flow.steps?.[index] || flow.goal || "");
  const close = () => choose(undefined);
  const status = pending ? t("待你审批") : !decision ? t("审批已结束") : decision.action === "approve"
    ? t("已批准 · {0}", decision.kind === "human" ? t("所有者") : approvalText(decision.bot ?? t("审批 Bot"))) : t("已拒绝");
  return <section className="wf-chat-gate" aria-label={t("派发前审批")}>
    <header><strong>{approvalText(node.title)}</strong><span role="status" data-outcome={pending ? "pending" : decision?.action}>{status}</span></header>
    <div className="wf-approval-path">{approvalText(flow.name)} · {approvalText(worker)}{envelope?.workerPermission && <> · {t("执行 Bot 权限：{0}", envelope.workerPermission)}</>}</div>
    <div>{summary.length > 240 ? summary.slice(0, 240) + "…" : summary}</div>
    <WorkflowChatApprovalTargets envelope={envelope} title={node.title}/>
    {review && !review.retired && <WorkflowReviewNote review={review} gate/>}
    {review?.retired && review.reason && <div className="wf-approval-path">{approvalText(review.bot)} · {approvalText(review.reason)}</div>}
    {item && digest && <footer>
      <button type="button" className="wf-deny" aria-haspopup="dialog" onClick={() => choose({ approve: false, digest })}>{t("拒绝")}</button>
      <button type="button" className="wf-allow" aria-haspopup="dialog" onClick={() => choose({ approve: true, digest })}>{t("批准")}</button>
    </footer>}
    {item && digest && choice?.digest === digest && <WorkflowDispatchApproval key={digest} item={item} connection={connection}
      initialDecision={choice.approve} close={close} later={close} count={1} retire={() => { close(); monitor(connection).retire(item); }}/>}
  </section>;
}

export function WorkflowInbox({ items, connection, open, embedded = false }: {
  items: WorkflowAttention[]; connection: HubConnection; open: (id: string) => void; embedded?: boolean;
}) {
  const shared = monitor(connection);
  if (!items.length) return null;
  const entries = items.map(item => ({ id: queueId(item), value: item, manualOnly: item.review?.state === "pending" }));
  return <WorkflowApprovalQueue key={shared.owner} entries={entries} queue={shared.queue} embedded={embedded}
    label={entries.every(entry => entry.manualOnly) ? "Bot 审核中 · 接管" : "工作流待处理"}>
    {(item, controls) => item.dispatch
      ? <WorkflowDispatchApproval {...controls} item={item} connection={connection} retire={() => shared.retire(item)}/>
      : <Request {...controls} item={item} open={open} shared={shared}/>}
  </WorkflowApprovalQueue>;
}
