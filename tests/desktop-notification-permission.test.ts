import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubConnection } from "../client/src/connection.js";
import { DesktopNotificationPermissionError } from "../client/src/desktop-notifications.js";
import { enableNotifications, type NotificationState } from "../client/src/notifications.js";

vi.mock("../client/src/host-registry.js", () => ({}));

const state: NotificationState = {
  preferences: { enabled: false, quietStart: "23:00", quietEnd: "07:00", timeZone: "UTC" },
  providers: { apns: false, fcm: false, webpush: false, unifiedpush: false },
};

describe("macOS notification authorization", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each([false, true])("recovers when the permission call with request=%s never answers", async (request) => {
    vi.useFakeTimers();
    let granted = false;
    let reply: ((permission: string) => void) | undefined;
    const permissionCalls: boolean[] = [];
    vi.stubGlobal("window", { tarobotDesktop: {
      version: 1, engine: "electron", platform: "darwin", openSocket: async () => {}, on: () => () => {},
      async invoke(command: string, args: { request: boolean }) {
        if (command === "desktop_notifications_supported") return true;
        if (command !== "desktop_notification_permission") throw new Error(command);
        permissionCalls.push(args.request);
        if (granted) return "granted";
        if (args.request !== request) return "prompt";
        return new Promise<string>(resolve => { reply = resolve; });
      },
    } });
    const http = vi.fn();
    const connection = { http: async (...args: unknown[]) => { http(...args); } } as unknown as HubConnection;
    let failure: unknown;
    const initial = enableNotifications(connection, state).catch(error => { failure = error; });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(failure).toBeInstanceOf(DesktopNotificationPermissionError);
    expect(failure).toMatchObject({ systemSettings: true });
    expect(http).not.toHaveBeenCalled();

    // Permission can become available through System Settings while the first
    // command is still pending. Retry must read fresh permission immediately.
    granted = true;
    await enableNotifications(connection, state);
    reply?.(request ? "granted" : "prompt");
    await initial;
    await vi.advanceTimersByTimeAsync(0);
    expect(permissionCalls).toEqual(request ? [false, true, false] : [false, false]);
    expect(http).toHaveBeenCalledExactlyOnceWith("/api/notifications", {
      method: "PUT", body: JSON.stringify({ ...state.preferences, enabled: true }),
    });
  });
});
