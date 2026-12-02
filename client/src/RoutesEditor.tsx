import { deviceOperationError } from "./device-errors.js";
import { routeDiagnosisMessage, routeHealthStatusLabel } from "./route-diagnostics.js";
import { isDirectRoute, isRelayRoute, orderedRoutes } from "../../src/client-protocol/routes.js";
import { DeploymentGuide } from "./DeploymentGuide.js";
import { multipathConfiguration } from "./connection-routes.js";
import { DirectRouteFields, VpsRouteFields, routeTitle } from "./RouteFields.js";
import { HostRoutesStatus, hostEntries, useHostRoutesView } from "./HostRoutesStatus.js";
import { RepairHostRoute } from "./RepairHostRoute.js";
import { SettingsGroupHeading } from "./SettingsParts.js";
import { Pencil } from "lucide-react";
import { t, useLocale } from "./i18n.js";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { HubConnection } from "./connection.js";
import type { Route } from "./storage.js";

export function RoutesEditor({ connection, dirtyChange, busyChange, localHost = false, identityPending = false, retryIdentity, configureLocal, localBusy = false, children }: { localBusy?: boolean; identityPending?: boolean; retryIdentity?: () => void; localHost?: boolean; configureLocal?: () => void; connection: HubConnection; dirtyChange?: (dirty: boolean) => void; busyChange?: (busy: boolean) => void; children?: ReactNode }) {
  useLocale();
  const state = useSyncExternalStore((notify) => connection.subscribe(notify), () => connection.state);
  const [editing, setEditing] = useState(false);
  const [direct, setDirect] = useState<Route[]>(connection.identity.routes.filter(isDirectRoute));
  const [relays, setRelays] = useState<Route[]>(connection.identity.routes.filter(isRelayRoute));
  const [status, setStatus] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false), [repairBusy, setRepairBusy] = useState(false);
  const serialized = JSON.stringify({ direct, relays });
  const [baseline, setBaseline] = useState(serialized);
  const savedRoutes = useRef(JSON.stringify(connection.identity.routes));
  const dirty = editing && !localHost && !identityPending && serialized !== baseline;
  useEffect(() => { if (localHost || identityPending) setEditing(false); }, [localHost, identityPending]);
  // Publish exit guards in the same commit as an edit/save. A native Back can
  // arrive before passive effects and must not silently discard a fresh edit.
  useLayoutEffect(() => { dirtyChange?.(dirty); }, [dirty, dirtyChange]);
  useLayoutEffect(() => { busyChange?.(busy || repairBusy); }, [busy, repairBusy, busyChange]);
  const reset = () => {
    savedRoutes.current = JSON.stringify(connection.identity.routes);
    const identity = connection.identity, nextDirect = identity.routes.filter(isDirectRoute), next = identity.routes.filter(isRelayRoute);
    setDirect(nextDirect); setRelays(next);
    setBaseline(JSON.stringify({ direct: nextDirect, relays: next })); setError("");
  };
  const changed = () => { setStatus(""); setError(""); };
  const online = state.status === "online", title = (route: Route) => routeTitle(route, connection.identity.routes, connection.identity.deployment);
  const hostView = useHostRoutesView(connection);
  // On the host itself the saved list is only loopback; also list the LAN and
  // Tailscale entries other devices use, with the host's own listener state.
  const entries = localHost && hostView ? hostEntries(hostView) : [];
  // Same labels as the editor's per-route status, from the client's own probes.
  const routeState = (route: Route): { label: string; tone: string } | undefined => {
    if (online && state.route?.url === route.url) return { label: t("当前使用"), tone: "current" };
    const probe = state.routeHealth?.find((h) => h.url === route.url);
    return probe ? routeHealthStatusLabel(probe) : undefined;
  };
  const summaryError = state.routeDiagnosis ? routeDiagnosisMessage(state.routeDiagnosis) : state.error;
  return <div className="routes-settings">
    <div className="connection-summary" data-status={state.status}>
      <span className="connection-dot" aria-hidden="true"/>
      <div><strong>{online ? t("已连接") : state.status === "connecting" ? t("正在连接…") : t("未连接")}</strong><span>{online ? localHost ? t("此设备正在使用本机主机服务。") : t("可用线路由 TaroBird 自动选择。") : summaryError || t("正在检测已保存线路的可达性与主机身份。")}</span></div>
      {!online && <button type="button" className="secondary connection-retry" disabled={state.status === "connecting"} onClick={() => connection.resume(true)}>{t("重新连接")}</button>}
    </div>
    {!online && !connection.isReadOnly && <div className="connection-checks" role="region" aria-label={t("连不上时先检查")}>
      <strong>{t("连不上时先检查这几项（无需退出网络）：")}</strong>
      <ul>
        <li>{t("确认目标电脑已开机，且 TaroBird 主机正在运行。")}</li>
        <li>{t("确认两台设备在同一局域网，或 Tailscale 均已登录并连通；外出使用需有可达的 VPS 中转。")}</li>
        <li>{t("查看下方各条线路的探测状态，或点击「编辑线路」核对地址。")}</li>
      </ul>
    </div>}
    <details className="settings-help connection-advanced">
    <summary>{t("高级连接与修复")}</summary>
    {online && state.routeSelection && !localHost && <p className="settings-note muted" role="status">{state.routeSelection.reason === "quality" ? t("已在空闲时切换：这条线路近期持续响应更快。") : state.routeSelection.reason === "failover" ? t("原连接中断，已通过另一条线路恢复。") : state.routeSelection.reason === "reconnected" ? t("已恢复原线路连接。") : t("已通过主机与设备身份验证。")}</p>}
    {!editing || localHost || identityPending ? <>
      {!localHost && !identityPending && <RepairHostRoute connection={connection} online={online} busyChange={setRepairBusy}/>}
      <SettingsGroupHeading>{localHost ? t("本机连接") : t("已保存的线路")}</SettingsGroupHeading>
      {localHost && <p className="settings-note muted">{t("本机地址由系统检测。这里可以检查其他设备访问这台电脑的入口。")}</p>}
      <HostRoutesStatus connection={connection} view={hostView}/>
      <ol className="saved-routes">{orderedRoutes(connection.identity.routes).map((route, index) => { const routeStatus = routeState(route); return <li key={route.url}><span className="saved-route-index" aria-hidden="true">{index + 1}</span><div><strong>{title(route)}</strong><span>{route.url}</span></div>{routeStatus && <small className="route-state" data-tone={routeStatus.tone}>{routeStatus.label}</small>}</li>; })}{entries.map((entry, index) => <li key={`host-entry-${entry.route.url}`} data-host-entry={entry.mode}><span className="saved-route-index" aria-hidden="true">{connection.identity.routes.length + index + 1}</span><div><strong>{entry.mode === "lan" ? t("局域网") : "Tailscale"}</strong><span>{entry.route.url}</span></div><small className="route-state" data-tone={entry.listening && !entry.confirmationRequired ? "current" : "warn"}>{entry.confirmationRequired ? t("地址需确认") : entry.listening ? t("已就绪") : t("等待网络连接")}</small></li>)}</ol>
      {identityPending ? <p role="status">{t("正在确认本机身份，暂不修改连接线路。")}{retryIdentity && <button type="button" onClick={retryIdentity}>{t("重试")}</button>}</p> : localHost ? <>{configureLocal && <button type="button" className="secondary" disabled={localBusy} onClick={configureLocal}>{t("局域网与 Tailscale")}</button>}</> : <button className="secondary" disabled={repairBusy} onClick={() => { reset(); setEditing(true); setStatus(""); }}>{t("编辑线路")}</button>}
    </> :
      <form noValidate className="routes-editor" onSubmit={(e) => { e.preventDefault(); if (busy || localHost || identityPending) return; setBusy(true); setStatus(""); setError(""); void (async () => {
        if (savedRoutes.current !== JSON.stringify(connection.identity.routes)) throw new Error(t("主机线路刚刚更新。请取消编辑，再重新打开核对后保存。"));
        const { routes, deployment } = multipathConfiguration(direct, relays, connection.identity.routes, connection.identity.deployment);
        await connection.updateRoutes(routes, { deployment, expected: connection.identity.routes, reason: "user" }); reset(); setStatus(t("线路已保存。将自动检测可用性，并在合适时机选择更稳定的线路。"));
      })().catch((e: unknown) => setError(e instanceof Error && e.message === "routes_changed" ? t("主机线路刚刚更新。请取消编辑，再重新打开核对后保存。") : e instanceof Error ? e.message : t("保存失败"))).finally(() => setBusy(false)); }}>
        <p className="settings-note muted">{t("通常只在主机换了地址，或要增加备用中转时才需要修改。保存之前，当前连接不受影响。")}</p>
        <DirectRouteFields routes={direct} change={value => { setDirect(value); changed(); }} disabled={busy}/>
        <VpsRouteFields routes={relays} change={(value) => { setRelays(value); changed(); }} current={state.status === "online" ? state.route?.url : undefined} health={state.routeHealth} disabled={busy}/>
        <DeploymentGuide/>
        {error && <p role="alert" className="error-text">{error}</p>}
        <div className="route-save-bar"><span>{dirty ? t("有未保存的修改") : t("尚未修改")}</span><button type="button" disabled={busy} onClick={() => { reset(); setEditing(false); setStatus(""); }}>{t("取消")}</button><button className="primary" type="submit" disabled={busy}>{busy ? t("正在保存…") : t("保存线路")}</button></div>
      </form>}
    {status && <p role="status" className="settings-feedback">{status}</p>}
    {children}
    </details>
  </div>;
}
export function DeviceName({ id, name, rename, disabled = false, dirtyChange, label }: { label?: string; disabled?: boolean; id: string; name: string; rename: (id: string, name: string) => Promise<void>; dirtyChange?: (id: string, dirty: boolean) => void }) {
  useLocale();
  const [editing, setEditing] = useState(false), [original, setOriginal] = useState(name), [value, setValue] = useState(name);
  const [error, setError] = useState<unknown>(), [saving, setSaving] = useState(false);
  const savingRef = useRef(false), input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  useEffect(() => { if (error && !saving && !disabled) input.current?.focus(); }, [error, saving, disabled]);
  useLayoutEffect(() => { dirtyChange?.(id, editing && value !== original); }, [id, editing, value, original, dirtyChange]);
  useLayoutEffect(() => () => { dirtyChange?.(id, false); }, [id, dirtyChange]);
  // The name button is replaced by the form; return focus to it afterwards.
  const button = useRef<HTMLButtonElement>(null), restore = useRef(false);
  useEffect(() => { if (!editing && !disabled && restore.current) { restore.current = false; button.current?.focus(); } }, [editing, disabled]);
  const finish = () => { restore.current = true; setEditing(false); };
  return editing ? <form className="device-rename" onSubmit={(e) => {
    e.preventDefault(); if (savingRef.current || disabled || !value.trim()) return;
    if (value.trim() === name) { finish(); return; }
    savingRef.current = true; setSaving(true); setError(undefined);
    void rename(id, value.trim()).then(finish).catch((error: unknown) => setError(() => error)).finally(() => { savingRef.current = false; setSaving(false); });
  }}><input ref={input} autoFocus aria-invalid={!!error} aria-describedby={error ? errorId : undefined} aria-label={t("设备新名称")} value={value} maxLength={100} required disabled={saving || disabled} onChange={(e) => { setValue(e.target.value); setError(undefined); }}/><button type="submit" disabled={saving || disabled || !value.trim()}>{saving ? t("正在保存…") : t("保存")}</button><button type="button" disabled={saving} onClick={() => { setValue(name); finish(); }}>{t("取消")}</button>{!!error && <small id={errorId} role="alert" className="error-text">{deviceOperationError(error)}</small>}</form> : <button ref={button} disabled={disabled} className="device-name" aria-label={t("重命名设备 {0}", name)} onClick={() => { setValue(name); setOriginal(name); setError(undefined); setEditing(true); }}>{label ?? name}<Pencil size={13} aria-hidden="true"/></button>;
}
