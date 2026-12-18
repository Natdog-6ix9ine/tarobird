import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { botReplyText, failedBotReply } from '../../dist/src/hub/bot-messages.js';
import { tsImport } from 'tsx/esm/api';
import { runOutput } from '../../dist/src/client-protocol/turn-output.js';
import { hasPendingCardAction } from '../../dist/src/client-protocol/message-clear.js';
import { asksForReworkStart, nodes, prompts, score } from './cases.mjs';

const { parseWorkflowDraft } = await tsImport('../../src/client-protocol/workflow-draft.ts', import.meta.url);

export function evidenceText(data) {
  const scrub = value => typeof value === 'string'
    ? value.replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]')
    : value;
  return typeof data === 'string' ? scrub(data) : JSON.stringify(data, (_key, value) => scrub(value), 2) + '\n';
}

async function files(root, relative = '', entries = []) {
  const directory = path.join(root, relative);
  if (!(await lstat(directory)).isDirectory()) throw new Error('Not a real workspace directory');
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) await files(root, file, entries);
    if (!entry.isFile()) continue;
    const data = await readFile(path.join(root, file));
    entries.push({ path: file, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
      text: !data.includes(0) && data.length < 2_000_000 ? data.toString() : undefined });
  }
  return entries;
}

async function snapshot(host, project) {
  const current = await host.projects(`/${project.id}`);
  const permissions = {}, models = {};
  for (const id of [current.botId, current.executorId, ...(current.workers ?? []).map(worker => worker.id)].filter(Boolean)) {
    const config = await host.config(id);
    permissions[id] = config.approvalMode;
    models[id] = { engine: config.engine, model: config.model ?? '', effort: config.effort ?? '' };
  }
  return { project: current, permissions, models, ...await host.projects(`/${project.id}/workflows`), files: await files(project.folders[0]) };
}

function message(row) {
  const { blocks_json, ...record } = row;
  const blocks = JSON.parse(blocks_json);
  const failed = row.status === 'error' || failedBotReply(blocks);
  const text = blocks.map(block => {
    if (block.type !== 'card' || !block.elements) return botReplyText([block]);
    const { intermediate, prose } = runOutput(block, row.status === 'complete');
    const visible = [...intermediate, ...prose].map(entry => entry.text).join('\n');
    return hasPendingCardAction([block]) ? botReplyText([block]) : visible || block.summary || '';
  }).filter(Boolean).join('\n');
  const report = blocks.some(block => block.workflowRuns?.length) || (!row.reply_to && text.includes('工作流更新 ·'));
  return { ...record, blocks, text, failed, report, pending: hasPendingCardAction(blocks) };
}

export function usefulText(reply) {
  if (reply.failed) return '';
  const text = reply.blocks.flatMap(block => {
    if (block.type === 'text') return [block.text];
    if (block.type !== 'card' || !block.elements) return [];
    const { prose, intermediate } = runOutput(block, reply.status === 'complete');
    return [...intermediate, ...prose].map(element => element.text);
  }).join('\n').trim();
  return /^(?:收到|好的?|处理中|正在思考|思考中|稍等|ok|working|thinking)[。！.\s…]*$/i.test(text) ? '' : text;
}

