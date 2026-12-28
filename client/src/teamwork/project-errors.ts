import { HubHttpError } from "../http-error.js";
import { t } from "../i18n.js";

export function projectActionError(reason: unknown): string {
  if (reason instanceof HubHttpError && reason.code === "project_role_engine_unsupported") return t("所选引擎不能用于对应的 Bot 角色，请重新选择初始 Bot 的引擎。");
  if (reason instanceof HubHttpError && reason.code === "bot_engine_unavailable") return t("所选引擎当前不可用，请检查该引擎的 CLI 或设置后重试。");
  if (reason instanceof HubHttpError && reason.code === "model_unavailable") return t("所选模型不可用，请重新选择模型后重试。");
  if (reason instanceof HubHttpError && reason.code === "model_catalog_unavailable") return t("暂时无法读取模型列表，请稍后重试或改选其他引擎。");
  if (reason instanceof HubHttpError && reason.code === "project_bot_conflict") return t("这个 Bot 已加入工程或名称重复，请检查工程 Bot 名单。");
  if (reason instanceof HubHttpError && reason.code === "project_bot_not_found") return t("所选 Bot 已不可用，请重新选择或清除审批 Bot。");
  if (reason instanceof HubHttpError && reason.code === "bot_effort_incompatible") return t("所选模型不支持这个思考强度，请重新选择。");
  if (reason instanceof HubHttpError && reason.code === "project_roles_conflict") return t("设置刚刚在别处改过，已读取最新内容，请再确认一次。");
  if (reason instanceof HubHttpError && reason.code === "project_roles_not_set") return t("请先为工程岗位选择引擎和模型。");
  if (reason instanceof HubHttpError && reason.code === "project_human_decision_required") return t("这项设置只能由你本人在已配对的桌面或手机 App 中修改。");
  if (reason instanceof HubHttpError && reason.code === "project_bots_deleted") return t("这个工程的内置 Bot 已被删除，不能再恢复。历史对话和文件都还在。");
  if (reason instanceof HubHttpError && reason.code === "assistant_exists") return t("助理已经在别处设置好了，直接打开就能用。");
  if (reason instanceof HubHttpError && reason.code === "assistant_not_set_up") return t("还没有设置助理，请先选择引擎和模型。");
  return t("操作未确认。请检查连接，再重试原操作。");
}
