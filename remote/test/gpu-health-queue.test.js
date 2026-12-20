'use strict';
// GPU loss / Xid detection, memGiB admission (server/mesh-compute-queue.js) and the probe side (agent/compute-probe.js).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createComputeQueue } = require('../server/mesh-compute-queue');
const { buildRemoteComputeEnv } = require('../server/mesh/hpc');
const { parseNvidiaSmiOutput, parseXidLines, probeGpu, probeMem } = require('../agent/compute-probe');

const U0 = 'GPU-0ccdbd25-726f-8301-4f99-c4ef15fb7833';
const U1 = 'GPU-da5bd5e6-5c42-bd3e-18bf-c49831e6e841';
const gpu = (index, uuid) => ({ index, uuid, name: 'NVIDIA GeForce RTX 4090', busy: false, numaNode: index, memTotalMiB: 24564 });

function setup(probeRef, extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-gh-'));
  let t = 1797000000000;
  const changes = [];
  const q = createComputeQueue({
    dataDir: tmp,
    now: () => t,
    getMachineProbe: (m) => (m === 'dell97' ? { at: t, ...probeRef.p } : null),
    onHealthChange: (m, h, prev) => changes.push({ m, degraded: h.degraded, was: prev.degraded, reasons: h.reasons }),
    ...extra,
  });
  return { q, tmp, changes, tick: (ms = 15000) => { t += ms; return t; }, now: () => t, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

describe('GPU health: baseline, loss, Xid', () => {
  it('learns the cards, holds back new GPU jobs after one falls off (two probes in a row), alerts once, recovers', () => {
    const ref = { p: { hasGpu: true, gpus: [gpu(0, U0), gpu(1, U1)], numaNodes: [{ id: 0, cpuList: '0-25', cpuCount: 26 }, { id: 1, cpuList: '26-51', cpuCount: 26 }] } };
    const s = setup(ref);
    try {
      s.q.observeProbe('dell97', ref.p);
      assert.equal(s.q.healthFor('dell97').expectedGpus, 2);
      assert.equal(s.q.healthFor('dell97').degraded, false);

      // GPU 0 falls off the bus: nvidia-smi lists only GPU 1
      ref.p = { ...ref.p, gpus: [gpu(1, U1)] };
      s.tick();
      s.q.observeProbe('dell97', ref.p);
      assert.equal(s.q.healthFor('dell97').degraded, false, 'one probe is not enough');
      s.tick();
      s.q.observeProbe('dell97', ref.p);
      const h = s.q.healthFor('dell97');
      assert.equal(h.degraded, true);
      assert.match(h.reasons[0], /少了 1 张卡.*0ccdbd25/);
      assert.equal(s.changes.length, 1);
      assert.equal(s.changes[0].degraded, true);

      // the remaining card is NOT handed out (it failed CUDA/NCCL jobs on 12-15)
      const j = s.q.enqueue({ machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'train' });
      assert.equal(j.granted, false);
      assert.match(j.job.waitReason, /显卡异常，暂停派发新的 GPU 作业/);
      // CPU jobs still run
      const c = s.q.enqueue({ machine: 'dell97', resource: 'cpu', mode: 'remote', command: 'mesh' });
      assert.equal(c.granted, true);

      s.tick();
      s.q.observeProbe('dell97', ref.p);
      assert.equal(s.changes.length, 1, 'no repeated alert');

      // after the reboot both cards are back
      ref.p = { ...ref.p, gpus: [gpu(0, U0), gpu(1, U1)] };
      s.tick();
      s.q.observeProbe('dell97', ref.p);
      assert.equal(s.q.healthFor('dell97').degraded, false);
      assert.equal(s.changes.length, 2);
      assert.equal(s.changes[1].degraded, false);
      s.q.reconcile();
      assert.equal(s.q.list({ machine: 'dell97' }).jobs.find((x) => x.id === j.job.id).status, 'running');
    } finally { s.cleanup(); }
  });

  it('a timed-out nvidia-smi does not count as a lost card', () => {
    const ref = { p: { hasGpu: true, gpus: [gpu(0, U0), gpu(1, U1)] } };
    const s = setup(ref);
    try {
      s.q.observeProbe('dell97', ref.p);
      for (let i = 0; i < 3; i++) {
        s.tick();
        s.q.observeProbe('dell97', { hasGpu: false, gpus: [], gpuError: 'nvidia-smi 超时', gpuTimeout: true });
      }
      assert.equal(s.q.healthFor('dell97').degraded, false);
      assert.equal(s.changes.length, 0);
    } finally { s.cleanup(); }
  });

  it('an nvidia-smi error with no output, seen twice, counts as loss', () => {
    const ref = { p: { hasGpu: true, gpus: [gpu(0, U0), gpu(1, U1)] } };
    const s = setup(ref);
    try {
      s.q.observeProbe('dell97', ref.p);
      ref.p = { hasGpu: false, gpus: [], gpuError: 'Unable to determine the device handle for GPU0000:73:00.0: Unknown Error' };
      s.q.observeProbe('dell97', ref.p);
      s.q.observeProbe('dell97', ref.p);
      const h = s.q.healthFor('dell97');
      assert.equal(h.degraded, true);
      assert.ok(h.reasons.some((r) => /只剩 0 张/.test(r)));
      assert.ok(h.reasons.some((r) => /nvidia-smi 报错/.test(r)));
      // the baseline is not lowered by a broken probe
      assert.equal(h.expectedGpus, 2);
    } finally { s.cleanup(); }
  });

  it('a critical Xid degrades at once even with all cards listed; a harmless Xid does not; reset accepts it', () => {
    const ref = { p: { hasGpu: true, gpus: [gpu(0, U0), gpu(1, U1)], xid: [] } };
    const s = setup(ref);
    try {
      s.q.observeProbe('dell97', ref.p);
      ref.p = { ...ref.p, xid: [{ at: s.now() - 1000, bus: '0000:73:00', code: 13, msg: 'Graphics Exception' }] };
      s.q.observeProbe('dell97', ref.p);
      assert.equal(s.q.healthFor('dell97').degraded, false, 'Xid 13 is an application fault');

      ref.p = { ...ref.p, xid: [...ref.p.xid, { at: s.now(), bus: '0000:73:00', code: 79, msg: 'GPU has fallen off the bus.' }] };
      s.q.observeProbe('dell97', ref.p);
      const h = s.q.healthFor('dell97');
      assert.equal(h.degraded, true);
      assert.match(h.reasons[0], /Xid 79.*0000:73:00/);

      s.tick();
      const r = s.q.setSlots({ machine: 'dell97', resetGpuBaseline: true });
      assert.equal(r.health.degraded, false);
      assert.equal(s.changes.at(-1).degraded, false);
      s.q.observeProbe('dell97', ref.p);
      assert.equal(s.q.healthFor('dell97').degraded, false, 'Xid older than the reset is ignored');
    } finally { s.cleanup(); }
  });

  it('the baseline survives a server restart; old agents without uuid are judged by count', () => {
    const ref = { p: { hasGpu: true, gpus: [gpu(0, U0), gpu(1, U1)] } };
    const s = setup(ref);
    try {
      s.q.observeProbe('dell97', ref.p);
      const q2 = createComputeQueue({ dataDir: s.tmp, now: s.now, getMachineProbe: () => ({ at: s.now(), ...ref.p }) });
      ref.p = { hasGpu: true, gpus: [{ index: 1, name: 'x', busy: false, numaNode: 1 }] }; // no uuid
      q2.observeProbe('dell97', ref.p);
      q2.observeProbe('dell97', ref.p);
      const h = q2.healthFor('dell97');
      assert.equal(h.degraded, true);
      assert.match(h.reasons[0], /只剩 1 张，应有 2 张/);
    } finally { s.cleanup(); }
  });
});

describe('memGiB admission', () => {
  const probe = { hasGpu: true, gpus: [gpu(0, U0), gpu(1, U1)], numaNodes: [{ id: 0, cpuList: '0-25', cpuCount: 26 }, { id: 1, cpuList: '26-51', cpuCount: 26 }], memTotalMiB: 128 * 1024, memAvailMiB: 120 * 1024 };

  it('two 70 GiB jobs on a 128 GiB machine run one after the other; jobs without memGiB are unaffected', () => {
    const s = setup({ p: probe });
    try {
      const a = s.q.enqueue({ machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'mom a', memGiB: 70 });
      const b = s.q.enqueue({ machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'mom b', memGiB: 70 });
      assert.equal(a.granted, true);
      assert.equal(a.job.memGiB, 70);
      assert.equal(b.granted, false);
      assert.match(b.job.waitReason, /内存不足.*已占用\/申报 70 GiB/);
      const c = s.q.enqueue({ machine: 'dell97', resource: 'cpu', mode: 'remote', command: 'small' });
      assert.equal(c.granted, true, 'no memGiB: old behaviour');
      s.q.complete(a.job.id, { ok: true });
      assert.equal(s.q.list({ machine: 'dell97' }).jobs.find((x) => x.id === b.job.id).status, 'running');
    } finally { s.cleanup(); }
  });

  it('a running job that uses more than it stated is counted by its real use (agent heartbeat)', () => {
    const s = setup({ p: probe });
    try {
      const a = s.q.enqueue({ machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'p0-063', memGiB: 45 });
      assert.equal(a.granted, true);
      // stated 45 GiB, holds 90.7 (dell97 12-19)
      s.q.heartbeat(a.job.id, { memUsedGiB: 90.7, memPeakGiB: 92.1 });
      const b = s.q.enqueue({ machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'p0-080', memGiB: 45 });
      assert.equal(b.granted, false, '45 + 45 would pass on statements alone');
      assert.match(b.job.waitReason, /已占用\/申报 91 GiB/);
      const ja = s.q.list({ machine: 'dell97' }).jobs.find((x) => x.id === a.job.id);
      assert.equal(ja.memPeakGiB, 92.1);
      // a heartbeat without numbers (Windows, old agent) changes nothing
      s.q.heartbeat(a.job.id, {});
      assert.equal(s.q.list({ machine: 'dell97' }).jobs.find((x) => x.id === a.job.id).memUsedGiB, 90.7);
      s.q.complete(a.job.id, { ok: false, reason: 'oom', memPeakGiB: 95.3 });
      const done = s.q.list({ machine: 'dell97' }).jobs.find((x) => x.id === a.job.id);
      assert.equal(done.memPeakGiB, 95.3);
      assert.equal(s.q.list({ machine: 'dell97' }).jobs.find((x) => x.id === b.job.id).status, 'running');
    } finally { s.cleanup(); }
  });

  it('rejects impossible and invalid requests, and waits when other programs hold the memory', () => {
    const ref = { p: { ...probe, memAvailMiB: 20 * 1024 } };
    const s = setup(ref);
    try {
      const big = s.q.enqueue({ machine: 'dell97', resource: 'cpu', mode: 'remote', command: 'x', memGiB: 200 });
      assert.equal(big.granted, false);
      assert.match(big.job.waitReason, /超过可分配上限/);
      assert.equal(s.q.enqueue({ machine: 'dell97', resource: 'cpu', command: 'x', memGiB: -1 }).ok, false);
      const busy = s.q.enqueue({ machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'y', memGiB: 40 });
      assert.equal(busy.granted, false);
      assert.match(busy.job.waitReason, /当前可用内存 20 GiB/);
    } finally { s.cleanup(); }
  });
});

describe('probe side', () => {
  it('parses the uuid column and drops a card whose values are unreadable', () => {
    const out = [
      '0, NVIDIA GeForce RTX 4090, 00000000:73:00.0, GPU-0ccdbd25-726f-8301-4f99-c4ef15fb7833, [Unknown Error], [Unknown Error], [Unknown Error]',
      '1, NVIDIA GeForce RTX 4090, 00000000:A6:00.0, GPU-da5bd5e6-5c42-bd3e-18bf-c49831e6e841, 3, 1, 24564',
    ].join('\n');
    const gpus = parseNvidiaSmiOutput(out, { readNumaNode: () => 1 });
    assert.equal(gpus.length, 1);
    assert.equal(gpus[0].index, 1);
    assert.equal(gpus[0].uuid, U1);
    assert.equal(gpus[0].memTotalMiB, 24564);
    // the old 6-column format still parses
    assert.equal(parseNvidiaSmiOutput('0, RTX, 00000000:73:00.0, 5, 100, 24564', { readNumaNode: () => null })[0].memUsedMiB, 100);
  });

  it('keeps the cards nvidia-smi printed when it exits non-zero, and reports the error', () => {
    const r = probeGpu({
      readNumaNode: () => null,
      execFileSync: () => {
        const e = new Error('Command failed');
        e.status = 15;
        e.stdout = '1, NVIDIA GeForce RTX 4090, 00000000:A6:00.0, GPU-da5bd5e6-5c42-bd3e-18bf-c49831e6e841, 0, 1, 24564\n';
        e.stderr = 'Unable to determine the device handle for GPU0000:73:00.0: Unknown Error\n';
        throw e;
      },
    });
    assert.equal(r.gpus.length, 1);
    assert.match(r.gpuError, /Unknown Error/);
    const none = probeGpu({ execFileSync: () => { const e = new Error('spawn nvidia-smi ENOENT'); e.code = 'ENOENT'; throw e; } });
    assert.deepEqual(none, { hasGpu: false, gpus: [], gpuBusy: false });
    const slow = probeGpu({ execFileSync: () => { const e = new Error('timeout'); e.code = 'ETIMEDOUT'; throw e; } });
    assert.equal(slow.gpuTimeout, true);
  });

  it('parses Xid lines from journalctl -o short-unix', () => {
    // as printed on dell97: newer line first
    const out = [
      '1797251062.200000 dell-Precision-7920-Tower kernel: NVRM: Xid (PCI:0000:73:00): 154, GPU recovery action changed from 0x0 (None) to 0x1 (PF FLR)',
      '1797251062.123456 dell-Precision-7920-Tower kernel: NVRM: Xid (PCI:0000:73:00): 79, GPU has fallen off the bus.',
      '-- No entries --',
    ].join('\n');
    const x = parseXidLines(out);
    assert.equal(x.length, 2);
    assert.deepEqual([x[0].code, x[0].bus, x[0].at], [79, '0000:73:00', 1797251062123]);
    assert.equal(x[1].code, 154);
  });

  it('reads MemTotal / MemAvailable on Linux', () => {
    const fsImpl = { readFileSync: () => 'MemTotal:       131602168 kB\nMemFree:  1 kB\nMemAvailable:   127000000 kB\n' };
    const m = probeMem({ platform: 'linux', fsImpl });
    assert.equal(m.memTotalMiB, Math.round(131602168 / 1024));
    assert.equal(m.memAvailMiB, Math.round(127000000 / 1024));
  });

  it('job env pins CUDA device order to PCI bus order', () => {
    const env = buildRemoteComputeEnv({ id: 'qjob_x', assignedGpus: [1] });
    assert.equal(env.CUDA_DEVICE_ORDER, 'PCI_BUS_ID');
    assert.equal(env.CUDA_VISIBLE_DEVICES, '1');
  });
});
