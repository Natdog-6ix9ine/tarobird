import { useEffect, useState } from "react";
import { botCapabilitiesSchema } from "../../src/client-protocol/capabilities.js";
import { explicitSkillNames } from "../../src/runtime/explicit-skills.js";
import type { HubConnection } from "./connection.js";
import { t, useLocale } from "./i18n.js";

export function ComposerSkills({ connection, botId, text, change }: { connection: HubConnection; botId: string; text: string; change: (text: string) => void }) {
  useLocale();
  const [names, setNames] = useState<string[]>([]);
  const query = /(?:^|\s)\$([a-z0-9_-]*)$/.exec(text);
  const [forceOpen, setForceOpen] = useState(false);
  const open = !!query || forceOpen;
  useEffect(() => {
    if (!open) return;
    let active = true;
    void connection.http(`/api/bots/${encodeURIComponent(botId)}/capabilities`).then(value => {
      const { entries } = botCapabilitiesSchema.parse(value);
      if (active) setNames([...new Set(entries.filter(entry => entry.kind === "skill" && entry.status !== "disabled").map(entry => entry.name))]);
    }).catch(() => { if (active) setNames([]); });
    return () => { active = false; };
  }, [connection, botId, open]);
  const picked = explicitSkillNames(text).filter(name => names.includes(name) && name !== query?.[1]);
  const matches = names.filter(name => name.startsWith(query?.[1] ?? "") && /^[a-z][a-z0-9_-]{0,79}$/.test(name)).slice(0, 12);
  return <div className="composer-skills">
    <button type="button" aria-expanded={open} onClick={() => setForceOpen(!forceOpen)}>Skills</button>
    {picked.map(name => <span className="workspace-chip" key={name}>${name}</span>)}
    {open && matches.map(name => <button type="button" className="workspace-chip" key={name} onClick={() => {
      const prefix = query ? text.slice(0, text.length - (query[1]?.length ?? 0) - 1) : text + (text.length && !/\s$/.test(text) ? " " : "");
      setForceOpen(false);
      change(prefix + "$" + name + " ");
    }}>${name}</button>)}
    {open && !matches.length && <span className="muted">{t("没有匹配的条目，试试调整筛选条件。")}</span>}
  </div>;
}
