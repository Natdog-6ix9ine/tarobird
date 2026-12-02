package com.tarobot.client;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.revenuecat.purchases.CustomerInfo;
import com.revenuecat.purchases.Offering;
import com.revenuecat.purchases.Offerings;
import com.revenuecat.purchases.Package;
import com.revenuecat.purchases.ProductType;
import com.revenuecat.purchases.PurchaseParams;
import com.revenuecat.purchases.Purchases;
import com.revenuecat.purchases.PurchasesConfiguration;
import com.revenuecat.purchases.PurchasesError;
import com.revenuecat.purchases.PurchasesErrorCode;
import com.revenuecat.purchases.interfaces.LogInCallback;
import com.revenuecat.purchases.interfaces.PurchaseCallback;
import com.revenuecat.purchases.interfaces.ReceiveCustomerInfoCallback;
import com.revenuecat.purchases.interfaces.ReceiveOfferingsCallback;
import com.revenuecat.purchases.models.StoreProduct;
import com.revenuecat.purchases.models.StoreTransaction;
import com.revenuecat.purchases.models.SubscriptionOption;
import java.util.LinkedHashMap;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/** Store calls and account switches are serialized on Android's main thread.
 * Store authorization is independent from the Cloud subscription entitlement. */
@CapacitorPlugin(name = "CloudStore")
public final class CloudStorePlugin extends Plugin {
    private static final String STORE = "play_store";
    private static final Handler UI = new Handler(Looper.getMainLooper());
    private static final Map<String, Package> CATALOG = new LinkedHashMap<>();
    private static boolean busy;
    private static long generation;
    private static String bound;
    private static String boundAccessToken;
    private static String configuredKey;

