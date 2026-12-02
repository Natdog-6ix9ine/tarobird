import type { AgentState } from "./agent-state.js";
import { buildConversationRows, navigationItems, type InboxHost, type InboxRow } from "./conversation-inbox.js";

export type OverviewGroup = "working" | "done" | "idle";
export const OVERVIEW_GROUPS: readonly OverviewGroup[] = ["working", "done", "idle"];

/** A question or approval waits inside a running turn, so it stays with 工作中 and only changes the corner mark. */
export function overviewGroup(state: AgentState): OverviewGroup {
  return state === "working" || state === "ask" ? "working" : state === "done" || state === "failed" ? "done" : "idle";
}

/** The rows the sidebar lists for this Host (hidden disconnected Bots stay hidden), split by state. Inside a group the
 * order is the time the conversation entered that state, newest first, so ordinary messages do not reshuffle tiles. */
export function overviewGroups(host: InboxHost, showDisconnectedBots: boolean): Record<OverviewGroup, InboxRow[]> {
  const listed = navigationItems(host, showDisconnectedBots).conversations;
  const rows = buildConversationRows([{ ...host, conversations: listed, pins: [], globalPins: [] }]);
  const groups: Record<OverviewGroup, InboxRow[]> = { working: [], done: [], idle: [] };
  for (const row of rows) groups[overviewGroup(row.agent.state)].push(row);
  const since = (row: InboxRow) => row.agent.state === "idle" ? row.sortAt : row.agent.at;
  for (const key of OVERVIEW_GROUPS) groups[key].sort((a, b) => since(b) - since(a) || a.key.localeCompare(b.key));
  return groups;
}

/** When each tile entered its current group, remembered by the view. A conversation keeps its place while it stays
 * in a group, even as its Bot keeps replying; only a change of group gives it a new place (newest first). */
export type OverviewPlaces = Map<string, { group: OverviewGroup; since: number }>;
export function stableOverviewOrder(groups: Record<OverviewGroup, InboxRow[]>, places: OverviewPlaces, now: number): Record<OverviewGroup, InboxRow[]> {
  const ordered = { working: [], done: [], idle: [] } as Record<OverviewGroup, InboxRow[]>;
  for (const key of OVERVIEW_GROUPS) {
    for (const row of groups[key]) {
      const known = places.get(row.key);
      // First sight: the state's own time keeps the initial order meaningful. Later moves: the moment they happened.
      if (!known) places.set(row.key, { group: key, since: key === "idle" ? row.sortAt : row.agent.at });
      else if (known.group !== key) places.set(row.key, { group: key, since: Math.max(now, known.since + 1) });
    }
    ordered[key] = [...groups[key]].sort((a, b) => places.get(b.key)!.since - places.get(a.key)!.since || a.key.localeCompare(b.key));
  }
  return ordered;
}

/** Folded groups, per Host and group, shared by the sidebar and the board and kept on this device. */
const FOLDED_KEY = "tarobird.overviewFolded";
let folded: ReadonlySet<string> = (() => {
  try { const value = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]"); return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []); }
  catch { return new Set<string>(); }
})();
const foldListeners = new Set<() => void>();
export const overviewFoldKey = (hostId: string, group: OverviewGroup) => `${hostId}\u0000${group}`;
export function subscribeOverviewFolds(listener: () => void) { foldListeners.add(listener); return () => { foldListeners.delete(listener); }; }
export function overviewFolds(): ReadonlySet<string> { return folded; }
export function toggleOverviewFold(key: string) {
  const next = new Set(folded);
  if (!next.delete(key)) next.add(key);
  folded = next;
  try { localStorage.setItem(FOLDED_KEY, JSON.stringify([...next])); } catch { /* keep in memory only */ }
  for (const listener of foldListeners) listener();
}
