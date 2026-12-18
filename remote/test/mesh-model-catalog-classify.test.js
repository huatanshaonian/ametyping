'use strict';
// Unversioned new models (gemini-helium-*) are discovered; routing entries (orchestrator / architect) are skipped;
// real models get a Magpie-suggested pool and wait for the user's answer (resolvePending).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createModelCatalog, seriesOf, planUpgrades, classifyNewModels } = require('../server/mesh-model-catalog');

const tick = () => new Promise((r) => setImmediate(r));

function fixture({ classify = null, state = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-catalog-cls-'));
  if (state) fs.writeFileSync(path.join(dir, 'model-catalog.json'), JSON.stringify(state));
  let pools = {
    'fast-coder': [{ harness: 'agy', model: 'gemini-4-hydrogen-medium' }],
    flagship: [{ harness: 'agy', model: 'gemini-4-neon-medium' }],
  };
  const router = {
    getPools: () => JSON.parse(JSON.stringify(pools)),
    savePools: (p) => { pools = JSON.parse(JSON.stringify(p)); return { ok: true }; },
  };
  const notes = [];
  const calls = [];
  const cat = createModelCatalog({
    dataDir: dir, getModelRouter: () => router, notify: (n) => notes.push(n),
    classify: classify ? (items, p) => { calls.push({ items, pools: p }); return classify(items, p); } : null,
  });
  return { cat, notes, calls, pools: () => pools };
}

const BASE = ['gemini-4-neon-medium', 'gemini-4-hydrogen-medium', 'gemini-pro-orchestrator'];
const report = (cat, agy) => { cat.onAgentCatalog('pc-a', { models: { agy } }); return cat.reconcile(); };

test('seriesOf covers unversioned ids and keeps routing aliases out', () => {
  assert.equal(seriesOf('gemini-helium-medium'), 'gemini-helium');
  assert.equal(seriesOf('gemini-4-helium-high'), 'gemini-helium', 'a later versioned id joins the same line');
  assert.equal(seriesOf('magpie/group/opus-main'), null);
  assert.equal(seriesOf('magpie/auto/gemini-4-carbon'), null);
  const plan = planUpgrades({ p: [{ harness: 'agy', model: 'gemini-helium-medium' }] },
    { agy: ['gemini-helium-high', 'gemini-helium-medium'] }, { baselined: { agy: true }, looseBaselined: { agy: true } });
  assert.deepEqual(plan.newSeries, [], 'a series already in a pool is known');
});

test('first run after the upgrade baselines existing unversioned ids instead of asking about them', () => {
  const { cat, notes, calls } = fixture({
    classify: async () => [],
    state: { baselined: { agy: true }, seen: ['agy|gemini-neon', 'agy|gemini-hydrogen'] },
  });
  const r = report(cat, [...BASE, 'gemini-pro-orchestrator-neon', 'gemini-legacy-flash']);
  assert.deepEqual(r.newSeries, []);
  assert.equal(calls.length, 0);
  assert.equal(notes.length, 0);
  assert.deepEqual(cat.view().pending, []);
});

test('routing entries are skipped without a question; a real model gets the suggested pool, then is asked once', async () => {
  const { cat, notes, calls } = fixture({
    classify: async (items) => items.map((it) => ({ harness: it.harness, series: it.series, kind: 'model',
      pool: 'fast-coder', model: 'gemini-helium-medium', reason: '推断：与 hydrogen 同为 Gemini 快速档' })),
  });
  report(cat, BASE); // baseline
  report(cat, [...BASE, 'gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-pro-orchestrator-argon', 'gemini-x-architect']);
  const v1 = cat.view();
  assert.deepEqual(v1.ignored.map((x) => x.model).sort(), ['gemini-pro-orchestrator-argon', 'gemini-x-architect']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].items.map((i) => i.series), ['gemini-helium'], 'only the real model is sent to the classifier');
  assert.deepEqual(calls[0].items[0].variants, ['gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high']);
  assert.equal(v1.pending[0].status, 'classifying');
  assert.equal(notes.length, 0, 'asks only after the suggestion is in');
  await tick();
  const p = cat.view().pending[0];
  assert.equal(p.status, 'ready');
  assert.deepEqual({ pool: p.suggest.pool, model: p.suggest.model }, { pool: 'fast-coder', model: 'gemini-helium-medium' });
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /gemini-helium.*建议放进 fast-coder/);
  report(cat, [...BASE, 'gemini-helium-medium']);
  await tick();
  assert.equal(calls.length, 1, 'not classified again');
  assert.equal(notes.length, 1, 'asked once');
});

