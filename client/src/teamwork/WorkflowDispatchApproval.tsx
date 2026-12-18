import { useState } from "react";
import type { WorkflowAttention } from "../../../src/client-protocol/projects.js";
import type { HubConnection } from "../connection.js";
import { HubHttpError } from "../http-error.js";
import { t } from "../i18n.js";
import { timeoutSignal } from "../abort-signals.js";
import { WorkflowApprovalDialog } from "./WorkflowApprovalDialog.js";
import { WorkflowReviewNote } from "./WorkflowAttention.js";
import { approvalText } from "./WorkflowToolRequest.js";

async function computeClientGateActionDigest(input: {
  projectId: string;
  runId: string;
  nodeId: string;
  round: number;
  approve: boolean;
  envelopeDigest: string;
}): Promise<string> {
  const payload = `project-gate-decide:v1:${input.projectId}:${input.runId}:${input.nodeId}:${input.round}:${input.approve ? "1" : "0"}:${input.envelopeDigest}`;
  const bytes = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export function WorkflowDispatchApproval({
  item,
  connection,
  retire,
  initialDecision = null,
  ...controls
}: {
  item: WorkflowAttention;
  connection: HubConnection;
  retire: () => void;
  initialDecision?: boolean | null;
  close: () => void;
  later: () => void;
  count: number;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [confirming, setConfirming] = useState<boolean | null>(initialDecision);
  const gate = item.dispatch;
  if (!gate) return null;

  const requiresPresenceConfirm = Boolean(gate.envelopeDigest);

  const submitDecision = async (approve: boolean) => {
    if (busy || connection.isReadOnly) return;
    setFailed(false);
    setBusy(true);
    try {
      let presenceToken: string | undefined;
      if (gate.envelopeDigest) {
        const actionDigest = await computeClientGateActionDigest({
          projectId: item.projectId,
          runId: item.flowId,
          nodeId: gate.nodeId,
          round: gate.round,
          approve,
          envelopeDigest: gate.envelopeDigest,
        });
        const issued = await connection.http<{ presenceToken: string }>("/api/projects/presence", {
          method: "POST",
          signal: timeoutSignal(10000),
          body: JSON.stringify({ actionDigest }),
        });
        presenceToken = issued.presenceToken;
      }
      await connection.http("/api/projects/" + item.projectId + "/workflows", {
        method: "POST",
        signal: timeoutSignal(15000),
        body: JSON.stringify({
          action: "decide",
          runId: item.flowId,
          nodeId: gate.nodeId,
          round: gate.round,
          approve,
          ...(gate.envelopeDigest ? { envelopeDigest: gate.envelopeDigest } : {}),
          ...(presenceToken ? { presenceToken } : {}),
        }),
      });
      retire();
    } catch (error) {
      if (error instanceof HubHttpError && error.code === "project_approval_stale") retire();
      else {
        setFailed(true);
        setBusy(false);
      }
    }
  };

  const onActionClick = (approve: boolean) => {
    if (busy || connection.isReadOnly) return;
    if (requiresPresenceConfirm) {
      setFailed(false);
      setConfirming(approve);
    } else {
      void submitDecision(approve);
    }
  };

  const activeReview = item.review && !item.review.retired ? item.review : undefined;

  return (
    <WorkflowApprovalDialog
      {...controls}
      inbox
      title={activeReview?.state === "escalate" ? t("派发前需人工审批") : t("派发前审批")}
      busy={busy}
      actions={
        confirming !== null ? (
          <>
            <button type="button" disabled={busy} onClick={() => setConfirming(null)}>
              {t("返回核对")}
            </button>
            <button
              type="button"
              className={confirming ? "wf-allow" : "wf-deny"}
              disabled={busy || connection.isReadOnly}
              onClick={() => void submitDecision(confirming)}
            >
              {confirming ? t("确认批准派发") : t("确认拒绝此节点")}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="wf-deny" disabled={busy || connection.isReadOnly} onClick={() => onActionClick(false)}>
              {t("拒绝此节点")}
            </button>
            <button type="button" className="wf-allow" disabled={busy || connection.isReadOnly} onClick={() => onActionClick(true)}>
              {t("批准派发")}
            </button>
          </>
        )
      }
    >
      <div className="wf-approval-path">
        {approvalText(item.project)} / {approvalText(item.flow)} #{item.flowId.slice(-6)} / {approvalText(item.node)} · {approvalText(item.bot)} · 第{" "}
        {gate.round + 1} 轮
      </div>
      {gate.workerPermission && <div className="wf-approval-text">{t("执行 Bot 权限：{0}", gate.workerPermission)}</div>}
      <div className="wf-approval-text">{gate.goal}</div>
      {gate.instruction ? (
        <strong className="wf-approval-text">{gate.instruction}</strong>
      ) : (
        <small className="wf-approval-text">{t("（无单独节点提示词，沿用上方任务目标）")}</small>
      )}
      {gate.acceptance && <div className="wf-approval-text">{t("验收要求：")}{gate.acceptance}</div>}
      {gate.feedback && (
        <details open>
          <summary>{t("返工修改反馈")}</summary>
          <div className="wf-approval-text">{gate.feedback}</div>
        </details>
      )}
      {gate.reviewLoop && (
        <div className="wf-approval-text">
          返工审阅目标：{gate.reviewLoop.targetTitle}（第 {gate.reviewLoop.round}/{gate.reviewLoop.maxRounds} 轮）
        </div>
      )}
      {gate.branching && <div className="wf-approval-text">{t("分支要求：首行必须输出 IF 或 ELSE")}</div>}
      {gate.outcomes && gate.outcomes.length > 0 && (
        <details open>
          <summary>结果出口与条件（{gate.outcomes.length} 个）</summary>
          <div className="wf-approval-text">
            {gate.outcomes.map((o, idx) => `R${idx + 1} · ${o.name}：${o.when}`).join("\n")}
          </div>
        </details>
      )}
      {gate.contextRef && (
        <small className="wf-approval-text">
          {t("会话上下文：")}
          {gate.contextRef.continuedConversationId
            ? `延续已有节点会话 (${gate.contextRef.continuedConversationId})`
            : gate.contextRef.mode === "fresh"
              ? t("每轮新建独立会话")
              : t("新建独立节点会话")}
        </small>
      )}
      {gate.inputs.map((source, index) => (
        <details key={index}>
          <summary>
            {source.title}
            {source.payloadMode === "summary" ? "（仅前 600 字）" : source.payloadMode === "none" ? "（仅触发，不传正文）" : ""}
          </summary>
          {source.note && <div className="wf-approval-text">{t("交接补充：")}{source.note}</div>}
          <div className="wf-approval-text">{source.text || t("（不传递正文）")}</div>
        </details>
      ))}
      {gate.envelopeDigest && <small className="wf-approval-digest">{t("派发信封摘要：")}#{gate.envelopeDigest.slice(0, 12)}</small>}
      {confirming !== null && gate.envelopeDigest && (
        <div role="status" className="wf-approval-confirm-banner">
          {t("请再次确认本人操作：{0}（绑定信封摘要 #{1}）。", confirming ? t("批准派发此节点") : t("拒绝此节点并跳过其下游依赖"), gate.envelopeDigest.slice(0, 12))}
        </div>
      )}
      {activeReview && <WorkflowReviewNote review={activeReview} gate />}
      {failed && <div role="alert">{t("操作未确认。请检查连接，再重试原操作。")}</div>}
    </WorkflowApprovalDialog>
  );
}
