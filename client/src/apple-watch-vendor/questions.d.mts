import type { ClientFrame, Message } from "../../../src/client-protocol/index.js";
import type { WatchQuestion } from "../apple-watch-wire.js";
export function projectWatchQuestions(messages: Message[], selectedIds: string[], options: { pendingActions: ClientFrame[] }): Promise<WatchQuestion[]>;
