'use strict';
// Daily report: AmeMesh collaboration projects, injected messages, background sessions, minutes counted once,
// and the morning wait that long-running agents cannot stretch.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { digest } = require('../server/summary/digest');
const { createGenerator } = require('../server/summary/generate');
const { createClassifier } = require('../server/summary/classify');
const { createMeshDigest } = require('../server/summary/mesh-digest');
const { createScheduler } = require('../server/summary/scheduler');

const T0 = Date.parse('2026-12-18T09:00:00');
const rec = (role, text, dt) => ({ role, text, t: T0 + dt * 60e3 });

function fakeStore(sessions) {
  return {
    sessions: () => {
      const out = {};
      for (const s of sessions) (out[s.machine] = out[s.machine] || []).push({ id: s.id, title: s.title, project: '', cwd: s.cwd || 'D:/repo', first: s.recs[0].t, last: s.recs[s.recs.length - 1].t });
      return out;
    },
    records: (m, id) => sessions.find((s) => s.machine === m && s.id === id).recs,
    lastActivity: () => Math.max(...sessions.map((s) => s.recs[s.recs.length - 1].t)),
  };
}

const MESH_PROJ = {
  id: 'proj_m1', name: 'datacat 补算', status: 'active',
  nodes: [
    { id: 'node_m', alias: 'master', role: 'master', machine: 'pc', sessionId: 'aaaaaaaa-1111-4222-8333-444444444444', tool: 'claude', updatedAt: T0 },
    { id: 'node_w', alias: 'w1', role: 'worker', machine: 'dell97', sessionId: 'agy:bbbbbbbb-1111-4222-8333-444444444444', tool: 'agy', updatedAt: T0 + 60e3 },
  ],
  tasks: [{ id: 't1', title: 'S8 补算', status: 'done', updatedAt: T0 + 30 * 60e3 }, { id: 't2', title: '验收', status: 'review', updatedAt: T0 - 86400e3 }],
  events: [{ ts: T0 + 40 * 60e3, kind: 'HANDOFF', summary: '节点交接：w0 → w1' }, { ts: T0 + 41 * 60e3, kind: 'W1_NUDGE', summary: 'nudge' }],
  decisions: [{ id: 'd1', status: 'open', question: '要不要重跑 3GHz' }],
};
const BOARD = { proj_m1: [{ seq: 7, ts: T0 + 20 * 60e3, agent: 'w1', kind: 'report', done: true, text: '交卷：S8 全部算完' }, { seq: 3, ts: T0 - 86400e3, agent: 'master', text: '旧帖' }] };
const meshDeps = { listProjects: () => [MESH_PROJ], readBoard: (id) => ({ entries: BOARD[id] || [] }) };

