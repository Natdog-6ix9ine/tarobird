import { useRef, useState } from "react";
import { pairResponseSchema, type WorkspacePairingScope } from "../../src/client-protocol/pairing-invites.js";
import { WORKSPACE_SHARING_REQUEST_PATH, type NetworkHost } from "../../src/client-protocol/private-network.js";
import { DesktopHostInvite } from "./DesktopHostInvite.js";
import type { HubConnection } from "./connection.js";
import { randomNonce } from "./identity.js";
import { t } from "./i18n.js";
import { finishWorkspaceSharing, proposeWorkspaceSharing, workspaceDeviceReceipt } from "./workspace-sharing.js";

export function WorkspaceSharingSettings({ local, coordinator, workspace, host, deviceDetail = false }: {
  local: HubConnection; coordinator?: HubConnection; workspace: WorkspacePairingScope; host?: NetworkHost; deviceDetail?: boolean;
}) {
  const [requested, setRequested] = useState(false), [code, setCode] = useState<string>(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [changing, setChanging] = useState<boolean>();
  const attempt = useRef<{ id: string; expiresAt: number }>({ id: randomNonce(), expiresAt: 0 });
  const view = local.state.network;
  const admitted = view?.membership?.manifest.id === workspace.networkId && view.membership.manifest.authorityKey === workspace.authorityKey
    && view.host.state === "active" && !view.host.revoked;
  const change = admitted ? view.workspaceSharingPending : undefined;
  const active = admitted && view.host.workspaceSharing !== false;
  const shared = host?.state === "active" && !host.revoked && host.workspaceSharing !== false;
  const pending = host?.state === "pending" && !host.revoked && (host.expiresAt ?? 0) > Date.now() + (coordinator?.state.serverTimeOffset ?? 0);
  const available = local.state.status === "online" && coordinator?.state.status === "online"
    && !!local.state.workspaceSharingAvailable && !!coordinator.state.workspaceSharingAvailable;
  const expiredOwnPending = !!host && host.state === "pending" && !pending && local.state.network?.host.state === "pending"
    && local.state.network.membership?.manifest.id === workspace.networkId && local.state.network.host.proposalNonce === host.proposalNonce;
  const canRequest = local !== coordinator && !host?.revoked && (!local.state.network?.membership || expiredOwnPending);
  const routes = local.state.network?.host.routes ?? [];
  const canToggle = local.state.status === "online" && local.workspaceSharingControlAvailable;

  const setSharing = async (enabled: boolean) => {
    if (changing !== undefined || !canToggle) return;
    setChanging(enabled); setError("");
    try {
      await local.networkCommand({ operation: "set-workspace-sharing", networkId: workspace.networkId, enabled });
    } catch {
      setError(t("无法更改本机共享，请检查连接后重试。"));
    } finally { setChanging(undefined); }
  };

  const confirm = async () => {
    if (busy || !coordinator) return;
    setBusy(true); setError("");
    try {
      const signed = await workspaceDeviceReceipt(coordinator, workspace);
      const current = signed.manifest.hosts.find(item => item.publicKey === local.identity.hubPublicKey);
      const now = Date.now() + (coordinator.state.serverTimeOffset ?? 0);
      if (current?.state === "pending" && (current.expiresAt ?? 0) > now || current?.state === "active") {
        if (!await finishWorkspaceSharing(local, coordinator, signed)) throw new Error("workspace_sharing_pending");
        setCode(undefined); setRequested(false); return;
      }
      if (code && attempt.current.expiresAt > now) throw new Error("workspace_confirmation_pending");
      if (local.workspaceRejoinAvailable && !coordinator.workspaceRejoinAvailable) throw new Error("workspace_sharing_upgrade_required");
      if (attempt.current.expiresAt && attempt.current.expiresAt <= now) attempt.current = { id: randomNonce(), expiresAt: 0 };
      if (expiredOwnPending && current?.state === "pending" && current.proposalNonce === host?.proposalNonce) {
        await local.networkCommand({ operation: "leave", networkId: workspace.networkId, expectedState: "pending" });
      }
      const sharing = await proposeWorkspaceSharing(local, workspace, coordinator.identity, attempt.current.id);
      const receipt = pairResponseSchema.parse(await coordinator.http(WORKSPACE_SHARING_REQUEST_PATH, { method: "POST", body: JSON.stringify({ workspace, sharing }) }));
      if (receipt.hubPublicKey !== workspace.authorityKey || receipt.workspace?.networkId !== workspace.networkId) throw new Error("workspace_sharing_mismatch");
      attempt.current.expiresAt = receipt.expiresAt; setCode(receipt.code);
    } catch (cause) {
      setError(cause instanceof Error && cause.message === "workspace_confirmation_pending"
        ? t("请先在已授权设备上确认此配对码。") : cause instanceof Error && cause.message === "workspace_sharing_upgrade_required"
          ? t("请更新协调主机后再申请共享本机。") : t("本机共享尚未完成，请检查连接后重试。设备访问仍然有效。"));
    } finally { setBusy(false); }
  };

  const label = deviceDetail ? t("作为主机加入网络") : t("共享本机");
  return <section className="network-members workspace-sharing-option" aria-label={label}>
    <label><input type="checkbox" checked={admitted ? (changing ?? (active || change === "resume")) : requested || !!pending}
      disabled={admitted ? changing !== undefined || !canToggle : busy || !available || !canRequest || !!pending}
      onChange={event => {
        const checked = event.target.checked;
        if (admitted) void setSharing(checked); else { setRequested(checked); setError(""); }
      }}/>{label}</label>
    <p className="muted" role="status">{changing !== undefined ? t("正在更改本机共享…")
      : change === "pause" ? t("本机已暂停共享，正在等待同步。")
      : change === "resume" ? t("正在等待协调主机确认恢复共享。")
      : active ? t("授权设备可以使用本机的 Bot。") : admitted ? t("本机已暂停共享，仍可在本机使用 Bot。")
      : pending || shared ? t("本机共享等待确认完成。") : t("共享后，授权设备可以使用本机的 Bot。")}</p>
    {change && <button type="button" className="network-secondary" disabled={changing !== undefined || !canToggle} onClick={() => void setSharing(change === "resume")}>{t("重试同步")}</button>}
    {!admitted && requested && !routes.length && local.identity.hubPublicKey && <DesktopHostInvite
      hubKey={local.identity.hubPublicKey} connection={local} purpose="network" compact confirmRestart automatic/>}
    {code && !admitted && <p role="status">{t("请在已授权设备上确认共享配对码 {0}。", code)}</p>}
    {!admitted && (requested || pending || shared) && <button type="button" className="network-secondary" disabled={busy || !available || !pending && !shared && !routes.length} onClick={() => void confirm()}>
      {busy ? t("处理中…") : code || pending || shared ? t("重新检查连接") : t("申请共享本机")}
    </button>}
    {error && <p className="error-text" role="alert">{error}</p>}
  </section>;
}
