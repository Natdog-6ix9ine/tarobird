import { createHash, createPublicKey, sign, verify, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { deviceActionProofText, deviceActionStatementSchema, type DeviceAction } from "../src/client-protocol/device-actions.js";
import { networkCanonical, networkManifestProof, signedWorkspaceRouteChallengeSchema, signedWorkspaceRouteSchema, workspaceDissolutionProof, WORKSPACE_ROUTE_ATTEST_PATH, WORKSPACE_ROUTE_CHALLENGE_PATH, WORKSPACE_SHARING_CAPABILITY, type NetworkCommandResult, type NetworkView, type SignedNetworkManifest, type SignedNetworkPeerRequest } from "../src/client-protocol/private-network.js";
import type { PushPayload } from "../src/client-protocol/push.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import type { HubAvatars } from "../src/hub/avatars.js";
import { desktopTls } from "../src/hub/desktop-tls.js";
import { BotMessages, messageHostId } from "../src/hub/bot-messages.js";
import type { SignedBotPassport } from "../src/client-protocol/bot-messages.js";
import { HubServer } from "../src/hub/server.js";
import { bootstrapTrusted, deviceFields, loginFor, pairingRequestId, testDevice, type TestDevice } from "./helpers/pairing-invite.js";

let directory: string, hub: HubServer, ca: string, clockOffset: number;
const pushOrigin = "https://push.example.invalid";
const pushed: PushPayload[] = [];
beforeEach(async () => {
  clockOffset = 0;
  pushed.length = 0;
  const fetchOriginal = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(input).startsWith(`${pushOrigin}/`)) return fetchOriginal(input, init);
    pushed.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 200 });
  });
  const realNow = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
  directory = await mkdtemp(path.join(os.tmpdir(), "workspace-invitation-"));
  const address = "127.0.0.1", tls = await desktopTls(directory, [address]);
  ca = new X509Certificate(Buffer.from(tls.certificateAuthority, "base64")).toString();
  hub = await HubServer.start({ stateDir: directory, host: address, tls: { key: await readFile(tls.key), cert: await readFile(tls.cert) }, push: { unifiedpush: { origins: [pushOrigin] } } });
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await hub?.close(); await rm(directory, { recursive: true, force: true }); });

async function http<T = Record<string, unknown>>(route: string, body?: unknown, token?: string, target: Pick<HubServer, "url"> = hub, method = body === undefined ? "GET" : "POST", headers?: Record<string, string>) {
  return new Promise<{ status: number; body: T }>((resolve, reject) => {
    const data = Buffer.isBuffer(body) ? body : body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const endpoint = new URL(route, target.url);
    const req = request(endpoint, { ca, rejectUnauthorized: true, method,
      checkServerIdentity: (_hostname, certificate) => checkServerIdentity(endpoint.hostname, certificate),
      headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => { try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.end(data);
  });
}

function connectWorkspace(device: TestDevice, target = hub) {
  const socket = new WebSocket(target.url.replace(/^https:/, "wss:") + "/ws", { ca });
  const nonce = pairingRequestId();
  const frames: Record<string, unknown>[] = [];
  const send = (frame: object) => socket.send(JSON.stringify({ v: 1, ...frame }));
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("open", () => send({ type: "hello", deviceId: device.deviceId, nonce, protocolVersions: [1], capabilities: [WORKSPACE_SHARING_CAPABILITY], cursors: {} }));
    socket.on("message", data => {
      const frame = JSON.parse(data.toString());
      frames.push(frame);
      if (frame.type === "challenge") send({ type: "auth", signature: sign(null, deviceProof(device.deviceId, frame.nonce, nonce), device.privateKey).toString("base64") });
      if (frame.type === "ready") resolve(frame);
      if (frame.type === "error") reject(new Error(frame.code));
    });
  });
  const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  return { ready, closed, send, frames, close: () => socket.close() };
}

async function proof(device: TestDevice, token: string, action: DeviceAction, target = hub) {
  const challenge = await http("/api/devices/challenge", action, token, target);
  expect(challenge.status).toBe(200);
  const statement = deviceActionStatementSchema.parse(challenge.body);
  return { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), device.privateKey).toString("base64") };
}

