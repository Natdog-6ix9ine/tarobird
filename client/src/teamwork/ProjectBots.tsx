import { Bot as BotIcon } from "lucide-react";
import { projectWorkerLabel, type Project, type ProjectBotRole, type ProjectWorker } from "../../../src/client-protocol/projects.js";
import type { Bot } from "../connection.js";
import { engineName } from "../EnginePicker.js";
import { t } from "../i18n.js";

/** The owner's reading order for the five posts the owner sees. */
const PROJECT_ROLE_ORDER: readonly ProjectBotRole[] = ["sa", "planning", "requirement", "executor", "reviewer"];

export type ProjectBotEntry = {
  id: string;
  role?: ProjectBotRole;
  worker?: ProjectWorker;
  bot?: Bot;
};

export function projectRoleTitle(role: ProjectBotRole): string {
  switch (role) {
    case "sa": return "SuperAgent";
    case "planning": return t("规划");
    case "requirement": return t("需求");
    case "executor": return t("通用执行");
    case "creator": return t("创建");
    case "reviewer": return t("审批员");
  }
}

export function projectRoleDescription(role: ProjectBotRole): string {
  switch (role) {
    case "sa": return t("与你对话");
    case "planning": return t("拆分和派发任务");
    case "requirement": return t("逐个澄清问题");
    case "executor": return t("写代码、跑测试");
    case "creator": return t("起草新 Bot");
    case "reviewer": return t("审核执行 Bot 的权限请求");
  }
}

/** All visible Bots of a project: the five posts first, then Bots added later.
 * The hidden creator Bot is never listed. `project.roles` holds the source-v1
 * role Bots; old projects without `roles` simply show the Bots they have. */
export function projectBots(project: Project, bots: readonly Bot[]): ProjectBotEntry[] {
  const botById = new Map(bots.map(bot => [bot.id, bot]));
  const workerById = new Map((project.workers ?? []).map(worker => [worker.id, worker]));
  const hidden = new Set([project.roles?.creator].filter((id): id is string => !!id));
  const ids: Partial<Record<ProjectBotRole, string | undefined>> = {
    sa: project.botId,
    planning: project.roles?.planning,
    requirement: project.roles?.requirement,
    executor: project.roles?.executor ?? (project.roles ? undefined : project.executorId),
    reviewer: project.approvalBotId ?? project.reviewerId,
  };
  const seen = new Set<string>();
  const entries: ProjectBotEntry[] = [];
  const push = (id: string | undefined, role?: ProjectBotRole) => {
    if (!id || seen.has(id) || hidden.has(id)) return;
    seen.add(id);
    entries.push({ id, role, worker: workerById.get(id), bot: botById.get(id) });
  };
  for (const role of PROJECT_ROLE_ORDER) push(ids[role], role);
  // Legacy executorId beside explicit roles is still a Bot the project has.
  if (project.roles) push(project.executorId);
  for (const worker of project.workers ?? []) push(worker.id);
  return entries;
}

export function projectBotDisplayName(entry: ProjectBotEntry): string {
  if (entry.role) return projectRoleTitle(entry.role);
  return entry.worker ? projectWorkerLabel(entry.worker) : entry.bot?.name ?? t("工程 Bot");
}

function botSummary(bot: Bot | undefined): string {
  if (!bot) return t("状态未知");
  return [engineName(bot.engine), bot.model || t("引擎默认模型"), bot.effort].filter(Boolean).join(" · ");
}

function botState(bot: Bot | undefined): string {
  return !bot ? t("状态未知") : bot.online ? t("在线") : t("离线");
}

export function ProjectBotList({ project, bots, configure, disabled }: {
  project: Project;
  bots: readonly Bot[];
  configure: (id: string) => void;
  disabled?: boolean;
}) {
  const entries = projectBots(project, bots);
  return <section className="prj-bot-management" aria-label={t("Bot 管理")}>
    <h3>{t("工程 Bot")} · {entries.length}</h3>
    <div className="prj-bot-list" role="list" aria-label={t("工程 Bot")}>
      {entries.map(entry => {
        const name = projectBotDisplayName(entry);
        return <div className="prj-entry prj-bot-row" role="listitem" key={entry.id} data-role={entry.role}>
          <BotIcon size={17} aria-hidden="true"/>
          <span className="prj-bot-text">
            <strong>{name}</strong>
            {entry.role && <small>{projectRoleDescription(entry.role)}</small>}
            {!entry.role && entry.worker?.shared && <small>{t("通用 Bot")}</small>}
            <small className="prj-bot-model">{botSummary(entry.bot)}</small>
          </span>
          <small className="prj-bot-state" data-online={entry.bot ? (entry.bot.online ? "true" : "false") : "unknown"}>{botState(entry.bot)}</small>
          {entry.bot && !project.archived && <button type="button" className="prj-configure" disabled={disabled}
            aria-label={t("设置 {0}", name)} onClick={() => configure(entry.id)}>{t("设置")}</button>}
        </div>;
      })}
    </div>
  </section>;
}
