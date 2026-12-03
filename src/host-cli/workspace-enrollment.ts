import { createPrivateKey, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { Agent, request } from "node:https";
import path from "node:path";
import { z } from "zod";
import { MAX_WORKSPACE_PAIRING_LINK_LENGTH, pairResponseSchema, parsePairingLinkEnvelope, parseWorkspacePairingEnvelope, sameWorkspacePairingScope, workspaceJoinedSchema, type WorkspaceAccess, type WorkspacePairingScope } from "../client-protocol/pairing-invites.js";
import type { DeviceAction } from "../client-protocol/device-actions.js";
import { WORKSPACE_ROUTE_ATTEST_PATH, MAX_NETWORK_BYTES, WORKSPACE_SELF_SHARE_CAPABILITY, WORKSPACE_SELF_SHARE_PATH, WORKSPACE_SHARING_CAPABILITY, networkViewSchema, signedNetworkProposalSchema, type SignedNetworkProposal, type SignedNetworkManifest } from "../client-protocol/private-network.js";
import { orderedRoutes, type Route } from "../client-protocol/routes.js";
import { hashSecret } from "../hub/auth.js";
import { certificateAuthority, lookupRemoteRoute } from "../hub/network-peer.js";
import { observePeerCertificate, peerPin, peerTlsOptions, type PeerTls } from "../hub/peer-tls.js";
import { JsonStore } from "../state/json-store.js";
import { withFileMutex } from "../state/file-mutex.js";
import type { Bot } from "../hub/store.js";
import { authenticateHost, HostCliError, signHostDeviceAction } from "./client.js";
import { HostManagement } from "./management.js";
import { HostNetwork, verifyCliNetworkMembership } from "./network-cli.js";

const enrollmentSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  deviceId: z.string(), publicKey: z.string(), privateKey: z.string(), requestId: z.string(),
  name: z.string(), initialSharing: z.boolean(), sharing: signedNetworkProposalSchema.optional(),
  followup: signedNetworkProposalSchema.optional(),
}).strict();

function workspaceLink(raw: unknown) {
  try {
    const link = typeof raw === "string" ? raw : z.object({ link: z.string() }).parse(raw).link;
    return parseWorkspacePairingEnvelope(parsePairingLinkEnvelope(link));
  } catch { throw new HostCliError("workspace_invitation_invalid"); }
}

export async function readWorkspaceInvitation(file: string): Promise<unknown> {
  file = path.resolve(file);
  if (!(await lstat(file)).isFile()) throw new HostCliError("workspace_invitation_invalid");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > MAX_WORKSPACE_PAIRING_LINK_LENGTH * 2) throw new HostCliError("workspace_invitation_invalid");
    const bytes = Buffer.alloc(before.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const after = await handle.stat();
    if (read !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new HostCliError("workspace_invitation_file_changed");
    const input = bytes.subarray(0, read).toString("utf8").trim();
    return input.startsWith("{") ? JSON.parse(input) : input;
  } finally { await handle.close(); }
}

