import type { ProjectApproval } from "../../../src/client-protocol/project-roles.js";

export type ApprovalEditorProps = {
  value: ProjectApproval;
  onChange: (value: ProjectApproval) => void;
  disabled?: boolean;
};

/** The reviewer's own settings: who decides, and the extra rules it follows. */
export function ApprovalEditor(_props: ApprovalEditorProps) {
  return null;
}
