import { useSyncExternalStore } from "react";
import { ChevronRight, QrCode, RefreshCw, Settings2 } from "lucide-react";
import { CreationDialog } from "./CreationDialog.js";
import type { HubConnection } from "./connection.js";
import type { OpenNetwork } from "./network-navigation.js";
import { t, useLocale } from "./i18n.js";
import "./network-manager.css";

export function NetworkShortcuts({ connection, hostName, close, open }: {
  connection: HubConnection; hostName?: string; close: () => void; open: OpenNetwork;
}) {
  useLocale();
  const state = useSyncExternalStore(notify => connection.subscribe(notify), () => connection.state);
  const directory = state.networkChange ? undefined : (state.network?.membership ?? connection.networkKnown)?.manifest;
  const status = state.status === "online" ? t("已连接") : state.status === "connecting" ? t("连接中…") : t("离线");
  const openNetwork = (invite: boolean) => {
    close();
    open(undefined, connection.identity.hubPublicKey, { entry: invite ? "invite" : "shortcut" });
  };
  return <CreationDialog mobilePage showHost={false} title={t("网络与连接")} close={close} closeLabel={t("关闭网络快捷操作")} className="network-manager network-shortcuts">
    <section className="network-summary" aria-label={t("网络概况")}>
      <div className="network-summary-main"><h3>{directory?.name ?? t("尚未加入工作室")}</h3><span className="network-state" data-tone={state.status === "online" ? "ok" : state.status === "connecting" ? "warn" : "bad"} role="status">{status}</span></div>
      {hostName && <p className="network-summary-meta">{t("当前主机：{0}", hostName)}</p>}
    </section>
    <div className="network-overview-footer">
      {directory && <button type="button" className="network-option" onClick={() => openNetwork(true)}><QrCode size={18} aria-hidden="true"/><span>{t("邀请设备")}</span><ChevronRight size={15} aria-hidden="true"/></button>}
      {state.status === "offline" && <button type="button" className="network-option" onClick={() => connection.resume(true)}><RefreshCw size={18} aria-hidden="true"/><span>{t("重新连接")}</span></button>}
      <button type="button" className="network-option" onClick={() => openNetwork(false)}><Settings2 size={18} aria-hidden="true"/><span>{t("全部网络设置")}</span><ChevronRight size={15} aria-hidden="true"/></button>
    </div>
  </CreationDialog>;
}
