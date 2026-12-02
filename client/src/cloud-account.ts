import { Capacitor, registerPlugin } from "@capacitor/core";
import { z } from "zod";
import { invoke, isElectron } from "./desktop-bridge.js";

const storeName = z.enum(["app_store", "play_store"]);
export type CloudStoreName = z.infer<typeof storeName>;
const sessionSchema = z.object({ accessToken: z.string().regex(/^tb_device_[A-Za-z0-9_-]{43}$/), expiresAt: z.iso.datetime() });
export type CloudSession = z.infer<typeof sessionSchema>;
const flowSchema = z.object({ id: z.uuid(), userCode: z.string().regex(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/),
  deviceCode: z.string().regex(/^tb_device_poll_[A-Za-z0-9_-]{43}$/), expiresIn: z.number().int().min(1).max(600),
  interval: z.number().int().min(1).max(60) });
export type CloudLoginFlow = z.infer<typeof flowSchema>;
const pollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), interval: z.number().int().min(1).max(60) }),
  sessionSchema.extend({ status: z.literal("authorized") }),
]);
const membershipSchema = z.object({
  id: z.uuid(),
  checkoutReviewRequired: z.boolean().optional(),
  entitlement: z.object({ status: z.string(), expiresAt: z.iso.datetime().nullable() }),
  storeSubscriptions: z.array(z.object({ store: storeName, expiresAt: z.iso.datetime(), state: z.enum(["active", "grace"]) })).max(2).optional(),
  subscription: z.object({ status: z.enum(["none", "active", "grace", "expired", "revoked"]), expiresAt: z.iso.datetime().nullable(), store: storeName.nullable() }).optional(),
});
export type CloudMembership = z.infer<typeof membershipSchema>;

type Response = { status: number; body: unknown; retryAfter?: number };
type CloudRequest = { operation: "start" }
  | { operation: "poll"; input: Pick<CloudLoginFlow, "id" | "deviceCode"> }
  | { operation: "checkout"; input: { accessToken: string; store: CloudStoreName } }
  | { operation: "cancelCheckout" | "pendingCheckout"; input: { accessToken: string; checkoutId: string } }
  | { operation: "me" | "refresh" | "logout"; input: Pick<CloudSession, "accessToken"> };
interface CloudAccountBridge {
  capabilities(): Promise<{ available: boolean }>;
  request(input: CloudRequest): Promise<Response>;
  loadSession(): Promise<{ session: unknown }>;
  saveSession(input: CloudSession): Promise<void>;
  clearSession(): Promise<void>;
  openMemberSite(input: { device: boolean }): Promise<void>;
}

const nativeAccount = registerPlugin<CloudAccountBridge>("CloudAccount");
const desktopAccount: CloudAccountBridge = {
  capabilities: () => invoke("desktop_cloud_account", { action: "capabilities" }),
  request: input => invoke("desktop_cloud_account", { action: "request", ...input }),
  loadSession: () => invoke("desktop_cloud_account", { action: "loadSession" }),
  saveSession: input => invoke("desktop_cloud_account", { action: "saveSession", ...input }),
  clearSession: () => invoke("desktop_cloud_account", { action: "clearSession" }),
  openMemberSite: input => invoke("desktop_cloud_account", { action: "openMemberSite", ...input }),
};

const offerSchema = z.object({ id: z.string().min(1).max(160), productId: z.string().min(1).max(220),
  title: z.string().min(1).max(255), price: z.string().min(1).max(100), period: z.string().optional() });
export type CloudOffer = z.infer<typeof offerSchema>;
interface CloudStoreBridge {
  capabilities(): Promise<{ available: boolean; store?: CloudStoreName }>;
  bind(input: Pick<CloudSession, "accessToken">): Promise<{ store: CloudStoreName; appUserId: string }>;
  offerings(): Promise<{ packages: unknown }>;
  purchase(input: { packageId: string; checkoutId: string }): Promise<{ paymentPending?: boolean; status: "submitted" | "cancelled" | "pending" }>;
  restore(): Promise<{ status: "submitted" | "cancelled" | "pending" }>;
  manage(): Promise<void>;
  clear(): Promise<void>;
}
const nativeStore = registerPlugin<CloudStoreBridge>("CloudStore");
export type CloudAccountSurface = { account: CloudAccountBridge; store?: { name: CloudStoreName; bridge: CloudStoreBridge } };

