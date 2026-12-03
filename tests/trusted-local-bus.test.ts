import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { enableTrustedLocalBus, loadBusConfig } from "../src/bus/bus-config.js";

it("enables ordinary managed peers while keeping existing local workflow and depth settings", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "trusted-local-bus-"));
  try {
    const standalone = path.join(root, "standalone"), managed = path.join(root, "ordinary");
    for (const instance of [standalone, managed]) {
      await mkdir(instance);
      await writeFile(path.join(instance, "config.json"), JSON.stringify({ engine: "codex", bus: { peers: false, secret: "old", maxDepth: 2, chain: ["a", "b"], parallel: ["c"], verifier: "d" } }));
    }
    enableTrustedLocalBus(managed);
    const enabled = await loadBusConfig(managed);
    expect(enabled).toMatchObject({ peers: "*", maxDepth: 2, chain: ["a", "b"], parallel: ["c"], verifier: "d" });
    expect(enabled?.secret).not.toBe("old");
    expect((await loadBusConfig(managed))?.secret).toBe(enabled?.secret);
    expect(await loadBusConfig(standalone)).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});