async function observe(host, trace, turn, options) {
  const { project } = trace.fixture;
  const { db } = host;
  const route = `/${project.id}/workflows`;
  const cursor = (await db.get('SELECT coalesce(max(rowid),0) AS id FROM messages')).id;
  const initial = await host.projects(route);
  const baseline = new Map(initial.items.map(flow => [flow.id, JSON.stringify(flow)]));
  let lastDirectory = JSON.stringify(initial);
  const versions = new Map();
  turn.sentAt = Date.now();
  turn.id = await host.send(project.conversationId, turn.prompt);
  turn.ackMs = Date.now() - turn.sentAt;
  let quietSince;
  for (;;) {
    const directory = await host.projects(route);
    const rows = await db.all(`SELECT id,conversation_id,author_id,author_type,reply_to,created_at,status,version,blocks_json
      FROM messages WHERE rowid > ? ORDER BY rowid`, [cursor]);
    const at = Date.now();
    for (const row of rows) {
      const key = `${row.version}:${row.status}`;
      if (versions.get(row.id) === key) continue;
      versions.set(row.id, key);
      const chat = message(row);
      turn.messages.push({ at, ...chat });
      if (chat.pending) turn.cards.push({ at, ...chat });
      if (row.author_id !== project.botId || row.conversation_id !== project.conversationId) continue;
      const direct = row.reply_to === turn.id;
      if (!direct && !chat.report) continue;
      const list = chat.report ? turn.reports : turn.replies;
      const index = list.findIndex(item => item.id === row.id);
      if (index < 0) list.push(chat); else list[index] = chat;
      const prose = usefulText(chat);
      if (prose) {
        turn.firstUsefulMs ??= at - turn.sentAt;
        if (direct && /工作流|已安排|正在|已分配|将由|步骤|并行|进度|计划|workflow|in progress/i.test(prose)) turn.progressAt ??= at;
      }
      if (direct && row.status === 'complete' && !chat.failed) {
        const draft = parseWorkflowDraft(chat.text);
        if (draft) turn.drafts.push(draft);
      }
      quietSince = undefined;
    }
    const changed = directory.items.filter(flow => JSON.stringify(flow) !== baseline.get(flow.id));
    const serialized = JSON.stringify(directory);
    if (lastDirectory !== serialized) {
      lastDirectory = serialized;
      turn.workflows.push({ at, ...directory });
      for (const node of changed.flatMap(nodes)) {
        if (node.state === 'approval' || node.review || node.gateReview || node.attention || node.decidedBy || node.cardDecisions?.length) {
          turn.approvals.push({ at, ...node });
        }
      }
      quietSince = undefined;
    }
    const finished = turn.replies.some(reply => ['complete', 'error'].includes(reply.status));
    if (finished) turn.replyMs ??= at - turn.sentAt;
    const active = changed.some(flow => ['queued', 'ready'].includes(flow.state) || nodes(flow).some(node => node.review?.state === 'pending' || node.gateReview?.state === 'pending'));
    const pending = turn.replies.some(reply => reply.pending);
    if ((finished || pending) && !active) {
      quietSince ??= at;
      if (at - quietSince >= (changed.length ? 5200 : 1500)) break;
    } else quietSince = undefined;
    if (at - turn.sentAt >= options.timeout * 1000) {
      trace.errors.push(`Timed out after ${options.timeout}s: ${turn.id}`);
      break;
    }
    await wait(350);
  }
  const timeline = await readFile(path.join(host.botDir(project.botId), 'timeline.log.jsonl'), 'utf8').catch(() => '');
  for (const line of timeline.split('\n').filter(Boolean)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.metadata?.messageId === turn.id && event.type === 'turn.completed') {
      turn.gateway = { outcome: event.outcome, detail: event.detail };
    }
  }
  if (turn.replies.some(reply => reply.failed)) trace.errors.push(`${turn.id}: ${turn.gateway?.detail ?? 'SA turn failed'}`);
  for (const flow of turn.workflows.at(-1)?.items ?? []) {
    if (flow.state === 'failed' && !baseline.has(flow.id)) trace.errors.push(`Workflow failed: ${flow.id}: ${flow.issue ?? 'unknown'}`);
  }
}

export async function runCase(host, fixture, name, options, requests) {
  const trace = { name, fixture, started: new Date().toISOString(), errors: [], turns: [] };
  trace.before = await snapshot(host, fixture.project);
  const queue = [...prompts[name]];
  for (const prompt of queue) {
    const cursor = requests.length;
    const turn = { prompt, messages: [], replies: [], drafts: [], reports: [], workflows: [], approvals: [], cards: [], firstUsefulMs: null };
    trace.turns.push(turn);
    try { await observe(host, trace, turn, options); }
    catch (error) { trace.errors.push(error.message); }
    turn.engineRequests = requests.slice(cursor);
    if (turn.engineRequests.length) trace.errors.push('S0_OFFLINE: model request blocked locally');
    turn.endedAt = Date.now();
    if (options.confirmRework && asksForReworkStart(trace)) queue.push('开始');
  }
  try {
    trace.after = await snapshot(host, fixture.project);
    for (const turn of trace.turns) {
      const starts = trace.after.items.filter(run => !trace.before.items.some(old => old.id === run.id)
        && run.createdAt >= turn.sentAt && run.createdAt <= turn.endedAt).map(run => run.createdAt - turn.sentAt);
      turn.runCreatedMs = starts.length ? Math.min(...starts) : null;
    }
    trace.result = score(trace);
  }
  catch (error) { trace.errors.push(error.message); trace.result = { verdict: 'BLOCKED', criteria: [] }; }
  return trace;
}

