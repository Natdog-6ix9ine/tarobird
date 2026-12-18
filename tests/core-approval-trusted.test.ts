import { expect, it, vi } from "vitest";
import { handleCoreApprovalTextCommand, requestCoreApproval } from "../src/core/card-actions.js";
import { stableCoreNumericId } from "../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreChannelLike } from "../src/core/types.js";

it.each([["owner", true], ["owner", false], ["member", false]] as const)("V1-01: trusted text from %s (protected=%s)", async (role, protectedRequest) => {
  const runtime = createCoreServiceRuntime();
  const channel: CoreChannelLike = { profile: "gateway", send: vi.fn(async () => ({ messageId: "card" })), stream: vi.fn(), downloadResource: vi.fn() };
  const requesterUserId = stableCoreNumericId("user:gwuser_" + role);
  const context = { channel, runtime, chatId: "worker", conversationKey: "lark:worker", bridgeChatType: "private" as const };
  const controller = new AbortController();
  const settled = vi.fn();
  const pending = requestCoreApproval({ ...context, requesterUserId, abortSignal: controller.signal,
    ...(protectedRequest ? { projectWorkflow: { projectId: "project", ownerId: role } } : {}),
    request: { engine: "codex", toolName: "Bash", toolInput: { command: "echo test" }, approvalScopes: { once: "once", session: "session" } },
  }).then(value => { settled(value); return value; });
  try {
    const [id] = runtime.pendingApprovals.keys();
    expect(id).toBeTruthy();
    const actor = { userId: role, role, deviceId: "paired", interactiveDecision: true };
    const params = { ...context, userId: requesterUserId, messageId: "response" };
    for (const text of ["批准", "允许一次", "始终允许", "拒绝", "/approve", "/approve-session", "/deny", "/approve session", "/approval " + id + " once", "/approve-session " + id, "/deny " + id]) {
      for (const decisionActor of [undefined, { ...actor, deviceId: undefined }, { ...actor, botProvenance: true }, { ...actor, interactiveDecision: false }]) {
        expect(await handleCoreApprovalTextCommand({ ...params, text, decisionActor })).toMatchObject({ handled: true, outcome: "noop", reason: "human-decision-required" });
        await Promise.resolve();
        expect(settled).not.toHaveBeenCalled();
        expect(runtime.pendingApprovals.has(id!)).toBe(true);
      }
    }
    const textDecision = { requestId: id!, messageId: "card", version: 1, choice: "once" as const };
    for (const wrong of [undefined, { ...textDecision, requestId: "old" }, { ...textDecision, choice: "deny" as const }]) {
      expect(await handleCoreApprovalTextCommand({ ...params, text: "批准", decisionActor: { ...actor, textDecision: wrong } })).toMatchObject({ outcome: "noop" });
      expect(settled).not.toHaveBeenCalled();
    }
    if (protectedRequest) {
      expect(await handleCoreApprovalTextCommand({ ...params, text: "批准", decisionActor: { ...actor, textDecision } })).toMatchObject({ outcome: "noop" });
      expect(channel.send).toHaveBeenLastCalledWith("worker", { text: "该审批需要你在 App 的工作流待审批面板中点击确认。" }, expect.anything());
      expect(settled).not.toHaveBeenCalled();
      expect(runtime.pendingApprovals.has(id!)).toBe(true);
      return;
    }
    expect(await handleCoreApprovalTextCommand({ ...params, text: "批准", decisionActor: { ...actor, textDecision } })).toMatchObject({ outcome: "success" });
    expect(await pending).toEqual({ behavior: "allow", scope: "once" });
  } finally { controller.abort(); }
});
