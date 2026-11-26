import { createPublicKey, sign, verify, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:https";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deviceActionProofText, deviceActionStatementSchema, type DeviceAction } from "../src/client-protocol/device-actions.js";
import { networkCanonical, networkManifestProof, type SignedNetworkManifest } from "../src/client-protocol/private-network.js";
import { hashSecret } from "../src/hub/auth.js";
import { desktopTls } from "../src/hub/desktop-tls.js";
import { HubServer } from "../src/hub/server.js";
import { bootstrapTrusted, deviceFields, loginFor, pairingRequestId, testDevice, type TestDevice } from "./helpers/pairing-invite.js";

let directory: string, hub: HubServer, ca: string, clockOffset: number;
beforeEach(async () => {
  clockOffset = 0;
  const realNow = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
  directory = await mkdtemp(path.join(os.tmpdir(), "workspace-invitation-"));
  const address = "127.0.0.1", tls = await desktopTls(directory, [address]);
  ca = new X509Certificate(Buffer.from(tls.certificateAuthority, "base64")).toString();
  hub = await HubServer.start({ stateDir: directory, host: address, tls: { key: await readFile(tls.key), cert: await readFile(tls.cert) } });
});
afterEach(async () => { vi.restoreAllMocks(); await hub?.close(); await rm(directory, { recursive: true, force: true }); });

async function http<T = Record<string, unknown>>(route: string, body?: unknown, token?: string, target = hub) {
  return new Promise<{ status: number; body: T }>((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(new URL(route, target.url), { ca, rejectUnauthorized: true, method: data ? "POST" : "GET",
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => { try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.end(data);
  });
}

async function proof(device: TestDevice, token: string, action: DeviceAction, target = hub) {
  const challenge = await http("/api/devices/challenge", action, token, target);
  expect(challenge.status).toBe(200);
  const statement = deviceActionStatementSchema.parse(challenge.body);
  return { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), device.privateKey).toString("base64") };
}

it("bootstraps a named workspace through its local controller and delegates invitation approval to the enrolled phone", async () => {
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

  async function enroll(phone: TestDevice, issuer: TestDevice, token: string) {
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
    expect((await http("/api/devices/approve", { code, proof: await proof(issuer, token, approve) }, token)).status).toBe(403);
    expect((await http("/api/devices/approve", { code, targetDigest: "0".repeat(64), proof: await proof(issuer, token, approve) }, token)).status).toBe(403);
    const approval = { code, targetDigest: review.body.targetDigest, proof: await proof(issuer, token, approve) };
    expect((await http("/api/devices/approve", approval, token)).body).toEqual({ deviceId: phone.deviceId });
    expect((await http("/api/devices/approve", approval, token)).status).toBe(403);
    return (await loginFor(hub.auth, phone)).token;
  }

  const phone = await enroll(firstPhone, controller, local);
  expect((await issue(local)).status).toBe(403);
  const second = await enroll(secondPhone, firstPhone, phone);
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

it("keeps an initially unshared coordinator available for invitations without exposing its Bot catalog", async () => {
  const controller = testDevice("unshared_controller"), phone = testDevice("unshared_phone");
  phone.platform = "ios";
  await hub.enrollLocalController(deviceFields(controller));
  const { token: local } = await loginFor(hub.auth, controller);
  const command = { operation: "create-workspace", name: "Coordinator only", shareHost: false };
  const signed = await proof(controller, local, { operation: "network", target: hashSecret(networkCanonical(command)) });
  const created = await http<{ membership: SignedNetworkManifest }>("/api/network/manage", { command, proof: signed }, local);
  expect(created.status).toBe(200);
  const { id: networkId, name: networkName, authorityKey, hosts } = created.body.membership.manifest;
  expect(hosts).toEqual([expect.objectContaining({ publicKey: authorityKey, state: "active", workspaceSharing: false })]);
  const workspace = { networkId, networkName, authorityKey };
  const invite = await http<{ invite: string }>("/api/devices/invites", { requestId: pairingRequestId(), workspace }, local);
  const { body: { code } } = await http<{ code: string }>("/api/pair", { ...deviceFields(phone), requestId: pairingRequestId(), workspace, invite: invite.body.invite });
  const { body: { targetDigest } } = await http<{ targetDigest: string }>("/api/devices/pairing-review", { code }, local);
  expect((await http("/api/devices/approve", { code, targetDigest, proof: await proof(controller, local, { operation: "approve", target: code }) }, local)).status).toBe(200);
  const { token } = await loginFor(hub.auth, phone);
  expect((await http("/api/conversations", undefined, local)).status).toBe(200);
  expect((await http("/api/conversations", undefined, token)).status).toBe(403);
  expect((await http("/api/network", undefined, token)).status).toBe(200);
  expect((await http("/api/devices/invites", { requestId: pairingRequestId(), workspace }, token)).status).toBe(201);
});

it.each(["with enrollment", "after enrollment"])("approves the exact desktop Host %s and requires a signed commit before sharing is active", async mode => {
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
  let loseReply = true, exchangeFailure: unknown;
  const member = await HubServer.start({ stateDir: path.join(directory, "joining"), host: "127.0.0.1",
    tls: { key: await readFile(tls.key), cert: await readFile(tls.cert) },
    networkExchange: async (_target, signed) => {
      const response = await http<SignedNetworkManifest>("/api/network/peer", signed);
      if (response.status !== 200) { exchangeFailure = response.body; throw new Error("test_peer_rejected"); }
      if (loseReply) { loseReply = false; throw new Error("test_lost_commit_receipt"); }
      return response.body;
    } });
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
    if (mode === "after enrollment") {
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
    const requested = enrolledDevice ? await requestLater() : await http<{ code: string }>("/api/pair", claim);
    expect(requested.status).toBe(201);
    const { code } = requested.body;
    if (enrolledDevice) expect((await requestLater()).body.code).toBe(code);
    else expect((await http("/api/pair", { ...claim, sharing: undefined })).status).toBe(409);
    const reviewer = enrolledDevice ?? local;
    const review = await http<{ targetDigest: string }>("/api/devices/pairing-review", { code }, reviewer);
    expect(review.body).toMatchObject({ deviceId: desktop.deviceId, workspace, sharing: { proposal: { host: { publicKey: member.auth.publicKey } } } });
    const approve = { operation: "approve" as const, target: code };
    expect((await http("/api/devices/approve", { code, targetDigest: "0".repeat(64), proof: await proof(enrolledDevice ? desktop : controller, reviewer, approve) }, reviewer)).status).toBe(403);
    expect((await http("/api/devices/approve", { code, targetDigest: review.body.targetDigest, proof: await proof(enrolledDevice ? desktop : controller, reviewer, approve) }, reviewer)).status).toBe(200);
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
  } finally {
    await member.close();
  }
});
