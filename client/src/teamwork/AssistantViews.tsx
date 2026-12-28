import { useEffect, useId, useMemo, useState } from "react";
import { Sparkles } from "lucide-react";
import type { ProjectRoleSettings } from "../../../src/client-protocol/project-role-settings.js";
import type { ProjectPost } from "../../../src/client-protocol/project-roles.js";
import { PROJECT_LOCKED_ENGINES } from "../../../src/client-protocol/projects.js";
import { CreationDialog } from "../CreationDialog.js";
import { engineName } from "../EnginePicker.js";
import type { HubConnection } from "../connection.js";
import { formatList, t } from "../i18n.js";
import { useNeedsYouInboxStore } from "../needs-you-inbox.js";
import { useAssistant, type AssistantCenter } from "./assistant.js";
import { projectActionError } from "./project-errors.js";
import { RoleSettingsEditor } from "./RoleSettingsEditor.js";
import { firstUsableRoleEngine, useRoleCatalog } from "./role-settings-catalog.js";

/** The assistant is held to its one tool, so it can use the same engines as planning. */
const ENGINE_POSTS: readonly ProjectPost[] = ["planning"];

export function AssistantSettingsEditor({ connection, value, onChange, disabled }: {
  connection: HubConnection; value: ProjectRoleSettings | undefined;
  onChange: (value: ProjectRoleSettings | undefined) => void; disabled?: boolean;
}) {
  return <RoleSettingsEditor connection={connection} posts={ENGINE_POSTS} postsLabel={t("助理")} value={value} onChange={onChange} disabled={disabled}/>;
}

/** The one choice the owner makes for the assistant. Its duties are fixed. */
export function AssistantSetup({ connection, assistant, done }: {
  connection: HubConnection; assistant: AssistantCenter; done?: (conversationId: string | null) => void;
}) {
  const headingId = useId();
  const catalog = useRoleCatalog(connection);
  const [draft, setDraft] = useState<ProjectRoleSettings | undefined | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const ready = catalog.status === "ready" && !!catalog.catalog;
  const preset = useMemo<ProjectRoleSettings | undefined>(() => {
    const engine = ready ? firstUsableRoleEngine(catalog.catalog!.engines, ENGINE_POSTS) : undefined;
    return engine && { engine: engine.id, model: "", effort: "" };
  }, [ready, catalog.catalog]);
  const value = draft === null ? preset : draft;
  const save = async () => {
    if (!value || saving || !assistant.store) return;
    setSaving(true); setError("");
    try {
      const { conversationId } = await assistant.store.command({ action: "setup", settings: value });
      done?.(conversationId);
    } catch (reason) {
      setError(projectActionError(reason));
      void assistant.store.refresh();
    } finally { setSaving(false); }
  };
  return <section className="role-setup" aria-labelledby={headingId} aria-busy={saving || undefined}>
    <h3 id={headingId}>{t("先给助理选引擎和模型")}</h3>
    <p className="role-setup-lead">{t("助理教你用软件、改设置，也帮你建工程和 Bot。还没有默认设置的工程岗位会先用同一套，之后可以逐个改。")}</p>
    <AssistantSettingsEditor connection={connection} value={value} onChange={setDraft} disabled={saving}/>
    {ready && !preset && <p role="status" className="role-setup-missing">
      {t("没有助理能用的引擎。请检查 {0} 的安装和模型配置。", formatList(PROJECT_LOCKED_ENGINES.map(engineName)))}
    </p>}
    {error && <p role="alert" className="role-setup-error">{error}</p>}
    <div className="role-setup-actions">
      <button type="button" className="primary role-setup-submit" disabled={saving || !value} onClick={() => void save()}>{saving ? t("正在创建助理…") : t("开始使用")}</button>
    </div>
  </section>;
}

/** Leads to the assistant's chat: first choice when there is no assistant yet, a new chat when the last one was archived. */
export function AssistantDialog({ connection, assistant, enter, close }: {
  connection: HubConnection; assistant: AssistantCenter; enter: (conversationId: string) => void; close: () => void;
}) {
  const [state, setState] = useState<"checking" | "setup" | "failed">("checking");
  const [attempt, setAttempt] = useState(0);
  const online = connection.state.status === "online";
  const { store } = assistant;
  useEffect(() => {
    if (!online || !store) return;
    let alive = true;
    setState("checking");
    void (async () => {
      try {
        // Read here instead of from the shared state, which may be older than the last archive.
        await store.refresh();
        const found = store.read();
        if (!alive) return;
        if (found.unsupported || found.failed || !found.state) { setState("failed"); return; }
        if (!found.state.botId) { setState("setup"); return; }
        const id = found.state.conversationId ?? (await store.command({ action: "chat" })).conversationId;
        if (!alive) return;
        if (id) enter(id); else setState("failed");
      } catch { if (alive) setState("failed"); }
    })();
    return () => { alive = false; };
  }, [store, online, attempt]);
  const again = () => setAttempt(value => value + 1);
  return <CreationDialog title={t("助理")} close={close} closeLabel={t("关闭")} className="prj-dialog">
    <div className="prj-scroll">
      {!online ? <p role="status" className="muted">{t("连接恢复后即可操作")}</p>
        : state === "setup" ? <AssistantSetup connection={connection} assistant={assistant} done={id => { if (id) enter(id); else again(); }}/>
        : state === "failed" ? <p role="alert">{t("读取失败，请重试。")} <button type="button" onClick={again}>{t("重试")}</button></p>
        : <p role="status" className="muted">{t("正在读取…")}</p>}
    </div>
  </CreationDialog>;
}

export type AssistantNavigation = { connection: HubConnection; /** Its chat is on screen. */ current?: boolean; open: () => void };

/** The fixed 助理 entry above Bot and 工程. Hidden for a device whose version has no assistant. */
export function AssistantNavItem({ connection, current, open, disabled, title }: AssistantNavigation & { disabled?: boolean; title?: string }) {
  const { state, unsupported } = useAssistant(connection);
  const canReadInbox = connection.state.status === "online"
    && typeof (connection as { subscribe?: unknown }).subscribe === "function"
    && typeof (connection as { subscribeInboxChanged?: unknown }).subscribeInboxChanged === "function";
  const inbox = useNeedsYouInboxStore(connection, canReadInbox);
  if (unsupported) return null;
  const attention = canReadInbox && state?.conversationId
    ? inbox.view.flatActive.filter(entry => entry.source.conversationId === state.conversationId).length : 0;
  return <button type="button" className="prj-nav-item prj-assistant" aria-current={current ? "page" : undefined}
    disabled={disabled} title={disabled ? title : undefined} onClick={open}>
    <Sparkles size={16} aria-hidden="true"/><span>{t("助理")}</span>
    {attention > 0 && <span className="prj-attention" title={t("{0} 项待你处理", attention)} aria-label={t("{0} 项待你处理", attention)}>{attention}</span>}
  </button>;
}

/** First questions for an empty assistant chat. They only fill the composer; the owner sends. */
export function assistantSuggestions(hasProjects: boolean): string[] {
  return hasProjects
    ? [t("教我怎么用这个软件"), t("帮我创建一个 Bot"), t("帮我看看现在的设置")]
    : [t("帮我建第一个工程"), t("帮我创建一个 Bot"), t("教我怎么用这个软件")];
}
