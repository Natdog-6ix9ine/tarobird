import { mkdir, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { JsonStore } from "../state/json-store.js";
import { generation } from "./managed-manifest.js";

const minuteMs = 60_000;
const retentionMinutes = 48 * 60;
const maximumReportedHostsPerMinute = 6000;
const minuteName = /^usage-(\d{1,10})\.json$/;
const rowSchema = z.object({ hostId: z.uuid(), bytesUp: generation, bytesDown: generation });
const batchSchema = z.array(rowSchema).max(maximumReportedHostsPerMinute);
const currentSchema = z.object({
  closedThrough: z.int().min(-1),
  minutes: z.object({ minute: z.int().nonnegative(), rows: batchSchema }).array().max(10),
});
type Stored = z.infer<typeof rowSchema>;
export type ManagedUsageEntry = Stored & { minute: string };
type Counter = { up: bigint; down: bigint };

function asMinute(now: number) {
  return Math.floor(now / minuteMs);
}

function encodeMinute(minute: number) {
  return new Date(minute * minuteMs).toISOString().replace(".000Z", "Z");
}

export class ManagedUsage {
  private closedThrough = -1;
  private sealedThrough = -1;
  private readonly pending = new Map<number, Map<string, Counter>>();
  private readonly checkpoint: JsonStore<z.infer<typeof currentSchema>>;

  constructor(
    private readonly directory: string,
    private readonly now: () => number = Date.now,
  ) {
    this.checkpoint = new JsonStore(path.join(directory, "current.json"), value => currentSchema.parse(value));
  }

  async restore() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const sealed = new Set(await readdir(this.directory));
    const stored = await this.checkpoint.read({ closedThrough: -1, minutes: [] });
    this.closedThrough = stored.closedThrough;
    this.sealedThrough = stored.closedThrough;
    for (const { minute, rows } of stored.minutes) {
      if (sealed.has(`usage-${minute}.json`) || minute < asMinute(this.now()) - retentionMinutes) continue;
      this.pending.set(minute, new Map(rows.map(row => [row.hostId, { up: BigInt(row.bytesUp), down: BigInt(row.bytesDown) }])));
    }
  }

  count(hostId: string, bytesUp: number, bytesDown: number) {
    if (!bytesUp && !bytesDown) return;
    const minute = asMinute(this.now());
    if (minute <= this.closedThrough) return;
    let counters = this.pending.get(minute);
    if (!counters) {
      counters = new Map();
      this.pending.set(minute, counters);
    }
    const counter = counters.get(hostId) ?? { up: 0n, down: 0n };
    counter.up += BigInt(bytesUp);
    counter.down += BigInt(bytesDown);
    counters.set(hostId, counter);
  }

  private storeMinute(minute: number) {
    return new JsonStore<{ rows: Stored[] }>(path.join(this.directory, `usage-${minute}.json`), value => z.object({ rows: batchSchema }).parse(value));
  }

  private rows(counters: Map<string, Counter>): Stored[] {
    return [...counters].map(([hostId, value]) => ({
      hostId, bytesUp: value.up.toString(), bytesDown: value.down.toString(),
    }));
  }

  async checkpointAndSeal() {
    const currentMinute = asMinute(this.now());
    this.closedThrough = Math.max(this.closedThrough, currentMinute - 1);
    // Samples assigned to a finished minute never change after the seal. A
    // final report must be durable before the previous checkpoint is replaced.
    const finished = [...this.pending.keys()].filter(minute => minute < currentMinute);
    for (const minute of finished) {
      const counters = this.pending.get(minute)!;
      await this.storeMinute(minute).write({ rows: this.rows(counters) });
      this.pending.delete(minute);
    }
    const active = [...this.pending].map(([minute, counters]) => ({ minute, rows: this.rows(counters) }));
    await this.checkpoint.write({ closedThrough: this.closedThrough, minutes: active });
    this.sealedThrough = this.closedThrough;
  }

  async report(send: (rows: ManagedUsageEntry[]) => Promise<void>) {
    // Relay data remains byte-for-byte opaque to this journal.
    const now = this.now();
    const files = (await readdir(this.directory)).flatMap(file => {
      const known = minuteName.exec(file);
      return known ? [{ file, minute: Number(known[1]) }] : [];
    }).sort((a, b) => a.minute - b.minute);
    for (const { file, minute } of files) {
      if (minute > this.sealedThrough) break;
      const age = now - minute * minuteMs;
      if (age >= 0 && age < minuteMs) break;
      if (age < 0) break;
      if (age < retentionMinutes * minuteMs) {
        const { rows } = await this.storeMinute(minute).read({ rows: [] });
        for (let start = 0; start < rows.length; start += 100) {
          const part = rows.slice(start, start + 100).map(row => ({ ...row, minute: encodeMinute(minute) }));
          await send(part);
        }
      }
      await unlink(path.join(this.directory, file));
      if (age < retentionMinutes * minuteMs) return;
    }
  }
}
