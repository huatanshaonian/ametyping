'use strict';
// Watchdog audit (2026-12-21): W1 leaves nodes waiting on a job and idle verifiers alone; quota and error detection
// do not fire on prose or on "在跑：<command with fail>"; a waiting node that is archived stays archived; a mesh_send
// reply counts as speaking up.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWatchdog } = require('../server/mesh');
const { looksLikeQuotaError, looksLikeErrorLine } = require('../server/mesh/helpers');
const { createWatchdogGuards } = require('../server/mesh/watchdog-guards');

describe('quota and error lines', () => {
  it('quota: CLI limit notices and error lines count, prose and activity lines do not', () => {
    assert.equal(looksLikeQuotaError('出错了：Devin: usage limit reached: Your daily usage quota has been exhausted.'), true);
    assert.equal(looksLikeQuotaError('API Error: 429 RESOURCE_EXHAUSTED'), true);
    assert.equal(looksLikeQuotaError("You've hit your usage limit. Try again at 3:05 PM."), true);
    assert.equal(looksLikeQuotaError('Claude usage limit reached. Your limit will reset at 3pm.'), true);
    assert.equal(looksLikeQuotaError('Error: usage limit reached', 'error'), true);
    assert.equal(looksLikeQuotaError('已经处理好 rate limit 重试逻辑，并把 quota 检查写进了测试'), false);
    assert.equal(looksLikeQuotaError('在跑：grep -n "quota" server.js'), false);
    assert.equal(looksLikeQuotaError('单作业内存上限 limit reached 时排队'), false);
  });
  it('W4 error lines: an error report counts, a command that mentions fail does not', () => {
    assert.equal(looksLikeErrorLine("在跑：Select-String -Path 'G:/x/geometry_sweep.log' -Pattern 'PASS|FAIL'"), false);
    assert.equal(looksLikeErrorLine('Error: fail to allocate memory in solver thread 3'), true);
    assert.equal(looksLikeErrorLine('出错了：Bash'), true);
    assert.equal(looksLikeErrorLine('Traceback (most recent call last):'), true);
    assert.equal(looksLikeErrorLine('测试全部通过'), false);
    assert.equal(looksLikeErrorLine('anything', 'error'), true);
  });
});

describe('W1 skips', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wd-audit-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function run({ role = 'worker', jobs = false, others = [] } = {}) {
    let t = 7_000_000;
    const states = { 's-x': 'working' };
    const node = { id: 'x', alias: 'x1', role, machine: 'pc', sessionId: 's-x', reviewStatus: 'running', inbox: [] };
    const proj = { id: 'p', name: 'P', status: 'active', nodes: [{ id: 'm', role: 'master', machine: 'pc', sessionId: 's-m', reviewStatus: 'running' }, node, ...others], tasks: [], events: [] };
    const sent = [];
    const wd = createWatchdog({ dataDir: dir, getProjects: () => [proj], getMachines: () => new Map([['pc', { online: true }]]),
      liveSessionOf: (m, s) => ({ online: true, state: states[s] || 'idle', asking: false, lastAct: '', last: t }),
      sendToAgent: async (m, p) => { sent.push(p); return { ok: true }; }, deliverToNode: async () => ({ ok: true }),
      recordEvent: (p, e) => p.events.push(e), hasPendingJobs: (p, n) => jobs && n && n.id === 'x', now: () => t, startupGraceMs: 0, reconnectGraceMs: 0 });
    wd.tick();
    states['s-x'] = 'idle';
    t += 1000; wd.tick();
    t += 4 * 60e3; wd.tick();
    return sent.filter((p) => /还没在黑板上说明进展/.test(p.text || '')).length;
  }

  it('a node whose own job is queued/running is not told to report', () => {
    assert.equal(run({ jobs: true }), 0);
    assert.equal(run({ jobs: false }), 1);
  });
  it('an idle verifier with nothing handed in is left alone; one with a hand-in waiting is reminded', () => {
    assert.equal(run({ role: 'verifier' }), 0);
    assert.equal(run({ role: 'verifier', others: [{ id: 'w', role: 'worker', machine: 'pc', reviewStatus: 'waiting_review', verifierNodeId: 'x' }] }), 1);
  });
});

