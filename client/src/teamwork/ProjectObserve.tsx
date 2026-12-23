import { useEffect, useState } from "react";
import { Eye } from "lucide-react";
import {
  PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES,
  PROJECT_OBSERVE_MIN_INTERVAL_MINUTES,
  type Project,
} from "../../../src/client-protocol/projects.js";
import type { Bot } from "../connection.js";
import { t } from "../i18n.js";
import type { ReviewerActions } from "./ProjectReviewer.js";
import "./project-reviewer.css";

export function ProjectObserve({ project, actions, bots }: { project: Project; actions: ReviewerActions; bots: Bot[] }) {
  const savedEnabled = project.observe?.enabled === true;
  const savedBotId = project.observe?.botId ?? "";
  const savedInterval = project.observe?.intervalMinutes ?? PROJECT_OBSERVE_DEFAULT_INTERVAL_MINUTES;
  const [enabled, setEnabled] = useState(savedEnabled);
  const [botId, setBotId] = useState(savedBotId);
  const [interval, setIntervalValue] = useState(String(savedInterval));

  useEffect(() => {
    setEnabled(savedEnabled);
    setBotId(savedBotId);
    setIntervalValue(String(savedInterval));
  }, [project.id, savedEnabled, savedBotId, savedInterval]);

  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const workers = [...(project.workers ?? [])];
  if (project.executorId && !workers.some(worker => worker.id === project.executorId)) {
    workers.push({ id: project.executorId, name: `${project.name} · Bot`, approval: false });
  }
  if (project.approvalBotId && !workers.some(worker => worker.id === project.approvalBotId)) {
    workers.push({ id: project.approvalBotId, name: byId.get(project.approvalBotId)?.name ?? "审批员", approval: false });
  }
  const candidates = workers
    .filter(worker => worker.id !== project.botId)
    .map(worker => {
      const bot = byId.get(worker.id);
      const reason = !bot || bot.deletedAt || bot.managed === 0 || bot.role === "worker" || bot.role === "dispatcher"
        ? t("Bot 不可用")
        : "";
      return { ...worker, reason, offline: Boolean(bot && !bot.online) };
    });
  const defaultId = project.approvalBotId ?? project.executorId ?? "";
  const defaultName = defaultId ? candidates.find(item => item.id === defaultId)?.name ?? byId.get(defaultId)?.name ?? defaultId : "";
  const defaultLabel = defaultName ? t("默认（{0}）", defaultName) : t("默认（暂无可用 Bot）");
  const selected = candidates.find(item => item.id === botId);
  const unavailable = Boolean(botId) && (!selected || Boolean(selected.reason));
  const intervalNumber = Number(interval);
  const intervalValid = Number.isInteger(intervalNumber) && intervalNumber >= PROJECT_OBSERVE_MIN_INTERVAL_MINUTES;
  const changed = enabled !== savedEnabled || botId !== savedBotId || interval.trim() !== String(savedInterval);
  const canSave = changed && intervalValid && !actions.busy && !unavailable;
  const savedObserver = savedBotId
    ? candidates.find(item => item.id === savedBotId)?.name ?? byId.get(savedBotId)?.name ?? savedBotId
    : defaultLabel;
  const lastRunAt = project.observe?.lastRunAt;

  return (
    <section className="prj-reviewer prj-observe" aria-label={t("工程观察")}>
      <div className="prj-reviewer-heading">
        <h3>
          <Eye size={17} />
          {t("观察模式")}
        </h3>
        <small role="status">
          {savedEnabled
            ? t("当前：已开启 · {0} · 每 {1} 分钟", savedObserver, savedInterval)
            : t("当前：未开启")}
        </small>
        <small>{lastRunAt ? t("上次观察：{0}", new Date(lastRunAt).toLocaleString()) : t("尚未观察")}</small>
      </div>
      {changed && <strong>{t("未保存的更改")}</strong>}
      <p>{t("只读观察工程，最多给出 5 条建议，不会自动执行；建议会以 SuperAgent 消息发到工程对话，回复编号即可安排。")}</p>
      <div className="prj-reviewer-fields">
        <label className="prj-observe-toggle">
          <span>{t("观察模式")}</span>
          <input
            type="checkbox"
            aria-label={t("观察模式")}
            checked={enabled}
            disabled={actions.busy}
            onChange={event => setEnabled(event.target.checked)}
          />
        </label>
        <label>
          {t("观察 Bot")}
          <select
            aria-label={t("观察 Bot")}
            value={botId}
            disabled={actions.busy}
            onChange={event => setBotId(event.target.value)}
          >
            <option value="">{defaultLabel}</option>
            {botId && !selected && (
              <option disabled value={botId}>
                {t("{0} · Bot 不可用", byId.get(botId)?.name ?? botId)}
              </option>
            )}
            {candidates.map(item => (
              <option key={item.id} value={item.id} disabled={Boolean(item.reason)}>
                {item.name}
                {item.reason ? ` · ${item.reason}` : item.offline ? ` · ${t("离线")}` : ""}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("观察间隔（分钟）")}
          <input
            type="number"
            min={PROJECT_OBSERVE_MIN_INTERVAL_MINUTES}
            step={1}
            aria-label={t("观察间隔（分钟）")}
            value={interval}
            disabled={actions.busy}
            onChange={event => setIntervalValue(event.target.value)}
          />
          <small>{t("至少 {0} 分钟", PROJECT_OBSERVE_MIN_INTERVAL_MINUTES)}</small>
        </label>
      </div>
      {unavailable ? (
        <p role="alert">{t("该 Bot 不可用，请改选其他工程 Bot 或选择默认。")}</p>
      ) : !intervalValid ? (
        <p role="alert">{t("间隔不能少于 {0} 分钟", PROJECT_OBSERVE_MIN_INTERVAL_MINUTES)}</p>
      ) : null}
      {changed && (
        <div className="prj-reviewer-actions">
          <button
            type="button"
            disabled={actions.busy}
            onClick={() => {
              setEnabled(savedEnabled);
              setBotId(savedBotId);
              setIntervalValue(String(savedInterval));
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
                  action: "observe",
                  enabled,
                  botId: botId || null,
                  intervalMinutes: intervalNumber,
                });
              }
            }}
          >
            {t("保存观察设置")}
          </button>
        </div>
      )}
    </section>
  );
}
