import { useEffect, useState } from "react";
import { botCapabilitiesSchema } from "../../src/client-protocol/capabilities.js";
import { isExplicitSkillName } from "../../src/runtime/explicit-skills.js";
import type { HubConnection } from "./connection.js";

export function useComposerSkills(connection: HubConnection, botId: string | undefined, open: boolean) {
  const [catalog, setCatalog] = useState<{ connection: HubConnection; botId: string; names: string[] }>();
  useEffect(() => {
    if (!botId || !open) return;
    let active = true;
    void connection.http("/api/bots/" + encodeURIComponent(botId) + "/capabilities").then(result => {
      const { entries } = botCapabilitiesSchema.parse(result);
      const names = [...new Set(entries.filter(entry => entry.kind === "skill" && entry.status !== "disabled" && isExplicitSkillName(entry.name)).map(entry => entry.name))].sort();
      if (active) setCatalog({ connection, botId, names });
    }).catch(() => { if (active) setCatalog({ connection, botId, names: [] }); });
    return () => { active = false; };
  }, [connection, botId, open]);
  return catalog && catalog.connection === connection && catalog.botId === botId ? catalog.names : undefined;
}
