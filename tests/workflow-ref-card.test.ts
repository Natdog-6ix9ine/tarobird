import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Root } from "hast";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { blockSchema, blocksText, messageSchema } from "../src/client-protocol/index.js";
import {
  projectFlowCommandSchema,
  projectFlowSchema,
  projectFlowsSchema,
  readWorkflowRef,
  WORKFLOW_RUN_ID_REGEX,
  workflowRefSchema,
  type Project,
} from "../src/client-protocol/projects.js";
import { projectTurnInstructions } from "../src/gateway/agent-instructions.js";
import { AgentWorkflows } from "../src/hub/agent-workflow.js";
import { messageHostId, type BotMessages } from "../src/hub/bot-messages.js";
import { HubDatabase } from "../src/hub/database.js";
import { writeDeviceCapabilitiesInTransaction } from "../src/hub/local-controller.js";
import { HubStore } from "../src/hub/store.js";
import {
  annotateWorkflowReferences,
  extractWorkflowRunIds,
  resolveWorkflowCardDisplay,
  workflowReferenceParts,
} from "../client/src/teamwork/workflow-navigation.js";
import { serviceProof } from "./helpers/project-confirmation.js";

const SAMPLE_RUN_A = "flow_bee9a20123456789abcdef0123456789f439f7f6";
const SAMPLE_RUN_B = "flow_11223344556677889900aabbccddeeff00112233";

describe("workflowRefSchema and block extra preservation", () => {
  it("parses full and partial workflowRef objects tolerantly and rejects malformed shapes", () => {
    expect(WORKFLOW_RUN_ID_REGEX.test(SAMPLE_RUN_A)).toBe(true);
    expect(WORKFLOW_RUN_ID_REGEX.test("flow_bee9a2…f439f7f6")).toBe(false);

    const full = {
      projectId: "prj_0123456789abcdef0123456789abcdef",
      runId: SAMPLE_RUN_A,
      name: "项目概览",
      state: "running",
      completed: 1,
      total: 3,
      futureField: "ignored",
    };
    const parsedFull = workflowRefSchema.safeParse(full);
    expect(parsedFull.success).toBe(true);
    expect(parsedFull.data).toEqual({
      projectId: "prj_0123456789abcdef0123456789abcdef",
      runId: SAMPLE_RUN_A,
      name: "项目概览",
      state: "running",
      completed: 1,
      total: 3,
    });

    const minimal = workflowRefSchema.safeParse({ runId: SAMPLE_RUN_B });
    expect(minimal.success).toBe(true);
    expect(minimal.data).toEqual({ runId: SAMPLE_RUN_B });

    const customState = workflowRefSchema.safeParse({ runId: SAMPLE_RUN_B, state: "custom_future_state", completed: 0, total: 2 });
    expect(customState.success).toBe(true);

    for (const invalid of [{}, { runId: "" }, { runId: "../escape" }, { runId: SAMPLE_RUN_A, completed: -1 }, null, "flow"]) {
      expect(workflowRefSchema.safeParse(invalid).success).toBe(false);
      expect(readWorkflowRef({ extra: { workflowRef: invalid } })).toBeUndefined();
    }
    expect(readWorkflowRef(undefined)).toBeUndefined();
    expect(readWorkflowRef({})).toBeUndefined();
  });

  it("preserves extra.workflowRef through blockSchema and messageSchema", () => {
    const workflowRef = {
      projectId: "prj_demo",
      runId: SAMPLE_RUN_A,
      name: "代码审查",
      state: "completed",
      completed: 2,
      total: 2,
    };
    const block = blockSchema.parse({
      type: "text",
      text: "工作流更新 · 「代码审查」已完成",
      extra: { workflowRef },
    });
    expect(readWorkflowRef(block)).toEqual(workflowRef);

    const msg = messageSchema.parse({
      id: "msg_1",
      conversationId: "chat_1",
      authorId: "bot_sa",
      authorType: "bot",
      blocks: [block],
      status: "complete",
      version: 1,
      createdAt: 1000,
    });
    expect(readWorkflowRef(msg.blocks[0] as { extra?: Record<string, unknown> })).toEqual(workflowRef);
  });
});

