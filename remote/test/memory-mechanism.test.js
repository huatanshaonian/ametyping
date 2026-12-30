'use strict';
// Memory mechanism hardening (2026-12-28): full-library monthly batches with duplicate clustering, sweep lineage,
// tier demotion, flag -> queued revision, search relevance/collapse, project-scoped briefs, propose `updates`
// and similarity hints, cross-reference resolution, and separate retro briefs.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createReview } = require('../server/vault/review');
const { createTools } = require('../server/vault/mcp');
const { retroMeshProject } = require('../server/vault/auto-brief');

// Topic vectors keyed by a marker word in the text; texts without a marker get no vector.
const TOPICS = { colab: [1, 0, 0, 0], dell97: [0, 1, 0, 0], fdtd: [0.6, 0, 0.8, 0], misc: [0, 0, 0, 1] };
const vecFor = (text) => {
  const t = String(text || '').toLowerCase();
  for (const [k, v] of Object.entries(TOPICS)) if (t.includes(k)) return v;
  return null;
};
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

function fakeEmbed(memory) {
  const textOf = (kind, key) => {
    if (kind === 'memory') { const m = memory.list().find((x) => x.id === key); return m ? m.name + '\n' + m.body : ''; }
    const [machine, p] = key.split('\0'); const o = memory.readObserved(machine, p); return o ? o.body : '';
  };
  return {
    similarMemoryPairs(items, { threshold = 0.85 } = {}) {
      const vecs = items.map((it) => vecFor(textOf(it.kind, it.key)));
      const pairs = [];
      for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
        if (!vecs[i] || !vecs[j]) continue;
        const s = dot(vecs[i], vecs[j]);
        if (s >= threshold) pairs.push({ left: items[i].label, right: items[j].label, score: s });
      }
      return pairs.sort((a, b) => b.score - a.score);
    },
    search: {
      async queryMemories(q, { topK = 8 } = {}) {
        const qv = vecFor(q);
        if (!qv) return { ok: true, items: [] };
        const items = memory.list().filter((m) => m.enabled).map((m) => ({ key: m.id, score: vecFor(m.name + '\n' + m.body) ? dot(qv, vecFor(m.name + '\n' + m.body)) : 0 }))
          .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, topK);
        return { ok: true, items };
      },
    },
  };
}

