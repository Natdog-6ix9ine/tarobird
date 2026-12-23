import { describe, expect, it } from "vitest";

import {
  APPROVAL_BRIDGE_FETCH_TIMEOUT_MS,
  APPROVAL_BRIDGE_HEARTBEAT_MS,
  CORE_APPROVAL_TIMEOUT_MS,
} from "../src/core/shared/approval-timeouts.js";

describe("approval timeout boundaries", () => {
  it("disables automatic expiry for owner-facing approvals and bridge waits while keeping bridge heartbeats active", () => {
    expect(CORE_APPROVAL_TIMEOUT_MS).toBeNull();
    expect(APPROVAL_BRIDGE_FETCH_TIMEOUT_MS).toBeNull();
    expect(APPROVAL_BRIDGE_HEARTBEAT_MS).toBeGreaterThan(0);
    expect(APPROVAL_BRIDGE_HEARTBEAT_MS).toBeLessThanOrEqual(30_000);
  });
});