it("lets the coordinator and enrolled devices invite and approve members", async () => {
  const controller = testDevice("local_controller"), legacy = testDevice("legacy_owner"), firstPhone = testDevice("first_phone", "First phone"), secondPhone = testDevice("second_phone", "Second phone");
  firstPhone.platform = "ios"; secondPhone.platform = "android";
  await hub.enrollLocalController(deviceFields(controller));
  await bootstrapTrusted(hub.auth, deviceFields(legacy));
  const { token: local } = await loginFor(hub.auth, controller), { token: other } = await loginFor(hub.auth, legacy);
  const command = { operation: "create-workspace", name: "Family workshop" };
  const action = { operation: "network" as const, target: hashSecret(networkCanonical(command)) };
  expect((await http("/api/network/manage", { command, proof: await proof(legacy, other, action) }, other)).status).toBe(403);
  const created = await http<{ membership: SignedNetworkManifest }>("/api/network/manage", { command, proof: await proof(controller, local, action) }, local);
  expect(created.status).toBe(200);
  const manifest = created.body.membership.manifest;
  expect(manifest).toMatchObject({ v: 3, name: "Family workshop", authorityKey: hub.auth.publicKey });
  const workspace = { networkId: manifest.id, networkName: manifest.name, authorityKey: manifest.authorityKey };
  const issue = (token: string) => http<{ invite: string }>("/api/devices/invites", { requestId: pairingRequestId(), workspace }, token);
  expect((await issue(other)).status).toBe(403);

  async function enroll(phone: TestDevice, issuer: TestDevice, token: string, checkInvalidApprovals = false, nonIssuer?: string) {
    const invitation = await issue(token);
    expect(invitation.status).toBe(201);
    const request = { ...deviceFields(phone), requestId: pairingRequestId(), invite: invitation.body.invite };
    expect((await http("/api/pair", { ...request, workspace: { ...workspace, networkId: `net_${"0".repeat(64)}` } })).status).toBe(403);
    expect((await http("/api/pair", request)).status).toBe(403);
    const paired = await http<{ code: string }>("/api/pair", { ...request, workspace });
    expect(paired.status).toBe(201);
    expect(paired.body).toMatchObject({ code: expect.stringMatching(/^\d{8}$/), workspace });
    expect((await http("/api/pair", { ...request, deviceId: "other_device", workspace })).status).toBe(409);
    const code = paired.body.code;
    expect((await http("/api/devices/pairing-review", { code }, other)).status).toBe(403);
    const review = await http<{ targetDigest: string }>("/api/devices/pairing-review", { code }, token);
    expect(review.status).toBe(200);
    expect(review.body).toMatchObject({ workspace, deviceId: phone.deviceId, name: phone.name, publicKey: phone.publicKey, platform: phone.platform });
    const approve = { operation: "approve" as const, target: code };
    if (nonIssuer) {
      expect((await http("/api/devices/pairing-review", { code }, nonIssuer)).body).toEqual({ error: "workspace_pairing_inviter_required" });
      expect((await http("/api/devices/challenge", approve, nonIssuer)).body).toEqual({ error: "workspace_pairing_inviter_required" });
      expect((await http<{ deviceId: string }[]>("/api/devices/pending", undefined, nonIssuer)).body).not.toContainEqual(expect.objectContaining({ deviceId: phone.deviceId }));
      expect((await http<{ deviceId: string }[]>("/api/devices/pending", undefined, token)).body).toContainEqual(expect.objectContaining({ deviceId: phone.deviceId }));
    }
    if (checkInvalidApprovals) {
      expect((await http("/api/devices/approve", { code, proof: await proof(issuer, token, approve) }, token)).status).toBe(403);
      expect((await http("/api/devices/approve", { code, targetDigest: "0".repeat(64), proof: await proof(issuer, token, approve) }, token)).status).toBe(403);
    }
    const approval = { code, targetDigest: review.body.targetDigest, proof: await proof(issuer, token, approve) };
    expect((await http("/api/devices/approve", approval, token)).body).toEqual({ deviceId: phone.deviceId });
    expect((await http("/api/devices/approve", approval, token)).status).toBe(403);
    return (await loginFor(hub.auth, phone)).token;
  }

  const phone = await enroll(firstPhone, controller, local, true);
  expect((await http("/api/network/workspace-routes", undefined, local)).status).toBe(200);
  expect((await issue(other)).status).toBe(403);
  const second = await enroll(secondPhone, firstPhone, phone, false, local);
  const current = await http<{ membership: SignedNetworkManifest }>("/api/network", undefined, phone);
  const signed = current.body.membership;
  expect(current.status).toBe(200);
  expect(verify(null, Buffer.from(networkManifestProof(signed.manifest)), createPublicKey({ key: Buffer.from(workspace.authorityKey, "base64"), format: "der", type: "spki" }), Buffer.from(signed.signature, "base64"))).toBe(true);
  expect(signed.manifest.devices).toEqual(expect.arrayContaining([firstPhone, secondPhone].map(device => expect.objectContaining({ id: device.deviceId, publicKey: device.publicKey,
    scope: "network", workspaceInvite: true, host: workspace.authorityKey, originHost: workspace.authorityKey }))));
  expect(signed.manifest.hosts).toHaveLength(1);
  expect(signed.manifest.devices.some(device => device.id === legacy.deviceId)).toBe(false);

  const claimant = testDevice("claimant"), claim = { ...deviceFields(claimant), requestId: pairingRequestId(), workspace };
  const unused = await issue(second);
  expect(unused.status).toBe(201);
  const pause = { operation: "set-workspace-sharing", networkId: workspace.networkId, enabled: false };
  expect((await http("/api/network/manage", { command: pause, proof: await proof(controller, local,
    { operation: "network", target: hashSecret(networkCanonical(pause)) }) }, local)).status).toBe(200);
  expect((await http<Array<{ id: string }>>("/api/devices", undefined, phone)).body)
    .toContainEqual(expect.objectContaining({ id: secondPhone.deviceId }));
  expect((await http("/api/devices/rename", { deviceId: secondPhone.deviceId, name: "Updated phone" }, phone, hub, "PATCH")).status).toBe(200);
  expect((await http("/api/conversations", undefined, phone)).status).toBe(403);
  const actionToRevoke = { operation: "revoke" as const, target: secondPhone.deviceId };
  expect((await http("/api/devices/revoke", { deviceId: secondPhone.deviceId, proof: await proof(firstPhone, phone, actionToRevoke) }, phone)).status).toBe(200);
  expect((await issue(second)).status).toBe(401);
  expect((await http("/api/pair", { ...claim, invite: unused.body.invite })).status).toBe(403);

  const available = await issue(phone), expiresUnclaimed = await issue(phone);
  const submitted = await http<{ code: string }>("/api/pair", { ...claim, invite: available.body.invite });
  expect(submitted.status).toBe(201);
  expect(await http("/api/pair", claim)).toEqual(submitted);
  clockOffset += 5 * 60_000 + 1_000;
  expect((await http("/api/devices/pairing-review", { code: submitted.body.code }, phone)).body).toEqual({ error: "pairing_expired_or_invalid" });
  expect((await http("/api/pair", { ...deviceFields(testDevice("expired")), requestId: pairingRequestId(), workspace, invite: expiresUnclaimed.body.invite })).body).toEqual({ error: "pairing_invite_expired" });
});

it("allows an enrolled phone to dissolve a singleton workspace and returns a signed receipt", async () => {
  const controller = testDevice("dissolve_controller"), phone = testDevice("dissolve_phone");
  await hub.enrollLocalController(deviceFields(controller));
  const { token: local } = await loginFor(hub.auth, controller);
  const create = { operation: "create-workspace", name: "Family workshop", shareHost: false };
  const created = await http<{ membership: SignedNetworkManifest }>("/api/network/manage", {
    command: create, proof: await proof(controller, local, { operation: "network", target: hashSecret(networkCanonical(create)) }),
  }, local);
  expect(created.status).toBe(200);
  const { id: networkId, name: networkName, authorityKey } = created.body.membership.manifest;
  const workspace = { networkId, networkName, authorityKey };
  const { body: { invite } } = await http<{ invite: string }>("/api/devices/invites", { requestId: pairingRequestId(), workspace }, local);
  const { body: { code } } = await http<{ code: string }>("/api/pair", { ...deviceFields(phone), requestId: pairingRequestId(), workspace, invite });
  const { body: { targetDigest } } = await http<{ targetDigest: string }>("/api/devices/pairing-review", { code }, local);
  expect((await http("/api/devices/approve", { code, targetDigest, proof: await proof(controller, local, { operation: "approve", target: code }) }, local)).status).toBe(200);
  const { token } = await loginFor(hub.auth, phone);
  const command = { operation: "dissolve-workspace", networkId };
  const action = await proof(phone, token, { operation: "network", target: hashSecret(networkCanonical(command)) });
  const dissolved = await http<NetworkCommandResult>("/api/network/manage", { command, proof: action }, token);
  expect(dissolved.status).toBe(200);
  expect(dissolved.body.view).toMatchObject({ sync: "standalone" });
  expect(dissolved.body.view.membership).toBeUndefined();
  const receipt = dissolved.body.dissolution!;
  expect(receipt.dissolution).toEqual({ networkId, authorityKey, nonce: action.nonce });
  expect(verify(null, Buffer.from(workspaceDissolutionProof(receipt.dissolution)),
    createPublicKey({ key: Buffer.from(authorityKey, "base64"), format: "der", type: "spki" }),
    Buffer.from(receipt.signature, "base64"))).toBe(true);
  expect((await http("/api/network", undefined, token)).status).toBe(401);
  expect((await http<NetworkView>("/api/network", undefined, local)).body.sync).toBe("standalone");
});

