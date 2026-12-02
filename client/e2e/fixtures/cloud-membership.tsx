import { createRoot } from "react-dom/client";
import { CloudMembershipSettings } from "../../src/CloudMembershipSettings.js";
import type { CloudAccountSurface } from "../../src/cloud-account.js";
import { setLocale } from "../../src/i18n.js";

setLocale("en");
const query = new URL(location.href).searchParams;
const phone = query.has("platform");
const scenario = query.get("scenario");
const source = query.get("platform") === "android" ? "play_store" : "app_store";
const id = "62b62ca8-96c7-4ecc-910c-66a4a366f840";
const startedAt = Date.now();
const session = { accessToken: `tb_device_${"X".repeat(43)}`, expiresAt: new Date(startedAt + 120_000).toISOString() };
let credits = phone ? "none" : "active";
let purchases = 0;
let bound = false;
let catalog = false;
const state = () => ({ id,
  checkoutReviewRequired: scenario === "pending" && purchases === 1 && Date.now() >= startedAt + 72 * 3_600_000,
  entitlement: { status: credits, expiresAt: credits === "active" ? session.expiresAt : null },
  subscription: { status: credits, expiresAt: credits === "active" ? session.expiresAt : null,
    store: credits === "active" ? "app_store" : null },
});
const account: CloudAccountSurface["account"] = {
  capabilities: async () => ({ available: true }),
  loadSession: async () => ({ session }),
  clearSession: async () => {},
  saveSession: async () => {},
  openMemberSite: async () => {},
  request: async ({ operation }) => {
    document.body.dataset.lastAccountOperation = operation;
    if (operation === "checkout") {
      if (scenario === "offline") return {status: 503, body: {}};
      if (scenario === "overlap") return {status: 200, body: {allowed: false, account: {...state(),
        storeSubscriptions: ["app_store", "play_store"].map(store => ({store, state: "active", expiresAt: session.expiresAt}))}}};
      if (scenario === "reserved") return {status: 200, body: {allowed: false, reason: "checkout_in_progress", retryAt: session.expiresAt, account: state()}};
      return {status: 200, body: {allowed: true, checkoutId: id, account: state()}};
    }
    if (operation === "pendingCheckout") {
      if (scenario === "pending-reconciled") {
        credits = "active";
        return {status: 409, body: {error: "subscription_checkout_unavailable"}};
      }
      return {status: 204, body: null};
    }
    if (operation === "cancelCheckout") return {status: 204, body: null};
    if (operation === "logout") return { status: 204, body: null };
    if (operation === "refresh" && purchases > 1) credits = "active";
    return { status: 200, body: state() };
  },
};
const store: NonNullable<CloudAccountSurface["store"]> = { name: source, bridge: {
  capabilities: async () => ({ available: true, store: "app_store" }),
  bind: async () => { bound = true; catalog = false; return { store: source, appUserId: id }; },
  offerings: async () => {
    if (!bound) throw new Error("missing account");
    catalog = true;
    return { packages: [{ id: "monthly", productId: "cloud.monthly", title: "TaroBird Cloud Monthly", price: "$8.00", period: "P1M" }] };
  },
  purchase: async ({ packageId, checkoutId }) => {
    if (!bound || !catalog || packageId !== "monthly" || checkoutId !== id) throw new Error("missing purchase permission");
    document.body.dataset.checkoutId = checkoutId;
    document.body.dataset.storeOperation = "purchase";
    purchases++;
    if (scenario === "pending" || scenario === "pending-reconciled") return {status: "pending", paymentPending: true};
    return { status: scenario === "cancel" ? "cancelled" : "submitted" };
  },
  restore: async () => {
    if (!bound) throw new Error("missing account");
    document.body.dataset.storeOperation = "restore";
    purchases++;
    return { status: "submitted" };
  },
  manage: async () => {},
  clear: async () => { bound = false; },
} };

createRoot(document.getElementById("root")!).render(<CloudMembershipSettings surface={{ account, ...(phone ? { store } : {}) }}/>);
