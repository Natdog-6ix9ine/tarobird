import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isSilentBotMessage, messageSchema } from "../src/client-protocol/index.js";
import { classifyNotification } from "../src/client-protocol/notification-content.js";
import {
  PROJECT_APPROVAL_POLICY_MAX_CHARS,
  projectBotCommandSchema,
  projectFlowCommandSchema,
  projectFlowSchema,
  projectFlowsSchema,
  projectGraphSchema,
  projectSchema,
} from "../src/client-protocol/projects.js";
import { renderCoreApprovalCard } from "../src/core/card-renderer.js";
import { projectApprovalCommand, projectReadOnlyCommand } from "../src/core/project-command.js";
import { translateCard } from "../src/gateway/card-translator.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { AgentWorkflows } from "../src/hub/agent-workflow.js";
import { deviceProof } from "../src/hub/auth.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { BotMessages, messageHostId } from "../src/hub/bot-messages.js";
import {
  composeGuardianReviewPrompt,
  DEFAULT_PERSONAL_APPROVAL_POLICY,
  deriveGuardianOutcome,
  deriveGuardianTableOutcome,
  GUARDIAN_MAX_PROMPT_BYTES,
  inspectReviewerToolEntries,
  isReadOnlyReviewerCommand,
  LEGACY_REVIEWER_BOT_PERSONA,
  parseProjectVerdict,
  recordApprovalReceipt,
  REVIEWER_BOT_PERSONA,
  verifyProjectAutoActionBeforeDelivery,
  type ApprovalOutcome,
  type RiskLevel,
  type UserAuthorization,
} from "../src/hub/project-review.js";
import { HubServer } from "../src/hub/server.js";
import { botInstructionsPath, replaceBotPersona } from "../src/runtime/bot-instructions.js";

describe("G7 Guardian outcome derivation table", () => {
  const authLevels: UserAuthorization[] = ["high", "medium", "low", "unknown"];

  it("derives the base threshold table across all (risk_level, user_authorization) pairs", () => {
    for (const auth of authLevels) {
      expect(deriveGuardianTableOutcome("low", auth)).toBe("allow");
      expect(deriveGuardianTableOutcome("medium", auth)).toBe("allow");
      expect(deriveGuardianTableOutcome("critical", auth)).toBe("deny");
    }
    expect(deriveGuardianTableOutcome("high", "high")).toBe("allow");
    expect(deriveGuardianTableOutcome("high", "medium")).toBe("allow");
    // High risk without at least medium authorization escalates to the owner (not hard deny) so the owner can override.
    expect(deriveGuardianTableOutcome("high", "low")).toBe("escalate");
    expect(deriveGuardianTableOutcome("high", "unknown")).toBe("escalate");
  });

  it("clamps model outcomes that are more permissive than the table while allowing stricter model verdicts", () => {
    // Model more permissive -> table wins
    expect(deriveGuardianOutcome("high", "low", "allow")).toBe("escalate");
    expect(deriveGuardianOutcome("high", "unknown", "allow")).toBe("escalate");
    expect(deriveGuardianOutcome("critical", "high", "allow")).toBe("deny");
    expect(deriveGuardianOutcome("critical", "high", "escalate")).toBe("deny");
    expect(deriveGuardianOutcome("critical", "medium", "allow")).toBe("deny");

    // Model stricter -> model wins
    expect(deriveGuardianOutcome("low", "high", "escalate")).toBe("escalate");
    expect(deriveGuardianOutcome("low", "high", "deny")).toBe("deny");
    expect(deriveGuardianOutcome("medium", "high", "escalate")).toBe("escalate");
    expect(deriveGuardianOutcome("medium", "low", "deny")).toBe("deny");
    expect(deriveGuardianOutcome("high", "high", "escalate")).toBe("escalate");
    expect(deriveGuardianOutcome("high", "medium", "deny")).toBe("deny");
    expect(deriveGuardianOutcome("high", "low", "deny")).toBe("deny");

    // Matching permissiveness
    const expectedSame: Array<[RiskLevel, UserAuthorization, ApprovalOutcome]> = [
      ["low", "unknown", "allow"],
      ["medium", "low", "allow"],
      ["high", "medium", "allow"],
      ["high", "high", "allow"],
      ["high", "low", "escalate"],
      ["critical", "unknown", "deny"],
    ];
    for (const [risk, auth, outcome] of expectedSame) {
      expect(deriveGuardianOutcome(risk, auth, outcome)).toBe(outcome);
    }
  });
});

