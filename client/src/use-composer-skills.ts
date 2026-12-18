import { useEffect, useMemo, useState } from "react";
import { botCapabilitiesSchema } from "../../src/client-protocol/capabilities.js";
import { selectableSkillNames } from "../../src/runtime/explicit-skills.js";
import type { HubConnection } from "./connection.js";

type Catalog = { expires: number; request?: Promise<string[]> };

export function useComposerSkills(connection: HubConnection, botId: string | undefined, engine: string | undefined, open: boolean, conversationId?: string, scope = conversationId) {
  const endpoint = botId && "/api/bots/" + encodeURIComponent(botId) + "/capabilities" + (conversationId ? "?conversationId=" + encodeURIComponent(conversationId) : "");
  const catalog = useMemo<Catalog>(() => ({ expires: 0 }), [connection, endpoint, engine, scope]);
  const [result, setResult] = useState<{ catalog: Catalog; names: string[] }>();
  useEffect(() => {
    if (!endpoint || !open) return;
    let active = true;
    if (!catalog.request || Date.now() >= catalog.expires) {
      catalog.expires = Infinity;
      catalog.request = connection.http(endpoint).then(value => {
        const capabilities = botCapabilitiesSchema.parse(value);
        if (capabilities.engine !== engine) { catalog.expires = 0; return []; }
        catalog.expires = Date.now() + 5000;
        return selectableSkillNames(capabilities);
      }).catch(() => { catalog.expires = 0; return []; });
    }
    void catalog.request.then(names => { if (active) setResult(previous => previous?.names === names ? previous : { catalog, names }); });
    return () => { active = false; };
  }, [connection, endpoint, engine, open, catalog]);
  return result?.catalog === catalog ? result.names : undefined;
}
