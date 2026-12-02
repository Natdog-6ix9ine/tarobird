import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { HOST_LAN_SELECTION_PATH, HOST_ROUTES_PATH, hostRoutesOf, hostRoutesViewSchema } from "../../src/client-protocol/host-routes.js";
import { isLoopbackOrUnspecified } from "../../src/client-protocol/loopback-address.js";
import { networkCanonical, networkHostRoutes, sharedRoutesSchema, signedWorkspaceRouteChallengeSchema, signedWorkspaceRouteSchema, workspaceRouteProbeCandidates, WORKSPACE_ROUTE_ATTEST_PATH, WORKSPACE_ROUTE_CHALLENGE_PATH, WORKSPACE_ROUTE_PROOF_PATH, type NetworkHost, type NetworkView } from "../../src/client-protocol/private-network.js";
import { WORKSPACE_ROUTES_PATH, workspaceRoutesViewSchema } from "../../src/client-protocol/pairing-invites.js";
import { deploymentMatchesRoutes, localRoutesSchema, routeUrlSchema, type Route } from "../../src/client-protocol/routes.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";
import { t } from "./i18n.js";
import { mergeNetworkInviteRoute } from "./network-routes.js";
import { RepairHostRoute } from "./RepairHostRoute.js";
import { hubFetch, usesPinnedTransport } from "./transport.js";
import { useDesktopHostAccess } from "./useDesktopHostAccess.js";
import { useDesktopLocalHost } from "./useDesktopLocalHost.js";

const ownAddresses = (routes: readonly Route[]) => routes.filter(route => !isLoopbackOrUnspecified(new URL(route.url).hostname));
const uniqueAddresses = (routes: readonly Route[]) => routes.filter((route, index) => routes.findIndex(item => item.url === route.url) === index);

