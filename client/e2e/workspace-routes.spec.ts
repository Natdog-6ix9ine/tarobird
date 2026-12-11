import { test, expect } from "@playwright/test";
import { sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deviceActionProofText, type DeviceAction } from "../../src/client-protocol/device-actions.js";
import { networkCanonical } from "../../src/client-protocol/private-network.js";
import { workspacePairingLink } from "../../src/client-protocol/pairing-invites.js";
import { WORKSPACE_PAIRING_SUBMIT_PATH } from "../../src/client-protocol/workspace-pairing-transport.js";
import { hashSecret } from "../../src/hub/auth.js";
import { desktopTls } from "../../src/hub/desktop-tls.js";
import { HubServer } from "../../src/hub/server.js";
import { deviceFields, loginFor, pairingRequestId, testDevice } from "../../tests/helpers/pairing-invite.js";
import { openSettings } from "./fixtures/settings.js";
import { browserWorkspaceInviteLink } from "../src/workspace-browser-invite.js";

test.use({ ignoreHTTPSErrors: true, serviceWorkers: "block" });

test("a slow route and a false health key cannot delay workspace admission or receive its token", async ({ page }) => {
  const address = Object.values(os.networkInterfaces()).flat().find(entry => entry?.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254."))?.address;
  test.skip(!address, "A non-loopback IPv4 interface is required for the workspace TLS journey");
  const root = await mkdtemp(path.join(os.tmpdir(), "workspace-route-race-"));
  const hubs: HubServer[] = [];
  let releaseSlow!: () => void;
  const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
  try {
    const files = await desktopTls(root, [address!]);
    const tls = { key: await readFile(files.key), cert: await readFile(files.cert) };
    for (const name of ["workspace", "wrong-hub", "unreachable"]) {
      hubs.push(await HubServer.start({ stateDir: path.join(root, name), host: address, tls, exposure: "public", clientDir: path.resolve("dist"),
        ...(name === "workspace" ? { tlsListeners: [{ host: address!, port: 0, tls, exposure: "public" }] } : {}) }));
    }
    const [hub, wrong, delayed] = hubs as [HubServer, HubServer, HubServer];
    const backup = hub.urls.find(url => url !== hub.url && url.startsWith("https:"))!;
    const advertised = [{ name: "Direct" as const, url: backup, label: "Fixture backup", certificateAuthority: files.certificateAuthority },
      { name: "VPS" as const, url: hub.url, label: "Fixture relay" }];
    await hub.network.replaceManagedRoutes([], advertised);
    const owner = testDevice("workspace_route_owner");
    await hub.enrollLocalController(deviceFields(owner));
    const { token, session } = await loginFor(hub.auth, owner);
    const command = { operation: "create-workspace", name: "Family workshop" };
    const action = { operation: "network" as const, target: hashSecret(networkCanonical(command)) };
    const statement = await hub.auth.prepareDeviceAction(action, token, session);
    const created = await hub.network.command(command, session, { nonce: statement.nonce,
      signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") });
    const member = created.membership!.manifest;
    const workspace = { networkId: member.id, networkName: member.name, authorityKey: member.authorityKey };
    const issued = await hub.auth.issuePairingInvite(session, { requestId: pairingRequestId(), workspace });
    await page.route(delayed.url + "/health", async route => { await slow; await route.abort().catch(() => undefined); });
    await page.route(wrong.url + "/health", route => route.fulfill({ json: { ok: true, protocol: 1, pairingInvites: 1,
      workspaceInvitations: 1, workspaceRoutes: 1, publicKey: hub.auth.publicKey } }));
    // Start with a reachable relay and switch to the already-advertised
    // backup after approval. Main-document reload still uses the App origin.
    await page.route(backup + "/health", route => route.abort());
    const submissions: { origin: string; body: string }[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (["/api/pair", WORKSPACE_PAIRING_SUBMIT_PATH].includes(url.pathname) && request.method() === "POST") submissions.push({ origin: url.origin, body: request.postData()! });
    });
    const invitation = workspacePairingLink({ v: 2, kind: "connect", hubPublicKey: hub.auth.publicKey, workspace, routes: [
      { name: "Direct", url: delayed.url, certificateAuthority: files.certificateAuthority },
      { name: "Tailscale", url: wrong.url, certificateAuthority: files.certificateAuthority },
      ...advertised,
    ] }, issued.invite);
    await page.goto(hub.url);
    await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
    await page.getByLabel("配对信息", { exact: true }).fill(invitation);
    await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await expect(page.getByLabel("配对码", { exact: true })).toHaveText(/^\d{8}$/, { timeout: 5000 });
    expect(submissions.map(request => request.origin)).toEqual([hub.url]);
    expect(submissions[0]?.body).not.toContain(issued.invite);
    const code = await page.getByLabel("配对码", { exact: true }).innerText();
    const reviewed = await hub.auth.reviewWorkspacePairing(code, session);
    const approval = await hub.auth.prepareDeviceAction({ operation: "approve", target: code }, token, session);
    await hub.auth.approve(code, session.userId, undefined, session,
      { nonce: approval.nonce, signature: sign(null, Buffer.from(deviceActionProofText(approval)), owner.privateKey).toString("base64") }, reviewed.targetDigest);
    await expect(page.locator(".connection-pill.online")).toBeVisible({ timeout: 20_000 });
    releaseSlow();
    await page.unroute(backup + "/health");
    await page.route(hub.url + "/health", route => route.abort());
    await page.routeWebSocket(hub.url.replace(/^https:/, "wss:") + "/ws", socket => socket.close());
    const backupSocket = page.waitForEvent("websocket", { predicate: socket => socket.url() === backup.replace(/^https:/, "wss:") + "/ws" });
    await page.reload();
    await backupSocket;
    await expect(page.locator(".connection-pill.online")).toBeVisible({ timeout: 15000 });
    expect(submissions).toHaveLength(1);
    await openSettings(page, "devices");
    await page.getByRole("button", { name: "邀请设备", exact: true }).click();
    await expect(page.getByAltText("连接二维码")).toBeVisible();
    await expect(page.getByLabel("新设备通过什么网络连接？")).toHaveCount(0);
  } finally {
    releaseSlow(); await page.close(); await Promise.allSettled(hubs.map(hub => hub.close()));
    await rm(root, { recursive: true, force: true });
  }
});

test("an HTTPS browser invitation opens the network request and supports another invitation after approval", async ({ browser, page }) => {
  const address = Object.values(os.networkInterfaces()).flat().find(entry => entry?.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254."))?.address;
  test.skip(!address, "A non-loopback IPv4 interface is required for the workspace TLS journey");
  const root = await mkdtemp(path.join(os.tmpdir(), "browser-workspace-invite-"));
  let hub: HubServer | undefined;
  try {
    const files = await desktopTls(root, [address!]);
    hub = await HubServer.start({ stateDir: path.join(root, "workspace"), host: address, exposure: "public",
      tls: { key: await readFile(files.key), cert: await readFile(files.cert) }, clientDir: path.resolve("dist") });
    const routes = [{ name: "VPS" as const, url: hub.url }];
    await hub.network.replaceManagedRoutes([], routes);
    const owner = testDevice("browser_invitation_owner");
    await hub.enrollLocalController(deviceFields(owner));
    const { token, session } = await loginFor(hub.auth, owner);
    const command = { operation: "create-workspace", name: "Browser workspace" };
    const deviceAction = async (action: DeviceAction) => {
      const statement = await hub!.auth.prepareDeviceAction(action, token, session);
      return { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") };
    };
    const created = await hub.network.command(command, session, await deviceAction({ operation: "network", target: hashSecret(networkCanonical(command)) }));
    const { id: networkId, name: networkName, authorityKey } = created.membership!.manifest;
    const workspace = { networkId, networkName, authorityKey };
    const { invite } = await hub.auth.issuePairingInvite(session, { requestId: pairingRequestId(), workspace });
    const invitation = browserWorkspaceInviteLink({ v: 2, kind: "connect", routes, workspace, hubPublicKey: authorityKey }, invite)!;
    await page.goto(invitation);
    await expect(page.getByText("网络「Browser workspace」", { exact: true })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "共享本机 Agent", exact: true })).toHaveCount(0);
    expect(new URL(page.url()).hash).toBe("");
    await page.getByLabel("设备名称", { exact: true }).fill("Browser client");
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    const code = await page.getByLabel("配对码", { exact: true }).innerText();
    expect(code).toMatch(/^\d{8}$/);
    const reviewed = await hub.auth.reviewWorkspacePairing(code, session);
    expect(reviewed).toMatchObject({ platform: "web", name: "Browser client", workspace });
    await hub.auth.approve(code, session.userId, undefined, session, await deviceAction({ operation: "approve", target: code }), reviewed.targetDigest);
    await expect(page.locator(".connection-pill.online")).toBeVisible({ timeout: 20_000 });
    await openSettings(page, "devices");
    await page.getByRole("button", { name: "邀请设备", exact: true }).click();
    await expect(page.getByLabel("浏览器邀请链接")).toHaveValue(/^https:\/\//);
  } finally {
    await page.close();
    await hub?.close();
    await rm(root, { recursive: true, force: true });
  }
});
