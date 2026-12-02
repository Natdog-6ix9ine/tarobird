// Documentation only: real App UI, disposable loopback Hubs, fictional content.
// Build Host/client first. No engine, user profile, native capture or input runs.
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { BOT_AVATAR_DEFAULT_PREFIX } from '../dist/src/hub/bot-avatar-default.js';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { readmeBrowserLocale, readmeLocaleArgs, readmePreferences, readmeAvatars, readmeText, visibleReadmeAvatars } from './readme-appearance.mjs';
import { captureProvenance } from './readme-provenance.mjs';
import { recordReadmeMotion } from './readme-motion.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'assets/product');
const provenance = await captureProvenance(root);
const locales = readmeLocaleArgs(process.argv.slice(2));
const browser = await chromium.launch({ headless: true });
const images = [], animations = [];
await mkdir(output, { recursive: true });
try {
 for (const locale of locales) {
  const words = (cn, en, jp) => ({ zh: cn, en, ja: jp })[locale], label = key => readmeText(locale, key);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'tarobird-showcase-'));
  const hub = await HubServer.start({ stateDir, clientDir: path.join(root, 'client/dist') });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5, serviceWorkers: 'block', locale: readmeBrowserLocale(locale) });
  const page = await context.newPage(); page.setDefaultTimeout(20_000);
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
   await hub.profile.update({ name: words('演示工作室', 'Demo Studio', 'デモスタジオ'), revision: (await hub.profile.read()).revision });
   const bots = [['studio', words('设计搭档', 'Design partner', 'デザインパートナー'), 'codex', '', readmeAvatars.codex], ['chief', words('幕僚长', 'Superagent', 'Superagent'), 'claude', 'dispatcher', readmeAvatars.claude], ['research', words('研究助手', 'Research', 'リサーチ'), 'codex', '', readmeAvatars.kimi], ['brand', words('品牌顾问', 'Brand partner', 'ブランドパートナー'), 'claude', '', readmeAvatars.gemini], ['writing', words('文案编辑', 'Copy editor', 'コピーエディター'), 'claude', '', readmeAvatars.studio], ['review', words('代码审阅', 'Code reviewer', 'コードレビュアー'), 'codex', '', readmeAvatars.deepseek], ['library', words('资料管家', 'Librarian', 'ライブラリアン'), 'codex', '', readmeAvatars.agy]];
   for (const [id, name, engine, role, avatar] of bots) {
    await hub.store.db.run('INSERT INTO bots(id,name,secret_hash,engine,role,online) VALUES(?,?,?,?,?,1)', [id, name, 'documentation-only', engine, role]);
    await hub.store.db.run('INSERT INTO meta(key,value) VALUES(?,?)', [BOT_AVATAR_DEFAULT_PREFIX + id, avatar]);
   }
   const design = await hub.store.createConversation('owner', ['studio'], words('从想法到发布', 'From idea to launch', 'アイデアからリリースまで'), 'design');
   const chief = await hub.store.createConversation('owner', ['chief'], words('本周工作安排', 'This week’s plan', '今週の計画'), 'chief');
   await hub.store.createConversation('owner', ['research'], words('用户访谈', 'User interviews', 'ユーザーインタビュー'), 'research');
   // Workbench Canvas was removed from the product (#89); the request names the whiteboard and notes this conversation now shows.
   await hub.store.sendMessage('owner', { conversationId: design.id, clientMsgId: 'request', text: words('在工作台里画出我们的发布流程，再记一份简短的项目笔记。', 'Sketch our launch flow in Workbench and keep a short project note.', 'Workbench にリリースの流れを描いて、短いプロジェクトメモも残してください。'), attachments: [] });
   await hub.store.publishBotMessage('studio', { conversationId: design.id, blocks: [{ type: 'text', text: words('发布流程已画在白板上，计划记在「项目笔记.md」里。\n\n研究、创作、审阅，每一步都有清晰的交付物。\n\n你可以直接修改，也可以继续告诉我哪里需要调整。', 'The launch flow is on the whiteboard, and the plan is in Project notes.md.\n\nResearch, create and review, each with a clear deliverable.\n\nEdit either one directly, or tell me what you would like to change.', 'リリースの流れをホワイトボードに描き、計画は「プロジェクトメモ.md」にまとめました。\n\nリサーチ、制作、レビュー。どのステップにも明確な成果物があります。\n\nそのまま編集するか、変えたいところを教えてください。') }] });
   // Task-oriented sidebar examples; ordinary read state keeps the focus on content.
   await hub.store.markRead('owner', design.id, Number.MAX_SAFE_INTEGER);
   for (const [index, botId, cn, en, jp] of [[0,'brand','品牌与配色','Brand and palette','ブランドと配色'],[1,'writing','首页文案','Homepage copy','トップページのコピー'],[2,'review','代码审阅','Code review','コードレビュー'],[3,'library','每周回顾','Weekly review','週次の振り返り']]) {
    const chat = await hub.store.createConversation('owner', [botId], words(cn,en,jp), `showcase-topic-${index}`);
    await hub.store.publishBotMessage(botId, { conversationId:chat.id, blocks:[{type:'text',text:words('资料已整理，随时继续。','Notes are organized and ready to continue.','資料を整理しました。いつでも続けられます。')}] });
    await hub.store.markRead('owner',chat.id,Number.MAX_SAFE_INTEGER);
   }
   await page.goto(hub.url); await prepareReadmePairing(page, hub);
   await pairReadmeDevice(page, hub);
   await readmePreferences(page, locale, 'conversations'); await page.reload();
   await page.locator('.app-shell').filter({ visible: true }).waitFor();
   await page.locator(`.conversation-row[data-conversation-id="${design.id}"]`).filter({ visible: true }).click();
   await page.getByRole('button', { name: label('工作台'), exact: true }).click();
   const panel = page.getByRole('complementary', { name: label('工作台'), exact: true });
   await expect(panel).toBeVisible();
   const actor = { userId: 'owner', conversationId: design.id, validate: async () => undefined };
   await expect.poll(async () => (await hub.workbench.list(actor)).filter(w => !w.capabilities.includes('design.open.v1')).length).toBe(1);
   let serial = 0;
   const command = value => hub.workbench.request(actor, { requestId: `showcase-${++serial}`, ...value });
   // The design canvas was removed from Workbench (#89): no canvas still or
   // canvas-demo recording. Whiteboard and notes open in the expanded panel.
   await panel.getByRole('button', { name: label('展开到主区'), exact: true }).click();
   const capture = async name => {
    await page.evaluate(() => document.fonts.ready); await page.mouse.move(0, 0); await page.waitForTimeout(350);
    expect(errors).toEqual([]);
    const file = `${name}-${locale}.png`; await page.screenshot({ path: path.join(output, file), animations: 'disabled' });
    images.push({ file, locale, viewport: page.viewportSize(), sha256: createHash('sha256').update(await readFile(path.join(output, file))).digest('hex') });
   };
   expect((await visibleReadmeAvatars(page)).length).toBeGreaterThanOrEqual(7);
   const boardTitle = words('发布流程 · 白板','Launch flow · Whiteboard','リリースの流れ · ホワイトボード');
   const board = await command({ operation:'whiteboard.create', payload:{title:boardTitle} });
   expect(board).toMatchObject({ status:'applied', saved:true });
   const boardTarget = { ...board.target, tabId:board.result.tabId };
   const boardOps = [{op:'add',id:'heading',type:'text',x:80,y:70,text:words('从想法到交付','From idea to delivery','アイデアから納品まで'),fontSize:32,fontFamily:2,strokeColor:'#302c28'}];
   for (const [i,cn,en,jp,color] of [[0,'研究','Research','リサーチ','#e9e4d9'],[1,'创作','Create','制作','#e1e8dc'],[2,'审阅','Review','レビュー','#eddfd4']]) {
    boardOps.push({op:'add',id:`step-${i}`,type:'rectangle',x:80+i*260,y:200,width:210,height:120,backgroundColor:color,fillStyle:'solid',strokeColor:'#8c8075',roughness:1});
    boardOps.push({op:'add',id:`label-${i}`,type:'text',x:110+i*260,y:245,text:words(cn,en,jp),fontSize:26,fontFamily:2,strokeColor:'#302c28'});
    if(i<2)boardOps.push({op:'add',id:`arrow-${i}`,type:'arrow',x:300+i*260,y:260,points:[[0,0],[30,0]],endArrowhead:'arrow',strokeColor:'#8c8075'});
   }
   expect(await command({operation:'whiteboard.patch',target:boardTarget,expectedRevision:board.revision,payload:{ops:boardOps}})).toMatchObject({status:'applied',saved:true});
   await expect(panel.locator('.excalidraw')).toBeVisible({timeout:30000});
   await page.waitForTimeout(1200);
   await capture('workbench-whiteboard');
   const noteTitle = words('项目笔记.md','Project notes.md','プロジェクトメモ.md');
   const note = await command({operation:'markdown.create',payload:{title:noteTitle,content:words('# 本周发布计划\n\n让每一步都有清晰的交付物。\n\n## 待办\n\n- [x] 整理访谈与需求\n- [x] 完成发布页草稿\n- [ ] 审阅实现与交付材料\n\n## 决定\n\n先完成核心流程，再补充细节。','# This week’s launch\n\nGive every step a clear deliverable.\n\n## Checklist\n\n- [x] Summarize interviews and needs\n- [x] Prepare the launch page\n- [ ] Review implementation and deliverables\n\n## Decision\n\nComplete the core flow, then refine the details.','# 今週のリリース\n\nどのステップにも、明確な成果物を。\n\n## チェックリスト\n\n- [x] インタビューとニーズをまとめる\n- [x] リリースページを準備する\n- [ ] 実装と成果物をレビューする\n\n## 決定事項\n\nまずコアの流れを仕上げ、細部はそのあとで詰める。')}});
   expect(note).toMatchObject({status:'applied',saved:true});
   await expect(panel.locator('.vditor')).toBeVisible({timeout:30000});
   await page.waitForTimeout(700);
   await capture('workbench-notes');
   await panel.getByRole('button',{name:label('返回右侧'),exact:true}).click();
   await page.waitForTimeout(700);
   await capture('workbench-side');
   const toolsMotion = await recordReadmeMotion(page,path.join(stateDir,'tools-motion'),path.join(output,`workbench-tools-demo-${locale}.gif`),async()=>{
    await page.waitForTimeout(1400);
    await panel.getByRole('button',{name:label('展开到主区'),exact:true}).click();
    await page.waitForTimeout(1200);
    await panel.getByRole('tab',{name:boardTitle,exact:true}).click();
    await expect(panel.locator('.excalidraw')).toBeVisible({timeout:30000});
    await page.waitForTimeout(1800);
    await panel.getByRole('tab',{name:noteTitle,exact:true}).click();
    await expect(panel.locator('.vditor')).toBeVisible({timeout:30000});
    await page.waitForTimeout(1800);
   });
   animations.push({...toolsMotion,locale,actions:['Side panel','Expand workbench','Whiteboard','Markdown note']});
   // Ticket states are illustrative database fixtures. No model dispatch runs.
   await page.setViewportSize({ width:1440, height:760 });
   await hub.store.sendMessage('owner', { conversationId: chief.id, clientMsgId: 'chief-request', text: words('帮我准备下周的产品发布：梳理用户反馈、检查实现，再整理一份简报。', 'Prepare next week’s launch: summarize feedback, review the implementation and write a short brief.', '来週のリリースを準備してください。ユーザーのフィードバックをまとめ、実装を確認し、短いブリーフを書いてください。'), attachments: [] });
   await hub.store.publishBotMessage('chief', { conversationId: chief.id, blocks: [{ type: 'text', text: words('我把工作拆成了三张工单。\n\n1. 用户反馈已整理，等你验收。\n2. 实现审查正在进行。\n3. 发布简报会在审查后继续。\n\n你可以随时暂停、补充要求，或打开工单查看过程。', 'I split the work into three tickets.\n\n1. The feedback summary is ready for review.\n2. The implementation review is in progress.\n3. The launch brief will follow.\n\nYou can pause a ticket, add context or open its conversation.', '作業を 3 つのチケットに分けました。\n\n1. フィードバックのまとめは確認待ちです。\n2. 実装のレビューを進めています。\n3. リリースブリーフはレビューのあとに続きます。\n\nチケットはいつでも一時停止したり、補足を加えたり、会話を開いて経過を見たりできます。') }] });
   const now = Date.now();
   for (const [i, cn, en, jp, status, engine] of [[1,'检查实现与边界','Review implementation','実装のレビュー','working','codex'],[2,'整理用户反馈','Summarize feedback','フィードバックのまとめ','needs_review','claude'],[3,'撰写发布简报','Write the launch brief','リリースブリーフの作成','queued','codex']]) {
    const attempts = status === 'queued' ? [] : [{ id: `attempt_${i}`, botId: 'research', engine, model: engine === 'codex' ? 'gpt-6-astra' : 'claude-opus-5-5', effort: 'high', conversationId: chief.id, inputMessageId: `input_${i}`, startedAt: now - 120000, ...(status === 'needs_review' ? { endedAt: now - 60000, outcome: 'completed' } : {}) }];
    await hub.store.db.run('INSERT INTO dispatch_tickets(id,dispatcher_bot_id,conversation_id,request_id,title,request,status,paused,attempts_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,0,?,?,?)', [`ticket_${i}`, 'chief', chief.id, `request_${i}`, words(cn,en,jp), words(cn,en,jp), status, JSON.stringify(attempts), now - 300000, now - i * 60000]);
   }
   await page.reload();
   await page.locator(`.conversation-row[data-conversation-id="${chief.id}"]`).filter({ visible:true }).click();
   await expect(page.getByRole('heading', { name: chief.title, exact: true })).toBeVisible();
   await page.locator('.dispatch-tickets > button, .dispatch-tickets > header button').first().click();
   await expect(page.locator('.dispatch-ticket-list')).toBeVisible();
   await expect(page.locator('.dispatch-ticket')).toHaveCount(3);
   await capture('chancellor');
   const ticketToggle = page.locator('.dispatch-tickets > button, .dispatch-tickets > header button').first();
   await ticketToggle.click();
   const chiefMotion = await recordReadmeMotion(page, path.join(stateDir,'chief-motion'), path.join(output,`chancellor-demo-${locale}.gif`), async () => {
    await page.waitForTimeout(1200);
    await ticketToggle.click();
    await expect(page.locator('.dispatch-ticket-list')).toBeVisible();
    await page.waitForTimeout(2600);
   });
   animations.push({ ...chiefMotion, locale, viewport:page.viewportSize(), actions:['Ticket summary','Expand ticket list'], simulatedTicketState:true });

  } catch (error) {
   if (process.env.DEMO_KEEP) {
    await page.screenshot({path:path.join(process.env.DEMO_KEEP,`workbench-failure-${locale}.png`)});
    await writeFile(path.join(process.env.DEMO_KEEP,`workbench-failure-${locale}.json`), JSON.stringify({ errors, frames:await Promise.all(page.frames().map(async frame => ({ url:frame.url(), text:(await frame.locator('body').innerText().catch(()=>'' )).slice(0,4000) }))) }, null, 2));
   }
   throw error;
  } finally { await context.close(); await hub.close(); await rm(stateDir, { recursive: true, force: true }); }
 }
 const metaFile = path.join(output, 'workspaces-capture.json');
 // Keep entries for files this run did not write (other locales, and the
 // legacy canvas captures that remain unchanged in the repository).
 let previous = { images: [], animations: [] };
 try { previous = JSON.parse(await readFile(metaFile, 'utf8')); } catch {}
 const fresh = new Set([...images, ...animations].map(item => item.file));
 const mergedImages = [...(previous.images ?? []).filter(item => !fresh.has(item.file)), ...images];
 const mergedAnimations = [...(previous.animations ?? []).filter(item => !fresh.has(item.file)), ...animations];
 await writeFile(metaFile, JSON.stringify({ ...provenance, captured: new Date().toISOString(), source: 'Real built App, disposable loopback Hubs, fictional projects and ticket states; no model execution', images: mergedImages, animations: mergedAnimations }, null, 2) + '\n');
} finally { await browser.close(); }
