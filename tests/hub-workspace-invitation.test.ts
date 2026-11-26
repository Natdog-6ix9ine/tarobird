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

async function http<T = Record<string, unknown>>(route: string, body?: unknown, token?: string) {
  return new Promise<{ status: number; body: T }>((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(new URL(route, hub.url), { ca, rejectUnauthorized: true, method: data ? "POST" : "GET",
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => { try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.end(data);
  });
}

async function proof(device: TestDevice, token: string, action: DeviceAction) {
  const challenge = await http("/api/devices/challenge", action, token);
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