describe('every special case reaches the user or the Master', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wd-know-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup({ node = {}, live = 'history', liveNull = false, jobs = false } = {}) {
    let t = 9_000_000;
    const n = { id: 'x', alias: 'x1', role: 'worker', machine: 'pc', sessionId: 'sess-x', tool: 'claude', reviewStatus: 'running', inbox: [], ...node };
    const proj = { id: 'p', name: 'P', status: 'active', nodes: [{ id: 'm', role: 'master', machine: 'pc', sessionId: 's-m', reviewStatus: 'running' }, n], tasks: [], events: [] };
    const notes = [];
    const wd = createWatchdog({ dataDir: dir, getProjects: () => [proj], getMachines: () => new Map([['pc', { online: true }]]),
      liveSessionOf: (m, s) => (s === 'sess-x' ? (liveNull ? null : { online: true, state: live, asking: false, lastAct: '', last: t }) : { online: true, state: 'idle', asking: false, lastAct: '', last: t }),
      sendToAgent: async () => ({ ok: true }), deliverToNode: async () => ({ ok: true }), notify: async (x) => { notes.push(x); return { sent: 1 }; },
      recordEvent: (p, e) => p.events.push(e), hasPendingJobs: () => jobs, now: () => t, startupGraceMs: 0, reconnectGraceMs: 0 });
    return { wd, proj, n, notes, tick: (ms = 0) => { t += ms; wd.tick(); } };
  }

  it('a running node found closed with nothing waiting: not reopened, the user is told once (also across a watchdog pause)', () => {
    const a = setup();
    a.tick(); a.tick(60e3); // exitConfirmSec
    assert.equal(a.n.watchdogAlert.code, 'W5_CLOSED');
    assert.equal(a.notes.filter((x) => /会话已关闭/.test(x.title)).length, 1);
    a.wd.clearProjectTracking('p');
    a.tick(15e3); a.tick(60e3);
    assert.equal(a.notes.filter((x) => /会话已关闭/.test(x.title)).length, 1, 'not pushed again');
  });

  it('closed but its job still runs: no push (the job end wakes it)', () => {
    const a = setup({ jobs: true });
    a.tick(); a.tick(60e3);
    assert.equal(a.notes.length, 0);
  });

  it('a session nobody has a record of on an online machine: the user is told once', () => {
    const a = setup({ liveNull: true });
    a.tick(); a.tick(15e3);
    assert.equal(a.n.watchdogAlert.code, 'W9_NO_SESSION');
    assert.equal(a.notes.filter((x) => /找不到节点的会话/.test(x.title)).length, 1);
    a.wd.clearProjectTracking('p');
    a.tick(15e3);
    assert.equal(a.notes.filter((x) => /找不到节点的会话/.test(x.title)).length, 1);
  });

  it('a job reclaimed for a missed heartbeat is reported (it never sends its own done)', () => {
    const { createComputeQueue } = require('../server/mesh-compute-queue');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-lost-'));
    try {
      let t = 2_000_000;
      const lost = [];
      const q = createComputeQueue({ dataDir: tmp, now: () => t, leaseMs: 60000, onJobLost: (j) => lost.push(j),
        getMachineProbe: () => ({ hasGpu: true, gpuBusy: false, cpuBusy: false, at: t }) });
      const j = q.enqueue({ machine: 'm1', resource: 'gpu', label: 'P0-063', projectId: 'p', nodeId: 'x' });
      q.poll(j.job.id);
      t += 65000;
      q.list({});
      assert.equal(lost.length, 1);
      assert.equal(lost[0].label, 'P0-063');
      assert.equal(lost[0].nodeId, 'x');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('W5 tool mismatch is pushed', () => {
  it('flags and notifies', () => {
    const notes = [];
    const g = createWatchdogGuards({ notify: (x) => notes.push(x) });
    const track = { seenActive: true, activeAlerts: new Set() };
    const node = { id: 'n', alias: 'n1', machine: 'pc', tool: 'agy', sessionId: '0a0a0a0a-1111-4222-8333-444444444444' };
    assert.equal(g.holdExit(track, { id: 'p', name: 'P', nodes: [node] }, node, 1), true);
    assert.equal(node.watchdogAlert.code, 'W5_TOOL_MISMATCH');
    assert.equal(notes.length, 1);
    g.holdExit(track, { id: 'p', name: 'P', nodes: [node] }, node, 2);
    assert.equal(notes.length, 1);
  });
});

describe('W7: an @ counts as handled once picked up', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wd-w7-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup(extra = {}) {
    let t = 11_000_000;
    const states = { 's-m': 'idle' };
    const master = { id: 'm', alias: 'master', role: 'master', machine: 'pc', sessionId: 's-m', reviewStatus: 'running', lastMentionedSeq: 223, lastMentionedAt: t, lastPostSeq: 200, ...extra };
    const proj = { id: 'p', name: 'P', status: 'active', nodes: [master, { id: 'w', role: 'worker', machine: 'pc', sessionId: 's-w', reviewStatus: 'done' }], tasks: [], events: [] };
    const sent = [];
    const wd = createWatchdog({ dataDir: dir, getProjects: () => [proj], getMachines: () => new Map([['pc', { online: true }]]),
      liveSessionOf: (m, s) => ({ online: true, state: states[s] || 'idle', asking: false, lastAct: '', last: t }),
      sendToAgent: async (m, p) => { sent.push(p); return { ok: true }; }, recordEvent: (p, e) => p.events.push(e), now: () => t, startupGraceMs: 0, reconnectGraceMs: 0 });
    return { wd, master, states, sent, tick: (ms = 0) => { t += ms; wd.tick(); }, now: () => t };
  }
  const nudges = (sent) => sent.filter((p) => /Watchdog 催醒/.test(p.text || '')).length;

  it('never woke up after the @ and did nothing: nudged, without "must reply"', () => {
    const a = setup();
    a.tick(); a.tick(11 * 60e3);
    assert.equal(nudges(a.sent), 1);
    assert.match(a.sent.find((p) => /催醒/.test(p.text)).text, /不需要就忽略/);
  });

  it('woke up and worked on it, then went idle without posting: not nudged', () => {
    const a = setup();
    a.tick();
    a.states['s-m'] = 'working'; a.tick(60e3);
    a.states['s-m'] = 'idle'; a.tick(60e3);
    a.tick(11 * 60e3);
    assert.equal(nudges(a.sent), 0);
  });

  it('busy when @-ed: the wait counts from when it stopped, not from the @', () => {
    const a = setup();
    a.states['s-m'] = 'working';
    a.tick();                                   // working since the @ (the @ waits in its inbox)
    a.tick(9 * 60e3);
    a.states['s-m'] = 'idle'; a.tick(60e3);     // stops 10 min after the @
    a.tick(2 * 60e3);
    assert.equal(nudges(a.sent), 0, '12 min after the @ but only 2 min idle');
    a.tick(9 * 60e3);
    assert.equal(nudges(a.sent), 1, 'idle 11 min and still nothing');
  });

  it('answered by an action (approved the hand-in) instead of a post: not nudged', () => {
    const a = setup();
    a.master.lastActAt = a.now() + 1000;
    a.tick(); a.tick(11 * 60e3);
    assert.equal(nudges(a.sent), 0);
  });
});

describe('guards', () => {
  it('an archived node that was waiting is not turned back to running', () => {
    const g = createWatchdogGuards({});
    const n = { id: 'a', archived: true, reviewStatus: 'waiting', waitingUntil: 1 };
    assert.equal(g.resumeWaiting(n, 10), false);
    assert.equal(n.reviewStatus, 'waiting');
  });
});

describe('mesh actions mark the caller as having acted', () => {
  it('mesh_review approve and mesh_task update set lastActAt on the caller', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wd-act-'));
    try {
      const mesh = createMesh({ dataDir: dir, machines: new Map(), dispatchControl: async () => ({ ok: true }) });
      const proj = mesh.saveProject({ name: 'A', workspaces: [{ machine: 'pc', path: 'D:\\r', mode: 'rw' }] }).project;
      const m = mesh.upsertNode(proj.id, { machine: 'pc', sessionId: '11111111-2222-4333-8444-555555555555', role: 'master', alias: 'master' }).node;
      const w = mesh.upsertNode(proj.id, { machine: 'pc', sessionId: '66666666-7777-4888-9999-aaaaaaaaaaaa', role: 'worker', alias: 'w', reviewStatus: 'waiting_review' }).node;
      const r = await mesh.reviewNode({ projectId: proj.id, nodeId: w.id, action: 'approve', fromNodeId: m.id });
      assert.equal(r.ok, true, r.msg);
      assert.ok(mesh.upsertNode(proj.id, { id: m.id }).node.lastActAt > 0);
      const t = (await mesh.manageTask({ projectId: proj.id, fromNodeId: w.id, action: 'add', title: 'x' }));
      assert.equal(t.ok, true);
      assert.ok(mesh.upsertNode(proj.id, { id: w.id }).node.lastActAt > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('mesh_send counts as speaking up', () => {
  it('sets lastPostAt on the sender', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wd-send-'));
    try {
      const mesh = createMesh({ dataDir: dir, machines: new Map(), dispatchControl: async () => ({ ok: true }) });
      const proj = mesh.saveProject({ name: 'S', workspaces: [{ machine: 'pc', path: 'D:\\r', mode: 'rw' }] }).project;
      const a = mesh.upsertNode(proj.id, { machine: 'pc', sessionId: '11111111-2222-4333-8444-555555555555', role: 'worker', alias: 'a' }).node;
      const b = mesh.upsertNode(proj.id, { machine: 'pc', sessionId: '66666666-7777-4888-9999-aaaaaaaaaaaa', role: 'worker', alias: 'b' }).node;
      const r = await mesh.sendMessage({ projectId: proj.id, fromNodeId: a.id, toNodeId: b.id, text: '接口改好了' });
      assert.equal(r.ok, true, r.msg);
      assert.ok(mesh.upsertNode(proj.id, { id: a.id }).node.lastPostAt > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const { createMesh } = require('../server/mesh');
