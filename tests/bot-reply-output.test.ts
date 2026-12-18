import { expect, it } from "vitest";
import { initialCoreRunState, renderCoreRunCard, renderCoreRunCardCompact, renderCoreRunCardMinimal } from "../src/core/card-renderer.js";
import { translateCard } from "../src/gateway/card-translator.js";
import { withChannelProfile } from "../src/gateway/platform-profile.js";
import { botReplyText, failedBotReply } from "../src/hub/bot-messages.js";
import { finalAnswerCases, splitReply } from "./helpers/turn-output.js";

it.each([renderCoreRunCard, renderCoreRunCardCompact, renderCoreRunCardMinimal].map(render => ({ name: render.name, render })))("keeps display notices visible but out of answers: $name", ({ render }) => {
  const state = { ...initialCoreRunState("chat"), status: "done" as const, resultText: "" };
  const block = withChannelProfile("gateway", () => translateCard(render(state, "en")));
  expect(block.elements.some(element => /no content|reply sent/i.test(element.text ?? ""))).toBe(true);
  const done = { ...block, extra: { nativeRun: { phase: "done" } } };
  expect(botReplyText([done])).toBe("");
  expect(botReplyText([done, { type: "text", text: "IF\nexplanation" }])).toBe("IF\nexplanation");
});

it.each(finalAnswerCases)("hands off only the final answer: $name", ({ card, answer }) => {
  expect(botReplyText([card])).toBe(answer.join("\n\n"));
  expect(botReplyText([{ ...card, extra: { scopedRun: { phase: "done" } } }])).toBe(answer.join("\n\n"));
});

it("keeps a partial decision failed and leaves non-run card fallbacks intact", () => {
  const card = splitReply("IF", "Incomplete");
  expect(failedBotReply([{ ...card, extra: { nativeRun: { phase: "partial" } } }])).toBe(true);
  expect(botReplyText([{ type: "card", title: "Legacy", elements: [{ type: "markdown", text: "Body" }] }])).toBe("Legacy\nBody");
});
