'use strict';
// Pools and the client configuration follow what is really offered: a model missing for the whole grace period gives
// way to the newest offered version of its line, else is taken out -- never the last of a pool, never on an empty
// catalog; one missing report changes nothing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createModelCatalog, followLive, RETIRE_GRACE_MS } = require('../server/mesh-model-catalog');
const { planClientModels } = require('../server/fleet/client-models');

const H = 3600e3;

test('followLive: ok, upgrade within line and effort, replace by the newest offered (even older), gone', () => {
  const live = ['gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.6-luna', 'group/opus-main', 'claude-opus-5-5-high'];
  assert.deepEqual(followLive('group/opus-main', live), { status: 'ok', to: 'group/opus-main' });
  assert.deepEqual(followLive('gpt-6.2-astra', live), { status: 'replace', to: 'gpt-6.3-astra' });
  assert.deepEqual(followLive('gpt-6.2-luna', live), { status: 'replace', to: 'gpt-6-luna' });
  assert.deepEqual(followLive('claude-opus-5-5-medium', live), { status: 'gone', to: null });   // (effort must match)
  assert.deepEqual(followLive('group/gemini-argon', live), { status: 'gone', to: null });
  assert.deepEqual(followLive('gpt-6-luna', ['gpt-6-luna', 'gpt-6.4-luna']), { status: 'upgrade', to: 'gpt-6.4-luna' });
});

function fixture(pools0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-retire-'));
  let pools = JSON.parse(JSON.stringify(pools0)), t = 1e12, saves = 0;
  const router = { getPools: () => JSON.parse(JSON.stringify(pools)), savePools: (p) => { saves++; pools = JSON.parse(JSON.stringify(p)); return { ok: true }; } };
  const notes = [], hook = [];
  let magpie = [];
  const cat = createModelCatalog({ dataDir: dir, getModelRouter: () => router, notify: (n) => notes.push(n), now: () => t,
    getMagpie: () => ({ status: () => ({ models: magpie.map((id) => ({ id, name: id.toUpperCase() })) }) }) });
  cat.setLiveHook((cats, labels) => hook.push({ cats, labels }));
  return { cat, notes, hook, pools: () => pools, saves: () => saves, at: (x) => { t = x; }, now: () => t, setMagpie: (m) => { magpie = m; } };
}

test('pools: a model gone for the grace period is replaced by its line, else taken out; never the last; told once', () => {
  const f = fixture({
    'fast-coder': [{ harness: 'codex', model: 'gpt-6.2-luna' }, { harness: 'opencode', model: 'magpie/group/opus-main' }, { harness: 'claude', model: 'sonnet' }],
    flagship: [{ harness: 'codex', model: 'gpt-6.2-sol' }, { harness: 'opencode', model: 'magpie/group/gone' }],
    lonely: [{ harness: 'opencode', model: 'magpie/devin/swe-2' }],
    'image-gen': [{ harness: 'codex', model: 'gpt-image' }, { harness: 'codex', model: 'gpt-6.2-sol' }],
  });
  const codex = ['gpt-6-luna', 'gpt-6.2-sol'];
  f.setMagpie(['group/opus-main', 'devin/claude-fable-5-2']);
  const report = () => { f.cat.onAgentCatalog('pc', { models: { codex } }); return f.cat.reconcile(); };
  const t0 = f.now();
  assert.deepEqual(report().retired, []);                                       // first seen missing: wait
  f.at(t0 + RETIRE_GRACE_MS - 1); assert.deepEqual(report().retired, []);
  f.at(t0 + RETIRE_GRACE_MS);
  const r = report();
  assert.deepEqual(r.retired.map((x) => `${x.pool}:${x.from}->${x.to}`).sort(),
    ['fast-coder:gpt-6.2-luna->gpt-6-luna', 'flagship:magpie/group/gone->null']);
  const p = f.pools();
  assert.deepEqual(p['fast-coder'].map((c) => c.model), ['gpt-6-luna', 'magpie/group/opus-main', 'sonnet']);   // claude untouched
  assert.deepEqual(p.flagship.map((c) => c.model), ['gpt-6.2-sol']);
  assert.deepEqual(p.lonely.map((c) => c.model), ['magpie/devin/swe-2']);           // the last one stays
  assert.deepEqual(p['image-gen'].map((c) => c.model), ['gpt-image', 'gpt-6.2-sol']);  // image models are not in catalogs
  assert.equal(f.notes.length, 1); assert.match(f.notes[0].body, /lonely.*最后一个模型/);
  f.at(t0 + RETIRE_GRACE_MS + H); report();
  assert.equal(f.notes.length, 1);                                                // (told once)
  assert.equal(f.hook.length > 0, true); assert.ok(f.hook.at(-1).cats.opencode.includes('magpie/group/opus-main'));
  assert.equal(f.hook.at(-1).labels['opencode|magpie/devin/claude-fable-5-2'], 'DEVIN/CLAUDE-FABLE-5-2');
});

