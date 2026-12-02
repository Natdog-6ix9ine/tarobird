import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cloudAccountOrigin, DesktopCloudAccount } from '../cloud-account.mjs';

const origin = 'https://cloud.example.test';
const session = { accessToken: `tb_device_${'X'.repeat(43)}`, expiresAt: new Date(Date.now() + 60_000).toISOString() };

test('desktop Cloud API keeps an exact origin, protected session and no billing operation', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'cloud-account-fixture-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const opened = [], requests = [];
  const safeStorage = { isEncryptionAvailable: () => true,
    encryptString: raw => Buffer.from(Buffer.from(raw).toString('base64')),
    decryptString: bytes => Buffer.from(bytes.toString(), 'base64').toString() };
  const bridge = new DesktopCloudAccount({ origin, profile, safeStorage, shell: { openExternal: async url => { opened.push(url); } },
    fetchImpl: async (url, options) => {
      requests.push({ url: url.href, options });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const call = (action, args) => bridge.perform({ action, ...args }, () => true);
  assert.deepEqual(await call('capabilities'), { available: true });
  assert.deepEqual(await call('loadSession'), { session: null });
  await call('saveSession', session);
  const [filename] = await readdir(profile);
  assert.ok(filename);
  assert.equal((await readFile(path.join(profile, filename), 'utf8')).includes(session.accessToken), false);
  assert.deepEqual(await call('loadSession'), { session });
  await call('openMemberSite', { device: true });
  assert.deepEqual(opened, [origin + '/member/?device=1']);
  assert.deepEqual(await call('request', { operation: 'me', input: { accessToken: session.accessToken } }), { status: 200, body: { ok: true } });
  assert.equal(requests[0].url, origin + '/v1/me');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer ' + session.accessToken);
  for (const operation of ['checkout', 'cancelCheckout', 'pendingCheckout']) {
    await assert.rejects(call('request', { operation, input: { accessToken: session.accessToken } }), /cloud_account_request_invalid/);
  }
  await assert.rejects(call('request', { operation: 'refresh', input: { accessToken: session.accessToken } }), /cloud_account_request_invalid/);
  await assert.rejects(call('request', { operation: 'me', input: { accessToken: session.accessToken, url: origin } }), /cloud_account_request_invalid/);
  assert.equal(requests.length, 1);
  const rotated = new DesktopCloudAccount({ origin: 'https://other.example.test', profile, safeStorage });
  assert.deepEqual(await rotated.perform({ action: 'loadSession' }, () => true), { session: null });
  await call('clearSession');
  assert.deepEqual(await call('loadSession'), { session: null });
});

test('a default desktop build has no Cloud entry and invalid origins fail', async () => {
  const bridge = new DesktopCloudAccount({});
  assert.deepEqual(await bridge.perform({ action: 'capabilities' }, () => true), { available: false });
  for (const input of ['http://cloud.example.test', 'https://cloud.example.test/checkout', 'https://person@cloud.example.test', 'https://cloud.example.test/?pay=1']) {
    assert.throws(() => cloudAccountOrigin(input), /cloud_account_origin_invalid/);
  }
});
