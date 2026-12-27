'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMesh } = require('../server/mesh');
const { createWatchdog } = require('../server/mesh-watchdog');
const codex = require('../../app/codex-cli');

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-p2-'));
  const events = [];
  const sessions = new Map();
  const machines = new Map([['pc', { online: true, sessions }]]);
  const mesh = createMesh({ dataDir: dir, machines, dispatchControl: async (_m, d) => {
    events.push(d);
    return options.busy && d.t === 'send' ? { ok: false, busy: true, msg: 'busy' } : { ok: true };
  } });
  const parent = mesh.saveProject({ name: 'parent', autoAcceptMission: options.autoAcceptMission === true }).project;
  const master = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:parent', role: 'master', alias: 'master' }).node;
  sessions.set(master.sessionId, { state: 'idle' });
  return { dir, mesh, parent, master, events, sessions, close: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('create child mission, review, reject, reopen, and unlock only after acceptance', async () => {
  const f = setup();
  try {
    const { mesh, parent, master, events } = f;
    await mesh.manageTask({ projectId: parent.id, action: 'add', taskId: 'T1', title: 'one' });
    await mesh.manageTask({ projectId: parent.id, action: 'add', taskId: 'T2', title: 'two', blockedBy: ['T1'] });
    const spawn = await mesh.spawnWorker({ projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc',
      fromSessionId: master.sessionId, asMission: true, missionName: 'child', parentTaskId: 'T1',
      machine: 'pc', cwd: 'D:/repo', tool: 'agy', model: 'gemini-4-neon-medium', prompt: 'work', goal: 'goal' });
    assert.equal(spawn.ok, true);
    assert.equal(spawn.node.role, 'master');
    assert.equal(mesh.getProject(spawn.missionId).parentId, parent.id);
    assert.equal(mesh.getProject(parent.id).tasks.find((t) => t.id === 'T1').missionId, spawn.missionId);
    assert.ok(events.find((e) => e.t === 'launch').prompt.includes('projectId="parent"'));
    const node = mesh.upsertNode(spawn.missionId, { id: spawn.node.id, machine: 'pc', sessionId: 'codex:child' }).node;
    const forbidden = await mesh.spawnWorker({ projectId: spawn.missionId, fromNodeId: node.id, fromMachine: 'pc',
      fromSessionId: node.sessionId, asMission: true, missionName: 'nested', machine: 'pc', cwd: 'D:/repo', tool: 'claude' });
    assert.equal(forbidden.ok, false);
    mesh.setProjectStatus(spawn.missionId, 'completed', { summary: 'finished' });
    assert.equal(mesh.getProject(parent.id).tasks.find((t) => t.id === 'T1').status, 'review');
    assert.equal((await mesh.manageTask({ projectId: parent.id, action: 'claim', taskId: 'T2' })).ok, false);
    await mesh.manageTask({ projectId: parent.id, action: 'update', taskId: 'T1', status: 'in_progress', rejectNote: 'retry' });
    assert.equal(mesh.getProject(spawn.missionId).status, 'active');
    assert.equal(mesh.getProject(parent.id).tasks.find((t) => t.id === 'T1').rejectNote, 'retry');
    mesh.setProjectStatus(spawn.missionId, 'completed', { summary: 'finished again' });
    await mesh.manageTask({ projectId: parent.id, action: 'update', taskId: 'T1', status: 'done' });
    assert.equal((await mesh.manageTask({ projectId: parent.id, action: 'claim', taskId: 'T2' })).ok, true);
  } finally { f.close(); }
});

test('auto accept marks linked parent task done', async () => {
  const f = setup({ autoAcceptMission: true });
  try {
    const { mesh, parent } = f;
    const child = mesh.saveProject({ name: 'child', parentId: parent.id }).project;
    await mesh.manageTask({ projectId: parent.id, action: 'add', taskId: 'T1', title: 'task', missionId: child.id });
    mesh.setProjectStatus(child.id, 'completed', { summary: 'done' });
    assert.equal(mesh.getProject(parent.id).tasks.find((t) => t.id === 'T1').status, 'done');
  } finally { f.close(); }
});

test('archive gate blocks active session before mutation unless forceClose', async () => {
  const f = setup();
  try {
    const { mesh, parent, sessions } = f;
    const n = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:worker', role: 'worker', alias: 'worker' }).node;
    sessions.set(n.sessionId, { state: 'working', lines: [{ text: 'working' }] });
    const blocked = await mesh.reviewNode({ projectId: parent.id, nodeId: n.id, action: 'archive', closeTerminal: true });
    assert.equal(blocked.activeSession, true);
    assert.equal(mesh.getProject(parent.id).nodes.find((x) => x.id === n.id).archived, false);
    const forced = await mesh.reviewNode({ projectId: parent.id, nodeId: n.id, action: 'archive', closeTerminal: true, forceClose: true });
    assert.equal(forced.ok, true);
  } finally { f.close(); }
});

test('Codex busy screen does not type, and busy delivery queues for automatic flush', async () => {
  const calls = [];
  const bridge = { screen: async () => 'Working · esc to interrupt', send: async () => calls.push('send'),
    type: async () => calls.push('type'), key: async () => calls.push('key') };
  const result = await codex.send(bridge, 1, 'message');
  assert.equal(result.busy, true);
  assert.deepEqual(calls, []);
  bridge.screen = async () => 'Do you trust this directory? Allow / Approve';
  assert.equal((await codex.send(bridge, 1, 'message')).busy, true);
  assert.deepEqual(calls, []);
  const f = setup({ busy: true });
  try {
    const { mesh, parent, sessions, events } = f;
    const n = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:worker', role: 'worker', alias: 'worker' }).node;
    sessions.set(n.sessionId, { state: 'idle' });
    const sent = await mesh.sendMessage({ projectId: parent.id, toNodeId: n.id, text: 'message' });
    assert.equal(sent.queued, true);
    const inbox = mesh.getProject(parent.id).nodes.find((x) => x.id === n.id).inbox;
    assert.equal(inbox.length, 1);
    assert.ok(!inbox[0].needsManualWake);
    mesh.onMachineState('pc', [{ id: n.sessionId, state: 'idle' }]);
    assert.ok(events.filter((e) => e.t === 'send' && e.id === n.sessionId).length >= 2);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(mesh.getProject(parent.id).nodes.find((x) => x.id === n.id).inbox.every((m) => !m.needsManualWake));
  } finally { f.close(); }
});

test('spawn accepts verifierNodeId and routes report to verifier', async () => {
  const f = setup();
  try {
    const { mesh, parent, master, sessions, events } = f;
    const verifier = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:verifier', role: 'verifier', alias: 'verifier' }).node;
    sessions.set(verifier.sessionId, { state: 'idle' });
    const spawn = await mesh.spawnWorker({ projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc',
      fromSessionId: master.sessionId, machine: 'pc', cwd: 'D:/repo', tool: 'claude',
      verifierNodeId: verifier.id, maxRejects: 4, prompt: 'work' });
    assert.equal(spawn.ok, true);
    assert.equal(spawn.node.verifierNodeId, verifier.id);
    const worker = mesh.upsertNode(parent.id, { id: spawn.node.id, machine: 'pc', sessionId: 'codex:worker' }).node;
    const report = await mesh.reportResult({ projectId: parent.id, fromNodeId: worker.id, fromMachine: 'pc',
      fromSessionId: worker.sessionId, summary: 'done' });
    assert.equal(report.ok, true);
    assert.ok(events.some((e) => e.t === 'send' && e.id === verifier.sessionId));
  } finally { f.close(); }
});

test('long direct send uses a board doorbell and short send retains content', async () => {
  const f = setup();
  try {
    const { mesh, parent, sessions, events } = f;
    const n = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:worker', role: 'worker', alias: 'worker' }).node;
    sessions.set(n.sessionId, { state: 'idle' });
    await mesh.sendMessage({ projectId: parent.id, toNodeId: n.id, text: 'short hello' });
    assert.ok(events.at(-1).text.includes('short hello'));
    const text = 'long-content-'.repeat(100);
    await mesh.sendMessage({ projectId: parent.id, toNodeId: n.id, text });
    assert.ok(!events.at(-1).text.includes(text));
    assert.match(events.at(-1).text, /#\d+/);
    assert.ok(mesh.readBoard({ projectId: parent.id }).entries.some((e) => e.text.includes(text)));
  } finally { f.close(); }
});

test('parent W8 includes child nodes and does not report when child is working', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-p2-w8-'));
  try {
    let now = 100000;
    let state = 'working';
    const events = [];
    const parent = { id: 'P', nodes: [{ id: 'pm', role: 'master', machine: 'pc', sessionId: 'pm' }], tasks: [{ status: 'pending' }] };
    const child = { id: 'C', parentId: 'P', nodes: [{ id: 'sm', role: 'master', machine: 'pc', sessionId: 'sm' },
      { id: 'w', role: 'worker', machine: 'pc', sessionId: 'w' }], tasks: [] };
    const wd = createWatchdog({ dataDir: dir, now: () => now, getProjects: () => [parent, child],
      getMachines: () => new Map([['pc', { online: true }]]), liveSessionOf: (_m, id) => ({ online: true, state: id === 'w' ? state : 'idle' }),
      recordEvent: (p, e) => events.push({ projectId: p.id, ...e }), startupGraceMs: 0 });
    wd.updateConfig({ swarmStallMin: 1 });
    wd.tick(); now += 120000; wd.tick();
    assert.ok(!events.some((e) => e.projectId === 'P' && e.kind === 'W8_SWARM_STALL'));
    state = 'idle'; wd.tick(); now += 61000; wd.tick();
    assert.equal(events.filter((e) => e.projectId === 'P' && e.kind === 'W8_SWARM_STALL').length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('mission workspaces define an independent fence when set, and inherit parent fence when omitted', async () => {
  const f = setup();
  try {
    const { mesh, parent, master } = f;
    mesh.saveProject({ id: parent.id, workspaces: [{ machine: 'pc', path: 'D:/allowed', mode: 'rw' }] });

    // 1) Omitting missionWorkspaces inherits parent fence -> cwd outside parent is blocked
    const inheritBlocked = await mesh.spawnWorker({ projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc',
      fromSessionId: master.sessionId, asMission: true, missionName: 'inherit-out', machine: 'pc', cwd: 'D:/other',
      tool: 'agy', model: 'gemini-4-neon-medium' });
    assert.equal(inheritBlocked.ok, false);
    assert.ok(!mesh.listProjects().some((p) => p.name === 'inherit-out'));

    // 2) Providing missionWorkspaces allows a child mission outside parent fence, as long as cwd is inside its own fence
    const independentOk = await mesh.spawnWorker({ projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc',
      fromSessionId: master.sessionId, asMission: true, missionName: 'independent-ws', machine: 'pc', cwd: 'D:/other/sub',
      missionWorkspaces: [{ machine: 'pc', path: 'D:/other', mode: 'rw' }], tool: 'agy', model: 'gemini-4-neon-medium' });
    assert.equal(independentOk.ok, true, independentOk.msg);
    const child = mesh.getProject(independentOk.missionId);
    assert.equal(child.inheritedWorkspaces, false);
    assert.equal(mesh.checkWorkspaceAccess(child, 'pc', 'D:/other/sub', true).ok, true);
    assert.equal(mesh.checkWorkspaceAccess(child, 'pc', 'D:/allowed', true).ok, false);

    // 3) Providing missionWorkspaces still enforces the child's own fence against Sub-Master cwd
    const ownFenceBlocked = await mesh.spawnWorker({ projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc',
      fromSessionId: master.sessionId, asMission: true, missionName: 'own-fence-miss', machine: 'pc', cwd: 'D:/allowed',
      missionWorkspaces: [{ machine: 'pc', path: 'D:/other', mode: 'rw' }], tool: 'agy', model: 'gemini-4-neon-medium' });
    assert.equal(ownFenceBlocked.ok, false);
    assert.ok(!mesh.listProjects().some((p) => p.name === 'own-fence-miss'));
  } finally { f.close(); }
});

test('N1: Codex busy check only reads the last 8 non-empty screen lines', async () => {
  const calls = [];
  const history = ['• Running tests in old turn', 'Allow command? (approved earlier)', ...Array.from({ length: 10 }, (_, i) => `history line ${i}`)];
  const idle = [...history, '', '›  Ask Codex to do anything', '', '  gpt-6.1-terra · 80% left'].join('\n');
  const bridge = { screen: async () => idle, send: async () => { calls.push('send'); return { ok: true }; },
    type: async () => { calls.push('type'); return { ok: true }; }, key: async () => { calls.push('key'); return { ok: true }; } };
  assert.equal(codex.screenTail(idle).split('\n').length, 8);
  assert.ok(!/Running|Allow/.test(codex.screenTail(idle)));
  const r = await codex.send(bridge, 1, 'hello', { settleMs: 0, verifySubmit: false });
  assert.ok(!r || r.busy !== true);
  assert.ok(calls.length > 0);
  calls.length = 0;
  bridge.screen = async () => [...history, '• Working (3s · esc to interrupt)', '›'].join('\n');
  assert.equal((await codex.send(bridge, 1, 'hello', { settleMs: 0, verifySubmit: false })).busy, true);
  assert.deepEqual(calls, []);
});

test('N2: failed Sub-Master launch rolls back the empty mission and keeps the parent task', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-p2-n2-'));
  try {
    const sessions = new Map();
    const machines = new Map([['pc', { online: true, sessions }]]);
    const mesh = createMesh({ dataDir: dir, machines, dispatchControl: async (_m, d) =>
      (d.t === 'launch' ? { ok: false, msg: 'launch failed' } : { ok: true }) });
    const parent = mesh.saveProject({ name: 'parent' }).project;
    const master = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:parent', role: 'master', alias: 'master' }).node;
    sessions.set(master.sessionId, { state: 'idle' });
    await mesh.manageTask({ projectId: parent.id, action: 'add', taskId: 'T1', title: 'one' });
    const before = mesh.listProjects().length;
    const r = await mesh.spawnWorker({ projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc',
      fromSessionId: master.sessionId, asMission: true, missionName: 'ghost', parentTaskId: 'T1',
      machine: 'pc', cwd: 'D:/repo', tool: 'agy', model: 'gemini-4-neon-medium', prompt: 'work' });
    assert.equal(r.ok, false);
    assert.equal(r.rolledBack, true);
    assert.equal(mesh.listProjects().length, before);
    assert.ok(!mesh.listProjects().some((p) => p.name === 'ghost'));
    const t1 = mesh.getProject(parent.id).tasks.find((t) => t.id === 'T1');
    assert.equal(t1.status, 'pending');
    assert.ok(!t1.missionId);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('project hard cap aggregates across root project and active child missions, ignoring completed missions', async () => {
  const f = setup();
  try {
    const { mesh, parent, master } = f;
    mesh.watchdog.updateConfig({ concurrencyCaps: [{ harness: 'claude', model: '', projectMax: 1, globalSoft: 0 }] });
    const m1 = mesh.saveProject({ name: 'm1', parentId: parent.id }).project;
    const m2 = mesh.saveProject({ name: 'm2', parentId: parent.id }).project;
    const mDone = mesh.saveProject({ name: 'mDone', parentId: parent.id }).project;
    // Active claude node in child mission m1 consumes the root project's projectMax=1
    mesh.upsertNode(m1.id, { machine: 'pc', sessionId: 'claude:m1w', role: 'worker', tool: 'claude', alias: 'w-m1' });
    // Spawning another claude in sibling mission m2 MUST be rejected by root project's hard cap
    const blockedInM2 = await mesh.spawnWorker({
      projectId: m2.id,
      machine: 'pc',
      cwd: 'D:/repo',
      tool: 'claude',
      prompt: 'test',
      _origin: 'ui',
    });
    assert.equal(blockedInM2.ok, false);
    assert.match(blockedInM2.msg, /上限/);

    // Completing m1 frees the root project cap; a node in completed mDone does not count either
    mesh.setProjectStatus(m1.id, 'completed', { summary: 'done' });
    mesh.upsertNode(mDone.id, { machine: 'pc', sessionId: 'claude:old', role: 'worker', tool: 'claude', alias: 'w-done' });
    mesh.setProjectStatus(mDone.id, 'completed', { summary: 'done' });
    const allowedNow = await mesh.spawnWorker({
      projectId: m2.id,
      machine: 'pc',
      cwd: 'D:/repo',
      tool: 'claude',
      prompt: 'test',
      _origin: 'ui',
    });
    assert.equal(allowedNow.ok, true);
    assert.equal(allowedNow.node.tool, 'claude');
    assert.ok(master);
  } finally { f.close(); }
});

test('subMasterHarnesses defaults to ["agy"], restricts explicit tool and pool routing, and can be adjusted in config', async () => {
  const f = setup();
  try {
    const { mesh, parent, master } = f;
    // Default config only allows agy for Sub-Master: explicit tool='claude' is rejected without creating a shell
    const denied = await mesh.spawnWorker({
      projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc', fromSessionId: master.sessionId,
      asMission: true, missionName: 'denied-claude', machine: 'pc', cwd: 'D:/repo', tool: 'claude', prompt: 'work',
    });
    assert.equal(denied.ok, false);
    assert.match(denied.msg, /Sub-Master/);
    assert.ok(!mesh.listProjects().some((p) => p.name === 'denied-claude'));

    // Pool routing with codex first still restricts Sub-Master to agy
    mesh.modelRouter.savePools({
      flagship: [
        { harness: 'codex', model: 'gpt-6.2-sol' },
        { harness: 'agy', model: 'gemini-4-neon-medium' },
      ],
    });
    const pooled = await mesh.spawnWorker({
      projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc', fromSessionId: master.sessionId,
      asMission: true, missionName: 'pool-agy', machine: 'pc', cwd: 'D:/repo', pool: 'flagship', prompt: 'work',
    });
    assert.equal(pooled.ok, true);
    assert.equal(pooled.node.tool, 'agy');

    // Updating subMasterHarnesses to ['agy', 'claude'] allows claude Sub-Master
    mesh.watchdog.updateConfig({ subMasterHarnesses: ['agy', 'claude'] });
    const allowedClaude = await mesh.spawnWorker({
      projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc', fromSessionId: master.sessionId,
      asMission: true, missionName: 'allowed-claude', machine: 'pc', cwd: 'D:/repo', tool: 'claude', prompt: 'work',
    });
    assert.equal(allowedClaude.ok, true);
    assert.equal(allowedClaude.node.tool, 'claude');

    // Empty array [] lifts restriction completely
    mesh.watchdog.updateConfig({ subMasterHarnesses: [] });
    const unrestricted = await mesh.spawnWorker({
      projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc', fromSessionId: master.sessionId,
      asMission: true, missionName: 'any-codex', machine: 'pc', cwd: 'D:/repo', tool: 'codex', prompt: 'work',
    });
    assert.equal(unrestricted.ok, true);
    assert.equal(unrestricted.node.tool, 'codex');
  } finally { f.close(); }
});

test('adopting an existing standalone project auto-links parent task, notifies only Sub-Master, and closes the review loop', async () => {
  const f = setup();
  try {
    const { mesh, parent, master, events, sessions } = f;
    // Standalone project started before parent existed
    const solo = mesh.saveProject({ name: 'solo-sub', desc: '先启动的子模块' }).project;
    const soloMaster = mesh.upsertNode(solo.id, { machine: 'pc', sessionId: 'codex:solo-m', role: 'master', alias: 'solo-m' }).node;
    const soloWorker = mesh.upsertNode(solo.id, { machine: 'pc', sessionId: 'codex:solo-w', role: 'worker', alias: 'solo-w', wakeMode: 'all' }).node;
    sessions.set(soloMaster.sessionId, { state: 'idle' });
    sessions.set(soloWorker.sessionId, { state: 'idle' });

    // Adopt solo into parent
    const adopted = mesh.saveProject({ id: solo.id, name: solo.name, parentId: parent.id });
    assert.equal(adopted.ok, true);
    assert.equal(adopted.project.parentId, parent.id);
    await new Promise((resolve) => setImmediate(resolve));

    // 1. Parent automatically gets an in_progress task linked via missionId
    const parentTasks = mesh.getProject(parent.id).tasks;
    assert.equal(parentTasks.length, 1);
    const linked = parentTasks[0];
    assert.equal(linked.missionId, solo.id);
    assert.equal(linked.status, 'in_progress');
    assert.equal(linked.title, 'solo-sub');

    // 2. Child board receives system notice & only Sub-Master (not wakeMode=all worker, not parent master) is woken
    const childEntries = mesh.readBoard({ projectId: solo.id }).entries;
    assert.ok(childEntries.some((e) => e.kind === 'system' && e.text.includes('projectId="parent"') && e.text.includes('mesh_report(toParent=true)') && e.text.includes(linked.id)));
    assert.ok(events.some((e) => e.t === 'send' && e.id === soloMaster.sessionId));
    assert.ok(!events.some((e) => e.t === 'send' && e.id === soloWorker.sessionId));
    assert.ok(!events.some((e) => e.t === 'send' && e.id === master.sessionId));

    // Parent board gets non-intrusive audit note
    const parentEntries = mesh.readBoard({ projectId: parent.id }).entries;
    assert.ok(parentEntries.some((e) => e.kind === 'system' && e.text.includes(solo.id) && e.text.includes(linked.id)));

    // 3. Idempotent on detach + re-adopt: does not create duplicate parent task
    mesh.saveProject({ id: solo.id, name: solo.name, parentId: '' });
    mesh.saveProject({ id: solo.id, name: solo.name, parentId: parent.id });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mesh.getProject(parent.id).tasks.filter((t) => t.missionId === solo.id).length, 1);

    // 4. End-to-end federation lifecycle works immediately on the auto-linked task
    mesh.setProjectStatus(solo.id, 'completed', { summary: 'done by adopted sub' });
    assert.equal(mesh.getProject(parent.id).tasks.find((t) => t.id === linked.id).status, 'review');
    await mesh.manageTask({ projectId: parent.id, action: 'update', taskId: linked.id, status: 'in_progress', rejectNote: 'fix edge case' });
    assert.equal(mesh.getProject(solo.id).status, 'active');
  } finally { f.close(); }
});

test('adopting an already-completed project links task as review/done without waking Sub-Master', async () => {
  const f = setup({ autoAcceptMission: true });
  try {
    const { mesh, parent, events, sessions } = f;
    const doneSolo = mesh.saveProject({ name: 'done-solo' }).project;
    const doneMaster = mesh.upsertNode(doneSolo.id, { machine: 'pc', sessionId: 'codex:done-m', role: 'master', alias: 'done-m' }).node;
    sessions.set(doneMaster.sessionId, { state: 'idle' });
    mesh.setProjectStatus(doneSolo.id, 'completed', { summary: 'already finished' });

    mesh.saveProject({ id: doneSolo.id, name: doneSolo.name, parentId: parent.id });
    await new Promise((resolve) => setImmediate(resolve));

    const linked = mesh.getProject(parent.id).tasks.find((t) => t.missionId === doneSolo.id);
    assert.ok(linked);
    assert.equal(linked.status, 'done');
    assert.ok(!events.some((e) => e.t === 'send' && e.id === doneMaster.sessionId));
    assert.ok(mesh.readBoard({ projectId: doneSolo.id }).entries.some((e) => e.kind === 'system' && e.text.includes(parent.id)));
  } finally { f.close(); }
});

test('independentMissions mode keeps all sessions internal, shields discussion parent Master, and smoothly upgrades when disabled', async () => {
  const f = setup();
  try {
    const { mesh, parent, master, events, sessions } = f;
    // Enable independent mode on parent (Master is discussion-only)
    const savedParent = mesh.saveProject({
      id: parent.id,
      name: parent.name,
      independentMissions: true,
      workspaces: [{ machine: 'pc', path: 'D:/shared-topic', mode: 'rw' }],
    }).project;
    assert.equal(savedParent.independentMissions, true);

    // Adopt two standalone subprojects
    const subA = mesh.saveProject({ name: 'sub-a' }).project;
    const subAMaster = mesh.upsertNode(subA.id, { machine: 'pc', sessionId: 'codex:suba-m', role: 'master', alias: 'suba-m' }).node;
    const subAWorker = mesh.upsertNode(subA.id, { machine: 'pc', sessionId: 'codex:suba-w', role: 'worker', alias: 'suba-w' }).node;
    const subB = mesh.saveProject({ name: 'sub-b' }).project;
    const subBMaster = mesh.upsertNode(subB.id, { machine: 'pc', sessionId: 'codex:subb-m', role: 'master', alias: 'subb-m' }).node;
    sessions.set(subAMaster.sessionId, { state: 'idle' });
    sessions.set(subAWorker.sessionId, { state: 'idle' });
    sessions.set(subBMaster.sessionId, { state: 'idle' });

    mesh.saveProject({ id: subA.id, name: subA.name, parentId: parent.id });
    mesh.saveProject({ id: subB.id, name: subB.name, parentId: parent.id });
    await new Promise((resolve) => setImmediate(resolve));

    // Still shares parent memoryOwnerId and inherited workspaces, but parent task list is untouched
    const enrichedA = mesh.getProject(subA.id);
    assert.equal(enrichedA.memoryOwnerId, parent.id);
    assert.equal(enrichedA.parentIndependentMode, true);
    assert.equal(enrichedA.inheritedWorkspaces, true);
    assert.equal(mesh.getProject(parent.id).tasks.length, 0);

    // Child Sub-Master receives independent-mode notice (not federation toParent instructions), parent Master never woken
    const childNotice = mesh.readBoard({ projectId: subA.id }).entries.at(-1);
    assert.match(childNotice.text, /独立模式/);
    assert.match(childNotice.text, /无需调用 mesh_report\(toParent=true\)/);
    assert.ok(!events.some((e) => e.t === 'send' && e.id === master.sessionId));

    // Scoped view hides sibling proxies and flags independentMissions
    const viewA = mesh.scopedViewFor({ projectId: subA.id, nodeId: subAMaster.id, machine: 'pc', sessionId: subAMaster.sessionId });
    assert.equal(viewA.project.parentSummary.independentMissions, true);
    assert.deepEqual(viewA.project.siblings, []);

    events.length = 0;

    // Cross-project board post, direct send, parent mention proxy, and reportResult(toParent=true) stay internal
    const blockedBoard = await mesh.postBoard({
      projectId: parent.id, fromNodeId: subAMaster.id, fromMachine: 'pc', fromSessionId: subAMaster.sessionId,
      text: '@master trying to write parent board',
    });
    assert.equal(blockedBoard.ok, false);
    assert.equal(blockedBoard.independentMode, true);

    const blockedSend = await mesh.sendMessage({
      projectId: subA.id, fromNodeId: master.id, fromMachine: 'pc', fromSessionId: master.sessionId,
      toNodeId: 'master', text: 'cross-project command',
    });
    assert.equal(blockedSend.ok, false);
    assert.equal(blockedSend.independentMode, true);

    const blockedProxySend = await mesh.sendMessage({
      projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc', fromSessionId: master.sessionId,
      toNodeId: subA.id, text: 'via proxy',
    });
    assert.equal(blockedProxySend.ok, false);
    assert.equal(blockedProxySend.independentMode, true);

    // Mentioning @sub-a on parent board does NOT wake Sub-Master
    await mesh.postBoard({
      projectId: parent.id, fromNodeId: master.id, fromMachine: 'pc', fromSessionId: master.sessionId,
      text: `@${subA.id} discussion mention only`,
    });
    assert.ok(!events.some((e) => e.t === 'send' && e.id === subAMaster.sessionId));

    // Sub-Master calling reportResult(toParent=true) stays inside subA and does NOT wake parent Master
    const rep = await mesh.reportResult({
      projectId: subA.id, fromNodeId: subAMaster.id, fromMachine: 'pc', fromSessionId: subAMaster.sessionId,
      toParent: true, summary: 'internal milestone',
    });
    assert.equal(rep.ok, true);
    assert.equal(rep.parentSkipped, 'independent_mode');
    assert.ok(!events.some((e) => e.t === 'send' && e.id === master.sessionId));

    // Internal worker -> Sub-Master report works normally inside subA
    const internalRep = await mesh.reportResult({
      projectId: subA.id, fromNodeId: subAWorker.id, fromMachine: 'pc', fromSessionId: subAWorker.sessionId,
      summary: 'worker finished',
    });
    assert.equal(internalRep.ok, true);
    assert.ok(events.some((e) => e.t === 'send' && e.id === subAMaster.sessionId));

    // Turning OFF independent mode smoothly upgrades all subprojects into unified federation
    events.length = 0;
    mesh.saveProject({ id: parent.id, name: parent.name, independentMissions: false });
    await new Promise((resolve) => setImmediate(resolve));
    const upgradedTasks = mesh.getProject(parent.id).tasks;
    assert.equal(upgradedTasks.length, 2);
    assert.ok(upgradedTasks.some((t) => t.missionId === subA.id && t.status === 'in_progress'));
    assert.ok(upgradedTasks.some((t) => t.missionId === subB.id && t.status === 'in_progress'));
    assert.ok(events.some((e) => e.t === 'send' && e.id === subAMaster.sessionId));
    assert.ok(events.some((e) => e.t === 'send' && e.id === subBMaster.sessionId));
    assert.ok(!events.some((e) => e.t === 'send' && e.id === master.sessionId));
  } finally { f.close(); }
});

test('watchdog in independentMissions mode reports only to each Sub-Master and never to parent discussion Master', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-p2-indep-wd-'));
  try {
    let now = 100000;
    const deliveries = [];
    const boardPosts = [];
    const recorded = [];
    const parent = {
      id: 'P',
      name: '主课题讨论',
      independentMissions: true,
      nodes: [{ id: 'pm', role: 'master', alias: 'discuss-m', machine: 'pc', sessionId: 'pm', reviewStatus: 'running' }],
      tasks: [{ id: 'D1', title: '讨论大纲', status: 'pending' }],
    };
    const child = {
      id: 'C',
      name: '子项目一',
      parentId: 'P',
      nodes: [
        { id: 'sm', role: 'master', alias: 'sub-m', machine: 'pc', sessionId: 'sm', reviewStatus: 'running' },
        { id: 'w1', role: 'worker', alias: 'worker-1', machine: 'pc', sessionId: 'w1', reviewStatus: 'running' },
      ],
      tasks: [{ id: 'CT1', title: '子局任务', status: 'in_progress' }],
    };
    const liveMap = {
      pm: { online: true, state: 'idle', asking: false },
      sm: { online: true, state: 'idle', asking: true }, // Sub-Master stuck on asking -> triggers W2_ASKING
      w1: { online: true, state: 'idle', asking: false }, // Worker idle without report -> W1 + child W8
    };
    const wd = createWatchdog({
      dataDir: dir,
      now: () => now,
      getProjects: () => [parent, child],
      getMachines: () => new Map([['pc', { online: true }]]),
      liveSessionOf: (_m, sid) => liveMap[sid] || null,
      deliverToNode: async (proj, node, text) => { deliveries.push({ projectId: proj.id, nodeId: node.id, text }); return { ok: true }; },
      postBoard: async (d) => { boardPosts.push(d); return { ok: true }; },
      recordEvent: (p, e) => recorded.push({ projectId: p.id, ...e }),
      startupGraceMs: 0,
    });
    wd.updateConfig({ idleNudgeMin: 1, idleAlertMin: 2, askingAlertMin: 2, swarmStallMin: 2 });

    wd.tick();
    now += 4 * 60 * 1000; // +4 min: exceeds W1 (1+2=3m), W2 (2m), W8 (2m)
    wd.tick();

    // 1. Sub-Master triggered W2_ASKING locally, but NEVER escalated to parent board @master
    assert.ok(recorded.some((e) => e.projectId === 'C' && e.nodeId === 'sm' && e.kind === 'W2_ASKING'));
    assert.ok(!boardPosts.some((p) => p.projectId === 'P'), `父课题不应收到任何看门狗发帖：${JSON.stringify(boardPosts)}`);

    // 2. Worker W1_IDLE alert delivered ONLY to child Sub-Master ('sm'), never to parent Master ('pm')
    assert.ok(deliveries.some((d) => d.projectId === 'C' && d.nodeId === 'sm'));
    assert.ok(!deliveries.some((d) => d.nodeId === 'pm'));

    // 3. W8_SWARM_STALL fires ONLY inside child targeting @sub-m; parent does NOT aggregate child nodes or fire W8
    assert.ok(recorded.some((e) => e.projectId === 'C' && e.kind === 'W8_SWARM_STALL'));
    assert.ok(!recorded.some((e) => e.projectId === 'P' && e.kind === 'W8_SWARM_STALL'));
    assert.ok(boardPosts.some((p) => p.projectId === 'C' && p.text.startsWith('@sub-m [W8]')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