it("pauses and resumes a coordinator without tearing down local work or invitation access", async () => {
  const controller = testDevice("unshared_controller"), phone = testDevice("unshared_phone");
  phone.platform = "ios";
  await hub.enrollLocalController(deviceFields(controller));
  const { token: local } = await loginFor(hub.auth, controller);
  const command = { operation: "create-workspace", name: "Family workshop" };
  const signed = await proof(controller, local, { operation: "network", target: hashSecret(networkCanonical(command)) });
  const created = await http<{ membership: SignedNetworkManifest }>("/api/network/manage", { command, proof: signed }, local);
  expect(created.status).toBe(200);
  const { id: networkId, name: networkName, authorityKey, hosts } = created.body.membership.manifest;
  expect(hosts).toEqual([expect.objectContaining({ publicKey: authorityKey, state: "active", workspaceSharing: true })]);
  const workspace = { networkId, networkName, authorityKey };
  const invite = await http<{ invite: string }>("/api/devices/invites", { requestId: pairingRequestId(), workspace }, local);
  const { body: { code } } = await http<{ code: string }>("/api/pair", { ...deviceFields(phone), requestId: pairingRequestId(), workspace, invite: invite.body.invite });
  const { body: { targetDigest } } = await http<{ targetDigest: string }>("/api/devices/pairing-review", { code }, local);
  expect((await http("/api/devices/approve", { code, targetDigest, proof: await proof(controller, local, { operation: "approve", target: code }) }, local)).status).toBe(200);
  const { token } = await loginFor(hub.auth, phone);
  expect((await http("/api/conversations", undefined, token)).status).toBe(200);
  const original = connectWorkspace(phone), localSocket = connectWorkspace(controller);
  expect(await original.ready).toMatchObject({ sessionToken: expect.any(String) });
  await localSocket.ready;
  for (const [id, bearer] of [["remote", token], ["local", local]]) {
    expect((await http("/api/notifications", { enabled: true }, bearer, hub, "PUT")).status).toBe(200);
    expect((await http("/api/push", { provider: "unifiedpush", endpoint: `${pushOrigin}/delivery_${id}_fixture` }, bearer, hub, "PUT")).status).toBe(200);
  }
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('fixture','Fixture',?)", [hashSecret("workspace_fixture")]);
  const chat = await hub.store.createConversation("owner", ["fixture"], "Workshop", "sharing_fixture");
  const publish = (text: string) => hub.store.publishBotMessage("fixture", { conversationId: chat.id, blocks: [{ type: "text", text }] });
  await publish("Before pause");
  const bytes = Buffer.from("workspace upload fixture");
  const upload = { conversationId: chat.id, mime: "text/plain", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const chunk = (await http<{ id: string }>("/api/uploads", { ...upload, name: "chunk.txt" }, token)).body.id;
  const complete = (await http<{ id: string }>("/api/uploads", { ...upload, name: "complete.txt" }, token)).body.id;
  expect((await http(`/api/uploads/${complete}/0`, bytes, token, hub, "PUT")).status).toBe(200);
  const share = async (enabled: boolean, actor = controller, currentToken = local) => {
    const command = { operation: "set-workspace-sharing", networkId, enabled };
    return http<{ view: { membership: SignedNetworkManifest } }>("/api/network/manage", {
      command, proof: await proof(actor, currentToken, { operation: "network", target: hashSecret(networkCanonical(command)) }),
    }, currentToken);
  };
  expect((await share(false, phone, token)).status).toBe(403);
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; }), released = new Promise<void>(resolve => { release = resolve; });
  const devices = hub.store.devices.bind(hub.store);
  vi.spyOn(hub.store, "devices").mockImplementationOnce(async (...args) => {
    const snapshot = await devices(...args); entered(); await released; return snapshot;
  });
  const inFlight = http("/api/devices", undefined, token);
  await reading;
  const avatarReady = Promise.withResolvers<void>(), chunkReady = Promise.withResolvers<void>(), completeReady = Promise.withResolvers<void>();
  const avatars = (hub as unknown as { readonly avatars: HubAvatars }).avatars;
  const setAvatar = avatars.set.bind(avatars), commit = hub.store.db.transaction.bind(hub.store.db);
  // Hold each write after the HTTP authorization and body read. Uploads wait
  // after staging their disk data, with the database queue free to change sharing.
  vi.spyOn(avatars, "set").mockImplementationOnce(async (...args) => { avatarReady.resolve(); await released; return setAvatar(...args); });
  const stagedWrites = new Map([[path.join(hub.attachments.directory, `${chunk}.0.chunk.tmp`), chunkReady],
    [path.join(hub.attachments.directory, `${complete}.blob.tmp`), completeReady]]);
  vi.spyOn(hub.store.db, "transaction").mockImplementation(async operation => {
    for (const [file, ready] of stagedWrites) if (existsSync(file)) {
      stagedWrites.delete(file);
      ready.resolve();
      await released;
      break;
    }
    return commit(operation);
  });
  const avatarWrite = http("/api/avatars/bot/fixture", { expectedRevision: 0, dataUrl: null }, token, hub, "PUT");
  await avatarReady.promise;
  const chunkWrite = http(`/api/uploads/${chunk}/0`, bytes, token, hub, "PUT");
  await chunkReady.promise;
  const completeWrite = http(`/api/uploads/${complete}/complete`, undefined, token, hub, "POST");
  await completeReady.promise;
  const previewReady = Promise.withResolvers<void>();
  vi.spyOn(hub.linkPreviews, "read").mockImplementationOnce(async url => {
    previewReady.resolve();
    await released;
    return { url, status: "ready", title: "Fixture", siteName: "Example", image: { mime: "image/png", body: bytes } };
  });
  const preview = http("/api/link-preview", { conversationId: chat.id, url: "https://example.com/workspace" }, token);
  await previewReady.promise;
  try {
    const paused = await share(false);
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect(paused.body.view.membership.manifest.hosts).toEqual([expect.objectContaining({ publicKey: authorityKey, state: "active", workspaceSharing: false })]);
    await original.closed;
    const restricted = connectWorkspace(phone);
    expect(await restricted.ready).toMatchObject({ workspaceControl: true, bots: [], conversations: [], avatars: [] });
    expect((await http("/api/conversations", undefined, local)).status).toBe(200);
    expect((await http("/api/conversations", undefined, token)).status).toBe(403);
    expect((await http("/api/network", undefined, token)).status).toBe(200);
    expect((await http("/api/devices/invites", { requestId: pairingRequestId(), workspace }, token)).status).toBe(201);
    expect((await http("/api/devices/invites", { requestId: pairingRequestId() }, token)).status).toBe(403);
    const whilePaused = await publish("While paused");
    clockOffset += 2000;
    await vi.waitFor(() => expect(pushed.some(payload => payload.messageId === whilePaused.id)).toBe(true));
    expect(pushed).toHaveLength(2);
    // This item is still too young to be delivered. Resume must discard it for
    // the phone even if the push worker never picked it up during the pause.
    await publish("Queued while paused");
    expect((await share(true)).status).toBe(200);
    await restricted.closed;
    localSocket.send({ type: "ping" });
    await vi.waitFor(() => expect(localSocket.frames.some(frame => frame.type === "pong")).toBe(true));
  } finally { release(); }
  expect((await inFlight).status).toBe(200);
  for (const result of await Promise.all([avatarWrite, chunkWrite, completeWrite, preview])) {
    expect(result).toEqual({ status: 403, body: { error: "workspace_host_not_sharing" } });
  }
  expect((await http("/api/avatars", undefined, local)).body).toEqual([]);
  expect((await http(`/api/uploads/${chunk}`, undefined, local)).body).toMatchObject({ chunks: [], complete: false });
  expect((await http(`/api/uploads/${complete}`, undefined, local)).body).toMatchObject({ chunks: [0], complete: false });
  expect(await readdir(hub.attachments.directory)).toEqual([`${complete}.0.chunk`]);
  expect((await http("/api/conversations", undefined, token)).status).toBe(200);
  const resumed = await publish("After resume");
  clockOffset += 2000;
  await vi.waitFor(() => expect(pushed.filter(payload => payload.messageId === resumed.id)).toHaveLength(2));
  expect(pushed).toHaveLength(5);
});

