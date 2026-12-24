import { describe, expect, it } from "vitest";
import {
  composeGuardianReviewPrompt,
  DEFAULT_PERSONAL_APPROVAL_POLICY,
  deriveGuardianOutcome,
  deriveGuardianTableOutcome,
  GUARDIAN_MAX_PROMPT_BYTES,
  inspectReviewerToolEntries,
  isReadOnlyReviewerCommand,
  parseProjectVerdict,
  type ApprovalOutcome,
  type RiskLevel,
  type UserAuthorization,
} from "../src/hub/guardian-policy.js";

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
      reviewKind: "tool_card",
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
      reviewKind: "tool_card",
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
  it("describes Claude task approvals as the owner's own account rights with no sandbox, and keeps sandbox wording for other engines", () => {
    const compose = (engine: string) => composeGuardianReviewPrompt({
      reviewKind: "tool_card",
      taskEscalation: { ownerText: "跑测试", worktree: "/work/project", engine },
      untrustedEvidence: {},
    });
    const claude = compose("claude");
    const dsh = compose("deepseek");
    expect(claude.prompt).toContain("with the owner's normal account rights; there is no sandbox");
    expect(claude.prompt).not.toContain("OUTSIDE the sandbox with full access");
    expect(dsh.prompt).toContain("OUTSIDE the sandbox with full access");
    expect(dsh.prompt).not.toContain("there is no sandbox");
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
