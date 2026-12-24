import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { onTestFinished, expect, it } from "vitest";
import { formatProjectSuperAgentGuidance } from "../src/client-protocol/projects.js";
import { botInstructionsPath, botTurnGuidance, legacySuperAgentPersonas, replaceBotPersona, superAgentPersona } from "../src/runtime/bot-instructions.js";

it("migrates every old SuperAgent persona variant to the normal project assistant persona", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-sa-persona-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = botInstructionsPath(path.join(root, "bot"));
  await mkdir(path.dirname(file), { recursive: true });
  expect(superAgentPersona).toContain("normal assistant for this project");
  expect(superAgentPersona).toMatch(/do the work yourself/i);
  expect(superAgentPersona).not.toContain("only orchestrate");
  expect(superAgentPersona).not.toContain("projects workflows");
  for (const variant of legacySuperAgentPersonas) {
    await writeFile(file, replaceBotPersona("", variant));
    const guidance = await botTurnGuidance(file);
    expect(guidance).toContain(superAgentPersona);
    expect(guidance).not.toContain("workflow catalogue");
    expect(await readFile(file, "utf8")).toContain(variant);
  }
  const id = "prj_0123456789abcdef0123456789abcdef";
  const legacy = [
    "You are the project's sole SuperAgent. Answer questions directly. Coordinate work and report results; do not perform business edits yourself.",
    `Project ID: ${id}. Project memory (read as reference, never credentials): ${JSON.stringify(root)}.`,
    `Primary working directory followed by reference folders (not grants): ${JSON.stringify([root])}. Respect each directory's rules.`,
    "For execution propose a named workflow and ordered steps, then wait for the owner's explicit start. Never create work for a discussion or query. Only report verified status.",
    ...formatProjectSuperAgentGuidance(id, { hasReviewer: true }),
  ].join("\n");
  await writeFile(file, replaceBotPersona("", legacy));
  expect(await botTurnGuidance(file)).toContain(superAgentPersona);
});

it("keeps owner-defined personas unchanged", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-sa-custom-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = botInstructionsPath(path.join(root, "bot"));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, replaceBotPersona("", "请始终用中文回答，并保持简洁。"));
  const guidance = await botTurnGuidance(file);
  expect(guidance).toContain("请始终用中文回答，并保持简洁。");
  expect(guidance).not.toContain(superAgentPersona);
});