it("redeems a direct invitation once, without creating an approval request", async () => {
  const controller = testDevice("controller"), phone = testDevice("phone"), second = testDevice("second_phone");
  phone.platform = "ios";
  await hub.enrollLocalController(deviceFields(controller));
  const { token } = await loginFor(hub.auth, controller);
  const command = { operation: "create-workspace", name: "Test network" };
  const creation = await http<{ membership: SignedNetworkManifest }>("/api/network/manage", {
    command, proof: await proof(controller, token, { operation: "network", target: hashSecret(networkCanonical(command)) }),
  }, token);
  expect(creation.status).toBe(200);
  const { id: networkId, name: networkName, authorityKey } = creation.body.membership.manifest;
  const workspace = { networkId, networkName, authorityKey };
  const issue = () => http<{ id: string; invite: string }>("/api/devices/invites", { requestId: pairingRequestId(), workspace, directJoin: true }, token);
  const issued = await issue();
  expect(issued.body).toMatchObject({ directJoin: true });
  const claim = { ...deviceFields(phone), requestId: pairingRequestId(), workspace, directJoin: true };
  const receipt = { status: 201, body: { joined: true, hubPublicKey: authorityKey, workspace } };
  expect(await http("/api/pair", { ...claim, invite: issued.body.invite })).toEqual(receipt);
  expect(await http("/api/pair", claim)).toEqual(receipt);
  expect((await http("/api/pair", { ...claim, ...deviceFields(second), invite: issued.body.invite })).status).toBe(409);
  expect((await http("/api/devices/pending", undefined, token)).body).toEqual([]);
  const { token: phoneToken } = await loginFor(hub.auth, phone);
  const directory = await http<{ membership: SignedNetworkManifest }>("/api/network", undefined, phoneToken);
  expect(directory.body.membership.manifest.devices.filter(device => device.id === phone.deviceId)).toMatchObject([{ workspaceInvite: true, revoked: false }]);
  expect((await http("/api/devices/revoke", { deviceId: phone.deviceId,
    proof: await proof(controller, token, { operation: "revoke", target: phone.deviceId }) }, token)).status).toBe(200);
  expect((await http("/api/pair", claim)).body).toEqual({ error: "device_revoked" });
  const closed = await issue();
  expect((await http("/api/devices/invites/revoke", { id: closed.body.id }, token)).status).toBe(200);
  expect((await http("/api/pair", { ...claim, ...deviceFields(second), invite: closed.body.invite })).status).toBe(403);
});

