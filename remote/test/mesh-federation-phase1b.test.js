'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMesh } = require('../server/mesh');
const { createWatchdog } = require('../server/mesh-watchdog');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-fed-'));
  const mesh = createMesh({ dataDir: dir, machines: new Map(), dispatchControl: async () => ({ ok: true }) });
  const parent = mesh.saveProject({ name: 'root' }).project;
  const root = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:root', role: 'master', alias: 'master' }).node;
  const make = (name, alias) => {
    const p = mesh.saveProject({ name, parentId: parent.id, mentionAlias: alias }).project;
    const n = mesh.upsertNode(p.id, { machine: 'pc', sessionId: `codex:${name}`, role: 'master', alias: 'master' }).node;
    return { p, n };
  };
  const a = make('missionA', 'alpha');
  const b = make('missionB', 'beta');
  const call = (x) => ({ fromNodeId: x.n.id, fromMachine: 'pc', fromSessionId: x.n.sessionId });
  return { mesh, dir, parent, root, a, b, call, close: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('parent mentions, proxy attribution and parent cursor isolation', async () => {
  const f = fixture();
  try {
    const { mesh, parent, a, b, call } = f;
    const m = await mesh.postBoard({ projectId: parent.id, text: '@master hello' });
    assert.ok(!m.deliveries.some((x) => x.nodeId === a.p.id || x.nodeId === b.p.id));
    const p = await mesh.postBoard({ projectId: 'parent', ...call(a), text: '@beta hello' });
    assert.equal(p.ok, true);
    assert.equal(p.projectId, parent.id);
    assert.equal(p.entry.nodeId, a.p.id);
    assert.equal(p.entry.crossProject.fromNodeId, a.n.id);
    assert.ok(p.deliveries.some((x) => x.nodeId === b.p.id));
    assert.ok(!p.deliveries.some((x) => x.nodeId === a.p.id));
    const n = mesh.getProject(b.p.id).nodes.find((x) => x.id === b.n.id);
    assert.equal(n.parentLastMentionedSeq, p.entry.seq);
    assert.equal(n.lastMentionedSeq || 0, 0);
    const r = mesh.readBoard({ projectId: 'parent', nodeId: b.n.id, machine: 'pc', sessionId: b.n.sessionId });
    assert.equal(r.projectId, parent.id);
    assert.equal(r.lastReadSeq, p.entry.seq);
  } finally { f.close(); }
});

test('parent access only permits sub-masters and collision aliases do not resolve', async () => {
  const f = fixture();
  try {
    const { mesh, parent, a, b, call } = f;
    const worker = mesh.upsertNode(a.p.id, { machine: 'pc', sessionId: 'codex:worker', role: 'worker', alias: 'w' }).node;
    const args = { nodeId: worker.id, machine: 'pc', sessionId: worker.sessionId };
    assert.equal(mesh.readBoard({ projectId: parent.id, ...args }).ok, false);
    assert.equal((await mesh.postBoard({ projectId: parent.id, ...args, text: 'denied' })).ok, false);
    assert.equal(mesh.readBoard({ projectId: b.p.id, nodeId: a.n.id, machine: 'pc', sessionId: a.n.sessionId }).ok, false);
    mesh.saveProject({ id: b.p.id, mentionAlias: 'master' });
    const p = await mesh.postBoard({ projectId: parent.id, ...call(a), text: '@master' });
    assert.ok(!p.entry.targets.includes(b.p.id));
    assert.ok(!p.deliveries.some((x) => x.nodeId === b.p.id));
  } finally { f.close(); }
});

test('alternating sibling posts pause and parent master resets', async () => {
  const f = fixture();
  try {
    const { mesh, parent, root, a, b, call } = f;
    for (let i = 0; i < 6; i++) {
      const source = i % 2 ? b : a;
      const dest = i % 2 ? a : b;
      const r = await mesh.postBoard({ projectId: parent.id, ...call(source), text: `@${dest.p.id} ping` });
      assert.equal(r.ok, true);
    }
    const paused = await mesh.postBoard({ projectId: parent.id, ...call(a), text: '@all' });
    assert.equal(paused.siblingPaused, true);
    assert.ok(!paused.deliveries.some((x) => x.nodeId === b.p.id));
    await mesh.postBoard({ projectId: parent.id, fromNodeId: root.id, fromMachine: 'pc', fromSessionId: root.sessionId, text: 'resume' });
    const resumed = await mesh.postBoard({ projectId: parent.id, ...call(a), text: `@${b.p.id}` });
    assert.ok(resumed.deliveries.some((x) => x.nodeId === b.p.id));
  } finally { f.close(); }
});

test('explicit parent reports and completion reference', async () => {
  const f = fixture();
  try {
    const { mesh, parent, a, call } = f;
    const before = mesh.readBoard({ projectId: parent.id }).latestSeq;
    const local = await mesh.reportResult({ projectId: a.p.id, ...call(a), summary: 'local' });
    assert.equal(local.ok, true);
    assert.equal(mesh.readBoard({ projectId: parent.id }).latestSeq, before);
    const shared = await mesh.reportResult({ projectId: a.p.id, ...call(a), summary: 'shared', toParent: true, artifacts: ['result.npz'] });
    assert.equal(shared.ok, true);
    const report = mesh.getProject(a.p.id).lastParentReport;
    assert.ok(report.seq > before);
    const result = mesh.setProjectStatus(a.p.id, 'completed', { summary: 'finished' });
    assert.equal(result.ok, true);
    const entries = mesh.readBoard({ projectId: parent.id }).entries;
    assert.ok(entries.some((e) => e.text.includes(`前期阶段汇报见 #${report.seq}`)));
  } finally { f.close(); }
});

test('proxy channel subscriptions and @all are stopped during sibling pause, with RPC forgery rejected', async () => {
  const f = fixture();
  try {
    const { mesh, parent, a, b, call } = f;
    mesh.manageChannel({ projectId: parent.id, action: 'create', channel: 'sync' });
    mesh.manageChannel({ projectId: parent.id, action: 'subscribe', channel: 'sync', nodeId: b.p.id });
    const ch = await mesh.postBoard({ projectId: parent.id, ...call(a), text: '@#sync' });
    assert.ok(ch.deliveries.some((d) => d.nodeId === b.p.id));
    const all = await mesh.postBoard({ projectId: parent.id, ...call(a), text: '@all' });
    assert.ok(all.deliveries.some((d) => d.nodeId === b.p.id));
    for (let i = 0; i < 5; i++) {
      const src = i % 2 ? a : b;
      const dst = i % 2 ? b : a;
      await mesh.postBoard({ projectId: parent.id, ...call(src), text: `@${dst.p.id}` });
    }
    let reply;
    await mesh.fromAgentRpc('pc', { t: 'mesh-req', rid: 'forged', op: 'board_post', projectId: parent.id,
      sessionId: 'codex:unregistered', _origin: 'ui', text: 'forged reset' }, { send: (s) => { reply = JSON.parse(s); } });
    assert.equal(reply.ok, true);
    for (const text of [`@${b.p.id}`, '@all', '@#sync']) {
      const paused = await mesh.postBoard({ projectId: parent.id, ...call(a), text });
      assert.equal(paused.siblingPaused, true);
      assert.ok(!paused.deliveries.some((d) => d.nodeId === b.p.id));
    }
    await mesh.postBoard({ projectId: parent.id, _origin: 'ui', text: 'reset' });
    const resumed = await mesh.postBoard({ projectId: parent.id, ...call(a), text: '@#sync' });
    assert.ok(resumed.deliveries.some((d) => d.nodeId === b.p.id));
  } finally { f.close(); }
});

test('parent seq 500 never advances child cursors and flush preserves local delivery', async () => {
  const f = fixture();
  try {
    const { mesh, parent, a, b, call } = f;
    for (let i = 0; i < 499; i++) mesh.board.append(parent.id, { text: 'padding' });
    const p = await mesh.postBoard({ projectId: parent.id, ...call(a), text: `@${b.p.id}` });
    assert.equal(p.entry.seq, 500);
    const bpost = await mesh.postBoard({ projectId: parent.id, ...call(b), text: 'ack' });
    assert.equal(bpost.entry.seq, 501);
    mesh.onMachineState('pc', [{ id: b.n.sessionId, state: 'idle' }]);
    const n = mesh.getProject(b.p.id).nodes.find((x) => x.id === b.n.id);
    assert.equal(n.parentLastPostSeq, 501);
    assert.equal(n.parentLastNudgedSeq, 500);
    assert.equal(n.lastNudgedSeq || 0, 0);
    for (let i = 0; i < 9; i++) mesh.board.append(b.p.id, { text: 'padding' });
    const local = await mesh.postBoard({ projectId: b.p.id, text: '@master local' });
    assert.equal(local.entry.seq, 10);
    assert.equal(mesh.getProject(b.p.id).nodes.find((x) => x.id === b.n.id).lastMentionedSeq, 10);
    assert.ok(local.deliveries.some((d) => d.nodeId === b.n.id));
  } finally { f.close(); }
});

test('watchdog elevates each new sub-master offline event only once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-fed-wd-'));
  try {
    let now = 100000;
    const parent = { id: 'P', nodes: [{ id: 'pm', role: 'master', sessionId: 'root', machine: 'rootpc' }] };
    const child = { id: 'C', name: 'child', parentId: 'P', nodes: [{ id: 'sm', role: 'master', sessionId: 'sub', machine: 'lost', reviewStatus: 'running' }] };
    const posts = [];
    const wd = createWatchdog({ dataDir: dir, getProjects: () => [parent, child], getMachines: () => new Map(),
      now: () => now, postBoard: (d) => { posts.push(d); return { ok: true }; }, startupGraceMs: 0 });
    wd.updateConfig({ offlineAlertMin: 1 });
    wd.tick(); now += 61000; wd.tick(); wd.tick();
    assert.equal(posts.filter((p) => p.projectId === 'P' && p.text.includes('W6_OFFLINE')).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('W7 ignores parent board cursors when child mention was answered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-fed-w7-'));
  try {
    let now = 100000;
    const node = { id: 'sub', role: 'master', machine: 'pc', sessionId: 'sid', reviewStatus: 'running',
      lastMentionedSeq: 10, lastPostSeq: 10, lastMentionedAt: now, parentLastMentionedSeq: 500 };
    const project = { id: 'child', nodes: [node], tasks: [], edges: [] };
    const events = [];
    const wd = createWatchdog({ dataDir: dir, getProjects: () => [project],
      getMachines: () => new Map([['pc', { online: true }]]), liveSessionOf: () => ({ online: true, state: 'idle' }),
      now: () => now, recordEvent: (_p, e) => events.push(e), startupGraceMs: 0 });
    wd.updateConfig({ mentionTimeoutMin: 1 });
    wd.tick(); now += 240000; wd.tick();
    assert.ok(!events.some((e) => /^W7_/.test(e.kind)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('alias collisions, Chinese boundaries, and project names never act as proxy labels', async () => {
  const f = fixture();
  try {
    const { mesh, parent, a, b } = f;
    mesh.saveProject({ id: a.p.id, mentionAlias: '求解' });
    mesh.saveProject({ id: b.p.id, mentionAlias: '求解器' });
    const p = await mesh.postBoard({ projectId: parent.id, text: '@求解，@求解器！@missionA' });
    assert.ok(p.entry.targets.includes(a.p.id));
    assert.ok(p.entry.targets.includes(b.p.id));
    const fullName = await mesh.postBoard({ projectId: parent.id, text: '@missionA' });
    assert.ok(!fullName.entry.targets.includes(a.p.id));
    mesh.saveProject({ id: a.p.id, mentionAlias: 'master' });
    const collision = await mesh.postBoard({ projectId: parent.id, text: '@master' });
    assert.ok(!collision.entry.targets.includes(a.p.id));
    assert.equal(mesh.getProject(a.p.id).mentionAlias, 'master');
  } finally { f.close(); }
});

test('paused state survives reload and a mission without bound parent master stays independent', async () => {
  const f = fixture();
  try {
    const { mesh, dir, parent, a, b, call } = f;
    for (let i = 0; i < 6; i++) {
      const src = i % 2 ? b : a;
      const dst = i % 2 ? a : b;
      await mesh.postBoard({ projectId: parent.id, ...call(src), text: `@${dst.p.id}` });
    }
    const reloaded = createMesh({ dataDir: dir, machines: new Map(), dispatchControl: async () => ({ ok: true }) });
    const paused = await reloaded.postBoard({ projectId: parent.id, ...call(a), text: '@all' });
    assert.equal(paused.siblingPaused, true);
    const orphanParent = reloaded.saveProject({ name: 'parent without master' }).project;
    const child = reloaded.saveProject({ name: 'independent', parentId: orphanParent.id }).project;
    const master = reloaded.upsertNode(child.id, { machine: 'pc', sessionId: 'codex:independent', role: 'master' }).node;
    const before = reloaded.readBoard({ projectId: orphanParent.id }).latestSeq;
    const report = await reloaded.reportResult({ projectId: child.id, fromNodeId: master.id, fromMachine: 'pc',
      fromSessionId: master.sessionId, summary: 'local', toParent: true });
    assert.equal(report.ok, true);
    reloaded.setProjectStatus(child.id, 'completed', { summary: 'done' });
    assert.equal(reloaded.readBoard({ projectId: orphanParent.id }).latestSeq, before);
  } finally { f.close(); }
});

test('parent send routes to proxy and parent master can send to child master', async () => {
  const f = fixture();
  try {
    const { mesh, parent, root, b } = f;
    const args = { fromNodeId: root.id, fromMachine: 'pc', fromSessionId: root.sessionId };
    const proxy = await mesh.sendMessage({ projectId: parent.id, ...args, toNodeId: b.p.id, text: 'parent board' });
    assert.equal(proxy.ok, true);
    assert.ok(proxy.deliveries.some((d) => d.nodeId === b.p.id));
    const direct = await mesh.sendMessage({ projectId: b.p.id, ...args, toNodeId: 'master', text: 'child message' });
    assert.equal(direct.ok, true);
    const n = mesh.getProject(b.p.id).nodes.find((x) => x.id === b.n.id);
    assert.ok(n.inbox.some((m) => m.text.includes('跨局来源') && m.text.includes(parent.id)));
  } finally { f.close(); }
});

test('proxy audit uses the sub-master boundaries and parent reads leave child inbox intact', async () => {
  const f = fixture();
  try {
    const { mesh, parent, a, call } = f;
    mesh.upsertNode(a.p.id, { id: a.n.id, boundaries: ['allowed.js'] });
    const p = await mesh.postBoard({ projectId: parent.id, ...call(a), text: 'audit', done: true,
      gitAudit: { checked: true, isGit: true, changedFiles: ['outside.js'] } });
    assert.equal(p.ok, true);
    assert.deepEqual(p.entry.audit.outOfBounds, ['outside.js']);
    const node = mesh.getProject(a.p.id).nodes.find((n) => n.id === a.n.id);
    node.inbox.push({ id: 'parent', projectId: parent.id, seq: p.entry.seq },
      { id: 'parent-direct', projectId: parent.id }, { id: 'child', projectId: a.p.id, seq: 1 });
    mesh.readBoard({ projectId: 'parent', nodeId: a.n.id, machine: 'pc', sessionId: a.n.sessionId });
    assert.deepEqual(mesh.getProject(a.p.id).nodes.find((n) => n.id === a.n.id).inbox.map((m) => m.id), ['child']);
  } finally { f.close(); }
});

test('reserved master and mission ids cannot be claimed by proxy aliases', async () => {
  const f = fixture();
  try {
    const { mesh, parent, root, a, b } = f;
    const noMaster = mesh.saveProject({ name: 'rootless' }).project;
    const child = mesh.saveProject({ name: 'child', parentId: noMaster.id, mentionAlias: 'master' }).project;
    mesh.upsertNode(child.id, { machine: 'pc', sessionId: 'codex:rootless', role: 'master' });
    const noRoot = await mesh.postBoard({ projectId: noMaster.id, text: '@master' });
    assert.ok(!noRoot.deliveries.some((d) => d.nodeId === child.id));
    for (const [src, dst] of [[a, b], [b, a]]) {
      mesh.saveProject({ id: src.p.id, mentionAlias: dst.p.id });
      const p = await mesh.postBoard({ projectId: parent.id, fromNodeId: root.id, fromMachine: 'pc',
        fromSessionId: root.sessionId, text: `@${dst.p.id}` });
      assert.deepEqual(p.deliveries.filter((d) => [a.p.id, b.p.id].includes(d.nodeId)).map((d) => d.nodeId), [dst.p.id]);
      mesh.saveProject({ id: src.p.id, mentionAlias: src === a ? 'alpha' : 'beta' });
    }
  } finally { f.close(); }
});

test('proxy author is distinguishable, paused delivery is master-only, and skipWake consumes no rounds', async () => {
  const f = fixture();
  try {
    const { mesh, parent, root, a, b, call } = f;
    const worker = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:parentworker', role: 'worker', alias: 'worker' }).node;
    mesh.saveProject({ id: parent.id, maxSiblingRounds: 2 });
    const authored = await mesh.postBoard({ projectId: 'parent', ...call(a), text: 'author' });
    assert.ok(authored.entry.agent.includes(a.p.name));
    await mesh.postBoard({ projectId: 'parent', ...call(a), text: `@${b.p.id}`, skipWake: true });
    const quiet = await mesh.postBoard({ projectId: 'parent', ...call(b), text: `@${a.p.id}`, skipWake: true });
    assert.ok(!quiet.siblingPaused);
    await mesh.postBoard({ projectId: 'parent', ...call(a), text: `@${b.p.id}` });
    await mesh.postBoard({ projectId: 'parent', ...call(b), text: `@${a.p.id}` });
    const paused = await mesh.postBoard({ projectId: 'parent', ...call(a), text: '@all' });
    assert.equal(paused.siblingPaused, true);
    assert.ok(!paused.deliveries.some((d) => d.nodeId === worker.id || d.nodeId === b.p.id));
    assert.ok(paused.deliveries.every((d) => d.nodeId === root.id));
  } finally { f.close(); }
});

test('direct proxy send ignores mentions in body and only boolean true opts in to parent reports', async () => {
  const f = fixture();
  try {
    const { mesh, parent, root, a, b } = f;
    const send = await mesh.sendMessage({ projectId: parent.id, fromNodeId: root.id, fromMachine: 'pc',
      fromSessionId: root.sessionId, toNodeId: b.p.id, text: 'check @alpha' });
    assert.deepEqual(send.deliveries.map((d) => d.nodeId), [b.p.id]);
    const before = mesh.readBoard({ projectId: parent.id }).latestSeq;
    let reply;
    await mesh.fromAgentRpc('pc', { t: 'mesh-req', rid: 'report', op: 'report', projectId: a.p.id,
      nodeId: a.n.id, sessionId: a.n.sessionId, summary: 'fixture', toParent: 'false' },
    { send: (s) => { reply = JSON.parse(s); } });
    assert.equal(reply.ok, true);
    assert.equal(mesh.readBoard({ projectId: parent.id }).latestSeq, before);
  } finally { f.close(); }
});

test('mission ID wins parent alias, and direct sends only target proxy and update its contract', async () => {
  const f = fixture();
  try {
    const { mesh, parent, root, b } = f;
    const observer = mesh.upsertNode(parent.id, { machine: 'pc', sessionId: 'codex:observer', role: 'worker',
      alias: 'observer', wakeMode: 'all' }).node;
    const who = { fromNodeId: root.id, fromMachine: root.machine, fromSessionId: root.sessionId };
    const sent = await mesh.sendMessage({ projectId: parent.id, ...who, toNodeId: b.p.id, text: 'fixture',
      goal: 'new goal', stopCondition: 'new stop' });
    assert.deepEqual(sent.deliveries.map((d) => d.nodeId), [b.p.id]);
    let sub = mesh.getProject(b.p.id).nodes.find((n) => n.id === b.n.id);
    assert.deepEqual([sub.goal, sub.stopCondition], ['new goal', 'new stop']);
    mesh.upsertNode(parent.id, { id: observer.id, alias: b.p.id, wakeMode: 'mentions' });
    const byId = await mesh.postBoard({ projectId: parent.id, ...who, text: `@${b.p.id}` });
    assert.deepEqual(byId.deliveries.map((d) => d.nodeId), [b.p.id]);
    const direct = await mesh.sendMessage({ projectId: b.p.id, ...who, toNodeId: 'master', text: 'fixture',
      goal: 'second goal', stopCondition: 'second stop' });
    sub = mesh.getProject(b.p.id).nodes.find((n) => n.id === b.n.id);
    assert.equal(direct.ok, true);
    assert.deepEqual([sub.goal, sub.stopCondition], ['second goal', 'second stop']);
  } finally { f.close(); }
});

test('unregistered and paused sibling sends cannot change proxy contract', async () => {
  const f = fixture();
  try {
    const { mesh, parent, root, a, b, call } = f;
    mesh.saveProject({ id: parent.id, maxSiblingRounds: 1 });
    mesh.upsertNode(b.p.id, { id: b.n.id, goal: 'original', stopCondition: 'original', reviewStatus: 'done' });
    const state = () => {
      const n = mesh.getProject(b.p.id).nodes.find((x) => x.id === b.n.id);
      return [n.goal, n.stopCondition, n.reviewStatus];
    };
    let reply;
    await mesh.fromAgentRpc('pc', { t: 'mesh-req', rid: 'unregistered', op: 'send', projectId: parent.id,
      sessionId: 'codex:unregistered', toNodeId: b.p.id, text: 'fixture', goal: 'outside', stopCondition: 'outside' },
    { send: (s) => { reply = JSON.parse(s); } });
    assert.equal(reply.ok, false);
    assert.deepEqual(state(), ['original', 'original', 'done']);
    const valid = await mesh.sendMessage({ projectId: parent.id, fromNodeId: root.id, fromMachine: 'pc',
      fromSessionId: root.sessionId, toNodeId: b.p.id, text: 'fixture', goal: 'parent goal', stopCondition: 'parent stop' });
    assert.equal(valid.ok, true);
    assert.deepEqual(state(), ['parent goal', 'parent stop', 'running']);
    mesh.upsertNode(b.p.id, { id: b.n.id, reviewStatus: 'done' });
    const pause = await mesh.postBoard({ projectId: 'parent', ...call(a), text: '@beta' });
    assert.equal(pause.siblingPaused, true);
    const blocked = await mesh.sendMessage({ projectId: 'parent', ...call(a), toNodeId: b.p.id, text: 'fixture',
      goal: 'sibling goal', stopCondition: 'sibling stop' });
    assert.equal(blocked.siblingPaused, true);
    assert.equal(blocked.deliveries.length, 0);
    assert.deepEqual(state(), ['parent goal', 'parent stop', 'done']);
  } finally { f.close(); }
});

test('Phase 1c status provides compact mission and sibling views through RPC', async () => {
  const f = fixture();
  try {
    const { mesh, parent, root, a, b } = f;
    for (const [i, mission] of [a.p, b.p].entries()) {
      mesh.saveProject({ id: mission.id, name: '测'.repeat(36) + i, mentionAlias: '测'.repeat(15) + i });
      mesh.upsertNode(mission.id, { id: i === 0 ? a.n.id : b.n.id, alias: '测'.repeat(12) });
      for (let n = 0; n < 4; n++) mesh.upsertNode(mission.id, { machine: 'pc', sessionId: `codex:${mission.id}-${n}`,
        role: 'worker', alias: `worker-${n}` });
      for (let t = 0; t < 20; t++) mesh.manageTask({ projectId: mission.id, action: 'add', title: `task-${t}` });
    }
    for (let i = 0; i < 8; i++) {
      const p = mesh.saveProject({ name: '测'.repeat(36) + (i + 2), parentId: parent.id, mentionAlias: '测'.repeat(15) + (i + 2) }).project;
      for (let n = 0; n < 5; n++) mesh.upsertNode(p.id, { machine: 'pc', sessionId: `codex:mission-${i}-${n}`,
        role: n === 0 ? 'master' : 'worker', alias: n === 0 ? '测'.repeat(12) : `node-${n}` });
      for (let t = 0; t < 20; t++) mesh.manageTask({ projectId: p.id, action: 'add', title: `task-${t}` });
      mesh.setProjectStatus(p.id, 'completed', { summary: '测'.repeat(500), notifyParent: false });
    }
    mesh.setProjectStatus(a.p.id, 'completed', { summary: '测'.repeat(500), notifyParent: false });
    mesh.setProjectStatus(b.p.id, 'completed', { summary: '测'.repeat(500), notifyParent: false });
    let rootReply;
    await mesh.fromAgentRpc('pc', { t: 'mesh-req', rid: 'root-status', op: 'status', projectId: parent.id,
      nodeId: root.id, sessionId: root.sessionId }, { send: (s) => { rootReply = JSON.parse(s); } });
    assert.equal(rootReply.ok, true);
    const missions = rootReply.project.missions;
    assert.equal(missions.length, 10);
    assert.ok(Buffer.byteLength(JSON.stringify(missions), 'utf8') <= 8192);
    const sample = missions.find((m) => m.name === '测'.repeat(36) + '2');
    assert.equal(sample.taskTotal, 20);
    assert.ok(sample.completedSummary.length <= 200);
    assert.ok(Buffer.byteLength(sample.completedSummary, 'utf8') <= 400);
    assert.ok(!('nodes' in sample) && !('tasks' in sample) && !('events' in sample));
    let childReply;
    await mesh.fromAgentRpc('pc', { t: 'mesh-req', rid: 'child-status', op: 'status', projectId: a.p.id,
      nodeId: a.n.id, sessionId: a.n.sessionId }, { send: (s) => { childReply = JSON.parse(s); } });
    assert.equal(childReply.ok, true);
    assert.equal(childReply.project.parentSummary.id, parent.id);
    assert.equal(childReply.project.parentSummary.hasBoundMaster, true);
    assert.equal(childReply.project.siblings.length, 9);
    assert.ok(childReply.project.siblings.some((s) => s.id === b.p.id));
    assert.ok(childReply.project.siblings.every((s) => !('nodes' in s) && !('tasks' in s)));
  } finally { f.close(); }
});

test('Phase 1c keeps distinct nonempty mission names within budget at legal field limits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-fed-long-'));
  try {
    const mesh = createMesh({ dataDir: dir, machines: new Map(), dispatchControl: async () => ({ ok: true }) });
    const machine = '机'.repeat(60);
    const root = mesh.saveProject({ name: 'root' }).project;
    const master = mesh.upsertNode(root.id, { machine, sessionId: 'codex:root', role: 'master' }).node;
    for (let i = 0; i < 10; i++) {
      const p = mesh.saveProject({ name: '测'.repeat(59) + i, parentId: root.id, mentionAlias: '测'.repeat(59) + i }).project;
      for (let n = 0; n < 5; n++) mesh.upsertNode(p.id, { machine, sessionId: `codex:long-${i}-${n}`,
        role: n === 0 ? 'master' : 'worker', alias: n === 0 ? '测'.repeat(60) : `worker-${n}` });
      for (let t = 0; t < 20; t++) mesh.manageTask({ projectId: p.id, action: 'add', title: `task-${t}` });
      if (i % 2) mesh.setProjectStatus(p.id, 'completed', { summary: '测'.repeat(500), notifyParent: false });
    }
    let reply;
    await mesh.fromAgentRpc(machine, { t: 'mesh-req', rid: 'long', op: 'status', projectId: root.id,
      nodeId: master.id, sessionId: master.sessionId }, { send: (s) => { reply = JSON.parse(s); } });
    const rows = reply.project.missions;
    assert.equal(rows.length, 10);
    assert.ok(Buffer.byteLength(JSON.stringify(rows), 'utf8') <= 8192);
    assert.ok(rows.every((r) => r.name && r.taskTotal === 20));
    assert.equal(new Set(rows.map((r) => r.name)).size, 10);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
