import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Watch, RefreshCw } from "lucide-react";
import type { HubConnection } from "./connection.js";
import type { RuntimeHost } from "./host-registry.js";
import { AppleWatchSession, appleWatchSession } from "./apple-watch-session.js";
import { t, useLocale } from "./i18n.js";
import "./apple-watch.css";

/** Mounted once by the phone shell, never by hidden Host workspaces. */
export function AppleWatchBinding({ host, connection, open }: { host?: RuntimeHost; connection?: HubConnection; open(hostId: string, conversationId: string): void }) {
  const openRef = useRef(open); openRef.current = open;
  const session = appleWatchSession();
  useEffect(() => {
    if (!session) return;
    void session.setHost(host && connection ? { host, connection, open: id => openRef.current(host.id, id) } : undefined);
    return () => { void session.setHost(undefined, { preserveAuthorization: true }); };
  }, [session, connection, host?.id, host?.name, host?.registrationId, host?.networkId, host?.networkAuthority]);
  useEffect(() => {
    if (!session) return;
    const foreground = () => { if (document.visibilityState === "visible") { session.requestSync(); void session.consumeHandoff(); } };
    document.addEventListener("visibilitychange", foreground);
    return () => document.removeEventListener("visibilitychange", foreground);
  }, [session]);
  return null;
}

