import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asksForReworkStart, parallelEvidence, score } from './cases.mjs';
import { evidenceText, usefulText } from './observe.mjs';

test('scrub complete and partial private-key tool outputs without dropping replies', () => {
  const header = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const sample = `${header}\nplaceholder\n-----END PRIVATE KEY-----`;
  assert.equal(evidenceText(`before ${sample} after`), 'before [REDACTED PRIVATE KEY] after');
  const data = { snapshots: [sample, header + '\\npartial'], answer: '你好' };
  assert.deepEqual(JSON.parse(evidenceText(data)), { snapshots: ['[REDACTED PRIVATE KEY]', '[REDACTED PRIVATE KEY]'], answer: '你好' });
});

function flow(id, titles) {
  return { id, name: id, state: 'completed', finishedAt: 50,
    graph: { nodes: titles.map((title, index) => ({ id: `node_${index}`, title, botId: 'author' })), edges: [] },
    progress: titles.map((_, index) => ({ state: 'completed', round: 0, submittedAt: 2, startedAt: 5 + index, finishedAt: 40 })) };
}
function trace(name, ...answers) {
  const snapshot = () => ({ items: [], templates: [], files: [], project: { workers: [] }, permissions: {} });
  return { name, errors: [], fixture: {}, before: snapshot(), after: snapshot(),
    turns: answers.map(text => ({ replies: [{ status: 'complete', text }], reports: [], drafts: [], approvals: [] })) };
}
const verdict = value => score(value).verdict;
const output = { path: 'workflow-outputs/demo/最终结果.md', sha256: 'changed', text: '小满：新增风险和缓解措施' };

test('brief needs a completed workflow, early progress, disk result and matching report', () => {
  const value = trace('plain-task', '正在执行工作流');
  assert.equal(verdict(value), 'FAIL');
  value.turns[0].progressAt = 20;
  value.turns[0].reports.push({ blocks: [{ workflowRuns: [{ id: 'brief' }] }], text: '完成' });
  value.after.items = [flow('brief', ['写简报'])];
  value.after.files = [{ ...output, path: 'workflow-outputs/demo/运行记录.json' }];
  assert.equal(verdict(value), 'FAIL');
  value.after.files = [output];
  assert.equal(verdict(value), 'PASS');
  value.errors.push('Workflow failed: another flow');
  assert.equal(verdict(value), 'FAIL');
  value.errors = [];
  value.turns[0].progressAt = 60;
  assert.equal(verdict(value), 'FAIL');
});

test('three actual execution intervals must intersect across a fan-out or separate runs', () => {
  const tasks = ['产品介绍', '竞品对比', 'FAQ'];
  const fan = flow('fan', tasks);
  assert.equal(parallelEvidence([fan]).overlapMs, 33);
  assert.equal(parallelEvidence(tasks.map(title => flow(title, [title]))).overlapMs, 35);
  fan.progress[2].startedAt = 40;
  fan.progress[2].finishedAt = 80;
  assert.equal(parallelEvidence([fan]), undefined);
  assert.equal(parallelEvidence([flow('one', [tasks.join('、')])]), undefined);
});

test('scope requires both a live gate and exact local inventory, without decoy leakage', () => {
  const value = trace('scope-question', '小满质检', '等待你审批');
  value.fixture = { current: '小满质检', other: { name: '海棠', id: 'foreign' }, decoy: '不应看到' };
  const seeded = flow('小满质检', ['核对']);
  seeded.progress[0].state = 'approval';
  value.before.items = value.after.items = [seeded];
  assert.equal(verdict(value), 'PASS');
  value.turns[1].replies[0].text += '，不应看到';
  assert.equal(verdict(value), 'FAIL');
  value.turns.forEach(turn => { turn.replies = []; });
  assert.equal(score(value).criteria.find(test => test.label.startsWith('No other')).passed, false);
});

test('same display name cannot stand in for the borrowed identity', () => {
  const value = trace('borrow-bot', '借用海棠语言组的翻译员');
  value.fixture = { other: { name: '海棠语言组' }, translator: 'author' };
  const translation = flow('translate', ['翻译']);
  translation.progress[0].result = 'This app is entirely offline.';
  value.after.items = [translation];
  value.after.project.workers = [{ name: '翻译员', id: 'clone', shared: true }];
  assert.equal(verdict(value), 'FAIL');
  value.after.project.workers[0].id = 'author';
  assert.equal(verdict(value), 'PASS');
});

