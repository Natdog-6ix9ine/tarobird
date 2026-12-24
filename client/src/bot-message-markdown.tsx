import { createContext, useContext, type ReactNode } from "react";
import type { Message } from "../../src/client-protocol/index.js";

const BotMessageActiveContext = createContext(false);

/** Marks messages authored by a Bot so Markdown can render interactive Bot-only helpers. */
export function BotMessageProvider({ message, children }: { message: Message; children: ReactNode }) {
  const isBot = message.authorType === "bot" && !message.forwardedFrom;
  return <BotMessageActiveContext.Provider value={isBot}>{children}</BotMessageActiveContext.Provider>;
}

export function useBotInteractiveMarkdown(allowInteractive = true): boolean {
  const isBot = useContext(BotMessageActiveContext);
  return allowInteractive && isBot;
}
