import { expect, it, vi } from "vitest";
import { handleCoreApprovalTextCommand, requestCoreApproval } from "../src/core/card-actions.js";
import { stableCoreNumericId } from "../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreChannelLike } from "../src/core/types.js";

it.each(["owner", "member"] as const)("V1-01: trusted text from %s", async (role) => {
  const runtime = createCoreServiceRuntime();
  const channel: CoreChannelLike = { profile: "gateway", send: vi.fn(async () => ({ messageId: "card" })), stream: vi.fn(), downloadResource: vi.fn() };
  const requesterUserId = stableCoreNumericId("user:gwuser_" + role);
  const context = { channel, runtime, chatId: "worker", conversationKey: "lark:worker", bridgeChatType: "private" as const };
  const controller = new AbortController();
  const settled = vi.fn();
  const pending = requestCoreApproval({ ...context, requesterUserId, abortSignal: controller.signal,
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
    expect(await handleCoreApprovalTextCommand({ ...params, text: "批准", decisionActor: { ...actor, textDecision } })).toMatchObject({ outcome: "success" });
    expect(await pending).toEqual({ behavior: "allow", scope: "once" });
  } finally { controller.abort(); }
});