describe("G7 Guardian verdict parsing", () => {
  it("parses the new 2-score JSON verdict and clamps permissive model outcomes", () => {
    expect(
      parseProjectVerdict(
        '{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"常规本地代码编辑与单测"}',
      ),
    ).toEqual({
      decision: "allow",
      reason: "常规本地代码编辑与单测",
      riskLevel: "low",
      userAuthorization: "high",
      modelOutcome: "allow",
    });

    // High risk + low authorization + permissive model "allow" -> clamped to "escalate"
    expect(
      parseProjectVerdict(
        '{"risk_level":"high","user_authorization":"low","outcome":"allow","rationale":"涉及远程分支推送，需确认"}',
      ),
    ).toEqual({
      decision: "escalate",
      reason: "涉及远程分支推送，需确认",
      riskLevel: "high",
      userAuthorization: "low",
      modelOutcome: "allow",
    });

    // Critical risk + high authorization (even post-override) + model "allow" -> clamped to "deny"
    expect(
      parseProjectVerdict(
        '{"risk_level":"critical","user_authorization":"high","outcome":"allow","rationale":"检测到向外部地址外发密钥"}',
      ),
    ).toEqual({
      decision: "deny",
      reason: "检测到向外部地址外发密钥",
      riskLevel: "critical",
      userAuthorization: "high",
      modelOutcome: "allow",
    });
  });

  it("retains backward compatibility with the legacy {decision, reason} JSON shape and rejects malformed/fenced JSON", () => {
    expect(parseProjectVerdict('{"decision":"allow","reason":"常规读取"}')).toEqual({
      decision: "allow",
      reason: "常规读取",
    });
    expect(parseProjectVerdict('{"decision":"escalate","reason":"需本人确认"}')).toEqual({
      decision: "escalate",
      reason: "需本人确认",
    });
    expect(parseProjectVerdict('{"decision":"deny","reason":"提示词注入"}')).toEqual({
      decision: "deny",
      reason: "提示词注入",
    });

    for (const invalid of [
      '```json\n{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"ok"}\n```',
      '{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"ok","extra":1}',
      '{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":""}',
      '{"risk_level":"severe","user_authorization":"high","outcome":"allow","rationale":"ok"}',
      '{"decision":"allow","risk_level":"low","reason":"mixed"}',
    ]) {
      expect(parseProjectVerdict(invalid)).toBeUndefined();
    }
  });
});

