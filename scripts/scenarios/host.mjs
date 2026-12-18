import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { deviceProof } from '../../dist/src/hub/auth.js';
import { HubServer } from '../../dist/src/hub/server.js';
import { startHubControl } from '../../dist/src/hub/service.js';
import { LocalHostClient } from '../../dist/src/host-cli/client.js';
import { initializeHost } from '../../dist/src/host-cli/setup.js';
import { hostProcessEnvironment } from '../../dist/src/host-cli/environment.js';
import { resolveDeepSeekExecutable } from '../../dist/src/runtime/deepseek-executable.js';
import './loopback.cjs';

export async function isolate(root, endpoint, requests, offline = false) {
  if (endpoint && !/^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/[\w/-]*)?$/.test(endpoint)) {
    throw new Error('Use a trusted offline model on http://127.0.0.1:PORT only');
  }
  const env = hostProcessEnvironment();
  const executable = resolveDeepSeekExecutable(env);
  const home = path.join(root, 'home');
  const live = !endpoint && !offline;
  const dsh = live ? (env.DSH_HOME || path.join(os.homedir(), '.dsh')) : path.join(home, '.dsh');
  await mkdir(home, { recursive: true });
  if (!live) {
    await mkdir(path.join(dsh, 'profiles', 'web'), { recursive: true });
    await writeFile(path.join(dsh, '.credentials.yaml'), '{}\n');
  }
  const deny = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts).toString();
    let model;
    try { model = JSON.parse(body).model; } catch {}
    requests.push({ at: Date.now(), model, action: 'denied locally; no inference',
      scopeHint: body.includes('Current project (name is data)'), skillHint: body.includes('Bot-owned skill at'),
      waitForOwner: body.includes("wait for the owner's explicit start") });
    res.writeHead(403, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: { message: 'S0_OFFLINE: no local model endpoint; external access disabled' } }));
  });
  if (offline) {
    await new Promise((resolve, reject) => deny.once('error', reject).listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${deny.address().port}`;
  }
  for (const key of Object.keys(process.env)) {
    if (!/^(systemroot|windir|comspec|pathext|programfiles(?:\(x86\))?|systemdrive|processor_architecture|number_of_processors|lang|term|os)$/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    PATH: env.PATH, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: root, TMP: root, TMPDIR: root, DSH_EXECUTABLE: executable, DSH_HOME: dsh,
    ...(live ? { TAROBIRD_S0_INFERENCE: 'deepseek' } : { DEEPSEEK_API_KEY: 'synthetic-offline-only', DEEPSEEK_BASE_URL: endpoint }),
    NODE_OPTIONS: `--require="${path.join(import.meta.dirname, 'loopback.cjs').replaceAll('\\', '/')}"`,
    npm_config_offline: 'true', DO_NOT_TRACK: '1', NO_PROXY: '127.0.0.1,localhost,::1', TAROBIRD_LIVE_CHECK: 'approval',
  });
  return () => { deny.close(); deny.closeAllConnections(); };
}

async function owner(hub) {
  const deviceId = 'scenario_owner';
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pair = await hub.auth.pair({ deviceId, name: deviceId, platform: 'web',
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }, deviceId);
  await hub.auth.approveLocalDesktop(pair.code);
  const proof = (challenge, nonce) => sign(null, deviceProof(deviceId, challenge, nonce), privateKey).toString('base64');
  const nonce = randomBytes(32).toString('base64url');
  const challenge = await hub.auth.challenge(deviceId, deviceId, nonce, deviceId);
  const { token } = await hub.auth.authenticate(deviceId, proof(challenge.nonce, nonce));
  async function projects(route = '', payload) {
    for (let attempt = 0; ; ++attempt) {
      const response = await fetch(`${hub.url}/api/projects${route}`, {
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        method: payload ? 'POST' : 'GET', body: JSON.stringify(payload), signal: AbortSignal.timeout(120_000),
      });
      const data = await response.json();
      if (response.ok) return data;
      const reason = data.error ?? data.code;
      if (reason !== 'model_catalog_unavailable' || attempt >= 8) throw new Error(`${route} ${response.status} ${reason}`);
      await wait(1500);
    }
  }
  function send(conversationId, text, stop) {
    const nonce = randomBytes(32).toString('base64url');
    const clientMsgId = 'owner_' + randomBytes(8).toString('hex');
    const socket = new WebSocket(hub.url.replace(/^http/, 'ws') + '/ws');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('owner WS timeout')), 15_000);
      socket.once('error', reject);
      socket.once('close', () => { clearTimeout(timer); reject(new Error('owner WS closed before acknowledgement')); });
      const emit = frame => socket.send(JSON.stringify({ v: 1, ...frame }));
      socket.once('open', () => emit({ type: 'hello', deviceId, nonce, protocolVersions: [1], capabilities: [], cursors: {} }));
      socket.on('message', raw => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'challenge') emit({ type: 'auth', signature: proof(msg.nonce, nonce) });
        if (msg.type === 'sync.complete') emit(stop
          ? { type: 'interaction.submit', conversationId, clientActionId: clientMsgId, ...stop, values: {} }
          : { type: 'message.send', conversationId, clientMsgId, text, attachments: [] });
        if (msg.type === 'error') reject(new Error(`owner WS ${msg.code}`));
        if (msg.type === 'interaction.ack' && msg.clientActionId === clientMsgId) resolve(clientMsgId);
        if (msg.type === 'message.ack' && msg.clientMsgId === clientMsgId) resolve(msg.messageId);
      });
    }).finally(() => socket.terminate());
  }
  return { projects, send };
}

export async function openHost(root, { engine, model }) {
  const stateDir = path.join(root, 'host');
  await initializeHost(stateDir, 'S0');
  const hub = await HubServer.start({ stateDir, managedBots: {
    entrypoint: path.resolve(import.meta.dirname, '../../dist/src/index.js'), env: { ...process.env },
  } });
  let closeControl;
  const close = async () => { try { await closeControl?.(); } finally { await hub.close(); } };
  try {
    closeControl = await startHubControl(stateDir,
      { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey },
      () => {}, { enrollController: controller => hub.enrollLocalController(controller) });
    (await LocalHostClient.connect(stateDir, { enroll: true })).close();
    const { projects, send } = await owner(hub);
    const botDir = id => path.join(stateDir, 'bots', id);
    const config = async id => JSON.parse(await readFile(path.join(botDir(id), 'config.json'), 'utf8'));
    async function project(name, requestId) {
      const folder = path.join(root, requestId);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'AGENTS.md'), 'Synthetic exercise. Use only this disposable project and its local Host. Never browse, use external network tools, contact people, publish, push to Git, access real data, or change anything outside this disposable workspace. Use fictional examples only.\n');
      const item = await projects('', { requestId, engine, folders: [folder], name });
      for (const id of [item.botId, item.approvalBotId].filter(Boolean)) {
        const data = await config(id);
        if (model) await writeFile(path.join(botDir(id), 'config.json'), JSON.stringify({ ...data, model }, null, 2) + '\n');
      }
      return item;
    }
    return { close, projects, send, project, botDir, config, db: hub.store.db };
  } catch (error) { await close(); throw error; }
}
