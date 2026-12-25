import type { ProjectRoleSettings } from "../../../src/client-protocol/project-role-settings.js";
import type { ProjectApproval } from "../../../src/client-protocol/project-roles.js";
import { engineName } from "../EnginePicker.js";
import { t } from "../i18n.js";

/** Engine, model and, when one was chosen, the effort. */
export function settingsLabel({ engine, model, effort }: ProjectRoleSettings): string {
  return [engineName(engine), model || t("引擎默认模型"), effort].filter(Boolean).join(" · ");
}

export function approvalModeLabel(mode: ProjectApproval["mode"]): string {
  switch (mode) {
    case "auto": return t("审批员决定");
    case "suggest": return t("审批员只给建议");
    case "off": return t("全部由我决定");
  }
}