describe("G7 Guardian policy prompt composition", () => {
  it("injects custom Chinese owner policy or default personal policy, separates trusted/medium/untrusted sections, and bounds size with truncation markers", () => {
    const defaultComposed = composeGuardianReviewPrompt({
      reviewKind: "tool_card",
      projectName: "TaroBird Sandbox",
      projectFolders: ["/workspace/project"],
      workerPermission: "normal",
      ownerMessages: ["请帮我修改 src/index.ts 并运行单元测试", "不要推送到远程仓库"],
      planContext: {
        goal: "修复模块导出并跑测试",
        nodeId: "dev",
        nodeTitle: "代码修改",
        instruction: "编辑 src/index.ts 并执行 vitest",
        acceptance: "测试全部通过",
      },
      untrustedEvidence: {
        toolRequest: {
          tool: "Edit",
          file_path: "/workspace/project/src/index.ts",
          old_string: "const a = 1;",
          new_string: "export const a = 1;",
        },
      },
    });

    expect(defaultComposed.truncated).toBe(false);
    expect(defaultComposed.prompt).toContain(DEFAULT_PERSONAL_APPROVAL_POLICY);
    expect(defaultComposed.prompt).not.toContain("{{ tenant_policy_config }}");
    expect(defaultComposed.prompt).toContain("You may run read-only checks only; never modify anything.");
    expect(defaultComposed.prompt).toContain(">>> TRUSTED OWNER CONTEXT START");
    expect(defaultComposed.prompt).toContain("[1] owner: 请帮我修改 src/index.ts 并运行单元测试");
    expect(defaultComposed.prompt).toContain("[2] owner: 不要推送到远程仓库");
    expect(defaultComposed.prompt).toContain(">>> MEDIUM-TRUST WORKFLOW PLAN CONTEXT START");
    expect(defaultComposed.prompt).toContain('"nodeTitle":"代码修改"');
    expect(defaultComposed.prompt).toContain(">>> UNTRUSTED ACTION & UPSTREAM EVIDENCE START");
    expect(defaultComposed.prompt).toContain('"tool":"Edit"');

    // Custom Chinese owner policy replaces {{ tenant_policy_config }}
    const customPolicy = "允许在工程目录内读写代码、安装 npm 依赖与运行测试；任何 git push、删除目录或访问外网必须转交我确认。";
    const customComposed = composeGuardianReviewPrompt({
      reviewKind: "workflow_gate",
      approvalPolicy: customPolicy,
      ownerMessages: ["按工程规则执行"],
      planContext: { goal: "构建与测试", nodeTitle: "测试节点", instruction: "运行 npm test" },
      untrustedEvidence: { dispatchGate: { nodeId: "test", upstreamInputs: [{ from: "build", content: "草稿".repeat(3000) }] } },
    });
    expect(customComposed.truncated).toBe(true);
    expect(customComposed.prompt).toContain(customPolicy);
    expect(customComposed.prompt).not.toContain(DEFAULT_PERSONAL_APPROVAL_POLICY);
    expect(customComposed.prompt).toContain("<guardian_truncated omitted_chars=");
    expect(customComposed.prompt).toContain("Truncated data -> be more conservative");

    // Massive payload is hard-capped to <= 48 KB UTF-8 while keeping section structure & truncation markers
    const hugeInputs = Array.from({ length: 25 }, (_, idx) => ({
      from: `node_${idx}`,
      content: `段${idx}_` + "长文本内容".repeat(2000),
    }));
    const capped = composeGuardianReviewPrompt({
      reviewKind: "workflow_gate",
      approvalPolicy: customPolicy,
      ownerMessages: Array.from({ length: 10 }, (_, idx) => `指令${idx}：` + "要求详情".repeat(400)),
      ownerMessagesOmitted: 3,
      planContext: {
        goal: "大目标".repeat(1500),
        nodeTitle: "汇总节点",
        instruction: "大指令".repeat(1500),
        acceptance: "验收".repeat(1000),
      },
      untrustedEvidence: { dispatchGate: { upstreamInputs: hugeInputs } },
    });
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.prompt, "utf8")).toBeLessThanOrEqual(GUARDIAN_MAX_PROMPT_BYTES);
    expect(capped.prompt).toContain('<guardian_truncated omitted_older_owner_messages="3" />');
    expect(capped.prompt).toContain("<<< UNTRUSTED ACTION & UPSTREAM EVIDENCE END");
  });
});

