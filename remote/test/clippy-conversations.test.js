'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openVault } = require('../server/vault/database');
const { createResearch } = require('../server/research/service');
const { createClippyConversations, isConversationId } = require('../server/research/clippy-conversations');
const { isFollowUpQuestion, buildRetrievalQuery, runClippyOmni } = require('../server/research/clippy-omni');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ame-clippy-conv-test-'));

function modelReply(extra = {}) {
  return {
    mood: 'explain', headline: '结论', answer: '回答', key_results: [], locations: [],
    evidence_refs: [], paper_refs: [], item_refs: [], actions: [], follow_ups: [], ...extra,
  };
}

async function startServer(research) {
  const json = (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', reject);
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!(await research.handle(req, res, url, { ok: true }, json, readBody))) json(res, 404, { ok: false });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    post: async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json(),
    get: async (p) => (await fetch(base + p)).json(),
    close: () => new Promise((r) => server.close(r)),
  };
}

test('follow-up detection: short or anaphoric questions merge the previous question for retrieval', () => {
  assert.equal(isFollowUpQuestion('那 dell211 上呢？'), true);
  assert.equal(isFollowUpQuestion('它的残差收敛到多少'), true);
  assert.equal(isFollowUpQuestion('上面那个方案在 4090 上的耗时是多少，和 CPU 相比快多少倍'), true);
  assert.equal(isFollowUpQuestion('查一下全量 npz 落盘和表面电流存储是在哪台电脑哪个分支做的'), false);

  const hist = [{ q: 'dell97 上 MoM 求解器的迭代残差', a: '...' }];
  const f = buildRetrievalQuery('那 dell211 呢', hist);
  assert.equal(f.followUp, true);
  assert.match(f.rq, /MoM/);
  assert.equal(f.tokens[0], 'dell211', 'current-question tokens stay first');
  assert.ok(f.tokens.includes('MoM') && f.tokens.includes('dell97'));

  const g = buildRetrievalQuery('查一下全量 npz 落盘和表面电流存储是在哪台电脑哪个分支做的', hist);
  assert.equal(g.followUp, false);
  assert.ok(!g.tokens.includes('MoM'));
  assert.equal(buildRetrievalQuery('它呢', []).followUp, false, 'no history -> no merge');
});

test('follow-up carries previous citations into the pools and maps them back to cards', async () => {
  let prompt = '';
  const history = [{
    q: '文献里 PO 阴影边界的误差指标',
    a: '结论 回答',
    cited: {
      evidence: [{ event_id: 'ev-42', machine: 'dell97', cwd: '/w/po', session: 's1', quote: '阴影边界误差 0.8 dB' }],
      papers: [{ zoteroKey: 'ZK1', citekey: 'smith2020', title: 'PO shadow boundary', page: 7, note: 'Table 2 误差' }],
      refs: [{ kind: 'mail', id: 'm-9', title: '审稿意见', date: '2026-11-20', snippet: '补充阴影边界对比' }],
    },
  }];
  const item = await runClippyOmni({
    question: '那它在第几页给出的？',
    scope: 'omni',
    history,
    db: null,
    review: { catalog: () => [] },
    getOverview: () => null,
    listDirs: () => [],
    invokeModel: async (args) => { prompt = args.prompt; return modelReply({ evidence_refs: ['E1'], paper_refs: [{ ref: 'P1', page: 7, note: 'p7' }], item_refs: [{ ref: 'R1', note: '' }] }); },
  });
  assert.match(prompt, /当前问题是对上一轮的追问/);
  assert.match(prompt, /文献里 PO 阴影边界的误差指标/);
  assert.match(prompt, /阴影边界误差 0\.8 dB/);
  assert.match(prompt, /\[上一轮引用\] Table 2 误差/);
  assert.equal(item.evidence[0].event_id, 'ev-42');
  assert.equal(item.papers[0].zoteroKey, 'ZK1');
  assert.equal(item.papers[0].page, 7);
  assert.equal(item.refs[0].id, 'm-9');

  // A self-contained new topic does not pull in old citations.
  await runClippyOmni({
    question: '汇总最近一周工作日报里的核心进展与尚未闭环的遗留事项',
    scope: 'omni', history, db: null, review: { catalog: () => [] }, getOverview: () => null, listDirs: () => [],
    invokeModel: async (args) => { prompt = args.prompt; return modelReply(); },
  });
  assert.doesNotMatch(prompt, /追问/);
  assert.doesNotMatch(prompt, /0\.8 dB/);
});