function setup({ ask = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mem-mech-'));
  const vault = openVault(dir);
  const memory = createMemory(vault);
  const embed = fakeEmbed(memory);
  const review = createReview({ vault, memory, ask, machines: () => ['box'], getEmbed: () => embed, model: () => ({ model: 'fixture' }) });
  return { dir, vault, memory, embed, review, close() { review.close(); vault.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const itemsOf = (prompt) => JSON.parse(prompt.slice(prompt.lastIndexOf('记忆数据：') + 5));

describe('memory mechanism hardening', () => {
  it('monthlyReview covers every memory in batches and keeps cross-scope duplicates in one batch', async () => {
    const prompts = [];
    const f = setup({ ask: async (prompt) => { prompts.push(prompt); return { summary: 'ok', groups: [] }; } });
    try {
      f.memory.project({ id: 'cem', name: 'CEM', paths: [] });
      // 'global' sorts first, 'project' last: the old code reviewed only the first 100 rows and never saw these.
      const dupA = f.memory.save({ scope: 'global', owner: '', name: 'a-colab 额度', body: 'colab 余额说明' });
      for (let i = 0; i < 120; i++) f.memory.save({ scope: 'machine', owner: 'box', name: `m-${String(i).padStart(3, '0')}`, body: 'misc 条目 ' + i });
      const dupB = f.memory.save({ scope: 'project', owner: 'cem', name: 'z-colab 跑 MoM', body: 'colab 性能未实测' });
      const dupC = f.memory.save({ scope: 'project', owner: 'cem', name: 'z-colab 跑 MoM 2', body: 'colab 性能结论边界' });
      for (let i = 0; i < 60; i++) f.memory.save({ scope: 'project', owner: 'cem', name: `p-${i}`, body: 'cem 规则 ' + i });

      const res = await f.review.monthlyReview({ force: true, batchItems: 100 });
      const seen = new Set(prompts.flatMap((p) => itemsOf(p).map((x) => x.ref.id)));
      const enabled = f.memory.list().filter((m) => m.enabled);
      assert.equal(seen.size, enabled.length, 'every enabled memory reviewed');
      assert.equal(res.reviewed, enabled.length);
      assert.ok(res.batches >= 2);
      const batchOf = (id) => prompts.findIndex((p) => itemsOf(p).some((x) => x.ref.id === id));
      assert.equal(batchOf(dupA.id), batchOf(dupB.id));
      assert.equal(batchOf(dupA.id), batchOf(dupC.id));
      assert.match(prompts[batchOf(dupA.id)], /向量预筛/);
      assert.match(prompts[0], /category="tier"/);
      // Items expose shortId for [8位ID] references.
      assert.ok(itemsOf(prompts[0]).every((x) => /^[0-9a-f]{8}$/.test(x.shortId)));
    } finally { f.close(); }
  });

  it('monthly sweep follows remainingId lineage so every approvable group is auto-applied', async () => {
    const f = setup({
      ask: async (prompt, schema, purpose) => {
        if (purpose === 'memoryApprove') return { approve: true, risk: 'low', note: 'ok' };
        const items = itemsOf(prompt);
        const lab = (n) => items.find((x) => x.name === n).label;
        return { summary: '体检', groups: [
          { title: '降级 A', reason: '实测数据', category: 'tier', operations: [{ action: 'update', target: lab('rule-a'), scope: 'global', owner: '', tier: 'wiki', name: 'rule-a', body: 'A 实测 1.5 dB' }] },
          { title: '润色 B', reason: '表达', category: 'expression', operations: [{ action: 'update', target: lab('rule-b'), scope: 'global', owner: '', name: 'rule-b', body: 'B 新表述' }] },
          { title: '润色 C', reason: '表达', category: 'expression', operations: [{ action: 'update', target: lab('rule-c'), scope: 'global', owner: '', name: 'rule-c', body: 'C 新表述' }] },
          { title: '放宽 D', reason: '表达', category: 'expression', operations: [{ action: 'update', target: lab('rule-d'), scope: 'global', owner: '', name: 'rule-d', body: 'D 需要时先问' }] },
        ] };
      },
    });
    try {
      // rule-a is an L0 rule demoted unchanged (allowed); b/c are wiki polish (allowed); d rewrites an L0 rule (held).
      f.memory.save({ scope: 'global', owner: '', name: 'rule-a', body: 'A 实测 1.5 dB', tier: 'rule' });
      for (const n of ['rule-b', 'rule-c']) f.memory.save({ scope: 'global', owner: '', name: n, body: n + ' 旧', tier: 'wiki' });
      f.memory.save({ scope: 'global', owner: '', name: 'rule-d', body: 'D 任何时候都不要碰', tier: 'rule' });
      f.review.setAutoApproveEnabled(true);
      const res = await f.review.monthlyReview({ force: true });
      assert.equal(res.autoApplied, 3);
      assert.equal(res.pendingManual, 1);
      const byName = Object.fromEntries(f.memory.list().map((m) => [m.name, m]));
      assert.equal(byName['rule-a'].tier, 'wiki');
      assert.equal(byName['rule-b'].body, 'B 新表述');
      assert.equal(byName['rule-c'].body, 'C 新表述');
      assert.equal(byName['rule-d'].body, 'D 任何时候都不要碰');
    } finally { f.close(); }
  });

  it('checks are incremental: failed batches are split and retried, then only unreviewed, changed or un-pending memories run', async () => {
    let fail = 'big';
    const sizes = [];
    const seen = [];
    const f = setup({ ask: async (prompt) => {
      const items = itemsOf(prompt);
      sizes.push(items.length);
      if (fail === 'big' && items.length > 15) throw Error('socket hang up');
      if (fail === 'half' && items.some((x) => x.name === 'm-00')) throw Error('Magpie 请求失败');
      seen.push(...items.map((x) => x.name));
      const lab = (n) => (items.find((x) => x.name === n) || {}).label;
      return { summary: 'ok', groups: lab('m-05') && fail === 'none-1' ? [{ title: 't', reason: 'r', category: 'expression', operations: [{ action: 'update', target: lab('m-05'), scope: 'global', owner: '', name: 'm-05', body: 'm-05 new' }] }] : [] };
    } });
    try {
      // bodies without a topic word: no vectors, so no duplicate clusters pull in extra context
      for (let i = 0; i < 24; i++) f.memory.save({ scope: 'global', owner: '', name: `m-${String(i).padStart(2, '0')}`, body: '记录 ' + i, tier: 'wiki' });
      // 1) a 24-item batch fails, is split 12/12 and both halves succeed; the failure is marked superseded
      const r1 = await f.review.monthlyReview({ force: true });
      assert.deepEqual(sizes, [24, 12, 12]);
      assert.equal(r1.failedBatches, 0);
      assert.equal(r1.reviewed, 24);
      const st = () => f.vault.db.prepare("SELECT status,count(*) n FROM memory_reviews WHERE kind='monthly' GROUP BY status").all();
      assert.ok(!st().some((x) => x.status === 'failed'));

      // 2) nothing changed: nothing to review, no model call
      sizes.length = 0;
      const r2 = await f.review.monthlyReview({ force: true });
      assert.equal(r2.reason, 'nothing-to-review');
      assert.equal(r2.skippedReviewed, 24);
      assert.equal(sizes.length, 0);

      // 3) two edited memories are reviewed again; one of them gets a pending proposal
      for (const n of ['m-05', 'm-07']) { const m = f.memory.list().find((x) => x.name === n); f.memory.save({ ...m, body: m.body + ' edited' }); }
      fail = 'none-1'; seen.length = 0;
      const r3 = await f.review.monthlyReview({ force: true });
      assert.deepEqual(seen.sort(), ['m-05', 'm-07']);
      assert.equal(r3.pendingManual, 1);

      // 4) m-07 edited again, m-05 edited and still pending -> only m-07 runs; full=true also skips the pending one
      const m7 = f.memory.list().find((x) => x.name === 'm-07'); f.memory.save({ ...m7, body: m7.body + ' again' });
      fail = 'none'; seen.length = 0;
      const r4 = await f.review.monthlyReview({ force: true });
      assert.deepEqual(seen, ['m-07']);
      assert.equal(r4.skippedPending, 1);
      seen.length = 0;
      const r5 = await f.review.monthlyReview({ force: true, full: true });
      assert.equal(seen.length, 23);
      assert.ok(!seen.includes('m-05'));
      assert.equal(r5.skippedPending, 1);

      // 5) a batch that still fails after splitting is simply picked up by the next check
      for (let i = 0; i < 24; i++) { const m = f.memory.list().find((x) => x.name === `m-${String(i).padStart(2, '0')}`); if (m.name !== 'm-05') f.memory.save({ ...m, body: m.body + ' v' }); }
      fail = 'half'; seen.length = 0;
      const r6 = await f.review.monthlyReview({ force: true });
      assert.equal(r6.failedBatches, 1);
      fail = 'none'; seen.length = 0;
      const r7 = await f.review.monthlyReview({ force: true });
      assert.ok(seen.includes('m-00'));
      assert.ok(seen.length < 23, 'the half that succeeded is not reviewed again');
    } finally { f.close(); }
  });

  it('a duplicate merge may disable or rewrite rules only when no fact is lost', () => {
    const f = setup();
    try {
      const keep = f.memory.save({ scope: 'project', owner: 'cem', name: 'keep', tier: 'rule', body: 'dell97 用 `git fetch origin`，2026-12-14 起经 192.168.114.1:7890' });
      const drop = f.memory.save({ scope: 'project', owner: 'cem', name: 'drop', tier: 'rule', body: 'dell97 拉代码：`git fetch origin` 后 merge --ff-only（2026-12-14）' });
      const before = (m) => ({ id: m.id, tier: 'rule', scope: m.scope, stale: false, currentRev: m.revision, currentBody: m.body });
      const group = (mergedBody) => ({ category: 'duplicate', stale: false, rebasing: false, operations: [
        { action: 'update', scope: 'project', owner: 'cem', name: 'keep', body: mergedBody, before: before(keep) },
        { action: 'disable', scope: 'project', owner: 'cem', name: 'drop', body: drop.body, before: before(drop) },
      ] });
      f.memory.project({ id: 'cem', name: 'CEM', paths: [] });
      assert.equal(f.review.isLowRiskCandidate(group('dell97 用 `git fetch origin` 后 merge --ff-only，2026-12-14 起经 192.168.114.1:7890')), true);
      // the merged text drops the disabled entry's command -> held
      assert.equal(f.review.isLowRiskCandidate(group('dell97 用 `git fetch origin`，2026-12-14 起经代理')), false);
      // a non-duplicate rewrite of a rule is still human-only
      assert.equal(f.review.isLowRiskCandidate({ ...group('x'), category: 'expression', operations: [group('x').operations[0]] }), false);
    } finally { f.close(); }
  });

  it('tier proposals may only demote to wiki', () => {
    const f = setup();
    try {
      const m = f.memory.save({ scope: 'global', owner: '', name: 'x', body: 'x', tier: 'wiki' });
      const before = { id: m.id, tier: 'wiki', scope: 'global', stale: false, currentRev: 1 };
      const base = { category: 'tier', stale: false, rebasing: false };
      assert.equal(f.review.isLowRiskCandidate({ ...base, operations: [{ action: 'update', tier: 'wiki', scope: 'global', owner: '', name: 'x', body: 'x', before }] }), true);
      assert.equal(f.review.isLowRiskCandidate({ ...base, operations: [{ action: 'update', tier: 'rule', scope: 'global', owner: '', name: 'x', body: 'x', before }] }), false);
      assert.equal(f.review.isLowRiskCandidate({ ...base, operations: [{ action: 'disable', scope: 'global', owner: '', name: 'x', body: 'x', before }] }), false);
    } finally { f.close(); }
  });

  it('a flag becomes one queued revision, auto-applied when low-risk approval is on', async () => {
    const f = setup({ ask: async (p, s, purpose) => (purpose === 'memoryApprove' ? { approve: true, risk: 'low', note: 'ok' } : { body: '起草稿', note: '' }) });
    try {
      const m = f.memory.save({ scope: 'global', owner: '', name: 'Colab 额度', body: '余额 200 CCU', tier: 'wiki' });
      f.memory.flag(m.id, { reason: '12-25 实测 2139.37 CCU', suggestedFix: '余额 2139.37 CCU（12-25）' });
      const q1 = await f.review.queueSuspectFix({ id: m.id, autoApprove: false });
      assert.ok(q1.reviewId);
      assert.equal(q1.drafted, false);
      const again = await f.review.queueSuspectFix({ id: m.id });
      assert.equal(again.reason, 'pending');
      const p = f.review.listPendingProposals().proposals.find((x) => x.reviewId === q1.reviewId);
      assert.equal(p.category, 'outdated');
      assert.match(p.reason, /2139\.37/);

      // Second memory, auto-approve on: applied and the flag is cleared by the body change.
      const n = f.memory.save({ scope: 'global', owner: '', name: 'dell97 代理', body: '旧代理 10810', tier: 'wiki' });
      f.memory.flag(n.id, { reason: '已改用 7890' });
      f.review.setAutoApproveEnabled(true);
      const q2 = await f.review.queueSuspectFix({ id: n.id });
      assert.equal(q2.drafted, true);
      assert.equal(q2.autoApproved, true);
      const cur = f.memory.list().find((x) => x.id === n.id);
      assert.equal(cur.body, '起草稿');
      assert.equal(cur.suspect, 0);
    } finally { f.close(); }
  });

  it('autoReview puts the propose target and semantic neighbours into the snapshot even beyond the first 100 rows', async () => {
    let sent = '';
    const f = setup({ ask: async (prompt) => { sent = prompt; return { summary: 'ok', groups: [] }; } });
    try {
      f.memory.project({ id: 'cem', name: 'CEM', paths: [] });
      for (let i = 0; i < 130; i++) f.memory.save({ scope: 'global', owner: '', name: `g-${String(i).padStart(3, '0')}`, body: 'misc ' + i });
      const target = f.memory.save({ scope: 'project', owner: 'cem', name: 'z-dell97 拉代码', body: 'dell97 git fetch 流程' });
      const tools = createTools({ vault: f.vault, memory: f.memory, getEmbed: () => f.embed });
      const prop = await tools.call('memory_propose', { scope: 'project', owner: 'cem', kind: 'procedure', title: 'dell97 补充', body: 'dell97 gh 鉴权后再 fetch', updates: target.id.slice(0, 8) });
      assert.equal(prop.updates, target.id);
      await f.review.autoReview();
      const ids = itemsOf(sent).filter((x) => x.kind === 'memory').map((x) => x.ref.id);
      assert.ok(ids.includes(target.id));
      assert.match(sent, /建议更新：/);
    } finally { f.close(); }
  });

  it('memory_propose reports similar existing memories; memory_get resolves references', async () => {
    const f = setup();
    try {
      const a = f.memory.save({ scope: 'global', owner: '', name: 'Colab 赠送额度与账号资格', body: 'colab 余额' });
      const b = f.memory.save({ scope: 'project', owner: 'cem', name: 'Colab 跑 MoM', body: `colab 性能。额度见「Colab 赠送额度与账号资格」，CLI 见 [${'0'.repeat(8)}]` });
      const tools = createTools({ vault: f.vault, memory: f.memory, getEmbed: () => f.embed });
      const prop = await tools.call('memory_propose', { scope: 'global', kind: 'fact', title: 'Colab 新余额', body: 'colab 现在 2139 CCU' });
      assert.ok(prop.similarExisting.some((x) => x.id === a.id));
      assert.match(prop.hint, /updates/);
      const obs = f.memory.readObserved('mcp', prop.path);
      assert.match(obs.body, /相似已有记忆：\[/);
      const got = await tools.call('memory_get', { id: b.id });
      assert.deepEqual(got.refs.map((r) => r.id), [a.id]);
    } finally { f.close(); }
  });

  it('memory_search marks relevance, explains empty results, collapses near-duplicates and supports summary', async () => {
    const f = setup();
    try {
      const long = 'colab 额度 '.repeat(100);
      f.memory.save({ scope: 'global', owner: '', name: 'Colab 额度', body: long });
      f.memory.save({ scope: 'project', owner: 'cem', name: 'Colab MoM 1', body: 'colab 性能未实测' });
      f.memory.save({ scope: 'project', owner: 'cem', name: 'Colab MoM 2', body: 'colab 性能边界' });
      f.memory.save({ scope: 'global', owner: '', name: 'dell97 代理', body: 'dell97 走 7890' });
      const tools = createTools({ vault: f.vault, memory: f.memory, getEmbed: () => f.embed });

      const s1 = await tools.call('memory_search', { query: 'colab', summary: true });
      assert.equal(s1.items.length, 1);
      assert.equal(s1.items[0].similar.length, 2);
      assert.equal(s1.items[0].relevance, 'strong');
      assert.ok(s1.items[0].body.length < 300);

      // fdtd scores 0.6 against colab entries: only weak hits, with a note.
      const s2 = await tools.call('memory_search', { query: 'fdtd 显存' });
      assert.equal(s2.strongCount, 0);
      assert.match(s2.note, /没有强相关记忆/);
      assert.ok(s2.items.every((x) => x.relevance === 'weak'));
    } finally { f.close(); }
  });

  it('memory_brief with a project hides other projects\' retros behind otherBriefs; retros never overwrite the project brief', async () => {
    const f = setup();
    try {
      f.memory.project({ id: 'cem', name: 'CEM', mesh: 'proj_cem', paths: [] });
      f.memory.upsertBrief({ scope: 'global', owner: '', name: '近期态势简报', body: '全局' });
      f.memory.upsertBrief({ scope: 'global', owner: '', name: '协同项目复盘 · 闪窗排查', body: '无关' });
      f.memory.upsertBrief({ scope: 'project', owner: 'cem', name: '项目态势简报', body: '夜间滚动简报' });
      await retroMeshProject({ memory: f.memory, project: { id: 'proj_cem', name: 'VVD 收尾' }, ask: null, boardEntries: [{ seq: 1, text: '[done] 结论' }] });
      const proj = f.memory.list().find((m) => m.scope === 'project' && m.name === '项目态势简报');
      assert.equal(proj.body, '夜间滚动简报');
      assert.ok(f.memory.list().some((m) => m.scope === 'project' && m.name === '协同项目复盘 · VVD 收尾'));

      const tools = createTools({ vault: f.vault, memory: f.memory });
      const b = await tools.call('memory_brief', { project: 'cem' });
      assert.deepEqual(b.items.map((x) => x.name), ['项目态势简报', '协同项目复盘 · VVD 收尾', '近期态势简报']);
      assert.deepEqual(b.otherBriefs.map((x) => x.name), ['协同项目复盘 · 闪窗排查']);
      const g = await tools.call('memory_brief', {});
      assert.ok(g.items.some((x) => x.name === '协同项目复盘 · 闪窗排查'));
    } finally { f.close(); }
  });

  it('textHas normalizes Windows backslashes and backticks; lossless rule edits (ref-only, split, demote-edit, outdated, verify) reach approver while lossy/semantic edits stay blocked', () => {
    const f = setup();
    try {
      f.memory.project({ id: 'cem', name: 'CEM', paths: [] });
      const refTarget = f.memory.save({ scope: 'global', owner: '', name: '目标引用规则', body: '参考规则正文', tier: 'rule' });
      const refShort = refTarget.id.slice(0, 8);

      // 1) Backslash & backtick normalization in duplicate merge
      const mWin = f.memory.save({ scope: 'project', owner: 'cem', name: 'win', tier: 'rule', body: '路径 `C:\\Users\\dell\\datacat` 与 `nvidia-smi --query-gpu=pci.bus_id`' });
      const mDrop = f.memory.save({ scope: 'project', owner: 'cem', name: 'drop', tier: 'rule', body: '旧条 `nvidia-smi --query-gpu=pci.bus_id`' });
      const before = (m) => ({ id: m.id, tier: m.tier, scope: m.scope, owner: m.owner, stale: false, currentRev: m.revision, currentBody: m.body });
      assert.equal(f.review.isLowRiskCandidate({
        category: 'duplicate', stale: false, rebasing: false,
        operations: [
          { action: 'update', scope: 'project', owner: 'cem', name: 'win', body: '路径 `C:\\Users\\dell\\datacat` 与 nvidia-smi `--query-gpu=pci.bus_id`', before: before(mWin) },
          { action: 'disable', scope: 'project', owner: 'cem', name: 'drop', body: mDrop.body, before: before(mDrop) },
        ],
      }), true);
      // Source-append duplicate (update only, no disable) passes if lossless, fails if dropping facts
      assert.equal(f.review.isLowRiskCandidate({
        category: 'duplicate', stale: false, rebasing: false,
        operations: [{ action: 'update', scope: 'project', owner: 'cem', name: 'win', body: mWin.body + '\n新增补充。', before: before(mWin) }],
      }), true);
      assert.equal(f.review.isLowRiskCandidate({
        category: 'duplicate', stale: false, rebasing: false,
        operations: [{ action: 'update', scope: 'project', owner: 'cem', name: 'win', body: '删掉了路径', before: before(mWin) }],
      }), false);

      // 2) Ref-only [8-hex] edit on a rule passes; semantic rule rewrite still blocked
      const mRef = f.memory.save({ scope: 'global', owner: '', name: '引用测试', tier: 'rule', body: '做法：执行前见「目标引用规则」。\n禁止跳过检查。' });
      assert.equal(f.review.isLowRiskCandidate({
        category: 'expression', stale: false, rebasing: false,
        operations: [{ action: 'update', scope: 'global', owner: '', name: '引用测试', body: `做法：执行前见「[${refShort}] 目标引用规则」。\n禁止跳过检查。`, before: before(mRef) }],
      }), true);
      assert.equal(f.review.isLowRiskCandidate({
        category: 'expression', stale: false, rebasing: false,
        operations: [{ action: 'update', scope: 'global', owner: '', name: '引用测试', body: `做法：执行前见「[${refShort}] 目标引用规则」。\n偶尔可以跳过检查。`, before: before(mRef) }],
      }), false);

      // 3) Lossless split (rule stays rule + data goes to wiki) passes; dropping facts or creating rule stays blocked
      const mMix = f.memory.save({ scope: 'project', owner: 'cem', name: '混合规则', tier: 'rule', body: '规则：主队列用 16 核。\n实测：2026-12-22 加速 3.45 倍、效率 63%。' });
      assert.equal(f.review.isLowRiskCandidate({
        category: 'split', stale: false, rebasing: false,
        operations: [
          { action: 'update', scope: 'project', owner: 'cem', tier: 'rule', name: '混合规则', body: '规则：主队列用 16 核。', before: before(mMix) },
          { action: 'create', target: '', scope: 'project', owner: 'cem', tier: 'wiki', name: '混合实测', body: '实测：2026-12-22 加速 3.45 倍、效率 63%。' },
        ],
      }), true);
      assert.equal(f.review.isLowRiskCandidate({
        category: 'split', stale: false, rebasing: false,
        operations: [
          { action: 'update', scope: 'project', owner: 'cem', tier: 'rule', name: '混合规则', body: '规则：主队列用 16 核。', before: before(mMix) },
          { action: 'create', target: '', scope: 'project', owner: 'cem', tier: 'wiki', name: '混合实测', body: '实测丢了日期和百分比。' },
        ],
      }), false);
      assert.equal(f.review.isLowRiskCandidate({
        category: 'split', stale: false, rebasing: false,
        operations: [
          { action: 'update', scope: 'project', owner: 'cem', tier: 'wiki', name: '混合规则', body: mMix.body, before: before(mMix) },
          { action: 'create', target: '', scope: 'project', owner: 'cem', tier: 'rule', name: '新建规则', body: '规则：主队列用 16 核。' },
        ],
      }), false);

      // 4) Rule -> wiki demotion with lossless minor edit passes; lossy edit stays blocked
      const mOld = f.memory.save({ scope: 'project', owner: 'cem', name: '一次性记录', tier: 'rule', body: '2026-12-07 作业跑了 397 条，后续待补齐。' });
      assert.equal(f.review.isLowRiskCandidate({
        category: 'tier', stale: false, rebasing: false,
        operations: [{ action: 'update', scope: 'project', owner: 'cem', tier: 'wiki', name: '一次性记录', body: '2026-12-07 作业跑了 397 条，现已完结。', before: before(mOld) }],
      }), true);
      assert.equal(f.review.isLowRiskCandidate({
        category: 'tier', stale: false, rebasing: false,
        operations: [{ action: 'update', scope: 'project', owner: 'cem', tier: 'wiki', name: '一次性记录', body: '已完结。', before: before(mOld) }],
      }), false);

      // 5) Verified (no gates) and lossless outdated updates on a rule pass; gated or lossy stay blocked
      assert.equal(f.review.isLowRiskCandidate({
        kind: 'verify', category: 'outdated', stale: false, rebasing: false, gates: [],
        operations: [{ action: 'update', scope: 'project', owner: 'cem', tier: 'rule', name: '混合规则', body: '规则：主队列用 16 核（已核实）。', before: before(mMix) }],
      }), true);
      assert.equal(f.review.isLowRiskCandidate({
        kind: 'verify', category: 'outdated', stale: false, rebasing: false, gates: ['证据核对未过：1/3'],
        operations: [{ action: 'update', scope: 'project', owner: 'cem', tier: 'rule', name: '混合规则', body: '规则：主队列用 16 核（已核实）。', before: before(mMix) }],
      }), false);
    } finally { f.close(); }
  });

  it('sweepAutoApprove prunes no-op stale proposals, unpacks bundled tier demotions, dedupes overlapping targets, and relatedExistingRefs skips pending targets', async () => {
    const f = setup({
      ask: async (prompt, _schema, purpose) => {
        assert.equal(purpose, 'memoryApprove', 'no-op stale should be resolved without calling rebase model');
        // Reject only the rule-bearing item; approve pure-data items
        if (prompt.includes('带规范条目')) return { approve: false, risk: 'medium', note: '含长期规范不应降级' };
        return { approve: true, risk: 'low', note: '纯数据安全放行' };
      },
    });
    try {
      f.memory.project({ id: 'cem', name: 'CEM', paths: [] });
      const mNoop = f.memory.save({ scope: 'project', owner: 'cem', name: '已降级条目', body: '实测 10 ms', tier: 'rule' });
      const mData1 = f.memory.save({ scope: 'project', owner: 'cem', name: '纯数据条目1', body: '实测 20 ms', tier: 'rule' });
      const mRuleKeep = f.memory.save({ scope: 'project', owner: 'cem', name: '带规范条目', body: '严禁改动此目录', tier: 'rule' });
      const mSplit = f.memory.save({ scope: 'project', owner: 'cem', name: '待拆分条目', body: '规则：用 16 核。\n2026-12-22 加速 3.45 倍。', tier: 'rule' });

      // Queue a no-op proposal (mNoop then becomes wiki independently)
      f.review.manual({
        refs: [{ kind: 'memory', id: mNoop.id, revision: mNoop.revision }],
        groups: [{ title: '旧降级', category: 'tier', reason: 'r', operations: [{ action: 'update', target: 'item1', scope: 'project', owner: 'cem', tier: 'wiki', name: '已降级条目', body: '实测 10 ms' }] }],
      });
      f.memory.save({ ...mNoop, tier: 'wiki' });

      // Queue a bundled multi-op tier demotion (mData1 + mRuleKeep) AND a coarse demotion on mSplit superseded by a split
      f.review.manual({
        refs: [
          { kind: 'memory', id: mData1.id, revision: mData1.revision },
          { kind: 'memory', id: mRuleKeep.id, revision: mRuleKeep.revision },
          { kind: 'memory', id: mSplit.id, revision: mSplit.revision },
        ],
        groups: [
          {
            title: '打包降级', category: 'tier', reason: '批量降级',
            operations: [
              { action: 'update', target: 'item1', scope: 'project', owner: 'cem', tier: 'wiki', name: '纯数据条目1', body: '实测 20 ms' },
              { action: 'update', target: 'item2', scope: 'project', owner: 'cem', tier: 'wiki', name: '带规范条目', body: '严禁改动此目录' },
            ],
          },
          {
            title: '粗暴整条降级待拆分条目', category: 'tier', reason: '整条降级',
            operations: [{ action: 'update', target: 'item3', scope: 'project', owner: 'cem', tier: 'wiki', name: '待拆分条目', body: mSplit.body }],
          },
          {
            title: '精细拆分待拆分条目', category: 'split', reason: '保留规则拆分实测',
            operations: [
              { action: 'update', target: 'item3', scope: 'project', owner: 'cem', tier: 'rule', name: '待拆分条目', body: '规则：用 16 核。' },
              { action: 'create', target: '', scope: 'project', owner: 'cem', tier: 'wiki', name: '待拆分实测', body: '2026-12-22 加速 3.45 倍。' },
            ],
          },
        ],
      });

      // relatedExistingRefs excludes targets that already have fresh pending proposals unless explicitly targeted
      const rel = f.review.relatedExistingRefs([{ machine: 'box', path: '/a', scope: 'project', owner: 'cem', body: '普通新来源' }]);
      assert.ok(!rel.some((r) => r.id === mData1.id));
      const relExplicit = f.review.relatedExistingRefs([{ machine: 'box', path: '/b', scope: 'project', owner: 'cem', body: `建议更新：${mData1.id}` }]);
      assert.ok(relExplicit.some((r) => r.id === mData1.id));

      const sw = await f.review.sweepAutoApprove();
      assert.equal(sw.resolved, 1, 'no-op stale pruned');
      assert.equal(sw.unpacked, 2, '2-op bundled tier group unpacked into 2 single-op groups');
      assert.equal(sw.deduped, 1, 'coarse tier demotion superseded by split deduped');
      assert.equal(sw.approved, 2, 'mData1 unpacked demote + mSplit lossless split both auto-approved');
      assert.equal(sw.kept, 1, 'only mRuleKeep held back by approver');

      const byName = Object.fromEntries(f.memory.list().map((m) => [m.name, m]));
      assert.equal(byName['纯数据条目1'].tier, 'wiki');
      assert.equal(byName['带规范条目'].tier, 'rule');
      assert.equal(byName['待拆分条目'].tier, 'rule');
      assert.equal(byName['待拆分实测'].tier, 'wiki');
      assert.equal(f.review.listPendingProposals().proposals.length, 1);
    } finally { f.close(); }
  });

  it('auto-splits mixed rule->wiki demotions rejected by approver, and rebaseGroup preserves verifyMeta.gates', async () => {
    const f = setup({
      ask: async (prompt, _schema, purpose) => {
        if (purpose === 'memoryApprove') {
          if (prompt.includes('提案类别：tier')) return { approve: false, risk: 'medium', note: '混有操作禁令，建议改为 split 拆分' };
          return { approve: true, risk: 'low', note: '拆分无损，规范保留在 rule' };
        }
        if (prompt.includes('记忆拆分整理助手')) {
          return {
            summary: '拆出实测',
            groups: [{
              title: '拆分混合条目',
              category: 'split',
              reason: '禁令留 rule，数据拆 wiki',
              operations: [
                { action: 'update', target: 'item1', scope: 'project', owner: 'cem', tier: 'rule', name: '混杂条目', body: '禁令：cem_occ 不可修改。' },
                { action: 'create', target: '', scope: 'project', owner: 'cem', tier: 'wiki', name: '混杂条目带宽实测', body: '2026-12-27 实测带宽 60 GB/s。' },
              ],
            }],
          };
        }
        // rebaseGroup mock
        return {
          summary: 'rebased',
          groups: [{
            title: '重对齐后的核实提案',
            category: 'outdated',
            reason: 'rebased',
            operations: [{ action: 'update', target: 'item1', scope: 'project', owner: 'cem', tier: 'rule', name: '门禁条目', body: '新正文 2026-12-28' }],
          }],
        };
      },
    });
    try {
      f.memory.project({ id: 'cem', name: 'CEM', paths: [] });
      const mMix = f.memory.save({ scope: 'project', owner: 'cem', name: '混杂条目', body: '禁令：cem_occ 不可修改。\n2026-12-27 实测带宽 60 GB/s。', tier: 'rule' });
      const mSib = f.memory.save({ scope: 'project', owner: 'cem', name: '同批后续条目', body: '纯实测 2026-12-27 50 ms。', tier: 'rule' });
      f.review.manual({
        refs: [
          { kind: 'memory', id: mMix.id, revision: mMix.revision },
          { kind: 'memory', id: mSib.id, revision: mSib.revision },
        ],
        groups: [
          {
            title: '整条降级混杂条目', category: 'tier', reason: '降级',
            operations: [{ action: 'update', target: 'item1', scope: 'project', owner: 'cem', tier: 'wiki', name: '混杂条目', body: mMix.body }],
          },
          {
            title: '后续条目不应因前组忽略而漏审', category: 'split', reason: '测试不因下标漂移漏审',
            operations: [
              { action: 'update', target: 'item2', scope: 'project', owner: 'cem', tier: 'rule', name: '同批后续条目', body: '规则保留。' },
              { action: 'create', target: '', scope: 'project', owner: 'cem', tier: 'wiki', name: '同批后续实测', body: '纯实测 2026-12-27 50 ms。' },
            ],
          },
        ],
      });

      const sw = await f.review.sweepAutoApprove();
      assert.equal(sw.approved, 2, 'auto-split plus shifted sibling group must both be approved');
      assert.equal(sw.autoSplit, 1);
      assert.equal(f.review.listPendingProposals().proposals.length, 0);
      const byName = Object.fromEntries(f.memory.list().map((m) => [m.name, m]));
      assert.equal(byName['混杂条目'].tier, 'rule');
      assert.equal(byName['混杂条目带宽实测'].tier, 'wiki');
      assert.equal(byName['同批后续实测'].tier, 'wiki');

      // Rebase must preserve verifyMeta.gates so gated verification proposals cannot bypass gates after rebase
      const mGated = f.memory.save({ scope: 'project', owner: 'cem', name: '门禁条目', body: '旧正文 2026-12-28', tier: 'rule' });
      const gatedId = 'rev-gated-1';
      const now = Date.now();
      f.vault.db.prepare('INSERT INTO memory_reviews VALUES(?,?,?,?,?,?,?,?)').run(
        gatedId, 'ready', 'verify',
        JSON.stringify({
          items: [{ label: 'item1', kind: 'memory', ref: { kind: 'memory', id: mGated.id, revision: mGated.revision }, scope: 'project', owner: 'cem', tier: 'rule', name: mGated.name, body: mGated.body }],
          verifyMeta: { gates: ['证据核对未过：1/3 条对不上'] },
        }),
        JSON.stringify({ summary: 'verify', groups: [{ title: '核实', category: 'outdated', reason: 'r', operations: [{ action: 'update', target: 'item1', scope: 'project', owner: 'cem', tier: 'rule', name: mGated.name, body: '改后 2026-12-28' }] }] }),
        '', now, now
      );
      f.memory.save({ ...mGated, body: '外部更新 2026-12-28' });
      const rb = await f.review.rebaseGroup({ id: gatedId, group: 0 });
      assert.equal(rb.status, 'rebased');
      const rebasedProp = f.review.listPendingProposals().proposals.find((x) => x.reviewId === rb.id);
      assert.deepEqual(rebasedProp.gates, ['证据核对未过：1/3 条对不上']);
      assert.equal(f.review.isLowRiskCandidate(rebasedProp), false);
    } finally { f.close(); }
  });
});
