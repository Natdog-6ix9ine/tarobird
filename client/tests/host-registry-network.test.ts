import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, createHash, sign } from "node:crypto";

const idbState = vi.hoisted(() => ({ dbs: new Map<string, Map<string, Map<string, unknown>>>() }));

vi.mock("idb", () => {
  const STORES = [
    "hosts", "meta", "networkCandidates",
    "settings", "conversations", "messages", "activity", "attachmentData",
    "attachmentMeta", "downloadMeta", "downloadChunks", "cursors", "outbox",
    "syncState", "syncMessages", "conversationDrafts", "workbenchLayouts",
    "workbenchBoards", "workbenchMarkdown", "workbenchDesign", "workbenchDesignMeta",
    "workbenchDesignObjects",
  ];
  const inRange = (k: string, range?: { lower?: unknown; upper?: unknown }) =>
    (range?.lower === undefined || k >= String(range.lower))
    && (range?.upper === undefined || k <= String(range.upper));
  function createStoreView(store: Map<string, unknown>) {
    return {
      get: async (key: unknown) => store.get(String(key)),
      put: async (value: unknown, key?: unknown) => {
        const k = key ?? (value && typeof value === "object" && "id" in value ? (value as { id: unknown }).id : undefined);
        store.set(String(k), structuredClone(value));
        return k;
      },
      delete: async (key: unknown) => { store.delete(String(key)); },
      clear: async () => { store.clear(); },
      getAll: async (range?: { lower?: unknown; upper?: unknown }) =>
        [...store.entries()].filter(([k]) => inRange(k, range)).map(([, v]) => structuredClone(v)),
      getAllKeys: async (range?: { lower?: unknown; upper?: unknown }) =>
        [...store.keys()].filter(k => inRange(k, range)),
    };
  }
  return {
    deleteDB: async (name: string) => { idbState.dbs.delete(name); },
    openDB: async (name: string) => {
      let stores = idbState.dbs.get(name);
      if (!stores) {
        stores = new Map(STORES.map(store => [store, new Map()]));
        idbState.dbs.set(name, stores);
      }
      const storeViews = new Map(STORES.map(storeName => [storeName, createStoreView(stores!.get(storeName)!)]));
      return {
        objectStoreNames: STORES,
        get: async (store: string, key: unknown) => storeViews.get(store)?.get(key),
        put: async (store: string, value: unknown, key?: unknown) => storeViews.get(store)?.put(value, key),
        delete: async (store: string, key: unknown) => storeViews.get(store)?.delete(key),
        getAll: async (store: string, range?: { lower?: unknown; upper?: unknown }) => storeViews.get(store)!.getAll(range),
        getAllKeys: async (store: string, range?: { lower?: unknown; upper?: unknown }) => storeViews.get(store)!.getAllKeys(range),
        close: () => {},
        transaction: (names: string | string[]) => {
          const list = Array.isArray(names) ? names : [names];
          return {
            objectStoreNames: list,
            store: storeViews.get(list[0]!),
            objectStore: (store: string) => storeViews.get(store)!,
            done: Promise.resolve(),
            abort: () => {},
          };
        },
      };
    },
  };
});

const nativeMocks = vi.hoisted(() => ({
  deleteNativeIdentity: vi.fn(async () => undefined),
}));

vi.mock("../src/native.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/native.js")>();
  return { ...actual, deleteNativeIdentity: nativeMocks.deleteNativeIdentity };
});

const transportMocks = vi.hoisted(() => ({
  hubFetch: vi.fn(),
  hubSocket: vi.fn(),
  usesPinnedTransport: vi.fn(() => false),
}));

vi.mock("../src/transport.js", () => ({
  hubFetch: transportMocks.hubFetch,
  hubSocket: transportMocks.hubSocket,
  usesPinnedTransport: transportMocks.usesPinnedTransport,
}));

