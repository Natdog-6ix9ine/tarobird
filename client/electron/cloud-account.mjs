import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const empty = z.strictObject({});
const token = z.string().regex(/^tb_device_[A-Za-z0-9_-]{43}$/);
const session = z.strictObject({ accessToken: token, expiresAt: z.iso.datetime() });
const operations = {
  start: ['POST', '/v1/device-auth/start'],
  poll: ['POST', '/v1/device-auth/poll'],
  me: ['GET', '/v1/me'],
  logout: ['POST', '/v1/device-auth/logout'],
};
const networkInput = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('start') }),
  z.strictObject({ operation: z.literal('poll'), input: z.strictObject({ id: z.uuid(), deviceCode: z.string().regex(/^tb_device_poll_[A-Za-z0-9_-]{43}$/) }) }),
  z.strictObject({ operation: z.enum(['me', 'logout']), input: z.strictObject({ accessToken: token }) }),
]);

export function cloudAccountOrigin(raw) {
  if (raw === undefined || raw === '') return undefined;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('cloud_account_origin_invalid');
  return url.origin;
}

function checked(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('cloud_account_request_invalid');
  return parsed.data;
}

async function readResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > 32 * 1024) throw new Error('cloud_account_response_invalid');
      chunks.push(Buffer.from(item.value));
    }
    return bytes ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Only the signed App's fixed Cloud origin and predeclared account endpoints
 * are reachable from this bridge. There is no desktop billing action. */
export class DesktopCloudAccount {
  constructor({ origin, profile, safeStorage, shell, fetchImpl = fetch }) {
    this.origin = cloudAccountOrigin(origin);
    this.store = safeStorage;
    this.shell = shell;
    this.fetch = fetchImpl;
    if (this.origin && profile) {
      const scope = createHash('sha256').update(this.origin).digest('hex').slice(0, 24);
      this.file = path.join(profile, `cloud-account-${scope}.session`);
    }
  }

  async perform(args, active) {
    const { action, ...input } = args;
    if (action === 'capabilities') {
      checked(empty, input);
      return { available: Boolean(this.file) };
    }
    if (!this.file || !active()) throw new Error('cloud_account_unavailable');
    try {
      switch (action) {
        case 'request': return await this.request(checked(networkInput, input));
        case 'openMemberSite': {
          const { device } = checked(z.strictObject({ device: z.boolean().optional() }), input);
          await this.shell.openExternal(new URL(device ? '/member/?device=1' : '/member/', this.origin).href);
          return null;
        }
        case 'loadSession': checked(empty, input); return { session: await this.load() };
        case 'saveSession': await this.save(checked(session, input), active); return null;
        case 'clearSession': checked(empty, input); await rm(this.file, { force: true }); return null;
        default: throw new Error('cloud_account_request_invalid');
      }
    } catch (error) {
      // Do not forward raw OS, HTTP or parser errors to the renderer.
      if (error.message === 'cloud_account_request_invalid') throw error;
      throw new Error('cloud_account_unavailable');
    }
  }

  async request({ operation, input }) {
    const [method, endpoint] = operations[operation];
    const headers = { Accept: 'application/json', 'Cache-Control': 'no-store' };
    if (input?.accessToken) headers.Authorization = `Bearer ${input.accessToken}`;
    if (operation === 'poll') headers['Content-Type'] = 'application/json';
    const response = await this.fetch(new URL(endpoint, this.origin), { method, headers, redirect: 'error', credentials: 'omit',
      signal: AbortSignal.timeout(10_000), ...(operation === 'poll' ? { body: JSON.stringify(input) } : {}) });
    const rawRetry = response.headers.get('Retry-After');
    return { status: response.status, body: await readResponse(response), ...(rawRetry && /^\d{1,3}$/.test(rawRetry) ? { retryAfter: Number(rawRetry) } : {}) };
  }

  async load() {
    let bytes;
    try { bytes = await readFile(this.file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (bytes.length > 4096 || !this.store?.isEncryptionAvailable()) throw new Error('cloud_account_vault_unavailable');
    const saved = checked(session, JSON.parse(this.store.decryptString(bytes)));
    return Date.parse(saved.expiresAt) > Date.now() ? saved : null;
  }

  async save(value, active) {
    if (!this.store?.isEncryptionAvailable() || Date.parse(value.expiresAt) <= Date.now()) throw new Error('cloud_account_vault_unavailable');
    const encrypted = this.store.encryptString(JSON.stringify(value));
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, encrypted, { mode: 0o600, flag: 'wx' });
      if (!active()) throw new Error('native_document_retired');
      await rename(temp, this.file);
    } finally { await rm(temp, { force: true }); }
  }
}
