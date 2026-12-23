import { PiModelSelect, PiModelCatalogNotice } from "./PiModelSelect.js";
import { DeepSeekModelCatalogNotice, deepSeekCatalogBlocked, deepSeekSettingsErrorText } from "./DeepSeekModelCatalog.js";
import { ENGINE_SETTINGS_REPAIR_HINT } from "../../src/client-protocol/engine-settings.js";
import { deepSeekDefaultUnavailable, modelValueSchema } from "../../src/client-protocol/model.js";
import { EngineSettings } from "./EngineSettings.js";
import { EnginePicker } from "./EnginePicker.js";
import { PermissionSelect } from "./PermissionSelect.js";
import { permissionOptions, type PermissionChoice } from "../../src/state/permission-options.js";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Bot as BotIcon, Folder, LoaderCircle, SquareTerminal } from "lucide-react";
import type { BotCatalog, CreateBotInput } from "../../src/client-protocol/bots.js";
import { workspaceDisplayName } from "../../src/client-protocol/saved-workspaces.js";
import { useSavedWorkspaces } from "./WorkspacePicker.js";
import type { Bot, HubConnection } from "./connection.js";
import { Avatar } from "./Avatar.js";
import { CreationDialog } from "./CreationDialog.js";
import { CreationCapabilities } from "./CreationCapabilities.js";
import { HubHttpError } from "./http-error.js";
import { t, useLocale } from "./i18n.js";
import { IntegrationRecommendations, type IntegrationFeature } from "./IntegrationRecommendations.js";
import { modelOptionLabel, modelOptions, selectedModelOption, selectedModelEffort, selectModel, selectModelEffort } from "./model-selection.js";
import { effortValueSchema } from "../../src/client-protocol/effort.js";
import { defaultDispatcherSettings, type DispatcherSettings } from "../../src/client-protocol/dispatch.js";
import { DispatcherSettingsFields, installedEngines, normalizedDispatcherSettings } from "./DispatcherSettings.js";
import { DispatcherRoutingHelp } from "./DispatcherRoutingHelp.js";
import { formatUnavailableEngineList, unavailableEngines } from "./new-bot-hints.js";
import "./conversation-creation.css";
import "./new-bot.css";
import type { BotDraft, ProjectBotDraft } from "../../src/client-protocol/bot-draft.js";
import type { Project } from "../../src/client-protocol/projects.js";
import { changeWorker } from "./teamwork/ProjectWorkers.js";

type ProjectDestination = { project: Project; approval?: boolean; permission: PermissionChoice; created: (updated: Project) => void };
const manualModelOption = " custom model ";

