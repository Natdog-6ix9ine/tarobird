import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { workspacePairingPayloadSchema, workspacePairingReviewSchema } from "../src/client-protocol/pairing-invites.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { deviceFields, pairingRequestId, testDevice } from "./helpers/pairing-invite.js";

it("creates a workspace and exports and approves its first device invitation through the headless CLI", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "workspace-cli-"));
  const printed = vi.spyOn(console, "log").mockImplementation(() => {});
  const run = (...args: string[]) => runHostCli([...args, "--state-dir", directory, "--json"]);
  const result = () => JSON.parse(String(printed.mock.lastCall?.[0]));
  const hub = await HubServer.start({ stateDir: directory });
  const closeControl = await startHubControl(directory, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {},
    { enrollController: controller => hub.enrollLocalController(controller) });
  try {
    (await LocalHostClient.connect(directory, { enroll: true })).close();
    await run("network", "create-workspace", "--name", "Family workshop");
    const routesFile = path.join(directory, "workspace-routes.json");
    await writeFile(routesFile, JSON.stringify([{ name: "Direct", url: "https://host.example:8788" }]));
    await run("pair", "--workspace-invite", "--routes", routesFile);
    const issued = result(), link = new URL(issued.link);
    const payload = workspacePairingPayloadSchema.parse(JSON.parse(link.searchParams.get("data")!));
    expect(payload.workspace).toMatchObject({ networkName: "Family workshop", authorityKey: hub.auth.publicKey });
    expect(issued.workspace).toEqual(payload.workspace);

    const phone = testDevice("workspace_cli_phone", "First phone"); phone.platform = "android";
    const submitted = await fetch(hub.url + "/api/pair", { method: "POST", body: JSON.stringify({ ...deviceFields(phone), requestId: pairingRequestId(), workspace: payload.workspace, invite: link.searchParams.get("invite") }) });
    expect(submitted.status).toBe(201);
    const { code } = await submitted.json() as { code: string };
    await expect(run("devices", "approve", code)).rejects.toThrow("workspace_pairing_review_required");
    await run("devices", "review", code);
    const review = workspacePairingReviewSchema.parse(result());
    expect(review).toMatchObject({ workspace: payload.workspace, deviceId: phone.deviceId, name: phone.name, publicKey: phone.publicKey });
    await run("devices", "approve", code, "--review-digest", review.targetDigest);
    expect(result()).toEqual({ deviceId: phone.deviceId });
    await expect(run("pair", "--workspace-invite", "--routes", routesFile)).rejects.toThrow("邀请权限");
  } finally {
    printed.mockRestore(); await closeControl(); await hub.close(); await rm(directory, { recursive: true, force: true });
  }
});
