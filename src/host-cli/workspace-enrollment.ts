import { createPrivateKey, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { Agent, request } from "node:https";
import path from "node:path";
import { z } from "zod";
import { MAX_WORKSPACE_PAIRING_LINK_LENGTH, pairResponseSchema, pairingInviteTokenSchema, sameWorkspacePairingScope, workspacePairingPayloadSchema } from "../client-protocol/pairing-invites.js";
import { MAX_NETWORK_BYTES, WORKSPACE_REJOIN_CAPABILITY, WORKSPACE_SHARING_CAPABILITY, WORKSPACE_SHARING_REQUEST_PATH, networkViewSchema, signedNetworkProposalSchema, type SignedNetworkProposal } from "../client-protocol/private-network.js";
import { orderedRoutes, type Route } from "../client-protocol/routes.js";
import { hashSecret } from "../hub/auth.js";
import { certificateAuthority } from "../hub/network-peer.js";
import { observePeerCertificate, peerPin, peerTlsOptions, type PeerTls } from "../hub/peer-tls.js";
import { JsonStore } from "../state/json-store.js";
import { withFileMutex } from "../state/file-mutex.js";
import { authenticateHost, HostCliError } from "./client.js";
import { HostNetwork, verifyCliNetworkMembership } from "./network-cli.js";

const enrollmentSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  deviceId: z.string(), publicKey: z.string(), privateKey: z.string(), requestId: z.string(),
  name: z.string(), initialSharing: z.boolean(), sharing: signedNetworkProposalSchema.optional(),
  followup: signedNetworkProposalSchema.optional(),
}).strict();

function workspaceLink(raw: unknown) {
  const { link } = z.object({ link: z.string().max(MAX_WORKSPACE_PAIRING_LINK_LENGTH) }).parse(typeof raw === "string" ? { link: raw } : raw);
  const url = new URL(link);
  if (url.protocol !== "tarocub:" || url.hostname !== "pair" || url.pathname || url.hash || url.username || url.password || url.port
    || [...url.searchParams.keys()].some(key => key !== "data" && key !== "invite")
    || url.searchParams.getAll("data").length !== 1 || url.searchParams.getAll("invite").length !== 1) throw new HostCliError("workspace_invitation_invalid");
  return { payload: workspacePairingPayloadSchema.parse(JSON.parse(url.searchParams.get("data")!)), invitation: pairingInviteTokenSchema.parse(url.searchParams.get("invite")) };
}

