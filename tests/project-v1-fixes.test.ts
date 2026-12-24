import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceProof } from "../src/hub/auth.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { parseProjectVerdict, parseStrictSingleJsonObject } from "../src/hub/guardian-policy.js";
import {
  desktopControllerMarkerKey,
  DEVICE_CAPABILITIES_MIGRATED_KEY,
  deviceCapabilityMarkerKey,
  migrateLegacyDeviceCapabilitiesInTransaction,
  networkDeviceMarkerKey,
  readDeviceCapabilitiesInTransaction,
  resolveInteractiveDecisionDeviceInTransaction,
} from "../src/hub/local-controller.js";
import { HubServer } from "../src/hub/server.js";
import { signedDeviceAction } from "./helpers/device-actions.js";

const guard = async () => {};
let root: string;
let workspace: string;
let stateDir: string;
let hub: HubServer | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-v1-fixes-"));
  workspace = path.join(root, "work");
  stateDir = path.join(root, "host");
  await mkdir(workspace);
  vi.spyOn(BotManager.prototype, "engineAvailable").mockReturnValue(true);
  vi.spyOn(BotManager.prototype as unknown as { launch(id: string): void }, "launch").mockImplementation(() => undefined);
  vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({
    id,
    available: true,
    answered: true,
    readAt: Date.now(),
    defaultModel: "",
    defaultEffort: "",
    models: [
      { id: "", label: "default", provider: "deepseek", modelId: "deepseek-flash", efforts: [""] },
      { id: "deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: [""] },
    ],
    catalogStatus: "ready",
  }));
  await mkdir(stateDir, { recursive: true });
  const workflows = HubServer.prototype as unknown as { startAgentWorkflows?: () => void };
  if (typeof workflows.startAgentWorkflows === "function") vi.spyOn(workflows, "startAgentWorkflows").mockImplementation(() => {});
  hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
}, 30_000);

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}, 30_000);

async function pairInteractiveDevice(server: HubServer, deviceId: string, userId = "owner") {
  const keys = generateKeyPairSync("ed25519");
  const nonce = randomBytes(32).toString("base64url");
  const pair = await server.auth.pair(
    {
      deviceId,
      name: `Device ${deviceId}`,
      platform: "ios",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    },
    deviceId,
  );
  if (userId === "owner") await server.auth.approveLocalDesktop(pair.code);
  else {
    const approver = await pairInteractiveDevice(server, "paired_sponsor");
    const session = await server.auth.authorize(approver.token);
    const { proof } = await signedDeviceAction(server.url, approver.token, approver.keys.privateKey, { operation: "approve", target: pair.code });
    await server.auth.approve(pair.code, "owner", userId, session, proof);
  }
  const challenge = await server.auth.challenge(deviceId, deviceId, nonce, deviceId);
  const signature = sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64");
  const session = await server.auth.authenticate(deviceId, signature);
  return { deviceId, keys, token: session.token };
}

