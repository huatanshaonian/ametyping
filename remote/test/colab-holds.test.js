'use strict';
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createComputeQueue } = require('../server/mesh-compute-queue');
const { createColabHolds } = require('../server/mesh/colab-holds');
const { createHpcTools } = require('../server/hpc/mcp');
const { createComputeDispatcher } = require('../agent/compute-dispatcher');

function setup(t, state = 'working') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hold-'));
  const stopped = [], messages = [], updates = [];
  const q = createComputeQueue({ dataDir, onStopColabSession: h => stopped.push(h.jobId) });
  t.after(() => { q.releaseColab(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const spec = { machine: 'gw', providerType: 'colab', mode: 'remote', projectId: 'p', nodeId: 'w',
    batchId: 'wave', colabGpu: 'H100', fallbackGpus: ['A100'], command: 'exit 1' };
  const jobId = q.enqueue(spec).job.id;
  q.complete(jobId, { ok: false, exitCode: 1, colabActiveGpu: 'A100', reusableSessionId: 's' });
  const nodes = ['worker', 'master'].map(role => ({ id: role[0], role, machine: 'pc', sessionId: role }));
  const ctx = {
    data: { projects: [{ id: 'p', nodes }] },
    deliverToNode: async (p, n, msg) => messages.push([n.id, msg]),
    liveSessionOf: () => ({ state }),
  };
  const sock = { send(json) {
    const d = JSON.parse(json);
    updates.push(d);
    holds.onResult('gw', { ...d, ok: true });
  } };
  const holds = createColabHolds(ctx, q, () => ({ machine: 'gw', sock }));
  const api = (sessionId, machine = 'pc') => (action, requestId) => createHpcTools({
    mesh: { computeQueue: q, colabHolds: holds }, caller: { sessionId, machine },
  }).call('hpc_colab_hold', { jobId, action, requestId, minutes: 10 });
  const change = s => { state = s; holds.onState('pc', [{ id: 'worker', state }]); };
  return { q, spec, jobId, stopped, messages, updates, change, api, worker: api('worker'), master: api('master') };
}

it('failure remains failed, queue reads preserve the card, later same-batch submission consumes it', async t => {
  const { q, worker, master, spec, stopped } = setup(t);
  assert.equal(q.list().jobs[0].status, 'failed');
  const req = await worker('request');
  const next = q.enqueue(spec).job;
  assert.equal(next.reuseSessionId, 's');
  assert.equal(next.reuseGpu, 'A100');
  assert.equal((await master('approve', req.request.id)).ok, false);
  assert.deepEqual(stopped, []);
});

it('only the bound Master may approve and only the owner can confirm an idle question', async t => {
  const { worker, master, api, messages, updates, change, stopped, jobId } = setup(t, 'idle');
  const r = await worker('request');
  const id = r.request.id;
  assert.deepEqual(messages.map(m => m[0]), ['m', 'w']);
  assert.equal((await worker('approve', id)).ok, false);
  assert.equal((await api('master', 'other')('approve', id)).ok, false);
  assert.equal((await master('approve', 'old')).ok, false);
  assert.equal((await master('approve', id)).until, r.until);
  assert.equal((await master('confirm', r.confirmationId)).ok, false);
  assert.equal((await worker('confirm', id)).ok, false);
  assert.equal((await worker('confirm', r.confirmationId)).until, r.until + 600000);
  assert.equal(updates.at(-1).until, r.until + 600000);
  assert.equal((await master('approve', id)).ok, false);
  change('working');
  change('idle');
  assert.notEqual((await worker('status')).confirmationId, r.confirmationId);
  await master('release');
  assert.deepEqual(stopped, [jobId]);
});

it('no response after approval releases even if the prompt wakes the node', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { worker, master, change, stopped, jobId } = setup(t);
  const r = await worker('request');
  assert.equal((await master('approve', r.request.id)).until, r.until + 600000);
  change('idle');
  change('working');
  const q = await worker('status');
  assert.equal(q.confirmBy, Date.now() + 120000);
  t.mock.timers.tick(120000);
  assert.deepEqual(stopped, [jobId]);
  assert.equal((await worker('confirm', q.confirmationId)).ok, false);
});

it('rejection and unanswered requests never extend the initial lease', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { worker, master, stopped, jobId } = setup(t);
  const r = await worker('request');
  assert.equal(r.until, Date.now() + 900000);
  assert.equal((await master('reject', r.request.id)).until, r.until);
  await worker('request');
  t.mock.timers.tick(900000);
  assert.deepEqual(stopped, [jobId]);
});