test('classifier verdict router/tool moves the entry to ignored; a failing classifier still asks, without a suggestion', async () => {
  const a = fixture({ classify: async (items) => items.map((it) => ({ ...it, kind: 'tool', pool: 'none', model: it.model, reason: '转写模型' })) });
  report(a.cat, BASE);
  report(a.cat, [...BASE, 'gemini-transcribe-medium']);
  await tick();
  assert.deepEqual(a.cat.view().pending, []);
  assert.equal(a.cat.view().ignored[0].reason, '转写模型');
  assert.equal(a.notes.length, 0);

  const b = fixture({ classify: async () => { throw new Error('Magpie 当前没有提供所选模型'); } });
  report(b.cat, BASE);
  report(b.cat, [...BASE, 'gemini-helium-medium']);
  await tick();
  const p = b.cat.view().pending[0];
  assert.equal(p.status, 'ready');
  assert.equal(p.suggest, undefined);
  assert.equal(b.notes.length, 1);
});

test('resolvePending adds the chosen variant at the end of the pool, or dismisses; only known variants are accepted', async () => {
  const { cat, pools } = fixture({ classify: async () => [] });
  report(cat, BASE);
  report(cat, [...BASE, 'gemini-helium-medium', 'gemini-helium-high', 'gemini-nova-medium']);
  await tick();
  assert.equal(cat.resolvePending('agy', 'gemini-helium', { pool: 'nope' }).ok, false);
  const r = cat.resolvePending('agy', 'gemini-helium', { pool: 'fast-coder', model: 'gemini-helium-high' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.added, { pool: 'fast-coder', harness: 'agy', model: 'gemini-helium-high' });
  assert.deepEqual(pools()['fast-coder'].map((c) => c.model), ['gemini-4-hydrogen-medium', 'gemini-helium-high']);
  const odd = cat.resolvePending('agy', 'gemini-nova', { pool: 'flagship', model: 'evil-model' });
  assert.equal(odd.added.model, 'gemini-nova-medium', 'a model outside the reported variants falls back to the reported id');
  assert.equal(cat.resolvePending('agy', 'gemini-helium', { pool: 'fast-coder' }).ok, false, 'already answered');
  report(cat, [...BASE, 'gemini-zeta-medium']);
  await tick();
  const d = cat.resolvePending('agy', 'gemini-zeta');
  assert.deepEqual([d.ok, d.removed, d.added], [true, 1, null]);
  assert.deepEqual(cat.view().pending, []);
});

test('classifyNewModels sends pools + items to the cheap Magpie model and returns its items', async () => {
  let seen = null;
  const out = await classifyNewModels([{ harness: 'agy', series: 'gemini-helium', variants: ['gemini-helium-medium'] }],
    { 'fast-coder': [{ harness: 'agy', model: 'gemini-4-hydrogen-medium' }] },
    async (o) => { seen = o; return { items: [{ harness: 'agy', series: 'gemini-helium', kind: 'model', pool: 'fast-coder', model: 'gemini-helium-medium', reason: 'x' }] }; });
  assert.equal(seen.model, 'group/opus-main');
  assert.match(seen.prompt, /fast-coder: agy:gemini-4-hydrogen-medium/);
  assert.match(seen.prompt, /gemini-helium/);
  assert.ok(seen.schema && seen.schema.properties.items);
  assert.equal(out[0].pool, 'fast-coder');
  assert.deepEqual(await classifyNewModels([], {}, async () => ({})), []);
});