function workspaceHttp<T = unknown>(route: Route, endpoint: string, tls: PeerTls, body?: unknown, token?: string, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(new URL(endpoint, route.url), { method, agent: false,
      ca: certificateAuthority(route), rejectUnauthorized: true, ...peerTlsOptions(tls), lookup: lookupRemoteRoute, signal: AbortSignal.timeout(5_000),
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}) } }, response => {
      const error = observePeerCertificate(response, tls);
      if (error) { reject(error); response.destroy(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_NETWORK_BYTES) { reject(new HostCliError("workspace_response_too_large")); response.destroy(); }
        else chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300)
            throw new HostCliError(typeof value?.error === "string" ? value.error : "workspace_request_failed", response.statusCode);
          resolve(value);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function enrollmentStore(directory: string, networkId: string, invitation: string) {
  const file = path.join(directory, "cli", "workspace-devices", `${hashSecret(JSON.stringify([networkId, invitation]))}.json`);
  return { file, store: new JsonStore<z.infer<typeof enrollmentSchema> | null>(file, value => enrollmentSchema.parse(value)) };
}

export async function requestWorkspaceRouteAttestation(route: Route, publicKey: string, challenge: unknown) {
  const { pin } = await peerPin(publicKey, route, (endpoint, tls) => workspaceHttp(route, endpoint, tls));
  return workspaceHttp(route, WORKSPACE_ROUTE_ATTEST_PATH, { pin }, challenge);
}

async function pinnedWorkspaceRoutes(publicKey: string, input: Route[]) {
  const results = await Promise.allSettled(orderedRoutes(input).map(async route => ({
    route, pin: (await peerPin(publicKey, route, (endpoint, tls) => workspaceHttp(route, endpoint, tls))).pin,
  })));
  return results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
}

async function connectWorkspaceDevice(route: Route, pin: string | undefined, publicKey: string, device: z.infer<typeof enrollmentSchema>) {
  const key = createPrivateKey({ key: Buffer.from(device.privateKey, "base64"), format: "der", type: "pkcs8" });
  const agent = new Agent({ ca: certificateAuthority(route), rejectUnauthorized: true, ...peerTlsOptions({ pin }), lookup: lookupRemoteRoute });
  const ready = await authenticateHost(route.url, device.deviceId, publicKey, key, { agent }).finally(() => agent.destroy());
  const session = { publicKey, deviceId: device.deviceId, token: ready.sessionToken, expiresAt: ready.expiresAt };
  const request = <T = unknown>(endpoint: string, method = "GET", body?: unknown) => {
    if (Date.now() >= session.expiresAt) throw new HostCliError("session_expired");
    return workspaceHttp<T>(route, endpoint, { pin }, body, session.token, method);
  };
  return { ready, client: {
    publicKey, request,
    supports: (capability: string) => ready.serverCapabilities.includes(capability),
    bots: ready.bots.filter(bot => !bot.deletedAt) as Bot[],
    async deviceAction(action: DeviceAction, digest?: string) {
      return signHostDeviceAction(await request("/api/devices/challenge", "POST", action), action, session, key, digest);
    },
  } };
}
type WorkspaceManagement = HostManagement<Awaited<ReturnType<typeof connectWorkspaceDevice>>["client"]>;

export async function withWorkspaceManagement<T>(directory: string, file: string, use: (management: WorkspaceManagement, access: WorkspaceAccess & { workspace: WorkspacePairingScope }) => Promise<T>): Promise<T> {
  const { payload, invitation } = workspaceLink(await readWorkspaceInvitation(file)), workspace = payload.workspace;
  const { store } = enrollmentStore(directory, workspace.networkId, invitation);
  const device = await store.read(null);
  if (!device) throw new HostCliError("workspace_device_enrollment_missing");
  const routes = await pinnedWorkspaceRoutes(workspace.authorityKey, payload.routes);
  let failure: unknown;
  for (const { route, pin } of routes) {
    let link;
    try { link = await connectWorkspaceDevice(route, pin, workspace.authorityKey, device); }
    catch (error) { failure = error; continue; }
    const management = new HostManagement(link.client);
    const access = await management.workspaceAccess();
    if (!access.workspace || !sameWorkspacePairingScope(access.workspace, workspace)) throw new HostCliError("workspace_invitation_mismatch");
    return use(management, { ...access, workspace: access.workspace });
  }
  throw failure ?? new HostCliError("workspace_coordinator_unreachable");
}

export async function workspaceEnrollment(network: HostNetwork, directory: string, rawLink: unknown,
  operation: "connect-workspace" | "share-workspace" | "activate-workspace", options: { shareHost: boolean; name: string }) {
  const { payload, invitation } = workspaceLink(rawLink), workspace = payload.workspace;
  // A retry of one invitation keeps its device key. A fresh invitation must
  // never submit the device or pending approval from an earlier enrollment.
  const { file, store } = enrollmentStore(directory, workspace.networkId, invitation);
  return withFileMutex(file, async () => {
    let device = await store.read(null);
    if (!device && operation !== "connect-workspace") throw new HostCliError("workspace_device_enrollment_missing");
    if (!device) {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      device = { deviceId: `workspace_${randomUUID()}`, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"), requestId: randomBytes(32).toString("base64url"),
        name: options.name, initialSharing: options.shareHost };
      await store.write(device);
    }
    if (operation === "connect-workspace" && options.shareHost !== device.initialSharing) throw new HostCliError("workspace_enrollment_options_changed");
    const enrolled = device;
    let available = await pinnedWorkspaceRoutes(workspace.authorityKey, payload.routes);
    if (!available.length) throw new HostCliError("workspace_coordinator_unreachable");
    const proposal = async (requestId: string) => {
      const result = await network.command({ operation: "propose-workspace", networkId: workspace.networkId, authorityKey: workspace.authorityKey,
        sharing: { workspaceName: workspace.networkName, deviceId: enrolled.deviceId, deviceKey: enrolled.publicKey, requestId } });
      if (!result.proposal) throw new HostCliError("workspace_sharing_proposal_missing");
      return result.proposal;
    };
    let unavailable = false;
    if (operation === "connect-workspace" && options.shareHost && (!enrolled.sharing || enrolled.sharing.proposal.expiresAt <= Date.now())) {
      try { enrolled.sharing = await proposal(enrolled.requestId); await store.write(enrolled); }
      catch (error) {
        if (!(error instanceof HostCliError) || error.code !== "workspace_sharing_route_required") throw error;
        unavailable = true;
      }
    }
    if (operation === "connect-workspace") {
      const needsRejoin = enrolled.sharing?.proposal.v === 2 && !!enrolled.sharing.proposal.admissionKey;
      const healthy = z.object({
        ok: z.literal(true), publicKey: z.literal(workspace.authorityKey),
        pairingInvites: z.literal(1), workspaceInvitations: z.literal(1), workspaceRoutes: z.literal(1),
        workspaceRejoin: z.number().optional(),
      });
      const compatible = await Promise.allSettled(available.map(async candidate => {
        const health = healthy.parse(await workspaceHttp(candidate.route, "/health", { pin: candidate.pin }));
        if (needsRejoin && health.workspaceRejoin !== 1) throw new HostCliError("workspace_sharing_upgrade_required");
        return candidate;
      }));
      available = compatible.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      if (!available.length) throw new HostCliError(needsRejoin ? "workspace_sharing_upgrade_required" : "workspace_routes_upgrade_required");
    }
    let failed: unknown;
    for (const { route, pin } of available) {
      try {
        if (operation === "connect-workspace") {
          const raw = await workspaceHttp(route, "/api/pair", { pin }, { deviceId: enrolled.deviceId, publicKey: enrolled.publicKey,
            name: enrolled.name, platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "web",
            requestId: enrolled.requestId, workspace, invite: invitation, ...(payload.directJoin ? { directJoin: true } : {}), ...(enrolled.sharing ? { sharing: enrolled.sharing } : {}) });
          return checkedReceipt(raw, enrolled.sharing, unavailable);
        }
        const { ready, client } = await connectWorkspaceDevice(route, pin, workspace.authorityKey, enrolled);
        if (!ready.serverCapabilities.includes(WORKSPACE_SHARING_CAPABILITY)) throw new HostCliError("workspace_sharing_upgrade_required");
        const readMembership = async () => verifyCliNetworkMembership(networkViewSchema.parse(await client.request("/api/network")).membership,
          workspace.authorityKey, { id: workspace.networkId, authorityKey: workspace.authorityKey });
        const membership = await readMembership();
        if (!membership.manifest.devices.some(item => item.workspaceInvite && !item.revoked && item.id === enrolled.deviceId && item.publicKey === enrolled.publicKey))
          throw new HostCliError("workspace_device_unverified");
        const local = membership.manifest.hosts.find(item => item.publicKey === network.client.publicKey && !item.revoked);
        if (local?.state === "active") {
          const view = await network.view();
          return { workspace, sharing: view.membership?.manifest.id === workspace.networkId && view.membership.manifest.authorityKey === workspace.authorityKey
            && view.host.workspaceAdmission?.nonce === local.workspaceAdmission?.nonce && view.host.workspaceSharing === true && view.host.state === "active" ? "active" : "pending" };
        }
        const activate = async (receipt: SignedNetworkManifest, expectedNonce?: string) => {
          const grant = receipt.manifest.hosts.find(item => item.publicKey === network.client.publicKey && !item.revoked)?.workspaceAdmission;
          if (!grant || grant.deviceId !== enrolled.deviceId || grant.deviceKey !== enrolled.publicKey || expectedNonce && grant.nonce !== expectedNonce)
            return { workspace, sharing: "not-approved" };
          const result = await network.command({ operation: "join-workspace", membership: receipt, nonce: grant.nonce });
          return { workspace, sharing: result.view.host.workspaceSharing === true && result.view.host.state === "active" ? "active" : "pending" };
        };
        if (operation === "activate-workspace" || local?.state === "pending" && (local.expiresAt ?? 0) > Date.now()) return await activate(membership);
        if (!ready.serverCapabilities.includes(WORKSPACE_SELF_SHARE_CAPABILITY)) throw new HostCliError("workspace_sharing_upgrade_required");
        const current = await network.view();
        if (local?.state === "pending" && current.host.state === "pending" && current.membership?.manifest.id === workspace.networkId
          && current.host.proposalNonce === local.proposalNonce) {
          await network.command({ operation: "leave", networkId: workspace.networkId, expectedState: "pending" });
        }
        if (!enrolled.followup || enrolled.followup.proposal.expiresAt <= Date.now()) {
          enrolled.followup = await proposal(randomBytes(32).toString("base64url"));
          await store.write(enrolled);
        }
        await client.request(WORKSPACE_SELF_SHARE_PATH, "POST", { workspace, sharing: enrolled.followup });
        return await activate(await readMembership(), enrolled.followup.proposal.nonce);
      } catch (error) {
        if (error instanceof HostCliError && error.status && error.status < 500) throw error;
        failed = error;
      }
    }
    throw failed ?? new HostCliError("workspace_coordinator_unreachable");
  });

  function checkedReceipt(raw: unknown, sharing: SignedNetworkProposal | undefined, unavailable: boolean) {
    const result = payload.directJoin ? workspaceJoinedSchema.parse(raw) : pairResponseSchema.parse(raw);
    if (result.hubPublicKey !== workspace.authorityKey || !sameWorkspacePairingScope(result.workspace, workspace)) throw new HostCliError("workspace_invitation_mismatch");
    return { ...result, sharing: sharing ? payload.directJoin ? "pending" : "awaiting-approval" : unavailable ? "unprepared" : "off" };
  }
}
