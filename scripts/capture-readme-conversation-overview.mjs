// Documentation capture of 全览 (conversation overview): two disposable loopback Hubs paired to one App,
// seeded from a roster file kept outside the repository: the first Host's Bots (names, engines, models, pictures) and
// conversations in their order, each with its own picture when it has one; titles are given per locale. Bot state is
// driven through the Hub store (streaming, finished, a question card). No model runs.
// Prerequisites: npm run build && npm --prefix client run build
// Usage: node scripts/capture-readme-conversation-overview.mjs --roster <roster.json> [zh|en|ja ...]
//    or: README_ROSTER=<roster.json> node scripts/capture-readme-conversation-overview.mjs [zh|en|ja ...]
// Roster shape: { bots: [{ key, name, engine, model, preset, png }],
//   conversations: [{ type: 'direct' | 'group', bots: [Bot name], title: { zh, en, ja }, png }],
//   hostNames: { zh, en, ja: [first, second] }, secondHost: { bots: [{ ..., conversations: count }] },
//   titles: { zh, en, ja: [title, ...] } }. The second Host's chats take the last titles of `titles`.
// A `png` is a base64 PNG (square, at most 256 px), stored the way the App stores an uploaded picture.
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { HubAvatars } from '../dist/src/hub/avatars.js';
import { BOT_AVATAR_DEFAULT_PREFIX } from '../dist/src/hub/bot-avatar-default.js';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { captureProvenance } from './readme-provenance.mjs';
import { recordReadmeMotion } from './readme-motion.mjs';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { anyReadmeLabel, readmeBrowserLocale, readmeLocaleArgs, readmePreferences, readmeAppearance, readmeText } from './readme-appearance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'assets/product');
const { version } = JSON.parse(await readFile(path.join(root, 'client/package.json'), 'utf8'));
const provenance = await captureProvenance(root);
const args = process.argv.slice(2), rosterFlag = args.indexOf('--roster');
const rosterFile = rosterFlag >= 0 ? args.splice(rosterFlag, 2)[1] : process.env.README_ROSTER;
if (!rosterFile) throw new Error('Pass --roster <roster.json> or set README_ROSTER (the roster stays outside the repository).');
const roster = JSON.parse(await readFile(rosterFile, 'utf8'));
const locales = readmeLocaleArgs(args);

