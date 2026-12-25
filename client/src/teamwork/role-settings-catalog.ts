import { useCallback, useSyncExternalStore } from "react";
import type { BotCatalog } from "../../../src/client-protocol/bots.js";
import type { ProjectPost } from "../../../src/client-protocol/project-roles.js";
import { projectRoleAllowsEngine } from "../../../src/client-protocol/projects.js";
import { deepSeekCatalogBlocked } from "../DeepSeekModelCatalog.js";
import type { HubConnection } from "../connection.js";
import { modelOptions, type ModelOption } from "../model-selection.js";

const CATALOG_PATH = "/api/bots/catalog?includePi=1&includeOmp=1";
/** A later visit reads the catalogue again after this time, so newly installed engines and models appear. */
const CATALOG_FRESH_MS = 60_000;

export type RoleCatalogStatus = "loading" | "ready" | "failed";
export type RoleCatalogSnapshot = { status: RoleCatalogStatus; catalog?: BotCatalog; retry: () => void };
type CatalogEntry = {
  snapshot: RoleCatalogSnapshot;
  listeners: Set<() => void>;
  loading: boolean;
  loadedAt: number;
};

/** One catalogue per connection, shared by every editor on the page. */
const entries = new WeakMap<HubConnection, CatalogEntry>();

function publish(entry: CatalogEntry, snapshot: RoleCatalogSnapshot) {
  entry.snapshot = snapshot;
  for (const listener of [...entry.listeners]) listener();
}

async function requestCatalog(connection: HubConnection, entry: CatalogEntry) {
  if (entry.loading) return;
  entry.loading = true;
  const { retry } = entry.snapshot;
  try {
    const catalog = await connection.http<BotCatalog>(CATALOG_PATH);
    entry.loadedAt = Date.now();
    publish(entry, { status: "ready", catalog, retry });
  } catch {
    // A failed refresh keeps the list that was already read.
    if (entry.snapshot.status !== "ready") publish(entry, { status: "failed", retry });
  } finally {
    entry.loading = false;
  }
}

function entryFor(connection: HubConnection): CatalogEntry {
  const existing = entries.get(connection);
  if (existing) return existing;
  const entry = {} as CatalogEntry;
  const retry = () => {
    if (entry.snapshot.status !== "failed") return;
    publish(entry, { status: "loading", retry });
    void requestCatalog(connection, entry);
  };
  entry.snapshot = { status: "loading", retry };
  entry.listeners = new Set();
  entry.loading = false;
  entry.loadedAt = 0;
  entries.set(connection, entry);
  return entry;
}

export function useRoleCatalog(connection: HubConnection): RoleCatalogSnapshot {
  const subscribe = useCallback((listener: () => void) => {
    const entry = entryFor(connection);
    const first = entry.listeners.size === 0;
    entry.listeners.add(listener);
    if (first) {
      if (entry.snapshot.status === "failed") entry.snapshot.retry();
      else if (Date.now() - entry.loadedAt >= CATALOG_FRESH_MS) void requestCatalog(connection, entry);
    }
    return () => { entry.listeners.delete(listener); };
  }, [connection]);
  const getSnapshot = useCallback(() => entryFor(connection).snapshot, [connection]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Same model list the creation form used: dsh offers only real models of the user's providers. */
export function roleModelsFor(engines: BotCatalog["engines"] | undefined, engine: string): ModelOption[] {
  const options = modelOptions(engine, engines?.find(item => item.id === engine)?.models ?? []);
  if (engine === "deepseek" && options.some(option => option.id)) return options.filter(option => option.id);
  return options.some(option => option.id === "") ? options : [{ id: "", label: "", efforts: [""] }, ...options];
}

export function roleEngineUsable(entry: BotCatalog["engines"][number], posts: readonly ProjectPost[]): boolean {
  return entry.available
    && posts.every(post => projectRoleAllowsEngine(post, entry.id))
    && !deepSeekCatalogBlocked(entry.id, entry.catalogStatus);
}

export function firstUsableRoleEngine(engines: BotCatalog["engines"] | undefined, posts: readonly ProjectPost[]): BotCatalog["engines"][number] | undefined {
  return engines?.find(entry => roleEngineUsable(entry, posts));
}
