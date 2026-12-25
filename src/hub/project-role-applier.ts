import type { ProjectRoleSettings } from "../client-protocol/project-role-settings.js";
import type { PermissionChoice } from "../state/permission-options.js";

export type DesiredBotSettings = ProjectRoleSettings & {
  /** Used only when the engine changes; otherwise the Bot keeps the permission it has. */
  permission: PermissionChoice;
  /** The project's SA chat moves to the new engine with a fresh session. All other chats stay on the engine they began with. */
  conversationId?: string;
};

/** Brings a Bot to its desired settings without touching the turn it is working on. */
export interface ProjectRoleApplier {
  /** Idempotent; the last call wins. Resolves when the settings are safely stored, not when the Bot has taken them over. */
  applySettings(botId: string, desired: DesiredBotSettings): Promise<void>;
  /** True while stored settings have not been taken over. */
  settingsWaiting(botId: string): Promise<boolean>;
}
