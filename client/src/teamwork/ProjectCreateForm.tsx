import { useEffect, useId, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { BotCatalog, CreateBotInput } from "../../../src/client-protocol/bots.js";
import { effortValueSchema } from "../../../src/client-protocol/effort.js";
import { deepSeekDefaultUnavailable, type ModelSettings } from "../../../src/client-protocol/model.js";
import { PROJECT_BOT_ROLES, PROJECT_LOCKED_ENGINES, projectRoleAllowsEngine, projectSchema, type Project, type ProjectBotRole } from "../../../src/client-protocol/projects.js";
import { deepSeekCatalogBlocked } from "../DeepSeekModelCatalog.js";
import { EnginePicker, engineName } from "../EnginePicker.js";
import { modelOptionLabel, modelOptions, selectedModelEffort, selectedModelOption, selectModel, selectModelEffort, type ModelOption } from "../model-selection.js";
import { WorkspaceAddForm, useSavedWorkspaces } from "../WorkspacePicker.js";
import type { HubConnection } from "../connection.js";
import { t } from "../i18n.js";
import { PROJECT_ROLE_ORDER, projectRoleTitle } from "./ProjectBots.js";

const ENGINE_STORAGE_KEY = "tarobird.project-create-engine.v1";

function readRememberedEngine(): string {
  try {
    return typeof localStorage === "undefined" ? "" : localStorage.getItem(ENGINE_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function rememberEngine(id: string) {
  try {
    if (typeof localStorage !== "undefined" && id) localStorage.setItem(ENGINE_STORAGE_KEY, id);
  } catch { /* storage can be unavailable; the first available engine is used instead */ }
}

type CatalogEngines = BotCatalog["engines"];

/** dsh has no "engine default" entry here: the Host would pick a model the form does not show. */
function modelsFor(engines: CatalogEngines | undefined, engine: string): ModelOption[] {
  const options = modelOptions(engine, engines?.find(item => item.id === engine)?.models ?? []);
  if (engine === "deepseek" && options.some(option => option.id)) return options.filter(option => option.id);
  return options.some(option => option.id === "") ? options : [{ id: "", label: "", efforts: [""] }, ...options];
}

/** The model preselected for an engine. For dsh: natdog's flash model, else the CLI's own default. */
function engineSelection(engines: CatalogEngines | undefined, engine: string): { model: string; effort: ModelSettings["effort"] } {
  const option = engines?.find(item => item.id === engine);
  const effort = effortValueSchema.safeParse(option?.defaultEffort ?? "").data ?? "";
  if (engine !== "deepseek") return { model: option?.defaultModel ?? "", effort };
  const named = (option?.models ?? []).filter(item => item.id);
  const own = option?.models.find(item => item.id === "");
  const chosen = named.find(item => item.provider === "natdog" && item.modelId === "deepseek-v4.1-flash")
    ?? named.find(item => item.id === option?.defaultModel)
    ?? named.find(item => !!own?.modelId && item.provider === own.provider && item.modelId === own.modelId)
    ?? named[0];
  return { model: chosen?.id ?? "", effort: chosen?.efforts.includes(effort) ? effort : "" };
}

export type ProjectCreateDefaults = { engine: string; model: string; effort: string };
export type ProjectRoleOverride = { engine: string; model: string; effort: string };
export type ProjectRoleOverrides = Partial<Record<ProjectBotRole, ProjectRoleOverride>>;
export type ProjectBotPayload = { engine: string; model: string; effort: string };

/** One entry per role whose choice is more than "this engine, its own defaults". Every model or effort shown
 * in the form is sent, even when the catalogue calls it the default: the installed CLI may be set up differently. */
export function buildProjectBots(defaults: ProjectCreateDefaults, overrides: ProjectRoleOverrides, engines: CatalogEngines | undefined): Partial<Record<ProjectBotRole, ProjectBotPayload>> {
  const bots: Partial<Record<ProjectBotRole, ProjectBotPayload>> = {};
  for (const role of PROJECT_BOT_ROLES) {
    const { engine, model, effort } = overrides[role] ?? defaults;
    if (!engine || engine === defaults.engine && !model && !effort) continue;
    const option = selectedModelOption(modelsFor(engines, engine), model);
    bots[role] = { engine, model, effort: selectedModelEffort(option, { model, effort: effort as ModelSettings["effort"] }) };
  }
  return bots;
}

export type ProjectCreateCenter = {
  connection: HubConnection;
  live: boolean;
  updateProject: (project: Project) => void;
  refresh: () => void;
};

export function CreateProjectForm({ center, open, busy, perform }: {
  center: ProjectCreateCenter;
  open: (id: string) => void;
  busy: boolean;
  perform: (operation: () => Promise<void>) => void | Promise<void>;
}) {
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [catalog, setCatalog] = useState<BotCatalog>();
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [engine, setEngine] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<ModelSettings["effort"]>("");
  const [overrides, setOverrides] = useState<ProjectRoleOverrides>({});
  const [elapsed, setElapsed] = useState(0);
  const startedAt = useRef<number | undefined>(undefined);
  const request = useRef<{ key: string; requestId: string } | undefined>(undefined);
  const saved = useSavedWorkspaces(center.connection, true);
  const defaultHeadingId = useId();
  const initialHeadingId = useId();

  useEffect(() => {
    const abort = new AbortController();
    setCatalogLoading(true);
    setCatalogFailed(false);
    void center.connection.http<BotCatalog>("/api/bots/catalog?includePi=1&includeOmp=1", { signal: abort.signal }).then(value => {
      if (abort.signal.aborted) return;
      setCatalog(value);
      setCatalogLoading(false);
      const available = value.engines.filter(item => item.available);
      const remembered = readRememberedEngine();
      const initial = available.find(item => item.id === remembered)
        ?? available.find(item => projectRoleAllowsEngine("sa", item.id)) ?? available[0];
      setEngine(initial?.id ?? "");
      const selection = engineSelection(value.engines, initial?.id ?? "");
      setModel(selection.model); setEffort(selection.effort);
    }).catch(() => {
      if (abort.signal.aborted) return;
      setCatalogFailed(true);
      setCatalogLoading(false);
    });
    return () => abort.abort();
  }, [center.connection, catalogAttempt]);

  useEffect(() => {
    if (!busy) { setElapsed(0); startedAt.current = undefined; return; }
    startedAt.current = Date.now();
    setElapsed(0);
    const timer = setInterval(() => {
      if (startedAt.current !== undefined) setElapsed(Math.max(0, Math.floor((Date.now() - startedAt.current) / 1000)));
    }, 250);
    return () => clearInterval(timer);
  }, [busy]);

  const availableEngines = catalog?.engines.filter(item => item.available) ?? [];
  const defaultOption = catalog?.engines.find(item => item.id === engine);
  const defaultModels = modelsFor(catalog?.engines, engine);
  const defaultSelected = selectedModelOption(defaultModels, model);
  const defaultDisplayedEffort = selectedModelEffort(defaultSelected, { model, effort });
  const defaultLevels = defaultSelected?.efforts.length ? defaultSelected.efforts : [""];
  const defaultUnavailable = deepSeekDefaultUnavailable(engine, defaultOption?.catalogStatus, defaultOption?.models);
  const defaultValid = !!engine && !!defaultOption?.available
    && !deepSeekCatalogBlocked(engine, defaultOption?.catalogStatus)
    && !!defaultSelected && defaultLevels.includes(defaultDisplayedEffort)
    && !(defaultUnavailable && defaultSelected.id === "");

  const changeDefaultEngine = (id: CreateBotInput["engine"]) => {
    const selection = engineSelection(catalog?.engines, id);
    setEngine(id); setModel(selection.model); setEffort(selection.effort);
    rememberEngine(id);
  };

  const rowState = (role: ProjectBotRole) => {
    const override = overrides[role];
    const effectiveEngine = override?.engine ?? engine;
    const effectiveModel = override ? override.model : model;
    const effectiveEffort = override ? override.effort : effort;
    const option = catalog?.engines.find(item => item.id === effectiveEngine);
    const allowed = !!effectiveEngine && projectRoleAllowsEngine(role, effectiveEngine);
    const models = modelsFor(catalog?.engines, effectiveEngine);
    const selected = selectedModelOption(models, effectiveModel);
    const levels = selected?.efforts.length ? selected.efforts : [""];
    const displayedEffort = selectedModelEffort(selected, { model: effectiveModel, effort: effectiveEffort as ModelSettings["effort"] });
    const unavailable = deepSeekDefaultUnavailable(effectiveEngine, option?.catalogStatus, option?.models);
    const valid = !!option?.available && allowed && !deepSeekCatalogBlocked(effectiveEngine, option?.catalogStatus)
      && !!selected && levels.includes(displayedEffort) && !(unavailable && selected.id === "");
    return { override, effectiveEngine, option, disallowedDefault: !override && !!engine && !projectRoleAllowsEngine(role, engine),
      models, selected, levels, displayedEffort, valid };
  };
  const rows = PROJECT_ROLE_ORDER.map(role => ({ role, ...rowState(role) }));
  const rowsValid = rows.every(row => row.valid);
  const createDisabled = busy || !center.live || catalogLoading || !catalog || catalogFailed || !availableEngines.length
    || !name.trim() || !folders.length || adding || !defaultValid || !rowsValid;

  const changeRowEngine = (role: ProjectBotRole, engineId: string) => setOverrides(current => {
    const next = { ...current };
    if (!engineId) delete next[role];
    else next[role] = { engine: engineId, ...engineSelection(catalog?.engines, engineId) };
    return next;
  });
  const updateOverride = (role: ProjectBotRole, value: ProjectRoleOverride) => setOverrides(current => ({ ...current, [role]: value }));

  const append = (path: string) => setFolders(current => [...new Set([...current, path])]);
  const submit = () => perform(async () => {
    const bots = buildProjectBots({ engine, model, effort }, overrides, catalog?.engines);
    const spec = { name: name.trim(), folders, engine, ...(Object.keys(bots).length ? { bots } : {}) };
    const key = JSON.stringify(spec);
    if (request.current?.key !== key) request.current = { key, requestId: crypto.randomUUID() };
    const created = projectSchema.parse(await center.connection.http("/api/projects", { method: "POST", body: JSON.stringify({ ...spec, requestId: request.current.requestId }) }));
    request.current = undefined;
    rememberEngine(engine);
    center.updateProject(created); center.refresh(); open(created.conversationId);
  });

  const lockedEngines = PROJECT_LOCKED_ENGINES.map(engineName).join(" / ");

  return <div className="prj-create-form" aria-busy={busy || undefined}>
    <fieldset disabled={busy || !center.live} className="prj-form">
      <label>{t("工程名称")}<input type="text" aria-label={t("工程名称")} maxLength={72} value={name} onChange={event => setName(event.target.value)}/></label>
      {catalogLoading && <p role="status" className="prj-create-status"><LoaderCircle className="spin" size={14} aria-hidden="true"/>{t("正在读取可用引擎…")}</p>}
      {!catalogLoading && (catalogFailed || !availableEngines.length) && <p role="alert">{catalogFailed ? t("暂时无法读取可用引擎，请重试。") : t("未找到可用引擎。")} <button type="button" onClick={() => setCatalogAttempt(value => value + 1)}>{t("重新读取")}</button></p>}
      <section className="prj-default-engine" aria-labelledby={defaultHeadingId}>
        <h3 id={defaultHeadingId}>{t("默认引擎和模型")}</h3>
        <div className="prj-engine-grid">
          <EnginePicker label={t("默认引擎")} engines={availableEngines} value={engine} disabled={catalogLoading}
            onChange={event => changeDefaultEngine(event.target.value as CreateBotInput["engine"])}/>
          <label>{t("默认模型")}<select aria-label={t("默认模型")} disabled={catalogLoading || !engine} value={model} onChange={event => {
            const next = selectModel(defaultModels, event.target.value, { model, effort });
            setModel(next.model); setEffort(next.effort);
          }}>
            {!defaultSelected && model && <option value={model} disabled>{model}</option>}
            {defaultModels.map(choice => <option key={choice.id} value={choice.id} disabled={defaultUnavailable && choice.id === ""}>
              {defaultUnavailable && choice.id === "" ? t("跟随引擎默认模型（未设置）") : modelOptionLabel(choice, t("跟随引擎默认模型"))}
            </option>)}
          </select></label>
          <label>{t("推理强度（effort）")}<select aria-label={t("默认推理强度（effort）")} disabled={catalogLoading || !engine} value={defaultDisplayedEffort}
            onChange={event => {
              const next = selectModelEffort(defaultSelected, model, event.target.value as ModelSettings["effort"]);
              if (next) { setModel(next.model); setEffort(next.effort); }
            }}>
            {!defaultLevels.includes(defaultDisplayedEffort) && <option value={defaultDisplayedEffort} disabled>{defaultDisplayedEffort || t("引擎默认")} · {t("当前模型不支持")}</option>}
            {defaultLevels.map(value => <option key={value} value={value}>{value || t("跟随引擎默认强度")}</option>)}
          </select></label>
        </div>
      </section>
      <section className="prj-initial-bots" aria-labelledby={initialHeadingId}>
        <h3 id={initialHeadingId}>{t("初始 Bot")}</h3>
        <p><small>{t("默认使用上面的引擎和模型；需要时可为每个 Bot 单独选择。")}</small></p>
        <div className="prj-bot-table-wrap">
          <table className="prj-bot-table">
            <thead><tr><th scope="col">{t("角色")}</th><th scope="col">{t("引擎")}</th><th scope="col">{t("模型")}</th><th scope="col">{t("推理强度（effort）")}</th></tr></thead>
            <tbody>
              {rows.map(row => {
                const title = projectRoleTitle(row.role);
                const override = row.override;
                const allowedEngines = (catalog?.engines ?? []).filter(item => projectRoleAllowsEngine(row.role, item.id));
                const warning = row.disallowedDefault
                  ? t("默认引擎 {0} 不能用于{1}。{1}只能使用 {2}，请为它单独选择引擎。", engineName(engine), title, lockedEngines)
                  : undefined;
                const effortValue = row.displayedEffort;
                return <tr key={row.role}>
                  <th scope="row">{title}</th>
                  <td>
                    <select aria-label={t("{0} · 引擎", title)} disabled={busy || catalogLoading || !catalog} value={override?.engine ?? ""}
                      aria-invalid={warning ? true : undefined} onChange={event => changeRowEngine(row.role, event.target.value)}>
                      <option value="">{t("跟随默认")}</option>
                      {allowedEngines.map(item => <option key={item.id} value={item.id} disabled={!item.available}>
                        {engineName(item.id)}{!item.available ? t("（未检测到 CLI）") : ""}
                      </option>)}
                    </select>
                    {warning && <small role="alert" className="prj-role-warning">{warning}</small>}
                  </td>
                  <td>
                    <select aria-label={t("{0} · 模型", title)} disabled={busy || catalogLoading || !override} value={override?.model ?? ""}
                      onChange={event => {
                        if (!override) return;
                        const next = selectModel(row.models, event.target.value, { model: override.model, effort: override.effort as ModelSettings["effort"] });
                        updateOverride(row.role, { engine: override.engine, model: next.model, effort: next.effort });
                      }}>
                      {!override ? <option value="">{t("跟随默认")}</option> : <>
                        {!row.selected && override.model && <option value={override.model} disabled>{override.model}</option>}
                        {row.models.map(choice => <option key={choice.id} value={choice.id}>
                          {modelOptionLabel(choice, t("跟随引擎默认模型"))}
                        </option>)}
                      </>}
                    </select>
                  </td>
                  <td>
                    <select aria-label={t("{0} · 推理强度（effort）", title)} disabled={busy || catalogLoading || !override} value={override ? effortValue : ""}
                      onChange={event => {
                        if (!override) return;
                        const next = selectModelEffort(row.selected, override.model, event.target.value as ModelSettings["effort"]);
                        if (next) updateOverride(row.role, { engine: override.engine, model: next.model, effort: next.effort });
                      }}>
                      {!override ? <option value="">{t("跟随默认")}</option> : <>
                        {!row.levels.includes(effortValue) && <option value={effortValue} disabled>{effortValue || t("引擎默认")} · {t("当前模型不支持")}</option>}
                        {row.levels.map(value => <option key={value} value={value}>{value || t("跟随引擎默认强度")}</option>)}
                      </>}
                    </select>
                  </td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      </section>
      <strong>{t("工作空间")}</strong><small>{t("首个文件夹为工作目录，其余路径供参考。工程记忆单独保存。")}</small>
      {folders.map(folder => <div className="prj-row" key={folder}><span>{folder}</span><button type="button" onClick={() => setFolders(current => current.filter(value => value !== folder))}>{t("移除")}</button></div>)}
      {folders.length < 12 && <><select aria-label={t("工作目录")} value="" onChange={event => { if (event.target.value) append(event.target.value); }}>
        <option value="" disabled>{t("工作目录")}</option>{saved.items.filter(item => item.exists && !folders.includes(item.path)).map(item => <option key={item.id} value={item.path}>{item.name} · {item.path}</option>)}
      </select>
      {adding ? <WorkspaceAddForm connection={center.connection} disabled={busy} onAdded={item => { append(item.path); setAdding(false); saved.reload(); }} onCancel={() => setAdding(false)}/> : <button type="button" onClick={() => setAdding(true)}>{t("添加文件夹")}</button>}</>}
    </fieldset>
    {busy && <p role="status" className="prj-create-status prj-create-progress"><LoaderCircle className="spin" size={14} aria-hidden="true"/>{t("正在设置 6 个 Bot… 已用 {0} 秒", elapsed)}</p>}
    <button className="primary" type="button" disabled={createDisabled} onClick={() => void submit()}>{busy ? t("正在创建…") : t("创建工程并打开对话")}</button>
  </div>;
}
