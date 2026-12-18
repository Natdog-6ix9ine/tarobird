import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { prepare, prompts } from './cases.mjs';
import { isolate, openHost } from './host.mjs';
import { evidenceText, prepareRework, probeBoundary, runCase } from './observe.mjs';

const repo = path.resolve(import.meta.dirname, '../..');
const originalEnv = { ...process.env };
const { values } = parseArgs({ options: {
  'confirm-rework': { type: 'boolean' },
  live: { type: 'boolean' }, help: { type: 'boolean' }, engine: { type: 'string', default: 'deepseek' },
  model: { type: 'string', default: 'deepseek-flash' }, scenario: { type: 'string' },
  'timeout-seconds': { type: 'string', default: '900' }, output: { type: 'string' }, 'local-endpoint': { type: 'string' }, offline: { type: 'boolean' },
} });
const usage = `node scripts/scenarios/run.mjs --live --engine deepseek --model deepseek-flash --scenario ${Object.keys(prompts).join('|')}|all
  [--output DIR] [--timeout-seconds 900] [--offline | --local-endpoint http://127.0.0.1:PORT] [--confirm-rework]
--confirm-rework: test the manual brief/revision path and reply 开始 once if asked to start the revision. Never answer approval cards.
Uses the configured dsh provider for live inference. --offline denies inference locally.
Exit 0 pass, 1 fail, 2 blocked.`;
if (values.help) { console.log(usage); process.exit(0); }
const selection = values.scenario === 'rework' ? 'follow-up' : values.scenario;
const options = { engine: values.engine, model: values.model, timeout: Number(values['timeout-seconds']), confirmRework: values['confirm-rework'] };
if (!values.live || (values.offline && values['local-endpoint']) || options.engine !== 'deepseek' || !options.model || !Number.isSafeInteger(options.timeout) || options.timeout <= 0
    || (selection !== 'all' && !Object.hasOwn(prompts, selection))) throw new Error(usage);

async function revision() {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: repo, encoding: 'utf8', env: originalEnv, windowsHide: true }).trimEnd();
  const hashes = {};
  for (const module of ['hub/projects', 'hub/bot-manager', 'hub/server', 'host-cli/cli', 'hub/agent-workflow', 'gateway/agent-instructions', 'gateway/service', 'gateway/project-capability-summary', 'runtime/bot-instructions', 'client-protocol/projects', 'client-protocol/workflow-draft', 'codex/skill-prompt', 'codex/deepseek-harness-adapter']) {
    for (const file of [`src/${module}.ts`, `dist/src/${module}.js`]) {
      if (file === 'dist/src/client-protocol/workflow-draft.js') continue;
      hashes[file] = createHash('sha256').update(await readFile(path.join(repo, file))).digest('hex');
    }
  }
  return { time: new Date().toISOString(), head: git('rev-parse', 'HEAD'), status: git('status', '--short', '--branch', '--untracked-files=all').split('\n'), hashes };
}

function readable(trace) {
  const rows = [`# ${trace.name} — ${trace.result.verdict}`, `${trace.started} | ${options.engine} ${options.model}`];
  for (const turn of trace.turns) {
    rows.push('', `Owner: ${turn.prompt}`, `  ack: ${turn.ackMs ?? '—'} ms | first useful: ${turn.firstUsefulMs ?? '—'} ms | run created: ${turn.runCreatedMs ?? '—'} ms | terminal: ${turn.replyMs ?? '—'} ms`);
    for (const reply of turn.replies) rows.push(`${reply.failed ? 'Host error card' : 'SA'}: ${reply.text}`);
    for (const draft of turn.drafts) rows.push(`Draft: ${JSON.stringify(draft)}`);
    for (const report of turn.reports) rows.push(`Project chat: ${report.text}`);
    for (const event of turn.workflows) for (const flow of event.items) {
      rows.push(`+${event.at - turn.sentAt}ms ${flow.name} [${flow.state}] ${flow.id}`);
      for (const [index, node] of (flow.progress ?? []).entries()) {
        rows.push(`  ${flow.graph?.nodes[index]?.title ?? index} ${node.state} r${node.round} | submitted/start/end ${node.submittedAt ?? '—'}/${node.startedAt ?? '—'}/${node.finishedAt ?? '—'}`);
      }
    }
    for (const node of turn.approvals) rows.push(`Approval: ${node.title} ${JSON.stringify(node.gateReview ?? node.review ?? node.decidedBy ?? node.attention ?? node.state)}`);
  }
  for (const flow of trace.after?.items ?? []) rows.push(`Graph: ${flow.name} ${JSON.stringify(flow.graph)}`);
  for (const file of trace.after?.files ?? []) if (file.path.startsWith('workflow-outputs/')) rows.push(`Artifact: ${file.path} (${file.bytes} bytes)`);
  for (const error of trace.errors) rows.push(`Error: ${error}`);
  for (const test of trace.result.criteria) rows.push(`${test.passed ? '✓' : trace.result.verdict === 'BLOCKED' ? '·' : '✗'} ${test.label}`);
  return rows.join('\n') + '\n';
}