import { canReplaceBlockedNetworkHost, HostRegistry } from "../src/host-registry.js";
import { NetworkSync } from "../src/network-sync.js";
import { mergeHostRoutes } from "../src/host-route-sync.js";
import { rememberRouteTrust, routeTrust } from "../src/route-trust.js";
import { HubConnection, type ConnectionState } from "../src/connection.js";
import type { ConnectedHost, HostConnections } from "../src/host-connections.js";
import type { Identity } from "../src/storage.js";
import {
  networkGenesisText,
  networkManifestProof,
  networkMemberText,
  type NetworkHost,
  type NetworkManifest,
  type SignedNetworkManifest,
} from "../../src/client-protocol/private-network.js";
import type { Route } from "../../src/client-protocol/routes.js";

function installWebLocksStub() {
  const queues = new Map<string, Promise<unknown>>();
  const locks = {
    request: async <T>(name: string, optionsOrCallback: unknown, maybeCallback?: () => Promise<T>): Promise<T> => {
      const work = (typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback) as () => Promise<T>;
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const tail = prev.then(() => gate);
      queues.set(name, tail);
      await prev;
      try {
        return await work();
      } finally {
        release();
        if (queues.get(name) === tail) queues.delete(name);
      }
    },
  };
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });
}

function ed25519Pair() {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicKey: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: pair.privateKey,
  };
}

function memberIdOf(hostKey: string, deviceId: string, generation = 1): string {
  return `pm_${createHash("sha256").update(networkMemberText(hostKey, deviceId, generation)).digest("base64url")}`;
}

function makeSignedManifest(
  authority: { publicKey: string; privateKey: ReturnType<typeof ed25519Pair>["privateKey"] },
  genesisNonce: string,
  overrides: Partial<NetworkManifest> = {},
): SignedNetworkManifest {
  const id = `net_${createHash("sha256").update(networkGenesisText(authority.publicKey, genesisNonce)).digest("hex")}`;
  const manifest: NetworkManifest = {
    v: 3,
    id,
    name: "Test Workspace",
    authorityKey: authority.publicKey,
    genesisNonce,
    revision: 1,
    hosts: [{ publicKey: authority.publicKey, name: "Coordinator", routes: [], state: "active", revoked: false, protocol: 2, workspaceRoutes: [], workspaceSharing: true }],
    devices: [],
    revokedMembers: [],
    blockedBindings: [],
    ...overrides,
  };
  const signature = sign(null, Buffer.from(networkManifestProof(manifest)), authority.privateKey).toString("base64");
  return { manifest, signature };
}

const CA = "A".repeat(120);
const makeRoute = (ip: string): Route => ({ name: "Direct", url: `https://${ip}:8443`, certificateAuthority: CA });

