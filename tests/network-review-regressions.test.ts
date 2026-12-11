import { createServer, type Server } from "node:https";
import type { PeerCertificate, TLSSocket } from "node:tls";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { desktopTls } from "../src/hub/desktop-tls.js";
import { exchangeNetworkPeer } from "../src/hub/network-peer.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { tlsIdentityProof } from "../src/client-protocol/tls-identity.js";
import { deviceActionProofText } from "../src/client-protocol/device-actions.js";
import {
  networkCanonical,
  networkGenesisText,
  networkManifestProof,
  networkMemberText,
  networkPeerProof,
  type NetworkHost,
  type NetworkManifest,
  type NetworkPeerRequest,
  type NetworkView,
  type SignedNetworkManifest,
} from "../src/client-protocol/private-network.js";
import { verifyNetworkMembership } from "../client/src/network-identity.js";
import { verifyCliNetworkMembership } from "../src/host-cli/network-cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { windowsHostLauncherPath } from "../src/host-cli/windows-state-admission.js";
import { PairingCandidateRaceError, racePairingCandidates } from "../client/src/pairing-candidate-race.js";
import type { Route } from "../src/client-protocol/routes.js";

const tempDirs: string[] = [];
const openHubs: HubServer[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length) {
    const srv = openServers.pop()!;
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  while (openHubs.length) {
    await openHubs.pop()!.close();
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEd25519() {
  const keys = generateKeyPairSync("ed25519");
  return {
    publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    privateKey: keys.privateKey,
  };
}

async function enrollDevice(hub: HubServer, deviceId: string, localDesktop = false) {
  const keys = makeEd25519();
  const pair = await hub.auth.pair({ deviceId, name: deviceId, publicKey: keys.publicKey, platform: "windows" }, "127.0.0.1");
  if (localDesktop) await hub.auth.approveLocalDesktop(pair.code);
  else await hub.auth.approve(pair.code, "local-owner");
  const clientNonce = randomBytes(32).toString("base64url"), socketId = randomBytes(16).toString("hex");
  const challenge = await hub.auth.challenge(socketId, deviceId, clientNonce, "127.0.0.1");
  const { token } = await hub.auth.authenticate(socketId, sign(null, deviceProof(deviceId, challenge.nonce, clientNonce), keys.privateKey).toString("base64"));
  return { deviceId, ...keys, token, session: await hub.auth.authorize(token) };
}

describe("B4: local desktop controller protection against remote revocation", () => {
  it("rejects revoking the local desktop controller via authenticated session or HTTP API while allowing normal remote device revocation", async () => {
    const dir = await makeTempDir("taro-b4-");
    const hub = await HubServer.start({ stateDir: dir, host: "127.0.0.1" });
    openHubs.push(hub);

    const desktop = await enrollDevice(hub, "local_desktop_ctrl", true);
    const phone = await enrollDevice(hub, "remote_phone_owner", false);
    const sparePhone = await enrollDevice(hub, "spare_phone", false);

    // Remote phone attempts to revoke the host's own local desktop controller -> 403 local_controller_protected.
    const stmt = await hub.auth.prepareDeviceAction({ operation: "revoke", target: desktop.deviceId }, phone.token, phone.session);
    const proof = { nonce: stmt.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt)), phone.privateKey).toString("base64") };
    const res = await fetch(`${hub.url}/api/devices/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${phone.token}` },
      body: JSON.stringify({ deviceId: desktop.deviceId, proof }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "local_controller_protected" });
    expect((await hub.store.device(desktop.deviceId))?.revoked).toBe(0);

    // Revoking another remote device still succeeds.
    const stmt2 = await hub.auth.prepareDeviceAction({ operation: "revoke", target: sparePhone.deviceId }, phone.token, phone.session);
    const proof2 = { nonce: stmt2.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt2)), phone.privateKey).toString("base64") };
    const okRes = await fetch(`${hub.url}/api/devices/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${phone.token}` },
      body: JSON.stringify({ deviceId: sparePhone.deviceId, proof: proof2 }),
    });
    expect(okRes.status).toBe(200);
    expect((await hub.store.device(sparePhone.deviceId))?.revoked).toBe(1);
  });
});

