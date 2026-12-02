import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { expect, test } from "vitest";
import { managedRelay } from "../src/host-cli/managed-relay.js";
import { hubConfigSchema } from "../src/hub/config.js";

test("enrolled Host CLI safely previews and merges TLS-verified managed routes into its existing configuration", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cloud-host-cli-"));
  const directory = path.join(root, "host");
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: root, stdio: "ignore" });
  const configPath = path.join(directory, "config.json");
  const specPath = path.join(root, "link.json");
  const read = async () => JSON.parse(await readFile(configPath, "utf8"));
  const certName = (name: string) => path.join(root, name + ".pem");
  const keyName = (name: string) => path.join(root, name + ".key");
  const privateToken = "tb_host_" + randomBytes(32).toString("base64url");
  let service: ReturnType<typeof createServer> | undefined;
  try {
    await mkdir(directory, { mode: 0o700 });
    await writeFile(path.join(directory, "hub.sqlite"), "");
    const identity = generateKeyPairSync("ed25519");
    const publicKey = identity.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    await writeFile(path.join(directory, "identity.json"), JSON.stringify({ publicKey,
      privateKey: identity.privateKey.export({ format: "pem", type: "pkcs8" }) }), { mode: 0o600 });
    openssl("req", "-sha256", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", "ca.key",
      "-out", "ca.pem", "-subj", "/CN=fixture", "-addext", "basicConstraints=critical,CA:TRUE");
    const hostId = randomUUID();
    const origins = ["https://device.east.relay.test", "https://device.west.relay.test"];
    const routes = ["primary", "backup"].map((role, i) => ({
      role, nodeId: randomUUID(), origin: origins[i], tunnelName: ["east", "west"][i] + ".relay.test", tunnelPort: 7443, city: ["East", "West"][i],
    }));
    for (const [name, usage, san] of [
      ["api", "serverAuth", "IP:127.0.0.1"], ["hub", "serverAuth", "DNS:device.east.relay.test,DNS:device.west.relay.test"],
      ["host", "clientAuth", "DNS:client.test"],
    ]) {
      openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", name + ".key", "-out", name + ".csr", "-subj", "/CN=" + name);
      await writeFile(path.join(root, name + ".ext"), `basicConstraints=CA:FALSE\nextendedKeyUsage=${usage}\nsubjectAltName=${san}\n`);
      openssl("x509", "-sha256", "-req", "-in", name + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
        "-out", name + ".pem", "-extfile", name + ".ext", "-days", "1");
    }
    await writeFile(path.join(root, "host.token"), privateToken + "\n", { mode: 0o600 });
    const leaf = new X509Certificate(await readFile(certName("host")));
    const cloud = { id: hostId, hubPublicKey: publicKey, routes };
    const current = { hostId, tunnelFingerprint256: leaf.fingerprint256, expiresAt: new Date(leaf.validTo).toISOString() };
    service = createServer({ cert: await readFile(certName("api")), key: await readFile(keyName("api")) }, (req, res) => {
      if (req.headers.authorization !== "Bearer " + privateToken) { res.writeHead(401).end(); return; }
      if (!["/v1/host/routes", "/v1/host/certificate"].includes(req.url ?? "")) { res.writeHead(404).end(); return; }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(req.url?.endsWith("/routes") ? cloud : current));
    });
    await new Promise<void>(resolve => service!.listen(0, "127.0.0.1", resolve));
    const spec = { apiOrigin: "https://127.0.0.1:" + (service.address() as { port: number }).port,
      relayBaseDomain: "relay.test", hostId, hostTokenFile: "host.token", tunnelCaFile: "ca.pem", tunnelCertFile: "host.pem",
      tunnelKeyFile: "host.key", targetPort: 12345, hubCaFile: "ca.pem" };
    await writeFile(specPath, JSON.stringify(spec));
    const custom = { host: "custom.test", port: 4443, servername: "custom.test", targetPort: spec.targetPort,
      tls: { cert: certName("host"), key: keyName("host"), ca: certName("ca") } };
    const raw = { port: spec.targetPort, tls: { cert: certName("hub"), key: keyName("hub") }, relay: custom,
      origins: ["https://direct.test"], futurePreference: { original: true } };
    await writeFile(configPath, JSON.stringify(raw), { mode: 0o600 });
    async function cli(apply = false) {
      const result = await promisify(execFile)(process.execPath, ["bin/tarobot.mjs", "host", "managed-relay", "--config", specPath,
        "--state-dir", directory, "--json", ...(apply ? ["--apply"] : [])], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: certName("ca") }, timeout: 10_000,
      });
      expect(result.stdout + result.stderr).not.toContain(privateToken);
      return JSON.parse(result.stdout);
    }
    const preview = await cli();
    expect(preview.applied).toBe(false);
    expect(preview.routes.map((r: { url: string }) => r.url)).toEqual(origins);
    expect(await read()).toEqual(raw);
    const applied = await cli(true);
    expect(applied.restartRequired).toBe(true);
    const after = await read();
    expect(after.futurePreference).toEqual(raw.futurePreference);
    expect(after.origins).toEqual(raw.origins);
    expect(after.relays).toHaveLength(3);
    expect(after.relays[0]).toMatchObject({ id: "primary", ...custom });
    expect(hubConfigSchema.parse(after).relays).toHaveLength(3);
    expect(hubConfigSchema.parse(after).managedRelayOwner).toEqual(after.managedRelayOwner);
    expect((await cli(true)).changed).toBe(false);
    const fake: typeof fetch = async (url) => Response.json(String(url).endsWith("/routes") ? cloud : current);
    cloud.hubPublicKey = "different";
    await expect(managedRelay(directory, specPath, true, fake)).rejects.toThrow("identity_mismatch");
    cloud.hubPublicKey = publicKey;
    routes[0].origin = "https://unassigned.east.relay.test";
    await expect(managedRelay(directory, specPath, true, fake)).rejects.toThrow("tls_name_mismatch");
    routes[0].origin = origins[0];
    current.tunnelFingerprint256 = "unregistered";
    await expect(managedRelay(directory, specPath, true, fake)).rejects.toThrow("certificate_mismatch");
    current.tunnelFingerprint256 = leaf.fingerprint256;
    expect(await read()).toEqual(after);
    after.relays[1].host = "manual-edit.test";
    await writeFile(configPath, JSON.stringify(after));
    await expect(managedRelay(directory, specPath, true, fake)).rejects.toThrow("config_conflict");
    expect(await read()).toEqual(after);
  } finally {
    if (service) { service.closeAllConnections(); await new Promise<void>(resolve => service!.close(() => resolve())); }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