let dbSeq = 0;
beforeEach(() => {
  installWebLocksStub();
  Object.defineProperty(globalThis, "IDBKeyRange", {
    value: { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) },
    configurable: true,
  });
  if (typeof globalThis.document === "undefined") {
    Object.defineProperty(globalThis, "document", {
      value: { visibilityState: "visible", hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() },
      configurable: true,
    });
  }
  if (typeof globalThis.window === "undefined") {
    Object.defineProperty(globalThis, "window", {
      value: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
      configurable: true,
    });
  }
  nativeMocks.deleteNativeIdentity.mockClear();
  transportMocks.hubFetch.mockReset();
  transportMocks.hubSocket.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("canReplaceBlockedNetworkHost unified decision matrix", () => {
  const hostA = ed25519Pair().publicKey;
  const hostB = ed25519Pair().publicKey;
  const nonce1 = "1".repeat(43);
  const nonce2 = "2".repeat(43);

  it("handles networkLeft, same-network retired admission, cross-network replacement, origin parity and standalone exclusions", () => {
    const base = {
      state: "ready" as const,
      publicKey: hostB,
      networkBlocked: true,
      networkId: "net_1",
      networkAuthority: hostA,
      networkAdmissionNonce: nonce1,
    };

    expect(canReplaceBlockedNetworkHost({ ...base, networkBlocked: false }, {
      networkId: "net_2", authorityKey: hostA, hostKey: hostB,
    })).toBe(false);

    expect(canReplaceBlockedNetworkHost(base, {
      networkId: "net_2", authorityKey: hostA, hostKey: hostB,
    }, hostB)).toBe(false);

    expect(canReplaceBlockedNetworkHost({ ...base, networkLeft: true }, {
      networkId: "net_1", authorityKey: hostA, hostKey: hostB, admissionNonce: nonce1,
    })).toBe(true);

    expect(canReplaceBlockedNetworkHost(base, {
      networkId: "net_2", authorityKey: hostA, hostKey: hostB,
    })).toBe(true);
    expect(canReplaceBlockedNetworkHost({ ...base, networkId: undefined, networkAuthority: undefined }, {
      networkId: "net_2", authorityKey: hostA, hostKey: hostB,
    })).toBe(false);

    expect(canReplaceBlockedNetworkHost(base, {
      networkId: "net_1", authorityKey: hostA, hostKey: hostB, admissionNonce: nonce1,
      retiredAdmissions: [{ host: hostB, nonce: nonce1 }],
    })).toBe(false);
    expect(canReplaceBlockedNetworkHost(base, {
      networkId: "net_1", authorityKey: hostA, hostKey: hostB, admissionNonce: nonce2,
      retiredAdmissions: [],
    })).toBe(false);
    expect(canReplaceBlockedNetworkHost(base, {
      networkId: "net_1", authorityKey: hostA, hostKey: hostB, admissionNonce: nonce2,
      retiredAdmissions: [{ host: hostB, nonce: nonce1 }],
    })).toBe(true);
  });
});

describe("HostRegistry replacement, tombstones and candidate recovery", () => {
  it("replaces networkLeft member hosts after workspace rejoin while keeping drafts in retired registrations (C1 & B8)", async () => {
    const registry = new HostRegistry(`test-registry-${++dbSeq}`);
    const authority = ed25519Pair(), member = ed25519Pair();
    const d1 = ed25519Pair(), d2 = ed25519Pair(), d3 = ed25519Pair();
    const routeB = makeRoute("192.0.2.20");
    const nonceB = "b".repeat(43);
    const hostDescriptorB: NetworkHost = {
      publicKey: member.publicKey, name: "Host B", routes: [routeB], state: "active", revoked: false, protocol: 2,
      workspaceRoutes: [routeB], workspaceSharing: true,
      workspaceAdmission: { deviceId: "adm_dev", deviceKey: authority.publicKey, nonce: nonceB },
    };
    try {
      const authEntry = await registry.add({
        deviceId: "phone_a1", name: "Phone", publicKey: d1.publicKey, hubPublicKey: authority.publicKey, routes: [makeRoute("192.0.2.10")],
      }, "Coordinator");
      await registry.networkMetadata(authEntry.id, "net_ws", authority.publicKey);

      const cand1 = await registry.networkCandidate("net_ws", authority.publicKey, hostDescriptorB, async () => ({
        deviceId: "phone_b1", name: "Phone", publicKey: d2.publicKey, hubPublicKey: member.publicKey, routes: [routeB],
      }));
      const memberEntry = await registry.add(cand1!.identity, "Host B", {
        networkId: "net_ws", networkAuthority: authority.publicKey, networkRoutes: [routeB], networkAdmissionNonce: nonceB,
      });
      await registry.finishNetworkCandidate(cand1!);

      const openMember = await registry.open(memberEntry.id);
      await openMember.cache.saveDraft("chat_1", "unsent draft before leaving");
      openMember.cache.close();

      await (await Reflect.get(registry, "db")).put("networkCandidates", {
        id: memberEntry.id, networkId: "net_ws", authorityKey: authority.publicKey, host: hostDescriptorB,
        identity: { deviceId: "orphan_cand", name: "Phone", publicKey: d3.publicKey, hubPublicKey: member.publicKey, keyRef: "native_orphan_key", routes: [routeB] },
      }, memberEntry.id);

      const currentHosts = await registry.list();
      await registry.leaveNetwork({ id: "net_ws", authorityKey: authority.publicKey }, currentHosts, authEntry.registrationId);
      expect(nativeMocks.deleteNativeIdentity).toHaveBeenCalledWith("native_orphan_key");

      const leftMember = (await registry.list()).find(h => h.publicKey === member.publicKey)!;
      expect(leftMember.networkBlocked).toBe(true);
      expect(leftMember.networkLeft).toBe(true);

      const cand2 = await registry.networkCandidate("net_ws", authority.publicKey, hostDescriptorB, async () => ({
        deviceId: "phone_b2", name: "Phone", publicKey: d3.publicKey, hubPublicKey: member.publicKey, routes: [routeB],
      }), undefined, leftMember.registrationId);
      expect(cand2?.identity.deviceId).toBe("phone_b2");

      const rejoinedMember = await registry.add(cand2!.identity, "Host B", {
        networkId: "net_ws", networkAuthority: authority.publicKey, networkRoutes: [routeB], networkAdmissionNonce: nonceB,
      }, leftMember.registrationId);
      await registry.finishNetworkCandidate(cand2!);

      expect(rejoinedMember.deviceId).toBe("phone_b2");
      expect(rejoinedMember.networkBlocked).toBeUndefined();
      expect(rejoinedMember.networkLeft).toBeUndefined();

      const retired = await registry.openRetired(leftMember.registrationId, { readOnly: true });
      try {
        expect(await retired.cache.draft("chat_1")).toBe("unsent draft before leaving");
      } finally {
        retired.cache.close();
      }
    } finally {
      registry.close();
    }
  });

  it("confirms cross-network replacement only once and allows returning to a previous network at a new generation (R1 & B6 & B7)", async () => {
    const registry = new HostRegistry(`test-registry-${++dbSeq}`);
    const authA = ed25519Pair(), authB = ed25519Pair(), target = ed25519Pair();
    const route = makeRoute("192.0.2.30");
    const hostGen1: NetworkHost = { publicKey: target.publicKey, name: "Target", routes: [route], state: "active", revoked: false, protocol: 2 };
    const hostGen2: NetworkHost = { ...hostGen1, generation: 2 };
    try {
      const cA1 = await registry.networkCandidate("net_A", authA.publicKey, hostGen1, async () => ({
        deviceId: "cand_a1", name: "Phone", publicKey: ed25519Pair().publicKey, hubPublicKey: target.publicKey, routes: [route],
      }));
      expect(cA1?.identity.deviceId).toBe("cand_a1");

      let confirmCalls = 0;
      const confirm = vi.fn(async () => { confirmCalls++; });
      const cB1 = await registry.networkCandidate("net_B", authB.publicKey, hostGen1, async () => ({
        deviceId: "cand_b1", name: "Phone", publicKey: ed25519Pair().publicKey, hubPublicKey: target.publicKey, routes: [route],
      }), confirm);
      expect(cB1?.identity.deviceId).toBe("cand_b1");
      expect(confirmCalls).toBe(1);

      const staleGen1 = await registry.networkCandidate("net_A", authA.publicKey, hostGen1, async () => ({
        deviceId: "cand_a_stale", name: "Phone", publicKey: ed25519Pair().publicKey, hubPublicKey: target.publicKey, routes: [route],
      }), confirm);
      expect(staleGen1).toBeUndefined();

      const recoveredGen2 = await registry.networkCandidate("net_A", authA.publicKey, hostGen2, async () => ({
        deviceId: "cand_a2", name: "Phone", publicKey: ed25519Pair().publicKey, hubPublicKey: target.publicKey, routes: [route],
      }), confirm);
      expect(recoveredGen2?.identity.deviceId).toBe("cand_a2");

      await registry.retireConflictedCandidate(recoveredGen2!);
      const rotated = await registry.networkCandidate("net_A", authA.publicKey, hostGen2, async () => ({
        deviceId: "cand_a2_rotated", name: "Phone", publicKey: ed25519Pair().publicKey, hubPublicKey: target.publicKey, routes: [route],
      }));
      expect(rotated?.identity.deviceId).toBe("cand_a2_rotated");

      const entryA = await registry.add(rotated!.identity, "Target", {
        networkId: "net_A", networkAuthority: authA.publicKey, networkRoutes: [route],
      });
      await registry.blockNetworkHost(entryA.id, "net_A", entryA.registrationId);
      confirm.mockClear();
      const cC1 = await registry.networkCandidate("net_C", authB.publicKey, hostGen1, async () => ({
        deviceId: "cand_c1", name: "Phone", publicKey: ed25519Pair().publicKey, hubPublicKey: target.publicKey, routes: [route],
      }), confirm, entryA.registrationId);
      expect(cC1?.identity.deviceId).toBe("cand_c1");
      expect(confirm).toHaveBeenCalledTimes(1);
    } finally {
      registry.close();
    }
  });
});

describe("NetworkSync backoff diagnostics and cross-source route merge", () => {
  it("backs off passive discovery retries per host and resets immediately on revision change or explicit refresh (B3)", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const registry = new HostRegistry(`test-registry-${++dbSeq}`);
    const authority = ed25519Pair(), offlinePeer = ed25519Pair(), phoneKey = ed25519Pair();
    const genesis = "g".repeat(43);
    const peerRoute = makeRoute("192.0.2.99");
    const makeDirectory = (revision: number) => makeSignedManifest(authority, genesis, {
      revision,
      hosts: [
        { publicKey: authority.publicKey, name: "Coord", routes: [], state: "active", revoked: false, protocol: 2, workspaceRoutes: [], workspaceSharing: true },
        { publicKey: offlinePeer.publicKey, name: "Offline Peer", routes: [peerRoute], state: "active", revoked: false, protocol: 2, workspaceRoutes: [peerRoute], workspaceSharing: true,
          workspaceAdmission: { deviceId: "phone_dev", deviceKey: phoneKey.publicKey, nonce: "n".repeat(43) } },
      ],
      devices: [
        { id: "phone_dev", publicKey: phoneKey.publicKey, host: authority.publicKey, name: "Phone", platform: "ios",
          memberId: memberIdOf(authority.publicKey, "phone_dev"), originHost: authority.publicKey, attestedBy: authority.publicKey,
          scope: "network", workspaceInvite: true, revoked: false },
      ],
    });
    try {
      let currentMembership = makeDirectory(1);
      const authHost = await registry.add({
        deviceId: "phone_dev", name: "Phone", publicKey: phoneKey.publicKey, hubPublicKey: authority.publicKey, routes: [makeRoute("192.0.2.1")],
      }, "Coord");
      await registry.networkMetadata(authHost.id, currentMembership.manifest.id, authority.publicKey);
      const sourceConnection = {
        identity: { deviceId: "phone_dev", name: "Phone", publicKey: phoneKey.publicKey, hubPublicKey: authority.publicKey, routes: [makeRoute("192.0.2.1")], platform: "ios" as const },
        isClosed: false,
        isReadOnly: false,
        workspaceRejoinAvailable: true,
        networkKnown: currentMembership,
        networkRemote: currentMembership,
        state: {
          status: "online", networkAvailable: true, hostRoutesAvailable: false,
          user: { id: "owner", name: "Owner", role: "owner" },
          network: { host: currentMembership.manifest.hosts[0]!, membership: currentMembership, sync: "current", lastSyncedAt: now },
        } as unknown as ConnectionState,
        refreshNetwork: vi.fn(async () => ({ host: currentMembership.manifest.hosts[0]!, membership: currentMembership, sync: "current" as const, lastSyncedAt: now })),
        networkCommand: vi.fn(async (cmd: { device: { id: string; publicKey: string; host: string; name: string; platform: "ios" } }) => {
          currentMembership = makeSignedManifest(authority, genesis, {
            ...currentMembership.manifest,
            devices: [
              ...currentMembership.manifest.devices,
              { ...cmd.device, memberId: memberIdOf(authority.publicKey, "phone_dev"), originHost: authority.publicKey, attestedBy: authority.publicKey, scope: "network", revoked: false },
            ],
          });
          sourceConnection.networkKnown = currentMembership;
          sourceConnection.networkRemote = currentMembership;
          sourceConnection.state = { ...sourceConnection.state, network: { host: currentMembership.manifest.hosts[0]!, membership: currentMembership, sync: "current", lastSyncedAt: now } };
          return { view: sourceConnection.state.network!, membership: currentMembership };
        }),
      } as unknown as HubConnection;

      const pool = {
        localHostKey: "",
        state: { hosts: [{ host: (await registry.list())[0]!, connection: sourceConnection }] as ConnectedHost[], loading: false },
        connection: () => undefined,
      } as unknown as HostConnections;

      transportMocks.hubFetch.mockRejectedValue(new Error("connect ETIMEDOUT"));
      const peerProbes = () => transportMocks.hubFetch.mock.calls.filter(call => call[0] === peerRoute.url).length;
      const sync = new NetworkSync(pool, registry);

      await sync.refresh(true);
      expect(peerProbes()).toBe(1);
      const diag1 = sync.discoveryDiagnostics().get(offlinePeer.publicKey);
      expect(diag1).toMatchObject({ failures: 1, lastError: "network_enroll_unreachable", nextAttemptAt: now + 4_000 });

      now += 2_000;
      await sync.refresh(true);
      expect(peerProbes()).toBe(1);

      now += 2_000;
      await sync.refresh(true);
      expect(peerProbes()).toBe(2);
      expect(sync.discoveryDiagnostics().get(offlinePeer.publicKey)).toMatchObject({ failures: 2, nextAttemptAt: now + 8_000 });

      now += 4_000;
      await sync.refresh(true);
      expect(peerProbes()).toBe(2);

      currentMembership = makeSignedManifest(authority, genesis, { ...currentMembership.manifest, revision: 2 });
      sourceConnection.networkKnown = currentMembership;
      sourceConnection.networkRemote = currentMembership;
      sourceConnection.state = { ...sourceConnection.state, network: { host: currentMembership.manifest.hosts[0]!, membership: currentMembership, sync: "current", lastSyncedAt: now } };
      await sync.refresh(true);
      expect(peerProbes()).toBe(3);

      await sync.refresh(false);
      expect(peerProbes()).toBe(4);
      sync.close();
    } finally {
      registry.close();
    }
  });

  it("does not pollute manual routes across alternating network and host syncs across 5 DHCP IP changes (B5)", () => {
    let ours: Route[] = [makeRoute("192.0.2.1")];
    let networkBase: Route[] | undefined = [makeRoute("192.0.2.1")];
    let networkManual: string[] = [];
    let hostBase: Route[] | undefined;
    let hostManual: string[] = [];

    for (let step = 2; step <= 6; step++) {
      const nextRoute = makeRoute(`192.0.2.${step}`);
      const hostMerge = mergeHostRoutes({
        ours, base: hostBase, peerBase: networkBase, manual: hostManual, theirs: [nextRoute],
      });
      ours = hostMerge.routes; hostBase = hostMerge.base; hostManual = hostMerge.manual;
      expect(hostManual).toEqual([]);

      const netMerge = mergeHostRoutes({
        ours, base: networkBase, peerBase: hostBase, manual: networkManual, theirs: [nextRoute],
      });
      ours = netMerge.routes; networkBase = netMerge.base; networkManual = netMerge.manual;
      expect(networkManual).toEqual([]);
      expect(ours).toEqual([nextRoute]);
    }
  });
});

