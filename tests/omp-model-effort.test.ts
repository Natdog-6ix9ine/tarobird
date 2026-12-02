import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { modelOptions, selectedModelOption, selectModelEffort } from "../client/src/model-selection.js";
import { queryOmpCatalog } from "../src/codex/omp-rpc-client.js";
import { handleCoreMessage } from "../src/core/message-handler.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { BotManager } from "../src/hub/bot-manager.js";
import { HubServer } from "../src/hub/server.js";
import { modelSettings } from "../src/runtime/model-settings.js";
import { effortSettings } from "../src/runtime/effort-settings.js";
import { resetOmpModelDiscoveryForTest } from "../src/runtime/omp-model-discovery.js";
import { readModelCatalog } from "../src/runtime/model-catalog.js";
import { fakeChannel, fakeLarkMessage } from "./helpers/core-compat-fixtures.js";

vi.mock("../src/codex/omp-rpc-client.js", () => ({ queryOmpCatalog: vi.fn() }));

const codexId = "openai-codex/gpt-6.2-sol";
const fullId = "all/gpt-6.2-sol";
const lowId = "other/gpt-6.2-sol";
const activeLevels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const fullChoices = ["", "off", ...activeLevels];
const codexChoices = ["", "off", ...activeLevels.slice(1)];
const model = { id: "gpt-6.2-sol", name: "Shared name", reasoning: true, input: ["text"], contextWindow: 1000, maxTokens: 100 };
let root: string;
const configFile = () => path.join(root, "config.json");
const config = async () => JSON.parse(await readFile(configFile(), "utf8"));

