'use strict';
// Visual-only branch lanes (remote/server/mesh/swarm/lanes.js) and board correction pointers (mesh-board.js).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');
const { parseSupersedes } = require('../server/mesh-board');

describe('mesh visual branch lanes', () => {
  let dir;
  let mesh;

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-lanes-')); });
  afterEach(() => {
    try { mesh && mesh.watchdog.stop(); } catch {}
    mesh = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup({ withParent = false, embedClient = null } = {}) {
    const machines = new Map([['pc-a', {
      name: 'pc-a', online: true, control: true, files: true,
      mcpStatus: { clients: [{ id: 'agy', present: true }, { id: 'claude', present: true }] },
      sessions: new Map([['claude-master', { id: 'claude-master', state: 'idle', lines: [], perms: [], online: true }]]),
    }]]);
    mesh = createMesh({
      dataDir: dir,
      machines,
      getMagpie: () => ({ status: () => ({ accounts: [{ provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100 }] }] }) }),
      dispatchControl: async (machine, payload) => (payload.t === 'launch' ? { ok: true } : { ok: true }),
      ...(embedClient ? { getEmbed: () => ({ client: embedClient }) } : {}),
    });
    mesh.modelRouter.savePools({ 'fast-coder': [{ harness: 'agy', model: 'gemini-3-pro' }] });
    const ws = [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }];
    const parent = withParent ? mesh.saveProject({ name: '大课题', workspaces: ws }).project : null;
    const proj = mesh.saveProject({ name: 'VVD 收尾', workspaces: ws, ...(parent ? { parentId: parent.id } : {}) }).project;
    const master = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'claude-master', role: 'master', alias: '主控' }).node;
    return { pid: proj.id, master, parentId: parent ? parent.id : '' };
  }

  const spawn = (pid, alias, extra = {}) => mesh.spawnWorker({
    projectId: pid, fromMachine: 'pc-a', fromSessionId: 'claude-master', machine: 'pc-a', cwd: 'D:\\repo',
    pool: 'fast-coder', alias, goal: `${alias} 的目标`, stopCondition: '交卷', prompt: '见契约', ...extra,
  });
  const proj = (pid) => mesh.getProject(pid);

  // Fake embedding service: names sharing a concept keyword get the same one-hot vector (cosine 1), others orthogonal.
  function fakeEmbed(concepts) {
    const calls = [];
    const other = new Map();
    const client = {
      async embed(texts) {
        calls.push(texts.length);
        return { vectors: texts.map((t) => {
          const v = new Float32Array(64);
          const hit = concepts.findIndex((k) => t.includes(k));
          if (hit >= 0) v[hit] = 1;
          else { if (!other.has(t)) other.set(t, concepts.length + other.size); v[other.get(t)] = 1; }
          return v;
        }) };
      },
    };
    return { client, calls };
  }

  it('ids are opaque ln-xxxxxxxx; names sharing an ASCII prefix stay separate; spacing, case and full-width brackets still match', async () => {
    const { pid } = setup();
    const a = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'MoM 电尺寸网格' });
    assert.match(a.lane.id, /^ln-[0-9a-f]{8}$/);
    const zh = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '纯中文的方向' });
    assert.match(zh.lane.id, /^ln-[0-9a-f]{8}$/);
    const b = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'MoM 性能审计' });
    assert.equal(b.created, true, b.msg);
    assert.notEqual(a.lane.id, b.lane.id);
    const c = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'GPU 降阶模型（后面再说）' });
    const d = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'gpu降阶模型(后面再说)' });
    assert.equal(d.created, false);
    assert.equal(d.lane.id, c.lane.id);
    const byId = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: a.lane.id, docs: ['docs/mom.md'] });
    assert.equal(byId.lane.id, a.lane.id);
    assert.deepEqual(byId.lane.docs.map((x) => x.path), ['docs/mom.md']);
  });

  it('a name close to an existing lane (embedding) is not created until confirmed; vectors are cached', async () => {
    const fe = fakeEmbed(['降阶']);
    const { pid } = setup({ embedClient: fe.client });
    const first = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'GPU 降阶模型' });
    assert.equal(first.created, true);
    const ask = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '降阶模型调研' });
    assert.equal(ask.needsConfirm, true);
    assert.equal(ask.created, false);
    assert.deepEqual(ask.similar.map((x) => [x.name, x.score]), [['GPU 降阶模型', 1]]);
    assert.doesNotMatch(ask.msg, /ln-/, 'messages name lanes, never ids');
    assert.match(ask.msg, /confirmNew/);
    assert.equal(proj(pid).tracks.filter((t) => t.visual).length, 1, 'nothing created while asking');
    const other = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '网格加密' });
    assert.equal(other.created, true, 'an unrelated name is created without asking');
    const forced = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '降阶模型调研', confirmNew: true });
    assert.equal(forced.created, true);
    assert.equal(fe.calls.reduce((s, n) => s + n, 0), 3, 'each distinct name is embedded once (the first lane has nothing to compare with)');
  });

  it('mesh_spawn with a close lane name still spawns, leaves the node unhung and lane_attach hangs or detaches it', async () => {
    const fe = fakeEmbed(['预条件']);
    const { pid } = setup({ embedClient: fe.client });
    const a = await spawn(pid, 'aca-study', { lane: 'ACA 预条件调研' });
    assert.ok(a.lane);
    const b = await spawn(pid, 'aca-impl', { lane: 'ACA 预条件实现' });
    assert.equal(b.ok, true, 'a lane question never blocks the spawn');
    assert.equal(b.lane, undefined);
    assert.equal(b.laneConfirm.nodeId, b.node.id);
    assert.deepEqual(b.laneConfirm.similar.map((x) => x.name), ['ACA 预条件调研']);
    assert.equal(proj(pid).nodes.find((n) => n.alias === 'aca-impl').lane, undefined);
    const att = await mesh.manageTask({ action: 'lane_attach', projectId: pid, targetNodeId: 'aca-impl', lane: 'ACA 预条件调研' });
    assert.equal(att.ok, true, att.msg);
    assert.equal(proj(pid).nodes.find((n) => n.alias === 'aca-impl').lane, a.lane.id);
    const det = await mesh.manageTask({ action: 'lane_attach', projectId: pid, targetNodeId: 'aca-impl', lane: '' });
    assert.equal(det.ok, true);
    assert.equal(proj(pid).nodes.find((n) => n.alias === 'aca-impl').lane, undefined);
    const again = await mesh.manageTask({ action: 'lane_attach', projectId: pid, targetNodeId: 'aca-impl', lane: 'ACA 预条件实现' });
    assert.equal(again.needsConfirm, true);
    const fresh = await mesh.manageTask({ action: 'lane_attach', projectId: pid, targetNodeId: 'aca-impl', lane: 'ACA 预条件实现', confirmNew: true });
    assert.equal(fresh.created, true);
    assert.equal(proj(pid).nodes.find((n) => n.alias === 'aca-impl').lane, fresh.lane.id);
  });

  it('when the embedding service fails, a name containing (or contained in) an existing lane name still asks', async () => {
    const { pid } = setup({ embedClient: { async embed() { throw new Error('timeout after 2000ms'); } } });
    await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '降阶模型' });
    const ask = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '降阶模型调研' });
    assert.equal(ask.needsConfirm, true);
    assert.equal(ask.similar[0].score, null);
    const other = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '网格加密' });
    assert.equal(other.created, true);
  });

  it('state: a signed-off (approved, not archived) node makes the lane done; an open node quiet for 3 days makes it stalled', async (t) => {
    const { pid } = setup();
    const a = await spawn(pid, 'mom-diag-r2', { lane: '合入与发布' });
    await spawn(pid, 'fdtd-w', { lane: 'FDTD 提速' });
    const rv = await mesh.reviewNode({ projectId: pid, nodeId: a.node.id, action: 'approve', _origin: 'ui' });
    assert.equal(rv.ok, true, rv.msg);
    assert.equal(proj(pid).nodes.find((n) => n.alias === 'mom-diag-r2').archived, false);
    const state = async (name) => (await mesh.manageTask({ action: 'lane_find', projectId: pid, query: name })).lanes[0].state;
    assert.equal(await state('合入与发布'), 'done');
    assert.equal(await state('FDTD 提速'), 'active');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 4 * 86400e3 });
    try {
      assert.equal(await state('FDTD 提速'), 'stalled');
      assert.equal(await state('合入与发布'), 'done', 'a finished lane never turns stalled');
    } finally { t.mock.timers.reset(); }
  });

  it('similarity skips the new lane\'s own ancestors and compares names without their shared leading words', async () => {
    const fe = fakeEmbed(['待办', '提速', '其余']); // one-hot per keyword: without prefix removal both 待办 names would match
    const { pid } = setup({ embedClient: fe.client });
    await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'FDTD' });
    const sub = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'FDTD 其余开销', parent: 'FDTD' });
    assert.equal(sub.created, true, 'a child containing its parent\'s name is not asked about the parent');
    const a = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '待办：FDTD 步进核微调', parent: 'FDTD' });
    assert.equal(a.created, true, a.msg);
    const b = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '待办：FDTD 共形几何构建', parent: 'FDTD' });
    assert.equal(b.created, true, 'a shared prefix alone does not make two names similar');
    const top = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'FDTD 提速', parent: 'FDTD' });
    assert.equal(top.created, true);
    const dup = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'FDTD 提速二期' });
    assert.equal(dup.needsConfirm, true, 'a name that is an existing one plus more words still asks');
    const elsewhere = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'FDTD 其余开销二', parent: 'FDTD 提速' });
    assert.equal(elsewhere.needsConfirm, true, 'lanes outside the ancestor chain are still compared');
  });

  it('lane_attach takes several nodes at once; lane_find reports inherited nodes and where each artifact came from', async () => {
    const { pid } = setup();
    const a = await spawn(pid, 'mom-diag');
    await spawn(pid, 'ppt-rev');
    const bad = await mesh.manageTask({ action: 'lane_attach', projectId: pid, targetNodeIds: ['mom-diag', 'nobody'], lane: 'MoM 网格' });
    assert.equal(bad.ok, false);
    assert.equal(proj(pid).tracks.some((t) => t.name === 'MoM 网格'), false, 'nothing changed when a node is missing');
    const both = await mesh.manageTask({ action: 'lane_attach', projectId: pid, targetNodeIds: ['mom-diag', 'ppt-rev'], lane: 'MoM 网格' });
    assert.equal(both.ok, true, both.msg);
    assert.deepEqual(both.lane.nodes.map((n) => n.alias).sort(), ['mom-diag', 'ppt-rev']);
    const succ = mesh.upsertNode(pid, { machine: 'pc-a', sessionId: 'succ-2', role: 'worker', alias: 'mom-diag-r2' }).node;
    mesh.addEdge(pid, { from: a.node.id, to: succ.id, type: 'handoff' });
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'A1', title: '出图', track: 'MoM 网格', artifacts: ['out/vvd.npz'] });
    const f = (await mesh.manageTask({ action: 'lane_find', projectId: pid, query: 'MoM' })).lanes[0];
    assert.match(f.nodes.find((n) => n.alias === 'mom-diag-r2').via, /交接自 mom-diag/);
    assert.equal(f.nodes.find((n) => n.alias === 'mom-diag').via, undefined);
    assert.deepEqual(f.artifacts, [{ path: 'out/vvd.npz', from: '任务 A1' }]);
    const main = await mesh.manageTask({ action: 'lane_attach', projectId: pid, targetNodeId: 'ppt-rev', lane: '主线' });
    assert.equal(main.ok, false, 'the main track is not a branch');
  });

  it('lane_add draws a visual lane with docs and origin, creates no channel and merges docs by path', async () => {
    const { pid } = setup();
    const r = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'GPU 降阶模型', seq: 41, docs: [{ path: 'docs/ideas/rom.md', machine: 'pc-a', note: '先放着' }] });
    assert.equal(r.ok, true, r.msg);
    assert.equal(r.created, true);
    assert.equal(r.lane.kind, 'branch');
    assert.equal(r.lane.state, 'idea');
    assert.equal(r.lane.parent, '主线');
    assert.equal(r.lane.origin.seq, 41);
    const tr = proj(pid).tracks.find((t) => t.id === r.lane.id);
    assert.equal(tr.visual, true);
    assert.equal(tr.channel, 'main');
    assert.equal(tr.leadNodeId, '');
    assert.deepEqual(tr.docs, [{ machine: 'pc-a', path: 'docs/ideas/rom.md', note: '先放着' }]);
    assert.deepEqual(proj(pid).channels.map((c) => c.name), ['main'], 'a visual lane must not create a board channel');

    const again = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'GPU 降阶模型', docs: ['docs/ideas/rom.md', 'docs/ideas/rom-2.md'] });
    assert.equal(again.created, false);
    assert.deepEqual(again.lane.docs.map((d) => d.path), ['docs/ideas/rom.md', 'docs/ideas/rom-2.md']);

    const child = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '子方向', parent: 'GPU 降阶模型' });
    assert.equal(child.lane.parent, 'GPU 降阶模型');

    // track_upsert on a visual lane (e.g. rename from the UI) keeps it channel-less and lead-less
    const up = await mesh.manageTask({ action: 'track_upsert', projectId: pid, trackId: r.lane.id, name: '降阶模型', leadNodeId: 'x', channel: 'rom' });
    assert.equal(up.ok, true);
    assert.equal(up.track.visual, true);
    assert.equal(up.track.channel, 'main');
    assert.equal(up.track.leadNodeId, '');
    assert.deepEqual(proj(pid).channels.map((c) => c.name), ['main']);
  });

  it('mesh_spawn(lane) hangs the node on the lane (created on demand, reused by name); a handoff successor inherits it', async () => {
    const { pid } = setup();
    const a = await spawn(pid, 'aca-study', { lane: 'ACA 预条件调研' });
    assert.equal(a.ok, true, a.msg);
    assert.ok(a.lane, 'spawn result carries the lane summary');
    assert.equal(a.lane.state, 'active');
    assert.equal(a.node.lane, a.lane.id);
    const b = await spawn(pid, 'aca-impl', { lane: 'ACA 预条件调研' });
    assert.equal(b.node.lane, a.lane.id, 'same lane name is reused');
    assert.equal(proj(pid).tracks.filter((t) => t.visual).length, 1);
    const plain = await spawn(pid, 'no-lane');
    assert.equal(plain.ok, true);
    assert.equal(plain.lane, undefined);

    const succ = mesh.upsertNode(pid, { machine: 'pc-a', sessionId: 'succ-1', role: 'worker', alias: 'aca-study-r2' }).node;
    mesh.addEdge(pid, { from: a.node.id, to: succ.id, type: 'handoff' });
    const found = await mesh.manageTask({ action: 'lane_find', projectId: pid, query: '预条件' });
    assert.equal(found.ok, true);
    assert.equal(found.lanes.length, 1);
    assert.deepEqual(found.lanes[0].nodes.map((n) => n.alias).sort(), ['aca-impl', 'aca-study', 'aca-study-r2']);
  });

  it('lane_find filters by state and keywords (docs, node goals) and reaches sibling projects with scope=family', async () => {
    const { pid, parentId } = setup({ withParent: true });
    assert.equal(mesh.getProject(pid).parentId, parentId);
    await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '构想甲', docs: ['docs/ideas/mlfmm-precond.md'] });
    await spawn(pid, 'feko-w', { lane: 'FEKO 参照' });
    const ideas = await mesh.manageTask({ action: 'lane_find', projectId: pid, state: 'idea' });
    assert.deepEqual(ideas.lanes.map((l) => l.name), ['构想甲']);
    const active = await mesh.manageTask({ action: 'lane_find', projectId: pid, state: 'active' });
    assert.deepEqual(active.lanes.map((l) => l.name), ['FEKO 参照']);
    const byDoc = await mesh.manageTask({ action: 'lane_find', projectId: pid, query: 'mlfmm' });
    assert.deepEqual(byDoc.lanes.map((l) => l.name), ['构想甲']);
    const byGoal = await mesh.manageTask({ action: 'lane_find', projectId: pid, query: 'feko-w 目标' });
    assert.deepEqual(byGoal.lanes.map((l) => l.name), ['FEKO 参照']);

    // a lane whose only task is done and that has no node -> done; a task's track may be written as the lane name
    const q = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '已收口的线' });
    const qt = await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'Q1', title: '收口', track: '已收口的线', status: 'done' });
    assert.equal(qt.task.track, q.lane.id);
    const done = await mesh.manageTask({ action: 'lane_find', projectId: pid, state: 'done' });
    assert.deepEqual(done.lanes.map((l) => l.name), ['已收口的线']);

    const sib = mesh.saveProject({ name: '兄弟子局', parentId }).project;
    await mesh.manageTask({ action: 'lane_add', projectId: sib.id, name: '兄弟的构想' });
    const own = await mesh.manageTask({ action: 'lane_find', projectId: pid, query: '兄弟' });
    assert.equal(own.lanes.length, 0);
    const fam = await mesh.manageTask({ action: 'lane_find', projectId: pid, query: '兄弟', scope: 'family' });
    assert.deepEqual(fam.lanes.map((l) => [l.projectId, l.name]), [[sib.id, '兄弟的构想']]);
  });

  it('tasks on a visual lane follow the main Master rules: no sub-track alerts; removing the lane clears node.lane', async () => {
    const { pid } = setup();
    const a = await spawn(pid, 'mom-diag', { lane: 'MoM' });
    const laneId = a.lane.id;
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'L1', title: '网格①', track: laneId });
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'L2', title: '网格②', track: laneId, blockedBy: ['L1'] });
    const before = mesh.readBoard({ projectId: pid, limit: 200 }).latestSeq;
    await mesh.manageTask({ action: 'update', projectId: pid, taskId: 'L1', status: 'blocked' });
    const afterBlocked = mesh.readBoard({ projectId: pid, since: before, limit: 200 }).entries;
    assert.equal(afterBlocked.some((e) => /子泳道受阻/.test(e.text)), false, 'visual lanes must not raise sub-track alerts');
    await mesh.manageTask({ action: 'update', projectId: pid, taskId: 'L1', status: 'done' });
    const unlock = mesh.readBoard({ projectId: pid, since: before, limit: 200 }).entries.find((e) => /已自动解锁/.test(e.text));
    assert.ok(unlock, 'dependency unlock still posts');
    assert.equal(unlock.channel, 'main');

    const rm = mesh.manageTrack({ action: 'remove', projectId: pid, trackId: laneId });
    assert.equal(rm.ok, true);
    assert.equal(proj(pid).nodes.find((n) => n.alias === 'mom-diag').lane, undefined);
    assert.equal(proj(pid).tasks.find((t) => t.id === 'L1').track, 'main');
  });

  it('distinguishes idea vs todo via planned flag, pending-only tasks, legacy prefix fallback, and track_upsert updates', async () => {
    const { pid } = setup();
    const idea = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'Calderón 预条件探索', planned: false });
    const todo = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '网格② 24GB 实测', planned: true });
    const legacy = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '待办：老格式待办项' });
    const withPending = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '仅待办任务的线' });
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'P1', title: '尚未开工任务', track: withPending.lane.id, status: 'pending' });

    assert.equal(idea.lane.state, 'idea');
    assert.equal(todo.lane.state, 'todo');
    assert.equal(legacy.lane.state, 'todo');

    const onlyTodo = await mesh.manageTask({ action: 'lane_find', projectId: pid, state: 'todo' });
    assert.deepEqual(onlyTodo.lanes.map((l) => l.name).sort(), ['仅待办任务的线', '待办：老格式待办项', '网格② 24GB 实测'].sort());
    const onlyIdea = await mesh.manageTask({ action: 'lane_find', projectId: pid, state: 'idea' });
    assert.deepEqual(onlyIdea.lanes.map((l) => l.name), ['Calderón 预条件探索']);

    // Starting the pending task promotes the lane from todo -> active
    await mesh.manageTask({ action: 'update', projectId: pid, taskId: 'P1', status: 'in_progress' });
    const activeNow = await mesh.manageTask({ action: 'lane_find', projectId: pid, query: '仅待办任务的线' });
    assert.equal(activeNow.lanes[0].state, 'active');

    // track_upsert can toggle planned, re-parent (with cycle guard) and replace docs on a visual lane
    const flipped = mesh.manageTrack({
      action: 'upsert', projectId: pid, trackId: legacy.lane.id,
      name: '老格式改为构想', planned: false, parentTrackId: todo.lane.id,
      docs: [{ path: 'docs/ideas/flipped.md' }],
    });
    assert.equal(flipped.ok, true);
    assert.equal(flipped.track.planned, false);
    assert.equal(flipped.track.parentTrackId, todo.lane.id);
    assert.deepEqual(flipped.track.docs.map((d) => d.path), ['docs/ideas/flipped.md']);
    const afterFlip = await mesh.manageTask({ action: 'lane_find', projectId: pid, query: '老格式改为构想' });
    assert.equal(afterFlip.lanes[0].state, 'idea');

    // Cycle attempt (setting todo's parent to its child legacy) is safely rejected to main
    const cyc = mesh.manageTrack({ action: 'upsert', projectId: pid, trackId: todo.lane.id, name: todo.lane.name, parentTrackId: legacy.lane.id });
    assert.equal(cyc.ok, true);
    assert.equal(cyc.track.parentTrackId, 'main');
  });

  it('user-created lanes block Agent content edits & deletion, while allowing state changes (planned / done) and UI full edits', async () => {
    const { pid } = setup();
    const userLane = await mesh.manageTask({
      action: 'lane_add', projectId: pid, _origin: 'ui',
      name: '用户灵感：共形缓存', desc: '原始灵感文字', planned: false,
    });
    assert.equal(userLane.ok, true);
    assert.equal(userLane.lane.createdByUser, true);
    assert.equal(userLane.lane.state, 'idea');

    // Agent cannot change name, desc, parent, docs or remove a user-created lane
    const badRename = mesh.manageTrack({ action: 'upsert', projectId: pid, _origin: 'agent', trackId: userLane.lane.id, name: '被改名' });
    assert.equal(badRename.ok, false);
    assert.equal(badRename.userOwned, true);
    const badDesc = await mesh.manageTask({ action: 'lane_add', projectId: pid, _origin: 'agent', name: '用户灵感：共形缓存', desc: '篡改说明' });
    assert.equal(badDesc.ok, false);
    assert.equal(badDesc.userOwned, true);
    const badDel = mesh.manageTrack({ action: 'remove', projectId: pid, _origin: 'agent', trackId: userLane.lane.id });
    assert.equal(badDel.ok, false);
    assert.equal(badDel.userOwned, true);

    // Agent CAN change state: promote idea -> todo, mark done, reopen
    const toTodo = mesh.manageTrack({ action: 'upsert', projectId: pid, _origin: 'agent', trackId: userLane.lane.id, planned: true });
    assert.equal(toTodo.ok, true);
    assert.equal((await mesh.manageTask({ action: 'lane_find', projectId: pid, query: '共形缓存' })).lanes[0].state, 'todo');

    const toDone = await mesh.manageTask({ action: 'lane_add', projectId: pid, _origin: 'agent', name: '用户灵感：共形缓存', done: true });
    assert.equal(toDone.ok, true);
    assert.equal(toDone.lane.state, 'done');

    const reopen = mesh.manageTrack({ action: 'upsert', projectId: pid, _origin: 'agent', trackId: userLane.lane.id, done: false });
    assert.equal(reopen.ok, true);
    assert.equal((await mesh.manageTask({ action: 'lane_find', projectId: pid, query: '共形缓存' })).lanes[0].state, 'todo');

    // UI user CAN still edit content freely
    const uiEdit = mesh.manageTrack({ action: 'upsert', projectId: pid, _origin: 'ui', trackId: userLane.lane.id, name: '共形缓存 v2', desc: '用户自己改的说明' });
    assert.equal(uiEdit.ok, true);
    assert.equal(uiEdit.track.name, '共形缓存 v2');
    assert.equal(uiEdit.track.desc, '用户自己改的说明');

    // Agent-created lane CAN be freely edited and deleted by Agent
    const agentLane = await mesh.manageTask({ action: 'lane_add', projectId: pid, _origin: 'agent', name: 'Master 建的分支', desc: '初版' });
    assert.equal(agentLane.lane.createdByUser, undefined);
    const agentEdit = mesh.manageTrack({ action: 'upsert', projectId: pid, _origin: 'agent', trackId: agentLane.lane.id, name: 'Master 改名后', desc: '新版', planned: true });
    assert.equal(agentEdit.ok, true);
    assert.equal(agentEdit.track.name, 'Master 改名后');
  });

  it('allows long desc (up to 4000 chars) + optional summary, warns on overflow, and track_upsert preserves/backfills doc machine', async () => {
    const { pid } = setup();
    const longDesc = '实测结论段：' + 'A'.repeat(1200);
    const created = await mesh.manageTask({
      action: 'lane_add', projectId: pid, fromMachine: 'pc-a',
      name: '长说明与文档测试', summary: '一句话总结：双卡提速 1.99×', desc: longDesc,
      docs: [{ path: 'docs/a.md', note: '主报告' }],
    });
    assert.equal(created.ok, true);
    assert.equal(created.warning, undefined);
    assert.equal(created.lane.summary, '一句话总结：双卡提速 1.99×');
    assert.equal(created.lane.desc.length, longDesc.length);
    assert.deepEqual(created.lane.docs, [{ machine: 'pc-a', path: 'docs/a.md', note: '主报告' }]);

    // track_upsert without machine keeps existing doc's machine & note and backfills caller machine for new docs
    const upDocs = mesh.manageTrack({
      action: 'upsert', projectId: pid, fromMachine: 'pc-a',
      trackId: created.lane.id, name: '长说明与文档测试',
      docs: [{ path: 'docs/a.md' }, { path: 'docs/b.md', note: '新增附表' }],
    });
    assert.equal(upDocs.ok, true);
    assert.deepEqual(upDocs.track.docs, [
      { machine: 'pc-a', path: 'docs/a.md', note: '主报告' },
      { machine: 'pc-a', path: 'docs/b.md', note: '新增附表' },
    ]);

    // Overflowing desc (>4000 chars) clips cleanly and returns an explicit warning instead of silent truncation
    const tooLong = 'B'.repeat(4200);
    const clipped = mesh.manageTrack({
      action: 'upsert', projectId: pid, fromMachine: 'pc-a',
      trackId: created.lane.id, name: '长说明与文档测试', desc: tooLong,
    });
    assert.equal(clipped.ok, true);
    assert.equal(clipped.track.desc.length, 4000);
    assert.match(clipped.warning, /超过 4000 字/);
  });

  it('board posts carry their lane (author, or the single lane of addressed nodes) and can be read per lane', async () => {
    const { pid } = setup();
    const w = await spawn(pid, 'fdtd-w', { lane: 'FDTD' });
    await spawn(pid, 'feko-w', { lane: 'FEKO' });
    const p1 = await mesh.postBoard({ projectId: pid, fromNodeId: w.node.id, text: '[waiting 30m] G2 在跑' });
    assert.equal(p1.ok, true, p1.msg);
    await mesh.postBoard({ projectId: pid, fromMachine: 'pc-a', fromSessionId: 'claude-master', text: '@fdtd-w 用户批准，接着做 T11' });
    await mesh.postBoard({ projectId: pid, fromMachine: 'pc-a', fromSessionId: 'claude-master', text: '@fdtd-w @feko-w 两边对一下频点' });
    const all = mesh.readBoard({ projectId: pid, limit: 200 }).entries;
    const byText = (re) => all.find((e) => re.test(e.text));
    assert.equal(byText(/G2 在跑/).lane, w.node.lane);
    assert.equal(byText(/接着做 T11/).lane, w.node.lane);
    assert.equal(byText(/两边对一下/).lane, undefined, 'a post addressed to two lanes belongs to neither');
    const fdtd = mesh.readBoard({ projectId: pid, lane: w.node.lane, limit: 200 }).entries;
    assert.ok(fdtd.length >= 2);
    assert.ok(fdtd.every((e) => e.lane === w.node.lane));
  });

  it('a correction post gives the older floor a supersededBy pointer (text or explicit), code blocks ignored', async () => {
    const { pid } = setup();
    const post = (text, extra = {}) => mesh.postBoard({ projectId: pid, fromMachine: 'pc-a', fromSessionId: 'claude-master', text, ...extra });
    const a = await post('方案 A：10 个点');
    const b = await post('方案 B');
    const c = await post('数据表 v1');
    await post(`用户裁定（覆盖 #${a.entry ? a.entry.seq : 1} 的方案）：改成 12 个点`);
    await post(`#${b.entry ? b.entry.seq : 2} 已作废`);
    await post('补充说明，不含关键字', { supersedes: [c.entry ? c.entry.seq : 3] });
    await post('```\n覆盖 #1\n```');
    const e = mesh.readBoard({ projectId: pid, limit: 200 }).entries;
    const seqOf = (re) => e.find((x) => re.test(x.text)).seq;
    const bySeq = (s) => e.find((x) => x.seq === s);
    assert.deepEqual(bySeq(seqOf(/^方案 A/)).supersededBy, [seqOf(/用户裁定/)]);
    assert.deepEqual(bySeq(seqOf(/^方案 B/)).supersededBy, [seqOf(/已作废/)]);
    assert.deepEqual(bySeq(seqOf(/^数据表/)).supersededBy, [seqOf(/补充说明/)]);
    assert.equal(bySeq(seqOf(/^```/)).supersedes, undefined);
  });
});

describe('parseSupersedes', () => {
  it('reads correction keywords before or after the floor numbers and never points forward', () => {
    assert.deepEqual(parseSupersedes('@all 更正 #119/#120：不是平台串扰', 200), [119, 120]);
    assert.deepEqual(parseSupersedes('用户裁定（修正 #351“已停 6 点”）', 400), [351]);
    assert.deepEqual(parseSupersedes('取代 #107 的第 1–4 步', 109), [107]);
    assert.deepEqual(parseSupersedes('覆盖 #441/#442 的 14 页方案', 443), [441, 442]);
    assert.deepEqual(parseSupersedes('#16 作废', 30), [16]);
    assert.deepEqual(parseSupersedes('参考 #12 的数据', 30), []);
    assert.deepEqual(parseSupersedes('覆盖 #50', 40), [], 'a floor after the post itself is ignored');
  });
});
