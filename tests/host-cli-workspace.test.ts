import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get } from "node:https";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { workspaceJoinedSchema, workspacePairingPayloadSchema } from "../src/client-protocol/pairing-invites.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { desktopTls } from "../src/hub/desktop-tls.js";
import { deviceFields, pairingRequestId, testDevice } from "./helpers/pairing-invite.js";

it("creates a workspace and keeps inviting through the CLI after its first device joins", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "workspace-cli-"));
  const printed = vi.spyOn(console, "log").mockImplementation(() => {});
  const run = (...args: string[]) => runHostCli([...args, "--state-dir", directory, "--json"]);
  const result = () => JSON.parse(String(printed.mock.lastCall?.[0]));
  await run("init", "--name", "Workspace coordinator");
  const hub = await HubServer.start({ stateDir: directory });
  const closeControl = await startHubControl(directory, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
    { enrollController: controller => hub.enrollLocalController(controller) });
  try {
    (await LocalHostClient.connect(directory, { enroll: true })).close();
    await run("network", "create-workspace", "--name", "Family workshop", "--no-share-host");
    expect(result().view.host).toMatchObject({ workspaceSharing: false, state: "active" });
    const routesFile = path.join(directory, "workspace-routes.json");
    const configured = { name: "VPS", url: "https://relay.example" };
    await writeFile(routesFile, JSON.stringify([configured]));
    await run("network", "routes", "--from", routesFile, "--yes");
    await run("pair", "--workspace-invite");
    expect(result().routes).toEqual([configured]);

    // Maximum-size route count, repeated and distinct CAs, and a complete
    // structured link even beyond the old paste limit or QR capacity.
    const authorities = ["A".repeat(4092), "B".repeat(4092), "C".repeat(4092)];
    const routes = [
      configured,
      { name: "Direct", url: "https://lan.example:8788", certificateAuthority: authorities[0] },
      { name: "Tailscale", url: "https://tailnet.example:8788", certificateAuthority: authorities[0] },
      { name: "Direct", url: "https://office.example:8788", certificateAuthority: authorities[1] },
      { name: "Tailscale", url: "https://tailnet-backup.example:8788", certificateAuthority: authorities[2] },
      ...Array.from({ length: 7 }, (_, index) => ({ name: "VPS", url: `https://relay-${index}.example` })),
    ];
    await writeFile(routesFile, JSON.stringify(routes));
    await run("pair", "--workspace-invite", "--routes", routesFile);
    const issued = result(), link = new URL(issued.link);
    const data = JSON.parse(link.searchParams.get("data")!);
    expect(data.authorities).toEqual(authorities);
    expect(data.routes.every((route: object) => !("certificateAuthority" in route))).toBe(true);
    expect(String(issued.link).length).toBeGreaterThan(8192);
    const payload = workspacePairingPayloadSchema.parse(data);
    expect(payload.workspace).toMatchObject({ networkName: "Family workshop", authorityKey: hub.auth.publicKey });
    expect(issued.workspace).toEqual(payload.workspace);
    expect(payload.routes).toEqual(routes);
    expect(issued.routes).toEqual(routes);

    const phone = testDevice("workspace_cli_phone", "First phone"); phone.platform = "android";
    expect(payload.directJoin).toBe(true);
    const submitted = await fetch(hub.url + "/api/pair", { method: "POST", body: JSON.stringify({ ...deviceFields(phone), requestId: pairingRequestId(), workspace: payload.workspace, directJoin: true, invite: link.searchParams.get("invite") }) });
    expect(submitted.status).toBe(201);
    expect(workspaceJoinedSchema.parse(await submitted.json()).workspace).toEqual(payload.workspace);
    expect((await hub.network.view()).membership!.manifest.devices).toContainEqual(expect.objectContaining({ id: phone.deviceId, publicKey: phone.publicKey, revoked: false }));
    await run("pair", "--workspace-invite", "--routes", routesFile);
    const next = result();
    expect(next.workspace).toEqual(payload.workspace);
    expect(next.routes).toEqual(routes);
    expect(next.inviteId).not.toBe(issued.inviteId);
  } finally {
    printed.mockRestore(); await closeControl(); await hub.close(); await rm(directory, { recursive: true, force: true });
  }
});