let ready: Promise<CloudAccountSurface | undefined> | undefined;
export function cloudAccountSurface(): Promise<CloudAccountSurface | undefined> {
  return ready ??= (async () => {
    if (isElectron()) return (await desktopAccount.capabilities()).available ? { account: desktopAccount } : undefined;
    if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable("CloudAccount") || !(await nativeAccount.capabilities()).available) return undefined;
    if (!Capacitor.isPluginAvailable("CloudStore")) return { account: nativeAccount };
    const { available, store } = await nativeStore.capabilities().catch(() => ({ available: false, store: undefined }));
    const name = storeName.safeParse(store);
    return { account: nativeAccount, ...(available && name.success ? { store: { name: name.data, bridge: nativeStore } } : {}) };
  })().catch(() => undefined);
}

export class CloudAccountError extends Error {
  constructor(readonly status: number, readonly retryAfter?: number) { super("cloud_account_request_failed"); }
}

function check(response: Response, status: number) {
  if (response.status !== status) throw new CloudAccountError(response.status, response.retryAfter);
  return response.body;
}

export async function startCloudLogin(account: CloudAccountBridge) {
  return flowSchema.parse(check(await account.request({ operation: "start" }), 201));
}

export async function pollCloudLogin(account: CloudAccountBridge, { id, deviceCode }: CloudLoginFlow) {
  return pollSchema.parse(check(await account.request({ operation: "poll", input: { id, deviceCode } }), 200));
}

export async function loadCloudSession(account: CloudAccountBridge) {
  const { session } = await account.loadSession();
  if (session === null) return null;
  const result = sessionSchema.parse(session);
  if (Date.parse(result.expiresAt) <= Date.now()) {
    await account.clearSession();
    return null;
  }
  return result;
}

export async function getCloudMembership(account: CloudAccountBridge, { accessToken }: CloudSession, refresh = false) {
  return membershipSchema.parse(check(await account.request({ operation: refresh ? "refresh" : "me", input: { accessToken } }), 200));
}

export async function signOutCloudAccount(account: CloudAccountBridge, { accessToken }: CloudSession) {
  const response = await account.request({ operation: "logout", input: { accessToken } });
  if (![204, 401, 404].includes(response.status)) check(response, 204);
  await account.clearSession();
}

export async function bindCloudStore(store: NonNullable<CloudAccountSurface["store"]>, session: CloudSession, member: CloudMembership) {
  const binding = await store.bridge.bind({ accessToken: session.accessToken });
  if (binding.appUserId !== member.id || binding.store !== store.name) {
    await store.bridge.clear();
    throw new Error("cloud_store_account_mismatch");
  }
  return store.bridge;
}

export async function getCloudOffers(bridge: CloudStoreBridge) {
  return offerSchema.array().max(20).parse((await bridge.offerings()).packages)
    .filter(offer => /^P[1-9][0-9]{0,2}[DWMY]$/.test(offer.period ?? ""));
}

const checkoutSchema = z.discriminatedUnion("allowed", [
  z.object({ allowed: z.literal(true), account: membershipSchema, checkoutId: z.uuid() }),
  z.object({ allowed: z.literal(false), account: membershipSchema, retryAt: z.iso.datetime().optional(),
    reason: z.string().optional() }),
]);

export async function confirmCloudCheckout(account: CloudAccountBridge, session: CloudSession, store: CloudStoreName) {
  return checkoutSchema.parse(check(await account.request({ operation: "checkout", input: {accessToken: session.accessToken, store} }), 200));
}

export async function cancelCloudCheckout(account: CloudAccountBridge, session: CloudSession, checkoutId: string) {
  check(await account.request({ operation: "cancelCheckout", input: {accessToken: session.accessToken, checkoutId} }), 204);
}

export async function reportPendingCheckout(account: CloudAccountBridge, session: CloudSession, checkoutId: string) {
  check(await account.request({ operation: "pendingCheckout", input: {accessToken: session.accessToken, checkoutId} }), 204);
}
