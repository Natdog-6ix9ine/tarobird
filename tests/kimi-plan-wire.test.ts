import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { KimiContinuationPlanReader } from "../src/codex/kimi-plan-wire.js";

const line = (record: Record<string, unknown>) => JSON.stringify({ agentId: "main", ...record }) + "\n";
const launch = (owner: number) => [
  { type: "turn.prompt", turnId: owner, origin: { kind: "user" } },
  { type: "context.append_loop_event", event: { type: "tool.call", turnId: String(owner), toolCallId: "sample-call" } },
  { type: "task.started", info: { taskId: "sample-task", parentToolCallId: "sample-call", kind: "process", detached: true } },
  { type: "turn.ended", turnId: owner },
  { type: "turn.prompt", turnId: 3, origin: { kind: "task", taskId: "sample-task" } },
].map(line).join("");
const plan = line({ type: "tools.update_store", key: "todo", value: [{ title: "步骤", status: "done" }] });
const ended = line({ type: "turn.ended", turnId: 3 });
const expected = [[{ content: "步骤", status: "completed" }]];

it("skips an oversized output record and resumes a partial UTF-8 record without duplicates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kimi-plan-wire-"));
  try {
    const main = path.join(root, "main");
    const wire = path.join(main, "wire.jsonl");
    await mkdir(main);
    const encoded = Buffer.from(plan);
    const split = encoded.indexOf(Buffer.from("步")) + 1;
    const output = line({ type: "context.append_loop_event", event: { type: "tool.result", output: "x".repeat(4 * 1024 * 1024 + 1) } });
    await writeFile(wire, Buffer.concat([Buffer.from(launch(1) + output), encoded.subarray(0, split)]));
    const reader = new KimiContinuationPlanReader("1");
    expect(await reader.read([wire], "3", "sample-task", true)).toEqual({ state: "pending", snapshots: [] });
    await appendFile(wire, encoded.subarray(split));
    expect((await reader.read([wire], "3", "sample-task", true)).snapshots).toEqual(expected);
    expect(await reader.read([wire], "3", "sample-task", false)).toEqual({ state: "pending", snapshots: [] });
    await appendFile(wire, ended);
    expect(await reader.read([wire], "3", "sample-task", false)).toEqual({ state: "ended", snapshots: expected });
    expect((await reader.read([wire], "3", "sample-task", false)).snapshots).toEqual(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["replace", "truncate"] as const)("revalidates ownership after a wire %s", async (change) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kimi-plan-wire-"));
  try {
    const main = path.join(root, "main");
    const wire = path.join(main, "wire.jsonl");
    await mkdir(main);
    await writeFile(wire, launch(1) + plan + ended);
    const reader = new KimiContinuationPlanReader("1");
    expect((await reader.read([wire], "3", "sample-task", false)).snapshots).toEqual(expected);
    if (change === "replace") await rename(wire, path.join(main, "old-wire.jsonl"));
    else {
      await writeFile(wire, "");
      expect((await reader.read([wire], "3", "sample-task", false)).snapshots).toEqual([]);
    }
    await writeFile(wire, launch(2) + plan + ended);
    expect((await reader.read([wire], "3", "sample-task", false)).snapshots).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not return a cached open review when a new user turn has entered the wire", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kimi-plan-wire-"));
  try {
    const main = path.join(root, "main");
    const wire = path.join(main, "wire.jsonl");
    await mkdir(main);
    await writeFile(wire, launch(1) + plan);
    const reader = new KimiContinuationPlanReader("1");
    expect((await reader.read([wire], "3", "sample-task", true)).snapshots).toEqual(expected);
    await appendFile(wire, line({ type: "turn.prompt", turnId: 4, origin: { kind: "user" } }));
    expect(await reader.read([wire], "3", "sample-task", true)).toEqual({ state: "unowned", snapshots: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("distinguishes an ended review with no store write from a pending write", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kimi-plan-wire-"));
  try {
    const main = path.join(root, "main");
    const wire = path.join(main, "wire.jsonl");
    await mkdir(main);
    await writeFile(wire, launch(1) + ended);
    const reader = new KimiContinuationPlanReader("1");
    expect(await reader.read([wire], "3", "sample-task", false)).toEqual({ state: "ended", snapshots: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
