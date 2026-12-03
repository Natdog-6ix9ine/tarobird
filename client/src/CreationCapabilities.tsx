import { useEffect, useState } from "react";
import { botCapabilitiesSchema, type BotCapability } from "../../src/client-protocol/capabilities.js";
import { t } from "./i18n.js";
import type { HubConnection } from "./connection.js";

export function CreationCapabilities({ connection, ids, change }: { connection: HubConnection; ids: string[]; change: (ids: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<BotCapability[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    void connection.http("/api/bots/creation-capabilities").then(value => {
      const available = botCapabilitiesSchema.parse(value).entries.filter(entry => entry.status !== "disabled" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(entry.name));
      if (active) { setEntries(available); setFailed(false); }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [connection, open]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}><summary>Skills &amp; MCP{ids.length ? " · " + ids.length : ""}</summary>
    {failed ? <p role="alert">{t("暂时无法读取可用引擎，请重试。")}</p> : entries?.length === 0 ? <p>{t("没有匹配的条目，试试调整筛选条件。")}</p> : null}
    {entries?.map(entry => <label key={entry.id} className="bot-option"><input type="checkbox" checked={ids.includes(entry.id)} disabled={!ids.includes(entry.id) && ids.length >= 64} onChange={event => change(event.target.checked ? [...ids, entry.id] : ids.filter(id => id !== entry.id))}/><span>{entry.kind === "skill" ? "Skill" : "MCP"} · {entry.name}</span><small className="muted">{entry.source}</small></label>)}
  </details>;
}