    @PluginMethod public void capabilities(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> call.resolve(new JSObject()
            .put("available", CloudPlatform.origin() != null).put("store", STORE)));
    }

    @PluginMethod public void clear(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            generation++;
            dropBinding();
            // Do not logOut: RevenueCat immediately creates an anonymous user.
            // If a StoreKit/Play sheet is open it finishes under its original identity.
            call.resolve();
        });
    }

    @PluginMethod public void bind(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            String token = call.getString("accessToken");
            if (!CloudPlatform.tokenValid(token)) { call.reject("cloud_invalid_input"); return; }
            Long revision = begin(call, false);
            if (revision == null) return;
            dropBinding();
            CloudPlatform.request("/v1/billing/mobile?store=" + STORE, "GET", null, token, new CloudPlatform.Receipt() {
                @Override public void received(int status, Object body, Integer retryAfter) {
                    UI.post(() -> {
                        if (generation != revision) { finish(call, revision); return; }
                        if (status != 200 || !(body instanceof JSONObject config)) {
                            if (finish(call, revision)) call.reject("cloud_store_unavailable");
                            return;
                        }
                        String appUserId = config.optString("appUserId"), key = config.optString("apiKey");
                        if (!CloudPlatform.uuid(appUserId) || !key.matches("goog_[A-Za-z0-9_]{8,160}") ||
                            configuredKey != null && !configuredKey.equals(key)) {
                            if (finish(call, revision)) call.reject("cloud_store_unavailable");
                            return;
                        }
                        bindSdk(call, revision, appUserId, key, token);
                    });
                }
                @Override public void failed(String code) { finishError(call, revision, code); }
            });
        });
    }

    private void bindSdk(PluginCall call, long revision, String appUserId, String key, String accessToken) {
        try {
            if (!Purchases.isConfigured()) {
                Purchases.configure(new PurchasesConfiguration.Builder(getContext().getApplicationContext(), key)
                    .appUserID(appUserId)
                    .showInAppMessagesAutomatically(false)
                    .automaticDeviceIdentifierCollectionEnabled(false)
                    .build());
                configuredKey = key;
            }
            Purchases sdk = Purchases.getSharedInstance();
            if (sdk.getAppUserID().equals(appUserId)) { bindComplete(call, revision, appUserId, accessToken); return; }
            sdk.logIn(appUserId, new LogInCallback() {
                @Override public void onReceived(CustomerInfo info, boolean created) {
                    UI.post(() -> bindComplete(call, revision, appUserId, accessToken));
                }
                @Override public void onError(PurchasesError error) { finishError(call, revision, "cloud_store_failed"); }
            });
        } catch (RuntimeException failed) {
            if (finish(call, revision)) call.reject("cloud_store_failed");
        }
    }

    private static void bindComplete(PluginCall call, long revision, String appUserId, String accessToken) {
        if (!finish(call, revision)) return;
        if (!Purchases.getSharedInstance().getAppUserID().equals(appUserId)) { call.reject("cloud_store_session_changed"); return; }
        bound = appUserId;
        boundAccessToken = accessToken;
        call.resolve(new JSObject().put("store", STORE).put("appUserId", appUserId));
    }

    @PluginMethod public void offerings(PluginCall call) {
        withBound(call, false, revision -> {
            CATALOG.clear();
            Purchases.getSharedInstance().getOfferings(new ReceiveOfferingsCallback() {
                @Override public void onReceived(Offerings offerings) {
                    UI.post(() -> {
                        if (!finish(call, revision)) return;
                        JSONArray items = new JSONArray();
                        Offering current = offerings.getCurrent();
                        if (current != null) {
                            for (Package item : current.getAvailablePackages()) {
                                StoreProduct product = item.getProduct();
                                SubscriptionOption plan = product.getDefaultOption();
                                if (product.getType() != ProductType.SUBS || plan == null || plan.isPrepaid()
                                    || product.getPeriod() == null || CATALOG.containsKey(item.getIdentifier())) continue;
                                CATALOG.put(item.getIdentifier(), item);
                                JSObject display = new JSObject().put("id", item.getIdentifier()).put("productId", product.getId())
                                    .put("title", product.getTitle()).put("price", product.getPrice().getFormatted())
                                    .put("period", product.getPeriod().getIso8601());
                                items.put(display);
                            }
                        }
                        call.resolve(new JSObject().put("packages", items));
                    });
                }
                @Override public void onError(PurchasesError error) { finishError(call, revision, "cloud_store_failed"); }
            });
        });
    }

    @PluginMethod public void purchase(PluginCall call) {
        withBound(call, true, revision -> {
            Package item = CATALOG.get(call.getString("packageId"));
            if (item == null) { if (finish(call, revision)) call.reject("cloud_store_package_not_found"); return; }
            String checkoutId = call.getString("checkoutId");
            if (!CloudPlatform.uuid(checkoutId)) { if (finish(call, revision)) call.reject("cloud_invalid_input"); return; }
            String path = "/v1/me/subscription/checkout/" + checkoutId + "/start";
            CloudPlatform.request(path, "POST", new JSObject().put("store", STORE), boundAccessToken, new CloudPlatform.Receipt() {
                @Override public void received(int status, Object body, Integer retryAfter) {
                    UI.post(() -> {
                        if (generation != revision) { finish(call, revision); return; }
                        if (status != 204) {
                            if (finish(call, revision)) call.reject("cloud_store_checkout_unavailable");
                            return;
                        }
                        run(call, revision, ignored -> openPurchase(call, revision, item));
                    });
                }
                @Override public void failed(String code) { finishError(call, revision, code); }
            });
        });
    }

    private void openPurchase(PluginCall call, long revision, Package item) {
        Purchases.getSharedInstance().purchase(new PurchaseParams.Builder(getActivity(), item).build(), new PurchaseCallback() {
            @Override public void onCompleted(StoreTransaction transaction, CustomerInfo info) { result(call, revision, "submitted"); }
            @Override public void onError(PurchasesError error, boolean userCancelled) {
                if (userCancelled || error.getCode() == PurchasesErrorCode.PurchaseCancelledError) result(call, revision, "cancelled");
                else if (error.getCode() == PurchasesErrorCode.PaymentPendingError) result(call, revision, "pending");
                else finishError(call, revision, "cloud_store_failed");
            }
        });
    }

    @PluginMethod public void restore(PluginCall call) {
        withBound(call, true, revision -> Purchases.getSharedInstance().restorePurchases(new ReceiveCustomerInfoCallback() {
            @Override public void onReceived(CustomerInfo info) { result(call, revision, "submitted"); }
            @Override public void onError(PurchasesError error) { finishError(call, revision, "cloud_store_failed"); }
        }));
    }

    @PluginMethod public void manage(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            if (CloudPlatform.origin() == null) { call.reject("cloud_store_unavailable"); return; }
            String url = Uri.parse("https://play.google.com/store/account/subscriptions").buildUpon()
                .appendQueryParameter("package", getContext().getPackageName()).build().toString();
            CloudPlatform.open(getActivity(), url, call);
        });
    }

    private interface StoreOperation { void run(long revision); }

    private void withBound(PluginCall call, boolean revalidate, StoreOperation operation) {
        CloudPlatform.inApp(this, call, () -> {
            Long revision = begin(call, true);
            if (revision == null) return;
            if (!revalidate) { run(call, revision, operation); return; }
            // The signed-in page may have been suspended while its token expired.
            // Ask the Cloud authority before opening a charge or restoration flow.
            CloudPlatform.request("/v1/billing/mobile?store=" + STORE, "GET", null, boundAccessToken, new CloudPlatform.Receipt() {
                @Override public void received(int status, Object body, Integer retryAfter) {
                    UI.post(() -> {
                        if (generation != revision) { finish(call, revision); return; }
                        if (status != 200 || !(body instanceof JSONObject config) || !config.optString("appUserId").equals(bound)
                            || !config.optString("apiKey").equals(configuredKey)) {
                            dropBinding();
                            if (finish(call, revision)) call.reject("cloud_store_sign_in_required");
                            return;
                        }
                        run(call, revision, operation);
                    });
                }
                @Override public void failed(String code) { finishError(call, revision, code); }
            });
        });
    }

    private static void run(PluginCall call, long revision, StoreOperation operation) {
        try { operation.run(revision); }
        catch (RuntimeException failed) { if (finish(call, revision)) call.reject("cloud_store_failed"); }
    }

    private static void dropBinding() {
        bound = null;
        boundAccessToken = null;
        CATALOG.clear();
    }

    private static Long begin(PluginCall call, boolean requiresAccount) {
        if (CloudPlatform.origin() == null) { call.reject("cloud_store_unavailable"); return null; }
        if (busy) { call.reject("cloud_store_busy"); return null; }
        if (requiresAccount && (bound == null || boundAccessToken == null || !Purchases.isConfigured() || !Purchases.getSharedInstance().getAppUserID().equals(bound))) {
            call.reject("cloud_store_sign_in_required");
            return null;
        }
        busy = true;
        return generation;
    }

    private static boolean finish(PluginCall call, long revision) {
        busy = false;
        if (generation == revision) return true;
        call.reject("cloud_store_session_changed");
        return false;
    }

    private void finishError(PluginCall call, long revision, String code) {
        UI.post(() -> { if (finish(call, revision)) call.reject(code); });
    }

    private void result(PluginCall call, long revision, String status) {
        UI.post(() -> { if (finish(call, revision)) call.resolve(new JSObject().put("status", status).put("paymentPending", "pending".equals(status))); });
    }
}