describe("flow_[0-9a-f]{40} run-id detection and HAST annotation", () => {
  it("extracts standalone run IDs from SA start replies, lists, Chinese prose and inline backticks", () => {
    const startLine = `已开始 · ${SAMPLE_RUN_A} · 项目概览 → 代码调研员 · 进度会在这里汇报`;
    expect(extractWorkflowRunIds(startLine)).toEqual([SAMPLE_RUN_A]);
    expect(workflowReferenceParts(startLine)).toEqual([
      { text: "已开始 · " },
      { text: SAMPLE_RUN_A, runId: SAMPLE_RUN_A },
      { text: " · 项目概览 → 代码调研员 · 进度会在这里汇报" },
    ]);

    const listReply = [
      "当前运行中的工作流：",
      `- \`${SAMPLE_RUN_A}\` · 项目概览 · 运行中 1/2`,
      `- 工作流${SAMPLE_RUN_B}，已完成 3/3。`,
    ].join("\n");
    expect(extractWorkflowRunIds(listReply)).toEqual([SAMPLE_RUN_A, SAMPLE_RUN_B]);
  });

  it("ignores abbreviated IDs, URLs, file paths, filenames, longer hex strings and fenced code blocks", () => {
    const nonMatches = [
      "已开始 · flow_bee9a2…f439f7f6 · 缩略 ID",
      `https://host.example/runs/${SAMPLE_RUN_A}`,
      `/workspace/workflow-outputs/${SAMPLE_RUN_A}/最终结果.md`,
      `C:\\work\\${SAMPLE_RUN_A}\\report.md`,
      `${SAMPLE_RUN_A}.json`,
      `prefix_${SAMPLE_RUN_A}`,
      `${SAMPLE_RUN_A}ab`,
      "```json\n" + JSON.stringify({ runId: SAMPLE_RUN_A }) + "\n```",
    ].join("\n");
    expect(extractWorkflowRunIds(nonMatches)).toEqual([]);
  });

  it("annotates HAST text and single-ID inline code nodes without mutating the source tree or touching pre/links", () => {
    const tree: Root = {
      type: "root",
      children: [
        {
          type: "element",
          tagName: "p",
          properties: {},
          children: [
            { type: "text", value: `已开始 · ${SAMPLE_RUN_A} · ` },
            { type: "element", tagName: "code", properties: {}, children: [{ type: "text", value: SAMPLE_RUN_B }] },
            { type: "element", tagName: "code", properties: {}, children: [{ type: "text", value: `tarobot show ${SAMPLE_RUN_A}` }] },
            { type: "element", tagName: "a", properties: { href: `https://example.com/${SAMPLE_RUN_A}` }, children: [{ type: "text", value: SAMPLE_RUN_A }] },
          ],
        },
        {
          type: "element",
          tagName: "pre",
          properties: {},
          children: [
            { type: "element", tagName: "code", properties: {}, children: [{ type: "text", value: SAMPLE_RUN_A }] },
          ],
        },
      ],
    };
    const snapshot = JSON.stringify(tree);
    const annotated = annotateWorkflowReferences(tree);
    expect(JSON.stringify(tree)).toBe(snapshot);
    const paragraph = annotated.children[0] as Extract<Root["children"][number], { type: "element" }>;
    const workflowSpans = paragraph.children.filter(
      child => child.type === "element" && child.tagName === "span" && Boolean(child.properties?.dataWorkflowRunId),
    );
    expect(workflowSpans).toHaveLength(2);
    expect(paragraph.children.some(child => child.type === "element" && child.tagName === "code")).toBe(true);
    expect(paragraph.children.some(child => child.type === "element" && child.tagName === "a")).toBe(true);
    const pre = annotated.children[1] as Extract<Root["children"][number], { type: "element" }>;
    expect(JSON.stringify(pre)).not.toContain("dataWorkflowRunId");
  });

  it("resolves live workflow display state over static fallback metadata", () => {
    expect(
      resolveWorkflowCardDisplay(SAMPLE_RUN_A, {
        id: SAMPLE_RUN_A,
        name: "审批流",
        state: "paused",
        issue: "approval_required",
        step: 0,
        total: 2,
        createdAt: 1,
        progress: [{ state: "approval", round: 0 }, { state: "waiting", round: 0 }],
      }),
    ).toMatchObject({ name: "审批流", tone: "approval", completed: 0, total: 2 });
  });
});

