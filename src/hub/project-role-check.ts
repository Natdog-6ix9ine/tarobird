import { antigravityEffortChoices, type AntigravityModel } from "../codex/antigravity-models.js";
import { findDeepSeekModel } from "../codex/deepseek-models.js";
import type { ProjectRoleSettings } from "../client-protocol/project-role-settings.js";
import { projectRoleAllowsEngine, type ProjectBotRole } from "../client-protocol/projects.js";
import { getEngineEffortValidationError, type InstanceEngine } from "../state/instance-config.js";
import type { BotManager } from "./bot-manager.js";
import { HubError } from "./store.js";

export type RoleSettingsRequest = { role: ProjectBotRole; settings: ProjectRoleSettings };
/** Checks engine, model and effort against the catalogue. Returns the settings to store, in the same order
 * (an empty deepseek model becomes the real id). Throws the HubError the owner has to see. */
export type CheckRoleSettings = (requests: readonly RoleSettingsRequest[]) => Promise<ProjectRoleSettings[]>;

type RoleCatalogManager = Pick<BotManager, "engineAvailable"> & Partial<Pick<BotManager, "engineCatalog">>;
type EngineCatalog = Awaited<ReturnType<BotManager["engineCatalog"]>>;
const FRAMEWORK_MODEL = "deepseek-v4.1-flash";

export function createRoleSettingsCheck(manager: RoleCatalogManager): CheckRoleSettings {
  return async requests => {
    for (const { role, settings } of requests)
      if (!projectRoleAllowsEngine(role, settings.engine)) throw new HubError("project_role_engine_unsupported", 409);
    const engines = [...new Set(requests.map(({ settings }) => settings.engine))];
    for (const engine of engines) if (!manager.engineAvailable(engine)) throw new HubError("bot_engine_unavailable", 409);

    const needCatalog = new Set<InstanceEngine>();
    for (const { settings } of requests) {
      const { engine, model, effort } = settings;
      if (engine === "deepseek" || model || (effort && (engine === "kimi" || engine === "pi" || engine === "omp" || engine === "antigravity"))) needCatalog.add(engine);
    }
    const catalogs: Partial<Record<InstanceEngine, EngineCatalog>> = {};
    if (manager.engineCatalog) {
      await Promise.all([...needCatalog].map(async engine => {
        let catalog = await manager.engineCatalog!(engine, undefined, { refresh: engine === "deepseek", patient: true }, true);
        if (catalog.stale) catalog = await manager.engineCatalog!(engine, undefined, { after: catalog.readAt }, true);
        // A cold engine can exceed its startup limit once; the second read finds it warm.
        if (catalog.available && catalog.catalogStatus === "unavailable") catalog = await manager.engineCatalog!(engine, undefined, { refresh: true, patient: true }, true);
        if (!catalog.available) throw new HubError("bot_engine_unavailable", 409);
        catalogs[engine] = catalog;
      }));
    }

    return requests.map(({ settings }) => {
      const { engine, model, effort } = settings;
      const catalog = catalogs[engine];
      let nextModel = model;
      const incompatible = getEngineEffortValidationError(engine, effort || undefined, model || undefined);
      if (incompatible) throw new HubError("bot_effort_incompatible");
      if (engine === "deepseek") {
        if (catalog) {
          if (catalog.catalogStatus === "unavailable") throw new HubError("model_catalog_unavailable", 409);
          const selected = model
            ? findDeepSeekModel(catalog.models, model)
            : (findDeepSeekModel(catalog.models, FRAMEWORK_MODEL)
              ?? catalog.models.find(item => item.modelId === FRAMEWORK_MODEL && item.provider === "natdog"));
          if (!selected?.provider || !selected.modelId || !selected.id) throw new HubError("model_unavailable", 409);
          if (!selected.efforts.includes(effort)) throw new HubError("bot_effort_incompatible");
          // Store the catalog's canonical id: on dsh the natdog route is "natdog/deepseek-v4.1-flash".
          if (!model) nextModel = selected.id;
        } else if (!model) nextModel = FRAMEWORK_MODEL;
      } else {
        if (catalog?.catalogStatus === "unavailable") throw new HubError("model_catalog_unavailable", 409);
        if (model && catalog && !catalog.models.some(item => item.id === model)) throw new HubError("model_unavailable", 409);
        if (catalog && engine === "kimi" && catalog.models.find(item => item.id === model)?.efforts.includes(effort) === false) throw new HubError("bot_effort_incompatible");
        if (catalog && (engine === "pi" || engine === "omp")) {
          const listed = catalog.models.find(item => item.id === model);
          if (effort && !listed?.efforts.includes(effort)) throw new HubError("bot_effort_incompatible");
        }
        if (catalog && engine === "antigravity" && !antigravityEffortChoices(catalog.models as AntigravityModel[], model).includes(effort)) throw new HubError("bot_effort_incompatible");
      }
      return { engine, model: nextModel, effort };
    });
  };
}
