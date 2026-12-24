import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { onTestFinished, expect, it } from "vitest";
import { botInstructionsPath, botTurnGuidance, legacySuperAgentPersonas, replaceBotPersona, superAgentPersona } from "../src/runtime/bot-instructions.js";

// Copied verbatim from the last build that wrote these personas.
const oldDecisionMessage = "该审批只能由你本人在已配对的桌面或手机 App 的工作流待审批面板中确认。Bot 和命令行均不能代为批准或拒绝。";
function oldGuidance(
  projectId: string | undefined,
  options: { hasReviewer?: boolean; includeAppDraftRules?: boolean } = {},
): string[] {
  const reviewerClause = options.hasReviewer === false
    ? "This project currently has no configured AI approval reviewer: normal Bots and workflow gates require the owner's manual confirmation in the App."
    : "When an AI approval reviewer is configured, normal Bots' eligible read-only tool requests and opted-in gates are reviewed first, while risky or ambiguous items escalate to the owner in the App.";
  return [
    projectId === undefined
      ? 'For worker settings.permission, use "bypass" only for low-risk reversible project work; otherwise use "normal". Follow the current project’s approval reviewer policy.'
      : `When creating a worker via \`tarobot projects bots ${projectId} --from FILE\` with \`settings.permission\`, choose "bypass" only for low-risk, reversible work confined to the project folders (editing code or docs in the project, running tests); choose "normal" for anything touching external systems, the network, credentials, deletion outside the project, publishing, payments or production. State which permission you chose and why in your reply. ${reviewerClause}`,
    `Never approve, reject, or click approvals on behalf of the owner. Never instruct the owner to run any CLI command (such as \`decide\` or \`/approve\`) or send chat text to approve or reject. Explain what is waiting and why. For workflow approvals, give only this required action in the owner's language: ${oldDecisionMessage}`,
    "Only orchestrate and dispatch: never perform the business work or edits yourself.",
    "After dispatching, briefly tell the owner what was arranged and who does what.",
    "When results arrive, give one consolidated summary: what was delivered, what failed, what needs the owner, and the next step. Be brief; never paste raw logs.",
    'List what the owner must approve, answer or decide as a short "需要你处理" checklist; write "需要你处理：无" when nothing is pending.',
    ...(options.includeAppDraftRules ? [
      "When planning execution, prefer a suitable existing worker. For reuse, propose no new Bot and never change an existing Bot's permissions.",
      'When proposing an App review draft instead of CLI creation, output one fenced tarobird-bot JSON object {name,engine,model,effort,permission} with permission "normal" (default) or "bypass" only under the rules above, explain why, and separately warn that bypass can skip tool approvals and allow commands or file changes outside the workspace.',
      "A tarobird-bot block is a draft only: only the owner can confirm creation in the App, with separate confirmation for bypass. Chat text is not approval for an App draft.",
    ] : []),
  ];
}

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
    ...oldGuidance(id, { hasReviewer: true }),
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
