import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { effectiveProjectGateMode, PROJECT_APPROVAL_POLICY_MAX_CHARS, type Project } from "../../../src/client-protocol/projects.js";
import type { Bot } from "../connection.js";
import { t } from "../i18n.js";
import type { WorkerActions } from "./ProjectWorkers.js";
import "./project-reviewer.css";

export type ReviewerActions = WorkerActions & { reusableStatus: "loading" | "failed" | "ready" };

export function ProjectReviewer({ project, actions, bots }: { project: Project; actions: ReviewerActions; bots: Bot[] }) {
  const savedId = project.approvalBotId ?? "";
  const savedMode: "suggest" | "auto" = savedId && project.approvalMode === "auto" ? "auto" : "suggest";
  const savedGateMode: "manual" | "suggest" | "auto" = effectiveProjectGateMode(project);
  const savedPolicy = project.approvalPolicy ?? "";
  const [botId, setBotId] = useState(savedId);
  const [mode, setMode] = useState<"suggest" | "auto">(savedMode);
  const [gateMode, setGateMode] = useState<"manual" | "suggest" | "auto">(savedGateMode);
  const [policy, setPolicy] = useState(savedPolicy);

  useEffect(() => {
    setBotId(savedId);
    setMode(savedMode);
    setGateMode(savedGateMode);
    setPolicy(savedPolicy);
  }, [project.id, savedId, savedMode, savedGateMode, savedPolicy]);

  const trimmedPolicy = policy.trim();
  const policyChanged = trimmedPolicy !== savedPolicy;
  const changed = botId !== savedId || (Boolean(botId) && (mode !== savedMode || gateMode !== savedGateMode || policyChanged));
  const workers = project.workers ?? [];
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const groups = [
    { label: t("工程 Bot"), items: workers, reuse: false },
    { label: t("复用通用 Bot"), items: actions.reusable, reuse: true },
  ].map(group => ({
    ...group,
    items: group.items
      .filter(item => item.id !== project.botId && item.id !== project.executorId)
      .map(item => {
        const bot = byId.get(item.id);
        const reason =
          !bot || bot.deletedAt || bot.managed === 0 || bot.role === "worker" || bot.role === "dispatcher"
            ? t("Bot 不可用")
            : group.reuse && workers.some(worker => worker.name === item.name)
              ? t("与工程 Bot 重名")
              : "";
        return { ...item, reason, reuse: group.reuse, offline: bot && !bot.online };
      }),
  }));
  const candidates = groups.flatMap(group => group.items);
  const selected = candidates.find(item => item.id === botId);
  const unavailable = !!botId && (!selected || !!selected.reason);
  const canSave = changed && !actions.busy && !unavailable;
  const current = candidates.find(item => item.id === savedId)?.name ?? byId.get(savedId)?.name ?? savedId;

  const cardModeLabel = (value: "suggest" | "auto") => value === "auto" ? t("工具卡：AI 自动审批") : t("工具卡：仅建议");
  const gateModeLabel = (value: "manual" | "suggest" | "auto") =>
    value === "auto" ? t("派发门禁：AI 自动放行/拒绝") : value === "suggest" ? t("派发门禁：AI 建议+本人确认") : t("派发门禁：本人确认");
  const needsFallback = (id: string) => id && byId.get(id)?.engine !== "deepseek";
  const warning = t("当前审批 Bot 不支持隔离审阅，实际需本人确认。只有 DeepSeek 支持隔离审阅。以下为策略配置。");

  return (
    <section className="prj-reviewer" aria-label={t("工程审批")}>
      <div className="prj-reviewer-heading">
        <h3>
          <ShieldCheck size={17} />
          {t("工程审批")}
        </h3>
        <small>{t("已保存的策略")}</small>
        <small role="status">
          {savedId ? t("当前：{0} · {1} · {2}", current, cardModeLabel(savedMode), gateModeLabel(savedGateMode)) : t("当前：人工审批")}
        </small>
      </div>
      {needsFallback(savedId) && <p className="prj-reviewer-fallback">{warning}</p>}
      {changed && <strong>{t("未保存的更改")}</strong>}
      <div className="prj-reviewer-fields">
        <label>
          {t("独立审批 Bot")}
          <select
            aria-label={t("独立审批 Bot")}
            value={botId}
            disabled={actions.busy}
            onChange={event => {
              const next = event.target.value;
              setBotId(next);
              if (next === savedId) {
                setMode(savedMode);
                setGateMode(savedGateMode);
              } else if (!next) {
                setMode("suggest");
                setGateMode("manual");
              } else {
                setMode("suggest");
                setGateMode(project.gateApprovalMode ?? "manual");
              }
            }}
          >
            <option value="">{savedId ? t("不设置（清除并改为人工审批）") : t("不设置（人工审批）")}</option>
            {botId && !selected && (
              <option disabled value={botId}>
                {t("{0} · Bot 不可用", byId.get(botId)?.name ?? botId)}
              </option>
            )}
            {groups.map(
              group =>
                group.items.length > 0 && (
                  <optgroup key={group.label} label={group.label}>
                    {group.items.map(item => (
                      <option key={item.id} value={item.id} disabled={!!item.reason}>
                        {item.name}
                        {item.reason ? ` · ${item.reason}` : item.offline ? ` · ${t("离线")}` : ""}
                      </option>
                    ))}
                  </optgroup>
                ),
            )}
          </select>
        </label>
        <label>
          {t("单次工具卡片策略")}
          <select
            aria-label={t("单次工具卡片策略")}
            value={mode}
            disabled={actions.busy || !botId || unavailable}
            onChange={event => setMode(event.target.value === "auto" ? "auto" : "suggest")}
          >
            <option value="suggest">{t("仅给建议（由本人点击确认）")}</option>
            <option value="auto">{t("AI 自动审批（低中风险放行，高风险转交确认）")}</option>
          </select>
        </label>
        <label>
          {t("节点派发门禁策略")}
          <select
            aria-label={t("节点派发门禁策略")}
            value={botId ? gateMode : "manual"}
            disabled={actions.busy || !botId || unavailable}
            onChange={event => {
              const value = event.target.value;
              setGateMode(value === "auto" ? "auto" : value === "suggest" ? "suggest" : "manual");
            }}
          >
            <option value="manual">{t("本人人工确认（旧工程默认，不自动放行）")}</option>
            <option value="suggest">{t("审批 Bot 先给建议（仍由本人最终决定）")}</option>
            <option value="auto">{t("审批 Bot 自动放行或拒绝（新工程默认，无人工否决窗口）")}</option>
          </select>
        </label>
        <label className="prj-reviewer-policy">
          {t("审批规则（可选）")}
          <textarea
            aria-label={t("审批规则（可选）")}
            rows={3}
            maxLength={PROJECT_APPROVAL_POLICY_MAX_CHARS}
            value={policy}
            disabled={actions.busy || !botId || unavailable}
            placeholder={t("例如：工程目录内的代码编辑、测试和依赖安装直接放行；git push、发布部署或删除工程外文件需转交我确认。")}
            onChange={event => setPolicy(event.target.value)}
          />
        </label>
      </div>
      {botId !== savedId && needsFallback(botId) && <p className="prj-reviewer-fallback">{t("未保存的更改")}：{warning}</p>}
      {unavailable ? (
        <p role="alert">{t("该 Bot 不可用，请改选其他 Bot 或选择“不设置”清除配置。")}</p>
      ) : !botId ? (
        <p>{t("未设置审批 Bot 时，所有工具权限请求与节点派发门禁均由你本人在待审批面板中人工确认。")}</p>
      ) : (
        <>
          <p>
            <strong>{t("单次工具卡：")}</strong>
            {mode === "suggest"
              ? t("独立审批 Bot 先给出建议，再由你本人在待审批面板中决定。")
              : t("由独立审批 Bot 综合评估操作风险与你的授权记录：常规低中风险工程操作自动单次放行，高风险未明确授权项转交你本人确认，极高风险项直接拒绝。")}
          </p>
          <p>
            <strong>{t("节点派发门禁：")}</strong>
            {gateMode === "manual"
              ? t("启用门禁的节点不会交给审批 Bot 自动放行，每次派发前均暂停等待你本人批准或拒绝。")
              : gateMode === "suggest"
                ? t("启用门禁的节点先由审批 Bot 审阅完整派发信封并给出建议，仍必须由你本人最终点击批准或拒绝。")
                : t("启用门禁的节点将由审批 Bot 审阅完整派发信封（目标、指令、验收标准、返工反馈、出口条件与上游输入）：低风险任务可直接自动放行派发（不等待你否决），明确违规任务自动拒绝该分支，疑似凭据、内容截断、风险或不确定项转交你本人确认。若某节点必须由你亲自拍板，请在该节点勾选“此步仅限本人确认”。")}
          </p>
        </>
      )}
      {selected && !unavailable && botId !== savedId && (
        <p>
          {selected.reuse
            ? t("确认后，“{0}”将加入工程 Bot 名单。清除审批设置不会将它移出工程。", selected.name)
            : t("将选用“{0}”作为独立审批 Bot。", selected.name)}
        </p>
      )}
      <small>{t("策略变更受版本号保护：对新启动流程生效，已在进行中的审批若遇到策略或权限变更会自动升级为人工确认，不会静默提升已启动流程的权限。")}</small>
      {actions.reusableStatus === "loading" ? (
        <p>{t("正在读取通用 Bot…")}</p>
      ) : (
        actions.reusableStatus === "ready" &&
        !candidates.some(item => !item.reason) && (
          <p>{t("暂无可用的独立审批 Bot。请新建或复用其他 Bot，不能选择 SA 或默认执行 Bot。")}</p>
        )
      )}
      {changed && (
        <div className="prj-reviewer-actions">
          <button
            type="button"
            disabled={actions.busy}
            onClick={() => {
              setBotId(savedId);
              setMode(savedMode);
              setGateMode(savedGateMode);
              setPolicy(savedPolicy);
            }}
          >
            {t("撤销修改")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={!canSave}
            onClick={() => {
              if (canSave) {
                actions.change({
                  action: "reviewer",
                  botId: botId || null,
                  mode,
                  ...(botId ? { gateMode } : {}),
                  ...(botId && policyChanged ? { approvalPolicy: trimmedPolicy } : {}),
                });
              }
            }}
          >
            {!botId ? t("确认清除") : mode === "auto" || gateMode === "auto" ? t("确认开启自动审批策略") : t("确认设置")}
          </button>
        </div>
      )}
    </section>
  );
}
