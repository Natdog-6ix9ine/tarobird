import { useEffect, useState } from "react";
import { agentHandoffDirectorySchema, type AgentHandoffPeer } from "../../src/client-protocol/agent-handoff.js";
import type { NetworkWorkflowDraft } from "../../src/client-protocol/workflow-draft.js";
import { AgentWorkflowForm } from "./AgentWorkflowForm.js";
import { CreationDialog } from "./CreationDialog.js";
import type { HubConnection } from "./connection.js";
import { t, useLocale } from "./i18n.js";

export function AgentWorkflowDialog({ connection, conversationId, draft, preferredSourceBotId, close }: { connection: HubConnection; conversationId?: string; draft?: NetworkWorkflowDraft; preferredSourceBotId?: string; close: () => void }) {
  useLocale();
  const [directory, setDirectory] = useState<AgentHandoffPeer[]>();
  const choices = directory ?? [];
  const [busy, setBusy] = useState(false), [reading, setReading] = useState(true), [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [members, setMembers] = useState<string[]>();
  useEffect(() => {
    if (!conversationId) return;
    let closed = false;
    void connection.cache.conversation(conversationId).then(item => { if (!closed) setMembers(item?.botIds); }).catch(() => {});
    return () => { closed = true; };
  }, [connection, conversationId]);
  useEffect(() => {
    const abort = new AbortController();
    setReading(true); setError(false);
    void connection.http("/api/agent-handoff/directory", { signal: abort.signal })
      .then(raw => { if (!abort.signal.aborted) setDirectory(agentHandoffDirectorySchema.parse(raw).bots); })
      .catch(() => { if (!abort.signal.aborted) { setDirectory(undefined); setError(true); } })
      .finally(() => { if (!abort.signal.aborted) setReading(false); });
    return () => abort.abort();
  }, [connection, refresh]);

  const sources = choices.filter(peer => peer.local && (!members || members.includes(peer.botId))).map(peer => ({ id: peer.botId, name: peer.name }));
  const sourceBotId = sources.find(bot => bot.id === preferredSourceBotId)?.id ?? sources[0]?.id;
  return <CreationDialog title={t(conversationId ? "工作流" : "新建工作流")} className="delegation-dialog" showHost={false} closeLabel={t("关闭")} close={close} busy={busy}>
    {directory || !reading || conversationId || draft ? <AgentWorkflowForm connection={connection} conversationId={conversationId} draft={draft} bots={sources} sourceBotId={sourceBotId} choices={choices} reading={reading} directoryError={error} refresh={() => setRefresh(value => value + 1)} initialText="" onBusy={setBusy}/> : <p role="status">{t("正在查找已共享的 Bot…")}</p>}
  </CreationDialog>;
}
