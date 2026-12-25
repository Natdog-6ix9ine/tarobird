import type { HubConnection } from "../connection.js";
import type { ProjectRolesCenter } from "./project-roles.js";

export type ProjectRolesSetupProps = {
  connection: HubConnection;
  roles: ProjectRolesCenter;
  /** Called after the first choice is stored. */
  done?: () => void;
};

/** First choice of engine and model for all five posts; shown while the Host has no defaults. */
export function ProjectRolesSetup(_props: ProjectRolesSetupProps) {
  return null;
}