export function NetworkDeviceAddresses({ connection, host, directory, local, blocked, dirtyChange, busyChange }: {
  connection?: HubConnection; host?: NetworkHost; local: boolean; blocked: boolean;
  directory?: { connection: HubConnection; networkId: string; revision: number };
  dirtyChange: (dirty: boolean) => void; busyChange: (busy: boolean) => void;
}) {
  const state = useSyncExternalStore(notify => connection?.subscribe(notify) ?? (() => {}), () => connection?.state);
  const identity = useDesktopLocalHost(connection?.identity.hubPublicKey);
  const isLocal = local || identity.localHost;
  const online = state?.status === "online";
  const canEdit = identity.resolved && !blocked && (directory
    ? host?.state === "active" && !host.revoked && directory.connection.state.status === "online" && directory.connection.state.user?.role === "owner"
    : !!connection && (!isLocal || online && state.user?.role === "owner" && state.networkAvailable));
  const view = state?.network;
  const published = host ? networkHostRoutes(host) : view?.host.workspaceRoutes ?? view?.host.routes ?? [];
  const saved = connection?.identity.routes ?? [];
  const [advertised, setAdvertised] = useState<Route[]>([]);
  const addresses = uniqueAddresses(ownAddresses(isLocal ? [...published, ...(view?.host.routes ?? []), ...advertised] : [...saved, ...published]));
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState("");
  const [url, setUrl] = useState("");
  const [candidates, setCandidates] = useState<Route[]>([]);
  const [prepared, setPrepared] = useState<Route[]>([]);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [repairBusy, setRepairBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const expected = useRef<Route[]>([]);
  const reviewed = useRef<NetworkView | undefined>(undefined);
  const reviewedRevision = useRef(0);
  const request = useRef(false);
  const onPrepared = useCallback((routes: Route[]) => { setPrepared(routes); setAdvertised(routes); }, []);
  const access = useDesktopHostAccess({ hubKey: connection?.identity.hubPublicKey ?? "", connection,
    purpose: "connection", automatic: true, confirmRestart: true, onPrepared, disabled: !editing || !canEdit || !isLocal });
  const working = busy || repairBusy || access.operationBusy;
  const dirty = editing && !!url.trim();
  useLayoutEffect(() => { dirtyChange(dirty); }, [dirty, dirtyChange]);
  useLayoutEffect(() => { busyChange(working); }, [working, busyChange]);
  useLayoutEffect(() => () => { dirtyChange(false); busyChange(false); }, [dirtyChange, busyChange]);
  const readHostRoutes = editing && !!connection && online && state.user?.role === "owner" && state.hostRoutesAvailable;
  const readWorkspaceRoutes = editing && !!connection && online && state.user?.role === "owner" && state.workspaceRoutesAvailable
    && view?.membership?.manifest.authorityKey === connection.identity.hubPublicKey;
  useEffect(() => {
    if (!connection || !readHostRoutes && !readWorkspaceRoutes) { setReading(false); return; }
    const controller = new AbortController(), signal = anySignal([controller.signal, timeoutSignal(8_000)]);
    setReading(true);
    const known = readHostRoutes ? connection.http(HOST_ROUTES_PATH, { signal }).then(raw => {
      const result = hostRoutesViewSchema.parse(raw);
      return result.hostPublicKey === connection.identity.hubPublicKey ? hostRoutesOf(result) : [];
    }) : Promise.resolve([]);
    const available = readWorkspaceRoutes ? connection.http(WORKSPACE_ROUTES_PATH, { signal }).then(raw => workspaceRoutesViewSchema.parse(raw).routes) : Promise.resolve([]);
    void Promise.allSettled([known, available]).then(results => {
      if (controller.signal.aborted) return;
      const next = uniqueAddresses([...prepared, ...results.flatMap(result => result.status === "fulfilled" ? result.value : [])]);
      setCandidates(next);
      if (isLocal && next.length) setAdvertised(next);
      setReading(false);
    });
    return () => controller.abort();
  }, [connection, readHostRoutes, readWorkspaceRoutes, prepared, isLocal]);

  const options = uniqueAddresses([...prepared, ...candidates, ...addresses]);
  const finish = () => { setEditing(false); setSelected(""); setUrl(""); setError(""); };
  async function save(removeOnly = false) {
    if (!canEdit || working || request.current) return;
    request.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const parsed = routeUrlSchema.safeParse(removeOnly ? selected : url);
      if (!parsed.success || isLoopbackOrUnspecified(new URL(parsed.data).hostname)) throw new Error(t("请输入有效的主机 HTTPS 地址。"));
      const original = (isLocal ? reviewed.current?.host.routes : expected.current)?.find(route => route.url === selected);
      const verified = options.find(route => route.url === parsed.data);
      const route: Route = verified ?? { name: original?.name ?? (isLocal ? "VPS" : "Direct"), url: parsed.data, label: original?.label };
      if (directory && host) {
        const remove = host.workspaceRouteEdits?.routes.some(item => item.url === selected) && (removeOnly || selected !== parsed.data) ? selected : undefined;
        if (removeOnly && !remove) return;
        const endpoint = { networkId: directory.networkId, host: host.publicKey, url: parsed.data };
        let add;
        if (!removeOnly) {
          // The existing authenticated origin can sign its already verified routes.
          // A new candidate receives only a narrow signed challenge, never a session.
          if (verified && connection && online) {
            add = await connection.http(WORKSPACE_ROUTE_PROOF_PATH, {
              method: "POST", body: JSON.stringify({ networkId: endpoint.networkId, url: endpoint.url }), signal: timeoutSignal(5_000),
            }).then(value => signedWorkspaceRouteSchema.parse(value)).catch(() => undefined);
          }
          if (!add) {
            const signal = timeoutSignal(8_000);
            const challenge = signedWorkspaceRouteChallengeSchema.parse(await directory.connection.http(WORKSPACE_ROUTE_CHALLENGE_PATH, {
              method: "POST", body: JSON.stringify(endpoint), signal,
            }));
            const candidates = workspaceRouteProbeCandidates(host, endpoint.url);
            const attempts = usesPinnedTransport() ? candidates : candidates.slice(0, 1);
            add = await Promise.any(attempts.map(async candidate => {
              const response = await hubFetch(endpoint.url, WORKSPACE_ROUTE_ATTEST_PATH, endpoint.host, {
                method: "POST", body: JSON.stringify(challenge), signal, credentials: "omit", cache: "no-store",
              }, { certificateAuthority: candidate.certificateAuthority, edgeTls: candidate.name === "Cloudflare" });
              if (!response.ok) throw new Error("workspace_route_unavailable");
              const receipt = signedWorkspaceRouteSchema.parse(await response.json());
              if (receipt.attestation.host !== endpoint.host || receipt.attestation.networkId !== endpoint.networkId
                || receipt.attestation.route.url !== endpoint.url) throw new Error("workspace_route_proof_invalid");
              return receipt;
            })).catch(() => { throw new Error(t("无法核对该地址上的主机身份。")); });
          }
        }
        await directory.connection.networkCommand({ operation: "edit-workspace-route", networkId: directory.networkId,
          host: host.publicKey, revision: reviewedRevision.current, add, remove });
      } else if (connection && isLocal) {
        if (!verified) {
          // Never forward credentials to a candidate. Manual addresses use
          // system trust; an existing certificate stays scoped to its origin.
          const response = await hubFetch(route.url, "/health", connection.identity.hubPublicKey, { signal: timeoutSignal(8_000), cache: "no-store" });
          if (!response.ok || (await response.json() as { publicKey?: string }).publicKey !== connection.identity.hubPublicKey) throw new Error(t("无法核对该地址上的主机身份。"));
        }
        const fresh = await connection.refreshNetwork();
        if (!fresh || !reviewed.current || fresh.host.publicKey !== reviewed.current.host.publicKey
          || fresh.membership?.manifest.id !== reviewed.current.membership?.manifest.id
          || networkCanonical(fresh.host.routes) !== networkCanonical(reviewed.current.host.routes)) throw new Error("routes_changed");
        const remaining = fresh.host.routes.filter(item => item.url !== original?.url);
        const routes = mergeNetworkInviteRoute(remaining, route, !!original && original.name !== "VPS");
        if (!routes.some(item => item.url === route.url)) {
          const selected = hostRoutesViewSchema.parse(await connection.http(HOST_LAN_SELECTION_PATH, { method: "POST", signal: timeoutSignal(8_000), body: JSON.stringify({ route }) }));
          if (selected.hostPublicKey !== fresh.host.publicKey || !hostRoutesOf(selected).some(item => item.url === route.url && item.certificateAuthority === route.certificateAuthority)) throw new Error("routes_changed");
        } else if (networkCanonical(routes) !== networkCanonical(fresh.host.routes)) {
          await connection.networkCommand({ operation: "routes", networkId: fresh.membership?.manifest.id ?? "", routes: sharedRoutesSchema.parse(routes) });
        }
        // A saved managed candidate can also be used as an invitation route.
        setAdvertised(old => uniqueAddresses([...prepared, route, ...old.filter(item => item.url !== original?.url)]));
      } else if (connection) {
        const remaining = expected.current.filter(item => item.url !== selected);
        const routes = localRoutesSchema.safeParse(uniqueAddresses([route, ...remaining]));
        if (!routes.success) throw new Error(t("地址数量已达上限，请编辑一个已保存的地址。"));
        const deployment = deploymentMatchesRoutes(connection.identity.deployment, routes.data) ? connection.identity.deployment : undefined;
        await connection.updateRoutes(routes.data, { expected: expected.current, deployment, reason: "user" });
      } else return;
      setNotice(t("地址已保存。")); finish();
    } catch (cause) {
      setError(cause instanceof Error && ["routes_changed", "network_host_state_changed"].includes(cause.message)
        ? t("主机地址已更新。请取消编辑，然后重新打开再保存。")
        : cause instanceof Error && /[\u3400-\u9fff]/.test(cause.message) ? cause.message : t("未能保存地址，请核对连接后重试。"));
    } finally { request.current = false; setBusy(false); }
  }

  return <section className="network-detail-section network-device-addresses" aria-label={t("连接地址")}>
    <h4>{t("连接地址")}</h4>
    {blocked ? <p className="muted">{t("网络授权已失效。历史和草稿仍保留。")}</p> : connection && <div className="network-detail-row">
      <span>{t("连接状态")}</span><strong>{online ? t("已连接") : state?.status === "connecting" ? t("正在连接…") : t("离线")}</strong>
      {!online && !local && <button className="network-secondary" type="button" disabled={state?.status === "connecting" || working || editing} onClick={() => connection.resume(true)}>{t("重新连接")}</button>}
    </div>}
    {!editing ? <>
      {addresses.length ? <ul className="network-route-list">{addresses.map(route => <li key={route.url}><code>{route.url}</code>{online && state.route?.url === route.url && <small> · {t("当前使用")}</small>}</li>)}</ul>
        : <p className="muted">{t("暂无可显示的主机地址。")}</p>}
      {canEdit && <button type="button" className="network-secondary" onClick={() => { expected.current = saved; reviewed.current = view; reviewedRevision.current = directory?.revision ?? 0; setPrepared([]); setCandidates([]); setNotice(""); setEditing(true); }}>{t("编辑地址")}</button>}
      {identity.failed && <button type="button" onClick={identity.retry}>{t("重试")}</button>}
    </> : <>
      <form className="network-form" onSubmit={event => { event.preventDefault(); void save(); }}>
        <label className="network-field">{t("选择地址")}<select disabled={working} value={selected} onChange={event => { setSelected(event.target.value); setUrl(event.target.value); setError(""); }}>
          <option value="">{t("添加地址")}</option>
          {options.map(route => <option key={route.url} value={route.url}>{route.url}</option>)}
        </select></label>
        {reading && <p role="status" className="muted">{t("正在读取连接地址…")}</p>}
        <label className="network-field">{t("地址")}<input type="text" inputMode="url" autoCapitalize="off" spellCheck={false} value={url} maxLength={2048} required disabled={working} onChange={event => { setUrl(event.target.value); setError(""); }}/></label>
        {error && <p className="error-text" role="alert">{error}</p>}
        {directory && <p className="muted">{t("保存后，已验证的地址会同步给网内设备。")}</p>}
        <div className="quick-actions"><button type="button" disabled={working} onClick={finish}>{t("取消")}</button>
          {directory && host?.workspaceRouteEdits?.routes.some(route => route.url === selected) && <button type="button" disabled={working || !canEdit} onClick={() => void save(true)}>{t("移除地址")}</button>}
          <button type="submit" className="primary" disabled={working || !canEdit || !url.trim()}>{working ? t("处理中…") : t("保存地址")}</button></div>
      </form>
      {isLocal && connection && <><button type="button" className="network-secondary" disabled={working || !canEdit} onClick={() => void access.prepare()}>{t("检测本机可用地址")}</button>{access.error && <p role="alert" className="error-text">{access.error}</p>}</>}
      {!directory && !isLocal && connection && !blocked && !dirty && <RepairHostRoute connection={connection} online={online} busyChange={setRepairBusy}/>}
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
