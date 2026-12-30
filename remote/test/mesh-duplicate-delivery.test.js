'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');

function makeFixture({ onControl = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-dup-deliv-'));
  const sent = [];
  const sessions = new Map([
    ['master-sid', { id: 'master-sid', state: 'idle', asking: false, perms: [], via: 'terminal' }],
    ['w1-sid', { id: 'w1-sid', state: 'thinking', asking: false, perms: [], via: 'terminal' }],
    ['w2-sid', { id: 'w2-sid', state: 'thinking', asking: false, perms: [], via: 'terminal' }],
  ]);
  const machines = new Map([
    ['pc', { online: true, control: true, sessions }],
  ]);
  const mesh = createMesh({
    dataDir,
    machines,
    store: { sessions: () => ({}), info: () => null },
    dispatchControl: async (machine, payload) => {
      sent.push({ machine, payload });
      if (typeof onControl === 'function') return onControl(machine, payload, sent.length);
      return { ok: true };
    },
  });
  const proj = mesh.saveProject({
    name: 'VVD Duplicate Guard',
    workspaces: [{ machine: 'pc', path: 'G:\\CEM\\work', mode: 'readwrite' }],
  }).project;
  const master = mesh.upsertNode(proj.id, { role: 'master', alias: '主控会话', machine: 'pc', sessionId: 'master-sid', cwd: 'G:\\CEM\\work' }).node;
  const w1 = mesh.upsertNode(proj.id, { role: 'worker', alias: 'fdtd-mgpu', machine: 'pc', sessionId: 'w1-sid', cwd: 'G:\\CEM\\work' }).node;
  const w2 = mesh.upsertNode(proj.id, { role: 'worker', alias: 'aca-pmc', machine: 'pc', sessionId: 'w2-sid', cwd: 'G:\\CEM\\work' }).node;
  mesh.addEdge(proj.id, { from: master.id, to: w1.id, type: 'master-worker' });
  mesh.addEdge(proj.id, { from: master.id, to: w2.id, type: 'master-worker' });
  return {
    mesh,
    projId: proj.id,
    masterId: master.id,
    w1Id: w1.id,
    w2Id: w2.id,
    sessions,
    sent,
    close: () => {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

describe('duplicate floor delivery race & review inbox pruning (#403 regression)', () => {
  it('onMachineState arriving mid-flight during reportResult sendToAgent never queues or sends a duplicate #seq doorbell', async () => {
    let f;
    let releaseFirstSend;
    const firstSendGate = new Promise((res) => { releaseFirstSend = res; });

    f = makeFixture({
      onControl: async (_mach, payload, callIdx) => {
        if (payload.t === 'send' && payload.id === 'master-sid' && callIdx === 1) {
          // Simulate 1.2s terminal paste latency while agent heartbeat fires onMachineState!
          f.mesh.onMachineState('pc', [...f.sessions.values()]);
          await firstSendGate;
          return { ok: true };
        }
        return { ok: false, busy: true };
      },
    });

    try {
      const reportPromise = f.mesh.reportResult({
        projectId: f.projId,
        fromNodeId: f.w1Id,
        fromMachine: 'pc',
        fromSessionId: 'w1-sid',
        summary: 'FDTD 单轴片状区域分解多卡并行逻辑功能、分块几何构建与设计文档已完成（完整交卷正文）。',
      });

      await new Promise((r) => setTimeout(r, 25));
      releaseFirstSend();
      const repRes = await reportPromise;
      assert.equal(repRes.ok, true);

      // Master finishes reviewing and transitions back to done -> onMachineState fires again
      f.sessions.get('master-sid').state = 'done';
      f.mesh.onMachineState('pc', [...f.sessions.values()]);
      await new Promise((r) => setTimeout(r, 25));

      const masterSends = f.sent.filter((x) => x.payload.t === 'send' && x.payload.id === 'master-sid');
      assert.equal(masterSends.length, 1, 'Master must receive the report exactly once');
      assert.match(masterSends[0].payload.text, /\[AmeMesh 节点汇报/);

      const masterNode = f.mesh.getProject(f.projId).nodes.find((n) => n.id === f.masterId);
      assert.equal((masterNode.inbox || []).length, 0);
      assert.equal(masterNode.lastNudgedSeq, repRes.entry.seq);
    } finally {
      f.close();
    }
  });

  it('two workers reporting concurrently to an idle Master serialize cleanly without terminal collision or duplicate floors', async () => {
    let releaseFirst;
    const gate = new Promise((res) => { releaseFirst = res; });
    let allowSecondFlush = false;
    const f = makeFixture({
      onControl: async (_mach, payload, idx) => {
        if (payload.t === 'send' && payload.id === 'master-sid') {
          if (idx === 1) {
            await gate;
            return { ok: true };
          }
          return allowSecondFlush ? { ok: true } : { ok: false, busy: true };
        }
        return { ok: true };
      },
    });

    try {
      const p1 = f.mesh.reportResult({
        projectId: f.projId,
        fromNodeId: f.w1Id,
        fromMachine: 'pc',
        fromSessionId: 'w1-sid',
        summary: 'Worker 1 交卷内容，足够长度以通过检查。',
      });
      await new Promise((r) => setTimeout(r, 15));

      // While w1's sendToAgent is still in flight to Master, w2 also calls reportResult!
      const r2 = await f.mesh.reportResult({
        projectId: f.projId,
        fromNodeId: f.w2Id,
        fromMachine: 'pc',
        fromSessionId: 'w2-sid',
        summary: 'Worker 2 并发交卷内容，应安全进收件箱排队不撞终端。',
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.masterDelivery.queued, true);

      releaseFirst();
      const r1 = await p1;
      assert.equal(r1.ok, true);
      assert.equal(r1.masterDelivery.delivered, true);

      // Only 1 direct send happened during the concurrent burst
      assert.equal(f.sent.filter((x) => x.payload.t === 'send' && x.payload.id === 'master-sid').length, 1);

      // Now Master finishes turn 1 and becomes idle -> w2's queued report flushes exactly once (without an extra unreadWakeText copy!)
      allowSecondFlush = true;
      f.sessions.get('master-sid').state = 'done';
      f.mesh.onMachineState('pc', [...f.sessions.values()]);
      await new Promise((r) => setTimeout(r, 25));

      const masterSends = f.sent.filter((x) => x.payload.t === 'send' && x.payload.id === 'master-sid');
      assert.equal(masterSends.length, 2);
      const occurrences = (masterSends[1].payload.text.match(/Worker 2 并发交卷内容/g) || []).length;
      assert.equal(occurrences, 1);
    } finally {
      f.close();
    }
  });

  it('reviewNode(approve/archive) prunes the reviewed worker report seq from reviewer inbox so no stale notice fires afterwards', async () => {
    const f = makeFixture();
    try {
      // Master is busy working when w1 submits report -> report queues into Master inbox
      f.sessions.get('master-sid').state = 'thinking';
      const rep = await f.mesh.reportResult({
        projectId: f.projId,
        fromNodeId: f.w1Id,
        fromMachine: 'pc',
        fromSessionId: 'w1-sid',
        summary: '主控忙碌期间提交的交卷汇报，先进入主控收件箱等待。',
      });
      assert.equal(rep.ok, true);
      assert.equal(rep.masterDelivery.queued, true);
      assert.equal(f.mesh.getProject(f.projId).nodes.find((n) => n.id === f.masterId).inbox.length, 1);

      // Before finishing its turn, Master proactively approves/archives node_w1
      const rev = await f.mesh.reviewNode({
        projectId: f.projId,
        nodeId: f.w1Id,
        action: 'approve',
        fromNodeId: f.masterId,
        fromMachine: 'pc',
        fromSessionId: 'master-sid',
      });
      assert.equal(rev.ok, true);
      assert.equal(f.mesh.getProject(f.projId).nodes.find((n) => n.id === f.masterId).inbox.length, 0);

      // Master finishes turn and goes idle -> zero stale notifications sent!
      f.sessions.get('master-sid').state = 'done';
      f.mesh.onMachineState('pc', [...f.sessions.values()]);
      await new Promise((r) => setTimeout(r, 25));

      const masterSends = f.sent.filter((x) => x.payload.t === 'send' && x.payload.id === 'master-sid');
      assert.equal(masterSends.length, 0);
    } finally {
      f.close();
    }
  });
});
