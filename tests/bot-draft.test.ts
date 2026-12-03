import { expect, it } from "vitest";
import { parseBotDraft } from "../src/client-protocol/bot-draft.js";

const draft = { name: "Editor", engine: "codex", model: "", effort: "" };
const fence = (value: object) => "```tarobird-bot\n" + JSON.stringify(value) + "\n```";

it("reads a single fenced proposal without executing anything", () => {
  expect(parseBotDraft("Proposal:\n" + fence(draft))).toEqual(draft);
  expect(parseBotDraft(fence(draft) + "\n\n" + fence(draft))).toBeNull();
  expect(parseBotDraft(JSON.stringify(draft))).toBeNull();
});

it("does not take directory, role, capability or permission instructions from the model", () => {
  for (const extra of [{ workspace: "project" }, { permission: "bypass" }, { role: "dispatcher" }, { capabilityIds: ["mcp:files"] }]) {
    expect(parseBotDraft(fence({ ...draft, ...extra }))).toBeNull();
  }
  expect(parseBotDraft(fence({ ...draft, engine: "unknown" }))).toBeNull();
  expect(parseBotDraft(fence({ ...draft, model: "x".repeat(200) }))).toBeNull();
});
