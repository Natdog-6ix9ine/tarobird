/** Exponential backoff with jitter, shared by background retries that would
 * otherwise re-run on every connection-state change. */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, Math.min(attempt - 1, 20)));
  // ±20% jitter keeps several devices from retrying in lockstep.
  return Math.round(exponential * (0.8 + random() * 0.4));
}

/** Tracks failures per key: `ready` says whether another attempt is due. */
export class BackoffGate {
  private readonly entries = new Map<string, { attempts: number; nextAt: number }>();
  constructor(private readonly baseMs: number, private readonly maxMs: number, private readonly now: () => number = Date.now) {}
  ready(key: string): boolean { const entry = this.entries.get(key); return !entry || this.now() >= entry.nextAt; }
  attempts(key: string): number { return this.entries.get(key)?.attempts ?? 0; }
  /** Records a failure and returns the delay until the next attempt. */
  failed(key: string): number {
    const attempts = this.attempts(key) + 1, delay = backoffDelay(attempts, this.baseMs, this.maxMs);
    this.entries.set(key, { attempts, nextAt: this.now() + delay });
    return delay;
  }
  succeeded(key: string): void { this.entries.delete(key); }
}

/** A 4xx other than timeout/rate limit/expired session will not change by retrying. */
export function permanentHttpFailure(error: unknown): boolean {
  const status = typeof error === "object" && error !== null && "status" in error ? (error as { status: unknown }).status : undefined;
  if (typeof status !== "number" || status < 400 || status >= 500) return false;
  return ![401, 408, 425, 429].includes(status);
}
