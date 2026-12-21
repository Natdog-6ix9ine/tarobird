import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HubServer } from '../../src/hub/server.js';
import { messageHostId } from '../../src/hub/bot-messages.js';
import { createServer } from './fixtures/vite.js';
import { preparePairing } from './fixtures/pairing-invite.js';
import { waitForClientOnline } from './fixtures/mobile.js';

test.use({ serviceWorkers: 'block' });
test('workflow node chats stay out of the app badge; only the SuperAgent chat counts', async ({ page }) => {
  test.setTimeout(180_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'project-node-unread-'));
  const server = await createServer({ server: { port: 0, host: '127.0.0.1' }, plugins: [{
    name: 'capture-native-badge', enforce: 'pre', transform(code, id) {
      if (id.endsWith('/src/native.ts')) return code.replace('export async function updateBadge(count: number): Promise<void> {', match => match + '(window as any).__badgeCounts.push(count);');
    },
  }] });
  await server.listen(); const url = server.resolvedUrls!.local[0]!;
  const folder = path.join(root, 'work'); await mkdir(folder);
  const hub = await HubServer.start({ stateDir: path.join(root, 'hub'), origins: [new URL(url).origin],
    managedBots: { entrypoint: path.join(root, 'unused.mjs'), env: { PATH: '' } } });
  try {
    const manager = hub['botManager']!;
    manager['launch'] = () => undefined;
    manager.engineAvailable = () => true;
    const guard = async () => {};
    const project = await hub.projects.create('owner', { name: '工作流项目', requestId: 'project', folders: [folder], engine: 'codex' }, manager, guard);
    const team = await hub.projects.worker('owner', project, { action: 'create', requestId: 'worker', name: '执行员', approval: false }, manager, guard);
    const workerId = team.workers!.find(item => item.name === '执行员')!.id;
    const first = await hub.store.createConversation('owner', [workerId], '工作流节点 1', 'node_chat_1', { origin: 'project-node' });
    const second = await hub.store.createConversation('owner', [workerId], '工作流节点 2', 'node_chat_2', { origin: 'project-node' });
    // A real project run names its node execution chats in progress.
    const host = messageHostId(hub.auth.publicKey);
    const config = { sourceBotId: project.botId, name: '发布流程', steps: [{ targetHostId: host, targetBotId: workerId, instruction: '规划' }, { targetHostId: host, targetBotId: workerId, instruction: '执行' }] };
    await hub.store.db.run('INSERT INTO meta(key,value) VALUES(?,?)', [`agent-workflow:conversation:${project.conversationId}:run_1`, JSON.stringify({
      config,
      run: { id: 'run_1', config, text: '发布', step: 0, state: 'queued', revision: 1, ownerId: 'owner', createdAt: Date.now(), queued: false,
        progress: [{ state: 'queued', round: 0, conversationId: first.id }, { state: 'queued', round: 0, conversationId: second.id }] },
    })]);
    // The newest conversation opens by default, so node chats and the SuperAgent chat start unread.
    const current = await hub.store.createConversation('owner', [workerId], '当前对话', 'current');
    await page.addInitScript(() => { (window as any).__badgeCounts = []; });
    await page.goto(url); await page.getByLabel('Hub 地址', { exact: true }).fill(hub.url);
    await preparePairing(page, hub); await page.getByRole('button', { name: '配对此设备', exact: true }).click();
    await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
    await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
    await waitForClientOnline(page);
    await expect(page.getByRole('heading', { name: current.title, exact: true, level: 1 })).toBeVisible({ timeout: 20_000 });
    for (const [index, node] of [first, second].entries()) {
      for (let count = 0; count < 3; count++) await hub.store.publishBotMessage(workerId, { conversationId: node.id, blocks: [{ type: 'text', text: `Node ${index + 1} update ${count}` }] });
    }
    await hub.store.publishBotMessage(project.botId, { conversationId: project.conversationId, blocks: [{ type: 'text', text: 'SuperAgent 汇总：等待你的审批' }] });
    await expect(page).toHaveTitle('(1) TaroBird', { timeout: 20_000 });
    await expect.poll(() => page.evaluate(() => (window as any).__badgeCounts.at(-1))).toBe(1);
  } finally { await page.close(); await server.close(); await hub.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});