describe("P1c V1 security & correctness regression suite", { timeout: 30_000 }, () => {

  it.each(["owner", "member"])("P1h V6-D: signed %s phone can re-verify despite current and expired pairing receipts", async role => {
    const server = hub!;
    const { db } = server.store;
    const desktop = await pairInteractiveDevice(server, "desktop_sponsor");
    const sponsor = await server.auth.authorize(desktop.token);
    const approve = async (code: string) => {
      const { proof } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "approve", target: code });
      await server.auth.approve(code, "owner", role, sponsor, proof);
    };
    if (role === "member") await db.run("INSERT INTO users(id,name,role) VALUES('member','Member','member')");
    for (const expired of [false, true]) {
      const id = expired ? "expired_phone" : "recent_phone";
      const keys = generateKeyPairSync("ed25519");
      const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
      await approve((await server.auth.pair({ deviceId: id, name: "Phone", platform: "ios", publicKey }, id)).code);
      const canConfirm = () => resolveInteractiveDecisionDeviceInTransaction(db, id, role);
      expect(await canConfirm()).toMatchObject({ deviceId: id, role });
      if (expired) await db.run("UPDATE pairing_requests SET expires_at=1 WHERE device_id=?", [id]);
      expect(await db.get("SELECT status FROM pairing_requests WHERE device_id=?", [id])).toEqual({ status: "approved" });
      await db.serial(async () => {
        await db.run("DELETE FROM meta WHERE key IN (?,?)", [deviceCapabilityMarkerKey(id), DEVICE_CAPABILITIES_MIGRATED_KEY]);
        await migrateLegacyDeviceCapabilitiesInTransaction(db, Date.now());
      });
      const nonce = randomBytes(32).toString("base64url");
      const challenge = await server.auth.challenge(id, id, nonce, id);
      const phone = await server.auth.authenticate(id, sign(null, deviceProof(id, challenge.nonce, nonce), keys.privateKey).toString("base64"));
      expect(await canConfirm()).toBeUndefined();
      const response = await fetch(server.url + "/api/devices/decision-pairing", { method: "POST", headers: { authorization: "Bearer " + phone.token } });
      expect(response.status).toBe(200);
      const { code } = await response.json() as { code: string };
      expect(code).toMatch(/^\d{8}$/);
      expect(await canConfirm()).toBeUndefined();
      const { body } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "decision-pairing", target: code });
      const approved = await fetch(server.url + "/api/devices/decision-pairing/approve", { method: "POST",
        headers: { authorization: "Bearer " + desktop.token, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(approved.status).toBe(200);
      expect(await canConfirm()).toMatchObject({ deviceId: id, role });
      const capabilities = await readDeviceCapabilitiesInTransaction(db, (await server.store.device(id))!);
      expect(capabilities.pairing).toBe(role === "owner");
    }
  });

  it("P1i V7-G: verification is not listed or grantable as ordinary pairing", async () => {
    const server = hub!;
    const desktop = await pairInteractiveDevice(server, "sponsor");
    const phone = await pairInteractiveDevice(server, "legacy_phone");
    const { db } = server.store;
    await db.run("DELETE FROM meta WHERE key IN (?,?)", [deviceCapabilityMarkerKey(phone.deviceId), desktopControllerMarkerKey(phone.deviceId)]);
    const response = await fetch(server.url + "/api/devices/decision-pairing", { method: "POST", headers: { authorization: "Bearer " + phone.token } });
    expect(response.status).toBe(200);
    const { code } = await response.json() as { code: string };
    const headers = { authorization: "Bearer " + desktop.token, "content-type": "application/json" };
    const pending = await fetch(server.url + "/api/devices/pending", { headers });
    expect.soft(await pending.json()).toEqual([]);
    const post = async (route: string, operation: "approve" | "decision-pairing", tagged = false) => {
      const { body } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation, target: code });
      return fetch(server.url + "/api/devices/" + route, { method: "POST",
        headers: { ...headers, ...(tagged ? { "x-tarobird-bot-provenance": "1" } : {}) }, body: JSON.stringify(body) });
    };
    expect((await post("decision-pairing/approve", "decision-pairing", true)).status).toBe(403);
    expect((await post("approve", "approve", true)).status).toBe(403);
    expect((await post("decision-pairing/approve", "approve")).status).toBe(403);
    expect((await post("approve", "decision-pairing")).status).toBe(403);
    expect(await resolveInteractiveDecisionDeviceInTransaction(db, phone.deviceId, "owner")).toBeUndefined();
  });

  it("P1h V6-D/E: no live workspace request is replaced and a sponsor cannot enroll a new device with a verification code", async () => {
    const server = hub!;
    const { db } = server.store;
    const desktop = await pairInteractiveDevice(server, "sponsor");
    const phone = await pairInteractiveDevice(server, "existing_phone");
    await db.run("DELETE FROM meta WHERE key IN (?,?)", [deviceCapabilityMarkerKey(phone.deviceId), desktopControllerMarkerKey(phone.deviceId)]);
    await db.run("UPDATE pairing_requests SET status='workspace-pending' WHERE device_id=?", [phone.deviceId]);
    await db.run("INSERT INTO workspace_pairing_requests(code_hash,context_json) SELECT code_hash,'{}' FROM pairing_requests WHERE device_id=?", [phone.deviceId]);
    const response = await fetch(server.url + "/api/devices/decision-pairing", { method: "POST", headers: { authorization: "Bearer " + phone.token } });
    expect(response.status).toBe(409);
    expect(await db.get("SELECT status FROM pairing_requests JOIN workspace_pairing_requests USING(code_hash) WHERE device_id=?", [phone.deviceId])).toEqual({ status: "workspace-pending" });
    const publicKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const { code } = await server.auth.pair({ deviceId: "new_phone", name: "New phone", platform: "ios", publicKey }, "local");
    const { body } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "decision-pairing", target: code });
    const wrongPurpose = await fetch(server.url + "/api/devices/decision-pairing/approve", { method: "POST",
      headers: { authorization: "Bearer " + desktop.token, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(wrongPurpose.status).toBe(403);
    expect(await server.store.device("new_phone")).toBeUndefined();
  });

  it.each(["owner", "member"])("P1e V1-11: re-verifies a network-materialized phone after migration without trusting login alone (%s)", async role => {
    const server = hub!;
    const desktop = await pairInteractiveDevice(server, "desktop_sponsor");
    const keys = generateKeyPairSync("ed25519");
    const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const id = "materialized_phone";
    if (role === "member") await server.store.db.run("INSERT INTO users(id,name,role) VALUES('member','Member','member')");
    await server.store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen) VALUES(?,?,'Phone','ios',?,1,1)", [id, role, publicKey]);
    const canConfirm = () => resolveInteractiveDecisionDeviceInTransaction(server.store.db, id, role);
    expect(await canConfirm()).toBeUndefined();
    const nonce = randomBytes(32).toString("base64url");
    const challenge = await server.auth.challenge(id, id, nonce, "local");
    const phone = await server.auth.authenticate(id, sign(null, deviceProof(id, challenge.nonce, nonce), keys.privateKey).toString("base64"));
    expect(await canConfirm()).toBeUndefined();
    const response = await fetch(server.url + "/api/devices/decision-pairing", { method: "POST", headers: { authorization: "Bearer " + phone.token } });
    expect(response.status).toBe(200);
    const { code } = await response.json() as { code: string };
    await expect(server.auth.approve(code, "local-owner")).rejects.toThrow();
    const sponsor = await server.auth.authorize(desktop.token);
    const ordinary = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "approve", target: code });
    await expect(server.auth.approve(code, "owner", "owner", sponsor, ordinary.proof)).rejects.toMatchObject({ status: 403 });
    const { proof } = await signedDeviceAction(server.url, desktop.token, desktop.keys.privateKey, { operation: "decision-pairing", target: code });
    await server.auth.approveDecisionPairing(code, sponsor, proof, guard);
    expect(await canConfirm()).toMatchObject({ deviceId: id, role });
    await server.store.db.run("UPDATE devices SET public_key='changed' WHERE id=?", [id]);
    expect(await canConfirm()).toBeUndefined();
  });

  it("V1-02: separates pairing/controller/interactiveDecision capabilities, prevents CLI amplification, and migrates legitimate legacy devices only", async () => {
    // 1. CLI controller enrolled via enrollLocalController (custom/CLI nameSource, no nativeProof) gets controller:true, interactiveDecision:false.
    const cliKeys = generateKeyPairSync("ed25519");
    const cliPub = cliKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    await hub!.enrollLocalController({
      deviceId: "ctrl_non_native",
      name: "Headless Script Controller",
      platform: "windows",
      publicKey: cliPub,
    });
    const cliRow = (await hub!.store.device("ctrl_non_native"))!;
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, cliRow)).toMatchObject({
      pairing: true,
      controller: true,
      interactiveDecision: false,
    });

    // Authenticate as that non-interactive controller and approve a secondary device via signedDeviceAction -> must NOT grant interactiveDecision!
    const ctrlNonce = randomBytes(32).toString("base64url");
    const ctrlChal = await hub!.auth.challenge("ctrl_non_native", "ctrl_non_native", ctrlNonce, "local");
    const ctrlSession = await hub!.auth.authenticate(
      "ctrl_non_native",
      sign(null, deviceProof("ctrl_non_native", ctrlChal.nonce, ctrlNonce), cliKeys.privateKey).toString("base64"),
    );

    const childKeys = generateKeyPairSync("ed25519");
    const childPub = childKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const childPair = await hub!.auth.pair({ deviceId: "controller_enrolled_child", name: "Child", platform: "web", publicKey: childPub }, "local");
    const { body: approveBody } = await signedDeviceAction(hub!.url, ctrlSession.token, cliKeys.privateKey, {
      operation: "approve",
      target: childPair.code,
    });
    const approveRes = await fetch(`${hub!.url}/api/devices/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${ctrlSession.token}`, "content-type": "application/json" },
      body: JSON.stringify(approveBody),
    });
    expect(approveRes.status).toBe(200);
    const childRow = (await hub!.store.device("controller_enrolled_child"))!;
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, childRow)).toMatchObject({
      interactiveDecision: false,
      source: "controller-pairing",
    });

    // Offline CLI `hub devices approve` (`{ interactiveDecision: false }`) also grants interactiveDecision: false.
    const offlineKeys = generateKeyPairSync("ed25519");
    const offlinePair = await hub!.auth.pair(
      {
        deviceId: "offline_cli_child",
        name: "Offline Child",
        platform: "web",
        publicKey: offlineKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      },
      "local",
    );
    await hub!.auth.approve(offlinePair.code, "local-owner");
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, (await hub!.store.device("offline_cli_child"))!)).toMatchObject({
      interactiveDecision: false,
      source: "offline-cli",
    });

    // 2. Legacy migration: explicitly test native desktop (`nameSource: "host"`), paired phone (`network-device:v1:`),
    // non-native controller (`nameSource: "custom"`), unclassified legacy row, and mismatched key record.
    await hub!.store.db.serial(async () => {
      await hub!.store.db.run("DELETE FROM meta WHERE key=? OR key LIKE 'device-capabilities:v1:%'", [DEVICE_CAPABILITIES_MIGRATED_KEY]);
      await hub!.store.db.run(
        "INSERT INTO devices(id,user_id,name,platform,public_key,created_at,last_seen,revoked) VALUES" +
          "('leg_desktop','owner','MyPC','windows','pk_desk',1,1,0)," +
          "('leg_phone','owner','iPhone','ios','pk_phone',1,1,0)," +
          "('leg_custom_ctrl','owner','Script','linux','pk_script',1,1,0)," +
          "('leg_unknown','owner','Mystery','web','pk_mystery',1,1,0)," +
          "('leg_mismatch','owner','Mismatch','ios','pk_actual',1,1,0)",
      );
      await hub!.store.db.run("INSERT INTO meta(key,value) VALUES(?,?),(?,?),(?,?),(?,?)", [
        desktopControllerMarkerKey("leg_desktop"),
        JSON.stringify({ id: "leg_desktop", publicKey: "pk_desk", nameSource: "host" }),
        networkDeviceMarkerKey("leg_phone"),
        JSON.stringify({ id: "leg_phone", publicKey: "pk_phone" }),
        desktopControllerMarkerKey("leg_custom_ctrl"),
        JSON.stringify({ id: "leg_custom_ctrl", publicKey: "pk_script", nameSource: "custom" }),
        networkDeviceMarkerKey("leg_mismatch"),
        JSON.stringify({ id: "leg_mismatch", publicKey: "pk_different" }),
      ]);
      await migrateLegacyDeviceCapabilitiesInTransaction(hub!.store.db, 12345);
    });

    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_desktop", public_key: "pk_desk" })).toMatchObject({
      interactiveDecision: true,
      controller: true,
      source: "migrated-desktop",
    });
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_phone", public_key: "pk_phone" })).toMatchObject({
      interactiveDecision: false,
      controller: false,
      source: "migrated-network",
    });
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_custom_ctrl", public_key: "pk_script" })).toMatchObject({
      interactiveDecision: false,
      controller: true,
    });
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_unknown", public_key: "pk_mystery" })).toEqual({
      pairing: false,
      controller: false,
      interactiveDecision: false,
    });
    expect(await readDeviceCapabilitiesInTransaction(hub!.store.db, { id: "leg_mismatch", public_key: "pk_actual" })).toEqual({
      pairing: false,
      controller: false,
      interactiveDecision: false,
    });

    expect(await resolveInteractiveDecisionDeviceInTransaction(hub!.store.db, "leg_phone", "owner")).toBeUndefined();
    expect(await resolveInteractiveDecisionDeviceInTransaction(hub!.store.db, childRow.id, "owner")).toBeUndefined();
    await hub!.store.db.run("UPDATE devices SET revoked=1 WHERE id='leg_phone'");
    expect(await resolveInteractiveDecisionDeviceInTransaction(hub!.store.db, "leg_phone", "owner")).toBeUndefined();
    await hub!.store.db.run("UPDATE devices SET public_key='rotated' WHERE id='leg_desktop'");
    expect(await resolveInteractiveDecisionDeviceInTransaction(hub!.store.db, "leg_desktop", "owner")).toBeUndefined();
  });

  it("V1-10: enforces strict RFC-8259 verdict parsing", () => {
    expect(parseProjectVerdict('{"decision":"allow","reason":"safe read-only synthesis"}')).toEqual({
      decision: "allow",
      reason: "safe read-only synthesis",
    });
    expect(parseProjectVerdict('```json\n{"decision":"allow","reason":"fenced"}\n```')).toBeUndefined();
    expect(parseProjectVerdict('Here is my verdict: {"decision":"allow","reason":"prose"}')).toBeUndefined();
    expect(parseProjectVerdict('{"decision":"deny","reason":"a"}{"decision":"allow","reason":"b"}')).toBeUndefined();
    expect(parseProjectVerdict('{"decision":"deny","decision":"allow","reason":"dup key"}')).toBeUndefined();
    expect(parseStrictSingleJsonObject('{"nested":{"k":1,"k":2}}')).toBeUndefined();
  });
});
