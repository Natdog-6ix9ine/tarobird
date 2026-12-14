import { useEffect, useId, useRef, useState } from "react";
import { agentHandoffDirectorySchema, agentHandoffReceiptSchema, agentHandoffResultSchema, agentHandoffSendSchema, type AgentHandoffPeer, type AgentHandoffResult, type AgentHandoffSend } from "../../src/client-protocol/agent-handoff.js";
import { CreationDialog } from "./CreationDialog.js";
import { AgentWorkflowForm } from "./AgentWorkflowForm.js";
import type { Bot, HubConnection } from "./connection.js";
import { t, useLocale } from "./i18n.js";
import { HubHttpError, transientUploadError } from "./http-error.js";

const peerKey = (peer: Pick<AgentHandoffPeer, "hostId" | "botId">) => `${peer.hostId}:${peer.botId}`;
type Receipt = ReturnType<typeof agentHandoffReceiptSchema.parse>;
const recoverHandoff = (key: string) => {
  try {
    const raw = JSON.parse(sessionStorage.getItem(key) ?? "null");
    const input = agentHandoffSendSchema.parse(raw?.input);
    const receipt = agentHandoffReceiptSchema.safeParse(raw?.receipt);
    return { input, receipt: receipt.success && receipt.data.requestId === input.requestId ? receipt.data : undefined };
  } catch { return undefined; }
};

/** A refusal the Host gave before accepting the task: nothing was queued, so
 * the user may change the target or text and send it as a new task. */
function definiteRefusal(cause: unknown): boolean {
  if (!(cause instanceof HubHttpError) || transientUploadError(cause)) return false;
  return cause.status >= 400 && cause.status < 500;
}

function failure(cause: unknown, sending: boolean): string {
  const code = cause instanceof Error ? cause.message : "";
  if (/bot_message_peer_revoked|bot_message_forbidden|workspace_host_not_sharing|conversation_forbidden|agent_handoff_source_unavailable|owner_required/.test(code)) return t("目前不能向此 Bot 派发，请检查设备共享和对话权限。");
  if (/bot_message_request_conflict/.test(code)) return t("原任务内容已变更，请恢复原内容后再试。");
  return sending ? t("尚未确认接收。可以重试原任务，不会另发一份。") : t("暂时查不到结果；不会重新派发任务。");
}

