import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import type { Message } from "../../src/client-protocol/index.js";
import type { Project, ProjectFlow } from "../../src/client-protocol/projects.js";
import { setLocale } from "../src/i18n.js";
import { NeedsYouInboxContext } from "../src/needs-you-inbox.js";
import { renderPendingNeedsYouLines } from "../src/NeedsYouInbox.js";
import {
  ProjectBotMessageProvider,
  renderPendingWorkflowReferences,
  useProjectWorkflowMarkdown,
  WorkflowRefCard,
} from "../src/teamwork/WorkflowRefCard.js";
import { WorkflowReportsContext } from "../src/teamwork/WorkflowReportArtifacts.js";

const SAMPLE_RUN_A = "flow_bee9a20123456789abcdef0123456789f439f7f6";

function InlineSample({ text }: { text: string }) {
  const active = useProjectWorkflowMarkdown(true);
  return <div className="sample">{active ? renderPendingWorkflowReferences(text) : text}</div>;
}

describe("WorkflowRefCard rendering and live flow sync", () => {
  setLocale("zh");
  const project = {
    id: "prj_demo",
    name: "演示工程",
    botId: "bot_sa",
    conversationId: "chat_sa",
    engine: "codex",
    folders: ["/work"],
    memory: "/mem",
    pinned: false,
    archived: false,
    createdAt: 1,
  } as Project;

  const flow: ProjectFlow = {
    id: SAMPLE_RUN_A,
    name: "项目概览",
    state: "queued",
    displayState: "running",
    step: 1,
    total: 2,
    createdAt: 100,
    graph: {
      layoutPreset: "horizontal",
      nodes: [
        { id: "n1", title: "结构梳理", x: 0, y: 0 },
        { id: "n2", title: "汇总", x: 300, y: 0 },
      ],
      edges: [{ id: "e1", fromNodeId: "n1", toNodeId: "n2", curveStyle: "auto", relation: "handoff", maxRounds: 5 }],
    },
    progress: [
      { state: "completed", round: 0, finishedAt: 120 },
      { state: "queued", round: 0, startedAt: 121, displayState: "running" },
    ],
  };

  it("replaces raw flow IDs in project SA Bot messages with cards and keeps the ID in tooltip and copy button", () => {
    const text = `已开始 · ${SAMPLE_RUN_A} · 结构梳理 → 代码调研员 · 进度会在这里汇报`;
    const saMessage: Message = {
      id: "msg_start",
      conversationId: project.conversationId,
      authorId: project.botId,
      authorType: "bot",
      status: "complete",
      version: 1,
      createdAt: 200,
      blocks: [{ type: "text", text }],
    };
    const html = renderToStaticMarkup(
      <WorkflowReportsContext.Provider value={{ project, flows: [flow] }}>
        <ProjectBotMessageProvider message={saMessage}>
          <InlineSample text={text} />
        </ProjectBotMessageProvider>
      </WorkflowReportsContext.Provider>,
    );
    const doc = parseHTML(html).document;
    const card = doc.querySelector(".wf-ref-card");
    expect(card).toBeTruthy();
    expect(card?.getAttribute("data-workflow-run-id")).toBe(SAMPLE_RUN_A);
    expect(card?.getAttribute("data-state")).toBe("running");
    const openBtn = doc.querySelector(".wf-ref-open");
    expect(openBtn?.textContent).toContain("项目概览");
    expect(openBtn?.textContent).toContain("运行中");
    expect(openBtn?.textContent).toContain("1/2");
    expect(openBtn?.getAttribute("title")).toContain(SAMPLE_RUN_A);
    const copyBtn = doc.querySelector(".wf-ref-copy");
    expect(copyBtn?.getAttribute("aria-label")).toContain(SAMPLE_RUN_A);
    expect(doc.querySelector(".sample")?.textContent).not.toContain(SAMPLE_RUN_A);
  });

  it("renders cards from Host extra.workflowRef and updates live when flow state advances", () => {
    const workflowRef = {
      projectId: project.id,
      runId: SAMPLE_RUN_A,
      name: "项目概览",
      state: "running",
      completed: 0,
      total: 2,
    };
    const completedFlow: ProjectFlow = {
      ...flow,
      state: "completed",
      displayState: undefined,
      step: 2,
      progress: [
        { state: "completed", round: 0, finishedAt: 120 },
        { state: "completed", round: 0, finishedAt: 180 },
      ],
    };
    const html = renderToStaticMarkup(
      <WorkflowReportsContext.Provider value={{ project, flows: [completedFlow] }}>
        <WorkflowRefCard workflowRef={workflowRef} />
      </WorkflowReportsContext.Provider>,
    );
    const doc = parseHTML(html).document;
    const openBtn = doc.querySelector(".wf-ref-open");
    expect(openBtn?.textContent).toContain("项目概览");
    expect(openBtn?.textContent).toContain("已完成");
    expect(openBtn?.textContent).toContain("2/2");
  });

  it("does not turn flow IDs in user messages or non-project chats into cards", () => {
    const text = `请检查 ${SAMPLE_RUN_A}`;
    const userMessage: Message = {
      id: "msg_user",
      conversationId: project.conversationId,
      authorId: "owner",
      authorType: "user",
      status: "complete",
      version: 1,
      createdAt: 220,
      blocks: [{ type: "text", text }],
    };
    const userHtml = renderToStaticMarkup(
      <WorkflowReportsContext.Provider value={{ project, flows: [flow] }}>
        <ProjectBotMessageProvider message={userMessage}>
          <InlineSample text={text} />
        </ProjectBotMessageProvider>
      </WorkflowReportsContext.Provider>,
    );
    const doc = parseHTML(userHtml).document;
    expect(doc.querySelector(".wf-ref-card")).toBeNull();
    expect(doc.querySelector(".sample")?.textContent).toContain(SAMPLE_RUN_A);
  });

  it("shows 待你处理 tag on workflow cards with pending inbox decisions and links SA 需要你处理 lines", () => {
    const html = renderToStaticMarkup(
      <NeedsYouInboxContext.Provider
        value={{
          enabled: true,
          openInbox: () => {},
          pendingRunIds: new Set([SAMPLE_RUN_A]),
          activeDecisionCount: 1,
          snoozedDecisionCount: 0,
        }}
      >
        <WorkflowReportsContext.Provider value={{ project, flows: [flow] }}>
          <div>
            <WorkflowRefCard runId={SAMPLE_RUN_A} />
            <div className="sa-lines">
              {renderPendingNeedsYouLines("交付完成\n需要你处理：审批「汇总」节点\n需要你处理：无")}
            </div>
          </div>
        </WorkflowReportsContext.Provider>
      </NeedsYouInboxContext.Provider>,
    );
    const doc = parseHTML(html).document;
    const card = doc.querySelector(".wf-ref-card");
    expect(card?.getAttribute("data-needs-you")).toBe("true");
    expect(doc.querySelector(".wf-ref-needs-you")?.textContent).toBe("待你处理");
    const links = doc.querySelectorAll(".nyi-chat-link");
    expect(links.length).toBe(1);
    expect(links[0]?.textContent).toContain("需要你处理：审批「汇总」节点");
  });
});