describe("B1 & R6: peer sync error preservation, expired commit throttling and paused workspaceSharing peer filtering", () => {
  it("preserves specific 400/403/409 peer error codes over TLS while keeping 400 invalid_request for 1.6.0 fallback", async () => {
    const ip = Object.values(networkInterfaces()).flat().find(v => v?.family === "IPv4" && !v.internal)?.address;
    if (!ip) return;
    const dir = await makeTempDir("taro-b1-peer-");
    const certs = await desktopTls(dir, [ip]);
    const tls = { key: await readFile(certs.key), cert: await readFile(certs.cert) };
    const ca = certs.certificateAuthority;
    const authority = makeEd25519(), sender = makeEd25519();

    let replyStatus = 403;
    let replyBody: Record<string, unknown> = { error: "workspace_host_admission_required" };
    const srv = createServer(tls, (req, res) => {
      const u = new URL(req.url!, `https://${ip}`);
      if (u.pathname === "/api/tls-identity") {
        const nonce = u.searchParams.get("nonce")!;
        const certificateSha256 = createHash("sha256").update(((req.socket as TLSSocket).getCertificate() as PeerCertificate).raw).digest("hex");
        const proof = { v: 1 as const, type: "tls.identity" as const, publicKey: authority.publicKey, nonce, certificateSha256 };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...proof, signature: sign(null, Buffer.from(tlsIdentityProof(proof)), authority.privateKey).toString("base64") }));
        return;
      }
      res.writeHead(replyStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify(replyBody));
    });
    openServers.push(srv);
    await new Promise<void>(resolve => srv.listen(0, ip, resolve));
    const url = `https://${ip}:${(srv.address() as { port: number }).port}`;

    const host: NetworkHost = {
      publicKey: authority.publicKey, name: "Authority", state: "active", revoked: false,
      routes: [{ name: "Direct", url, certificateAuthority: ca }],
    };
    const genesisNonce = randomBytes(32).toString("base64url");
    const netId = `net_${hashSecret(networkGenesisText(authority.publicKey, genesisNonce))}`;
    const makeReq = () => {
      const request: NetworkPeerRequest = {
        v: 1, networkId: netId, publicKey: sender.publicKey, nonce: randomBytes(32).toString("base64url"),
        expiresAt: Date.now() + 30_000,
        host: { publicKey: sender.publicKey, name: "Member", routes: [{ name: "Direct", url, certificateAuthority: ca }] },
        devices: [], revoked: [],
      };
      return { request, signature: sign(null, Buffer.from(networkPeerProof(request)), sender.privateKey).toString("base64") };
    };

    await expect(exchangeNetworkPeer(host, makeReq())).rejects.toMatchObject({ code: "workspace_host_admission_required", status: 403 });

    replyStatus = 409; replyBody = { error: "network_host_state_changed" };
    await expect(exchangeNetworkPeer(host, makeReq())).rejects.toMatchObject({ code: "network_host_state_changed", status: 409 });

    replyStatus = 400; replyBody = { error: "network_noncanonical" };
    await expect(exchangeNetworkPeer(host, makeReq())).rejects.toMatchObject({ code: "network_noncanonical", status: 400 });

    replyStatus = 400; replyBody = { error: "invalid_request" };
    await expect(exchangeNetworkPeer(host, makeReq())).rejects.toMatchObject({ code: "network_peer_rejected", status: 400 });
  });

  it("surfaces syncError when requested, stops endlessly retrying a 403-rejected pending commit, and filters paused workspaceSharing peers (B1 & R6)", async () => {
    const dirA = await makeTempDir("taro-b1-a-"), dirB = await makeTempDir("taro-b1-b-");
    let now = Date.now();
    let exchangeCalls = 0;
    let hubA!: HubServer, hubB!: HubServer;
    hubA = await HubServer.start({ stateDir: dirA, host: "127.0.0.1" });
    openHubs.push(hubA);
    hubB = await HubServer.start({
      stateDir: dirB,
      host: "127.0.0.1",
      networkExchange: async (_host, req) => {
        exchangeCalls++;
        return hubA.network.peer(req, "127.0.0.1");
      },
    });
    openHubs.push(hubB);
    Reflect.set(hubA.network, "now", () => now);
    Reflect.set(hubB.network, "now", () => now);

    const ownerA = await enrollDevice(hubA, "ctrl_a", true);
    const ownerB = await enrollDevice(hubB, "ctrl_b", true);

    const mutate = async (hub: HubServer, actor: typeof ownerA, command: Record<string, unknown>) => {
      const stmt = await hub.auth.prepareDeviceAction({ operation: "network", target: hashSecret(networkCanonical(command)) }, actor.token, actor.session);
      return hub.network.command(command, actor.session, { nonce: stmt.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt)), actor.privateKey).toString("base64") });
    };

    const created = await mutate(hubA, ownerA, { operation: "create", name: "Net" });
    const manifest = created.membership!.manifest;
    const { proposal } = await mutate(hubB, ownerB, {
      operation: "propose", networkId: manifest.id, authorityKey: manifest.authorityKey,
      seenManifestHash: hashSecret(networkCanonical(manifest)),
    });
    const admitted = await mutate(hubA, ownerA, { operation: "admit", proposal: proposal! });

    // Let B join while networkExchange temporarily fails with network unavailability, then advance clock past proposal expiry!
    const origExchange = Reflect.get(hubB.network, "options").exchange;
    Reflect.get(hubB.network, "options").exchange = async () => { throw new Error("offline"); };
    await expect(mutate(hubB, ownerB, { operation: "join", membership: admitted.membership!, nonce: proposal!.proposal.nonce })).rejects.toThrow("offline");
    Reflect.get(hubB.network, "options").exchange = origExchange;
    exchangeCalls = 0;
    now += 10 * 60_000;

    await hubB.network.tick();
    expect(exchangeCalls).toBe(1);

    // Subsequent ticks do NOT keep hammering A with a 403-rejected expired commit!
    await hubB.network.tick();
    expect(exchangeCalls).toBe(1);

    // Default view omits syncError (1.6.0 strict schema safe); includeSyncError exposes network_commit_invalid!
    const plainView = await hubB.network.view();
    expect(plainView.syncError).toBeUndefined();
    const diagView: NetworkView = await hubB.network.view(undefined, { includeSyncError: true });
    expect(diagView.sync).toBe("waiting");
    expect(diagView.syncError).toBe("network_commit_invalid");

    // R6: Verify HubServer dispatch.remote.networkPeers excludes hosts with workspaceSharing: false!
    const wsCreated = await mutate(hubA, ownerA, { operation: "leave", networkId: manifest.id, expectedState: "active" })
      .then(() => mutate(hubA, ownerA, { operation: "create-workspace", name: "WS", shareHost: false }));
    expect(wsCreated.view.host.workspaceSharing).toBe(false);
    expect(await hubA.dispatch.remote!.networkPeers()).toEqual([]);
  });
});

