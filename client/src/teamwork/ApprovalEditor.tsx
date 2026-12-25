import { useId } from "react";
import { PROJECT_APPROVAL_POLICY_MAX_CHARS } from "../../../src/client-protocol/project-role-settings.js";
import type { ProjectApproval } from "../../../src/client-protocol/project-roles.js";
import { t } from "../i18n.js";
import "./role-settings.css";

export type ApprovalEditorProps = {
  value: ProjectApproval;
  onChange: (value: ProjectApproval) => void;
  disabled?: boolean;
};

const NEAR_LIMIT = 100;

/** The reviewer's own settings: who decides, and the extra rules it follows. */
export function ApprovalEditor({ value, onChange, disabled }: ApprovalEditorProps) {
  const name = useId();
  const baseId = useId();
  const remaining = PROJECT_APPROVAL_POLICY_MAX_CHARS - value.policy.length;
  const options = [
    { mode: "auto", title: t("审批员决定"), description: t("低风险和中风险由审批员处理，高风险会来问你。") },
    { mode: "suggest", title: t("审批员只给建议"), description: t("每次都由你决定，审批员先给出意见。") },
    { mode: "off", title: t("全部由我决定"), description: t("审批员不参与。") },
  ] as const;

  return <fieldset className="role-approval" disabled={disabled}>
    <legend className="role-visually-hidden">{t("审批方式")}</legend>
    <div className="role-approval-options">
      {options.map(option => {
        const descriptionId = `${baseId}-${option.mode}-description`;
        const selected = value.mode === option.mode;
        return <div key={option.mode} className={`role-approval-option${selected ? " is-selected" : ""}`}>
          <label>
            <input
              type="radio"
              name={name}
              value={option.mode}
              checked={selected}
              disabled={disabled}
              aria-label={option.title}
              aria-describedby={descriptionId}
              onChange={() => onChange({ mode: option.mode, policy: value.policy })}
            />
            <strong>{option.title}</strong>
          </label>
          <small id={descriptionId}>{option.description}</small>
        </div>;
      })}
    </div>
    {value.mode !== "off" && <div className="role-approval-rule">
      <label>
        <span>{t("补充规则")} <small className="role-approval-optional">{t("可选")}</small></span>
        <textarea
          aria-label={t("补充规则")}
          rows={3}
          maxLength={PROJECT_APPROVAL_POLICY_MAX_CHARS}
          value={value.policy}
          disabled={disabled}
          placeholder={t("例如：工程目录内的代码编辑、测试和依赖安装直接放行；git push、发布部署或删除工程外文件需转交我确认。")}
          onChange={event => onChange({ mode: value.mode, policy: event.target.value })}
        />
      </label>
      <div className="role-approval-meta">
        <small className={`role-approval-count${remaining <= NEAR_LIMIT ? " is-near" : ""}`} aria-live="polite">
          {value.policy.length} / {PROJECT_APPROVAL_POLICY_MAX_CHARS}
        </small>
        {remaining <= NEAR_LIMIT && <small role="status" className="role-approval-limit">
          {t("接近上限，还可输入 {0} 个字符", remaining)}
        </small>}
      </div>
    </div>}
  </fieldset>;
}
