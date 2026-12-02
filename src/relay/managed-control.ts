import type { KeyObject } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { JsonStore } from "../state/json-store.js";
import type { ManagedTenant } from "./managed-server.js";
import { generation, maxSnapshotBytes, readManagedManifest } from "./managed-manifest.js";
import { ManagedUsage, type ManagedUsageEntry } from "./managed-usage.js";

const refreshMs = 25_000;
const presenceMs = 15_000;
const usageMs = 5_000;
const requestTimeoutMs = 4_000;
const tokenSchema = z.string().regex(/^tb_node_[A-Za-z0-9_-]{43}$/);
const stateSchema = z.object({ nodeId: z.uuid(), lastHeartbeatSequence: generation });
const snapshotSchema = z.object({ snapshot: z.string().max(maxSnapshotBytes) });
const heartbeatSchema = z.object({ accepted: z.boolean() });

class NodeApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super("managed_node_request_failed");
  }
}

type DataPlane = {
  applyManagedTenants: (tenants: readonly ManagedTenant[]) => void;
  readonly presence: { hostId: string; grantEpoch: string }[];
  readonly status: { connections: number };
};

async function responseJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("managed_node_missing_response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxSnapshotBytes + 1024) throw new Error("managed_node_response_too_large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function requests(options: {
  origin: URL; token: string; signal: AbortSignal; fetch: typeof fetch;
}) {
  const headers = { Authorization: `Bearer ${tokenSchema.parse(options.token)}`, Accept: "application/json" };
  return async function api<T>(method: "GET" | "POST", endpoint: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await options.fetch(new URL("/v1/node/" + endpoint, options.origin), {
      method, redirect: "error", cache: "no-store",
      headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    const raw = await responseJson(response).catch(() => null);
    if (!response.ok) {
      const error = z.object({ error: z.string().regex(/^[a-z0-9_]+$/).max(60) }).safeParse(raw);
      throw new NodeApiError(response.status, error.success ? error.data.error : "node_request_failed");
    }
    return schema.parse(raw);
  };
}

export class ManagedManifestCache {
  private readonly store: JsonStore<string | null>;
  private payload?: ReturnType<typeof readManagedManifest>;

  constructor(filename: string, private readonly trust: { nodeId: string; keys: ReadonlyMap<string, KeyObject> }) {
    this.store = new JsonStore(filename, value => z.string().max(maxSnapshotBytes).parse(value));
  }

  async restore(now = Date.now()) {
    const raw = await this.store.read(null);
    if (raw) this.payload = readManagedManifest(raw, { ...this.trust, now, cache: true });
    return this.live(now);
  }

  async accept(wire: string, now = Date.now()) {
    const next = readManagedManifest(wire, { ...this.trust, now, after: this.payload?.generation });
    // Persist the signed high-water mark before allowing its routes.
    await this.store.write(wire);
    this.payload = next;
    return this.live(now);
  }

  live(now: number) {
    if (!this.payload || this.payload.exp * 1000 <= now) return [];
    return this.payload.tenants.filter(tenant => tenant.validUntil * 1000 > now);
  }
}

function expectedUsageFailure(error: unknown) {
  return error instanceof NodeApiError && (
    (error.status === 403 && error.code === "usage_scope_mismatch") || (error.status === 409 && error.code === "usage_conflict")
  );
}

export async function runManagedControl(options: {
  origin: URL;
  token: string;
  nodeId: string;
  keys: ReadonlyMap<string, KeyObject>;
  stateDirectory: string;
  relay: DataPlane;
  usage: ManagedUsage;
  version: string;
  signal: AbortSignal;
  onWarning: (code: string) => void;
  fetch?: typeof fetch;
}): Promise<void> {
  if (options.origin.protocol !== "https:" || options.origin.username || options.origin.password
    || options.origin.pathname !== "/" || options.origin.search || options.origin.hash) {
    throw new Error("managed_control_requires_https_origin");
  }
  const stopped = new AbortController();
  const signal = AbortSignal.any([options.signal, stopped.signal]);
  const api = requests({ origin: options.origin, token: options.token, signal, fetch: options.fetch ?? fetch });
  const cache = new ManagedManifestCache(path.join(options.stateDirectory, "snapshot.json"), {
    nodeId: options.nodeId, keys: options.keys,
  });
  const cached = await cache.restore();
  options.relay.applyManagedTenants(cached);

  let heartbeatSequence: bigint | undefined;
  let denied = false;

  function rejectedAccess(error: unknown) {
    if (!(error instanceof NodeApiError) || error.status !== 401) return;
    denied = true;
    options.relay.applyManagedTenants([]);
  }

  async function loop(interval: number, step: () => Promise<void>) {
    while (!signal.aborted) {
      await step();
      await delay(interval, undefined, { signal }).catch(() => undefined);
    }
  }

  async function refresh() {
    let snapshot: string;
    try {
      ({ snapshot } = await api("POST", "snapshot", snapshotSchema));
    } catch (error) {
      rejectedAccess(error);
      if (!signal.aborted) options.onWarning("managed_snapshot_unavailable");
      return;
    }
    try {
      const tenants = await cache.accept(snapshot);
      if (!denied && !signal.aborted) options.relay.applyManagedTenants(tenants);
    } catch {
      if (!signal.aborted) options.onWarning("managed_snapshot_rejected");
    }
  }

  async function heartbeat() {
    try {
      if (heartbeatSequence === undefined) {
        const state = await api("GET", "state", stateSchema);
        if (state.nodeId !== options.nodeId) throw new Error("managed_node_identity_mismatch");
        heartbeatSequence = BigInt(state.lastHeartbeatSequence);
      }
      heartbeatSequence++;
      const report = await api("POST", "heartbeat", heartbeatSchema, {
        sequence: heartbeatSequence.toString(), version: options.version,
        connections: options.relay.status.connections,
        hosts: options.relay.presence,
      });
      if (!report.accepted) heartbeatSequence = undefined;
    } catch (error) {
      rejectedAccess(error);
      if (!signal.aborted) options.onWarning("managed_heartbeat_unavailable");
    }
  }

  async function sendUsage(entries: ManagedUsageEntry[]): Promise<void> {
    try {
      const receipt = await api("POST", "usage", z.object({ accepted: z.int().nonnegative(), duplicates: z.int().nonnegative() }), { entries });
      if (receipt.accepted + receipt.duplicates !== entries.length) throw new Error("managed_usage_unconfirmed");
    } catch (error) {
      rejectedAccess(error);
      if (!expectedUsageFailure(error)) throw error;
      if (entries.length === 1) {
        options.onWarning("managed_usage_entry_declined");
        return;
      }
      const half = Math.floor(entries.length / 2);
      await sendUsage(entries.slice(0, half));
      await sendUsage(entries.slice(half));
    }
  }

  const workers = [
    loop(refreshMs, refresh),
    loop(presenceMs, heartbeat),
    // Report uploads cannot stall the current-minute checkpoint. Admission
    // stops if checkpointing fails, so the node cannot serve unmetered traffic.
    loop(usageMs, () => options.usage.checkpointAndSeal()),
    loop(usageMs, async () => {
      try {
        await options.usage.report(sendUsage);
      } catch (error) {
        if (!signal.aborted) options.onWarning(error instanceof NodeApiError ? "managed_usage_unavailable" : "managed_usage_report_failed");
      }
    }),
  ];
  try {
    await Promise.all(workers);
  } finally {
    stopped.abort();
    await Promise.allSettled(workers);
    options.relay.applyManagedTenants([]);
    await options.usage.checkpointAndSeal();
  }
}
