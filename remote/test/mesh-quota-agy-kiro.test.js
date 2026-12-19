'use strict';
// Quota sources: agy is rated only from its local `agy usage` report (like Codex), never from a
// Magpie antigravity account; Kiro credit pools (monthly + bonus) stack instead of bottlenecking.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateQuota, windowRatio } = require('../server/mesh/quota-scorer');
const { parseAgyUsage } = require('../agent/agy-quota');

const NOW = Date.parse('2026-12-19T03:00:00Z');

// Shapes copied from Magpie /magpie/quotas on 2026-12-19 (user fields dropped).
const kiroStudent = {
  provider: 'kiro', name: 'Kiro', kind: 'subscription', plan: 'Kiro Student',
  windows: [{ name: 'Credits', used: 100, remaining: 0, resetsAt: '2027-01-01T00:00:00Z', display: '1000 / 1000', amount: 1000, limit: 1000, unit: 'credits' }],
};
const kiroPro = {
  provider: 'kiro', name: 'Kiro', kind: 'subscription', plan: 'Kiro Pro',
  windows: [
    { name: 'Credits', used: 100, remaining: 0, resetsAt: '2027-01-01T00:00:00Z', display: '1000 / 1000', amount: 1000, limit: 1000, unit: 'credits', holdsWhy: 'credits' },
    { name: 'Kiro re:Invent bonus credits', used: 9.4625, remaining: 90.5375, display: '946.25 / 10000', amount: 946.25, limit: 10000, unit: 'credits', runsOutAt: '2027-02-01T00:00:00Z', runsOut: 9053.75 },
  ],
};
const opusMain = { harness: 'opencode', model: 'magpie/group/opus-main', magpieProvider: 'kiro' };

test('windowRatio reads Magpie percentage remaining even when limit is an absolute amount', () => {
  assert.ok(Math.abs(windowRatio(kiroPro.windows[1]) - 0.905375) < 1e-9);
  assert.equal(windowRatio(kiroPro.windows[0]), 0);
  // codex local / plain percentage windows unchanged
  assert.equal(windowRatio({ remaining: 70, used: 30, limit: 100 }), 0.7);
  assert.equal(windowRatio({ remaining: 5, limit: 100 }), 0.05);
  assert.equal(windowRatio({ remaining: 56, used: 44, limit: null }), 0.56);
});

test('Kiro bonus credits keep opus-main usable after the monthly pool is spent', () => {
  const r = evaluateQuota(opusMain, { accounts: [kiroStudent, kiroPro] }, { curTime: NOW });
  assert.equal(r.matched, true);
  assert.equal(r.exhausted, false);
  // (0 + 9053.75) / (1000 + 10000) = 0.823
  assert.ok(Math.abs(r.minRatio - 9053.75 / 11000) < 1e-3, String(r.minRatio));
  assert.equal(r.quotaLevel, 'ample');
  assert.match(r.magpieInfo, /9053\.75 \/ 11000 credits/);
});

test('Kiro is exhausted only when every credit pool is spent', () => {
  const spent = { ...kiroPro, windows: [kiroPro.windows[0], { ...kiroPro.windows[1], used: 100, remaining: 0 }] };
  const r = evaluateQuota(opusMain, { accounts: [kiroStudent, spent] }, { curTime: NOW });
  assert.equal(r.exhausted, true);
  assert.equal(r.resetAt, Date.parse('2027-01-01T00:00:00Z'));
});

test('agy ignores Magpie antigravity accounts, even with a stale magpieProvider on the pool entry', () => {
  const magpieAgy = { provider: 'antigravity', status: 'ok', windows: [{ name: 'Gemini 5h', pool: 'gemini', remaining: 0, used: 100, limit: 100 }] };
  for (const cand of [
    { harness: 'agy', model: 'gemini-helium-medium' },
    { harness: 'agy', model: 'gemini-helium-medium', magpieProvider: 'antigravity' },
  ]) {
    const r = evaluateQuota(cand, { accounts: [magpieAgy] }, { curTime: NOW });
    assert.equal(r.matched, false, JSON.stringify(cand));
    assert.equal(r.exhausted, false);
  }
});

