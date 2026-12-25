import type { ProjectRoleSettings } from "../../../src/client-protocol/project-role-settings.js";
import type { ProjectPost } from "../../../src/client-protocol/project-roles.js";
import type { HubConnection } from "../connection.js";

export type RoleSettingsEditorProps = {
  connection: HubConnection;
  /** The posts the value is for; an engine one of them cannot use is disabled with the reason. */
  posts: readonly ProjectPost[];
  value: ProjectRoleSettings | undefined;
  /** undefined while nothing valid is chosen. */
  onChange: (value: ProjectRoleSettings | undefined) => void;
  disabled?: boolean;
};

export function RoleSettingsEditor(_props: RoleSettingsEditorProps) {
  return null;
}
