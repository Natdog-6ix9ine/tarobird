import { DEFAULT_PROJECT_APPROVAL, type ProjectRoleDefaults } from "../../src/client-protocol/project-roles.js";
import type { ProjectRoleSettings } from "../../src/client-protocol/project-role-settings.js";
import type { InstanceEngine } from "../../src/state/instance-config.js";

/** Defaults that put every post on one engine with its own default model. */
export function roleDefaults(engine: InstanceEngine = "deepseek"): ProjectRoleDefaults {
  const settings: ProjectRoleSettings = { engine, model: "", effort: "" };
  return {
    posts: { sa: settings, planning: settings, requirement: settings, executor: settings, reviewer: settings },
    approval: DEFAULT_PROJECT_APPROVAL,
  };
}
