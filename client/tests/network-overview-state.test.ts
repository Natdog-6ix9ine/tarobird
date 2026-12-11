import { describe, expect, it } from "vitest";
import type { NetworkManifest, SignedNetworkManifest } from "../../src/client-protocol/private-network.js";
import type { ConnectedHost } from "../src/host-connections.js";
import {
  isDesktopDevicePlatform,
  networkOverviewState,
  resolveOverviewNetworks,
  selectPreferredNetwork,
} from "../src/network-overview-state.js";

function makeManifest(overrides: Partial<NetworkManifest> = {}): NetworkManifest {
  return {
    v: 3,
    id: "net_natdog",
    name: "natdog的网络",
    authorityKey: "key_mini",
    genesisNonce: "g".repeat(43),
    revision: 2,
    revokedMembers: [],
    blockedBindings: [],
    devices: [],
    hosts: [
      { publicKey: "key_mini", name: "局域网小主机 B", routes: [{ name: "Tailscale", url: "https://192.0.2.6:26834" }], state: "active", revoked: false },
      { publicKey: "key_395", name: "ai395", routes: [{ name: "Tailscale", url: "https://192.0.2.70:23324" }], state: "active", revoked: false },
    ],
    ...overrides,
  };
}

function makeEntry(options: {
  publicKey: string;
  name: string;
  status?: "online" | "connecting" | "offline";
  role?: "owner" | "member";
  networkAvailable?: boolean;
  sync?: "standalone" | "current" | "removed";
  manifest?: NetworkManifest;
  cachedManifest?: NetworkManifest;
  networkBlocked?: boolean;
  isRevoked?: boolean;
}): ConnectedHost {
  const signed = (manifest: NetworkManifest): SignedNetworkManifest => ({
    signature: "A".repeat(86) + "==",
    manifest,
  });
  return {
    host: {
      id: options.publicKey,
      registrationId: `reg_${options.publicKey}`,
      name: options.name,
      publicKey: options.publicKey,
      deviceId: `dev_${options.publicKey}`,
      state: "ready",
      networkBlocked: options.networkBlocked,
    } as ConnectedHost["host"],
    connection: {
      isRevoked: !!options.isRevoked,
      isNetworkBlocked: !!options.networkBlocked,
      identity: {
        hubPublicKey: options.publicKey,
        deviceId: `dev_${options.publicKey}`,
        publicKey: `pub_${options.publicKey}`,
        name: options.name,
        routes: [],
      },
      networkKnown: options.cachedManifest ? signed(options.cachedManifest) : undefined,
      state: {
        status: options.status ?? "online",
        networkAvailable: options.networkAvailable ?? true,
        user: { id: "u1", name: "Owner", role: options.role ?? "owner" },
        network: options.sync
          ? {
              host: { publicKey: options.publicKey, name: options.name, routes: [], state: "active", revoked: false },
              ...(options.manifest ? { membership: signed(options.manifest) } : {}),
              sync: options.sync,
              lastSyncedAt: Date.now(),
            }
          : undefined,
      },
    } as unknown as ConnectedHost["connection"],
  };
}

describe("network-overview-state", () => {
  it("resolves the joined network even when the currently active local host is standalone", () => {
    const manifest = makeManifest();
    const localStandalone = makeEntry({ publicKey: "key_office_pc", name: "公司电脑", sync: "standalone" });
    const mini = makeEntry({ publicKey: "key_mini", name: "局域网小主机 B", sync: "current", manifest });
    const ai395 = makeEntry({ publicKey: "key_395", name: "ai395", sync: "current", manifest });

    const networks = resolveOverviewNetworks([localStandalone, mini, ai395], {
      localHostKey: "key_office_pc",
      allowCachedOffline: true,
    });
    expect(networks).toHaveLength(1);
    const selected = selectPreferredNetwork(networks, "key_office_pc");
    expect(selected?.name).toBe("natdog的网络");

    const authority = [localStandalone, mini, ai395].find(entry => entry.host.publicKey === selected?.authorityKey);
    expect(networkOverviewState(authority)).toEqual({ label: "正常", tone: "ok" });
  });

  it("reports offline coordinator and expired authorization states identically to NetworkManager", () => {
    const offlineCoordinator = makeEntry({ publicKey: "key_mini", name: "局域网小主机 B", status: "offline" });
    expect(networkOverviewState(offlineCoordinator)).toEqual({ label: "协调主机离线", tone: "warn" });

    const blockedCoordinator = makeEntry({ publicKey: "key_mini", name: "局域网小主机 B", networkBlocked: true });
    expect(networkOverviewState(blockedCoordinator)).toEqual({ label: "授权已失效", tone: "bad" });
  });

  it("classifies desktop vs mobile device platforms cleanly", () => {
    expect(isDesktopDevicePlatform("windows")).toBe(true);
    expect(isDesktopDevicePlatform("macos")).toBe(true);
    expect(isDesktopDevicePlatform("linux")).toBe(true);
    expect(isDesktopDevicePlatform("android")).toBe(false);
    expect(isDesktopDevicePlatform("ios")).toBe(false);
    expect(isDesktopDevicePlatform("web")).toBe(false);
  });
});
