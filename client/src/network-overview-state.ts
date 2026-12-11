import type { NetworkManifest } from "../../src/client-protocol/private-network.js";
import { networkAccessBinding, networkHostBlocked, type ConnectedHost } from "./host-connections.js";
import { t } from "./i18n.js";

export type NetworkTone = "ok" | "warn" | "bad" | "muted";

export const isDesktopDevicePlatform = (platform?: string): boolean =>
  platform === "windows" || platform === "macos" || platform === "linux";

/** Shared coordinator/network status badge used by both NetworkShortcuts and NetworkManager. */
export function networkOverviewState(entry: ConnectedHost | undefined): { label: string; tone: NetworkTone } {
  const connection = entry?.connection;
  if (entry?.host.networkBlocked || connection?.isNetworkBlocked || connection?.isRevoked) {
    return { label: t("授权已失效"), tone: "bad" };
  }
  if (!connection) return { label: t("未连接协调主机"), tone: "muted" };
  if (connection.state.status === "connecting") return { label: t("连接中…"), tone: "muted" };
  if (connection.state.status !== "online") return { label: t("协调主机离线"), tone: "warn" };
  if (!connection.state.user || connection.state.networkAvailable === undefined) {
    return { label: t("正在读取…"), tone: "muted" };
  }
  if (connection.state.user.role !== "owner") return { label: t("仅可查看"), tone: "muted" };
  return connection.state.networkAvailable ? { label: t("正常"), tone: "ok" } : { label: t("需要更新"), tone: "warn" };
}

export function resolveOverviewNetworks(
  entries: readonly ConnectedHost[],
  options: { localHostKey?: string; requireNetworkMembership?: boolean; allowCachedOffline?: boolean } = {},
): NetworkManifest[] {
  const { localHostKey = "", requireNetworkMembership = false, allowCachedOffline = false } = options;
  const networkMap = new Map<string, NetworkManifest>();
  for (const entry of entries) {
    const connection = entry.connection;
    if (!connection || networkHostBlocked(entry, localHostKey) || connection.isNetworkBlocked || connection.isRevoked) continue;
    const view = connection.state.network;
    let manifest: NetworkManifest | undefined;
    if (allowCachedOffline) {
      if (connection.state.networkChange || view?.sync === "standalone" || view?.sync === "removed") continue;
      manifest = (view?.membership ?? connection.networkKnown)?.manifest;
    } else {
      manifest = view && view.sync !== "removed" ? view.membership?.manifest : undefined;
    }
    if (!manifest) continue;
    if (requireNetworkMembership && !networkAccessBinding(manifest, connection.identity)) continue;
    const key = `${manifest.authorityKey}:${manifest.id}`;
    const existing = networkMap.get(key);
    if (!existing || existing.revision < manifest.revision) networkMap.set(key, manifest);
  }
  return [...networkMap.values()];
}

export function selectPreferredNetwork(
  networks: readonly NetworkManifest[],
  preferredHostKey?: string,
): NetworkManifest | undefined {
  return (preferredHostKey
    ? networks.find(value => value.hosts.some(host => host.publicKey === preferredHostKey && !host.revoked))
    : undefined) ?? networks[0];
}