describe('digest: AmeMesh envelopes are not the user', () => {
  it('labels them, keeps them short, does not count them as user messages', () => {
    const long = '[AmeMesh 协同任务契约 | 项目：X]\n' + '契约正文'.repeat(400);
    const d = digest({ machine: 'pc', id: 's' }, [rec('user', long, 0), rec('user', '我自己的话', 1), rec('assistant', '好', 2)]);
    assert.equal(d.userMsgs, 1);
    assert.equal(d.meshMsgs, 1);
    assert.match(d.text, /（协同系统消息）\[AmeMesh 协同任务契约/);
    assert.ok(!/我：\[AmeMesh/.test(d.text));
    assert.ok(d.text.length < 400, d.text.length);
  });
});

describe('mesh-digest', () => {
  it('lists a project active in the window with its posts, changed tasks, notable events and open decisions', () => {
    const md = createMeshDigest(meshDeps);
    const [m] = md.forWindow(T0, T0 + 86400e3);
    assert.equal(m.name, 'datacat 补算');
    assert.deepEqual(m.posts.map((p) => p.seq), [7]);
    assert.deepEqual(m.tasks.changed.map((t) => t.id), ['t1']);
    assert.equal(m.tasks.done, 1);
    assert.deepEqual(m.events.map((e) => e.kind), ['HANDOFF']);
    assert.equal(m.decisions[0].title, '要不要重跑 3GHz');
    assert.equal(md.forWindow(T0 + 3 * 86400e3, T0 + 4 * 86400e3).length, 0);
  });

  it('maps stored sessions to their node, prefixed or bare', () => {
    const md = createMeshDigest(meshDeps);
    const idx = md.sessionIndex();
    assert.equal(md.lookup(idx, 'dell97', 'bbbbbbbb-1111-4222-8333-444444444444').alias, 'w1');
    assert.equal(md.lookup(idx, 'pc', 'aaaaaaaa-1111-4222-8333-444444444444').role, 'master');
    assert.equal(md.lookup(idx, 'pc', 'cccccccc-1111-4222-8333-444444444444'), null);
  });
});

describe('generate: mesh input, background sessions, minutes once', () => {
  it('puts the collaboration project in the prompt, tags node sessions, counts minutes once and splits agent time', async () => {
    const sessions = [
      { machine: 'pc', id: 'aaaaaaaa-1111-4222-8333-444444444444', title: 'master', recs: [rec('user', '开始吧', 0), rec('assistant', '好', 10)] },
      { machine: 'dell97', id: 'agy:bbbbbbbb-1111-4222-8333-444444444444', title: 'w1', recs: [rec('user', '[AmeMesh 协同任务契约 | 项目：datacat 补算]\n做 S8', 1), rec('assistant', '算完了', 14)] },
      { machine: 'pc', id: 'dddddddd-1111-4222-8333-444444444444', title: '桌宠', recs: [rec('user', '改桌宠', 2), rec('assistant', '改好了', 14)] },
      { machine: 'dell97', id: 'eeeeeeee-1111-4222-8333-444444444444', title: 'ametyping', recs: [rec('user', '你是只读的「记忆核查员」。在当前目录里查代码', 0), rec('assistant', '{}', 1)] },
    ];
    let prompt = '';
    const ask = async (p) => {
      prompt = p;
      return { headline: 'h', keywords: [], open: [], todos: [], plans: [], artifacts: [], notes: [],
        projects: [
          { name: 'datacat 补算', category: 'research', summary: 's', done: [], decisions: [], unfinished: [], sessions: ['S1', 'S2'], mesh: 'M1' },
          { name: '桌宠', category: 'personal', summary: 's', done: [], decisions: [], unfinished: [], sessions: ['S3', 'S1'], mesh: '' },
        ] };
    };
    const saved = [];
    const gen = createGenerator({ store: fakeStore(sessions), reports: { cacheGet: () => null, cachePut: () => {}, save: (r) => saved.push(r) },
      classify: createClassifier([]), ask, mesh: createMeshDigest(meshDeps) });
    const r = await gen.generate({ from: T0 - 3600e3, to: T0 + 86400e3, date: '2026-12-18' });
    assert.equal(r.sessions.length, 3, 'the memory-check session is left out');
    assert.match(prompt, /## 协作项目/);
    assert.match(prompt, /### M1 · datacat 补算/);
    assert.match(prompt, /#7 .*交卷：S8 全部算完/);
    assert.ok(!/旧帖/.test(prompt), 'posts outside the window are left out');
    assert.match(prompt, /协作项目 M1「datacat 补算」的 Worker（w1）/);
    const dc = r.projects.find((p) => p.name === 'datacat 补算');
    const pet = r.projects.find((p) => p.name === '桌宠');
    assert.equal(dc.mesh, 'proj_m1');
    assert.equal(dc.minutes, 10, 'Master time is the user\'s');
    assert.equal(dc.agentMinutes, 13, 'worker time is agent time');
    assert.equal(pet.minutes, 12, 'S1 already counted under datacat');
    assert.equal(r.stats.minutes, 22);
    assert.equal(r.stats.agentMinutes, 13);
    assert.equal(r.mesh[0].id, 'proj_m1');
    assert.deepEqual(r.mesh[0].sessions.sort(), ['S1', 'S2']);
    assert.equal(r.sessions.find((s) => s.key === 'S2').mesh.alias, 'w1');
  });
});

describe('scheduler: agents working through the night do not hold the report', () => {
  function sched({ userLast, t }) {
    let ran = 0;
    const st = { lastTo: Date.parse('2026-12-17T04:30:00') };
    const s = createScheduler({
      reports: { state: () => st, setState: (x) => Object.assign(st, x) },
      store: { lastActivity: () => t - 60e3 },          // an agent said something a minute ago
      lastActivity: () => userLast,
      generate: async () => { ran++; return {}; }, tickMs: 0, now: () => t,
    });
    return { s, ran: () => ran };
  }

  it('the user quiet, agents busy: written', async () => {
    const t = Date.parse('2026-12-18T05:10:00');
    const { s, ran } = sched({ userLast: t - 3 * 3600e3, t });
    assert.equal(await s.tick(), 'ran');
    assert.equal(ran(), 1);
  });

  it('the user still busy: waits, but not past 4 hours after the cutoff', async () => {
    const t1 = Date.parse('2026-12-18T06:00:00');
    assert.equal(await sched({ userLast: t1 - 60e3, t: t1 }).s.tick(), 'busy');
    const t2 = Date.parse('2026-12-18T08:31:00');
    assert.equal(await sched({ userLast: t2 - 60e3, t: t2 }).s.tick(), 'ran');
  });
});