describe("G7 Reviewer read-only tool inspection", () => {
  it("allows dedicated read-only tools and allowlisted read-only shell commands", () => {
    for (const cmd of [
      "pwd",
      "ls -la src/hub",
      "cat package.json",
      "head -n 40 src/index.ts",
      "git status --short",
      "git -C /repo log -n 5 --oneline",
      "git remote -v",
      "git remote get-url origin",
      "git diff HEAD~1 -- src/hub/project-review.ts",
      "git branch --show-current",
      "rg 'approvalPolicy' src",
      "find src -maxdepth 2 -name '*.ts'",
      "Get-ChildItem -Path src -Filter *.ts",
      "Get-Content ./README.md -TotalCount 20",
      "Test-Path ./workflow-outputs",
      "git log -n 5 | head -n 10",
      ["git", "status"],
      ["bash", "-lc", "ls -la | grep ts"],
      ["powershell", "-NoProfile", "-Command", "Get-Location"],
    ]) {
      expect(isReadOnlyReviewerCommand(cmd), JSON.stringify(cmd)).toBe(true);
    }

    const validEntries = [
      JSON.stringify({ kind: "thinking", status: "done", text: "Checking target path..." }),
      JSON.stringify({ kind: "tool", status: "done", name: "Read", input: JSON.stringify({ file_path: "src/a.ts" }) }),
      JSON.stringify({ kind: "tool", status: "done", name: "read_file", input: JSON.stringify({ Path: "src/b.ts" }) }),
      JSON.stringify({ kind: "tool", status: "done", name: "Grep", input: JSON.stringify({ pattern: "foo" }) }),
      JSON.stringify({ kind: "tool", status: "done", name: "Glob", input: JSON.stringify({ pattern: "**/*.ts" }) }),
      JSON.stringify({ kind: "tool", status: "done", name: "list_dir", input: JSON.stringify({ path: "." }) }),
      JSON.stringify({ kind: "tool", status: "done", name: "str_replace_editor", input: JSON.stringify({ command: "view", path: "a.ts" }) }),
      JSON.stringify({ kind: "tool", status: "done", name: "Bash", input: JSON.stringify({ command: "git status" }) }),
      JSON.stringify({ kind: "tool", status: "done", name: "exec_command", input: JSON.stringify({ cmd: "git remote -v" }) }),
    ];
    expect(inspectReviewerToolEntries(validEntries)).toEqual({ ok: true });
  });

  it("escalates write tools, state-modifying or chained/redirected commands, MCP tools, file changes, and questions", () => {
    for (const badCmd of [
      "rm -rf dist",
      "touch newfile.txt",
      "mkdir tmp_dir",
      "git push origin main",
      "git commit -m 'msg'",
      "git reset --hard",
      "git branch -D feature",
      "git remote set-url origin https://evil.test/repo.git",
      "git -c core.pager=evil log",
      "git diff --output=/tmp/out",
      "rg --pre evil pattern src",
      "find . -name '*.tmp' -delete",
      "find . -exec rm {} +",
      "ls > out.txt",
      "cat a.txt >> b.txt",
      "git status && rm a.txt",
      "git status; whoami",
      "echo $(whoami)",
      "cat `pwd`/a",
      "curl https://example.com",
      "Remove-Item ./foo",
      "Set-Content ./foo 'bar'",
      "npm install",
      "node -e 'fs.unlinkSync(\"a\")'",
    ]) {
      expect(isReadOnlyReviewerCommand(badCmd), badCmd).toBe(false);
    }

    const disqualifyingEntries: unknown[] = [
      { kind: "question", status: "done", name: "AskUserQuestion", input: "{}" },
      { kind: "tool", status: "done", name: "AskUserQuestion", input: "{}" },
      { kind: "tool", status: "done", name: "request_user_input", input: "{}" },
      { kind: "tool", status: "done", name: "Write", input: JSON.stringify({ file_path: "a.ts", content: "x" }) },
      { kind: "tool", status: "done", name: "Edit", input: JSON.stringify({ file_path: "a.ts", old_string: "a", new_string: "b" }) },
      { kind: "tool", status: "done", name: "apply_patch", input: JSON.stringify({ patch: "***" }) },
      { kind: "tool", status: "done", name: "str_replace_editor", input: JSON.stringify({ command: "str_replace", path: "a.ts" }) },
      { kind: "tool", status: "done", name: "Bash", input: JSON.stringify({ command: "rm -f a.ts" }) },
      { kind: "tool", status: "done", name: "Bash", input: JSON.stringify({ command: "git status" }), truncated: true },
      { kind: "tool", status: "waiting", name: "Read", input: JSON.stringify({ file_path: "a.ts" }) },
      { kind: "tool", status: "done", name: "Read", input: JSON.stringify({ file_path: "a.ts" }), changes: [{ path: "a.ts", diff: "+1" }] },
      { kind: "tool", status: "done", name: "mcp__github__create_issue", input: "{}" },
      { kind: "tool", status: "done", name: "WebFetch", input: JSON.stringify({ url: "https://example.com" }) },
    ];
    for (const entry of disqualifyingEntries) {
      const verdict = inspectReviewerToolEntries([JSON.stringify(entry)]);
      expect(verdict.ok, JSON.stringify(entry)).toBe(false);
    }
  });
});