it.each(["with enrollment", "after enrollment", "self-service"])("admits the exact desktop Host %s and requires a signed commit before sharing is active", async mode => {
  const controller = testDevice("workspace_controller"), desktop = testDevice("joining_desktop"),
    localDesktop = testDevice("joining_local_controller"), impersonator = testDevice("platform_impersonator");
  desktop.platform = "windows"; impersonator.platform = "windows";
  await hub.enrollLocalController(deviceFields(controller));
  const { token: local } = await loginFor(hub.auth, controller);
  const manage = <T = Record<string, unknown>>(actor: TestDevice, token: string, command: object, target = hub) =>
    proof(actor, token, { operation: "network", target: hashSecret(networkCanonical(command)) }, target)
      .then(proof => http<T>("/api/network/manage", { command, proof }, token, target));
  const create = await manage<{ membership: SignedNetworkManifest }>(controller, local, { operation: "create-workspace", name: "Family workshop" });
  const { id: networkId, name: networkName, authorityKey } = create.body.membership.manifest;
  const workspace = { networkId, networkName, authorityKey };
  const tls = await desktopTls(directory, ["127.0.0.1"]);
  let loseReply = true, reachable = true, exchangeFailure: unknown, holdResume: (() => Promise<void>) | undefined;
  const listener = { key: await readFile(tls.key), cert: await readFile(tls.cert) };
  const startMember = () => HubServer.start({ stateDir: path.join(directory, "joining"), host: "127.0.0.1", tls: listener,
    networkExchange: async (_target, signed) => {
      if (!reachable) throw new Error("test_coordinator_offline");
      const response = await http<SignedNetworkManifest>("/api/network/peer", signed);
      if (response.status !== 200) { exchangeFailure = response.body; throw new Error("test_peer_rejected"); }
      if (loseReply) { loseReply = false; throw new Error("test_lost_commit_receipt"); }
      if (signed.request.workspaceSharing?.enabled) await holdResume?.();
      return response.body;
    } });
  let member = await startMember();
  try {
    await member.enrollLocalController(deviceFields(localDesktop));
    await bootstrapTrusted(member.auth, deviceFields(impersonator));
    const { token: memberLocal } = await loginFor(member.auth, localDesktop), { token: spoofed } = await loginFor(member.auth, impersonator);
    expect((await manage(localDesktop, memberLocal, { operation: "routes", networkId: "", routes: [{ name: "VPS", url: "https://workstation.example.invalid" }] }, member)).status).toBe(200);
    const { body: { invite } } = await http<{ invite: string }>("/api/devices/invites", { requestId: pairingRequestId(), workspace }, local);
    const requestId = pairingRequestId(), approveCode = async (code: string, targetDigest: string) => http("/api/devices/approve", {
      code, targetDigest, proof: await proof(controller, local, { operation: "approve", target: code }),
    }, local);
    let enrolledDevice: string | undefined;
    if (mode !== "with enrollment") {
      const deviceOnly = await http<{ code: string }>("/api/pair", { ...deviceFields(desktop), requestId: pairingRequestId(), workspace, invite });
      const reviewed = await http<{ targetDigest: string }>("/api/devices/pairing-review", { code: deviceOnly.body.code }, local);
      expect((await approveCode(deviceOnly.body.code, reviewed.body.targetDigest)).status).toBe(200);
      enrolledDevice = (await loginFor(hub.auth, desktop)).token;
      const view = await http<{ membership: SignedNetworkManifest }>("/api/network", undefined, enrolledDevice);
      expect(view.body.membership.manifest.hosts).toHaveLength(1);
    }
    const command = { operation: "propose-workspace", networkId, authorityKey,
      sharing: { workspaceName: networkName, deviceId: desktop.deviceId, deviceKey: desktop.publicKey, requestId } };
    expect((await manage(impersonator, spoofed, command, member)).status).toBe(403);
    const prepared = await manage<{ proposal: { proposal: { nonce: string } } }>(localDesktop, memberLocal, command, member);
    expect(prepared.status).toBe(200);
    const { proposal } = prepared.body;
    const claim = { ...deviceFields(desktop), requestId, workspace, invite, sharing: proposal };
    if (!enrolledDevice) expect((await http("/api/pair", { ...claim, deviceId: "changed_review_device" })).status).toBe(403);
    const requestLater = () => http<{ code: string }>("/api/network/workspace/sharing-request", { workspace, sharing: proposal }, enrolledDevice);
    if (mode === "after enrollment") {
      const run = hub.store.db.run.bind(hub.store.db), exec = hub.store.db.exec.bind(hub.store.db);
      let failCommit = false;
      const runSpy = vi.spyOn(hub.store.db, "run").mockImplementation(async (sql, params) => {
        const result = await run(sql, params);
        if (sql.startsWith("INSERT INTO workspace_pairing_requests")) failCommit = true;
        return result;
      });
      const execSpy = vi.spyOn(hub.store.db, "exec").mockImplementation(async sql => {
        if (failCommit && sql === "COMMIT") throw new Error("fixture_commit_failed");
        return exec(sql);
      });
      try { expect((await requestLater()).status).toBe(500); }
      finally { runSpy.mockRestore(); execSpy.mockRestore(); }
    }
    if (mode === "self-service") {
      const admit = (token?: string, sharing = proposal) => http("/api/network/workspace/sharing-admit", { workspace, sharing }, token);
      expect((await admit()).status).toBe(401);
      expect((await admit(local)).status).toBe(403);
      expect((await admit(enrolledDevice, { ...proposal, proposal: { ...proposal.proposal, nonce: pairingRequestId() } })).status).toBe(403);
      expect((await admit(enrolledDevice)).status).toBe(200);
    } else {
      const requested = enrolledDevice ? await requestLater() : await http<{ code: string }>("/api/pair", claim);
      expect(requested.status).toBe(201);
      const { code } = requested.body;
      if (enrolledDevice) {
        const retries = await Promise.all([requestLater(), requestLater()]);
        expect(retries.map(result => result.body.code)).toEqual([code, code]);
      } else expect((await http("/api/pair", { ...claim, sharing: undefined })).status).toBe(409);
      const reviewer = enrolledDevice ?? local;
      const review = await http<{ targetDigest: string }>("/api/devices/pairing-review", { code }, reviewer);
      expect(review.body).toMatchObject({ deviceId: desktop.deviceId, workspace, sharing: { proposal: { host: { publicKey: member.auth.publicKey } } } });
      const approve = { operation: "approve" as const, target: code };
      expect((await http("/api/devices/approve", { code, targetDigest: "0".repeat(64), proof: await proof(enrolledDevice ? desktop : controller, reviewer, approve) }, reviewer)).status).toBe(403);
      expect((await http("/api/devices/approve", { code, targetDigest: review.body.targetDigest, proof: await proof(enrolledDevice ? desktop : controller, reviewer, approve) }, reviewer)).status).toBe(200);
    }
    const { token: workspaceDevice } = await loginFor(hub.auth, desktop);
    const fetched = await http<{ membership: SignedNetworkManifest }>("/api/network", undefined, workspaceDevice);
    const pending = expect.objectContaining({ publicKey: member.auth.publicKey, state: "pending", workspaceSharing: false });
    expect(fetched.body.membership.manifest.hosts).toContainEqual(pending);
    const join = { operation: "join-workspace", membership: fetched.body.membership, nonce: proposal.proposal.nonce };
    expect((await manage(impersonator, spoofed, join, member)).status).toBe(403);
    expect((await manage(localDesktop, memberLocal, { ...join, nonce: pairingRequestId() }, member)).status).toBe(403);
    expect((await manage(localDesktop, memberLocal, join, member)).status).toBe(500);
    expect((await http("/api/conversations", undefined, spoofed, member)).status).toBe(403);
    expect((await http<{ host: { state: string } }>("/api/network", undefined, memberLocal, member)).body.host.state).toBe("pending");
    const joined = await manage<{ membership: SignedNetworkManifest }>(localDesktop, memberLocal, join, member);
    expect(joined.status, JSON.stringify({ exchangeFailure, result: joined.body })).toBe(200);
    expect(joined.body.membership.manifest.hosts).toContainEqual(expect.objectContaining({ publicKey: member.auth.publicKey, state: "active", workspaceSharing: true }));
    const retried = await manage<{ membership: SignedNetworkManifest }>(localDesktop, memberLocal, join, member);
    expect(retried.body.membership).toEqual(joined.body.membership);
    if (mode === "self-service") {
      const coordinatorView = await http<NetworkView>("/api/network", undefined, local);
      expect(coordinatorView.body.membership).toEqual(joined.body.membership);
      await member.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('shared_fixture','Shared Bot',?)", [hashSecret("shared_fixture")]);
      const derived = testDevice("self_share_derived");
      const attested = await manage<{ membership: SignedNetworkManifest }>(desktop, workspaceDevice, {
        operation: "attest", networkId, expectedAdmissionNonce: proposal.proposal.nonce,
        device: { id: derived.deviceId, name: derived.name, platform: derived.platform, publicKey: derived.publicKey, host: member.auth.publicKey },
      });
      expect(attested.status).toBe(200);
      await member.network.enroll(attested.body.membership);
      const remote = connectWorkspace(derived, member);
      try { expect((await remote.ready).bots).toContainEqual(expect.objectContaining({ id: "shared_fixture", name: "Shared Bot" })); }
      finally { remote.close(); await remote.closed; }
    }
    if (mode === "after enrollment") {
      const memberKey = member.auth.publicKey;
      const share = (enabled: boolean, token: string) => manage<NetworkCommandResult>(localDesktop, token, { operation: "set-workspace-sharing", networkId, enabled }, member);
      const published = async () => (await http<NetworkView>("/api/network", undefined, local)).body.membership?.manifest.hosts.find(host => host.publicKey === memberKey);
      expect((await http("/api/conversations", undefined, spoofed, member)).status).toBe(200);
      reachable = false;
      const paused = await share(false, memberLocal);
      expect(paused.body.view).toMatchObject({ workspaceSharingPending: "pause", host: { workspaceSharing: false } });
      expect(await published()).toMatchObject({ state: "active", workspaceSharing: true });
      expect((await http("/api/conversations", undefined, spoofed, member)).status).toBe(403);
      expect((await http("/api/conversations", undefined, memberLocal, member)).status).toBe(200);

      await member.close(); member = await startMember();
      const { token: restartedLocal } = await loginFor(member.auth, localDesktop), { token: restartedRemote } = await loginFor(member.auth, impersonator);
      expect(member.auth.publicKey).toBe(memberKey);
      expect((await http<NetworkView>("/api/network", undefined, restartedLocal, member)).body).toMatchObject({ workspaceSharingPending: "pause", host: { workspaceSharing: false } });
      expect((await http("/api/conversations", undefined, restartedRemote, member)).status).toBe(403);

      reachable = true;
      const synchronized = await share(false, restartedLocal);
      expect(synchronized.body.view.workspaceSharingPending).toBeUndefined();
      expect(await published()).toMatchObject({ state: "active", workspaceSharing: false });
      let entered!: () => void, release!: () => void;
      const holding = new Promise<void>(resolve => { entered = resolve; }), released = new Promise<void>(resolve => { release = resolve; });
      holdResume = async () => { entered(); await released; };
      const resume = share(true, restartedLocal);
      try {
        await Promise.race([holding, resume.then(result => { throw new Error(`Resume returned before a signed receipt: ${JSON.stringify(result.body)}`); })]);
        expect((await http<NetworkView>("/api/network", undefined, restartedLocal, member)).body).toMatchObject({ workspaceSharingPending: "resume", host: { workspaceSharing: false } });
        expect((await http("/api/conversations", undefined, restartedRemote, member)).status).toBe(403);
      } finally { release(); }
      expect((await resume).body.view).toMatchObject({ host: { workspaceSharing: true } });
      expect(await published()).toMatchObject({ state: "active", workspaceSharing: true });
      expect((await http("/api/conversations", undefined, restartedRemote, member)).status).toBe(200);
    }
  } finally {
    await member.close();
  }
});

