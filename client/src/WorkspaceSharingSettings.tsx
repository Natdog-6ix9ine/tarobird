import { useEffect, useRef, useState } from "react";
import type { WorkspacePairingScope } from "../../src/client-protocol/pairing-invites.js";
import { WORKSPACE_SELF_SHARE_PATH, type NetworkHost } from "../../src/client-protocol/private-network.js";
import { prepareLocalNetworkSharing } from "./useDesktopHostAccess.js";
import type { HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";
import { randomNonce } from "./identity.js";
import { t } from "./i18n.js";
import { finishWorkspaceSharing, proposeWorkspaceSharing, workspaceDeviceReceipt } from "./workspace-sharing.js";

export function WorkspaceSharingSettings({ local, coordinator, workspace, host, deviceDetail = false }: {
  local: HubConnection; coordinator?: HubConnection; workspace: WorkspacePairingScope; host?: NetworkHost; deviceDetail?: boolean;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [changing, setChanging] = useState<boolean>();
  const operation = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => operation.current?.abort(), [local, coordinator]);
  const view = local.state.network;
  const admitted = view?.membership?.manifest.id === workspace.networkId && view.membership.manifest.authorityKey === workspace.authorityKey
    && view.host.state === "active" && !view.host.revoked;
  const change = admitted ? view.workspaceSharingPending : undefined;
  const active = admitted && view.host.workspaceSharing !== false;
  const shared = host?.state === "active" && !host.revoked && host.workspaceSharing !== false;
  const pending = host?.state === "pending" && !host.revoked && (host.expiresAt ?? 0) > Date.now() + (coordinator?.state.serverTimeOffset ?? 0);
  const available = local.state.status === "online" && coordinator?.state.status === "online"
    && !!local.state.workspaceSharingAvailable && !!coordinator.state.workspaceSharingAvailable;
  const expiredOwnPending = !!host && !host.revoked && host.state === "pending" && !pending && local.state.network?.host.state === "pending"
    && local.state.network.membership?.manifest.id === workspace.networkId && local.state.network.host.proposalNonce === host.proposalNonce;
  const localRevokedInWorkspace = view?.membership?.manifest.id === workspace.networkId
    && view.membership.manifest.authorityKey === workspace.authorityKey
    && (view.sync === "removed" || view.host.revoked);
  const canRejoinRevokedHost = !host?.revoked || (!!local.workspaceRejoinAvailable && !!coordinator?.workspaceRejoinAvailable);
  const canRequest = local !== coordinator && canRejoinRevokedHost
    && (!local.state.network?.membership || localRevokedInWorkspace || expiredOwnPending);
  const canToggle = local.state.status === "online" && local.workspaceSharingControlAvailable;

  const setSharing = async (enabled: boolean) => {
    if (changing !== undefined || !canToggle) return;
    setChanging(enabled); setError("");
    try {
      const result = await local.networkCommand({ operation: "set-workspace-sharing", networkId: workspace.networkId, enabled });
      if (result.view.syncError === "workspace_host_admission_required") {
        setError(t("本机在此网络的接入授权已失效，无法恢复共享；请重新邀请加入。"));
      }
    } catch (cause) {
      setError(cause instanceof Error && cause.message === "workspace_host_admission_required"
        ? t("本机在此网络的接入授权已失效，无法恢复共享；请重新邀请加入。")
        : t("无法更改本机共享，请检查连接后重试。"));
    } finally { setChanging(undefined); }
  };

  const confirm = async () => {
    if (operation.current || !coordinator || !available || !pending && !shared && !canRequest) return;
    const controller = new AbortController(); operation.current = controller;
    const { signal } = controller;
    setBusy(true); setError("");
    try {
      const signed = await workspaceDeviceReceipt(coordinator, workspace);
      if (signal.aborted) return;
      const current = signed.manifest.hosts.find(item => item.publicKey === local.identity.hubPublicKey && !item.revoked);
      const now = Date.now() + (coordinator.state.serverTimeOffset ?? 0);
      if (current?.state === "pending" && (current.expiresAt ?? 0) > now || current?.state === "active") {
        if (!await finishWorkspaceSharing(local, coordinator, signed)) throw new Error("workspace_sharing_pending");
        return;
      }
      if (!coordinator.workspaceSelfShareAvailable) throw new Error("workspace_sharing_upgrade_required");
      if (!await prepareLocalNetworkSharing(local, signal) || signal.aborted) return;
      if (expiredOwnPending && current?.state === "pending" && current.proposalNonce === host?.proposalNonce) {
        await local.networkCommand({ operation: "leave", networkId: workspace.networkId, expectedState: "pending" });
      }
      const sharing = await proposeWorkspaceSharing(local, workspace, coordinator.identity, randomNonce());
      if (signal.aborted) return;
      await coordinator.http(WORKSPACE_SELF_SHARE_PATH, { method: "POST", body: JSON.stringify({ workspace, sharing }) });
      if (!await finishWorkspaceSharing(local, coordinator, await workspaceDeviceReceipt(coordinator, workspace), sharing.proposal.nonce)) throw new Error("workspace_sharing_pending");
    } catch (cause) {
      const needsUpgrade = (cause instanceof Error && cause.message === "workspace_sharing_upgrade_required")
        || (cause instanceof HubHttpError && cause.code === "workspace_rejoin_invitation_required");
      if (!signal.aborted) setError(needsUpgrade
        ? t("请更新协调主机后再申请共享本机。") : t("本机共享尚未完成，请检查连接后重试。设备访问仍然有效。"));
    } finally { operation.current = undefined; setBusy(false); }
  };

  const label = t("共享本机 Agent");
  return <section className="network-members workspace-sharing-option" aria-label={label}>
    {admitted && <label><input type="checkbox" checked={changing ?? (active || change === "resume")}
      disabled={changing !== undefined || !canToggle} onChange={event => void setSharing(event.target.checked)}/>{label}</label>}
    <p className="muted" role="status">{changing !== undefined ? t("正在更改本机共享…")
      : change === "pause" ? t("本机已暂停共享，正在等待同步。")
      : change === "resume" ? t("正在同步恢复共享的状态。")
      : active ? t("授权设备可以使用本机的 Bot。") : admitted ? t("本机已暂停共享，仍可在本机使用 Bot。")
      : pending || shared ? t("本机共享尚未同步完成。") : t("共享后，授权设备可以使用本机的 Bot。")}</p>
    {change && <button type="button" className="network-secondary" disabled={changing !== undefined || !canToggle} onClick={() => void setSharing(change === "resume")}>{t("重试同步")}</button>}
    {!admitted && (canRequest || pending || shared) && <button type="button" className="network-secondary" disabled={busy || !available} onClick={() => void confirm()}>
      {busy ? t("处理中…") : pending || shared ? t("重新检查连接") : t("共享本机")}
    </button>}
    {error ? <p className="error-text" role="alert">{error}</p>
      : view?.syncError === "workspace_host_admission_required" && <p className="error-text" role="alert">{t("本机在此网络的接入授权已失效，无法恢复共享；请重新邀请加入。")}</p>}
  </section>;
}
