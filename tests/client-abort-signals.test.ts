import { afterEach, expect, it, vi } from "vitest";
import { anySignal, timeoutSignal } from "../client/src/abort-signals.js";
type AbortSignalStatics = { any?: typeof AbortSignal.any; timeout?: typeof AbortSignal.timeout };
const abortStatics: AbortSignalStatics = AbortSignal;
const nativeAbortStatics = { any: abortStatics.any, timeout: abortStatics.timeout };
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  abortStatics.any = nativeAbortStatics.any;
  abortStatics.timeout = nativeAbortStatics.timeout;
});
it("falls back on old WebKit and retains timeout reason", async () => {
  abortStatics.any = undefined;
  abortStatics.timeout = undefined;
  vi.useFakeTimers();
  const source = new AbortController(), signal = anySignal([source.signal, timeoutSignal(20)]);
  await vi.advanceTimersByTimeAsync(20);
  expect(signal.aborted).toBe(true); expect(signal.reason.name).toBe("TimeoutError");
  const reason = new Error("stopped"); source.abort(reason);
  expect(anySignal([source.signal]).reason).toBe(reason);
});
