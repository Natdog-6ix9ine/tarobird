import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { HubConnection } from './connection.js';

type Status = { targetId?: string; idle?: boolean };
type Store = { targets: Map<string, string>; queued: Map<string, string>; listeners: Set<() => void> };
const stores = new WeakMap<HubConnection, Store>();

/** A remembered supplement target is valid only for the same live task;
 * unknown/offline status is not proof of a new task. */
export function codexSupplementTarget(target: string | undefined, status: Status): string | undefined {
  return status.idle || status.targetId && status.targetId !== target ? undefined : target;
}

/** A message sent while a Codex task runs supplements that task by default.
 * Only an explicit "next turn" choice queues it, and that choice belongs to
 * the task it was made for: the next task defaults to supplementing again. */
export function codexDefaultTarget(status: Status, queuedFor: string | undefined): string | undefined {
  return !status.idle && status.targetId && status.targetId !== queuedFor ? status.targetId : undefined;
}

export function useCodexSendChoice(connection: HubConnection, conversationId: string, botId: string | undefined, status: Status) {
  let entry = stores.get(connection);
  if (!entry) { entry = { targets: new Map(), queued: new Map(), listeners: new Set() }; stores.set(connection, entry); }
  const store = entry, key = `${conversationId}:${botId ?? ''}`;
  const subscribe = useCallback((notify: () => void) => { store.listeners.add(notify); return () => { store.listeners.delete(notify); }; }, [store]);
  const snapshot = useCallback(() => store.targets.get(key), [store, key]);
  const queuedSnapshot = useCallback(() => store.queued.get(key), [store, key]);
  const selected = useSyncExternalStore(subscribe, snapshot);
  const queuedFor = useSyncExternalStore(subscribe, queuedSnapshot);
  // Derive before effects: a new target must never render the old selection
  // for a frame or permit a click to supplement the wrong task.
  const targetId = codexSupplementTarget(selected, status) ?? codexDefaultTarget(status, queuedFor);
  const notify = useCallback(() => { for (const listener of store.listeners) listener(); }, [store]);
  const choose = useCallback((next: boolean) => {
    if (!next) {
      // A repeated tap while the status poll is unavailable must not silently
      // change an existing supplement into an ordinary queued message.
      if (!status.targetId || status.idle) return;
      store.queued.delete(key);
      store.targets.set(key, status.targetId);
    } else {
      store.targets.delete(key);
      const live = status.targetId && !status.idle ? status.targetId : selected;
      if (live) store.queued.set(key, live);
    }
    notify();
  }, [store, key, status.targetId, status.idle, selected, notify]);
  useEffect(() => {
    let changed = false;
    if (selected && !codexSupplementTarget(selected, status) && store.targets.get(key) === selected) { store.targets.delete(key); changed = true; }
    const queued = store.queued.get(key);
    if (queued && (status.idle || status.targetId && status.targetId !== queued)) { store.queued.delete(key); changed = true; }
    // Remember the default supplement like an explicit one, so a temporary
    // status failure cannot silently turn it into a queued message.
    const auto = codexDefaultTarget(status, store.queued.get(key));
    if (auto && !store.targets.get(key)) { store.targets.set(key, auto); changed = true; }
    if (changed) notify();
  }, [store, key, selected, status, notify]);
  return { targetId, choose };
}
