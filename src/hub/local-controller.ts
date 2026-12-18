import { z } from "zod";
import { createHash } from "node:crypto";
import { idSchema, pairingSchema } from "../client-protocol/index.js";
import type { HubDatabase } from "./database.js";

const sha256Hex = (id: string): string => createHash("sha256").update(id).digest("hex");
export const desktopControllerMarkerKey = (id: string): string => `desktop-controller:v1:${sha256Hex(id)}`;
export const networkDeviceMarkerKey = (id: string): string => `network-device:v1:${sha256Hex(id)}`;
export const deviceCapabilityMarkerKey = (id: string): string => `device-capabilities:v1:${sha256Hex(id)}`;
export const DEVICE_CAPABILITIES_MIGRATED_KEY = "device-capabilities-migrated:v1";

export const deviceCapabilitiesSchema = z.object({
  v: z.literal(1),
  id: idSchema,
  publicKey: z.string().min(1),
  pairing: z.boolean(),
  controller: z.boolean(),
  interactiveDecision: z.boolean(),
  source: z.enum([
    "native-desktop",
    "interactive-pairing",
    "controller-pairing",
    "cli-controller",
    "offline-cli",
    "migrated-desktop",
    "migrated-network",
  ]),
}).strict();
export type DeviceCapabilities = z.infer<typeof deviceCapabilitiesSchema>;

export async function writeDeviceCapabilitiesInTransaction(
  db: HubDatabase,
  input: Omit<DeviceCapabilities, "v">,
): Promise<void> {
  const record = deviceCapabilitiesSchema.parse({
    v: 1,
    ...input,
    interactiveDecision: input.id.startsWith("cli_") ? false : input.interactiveDecision,
  });
  await db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [deviceCapabilityMarkerKey(record.id), JSON.stringify(record)],
  );
}

export async function readDeviceCapabilitiesInTransaction(
  db: HubDatabase,
  device: { id: string; public_key: string },
): Promise<Pick<DeviceCapabilities, "pairing" | "controller" | "interactiveDecision"> & { source?: DeviceCapabilities["source"] }> {
  const row = await db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [deviceCapabilityMarkerKey(device.id)]);
  if (!row) return { pairing: false, controller: false, interactiveDecision: false };
  try {
    const parsed = deviceCapabilitiesSchema.safeParse(JSON.parse(row.value));
    if (!parsed.success || parsed.data.id !== device.id || parsed.data.publicKey !== device.public_key) {
      return { pairing: false, controller: false, interactiveDecision: false };
    }
    return {
      pairing: parsed.data.pairing,
      controller: parsed.data.controller,
      interactiveDecision: !device.id.startsWith("cli_") && parsed.data.interactiveDecision
        && ["native-desktop", "interactive-pairing", "migrated-desktop"].includes(parsed.data.source),
      source: parsed.data.source,
    };
  } catch {
    return { pairing: false, controller: false, interactiveDecision: false };
  }
}

/** Positive capability check for interactive App decisions. Unknown, legacy,
 * revoked, mismatched, Bot-provenance or controller-enrolled devices fail closed. */
export async function resolveInteractiveDecisionDeviceInTransaction(
  db: HubDatabase,
  deviceId: string | undefined,
  userId?: string,
): Promise<{ deviceId: string; userId: string; role: "owner" | "member" } | undefined> {
  if (!deviceId || deviceId.startsWith("cli_")) return undefined;
  const row = await db.get<{ id: string; user_id: string; public_key: string; role: "owner" | "member" }>(
    `SELECT d.id,d.user_id,d.public_key,u.role FROM devices d JOIN users u ON u.id=d.user_id
     WHERE d.id=? AND d.revoked=0${userId ? " AND d.user_id=?" : ""}`,
    userId ? [deviceId, userId] : [deviceId],
  );
  if (!row) return undefined;
  const caps = await readDeviceCapabilitiesInTransaction(db, row);
  if (!caps.interactiveDecision) return undefined;
  return { deviceId: row.id, userId: row.user_id, role: row.role };
}

export async function hasInteractiveDecisionCapabilityInTransaction(
  db: HubDatabase,
  deviceId: string | undefined,
  userId?: string,
): Promise<boolean> {
  return !!(await resolveInteractiveDecisionDeviceInTransaction(db, deviceId, userId));
}

function matchesNetworkMarker(value: string | undefined, device: { id: string; public_key: string }): boolean {
  try {
    const marker = JSON.parse(value ?? "null");
    return marker?.id === device.id && marker.publicKey === device.public_key;
  } catch { return false; }
}

/** One-time explicit upgrade migration for legitimate pre-upgrade devices:
 * - native desktop controllers with `nameSource: "host"` -> interactiveDecision: true;
 * - CLI / non-native desktop controllers -> controller: true, interactiveDecision: false;
 * - legacy network markers prove login only; require re-verification by an interactive owner;
 * - unknown, unclassified, revoked or malformed legacy rows remain without decision authority. */
