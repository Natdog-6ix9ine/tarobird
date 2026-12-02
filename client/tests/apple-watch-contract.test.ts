import { describe, expect, it } from "vitest";
import { newWatchPreferences, watchConversationAllowed, watchOwner, watchIdentityOwner, watchPreferencesSchema } from "../src/apple-watch-contract.js";
import type { Identity } from "../src/storage.js";

const identity: Identity = { deviceId: "device_demo", publicKey: "public_demo", hubPublicKey: "hub_demo", name: "Demo", routes: [] };
describe("Apple Watch authorization scope", () => {
  it("separates users, Hosts, devices, registrations and network authorities", () => {
    const baseline = watchOwner(identity, "user_demo", "registration_demo", "network_demo", "authority_demo");
    const variants = [
      watchOwner(identity, "user_other", "registration_demo", "network_demo", "authority_demo"),
      watchOwner({ ...identity, hubPublicKey: "hub_other" }, "user_demo", "registration_demo", "network_demo", "authority_demo"),
      watchOwner({ ...identity, deviceId: "device_other" }, "user_demo", "registration_demo", "network_demo", "authority_demo"),
      watchOwner(identity, "user_demo", "registration_other", "network_demo", "authority_demo"),
      watchOwner(identity, "user_demo", "registration_demo", "network_other", "authority_demo"),
      watchOwner(identity, "user_demo", "registration_demo", "network_demo", "authority_other"),
    ];
    expect(variants.every(value => value !== baseline)).toBe(true);
    expect(watchIdentityOwner({ ...identity, keyRef: "unused" } as Identity)).toBe(watchIdentityOwner(identity));
  });
  it("starts disabled with a fresh epoch and validates the twelve-conversation limit", () => {
    const first = newWatchPreferences("owner_demo"), second = newWatchPreferences("owner_demo");
    expect(first.enabled).toBe(false); expect(first.selectedIds).toEqual([]); expect(first.scope).not.toBe(second.scope);
    expect(watchPreferencesSchema.safeParse({ ...first, selectedIds: Array.from({ length: 13 }, (_, i) => `conv_${i}`) }).success).toBe(false);
  });
  it("only projects the current user's ordinary direct conversations", () => {
    const conversation = { id: "conv_demo", type: "direct" as const, ownerId: "user_demo", title: "Demo", botIds: ["bot_demo"], archived: false, createdAt: 0 };
    expect(watchConversationAllowed(conversation, "user_demo")).toBe(true);
    expect(watchConversationAllowed(conversation, "user_other")).toBe(false);
    for (const patch of [{ archived: true }, { hidden: true }, { type: "group" as const }, { botIds: [] }]) {
      expect(watchConversationAllowed({ ...conversation, ...patch }, "user_demo")).toBe(false);
    }
  });
});
