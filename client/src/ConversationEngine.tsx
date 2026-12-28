import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { conversationSchema, type Conversation } from "../../src/client-protocol/index.js";
import { conversationEngineChoicesSchema } from "../../src/client-protocol/conversation-engine.js";
import type { Bot, HubConnection } from "./connection.js";
import { PermissionControl } from "./PermissionControl.js";
import { t, useLocale } from "./i18n.js";
import { engineName } from "./EnginePicker.js";
import codexIcon from "./assets/model-brands/openai.svg";
import claudeIcon from "./assets/model-brands/claude.svg";
import deepseekIcon from "./assets/model-brands/deepseek.svg";
import geminiIcon from "./assets/model-brands/gemini.svg";
import kimiIcon from "./assets/model-brands/kimi.svg";
import ompIcon from "./assets/model-brands/omp.svg";
import "./conversation-engine.css";

export async function readConversationEngines(connection: HubConnection, botId: string, signal?: AbortSignal, workspace?: string) {
  const query = new URLSearchParams({ includeAll: "1", ...(workspace ? { workspace } : {}) });
  return conversationEngineChoicesSchema.parse(await connection.http(`/api/bots/${botId}/conversation-engines?${query}`, { signal })).engines;
}

const engineIcons = new Map([["codex", codexIcon], ["claude", claudeIcon], ["deepseek", deepseekIcon], ["antigravity", geminiIcon], ["kimi", kimiIcon], ["omp", ompIcon]]);

export function ConversationEngineBadge({ conversation, bot }: { conversation: Conversation; bot?: Bot }) {
  useLocale();
  const engine = conversation.execution?.engine ?? bot?.engine;
  if (conversation.type !== "direct" || !engine) return null;
  const model = conversation.execution?.model ?? (bot?.engine === engine ? bot?.model : undefined);
  const label = `${engineName(engine)} · ${model || t("引擎默认模型")}`;
  const icon = engineIcons.get(engine);
  return <span className="conversation-engine-badge" data-conversation-engine={engine} title={label} aria-label={label} role="img">{icon ? <img src={icon} alt=""/> : engineName(engine)}</span>;
}

export function ConversationModelControl({ connection, conversation, bot, editable, online = false, owner = false, fixedPermission = false, onChange }: { connection: HubConnection; conversation: Conversation; bot: Bot; editable: boolean; online?: boolean; owner?: boolean; /** The Host fixes what this Bot may do. */ fixedPermission?: boolean; onChange: (conversation: Conversation) => void }) {
  useLocale();
  const engine = conversation.execution?.engine;
  const model = conversation.execution?.model ?? "";
  const [choices, setChoices] = useState<{ id: string; label?: string }[]>([]);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    setReady(false); setError(false);
    if (!editable || !engine) return;
    const abort = new AbortController();
    void readConversationEngines(connection, bot.id, abort.signal, conversation.workspacePath).then(engines => {
      const selected = engines.find(choice => choice.id === engine);
      if (abort.signal.aborted || !selected) return;
      setChoices(selected.models); setReady(true);
    }).catch(() => { if (!abort.signal.aborted) setError(true); });
    return () => abort.abort();
  }, [connection, bot.id, editable, engine, conversation.workspacePath]);
  const update = async (next: string) => {
    setBusy(true); setError(false);
    try { onChange(conversationSchema.parse(await connection.http(`/api/conversations/${conversation.id}/model`, { method: "PUT", body: JSON.stringify({ model: next }) }))); }
    catch { setError(true); }
    finally { setBusy(false); }
  };
  return <span className="conversation-model-control">
    <ConversationEngineBadge conversation={conversation} bot={bot}/>
    <select aria-label={t("会话模型")} title={t("会话模型")} disabled={!ready || !editable || busy} value={model} onChange={event => void update(event.target.value)}>
      <option value="">{bot.engine === engine ? bot.model || t("跟随 Bot 默认模型") : t("引擎默认模型")}</option>
      {model && !choices.some(choice => choice.id === model) && <option value={model}>{model}</option>}
      {choices.filter(choice => choice.id).map(choice => <option key={choice.id} value={choice.id}>{choice.label ?? choice.id}</option>)}
    </select>
    {owner && engine && !fixedPermission && <PermissionControl connection={connection} bots={[bot]} engine={engine} lockEngine online={online} owner={owner} className="conversation-permission-trigger" label={t("调整权限")} summary={<><ShieldCheck size={13} aria-hidden="true"/><span>{t("权限")}</span></>}/>}
    {error && <span role="status" className="error-text">{t("会话模型不可用。")}</span>}
  </span>;
}