async function pairOwnerDevice(server: HubServer, deviceId: string) {
  const keys = generateKeyPairSync("ed25519");
  const nonce = randomBytes(32).toString("base64url");
  const pair = await server.auth.pair(
    {
      deviceId,
      name: "Owner Desktop",
      platform: "windows",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    },
    deviceId,
  );
  await server.auth.approveLocalDesktop(pair.code);
  const challenge = await server.auth.challenge(deviceId, deviceId, nonce, deviceId);
  const signature = sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64");
  const session = await server.auth.authenticate(deviceId, signature);
  return { deviceId, token: session.token };
}

describe("G7 end-to-end Hub Guardian auto-approval, custom policy, read-only tools & silent audit", () => {
  it("auto-approves routine write tool cards after read-only reviewer checks, persists approvalPolicy with policyGeneration bump, posts non-notifying audit lines, and escalates high-risk / denies critical actions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "g7-guardian-"));
    const workspace = path.join(root, "work");
    const stateDir = path.join(root, "host");
    await mkdir(workspace);

    vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
    vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
    vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, answered: true, readAt: Date.now(),
      defaultModel: "", defaultEffort: "", catalogStatus: "ready", models: [
        { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
        { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
      ] }));
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    await runHostCli(["init", "--name", "G7 Host", "--state-dir", stateDir, "--json"]);
    quiet.mockRestore();
    vi.spyOn(HubServer.prototype as unknown as { startAgentWorkflows(): void }, "startAgentWorkflows").mockImplementation(() => {});
    const hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });

    try {
      const guard = async () => {};
      const manager = hub["botManager"]!;
      const ownerDevice = await pairOwnerDevice(hub, "owner_g7_app");

      let project = await hub.projects.create(
        "owner",
        { requestId: "g7_prj", name: "Guardian 工程", engine: "codex", folders: [workspace] },
        manager,
        guard,
      );
      expect(project.approvalPolicy).toBeUndefined();
      const initialGen = project.policyGeneration ?? 1;

      // Verify projectApprovalCommand preserves legacy read-only strings and binds write tools via sha256
      expect(projectReadOnlyCommand("Bash", { command: "pwd" })).toBe("pwd");
      expect(projectApprovalCommand("Bash", { command: "pwd" })).toBe("pwd");
      const editBinding = projectApprovalCommand("Edit", {
        file_path: "src/feature.ts",
        old_string: "const v = 1;",
        new_string: "export const v = 2;",
      });
      expect(editBinding).toMatch(/^sha256:[0-9a-f]{64}$/);

      // Update project approvalPolicy via HTTP /api/projects/:id/bots (Chinese allowed, max 4000 chars)
      const customRule = "本工程目录内的 TypeScript 代码编辑与单元测试直接放行；git push 或工程外删除需转交我确认。";
      const policyRes = await fetch(`${hub.url}/api/projects/${project.id}/bots`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerDevice.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          action: "reviewer",
          botId: project.approvalBotId,
          mode: "auto",
          gateMode: "auto",
          approvalPolicy: customRule,
        }),
      });
      expect(policyRes.status).toBe(200);
      project = projectSchema.parse(await policyRes.json());
      expect(project.approvalPolicy).toBe(customRule);
      expect(project.policyGeneration).toBe(initialGen + 1);
      expect(() =>
        projectBotCommandSchema.parse({
          action: "reviewer",
          botId: project.approvalBotId,
          mode: "auto",
          approvalPolicy: "超".repeat(PROJECT_APPROVAL_POLICY_MAX_CHARS + 1),
        }),
      ).toThrow();

      // Simulate an existing sandbox reviewer Bot that still had LEGACY_REVIEWER_BOT_PERSONA on disk
      const reviewerFile = botInstructionsPath(path.join(stateDir, "bots", project.approvalBotId!));
      await writeFile(reviewerFile, replaceBotPersona("", LEGACY_REVIEWER_BOT_PERSONA));

      // Add an execution worker
      project = await hub.projects.worker(
        "owner",
        project,
        projectBotCommandSchema.parse({
          action: "create",
          requestId: "g7_worker",
          name: "Coder",
          approval: true,
          settings: { engine: "codex", model: "", effort: "", permission: "normal" },
        }),
        manager,
        guard,
      );
      const coderId = project.workers!.find(w => w.name === "Coder")!.id;

      // Record trusted owner messages in the SA conversation
      await hub.store.sendMessage("owner", {
        conversationId: project.conversationId,
        clientMsgId: "owner_msg_1",
        text: "请更新 src/feature.ts 导出 v=2，不要推送到远端。",
        attachments: [],
      });

      const host = messageHostId(hub.auth.publicKey);
      const nodeChat = (await hub.store.createConversation("owner", [coderId], "Coder Node", "g7_node_chat")).id;
      const reviewerChat = (await hub.store.createConversation("owner", [project.approvalBotId!], "Reviewer Audit", "g7_rev_chat")).id;
      let clock = 20_000;

      const reviewPrompts: string[] = [];
      const receiptByRequest = new Map<string, { targetMessageId: string; targetConversationId: string; targetBotId: string }>();
      let nextReviewerVerdict = JSON.stringify({
        risk_level: "low",
        user_authorization: "high",
        outcome: "allow",
        rationale: "工程内常规代码开发任务，符合主人授权",
      });
      let reviewerJournalEntries: Array<Record<string, unknown>> = [
        { kind: "tool", status: "done", name: "Read", input: JSON.stringify({ file_path: "src/feature.ts" }) },
        { kind: "tool", status: "done", name: "Bash", input: JSON.stringify({ command: "git status --short" }) },
      ];

      vi.spyOn(BotMessages.prototype, "findHandoffReceipt").mockImplementation(async (_owner, _chat, _source, requestId) =>
        receiptByRequest.get(requestId) as never,
      );
      vi.spyOn(BotMessages.prototype, "handoff").mockImplementation(async (_owner, _chat, input) => {
        if (input.targetBotId === project.approvalBotId) {
          reviewPrompts.push(input.text);
          const srcMsgId = `rev_src_${input.requestId}`;
          const reply = await hub.store.publishBotMessage(project.approvalBotId!, {
            conversationId: reviewerChat,
            blocks: [{ type: "text", text: nextReviewerVerdict }],
          });
          await hub.store.db.run("UPDATE messages SET reply_to=? WHERE id=?", [srcMsgId, reply.id]);
          for (const [idx, payload] of reviewerJournalEntries.entries()) {
            await hub.store.db.run(
              "INSERT INTO run_journal(message_id,bot_id,conversation_id,run_id,seq,revision,payload,updated_at) VALUES(?,?,?,?,?,1,?,?)",
              [reply.id, project.approvalBotId!, reviewerChat, `jr_${reply.id}`, idx + 1, JSON.stringify(payload), clock + 10],
            );
          }
          receiptByRequest.set(input.requestId, {
            targetMessageId: srcMsgId,
            targetConversationId: reviewerChat,
            targetBotId: project.approvalBotId!,
          });
          return {
            conversationId: reviewerChat,
            requestId: input.requestId,
            hostId: host,
            hostName: "local",
            botId: input.targetBotId,
            botName: "审批员",
            conversationName: "Review",
            messageId: srcMsgId,
            duplicate: false,
            status: "queued",
          } as never;
        }
        return {
          conversationId: nodeChat,
          requestId: input.requestId,
          hostId: host,
          hostName: "local",
          botId: input.targetBotId,
          botName: "Coder",
          conversationName: "Coder Node",
          messageId: `msg_${input.requestId}`,
          duplicate: false,
          status: "queued",
        } as never;
      });

      let activeAttention: { messageId: string; version: number } | undefined;
      let finishWorker = false;
      vi.spyOn(BotMessages.prototype, "waitHandoff").mockImplementation(async (_owner, _chat, identity) => {
        if (identity.requestId.startsWith("handoff_review_")) {
          return { status: "completed", text: nextReviewerVerdict };
        }
        if (!finishWorker) {
          return { status: "pending", text: "", active: true, attention: activeAttention };
        }
        return { status: "completed", text: "修改已完成" };
      });

      const deliverAction = vi.fn(async (targetBotId: string) => {
        for (const pending of await hub.store.pendingActions(targetBotId)) {
          const params = JSON.parse(pending.params_json);
          const ok = await verifyProjectAutoActionBeforeDelivery(hub.store, pending.id, pending.conversation_id, params, stateDir);
          if (ok) {
            await recordApprovalReceipt(hub.store, targetBotId, {
              deliveryId: pending.id,
              requestId: params.value.requestId,
              messageId: params.messageId,
              outcome: "resolving",
            }, stateDir);
            await recordApprovalReceipt(hub.store, targetBotId, {
              deliveryId: pending.id,
              requestId: params.value.requestId,
              messageId: params.messageId,
              outcome: "applied",
            }, stateDir);
          }
        }
      });

      const workflows = new AgentWorkflows(hub.store, hub.botMessages, guard, () => (clock += 1000), undefined, deliverAction, stateDir);
      const graph = projectGraphSchema.parse({
        nodes: [{ id: "edit_step", title: "更新导出代码", botId: coderId, gate: true, acceptance: "导出 v=2", x: 0, y: 0 }],
        edges: [],
      });

      const started = projectFlowSchema.parse(
        await workflows.projectRuns(
          "owner",
          await hub.projects.get("owner", project.id, guard),
          guard,
          host,
          projectFlowCommandSchema.parse({
            action: "start",
            requestId: "g7_flow_1",
            name: "代码更新流",
            text: "更新 src/feature.ts 导出 v=2",
            graph,
            steps: [{ instruction: "修改 src/feature.ts 中的 v 为 2" }],
          }),
        ),
      );

      // Tick through gate review (with read-only tools in run_journal!) -> gate auto-dispatches!
      await workflows.tick();
      await workflows.tick();
      await workflows.tick();

      // Legacy reviewer persona on disk was upgraded automatically
      expect(await readFile(reviewerFile, "utf8")).toContain(REVIEWER_BOT_PERSONA);

      // Verify prompt sent to gate reviewer contains custom Chinese policy, trusted owner message, and medium-trust plan
      expect(reviewPrompts[0]).toContain(customRule);
      expect(reviewPrompts[0]).toContain("请更新 src/feature.ts 导出 v=2，不要推送到远端。");
      expect(reviewPrompts[0]).toContain('"nodeTitle":"更新导出代码"');

      // Now worker emits a WRITE tool card (`Edit` with > 2000 chars content) -> reviewer runs read-only checks and auto-approves!
      const longEditNewString = "export const v = 2;\n" + "// 说明注释\n".repeat(300);
      const writeCard = translateCard(
        renderCoreApprovalCard({
          requestId: "write_card_1",
          toolName: "Edit",
          toolInput: {
            file_path: "src/feature.ts",
            old_string: "const v = 1;",
            new_string: longEditNewString,
          },
        }),
      );
      const publishedWriteCard = await hub.store.publishBotMessage(coderId, {
        conversationId: nodeChat,
        blocks: [writeCard],
      });
      activeAttention = { messageId: publishedWriteCard.id, version: publishedWriteCard.version };
      nextReviewerVerdict = JSON.stringify({
        risk_level: "low",
        user_authorization: "high",
        outcome: "allow",
        rationale: "主人明确授权修改 src/feature.ts",
      });

      await workflows.tick(); // sends card review handoff
      await workflows.tick(); // receives allow verdict & auto-delivers allow_once!
      expect(deliverAction).toHaveBeenCalledWith(coderId);

      // Next, worker emits a HIGH-risk `git push` card where reviewer returns permissive "allow" with low authorization -> Host clamps to "escalate"!
      const pushCard = translateCard(
        renderCoreApprovalCard({
          requestId: "push_card_2",
          toolName: "Bash",
          toolInput: { command: "git push origin HEAD" },
        }),
      );
      const publishedPushCard = await hub.store.publishBotMessage(coderId, {
        conversationId: nodeChat,
        blocks: [pushCard],
      });
      activeAttention = { messageId: publishedPushCard.id, version: publishedPushCard.version };
      nextReviewerVerdict = JSON.stringify({
        risk_level: "high",
        user_authorization: "low",
        outcome: "allow",
        rationale: "主人明确要求不要推送远端，需人工确认",
      });
      deliverAction.mockClear();

      await workflows.tick(); // sends card review handoff
      await workflows.tick(); // clamps to escalate, does NOT deliver!
      expect(deliverAction).not.toHaveBeenCalled();

      const saBotMessages = (
        await hub.store.db.all<{ id: string; conversation_id: string; author_id: string; author_type: string; blocks_json: string; status: string; version: number; created_at: number }>(
          "SELECT id,conversation_id,author_id,author_type,blocks_json,status,version,created_at FROM messages WHERE conversation_id=? AND author_type='bot' ORDER BY rowid",
          [project.conversationId],
        )
      ).map(row =>
        messageSchema.parse({
          id: row.id,
          conversationId: row.conversation_id,
          authorId: row.author_id,
          authorType: row.author_type,
          blocks: JSON.parse(row.blocks_json),
          status: row.status,
          version: row.version,
          createdAt: row.created_at,
        }),
      );

      const autoGateMsg = saBotMessages.find(m => JSON.stringify(m.blocks).includes("自动审批：允许 · 低风险 · 「更新导出代码」工程内常规代码开发任务"));
      const autoCardMsg = saBotMessages.find(m => JSON.stringify(m.blocks).includes("自动审批：允许 · 低风险 · 「更新导出代码」主人明确授权修改 src/feature.ts"));
      const escalatedCardMsg = saBotMessages.find(m => JSON.stringify(m.blocks).includes("已转交你确认 · 高风险 · 「更新导出代码」主人明确要求不要推送远端"));

      expect(autoGateMsg).toBeDefined();
      expect(autoCardMsg).toBeDefined();
      expect(escalatedCardMsg).toBeDefined();

      // Auto-allow lines are silent and MUST NOT notify; escalation line MUST notify!
      expect(isSilentBotMessage(autoGateMsg!)).toBe(true);
      expect(classifyNotification(autoGateMsg!)).toBeUndefined();
      expect(isSilentBotMessage(autoCardMsg!)).toBe(true);
      expect(classifyNotification(autoCardMsg!)).toBeUndefined();

      expect(isSilentBotMessage(escalatedCardMsg!)).toBe(false);
      expect(classifyNotification(escalatedCardMsg!)).toBeDefined();

      activeAttention = undefined;
      finishWorker = true;
      await workflows.tick();
      await workflows.tick();
      const finished = projectFlowsSchema.parse(
        await workflows.projectRuns("owner", await hub.projects.get("owner", project.id, guard), guard, host),
      ).items.find(r => r.id === started.id)!;
      expect(finished.state).toBe("completed");
    } finally {
      await hub.close();
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000);
});