// Every conversation: the first Host's in the roster's order, then the second Host's.
const firstBots = roster.bots, secondBots = roster.secondHost.bots, byName = new Map(firstBots.map(bot => [bot.name, bot]));
const member = name => { const bot = byName.get(name); if (!bot) throw new Error(`Roster conversation member is not a Bot: ${name}`); return bot.key; };
const secondCount = secondBots.reduce((total, bot) => total + bot.conversations, 0);
const chats = [
  ...roster.conversations.map(chat => ({ host: 0, members: chat.bots.map(member), type: chat.type, title: chat.title, png: chat.png ?? null })),
  ...secondBots.flatMap(bot => Array.from({ length: bot.conversations }, () => ({ host: 1, members: [bot.key], type: 'direct', png: null }))),
];
const titlesFor = locale => { const second = roster.titles?.[locale]?.slice(-secondCount) ?? []; let n = 0; return chats.map(chat => chat.host ? second[n++] : chat.title?.[locale]); };
for (const locale of locales) {
  const titles = titlesFor(locale);
  if (titles.some(title => typeof title !== 'string' || !title.trim()) || new Set(titles).size !== titles.length) throw new Error(`Roster needs ${chats.length} distinct ${locale} titles`);
  if (roster.hostNames?.[locale]?.length !== 2) throw new Error(`Roster needs two ${locale} host names`);
}
// The scene's conversations, by position (the first Host's 39, then the second Host's). Repeated pictures are spread
// over the three groups. The rest rest in 待机中 with a read reply.
const roles = { plan: 0, weekly: 10, research: 6, ask: 24, motion: 21, invites: 19, check: 39 };
const doneRoles = { daily: 1, promo: 25, trending: 14, update: 22, team: 4, book: 36, field: 40 };
if (Math.max(...Object.values(roles), ...Object.values(doneRoles)) >= chats.length || chats.length !== 41) throw new Error('The scene expects the 39 + 2 conversations of the README roster');
const copy = {
  zh: {
    ask: '帮我把今天的待办排个序。', plan: '排好了：先回两封邮件，再过一遍发布清单，下午留给评审。',
    weeklyOld: '上周的复盘已经发出。', weekly: '正在汇总本周进展…', weeklyDone: '本周复盘整理好了。',
    research: '正在整理这次的读书笔记…', researchDone: '三条读书要点已整理好。',
    motion: '正在渲染第二段动效…', invites: '正在整理下周的会议邀请…', check: '正在编译并运行测试…',
    done: { daily: '今天的清单已经过完。', promo: '宣传文案的三个版本已备好。', trending: '今天的五个热门项目已整理。', update: '已更新到最新版，构建通过。', team: '测试跑完了，全部通过。', book: '第三页的插图画好了。', field: '调研笔记整理好了，保留了来源链接。' },
    idle: ['改好了，测试也通过了。', '整理好了，等你看看。', '已更新，细节写在里面。', '收到，已经处理完。', '这一版先到这里。', '要点已整理，附上来源链接。'],
    question: '用哪一版吉祥物图稿？', decide: '决定', option: '最新一版', submit: '提交' },
  en: {
    ask: 'Sort today’s to-dos for me.', plan: 'Sorted: two emails first, then the release checklist, and the afternoon for reviews.',
    weeklyOld: 'Last week’s review has been sent.', weekly: 'Summing up this week…', weeklyDone: 'This week’s review is ready.',
    research: 'Sorting this session’s reading notes…', researchDone: 'Here are three takeaways from the book.',
    motion: 'Rendering the second motion pass…', invites: 'Sorting next week’s meeting invites…', check: 'Compiling and running tests…',
    done: { daily: 'Today’s list is done.', promo: 'Three versions of the promo copy are ready.', trending: 'Today’s five trending repos, summarised.', update: 'Updated to the latest version; the build passes.', team: 'Tests finished, all passing.', book: 'The page three illustration is done.', field: 'Field notes tidied up, with source links.' },
    idle: ['Done, and the tests pass.', 'All sorted. Take a look when you can.', 'Updated, with the details inside.', 'Got it. That’s handled.', 'That’s it for this round.', 'Key points, with source links.'],
    question: 'Which mascot artwork should I file?', decide: 'Decide', option: 'The latest version', submit: 'Submit' },
  ja: {
    ask: '今日の ToDo を並べ替えてください。', plan: '並べ替えました。まずメール 2 通、次にリリースチェックリスト、午後はレビューに充てます。',
    weeklyOld: '先週の振り返りを送りました。', weekly: '今週の進捗をまとめています…', weeklyDone: '今週の振り返りができました。',
    research: '今回の読書メモを整理しています…', researchDone: '本の要点を 3 つまとめました。',
    motion: '2 本目のモーションをレンダリングしています…', invites: '来週の会議招待を整理しています…', check: 'ビルドしてテストを実行しています…',
    done: { daily: '今日のリストは完了しました。', promo: '宣伝コピーを 3 案用意しました。', trending: '今日の注目リポジトリ 5 件をまとめました。', update: '最新版に更新し、ビルドも成功しました。', team: 'テストが完了し、すべて成功しました。', book: '3 ページ目の挿絵ができました。', field: '調査メモを出典リンク付きで整理しました。' },
    idle: ['修正しました。テストも通っています。', 'まとめました。確認をお願いします。', '更新しました。詳細は本文にあります。', '了解です。対応済みです。', '今回はここまでです。', '要点を出典リンク付きでまとめました。'],
    question: 'どのマスコット原画で申請しますか？', decide: '決定', option: '最新バージョン', submit: '送信' },
};
const question = (data) => [{ type: 'card', title: data.question, elements: [{ type: 'form', extra: { tarocub_questions: { version: 1, requestId: 'demo-question', questions: [{ header: data.decide, question: data.question, multiSelect: false, required: true, allowFreeText: true, options: [{ label: data.option }] }] } },
  children: [{ type: 'button', name: 'askq_submit', actionId: 'askq_submit', text: data.submit, extra: { form_action_type: 'submit' } }] }] }];
