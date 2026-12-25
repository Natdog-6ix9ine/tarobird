import { useCallback, useEffect, useRef, useState } from "react";
import { projectRolesStateSchema, type ProjectRolesCommand, type ProjectRolesState } from "../../../src/client-protocol/project-roles.js";
import type { HubConnection } from "../connection.js";

type WithoutRevision<T> = T extends unknown ? Omit<T, "revision"> : never;
export type ProjectRolesChange = WithoutRevision<ProjectRolesCommand>;

/** Post defaults, project tweaks and their history on one Host. Reads again while a Bot still waits for its new settings. */
export function useProjectRoles(connection: HubConnection, enabled = true) {
  const [state, setState] = useState<ProjectRolesState>();
  const [failed, setFailed] = useState(false);
  const latest = useRef<ProjectRolesState | undefined>(undefined);
  const accept = useCallback((value: unknown) => {
    const next = projectRolesStateSchema.parse(value);
    // A slow read must not replace the reply to a later write.
    if (latest.current && next.revision < latest.current.revision) return latest.current;
    latest.current = next; setState(next); setFailed(false);
    return next;
  }, []);
  const refresh = useCallback(async () => {
    try { accept(await connection.http("/api/project-roles")); } catch { setFailed(true); }
  }, [accept, connection]);
  const online = connection.state.status === "online";
  useEffect(() => { latest.current = undefined; setState(undefined); setFailed(false); }, [connection]);
  useEffect(() => { if (enabled && online) void refresh(); }, [enabled, online, refresh]);
  const waiting = !!state?.projects.some(project => Object.values(project.posts).some(post => post.waiting));
  useEffect(() => {
    if (!enabled || !online || !waiting) return;
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [enabled, online, refresh, waiting]);
  /** Rejects with the Host's error; the caller shows it. */
  const change = useCallback(async (command: ProjectRolesChange) => {
    const revision = latest.current?.revision ?? 0;
    return accept(await connection.http("/api/project-roles", { method: "POST", body: JSON.stringify({ ...command, revision }) }));
  }, [accept, connection]);
  return { state, failed, refresh, change };
}
export type ProjectRolesCenter = ReturnType<typeof useProjectRoles>;
