import { Avatar } from "./Avatar.js";
import { useBotLabels } from "./BotReferences.js";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Bot as BotIcon, Folder, FolderPlus, LoaderCircle, Plus } from "lucide-react";
import type { ClientFrame, Conversation } from "../../src/client-protocol/index.js";
import { GROUP_MAX_TOTAL_MEMBERS, groupBotDirectorySchema, makeGroupMemberKey, type GroupPeerBot } from "../../src/client-protocol/group-members.js";
import { workspaceDisplayName } from "../../src/client-protocol/saved-workspaces.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { Bot, HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";
import { CreationDialog } from "./CreationDialog.js";
import { readConversationEngines } from "./ConversationEngine.js";
import { EnginePicker } from "./EnginePicker.js";
import { PermissionSelect } from "./PermissionSelect.js";
import { permissionSettingsSchema, type PermissionSettings } from "../../src/client-protocol/permissions.js";
import { defaultPermission, permissionOptions, type PermissionChoice, type PermissionEngine } from "../../src/state/permission-options.js";
import { conversationEngineSchema, type ConversationExecution } from "../../src/client-protocol/conversation-engine.js";
import { NewBot } from "./NewBot.js";
import { t, useLocale } from "./i18n.js";
import { useSavedWorkspaces, WorkspaceAddForm } from "./WorkspacePicker.js";
import "./conversation-creation.css";
import "./workspace-picker.css";

