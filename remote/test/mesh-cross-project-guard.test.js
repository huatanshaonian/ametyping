// Phase 1a guard rails: cross-project identity isolation, empty Master slot anti-hijack,
// `_origin` stamping / forgery stripping, and per-project inbox isolation.
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMesh } = require('../server/mesh');
const { createMeshTopology } = require('../server/mesh/topology');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mesh-xproj-'));
}

function makeMesh(dataDir, extra = {}) {
  const dispatched = [];
  const notices = [];
  const machines = new Map();
  const mesh = createMesh({
    dataDir,
    machines,
    notify: (n) => notices.push(n),
    dispatchControl: async (machine, payload) => {
      dispatched.push({ machine, payload });
      return { ok: true, msg: 'ok' };
    },
    ...extra,
  });
  return { mesh, dispatched, notices, machines };
}

function shortSid(raw) {
  const s = String(raw || '');
  const core = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
  return (core.replace(/[^A-Za-z0-9_-]/g, '') || s).slice(0, 8);
}

function masterOf(project) {
  return (project.nodes || []).find((n) => n.role === 'master') || null;
}

describe('Phase 1a: completed project does not block the same session in a new project', () => {
  it('rebinds the same sessionId as Master of a brand new project after project A completes', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    const S = 'aaaaaaaa-1111-2222-3333-444444444444';
    const S2 = 'codex:bbbbbbbb-1111-2222-3333-444444444444';
    try {
      // 1) Project A gets Master S, then completes.
      const a = mesh.configureWorkspaces({
        projectName: 'A',
        fromMachine: 'pc1',
        fromSessionId: S,
        callerCwd: 'D:/repo-a',
        workspaces: [{ machine: 'pc1', path: 'D:/repo-a', mode: 'rw' }],
        lock: true,
      });
      assert.equal(a.ok, true);
      assert.equal(masterOf(a.project).sessionId, S);
      const projA = a.project.id;
      const done = mesh.setProjectStatus(projA, 'completed', { summary: 'A 完成', by: 'master' });
      assert.equal(done.ok, true);

      // 2) Same session opens project B via configureWorkspaces -> must bind as B's Master.
      const b = mesh.configureWorkspaces({
        projectName: 'B',
        fromMachine: 'pc1',
        fromSessionId: S,
        callerCwd: 'D:/repo-b',
        workspaces: [{ machine: 'pc1', path: 'D:/repo-b', mode: 'rw' }],
        lock: true,
      });
      assert.equal(b.ok, true);
      assert.notEqual(b.project.id, projA);
      assert.equal(masterOf(b.project).sessionId, S);
      assert.equal(b.masterBound, true);

      // 3) Same story through mesh_spawn: completed project C must not block session S2 in a new project.
      const c = mesh.configureWorkspaces({
        projectName: 'C',
        fromMachine: 'pc1',
        fromSessionId: S2,
        callerCwd: 'D:/repo-c',
        workspaces: [{ machine: 'pc1', path: 'D:/repo-c', mode: 'rw' }],
        lock: true,
      });
      assert.equal(c.ok, true);
      assert.equal(mesh.setProjectStatus(c.project.id, 'completed', { by: 'master' }).ok, true);

      const sp = await mesh.spawnWorker({
        projectName: 'D',
        fromMachine: 'pc1',
        fromSessionId: S2,
        machine: 'pc1',
        cwd: 'D:/repo-d',
        role: 'worker',
        alias: 'worker-d',
        prompt: '在 D 项目干活',
      });
      assert.equal(sp.ok, true);
      assert.notEqual(sp.project.id, c.project.id);
      assert.notEqual(sp.project.id, projA);
      assert.equal(masterOf(sp.project).sessionId, S2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 1a: cross-project caller cannot write into another project board/tasks', () => {
  it('rejects postBoard/task/decision writes from a session owned by another active project and never rebinds it', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    const SA = 'cccccccc-1111-2222-3333-444444444444';
    try {
      const pa = mesh.saveProject({ name: 'ActiveA' }).project;
      const masterA = mesh.upsertNode(pa.id, {
        machine: 'pc1', sessionId: SA, alias: 'master', role: 'master', cwd: 'D:/repo-a',
      }).node;
      const pb = mesh.saveProject({ name: 'ActiveB' }).project; // no master at all

      // 1) Board write is rejected outright.
      const post = await mesh.postBoard({ projectId: pb.id, fromMachine: 'pc1', fromSessionId: SA, text: '越界发帖' });
      assert.equal(post.ok, false);
      assert.equal(post.crossProject, true);
      assert.match(post.msg, /跨项目/);

      // 2) B stays empty: no posts, no misbound Master from A.
      assert.equal(mesh.getProject(pb.id).nodes.length, 0);
      assert.equal(mesh.readBoard({ projectId: pb.id, since: 0, limit: 50 }).entries.length, 0);

      // 3) Task / decision writes are rejected too (reads stay open).
      const tAdd = await mesh.manageTask({ projectId: pb.id, action: 'add', title: '越界任务', fromMachine: 'pc1', fromSessionId: SA });
      assert.equal(tAdd.ok, false);
      assert.equal(tAdd.crossProject, true);
      assert.equal(mesh.getProject(pb.id).tasks.length, 0);
      const dAsk = await mesh.manageDecision({ projectId: pb.id, action: 'ask', question: '越界决策', fromMachine: 'pc1', fromSessionId: SA });
      assert.equal(dAsk.ok, false);
      assert.equal(dAsk.crossProject, true);
      assert.equal((await mesh.manageDecision({ projectId: pb.id, action: 'list' })).ok, true);

      // A's own master is untouched.
      assert.equal(mesh.getProject(pa.id).nodes.find((n) => n.id === masterA.id).sessionId, SA);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 1a: cwd fallback never hands out a cwd-less Master unconditionally', () => {
  it('does not resolve a Master without cwd for an unrelated caller directory', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    const S = 'dddddddd-1111-2222-3333-444444444444';
    try {
      const p = mesh.saveProject({ name: 'NoCwdMaster' }).project;
      const master = mesh.upsertNode(p.id, {
        machine: 'pc1', sessionId: S, alias: 'master', role: 'master', cwd: '',
      }).node;
      assert.equal(master.cwd, '');

      const outside = await mesh.postBoard({
        projectId: p.id,
        fromMachine: 'pc1',
        callerCwd: 'D:/completely/unrelated',
        text: '来自无关目录的匿名调用',
      });
      assert.equal(outside.ok, true);
      assert.equal(outside.entry.nodeId, null);
      assert.notEqual(outside.entry.agent, '管理员');
      assert.notEqual(outside.entry.nodeId, master.id);

      // Add a workspace fence but keep the Master cwd-less: a session-less caller inside the fence
      // must still NOT resolve the cwd-less Master (core acceptance #3).
      mesh.configureWorkspaces({
        projectId: p.id,
        workspaces: [{ machine: 'pc1', path: 'D:/fence-root', mode: 'rw' }],
        lock: false,
      });
      const inside = await mesh.postBoard({
        projectId: p.id,
        fromMachine: 'pc1',
        callerCwd: 'D:/fence-root/sub',
        text: '围栏内的匿名调用',
      });
      assert.equal(inside.ok, true);
      assert.equal(inside.entry.nodeId, null);
      assert.notEqual(inside.entry.nodeId, master.id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 1a: findBySession keeps the newest duplicate within a project', () => {
  it('picks the newest node across projects and within one project', () => {
    // Project A has two historical nodes for the same session (updatedAt 1 and 9); project B has one
    // (updatedAt 5). The newest match overall must win (A/9), not the first-found (B/5).
    const topology = createMeshTopology({
      data: {
        projects: [
          { id: 'A', nodes: [
            { id: 'node_a_old', machine: 'pc1', sessionId: 'codex:sample', updatedAt: 1 },
            { id: 'node_a_new', machine: 'pc1', sessionId: 'codex:sample', updatedAt: 9 },
          ] },
          { id: 'B', nodes: [
            { id: 'node_b', machine: 'pc1', sessionId: 'codex:sample', updatedAt: 5 },
          ] },
        ],
      },
      save: () => {},
    });
    const found = topology.findBySession('pc1', 'codex:sample');
    assert.equal(found.project.id, 'A');
    assert.equal(found.node.id, 'node_a_new');
  });

  it('falls back to the project updatedAt for nodes without their own timestamp', () => {
    // Project A has updatedAt 10 (nodes: one at 1, one without updatedAt); project B has updatedAt 5
    // with a node at 5. Per the plan the comparison is `n.updatedAt || p.updatedAt`, so A's timestamp-less
    // node counts as 10 and A must win — a bare `|| 0` would wrongly pick B.
    const topology = createMeshTopology({
      data: {
        projects: [
          { id: 'A', updatedAt: 10, nodes: [
            { id: 'node_a_1', machine: 'pc1', sessionId: 'codex:sample', updatedAt: 1 },
            { id: 'node_a_fallback', machine: 'pc1', sessionId: 'codex:sample' },
          ] },
          { id: 'B', updatedAt: 5, nodes: [
            { id: 'node_b', machine: 'pc1', sessionId: 'codex:sample', updatedAt: 5 },
          ] },
        ],
      },
      save: () => {},
    });
    const found = topology.findBySession('pc1', 'codex:sample');
    assert.equal(found.project.id, 'A');
    assert.equal(found.node.id, 'node_a_fallback');
  });
});

describe('Phase 1a: unregistered session against a project with a bound Master', () => {
  it('rejects configureWorkspaces/spawnWorker, allows postBoard but labels it 未登记会话 and never impersonates Master/管理员', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    const S = 'eeeeeeee-1111-2222-3333-444444444444';
    const SU = 'codex:ffffffff-1111-2222-3333-444444444444';
    try {
      const p = mesh.saveProject({ name: 'BoundMaster' }).project;
      const master = mesh.upsertNode(p.id, {
        machine: 'pc1', sessionId: S, alias: 'master', role: 'master', cwd: 'D:/repo-bound',
      }).node;

      // 1) Fence change by unregistered session is rejected.
      const ws = mesh.configureWorkspaces({
        projectId: p.id,
        fromMachine: 'pc1',
        fromSessionId: SU,
        callerCwd: 'D:/repo-bound',
        workspaces: [{ machine: 'pc1', path: 'D:/repo-bound', mode: 'rw' }],
      });
      assert.equal(ws.ok, false);
      assert.equal(ws.unregistered, true);

      // 2) Spawning by unregistered session is rejected.
      const sp = await mesh.spawnWorker({
        projectId: p.id,
        fromMachine: 'pc1',
        fromSessionId: SU,
        machine: 'pc1',
        cwd: 'D:/repo-bound',
        role: 'worker',
        alias: 'worker-intruder',
        prompt: '越权派活',
      });
      assert.equal(sp.ok, false);
      assert.equal(sp.unregistered, true);
      assert.equal(mesh.getProject(p.id).nodes.length, 1);
      assert.equal(mesh.getProject(p.id).nodes[0].sessionId, S);

      // 3) Board post is allowed but attributed to the unregistered session, not to Master/管理员.
      const post = await mesh.postBoard({ projectId: p.id, fromMachine: 'pc1', fromSessionId: SU, text: '未登记会话发言' });
      assert.equal(post.ok, true);
      assert.equal(post.entry.nodeId, null);
      assert.notEqual(post.entry.nodeId, master.id);
      assert.notEqual(post.entry.agent, '管理员');
      assert.equal(post.entry.agent, `未登记会话 ${shortSid(SU)}`);

      // 4) Decisions: read-only list is fine, writes are rejected.
      const list = await mesh.manageDecision({ projectId: p.id, action: 'list', fromMachine: 'pc1', fromSessionId: SU });
      assert.equal(list.ok, true);
      const ask = await mesh.manageDecision({ projectId: p.id, action: 'ask', question: '能问吗', fromMachine: 'pc1', fromSessionId: SU });
      assert.equal(ask.ok, false);
      assert.equal(ask.unregistered, true);

      // 5) Another session must not hijack the bound Master via scopedViewFor.
      const st = mesh.scopedViewFor({ projectId: p.id, machine: 'pc1', sessionId: SU, callerCwd: 'D:/repo-bound' });
      assert.equal(st.self, null);
      assert.equal(st.masterBound, undefined);

      // 6) UI origin keeps the human 管理员 label (no unregistered impersonation guard).
      const uiPost = await mesh.postBoard({ projectId: p.id, fromMachine: 'pc1', fromSessionId: SU, _origin: 'ui', text: 'UI 发帖' });
      assert.equal(uiPost.entry.nodeId, null);
      assert.equal(uiPost.entry.agent, '管理员');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips a forged _origin:ui on the agent RPC channel and stamps rpc', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    const S = '12345678-1111-2222-3333-444444444444';
    const SU = 'codex:99999999-1111-2222-3333-444444444444';
    try {
      const p = mesh.saveProject({ name: 'RpcOrigin' }).project;
      mesh.upsertNode(p.id, { machine: 'pc1', sessionId: S, alias: 'master', role: 'master', cwd: 'D:/repo-rpc' });

      let reply = null;
      await mesh.fromAgentRpc(
        'pc1',
        {
          t: 'mesh-req',
          rid: 'r1',
          op: 'board_post',
          projectId: p.id,
          sessionId: SU,
          fromSessionId: SU,
          fromMachine: 'pc1',
          callerCwd: 'D:/repo-rpc',
          _origin: 'ui', // forged by the agent, must be stripped
          text: '伪造 UI 来源',
        },
        { send: (s) => { reply = JSON.parse(s); } },
      );
      assert.ok(reply);
      assert.equal(reply.ok, true);
      assert.equal(reply.entry.nodeId, null);
      assert.equal(reply.entry.agent, `未登记会话 ${shortSid(SU)}`);

      // 2) A known-machine RPC caller with no session must never be labelled 管理员.
      const anon = await mesh.postBoard({
        projectId: p.id,
        fromMachine: 'pc1',
        _origin: 'rpc',
        text: 'health update',
      });
      assert.equal(anon.ok, true);
      assert.equal(anon.entry.nodeId, null);
      assert.notEqual(anon.entry.agent, '管理员');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 1a: empty Master slot anti-hijack', () => {
  it('refuses a Master slot that already has a cwd from a session in another directory, and accepts one inside it', () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    const SU = 'agy:11112222-3333-4444-5555-666666666666';
    try {
      const p = mesh.saveProject({ name: 'EmptySlot' }).project;
      const master = mesh.upsertNode(p.id, {
        machine: 'pc1', sessionId: '', alias: 'master', role: 'master', cwd: 'D:/repo-slot',
      }).node;
      assert.equal(master.sessionId, '');

      // Unrelated directory, same machine -> slot mismatch even with bindMaster: true, nothing bound.
      const st = mesh.scopedViewFor({ projectId: p.id, machine: 'pc1', sessionId: SU, callerCwd: 'D:/elsewhere', bindMaster: true });
      assert.equal(st.self, null);
      assert.equal(st.masterBound, undefined);
      assert.equal(mesh.getProject(p.id).nodes.find((n) => n.id === master.id).sessionId, '');

      // Inside the slot's cwd without bindMaster -> strictly read-only, nothing bound.
      const stRo = mesh.scopedViewFor({ projectId: p.id, machine: 'pc1', sessionId: SU, callerCwd: 'D:/repo-slot/sub' });
      assert.equal(stRo.self, null);
      assert.equal(stRo.masterBound, undefined);

      // Inside the slot's cwd with explicit bindMaster: true -> binds normally.
      const st2 = mesh.scopedViewFor({ projectId: p.id, machine: 'pc1', sessionId: SU, callerCwd: 'D:/repo-slot/sub', bindMaster: true });
      assert.equal(st2.masterBound, true);
      assert.ok(st2.self);
      assert.equal(st2.self.sessionId, SU);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('manageDecision action=list never late-binds the empty Master slot', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    const SU = 'codex:abcd1234-1111-2222-3333-444444444444';
    try {
      const p = mesh.saveProject({ name: 'DecisionList' }).project;
      const master = mesh.upsertNode(p.id, {
        machine: 'pc1', sessionId: '', alias: 'master', role: 'master', cwd: 'D:/slot',
      }).node;
      assert.equal(master.sessionId, '');

      const r = await mesh.manageDecision({
        projectId: p.id,
        action: 'list',
        fromMachine: 'pc1',
        fromSessionId: SU,
        callerCwd: 'D:/slot',
      });
      assert.equal(r.ok, true);
      // Read-only list must not bind (the slot's cwd matches the caller, yet nothing may change).
      assert.equal(mesh.getProject(p.id).nodes.find((n) => n.id === master.id).sessionId, '');

      // Same requirement when the caller identifies itself by fromNodeId: resolveCaller must not
      // late-bind the empty slot through maybeBindNodeSession for a read-only list either.
      const r2 = await mesh.manageDecision({
        projectId: p.id,
        action: 'list',
        fromNodeId: master.id,
        fromMachine: 'pc1',
        fromSessionId: SU,
        callerCwd: 'D:/slot',
      });
      assert.equal(r2.ok, true);
      assert.equal(mesh.getProject(p.id).nodes.find((n) => n.id === master.id).sessionId, '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawnWorker records the calling Master cwd, never the worker target cwd, and only after validation', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    try {
      const p = mesh.saveProject({ name: 'MasterCwd' }).project;
      const master = mesh.upsertNode(p.id, {
        machine: 'pc1', sessionId: 'codex:mastercwd-1111', alias: 'master', role: 'master', cwd: '',
      }).node;
      assert.equal(master.cwd, '');

      // A rejected spawn (unknown tool) must leave the Master cwd untouched.
      const bad = await mesh.spawnWorker({
        projectId: p.id,
        fromNodeId: master.id,
        fromMachine: 'pc1',
        fromSessionId: master.sessionId,
        callerCwd: 'D:/master-repo',
        machine: 'pc1',
        cwd: 'D:/worker-repo',
        tool: 'invalid-tool',
      });
      assert.equal(bad.ok, false);
      assert.equal(mesh.getProject(p.id).nodes.find((n) => n.id === master.id).cwd, '');

      // A successful spawn records the caller's directory, not the worker's target directory.
      const good = await mesh.spawnWorker({
        projectId: p.id,
        fromNodeId: master.id,
        fromMachine: 'pc1',
        fromSessionId: master.sessionId,
        callerCwd: 'D:/master-repo',
        machine: 'pc1',
        cwd: 'D:/worker-repo',
        tool: 'claude',
      });
      assert.equal(good.ok, true);
      assert.equal(mesh.getProject(p.id).nodes.find((n) => n.id === master.id).cwd, 'D:/master-repo');

      // Therefore a session-less post from the worker's directory must not be attributed to the Master.
      const post = await mesh.postBoard({
        projectId: p.id,
        fromMachine: 'pc1',
        callerCwd: 'D:/worker-repo',
        text: '目标目录匿名发帖',
      });
      assert.equal(post.ok, true);
      assert.notEqual(post.entry.nodeId, master.id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('RPC spawn without callerCwd keeps the Master cwd empty (target cwd is not the caller)', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    const machine = 'pc1';
    const S = 'codex:rpcspawn-1111-2222-3333-444444444444';
    try {
      const p = mesh.saveProject({ name: 'RpcSpawnCwd' }).project;
      const master = mesh.upsertNode(p.id, {
        machine, sessionId: S, alias: 'master', role: 'master', cwd: '',
      }).node;
      assert.equal(master.cwd, '');

      // The RPC envelope's `cwd` is the target worker directory; with no callerCwd the Master's own
      // directory stays unknown, so nothing may be inferred from it.
      let reply = null;
      await mesh.fromAgentRpc(
        machine,
        {
          t: 'mesh-req', rid: 'spawn-1', op: 'spawn',
          projectId: p.id, nodeId: master.id, sessionId: S, machine,
          cwd: 'D:/worker-repo', role: 'worker', tool: 'claude', prompt: 'fixture',
        },
        { send: (s) => { reply = JSON.parse(s); } },
      );
      assert.ok(reply);
      assert.equal(reply.ok, true);
      assert.equal(mesh.getProject(p.id).nodes.find((n) => n.id === master.id).cwd, '');

      const post = await mesh.postBoard({
        projectId: p.id, fromMachine: machine, callerCwd: 'D:/worker-repo', text: 'fixture post',
      });
      assert.equal(post.ok, true);
      assert.notEqual(post.entry.nodeId, master.id);

      // Contrast: an explicitly supplied callerCwd is recorded and resolves same-directory posts.
      let reply2 = null;
      await mesh.fromAgentRpc(
        machine,
        {
          t: 'mesh-req', rid: 'spawn-2', op: 'spawn',
          projectId: p.id, nodeId: master.id, sessionId: S, machine,
          callerCwd: 'D:/master-repo',
          cwd: 'D:/worker-repo', role: 'worker', tool: 'claude', prompt: 'fixture',
        },
        { send: (s) => { reply2 = JSON.parse(s); } },
      );
      assert.ok(reply2);
      assert.equal(reply2.ok, true);
      assert.equal(mesh.getProject(p.id).nodes.find((n) => n.id === master.id).cwd, 'D:/master-repo');

      const masterPost = await mesh.postBoard({
        projectId: p.id, fromMachine: machine, callerCwd: 'D:/master-repo', text: '回执',
      });
      assert.equal(masterPost.entry.nodeId, master.id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 1a: inbox isolation by projectId', () => {
  it('clears only current-project items up to lastReadSeq and keeps other-project items verbatim', () => {
    const dir = makeTempDir();
    try {
      // Seed a project A (completed, just an id source) and project B whose node inbox mixes both.
      const base = {
        parentId: '', groupId: '', workspaces: [], edges: [], tracks: [], tasks: [], decisions: [],
        transfers: [], triggers: [], events: [], createdAt: 1, updatedAt: 1, completedAt: 0, completedSummary: '',
        retroProfile: null, totalRejects: 0, autoResumeMaster: true, watchdogPaused: false,
      };
      const projA = {
        ...base, id: 'proj_aaaa0001', name: 'Inbox A', status: 'completed', nodes: [],
      };
      const projB = {
        ...base,
        id: 'proj_bbbb0002',
        name: 'Inbox B',
        status: 'active',
        nodes: [{
          id: 'node_bw0001',
          machine: 'pc1',
          sessionId: '',
          alias: 'worker-b',
          role: 'worker',
          tool: 'codex',
          cwd: 'D:/repo-b',
          reviewStatus: 'running',
          archived: false,
          inbox: [
            { id: 'msg_a3', text: '父黑板 A 消息', at: 1, seq: 3, projectId: 'proj_aaaa0001' },
            { id: 'msg_b_noseq', text: 'B 直投无 seq', at: 2, projectId: 'proj_bbbb0002' },
            { id: 'msg_b10', text: 'B #10', at: 3, seq: 10, projectId: 'proj_bbbb0002' },
            { id: 'msg_b25', text: 'B #25', at: 4, seq: 25, projectId: 'proj_bbbb0002' },
          ],
          lastReadSeq: 0,
          lastPostSeq: 0,
          lastMentionedSeq: 0,
          lastNudgedSeq: 0,
          boundaries: [],
          doneWhen: [],
          checks: [],
          artifacts: [],
          updatedAt: 5,
        }],
      };
      fs.writeFileSync(path.join(dir, 'mesh-projects.json'), JSON.stringify({ projects: [projB, projA] }), 'utf8');

      const { mesh } = makeMesh(dir);

      // Push B's board to seq 20 so readBoard advances lastReadSeq to exactly 20.
      for (let i = 1; i <= 20; i++) {
        mesh.board.append('proj_bbbb0002', { channel: 'main', kind: 'post', agent: '测试', text: `填充分帖 ${i}` });
      }

      const read = mesh.readBoard({ projectId: 'proj_bbbb0002', nodeId: 'node_bw0001', since: 0, limit: 50 });
      assert.equal(read.ok, true);
      assert.equal(read.lastReadSeq, 20);

      const node = mesh.getProject('proj_bbbb0002').nodes.find((n) => n.id === 'node_bw0001');
      assert.deepEqual(node.inbox.map((m) => m.id), ['msg_a3', 'msg_b25']);
      assert.equal(node.inbox[0].projectId, 'proj_aaaa0001');
      assert.equal(node.inbox[1].seq, 25);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 1a: alias never bypasses identity checks', () => {
  it('rejects external decision writes and unknown machines for a protected empty slot', async () => {
    const dir = makeTempDir();
    const { mesh } = makeMesh(dir);
    try {
      const setup = (name) => {
        const p = mesh.saveProject({ name }).project;
        mesh.upsertNode(p.id, { machine: 'pc1', sessionId: '', role: 'master', alias: 'master', cwd: 'D:/repos/slot' });
        return p.id;
      };
      const decisionId = setup('Decision protected slot');
      let reply;
      await mesh.fromAgentRpc('pc1', { t: 'mesh-req', rid: 'probe', op: 'decision', projectId: decisionId,
        sessionId: 'codex:outside', callerCwd: 'D:/other', action: 'ask', question: 'Fixture' },
      { send: (s) => { reply = JSON.parse(s); } });
      assert.equal(reply.ok, false);
      assert.equal(mesh.getProject(decisionId).decisions.length, 0);
      assert.equal(masterOf(mesh.getProject(decisionId)).sessionId, '');
      const accepted = await mesh.manageDecision({ projectId: decisionId, fromMachine: 'pc1',
        fromSessionId: 'codex:inside', callerCwd: 'D:/repos/slot/sub', action: 'ask', question: 'Fixture' });
      assert.equal(accepted.ok, true);
      assert.equal(mesh.getProject(decisionId).decisions.length, 1);

      const scopeId = setup('Scope protected slot');
      const status = mesh.scopedViewFor({ projectId: scopeId, sessionId: 'codex:machine-unknown', callerCwd: 'D:/repos/slot' });
      assert.equal(status.self, null);
      assert.equal(masterOf(mesh.getProject(scopeId)).sessionId, '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces alias identity checks through status and spawn entry points', async () => {
    const dir = makeTempDir();
    let launches = 0;
    const { mesh } = makeMesh(dir, { dispatchControl: async (_machine, payload) => {
      if (payload.t === 'launch') launches += 1;
      return { ok: true };
    } });
    try {
      const empty = mesh.saveProject({ name: 'Empty entry' }).project;
      const slot = mesh.upsertNode(empty.id, {
        machine: 'pc1', sessionId: '', role: 'master', alias: 'master', cwd: 'D:/repos/slot',
      }).node;
      const status = mesh.scopedViewFor({ projectId: empty.id, nodeId: 'master', machine: 'pc1',
        sessionId: 'codex:sample1', callerCwd: 'D:/other' });
      assert.equal(status.self, null);
      assert.equal(mesh.getProject(empty.id).nodes.find((n) => n.id === slot.id).sessionId, '');

      const bound = mesh.saveProject({ name: 'Bound entry' }).project;
      mesh.upsertNode(bound.id, {
        machine: 'pc1', sessionId: 'codex:registered', role: 'master', alias: 'master', cwd: 'D:/repos/slot',
      });
      const result = await mesh.spawnWorker({ projectId: bound.id, fromNodeId: 'master', fromMachine: 'pc1',
        fromSessionId: 'codex:sample2', callerCwd: 'D:/other', machine: 'pc1', cwd: 'D:/worker-repo',
        role: 'worker', tool: 'claude', prompt: 'fixture' });
      assert.equal(result.ok, false);
      assert.equal(result.unregistered, true);
      assert.equal(launches, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('empty Master slot rejects alias-only callers and parent directories, accepts real nodeId and subdirs', () => {
    const cases = [
      { callerNodeId: 'master', callerCwd: 'D:/other', bound: false, mismatch: true, saves: 0 },
      { callerNodeId: '', callerCwd: 'D:/repos', bound: false, mismatch: true, saves: 0 },
      { callerNodeId: '', callerCwd: 'D:/repos/slot/sub', bound: true, mismatch: false, saves: 1 },
      { callerNodeId: 'node_slot', callerCwd: 'D:/other', bound: true, mismatch: false, saves: 1 },
    ];
    for (const c of cases) {
      const slot = { id: 'node_slot', alias: 'master', role: 'master', machine: 'pc1', sessionId: '', cwd: 'D:/repos/slot' };
      const proj = { id: 'B', nodes: [slot] };
      let saves = 0;
      const topology = createMeshTopology({ data: { projects: [proj] }, save: () => { saves += 1; } });
      const r = topology.ensureMasterSessionBind(proj, {
        machine: 'pc1', sessionId: 'codex:sample', callerNodeId: c.callerNodeId, callerCwd: c.callerCwd,
      });
      const label = `${c.callerNodeId || '(none)'} @ ${c.callerCwd}`;
      assert.equal(r.bound, c.bound, label);
      assert.equal(Boolean(r.slotMismatch), c.mismatch, label);
      assert.equal(saves, c.saves, label);
      if (!c.bound) assert.equal(slot.sessionId, '', label);
    }
  });

  it('a shared alias in the target project does not re-home a session owned by another project', () => {
    const mk = (id, sid) => ({ id, nodes: [{ id: `node_${id}`, machine: 'pc1', role: 'master', alias: 'master', sessionId: `codex:${sid}` }] });
    const topology = createMeshTopology({ data: { projects: [mk('A', 'aaa'), mk('B', 'bbb')] }, save: () => {} });

    const byAlias = topology.resolveCaller({ projectId: 'B', nodeId: 'master', machine: 'pc1', sessionId: 'codex:aaa', readOnly: true });
    assert.equal(byAlias.isCrossProject, true);
    assert.equal(byAlias.node, null);
    assert.equal(byAlias.sourceProject.id, 'A');

    const unknown = topology.resolveCaller({ projectId: 'B', nodeId: 'master', machine: 'pc1', sessionId: 'codex:unknown', readOnly: true });
    assert.equal(unknown.node, null);

    // Control: B's own session via the same alias still resolves to B's Master.
    const own = topology.resolveCaller({ projectId: 'B', nodeId: 'master', machine: 'pc1', sessionId: 'codex:bbb', readOnly: true });
    assert.equal(own.node.id, 'node_B');
    assert.ok(!own.isCrossProject);
  });
});
