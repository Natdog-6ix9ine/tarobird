import { expect, it } from "vitest";
import { parseWorkflowDraft, workflowDraftSchema } from "../src/client-protocol/workflow-draft.js";

const workflow = { name: "Editorial", mode: "chain", coordinator: { botId: "bot_editor" }, members: [
  { bot: { botId: "bot_writer" }, instruction: "Draft an article" },
  { bot: { newBot: { name: "Reviewer", engine: "codex", model: "", effort: "" } } },
] };
it("reads a fenced, typed workflow proposal without side effects", () => {
  expect(parseWorkflowDraft("Workflow:\n```tarobird-workflow\n" + JSON.stringify(workflow) + "\n```")).toEqual(workflow);
  expect(parseWorkflowDraft(JSON.stringify(workflow))).toBeNull();
});

it("rejects host changes, privilege requests and invalid fixed-size modes", () => {
  expect(workflowDraftSchema.safeParse({ ...workflow, host: "somewhere" }).success).toBe(false);
  expect(workflowDraftSchema.safeParse({ ...workflow, mode: "crew" }).success).toBe(false);
  expect(workflowDraftSchema.safeParse({ ...workflow, members: [{ bot: { newBot: { ...workflow.members[1]?.bot.newBot, permission: "bypass" } } }] }).success).toBe(false);
});
