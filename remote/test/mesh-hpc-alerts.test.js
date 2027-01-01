'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMesh } = require('../server/mesh');
const { createHpcAlerts, GRACE_MS } = require('../server/mesh/hpc-alerts');

describe('HPC failure escalation', () => {
  let dir, mesh, projectId, worker, master, pushed, sent, ws, sessions;
  const disk = () => JSON.parse(fs.readFileSync(path.join(dir, 'mesh-projects.json'), 'utf8'));
  const events = () => disk().projects[0].events.filter((e) => e.source === 'run');
  const enqueue = (extra = {}) => mesh.computeQueue.enqueue({
    projectId, nodeId: worker.id, machine: 'gpu', command: 'solver', label: 'case',
    resource: 'gpu', mode: 'remote', ...extra,
  }).job;
  const end = (job, exitCode = 2, extra = {}) => mesh.onComputeDone('gpu', { jobId: job.id, exitCode, tail: 'diagnostic', ...extra });
  const post = (node, text) => mesh.postBoard({ projectId, fromNodeId: node.id, text });
  const notify = (msg) => { pushed.push(msg); return { sent: 1, of: 1 }; };
  const restart = (data, extra = {}) => createHpcAlerts({ data, save() {}, notify, ...extra });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-hpc-alerts-'));
    pushed = [];
    sent = [];
    ws = { readyState: 1, remoteControlAllowed: true, send() {} };
    sessions = new Map(['sid1', 'sid2'].map((id) => [id, { id, state: 'idle', perms: [] }]));
    const machines = new Map([['gpu', { name: 'gpu', online: true, control: true, sessions, sockets: new Set([ws]) }]]);
    mesh = createMesh({ dataDir: dir, machines, notify, dispatchControl: async (m, p) => { sent.push(p); return { ok: true }; } });
    projectId = mesh.saveProject({ name: 'sub-data' }).project.id;
    master = mesh.upsertNode(projectId, { role: 'master', alias: 'master', machine: 'gpu', sessionId: 'sid1', tool: 'claude' }).node;
    worker = mesh.upsertNode(projectId, { role: 'worker', alias: 'batch', machine: 'gpu', sessionId: 'sid2', tool: 'claude', fromNodeId: master.id }).node;
  });
  afterEach(() => {
    mesh.watchdog.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ignores both late exits after cancellation and repeated agent reports', async () => {
    const cancelled = enqueue();
    mesh.computeQueue.cancel(cancelled.id);
    await end(cancelled, 1);
    await end(cancelled, 0);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(events().length, 0);
    const job = enqueue();
    await end(job);
    await end(job);
    await end(job, 0);
    assert.equal(events().length, 1);
    assert.equal(sent.filter((p) => p.t === 'send').length, 1);
    assert.equal(pushed.length, 0);
  });

  it('requires the responsible node, exact ID and disposition, then silences the batch summary', async () => {
    const a = enqueue({ batchId: 'P1' }), b = enqueue({ batchId: 'P1' });
    await end(a);
    const message = sent.find((p) => p.t === 'send');
    assert.equal(message.id, worker.sessionId);
    assert.ok(message.text.includes('[HPC已处理 ' + a.id + ']'));
    assert.match(message.text, /diagnostic/);
    const receipt = '[HPC已处理 ' + a.id + '] 超规模，已纳入尾单';
    await post(master, receipt);
    await post(worker, '[HPC已处理 ' + b.id + '] 已修正');
    await post(worker, '[HPC已处理 ' + a.id + '] 收到');
    await post(worker, '正在处理其他任务');
    assert.deepEqual(Object.keys(disk().hpcAlerts), [a.id]);
    const r = await post(worker, '[waiting 60m]\n' + receipt);
    assert.equal(events()[0].payload.escalation.seq, r.entry.seq);
    await end(b, 0);
    assert.equal(events()[1].kind, 'exit_err');
    assert.deepEqual(disk().hpcAlerts, {});
    assert.equal(pushed.length, 0);
  });

  it('keeps same-label jobs distinct, groups overdue siblings once and survives history eviction', async () => {
    const a = enqueue({ batchId: 'P1' }), b = enqueue({ batchId: 'P1' });
    await end(a);
    await end(b);
    assert.equal(events().length, 2);
    const data = disk();
    assert.deepEqual(Object.keys(data.hpcAlerts), [a.id, b.id]);
    data.projects[0].events = [];
    const alerts = restart(data);
    await alerts.tick(data.hpcAlerts[a.id].due - 1);
    assert.equal(pushed.length, 0);
    const due = data.hpcAlerts[b.id].due;
    await Promise.all([alerts.tick(due), alerts.tick(due)]);
    await restart(data).tick(due + GRACE_MS);
    assert.equal(pushed.length, 1);
    assert.ok(pushed[0].body.includes(a.id) && pushed[0].body.includes(b.id));
  });

  it('accepts a matching assistant reply, never user echoes, stale text or tools', async () => {
    const a = enqueue(), b = enqueue();
    await end(a);
    await end(b);
    const data = disk();
    const ack = (job) => '[HPC已处理 ' + job.id + '] 已核实投影异常并上报';
    const buf = Buffer.from([
      { type: 'user', message: { content: ack(a) } },
      { type: 'assistant', timestamp: '2000-01-01', message: { content: ack(a) } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: ack(a) }] } },
      { type: 'assistant', message: { content: ack(b) } },
    ].map((r) => JSON.stringify(r)).join('\n'));
    const vault = { list: ({ session }) => session === worker.sessionId ?
      [{ provider: 'claude', kind: 'native', machine: 'gpu', key: 'session', bytes: buf.length }] : [], data: () => [buf] };
    await restart(data, { getVault: () => vault }).tick(data.hpcAlerts[b.id].due);
    assert.equal(pushed.length, 1);
    assert.ok(pushed[0].body.includes(a.id));
    assert.equal(data.projects[0].events.find((e) => e.payload.jobId === b.id).payload.escalation.state, 'handled');
  });

  it('gives a paused project a fresh grace period and retries a failed push only while pending', async () => {
    const a = enqueue({ notifyMode: 'error_only' });
    await end(a);
    const data = disk(), proj = data.projects[0], due = data.hpcAlerts[a.id].due;
    const alerts = restart(data, { notify(msg) { pushed.push(msg); return { sent: 0, of: 1 }; } });
    proj.paused = true;
    await alerts.tick(due);
    proj.paused = false;
    await alerts.tick(due + 1);
    assert.equal(pushed.length, 0);
    await alerts.tick(due + 1 + GRACE_MS);
    assert.equal(pushed.length, 1);
    alerts.acknowledge(proj, worker, { text: '[HPC已处理 ' + a.id + '] 已上报' });
    await alerts.tick(due + 3 * GRACE_MS);
    assert.equal(pushed.length, 1);
  });

  it('routes dispatch failures to the owner and discards pending escalations on project completion', async () => {
    ws.readyState = 3;
    const job = enqueue();
    assert.equal(job.status, 'failed');
    const data = disk();
    assert.ok(data.hpcAlerts[job.id]);
    data.projects[0].status = 'completed';
    await restart(data).tick(data.hpcAlerts[job.id].due);
    assert.deepEqual(data.hpcAlerts, {});
    assert.equal(pushed.length, 0);
  });

  it('delivers a failed Colab hold to a working worker via the native queue', async () => {
    sessions.get(worker.sessionId).state = 'working';
    const job = enqueue({ providerType: 'colab', batchId: 'wave', colabGpu: 'A100' });
    await end(job, 1, { colab: { reusable: true, sessionId: 'live', gpu: 'A100' } });
    const message = sent.find(p => p.t === 'send');
    assert.equal(message.id, worker.sessionId);
    assert.match(message.text, /A100.*batchId=wave.*hpc_colab_hold/);
    const alert = disk().hpcAlerts[job.id];
    assert.equal(alert.due, alert.since + GRACE_MS);
    assert.equal(sent.filter(p => p.t === 'send').length, 1);
    mesh.computeQueue.releaseColab();
  });

  it('does not count a permission-blocked inbox as handled and gives the worker time after actual delivery', async () => {
    const session = sessions.get(worker.sessionId);
    session.state = 'working';
    session.asking = true;
    const job = enqueue();
    await end(job);
    const data = disk();
    const node = data.projects[0].nodes.find((n) => n.id === worker.id);
    assert.equal(node.inbox[0].hpcKey, job.id);
    assert.equal(sent.filter((p) => p.t === 'send').length, 0);
    session.state = 'idle';
    session.asking = false;
    mesh.onMachineState('gpu', [session]);
    await new Promise((resolve) => setImmediate(resolve));
    const after = disk().hpcAlerts[job.id];
    assert.ok(after.deliveredAt && after.due === after.deliveredAt + GRACE_MS);
    assert.equal(sent.filter((p) => p.t === 'send').length, 1);
    await restart(data).tick(data.hpcAlerts[job.id].due);
    assert.equal(pushed.length, 1, 'an indefinitely stuck inbox still escalates');
  });

  it('a genuine late success resolves only a heartbeat loss, never a solver failure', async () => {
    const job = enqueue();
    job.heartbeatAt = Date.now() - 20 * 60e3;
    mesh.computeQueue.reconcile();
    assert.equal(job.heartbeatLost, true);
    assert.ok(disk().hpcAlerts[job.id]);
    await end(job, 0);
    assert.deepEqual(disk().hpcAlerts, {});
    assert.equal(events()[0].payload.escalation.state, 'late-success');
    const failed = enqueue();
    await end(failed);
    await end(failed, 0);
    assert.ok(disk().hpcAlerts[failed.id]);
  });

  it('joins independent Slurm inspection and managed failure callbacks without a second push', async () => {
    mesh.computeQueue.registerProvider({ id: 'sugon', status: 'active', meta: { machine: 'gpu', available: true } });
    const j = enqueue({ providerType: 'sugon', sugonProfile: 'hf' });
    const ids = { profileId: 'hf', slurmJobId: '1234' };
    mesh.computeQueue.heartbeat(j.id, ids);
    assert.equal((await mesh.onSugonAlert('gpu', ids)).deduped, true);
    await end(j, 1, ids);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await mesh.onSugonAlert('gpu', ids)).deduped, true);
    assert.equal(pushed.length, 0);
    assert.deepEqual(Object.keys(disk().hpcAlerts), [j.id]);
  });
});
