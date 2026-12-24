import { HubDatabase } from "../hub/database.js";

const cacheMs = 3000;

export class ProjectSnapshotCache<Value> {
  private entry?: { db: HubDatabase; key: string; version: number; expires: number; value: Value };
  private pending: Promise<unknown> = Promise.resolve();
  private closed = false;

  read(file: string, key: string, load: (db: HubDatabase) => Promise<Value | undefined>) {
    const result = this.pending.then(async () => {
      if (this.closed) return;
      if (this.entry && this.entry.db.file !== file) await this.release();
      const db = this.entry?.db ?? await HubDatabase.snapshot(file);
      try {
        const previous = this.entry;
        this.entry = undefined;
        const version = (await db.get<{ data_version: number }>("PRAGMA data_version"))!.data_version;
        if (previous?.key === key && previous.version === version && Date.now() < previous.expires) {
          this.entry = previous;
          return previous.value;
        }
        await db.exec("BEGIN");
        const value = await load(db);
        await db.exec("COMMIT");
        if (value !== undefined) this.entry = { db, key, version, expires: Date.now() + cacheMs, value };
        return value;
      } finally {
        if (!this.entry) await db.close();
      }
    });
    this.pending = result.catch(() => undefined);
    return result;
  }

  private async release() {
    const db = this.entry?.db;
    this.entry = undefined;
    await db?.close();
  }

  close() {
    this.closed = true;
    return this.pending.then(() => this.release());
  }
}
