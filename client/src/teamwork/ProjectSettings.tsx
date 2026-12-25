import type { Project } from "../../../src/client-protocol/projects.js";
import type { Bot, HubConnection } from "../connection.js";

export type ProjectSettingsProps = {
  connection: HubConnection;
  live: boolean;
  project: Project;
  bots: readonly Bot[];
  updateProject: (project: Project) => void;
  openBotSettings: (botId: string) => void;
  /** Opens the Bot page, where the defaults are. */
  openBots: () => void;
  /** Opens the full Bot creation dialog for this project. */
  createBot: () => void;
  close: () => void;
};

export function ProjectSettings(_props: ProjectSettingsProps) {
  return null;
}
