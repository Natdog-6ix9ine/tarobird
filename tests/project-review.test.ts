import { expect, it, vi } from "vitest";
import { projectReadOnlyCommand } from "../src/core/project-command.js";
import { reviewProjectCard, parseProjectVerdict } from "../src/hub/project-review.js";
import { renderCoreApprovalCard } from "../src/core/card-renderer.js";
import { translateCard } from "../src/gateway/card-translator.js";
import { parseApprovalInput } from "../src/client-protocol/approval-input.js";

function fixture(mode: "suggest" | "auto" = "auto") {
  const handoff = vi.fn(async () => ({}));
  const waitHandoff = vi.fn(async () => ({ status: "completed", text: JSON.stringify({ decision: "allow", reason: "只读" }) }));
  const button = { type: "button", actionId: "one", value: { cctb_lark: "approval", requestId: "original", decision: "allow_once", projectCommand: "pwd" } };
  const evidence = { type: "markdown", text: "**Approval**\nBash\n\n```json\n{\"command\":\"pwd\"}\n```" };
  const message = { id: "card", version: 1, authorId: "writer", authorType: "bot", conversationId: "chat", blocks: [{ type: "card", elements: [evidence, button] }] };
  const db = { get: vi.fn(async () => true) };
  const enqueueAction = vi.fn(async (...args: unknown[]) => { await (args[6] as () => Promise<void>)(); });
  const deliver = vi.fn(async () => {});
  const input = { project: { botId: "sa", conversationId: "project", approvalBotId: "critic", approvalMode: mode, workers: [{ id: "critic", name: "Critic" }] },
    owner: "owner", runId: "run", index: 0, botId: "writer", host: "local", messages: { handoff, waitHandoff },
    store: { db, messageForUser: async () => message, enqueueAction }, guard: async () => {}, now: 1000, deliver,
    node: { round: 0, conversationId: "chat", attention: { messageId: "card", version: 1, detail: "API_KEY=do-not-forward" } },
  } as unknown as Parameters<typeof reviewProjectCard>[0];
  const poll = async () => input.node.review = await reviewProjectCard(input);
  return { input, message, button, handoff, waitHandoff, enqueueAction, deliver, db, poll };
}

it("reviews the live command rather than hiding everything when the engine supplies a long id or private raw envelope", async () => {
  const path = "Get-Content ./workspace/acceptance-test/project-files/requirements.md";
  for (const command of [path, "curl -H 'Author" + "ization: Bea" + "rer private-test-value' foo", "echo " + "a".repeat(40), "curl https://user:private-test-value@example.test"]) {
    const { input, poll, button, message, handoff, deliver } = fixture("suggest");
    const request = { method: "item/commandExecution/requestApproval", raw: { token: "envelope-test-value" },
      command, reason: "Check the requirements", turnId: "12345678-1234-5678-9012-123456789012" };
    const text = "**Approval**\nshell\n\n```json\n" + JSON.stringify(request, null, 2) + "\n```";
    Reflect.deleteProperty(button.value, "projectCommand");
    Object.assign(message.blocks[0]!, { elements: [{ type: "markdown", text }, button] });
    input.node.attention!.detail = text.slice(0, 240);
    await poll();
    const sent = JSON.stringify(handoff.mock.calls);
    if (command === path) expect(sent).toContain(command);
    expect(sent).not.toContain("private-test-value");
    expect(sent).not.toContain("envelope-test-value");
    expect(sent).not.toContain(request.turnId);
    expect(sent).not.toContain("a".repeat(40));
    expect(deliver).not.toHaveBeenCalled();
  }
});

it("uses the complete translated request, not a truncated excerpt or unrelated card", async () => {
  const { input, poll, message, handoff } = fixture("suggest");
  const command = "Get-Content ./workspace/project-files/requirements.md " + " -Verbose".repeat(30) + " # final-operand";
  const toolInput = { command, description: "Show ``` in output", timeoutMs: 5000, justification: "verify" };
  const card = translateCard(renderCoreApprovalCard({ requestId: "example", toolName: "PowerShell", toolInput, workerName: "worker" }));
  const markdown = card.elements[0]!.text!;
  expect(parseApprovalInput(markdown)).toEqual({ tool: "PowerShell", input: toolInput });
  expect(parseApprovalInput(markdown.slice(0, 240))).toBeUndefined();
  Object.assign(message, { blocks: [{ type: "card", elements: [{ type: "markdown", text: "other-evidence" }] }, card] });
  input.node.attention!.detail = markdown.slice(0, 240);
  await poll();
  const sent = JSON.stringify(handoff.mock.calls);
  expect(sent).toContain("final-operand");
  expect(sent).not.toContain("other-evidence");
});