export type ConversationCreation = { kind: "direct" | "group"; botId?: string } | { kind: "topic"; group: Conversation };
export function NewConversation({ hostName, connection, bots: directoryBots, request, created, close }: { hostName?: string; connection: HubConnection; bots: Bot[]; request: ConversationCreation; created: (conversation: Conversation) => void; close: () => void }) {
  useLocale(); const labels = useBotLabels();
  const state = useSyncExternalStore(notify => connection.subscribe(notify), () => connection.state);
  const [title, setTitle] = useState("");
  const [creatingBot, setCreatingBot] = useState(false);
  const [createdBots, setCreatedBots] = useState<Bot[]>([]);
  const bots = [...directoryBots, ...createdBots.filter(bot => !directoryBots.some(item => item.id === bot.id))];
  const [chosen, setChosen] = useState(request.kind === "topic" ? request.group.botIds : request.botId ? [request.botId] : []);
  const [remoteBots, setRemoteBots] = useState<GroupPeerBot[]>([]);
  const [remoteChoices, setRemoteChoices] = useState<GroupPeerBot[]>([]);
  const [directoryError, setDirectoryError] = useState(false);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [workspaceOverride, setWorkspaceOverride] = useState<string>("");
  const [addingWorkspace, setAddingWorkspace] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [catalog, setCatalog] = useState<{ botId: string; workspace: string; engines: Awaited<ReturnType<typeof readConversationEngines>> }>();
  const [choice, setChoice] = useState<{ botId: string; execution: ConversationExecution }>();
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [loadedPermissions, setLoadedPermissions] = useState<{ scope: string; settings: PermissionSettings }>();
  const [chosenPermissions, setChosenPermissions] = useState<{ scope: string; choice: PermissionChoice }>();
  const submitted = useRef<Extract<ClientFrame, { type: "conversation.create" | "topic.create" }>>(undefined);
  const showWorkspacePicker = request.kind !== "topic" && state.user?.role === "owner" && !!state.savedWorkspacesAvailable;
  const savedWorkspaces = useSavedWorkspaces(connection, showWorkspacePicker && state.status === "online");
  const candidateCount = chosen.length + remoteChoices.length;
  const primaryBot = candidateCount === 1 && chosen.length === 1 ? bots.find(bot => bot.id === chosen[0]) : undefined;
  const engineBotId = request.kind === "direct" ? primaryBot?.id : undefined;
  const engines = catalog?.botId === engineBotId && catalog?.workspace === workspaceOverride ? catalog.engines : [];
  const execution = choice?.botId === engineBotId ? choice?.execution : undefined;
  const currentEngine = execution?.engine ?? primaryBot?.engine;
  const parsedPermissionEngine = conversationEngineSchema.safeParse(currentEngine);
  const permissionEngine: PermissionEngine | undefined = parsedPermissionEngine.success ? parsedPermissionEngine.data : undefined;
  const canConfigurePermission = !!engineBotId && !!permissionEngine && state.user?.role === "owner" && !connection.isReadOnly;
  const permissionScope = canConfigurePermission ? `${engineBotId}:${permissionEngine}` : "";
  const activePermissionSettings = permissionScope && loadedPermissions?.scope === permissionScope ? loadedPermissions.settings : undefined;
  const fallbackChoices = permissionEngine ? permissionOptions(permissionEngine) : [];
  const fallbackDefault = permissionEngine ? defaultPermission(permissionEngine) : "bypass";
  const effectivePermissionChoices = activePermissionSettings?.choices ?? fallbackChoices;
  const effectivePermissionDefault = activePermissionSettings?.defaultChoice ?? fallbackDefault;
  const selectedPermission = (permissionScope && chosenPermissions?.scope === permissionScope && effectivePermissionChoices.some(option => option.id === chosenPermissions.choice) ? chosenPermissions.choice : undefined)
    ?? activePermissionSettings?.choice
    ?? effectivePermissionDefault;
  const currentModels = engines.find(engine => engine.id === currentEngine)?.models ?? [];
  useEffect(() => {
    if (!canConfigurePermission || !engineBotId || !permissionEngine || !primaryBot?.online || state.status !== "online") return;
    const abort = new AbortController();
    const query = permissionEngine !== primaryBot.engine ? `?${new URLSearchParams({ engine: permissionEngine })}` : "";
    void connection.http(`/api/bots/${encodeURIComponent(engineBotId)}/permissions${query}`, { signal: anySignal([abort.signal, timeoutSignal(15_000)]) })
      .then(raw => { if (!abort.signal.aborted) setLoadedPermissions({ scope: permissionScope, settings: permissionSettingsSchema.parse(raw) }); })
      .catch(() => undefined);
    return () => abort.abort();
  }, [connection, canConfigurePermission, engineBotId, permissionEngine, permissionScope, primaryBot?.engine, primaryBot?.online, state.status]);
  useEffect(() => {
    if (!engineBotId || !primaryBot?.online || state.status !== "online") { setCatalogLoading(false); return; }
    const abort = new AbortController();
    setCatalogLoading(true);
    void readConversationEngines(connection, engineBotId, anySignal([abort.signal, timeoutSignal(20_000)]), workspaceOverride)
      .then(engines => { if (!abort.signal.aborted) setCatalog({ botId: engineBotId, workspace: workspaceOverride, engines }); })
      .catch(() => { if (!abort.signal.aborted) setCatalog({ botId: engineBotId, workspace: workspaceOverride, engines: [] }); })
      .finally(() => { if (!abort.signal.aborted) setCatalogLoading(false); });
    return () => abort.abort();
  }, [connection, engineBotId, primaryBot?.online, state.status, workspaceOverride]);
  const defaultWorkspacePath = primaryBot?.workspacePath;
  const defaultWorkspaceLabel = defaultWorkspacePath ? workspaceDisplayName(defaultWorkspacePath) : t("Bot 默认目录");
  const heading = request.kind === "topic" ? t("新建话题") : request.kind === "group" ? t("新建群聊") : t("新建对话");
  const crossDevice = request.kind === "group" && !!state.crossHostGroupCreateAvailable && state.user?.role === "owner";
  useEffect(() => {
    if (!crossDevice || state.status !== "online") return;
    const abort = new AbortController();
    setDirectoryLoading(true);
    setDirectoryError(false);
    void connection.http("/api/group-bots", { signal: anySignal([abort.signal, timeoutSignal(20_000)]) })
      .then(result => { if (!abort.signal.aborted) setRemoteBots(groupBotDirectorySchema.parse(result).bots); })
      .catch(() => { if (!abort.signal.aborted) setDirectoryError(true); })
      .finally(() => { if (!abort.signal.aborted) setDirectoryLoading(false); });
    return () => abort.abort();
  }, [connection, crossDevice, state.status]);
  const botName = (bot: Bot) => labels.get(bot.id) ?? bot.name;
  const showDevice = (name: string) => [...bots.map(botName), ...remoteBots.map(bot => bot.name)].filter(value => value === name).length > 1;
  const submit = async () => {
    if (busy || !chosen.length || candidateCount > GROUP_MAX_TOTAL_MEMBERS) return; setBusy(true); setError("");
    const userChangedPermission = !!(permissionScope && chosenPermissions?.scope === permissionScope && (!activePermissionSettings || chosenPermissions.choice !== activePermissionSettings.choice));
    try {
      if (userChangedPermission && engineBotId && permissionEngine) {
        const query = permissionEngine !== primaryBot?.engine ? `?${new URLSearchParams({ engine: permissionEngine })}` : "";
        const currentSettings = activePermissionSettings ?? permissionSettingsSchema.parse(await connection.http(`/api/bots/${encodeURIComponent(engineBotId)}/permissions${query}`, { signal: timeoutSignal(15_000) }));
        if (currentSettings.choice !== selectedPermission) {
          const updated = permissionSettingsSchema.parse(await connection.http(`/api/bots/${encodeURIComponent(engineBotId)}/permissions${query}`, { method: "PUT", signal: timeoutSignal(15_000), body: JSON.stringify({ revision: currentSettings.revision, choice: selectedPermission }) }));
          setLoadedPermissions({ scope: permissionScope, settings: updated });
        }
      }
      submitted.current ??= request.kind === "topic" ? { v: 1, type: "topic.create", groupId: request.group.id, title: title.trim() || t("新话题"), clientActionId: `create_${crypto.randomUUID()}` }
        : { v: 1, type: "conversation.create", conversationType: request.kind, botIds: chosen, ...(execution ? { execution } : {}), ...(remoteChoices.length ? { remoteBots: remoteChoices.map(({ hostId, botId }) => ({ hostId, botId })) } : {}), title: title.trim() || (request.kind === "group" ? t("新群组") : t("与 {0} 的新对话", labels.get(chosen[0] ?? "") ?? bots.find((bot) => bot.id === chosen[0])?.name ?? "Bot")), ...(workspaceOverride ? { workspacePath: workspaceOverride } : {}), clientActionId: `create_${crypto.randomUUID()}` };
      created(await connection.createConversation(submitted.current));
    }
    catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "permissions_busy" || code === "permissions_conflict" || code === "permissions_incompatible") {
        setError(code === "permissions_busy" ? t("此 Bot 仍有任务在执行或等待批准。请先完成或停止任务，再调整权限设置。") : code === "permissions_conflict" ? t("其他设备或本机已修改权限设置，请重新选择后再创建。") : t("当前引擎不支持此权限模式，请重新选择。"));
      } else if (error instanceof HubHttpError && error.status >= 400 && error.status < 500) {
        if (submitted.current) submitted.current = undefined;
        setError(error.status === 403 ? t("当前账号没有创建此对话的权限。") : error.message === "conversation_archived" ? t("这个群组已归档，请先恢复群组。") : error.message === "dispatcher_single_conversation" ? t("此主机版本尚不支持为幕僚长新建对话，请更新主机后重试。") : error.message === "dispatcher_group_forbidden" ? t("此主机版本尚不支持将幕僚长加入群组，请更新主机后重试。") : error.message === "workspace_unavailable" ? t("所选工作区在主机上不存在，请选择其他目录。") : t("无法创建，请检查选择的 Bot 和名称。"));
      } else setError(t("暂未收到创建结果，请重试。重试会继续同一次创建。"));
    }
    finally { setBusy(false); }
  };
  if (creatingBot) return <NewBot hostName={hostName} connection={connection} chat={bot => {
    setCreatedBots(previous => [...previous, bot]);
    setChosen(previous => request.kind === "group" ? [...new Set([...previous, bot.id])] : [bot.id]);
    setCreatingBot(false);
  }} selecting close={() => setCreatingBot(false)}/>;
  return <CreationDialog className="conversation-creation" title={heading} close={close} busy={busy} movable showHost={request.kind !== "group" || !state.trustedBotCollaboration}><form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    <p className="creation-help">{request.kind === "topic" ? t("在「{0}」里开始独立话题，沿用群组的 Bot。", request.group.title) : crossDevice ? t("直接选择要一起协作的 Bot。同一网络内已共享的 Bot 可加入同一个群组。") : request.kind === "group" ? t("选择已有 Bot 即可开群，一个 Bot 也可以。模型和 effort 沿用 Bot 设置。") : t("为已有 Bot 开一个新的独立对话。旧对话和记录仍然保留。")}</p>
    <label>{request.kind === "topic" ? t("话题名称（可选）") : request.kind === "group" ? t("群组名称（可选）") : t("对话名称（可选）")}<input autoFocus maxLength={256} placeholder={t("为这段对话起个名字")} disabled={busy || !!submitted.current} value={title} onChange={(e) => setTitle(e.target.value)}/></label>
    {request.kind !== "topic" && <fieldset disabled={busy || !!submitted.current}><legend>{request.kind === "group" ? t("选择群组 Bot") : t("选择 Bot")}</legend>
      {bots.map(bot => <label className="bot-option" key={makeGroupMemberKey("local", "local", bot.id)}><input type="checkbox" checked={chosen.includes(bot.id)} disabled={!chosen.includes(bot.id) && candidateCount >= GROUP_MAX_TOTAL_MEMBERS} onChange={event => setChosen(old => event.target.checked ? request.kind === "direct" ? [bot.id] : [...old, bot.id] : old.filter(id => id !== bot.id))}/><Avatar kind="bot" id={bot.id} name={botName(bot)} size={32}/><span className="bot-option-copy"><strong>{botName(bot)}{crossDevice && showDevice(botName(bot)) && ` · ${hostName || t("本机")}`}</strong><small>{[bot.engine, bot.model, bot.effort].filter(Boolean).join(" · ")}</small></span><span className={`bot-option-status ${bot.online ? "online-label" : "muted"}`}>{bot.online ? t("在线") : t("离线")}</span></label>)}
      {crossDevice && remoteBots.map(bot => {
        const key = makeGroupMemberKey("remote", bot.hostId, bot.botId);
        const sameBot = (candidate: GroupPeerBot) => candidate.hostId === bot.hostId && candidate.botId === bot.botId;
        const selected = remoteChoices.some(sameBot);
        return <label className="bot-option" key={key}><input type="checkbox" checked={selected} disabled={!selected && candidateCount >= GROUP_MAX_TOTAL_MEMBERS} onChange={event => setRemoteChoices(old => event.target.checked ? [...old, bot] : old.filter(candidate => !sameBot(candidate)))}/><Avatar kind="bot" id={key} name={bot.name} size={32}/><span className="bot-option-copy"><strong>{bot.name}{showDevice(bot.name) && ` · ${bot.hostName}`}</strong><small>{bot.engine}</small></span><span className={`bot-option-status ${bot.online ? "online-label" : "muted"}`}>{bot.online ? t("在线") : t("离线")}</span></label>;
      })}
    </fieldset>}
    {crossDevice && directoryLoading && <p role="status" className="muted">{t("正在查找已共享的 Bot…")}</p>}
    {crossDevice && directoryError && <p role="status" className="muted">{t("暂时无法读取网络 Bot。")}</p>}
    {remoteChoices.length > 0 && !chosen.length && <p role="status" className="muted">{t("跨设备群组目前至少需要一个当前设备的 Bot。")}</p>}
    {engineBotId && catalogLoading && <p className="muted" role="status">{t("正在读取会话引擎…")}</p>}
    {engineBotId && engines.length > 0 && <div className="conversation-engine-fields">
      <EnginePicker label={t("选择引擎")} engines={primaryBot?.engine && !engines.some(engine => engine.id === primaryBot.engine) ? [{ id: primaryBot.engine }, ...engines] : engines} value={currentEngine ?? ""} disabled={busy || !!submitted.current} onChange={event => {
        const selected = engines.find(engine => engine.id === event.target.value);
        setChoice(selected ? { botId: engineBotId, execution: { engine: selected.id, ...(selected.id !== primaryBot?.engine ? { model: "" } : {}) } } : undefined);
      }}/>
      <label>{t("会话模型")}<select value={execution?.model ?? ""} disabled={busy || !!submitted.current || !currentModels.length} onChange={event => {
        const selected = engines.find(engine => engine.id === currentEngine);
        if (selected) setChoice({ botId: engineBotId, execution: { engine: selected.id, model: event.target.value } });
      }}>
        <option value="">{currentEngine === primaryBot?.engine ? primaryBot?.model || t("跟随 Bot 默认模型") : t("引擎默认模型")}</option>
        {currentModels.filter(model => model.id).map(model => <option key={model.id} value={model.id}>{model.label ?? model.id}</option>)}
      </select></label>
      {canConfigurePermission && effectivePermissionChoices.length > 0 && <PermissionSelect value={selectedPermission} choices={effectivePermissionChoices} defaultChoice={effectivePermissionDefault} disabled={busy || !!submitted.current || (activePermissionSettings?.activeTurns ?? 0) > 0} change={value => setChosenPermissions({ scope: permissionScope, choice: value })}/>}
    </div>}
    {showWorkspacePicker && <div className="new-chat-workspace" role="group" aria-label={t("对话工作区")}>
      <div className="new-chat-workspace-head">
        <span>{t("本次对话工作区")}</span>
        <button type="button" className="workspace-add-trigger" disabled={busy || !!submitted.current || state.status !== "online"} onClick={() => setAddingWorkspace(value => !value)}>
          <FolderPlus size={14} aria-hidden="true"/>
          <span>{addingWorkspace ? t("收起") : t("添加文件夹")}</span>
        </button>
      </div>
      <div className="workspace-quick-chips">
        <button type="button" className={`workspace-chip${!workspaceOverride ? " is-selected" : ""}`} aria-pressed={!workspaceOverride} disabled={busy || !!submitted.current} title={defaultWorkspacePath || t("跟随 Bot 默认工作区")} onClick={() => setWorkspaceOverride("")}>
          <Folder size={13} aria-hidden="true"/>
          <span>{primaryBot ? t("跟随 Bot 默认（{0}）", defaultWorkspaceLabel) : t("跟随 Bot 默认")}</span>
        </button>
        {savedWorkspaces.items.filter(item => item.exists !== false).map(item => (
          <button key={item.id} type="button" className={`workspace-chip${workspaceOverride === item.path ? " is-selected" : ""}`} aria-pressed={workspaceOverride === item.path} disabled={busy || !!submitted.current} title={item.path} onClick={() => setWorkspaceOverride(item.path)}>
            <Folder size={13} aria-hidden="true"/>
            <span>{item.name || workspaceDisplayName(item.path)}</span>
          </button>
        ))}
      </div>
      {(workspaceOverride || defaultWorkspacePath) && <p className="workspace-chip-hint" title={workspaceOverride || defaultWorkspacePath}>{workspaceOverride || defaultWorkspacePath}</p>}
      {workspaceOverride && defaultWorkspacePath && workspaceOverride !== defaultWorkspacePath && <p className="workspace-chip-hint" title={defaultWorkspacePath}>{t("Bot 默认目录")} · {defaultWorkspacePath}</p>}
      {savedWorkspaces.error && <p role="alert" className="error-text">{savedWorkspaces.error}</p>}
      {addingWorkspace && <WorkspaceAddForm connection={connection} disabled={busy || !!submitted.current || state.status !== "online"} onAdded={async workspace => { setAddingWorkspace(false); await savedWorkspaces.reload(); setWorkspaceOverride(workspace.path); }} onCancel={() => setAddingWorkspace(false)}/>}
    </div>}
    {request.kind === "topic" && <div className="inherited-bots">{bots.filter((b) => chosen.includes(b.id)).map((b) => <span key={b.id}><BotIcon size={15}/>{labels.get(b.id) ?? b.name}</span>)}</div>}
    {request.kind !== "topic" && state.user?.role === "owner" && <div className="creation-empty">{!bots.length && <p>{t("先创建一个 Bot，之后就能快速开对话和群组。")}</p>}<button type="button" disabled={busy || !!submitted.current || state.status !== "online"} onClick={() => setCreatingBot(true)}>{t("新建 Bot")}</button></div>}
    {(chosen.some(id => !bots.find(bot => bot.id === id)?.online) || remoteChoices.some(bot => !bot.online)) && <p className="muted">{t("离线 Bot 会在上线后处理消息。")}</p>}
    {error && <p role="alert" className="error-text">{error}</p>}
    <button className="primary full" disabled={busy || !chosen.length || connection.state.status !== "online"}>{busy ? <LoaderCircle className="spin" size={17}/> : <Plus size={17}/>} {busy ? t("正在创建…") : error ? t("重试创建") : request.kind === "group" ? t("创建群聊") : request.kind === "topic" ? t("创建话题") : t("创建对话")}</button>
  </form></CreationDialog>;
}