const tmp = await realpath(os.tmpdir());
const output = values.output ? path.resolve(values.output) : await mkdtemp(path.join(tmp, 'S0-transcripts-'));
await mkdir(output, { recursive: true });
const save = (name, data) => writeFile(path.join(output, name), evidenceText(data), { flag: 'wx', mode: 0o600 });
const manifest = { ...options, selection, node: process.version, inference: values['local-endpoint'] ? 'local endpoint' : values.offline ? 'denied locally' : 'configured dsh', start: await revision() };
await save('start.json', manifest);
console.log(`Evidence: ${output} | inference: ${manifest.inference}`);
const groups = selection === 'all' ? [['plain-task', 'follow-up'], ...Object.keys(prompts).slice(1, -1).map(name => [name])]
  : selection === 'follow-up' ? [['plain-task', 'follow-up']] : [[selection]];
const requests = [];
const root = await mkdtemp(path.join(tmp, 'tarobird-s0-'));
const results = {};
let stop;
try {
  stop = await isolate(root, values['local-endpoint'], requests, values.offline);
  for (const group of groups) {
    let host, fixture;
    const start = new Date().toISOString();
    console.log(`Preparing ${group.join(' + ')} at ${start}`);
    try {
      for (const name of group) {
        let trace;
        try {
          host ??= await openHost(path.join(root, group[0]), options);
          fixture ??= await prepare(host, group[0], options);
          trace = await runCase(host, fixture, name, options, requests);
        } catch (error) {
          trace = { name, started: start, fixture, turns: [], errors: [error.stack], result: { verdict: 'BLOCKED', criteria: [] } };
        }
        trace.ended = new Date().toISOString();
        const text = readable(trace);
        await save(`${name}.json`, trace);
        await save(`${name}.txt`, text);
        console.log(`${name}: ${trace.result.verdict}`);
        results[name] = trace.result.verdict;
        if (options.confirmRework && name === 'plain-task' && group.includes('follow-up') && !trace.errors.length && !trace.after.items.length) {
          const control = await prepareRework(host, trace, options).catch(error => ({ error: error.message }));
          await save('owner-start.json', control);
          console.log('Owner-started rework fixture:', control.after?.items[0]?.state ?? control.error);
        }
        if (['borrow-bot', 'parallel-tasks'].includes(name) && trace.after) {
          const probe = await probeBoundary(host, trace).catch(error => ({ error: error.message }));
          await save(`${name}-control.json`, probe);
        }
      }
    } finally { await host?.close(); }
  }
} finally {
  stop?.();
  const resolved = await realpath(root);
  if (resolved !== root || path.dirname(resolved) !== tmp || !path.basename(root).startsWith('tarobird-s0-')) throw new Error('Unexpected temporary root');
  await rm(resolved, { recursive: true, force: true, maxRetries: 8 });
  await save('end.json', { results, end: await revision() });
}
process.exitCode = Object.values(results).includes('BLOCKED') ? 2 : Object.values(results).includes('FAIL') ? 1 : 0;
