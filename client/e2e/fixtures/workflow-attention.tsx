import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { CardElement } from "../../../src/client-protocol/index.js";
import type { ProjectFlowCommand, WorkflowAttention } from "../../../src/client-protocol/projects.js";
import type { HubConnection } from "../../src/connection.js";
import { HubHttpError } from "../../src/http-error.js";
import { DecisionPairing } from "../../src/DecisionPairing.js";
import { WorkflowInbox, useWorkflowAttention } from "../../src/teamwork/WorkflowAttention.js";
import "../../src/palette-tokens.css";
import "../../src/teamwork/project-canvas.css";

type Item = { id: string; version?: number; review?: NonNullable<WorkflowAttention["review"]>["state"]; reason?: string; gate?: string;
  reconciling?: boolean; detail?: string; elements?: CardElement[]; failedActionId?: string };
type Submission = { actionId: string; messageId: string; clientActionId: string };
const root = createRoot(document.getElementById("root")!);
const fixture = {
  items: [] as Item[], polls: 0, reads: [] as string[], sent: [] as Submission[], opened: "",
  failList: false, failSend: false, failOutbox: false, stale: "", changed: "", pause: false,
  resume: () => {}, panels: 2, decisions: [] as ProjectFlowCommand[],
  pairing(serverTimeOffset: number) {
    const phone = { state: { user: { role: "owner" }, serverTimeOffset }, subscribe: () => () => {},
      http: async () => ({ code: "12345678", expiresAt: Date.now() + serverTimeOffset + 300_000 }) } as unknown as HubConnection;
    root.render(<DecisionPairing connection={phone} disabled={false}/>);
  },
  render() {
    root.render(<StrictMode>
      {Array.from({ length: fixture.panels }, (_, index) => <Panel key={index}/>)}
    </StrictMode>);
  },
};

const connection = {
  state: { user: { id: "owner" } },
  async http(route: string, init: RequestInit = {}) {
    if (route === "/api/projects/project/workflows" && init.method === "POST") {
      const command = JSON.parse(String(init.body));
      fixture.decisions.push(command);
      if (fixture.pause) await new Promise<void>(resolve => { fixture.resume = resolve; });
      if (fixture.stale === command.nodeId) throw new HubHttpError(409, "project_approval_stale");
      if (fixture.failSend) throw new Error("disconnected");
      return {};
    }
    if (route === "/api/projects/attention") {
      fixture.polls++;
      if (fixture.failList) throw new Error("offline");
      return fixture.items.map(({ id, version = 1, review, reason, gate, detail, reconciling, failedActionId }) => ({
        cardDecision: failedActionId && { requestId: id, messageId: id, version, actor: "human", action: "approve",
          receiptOutcome: "failed", at: 123, clientActionId: failedActionId },
        projectId: "project", project: "测试工程", flowId: "run", flow: "校验", node: gate ?? "准备", botId: "bot", bot: "执行者",
        conversationId: gate ? "project_chat" : `chat_${id}`, messageId: id, version, title: `请求 ${id}`, detail, reconciling,
        review: review && { state: review, bot: "审查员", reason },
        dispatch: gate ? { nodeId: gate, round: version, goal: "验收交付", instruction: `检查 ${gate}`,
          inputs: gate === "B" ? [{ title: "节点 A", text: "已通过检查" }] : [] } : undefined,
      }));
    }
    const id = route.split("/").pop()!;
    const item = fixture.items.find(entry => entry.id === id);
    const version = item?.version ?? 1;
    fixture.reads.push(id);
    if (fixture.pause) await new Promise<void>(resolve => { fixture.resume = resolve; });
    if (fixture.stale === id) throw new HubHttpError(409, "project_approval_stale");
    return { id, authorType: "bot", authorId: "bot", conversationId: `chat_${id}`, status: "complete", version,
      blocks: [{ type: "card", elements: item?.elements ?? [
        { type: "markdown", text: `read ${id} v${version}` },
        ...["deny", "allow_once"].map(decision => ({ type: "button", actionId: `${fixture.changed === id ? "changed" : id}_${decision}`,
          value: { cctb_lark: "approval", decision } })),
      ] }] };
  },
  async send(action: Submission) {
    if (fixture.failSend) throw new Error("disconnected");
    fixture.sent.push(action);
  },
  cache: { async outbox() {
    return fixture.failOutbox ? fixture.sent.map(frame => ({ id: frame.clientActionId, frame, error: "failed" })) : [];
  } },
} as unknown as HubConnection;

function Panel() {
  const items = useWorkflowAttention(connection, true);
  return <WorkflowInbox items={items} connection={connection} open={id => { fixture.opened = id; }}/>;
}

declare global { interface Window { workflowTest: typeof fixture } }
window.workflowTest = fixture;
