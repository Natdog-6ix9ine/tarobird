import type { ProjectRoleSettings } from "../client-protocol/project-role-settings.js";
import type { ProjectBotRole } from "../client-protocol/projects.js";

export type RoleSettingsRequest = { role: ProjectBotRole; settings: ProjectRoleSettings };
/** Checks engine, model and effort against the catalogue. Returns the settings to store, in the same order
 * (an empty deepseek model becomes the real id). Throws the HubError the owner has to see. */
export type CheckRoleSettings = (requests: readonly RoleSettingsRequest[]) => Promise<ProjectRoleSettings[]>;