export async function migrateLegacyDeviceCapabilitiesInTransaction(db: HubDatabase, now = Date.now()): Promise<void> {
  if (await db.get("SELECT 1 FROM meta WHERE key=?", [DEVICE_CAPABILITIES_MIGRATED_KEY])) return;
  const rows = await db.all<{ id: string; public_key: string; role: string }>(
    "SELECT d.id,d.public_key,u.role FROM devices d JOIN users u ON u.id=d.user_id WHERE d.revoked=0",
  );
  const controllerMarkers = new Map(
    (await db.all<{ key: string; value: string }>("SELECT key,value FROM meta WHERE key>='desktop-controller:v1:' AND key<'desktop-controller:v1;'"))
      .map(entry => [entry.key, entry.value]),
  );
  const networkMarkers = new Map(
    (await db.all<{ key: string; value: string }>("SELECT key,value FROM meta WHERE key>='network-device:v1:' AND key<'network-device:v1;'"))
      .map(entry => [entry.key, entry.value]),
  );
  for (const row of rows) {
    const existing = await db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [deviceCapabilityMarkerKey(row.id)]);
    if (existing) continue;
    const isOwner = row.role === "owner";
    const ctrlRaw = controllerMarkers.get(desktopControllerMarkerKey(row.id));
    if (isOwner && matchesControllerMarker(ctrlRaw, row, true) && !row.id.startsWith("cli_")) {
      await writeDeviceCapabilitiesInTransaction(db, {
        id: row.id, publicKey: row.public_key, pairing: true, controller: true, interactiveDecision: true, source: "migrated-desktop",
      });
    } else if (matchesControllerMarker(ctrlRaw, row, false)) {
      await writeDeviceCapabilitiesInTransaction(db, {
        id: row.id, publicKey: row.public_key, pairing: isOwner, controller: true, interactiveDecision: false, source: "cli-controller",
      });
    } else if (!ctrlRaw && !row.id.startsWith("cli_") && matchesNetworkMarker(networkMarkers.get(networkDeviceMarkerKey(row.id)), row)) {
      await writeDeviceCapabilitiesInTransaction(db, {
        id: row.id, publicKey: row.public_key, pairing: isOwner, controller: false, interactiveDecision: false, source: "migrated-network",
      });
    }
  }
  await db.run("INSERT INTO meta(key,value) VALUES(?,?)", [DEVICE_CAPABILITIES_MIGRATED_KEY, JSON.stringify({ at: now })]);
}

function matchesControllerMarker(value: string | undefined, device: { id: string; public_key: string }, hostNameOnly = false): boolean {
  try {
    const marker = JSON.parse(value ?? "null");
    return marker?.id === device.id && marker.publicKey === device.public_key && (!hostNameOnly || marker.nameSource === "host");
  } catch { return false; }
}

/** Single-device lookup for request and frame authorization. */
export async function isLocalDesktopControllerInTransaction(db: HubDatabase, device: { id: string; public_key: string }): Promise<boolean> {
  const marker = await db.get<{ value: string }>(`SELECT m.value FROM meta m
    JOIN devices d ON d.id=? AND d.public_key=? AND d.revoked=0
    JOIN users u ON u.id=d.user_id AND u.role='owner' WHERE m.key=?`,
  [device.id, device.public_key, desktopControllerMarkerKey(device.id)]);
  return matchesControllerMarker(marker?.value, device);
}

/** Caller holds the DB queue. Only an exact, current owner/key binding counts.
 * Name bindings are set by native proof enrollment, never by platform or name. */
export async function localDesktopControllersInTransaction(db: HubDatabase, hostNameOnly = false): Promise<Map<string, string>> {
  const rows = await db.all<{ id: string; public_key: string }>("SELECT d.id,d.public_key FROM devices d JOIN users u ON u.id=d.user_id WHERE u.role='owner' AND d.revoked=0");
  const markers = await db.all<{ key: string; value: string }>("SELECT key,value FROM meta WHERE key>='desktop-controller:v1:' AND key<'desktop-controller:v1;'");
  const byKey = new Map(markers.map(marker => [marker.key, marker.value])), trusted = new Map<string, string>();
  for (const row of rows) {
    if (matchesControllerMarker(byKey.get(desktopControllerMarkerKey(row.id)), row, hostNameOnly)) trusted.set(row.id, row.public_key);
  }
  return trusted;
}

/** Private local-control protocol, never exposed by the HTTP pairing API. */
export const desktopControllerChallengeSchema = z.object({
  v: z.literal(1), hubPublicKey: z.string().min(32).max(256),
  deviceId: pairingSchema.shape.deviceId, publicKey: pairingSchema.shape.publicKey,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();
export type DesktopControllerChallenge = z.infer<typeof desktopControllerChallengeSchema>;
export const desktopControllerProofSchema = z.object({
  challenge: desktopControllerChallengeSchema, signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
}).strict();
export const desktopControllerEnrollmentSchema = z.object({ controller: pairingSchema, proof: desktopControllerProofSchema }).strict();
export function desktopControllerProofText(c: DesktopControllerChallenge): string {
  return `tarocub/desktop-controller/v1\0${c.hubPublicKey}\0${c.deviceId}\0${c.publicKey}\0${c.nonce}\0${c.expiresAt}`;
}
