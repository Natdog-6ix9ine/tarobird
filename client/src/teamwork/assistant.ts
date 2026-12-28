import { useEffect, useSyncExternalStore } from "react";
import { assistantStateSchema, type AssistantCommand, type AssistantState } from "../../../src/client-protocol/assistant.js";
import type { HubConnection } from "../connection.js";
import { HubHttpError } from "../http-error.js";

type Snapshot = {
  state?: AssistantState;
  failed: boolean;
  /** The device runs a version without an assistant. */
  unsupported: boolean;
};
const empty: Snapshot = { failed: false, unsupported: false };
const stores = new WeakMap<HubConnection, AssistantStore>();

/** One per connection, so the sidebar, the Bot page and the welcome page always agree. */
class AssistantStore {
  private snapshot = empty;
  private listeners = new Set<() => void>();
  private request?: AbortController;

  constructor(private connection: HubConnection, readonly owner: string) {}

  read = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) window.addEventListener("focus", this.refresh);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) window.removeEventListener("focus", this.refresh);
    };
  };

  private publish(snapshot: Snapshot) {
    if (this.owner !== this.connection.state.user?.id) return;
    this.snapshot = snapshot;
    this.listeners.forEach(listener => listener());
  }

  refresh = async () => {
    // Offline keeps the last state; it is read again on reconnect.
    if (this.connection.state.status !== "online") return;
    this.request?.abort();
    const { signal } = this.request = new AbortController();
    try {
      const state = assistantStateSchema.parse(await this.connection.http("/api/assistant", { signal }));
      if (!signal.aborted) this.publish({ state, failed: false, unsupported: false });
    } catch (reason) {
      if (signal.aborted || this.connection.state.status !== "online") return;
      const unsupported = reason instanceof HubHttpError && reason.status === 404;
      this.publish(unsupported ? { failed: false, unsupported } : { ...this.snapshot, failed: true });
    }
  };

  /** Rejects with the Host's error; the caller shows it. */
  command = async (command: AssistantCommand) => {
    const state = assistantStateSchema.parse(await this.connection.http("/api/assistant", { method: "POST", body: JSON.stringify(command) }));
    // A read that started before this write must not replace its reply.
    this.request?.abort();
    this.publish({ state, failed: false, unsupported: false });
    return state;
  };
}

const inactive = () => () => {};
const nothing = () => empty;

export function useAssistant(connection: HubConnection | undefined, enabled = true) {
  const owner = connection?.state.user?.id;
  let store = connection && enabled && owner ? stores.get(connection) : undefined;
  if (connection && enabled && owner && store?.owner !== owner) {
    store = new AssistantStore(connection, owner);
    stores.set(connection, store);
  }
  const snapshot = useSyncExternalStore(store?.subscribe ?? inactive, store?.read ?? nothing);
  const online = connection?.state.status === "online", waiting = !!snapshot.state?.waiting;
  useEffect(() => { if (online) void store?.refresh(); }, [store, online]);
  useEffect(() => {
    if (!online || !waiting) return;
    const timer = setInterval(() => void store?.refresh(), 5000);
    return () => clearInterval(timer);
  }, [store, online, waiting]);
  return { ...snapshot, store };
}
export type AssistantCenter = ReturnType<typeof useAssistant>;