test('pools: one missing report then back resets the clock; an empty catalog never retires anything', () => {
  const f = fixture({ a: [{ harness: 'codex', model: 'gpt-6.2-sol' }, { harness: 'codex', model: 'gpt-6-luna' }] });
  const t0 = f.now();
  f.cat.onAgentCatalog('pc', { models: { codex: ['gpt-6-luna'] } }); f.cat.reconcile();
  f.at(t0 + H); f.cat.onAgentCatalog('pc', { models: { codex: ['gpt-6-luna', 'gpt-6.2-sol'] } }); f.cat.reconcile();
  f.at(t0 + RETIRE_GRACE_MS + H); f.cat.onAgentCatalog('pc', { models: { codex: ['gpt-6-luna'] } });
  assert.deepEqual(f.cat.reconcile().retired, []);                                // clock restarted at the last report
  const g = fixture({ a: [{ harness: 'codex', model: 'gpt-6.2-sol' }, { harness: 'opencode', model: 'magpie/group/x' }] });
  g.at(g.now() + 10 * RETIRE_GRACE_MS); assert.deepEqual(g.cat.reconcile().retired, []); // no reports, Magpie empty
  assert.equal(g.saves(), 0);
});

test('client configuration: upgrades at once, gone models after the grace, refs fall back, Claude Magpie ids follow', () => {
  const tpl = { model: 'magpie/group/gemini-argon', small_model: 'magpie/devin/gpt-6-astra',
    agents: { general: { model: 'magpie/group/deepseek-worker' }, explore: { model: 'magpie/group/gemini-argon' } },
    providers: { magpie: { settings: { apiKey: '{file:k}' }, models: {
      'group/gemini-argon': { name: 'Argon' }, 'group/deepseek-worker': { name: 'DS' }, 'devin/gpt-6-astra': { name: 'Astra', modelID: 'devin/gpt-6-astra' },
      'cc-ubuntu/claude/claude-opus-5-5': { name: 'Opus' } } } } };
  const live = ['group/deepseek-worker', 'devin/gpt-6-3-astra', 'cc-ubuntu/claude/claude-opus-5-5', 'cc-ubuntu/claude/claude-opus-5-6', 'cc-ubuntu/claude/claude-sonnet-5-5'];
  const models = { opus: 'cc-ubuntu/claude/claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'cc-ubuntu/claude/claude-haiku-5-5' };
  const missing = {};
  const t0 = 1e12;
  const a = planClientModels(tpl, models, live, { missing, now: t0, labels: { 'cc-ubuntu/claude/claude-opus-5-6': 'Opus 5.6' } });
  // at once: the upgrade (opus 5-5 -> 5-6, offered); the rest waits
  assert.equal(a.opencode, true); assert.deepEqual(Object.keys(a.template.providers.magpie.models),
    ['group/gemini-argon', 'group/deepseek-worker', 'devin/gpt-6-astra', 'cc-ubuntu/claude/claude-opus-5-6']);
  assert.equal(a.template.providers.magpie.models['cc-ubuntu/claude/claude-opus-5-6'].name, 'Opus 5.6');
  assert.equal(a.models.opus, 'cc-ubuntu/claude/claude-opus-5-6'); assert.equal(a.models.haiku, 'cc-ubuntu/claude/claude-haiku-5-5');
  assert.equal(tpl.providers.magpie.models['cc-ubuntu/claude/claude-opus-5-5'].name, 'Opus');   // (input untouched)
  const b = planClientModels(a.template, a.models, live, { missing, now: t0 + RETIRE_GRACE_MS });
  assert.deepEqual(Object.keys(b.template.providers.magpie.models).sort(), ['cc-ubuntu/claude/claude-opus-5-6', 'devin/gpt-6-3-astra', 'group/deepseek-worker']);
  assert.equal(b.template.providers.magpie.models['group/gemini-argon'], undefined);
  assert.equal(b.template.model, 'magpie/group/deepseek-worker');                 // main gone -> first left
  assert.equal(b.template.agents.explore.model, 'magpie/group/deepseek-worker');  // -> the main
  assert.equal(b.template.small_model, 'magpie/devin/gpt-6-3-astra');             // its line's newest
  assert.equal(b.models.haiku, undefined); assert.equal(b.models.sonnet, 'claude-sonnet-5-5');   // plain names left alone
  assert.deepEqual(missing, {});
  // an older version kept beside the newer one stays (as in the pools)
  const keep = { providers: { magpie: { models: { 'kiro/claude-opus-5.5': {}, 'kiro/claude-opus-4.8': {} } } } };
  const k = planClientModels(keep, {}, ['kiro/claude-opus-5.5', 'kiro/claude-opus-4.8'], { missing: {}, now: t0 });
  assert.equal(k.opencode, false);
  // nothing offered: nothing changes
  const c = planClientModels(b.template, b.models, [], { missing, now: t0 + 9 * RETIRE_GRACE_MS });
  assert.equal(c.opencode || c.claude, false);
});

test('Codex models with an effort suffix: matched against the effortless catalog, upgraded keeping the effort', () => {
  const { planUpgrades } = require('../server/mesh-model-catalog');
  const codex = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol'];
  assert.deepEqual(followLive('gpt-6.3-astra-high', codex), { status: 'ok', to: 'gpt-6.3-astra-high' });
  assert.deepEqual(followLive('gpt-6.2-astra-medium', codex), { status: 'upgrade', to: 'gpt-6.3-astra-medium' });
  assert.deepEqual(followLive('claude-opus-5-5-medium', ['claude-opus-5-5-high']), { status: 'gone', to: null });   // (agy lists efforts)
  assert.deepEqual(planUpgrades({ f: [{ harness: 'codex', model: 'gpt-6.2-astra-high' }] }, { codex, agy: [], opencode: [] }).upgrades.map((u) => u.to), ['gpt-6.3-astra-high']);
});

test('caps: a rule naming a model covers it at every effort; a rule naming an effort only that one', () => {
  const hit = require('../server/mesh-model-router').projectCapHit;
  const caps = [{ harness: 'codex', model: 'gpt-6.3-astra', projectMax: 1, globalSoft: 0 }];
  const counts = { byHarness: { codex: 1 }, byCandidate: { 'codex|gpt-6.3-astra-medium': 1 } };
  assert.ok(hit(caps, 'codex', 'gpt-6.3-astra-high', counts));
  assert.equal(hit([{ harness: 'codex', model: 'gpt-6.3-astra-high', projectMax: 1, globalSoft: 0 }], 'codex', 'gpt-6.3-astra-medium', counts), null);
});

test('launch: a Codex effort suffix becomes model_reasoning_effort; agy models keep theirs', () => {
  const { buildTail } = require('../../headless/launch');
  assert.match(buildTail({ codex: true, model: 'gpt-6.3-astra-high', prompt: '' }), /--model 'gpt-6\.3-astra' -c 'model_reasoning_effort="high"'/);
  assert.match(buildTail({ codex: true, model: 'gpt-6.2-sol', prompt: '' }), /--model 'gpt-6\.2-sol'$/);
  assert.match(buildTail({ agy: true, model: 'claude-opus-5-5-high', prompt: '' }), /--model 'claude-opus-5-5-high'/);
});
