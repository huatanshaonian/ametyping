'use strict';
// A machine marked "not for HPC" (machine profile hpcExcluded, e.g. remote3080 serving embedding models) takes no queue jobs.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createComputeQueue } = require('../server/mesh-compute-queue');
const { createMeshStores } = require('../server/mesh/stores');

describe('hpcExcluded machines', () => {
  it('the queue refuses new local jobs for an excluded machine and holds back ones queued before', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-excl-'));
    try {
      const excluded = new Set();
      const t = 1797000000000;
      const probe = { at: t, hasGpu: true, gpus: [{ index: 0, uuid: 'GPU-aaa', busy: false }] };
      const q = createComputeQueue({ dataDir: tmp, now: () => t, getMachineProbe: () => probe, isExcluded: (m) => excluded.has(m) });
      const blocker = q.enqueue({ machine: 'remote3080', resource: 'gpu', mode: 'remote', command: 'a' });
      assert.equal(blocker.granted, true);
      const waiting = q.enqueue({ machine: 'remote3080', resource: 'gpu', mode: 'remote', command: 'b' });
      assert.equal(waiting.granted, false);

      excluded.add('remote3080');
      const r = q.enqueue({ machine: 'remote3080', resource: 'gpu', mode: 'remote', command: 'c' });
      assert.equal(r.ok, false);
      assert.match(r.msg, /不用于 HPC/);
      q.complete(blocker.job.id, { ok: true });
      const w = q.list({ machine: 'remote3080' }).jobs.find((j) => j.id === waiting.job.id);
      assert.equal(w.status, 'queued');
      assert.match(w.waitReason, /不用于 HPC/);
      // other machines and cloud providers are unaffected
      assert.equal(q.enqueue({ machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'd' }).granted, true);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('the profile flag is kept when a save leaves it out (dashboard form) and cleared only explicitly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-excl-p-'));
    try {
      const reconciled = [];
      const ctx = { dataDir: tmp, machines: new Map(), fsCatalog: null };
      ctx.computeQueue = { reconcile: () => reconciled.push(1), topologyFor: () => ({ gpus: [], numaNodes: [] }), list: () => ({ jobs: [] }), healthFor: () => undefined };
      const s = createMeshStores(ctx);
      s.saveMachineProfile({ machine: 'remote3080', role: 'embedding', hpcExcluded: true });
      assert.equal(s.isHpcExcluded('remote3080'), true);
      s.saveMachineProfile({ machine: 'remote3080', role: 'embedding 服务' });
      assert.equal(s.isHpcExcluded('remote3080'), true, 'kept');
      assert.equal(s.machinesSummary().find((m) => m.machine === 'remote3080').hpcExcluded, true);
      s.saveMachineProfile({ machine: 'remote3080', role: 'x', hpcExcluded: false });
      assert.equal(s.isHpcExcluded('remote3080'), false);
      assert.ok(reconciled.length >= 3);
      assert.equal(createMeshStores({ ...ctx }).isHpcExcluded('dell97'), false);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
