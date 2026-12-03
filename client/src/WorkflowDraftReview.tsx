import { useRef, useState } from "react";
import type { AgentBusWorkspace } from "../../src/client-protocol/agent-bus.js";
import { agentBusWritableConfigSchema } from "../../src/client-protocol/agent-bus.js";
import { createBotSchema } from "../../src/client-protocol/bots.js";
import { workflowDraftSchema, type WorkflowDraft } from "../../src/client-protocol/workflow-draft.js";
import { CreationDialog } from "./CreationDialog.js";
import { refreshAgentBuses } from "./AgentBusList.js";
import type { Bot, HubConnection } from "./connection.js";

export function workflowDraftPrompt(bots: Bot[]) {
  const names = bots.map(bot => ({ botId: bot.id, name: bot.name, engine: bot.engine }));
  return ["请根据以下目标设计一个同主机 Agent Bus 工作流草案。优先复用下列现有 Bot，只有缺角色才建议新建。不要创建或运行任何资源。",
    "输出一个 tarobird-workflow 代码块，内容为 JSON：{name, mode, coordinator:{botId}, members:[{bot:{botId}, instruction}]}。",
    "新成员可用 bot:{newBot:{name,engine,model,effort}}；model 和 effort 可留空字符串表示默认。mode 为 chain、fan、verify、crew；verify 需要 1 个成员，crew 需要 4 个。",
    "已有 Bot：" + JSON.stringify(names), "", "工作流目标："].join("\n");
}

export function WorkflowDraftReview({ connection, bots, draft, close }: { connection: HubConnection; bots: Bot[]; draft: WorkflowDraft; close: () => void }) {
  const [text, setText] = useState(() => JSON.stringify(draft, null, 2));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<AgentBusWorkspace>();
  const [created, setCreated] = useState<Record<number, string>>({});
  const attempt = useRef<{ key: string; draft: WorkflowDraft }>(undefined);
  const locked = useRef(false);
  const parsed = (() => { try { return workflowDraftSchema.parse(JSON.parse(text)); } catch { return undefined; } })();
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const available = !!parsed && byId.has(parsed.coordinator.botId) && parsed.members.every(({ bot }) => "newBot" in bot || byId.has(bot.botId));
  const confirm = async () => {
    if (locked.current || !parsed || !available || connection.isReadOnly || connection.state.user?.role !== "owner") return;
    locked.current = true;
    setBusy(true); setError("");
    attempt.current ??= { key: "wf_" + crypto.randomUUID(), draft: parsed };
    const { key, draft: verified } = attempt.current;
    try {
      const inputs = verified.members.map(({ bot }, index) => "newBot" in bot ? createBotSchema.parse({ requestId: key + "_" + index, workspace: "", ...bot.newBot }) : undefined);
      if (inputs.some(input => input?.capabilityIds?.length && input.engine !== "codex")) throw Error("Unsupported engine for selected capabilities");
      const members = [];
      for (const [index, member] of verified.members.entries()) {
        const input = inputs[index];
        const botId = "botId" in member.bot ? member.bot.botId : created[index] ?? (await connection.createBot(input!)).id;
        if (input) setCreated(previous => ({ ...previous, [index]: botId }));
        members.push({ botId, instruction: member.instruction });
      }
      const config = agentBusWritableConfigSchema.parse({ name: verified.name, mode: verified.mode, coordinator: verified.coordinator, members });
      const workspace = await connection.http<AgentBusWorkspace>("/api/agent-buses", { method: "POST", body: JSON.stringify({ requestId: key, config }) });
      setSaved(workspace); refreshAgentBuses();
    } catch { setError("未能保存工作流。重试将继续同一次请求；已创建的 Bot 不会自动删除。"); }
    finally { locked.current = false; setBusy(false); }
  };
  return <CreationDialog title="工作流草案" close={close} busy={busy} className="conversation-creation">
    {saved ? <p role="status">已保存 Agent Bus「{saved.name}」，未自动运行。</p> : <form onSubmit={event => { event.preventDefault(); void confirm(); }}>
      <p>将在当前主机上保存 Agent Bus。只有点确认才会创建缺失的 Bot，保存后不会自动运行。</p>
      <label>草案 JSON<textarea value={text} onChange={event => setText(event.target.value)} disabled={busy || !!attempt.current} rows={12} aria-label="草案 JSON" maxLength={48000}/></label>
      {parsed && <ul><li>协调者：{byId.get(parsed.coordinator.botId)?.name ?? parsed.coordinator.botId}</li>{parsed.members.map(({ bot }, index) => <li key={index}>{"newBot" in bot ? (created[index] ? "已创建：" : "新建：") + bot.newBot.name + " · " + bot.newBot.engine : "复用：" + (byId.get(bot.botId)?.name ?? bot.botId)}</li>)}</ul>}
      {!available && <p role="alert">请检查格式和当前主机上的 Bot。</p>}
      {error && <p role="alert">{error}</p>}
      <button className="primary full" disabled={!available || busy}>{attempt.current ? "重试保存" : "确认并保存"}</button>
    </form>}
  </CreationDialog>;
}