export function AppleWatchSettings({ active, onBusy }: { active: boolean; onBusy(busy: boolean): void }) {
  const session = appleWatchSession();
  return session ? <WatchSettings session={session} active={active} onBusy={onBusy}/> : null;
}
function WatchSettings({ session, active, onBusy }: { session: AppleWatchSession; active: boolean; onBusy(busy: boolean): void }) {
  useLocale();
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<{ enabled: boolean; ids: string[] }>();
  const confirmRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!confirm) return;
    confirmRef.current?.focus({ preventScroll: true });
    confirmRef.current?.scrollIntoView({ block: "nearest" });
  }, [confirm]);
  const busy = view.loading || view.saving;
  useEffect(() => { onBusy(view.saving); return () => onBusy(false); }, [view.saving, onBusy]);
  useEffect(() => { if (active) void session.sync(); else setConfirm(undefined); }, [session, active]);
  useEffect(() => { setConfirm(undefined); setQuery(""); }, [view.hostName, view.authorized]);
  const search = query.trim().toLocaleLowerCase();
  const unavailableIds = view.selectedIds.filter(id => !view.choices.some(choice => choice.id === id));
  const choices = view.choices.filter(c => `${c.title} ${c.botName} ${c.id.slice(-6)}`.toLocaleLowerCase().includes(search));
  const status = !view.available ? t("此设备不支持 Apple Watch 同步，请使用已配对的 iPhone。") : !view.status?.paired ? t("先在 iPhone 的 Watch App 中配对手表")
    : (view.status.lastWatchContactAt ?? 0) > Date.now() - 120_000 ? t("刚刚已与手表通信") : !view.status.installed ? t("在 iPhone 的 Watch App 中安装 TaroBird")
    : !view.status.activated ? t("正在激活手表连接") : view.status.reachable ? t("手表当前可达") : t("手表暂不可达，恢复连接后同步");
  function change(enabled: boolean, ids: string[]) {
    if (busy || !view.authorized) return;
    if (view.enabled && (!enabled || view.selectedIds.some(id => !ids.includes(id)))) setConfirm({ enabled, ids });
    else void session.save(enabled, ids);
  }
  return <div className="apple-watch-settings">
    <div className="apple-watch-heading"><Watch size={26} aria-hidden="true"/><div><h3>Apple Watch</h3><p>{t("将常用对话带到手腕上")}</p></div></div>
    <p className="settings-note">{t("沿用这台 iPhone 已配对的 Apple Watch，无需在手表上重新登录或扫描主机二维码。")}</p>
    <div className="settings-group">
      <div className="settings-row"><div className="settings-row-text"><span id="watch-sync-label">{t("同步到 Apple Watch")}</span><small>{view.hostName || t("先在手机上选择主机")}</small></div>
        <button type="button" role="switch" aria-labelledby="watch-sync-label" aria-checked={view.enabled} className="model-brand-toggle" disabled={busy || !!confirm || !view.authorized || !view.available || (!view.enabled && !view.selectedIds.length)} onClick={() => change(!view.enabled, view.selectedIds)}><span className="model-brand-toggle-track" aria-hidden="true"/></button>
      </div>
    </div>
    {confirm && <div ref={confirmRef} tabIndex={-1} className="apple-watch-confirm" role="alert" aria-live="assertive"><p>{t("关闭同步或移除对话会重置手表的同步范围，并清除手表上的草稿与待发内容。已交给手机的消息仍会继续处理。")}</p><div><button type="button" disabled={busy} onClick={() => setConfirm(undefined)}>{t("取消")}</button><button type="button" disabled={busy} onClick={() => { const next = confirm; setConfirm(undefined); void session.save(next.enabled, next.ids); }}>{t("确认更改")}</button></div></div>}
    <p className="settings-note" role="status">{busy ? t("正在同步设置…") : status}</p>
    {!view.authorized && <p className="settings-warning">{t("主机授权尚未就绪，请先在手机上连接主机。")}</p>}
    {view.error && <p role="alert" className="settings-warning">{view.error === "storage" ? t("设置未保存，请检查手机存储空间后重试。") : t("手表同步暂时不可用，请解锁设备后重新同步。")}</p>}
    <button type="button" className="apple-watch-refresh" disabled={busy} onClick={() => void session.sync()}><RefreshCw size={16} aria-hidden="true"/>{t("重新同步")}</button>
    <fieldset disabled={busy || !view.authorized || !!confirm}>
      <legend>{t("选择同步的对话")} <span className="muted">{view.selectedIds.length}/12</span></legend>
      <p className="settings-note">{t("最多同步 12 个单聊。请先选择对话，再开启同步；群聊与归档对话不会同步。")}</p>
      <label className="apple-watch-search"><span className="sr-only">{t("搜索对话或 Bot")}</span><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={t("搜索对话或 Bot")}/></label>
      <div className="apple-watch-choices">
        {!!unavailableIds.length && <div className="settings-warning"><p>{t("部分已选对话已归档或无法访问，不会同步到手表。")}</p><button type="button" onClick={() => { const ids = view.selectedIds.filter(id => !unavailableIds.includes(id)); change(view.enabled && !!ids.length, ids); }}>{t("移除不可用对话")}</button></div>}
        {choices.map(choice => <label key={choice.id} className="apple-watch-choice"><input type="checkbox" checked={view.selectedIds.includes(choice.id)} disabled={!view.selectedIds.includes(choice.id) && view.selectedIds.length >= 12} onChange={event => change(view.enabled, event.target.checked ? [...view.selectedIds, choice.id] : view.selectedIds.filter(id => id !== choice.id))}/><span><strong>{choice.title || t("未命名对话")}</strong><small>{choice.botName} · {choice.id.slice(-6)}</small></span></label>)}
        {!choices.length && <p className="settings-note">{search ? t("没有找到匹配的对话") : t("还没有可同步的单聊，请先在手机上与 Bot 开始对话。")}</p>}
      </div>
    </fieldset>
    <details className="apple-watch-help"><summary>{t("语音、离线与隐私")}</summary><p>{t("手表使用系统听写。说完后检查文字和收件会话，再确认发送。")}</p><p>{t("手机暂不可达时，消息保存在手表待发箱。手机接收不代表主机已收到，请查看送达状态。")}</p><p>{t("打开 iPhone 上的 TaroBird 可恢复同步。切换主机或重新授权后，需要重新选择对话。")}</p><p>{t("仅同步所选对话的近期内容，缓存最多保留 24 小时。手表默认隐藏内容预览，可在手表设置中调整。")}</p></details>
  </div>;
}