export function NewBot({ hostName, localHost = false, connection, close, chat, setup, selecting = false, proposal, destination, general }: { hostName?: string; localHost?: boolean; connection: HubConnection; close: () => void; chat: (bot: Bot) => void; selecting?: boolean; setup?: (bot: Bot, features: IntegrationFeature[]) => void; proposal?: BotDraft | ProjectBotDraft; destination?: ProjectDestination; general?: boolean }) {
  const [approval, setApproval] = useState(!!destination?.approval);
  const [persona, setPersona] = useState(proposal && "persona" in proposal ? proposal.persona ?? "" : "");
  const heading = destination ? t("新建工程 Bot") : general ? t("新建通用 Bot") : t("新建 Bot");
  useLocale(); const state = useSyncExternalStore((f) => connection.subscribe(f), () => connection.state);
  const [firstBot] = useState(() => !state.bots.length && !state.deletedBots?.length);
  const recommend = localHost && firstBot && !!setup;
  const cliHelp = useId();
  const [catalog, setCatalog] = useState<BotCatalog>(), [catalogLoading, setCatalogLoading] = useState(true); const [name, setName] = useState(proposal?.name ?? "");
  const [engine, setEngine] = useState<CreateBotInput["engine"]>(proposal?.engine ?? "codex"), [model, setModel] = useState(proposal?.model ?? ""), [effort, setEffort] = useState<CreateBotInput["effort"]>(proposal?.effort ?? ""); const [workspace, setWorkspace] = useState(destination?.project.folders[0] ?? "");
  const [customId, setCustomId] = useState<string>();
  const [capabilityIds, setCapabilityIds] = useState<string[]>([]);
  const [permission, setPermission] = useState<PermissionChoice>(destination?.permission ?? "bypass");
  const projectDraft = !!proposal && "permission" in proposal;
  const [bypassConfirmed, setBypassConfirmed] = useState(false);
  const [slowStart, setSlowStart] = useState(false);
  const [effortAdjusted, setEffortAdjusted] = useState(false);
  // Chosen only here; the Host fixes the role at creation.
  const [dispatcher, setDispatcher] = useState(false), [dispatch, setDispatch] = useState<DispatcherSettings>(defaultDispatcherSettings);
  const targets = installedEngines(catalog);
  const dispatcherAvailable = !destination && !!state.dispatchAvailable && !state.trustedBotCollaboration && engine !== "pi" && engine !== "omp";
  const [busy, setBusy] = useState(false), [error, setError] = useState(""); const [created, setCreated] = useState<Bot>();
  const pending = useRef<CreateBotInput>(undefined);
  const selectionOnRefresh = useRef<{ connection: HubConnection; engine: CreateBotInput["engine"] }>(undefined);
  // Set only by "Refresh models": the Hub then reads that engine again instead of serving its last unanswered read.
  const refreshEngine = useRef<CreateBotInput["engine"]>(undefined);
  // Set by "Re-check engines" to bypass the Hub's short Windows registry PATH cache.
  const redetectEngines = useRef(false);
  const loadedCatalog = useRef<{ connection: HubConnection; attempt: number }>(undefined);
  const pathsReason = useId();
  const options = catalog?.engines.find((e) => e.id === engine);
  const availability = unavailableEngines(catalog);
  // The catalog describes the runtime a new ordinary Bot gets; an Antigravity dispatcher always runs print.
  const permissions = options?.permissions && engine === "antigravity" && dispatcher && dispatcherAvailable
    ? { ...options.permissions, choices: permissionOptions("antigravity") } : options?.permissions;
  const choices = projectDraft ? permissions?.choices.filter(choice => choice.id === "normal" || choice.id === "bypass") : permissions?.choices;
  const selectedPermission = choices?.find(choice => choice.id === permission);
  const bypassReview = projectDraft && permission === "bypass";
  const models = modelOptions(engine, options?.models ?? []), selectedModel = selectedModelOption(models, model);
  const canCustomize = engine === "codex" || engine === "claude" || engine === "kimi" || engine === "antigravity";
  const custom = canCustomize && customId !== undefined;
  const customModel = customId?.trim() ?? "";
  const customValid = !!customModel && customModel.length <= 128 && modelValueSchema.safeParse(customModel).success;
  const displayedEffort = custom ? "" : selectedModelEffort(selectedModel, { model, effort });
  const levels = custom ? [""] : selectedModel?.efforts ?? [""];
  // Following a DSH default that does not exist is known to be refused; keep the choice, ask for a model.
  const defaultUnavailable = deepSeekDefaultUnavailable(engine, options?.catalogStatus, options?.models), followsUnavailableDefault = defaultUnavailable && selectedModel?.id === "";
  const validSelection = custom ? customValid : !!selectedModel && levels.includes(displayedEffort) && !followsUnavailableDefault;
  const changeEngine = (id: CreateBotInput["engine"], source = catalog) => { const next = source?.engines.find((e) => e.id === id); setEngine(id); setCustomId(undefined); if (id === "pi" || id === "omp") setDispatcher(false); setModel(next?.defaultModel ?? ""); setEffort(effortValueSchema.safeParse(next?.defaultEffort ?? "").data ?? ""); setEffortAdjusted(false); setPermission(destination ? "normal" : next?.permissions?.defaultChoice ?? "bypass"); };
  // A failed catalog read says why: only a missing endpoint means "update the
  // Hub". A dropped connection retries by itself once online; other failures
  // offer an explicit retry instead of requiring the dialog to be reopened.
  const [catalogError, setCatalogError] = useState<"offline" | "failed" | "forbidden" | "unsupported" | "settingsUnavailable">();
  const [catalogAttempt, setCatalogAttempt] = useState(0), [pathsOpen, setPathsOpen] = useState(false), [pathsBusy, setPathsBusy] = useState(false), [pathsDirty, setPathsDirty] = useState(false), online = state.status === "online";
  const savedWorkspaces = useSavedWorkspaces(connection, online && !!state.savedWorkspacesAvailable && state.user?.role === "owner");
  useEffect(() => {
    if (catalog && loadedCatalog.current?.connection === connection && loadedCatalog.current.attempt === catalogAttempt) return;
    let alive = true; setCatalogError(undefined); setCatalogLoading(true);
    const refresh = refreshEngine.current; refreshEngine.current = undefined;
    const redetect = redetectEngines.current; redetectEngines.current = false;
    void connection.http<BotCatalog>(`/api/bots/catalog?includePi=1&includeOmp=1${workspace.trim() ? `&workspace=${encodeURIComponent(workspace.trim())}` : ""}${refresh ? `&refresh=${refresh}` : ""}${redetect ? "&redetect=1" : ""}`).then((value) => { if (alive) {
      setCatalog(value);
      const keep = selectionOnRefresh.current ?? (catalog && loadedCatalog.current?.connection === connection ? { connection, engine } : undefined);
      loadedCatalog.current = { connection, attempt: catalogAttempt };
      if (!keep && proposal) setPermission(destination?.permission ?? value.engines.find(item => item.id === engine)?.permissions?.defaultChoice ?? "bypass");
      else if (keep?.connection !== connection || !value.engines.some(e => e.id === keep.engine && e.available)) changeEngine(value.engines.find((e) => e.available)?.id ?? "codex", value);
      selectionOnRefresh.current = undefined;
    } }).catch((e: unknown) => {
      if (!alive) return;
      const offline = e instanceof HubHttpError ? e.status === 0 : e instanceof TypeError;
      // A Hub that never had Bot creation (404) or runs without a Bot manager
      // will not recover by retrying; other failures are transient.
      const unsupported = e instanceof HubHttpError && (e.status === 404 || e.code === "bot_creation_unavailable");
      setCatalogError(e instanceof HubHttpError && e.code === "engine_settings_unavailable" ? "settingsUnavailable" : e instanceof HubHttpError && e.status === 403 ? "forbidden" : unsupported ? "unsupported" : offline ? "offline" : "failed");
    }).finally(() => { if (alive) setCatalogLoading(false); });
    return () => { alive = false; };
  }, [connection, catalogAttempt, online]);
  const catalogMessage = catalogError === "settingsUnavailable" ? t(ENGINE_SETTINGS_REPAIR_HINT) : catalogError === "forbidden" ? t("只有管理员可以创建 Bot。") : catalogError === "unsupported" ? t("此 Hub 暂未启用 Bot 创建，请更新 Hub 后重试。") : catalogError === "offline" ? t("连接中断，恢复后会自动重新读取可用引擎。") : catalogError === "failed" ? t("暂时无法读取可用引擎，请重试。") : "";
  const creationBlocked = busy || pathsBusy || pathsDirty || catalogLoading || !!catalogError || deepSeekCatalogBlocked(engine, options?.catalogStatus) || !name.trim() || !options?.available || !validSelection || !online
    || projectDraft && (!destination || destination.project.archived || state.user?.role !== "owner" || connection.isReadOnly || !selectedPermission || bypassReview && !bypassConfirmed);
  // Path reads finish asynchronously; decide from the catalog and choice shown now.
  const shown = useRef({ catalog, catalogError, engine }); shown.current = { catalog, catalogError, engine };
  const reloadCatalog = () => {
    // Only a choice made against a loaded catalog is kept. The placeholder shown
    // before the first successful read must still receive the engine's defaults.
    selectionOnRefresh.current = shown.current.catalog ? { connection, engine: shown.current.engine } : undefined;
    setCatalogAttempt(value => value + 1);
  };
  const redetectCatalog = () => {
    redetectEngines.current = true;
    reloadCatalog();
  };
  const pathsDetected = (available: readonly string[]) => {
    // An uncertain creation keeps its frozen request; do not move the form under it.
    if (pending.current) return;
    const { catalog: current, catalogError: failure } = shown.current;
    if (current ? current.engines.some(item => item.available !== available.includes(item.id)) : failure === "failed" || failure === "settingsUnavailable") reloadCatalog();
  };
  const submit = async () => {
    if (creationBlocked) return; setBusy(true); setError("");
    const selection = custom ? { model: customModel, effort: "" as const } : selectModelEffort(selectedModel, model, displayedEffort)!;
    pending.current ??= { requestId: `bot_${crypto.randomUUID()}`, name: name.trim(), engine, ...selection, workspace, ...(engine === "codex" && capabilityIds.length && !dispatcher ? { capabilityIds } : {}), ...(options?.permissions ? { permission } : {}), ...(dispatcher && dispatcherAvailable ? { role: "dispatcher" as const, dispatcher: normalizedDispatcherSettings(dispatch, targets) } : {}) };
    try {
      if (destination) {
        const { requestId, name: botName, engine: botEngine, model: botModel, effort: botEffort, capabilityIds: capabilities, permission: botPermission } = pending.current;
        const updated = await changeWorker(connection, destination.project.id, { action: "create", requestId, name: botName, approval, persona: persona.trim() || undefined,
          settings: { engine: botEngine, model: botModel, effort: botEffort, capabilityIds: capabilities, permission: botPermission } });
        destination.created(updated);
      } else setCreated(await connection.createBot(pending.current));
    }
    catch (e) {
      if (e instanceof HubHttpError && e.status >= 400 && e.status < 500) pending.current = undefined;
      if (e instanceof HubHttpError && e.code === "project_bot_conflict") return setError(t("这个 Bot 已加入工程或名称重复，请检查工程 Bot 名单。"));
      const code = e instanceof Error ? e.message : "";
      setError(deepSeekSettingsErrorText(e) ?? (code === "engine_settings_unavailable" ? t(ENGINE_SETTINGS_REPAIR_HINT) : code === "bot_engine_unavailable" ? t("运行主机未检测到所选引擎的 CLI。请在该主机安装并完成登录或 API 密钥配置后重试。") : code === "bot_workspace_unavailable" ? t("工作区不存在，请填写运行 Bot 的主机上的文件夹路径。") : code === "permissions_incompatible" ? t("当前引擎不支持此权限模式，请重新读取可用选项。") : code === "bot_effort_incompatible" ? t("所选模型不支持这个 effort，请重新选择。") : t("暂未收到创建结果，请重试。重试会继续同一次创建。")));
    } finally { setBusy(false); }
  };
  const bot = state.bots.find((b) => b.id === created?.id) ?? created;
  useEffect(() => { if (!bot || bot.online) { setSlowStart(false); return; } const timer = setTimeout(() => setSlowStart(true), 15_000); return () => clearTimeout(timer); }, [bot?.id, bot?.online]);
  return <CreationDialog className={`bot-setup${bot ? "" : " conversation-creation"}`} title={heading} close={close} busy={busy || pathsBusy}>{bot ? <div className="bot-created"><Avatar kind="bot" id={bot.id} name={bot.name} size={64}/><h3>{t("{0} 已创建", bot.name)}</h3><p>{bot.engine} · {bot.model || t("引擎默认")} · {bot.effort || t("引擎默认")}</p><p role="status">{bot.online ? t("Bot 已上线，可以开始对话。") : slowStart ? t("Bot 已创建但尚未上线，可在运行状态中查看详情并重试启动。") : t("Bot 正在启动，进入对话后可以先写消息。")}</p>{recommend && <IntegrationRecommendations connection={connection} disabled={state.status !== "online"} prepare={features => setup!(bot, features)}/>}<button className={recommend ? "full" : "primary full"} onClick={() => chat(bot)}>{general ? t("完成") : selecting ? t("选择 Bot") : recommend ? t("跳过，开始对话") : t("开始对话")}</button></div> : <form className="new-bot-form" aria-busy={busy || undefined} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    <p className="new-bot-lead">{destination ? <>{t("所属工程")} · {destination.project.name}<br/>{workspace}</> : general ? t("通用 Bot 独立于工程，须复用后才会出现在节点列表。") : t("设置一次，开对话、开群和开话题都能直接选用。")}</p>
    {/* Engine catalog problems lead the form, outside the disabled fieldset, so their cause and retry are seen first. */}
    {catalogError && <div role="alert" className="error-text new-bot-alert new-bot-catalog"><p>{catalogMessage}</p>{catalogError !== "forbidden" && catalogError !== "unsupported" && <button type="button" disabled={!online} onClick={() => setCatalogAttempt(value => value + 1)}>{t("重新读取")}</button>}</div>}
    {availability.allUnavailable && <div role="alert" className="new-bot-alert new-bot-catalog is-warning"><p>{t(state.engineSettingsAvailable ? "此主机尚未检测到支持的 AI CLI。若已安装，请在下方检查 CLI 路径；否则请先在主机上安装，再重新检测。" : "此主机尚未检测到支持的 AI CLI。请先在主机上安装至少一种引擎，再重新打开此页面。")}</p><button type="button" disabled={busy || catalogLoading || !online || !!pending.current} onClick={redetectCatalog}>{t("重新检测引擎")}</button></div>}
    {state.engineSettingsAvailable && <fieldset className="engine-path-gate" disabled={busy || !!pending.current}><details className="new-bot-engine-settings" onToggle={event => setPathsOpen(event.currentTarget.open)}><summary>{t("找不到引擎？检查 CLI 路径")}</summary><EngineSettings key={connection.identity.hubPublicKey} connection={connection} active={pathsOpen} onBusy={setPathsBusy} onDirty={setPathsDirty} onSaved={reloadCatalog} onDetected={pathsDetected}/></details></fieldset>}
    <fieldset disabled={busy || pathsBusy || !!pending.current} className="bot-fields" onChange={() => setBypassConfirmed(false)}>
    <div className="new-bot-block">
      <label>{t("Bot 名称")}<input autoFocus required maxLength={100} value={name} placeholder={t("例如：研究助手、代码助手")} onChange={(e) => setName(e.target.value)}/></label>
      <p className="new-bot-hint bot-avatar-hint">{t("创建后会自动分配一个精灵头像，可在 Bot 设置中更换。")}</p>
    </div>
    <div className="new-bot-block" role="group" aria-labelledby={`${cliHelp}-model`}>
      <h3 id={`${cliHelp}-model`} className="new-bot-heading">{t("模型配置")}</h3>
      <EnginePicker label={t("引擎")} engines={catalog?.engines ?? []} aria-describedby={cliHelp} value={engine} disabled={catalogLoading} onChange={event => changeEngine(event.target.value as CreateBotInput["engine"])}/>
      {/* Detection only proves the executable exists; sign-in is still the owner's step. */}
      <p id={cliHelp} className="new-bot-hint new-bot-cli"><SquareTerminal size={14} aria-hidden="true"/><span>{hostName ? t("需先在「{0}」安装此引擎的 CLI，并完成登录或 API 密钥配置。", hostName) : t("需先在运行主机上安装此引擎的 CLI，并完成登录或 API 密钥配置。")}</span></p>
      {availability.partialUnavailable && <div className="new-bot-unavailable"><p className="new-bot-hint">{t(state.engineSettingsAvailable ? "未检测到 {0}。若刚安装 CLI，可点击重新检测或在「找不到引擎？检查 CLI 路径」中指定路径；如仍找不到，请重启主机。" : "未检测到 {0}。若刚安装 CLI，可点击重新检测或在「设置 → 引擎程序路径」中配置；如仍找不到，请重启主机。", formatUnavailableEngineList(availability.unavailableLabels, t("、")))}</p><button type="button" className="secondary new-bot-redetect" disabled={busy || catalogLoading || !online || !!pending.current} onClick={redetectCatalog}>{t("重新检测引擎")}</button></div>}
      <div className="new-bot-pair">
        {engine === "pi" || engine === "omp" ? <PiModelSelect engine={engine} models={models} value={model} disabled={busy || catalogLoading} change={value => { const next = selectModel(models, value, { model, effort }); setModel(next.model); setEffort(next.effort); setEffortAdjusted(!!displayedEffort && next.effort !== displayedEffort); }}/> : <label>{t("模型")}<select aria-label={t("模型")} disabled={catalogLoading} value={custom ? manualModelOption : selectedModel?.id ?? model} onChange={event => {
          const value = event.target.value;
          if (value === manualModelOption) { setCustomId(""); setEffortAdjusted(false); return; }
          setCustomId(undefined);
          const next = selectModel(models, value, { model, effort });
          setModel(next.model); setEffort(next.effort); setEffortAdjusted(!!displayedEffort && next.effort !== displayedEffort);
        }}>
          {options?.available && !selectedModel && <option value={model} disabled>{model || t("引擎默认")}</option>}
          {models.map(choice => <option key={choice.id} value={choice.id} disabled={defaultUnavailable && !choice.id}>{defaultUnavailable && !choice.id ? t("跟随引擎默认模型（未设置）") : modelOptionLabel(choice, t("跟随引擎默认模型"))}</option>)}
          {canCustomize && <option value={manualModelOption}>{t("自定义模型…")}</option>}
        </select></label>}
        <label>{t("推理强度（effort）")}<select aria-label={t("推理强度（effort）")} disabled={catalogLoading || custom} value={displayedEffort} onChange={(e) => { const next = selectModelEffort(selectedModel, model, e.target.value as CreateBotInput["effort"]); if (next) { setModel(next.model); setEffort(next.effort); setEffortAdjusted(false); } }}>{!levels.includes(displayedEffort) && <option value={displayedEffort} disabled>{displayedEffort} · {t("当前模型不支持")}</option>}{levels.map((value) => <option key={value} value={value}>{engine === "deepseek" && value === "off" ? t("关闭推理（off）") : value || t("跟随引擎默认强度")}</option>)}</select></label>
      </div>
      {custom && <>
        <label>{t("模型 ID")}<input aria-label={t("模型 ID")} value={customId} disabled={catalogLoading} required autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
          aria-invalid={!!customModel && !customValid} onChange={event => setCustomId(event.target.value)}/></label>
        {customModel && !customValid ? <p role="alert" className="dashboard-notice">{t("模型 ID 不能包含空格或控制字符，最多 128 个字符。")}</p>
          : <p className="new-bot-hint">{t("填写该引擎支持的模型 ID；实际可用性由主机上的账号和引擎确认。")}</p>}
      </>}
      {(engine === "pi" || engine === "omp" || engine === "deepseek") && options?.available && <>{engine === "pi" || engine === "omp" ? <PiModelCatalogNotice engine={engine} status={options.catalogStatus}/> : <DeepSeekModelCatalogNotice status={options.catalogStatus} defaultUnavailable={defaultUnavailable}/>}<button type="button" disabled={busy || catalogLoading || !online || !!pending.current} onClick={() => { refreshEngine.current = engine; reloadCatalog(); }}>{t("重新读取模型")}</button></>}
      {options?.available && !custom && !validSelection && !followsUnavailableDefault && !deepSeekCatalogBlocked(engine, options.catalogStatus) && <p role="alert" className="dashboard-notice">{t("此前选择的模型或推理强度已不可用，请重新选择。")}</p>}
      {effortAdjusted && <p className="dashboard-notice">{t("已调整为此模型支持的思考强度，请确认。")}</p>}
      {engine === "antigravity" && !model && <p className="new-bot-hint">{t("跟随默认模型时也跟随默认强度；选择具体模型后可调整其支持的档位。")}</p>}
    </div>
    {destination && <div className="new-bot-block"><label>{t("Bot 长期人设")}<textarea value={persona} maxLength={4000} rows={3} onChange={event => setPersona(event.target.value)} placeholder={t("写这个 Bot 的职责和长期规则。单次任务请写在节点里。")}/></label>
      <label className="collaboration-check"><input type="checkbox" checked={approval} onChange={event => setApproval(event.target.checked)}/>启用派发前审批门禁</label>
      {approval && <small className="new-bot-hint">按工程门禁策略执行：自动模式下由审批 Bot 先审并可直接放行或拒绝，高风险项转本人确认。</small>}</div>}
    {(dispatcherAvailable || options?.permissions) && <div className="new-bot-block" role="group" aria-labelledby={`${cliHelp}-role`}>
      <h3 id={`${cliHelp}-role`} className="new-bot-heading">{dispatcherAvailable && options?.permissions ? t("角色与权限") : dispatcherAvailable ? t("角色") : t("权限")}</h3>
      {dispatcherAvailable && <div className="new-bot-role" data-checked={dispatcher || undefined}>
        <div className="dispatcher-role-row"><label className="collaboration-check"><input type="checkbox" aria-describedby={`${cliHelp}-dispatcher`} checked={dispatcher} onChange={(e) => setDispatcher(e.target.checked)}/>{t("作为幕僚长")}</label><span className="dispatcher-role-meta"><span className="new-bot-experimental-badge">{t("实验功能")}</span><DispatcherRoutingHelp/></span></div>
        <p id={`${cliHelp}-dispatcher`} className="new-bot-hint">{t("superagent：你只说目标，它拆分任务，调用本机已装的 CLI 去做。只能在创建时选择。")}<strong className="new-bot-role-advice">{t("刚开始建议先建普通 Bot，这里不勾选。")}</strong></p>
        {dispatcher && <div className="new-bot-role-details"><p className="new-bot-hint">{t("不需要另外建 Bot；过程不占对话列表，只在需要你决定或验收时提醒你。")}</p><p className="new-bot-hint">{t("上面的引擎、模型和推理强度是它自己思考用的；派出去的每张工单可以各自选择。")}</p><details><summary>{t("幕僚长设置")}</summary><DispatcherSettingsFields value={dispatch} change={setDispatch} engines={targets} loading={!catalog}/></details></div>}
      </div>}
      {permissions && choices && <PermissionSelect value={permission} choices={choices} defaultChoice={destination ? "normal" : permissions.defaultChoice} project={!!destination} change={setPermission}/>}
    </div>}
    {engine === "codex" && !dispatcher && <CreationCapabilities connection={connection} ids={capabilityIds} change={setCapabilityIds}/>}
    {!selecting && !destination && <details><summary>{t("高级设置")}</summary><label>{t("工作区（可选）")}<input value={workspace} placeholder={t("留空，自动创建独立工作区")} onChange={(e) => setWorkspace(e.target.value)} onBlur={() => { if ((engine === "pi" || engine === "omp" || engine === "deepseek") && !pending.current) reloadCatalog(); }}/></label>{savedWorkspaces.items.some(item => item.exists !== false) && <div className="workspace-quick-chips">{savedWorkspaces.items.filter(item => item.exists !== false).map(item => <button key={item.id} type="button" className={`workspace-chip${workspace.trim() === item.path ? " is-selected" : ""}`} title={item.path} onClick={() => { setWorkspace(item.path); if ((engine === "pi" || engine === "omp" || engine === "deepseek") && !pending.current) reloadCatalog(); }}><Folder size={13} aria-hidden="true"/><span>{item.name || workspaceDisplayName(item.path)}</span></button>)}</div>}<p className="new-bot-hint">{t("填写运行 Bot 的主机上的文件夹路径；主机在 VPS 时，请填写 VPS 路径。")}</p></details>}</fieldset>
    <div className="new-bot-footer">
      {projectDraft && options?.available && !selectedPermission && <div role="alert" className="error-text new-bot-alert">
        <p>{t("当前引擎不支持此权限模式，请重新选择。")}</p>
        {choices?.map(choice => <button type="button" key={choice.id} disabled={busy || !!pending.current} onClick={() => setPermission(choice.id)}>{t(choice.label)}</button>)}
      </div>}
      {bypassReview && selectedPermission && <>
        <div role="alert" className="error-text new-bot-alert" id={`${cliHelp}-bypass`}><p><strong>{t("危险操作")} · Bypass</strong><br/>{t(selectedPermission.description)}</p></div>
        <label className="collaboration-check"><input type="checkbox" required aria-describedby={`${cliHelp}-bypass`} disabled={busy || !!pending.current} checked={bypassConfirmed} onChange={event => setBypassConfirmed(event.target.checked)}/>{t("确认")} · {t("新建工程 Bot")} · Bypass</label>
      </>}
      {catalogLoading && <p role="status" className="new-bot-status"><LoaderCircle className="spin" size={14} aria-hidden="true"/>{t("正在读取可用引擎…")}</p>}
      {error && <p role="alert" className="error-text new-bot-alert">{error}</p>}
      {pathsDirty && <p role="status" id={pathsReason} className="new-bot-status">{t("CLI 路径有未保存的修改。请先在「找不到引擎？检查 CLI 路径」中保存或取消，再创建 Bot。")}</p>}
      <button className="primary full new-bot-submit" disabled={creationBlocked} aria-describedby={pathsDirty ? pathsReason : undefined}>{busy ? <LoaderCircle className="spin" size={17}/> : <BotIcon size={17}/>} {busy ? t("正在创建 Bot…") : pending.current ? t("重试创建") : t("创建 Bot")}</button>
    </div>
  </form>}</CreationDialog>;
}
