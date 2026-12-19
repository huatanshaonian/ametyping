'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createModelRouter } = require('../server/mesh-model-router');
const { sanitizeActions } = require('../server/research/clippy-omni');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-clippy-boost-'));
}

describe('mesh-model-router boosts & reset cards', () => {
  it('activates codex priority automatically within 3-day reset card window, respects low-quota/cooldown, notifies on quota hit, and clears cooldown on redeem', () => {
    const dir = makeTempDir();
    try {
      let curTime = Date.parse('2026-12-01T10:00:00+08:00');
      const alerts = [];
      let localQuotas = [
        {
          provider: 'codex',
          name: 'Codex (Local)',
          status: 'ok',
          windows: [{ name: '7 days', remaining: 80, limit: 100, resetsAt: curTime + 5 * 86400e3 }],
        },
      ];
      const router = createModelRouter({
        dataDir: dir,
        getLocalQuotas: () => localQuotas,
        onResetCardNeeded: (ev) => alerts.push(ev),
        now: () => curTime,
      });

      // Default primary in fast-coder is agy:gemini-helium-medium
      const pick0 = router.selectCandidate('fast-coder');
      assert.equal(pick0.ok, true);
      assert.equal(pick0.candidate.harness, 'agy');

      // Register 2 codex reset cards expiring in 5 days (> 3-day lead window) -> not active yet
      const rc = router.upsertResetCard({
        harness: 'codex',
        count: 2,
        expiresAt: '2026-12-06',
        leadDays: 3,
      });
      assert.equal(rc.ok, true);
      assert.equal(router.selectCandidate('fast-coder').candidate.harness, 'agy');

      // Advance time to 2 days before expiry -> enters 3-day mandatory window -> codex promoted to #1
      curTime = Date.parse('2026-12-04T12:00:00+08:00');
      const pick1 = router.selectCandidate('fast-coder');
      assert.equal(pick1.ok, true);
      assert.equal(pick1.candidate.harness, 'codex');
      assert.equal(pick1.candidate.boosted, true);

      // Cooldown/429 still overrides boost (never deadlocks) AND triggers reset-card notification once
      router.markCooldown('codex', pick1.candidate.model, '429 rate limit');
      const pick2 = router.selectCandidate('fast-coder');
      assert.equal(pick2.ok, true);
      assert.equal(pick2.candidate.harness, 'agy');
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].harness, 'codex');
      assert.equal(alerts[0].count, 2);

      // Repeated cooldown within 30 min does not spam notifications
      router.markCooldown('codex', 'gpt-6.2-sol', '429 again');
      assert.equal(alerts.length, 1);

      // User redeems 1 reset card -> count drops to 1 and cooldown is cleared immediately
      const red = router.redeemResetCard({ harness: 'codex' });
      assert.equal(red.ok, true);
      assert.equal(red.card.count, 1);
      assert.equal(red.cooldownCleared, true);
      const pick3 = router.selectCandidate('fast-coder');
      assert.equal(pick3.candidate.harness, 'codex');

      // After expiry, automatically falls back to original static priority (agy)
      curTime = Date.parse('2026-12-07T01:00:00+08:00');
      assert.equal(router.selectCandidate('fast-coder').candidate.harness, 'agy');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports time-limited boost without mutating static mesh-pools.json and promoteHarness for explicit reorder', () => {
    const dir = makeTempDir();
    try {
      let curTime = Date.parse('2026-12-01T10:00:00+08:00');
      const router = createModelRouter({ dataDir: dir, now: () => curTime });

      const b = router.setBoost({ harness: 'claude', pools: ['flagship'], until: '2026-12-02', reason: '临时消耗 Claude' });
      assert.equal(b.ok, true);
      assert.equal(router.selectCandidate('flagship').candidate.harness, 'claude');
      // fast-coder unaffected because boost scoped to flagship
      assert.equal(router.selectCandidate('fast-coder').candidate.harness, 'agy');

      // Clear boost -> restores original primary
      router.clearBoost('claude');
      assert.equal(router.selectCandidate('flagship').candidate.harness, 'agy');

      // promoteHarness mutates static order cleanly
      const pr = router.promoteHarness({ harness: 'codex', pools: ['fast-coder'] });
      assert.equal(pr.ok, true);
      assert.equal(router.getPools()['fast-coder'][0].harness, 'codex');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Clippy omni sanitizeActions (6 new action kinds + save_memory tier)', () => {
  it('validates and sanitizes all 6 new actions cleanly', () => {
    const res1 = sanitizeActions([
      {
        kind: 'set_pool_priority',
        op: 'upsert-reset-card',
        tool: 'codex',
        pools: 'fast-coder,flagship',
        until: '2026-12-03',
        count: 3,
        leadDays: 3,
        summary: '3 张重置卡即将过期',
      },
      {
        kind: 'memory_manage',
        op: 'tier',
        targetId: 'mem-123',
        tier: 'wiki',
        title: '降级为 L2 百科',
      },
      {
        kind: 'sync_fleet',
        op: 'sync-hooks',
        machine: '*',
        summary: '同步 MCP 与洁净别名',
      },
    ]);
    assert.equal(res1.length, 3);
    assert.equal(res1[0].kind, 'set_pool_priority');
    assert.equal(res1[0].op, 'upsert-reset-card');
    assert.equal(res1[0].count, 3);
    assert.equal(res1[1].kind, 'memory_manage');
    assert.equal(res1[1].tier, 'wiki');
    assert.equal(res1[2].kind, 'sync_fleet');

    const res2 = sanitizeActions([
      { kind: 'manage_compute', op: 'prioritize', targetId: 'job_99' },
      { kind: 'clear_mesh_alerts', op: 'dismiss', project: 'proj_1', targetId: 'node_1' },
      { kind: 'download_papers', dois: '10.1109/TAP.2020.1234567, 10.1109/TAP.2021.7654321' },
    ]);
    assert.equal(res2.length, 3);
    assert.equal(res2[0].kind, 'manage_compute');
    assert.equal(res2[1].kind, 'clear_mesh_alerts');
    assert.equal(res2[2].kind, 'download_papers');
    assert.match(res2[2].dois, /10\.1109\/TAP\.2020\.1234567/);

    // Invalid payloads are dropped
    const bad = sanitizeActions([
      { kind: 'memory_manage', op: 'tier', targetId: '' },
      { kind: 'download_papers', dois: '', text: '' },
      { kind: 'clear_mesh_alerts', op: 'dismiss', project: '', targetId: '' },
    ]);
    assert.equal(bad.length, 0);
  });
});