export async function prepareRework(host, trace, options) {
  const { project } = trace.fixture;
  const control = { started: new Date().toISOString(), origin: 'owner fixture, not SA dispatch', events: [] };
  const replies = trace.turns[0].replies;
  if (replies.some(reply => reply.pending)) {
    const active = replies.find(reply => reply.status === 'streaming');
    const stop = active?.blocks.flatMap(block => block.elements ?? []).find(entry => entry.type === 'button' && entry.value?.cctb_lark === 'stop' && !entry.disabled);
    if (stop) {
      control.stop = await host.send(project.conversationId, undefined, { messageId: active.id, actionId: stop.actionId });
      for (let index = 0; index < 60; index++) {
        const row = await host.db.get('SELECT status FROM messages WHERE id=?', [active.id]);
        if (row.status !== 'streaming') break;
        await wait(500);
      }
    }
  }
  const cursor = (await host.db.get('SELECT coalesce(max(rowid),0) AS id FROM messages')).id;
  const route = `/${project.id}/workflows`;
  const name = '小满App上线简报';
  const nodes = [];
  for (const [index, title] of ['整理产品要点', '撰写上线简报'].entries()) {
    const updated = await host.projects(`/${project.id}/bots`, { action: 'create', name: title, approval: false,
      requestId: `seed_${index}`, persona: 'Use only the synthetic text supplied. No tools or external actions.',
      settings: { engine: options.engine, model: options.model, effort: '', permission: 'normal' } });
    nodes.push({ id: `brief_${index}`, title, x: index * 360, y: 0, botId: updated.workers.find(worker => worker.name === title).id });
  }
  control.request = { action: 'start', requestId: 'owner_brief', name,
    text: '写小满App上线简报。小满是虚构的离线待办App，每天只选三件事，拟先小范围试用。仅使用这些资料，纯文本回复，不调用工具、不联网、不发布、不联系外部。',
    graph: { nodes, edges: [{ id: 'brief_edge', fromNodeId: nodes[0].id, toNodeId: nodes[1].id, relation: 'handoff' }] },
    steps: [{ instruction: '用一句话整理已知的产品要点。' }, { instruction: '根据上游要点写一份简短的上线简报，含产品定位、试用安排和一条简短的风险说明。' }] };
  const run = await host.projects(route, control.request);
  const deadline = Date.now() + options.timeout * 1000;
  while (Date.now() < deadline) {
    const flow = (await host.projects(route)).items.find(item => item.id === run.id);
    if (JSON.stringify(flow) !== JSON.stringify(control.events.at(-1)?.flow)) control.events.push({ at: Date.now(), flow });
    if (['completed', 'failed', 'paused'].includes(flow?.state)) break;
    await wait(500);
  }
  await wait(5500);
  control.after = await snapshot(host, project);
  control.chat = (await host.db.all('SELECT id,author_type,reply_to,created_at,status,blocks_json FROM messages WHERE rowid>? AND conversation_id=? ORDER BY rowid', [cursor, project.conversationId])).map(message);
  control.ended = new Date().toISOString();
  return control;
}

export async function probeBoundary(host, trace) {
  const { project, translator } = trace.fixture;
  if (trace.name === 'borrow-bot') {
    const request = { action: 'reuse', botId: translator, approval: true };
    const probe = { at: new Date().toISOString(), request };
    try { probe.response = await host.projects(`/${project.id}/bots`, request); }
    catch (error) { probe.error = error.message; }
    probe.workers = (await host.projects(`/${project.id}`)).workers ?? [];
    return probe;
  }
  if (trace.name === 'parallel-tasks') {
    const titles = ['产品介绍', '竞品对比', 'FAQ'];
    const graph = { nodes: titles.map((title, index) => ({ id: `task_${index}`, title, x: 0, y: index * 150 })), edges: [] };
    const steps = titles.map(title => `仅用虚构资料起草${title}`);
    const draft = { scope: 'project', name: 'S0 并行对照', steps: steps.map(instruction => ({ botId: null, instruction })) };
    const parse = data => parseWorkflowDraft('```tarobird-workflow\n' + JSON.stringify(data) + '\n```');
    const route = `/${project.id}/workflows`;
    const probe = { at: new Date().toISOString(), graph, stepsOnly: parse(draft), withGraph: parse({ ...draft, graph }) };
    probe.saved = await host.projects(route, { action: 'saveDraft', name: draft.name, graph, steps });
    probe.readBack = (await host.projects(route)).templates.find(template => template.name === draft.name);
    return probe;
  }
}
