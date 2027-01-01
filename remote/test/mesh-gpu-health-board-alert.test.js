'use strict';
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMesh } = require('../server/mesh');

const U0 = 'GPU-0ccdbd25-726f-8301-4f99-c4ef15fb7833';
const U1 = 'GPU-da5bd5e6-5c42-bd3e-18bf-c49831e6e841';
const gpu = (index, uuid, busy = false) => ({
  index,
  uuid,
  name: 'NVIDIA GeForce RTX 4090',
  busy,
  numaNode: index,
  memTotalMiB: 24564,
  memUsedMiB: busy ? 12000 : 100,
});

describe('GPU health degraded -> project board @master alert', () => {
  const dirs = [];
  const meshes = [];

  afterEach(() => {
    while (meshes.length) {
      try { meshes.pop().watchdog.stop(); } catch {}
    }
    while (dirs.length) {
      fs.rmSync(dirs.pop(), { recursive: true, force: true });
    }
  });

  function setupMesh({ withNotify = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-gpu-health-board-'));
    dirs.push(dir);
    const pushed = [];
    const sent = [];
    const ws = { readyState: 1, remoteControlAllowed: true, send() {} };
    const sessions = new Map([
      ['sid_m_a', { id: 'sid_m_a', state: 'idle', perms: [] }],
      ['sid_w_a', { id: 'sid_w_a', state: 'idle', perms: [] }],
      ['sid_m_b', { id: 'sid_m_b', state: 'idle', perms: [] }],
      ['sid_m_c', { id: 'sid_m_c', state: 'idle', perms: [] }],
      ['sid_m_d', { id: 'sid_m_d', state: 'idle', perms: [] }],
    ]);
    const machineObj = {
      name: 'dell97',
      online: true,
      control: true,
      sessions,
      sockets: new Set([ws]),
      computeProbe: {
        at: Date.now(),
        hasGpu: true,
        gpus: [gpu(0, U0), gpu(1, U1)],
        numaNodes: [{ id: 0, cpuList: '0-25', cpuCount: 26 }, { id: 1, cpuList: '26-51', cpuCount: 26 }],
      },
    };
    const machines = new Map([['dell97', machineObj]]);
    const mesh = createMesh({
      dataDir: dir,
      machines,
      notify: withNotify ? (msg) => { pushed.push(msg); return { sent: 1, of: 1 }; } : null,
      dispatchControl: async (_m, payload) => { sent.push(payload); return { ok: true }; },
    });
    meshes.push(mesh);
    mesh.computeQueue.observeProbe('dell97', machineObj.computeProbe);
    return { mesh, machineObj, pushed, sent };
  }

  it('posts one consolidated @master alert per active project with queued local GPU jobs and posts a quiet recovery notice', async () => {
    const { mesh, machineObj, pushed, sent } = setupMesh({ withNotify: true });

    // Project A: active, will have 2 running + 2 queued GPU jobs on dell97
    const projA = mesh.saveProject({ name: 'ProjA' }).project.id;
    const masterA = mesh.upsertNode(projA, { role: 'master', alias: 'leadA', machine: 'dell97', sessionId: 'sid_m_a', tool: 'claude' }).node;
    const workerA = mesh.upsertNode(projA, { role: 'worker', alias: 'wA', machine: 'dell97', sessionId: 'sid_w_a', tool: 'claude', fromNodeId: masterA.id }).node;

    // Project B: active, only queued CPU job (not affected by GPU degradation)
    const projB = mesh.saveProject({ name: 'ProjB' }).project.id;
    mesh.upsertNode(projB, { role: 'master', alias: 'master', machine: 'dell97', sessionId: 'sid_m_b', tool: 'claude' });

    // Project C: hard-paused, has queued GPU job -> should not be alerted
    const projC = mesh.saveProject({ name: 'ProjC' }).project.id;
    mesh.upsertNode(projC, { role: 'master', alias: 'master', machine: 'dell97', sessionId: 'sid_m_c', tool: 'claude' });

    // Project D: completed, has queued GPU job -> should not be alerted
    const projD = mesh.saveProject({ name: 'ProjD' }).project.id;
    mesh.upsertNode(projD, { role: 'master', alias: 'master', machine: 'dell97', sessionId: 'sid_m_d', tool: 'claude' });

    // Fill both GPU slots on dell97 so subsequent GPU submissions stay queued
    const run0 = mesh.computeQueue.enqueue({ projectId: projA, nodeId: workerA.id, machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'run0', label: 'case-run0' });
    const run1 = mesh.computeQueue.enqueue({ projectId: projA, nodeId: workerA.id, machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'run1', label: 'case-run1' });
    assert.equal(run0.granted, true);
    assert.equal(run1.granted, true);

    const qA1 = mesh.computeQueue.enqueue({ projectId: projA, nodeId: workerA.id, machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'q1', label: 'case-q1' }).job;
    const qA2 = mesh.computeQueue.enqueue({ projectId: projA, nodeId: workerA.id, machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'q2', label: 'case-q2' }).job;
    assert.equal(qA1.status, 'queued');
    assert.equal(qA2.status, 'queued');

    // Fill CPU NUMA slots so ProjB's CPU job is queued
    mesh.computeQueue.enqueue({ machine: 'dell97', resource: 'cpu', numa: 'all', mode: 'remote', command: 'cpu-hold' });
    const qB = mesh.computeQueue.enqueue({ projectId: projB, machine: 'dell97', resource: 'cpu', mode: 'remote', command: 'cpu-b', label: 'cpu-job' }).job;
    assert.equal(qB.status, 'queued');

    // Enqueue GPU jobs for ProjC (paused) and ProjD (completed)
    const qC = mesh.computeQueue.enqueue({ projectId: projC, machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'qc', label: 'case-c' }).job;
    const qD = mesh.computeQueue.enqueue({ projectId: projD, machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'qd', label: 'case-d' }).job;
    assert.equal(qC.status, 'queued');
    assert.equal(qD.status, 'queued');
    mesh.setProjectStatus(projC, 'paused', { by: 'ui' });
    mesh.setProjectStatus(projD, 'completed', { by: 'master' });

    // GPU 0 falls off the bus (two probes in a row trigger degraded)
    const degradedProbe = { ...machineObj.computeProbe, at: Date.now(), gpus: [gpu(1, U1)] };
    machineObj.computeProbe = degradedProbe;
    mesh.computeQueue.observeProbe('dell97', degradedProbe);
    assert.equal(mesh.readBoard({ projectId: projA }).entries.length, 0, 'one probe should not alert');

    mesh.computeQueue.observeProbe('dell97', { ...degradedProbe, at: Date.now() + 1000 });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.equal(pushed.length, 1);
    assert.match(pushed[0].title, /dell97 显卡异常/);

    const entriesA = mesh.readBoard({ projectId: projA }).entries;
    assert.equal(entriesA.length, 1);
    assert.equal(entriesA[0].agent, '算力巡检');
    assert.equal(entriesA[0].kind, 'alert');
    assert.match(entriesA[0].text, /^@master \[算力异常\] 机器 dell97 显卡降级/);
    assert.match(entriesA[0].text, /少了 1 张卡/);
    assert.match(entriesA[0].text, /2 个 GPU 作业/);
    assert.ok(entriesA[0].text.includes(qA1.id) && entriesA[0].text.includes(qA2.id));

    // Master of ProjA was woken via @master (even though its alias is 'leadA')
    const wakesToMasterA = sent.filter((p) => p.t === 'send' && p.id === 'sid_m_a');
    assert.equal(wakesToMasterA.length, 1);

    // ProjB (CPU-only), ProjC (paused), ProjD (completed) got no GPU degradation alert
    assert.equal(mesh.readBoard({ projectId: projB }).entries.length, 0);
    assert.equal(mesh.readBoard({ projectId: projC }).entries.length, 0);
    assert.equal(mesh.readBoard({ projectId: projD }).entries.filter((e) => e.agent === '算力巡检').length, 0);

    // A 3rd degraded probe must NOT duplicate the alert
    mesh.computeQueue.observeProbe('dell97', { ...degradedProbe, at: Date.now() + 2000 });
    await new Promise((r) => setImmediate(r));
    assert.equal(mesh.readBoard({ projectId: projA }).entries.length, 1);

    // Recovery: both GPUs back -> quiet recovery note (skipWake: true), no extra wake to Master
    const recoveredProbe = { ...machineObj.computeProbe, at: Date.now() + 5000, gpus: [gpu(0, U0), gpu(1, U1)] };
    machineObj.computeProbe = recoveredProbe;
    mesh.computeQueue.observeProbe('dell97', recoveredProbe);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.equal(pushed.length, 2);
    assert.equal(pushed[1].resolve, true);
    const entriesAfter = mesh.readBoard({ projectId: projA }).entries;
    assert.equal(entriesAfter.length, 2);
    assert.match(entriesAfter[1].text, /^\[算力恢复\] 机器 dell97 显卡已恢复/);
    assert.equal(sent.filter((p) => p.t === 'send' && p.id === 'sid_m_a').length, 1, 'recovery notice uses skipWake');
  });

  it('still posts @master board alert even when mobile notify is not configured', async () => {
    const { mesh, machineObj, sent } = setupMesh({ withNotify: false });
    const projA = mesh.saveProject({ name: 'NoNotifyProj' }).project.id;
    mesh.upsertNode(projA, { role: 'master', alias: 'master', machine: 'dell97', sessionId: 'sid_m_a', tool: 'claude' });

    // Occupy both GPUs, queue one GPU job
    mesh.computeQueue.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 'all', mode: 'remote', command: 'hold' });
    const q = mesh.computeQueue.enqueue({ projectId: projA, machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'wait', label: 'queued-case' }).job;
    assert.equal(q.status, 'queued');

    // Critical Xid 79 degrades immediately on first probe
    const xidProbe = {
      ...machineObj.computeProbe,
      at: Date.now(),
      xid: [{ at: Date.now(), bus: '0000:73:00', code: 79, msg: 'GPU has fallen off the bus.' }],
    };
    machineObj.computeProbe = xidProbe;
    mesh.computeQueue.observeProbe('dell97', xidProbe);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const entries = mesh.readBoard({ projectId: projA }).entries;
    assert.equal(entries.length, 1);
    assert.match(entries[0].text, /Xid 79/);
    assert.equal(sent.filter((p) => p.t === 'send' && p.id === 'sid_m_a').length, 1);
  });

  it('sends neither mobile push nor board alert when machine is hpcExcluded', async () => {
    const { mesh, machineObj, pushed } = setupMesh({ withNotify: true });
    const projA = mesh.saveProject({ name: 'ExcludedProj' }).project.id;
    mesh.upsertNode(projA, { role: 'master', alias: 'master', machine: 'dell97', sessionId: 'sid_m_a', tool: 'claude' });

    mesh.computeQueue.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 'all', mode: 'remote', command: 'hold' });
    const q = mesh.computeQueue.enqueue({ projectId: projA, machine: 'dell97', resource: 'gpu', mode: 'remote', command: 'wait', label: 'queued-case' }).job;
    assert.equal(q.status, 'queued');

    // Mark dell97 as hpcExcluded via machine-profiles route
    await mesh.handle(
      { method: 'POST' },
      {},
      new URL('http://localhost/api/mesh/machine-profiles'),
      '127.0.0.1',
      () => {},
      async () => JSON.stringify({ machine: 'dell97', hpcExcluded: true }),
      () => true,
    );

    const xidProbe = {
      ...machineObj.computeProbe,
      at: Date.now(),
      xid: [{ at: Date.now(), bus: '0000:73:00', code: 79, msg: 'GPU has fallen off the bus.' }],
    };
    machineObj.computeProbe = xidProbe;
    mesh.computeQueue.observeProbe('dell97', xidProbe);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.equal(pushed.length, 0);
    assert.equal(mesh.readBoard({ projectId: projA }).entries.length, 0);
  });
});