describe("route-trust LRU eviction and HubConnection non-route penalties (B2, R3, B9f)", () => {
  it("evicts least-recently-used route trust entries instead of FIFO hot entries (B9f)", () => {
    rememberRouteTrust([{ name: "Direct", url: "https://198.51.100.0:8443", certificateAuthority: CA }], "hub_hot");
    for (let i = 1; i <= 127; i++) {
      rememberRouteTrust([{ name: "Direct", url: `https://198.51.100.${i}:8443`, certificateAuthority: CA }], `hub_${i}`);
    }
    expect(routeTrust("https://198.51.100.0:8443", "hub_hot")).toEqual({ certificateAuthority: CA });
    rememberRouteTrust([{ name: "Direct", url: "https://203.0.113.1:8443", certificateAuthority: CA }], "hub_129");
    expect(routeTrust("https://198.51.100.0:8443", "hub_hot")).toEqual({ certificateAuthority: CA });
    expect(routeTrust("https://198.51.100.1:8443", "hub_1")).toEqual({});
  });

  it("does not penalize routes on pairing awaitingApproval or rate_limited frames, and preserves deviceRevoked over suspendNetwork (B2 & R3)", async () => {
    vi.useFakeTimers();
    try {
      const route = makeRoute("192.0.2.50");
      const identity: Identity = {
        deviceId: "pending_dev", name: "Phone", publicKey: ed25519Pair().publicKey, hubPublicKey: ed25519Pair().publicKey,
        routes: [route], pendingPairing: { code: "12345678", expiresAt: Date.now() + 60_000 },
      };
      const fakeCache = {
        isClosed: false,
        activeMessages: async () => [],
        profiles: async () => ({}),
        identityRevoked: async () => false,
        identity: async () => identity,
        outbox: async () => [],
        conversationFolders: async () => undefined,
        networkMembership: async () => undefined,
        discardSnapshot: async () => undefined,
        syncResume: async () => ({ cursors: {}, syncLineages: {} }),
        selectedConversation: async () => undefined,
        pendingReset: async () => false,
        downloadCheckpoints: () => ({ sweep: async () => undefined }),
      };
      let lastWs: { onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: (e: { code: number; reason: string }) => void; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; readyState: number } | undefined;
      transportMocks.hubFetch.mockResolvedValue({ ok: true, json: async () => ({ ok: true, publicKey: identity.hubPublicKey }) });
      transportMocks.hubSocket.mockImplementation(() => {
        const ws = {
          readyState: 1,
          send: vi.fn(),
          close: vi.fn((code = 1005, reason = "") => { ws.readyState = 3; ws.onclose?.({ code, reason }); }),
        };
        lastWs = ws;
        return ws;
      });

      const conn = new HubConnection(identity, fakeCache as never);
      await conn.start();
      lastWs!.onopen!();
      await vi.advanceTimersByTimeAsync(0);
      lastWs!.onmessage!({ data: JSON.stringify({ v: 1, type: "error", code: "untrusted_device" }) });
      await vi.advanceTimersByTimeAsync(0);

      expect(conn.state.awaitingApproval).toBe(true);
      expect(lastWs!.close).toHaveBeenCalledWith(1000, "awaiting_approval");
      expect((Reflect.get(conn, "failedRoutes") as Map<string, unknown>).size).toBe(0);
      conn.close();

      const revokedConn = new HubConnection({ ...identity, pendingPairing: undefined }, {
        ...fakeCache,
        identityRevoked: async () => true,
      } as never);
      revokedConn.pinNetwork("net_1", identity.hubPublicKey!);
      revokedConn.suspendNetwork();
      await revokedConn.start();
      expect(revokedConn.isRevoked).toBe(true);
      expect(revokedConn.state.error).toContain("此设备已被吊销");
      revokedConn.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Retired registration cleanup & standalone host controller directory (B9b & R7)", () => {
  it("cleans up a retired registration cache and keychain key without disturbing the active replacement registration", async () => {
    const registry = new HostRegistry(`test-registry-${++dbSeq}`);
    const hostPair = ed25519Pair(), d1 = ed25519Pair(), d2 = ed25519Pair();
    const route = makeRoute("192.0.2.50");
    try {
      const first = await registry.add({
        deviceId: "dev_old", name: "Phone", publicKey: d1.publicKey, hubPublicKey: hostPair.publicKey,
        keyRef: "key_old_retired", routes: [route],
      }, "Studio Host");
      await registry.networkMetadata(first.id, "net_old", hostPair.publicKey);
      await registry.blockNetworkHost(first.id, "net_old", first.registrationId);

      const firstHandle = await registry.open(first.id);
      await firstHandle.cache.saveDraft("chat_old", "draft to clean later");
      firstHandle.cache.close();

      const second = await registry.add({
        deviceId: "dev_new", name: "Phone", publicKey: d2.publicKey, hubPublicKey: hostPair.publicKey,
        keyRef: "key_new_active", routes: [route],
      }, "Studio Host", undefined, first.registrationId);

      const secondHandle = await registry.open(second.id);
      await secondHandle.cache.saveDraft("chat_new", "active draft");
      secondHandle.cache.close();

      expect((await registry.retiredRegistrations()).map(r => r.registrationId)).toEqual([first.registrationId]);
      expect(idbState.dbs.has(first.databaseName)).toBe(true);
      expect(idbState.dbs.has(second.databaseName)).toBe(true);

      const deletedKeys: string[] = [];
      const clearedShares: string[] = [];
      await registry.removeRetired(first.registrationId, {
        shared: async (host) => { clearedShares.push(`${host.publicKey}:${host.deviceId}`); },
        key: async (keyRef) => { deletedKeys.push(keyRef); },
      });

      expect(await registry.retiredRegistrations()).toEqual([]);
      expect(deletedKeys).toEqual(["key_old_retired"]);
      expect(clearedShares).toEqual([`${hostPair.publicKey}:dev_old`]);
      expect(idbState.dbs.has(first.databaseName)).toBe(false);
      expect(idbState.dbs.has(second.databaseName)).toBe(true);

      const activeCheck = await registry.open(second.id);
      try {
        expect(await activeCheck.cache.draft("chat_new")).toBe("active draft");
      } finally {
        activeCheck.cache.close();
      }
    } finally {
      registry.close();
    }
  });

  it("identifies host-scoped controllers consistently in standaloneDeviceDirectory (R7)", async () => {
    const { standaloneDeviceDirectory, networkDeviceInventory } = await import("../src/network-device-directory.js");
    const rows = standaloneDeviceDirectory("host_key_1", "cli_ctrl", [
      { id: "desktop_app", name: "My PC", platform: "windows", revoked: 0, scope: "host", nameSource: "host" },
      { id: "cli_ctrl", name: "TaroBird CLI", platform: "windows", revoked: 0, scope: "host" },
      { id: "phone_1", name: "My Phone", platform: "android", revoked: 0 },
    ]);
    expect(rows.find(r => r.key === "desktop_app")?.hostController).toBe(true);
    expect(rows.find(r => r.key === "cli_ctrl")?.hostController).toBe(true);
    expect(rows.find(r => r.key === "phone_1")?.hostController).toBe(false);

    const inventory = networkDeviceInventory(rows, { receipts: {} });
    expect(inventory.access.map(item => item.row.key)).toEqual(["phone_1"]);
  });
});