test('agy is rated from the local agy usage report, scoped per model family', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.7022849917411804, reset_time: '2026-12-21T00:52:05Z' },
        { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-19T04:30:43Z' },
      ] },
      { name: 'Claude and GPT models', buckets: [
        { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
        { id: '3p-5h', window: '5h', remaining_fraction: 1 },
      ] },
    ] } },
  });
  const local = parseAgyUsage(sample, '2026-12-19T03:00:00Z');
  assert.equal(local.provider, 'agy');
  assert.deepEqual(local.windows.map((w) => [w.name, w.pool, w.remaining]), [
    ['Gemini 7 days', 'gemini', 70.23],
    ['Gemini 5 hours', 'gemini', 0],
    ['Claude/GPT 7 days', 'claude', 100],
    ['Claude/GPT 5 hours', 'claude', 100],
  ]);
  const gem = evaluateQuota({ harness: 'agy', model: 'gemini-helium-medium' }, { accounts: [local] }, { curTime: NOW });
  assert.equal(gem.exhausted, true);
  assert.equal(gem.resetAt, Date.parse('2026-12-19T04:30:43Z'));
  const cl = evaluateQuota({ harness: 'agy', model: 'claude-sonnet-5-5-medium' }, { accounts: [local] }, { curTime: NOW });
  assert.equal(cl.exhausted, false);
  assert.equal(cl.quotaLevel, 'ample');
  assert.equal(parseAgyUsage('not json'), null);
});

test('agent pushes the agy quota as local-quota through the harness binary + proxy env, and skips without agy', async () => {
  const { createComputeDispatcher } = require('../agent/compute-dispatcher');
  const sent = [];
  const calls = [];
  const quota = { provider: 'agy', status: 'ok', windows: [{ name: 'Gemini 5 hours', pool: 'gemini', remaining: 50, used: 50, limit: 100 }] };
  const harness = { find: (id) => (id === 'agy' ? '/bin/agy' : ''), proxyFor: () => 'http://p:1', childEnv: (p) => ({ HTTPS_PROXY: p }) };
  const d = createComputeDispatcher({
    controlOn: () => false, sendJSON: (m) => sent.push(m), isOnline: () => true,
    getHarness: () => harness, readAgy: async (o) => { calls.push(o); return quota; },
  });
  d.resetConnection();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [{ bin: '/bin/agy', env: { HTTPS_PROXY: 'http://p:1' } }]);
  assert.deepEqual(sent.filter((m) => m.t === 'local-quota' && m.quota.provider === 'agy').map((m) => m.quota), [quota]);

  const none = [];
  const d2 = createComputeDispatcher({
    controlOn: () => false, sendJSON: () => {}, isOnline: () => true,
    getHarness: () => ({ find: () => '' }), readAgy: async (o) => { none.push(o); return quota; },
  });
  d2.resetConnection();
  const d3 = createComputeDispatcher({ controlOn: () => false, sendJSON: () => {}, isOnline: () => true, readAgy: async (o) => { none.push(o); return quota; } });
  d3.resetConnection();
  await new Promise((r) => setImmediate(r));
  assert.equal(none.length, 0);
});

// agy's background updater opens a visible console window on Windows (its `agy --version` child): the agent's
// background agy calls turn the update check off, with the only value agy accepts ('true', lowercase)
test('background agy calls (usage, models) run with AGY_CLI_DISABLE_AUTO_UPDATE=true', async () => {
  const cp = require('child_process');
  const { quietAgyEnv } = require('../agent/agy-quota');
  const base = { PATH: 'x', HTTPS_PROXY: 'http://p:1' };
  const q = quietAgyEnv(base);
  assert.equal(q.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(q.HTTPS_PROXY, 'http://p:1');
  assert.equal(base.AGY_CLI_DISABLE_AUTO_UPDATE, undefined); // the caller's env is not touched
  assert.equal(quietAgyEnv().AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

  const seen = [];
  const orig = cp.execFile;
  cp.execFile = (bin, args, opts, cb) => { seen.push({ args, env: opts.env }); cb(null, args[0] === 'models' ? '' : '{}'); };
  const quotaPath = require.resolve('../agent/agy-quota');
  const catalogPath = require.resolve('../agent/model-catalog');
  delete require.cache[quotaPath]; delete require.cache[catalogPath];   // agy-quota takes execFile at load time
  try {
    const { readAgyQuota } = require('../agent/agy-quota');
    await readAgyQuota({ bin: 'agy.exe', env: base });
    const { createModelCatalog } = require('../agent/model-catalog');
    const harness = { find: () => 'agy.exe', proxyFor: () => '', childEnv: () => ({ ...base }) };
    await createModelCatalog({ send: () => {}, harness }).refreshAgy(true);
  } finally {
    cp.execFile = orig;
    delete require.cache[quotaPath]; delete require.cache[catalogPath];
  }
  assert.deepEqual(seen.map((s) => s.args[0]), ['usage', 'models']);
  for (const s of seen) {
    assert.equal(s.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(s.env.HTTPS_PROXY, 'http://p:1');
  }
});
