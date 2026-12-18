import { describe, expect, it } from "vitest";
import type { Block, Message } from "../../src/client-protocol/index.js";
import type { RunSummary } from "../../src/client-protocol/run.js";
import { applyCoreEngineEvent, initialCoreRunState, renderCoreRunCard } from "../../src/core/card-renderer.js";
import { withChannelProfile } from "../../src/core/channel-profile.js";
import { createRunRecord } from "../../src/core/run-record.js";
import { translateCard } from "../../src/gateway/card-translator.js";
import { finalAnswerCases, splitReply } from "../../tests/helpers/turn-output.js";
import { runOutput } from "../src/run-presentation.js";
import { groupBackgroundTasks, taskGroupDisplay } from "../src/background-task-groups.js";

const markdown = (text: string, id?: string) => ({ type: "markdown" as const, text, id });

describe("answer boundaries", () => {
  it.each(finalAnswerCases)("shows the final answer: $name", ({ card, answer }) => {
    expect(runOutput(card, true).prose.map(entry => entry.text)).toEqual(answer);
  });

  it("reads the actual gateway projection through streaming, a tool and settlement", () => {
    let state = initialCoreRunState("chat");
    state.nativeRun = createRunRecord();
    const render = () => {
      const { appRun, ...card } = withChannelProfile("gateway", () => renderCoreRunCard(state));
      expect(appRun).toBeDefined();
      return translateCard(card);
    };
    state = applyCoreEngineEvent(state, { type: "assistant_text", text: "Early note", delta: true });
    state = applyCoreEngineEvent(state, { type: "tool_use", toolName: "Read", toolUseId: "read", toolInput: {} });
    state = applyCoreEngineEvent(state, { type: "tool_result", toolUseId: "read", output: "Tool output" });
    state = applyCoreEngineEvent(state, { type: "assistant_text", text: "First", delta: true });
    state = applyCoreEngineEvent(state, { type: "assistant_text", text: "\n\nSecond", delta: true });
    expect(runOutput(render(), false).prose.map(entry => entry.text)).toEqual(["Early note", "First\n\nSecond"]);
    state = applyCoreEngineEvent(state, { type: "result", text: "First\n\nSecond" });
    const final = render();
    expect(runOutput(final, true).prose.map(entry => entry.text)).toEqual(["First\n\nSecond"]);
    expect(final.elements.some(entry => entry.type === "collapsible")).toBe(true);
  });

  it("keeps consecutive final segments and never uses the highest md index as the boundary", () => {
    const block = splitReply("First", "Second");
    const { prose, intermediate } = runOutput(block, true);
    expect(prose.map(entry => entry.text)).toEqual(["First", "Second"]);
    expect(intermediate.map(entry => entry.text)).toEqual(["Early note"]);
    expect(runOutput({ ...block, elements: block.elements.filter(entry => entry.type !== "collapsible") }, true).prose).toHaveLength(3);
    expect(runOutput({ ...block, elements: [markdown("Only body")] }, true).prose[0]?.text).toBe("Only body");
    const partial = { ...block, extra: { nativeRun: { phase: "partial" } } };
    expect(runOutput(partial, false).prose.map(entry => entry.text)).toEqual(["Early note", "First", "Second"]);
  });
});

function row(id: string, phase: RunSummary["phase"], scoped = true): Message {
  const run: RunSummary = { version: 1, id, revision: 1, phase, startedAt: 10, updatedAt: 12, count: 0, completed: 0, failed: 0, truncated: false };
  const block: Block = { type: "card", elements: [markdown("Status"), markdown(id)], extra: scoped ? {
    scopedRun: run, backgroundTask: { version: 1, origin: "bound" },
    backgroundTaskGroup: { version: 1, groupId: "group", runId: id, scopeId: id },
  } : { nativeRun: run } };
  return { id, conversationId: "chat", authorType: "bot", authorId: "sa", replyTo: "question", createdAt: 10, version: 1, status: "complete", blocks: [block] };
}

describe("turn projections", () => {
  it.each(["working", "answering", "delivering", "waiting_approval", "waiting_answer", "error", "stopped", "interrupted", "partial", "done"] as const)("only folds a confirmed success: %s", phase => {
    const result = groupBackgroundTasks([row("main", "done", false), row("child", phase)]);
    expect(taskGroupDisplay(result.byTurn.get("main")![0]!) === "done").toBe(phase === "done");
  });

  it("does not transfer scoped replies between parallel runs, authors, or questions", () => {
    const parent = row("parent", "working", false), child = row("child", "done");
    const mixed = { ...parent, blocks: [...parent.blocks, ...row("retry", "done", false).blocks] };
    expect(groupBackgroundTasks([mixed, child]).byTurn.size).toBe(0);
    expect(groupBackgroundTasks([parent, row("retry", "done", false), child]).byTurn.size).toBe(0);
    const others = [{ ...row("beta", "done"), authorId: "beta" }, { ...row("later", "done"), replyTo: "next" }];
    expect(groupBackgroundTasks([parent, child, ...others]).byTurn.get(parent.id)?.[0]?.tasks.map(task => task.message.id)).toEqual(["child"]);
  });

  it("keeps the independent review, artifacts and questions out of the task list", () => {
    const main = row("main", "done", false), report = row("review", "done"), files = row("files", "done"), input = row("input", "done");
    const card = report.blocks[0]!;
    if (card.type !== "card") throw new Error("expected card");
    delete card.extra!.backgroundTaskGroup;
    card.extra!.scopedTask = { version: 1, label: "Review", kind: "background" };
    files.blocks.push({ type: "file", attachmentId: "asset", name: "report.md", mime: "text/markdown", size: 12 });
    input.authorType = "user";
    const original = [main, files, report, input];
    const result = groupBackgroundTasks(original);
    expect(result.groups).toEqual([]);
    expect(result.messages).toEqual(original);
  });
});