test('store: create, append, list by project, cap turns, prune, reject bad ids', () => {
  const dir = tmp();
  let t = 1000;
  const store = createClippyConversations({ dir, maxConversations: 3, maxTurns: 4, now: () => ++t });
  try {
    const a = store.appendTurn('', { q: '第一问 '.repeat(20), project: 'p1', scope: 'project', item: modelReply({ litEvidence: new Array(20).fill({ x: 1 }) }) });
    assert.ok(isConversationId(a.id));
    assert.ok(a.title.length <= 40);
    assert.equal(a.turns[0].item.litEvidence.length, 6, 'litEvidence trimmed');
    for (let i = 0; i < 5; i++) store.appendTurn(a.id, { q: 'q' + i, project: 'p1', scope: 'project', item: modelReply() });
    assert.equal(store.get(a.id).turns.length, 4, 'turns capped');
    const b = store.appendTurn('', { q: 'omni 问', item: modelReply() });
    assert.deepEqual(store.list({ project: 'p1' }).map((s) => s.id), [a.id]);
    assert.deepEqual(store.list({ project: '' }).map((s) => s.id), [b.id]);
    assert.equal(store.list().length, 2);
    const hist = store.historyFor(store.get(a.id), 2);
    assert.equal(hist.length, 2);
    assert.deepEqual(Object.keys(hist[0]).sort(), ['a', 'cited', 'q']);

    store.appendTurn('', { q: 'c', item: modelReply() });
    store.appendTurn('', { q: 'd', item: modelReply() });
    assert.equal(store.list({ limit: 50 }).length, 3, 'oldest pruned beyond maxConversations');
    assert.equal(store.get(a.id), null, 'least recently updated conversation was pruned');

    assert.equal(store.get('../../etc/passwd'), null);
    assert.equal(store.remove('..\\x'), false);
    // A fresh instance rebuilds the index from disk.
    const again = createClippyConversations({ dir });
    assert.equal(again.list().length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP: conversationId continues server-side history, survives restart, lists and deletes', async () => {
  const dir = tmp();
  const vault = openVault(dir);
  const prompts = [];
  const mk = () => createResearch({
    vault, control: true, listProjects: () => [], getProject: () => null,
    assistantCall: async ({ prompt }) => { prompts.push(prompt); return modelReply({ headline: '第' + prompts.length + '轮结论' }); },
  });
  let research = mk();
  let srv = await startServer(research);
  try {
    const r1 = await srv.post('/api/research/assistant', { scope: 'omni', question: 'dell97 上 MoM 求解器的迭代残差是多少' });
    assert.equal(r1.ok, true);
    const id = r1.conversation.id;
    assert.ok(isConversationId(id));
    assert.equal(r1.conversation.turns, 1);
    assert.doesNotMatch(prompts[0], /最近对话上下文/);

    // Client sends only the id; the server rebuilds history from storage.
    const r2 = await srv.post('/api/research/assistant', { scope: 'omni', question: '那 dell211 呢', conversationId: id });
    assert.equal(r2.conversation.id, id);
    assert.equal(r2.conversation.turns, 2);
    assert.match(prompts[1], /最近对话上下文[\s\S]*MoM 求解器的迭代残差[\s\S]*第1轮结论/);
    assert.match(prompts[1], /当前问题是对上一轮的追问/);

    // Unknown / deleted id starts a fresh conversation instead of failing.
    const r3 = await srv.post('/api/research/assistant', { scope: 'omni', question: '全新话题', conversationId: 'cdoesnotexist01' });
    assert.notEqual(r3.conversation.id, id);
    assert.equal(r3.conversation.turns, 1);

    // Restart: a new service instance on the same data dir still has both conversations.
    await srv.close(); research.close();
    research = mk(); srv = await startServer(research);
    const list = await srv.get('/api/research/assistant/conversations?limit=10');
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0].id, r3.conversation.id, 'most recently updated first');
    const one = await srv.get('/api/research/assistant/conversation?id=' + id);
    assert.equal(one.item.turns.length, 2);
    assert.equal(one.item.turns[1].item.headline, '第2轮结论');
    assert.equal((await srv.get('/api/research/assistant/conversations?project=nope')).items.length, 0);

    assert.equal((await srv.post('/api/research/assistant/conversation/delete', { id })).ok, true);
    assert.equal((await srv.get('/api/research/assistant/conversation?id=' + id)).ok, false);
    assert.equal((await srv.post('/api/research/assistant/conversation/delete', { id: '../x' })).ok, false);
    assert.ok(fs.existsSync(path.join(dir, 'clippy-conversations')));
  } finally {
    await srv.close();
    research.close();
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
