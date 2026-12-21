'use strict';
// Post vs report: a status tag at the start of a post sets the node's state; mesh_report is the hand-in and needs
// every doneWhen item; the watchdog does not nag a node that posted, does not count system notices as questions,
// and W8 only reports a stall nothing explains.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseStatusTag } = require('../server/mesh/post-status');
const { createMesh, createWatchdog } = require('../server/mesh');

const SID_M = '11111111-2222-4333-8444-555555555555';
const SID_W = '66666666-7777-4888-9999-aaaaaaaaaaaa';

describe('parseStatusTag', () => {
  const now = Date.parse('2026-12-20T10:00:00');
  it('reads only a tag at the start (after @mentions)', () => {
    assert.deepEqual(parseStatusTag('[blocked] 需要裁定', now), { kind: 'blocked' });
    assert.deepEqual(parseStatusTag('@master [阻塞] 网格不闭合', now), { kind: 'blocked' });
    assert.equal(parseStatusTag('@master 引用别人的话：[done] 不算', now), null);
    assert.equal(parseStatusTag('普通进展', now), null);
    assert.deepEqual(parseStatusTag('[done] 写完了', now), { kind: 'done' });
  });
  it('waiting: clock time, duration, default 60 minutes', () => {
    const a = parseStatusTag('[waiting 至 14:30] 等 P0-063', now);
    assert.equal(a.kind, 'waiting');
    assert.equal(new Date(a.until).getHours(), 14);
    assert.equal(parseStatusTag('[waiting 30m] x', now).until, now + 30 * 60e3);
    assert.equal(parseStatusTag('[待命 2小时]', now).until, now + 2 * 3600e3);
    assert.equal(parseStatusTag('[waiting] x', now).until, now + 60 * 60e3);
    const past = parseStatusTag('[waiting 至 09:00]', now);
    assert.ok(past.until > now, 'a clock time already passed means tomorrow');
  });
});

