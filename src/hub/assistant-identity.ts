import { createHash } from "node:crypto";
import { ASSISTANT_REQUEST_ID } from "../client-protocol/assistant.js";

/** The id BotManager derives for the assistant, so any module can name it without a lookup. */
export const assistantBotId = (owner: string) =>
  `client_${createHash("sha256").update(`${owner}:${ASSISTANT_REQUEST_ID}`).digest("hex").slice(0, 24)}`;
