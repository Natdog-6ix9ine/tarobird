import path from "node:path";
import { expect, it } from "vitest";
import { botWorkspaceReference } from "../src/runtime/conversation-resume.js";

it("describes a distinct Bot workspace without granting filesystem access", () => {
  const bot = path.resolve("fixture-bot");
  const project = path.resolve("fixture-project");
  expect(botWorkspaceReference(bot, project)).toContain(JSON.stringify(bot));
  expect(botWorkspaceReference(bot, project)).toContain("does not change filesystem permissions");
  expect(botWorkspaceReference(bot, path.join(bot, "."))).toBeUndefined();
  expect(botWorkspaceReference(undefined, project)).toBeUndefined();
  expect(botWorkspaceReference("relative", project)).toBeUndefined();
});