describe('board posts and mesh_report', () => {
  let dir, mesh, proj, master, worker, launches;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-report-proto-'));
    launches = [];
    const machines = new Map([['pc-a', { name: 'pc-a', online: true, control: true, files: true,
      sessions: new Map([[SID_M, { id: SID_M, state: 'idle', lines: [], perms: [] }], [SID_W, { id: SID_W, state: 'idle', lines: [], perms: [] }]]) }]]);
    mesh = createMesh({ dataDir: dir, machines, dispatchControl: async (m, p) => { launches.push(p); return { ok: true }; } });
    proj = mesh.saveProject({ name: 'Proto', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }, { machine: 'pc-c', path: 'E:\\out', mode: 'rw' }] }).project;
    master = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: SID_M, role: 'master', alias: 'master', tool: 'claude', cwd: 'D:\\repo' }).node;
    worker = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: SID_W, role: 'worker', alias: 'w1', tool: 'claude', cwd: 'D:\\repo',
      doneWhen: ['1. 单测全绿', '2. 无越界改动'], fromNodeId: master.id }).node;
  });
  afterEach(() => { mesh.watchdog.stop && mesh.watchdog.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  const node = (id) => mesh.upsertNode(proj.id, { id }).node;

  it('[blocked] sets blocked and reaches the Master even without an @', async () => {
    const r = await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '[blocked] 网格判据需要裁定' });
    assert.equal(r.ok, true);
    assert.equal(r.status, 'blocked');
    assert.equal(node(worker.id).reviewStatus, 'blocked');
    assert.ok(r.deliveries.some((d) => d.nodeId === master.id), JSON.stringify(r.deliveries));
  });

  it('[waiting …] sets waiting with its time and does not wake the Master', async () => {
    const r = await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '@master [waiting 30m] 等 P0-063 算完' });
    assert.equal(r.status, 'waiting');
    assert.ok(r.waitingUntil > Date.now() + 29 * 60e3);
    assert.equal(node(worker.id).reviewStatus, 'waiting');
    assert.ok(!r.deliveries.some((d) => d.nodeId === master.id), 'Master not woken');
    assert.ok(mesh.readBoard({ projectId: proj.id, since: 0 }).entries.some((e) => /等 P0-063/.test(e.text)), 'still on the board');
  });

  it('[done] or done=true is no hand-in: state unchanged, the reply says to use mesh_report', async () => {
    const r1 = await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '@master [done] 全部完成' });
    assert.match(r1.notice, /mesh_report/);
    assert.equal(node(worker.id).reviewStatus, 'running');
    const r2 = await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '完成', done: true });
    assert.match(r2.notice, /doneWhenStatus/);
    const r3 = await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '进展：跑到一半' });
    assert.equal(r3.notice, undefined);
    assert.equal(r3.status, undefined);
  });

  it('mesh_report refuses a hand-in that skips doneWhen items, accepts a full one', async () => {
    const bad = await mesh.reportResult({ projectId: proj.id, fromNodeId: worker.id, summary: '做完了', doneWhenStatus: ['1. 单测全绿：通过'] });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.missingDoneWhen, ['2. 无越界改动']);
    assert.equal(node(worker.id).reviewStatus, 'running', 'a refused hand-in changes nothing');
    const none = await mesh.reportResult({ projectId: proj.id, fromNodeId: worker.id, summary: '做完了' });
    assert.equal(none.ok, false);
    const ok = await mesh.reportResult({ projectId: proj.id, fromNodeId: worker.id, summary: '做完了',
      doneWhenStatus: ['1. 单测全绿：通过，42/42', '2. 无越界改动：通过，gitAudit 无越界'] });
    assert.equal(ok.ok, true, ok.msg);
    assert.equal(node(worker.id).reviewStatus, 'waiting_review');
  });

  it('a hand-in whose sent file never arrived is flagged on the board and in the reply', async () => {
    const tr = mesh.requestTransfer({ projectId: proj.id, fromMachine: 'pc-a', fromPath: 'D:/repo/out/a.zip', toMachine: 'pc-c', toPath: 'E:\\out\\missing\\a.zip', requesterNodeId: worker.id });
    assert.equal(tr.ok, true, JSON.stringify(tr).slice(0, 300));
    const r = await mesh.reportResult({ projectId: proj.id, fromNodeId: worker.id, summary: '做完了，已回传',
      doneWhenStatus: ['1. 单测全绿：通过', '2. 无越界改动：通过'], artifacts: ['pc-c:E:/out/missing/a.zip', 'D:/repo/out/a.zip'] });
    assert.equal(r.ok, true, r.msg);
    assert.equal(r.artifactsNotArrived.length, 1);
    assert.match(r.entry.text, /\[产物核对\]/);
  });

  it('a watchdog notice to the Master is not a question the W7 nudge waits on', async () => {
    const before = node(master.id).lastMentionedSeq || 0;
    await mesh.postBoard({ projectId: proj.id, agent: '看门狗', kind: 'watchdog', text: '@master [W8] 停滞' });
    assert.equal(node(master.id).lastMentionedSeq || 0, before);
    await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '@master 问一下接口' });
    assert.ok(node(master.id).lastMentionedSeq > before);
  });

  it('a job event wakes a waiting node back to running', async () => {
    await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: '[waiting 2h] 等算例' });
    await mesh.emitEvent({ source: 'run', kind: 'exit_ok', machine: 'pc-a', projectId: proj.id, nodeId: worker.id, label: 'job', exitCode: 0, durationMs: 1000 });
    assert.equal(node(worker.id).reviewStatus, 'running');
  });
});

