import type { Root } from "hast";
import { describe, expect, it } from "vitest";
import { inboxResponseSchema, type InboxItem } from "../../src/client-protocol/inbox.js";
import { setLocale } from "../src/i18n.js";
import {
  annotateNeedsYouLines,
  buildInboxActionBody,
  computeSnoozeUntil,
  findExecutableInboxAction,
  formatInboxSourceLabel,
  formatInboxWaitTime,
  inboxReducer,
  initialInboxReducerState,
  matchInboxItemFromChatQuery,
  selectInboxView,
} from "../src/needs-you-inbox.js";

const NOW = new Date(2026, 11, 22, 16, 0, 0, 0).getTime();

function makeItem(overrides: Partial<InboxItem> & Pick<InboxItem, "id" | "kind">): InboxItem {
  return {
    state: "pending",
    title: `事项 ${overrides.id}`,
    detail: `详情 ${overrides.id}`,
    source: { conversationId: "chat_1", botName: "执行员" },
    createdAt: NOW - 10 * 60_000,
    ...overrides,
  };
}

describe("needs-you-inbox protocol schema and ordering/snooze reducer", () => {
  setLocale("zh");

  it("parses GET /api/inbox payloads according to the X1/X2 contract", () => {
    const payload = {
      items: [
        {
          id: "item_1",
          kind: "review_escalation",
          state: "pending",
          title: "删除旧产物目录",
          detail: "rm -rf dist/legacy",
          risk: { level: "high", rationale: "删除操作不可逆，需人工确认目标路径。" },
          source: {
            conversationId: "chat_sa",
            projectId: "prj_1",
            runId: "flow_0123456789abcdef0123456789abcdef01234567",
            nodeId: "cleanup",
            botId: "bot_worker",
            botName: "清理员",
          },
          createdAt: NOW - 7_200_000,
          actions: [
            { id: "act_allow", label: "允许", kind: "approve", endpoint: "/api/inbox/item_1/approve", body: { decision: "allow_once" } },
            { id: "act_deny", label: "拒绝", kind: "deny", endpoint: "/api/inbox/item_1/deny", body: { decision: "deny" } },
          ],
        },
      ],
    };
    const parsed = inboxResponseSchema.parse(payload);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]?.risk?.level).toBe("high");
    expect(parsed.items[0]?.actions).toHaveLength(2);
  });

  it("orders sections (pending decisions oldest-first, failed runs, unread results) and counts only pending decisions in badges", () => {
    const items: InboxItem[] = [
      makeItem({ id: "res_old", kind: "result", createdAt: NOW - 30 * 60_000 }),
      makeItem({ id: "res_new", kind: "result", createdAt: NOW - 5 * 60_000 }),
      makeItem({ id: "fail_old", kind: "failed_run", createdAt: NOW - 50 * 60_000 }),
      makeItem({ id: "fail_new", kind: "failed_run", createdAt: NOW - 15 * 60_000 }),
      makeItem({ id: "dec_newer", kind: "question", createdAt: NOW - 20 * 60_000 }),
      makeItem({
        id: "dec_oldest",
        kind: "approval",
        createdAt: NOW - 120 * 60_000,
        source: { runId: "flow_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      }),
      makeItem({ id: "dec_abandoned", kind: "gate", state: "engine_abandoned", createdAt: NOW - 90 * 60_000 }),
      makeItem({ id: "already_done", kind: "approval", state: "answered", createdAt: NOW - 200 * 60_000 }),
      makeItem({ id: "cancelled_one", kind: "question", state: "cancelled", createdAt: NOW - 180 * 60_000 }),
    ];

    const state = inboxReducer(initialInboxReducerState, { type: "receive_items", items, now: NOW });
    const view = selectInboxView(state, NOW);

    expect(view.decisions.map(i => i.id)).toEqual(["dec_oldest", "dec_abandoned", "dec_newer"]);
    expect(view.failed.map(i => i.id)).toEqual(["fail_new", "fail_old"]);
    expect(view.results.map(i => i.id)).toEqual(["res_new", "res_old"]);
    expect(view.flatActive.map(i => i.id)).toEqual([
      "dec_oldest",
      "dec_abandoned",
      "dec_newer",
      "fail_new",
      "fail_old",
      "res_new",
      "res_old",
    ]);

    // Badge counts pending decisions only (never failed_run or result).
    expect(view.counts.activeDecisions).toBe(3);
    expect(view.counts.snoozedDecisions).toBe(0);
    expect(view.pendingRunIds.has("flow_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(true);
    expect(view.focusedId).toBe("dec_oldest");
  });

  it("snoozes items for 1h or until tomorrow into the collapsed group, keeps muted count, and wakes them on expiry", () => {
    const items: InboxItem[] = [
      makeItem({ id: "a1", kind: "approval", createdAt: NOW - 60_000 }),
      makeItem({ id: "q1", kind: "question", createdAt: NOW - 30_000 }),
      makeItem({ id: "f1", kind: "failed_run", createdAt: NOW - 10_000 }),
    ];
    let state = inboxReducer(initialInboxReducerState, { type: "receive_items", items, now: NOW });
    expect(selectInboxView(state, NOW).focusedId).toBe("a1");

    const oneHour = computeSnoozeUntil("1h", NOW);
    expect(oneHour).toBe(NOW + 3_600_000);
    const tomorrow = computeSnoozeUntil("tomorrow", NOW);
    const tomorrowDate = new Date(tomorrow);
    expect(tomorrowDate.getDate()).toBe(new Date(NOW).getDate() + 1);
    expect(tomorrowDate.getHours()).toBe(9);

    // Snooze first decision -> moves to snoozed, focus advances to q1, muted count increments
    state = inboxReducer(state, { type: "snooze", id: "a1", until: oneHour, now: NOW });
    let view = selectInboxView(state, NOW);
    expect(view.decisions.map(i => i.id)).toEqual(["q1"]);
    expect(view.snoozed.map(s => s.item.id)).toEqual(["a1"]);
    expect(view.counts.activeDecisions).toBe(1);
    expect(view.counts.snoozedDecisions).toBe(1);
    expect(view.counts.totalPendingDecisions).toBe(2);
    expect(view.focusedId).toBe("q1");

    // Snoozing a failed_run moves it to snoozed without counting in snoozedDecisions
    state = inboxReducer(state, { type: "snooze", id: "f1", until: tomorrow, now: NOW });
    view = selectInboxView(state, NOW);
    expect(view.snoozed.map(s => s.item.id)).toEqual(["a1", "f1"]);
    expect(view.counts.snoozedTotal).toBe(2);
    expect(view.counts.snoozedDecisions).toBe(1);

    // Advance clock past 1 hour: a1 wakes up automatically, f1 stays snoozed until tomorrow
    const afterOneHour = oneHour + 1_000;
    state = inboxReducer(state, { type: "hydrate_snoozes", snoozedUntil: state.snoozedUntil, now: afterOneHour });
    view = selectInboxView(state, afterOneHour);
    expect(view.decisions.map(i => i.id)).toEqual(["a1", "q1"]);
    expect(view.snoozed.map(s => s.item.id)).toEqual(["f1"]);
    expect(view.counts.activeDecisions).toBe(2);
    expect(view.counts.snoozedDecisions).toBe(0);
  });

  it("supports keyboard focus movement and fades out answered items before removal", () => {
    const items: InboxItem[] = [
      makeItem({ id: "d1", kind: "approval", createdAt: NOW - 90_000 }),
      makeItem({ id: "d2", kind: "gate", createdAt: NOW - 45_000 }),
      makeItem({ id: "f1", kind: "failed_run", createdAt: NOW - 15_000 }),
    ];
    let state = inboxReducer(initialInboxReducerState, { type: "receive_items", items, now: NOW });
    state = inboxReducer(state, { type: "move_focus", delta: 1, now: NOW });
    expect(selectInboxView(state, NOW).focusedId).toBe("d2");

    // Answer d2 -> begins fade, drops from activeDecision count immediately, focus moves to f1
    state = inboxReducer(state, { type: "begin_fade", id: "d2", now: NOW });
    let view = selectInboxView(state, NOW);
    expect(view.fadingIdSet.has("d2")).toBe(true);
    expect(view.decisions.map(i => i.id)).toEqual(["d1", "d2"]);
    expect(view.counts.activeDecisions).toBe(1);
    expect(view.focusedId).toBe("f1");

    // Complete fade -> d2 disappears completely
    state = inboxReducer(state, { type: "complete_fade", id: "d2", now: NOW });
    view = selectInboxView(state, NOW);
    expect(view.decisions.map(i => i.id)).toEqual(["d1"]);
    expect(view.fadingIdSet.has("d2")).toBe(false);
  });

  it("enforces action endpoint safety and never offers answer buttons for agent-answerable or non-owner items", () => {
    const validApproval = makeItem({
      id: "ok",
      kind: "approval",
      actions: [
        { id: "allow", label: "允许", kind: "approve", endpoint: "/api/inbox/ok/approve", body: { allow: true } },
        { id: "bad_ext", label: "拒绝", kind: "deny", endpoint: "https://evil.example/deny" },
      ],
    });
    expect(findExecutableInboxAction(validApproval, "approve", { isOwner: true, isReadOnly: false })?.id).toBe("allow");
    expect(findExecutableInboxAction(validApproval, "deny", { isOwner: true, isReadOnly: false })).toBeUndefined();
    expect(findExecutableInboxAction(validApproval, "approve", { isOwner: false, isReadOnly: false })).toBeUndefined();
    expect(findExecutableInboxAction(validApproval, "approve", { isOwner: true, isReadOnly: true })).toBeUndefined();

    const abandoned = makeItem({
      id: "abandoned",
      kind: "approval",
      state: "engine_abandoned",
      actions: [
        { id: "allow", label: "允许", kind: "approve", endpoint: "/api/inbox/abandoned/approve" },
        { id: "retry", label: "重新发起", kind: "retry", endpoint: "/api/inbox/abandoned/retry" },
      ],
    });
    expect(findExecutableInboxAction(abandoned, "approve", { isOwner: true, isReadOnly: false })).toBeUndefined();
    expect(findExecutableInboxAction(abandoned, "retry", { isOwner: true, isReadOnly: false })?.id).toBe("retry");

    const agentReviewing = Object.assign(
      makeItem({
        id: "auto_review",
        kind: "approval",
        actions: [{ id: "allow", label: "允许", kind: "approve", endpoint: "/api/inbox/auto/approve" }],
      }),
      { reviewState: "pending" },
    );
    expect(findExecutableInboxAction(agentReviewing, "approve", { isOwner: true, isReadOnly: false })).toBeUndefined();
  });

  it("formats wait times, source trails, inline answer bodies, and SA 需要你处理 HAST annotations", () => {
    expect(formatInboxWaitTime(NOW - 20_000, NOW)).toBe("已等待不到 1 分钟");
    expect(formatInboxWaitTime(NOW - 15 * 60_000, NOW)).toBe("已等待 15 分钟");
    expect(formatInboxWaitTime(NOW - 2 * 3_600_000, NOW)).toBe("已等待 2 小时");
    expect(formatInboxWaitTime(NOW - 3 * 86_400_000, NOW)).toBe("已等待 3 天");

    const item = makeItem({
      id: "src_1",
      kind: "gate",
      title: "部署生产环境",
      source: { projectId: "prj_1", runId: "flow_1", nodeId: "n_deploy", botId: "b_1" },
    });
    expect(
      formatInboxSourceLabel(item, {
        projects: [{ id: "prj_1", name: "电商后台" } as never],
        flows: [{ id: "flow_1", name: "发布流水线", graph: { nodes: [{ id: "n_deploy", title: "生产部署" }] } } as never],
        bots: [{ id: "b_1", name: "发布员" } as never],
      }),
    ).toBe("电商后台 · 发布流水线 · 生产部署 / 发布员");

    expect(
      buildInboxActionBody(
        { id: "ans", label: "回答", kind: "answer", endpoint: "/api/inbox/q1/answer", body: { values: { q0: "" } } },
        "  使用预发集群  ",
      ),
    ).toEqual({ values: { q0: "使用预发集群" } });

    expect(matchInboxItemFromChatQuery([item], "请审批「部署生产环境」节点")?.id).toBe("src_1");

    const actionableTree: Root = {
      type: "root",
      children: [
        { type: "element", tagName: "p", properties: {}, children: [{ type: "text", value: "需要你处理：审批「部署生产环境」" }] },
        { type: "text", value: "\n" },
        { type: "element", tagName: "p", properties: {}, children: [{ type: "text", value: "需要你处理：" }] },
        { type: "text", value: "\n" },
        {
          type: "element",
          tagName: "ul",
          properties: {},
          children: [
            { type: "text", value: "\n" },
            { type: "element", tagName: "li", properties: {}, children: [{ type: "text", value: "审批「修改防火墙规则」" }] },
            { type: "text", value: "\n" },
          ],
        },
        { type: "text", value: "\n" },
        { type: "element", tagName: "p", properties: {}, children: [{ type: "text", value: "需要你处理：无" }] },
      ],
    };
    const annotated = annotateNeedsYouLines(actionableTree);
    const firstP = annotated.children[0] as Extract<Root["children"][number], { type: "element" }>;
    const listUl = annotated.children[4] as Extract<Root["children"][number], { type: "element" }>;
    const listLi = listUl.children[1] as Extract<Root["children"][number], { type: "element" }>;
    const lastP = annotated.children[6] as Extract<Root["children"][number], { type: "element" }>;
    expect((firstP.children[0] as { properties?: Record<string, unknown> }).properties?.dataNeedsYouQuery).toBe("审批「部署生产环境」");
    expect((listLi.children[0] as { properties?: Record<string, unknown> }).properties?.dataNeedsYouQuery).toBe("审批「修改防火墙规则」");
    expect((lastP.children[0] as { type: string }).type).toBe("text");
  });
});