it("retires a removed desktop's grants and accepts one reviewed rejoin while a phone stays enrolled", async () => {
  const controller = testDevice("remove_controller"), phone = testDevice("unaffected_phone");
  const oldDevice = testDevice("original_desktop"), recovered = testDevice("recovered_desktop");
  const memberController = testDevice("recovered_local_controller"), formerClient = testDevice("old_member_session");
  phone.platform = "ios"; oldDevice.platform = "windows"; recovered.platform = "windows";
  await hub.enrollLocalController(deviceFields(controller));
  const { token: local } = await loginFor(hub.auth, controller);
  const manage = <T = NetworkCommandResult>(actor: TestDevice, token: string, command: object, target = hub) =>
    proof(actor, token, { operation: "network", target: hashSecret(networkCanonical(command)) }, target)
      .then(proof => http<T>("/api/network/manage", { command, proof }, token, target));
  const created = await manage(controller, local, { operation: "create-workspace", name: "Workshop" });
  const { id: networkId, name: networkName, authorityKey } = created.body.membership!.manifest;
  const workspace = { networkId, networkName, authorityKey };
  const issue = async (token: string) => {
    const reply = await http<{ invite: string }>("/api/devices/invites", { requestId: pairingRequestId(), workspace }, token);
    expect(reply.status).toBe(201);
    return reply.body.invite;
  };
  async function approve(request: { status: number; body: { code: string } }, actor: TestDevice, token: string) {
    expect(request.status).toBe(201);
    const { code } = request.body;
    const review = await http<{ targetDigest: string }>("/api/devices/pairing-review", { code }, token);
    expect(review.status).toBe(200);
    const action = { operation: "approve" as const, target: code };
    const reply = await http("/api/devices/approve", { code, targetDigest: review.body.targetDigest, proof: await proof(actor, token, action) }, token);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  }
  await approve(await http("/api/pair", { ...deviceFields(phone), requestId: pairingRequestId(), workspace, invite: await issue(local) }), controller, local);
  const { token: phoneToken } = await loginFor(hub.auth, phone);
  const alternateAddress = Object.values(os.networkInterfaces()).flat().find(item => item?.family === "IPv4" && !item.internal)?.address;
  const tls = await desktopTls(directory, ["127.0.0.1", ...(alternateAddress ? [alternateAddress] : [])]);
  const memberTls = { key: await readFile(tls.key), cert: await readFile(tls.cert) };
  let online = true, loseReceipt = false;
  let originalPeer: SignedNetworkPeerRequest | undefined;
  const member = await HubServer.start({ stateDir: path.join(directory, "recovering"), host: "127.0.0.1", tls: memberTls,
    tlsListeners: alternateAddress ? [{ host: alternateAddress, port: 0, tls: memberTls, exposure: "public" }] : undefined,
    networkExchange: async (_target, request) => {
      if (!online) throw new Error("test_coordinator_offline");
      const response = await http<SignedNetworkManifest>("/api/network/peer", request);
      if (response.status !== 200) throw new Error(JSON.stringify(response.body));
      if (request.request.commit && !originalPeer) originalPeer = request;
      if (request.request.commit && loseReceipt) { loseReceipt = false; throw new Error("test_lost_commit_receipt"); }
      return response.body;
    },
  });
  try {
    const memberKey = member.auth.publicKey;
    await member.enrollLocalController(deviceFields(memberController));
    await bootstrapTrusted(member.auth, deviceFields(formerClient));
    const { token: memberLocal } = await loginFor(member.auth, memberController);
    const { token: oldMemberAccess } = await loginFor(member.auth, formerClient);
    expect((await manage(memberController, memberLocal, { operation: "routes", networkId: "", routes: [{ name: "VPS", url: "https://workstation.example.invalid" }] }, member)).status).toBe(200);
    const propose = async (device: TestDevice, invite: string) => {
      const requestId = pairingRequestId();
      const reply = await manage(memberController, memberLocal, { operation: "propose-workspace", networkId, authorityKey,
        sharing: { workspaceName: networkName, deviceId: device.deviceId, deviceKey: device.publicKey, requestId },
      }, member);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      return { ...deviceFields(device), requestId, workspace, invite, sharing: reply.body.proposal! };
    };
    const getDirectory = (token: string) => http<{ membership: SignedNetworkManifest }>("/api/network", undefined, token);
    const removal = (expectedAdmissionNonce: string, actor = phone, token = phoneToken) =>
      manage(actor, token, { operation: "remove", networkId, publicKey: memberKey, expectedState: "active", expectedAdmissionNonce });
    const accept = (membership: SignedNetworkManifest, nonce: string) => manage(memberController, memberLocal, { operation: "join-workspace", membership, nonce }, member);
    const localClaim = await propose(controller, await issue(local));
    const unapprovable = await http("/api/network/workspace/sharing-request", { workspace, sharing: localClaim.sharing }, local);
    expect(unapprovable).toEqual({ status: 403, body: { error: "workspace_device_revoked" } });
    const firstClaim = await propose(oldDevice, await issue(phoneToken));
    const waitingApproval = await http<{ code: string }>("/api/pair", firstClaim);
    expect(waitingApproval.status).toBe(201);
    const pendingView = await http<Record<string, unknown>>("/api/network?pendingHostApproval=1", undefined, phoneToken);
    expect(pendingView.body).toMatchObject({ workspacePendingHostApproval: true });
    const unfilteredView = await http<Record<string, unknown>>("/api/network", undefined, phoneToken);
    expect(unfilteredView.body).not.toHaveProperty("workspacePendingHostApproval");
    const blockedDissolution = await manage<Record<string, unknown>>(phone, phoneToken, { operation: "dissolve-workspace", networkId });
    expect(blockedDissolution).toEqual({ status: 409, body: { error: "workspace_pending_host_approval" } });
    const blockedLeave = await manage<Record<string, unknown>>(controller, local, { operation: "leave", networkId, expectedState: "active" });
    expect(blockedLeave).toEqual(blockedDissolution);
    await approve(waitingApproval, phone, phoneToken);
    const { token: oldDeviceToken } = await loginFor(hub.auth, oldDevice);
    const first = (await getDirectory(oldDeviceToken)).body.membership;
    const firstNonce = firstClaim.sharing.proposal.nonce;
    const firstJoin = await accept(first, firstNonce);
    expect(firstJoin.status, JSON.stringify(firstJoin.body)).toBe(200);
    const url = "https://workstation.example.invalid";
    const receipt = await http("/api/network/workspace-route-proof", { networkId, url }, memberLocal, member);
    expect(receipt.status).toBe(200);
    const beforeEdit = (await getDirectory(phoneToken)).body.membership;
    const edit = { operation: "edit-workspace-route", networkId, host: memberKey, revision: beforeEdit.manifest.revision, add: receipt.body };
    expect((await manage(phone, phoneToken, { ...edit, host: authorityKey })).status).toBe(403);
    const published = await manage(phone, phoneToken, edit);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.view.membership!.manifest.hosts.find(host => host.publicKey === memberKey)?.workspaceRouteEdits?.routes).toEqual([{ name: "VPS", url }]);
    expect((await manage(phone, phoneToken, edit)).status).toBe(409);
    const wrongAddress = `https://unpublished-workstation.example.invalid:${new URL(member.url).port}`;
    const rejected = await http(WORKSPACE_ROUTE_CHALLENGE_PATH, { networkId, host: memberKey, url: wrongAddress }, phoneToken);
    expect(rejected.status).toBe(200);
    expect((await http(WORKSPACE_ROUTE_ATTEST_PATH, rejected.body, undefined, member, "POST", { Host: new URL(wrongAddress).host })).status).toBe(403);
    const candidate = member.urls.find(url => new URL(url).hostname === alternateAddress);
    if (alternateAddress) {
      expect(candidate).toBeDefined();
      const offered = await http(WORKSPACE_ROUTE_CHALLENGE_PATH, { networkId, host: memberKey, url: candidate }, phoneToken);
      expect(offered.status).toBe(200);
      const challenge = signedWorkspaceRouteChallengeSchema.parse(offered.body);
      expect((await http(WORKSPACE_ROUTE_ATTEST_PATH, challenge, undefined, member)).status).toBe(403);
      const target = { url: candidate! };
      const tampered = { ...challenge, signature: Buffer.alloc(64).toString("base64") };
      expect((await http(WORKSPACE_ROUTE_ATTEST_PATH, tampered, undefined, target)).status).toBe(403);
      expect((await http(WORKSPACE_ROUTE_ATTEST_PATH, challenge, undefined, target, "POST",
        { Origin: "https://app.example.invalid", Cookie: "session=fixture" })).status).toBe(403);
      expect((await http(WORKSPACE_ROUTE_ATTEST_PATH, challenge, undefined, target, "POST",
        { Origin: "https://app.example.invalid", Authorization: "Bearer fixture" })).status).toBe(403);
      const verified = await http(WORKSPACE_ROUTE_ATTEST_PATH, challenge, undefined, target, "POST", { Origin: "https://app.example.invalid" });
      expect(verified.status).toBe(200);
      const alternate = signedWorkspaceRouteSchema.parse(verified.body);
      const extended = await manage(phone, phoneToken, { ...edit, revision: published.body.view.membership!.manifest.revision, add: alternate });
      expect(extended.status, JSON.stringify(extended.body)).toBe(200);
      expect(extended.body.view.membership!.manifest.hosts.find(host => host.publicKey === memberKey)?.workspaceRouteEdits?.routes)
        .toContainEqual({ name: "Direct", url: candidate, certificateAuthority: tls.certificateAuthority });
    }
    expect((await manage(phone, phoneToken, { operation: "dissolve-workspace", networkId })).status).toBe(409);
    const visitor = testDevice("offline_revocation_visitor");
    await approve(await http("/api/pair", { ...deviceFields(visitor), requestId: pairingRequestId(), workspace, invite: await issue(phoneToken) }), phone, phoneToken);
    const { token: visitorToken } = await loginFor(hub.auth, visitor);
    const derived = testDevice("offline_visitor_on_member");
    const attested = await manage(visitor, visitorToken, { operation: "attest", networkId, expectedAdmissionNonce: firstNonce,
      device: { id: derived.deviceId, name: derived.name, platform: derived.platform, host: memberKey, publicKey: derived.publicKey } });
    expect(attested.status).toBe(200);
    await member.network.enroll(attested.body.membership);
    const { token: derivedToken } = await loginFor(member.auth, derived);
    const visitorSocket = connectWorkspace(derived, member);
    await visitorSocket.ready;
    online = false;
    const revoke = { operation: "revoke" as const, target: visitor.deviceId };
    expect((await http("/api/devices/revoke", { deviceId: visitor.deviceId, proof: await proof(phone, phoneToken, revoke) }, phoneToken)).status).toBe(200);
    await hub.network.tick();
    expect((await http<NetworkView>("/api/network", undefined, phoneToken)).body.workspaceRevocationPending).toEqual([memberKey]);
    await member.network.tick();
    expect((await http("/api/conversations", undefined, derivedToken, member)).status).toBe(200);
    online = true;
    await member.network.tick();
    await visitorSocket.closed;
    expect((await http("/api/conversations", undefined, derivedToken, member)).status).toBe(401);
    await member.network.tick();
    expect((await http<NetworkView>("/api/network", undefined, phoneToken)).body.workspaceRevocationPending).toBeUndefined();
    expect((await http("/api/conversations", undefined, oldMemberAccess, member)).status).toBe(200);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('receiver','Receiver',?)", [hashSecret("receiver_fixture")]);
    await member.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('sender','Sender',?)", [hashSecret("sender_fixture")]);
    const target = await hub.store.createConversation("owner", ["receiver"], "Workshop", "removed_generation_fixture");
    const grantForMember = async () => {
      const snapshot = (await http<{ revision: string }>("/api/bot-messages/cross-host-grants", undefined, phoneToken)).body;
      const command = { operation: "cross-host-message-grants", revision: snapshot.revision, sourceHost: messageHostId(memberKey), sourceBot: "sender", changes: [{ targetBot: "receiver", allowed: true }] };
      const action = { operation: "bot-message-grant" as const, target: hashSecret(networkCanonical(command)) };
      const reply = await http("/api/bot-messages/cross-host-grants", { command, proof: await proof(phone, phoneToken, action) }, phoneToken);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    };
    let lastPassport: SignedBotPassport | undefined;
    let lastBody: unknown;
    const transmit = (signed: SignedBotPassport, body: unknown) => http<{ result?: Record<string, unknown>; error?: string }>(
      signed.passport.path, body, undefined, hub, signed.passport.method, { "X-TaroBot-Message-Passport": Buffer.from(JSON.stringify(signed)).toString("base64url") });
    const messages = new BotMessages(member.store, member.auth, member.network, member.attachments, async (_host, signed, body) => {
      lastPassport = signed; lastBody = JSON.parse(body.toString());
      const reply = await transmit(signed, lastBody);
      if (reply.status !== 200) throw new Error(reply.body.error);
      return reply.body.result;
    });
    const fromMember = (operation: string, requestId: string, data: object) =>
      messages.local({ operation, requestId, host: messageHostId(authorityKey), bot: "receiver", conversation: target.id, data }, "sender", async () => {}, true);
    await grantForMember();
    const upload = { name: "fixture.txt", size: 1, mime: "text/plain", sha256: hashSecret("a") };
    const oldUpload = await fromMember("upload", "old_upload", upload) as { id: string };
    const oldSent = await fromMember("send", "old_generation", { text: "Original generation", attachments: [] }) as { messageId: string };
    const oldPassport = lastPassport!, oldBody = lastBody;
    const oldInvite = await issue(phoneToken), lostInvite = await issue(oldDeviceToken);
    const oldLocalInvite = await http<{ invite: string }>("/api/devices/invites", { requestId: pairingRequestId() }, memberLocal, member);
    expect(oldLocalInvite.status).toBe(201);
    const oldSocket = connectWorkspace(oldDevice), phoneSocket = connectWorkspace(phone), oldMemberSocket = connectWorkspace(formerClient, member);
    await Promise.all([oldSocket.ready, phoneSocket.ready, oldMemberSocket.ready]);
    online = false;
    const removed = await removal(firstNonce);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.membership!.manifest.hosts).toContainEqual(expect.objectContaining({ publicKey: memberKey, revoked: true }));
    expect((await getDirectory(oldDeviceToken)).status).toBe(401);
    await oldSocket.closed;
    phoneSocket.send({ type: "ping" });
    await vi.waitFor(() => expect(phoneSocket.frames.some(frame => frame.type === "pong")).toBe(true));
    expect((await getDirectory(phoneToken)).status).toBe(200);
    expect((await http("/api/pair", { ...deviceFields(testDevice("old_invite_claim")), requestId: pairingRequestId(), workspace, invite: lostInvite })).status).toBe(403);
    const staleClaim = await propose(recovered, oldInvite);
    expect((await http("/api/pair", staleClaim)).status).toBe(403);
    const secondClaim = { ...staleClaim, invite: await issue(phoneToken) };
    await approve(await http("/api/pair", secondClaim), phone, phoneToken);
    const { token: recoveredToken } = await loginFor(hub.auth, recovered);
    const pending = (await getDirectory(recoveredToken)).body.membership;
    const secondNonce = secondClaim.sharing.proposal.nonce;
    expect(secondNonce).not.toBe(firstNonce);
    expect((await http("/api/network/enroll", pending, undefined, member)).status).toBe(403);
    online = true; loseReceipt = true;
    const lost = await accept(pending, secondNonce);
    expect(lost.status, JSON.stringify(lost.body)).toBe(500);
    const retried = await accept(pending, secondNonce);
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body.view.host).toMatchObject({ publicKey: memberKey, state: "active", revoked: false, workspaceSharing: true,
      workspaceAdmission: { nonce: secondNonce, deviceId: recovered.deviceId, deviceKey: recovered.publicKey } });
    await oldMemberSocket.closed;
    expect((await http("/api/conversations", undefined, oldMemberAccess, member)).status).toBe(401);
    expect((await http("/api/conversations", undefined, memberLocal, member)).status).toBe(200);
    expect((await http("/api/pair", { ...deviceFields(testDevice("stale_local_invitation")), requestId: pairingRequestId(), invite: oldLocalInvite.body.invite }, undefined, member)).status).toBe(403);
    expect((await getDirectory(phoneToken)).status).toBe(200);
    expect((await getDirectory(oldDeviceToken)).status).toBe(401);
    expect((await removal(firstNonce)).status).toBe(409);
    expect((await http("/api/network/enroll", firstJoin.body.membership!, undefined, member)).status).toBe(409);
    const stalePeer = await http<SignedNetworkManifest>("/api/network/peer", originalPeer);
    expect(stalePeer.status).toBe(200);
    expect(stalePeer.body.manifest.hosts).toContainEqual(expect.objectContaining({ publicKey: memberKey, revoked: true,
      workspaceAdmission: expect.objectContaining({ nonce: firstNonce }) }));
    expect(stalePeer.body.manifest.revision).toBeLessThan(retried.body.membership!.manifest.revision);
    await expect(fromMember("list", "after_rejoin", {})).rejects.toThrow("bot_message_not_authorized_or_revoked");
    await grantForMember();
    expect((await transmit(oldPassport, oldBody)).status).toBe(403);
    await expect(fromMember("send", "old_generation", { text: "Original generation", attachments: [] })).rejects.toThrow("bot_message_request_conflict");
    await expect(fromMember("wait", "wait_old_generation", { messageId: oldSent.messageId })).rejects.toThrow("bot_message_reply_forbidden");
    const freshUpload = await fromMember("upload", "fresh_upload", upload) as { id: string };
    expect(freshUpload.id).not.toBe(oldUpload.id);
    await expect(fromMember("complete", "finish_old_upload", { uploadId: oldUpload.id })).rejects.toThrow("bot_message_upload_forbidden");
    const fresh = await fromMember("send", "new_generation", { text: "Current generation", attachments: [] }) as { messageId: string };
    await expect(fromMember("wait", "wait_new_generation", { messageId: fresh.messageId })).resolves.toMatchObject({ messageId: fresh.messageId });
    const removedAgain = await removal(secondNonce);
    expect(removedAgain.status, JSON.stringify(removedAgain.body)).toBe(200);
    await member.network.tick();
    const accessOnlyDesktop = testDevice("access_only_rejoined_desktop");
    accessOnlyDesktop.platform = "windows";
    await approve(await http("/api/pair", { ...deviceFields(accessOnlyDesktop), requestId: pairingRequestId(), workspace, invite: await issue(phoneToken) }), phone, phoneToken);
    const { token: accessOnlyToken } = await loginFor(hub.auth, accessOnlyDesktop);
    const selfShareClaim = await propose(accessOnlyDesktop, await issue(phoneToken));
    expect((await http("/api/network/workspace/sharing-admit", { workspace, sharing: selfShareClaim.sharing }, recoveredToken)).status).toBe(401);
    const selfAdmitted = await http("/api/network/workspace/sharing-admit", { workspace, sharing: selfShareClaim.sharing }, accessOnlyToken);
    expect(selfAdmitted.status, JSON.stringify(selfAdmitted.body)).toBe(200);
    const pendingThird = (await getDirectory(accessOnlyToken)).body.membership;
    const thirdNonce = selfShareClaim.sharing.proposal.nonce;
    const thirdJoin = await accept(pendingThird, thirdNonce);
    expect(thirdJoin.status, JSON.stringify(thirdJoin.body)).toBe(200);
    expect(thirdJoin.body.view.host).toMatchObject({
      publicKey: memberKey,
      state: "active",
      revoked: false,
      workspaceSharing: true,
      workspaceAdmission: { nonce: thirdNonce, deviceId: accessOnlyDesktop.deviceId, deviceKey: accessOnlyDesktop.publicKey },
    });
  } finally { await member.close(); }
});
