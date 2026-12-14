import { describe, expect, it } from "vitest";
import { BackoffGate, backoffDelay, permanentHttpFailure } from "../src/retry-backoff.js";
import { HubHttpError } from "../src/http-error.js";

describe("retry backoff", () => {
  it("grows exponentially with bounded jitter and a ceiling", () => {
    expect(backoffDelay(1, 1_000, 60_000, () => 0.5)).toBe(1_000);
    expect(backoffDelay(3, 1_000, 60_000, () => 0.5)).toBe(4_000);
    expect(backoffDelay(30, 1_000, 60_000, () => 0.5)).toBe(60_000);
    expect(backoffDelay(1, 1_000, 60_000, () => 0)).toBe(800);
    expect(backoffDelay(1, 1_000, 60_000, () => 0.999999)).toBe(1_200);
  });
  it("gates attempts per key until the delay passes and resets on success", () => {
    let now = 0;
    const gate = new BackoffGate(1_000, 10_000, () => now);
    expect(gate.ready("a")).toBe(true);
    const delay = gate.failed("a");
    expect(gate.ready("a")).toBe(false);
    expect(gate.ready("b")).toBe(true);
    now += delay;
    expect(gate.ready("a")).toBe(true);
    expect(gate.attempts("a")).toBe(1);
    gate.succeeded("a");
    expect(gate.attempts("a")).toBe(0);
  });
  it("treats only non-retryable client errors as permanent", () => {
    expect(permanentHttpFailure(new HubHttpError(403, "forbidden"))).toBe(true);
    expect(permanentHttpFailure(new HubHttpError(404, "device_not_found"))).toBe(true);
    expect(permanentHttpFailure(new HubHttpError(429, "rate_limited"))).toBe(false);
    expect(permanentHttpFailure(new HubHttpError(401, "token_expired_or_invalid"))).toBe(false);
    expect(permanentHttpFailure(new HubHttpError(503, "bot_offline"))).toBe(false);
    expect(permanentHttpFailure(new Error("network"))).toBe(false);
  });
});
