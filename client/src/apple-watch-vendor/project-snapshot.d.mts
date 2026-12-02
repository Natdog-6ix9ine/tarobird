import type { Conversation, Message } from "../../../src/client-protocol/index.js";
import type { WatchQuestion, WatchSnapshot } from "../apple-watch-wire.js";
export function projectWatchSnapshot(options: {
  scope: string; enabled: boolean; hostOnline: boolean; hostName: string; selectedIds: string[]; conversations: Conversation[];
  messagesByConversation: Record<string, Message[]>; botNames: Record<string, string>;
  activity: Record<string, { state: string; unread: number; updatedAt: number; canSend: boolean; readSeq?: number }>; questions: WatchQuestion[];
}): WatchSnapshot;
