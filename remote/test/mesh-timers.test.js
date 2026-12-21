'use strict';
// AmeMesh timers (mesh_trigger action=timer): registered by a node for itself (a Master may set one for another node),
// shown on the project, delivered through deliverToNode when due, held in the inbox while the user pauses the project.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');
const { parseAfter } = require('../server/mesh-timers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('mesh timers', () => {
  let dir;
  let mesh;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-timer-')); });
  afterEach(() => { try { mesh.watchdog.stop(); } catch {} mesh = null; fs.rmSync(dir, { recursive: true, force: true }); });

  function setup() {
    const calls = [];
    const machines = new Map([['pc-a', {
      name: 'pc-a', online: true, control: true, files: true,
      sessions: new Map([
        ['agy:m1', { id: 'agy:m1', state: 'idle', lines: [], perms: [] }],
        ['codex:w1', { id: 'codex:w1', state: 'idle', lines: [], perms: [] }],
        ['codex:w2', { id: 'codex:w2', state: 'idle', lines: [], perms: [] }],
      ]),
    }]]);
    mesh = createMesh({ dataDir: dir, machines, dispatchControl: async (m, p) => { calls.push(p); return { ok: true }; } });
    const proj = mesh.saveProject({ name: 'TimerTest', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    const master = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'agy:m1', role: 'master', alias: 'master', tool: 'agy', cwd: 'D:\\repo' }).node;
    const w1 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'codex:w1', role: 'worker', alias: 'w1', tool: 'codex', cwd: 'D:\\repo', fromNodeId: master.id }).node;
    const w2 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'codex:w2', role: 'worker', alias: 'w2', tool: 'codex', cwd: 'D:\\repo', fromNodeId: master.id }).node;
    const rpc = (from, d) => mesh.meshTimers.handleRpc({ projectId: proj.id, ...d }, { callerNodeId: from.id, machineName: 'pc-a' });
    const live = () => mesh.getProject(proj.id);
    const due = () => { for (const t of live().timers) t.dueAt = Date.now() - 1; };
    const sends = () => calls.filter((c) => c.t === 'send' || c.t === 'resume');
    return { proj, master, w1, w2, rpc, live, due, sends };
  }

  it('parses durations and enforces 60 s .. 7 d', () => {
    assert.equal(parseAfter('20m'), 1200);
    assert.equal(parseAfter('1h30m'), 5400);
    assert.equal(parseAfter('900'), 900);
    assert.equal(parseAfter(600), 600);
    assert.equal(parseAfter('2 h'), 7200);
    assert.equal(parseAfter('soon'), 0);
    assert.equal(parseAfter('20m later'), 0);
  });

  it('a node sets its own timer, re-arming the same reminder moves it, limits are checked', () => {
    const { w1, w2, master, rpc, live } = setup();
    const r = rpc(w1, { action: 'timer', after: '20m', text: '看一下训练 loss' });
    assert.equal(r.ok, true, r.msg);
    assert.match(r.msg, /直接结束本轮/);
    assert.equal(live().timers.length, 1);
    assert.equal(live().timers[0].nodeId, w1.id);
    assert.ok(live().events.some((e) => e.kind === 'TIMER_SET'));
    assert.equal(rpc(w1, { action: 'timer', after: '30m', text: '看一下训练 loss' }).ok, true);
    assert.equal(live().timers.length, 1, 're-armed, not stacked');
    assert.equal(rpc(w1, { action: 'timer', after: '30s', text: 'x' }).ok, false);
    assert.equal(rpc(w1, { action: 'timer', after: '8d', text: 'x' }).ok, false);
    assert.equal(rpc(w1, { action: 'timer', after: '20m', toNodeId: w2.id }).ok, false, 'a worker cannot time another node');
    const byMaster = rpc(master, { action: 'timer', after: '1h', toNodeId: 'w2', text: '回来汇报' });
    assert.equal(byMaster.ok, true, byMaster.msg);
    assert.equal(byMaster.timer.nodeId, w2.id);
    const list = rpc(w1, { action: 'timer_list' });
    assert.equal(list.timers.length, 2);
    assert.equal(rpc(w1, { action: 'timer_cancel', timerId: byMaster.timer.id }).ok, false, 'only own timers');
    assert.equal(rpc(master, { action: 'timer_cancel', timerId: byMaster.timer.id }).ok, true);
    assert.equal(live().timers.length, 1);
  });

  it('a due timer wakes the node through the normal delivery path, once', async () => {
    const { w1, rpc, live, due, sends } = setup();
    rpc(w1, { action: 'timer', after: '20m', text: '看一下训练 loss' });
    await mesh.meshTimers.tick();
    assert.equal(sends().length, 0, 'not due yet');
    due();
    await mesh.meshTimers.tick();
    const s = sends();
    assert.equal(s.length, 1);
    assert.equal(s[0].id, 'codex:w1');
    assert.match(s[0].text, /定时唤醒/);
    assert.match(s[0].text, /看一下训练 loss/);
    assert.equal(live().timers.length, 0);
    assert.ok(live().events.some((e) => e.kind === 'TIMER_FIRED' && e.payload.delivered === true));
    await mesh.meshTimers.tick();
    assert.equal(sends().length, 1);
  });

  it('while the user pauses the project a due timer is held in the inbox and delivered on resume', async () => {
    const { proj, w1, rpc, live, due, sends } = setup();
    rpc(w1, { action: 'timer', after: '20m', text: '回来检查扫频' });
    mesh.setProjectStatus(proj.id, 'paused', { by: 'ui' });
    due();
    await mesh.meshTimers.tick();
    assert.equal(sends().length, 0);
    assert.ok(live().nodes.find((n) => n.id === w1.id).inbox.some((m) => m.held && /回来检查扫频/.test(m.text)));
    assert.ok(live().events.some((e) => e.kind === 'TIMER_FIRED' && e.payload.held === true));
    mesh.setProjectStatus(proj.id, 'active', { by: 'ui' });
    await sleep(30);
    assert.ok(sends().some((c) => /回来检查扫频/.test(c.text)));
  });

  it('agent RPC mesh_trigger(action="timer") reaches the timers; the Web UI can cancel', async () => {
    const { proj, w1, live } = setup();
    const replies = [];
    await mesh.fromAgentRpc('pc-a', { t: 'mesh-req', rid: 'r1', op: 'trigger', action: 'timer', projectId: proj.id, fromNodeId: w1.id, after: '15m', text: 'rpc 登记' },
      { send: (s) => replies.push(JSON.parse(s)) });
    await sleep(10);
    assert.equal(replies[0].ok, true, replies[0].msg);
    const id = live().timers[0].id;
    let out = null;
    await mesh.handle({ method: 'POST' }, {}, new URL('http://x/api/mesh/timer'), '127.0.0.1', (_r, _c, j) => { out = j; },
      async () => JSON.stringify({ projectId: proj.id, op: 'cancel', timerId: id }), () => true);
    assert.equal(out.ok, true, out.msg);
    assert.equal(live().timers.length, 0);
  });

  it('a timer on a completed project is dropped; an archived node is not woken', async () => {
    const { proj, w1, w2, master, rpc, live, due, sends } = setup();
    rpc(w1, { action: 'timer', after: '20m', text: 'a' });
    rpc(master, { action: 'timer', after: '20m', toNodeId: w2.id, text: 'b' });
    await mesh.reviewNode({ projectId: proj.id, nodeId: w2.id, action: 'archive', fromNodeId: master.id, closeTerminal: false });
    due();
    await mesh.meshTimers.tick();
    assert.deepEqual(sends().map((c) => c.id), ['codex:w1']);
    rpc(w1, { action: 'timer', after: '20m', text: 'c' });
    mesh.setProjectStatus(proj.id, 'completed', { by: 'ui' });
    await mesh.meshTimers.tick();
    assert.equal((live().timers || []).length, 0);
  });
});