function workspaceHttp(route: Route, endpoint: string, tls: PeerTls, body?: object, token?: string): Promise<unknown> {
  const payload = body ? Buffer.from(JSON.stringify(body)) : undefined;
  return new Promise((resolve, reject) => {
    const req = request(new URL(endpoint, route.url), { method: payload ? "POST" : "GET", agent: false,
      ca: certificateAuthority(route), rejectUnauthorized: true, ...peerTlsOptions(tls), signal: AbortSignal.timeout(5_000),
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
          if (response.statusCode !== 200 && response.statusCode !== 201)
            throw new HostCliError(typeof value?.error === "string" ? value.error : "workspace_request_failed", response.statusCode);
          resolve(value);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

export async function workspaceEnrollment(network: HostNetwork, directory: string, rawLink: unknown,
  operation: "connect-workspace" | "share-workspace" | "activate-workspace", options: { shareHost: boolean; name: string }) {
  const { payload, invitation } = workspaceLink(rawLink), workspace = payload.workspace;
  // A retry of one invitation keeps its device key. A fresh invitation must
  // never submit the device or pending approval from an earlier enrollment.
  const file = path.join(directory, "cli", "workspace-devices", `${hashSecret(JSON.stringify([workspace.networkId, invitation]))}.json`);
  return withFileMutex(file, async () => {
    const store = new JsonStore<z.infer<typeof enrollmentSchema> | null>(file, value => enrollmentSchema.parse(value));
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
    const routes = await Promise.allSettled(orderedRoutes(payload.routes).map(async route => ({
      route, pin: (await peerPin(workspace.authorityKey, route, (endpoint, tls) => workspaceHttp(route, endpoint, tls))).pin,
    })));
    let available = routes.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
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
    if (operation === "connect-workspace" && enrolled.sharing?.proposal.v === 2 && enrolled.sharing.proposal.admissionKey) {
      const compatible = await Promise.allSettled(available.map(async candidate => {
        z.object({ workspaceRejoin: z.literal(1) }).parse(await workspaceHttp(candidate.route, "/health", { pin: candidate.pin }));
        return candidate;
      }));
      available = compatible.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      if (!available.length) throw new HostCliError("workspace_sharing_upgrade_required");
    }
    let failed: unknown;
    for (const { route, pin } of available) {
      try {
        if (operation === "connect-workspace") {
          const raw = await workspaceHttp(route, "/api/pair", { pin }, { deviceId: enrolled.deviceId, publicKey: enrolled.publicKey,
            name: enrolled.name, platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "web",
            requestId: enrolled.requestId, workspace, invite: invitation, ...(enrolled.sharing ? { sharing: enrolled.sharing } : {}) });
          return checkedReceipt(raw, enrolled.sharing, unavailable);
        }
        const key = createPrivateKey({ key: Buffer.from(enrolled.privateKey, "base64"), format: "der", type: "pkcs8" });
        const agent = new Agent({ ca: certificateAuthority(route), rejectUnauthorized: true, ...peerTlsOptions({ pin }) });
        const ready = await authenticateHost(route.url, enrolled.deviceId, workspace.authorityKey, key, { agent }).finally(() => agent.destroy());
        if (!ready.serverCapabilities.includes(WORKSPACE_SHARING_CAPABILITY)) throw new HostCliError("workspace_sharing_upgrade_required");
        if (operation === "share-workspace" && network.client.supports(WORKSPACE_REJOIN_CAPABILITY)
          && !ready.serverCapabilities.includes(WORKSPACE_REJOIN_CAPABILITY)) throw new HostCliError("workspace_sharing_upgrade_required");
        const currentView = networkViewSchema.parse(await workspaceHttp(route, "/api/network", { pin }, undefined, ready.sessionToken));
        const membership = verifyCliNetworkMembership(currentView.membership, workspace.authorityKey,
          { id: workspace.networkId, authorityKey: workspace.authorityKey });
        if (!membership.manifest.devices.some(item => item.workspaceInvite && !item.revoked && item.id === enrolled.deviceId && item.publicKey === enrolled.publicKey))
          throw new HostCliError("workspace_device_unverified");
        const local = membership.manifest.hosts.find(item => item.publicKey === network.client.publicKey && !item.revoked);
        if (local?.state === "active") {
          const view = await network.view();
          return { workspace, sharing: view.membership?.manifest.id === workspace.networkId && view.membership.manifest.authorityKey === workspace.authorityKey
            && view.host.workspaceAdmission?.nonce === local.workspaceAdmission?.nonce && view.host.workspaceSharing === true && view.host.state === "active" ? "active" : "pending" };
        }
        if (operation === "activate-workspace") {
          const grant = local?.workspaceAdmission;
          if (!grant || grant.deviceId !== enrolled.deviceId || grant.deviceKey !== enrolled.publicKey) return { workspace, sharing: "not-approved" };
          const result = await network.command({ operation: "join-workspace", membership, nonce: grant.nonce });
          return { workspace, sharing: result.view.host.workspaceSharing === true && result.view.host.state === "active" ? "active" : "pending" };
        }
        if (local?.state === "pending" && (local.expiresAt ?? 0) > Date.now()) return { workspace, sharing: "pending" };
        const current = await network.view();
        if (local?.state === "pending" && current.host.state === "pending" && current.membership?.manifest.id === workspace.networkId
          && current.host.proposalNonce === local.proposalNonce) {
          await network.command({ operation: "leave", networkId: workspace.networkId, expectedState: "pending" });
        }
        if (!enrolled.followup || enrolled.followup.proposal.expiresAt <= Date.now()) {
          enrolled.followup = await proposal(randomBytes(32).toString("base64url"));
          await store.write(enrolled);
        }
        const raw = await workspaceHttp(route, WORKSPACE_SHARING_REQUEST_PATH, { pin }, { workspace, sharing: enrolled.followup }, ready.sessionToken);
        return checkedReceipt(raw, enrolled.followup, false);
      } catch (error) {
        if (error instanceof HostCliError && error.status && error.status < 500) throw error;
        failed = error;
      }
    }
    throw failed ?? new HostCliError("workspace_coordinator_unreachable");
  });

  function checkedReceipt(raw: unknown, sharing: SignedNetworkProposal | undefined, unavailable: boolean) {
    const result = pairResponseSchema.parse(raw);
    if (result.hubPublicKey !== workspace.authorityKey || !sameWorkspacePairingScope(result.workspace, workspace)) throw new HostCliError("workspace_invitation_mismatch");
    return { ...result, sharing: sharing ? "awaiting-approval" : unavailable ? "unprepared" : "off" };
  }
}
