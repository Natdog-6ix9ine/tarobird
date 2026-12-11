import { useSyncExternalStore } from "react";
import { ChevronRight, Network, Plus, QrCode, RefreshCw, Settings2 } from "lucide-react";
import { CreationDialog } from "./CreationDialog.js";
import type { HubConnection } from "./connection.js";
import { connectedHostName, networkHostBlocked, type ConnectedHost } from "./host-connections.js";
import type { OpenNetwork } from "./network-navigation.js";
import { networkOverviewState, resolveOverviewNetworks, selectPreferredNetwork, type NetworkTone } from "./network-overview-state.js";
import { t, useLocale } from "./i18n.js";
import "./network-manager.css";

export function NetworkShortcuts({ connection, entries, localHostKey = "", hostName, blocked, canCreate, requireNetworkMembership = false, close, open, join }: {
  connection: HubConnection;
  entries?: readonly ConnectedHost[];
  localHostKey?: string;
  hostName?: string;
  blocked: boolean;
  canCreate: boolean;
  requireNetworkMembership?: boolean;
  close: () => void;
  open: OpenNetwork;
  join: () => void;
}) {
  useLocale();
  const fallbackEntries: readonly ConnectedHost[] = entries?.length
    ? entries
    : [{
        host: {
          id: connection.identity.hubPublicKey ?? "current",
          registrationId: connection.identity.deviceId ?? "current",
          name: hostName ?? connection.identity.name ?? "",
          publicKey: connection.identity.hubPublicKey ?? "",
          deviceId: connection.identity.deviceId ?? "",
          state: "ready",
          networkBlocked: blocked,
        } as ConnectedHost["host"],
        connection,
      }];
  useSyncExternalStore(
    notify => {
      const cleanups = [connection.subscribe(notify), ...fallbackEntries.map(entry => entry.connection?.subscribe(notify))];
      return () => cleanups.forEach(cleanup => cleanup?.());
    },
    () => JSON.stringify([
      connection.state.status,
      connection.state.network,
      connection.state.networkChange,
      connection.isRevoked,
      connection.isNetworkBlocked,
      ...fallbackEntries.map(entry => {
        const c = entry.connection;
        return [
          entry.host.publicKey,
          entry.host.networkBlocked,
          c?.state.status,
          c?.state.network,
          c?.state.networkChange,
          c?.state.hostProfile,
          c?.state.networkAvailable,
          c?.state.user?.role,
          c?.isRevoked,
          c?.isNetworkBlocked,
        ];
      }),
    ]),
  );

  const unavailable = blocked || connection.isRevoked || connection.isNetworkBlocked;
  const networks = resolveOverviewNetworks(fallbackEntries, {
    localHostKey,
    requireNetworkMembership,
    allowCachedOffline: true,
  });
  const directory = selectPreferredNetwork(networks, connection.identity.hubPublicKey);
  const authority = directory ? fallbackEntries.find(entry => entry.host.publicKey === directory.authorityKey) : undefined;
  const allBlocked = fallbackEntries.every(entry =>
    networkHostBlocked(entry, localHostKey) || !!entry.connection?.isRevoked || !!entry.connection?.isNetworkBlocked);
  const showExpired = !directory && unavailable && (fallbackEntries.length <= 1 || allBlocked);

  const overviewState: { label: string; tone: NetworkTone } = directory
    ? networkOverviewState(authority)
    : showExpired
      ? { label: t("网络授权已失效"), tone: "bad" }
      : { label: t("未连接"), tone: "muted" };

  const visibleHosts = directory?.hosts.filter(host => !host.revoked) ?? [];
  const activeCount = visibleHosts.filter(host => host.state === "active").length;
  const onlineCount = visibleHosts.filter(host => {
    const entry = fallbackEntries.find(item => item.host.publicKey === host.publicKey);
    return !entry?.host.networkBlocked && host.state === "active" && entry?.connection?.state.status === "online";
  }).length;
  const pendingCount = visibleHosts.filter(host => host.state === "pending").length;
  const authorityHost = directory?.hosts.find(host => host.publicKey === directory.authorityKey);
  const authorityName = authority ? connectedHostName(authority) : authorityHost?.name ?? t("协调主机");

  const allowCreate = localHostKey
    ? fallbackEntries.some(entry => entry.host.publicKey === localHostKey && !!entry.connection)
    : canCreate;
  const authorityConnection = authority?.connection;
  const reconnectTarget = directory ? (authorityConnection ?? connection) : connection;

  const openNetwork = (entry: "invite" | "overview" | "create") => {
    close();
    const currentKey = connection.identity.hubPublicKey;
    const targetKey = entry === "invite" && directory
      ? (directory.hosts.some(host => host.publicKey === currentKey && host.state === "active" && !host.revoked)
          ? currentKey
          : directory.authorityKey)
      : entry === "overview" && directory && fallbackEntries.some(item => item.host.publicKey === directory.authorityKey && item.connection)
        ? directory.authorityKey
        : entry === "create" && localHostKey
          ? localHostKey
          : currentKey;
    open(undefined, targetKey, { entry });
  };

  return <CreationDialog mobilePage showHost={false} title={t("网络与连接")} close={close} closeLabel={t("关闭网络快捷操作")} className="network-manager network-shortcuts">
    <section className="network-summary" aria-label={t("网络概况")}>
      <div className="network-summary-main">
        <h3>{directory?.name ?? t("尚未加入网络")}</h3>
        <span className="network-state" data-tone={overviewState.tone} role="status"><i aria-hidden="true"/>{overviewState.label}</span>
      </div>
      {directory ? (
        <p className="network-summary-meta">
          <span>{t("协调 {0}", authorityName)}</span>
          <span>{t("{0} 台主机", activeCount)}</span>
          <span>{t("{0} 台在线", onlineCount)}</span>
          {!!pendingCount && <span>{t("{0} 台待加入", pendingCount)}</span>}
        </p>
      ) : (
        !showExpired && hostName && <p className="network-summary-meta">{t("当前主机：{0}", hostName)}</p>
      )}
    </section>
    <div className="network-overview-footer">
      {directory
        ? <button type="button" className="network-option" onClick={() => openNetwork("invite")}><QrCode size={18} aria-hidden="true"/><span>{t("邀请设备")}</span><ChevronRight size={15} aria-hidden="true"/></button>
        : <><button type="button" className="network-option" onClick={join}><Network size={18} aria-hidden="true"/><span>{t("加入网络")}</span><ChevronRight size={15} aria-hidden="true"/></button>
          {allowCreate && <button type="button" className="network-option" onClick={() => openNetwork("create")}><Plus size={18} aria-hidden="true"/><span>{t("创建网络")}</span><ChevronRight size={15} aria-hidden="true"/></button>}</>}
      {directory?.v === 3 && (authorityConnection ? authorityConnection.state.status !== "online" : connection.state.status !== "online") && <button type="button" className="network-option" onClick={join}>{t("使用新邀请")}</button>}
      {!showExpired && reconnectTarget.state.status === "offline" && <button type="button" className="network-option" onClick={() => reconnectTarget.resume(true)}><RefreshCw size={18} aria-hidden="true"/><span>{t("重新连接")}</span></button>}
      <button type="button" className="network-option" onClick={() => openNetwork("overview")}><Settings2 size={18} aria-hidden="true"/><span>{t("全部网络设置")}</span><ChevronRight size={15} aria-hidden="true"/></button>
    </div>
  </CreationDialog>;
}