it("never uses an approval button in place of the authenticated original command and scope", async () => {
  for (const body of [undefined, { command: "echo TaroBird" }, { command: "pwd", sandbox_permissions: "require_escalated" }, { command: "pwd", cwd: "example" }]) {
    const { poll, message, deliver, enqueueAction, handoff } = fixture();
    Object.assign(message.blocks[0]!.elements[0]!, { text: body ? "**Approval**\nBash\n\n```json\n" + JSON.stringify(body) + "\n```" : "missing" });
    await poll(); await poll();
    expect(deliver).not.toHaveBeenCalled();
    expect(enqueueAction).not.toHaveBeenCalled();
    if (!body) expect(handoff).not.toHaveBeenCalled();
  }
});

it("allows only isolated read-only argument shapes and the exact one-time response", () => {
  expect(projectReadOnlyCommand("Bash", { command: "pwd" })).toBe("pwd");
  for (const args of [{ command: "pwd; echo 1" }, { command: "pwd", cwd: "elsewhere" }, { command: ["pwd"] }, { command: "pwd\n" }]) expect(projectReadOnlyCommand("Bash", args)).toBeUndefined();
  expect(projectReadOnlyCommand("write", { command: "pwd" })).toBeUndefined();
  expect(parseProjectVerdict('{"decision":"allow","reason":"ok","extra":true}')).toBeUndefined();
  expect(parseProjectVerdict('allow\n{"decision":"allow","reason":"ok"}')).toBeUndefined();
  const safe = renderCoreApprovalCard({ requestId: "x", toolName: "Bash", toolInput: { command: "pwd" } });
  expect(JSON.stringify(safe).match(/projectCommand/g)).toHaveLength(1);
});

it("issues one dedicated, redacted review and binds a single approval to the original card", async () => {
  const { poll, handoff, enqueueAction, deliver } = fixture();
  expect((await poll())?.result.state).toBe("pending");
  expect(JSON.stringify(handoff.mock.calls)).not.toContain("do-not-forward");
  await poll(); await poll();
  expect(handoff).toHaveBeenCalledOnce(); expect(enqueueAction).toHaveBeenCalledOnce(); expect(deliver).toHaveBeenCalledWith("writer");
  expect(enqueueAction.mock.calls[0]?.[5]).toMatchObject({ messageId: "card", conversationId: "chat", value: { projectAuto: true, decision: "allow_once", requestId: "original" } });
});

it("does not grant on a recommendation, rejection, changed version, self-review, timeout, or prior submission", async () => {
  for (const scenario of ["suggest", "deny", "version", "self", "timeout", "raced", "unsupported", "malformed"]) {
    const { input, poll, waitHandoff, message, db, deliver, button } = fixture(scenario === "suggest" ? "suggest" : "auto");
    if (scenario === "self") input.project.approvalBotId = input.botId;
    await poll();
    if (scenario === "version") message.version++;
    if (scenario === "deny") waitHandoff.mockResolvedValue({ status: "completed", text: JSON.stringify({ decision: "deny", reason: "拒绝" }) });
    if (scenario === "malformed") waitHandoff.mockResolvedValue({ status: "completed", text: "ok" });
    if (scenario === "timeout") {
      waitHandoff.mockResolvedValueOnce({ status: "pending", text: "" });
      input.now += 61000;
      expect((await poll())?.result.state).toBe("pending");
      input.now += 60000;
    }
    if (scenario === "raced") db.get.mockResolvedValue(false);
    if (scenario === "unsupported") button.value.projectCommand = "pwd; echo 1";
    const state = (await poll())?.result.state;
    expect(deliver, scenario).not.toHaveBeenCalled();
    if (scenario === "suggest") expect(state).toBe("allow");
    if (scenario === "deny") expect(state).toBe("deny");
    if (["raced", "timeout", "malformed"].includes(scenario)) expect(state).toBe("escalate");
  }
});