describe('transfer notices and the hand-in envelope', () => {
  const { formatNotices, noticeTarget, createTransferNotifier, checkSentArtifacts } = require('../server/mesh/transfer-notify');
  const { formatEnvelope } = require('../server/mesh/helpers');
  const proj = { id: 'p', name: 'sub-data', nodes: [
    { id: 'm', role: 'master', machine: 'huatanshaonian' },
    { id: 'w', role: 'worker', machine: 'remote3080' },
  ] };

  it('the requester is told, not the node that sits on the target machine', () => {
    assert.equal(noticeTarget(proj, { toMachine: 'huatanshaonian', requesterNodeId: 'w' }).id, 'w');
    assert.equal(noticeTarget(proj, { toMachine: 'huatanshaonian' }).id, 'm', 'old transfers without a requester keep the old rule');
    assert.equal(noticeTarget(proj, { toMachine: 'huatanshaonian', requesterNodeId: 'w', notifyNodeId: 'm' }).id, 'm');
  });

  it('files finishing together: one short notice grouped by source and folder', () => {
    const files = ['P0-092.png', 'P0-047.png', 'P0-037.png', 'P0-081.png', 'render_gallery.py', 'gallery_out_3080.zip', 'manifest_3080.json'];
    const text = formatNotices('sub-data', files.map((f) => ({ ok: true, fromMachine: 'remote3080', fromPath: 'D:/x/' + f, toMachine: 'huatanshaonian', toPath: 'C:\\Users\\TOP\\cem_files\\' + f })));
    assert.match(text, /^\[AmeMesh 文件就位 ×7 \| 项目：sub-data\]/);
    assert.match(text, /remote3080 → huatanshaonian:C:\\Users\\TOP\\cem_files\\/);
    assert.ok(text.length < 260, text.length);
    const old = files.length * '[AmeMesh 跨机文件传输就位通知 | 项目：sub-data 通用三维电磁几何全波数据库建设]\n跨机文件已自动传输就位：源 [remote3080:D:/cem_data/gallery_out/CORE_P0_BENCH/cards/P0-092.png] -> 目标 [huatanshaonian:C:\\Users\\TOP\\cem_files\\P0-092.png]。请直接读取该路径继续后续任务。'.length;
    assert.ok(text.length * 4 < old, `${text.length} vs ${old}`);
    const mixed = formatNotices('p', [{ ok: true, fromMachine: 'a', fromPath: '/x/1', toMachine: 'b', toPath: '/y/1' }, { ok: false, fromMachine: 'a', fromPath: '/x/2', toMachine: 'b', toPath: '/z/2', error: '目标写入失败：找不到这个文件或文件夹' }]);
    assert.match(mixed, /就位 1 个，失败 1 个/);
    assert.match(mixed, /✗ a:\/x\/2 → b:\/z\/2：目标写入失败/);
  });

  it('notices within the batch window go out as one delivery', async () => {
    const sent = [];
    const pendingTimers = [];
    const n = createTransferNotifier({ deliver: async (p, node, text) => sent.push({ node: node.id, text }),
      timers: { setTimeout: (fn) => { pendingTimers.push(fn); return pendingTimers.length; }, clearTimeout: () => {} } });
    for (const f of ['a.png', 'b.png', 'c.png']) n.notify(proj, { fromMachine: 'remote3080', fromPath: 'D:/' + f, toMachine: 'huatanshaonian', toPath: 'C:/o/' + f, requesterNodeId: 'w' }, { ok: true });
    pendingTimers[pendingTimers.length - 1]();
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].node, 'w');
    assert.match(sent[0].text, /×3/);
  });

  it('a hand-in claiming a file on another machine is checked against the transfers', () => {
    const p = { ...proj, transfers: [
      { toMachine: 'huatanshaonian', toPath: 'C:/Users/TOP/cem_files/gallery_3080/gallery_out_3080.zip', status: 'pending', error: '目标写入失败：找不到这个文件或文件夹' },
      { toMachine: 'huatanshaonian', toPath: 'C:/Users/TOP/cem_files/gallery_out_3080.zip', status: 'completed' },
    ] };
    const w = proj.nodes[1];
    const out = checkSentArtifacts(p, w, [
      'huatanshaonian:C:/Users/TOP/cem_files/gallery_3080/gallery_out_3080.zip',
      'huatanshaonian:C:\\Users\\TOP\\cem_files\\gallery_out_3080.zip',
      'huatanshaonian:C:/Users/TOP/cem_files/gallery_3080/manifest.json',
      'remote3080:D:/cem_data/gallery_out_3080.zip',
      'D:/cem_data/gallery_out/manifest.json',
    ]);
    assert.equal(out.length, 2, JSON.stringify(out));
    assert.match(out[0], /传输未完成：目标写入失败/);
    assert.match(out[1], /没有对应的传输完成记录/);
  });

  it('the report envelope lists each sent file once and ends with a one-line next step', () => {
    const text = formatEnvelope({ project: { name: 'P' }, fromNode: { alias: 'w', machine: 'remote3080' }, toNode: { alias: 'master' }, type: 'report', text: '完工',
      artifacts: ['C:/Users/huatan/cem_gallery/render_gallery.py', 'D:/cem_data/gallery_out/manifest.json', 'huatanshaonian:C:/Users/TOP/cem_files/render_gallery.py', 'huatanshaonian:C:/Users/TOP/cem_files/manifest.json'] });
    assert.ok(!/cem_gallery\/render_gallery\.py/.test(text), 'the local copy of a sent file is dropped');
    assert.match(text, /huatanshaonian:C:\/Users\/TOP\/cem_files\/render_gallery\.py/);
    assert.match(text, /→ 检视后 mesh_review/);
    assert.ok(!/请检视（Review）/.test(text));
  });
});

