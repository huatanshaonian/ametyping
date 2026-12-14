'use strict';
// Pools follow new releases: newer versions of a series in use replace it automatically (effort must match, never a
// downgrade, caps rules follow); a series never seen before is asked about once and not put in any pool; the first
// catalog of a harness is only a baseline.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseModel, planUpgrades } = require('../server/mesh-model-catalog');
const { codexModels, parseAgyModels } = require('../agent/model-catalog');
const { createMesh } = require('../server/mesh');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('model series parsing and planning', () => {
  it('parses versions, efforts and provider prefixes; ignores unversioned ids and routing aliases', () => {
    assert.deepEqual(parseModel('gpt-6.3-astra').nums, [6, 3]);
    assert.equal(parseModel('claude-opus-5-5-medium').sig, 'claude-opus@medium');
    assert.equal(parseModel('magpie/devin/claude-fable-5-2').series, 'magpie/devin/claude-fable');
    assert.deepEqual(parseModel('kiro/claude-opus-5.5').nums, [5, 5]);
    for (const m of ['gpt-image', 'gemini-pro-orchestrator-neon', 'magpie/group/opus-main', 'auto/claude-opus-5-5', 'paratera/DeepSeek-V4.1-Flash', 'opus']) {
      assert.equal(parseModel(m), null, m);
    }
  });

  it('upgrades within a series only, with matching effort, never downgrades or duplicates', () => {
    const pools = {
      heavy: [{ harness: 'codex', model: 'gpt-6.2-astra' }, { harness: 'agy', model: 'claude-opus-5-5-high' }],
      fast: [{ harness: 'codex', model: 'gpt-6.1-terra' }, { harness: 'codex', model: 'gpt-6.2-terra' }],
      flag: [{ harness: 'opencode', model: 'magpie/devin/gpt-6-astra' }],
    };
    const cats = {
      codex: ['gpt-6.3-astra', 'gpt-6.1-astra', 'gpt-6.2-terra', 'gpt-6.1-terra'],
      agy: ['claude-opus-5-6-medium', 'claude-opus-5-5-high'],
      opencode: ['magpie/devin/gpt-6.1-astra', 'magpie/kiro/gpt-7-astra'],
    };
    const { upgrades } = planUpgrades(pools, cats, {});
    assert.deepEqual(upgrades.map((u) => `${u.pool}:${u.from}->${u.to}`).sort(), [
      'flag:magpie/devin/gpt-6-astra->magpie/devin/gpt-6.1-astra',
      'heavy:gpt-6.2-astra->gpt-6.3-astra',
    ], 'opus 5-6 only exists at medium; terra 6.2 already in the pool; another provider prefix is another series');
  });

  it('the first catalog is a baseline; later unseen series are reported once', () => {
    const pools = { heavy: [{ harness: 'codex', model: 'gpt-6.2-astra' }] };
    const first = planUpgrades(pools, { codex: ['gpt-6.2-astra', 'gpt-6-luna'] }, {});
    assert.deepEqual(first.newSeries, []);
    const second = planUpgrades(pools, { codex: ['gpt-6.2-astra', 'gpt-6-luna', 'gpt-6.3-nova'] }, { seen: first.seen, baselined: { codex: true } });
    assert.deepEqual(second.newSeries.map((s) => s.series), ['gpt-nova']);
    const third = planUpgrades(pools, { codex: ['gpt-6.3-nova', 'gpt-6.4-nova'] }, { seen: second.seen, baselined: { codex: true } });
    assert.deepEqual(third.newSeries, [], 'a newer version of a series already reported is not a new series');
  });
});

describe('agent model lists', () => {
  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mcat-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it('reads visible Codex models and parses `agy models` output', () => {
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'gpt-6.3-astra', visibility: 'list' }, { slug: 'gpt-reserve', visibility: 'hide' }, { slug: 'gpt-6.2-sol' }] }));
    assert.deepEqual(codexModels(home, {}), ['gpt-6.3-astra', 'gpt-6.2-sol']);
    assert.equal(codexModels(path.join(home, 'none'), {}), null);
    assert.deepEqual(parseAgyModels('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\r\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n'),
      ['gemini-4-neon-high', 'claude-opus-5-5-low']);
  });
});

describe('server auto-upgrade through createMesh', () => {
  let dir;
  let mesh;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mcat-srv-')); });
  afterEach(() => { try { mesh.watchdog.stop(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

  it('agent report -> pool entry and caps rule switch to the new version; a new series is only notified', async () => {
    const notes = [];
    mesh = createMesh({ dataDir: dir, machines: new Map(), notify: (m) => notes.push(m) });
    mesh.modelRouter.savePools({
      'heavy-reasoner': [{ harness: 'codex', model: 'gpt-6.2-astra', magpieProvider: 'openai' }, { harness: 'claude', model: 'opus' }],
    });
    mesh.watchdog.updateConfig({ concurrencyCaps: [{ harness: 'codex', model: 'gpt-6.2-astra', projectMax: 1, globalSoft: 3 }] });

    mesh.onModelCatalog('pc-a', { models: { codex: ['gpt-6.2-astra', 'gpt-6-luna'] } });
    const base = mesh.modelCatalog.reconcile();
    assert.deepEqual(base.upgrades, []);
    assert.deepEqual(base.newSeries, [], 'baseline');

    mesh.onModelCatalog('pc-a', { models: { codex: ['gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-6.3-nova'] } });
    const r = mesh.modelCatalog.reconcile();
    assert.deepEqual(r.upgrades.map((u) => u.to), ['gpt-6.3-astra']);
    const pool = mesh.modelRouter.getPools()['heavy-reasoner'];
    assert.equal(pool[0].model, 'gpt-6.3-astra');
    assert.equal(pool[0].magpieProvider, 'openai', 'other candidate fields are kept');
    assert.equal(pool.length, 2, 'nova is not added anywhere');
    assert.equal(mesh.watchdog.getConfig().concurrencyCaps[0].model, 'gpt-6.3-astra');
    assert.ok(notes.some((n) => n.tag === 'model-upgrade' && /gpt-6.2-astra → gpt-6.3-astra/.test(n.body)));
    assert.ok(notes.some((n) => n.tag === 'model-new-series' && /gpt-6.3-nova/.test(n.body)));
    assert.deepEqual(mesh.modelCatalog.view().pending.map((p) => p.series), ['gpt-nova']);

    const again = mesh.modelCatalog.reconcile();
    assert.deepEqual(again.upgrades, []);
    assert.equal(notes.filter((n) => n.tag === 'model-new-series').length, 1, 'asked once');
    await sleep(1);
  });
});