describe("C5, C8, C9 & Windows launcher path regressions", () => {
  it("classifies Cloudflare routes as relays in racePairingCandidates (C5)", async () => {
    const cf: Route = { name: "Cloudflare", url: "https://cf-tunnel.example.com" };
    const lan: Route = { name: "Direct", url: "https://192.168.1.20:8443", certificateAuthority: "A".repeat(120) };

    await expect(
      racePairingCandidates([cf], { probe: async () => { throw new Error("unreachable"); } }),
    ).rejects.toMatchObject({ kind: "relay-failed" } satisfies Partial<PairingCandidateRaceError>);

    // Direct route arriving within tie grace beats an instant Cloudflare relay reply.
    const winner = await racePairingCandidates([lan, cf], {
      directTieGraceMs: 50,
      probe: (route) => new Promise(resolve => {
        setTimeout(() => resolve({ route, publicKey: "KEY", supportsInvites: true }), route.name === "Cloudflare" ? 2 : 12);
      }),
    });
    expect(winner.route.url).toBe(lan.url);
  });

  it("enforces identical device provenance checks across App, CLI and Hub (C8)", async () => {
    const auth = makeEd25519(), dev = makeEd25519();
    const genesis = randomBytes(32).toString("base64url");
    const id = `net_${hashSecret(networkGenesisText(auth.publicKey, genesis))}`;
    const validMemberId = `pm_${createHash("sha256").update(networkMemberText(auth.publicKey, "dev_1", 1)).digest("base64url")}`;
    const build = (memberId: string): SignedNetworkManifest => {
      const manifest: NetworkManifest = {
        v: 2, id, name: "Net", authorityKey: auth.publicKey, genesisNonce: genesis, revision: 1,
        hosts: [{ publicKey: auth.publicKey, name: "Coord", routes: [], state: "active", revoked: false, protocol: 2 }],
        devices: [{
          id: "dev_1", publicKey: dev.publicKey, host: auth.publicKey, name: "Phone", platform: "ios",
          memberId, originHost: auth.publicKey, attestedBy: auth.publicKey, scope: "network", revoked: false,
        }],
        revokedMembers: [], blockedBindings: [],
      };
      return { manifest, signature: sign(null, Buffer.from(networkManifestProof(manifest)), auth.privateKey).toString("base64") };
    };

    const valid = build(validMemberId);
    expect(verifyNetworkMembership(valid).manifest.id).toBe(id);
    expect(verifyCliNetworkMembership(valid).manifest.id).toBe(id);

    const forged = build("forged_member_id");
    expect(() => verifyNetworkMembership(forged)).toThrow("network_membership_invalid");
    expect(() => verifyCliNetworkMembership(forged)).toThrow("network_membership_invalid");
  });

  it("reports a clear v3 rejoin message on CLI network reinstate and resolves windowsHostLauncherPath in source and dist layouts (C9)", async () => {
    const root = path.resolve("fixture-checkout");
    const expected = path.join(root, "bin", "tarobot-host-launcher.exe");
    for (const rel of ["src/host-cli/windows-state-admission.ts", "dist/src/host-cli/windows-state-admission.js"]) {
      expect(windowsHostLauncherPath(pathToFileURL(path.join(root, rel)))).toBe(expected);
    }

    const dir = await makeTempDir("taro-c9-");
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await runHostCli(["init", "--name", "V3 Coord", "--state-dir", dir, "--json"]);
    const hub = await HubServer.start({ stateDir: dir });
    openHubs.push(hub);
    const closeControl = await startHubControl(dir, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
      { enrollController: controller => hub.enrollLocalController(controller) });
    try {
      (await LocalHostClient.connect(dir, { enroll: true })).close();
      await runHostCli(["network", "create-workspace", "--name", "V3 Workspace", "--state-dir", dir, "--json"]);
      await expect(
        runHostCli(["network", "reinstate", makeEd25519().publicKey, "--yes", "--state-dir", dir, "--json"]),
      ).rejects.toThrow("工作室网络无需单独允许恢复");

      // R7: /api/devices marks all enrolled local controllers with scope: "host"
      const localDevices = await hub.store.devices("owner");
      expect(localDevices.every(d => d.scope === "host")).toBe(true);
    } finally {
      await closeControl();
      spy.mockRestore();
    }
  });

  it("guides v2 singleton coordinators to use network leave --yes when running network dissolve (C9)", async () => {
    const dir = await makeTempDir("taro-c9-v2-");
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await runHostCli(["init", "--name", "V2 Coord", "--state-dir", dir, "--json"]);
    const hub = await HubServer.start({ stateDir: dir });
    openHubs.push(hub);
    const closeControl = await startHubControl(dir, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
      { enrollController: controller => hub.enrollLocalController(controller) });
    try {
      (await LocalHostClient.connect(dir, { enroll: true })).close();
      await runHostCli(["network", "create", "--name", "Legacy V2 Net", "--state-dir", dir, "--json"]);
      await expect(
        runHostCli(["network", "dissolve", "--yes", "--state-dir", dir, "--json"]),
      ).rejects.toThrow("tarobird network leave --yes");
    } finally {
      await closeControl();
      spy.mockRestore();
    }
  });
});
