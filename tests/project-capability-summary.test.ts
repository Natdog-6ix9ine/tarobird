import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectSnapshotCache } from "../src/gateway/project-capability-summary.js";
import { HubDatabase } from "../src/hub/database.js";

let root: string, db: HubDatabase, cache: ProjectSnapshotCache<string>;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-snapshot-"));
  db = await HubDatabase.open(root);
  cache = new ProjectSnapshotCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cache.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
});

it("reads snapshots per key and refreshes when the database changes or the cache expires", async () => {
  const now = 1_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const read = vi.fn(async (snapshot: HubDatabase) => {
    const row = await snapshot.get<{ name: string }>("SELECT name FROM bots WHERE id='source'");
    return row?.name;
  });
  await db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('source','First','hash','codex')");
  expect(await cache.read(db.file, "chat", read)).toBe("First");
  expect(await cache.read(db.file, "chat", read)).toBe("First");
  expect(read).toHaveBeenCalledTimes(1);
  await db.run("UPDATE bots SET name='Second' WHERE id='source'");
  expect(await cache.read(db.file, "chat", read)).toBe("Second");
  expect(read).toHaveBeenCalledTimes(2);
  expect(await cache.read(db.file, "other-chat", read)).toBe("Second");
  expect(read).toHaveBeenCalledTimes(3);
  vi.spyOn(Date, "now").mockReturnValue(now + 5000);
  expect(await cache.read(db.file, "other-chat", read)).toBe("Second");
  expect(read).toHaveBeenCalledTimes(4);
  expect(await cache.read(db.file, "missing", async () => undefined)).toBeUndefined();
});
