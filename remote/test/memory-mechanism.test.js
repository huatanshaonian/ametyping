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
});
