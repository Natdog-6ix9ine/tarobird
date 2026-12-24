import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Message } from "../../src/client-protocol/index.js";
import type { HubConnection } from "../src/connection.js";

vi.mock("../src/i18n.js", async load => ({ ...await load<typeof import("../src/i18n.js")>(), useLocale: () => "zh" }));
vi.mock("../src/Content.js", () => ({
  MessageContent: ({ message }: { message: Message }) => <p>{message.blocks.map(block => block.type === "text" ? block.text : "").join("")}</p>,
}));

import { ConversationMessageContent } from "../src/ConversationMessageContent.js";

it.each(["bot", "user"] as const)("renders the body of a %s message and nothing else", authorType => {
  const message: Message = {
    id: "m1", conversationId: "c1", authorId: "a1", authorType, blocks: [{ type: "text", text: "hello" }],
    status: "complete", version: 1, createdAt: 1,
  };
  expect(renderToStaticMarkup(<ConversationMessageContent message={message} referenceAvailable={false} scheduledName="Bot"
    connection={{} as HubConnection} locate={() => {}}/>)).toBe("<p>hello</p>");
});
