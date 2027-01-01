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

  it('an id only matches an id: names sharing an ASCII prefix stay separate; spacing, case and full-width brackets still match', async () => {
    const { pid } = setup();
    const a = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'MoM 电尺寸网格' });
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
    assert.deepEqual(ask.similar.map((x) => [x.id, x.score]), [[first.lane.id, 1]]);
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
    assert.deepEqual(b.laneConfirm.similar.map((x) => x.id), [a.lane.id]);
    assert.equal(proj(pid).nodes.find((n) => n.alias === 'aca-impl').lane, undefined);
    const att = await mesh.manageTask({ action: 'lane_attach', projectId: pid, targetNodeId: 'aca-impl', lane: a.lane.id });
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

  it('lane_add draws a visual lane with docs and origin, creates no channel and merges docs by path', async () => {
    const { pid } = setup();
    const r = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: 'GPU 降阶模型', seq: 41, docs: [{ path: 'docs/ideas/rom.md', machine: 'pc-a', note: '先放着' }] });
    assert.equal(r.ok, true, r.msg);
    assert.equal(r.created, true);
    assert.equal(r.lane.kind, 'branch');
    assert.equal(r.lane.state, 'idea');
    assert.equal(r.lane.parent, 'main');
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
    assert.equal(child.lane.parent, r.lane.id);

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

    // a lane whose only task is done and that has no node -> quiet
    const q = await mesh.manageTask({ action: 'lane_add', projectId: pid, name: '已收口' });
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'Q1', title: '收口', track: q.lane.id, status: 'done' });
    const quiet = await mesh.manageTask({ action: 'lane_find', projectId: pid, state: 'quiet' });
    assert.deepEqual(quiet.lanes.map((l) => l.name), ['已收口']);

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
