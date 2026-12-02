package com.tarobot.client;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import java.io.IOException;
import java.text.ParsePosition;
import java.text.SimpleDateFormat;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;
import org.json.JSONTokener;

final class CloudPlatform {
    private static final int MAX_REPLY = 96 * 1024;
    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .callTimeout(12, TimeUnit.SECONDS)
        .build();
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");

    private CloudPlatform() {}

    static HttpUrl origin() {
        HttpUrl value = HttpUrl.parse(BuildConfig.TAROBIRD_CLOUD_ORIGIN);
        if (value == null || !value.isHttps() || !value.encodedPath().equals("/") || value.query() != null
            || value.fragment() != null || !value.username().isEmpty() || !value.password().isEmpty()) return null;
        return value;
    }

    static boolean tokenValid(String token) {
        return token != null && token.matches("tb_device_[A-Za-z0-9_-]{43}");
    }

    static boolean uuid(String value) {
        return value != null && value.matches("(?i)[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}");
    }

    static long expiry(String value) {
        if (value == null || !value.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{3})?Z")) return 0;
        SimpleDateFormat parser = new SimpleDateFormat(value.length() == 24 ? "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'" : "yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.ROOT);
        parser.setLenient(false);
        parser.setTimeZone(TimeZone.getTimeZone("UTC"));
        java.util.Date date = parser.parse(value, new ParsePosition(0));
        return date == null ? 0 : date.getTime();
    }

    static void inApp(Plugin plugin, PluginCall call, Runnable work) {
        Activity activity = plugin.getActivity();
        if (activity == null) { call.reject("cloud_ui_unavailable"); return; }
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed() || plugin.getBridge() == null) {
                call.reject("cloud_ui_unavailable");
                return;
            }
            String location = plugin.getBridge().getWebView().getUrl();
            HttpUrl page = location == null ? null : HttpUrl.parse(location);
            if (page == null || !page.isHttps() || !page.host().equals("localhost") || page.port() != 443
                || !page.username().isEmpty() || !page.password().isEmpty()) {
                call.reject("cloud_ui_unavailable");
                return;
            }
            work.run();
        });
    }

    static void open(Activity activity, String address, PluginCall call) {
        try {
            activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(address)).addCategory(Intent.CATEGORY_BROWSABLE));
            call.resolve();
        } catch (RuntimeException error) {
            call.reject("cloud_browser_unavailable");
        }
    }

    interface Receipt {
        void received(int status, Object body, Integer retryAfter);
        void failed(String code);
    }

    static void request(String path, String method, JSONObject body, String token, Receipt receipt) {
        HttpUrl base = origin();
        if (base == null) { receipt.failed("cloud_unavailable"); return; }
        // All callers use compiled-in paths on this origin.
        HttpUrl url = base.resolve(path);
        if (url == null || !url.isHttps() || !url.host().equals(base.host()) || url.port() != base.port()) {
            receipt.failed("cloud_unavailable");
            return;
        }
        Request.Builder request = new Request.Builder().url(url).header("Accept", "application/json").header("Cache-Control", "no-store");
        if (token != null) request.header("Authorization", "Bearer " + token);
        if ("DELETE".equals(method)) request.delete();
        else if ("POST".equals(method)) request.post(body == null ? RequestBody.create("", null) : RequestBody.create(body.toString(), JSON));
        HTTP.newCall(request.build()).enqueue(new Callback() {
            @Override public void onFailure(Call call, IOException error) { receipt.failed("cloud_network_error"); }
            @Override public void onResponse(Call call, Response response) {
                try (Response current = response) {
                    if (current.code() >= 300 && current.code() < 400) { receipt.failed("cloud_invalid_response"); return; }
                    ResponseBody data = current.body();
                    if (data != null && data.source().request(MAX_REPLY + 1L)) {
                        receipt.failed("cloud_invalid_response");
                        return;
                    }
                    String text = data == null ? "" : data.string();
                    Object parsed = text.isEmpty() ? JSONObject.NULL : new JSONTokener(text).nextValue();
                    String delay = current.header("Retry-After");
                    Integer retryAfter = delay != null && delay.matches("[0-9]{1,6}") ? Integer.valueOf(delay) : null;
                    receipt.received(current.code(), parsed, retryAfter);
                } catch (Exception invalid) {
                    receipt.failed("cloud_invalid_response");
                }
            }
        });
    }
}
