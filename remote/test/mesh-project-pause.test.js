'use strict';
// 项目管理「暂停项目」 is a hard pause: every automatic wake / delivery / spawn / handoff is held, messages wait in the
// inbox, external events do not lift it, only the user (Web UI) resumes it, and resuming delivers what was held.
// A Master's own watchdog_pause stays a watchdog-only quiet wait (covered in mesh-watchdog.test.js).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');
const { pausedBy } = require('../server/mesh/helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('project hard pause', () => {
  let dir;
  let mesh;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-pause-')); });
  afterEach(() => { try { mesh && mesh.watchdog.stop(); } catch {} mesh = null; fs.rmSync(dir, { recursive: true, force: true }); });

  function setup({ workerState = 'idle', workerLines = [] } = {}) {
    const calls = [];
    const machines = new Map([['pc-a', {
      name: 'pc-a', online: true, control: true, files: true,
      sessions: new Map([
        ['agy:m1', { id: 'agy:m1', state: 'idle', lines: [], perms: [] }],
        ['codex:w1', { id: 'codex:w1', state: workerState, lines: workerLines, perms: [] }],
      ]),
    }]]);
    const accounts = [{ provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100, display: '90%' }] }];
    mesh = createMesh({
      dataDir: dir,
      machines,
      getMagpie: () => ({ status: () => ({ accounts }) }),
      dispatchControl: async (m, payload) => { calls.push(payload); return payload.t === 'mesh-close-node' ? { ok: true, closed: true } : { ok: true }; },
    });
    mesh.modelRouter.savePools({ 'fast-coder': [{ harness: 'codex', model: 'gpt-6.1-terra' }, { harness: 'claude', model: 'sonnet', magpieProvider: 'claude' }] });
    const proj = mesh.saveProject({ name: 'PauseTest', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    const master = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'agy:m1', role: 'master', alias: 'master', tool: 'agy', cwd: 'D:\\repo' }).node;
    const worker = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'codex:w1', role: 'worker', alias: 'coder', tool: 'codex', model: 'gpt-6.1-terra', pool: 'fast-coder', cwd: 'D:\\repo', fromNodeId: master.id }).node;
    const sends = () => calls.filter((c) => c.t === 'send' || c.t === 'resume' || c.t === 'launch');
    return { proj, master, worker, calls, sends, machines };
  }

  const live = (id) => mesh.getProject(id);
  const node = (pid, nid) => live(pid).nodes.find((n) => n.id === nid);

  it('holds agent deliveries, spawns and handoffs, but lets direct UI actions through', async () => {
    const { proj, master, worker, sends } = setup();
    const pr = mesh.setProjectStatus(proj.id, 'paused', { by: 'ui', reason: '出差三天' });
    assert.equal(pr.ok, true);
    assert.equal(live(proj.id).paused, true);
    assert.equal(live(proj.id).watchdogPaused, true);
    assert.ok(live(proj.id).events.some((e) => e.kind === 'PROJECT_PAUSED'));

    // Worker posts @master on the board: idle master is not woken, the wake waits in its inbox.
    const post = await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '@master 第一阶段完成' });
    assert.equal(post.ok, true);
    assert.equal(sends().length, 0);
    assert.equal(node(proj.id, master.id).inbox.filter((m) => m.held).length, 1);

    // Agent message, agent spawn, agent handoff: all held / refused.
    const msg = await mesh.sendMessage({ projectId: proj.id, fromNodeId: master.id, toNodeId: worker.id, text: '继续' });
    assert.equal(msg.held, true);
    const sp = await mesh.spawnWorker({ projectId: proj.id, fromNodeId: master.id, machine: 'pc-a', cwd: 'D:\\repo', pool: 'fast-coder', goal: 'x', prompt: 'x' });
    assert.equal(sp.ok, false);
    assert.equal(sp.paused, true);
    const ho = await mesh.reviewNode({ projectId: proj.id, nodeId: worker.id, action: 'handoff', fromNodeId: master.id, _origin: 'rpc' });
    assert.equal(ho.ok, false);
    assert.equal(ho.paused, true);
    assert.equal(sends().length, 0, 'nothing reached any terminal');

    // The user typing in 下发指令 still reaches the node.
    const ui = await mesh.sendMessage({ projectId: proj.id, toNodeId: worker.id, text: '先把日志发我', _origin: 'ui' });
    assert.equal(ui.delivered, true);
    assert.equal(sends().length, 1);
  });

  it('idle sessions are not fed the held inbox, and external events neither lift the pause nor wake anyone', async () => {
    const { proj, master, sends } = setup();
    mesh.setProjectStatus(proj.id, 'paused', { by: 'ui' });
    await mesh.postBoard({ projectId: proj.id, text: '@master 看一下', _origin: 'rpc', agent: 'x' });
    mesh.onMachineState('pc-a', [{ id: 'agy:m1', state: 'idle', cwd: 'D:\\repo' }, { id: 'codex:w1', state: 'idle', cwd: 'D:\\repo' }]);
    await sleep(20);
    assert.equal(sends().length, 0);

    const ev = await mesh.emitEvent({ projectId: proj.id, nodeId: master.id, source: 'run', kind: 'exit_ok', label: 'FEKO', exitCode: 0, durationMs: 1000 });
    assert.equal(ev.ok, true);
    assert.equal(live(proj.id).paused, true);
    assert.equal(live(proj.id).watchdogPaused, true);
    assert.ok(!live(proj.id).events.some((e) => e.kind === 'WATCHDOG_RESUMED'));
    assert.equal(sends().length, 0);
    assert.ok(node(proj.id, master.id).inbox.some((m) => m.held && /计算进程结束事件/.test(m.text)));
  });

  it('a Master cannot lift a user pause; the user resumes and the held messages go out once', async () => {
    const { proj, master, worker, sends, calls } = setup();
    mesh.setProjectStatus(proj.id, 'paused', { by: 'ui' });
    const p1 = await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '@master 结果 A' });
    await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '@master 结果 B' });

    assert.equal(mesh.watchdog.setProjectPaused(proj.id, false, { by: 'master' }).ok, false);
    assert.equal(mesh.setProjectStatus(proj.id, 'active', { by: 'master' }).ok, false);
    assert.equal(live(proj.id).paused, true);

    const r = mesh.setProjectStatus(proj.id, 'active', { by: 'ui' });
    assert.equal(r.ok, true);
    assert.match(r.msg, /暂存的消息开始投递/);
    await sleep(30);
    const p = live(proj.id);
    assert.equal(p.paused, false);
    assert.equal(p.watchdogPaused, false);
    assert.ok(p.events.some((e) => e.kind === 'PROJECT_RESUMED'));
    const delivered = calls.filter((c) => c.t === 'send' && c.id === 'agy:m1');
    assert.equal(delivered.length, 1, 'both held wakes go out as one delivery');
    assert.match(delivered[0].text, /结果 A/);
    assert.match(delivered[0].text, /结果 B/);
    const m = node(proj.id, master.id);
    assert.equal((m.inbox || []).length, 0);
    assert.ok(m.lastNudgedSeq >= p1.entry.seq + 1, 'board cursor advanced so the idle sweep does not repeat them');

    mesh.onMachineState('pc-a', [{ id: 'agy:m1', state: 'idle', cwd: 'D:\\repo' }]);
    await sleep(20);
    assert.equal(sends().length, 1, 'no duplicate wake after resume');
  });

  it('the watchdog skips a paused project: no quota auto-handoff while paused', async () => {
    const { proj, worker, calls } = setup({ workerState: 'error', workerLines: [{ text: 'Error: usage limit reached' }] });
    mesh.setProjectStatus(proj.id, 'paused', { by: 'ui' });
    mesh.watchdog.tick();
    await sleep(80);
    assert.equal(calls.filter((c) => c.t === 'launch').length, 0);
    assert.equal(node(proj.id, worker.id).archived, false);
  });

  it('a sub-project inherits its parent pause and is released with it', async () => {
    const { proj, sends, calls } = setup();
    const child = mesh.saveProject({ name: 'Child', parentId: proj.id, workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    const cm = mesh.upsertNode(child.id, { machine: 'pc-a', sessionId: 'codex:w1', role: 'master', alias: 'sub', tool: 'codex', cwd: 'D:\\repo' });
    assert.ok(cm.ok, cm.msg);
    mesh.setProjectStatus(proj.id, 'paused', { by: 'ui' });
    assert.equal(pausedBy(live(child.id), mesh.listProjects()).id, proj.id);
    const r = await mesh.sendMessage({ projectId: child.id, toNodeId: cm.node.id, text: '子局继续', _origin: 'rpc' });
    assert.equal(r.held, true);
    assert.equal(sends().length, 0);
    mesh.setProjectStatus(proj.id, 'active', { by: 'ui' });
    await sleep(30);
    assert.ok(calls.some((c) => c.t === 'send' && c.id === 'codex:w1' && /子局继续/.test(c.text)));
  });
});
