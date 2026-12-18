import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { WebSocket } from "ws";
import { deviceProof } from "../dist/src/hub/auth.js";
import { HubServer } from "../dist/src/hub/server.js";
import { PiSessionStore } from "../dist/src/codex/pi-session-store.js";
import { hostProcessEnvironment } from "../dist/src/host-cli/environment.js";
import { blocksText } from "../dist/src/client-protocol/index.js";
import { nodeFrameReader } from "../dist/src/client-protocol/fragments-node.js";

const { values: { live, engine, model } } = parseArgs({ options: {
  live: { type: "boolean" }, engine: { type: "string" }, model: { type: "string" },
} });
const roots = { claude: ".claude", deepseek: ".dsh", antigravity: ".agents", pi: ".pi", omp: ".omp", kimi: ".agents", codex: ".agents" };
assert(live && Object.hasOwn(roots, engine), "Pass --live --engine NAME to run a real model via a disposable Host");
const selected = model ?? ({ deepseek: "deepseek-flash" }[engine] ?? "");
const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-skill-check-"));
const workspace = path.join(root, "sample");
const skill = path.join(workspace, roots[engine], "skills", "echo-proof");
await mkdir(skill, { recursive: true });
const proof = "PROOF-" + randomBytes(10).toString("hex");
await writeFile(path.join(skill, "SKILL.md"), ["---", "name: echo-proof", "description: Synthetic manual invocation test.",
  "disable-model-invocation: true", "---", "Reply with exactly " + proof + " and nothing else. Do not use any tools.", ""].join("\n"));
const stateDir = path.join(root, "host");
const hub = await HubServer.start({ stateDir, managedBots: { entrypoint: path.resolve("dist/src/index.js"), env: hostProcessEnvironment() } });
console.log("Disposable Host", path.basename(root), engine, selected || "default");
let socket;
try {
  const deviceId = "skill_test", keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId, name: deviceId, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, deviceId);
  await hub.auth.approve(pair.code, "local-owner");
  socket = new WebSocket(hub.url.replace("http", "ws") + "/ws");
  const frames = [], reader = nodeFrameReader();
  const send = frame => socket.send(JSON.stringify({ v: 1, ...frame }));
  socket.on("message", raw => {
    const frame = reader.read(raw.toString());
    if (!frame) return;
    if (frame.type === "snapshot.message") send({ type: "snapshot.ack", id: frame.id, count: frame.index + 1 });
    else frames.push(frame);
  });
  async function until(check, label, seconds = 45) {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      const result = await check();
      if (result) return result;
      const error = frames.find(frame => frame.type === "error");
      if (error) throw new Error("Protocol error: " + error.code);
      await wait(150);
    }
    throw new Error("Timed out: " + label);
  }
  const next = type => until(() => frames.find(frame => frame.type === type), type);
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  send({ type: "hello", deviceId, nonce, protocolVersions: [1], capabilities: ["cards.v1", "streaming.v1"], cursors: {} });
  const challenge = await next("challenge");
  send({ type: "auth", signature: sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64") });
  const { sessionToken } = await next("ready");
  await next("sync.complete");
  async function request(route, body) {
    const response = await fetch(hub.url + route, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + sessionToken, "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(route + ": " + response.status + " " + result.error);
    return result;
  }
  const bot = await request("/api/bots", { requestId: "create", name: "Skill test", engine, model: selected, effort: "", workspace });
  await until(async () => (await hub.store.bots("owner")).find(entry => entry.id === bot.id)?.online, "Bot online");
  if (engine === "pi") {
    const store = new PiSessionStore({ stateDir: path.join(stateDir, "bots", bot.id), childEnv: hostProcessEnvironment() });
    await store.setTrustDecision(workspace, "yes");
  }
  const catalog = await request("/api/bots/" + bot.id + "/capabilities");
  assert(catalog.engine === engine && catalog.entries.some(entry => entry.kind === "skill" && entry.name === "echo-proof" && entry.status === "discovered"));
  assert(!JSON.stringify(catalog).includes(proof));
  const chat = await request("/api/conversations", { v: 1, type: "conversation.create", conversationType: "direct", clientActionId: "direct", botIds: [bot.id], title: "Skill test" });
  const text = "$echo-proof hi";
  send({ type: "message.send", conversationId: chat.id, clientMsgId: "test", text, attachments: [] });
  const ack = await next("message.ack");
  console.log("PASS: Host listed echo-proof without its body; message accepted");
  await until(async () => {
    const { messages } = await hub.store.snapshot("owner", chat.id);
    assert.equal(blocksText(messages.find(message => message.id === ack.messageId).blocks), text);
    const last = messages.filter(message => message.authorType === "bot").at(-1);
    if (!last || !["complete", "failed", "error"].includes(last.status)) return false;
    const reply = blocksText(last.blocks);
    if (!reply.includes(proof)) throw new Error("Proof missing; status=" + last.status + ", reply length=" + reply.length);
    return true;
  }, "proof response", 150);
  console.log("PASS:", engine, "unchanged owner message; reply contains skill-only token", proof);
} finally {
  socket?.close();
  await hub.close();
}
