import { expect, it } from "vitest";
import { capabilityProfile, type BotCapability } from "../src/client-protocol/capabilities.js";

const entry = (id: string, kind: BotCapability["kind"], name: string, status: BotCapability["status"] = "configured"): BotCapability => ({ id, kind, name, status, scope: "user", source: "fixture", description: "" });

it("persists capabilities by catalog ID and ignores unsafe or disabled names", () => {
  const entries = [entry("skill", "skill", "grill-me"), entry("server-a", "mcp", "tools-a"), entry("server-b", "mcp", "tools-b"), entry("off", "mcp", "off", "disabled"), entry("invalid", "mcp", "not.a.key")];
  expect(capabilityProfile(entries, ["skill", "server-a", "server-a"])).toEqual({ skills: ["grill-me"], enabledMcp: ["tools-a"], disabledMcp: ["tools-b"] });
  expect(capabilityProfile(entries, ["off"])).toBeUndefined();
  expect(capabilityProfile(entries, ["invalid"])).toBeUndefined();
  expect(capabilityProfile(entries, ["skill"])?.disabledMcp).toEqual([]);
});
