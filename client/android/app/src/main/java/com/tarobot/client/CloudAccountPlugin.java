package com.tarobot.client;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.HttpUrl;
import org.json.JSONObject;

@CapacitorPlugin(name = "CloudAccount")
public final class CloudAccountPlugin extends Plugin {
    private static final ExecutorService VAULT = Executors.newSingleThreadExecutor();

    @PluginMethod public void capabilities(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> call.resolve(new JSObject().put("available", CloudPlatform.origin() != null)));
    }

    @PluginMethod public void openMemberSite(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            HttpUrl origin = CloudPlatform.origin();
            if (origin == null) { call.reject("cloud_unavailable"); return; }
            HttpUrl.Builder page = origin.newBuilder().encodedPath("/member/");
            if (Boolean.TRUE.equals(call.getBoolean("device", false))) page.addQueryParameter("device", "1");
            CloudPlatform.open(getActivity(), page.build().toString(), call);
        });
    }

    @PluginMethod public void request(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            String operation = call.getString("operation", "");
            String path;
            String method = "POST";
            JSObject input = call.getObject("input", new JSObject());
            JSONObject body = null;
            String token = null;
            switch (operation) {
                case "start" -> path = "/v1/device-auth/start";
                case "poll" -> {
                    String id = input.getString("id"), code = input.getString("deviceCode");
                    if (!CloudPlatform.uuid(id) || code == null || !code.matches("[A-Za-z0-9_-]{16,192}")) {
                        call.reject("cloud_invalid_input");
                        return;
                    }
                    body = new JSObject().put("id", id).put("deviceCode", code);
                    path = "/v1/device-auth/poll";
                }
                case "checkout", "cancelCheckout", "pendingCheckout" -> {
                    token = input.getString("accessToken");
                    if (BuildConfig.TAROBOT_IN_APP_UPDATES || !CloudPlatform.tokenValid(token)) { call.reject("cloud_invalid_input"); return; }
                    path = "/v1/me/subscription/checkout";
                    if (operation.equals("checkout")) {
                        if (!"play_store".equals(input.getString("store"))) { call.reject("cloud_invalid_input"); return; }
                        body = new JSObject().put("store", "play_store");
                    } else {
                        String id = input.getString("checkoutId");
                        if (!CloudPlatform.uuid(id)) { call.reject("cloud_invalid_input"); return; }
                        path += "/" + id;
                        if (operation.equals("pendingCheckout")) path += "/pending";
                        else method = "DELETE";
                    }
                }
                case "me", "refresh", "logout" -> {
                    token = input.getString("accessToken");
                    if (!CloudPlatform.tokenValid(token)) { call.reject("cloud_invalid_input"); return; }
                    path = operation.equals("me") ? "/v1/me" : operation.equals("refresh") ? "/v1/me/subscription/refresh" : "/v1/device-auth/logout";
                    if (operation.equals("me")) method = "GET";
                }
                default -> { call.reject("cloud_invalid_operation"); return; }
            }
            CloudPlatform.request(path, method, body, token, new CloudPlatform.Receipt() {
                @Override public void received(int status, Object body, Integer retryAfter) {
                    JSObject result = new JSObject().put("status", status).put("body", body);
                    if (retryAfter != null) result.put("retryAfter", retryAfter.intValue());
                    call.resolve(result);
                }
                @Override public void failed(String code) { call.reject(code); }
            });
        });
    }

    @PluginMethod public void loadSession(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> VAULT.execute(() -> {
            JSONObject value = CloudSessionVault.load(getContext());
            call.resolve(new JSObject().put("session", value == null ? JSONObject.NULL : value));
        }));
    }

    @PluginMethod public void saveSession(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            String token = call.getString("accessToken"), expiry = call.getString("expiresAt");
            if (!CloudPlatform.tokenValid(token) || CloudPlatform.expiry(expiry) <= System.currentTimeMillis()) {
                call.reject("cloud_invalid_input");
                return;
            }
            VAULT.execute(() -> {
                try { CloudSessionVault.save(getContext(), token, expiry); call.resolve(); }
                catch (Exception failed) { call.reject("cloud_vault_failed"); }
            });
        });
    }

    @PluginMethod public void clearSession(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> VAULT.execute(() -> {
            try { CloudSessionVault.clear(getContext()); call.resolve(); }
            catch (Exception failed) { call.reject("cloud_vault_failed"); }
        }));
    }
}