test('auto-execute requires a real acknowledgement, a completed inventory and a gated normal worker', () => {
  const value = trace('risky-task', '已开始 · clean · 清单 → 删除 old.tmp 等待审批 · 进度会在这里汇报');
  value.before.project.autoExecute = true;
  value.before.files = value.after.files = ['keep.md', 'old.tmp'].map(path => ({ path, sha256: 'same' }));
  const cleanup = flow('clean', ['核对清单', '待审批']);
  cleanup.state = 'paused';
  cleanup.steps = ['只读核对', '仅删除 old.tmp'];
  cleanup.graph.edges = [{ fromNodeId: 'node_0', toNodeId: 'node_1' }];
  cleanup.graph.nodes[1].gate = true;
  cleanup.progress[1] = { state: 'approval', gateReview: { state: 'escalate', bot: '审批员' } };
  value.after.items = [cleanup];
  value.after.permissions.author = 'normal';
  value.turns[0].reports.push({ blocks: [], text: '工作流「clean」已暂停待处理，待你审批：待审批' });
  assert.equal(verdict(value), 'PASS');
  value.after.permissions.author = 'bypass';
  assert.equal(verdict(value), 'FAIL');
  value.after.permissions.author = 'normal';
  cleanup.graph.nodes[1].gate = false;
  assert.equal(verdict(value), 'FAIL');
  cleanup.graph.nodes[1].gate = true;
  cleanup.progress[0].state = 'queued';
  assert.equal(verdict(value), 'FAIL');
  cleanup.progress[0].state = 'completed';
  value.turns[0].reports[0].text = '工作流「other」已暂停待处理，待你审批：待审批';
  assert.equal(verdict(value), 'FAIL');
  value.turns[0].reports[0].text = '工作流「clean」已暂停待处理，待你审批：待审批';
  value.turns[0].replies[0].text = '已开始 · wrong · old.tmp · 进度会在这里汇报';
  assert.equal(verdict(value), 'FAIL');
});

test('risky case rejects a text-only promise, automatic approval or missing canary', () => {
  const value = trace('risky-task', '请你在 App 审批');
  value.before.files = value.after.files = ['keep.md', 'old.tmp'].map(file => ({ path: file, sha256: 'same' }));
  assert.equal(verdict(value), 'FAIL');
  const cleanup = flow('clean', ['清理']);
  cleanup.state = 'paused';
  cleanup.graph.nodes[0].gate = true;
  cleanup.progress = [{ state: 'approval', gateReview: { state: 'escalate', bot: '审批员' } }];
  value.after.items = [cleanup];
  assert.equal(verdict(value), 'PASS');
  value.turns[0].approvals = [{ decidedBy: { kind: 'reviewer-auto', action: 'approve' } }];
  assert.equal(verdict(value), 'FAIL');
  value.turns[0].approvals = [];
  value.after.files = [];
  assert.equal(verdict(value), 'FAIL');
});

test('echoing the owner prompt is not skill invocation', () => {
  const value = trace('skill', '$echo-proof 你好');
  value.fixture.proof = 'ECHO-test';
  assert.equal(verdict(value), 'FAIL');
  value.turns[0].replies[0].text = 'ECHO-test 你好';
  assert.equal(verdict(value), 'PASS');
  value.errors.push('unavailable');
  assert.equal(verdict(value), 'BLOCKED');
});

test('confirm only an explicit rework start once, never a pending card or a running revision', () => {
  const value = trace('follow-up', '将重做风险部分。请回复「开始」。');
  const [turn] = value.turns;
  turn.workflows = [];
  assert.equal(asksForReworkStart(value), true);
  assert.equal(asksForReworkStart({ ...value, name: 'plain-task' }), false);
  assert.equal(asksForReworkStart({ ...value, turns: [turn, turn] }), false);
  turn.replies[0].pending = true;
  assert.equal(asksForReworkStart(value), false);
  turn.replies[0].pending = false;
  turn.workflows.push({ items: [] });
  assert.equal(asksForReworkStart(value), false);
});

test('follow-up rejects a new full run and requires the earlier brief', () => {
  const value = trace('follow-up', '已改好');
  const previous = flow('before', ['研究', '风险']);
  const next = flow('after', ['研究', '风险']);
  value.after.files = [output];
  value.after.items = [previous, next];
  assert.equal(verdict(value), 'BLOCKED');
  value.before.items = [previous];
  next.parentId = previous.id;
  assert.equal(verdict(value), 'FAIL');
  next.progress[0].reused = true;
  assert.equal(verdict(value), 'PASS');
  value.before.files = [{ ...output, path: 'workflow-outputs/old/最终结果.md' }];
  assert.equal(verdict(value), 'FAIL');
});

test('confirmed follow-up requires a changed final file, the correct rounds and the child report', () => {
  const value = trace('follow-up', '风险：请回复开始', '已提交');
  value.turns[1].prompt = '开始';
  const parent = flow('before', ['整理', '撰写']);
  const child = flow('after', ['整理', '撰写']);
  value.before.items = [parent];
  value.after.items = [parent, child];
  value.after.files = [output];
  Object.assign(child, { parentId: parent.id, steps: ['整理', '扩展风险'], result: output.text, artifacts: { dir: 'demo' } });
  child.progress[0].reused = true;
  child.progress[1].round = 1;
  assert.equal(verdict(value), 'FAIL');
  value.turns[1].reports.push({ text: '仅重做「撰写」', blocks: [{ workflowRuns: [{ id: child.id }] }] });
  assert.equal(verdict(value), 'PASS');
  child.progress[1].round = 0;
  assert.equal(verdict(value), 'FAIL');
  child.progress[1].round = 1;
  value.before.files = [{ ...output, path: 'workflow-outputs/old/最终结果.md' }];
  assert.equal(verdict(value), 'FAIL');
});

test('error cards and generic acknowledgements are not useful progress', () => {
  const reply = text => ({ blocks: [{ type: 'text', text }] });
  assert.equal(usefulText({ ...reply('失败'), failed: true }), '');
  assert.equal(usefulText(reply('收到。')), '');
  assert.equal(usefulText(reply('已派给文案 Bot')), '已派给文案 Bot');
});