beforeEach(async () => {
  vi.stubEnv("TAROBOT_MODEL_DISCOVERY", "1");
  root = await mkdtemp(path.join(os.tmpdir(), "tarobird-omp-effort-"));
  await mkdir(path.join(root, "workspace"));
  await writeFile(configFile(), JSON.stringify({ engine: "omp", locale: "en", model: codexId, effort: "high", persona: "keep" }));
  resetOmpModelDiscoveryForTest();
  vi.mocked(queryOmpCatalog).mockResolvedValue({ models: [
    { ...model, provider: "openai-codex", thinking: { efforts: activeLevels.slice(1) } },
    { ...model, provider: "all", thinking: { efforts: activeLevels, effortMap: { max: "xhigh" } } },
    { ...model, provider: "other", thinking: { efforts: ["low", "auto", "ultra", "low"], effortMap: { xhigh: "low", max: "low" } } },
    { ...model, provider: "plain", reasoning: false, thinking: { efforts: activeLevels } },
    { ...model, provider: "no-effort", thinking: {} },
  ], current: { provider: "openai-codex", modelId: model.id } });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("offers only OMP's active levels for each provider/model, including the resolved default", async () => {
  const catalog = await readModelCatalog("omp", { TAROBOT_MODEL_DISCOVERY: "1" }, root);
  expect(catalog.choices.map(({ id, efforts }) => [id, efforts])).toEqual([
    ["", codexChoices], [codexId, codexChoices], [fullId, fullChoices], [lowId, ["", "off", "low"]],
    ["plain/gpt-6.2-sol", ["", "off"]], ["no-effort/gpt-6.2-sol", ["", "off"]],
  ]);
});

it("creates a Bot with an extended OMP effort and rejects the same effort on the other provider", async () => {
  const hubDir = path.join(root, "host");
  const hub = await HubServer.start({ stateDir: hubDir });
  const manager = new BotManager(hub.store, hubDir, {
    entrypoint: path.resolve("tests/fixtures/managed-bot-worker.mjs"), env: { ...process.env, OMP_EXECUTABLE: process.execPath },
  }, () => hub.instanceUrl, async () => {});
  const spec = { requestId: "omp_full", name: "OMP", engine: "omp" as const, model: codexId, effort: "max" as const, workspace: "" };
  try {
    await expect(manager.create("owner", { ...spec, requestId: "omp_low", model: lowId })).rejects.toThrow("bot_effort_incompatible");
    const bot = await manager.create("owner", spec);
    const row = await hub.store.db.get("SELECT model, effort FROM bots WHERE id = ?", [bot.id]);
    expect(row).toEqual({ model: codexId, effort: "max" });
    const persisted = JSON.parse(await readFile(path.join(hubDir, "bots", bot.id, "config.json"), "utf8"));
    expect(persisted).toMatchObject({ engine: "omp", model: codexId, effort: "max" });
  } finally {
    await manager.close();
    await hub.close();
  }
});

it("reads the same choices in Bot/composer settings and persists exact selections", async () => {
  const before = await modelSettings(root, "omp", 0);
  if (!before.ok) throw new Error(before.error);
  const options = modelOptions("omp", before.settings.choices);
  expect(selectedModelOption(options, codexId)?.efforts).toEqual(codexChoices);
  const selection = selectModelEffort(selectedModelOption(options, codexId), codexId, "xhigh");
  expect(selection).toEqual({ model: codexId, effort: "xhigh" });
  expect(selectModelEffort(selectedModelOption(options, lowId), lowId, "xhigh")).toBeUndefined();
  expect(await modelSettings(root, "omp", 0, { revision: before.settings.revision, ...selection }))
    .toMatchObject({ ok: true, settings: { model: codexId, effort: "xhigh" } });
  expect(await config()).toMatchObject({ model: codexId, effort: "xhigh", persona: "keep" });
  const effort = await effortSettings(root, "omp", 0);
  if (!effort.ok) throw new Error(effort.error);
  expect(effort.settings.choices).toEqual(codexChoices);
  expect(await effortSettings(root, "omp", 0, { revision: effort.settings.revision, effort: "max" }))
    .toMatchObject({ ok: true, settings: { effort: "max" } });
  expect(await config()).toMatchObject({ model: codexId, effort: "max", persona: "keep" });
});

it("persists OMP slash selections while keeping default, off and auto distinct", async () => {
  const bridge = { checkAccess: vi.fn(async () => ({ kind: "allow" as const })), handleAuthorizedMessage: vi.fn(async () => ({ text: "unused" })) };
  let sequence = 0;
  const send = async (text: string) => {
    const channel = fakeChannel();
    await handleCoreMessage({ channel, bridge, runtime: createCoreServiceRuntime(), stateDir: root, message: fakeLarkMessage({ messageId: `om_omp_${++sequence}`, content: text }) });
    return (channel.send.mock.calls as unknown[][]).map(call => (call[1] as { markdown?: string } | undefined)?.markdown).join("\n");
  };
  await send("/effort xhigh");
  expect(await config()).toMatchObject({ effort: "xhigh" });
  await send("/effort max");
  expect(await send("/effort")).toMatch(/max.*all of this Bot.s conversations/i);
  await send("/effort minimal");
  await send("/effort auto");
  expect(await config()).toMatchObject({ effort: "max" });
  await send("/effort off");
  expect(await config()).toMatchObject({ effort: "off" });
  await send("/effort default");
  expect(await config()).not.toHaveProperty("effort");
  await writeFile(configFile(), JSON.stringify({ engine: "omp", locale: "en", model: lowId, effort: "low" }));
  await send("/effort high");
  expect(await config()).toMatchObject({ model: lowId, effort: "low" });
  await writeFile(configFile(), JSON.stringify({ engine: "omp", locale: "en", model: fullId }));
  await send("/effort minimal");
  expect(await config()).toMatchObject({ model: fullId, effort: "minimal" });
  vi.mocked(queryOmpCatalog).mockRejectedValue(new Error("Synthetic catalog failure"));
  resetOmpModelDiscoveryForTest();
  await send("/effort xhigh");
  expect(await config()).toMatchObject({ model: fullId, effort: "minimal" });
  expect(bridge.handleAuthorizedMessage).not.toHaveBeenCalled();
});
