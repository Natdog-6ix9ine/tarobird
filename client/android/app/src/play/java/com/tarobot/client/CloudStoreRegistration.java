package com.tarobot.client;

final class CloudStoreRegistration {
    private CloudStoreRegistration() {}
    static void register(MainActivity activity) { activity.registerPlugin(CloudStorePlugin.class); }
}
