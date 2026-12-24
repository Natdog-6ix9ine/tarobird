import { expect, it } from "vitest";
import { parseApprovalInput } from "../src/client-protocol/approval-input.js";
import { projectReadOnlyCommand } from "../src/core/project-command.js";
import { renderCoreApprovalCard } from "../src/core/card-renderer.js";
import { translateCard } from "../src/gateway/card-translator.js";
import { parseProjectVerdict } from "../src/hub/guardian-policy.js";

it("allows only isolated read-only argument shapes and the exact one-time response", () => {
  expect(projectReadOnlyCommand("Bash", { command: "pwd" })).toBe("pwd");
  for (const args of [{ command: "pwd; echo 1" }, { command: "pwd", cwd: "elsewhere" }, { command: ["pwd"] }, { command: "pwd\n" }]) expect(projectReadOnlyCommand("Bash", args)).toBeUndefined();
  expect(projectReadOnlyCommand("write", { command: "pwd" })).toBeUndefined();
  expect(parseProjectVerdict('{"decision":"allow","reason":"ok","extra":true}')).toBeUndefined();
  expect(parseProjectVerdict('allow\n{"decision":"allow","reason":"ok"}')).toBeUndefined();
  const safe = renderCoreApprovalCard({ requestId: "x", toolName: "Bash", toolInput: { command: "pwd" } });
  expect(JSON.stringify(safe).match(/projectCommand/g)).toHaveLength(1);
});

it("keeps the complete translated PowerShell request instead of a truncated excerpt", () => {
  const command = "Get-Content ./workspace/project-files/requirements.md " + " -Verbose".repeat(30) + " # final-operand";
  const toolInput = { command, description: "Show ``` in output", timeoutMs: 5000, justification: "verify" };
  const card = translateCard(renderCoreApprovalCard({ requestId: "example", toolName: "PowerShell", toolInput, workerName: "worker" }));
  const markdown = card.elements[0]!.text!;
  expect(parseApprovalInput(markdown)).toEqual({ tool: "PowerShell", input: toolInput });
  expect(parseApprovalInput(markdown.slice(0, 240))).toBeUndefined();
});