const routeAddress = Object.values(os.networkInterfaces()).flat().find(value => value?.family === "IPv4" && !value.internal)?.address;
it.skipIf(!routeAddress)("self-shares an enrolled headless computer and uses a fresh invitation to rejoin after removal", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workspace-cli-sharing-")), printed = vi.spyOn(console, "log").mockImplementation(() => {});
  const close: (() => Promise<unknown>)[] = [];
  const result = () => JSON.parse(String(printed.mock.lastCall?.[0]));
  try {
    const address = routeAddress!, tls = await desktopTls(root, [address]);
    async function host(name: string) {
      const directory = path.join(root, name);
      const run = (...args: string[]) => runHostCli([...args, "--state-dir", directory, "--json"]);
      await run("init", "--name", name);
      const hostTls = { key: await readFile(tls.key), cert: await readFile(tls.cert) };
      const hub = await HubServer.start({ stateDir: directory, host: address, exposure: "public", tls: hostTls,
        tlsListeners: name === "Workstation" ? [{ host: address, port: 0, exposure: "public", tls: hostTls }] : undefined });
      close.unshift(() => hub.close());
      const stopControl = await startHubControl(directory, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
        { enrollController: controller => hub.enrollLocalController(controller) });
      close.unshift(stopControl);
      (await LocalHostClient.connect(directory, { enroll: true })).close();
      const routes = path.join(directory, "routes.json");
      const route = { name: "VPS", url: hub.url, certificateAuthority: tls.certificateAuthority };
      await writeFile(routes, JSON.stringify([route]));
      await run("network", "routes", "--from", routes, "--yes");
      return { run, hub, route };
    }
    const authority = await host("Coordinator"), member = await host("Workstation");
    await authority.run("network", "create-workspace", "--name", "Team workshop", "--no-share-host");
    const invite = path.join(root, "invitation.txt");
    await authority.run("pair", "--workspace-invite", "--out", invite);
    await member.run("network", "connect-workspace", "--from", invite, "--yes");
    expect(result()).toMatchObject({ joined: true, sharing: "off" });
    const firstDevice = (await authority.hub.network.view()).membership!.manifest.devices.find(device => device.workspaceInvite && device.name === "Workstation")!;
    expect(firstDevice.revoked).toBe(false);
    await member.run("network", "share-workspace", "--from", invite, "--yes");
    expect(result().sharing).toBe("active");
    expect(result().code).toBeUndefined();
    await member.run("network", "status");
    expect(result().host).toMatchObject({ publicKey: member.hub.auth.publicKey, state: "active", workspaceSharing: true });
    const firstAdmission = result().host.workspaceAdmission.nonce;

    await member.run("network", "pause-sharing", "--yes");
    expect(result().view.host).toMatchObject({ publicKey: member.hub.auth.publicKey, state: "active", workspaceSharing: false });
    await authority.run("network", "status");
    expect(result().membership.manifest.hosts).toContainEqual(expect.objectContaining({ publicKey: member.hub.auth.publicKey, revoked: false, workspaceSharing: false }));

    await member.run("network", "resume-sharing", "--yes");
    expect(result().view.host).toMatchObject({ publicKey: member.hub.auth.publicKey, state: "active", workspaceSharing: true });
    await authority.run("network", "resume-sharing", "--yes");
    expect(result().view.host).toMatchObject({ publicKey: authority.hub.auth.publicKey, state: "active", workspaceSharing: true });

    await authority.run("network", "remove", member.hub.auth.publicKey, "--yes");
    expect(result().membership.manifest.devices).toContainEqual(expect.objectContaining({ id: firstDevice.id, revoked: true }));
    await vi.waitFor(async () => {
      await member.run("network", "status");
      expect(result().sync).toBe("removed");
    }, { timeout: 15_000, interval: 500 });
    await expect(member.run("network", "resume-sharing", "--yes")).rejects.toThrow();

    const fresh = path.join(root, "fresh-invitation.txt");
    await authority.run("pair", "--workspace-invite", "--out", fresh);
    await member.run("network", "connect-workspace", "--from", fresh, "--yes", "--share-host");
    expect(result()).toMatchObject({ joined: true, sharing: "pending" });
    const freshDevice = (await authority.hub.network.view()).membership!.manifest.devices.find(device => device.workspaceInvite && !device.revoked && device.workspaceHost === member.hub.auth.publicKey)!;
    expect(freshDevice.id).not.toBe(firstDevice.id);
    await member.run("network", "activate-workspace", "--from", fresh, "--yes");
    expect(result().sharing).toBe("active");
    await member.run("network", "status");
    expect(result().host).toMatchObject({ publicKey: member.hub.auth.publicKey, state: "active", workspaceSharing: true, revoked: false });
    expect(result().host.workspaceAdmission.nonce).not.toBe(firstAdmission);

    const delegated = path.join(root, "delegated-invitation.txt");
    await member.run("pair", "--workspace-invite", "--workspace-from", fresh, "--out", delegated);
    const third = await host("Third device");
    await third.run("network", "connect-workspace", "--from", delegated, "--yes");
    expect(result()).toMatchObject({ joined: true, sharing: "off" });
    expect((await authority.hub.network.view()).membership!.manifest.devices).toContainEqual(expect.objectContaining({ name: "Third device", revoked: false, workspaceInvite: true }));
    await expect(member.run("pair", "--workspace-invite", "--workspace-from", invite)).rejects.toThrow();

    await authority.run("network", "pause-sharing", "--yes");
    await third.run("devices", "list", "--workspace-from", delegated);
    expect(result()).toContainEqual(expect.objectContaining({ id: freshDevice.id }));
    const proofFile = path.join(root, "verified-route.json");
    await member.run("network", "prove-workspace-route", member.route.url, "--out", proofFile);
    await third.run("network", "edit-workspace-route", member.hub.auth.publicKey, "--from", proofFile, "--yes", "--workspace-from", delegated);
    expect(result().view.membership.manifest.hosts.find((host: { publicKey: string }) => host.publicKey === member.hub.auth.publicKey)
      ?.workspaceRouteEdits.routes).toEqual([member.route]);
    await third.run("network", "edit-workspace-route", member.hub.auth.publicKey, "--remove-address", member.route.url, "--yes", "--workspace-from", delegated);
    expect(result().view.membership.manifest.hosts.find((host: { publicKey: string }) => host.publicKey === member.hub.auth.publicKey)
      ?.workspaceRouteEdits.routes).toEqual([]);
    const candidate = member.hub.urls.find(url => url.startsWith("https:") && url !== member.route.url);
    expect(candidate).toBeDefined();
    await third.run("network", "edit-workspace-route", member.hub.auth.publicKey, "--address", candidate!, "--yes", "--workspace-from", delegated);
    const published = result().view.membership.manifest.hosts.find((host: { publicKey: string }) => host.publicKey === member.hub.auth.publicKey)
      ?.workspaceRouteEdits.routes;
    expect(published).toEqual([{ name: "Direct", url: candidate, certificateAuthority: tls.certificateAuthority }]);
    const newRoute = published[0], newCa = new X509Certificate(Buffer.from(newRoute.certificateAuthority, "base64")).toString();
    const newIdentity = await new Promise<unknown>((resolve, reject) => {
      get(new URL("/health", newRoute.url), { ca: newCa }, response => {
        const parts: Buffer[] = [];
        response.on("data", chunk => parts.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch (error) { reject(error); }
        });
      }).on("error", reject);
    });
    expect(newIdentity).toMatchObject({ publicKey: member.hub.auth.publicKey });
    await third.run("devices", "revoke", freshDevice.id, "--yes", "--workspace-from", delegated);
    expect(result()).toEqual({ ok: true });
    await expect(third.run("network", "remove", member.hub.auth.publicKey, "--yes", "--workspace-from", delegated, "--out", proofFile)).rejects.toThrow("EEXIST");
    expect((await authority.hub.network.view()).membership!.manifest.hosts.find(host => host.publicKey === member.hub.auth.publicKey)?.revoked).toBe(false);
    await third.run("network", "remove", member.hub.auth.publicKey, "--yes", "--workspace-from", delegated);
    expect(result().membership.manifest.hosts).toContainEqual(expect.objectContaining({ publicKey: member.hub.auth.publicKey, revoked: true }));
    await third.run("network", "dissolve", "--yes", "--workspace-from", delegated);
    expect(result().view.sync).toBe("standalone");
  } finally {
    for (const dispose of close) await dispose();
    printed.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
