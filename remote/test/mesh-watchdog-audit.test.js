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

describe('guards', () => {
  it('an archived node that was waiting is not turned back to running', () => {
    const g = createWatchdogGuards({});
    const n = { id: 'a', archived: true, reviewStatus: 'waiting', waitingUntil: 1 };
    assert.equal(g.resumeWaiting(n, 10), false);
    assert.equal(n.reviewStatus, 'waiting');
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