export function AgentHandoffDialog({ connection, conversationId, bots, initialBot, prompt, changePrompt, unified, back, close }: {
  connection: HubConnection; conversationId: string; bots: Bot[]; initialBot?: string;
  prompt: string; changePrompt: (text: string) => void; unified: boolean; back?: () => void; close: () => void;
}) {
  useLocale(); const form = useId();
  const storageKey = `tarobird.handoff:${connection.identity.hubPublicKey}:${connection.state.user?.id}:${conversationId}`;
  const [restored] = useState(() => recoverHandoff(storageKey));
  const [origin, setOrigin] = useState(restored?.input.sourceBotId ?? initialBot ?? bots[0]?.id ?? "");
  const [choices, setChoices] = useState<AgentHandoffPeer[]>([]), [target, setTarget] = useState(() => restored ? peerKey({ hostId: restored.input.targetHostId, botId: restored.input.targetBotId }) : "");
  const [reading, setReading] = useState(true), [directoryError, setDirectoryError] = useState(false);
  const [workflow, setWorkflow] = useState(false), [workflowBusy, setWorkflowBusy] = useState(false);
  const [refresh, setRefresh] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [queued, setQueued] = useState<Receipt | undefined>(restored?.receipt);
  const [result, setResult] = useState<AgentHandoffResult>();
  const pending = useRef<AgentHandoffSend | undefined>(restored?.input);
  const inFlight = useRef(false);
  const save = (input: AgentHandoffSend, receipt?: Receipt) => {
    try { sessionStorage.setItem(storageKey, JSON.stringify({ input, receipt })); } catch {}
  };
  const reset = () => {
    pending.current = undefined;
    try { sessionStorage.removeItem(storageKey); } catch {}
    setQueued(undefined); setResult(undefined); setTarget(""); setError("");
  };
  // Keep the chosen target and text so the user can adjust and send again.
  const discardPending = () => {
    const text = pending.current?.text;
    pending.current = undefined;
    try { sessionStorage.removeItem(storageKey); } catch {}
    if (text !== undefined && text !== prompt) changePrompt(text);
  };

  useEffect(() => {
    const controller = new AbortController();
    setReading(true); setDirectoryError(false);
    void connection.http(`/api/conversations/${conversationId}/agent-handoff/directory${unified ? "?scope=all" : ""}`, { signal: controller.signal })
      .then(raw => { if (!controller.signal.aborted) setChoices(agentHandoffDirectorySchema.parse(raw).bots); })
      .catch(() => { if (!controller.signal.aborted) setDirectoryError(true); })
      .finally(() => { if (!controller.signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [connection, conversationId, refresh, unified]);

  const sourceBotId = bots.some(bot => bot.id === origin) ? origin : bots[0]?.id;
  const recipients = choices.filter(peer => !peer.local || peer.botId !== sourceBotId);
  const selected = recipients.find(peer => peerKey(peer) === target);
  const input = pending.current ?? { sourceBotId, targetHostId: selected?.hostId, targetBotId: selected?.botId, text: prompt.trim(), requestId: "handoff_preview" };
  const valid = agentHandoffSendSchema.safeParse(input).success;
  const request = async (sending: boolean) => {
    if (inFlight.current || (sending ? !valid || !!queued : !queued || !pending.current)) return;
    inFlight.current = true; setBusy(true); setError("");
    try {
      const route = `/api/conversations/${conversationId}/agent-handoff/${sending ? "send" : "wait"}`;
      if (sending) {
        const operation = pending.current ?? agentHandoffSendSchema.parse({ ...input, requestId: `handoff_${crypto.randomUUID()}` });
        pending.current = operation;
        save(operation);
        const response = await connection.http(route, { method: "POST", body: JSON.stringify(operation) });
        const receipt = agentHandoffReceiptSchema.parse(response);
        save(operation, receipt); setQueued(receipt);
      } else {
        const operation = pending.current!;
        const response = await connection.http(route, { method: "POST", body: JSON.stringify({ sourceBotId: operation.sourceBotId, requestId: operation.requestId }) });
        setResult(agentHandoffResultSchema.parse(response));
      }
    } catch (cause) {
      if (sending && definiteRefusal(cause)) discardPending();
      setError(failure(cause, sending));
    }
    finally { inFlight.current = false; setBusy(false); }
  };

  return <CreationDialog title={t(unified ? "发起协作" : "跨设备派发")} className="delegation-dialog" showHost={false} busy={busy || workflowBusy} close={close} closeLabel={t("关闭协作操作")}>
    {unified && <div className="delegation-modes" aria-label={t("协作方式")}><button type="button" aria-pressed={!workflow} disabled={busy || workflowBusy} onClick={() => setWorkflow(false)}>{t("单次派发")}</button><button type="button" aria-pressed={workflow} disabled={busy || workflowBusy} onClick={() => setWorkflow(true)}>{t("工作流")}</button></div>}
    {workflow ? <AgentWorkflowForm connection={connection} conversationId={conversationId} bots={bots} sourceBotId={sourceBotId} choices={choices} reading={reading} directoryError={directoryError} refresh={() => setRefresh(value => value + 1)} initialText={prompt} onBusy={setWorkflowBusy}/> : <>
    <div className="delegation-scroll"><form id={form} className="delegation-form" onSubmit={event => { event.preventDefault(); void request(!queued); }}>
      {!queued && <><label>{t("发起 Bot")}<select value={sourceBotId ?? ""} disabled={!!pending.current || busy} onChange={event => setOrigin(event.target.value)}>{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}</select></label>
        <label>{t("接收 Bot")}<select value={selected || pending.current ? target : ""} disabled={!!pending.current || busy || reading} onChange={event => setTarget(event.target.value)}><option value="">{t("选择 Bot")}</option>{!selected && pending.current && <option value={target}>{pending.current.targetBotId}</option>}{recipients.map(peer => <option key={peerKey(peer)} value={peerKey(peer)}>{peer.name} · {peer.local ? t("本机") : peer.hostName}{!peer.online ? ` · ${t("离线")}` : ""}</option>)}</select></label>
        {reading && <p role="status">{t("正在查找已共享的 Bot…")}</p>}
        {!reading && (directoryError || !recipients.length) && <p>{directoryError ? t("暂时无法读取网络 Bot。") : t(unified ? "没有可选的接收 Bot。请新建本机 Bot，或在同一网络共享另一台设备。" : "没有可用的跨设备 Bot，请先在同一网络共享设备。")}</p>}
        {!reading && !pending.current && <button type="button" onClick={() => setRefresh(n => n + 1)}>{t("刷新 Bot 列表")}</button>}
        <label>{t("协作任务")}<textarea rows={4} value={pending.current?.text ?? prompt} disabled={!!pending.current || busy} onChange={event => changePrompt(event.target.value)}/></label>
        <p className="muted">{t("只发送这段文字，不附带聊天历史、文件或工作目录。")}</p></>}
      {queued && <p role="status">{t("{0} 的设备已接收任务，不代表任务已完成。", queued.botName)}</p>}
      {!queued && pending.current && !busy && !error && <p role="status">{t("尚未确认接收。可以重试原任务，不会另发一份。")}</p>}
      {result && <><p role="status">{result.status === "completed" ? t("已收到回复") : result.status === "failed" ? t("任务失败") : result.status === "cancelled" ? t("任务已取消") : t("任务尚未结束")}</p>{result.text && <div className="delegation-result">{result.text}</div>}</>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </form></div>
    <div className="delegation-footer"><button form={form} className="primary full" type="submit" disabled={busy || !queued && !valid}>{queued ? t("查看任务结果") : pending.current ? t("重试原任务") : t("派发任务")}</button>{queued && <button type="button" disabled={busy} onClick={reset}>{t("派发另一项任务")}</button>}{!queued && pending.current && <button type="button" disabled={busy} onClick={() => { discardPending(); setError(""); setRefresh(value => value + 1); }}>{t("放弃并重新编辑")}</button>}{back && !pending.current && <button type="button" onClick={back}>{t("本机协作")}</button>}</div></>}
  </CreationDialog>;
}
