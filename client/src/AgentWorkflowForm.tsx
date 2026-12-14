import { useEffect, useId, useRef, useState } from "react";
import { agentWorkflowConfigSchema, agentWorkflowStateSchema, type AgentHandoffPeer, type AgentWorkflowConfig, type AgentWorkflowCommand, type AgentWorkflowState } from "../../src/client-protocol/agent-handoff.js";
import type { Bot, HubConnection } from "./connection.js";
import type { ClientFrame } from "../../src/client-protocol/index.js";
import type { NetworkWorkflowDraft } from "../../src/client-protocol/workflow-draft.js";
import type { BotDraft } from "../../src/client-protocol/bot-draft.js";
import { refreshAgentBuses } from "./AgentBusList.js";
import { NewBot } from "./NewBot.js";
import { t } from "./i18n.js";

const emptyStep = () => ({ targetHostId: "", targetBotId: "", instruction: "" });
const targetKey = (hostId: string, botId: string) => hostId && botId ? `${hostId}:${botId}` : "";

export function AgentWorkflowForm({ connection, conversationId, draft, bots, sourceBotId, choices, reading, directoryError, refresh, initialText, onBusy }: {
  connection: HubConnection; conversationId?: string; bots: Pick<Bot, "id" | "name">[]; sourceBotId?: string; choices: AgentHandoffPeer[];
  draft?: NetworkWorkflowDraft;
  reading: boolean; directoryError: boolean; refresh: () => void; initialText: string; onBusy: (busy: boolean) => void;
}) {
  const form = useId();
  const unified = connection.workflowDirectoryAvailable;
  const routeFor = (id: string) => `/api/conversations/${encodeURIComponent(id)}/agent-handoff/workflow`;
  const [createdId, setCreatedId] = useState<string>();
  const createRequest = useRef<Extract<ClientFrame, { type: "conversation.create" }> | undefined>(undefined);
  const route = conversationId || createdId ? routeFor((conversationId ?? createdId)!) : undefined;
  const [config, setConfig] = useState<AgentWorkflowConfig>(() => ({ sourceBotId: sourceBotId ?? "", name: draft?.name ?? "", steps: draft?.steps.map(({ bot, instruction }) => bot && "hostId" in bot ? { targetHostId: bot.hostId, targetBotId: bot.botId, instruction } : { ...emptyStep(), instruction }) ?? [emptyStep(), emptyStep()] }));
  const [suggestions, setSuggestions] = useState<(BotDraft | undefined)[]>(() => draft?.steps.map(({ bot }) => bot && "newBot" in bot ? bot.newBot : undefined) ?? []);
  const [creatingStep, setCreatingStep] = useState<number>();
  const [state, setState] = useState<AgentWorkflowState | undefined>(() => conversationId ? undefined : {});
  const [text, setText] = useState(initialText), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const run = state?.run;
  const active = run?.state === "ready" || run?.state === "queued";
  const locked = active || run?.state === "paused" || busy || !state;
  const effectiveConfig = config.sourceBotId ? config : { ...config, sourceBotId: sourceBotId ?? bots[0]?.id ?? "" };
  const dirty = JSON.stringify(effectiveConfig) !== JSON.stringify(state?.config);
  const startRequest = useRef<{ requestId: string; text: string } | undefined>(undefined);
  const acting = useRef(false);

  useEffect(() => {
    if (!conversationId) return;
    const abort = new AbortController();
    void connection.http(routeFor(conversationId), { signal: abort.signal }).then(raw => {
      if (abort.signal.aborted) return;
      const next = agentWorkflowStateSchema.parse(raw);
      setState(next); if (next.config) setConfig(next.config);
    }).catch(() => { if (!abort.signal.aborted) setError(t("暂时无法读取工作流。")); });
    return () => abort.abort();
  }, [connection, conversationId, reload]);

  useEffect(() => {
    if (!active || !route) return;
    const abort = new AbortController();
    let loading = false;
    const timer = setInterval(() => {
      if (loading || acting.current) return;
      loading = true;
      void connection.http(route, { signal: abort.signal }).then(raw => {
        if (!abort.signal.aborted && !acting.current) setState(agentWorkflowStateSchema.parse(raw));
      }).catch(() => {}).finally(() => { loading = false; });
    }, 2000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [active, connection, route]);

  const submit = async (command: AgentWorkflowCommand) => {
    if (acting.current) return;
    acting.current = true; setBusy(true); onBusy(true); setError("");
    try {
      let destination = route;
      if (!destination && command.action === "save") {
        createRequest.current ??= { v: 1, type: "conversation.create", conversationType: "direct", botIds: [command.config.sourceBotId], title: command.config.name, clientActionId: `flow_${crypto.randomUUID()}` };
        const created = await connection.createConversation(createRequest.current);
        destination = routeFor(created.id);
        setCreatedId(created.id);
      }
      if (!destination) return;
      const result = agentWorkflowStateSchema.parse(await connection.http(destination, { method: "POST", body: JSON.stringify(command) }));
      setState(result);
      if (command.action === "save" && result.config) setConfig(result.config);
      if (command.action === "start") startRequest.current = undefined;
      refreshAgentBuses();
    } catch { setError(t("操作未确认。请检查连接，再重试原操作。")); }
    finally { acting.current = false; setBusy(false); onBusy(false); }
  };
  const start = () => {
    const request = startRequest.current ?? { requestId: `flow_${crypto.randomUUID()}`, text: text.trim() };
    if (!request.text || request.text.length > 16000) return;
    startRequest.current = request; void submit({ action: "start", ...request });
  };
  const recipients = unified ? choices : choices.filter(peer => !peer.local || peer.botId !== config.sourceBotId);
  const parsedConfig = agentWorkflowConfigSchema.safeParse(effectiveConfig);
  const canSave = !locked && !reading && !directoryError && !startRequest.current && dirty && parsedConfig.success && config.steps.every(step => recipients.some(peer => peer.hostId === step.targetHostId && peer.botId === step.targetBotId));
  const localHost = choices.find(peer => peer.local);
  const canCreate = unified && !!localHost && !connection.isReadOnly && connection.state.user?.role === "owner";
  const changeStep = (index: number, changes: Partial<AgentWorkflowConfig["steps"][number]>) => setConfig(prev => ({ ...prev, steps: prev.steps.map((step, at) => index === at ? { ...step, ...changes } : step) }));

  return <>
    <div className="delegation-scroll"><form className="delegation-form agent-workflow-form" id={form} onSubmit={event => { event.preventDefault(); if (canSave && parsedConfig.success) void submit({ action: "save", config: parsedConfig.data }); }}>
      <p className="muted">{t("按顺序运行。每一步会收到共同任务和上一步的文字回复，不会收到文件或聊天记录。")}</p>
      <label>{t("工作流名称")}<input value={config.name} maxLength={80} disabled={locked} onChange={event => setConfig(prev => ({ ...prev, name: event.target.value }))}/></label>
      {!unified && <label>{t("发起 Bot")}<select aria-label={t("发起 Bot")} value={config.sourceBotId} disabled={locked || !!createRequest.current} onChange={event => setConfig(prev => ({ ...prev, sourceBotId: event.target.value }))}><option value="" disabled>{t("选择 Bot")}</option>{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}</select></label>}
      {config.steps.map((step, index) => {
        const selected = targetKey(step.targetHostId, step.targetBotId);
        const label = t("第 {0} 步", index + 1);
        return <fieldset className="agent-workflow-step" key={index}><legend>{label}</legend>
          <div className="agent-workflow-participant"><label>{t(unified && index === 0 ? "发起 Bot" : "接收 Bot")}<select aria-label={unified && index === 0 ? t("发起 Bot") : label} value={selected} disabled={locked || reading} onChange={event => {
            const peer = recipients.find(current => targetKey(current.hostId, current.botId) === event.target.value);
            changeStep(index, { targetHostId: peer?.hostId ?? "", targetBotId: peer?.botId ?? "" });
          }}><option value="">{t("选择 Bot")}</option>{selected && !recipients.some(peer => selected === targetKey(peer.hostId, peer.botId)) && <option value={selected}>{step.targetBotId} · {t("不可用")}</option>}{recipients.map(peer => <option key={targetKey(peer.hostId, peer.botId)} value={targetKey(peer.hostId, peer.botId)}>{peer.name} · {peer.hostName}{!peer.online ? ` · ${t("离线")}` : ""}</option>)}</select></label>
          {canCreate && <button type="button" disabled={locked || reading} onClick={() => setCreatingStep(index)}>{suggestions[index] && !selected ? t("新建 Bot：{0}", suggestions[index].name) : t("新建 Bot")}</button>}</div>
          <label>{t("步骤说明")}<textarea rows={2} maxLength={2000} value={step.instruction} disabled={locked} onChange={event => changeStep(index, { instruction: event.target.value })}/></label>
          {config.steps.length > 2 && <button type="button" disabled={locked} onClick={() => { setConfig(prev => ({ ...prev, steps: prev.steps.filter((_, at) => at !== index) })); setSuggestions(prev => prev.filter((_, at) => at !== index)); }}>{t("移除步骤 {0}", index + 1)}</button>}
        </fieldset>;
      })}
      {!reading && directoryError && <p>{t("暂时无法读取网络 Bot。")} <button type="button" onClick={refresh}>{t("刷新 Bot 列表")}</button></p>}
      {config.steps.length < 5 && <button type="button" disabled={locked} onClick={() => setConfig(prev => ({ ...prev, steps: [...prev.steps, emptyStep()] }))}>{t("添加步骤")}</button>}
      <label>{t("共同任务")}<textarea rows={3} maxLength={16000} value={startRequest.current?.text ?? text} disabled={locked || !!startRequest.current} onChange={event => setText(event.target.value)}/></label>
      {run && <><p role="status">{run.state === "completed" ? t("工作流已完成") : run.state === "failed" ? run.issue === "stopped" ? t("已停止后续派发，已发送的任务不会撤回。") : t("没有收到可传递的正文，工作流已停止。") : run.state === "paused" ? run.issue === "step_timeout" ? t("这一步超过 12 小时没有回复，工作流已暂停。继续后会接着等待原任务，不会重新派发。") : t("工作流已暂停。检查设备连接和共享后，可继续原任务。") : t("正在运行第 {0} 步，共 {1} 步。", run.step + 1, run.config.steps.length)}</p>
        {run.result && <div className="delegation-result">{run.result}</div>}</>}
      {error && <p role="alert">{error} {!state && <button type="button" onClick={() => { setError(""); setReload(value => value + 1); }}>{t("重试")}</button>}</p>}
    </form></div>
    {creatingStep !== undefined && localHost && <NewBot connection={connection} selecting proposal={suggestions[creatingStep]} close={() => setCreatingStep(undefined)} chat={bot => {
      changeStep(creatingStep, { targetHostId: localHost.hostId, targetBotId: bot.id });
      setCreatingStep(undefined); refresh();
    }}/>}
    <div className="delegation-footer">
      {run && (active || run.state === "paused") ? <>
        {run.state === "paused" && <button type="button" className="primary" disabled={busy} onClick={() => void submit({ action: "resume", runId: run.id })}>{t("继续工作流")}</button>}
        <button type="button" disabled={busy} onClick={() => void submit({ action: "stop", runId: run.id })}>{t("停止后续派发")}</button>
      </> : <>
        <button type="submit" form={form} disabled={!canSave}>{t("保存工作流")}</button>
        <button type="button" className="primary" disabled={locked || !state?.config || dirty || !(startRequest.current?.text ?? text).trim()} onClick={start}>{t("运行工作流")}</button>
      </>}
    </div>
  </>;
}