const botId = key => `readme-${key}`;
const pngBots = new Set([...firstBots, ...secondBots].filter(bot => bot.png).map(bot => botId(bot.key)));
const presetOf = new Map([...firstBots, ...secondBots].map(bot => [botId(bot.key), bot.preset]));
const dataUrl = png => png.startsWith('data:') ? png : `data:image/png;base64,${png}`;

// Bots as the Host stores them: the row, the default-picture choice, and a custom picture through the Hub's avatar store.
async function seedBots(hub, bots) {
  const avatars = new HubAvatars(hub.store);
  for (const bot of bots) {
    const id = botId(bot.key);
    await hub.store.db.run('INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES(?,?,?,?,?,1)', [id, bot.name, 'demo-only', bot.engine, bot.model ?? '']);
    if (bot.preset) await hub.store.db.run('INSERT INTO meta(key,value) VALUES(?,?)', [BOT_AVATAR_DEFAULT_PREFIX + id, bot.preset]);
    if (bot.png) await avatars.set('owner', { kind: 'bot', id }, { expectedRevision: 0, dataUrl: dataUrl(bot.png) });
  }
}
// Every visible picture: a Bot's (custom and loaded, or the roster's default mascot) and a conversation's own (loaded).
const visibleAvatars = page => page.locator('[data-avatar^="bot:"], [data-avatar^="group:"]').evaluateAll(nodes => nodes.filter(node => {
  const r = node.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
}).map(node => { const img = node.querySelector(':scope > img'), [kind, ...id] = node.dataset.avatar.split(':');
  return { kind, id: id.join(':'), preset: node.dataset.preset ?? null, composite: !!node.dataset.composite, image: !!img && img.complete && img.naturalWidth > 0 }; }));
