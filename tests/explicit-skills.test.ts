import path from "node:path";
import { expect, it } from "vitest";
import { explicitSkillNames } from "../src/runtime/explicit-skills.js";
import { nativeSkillInputs } from "../src/codex/native-skills.js";

it("recognizes distinct explicit names, not shell variables or embedded text", () => {
  expect(explicitSkillNames("$grill-me this and $grill-me then $foo_bar $PATH x$hidden")).toEqual(["grill-me", "foo_bar"]);
});

it("resolves only unique enabled native skills in the active workspace", () => {
  const cwd = path.resolve("workspace");
  const skill = { name: "grill-me", path: path.join(cwd, "SKILL.md"), enabled: true };
  expect(nativeSkillInputs({ data: [{ cwd, skills: [skill] }] }, cwd, ["grill-me"])).toEqual([{ type: "skill", name: skill.name, path: skill.path }]);
  expect(nativeSkillInputs({ data: [{ cwd, skills: [skill, { ...skill, path: path.join(cwd, "other", "SKILL.md") }] }] }, cwd, [skill.name])).toEqual([]);
  expect(nativeSkillInputs({ data: [{ cwd, skills: [{ ...skill, enabled: false }] }] }, cwd, [skill.name])).toEqual([]);
});