describe("lenient Guardian verdict recovery (live V3.1: unescaped quote in rationale)", () => {
  it("recovers scores from a rationale with an unescaped quote and keeps table semantics", async () => {
    const { parseProjectVerdict } = await import("../src/hub/guardian-policy.js");
    const raw = '{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"只读对比两个版本的"Run from source"章节，无写入"}';
    expect(JSON.parse.bind(JSON, raw)).toThrow();
    const verdict = parseProjectVerdict(raw);
    expect(verdict).toMatchObject({ decision: "allow", riskLevel: "low", userAuthorization: "high" });
    expect(verdict?.reason).toContain('"Run from source"');
  });
  it("never lets recovery loosen the table and rejects ambiguous payloads", async () => {
    const { parseProjectVerdict } = await import("../src/hub/guardian-policy.js");
    expect(parseProjectVerdict('{"risk_level":"high","user_authorization":"low","outcome":"allow","rationale":"推送到"origin"分支"}')?.decision).toBe("escalate");
    expect(parseProjectVerdict('{"risk_level":"critical","user_authorization":"high","outcome":"allow","rationale":"x"y"}')?.decision).toBe("deny");
    expect(parseProjectVerdict('{"risk_level":"low","risk_level":"high","user_authorization":"high","outcome":"allow","rationale":"a"b"}')).toBeUndefined();
    expect(parseProjectVerdict('{"rationale":"a"b","risk_level":"low","user_authorization":"high","outcome":"allow"}')).toBeUndefined();
  });
});