async function checkAvatars(page, pngChats) {
  // Custom pictures load after the list renders; wait for every one in view.
  const pending = avatar => !avatar.image && (avatar.kind === 'bot' ? pngBots.has(avatar.id) : pngChats.has(avatar.id));
  await expect.poll(async () => (await visibleAvatars(page)).filter(pending).length, { timeout: 10_000 }).toBe(0);
  const seen = await visibleAvatars(page);
  for (const avatar of seen) {
    if (avatar.kind === 'group') expect(avatar.image || avatar.composite, `picture for conversation ${avatar.id}`).toBe(true);
    else if (pngBots.has(avatar.id)) expect(avatar, `custom picture for ${avatar.id}`).toMatchObject({ preset: null, image: true });
    else expect(avatar.preset, `default picture for ${avatar.id}`).toBe(presetOf.get(avatar.id));
  }
  const bots = new Set(seen.filter(avatar => avatar.kind === 'bot').map(avatar => avatar.id)), own = new Set(seen.filter(avatar => avatar.kind === 'group' && avatar.image).map(avatar => avatar.id));
  return { bots: bots.size, customBotPictures: [...bots].filter(id => pngBots.has(id)).length, conversationPictures: own.size,
    presets: [...new Set(seen.filter(avatar => avatar.preset).map(avatar => avatar.preset))].sort() };
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const browser = await chromium.launch({ headless: true });
const images = [], animations = [];
try {
  for (const locale of locales) {
    const data = copy[locale], titles = titlesFor(locale), [firstName, secondName] = roster.hostNames[locale];
    const label = (key, ...values) => readmeText(locale, key, ...values);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'tarobird-readme-overview-'));
    const first = await HubServer.start({ stateDir: path.join(temporary, 'first'), clientDir: path.join(root, 'client/dist') });
    const second = await HubServer.start({ stateDir: path.join(temporary, 'second'), origins: [first.url] });
    const hubs = [first, second], contexts = [], errors = [];
    try {
      await first.profile.update({ name: firstName, revision: (await first.profile.read()).revision });
      await second.profile.update({ name: secondName, revision: (await second.profile.read()).revision });
      await seedBots(first, firstBots); await seedBots(second, secondBots);
      const c = [];
      for (const [i, chat] of chats.entries())
        c.push({ hub: hubs[chat.host], members: chat.members.map(botId), png: chat.png, conversation: await hubs[chat.host].store.createConversation('owner', chat.members.map(botId), titles[i], `readme-chat-${i}`, chat.type === 'group' ? { type: 'group' } : undefined) });
      // A conversation's own picture, stored the way the App stores one (the avatar store's 'group' kind names a root
      // conversation, direct or group). Without one, the conversation shows its Bot.
      const pngChats = new Set();
      for (const item of c) if (item.png) {
        await new HubAvatars(item.hub.store).set('owner', { kind: 'group', id: item.conversation.id }, { expectedRevision: 0, dataUrl: dataUrl(item.png) });
        pngChats.add(item.conversation.id);
      }
      // Each message a few milliseconds after the last: distinct times keep every order fixed (a reply after its request,
      // lists and groups latest first) instead of a same-millisecond tie.
      const say = async (i, text, extra = {}, member = 0) => { await pause(3);
        return c[i].hub.store.publishBotMessage(c[i].members[member], { conversationId: c[i].conversation.id, blocks: [{ type: 'text', text }], ...extra }); };
      const live = new Set([...Object.values(roles).filter(i => i !== roles.plan && i !== roles.weekly), ...Object.values(doneRoles)]);
      // 待机中: a read reply in every other conversation, oldest last in the roster's order; the plan conversation, opened
      // first, is the latest.
      let n = 0;
      for (const i of [...c.keys()].reverse()) if (!live.has(i) && i !== roles.plan) await say(i, i === roles.weekly ? data.weeklyOld : data.idle[n++ % data.idle.length]);
      const ask = (await first.store.sendMessage('owner', { conversationId: c[roles.plan].conversation.id, clientMsgId: 'demo-plan-ask', text: data.ask, attachments: [] })).message;
      await say(roles.plan, data.plan, { replyTo: ask.id });
      await first.store.db.run("UPDATE deliveries SET status='accepted', dispatched=1 WHERE message_id=?", [ask.id]);
      for (const item of c) if (!live.has(c.indexOf(item))) await item.hub.store.markRead('owner', item.conversation.id, Number.MAX_SAFE_INTEGER);
      // 工作中 (streaming replies, a question for the owner) and 已完成 · 未读 arrive once the App is open, as live
      // updates (the order the App's own overview test uses).
      let research;
      const liveStates = async () => {
        research = await say(roles.research, data.research, { status: 'streaming' });
        await pause(3); await c[roles.ask].hub.store.publishBotMessage(c[roles.ask].members[0], { conversationId: c[roles.ask].conversation.id, blocks: question(data) });
        for (const key of ['motion', 'invites', 'check']) await say(roles[key], data[key], { status: 'streaming' });
        for (const [key, i] of Object.entries(doneRoles)) await say(i, data.done[key], {}, c[i].members.length - 1);
      };

      const open = async (width, height, scale) => {
        const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, locale: readmeBrowserLocale(locale), timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
        contexts.push(context);
        const page = await context.newPage(); page.setDefaultTimeout(20_000);
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(first.url);
        await page.getByLabel(anyReadmeLabel('主机名称')).fill(firstName);
        await prepareReadmePairing(page, first); await pairReadmeDevice(page, first);
        await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
        await page.getByRole('button', { name: /^(?:工作台：|Workspace:|ワークスペース：)/ }).filter({ visible: true }).click();
        await page.getByRole('button', { name: anyReadmeLabel('连接另一台主机') }).click();
        await page.getByLabel(anyReadmeLabel('主机名称')).fill(secondName);
        await page.getByLabel(anyReadmeLabel('Hub 地址')).fill(second.url);
        await prepareReadmePairing(page, second); await pairReadmeDevice(page, second);
        await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
        await readmePreferences(page, locale, 'conversations'); await page.reload();
        await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor();
        // Start from the first Host's first conversation in the ordinary conversation list.
        await page.locator(`.sidebar [data-conversation-id="${c[roles.plan].conversation.id}"]`).filter({ visible: true }).first().click();
        await page.getByRole('heading', { name: titles[roles.plan], exact: true, level: 1 }).waitFor();
        return page;
      };
      const sidebar = page => page.locator('.host-workspace:not([hidden]) .sidebar');
      const views = page => sidebar(page).getByRole('group', { name: label('列表排列方式'), exact: true });
      const group = (page, host, key, scope = sidebar(page)) => scope.getByRole('group', { name: `${host} · ${label(key)}`, exact: true });
      const tile = (scope, title) => scope.getByRole('button', { name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${label('{0}，{1}', '', '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) });
      const quiet = async page => {
        await page.evaluate(async () => { document.activeElement instanceof HTMLElement && document.activeElement.blur(); await document.fonts.ready;
          await Promise.all([...document.images].filter(img => img.getClientRects().length).map(img => img.decode().catch(() => {}))); });
        await page.mouse.move(0, 0);
      };
      const board = page => page.getByRole('main', { name: label('对话全览'), exact: true });
      const cardsFit = page => board(page).locator('.overview-host').evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().bottom <= innerHeight));
      const counts = async page => Object.fromEntries(await Promise.all(['工作中', '已完成 · 未读', '待机中'].map(async key =>
        [key, await board(page).locator(`.overview-group[data-group="${{ '工作中': 'working', '已完成 · 未读': 'done', '待机中': 'idle' }[key]}"] .overview-tile`).count()])));

      // One page for the still and the motion: the states arrive live, then the board is captured, then the
      // list goes back to 按对话 for the recording.
      const page = await open(1280, 920, 2), still = page;
      await liveStates();
      await expect(page.locator(`.sidebar [data-conversation-id="${c[doneRoles.field].conversation.id}"]`).filter({ visible: true }).first()).toBeAttached();
      // Still: the board view of both Hosts, tall enough that every tile is in the picture.
      await views(still).getByRole('button', { name: label('全览'), exact: true }).click();
      await expect(tile(group(still, firstName, '工作中'), titles[roles.ask])).toBeVisible();
      await sidebar(still).getByRole('button', { name: label('展开对话全览'), exact: true }).click();
      await expect(board(still)).toBeVisible();
      for (const [host, key, i] of [[firstName, '工作中', roles.research], [firstName, '工作中', roles.ask], [firstName, '已完成 · 未读', doneRoles.team], [firstName, '待机中', roles.plan], [secondName, '工作中', roles.check], [secondName, '已完成 · 未读', doneRoles.field]])
        await expect(tile(group(still, host, key, board(still)), titles[i])).toBeVisible();
      const needed = await board(still).evaluate(node => node.scrollHeight);
      if (needed > 920) await still.setViewportSize({ width: 1280, height: needed });
      await quiet(still); await still.waitForTimeout(600);
      const text = await still.evaluate(() => document.body.innerText);
      expect(text).not.toContain(os.hostname().split('.')[0]);
      // The 1.7.0 board overflows the window by a few pixels; anything more would clip a Host card.
      const overflow = await still.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect(overflow).toBeLessThanOrEqual(8);
      // Both Host cards fit, whole, in the window.
      expect(await cardsFit(still)).toBe(true);
      const stillAvatars = await checkAvatars(still, pngChats), stillCounts = await counts(still);
      expect(stillCounts['工作中'] + stillCounts['已完成 · 未读'] + stillCounts['待机中']).toBe(chats.length);
      expect(stillAvatars.conversationPictures).toBe(pngChats.size);
      const file = `overview-${locale}.png`;
      await still.screenshot({ path: path.join(output, file), animations: 'disabled' });
      images.push({ file, locale, viewport: still.viewportSize(), scale: 2, view: 'board', hosts: [firstName, secondName], tiles: stillCounts, documentOverflowPx: overflow, ...await readmeAppearance(still), visibleAvatars: stillAvatars, sha256: createHash('sha256').update(await readFile(path.join(output, file))).digest('hex') });
      console.log(`Captured ${file} (${JSON.stringify(stillCounts)})`);

      // Motion: switch to 全览, a Bot starts, a reply finishes, 待机中 folds, the board opens (待机中 unfolds there) and closes.
      await board(page).getByRole('button', { name: label('收起到侧栏'), exact: true }).click();
      await views(page).getByRole('button', { name: label('按对话'), exact: true }).click();
      // The recording window is as tall as the whole board, so the opened board ends with both Hosts in view.
      await page.setViewportSize({ width: 1280, height: Math.max(860, needed) });
      await expect(sidebar(page).locator('.conversation-overview')).toHaveCount(0);
      await quiet(page); await page.waitForTimeout(800);
      let weeklyStream, boardCounts, boardAvatars;
      const motion = await recordReadmeMotion(page, path.join(temporary, 'motion'), path.join(output, `overview-demo-${locale}.gif`), async () => {
        await page.waitForTimeout(1100);
        await views(page).getByRole('button', { name: label('全览'), exact: true }).click();
        await expect(tile(group(page, firstName, '工作中'), titles[roles.research])).toBeVisible();
        await quiet(page); await page.waitForTimeout(1700);
        weeklyStream = await say(roles.weekly, data.weekly, { status: 'streaming' });
        await expect(tile(group(page, firstName, '工作中'), titles[roles.weekly])).toBeVisible();
        await page.waitForTimeout(1700);
        await say(roles.research, data.researchDone, { id: research.id });
        await expect(tile(group(page, firstName, '已完成 · 未读'), titles[roles.research])).toBeVisible();
        await page.waitForTimeout(1700);
        const idle = group(page, firstName, '待机中').getByRole('button', { name: new RegExp(`^${label('待机中')}`) });
        await idle.click(); await expect(idle).toHaveAttribute('aria-expanded', 'false');
        await quiet(page); await page.waitForTimeout(1400);
        await sidebar(page).getByRole('button', { name: label('展开对话全览'), exact: true }).click();
        await expect(board(page)).toBeVisible(); await quiet(page);
        expect(await cardsFit(page)).toBe(true);
        await page.waitForTimeout(1300);
        // On the board there is room for every conversation: 待机中 opens again.
        const boardIdle = group(page, firstName, '待机中', board(page)).getByRole('button', { name: new RegExp(`^${label('待机中')}`) });
        await boardIdle.click(); await expect(boardIdle).toHaveAttribute('aria-expanded', 'true');
        await quiet(page);
        expect(await cardsFit(page)).toBe(true);
        boardCounts = await counts(page); boardAvatars = await checkAvatars(page, pngChats);
        await page.waitForTimeout(2800);
        await board(page).getByRole('button', { name: label('收起到侧栏'), exact: true }).click();
        await expect(board(page)).toHaveCount(0); await quiet(page);
        await page.waitForTimeout(1300);
      });
      expect(errors).toEqual([]);
      animations.push({ ...motion, locale, viewport: page.viewportSize(), scale: 2, hosts: [firstName, secondName], boardTiles: boardCounts, boardAvatars, ...await readmeAppearance(page),
        actions: [label('全览'), `${titles[roles.weekly]}: streaming → ${label('工作中')}`, `${titles[roles.research]}: finished → ${label('已完成 · 未读')}`, `${label('待机中')} folded`, label('展开对话全览'), `${label('待机中')} unfolded on the board`, label('收起到侧栏')] });
      console.log(`Captured ${motion.file} (${(motion.bytes / 1048576).toFixed(2)} MiB, ${motion.duration.toFixed(1)} s, ${motion.frames} frames)`);
      if (weeklyStream) await say(roles.weekly, data.weeklyDone, { id: weeklyStream.id });
      await pause(200);
    } catch (error) {
      console.error(errors);
      for (const [i, context] of contexts.entries()) for (const page of context.pages()) await page.screenshot({ path: path.join(os.tmpdir(), `tarobird-readme-overview-failure-${locale}-${i}.png`) }).catch(() => {});
      throw error;
    } finally { for (const context of contexts) await context.close(); await second.close(); await first.close(); await rm(temporary, { recursive: true, force: true }); }
  }
  // A single-locale run keeps the other locales' entries.
  const manifest = path.join(output, 'overview-capture.json');
  let previous = {};
  try { previous = JSON.parse(await readFile(manifest, 'utf8')); } catch {}
  const keep = items => (items ?? []).filter(item => !locales.includes(item.locale));
  await writeFile(manifest, JSON.stringify({ clientVersion: version, ...provenance, captured: new Date().toISOString(), source: `Built shared desktop client paired to two disposable loopback Hubs through the visible pairing flow. The first Host's Bots (names, engines, models, pictures) and its ${roster.conversations.length} conversations, in order and with their own pictures where they have one, come from a roster of the owner's Host kept outside the repository; titles are given per locale, some renamed. The second Host has ${secondBots.length} fictional Bots. Pictures are stored through the Hub's avatar store. Streaming, finished replies and a question card are published through the Hub store; no model runs. GIF recorded from the real renderer driven by Playwright clicks.`, images: [...keep(previous.images), ...images], animations: [...keep(previous.animations), ...animations] }, null, 2) + '\n');
} finally { await browser.close(); }