describe('watchdog: W1 after a post, [waiting] expiry, W8 excuses', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-report-wd-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup({ workerExtra = {}, masterState = 'idle', jobs = false, decisions = [], tasks = [{ id: 't1', title: 'x', status: 'in_progress' }] } = {}) {
    let curTime = 5_000_000;
    const states = { 's-m': masterState, 's-w': 'working' };
    const master = { id: 'm', alias: 'master', role: 'master', machine: 'pc', sessionId: 's-m', reviewStatus: 'running' };
    const worker = { id: 'w', alias: 'w1', role: 'worker', machine: 'pc', sessionId: 's-w', reviewStatus: 'running', inbox: [], ...workerExtra };
    const proj = { id: 'p', name: 'P', status: 'active', nodes: [master, worker], tasks, decisions, events: [] };
    const sent = [], posts = [], notes = [];
    const wd = createWatchdog({
      dataDir: dir, getProjects: () => [proj], getMachines: () => new Map([['pc', { online: true }]]),
      liveSessionOf: (m, s) => ({ online: true, state: states[s], asking: false, lastAct: '', last: curTime }),
      sendToAgent: async (m, p) => { sent.push(p); return { ok: true }; },
      deliverToNode: async () => ({ ok: true }),
      recordEvent: (p, e) => p.events.push(e), postBoard: async (d) => { posts.push(d); }, notify: async (n) => { notes.push(n); return { sent: 1 }; },
      hasPendingJobs: () => jobs, now: () => curTime, startupGraceMs: 0, reconnectGraceMs: 0,
    });
    return { wd, proj, worker, master, sent, posts, notes, states, tick: (ms = 0) => { curTime += ms; wd.tick(); }, now: () => curTime };
  }

  it('W1: a node that posted this round is not told to report; one that said nothing is', () => {
    const a = setup();
    a.tick();
    a.worker.lastPostAt = a.now() + 1000;
    a.states['s-w'] = 'idle';
    a.tick(2000);
    a.tick(4 * 60e3);
    assert.equal(a.sent.filter((p) => /还没在黑板上说明进展/.test(p.text || '')).length, 0);

    const b = setup();
    b.tick();
    b.states['s-w'] = 'idle';
    b.tick(2000);
    b.tick(4 * 60e3);
    assert.equal(b.sent.filter((p) => /还没在黑板上说明进展/.test(p.text || '')).length, 1);
  });

  it('[waiting] runs out back to running', () => {
    const a = setup({ workerExtra: { reviewStatus: 'waiting', waitingUntil: 5_000_000 + 10 * 60e3 } });
    a.states['s-w'] = 'idle';
    a.tick();
    assert.equal(a.worker.reviewStatus, 'waiting');
    a.tick(11 * 60e3);
    assert.equal(a.worker.reviewStatus, 'running');
  });

  function stallAfter(opts) {
    const a = setup(opts);
    a.states['s-w'] = 'idle';
    a.tick();
    a.tick(6 * 60e3);
    a.tick(60e3);
    return a;
  }

  it('W8: queued/running jobs, a waiting node, or the Master at work are not a stall', () => {
    assert.equal(stallAfter({ jobs: true }).posts.filter((p) => /\[W8\]/.test(p.text)).length, 0);
    assert.equal(stallAfter({ masterState: 'working' }).posts.filter((p) => /\[W8\]/.test(p.text)).length, 0);
    const w = setup({ workerExtra: { reviewStatus: 'waiting', waitingUntil: 5_000_000 + 3600e3 } });
    w.states['s-w'] = 'idle';
    w.tick(); w.tick(6 * 60e3); w.tick(60e3);
    assert.equal(w.posts.filter((p) => /\[W8\]/.test(p.text)).length, 0);
  });

  it('W8: an unexplained stall goes to the Master once', () => {
    const a = stallAfter({});
    assert.equal(a.posts.filter((p) => /\[W8\]/.test(p.text)).length, 1);
    a.tick(60e3);
    assert.equal(a.posts.filter((p) => /\[W8\]/.test(p.text)).length, 1);
  });

  it('W8: when every open task waits on the user\'s decision, the user is told and the Master is not', () => {
    const a = stallAfter({ tasks: [{ id: 't1', title: 'x', status: 'blocked', blockReason: 'human_decision' }], decisions: [{ id: 'd1', status: 'open', title: '要不要重跑 3GHz' }] });
    assert.equal(a.posts.filter((p) => /\[W8\]/.test(p.text)).length, 0);
    assert.ok(a.notes.some((n) => /等你拍板/.test(n.title) && /3GHz/.test(n.body)));
  });
});
