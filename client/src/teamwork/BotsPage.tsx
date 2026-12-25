import type { Bot, HubConnection } from "../connection.js";

export type BotsPageHost = {
  id: string;
  name: string;
  online: boolean;
  /** Absent when this device has never connected in this session. */
  connection?: HubConnection;
  /** Last known list; kept while the device is offline. */
  bots: readonly Bot[];
  /** False for a paired device whose version has no projects, or when the user is not its owner. */
  projects: boolean;
};
export type BotsPageProps = {
  hosts: readonly BotsPageHost[];
  openBotSettings: (hostId: string, botId: string) => void;
  openProjectSettings: (hostId: string, projectId: string) => void;
  createBot: (hostId: string) => void;
  close: () => void;
};

export function BotsPage(_props: BotsPageProps) {
  return null;
}
