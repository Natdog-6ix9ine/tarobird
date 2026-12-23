import { expect, it } from "vitest";
import { enforcePlanGates, instructionRisks } from "../src/hub/plan-risk.js";

const kinds = (text: string) => instructionRisks(text).map(risk => risk.kind).sort();

it("flags the L1 commit instruction that ran without any approval", () => {
  const l1 = "在当前仓库根目录把当前工作区的这些改动提交到本地 Git 仓库（只 commit，不 push、不联网、不发布）。先运行 git status 与 git diff --stat 查看所有改动";
  expect(kinds(l1)).toContain("git_write");
  expect(kinds(l1)).not.toContain("git_publish");
});

it("flags push, deletion, publishing, credentials and global config", () => {
  expect(kinds("git push origin main")).toContain("git_publish");
  expect(kinds("删除 docs/old 目录")).toContain("delete");
  expect(kinds("rm -rf build")).toContain("delete");
  expect(kinds("npm publish 到 npm")).toContain("publish");
  expect(kinds("读取 .env 里的 API key")).toContain("credentials");
  expect(kinds("git config user.email x@y")).toContain("git_write");
  expect(kinds("npm install -g pnpm")).toContain("system");
});

it("does not gate read-only or explicitly negated work", () => {
  expect(kinds("只读项目资料，只返回完整 Markdown 简报，禁止修改工作区")).toEqual([]);
  expect(kinds("统计 .md 文件数量，不要提交，不要删除任何文件")).toEqual([]);
  expect(kinds("运行 git status 和 git log 查看最近改动")).toEqual([]);
  expect(kinds("给 README 增加快速开始说明")).toEqual([]);
  expect(kinds("Summarise the diff. Do not push.")).toEqual([]);
});

it("forces gate:true on risky nodes only", () => {
  const nodes = [
    { title: "写文档", instruction: "写一份 CONTRIBUTING.md 草稿", gate: undefined as boolean | undefined },
    { title: "提交", instruction: "git commit -m 'docs'", gate: undefined as boolean | undefined },
  ];
  const applied = enforcePlanGates(nodes);
  expect([...applied.keys()]).toEqual([1]);
  expect(nodes[0]!.gate).toBeUndefined();
  expect(nodes[1]!.gate).toBe(true);
});
