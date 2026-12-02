package com.tarobot.client;

import android.content.Context;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import okhttp3.HttpUrl;
import org.json.JSONObject;

/** A separate slot in the app's AndroidKeyStore-backed vault. */
final class CloudSessionVault {
    private CloudSessionVault() {}

    private static String key() throws Exception {
        HttpUrl origin = CloudPlatform.origin();
        if (origin == null) return null;
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(origin.toString().getBytes(StandardCharsets.UTF_8));
        return "cloud-session-v1-" + Base64.encodeToString(hash, Base64.NO_WRAP | Base64.NO_PADDING | Base64.URL_SAFE);
    }

    static JSONObject load(Context context) {
        try {
            String key = key();
            if (key == null) return null;
            DeviceKeyStore vault = new DeviceKeyStore(context);
            String saved = vault.read(key, false);
            if (saved == null) return null;
            JSONObject session = new JSONObject(saved);
            if (CloudPlatform.tokenValid(session.optString("accessToken")) && CloudPlatform.expiry(session.optString("expiresAt")) > System.currentTimeMillis()) {
                return session;
            }
            vault.remove(key, false);
        } catch (Exception unreadable) {
            // A restored preference whose device key is unavailable cannot revive a session.
        }
        return null;
    }

    static void save(Context context, String token, String expiresAt) throws Exception {
        String key = key();
        if (key == null) throw new IllegalStateException("cloud_unavailable");
        new DeviceKeyStore(context).write(key, new JSONObject().put("accessToken", token).put("expiresAt", expiresAt).toString());
    }

    static void clear(Context context) throws Exception {
        String key = key();
        if (key != null) new DeviceKeyStore(context).remove(key, false);
    }
}