it('gateway only updates the current idle job and expires on the revised deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const stopped = [], sent = [];
  const d = createComputeDispatcher({
    controlOn: () => true, sendJSON: m => sent.push(m), isOnline: () => true,
    createQjobs: () => ({}), createCloudJobs: () => null,
    stopColab: async sid => stopped.push(sid),
    runColab: async () => ({ exitCode: 1, gpu: 'H100', sessionId: 's', sessionKept: true }),
  });
  d.runRemoteColab({ jobId: 'j', command: 'exit 1' });
  await new Promise(resolve => setImmediate(resolve));
  const until = sent.find(m => m.t === 'compute-done').colab.holdUntil;
  assert.equal(until, Date.now() + 900000);
  d.updateColabHold({ jobId: 'old', sessionId: 's', until: until + 60000 });
  assert.equal(sent.at(-1).ok, false);
  d.updateColabHold({ jobId: 'j', sessionId: 's', until: until + 60000 });
  assert.equal(sent.at(-1).ok, true);
  t.mock.timers.tick(900000);
  assert.deepEqual(stopped, []);
  t.mock.timers.tick(60000);
  assert.deepEqual(stopped, ['s']);
});

it('MCP submit → gateway → failure notification → approved hold → same-batch reuse', async t => {
  const { createMeshHpc } = require('../server/mesh/hpc');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-flow-'));
  const executions = [], events = [], stops = [];
  const nodes = ['worker', 'master'].map(role => ({ id: role[0], role, machine: 'pc', sessionId: role }));
  const sock = { readyState: 1, remoteControlAllowed: true, send(json) {
    const d = JSON.parse(json);
    if (d.t === 'colab-exec') gateway.runRemoteColab(d);
    if (d.t === 'colab-hold') gateway.updateColabHold(d);
    if (d.t === 'colab-stop-session') gateway.stopIdleColabSession(d.sessionId, d.jobId);
  } };
  const mesh = createMeshHpc({
    dataDir, data: { projects: [{ id: 'p', nodes }] },
    machines: new Map([['gw', { sockets: [sock] }]]), onChange() {},
    emitEvent: async e => events.push(e), liveSessionOf: () => ({ state: 'working' }), deliverToNode: async () => {},
  });
  const gateway = createComputeDispatcher({
    controlOn: () => true, isOnline: () => true, createQjobs: () => ({}), createCloudJobs: () => null,
    stopColab: async sid => stops.push(sid),
    runColab: async opts => {
      executions.push(opts);
      return { exitCode: 1, gpu: 'A100', sessionId: 'live', sessionKept: true };
    },
    sendJSON(d) {
      if (d.t === 'compute-done') mesh.onComputeDone('gw', d);
      if (d.t === 'colab-hold-result') mesh.colabHolds.onResult('gw', d);
    },
  });
  t.after(() => { mesh.computeQueue.releaseColab(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const worker = createHpcTools({ mesh, caller: { machine: 'pc', nodeId: 'w', projectId: 'p' } });
  const master = createHpcTools({ mesh, caller: { machine: 'pc', sessionId: 'master' } });
  const spec = { machine: 'gw', providerType: 'colab', projectId: 'p', nodeId: 'w',
    batchId: 'wave', colabGpu: 'H100', fallbackGpus: ['A100'], command: 'exit 1' };
  const jobId = (await worker.call('hpc_submit', spec)).job.id;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executions[0].reuseSession, 'auto');
  assert.match(events[0].tail, /A100.*hpc_colab_hold/);
  const r = await worker.call('hpc_colab_hold', { jobId, action: 'request', minutes: 5 });
  const ok = await master.call('hpc_colab_hold', { jobId, action: 'approve', requestId: r.request.id });
  assert.equal(ok.until, r.until + 300000);
  const second = await worker.call('hpc_submit', spec);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executions[1].reuseSessionId, 'live');
  assert.equal(executions[1].reuseGpu, 'A100');
  assert.deepEqual(stops, []);
  await master.call('hpc_colab_hold', { jobId: second.job.id, action: 'release' });
  assert.deepEqual(stops, ['live']);
});

it('a refused balance check or a failed detached launch releases the handed-off VM', async () => {
  const { runColabJob } = require('../agent/colab-runner');
  const calls = [];
  const result = await runColabJob({
    jobId: 'job_quota', command: 'exit 1', reuseSessionId: 'live', minBalanceCcu: 15,
    execFn: async (bin, args) => {
      calls.push(args[0]);
      return { ok: true, code: 0, stdout: 'Current balance: 1.00 compute units', stderr: '' };
    },
  });
  assert.equal(result.rejectedByQuota, true);
  assert.deepEqual(calls, ['usage', 'stop']);
  const stopped = [];
  const d = createComputeDispatcher({
    controlOn: () => true, isOnline: () => true, createQjobs: () => ({}), sendJSON() {},
    createCloudJobs: () => ({ has: () => false, start: () => ({ ok: false }) }),
    stopColab: async sid => stopped.push(sid),
  });
  d.runRemoteColab({ jobId: 'job_start', command: 'exit 1', reuseSessionId: 'live' });
  assert.deepEqual(stopped, ['live']);
});

it('holds multiple GPU models concurrently without clobbering, and hands a held A100 directly to another task while notifying owner A', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hold-multi-'));
  const stopped = [], messages = [], updates = [];
  let holds;
  const q = createComputeQueue({
    dataDir,
    onStopColabSession: h => stopped.push(h.sessionId),
    onColabTakeover: (held, nextJob, mode) => holds.notifyTakeover(held, nextJob, mode),
  });
  t.after(() => { q.releaseColab(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  q.registerProvider({ id: 'colab', status: 'active', meta: { machine: 'gw', available: true } });

  const nodes = [
    { id: 'wA', role: 'worker', machine: 'pc', sessionId: 'sessA' },
    { id: 'wB', role: 'worker', machine: 'pc', sessionId: 'sessB' },
    { id: 'm', role: 'master', machine: 'pc', sessionId: 'master' },
  ];
  const ctx = {
    data: { projects: [{ id: 'p', nodes }] },
    deliverToNode: async (_p, n, msg) => messages.push([n.id, msg]),
    liveSessionOf: () => ({ state: 'working' }),
  };
  const sock = { send(json) {
    const d = JSON.parse(json);
    updates.push(d);
    holds.onResult('gw', { ...d, ok: true });
  } };
  holds = createColabHolds(ctx, q, () => ({ machine: 'gw', sock }));
  const callHold = (sessionId, args) => createHpcTools({
    mesh: { computeQueue: q, colabHolds: holds }, caller: { sessionId, machine: 'pc' },
  }).call('hpc_colab_hold', args);

  // Worker A runs A100 and Worker B runs L4 in parallel; both finish and enter the multi-GPU hold pool
  const jA = q.enqueue({ machine: 'gw', providerType: 'colab', mode: 'remote', projectId: 'p', nodeId: 'wA', batchId: 'batchA', colabGpu: 'A100', fallbackGpus: [], command: 'echo A' }).job;
  const jL4 = q.enqueue({ machine: 'gw', providerType: 'colab', mode: 'remote', projectId: 'p', nodeId: 'wB', batchId: 'batchL4', colabGpu: 'L4', fallbackGpus: [], reuseSession: true, command: 'echo L4' }).job;
  assert.equal(jA.status, 'running');
  assert.equal(jL4.status, 'running');
  q.complete(jA.id, { ok: true, exitCode: 0, colabActiveGpu: 'A100', reusableSessionId: 'sid_a100' });
  q.complete(jL4.id, { ok: true, exitCode: 0, colabActiveGpu: 'L4', reusableSessionId: 'sid_l4' });
  assert.equal(q.colabHolds().length, 2);
  assert.deepEqual(stopped, []);

  // Launching an unrelated T4 job does NOT kill held A100 or held L4
  const jT4 = q.enqueue({ machine: 'gw', providerType: 'colab', mode: 'remote', colabGpu: 'T4', fallbackGpus: [], command: 'echo T4' }).job;
  assert.equal(jT4.status, 'running');
  assert.equal(q.colabHolds().length, 2);
  assert.deepEqual(stopped, []);

  // Worker A requests hold extension on A100; releasing L4 leaves A100 intact
  const reqA = await callHold('sessA', { jobId: jA.id, action: 'request', minutes: 10, reason: 'post-check' });
  assert.equal(reqA.ok, true);
  assert.equal((await callHold('master', { jobId: jL4.id, action: 'release' })).ok, true);
  assert.deepEqual(stopped, ['sid_l4']);
  assert.equal(q.colabHold({ jobId: jA.id })?.sessionId, 'sid_a100');

  // Now Worker B (different batch/node) submits a job requesting A100:
  // -> A100 is handed directly to B (no colab stop), A's pending request is closed, and A is notified!
  const jB = q.enqueue({ machine: 'gw', providerType: 'colab', mode: 'remote', projectId: 'p', nodeId: 'wB', batchId: 'batchB', colabGpu: 'A100', fallbackGpus: [], label: 'TaskB-A100', command: 'echo B' }).job;
  assert.equal(jB.status, 'running');
  assert.equal(jB.reuseSessionId, 'sid_a100');
  assert.equal(jB.reuseGpu, 'A100');
  assert.deepEqual(stopped, ['sid_l4'], 'must NOT stop A100 when handing directly to B');
  assert.equal((await callHold('master', { jobId: jA.id, action: 'approve', requestId: reqA.request.id })).ok, false);
  const noticeToA = messages.find(([nid, msg]) => nid === 'wA' && /接手占用/.test(msg));
  assert.ok(noticeToA, `expected takeover notice to wA, got ${JSON.stringify(messages)}`);
  assert.match(noticeToA[1], /A100.*TaskB-A100.*排队等待/);

  // Gateway dispatcher keeps two idle GPU sessions independently and stops all on shutdown
  const gwStopped = [];
  const d = createComputeDispatcher({
    controlOn: () => true, sendJSON() {}, isOnline: () => true,
    createQjobs: () => ({}), createCloudJobs: () => null,
    stopColab: async sid => gwStopped.push(sid),
    runColab: async ({ jobId, gpu, reuseSession }) => ({ ok: true, exitCode: 0, gpu, sessionId: `gw_${jobId}`, sessionKept: reuseSession !== false }),
  });
  d.runRemoteColab({ jobId: 'a1', gpu: 'A100', fallbackGpus: [], command: 'echo 1' });
  d.runRemoteColab({ jobId: 'l1', gpu: 'L4', fallbackGpus: [], reuseSession: true, command: 'echo 2' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(gwStopped, [], 'second held GPU must NOT clobber first held GPU on gateway');
  // Running unrelated T4 on gateway must NOT kill held A100 or L4
  d.runRemoteColab({ jobId: 't1', gpu: 'T4', fallbackGpus: [], reuseSession: false, command: 'echo 3' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(gwStopped, []);
  await d.shutdownColabJobs(1000);
  assert.deepEqual(gwStopped.sort(), ['gw_a1', 'gw_l1']);
});
