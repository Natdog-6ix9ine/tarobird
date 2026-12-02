import { createPublicKey } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { withFileMutex } from "../state/file-mutex.js";
import { JsonStore } from "../state/json-store.js";
import { loadRelayTls, relayTlsFiles } from "./config.js";
import { runManagedControl } from "./managed-control.js";
import { startManaged } from "./managed-server.js";
import { ManagedUsage } from "./managed-usage.js";

const stringPath = z.string().min(1).max(1024);
const port = z.int().min(1).max(65535);
const configSchema = z.strictObject({
  controlOrigin: z.url().refine(value => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
  }),
  nodeId: z.uuid(),
  credentialFile: stringPath,
  stateDirectory: stringPath,
  signingKeys: z.array(z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), publicKeyFile: stringPath })).min(1).max(8)
    .refine(keys => new Set(keys.map(key => key.id)).size === keys.length),
  tls: relayTlsFiles,
  publicHost: z.string().default("0.0.0.0"),
  publicPort: port.default(443),
  tunnelHost: z.string().default("0.0.0.0"),
  tunnelPort: port.default(7443),
  maxConnections: z.int().min(2).max(100_000).default(4096),
  maxConnectionsPerHost: z.int().min(1).max(100_000).default(128),
}).refine(value => value.publicPort !== value.tunnelPort && value.maxConnectionsPerHost <= value.maxConnections);

async function credential(filename: string) {
  const file = await open(filename, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 64 || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
      throw new Error("managed_credential_file_must_be_private");
    }
    return z.string().regex(/^tb_node_[A-Za-z0-9_-]{43}$/).parse((await file.readFile("utf8")).trim());
  } finally {
    await file.close();
  }
}

export async function runManagedRelayCli(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { config: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help || !values.config) {
    console.log("TaroBird managed TLS relay\n  tarobird relay managed --config <managed-relay.json>");
    return;
  }
  const config = configSchema.parse(JSON.parse(await readFile(values.config, "utf8")));
  const directory = path.dirname(path.resolve(values.config));
  const relative = (file: string) => path.resolve(directory, file);
  const stateDirectory = relative(config.stateDirectory);
  const stop = new AbortController();
  const close = () => stop.abort();
  const onWarning = (code: string) => { console.error(`Managed relay: ${code}`); };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try {
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    await withFileMutex(path.join(stateDirectory, "managed-runtime"), async () => {
      const identity = new JsonStore<string | null>(path.join(stateDirectory, "node.json"), value => z.uuid().parse(value));
      const nodeId = await identity.read(null);
      if (nodeId && nodeId !== config.nodeId) throw new Error("managed_state_node_mismatch");
      if (!nodeId) await identity.write(config.nodeId);
      const [token, keys, tls] = await Promise.all([
        credential(relative(config.credentialFile)),
        Promise.all(config.signingKeys.map(async key => {
          const publicKey = createPublicKey(await readFile(relative(key.publicKeyFile)));
          if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("managed_signing_keys_must_be_ed25519");
          return [key.id, publicKey] as const;
        })),
        loadRelayTls({ ca: relative(config.tls.ca), cert: relative(config.tls.cert), key: relative(config.tls.key) }),
      ]);
      const usage = new ManagedUsage(path.join(stateDirectory, "usage"));
      await usage.restore();
      const relay = await startManaged({
        publicHost: config.publicHost, publicPort: config.publicPort,
        tunnelHost: config.tunnelHost, tunnelPort: config.tunnelPort,
        maxConnections: config.maxConnections, maxConnectionsPerHost: config.maxConnectionsPerHost, tls,
        onBytes: (id, up, down) => usage.count(id, up, down), onWarning,
      });
      console.log(`TaroBird managed relay listening: public=${relay.status.publicPort}, tunnel=${relay.status.tunnelPort}`);
      try {
        await runManagedControl({
          origin: new URL(config.controlOrigin), token, keys: new Map(keys), nodeId: config.nodeId, stateDirectory,
          relay, usage, version: "managed-v1", signal: stop.signal, onWarning,
        });
      } finally {
        await relay.close();
      }
    }, { signal: stop.signal, waitTimeoutMs: 2_000 });
  } finally {
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
  }
}
