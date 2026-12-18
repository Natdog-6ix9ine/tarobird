import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { skillPrompt } from "../src/codex/skill-prompt.js";
import { withInstanceConfigPath } from "../src/state/instance-config.js";
import { writeTestSkill } from "./helpers/explicit-skill.js";
import { expect, it } from "vitest";
import { explicitSkillNames, supportsExplicitSkills } from "../src/runtime/explicit-skills.js";
import { nativeSkillInputs } from "../src/codex/native-skills.js";

it("recognizes distinct explicit names, not shell variables or embedded text", () => {
  expect(explicitSkillNames("$grill-me this and $grill-me then $foo_bar $PATH x$hidden")).toEqual(["grill-me", "foo_bar"]);
});

it("does not offer an unknown engine or infer invocations from quoted or Host text", async () => {
  expect(supportsExplicitSkills("future")).toBe(false);
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-source-"));
  try {
    await writeTestSkill(root, ".claude");
    await writeTestSkill(root, ".claude", "compact");
    const scope = { workspacePath: root, childEnv: { HOME: root } };
    for (const authoredText of [undefined, "hi", "$compact", "/goal $echo-proof", "$missing"]) {
      expect(await skillPrompt("claude", { text: "$echo-proof", authoredText }, scope)).toBeUndefined();
    }
    const input = { text: "please $echo-proof hi", authoredText: "please $echo-proof hi" };
    expect(await skillPrompt("claude", input, scope)).toMatch(/^\/echo-proof please\s+hi$/);
    await writeTestSkill(root, ".claude", "echo-proof", "user-invocable: false\n");
    expect(await skillPrompt("claude", input, scope)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("uses a Bot-only hint rather than inventing a Claude command for private .agents skills", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "skill-private-"));
  try {
    const workspacePath = path.join(stateDir, "workspace");
    await writeTestSkill(workspacePath, ".agents");
    const input = { text: "$echo-proof hi", authoredText: "$echo-proof hi" };
    const scope = { stateDir, workspacePath, childEnv: { HOME: stateDir } };
    expect(await skillPrompt("claude", input, scope)).toMatch(/^If permitted, read and use the Bot-owned skill at .*echo-proof.*SKILL\.md.*\nhi$/);
    await writeTestSkill(workspacePath, ".claude");
    expect(await skillPrompt("claude", input, scope)).toBe("/echo-proof hi");
  } finally { await rm(stateDir, { recursive: true, force: true }); }
});

it("preserves Bot-private skills when a direct conversation uses an alternate engine config", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "skill-engine-"));
  try {
    const configPath = path.join(stateDir, "conversation-engines", "deepseek", "config.json");
    const scope = { configPath, workspacePath: path.join(stateDir, "project"), childEnv: { HOME: stateDir } };
    const input = { text: "$echo-proof hi", authoredText: "$echo-proof hi" };
    await writeTestSkill(stateDir, "dsh-home");
    await expect(withInstanceConfigPath(stateDir, configPath, () => skillPrompt("deepseek", input, scope))).resolves.toBe("/echo-proof hi");
    await expect(skillPrompt("deepseek", input, scope)).resolves.toBeUndefined();
  } finally { await rm(stateDir, { recursive: true, force: true }); }
});

it("resolves only unique enabled native skills in the active workspace", () => {
  const cwd = path.resolve("workspace");
  const skill = { name: "grill-me", path: path.join(cwd, "SKILL.md"), enabled: true };
  expect(nativeSkillInputs({ data: [{ cwd, skills: [skill] }] }, cwd, ["grill-me"])).toEqual([{ type: "skill", name: skill.name, path: skill.path }]);
  expect(nativeSkillInputs({ data: [{ cwd, skills: [skill, { ...skill, path: path.join(cwd, "other", "SKILL.md") }] }] }, cwd, [skill.name])).toEqual([]);
  expect(nativeSkillInputs({ data: [{ cwd, skills: [{ ...skill, enabled: false }] }] }, cwd, [skill.name])).toEqual([]);
});
