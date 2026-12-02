import { useSyncExternalStore } from "react";
import { ChevronRight, Network, Plus, QrCode, RefreshCw, Settings2 } from "lucide-react";
import { CreationDialog } from "./CreationDialog.js";
import type { HubConnection } from "./connection.js";
import { networkAccessBinding } from "./host-connections.js";
import type { OpenNetwork } from "./network-navigation.js";
import { t, useLocale } from "./i18n.js";
import "./network-manager.css";

export function NetworkShortcuts({ connection, hostName, blocked, canCreate, requireNetworkMembership = false, close, open, join }: {
  connection: HubConnection; hostName?: string; blocked: boolean; canCreate: boolean; requireNetworkMembership?: boolean; close: () => void; open: OpenNetwork; join: () => void;
}) {
  useLocale();
  const state = useSyncExternalStore(notify => connection.subscribe(notify), () => connection.state);
  const unavailable = blocked || connection.isRevoked || connection.isNetworkBlocked;
  const cached = (state.network?.membership ?? connection.networkKnown)?.manifest;
  const directory = unavailable || state.networkChange || state.network?.sync === "standalone" || state.network?.sync === "removed"
    || requireNetworkMembership && cached && !networkAccessBinding(cached, connection.identity) ? undefined : cached;
  const status = unavailable ? t("网络授权已失效") : state.status === "online" ? t("已连接") : state.status === "connecting" ? t("连接中…") : t("离线");
  const tone = unavailable ? "bad" : state.status === "online" ? "ok" : state.status === "connecting" ? "warn" : "bad";
  const openNetwork = (entry: "invite" | "overview" | "create") => {
    close();
    open(undefined, connection.identity.hubPublicKey, { entry });
  };
  return <CreationDialog mobilePage showHost={false} title={t("网络与连接")} close={close} closeLabel={t("关闭网络快捷操作")} className="network-manager network-shortcuts">
    <section className="network-summary" aria-label={t("网络概况")}>
      <div className="network-summary-main"><h3>{directory?.name ?? t("尚未加入网络")}</h3><span className="network-state" data-tone={tone} role="status">{status}</span></div>
      {!unavailable && hostName && <p className="network-summary-meta">{t("当前主机：{0}", hostName)}</p>}
    </section>
    <div className="network-overview-footer">
      {directory
        ? <button type="button" className="network-option" onClick={() => openNetwork("invite")}><QrCode size={18} aria-hidden="true"/><span>{t("邀请设备")}</span><ChevronRight size={15} aria-hidden="true"/></button>
        : <><button type="button" className="network-option" onClick={join}><Network size={18} aria-hidden="true"/><span>{t("加入网络")}</span><ChevronRight size={15} aria-hidden="true"/></button>
          {canCreate && <button type="button" className="network-option" onClick={() => openNetwork("create")}><Plus size={18} aria-hidden="true"/><span>{t("创建网络")}</span><ChevronRight size={15} aria-hidden="true"/></button>}</>}
      {directory?.v === 3 && state.status !== "online" && <button type="button" className="network-option" onClick={join}>{t("使用新邀请")}</button>}
      {!unavailable && state.status === "offline" && <button type="button" className="network-option" onClick={() => connection.resume(true)}><RefreshCw size={18} aria-hidden="true"/><span>{t("重新连接")}</span></button>}
      <button type="button" className="network-option" onClick={() => openNetwork("overview")}><Settings2 size={18} aria-hidden="true"/><span>{t("全部网络设置")}</span><ChevronRight size={15} aria-hidden="true"/></button>
    </div>
  </CreationDialog>;
}