describe("Host workflowRef attachment and SA running-workflows instructions", () => {
  it("instructs the SA to query tarobot projects workflows and include full flow_... run IDs", () => {
    const guide = projectTurnInstructions({ id: "prj_alpha", name: "Alpha", conversationId: "chat_alpha", autoExecute: true }, "chat_alpha")!;
    expect(guide).toContain("tarobot projects workflows prj_alpha --json");
    expect(guide).toMatch(/running or recent workflows/i);
    expect(guide).toContain("flow_...");
    expect(guide).toMatch(/name, state and progress/i);
  });

  it("attaches extra.workflowRef to Host progress updates and fallback final reports", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "workflow-ref-host-"));
    const db = await HubDatabase.open(root);
    onTestFinished(async () => {
      await db.close();
      await rm(root, { recursive: true, force: true });
    });
    const store = new HubStore(db);
    await db.run("INSERT INTO users VALUES('owner','Owner','owner')");
    await db.run("INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES('owner_app','owner','Owner App','ios','pk_owner_app',0,1,1)");
    await writeDeviceCapabilitiesInTransaction(db, {
      id: "owner_app",
      publicKey: "pk_owner_app",
      pairing: true,
      controller: false,
      interactiveDecision: true,
      source: "interactive-pairing",
    });
    await db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('source','Source','fixture',0),('worker','Worker','fixture',1)");
    await db.run("INSERT INTO managed_bots VALUES('worker','owner','worker',?)", [
      JSON.stringify({ requestId: "worker", name: "Worker", engine: "codex", model: "", effort: "", permission: "normal", workspace: "" }),
    ]);
    const conversationId = (await store.createConversation("owner", ["source"], "Project", "create")).id;
    const project: Project = {
      id: "prj_host_test",
      name: "Host Test",
      botId: "source",
      executorId: "worker",
      conversationId,
      engine: "codex",
      folders: [root],
      memory: root,
      pinned: false,
      archived: false,
      createdAt: 1,
    };
    const ownerKey = createHash("sha256").update(JSON.stringify("owner")).digest("hex");
    await db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`projects:v1:${ownerKey}:${project.id}`, JSON.stringify(project)]);

    let now = Date.now();
    const waitHandoff = vi.fn<BotMessages["waitHandoff"]>().mockResolvedValueOnce({ status: "pending", text: "", active: true }).mockResolvedValue({
      status: "completed",
      text: "done",
    });
    const messages = {
      trustedWorkspace: true,
      handoffGuard: () => async () => {},
      handoff: vi.fn(),
      waitHandoff,
      interruptHandoff: vi.fn(),
    } as unknown as BotMessages;
    const host = messageHostId("local");
    const guard = async () => {};
    const workflows = new AgentWorkflows(store, messages, guard, () => now, vi.fn(), guard);
    const verified = await serviceProof(
      workflows,
      projectFlowCommandSchema.parse({
        action: "start",
        requestId: "req_1",
        name: "巡检流水线",
        text: "检查进度",
        graph: {
          nodes: [
            { id: "step1", title: "采集", x: 0, y: 0 },
            { id: "step2", title: "汇总", x: 300, y: 0 },
          ],
          edges: [{ id: "e1", fromNodeId: "step1", toNodeId: "step2" }],
        },
        steps: [{ instruction: "采集" }, { instruction: "汇总" }],
      }),
      { deviceId: "owner_app" },
    );
    const run = projectFlowSchema.parse(await workflows.projectRuns("owner", project, guard, host, verified.command, verified.actor));
    const status = async () => projectFlowsSchema.parse(await workflows.projectRuns("owner", project, guard, host)).items.find(item => item.id === run.id)!;

    now += 1000;
    await workflows.tick();
    now += 1000;
    await workflows.tick();

    let visible = (await store.listMessages("owner", conversationId)).messages;
    const progressMsg = visible.find(msg => blocksText(msg.blocks).includes("运行中"));
    expect(progressMsg).toBeTruthy();
    expect(readWorkflowRef(progressMsg!.blocks[0] as { extra?: Record<string, unknown> })).toEqual({
      projectId: project.id,
      runId: run.id,
      name: "巡检流水线",
      state: "running",
      completed: 0,
      total: 2,
    });

    for (let i = 0; i < 12; i++) {
      now += 6000;
      await workflows.tick();
      if ((await status()).state === "completed") break;
    }
    expect((await status()).state).toBe("completed");
    // Flush the queued final report whose 3s batching window is now due.
    now += 6000;
    await workflows.tick();

    visible = (await store.listMessages("owner", conversationId)).messages;
    const finalMsg = visible.find(msg => blocksText(msg.blocks).includes("已完成"));
    expect(finalMsg).toBeTruthy();
    expect(readWorkflowRef(finalMsg!.blocks[0] as { extra?: Record<string, unknown> })).toEqual({
      projectId: project.id,
      runId: run.id,
      name: "巡检流水线",
      state: "completed",
      completed: 2,
      total: 2,
    });
  });
});
