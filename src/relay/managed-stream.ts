import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";

type CreditRequest = { maximum: number; grant: (bytes: number) => void };

/** One bounded token bucket per Host, shared by both directions and all streams.
 * Each paused stream direction holds at most one waiting credit request. */
export class HostBandwidth {
  private credits = 0;
  private last = performance.now();
  private queue = new Set<CreditRequest>();
  private timer?: NodeJS.Timeout;
  private rate: number | null = null;

  setRate(rate: number | null) {
    if (this.rate === rate) return;
    this.rate = rate;
    this.credits = Math.min(rate ?? 0, 16_384);
    this.last = performance.now();
    this.drain();
  }

  request(maximum: number, grant: (bytes: number) => void) {
    const request = { maximum, grant };
    this.queue.add(request);
    this.drain();
    return () => { this.queue.delete(request); };
  }

  private drain() {
    clearTimeout(this.timer);
    const now = performance.now();
    if (this.rate !== null) {
      this.credits = Math.min(Math.min(this.rate, 16_384), this.credits + (now - this.last) * this.rate / 1000);
    }
    this.last = now;
    for (const request of this.queue) {
      const count = this.rate === null ? request.maximum : Math.min(request.maximum, Math.floor(this.credits), 16_384);
      if (count <= 0) break;
      this.queue.delete(request);
      if (this.rate !== null) this.credits -= count;
      request.grant(count);
    }
    if (this.queue.size && this.rate !== null) {
      const quantum = Math.min(4096, Math.max(1, Math.ceil(this.rate / 50)));
      this.timer = setTimeout(() => this.drain(), Math.max(1, Math.ceil((quantum - this.credits) * 1000 / this.rate)));
      this.timer.unref();
    }
  }
}

/** Keep one chunk per direction in flight; pause the source until the destination
 * accepts it. Delayed FIN follows the last metered write, including the ClientHello. */
export function forwardManaged(source: Socket, destination: Socket, initial: Buffer, bucket: HostBandwidth,
  permitted: () => boolean, onBytes: (n: number) => void) {
  let pending = false;
  let ended = false;
  let cancel: (() => void) | undefined;
  const stop = () => { cancel?.(); source.off("data", write); };
  const abort = () => { stop(); source.destroy(); destination.destroy(); };
  source.once("error", abort);
  destination.once("error", abort);
  destination.once("close", () => {
    stop();
    if (!destination.writableFinished && !source.destroyed) source.destroy();
  });
  source.once("close", () => { if (!source.readableEnded) abort(); });
  source.once("end", () => { ended = true; if (!pending) destination.end(); });
  function write(chunk: Buffer) {
    source.pause();
    pending = true;
    let offset = 0;
    function advance() {
      if (!permitted() || destination.destroyed) { abort(); return; }
      if (offset === chunk.length) {
        pending = false;
        if (ended) destination.end();
        else source.resume();
        return;
      }
      cancel = bucket.request(chunk.length - offset, count => {
        if (!permitted() || destination.destroyed) { abort(); return; }
        const piece = chunk.subarray(offset, offset + count);
        offset += count;
        try {
          destination.write(piece, err => { if (err) abort(); else advance(); });
          onBytes(count);
        } catch { abort(); }
      });
    }
    advance();
  }
  source.on("data", write);
  if (initial.length) write(initial); else source.resume();
}
