'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMarks } = require('../server/session-marks');
const { createFsCatalog } = require('../server/fs-catalog');
const { createMesh } = require('../server/mesh');

function makeTempMesh() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-roadmap-'));
  const marks = createMarks({ dataDir: tmp });
  const fsCatalog = createFsCatalog({ dataDir: tmp });
  const sent = [];
  const mesh = createMesh({
    dataDir: tmp,
    marks,
    fsCatalog,
    dispatchControl: async (machine, payload) => {
      sent.push({ machine, payload });
      return { ok: true };
    },
  });
  return { tmp, mesh, sent };
}

test('swimlane tracks: upsert auto-creates channel & subscribes lead only (never master), remove migrates tasks', async () => {
  const { tmp, mesh } = makeTempMesh();
  try {
    const pRes = mesh.saveProject({ name: '飞行器耦合优化' });
    assert.equal(pRes.ok, true);
    const pid = pRes.project.id;

    // Default project always has main track
    assert.equal(pRes.project.tracks.length, 1);
    assert.equal(pRes.project.tracks[0].id, 'main');

    const mRes = mesh.upsertNode(pid, { machine: 'pc', sessionId: 'sess-master', role: 'master', alias: '主控' });
    const lRes = mesh.upsertNode(pid, { machine: 'dell97', sessionId: 'sess-lead', role: 'worker', alias: '求解小队长' });
    assert.equal(mRes.ok, true);
    assert.equal(lRes.ok, true);

    // Create sub-project track via MCP mesh_task action='track_upsert'
    const trRes = await mesh.manageTask({
      action: 'track_upsert',
      projectId: pid,
      trackId: 'sub-solver',
      name: 'GPU 求解器子项目',
      leadNodeId: lRes.node.id,
      desc: '独立迭代求解器，节点处与主线汇合',
    });
    assert.equal(trRes.ok, true);
    assert.equal(trRes.track.id, 'sub-solver');
    assert.equal(trRes.track.channel, 'sub-solver');
    assert.equal(trRes.track.leadNodeId, lRes.node.id);

    // Verify channel created and only lead subscribed (not master)
    const chObj = trRes.project.channels.find((c) => c.name === 'sub-solver');
    assert.ok(chObj, 'sub-solver channel should be created');
    assert.ok((chObj.subscribers || []).includes(lRes.node.id), 'lead should subscribe to sub-solver channel');
    assert.ok(!(chObj.subscribers || []).includes(mRes.node.id), 'master must NOT auto-subscribe to sub-solver channel');

    // Add task on sub track then remove sub track -> task migrates to main
    const tAdd = await mesh.manageTask({
      action: 'add',
      projectId: pid,
      taskId: 'S1',
      title: '测试任务',
      track: 'sub-solver',
      phase: 'Phase 1',
    });
    assert.equal(tAdd.ok, true);
    assert.equal(tAdd.task.track, 'sub-solver');

    const rmMain = mesh.manageTrack({ action: 'remove', projectId: pid, trackId: 'main' });
    assert.equal(rmMain.ok, false);

    const rmSub = mesh.manageTrack({ action: 'remove', projectId: pid, trackId: 'sub-solver' });
    assert.equal(rmSub.ok, true);
    assert.equal(rmSub.project.tasks.find((x) => x.id === 'S1').track, 'main');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('swimlane routing: sub-track internal unlock stays in sub-channel; cross-track unlock & blocked notify master on main', async () => {
  const { tmp, mesh } = makeTempMesh();
  try {
    const pid = mesh.saveProject({ name: '多轨协同测试' }).project.id;
    const master = mesh.upsertNode(pid, { machine: 'pc', sessionId: 's-master', role: 'master', alias: '总控' }).node;
    const lead = mesh.upsertNode(pid, { machine: 'dell97', sessionId: 's-lead', role: 'worker', alias: '子队长' }).node;
    const worker = mesh.upsertNode(pid, { machine: 'dell97', sessionId: 's-w1', role: 'worker', alias: '子执行' }).node;

    mesh.manageTrack({ action: 'upsert', projectId: pid, trackId: 'sub-mesh', name: '网格子项目', leadNodeId: lead.id });

    // S1 -> S2 (both in sub-mesh) -> M2 (in main)
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'S1', title: '网格生成', track: 'sub-mesh', phase: 'Phase 1', ownerNodeId: worker.id, status: 'in_progress' });
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'S2', title: '网格质量达标', track: 'sub-mesh', phase: 'Phase 2', ownerNodeId: lead.id, blockedBy: ['S1'], milestone: true });
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'M2', title: '主线耦合求解', track: 'main', phase: 'Phase 3', ownerNodeId: master.id, blockedBy: ['S2'] });

    // 1) Complete S1 -> unlocks S2 inside sub-mesh channel, must NOT post to main
    const r1 = await mesh.manageTask({ action: 'update', projectId: pid, taskId: 'S1', status: 'done' });
    assert.equal(r1.ok, true);
    assert.equal(r1.unlockedTasks.length, 1);
    assert.equal(r1.unlockedTasks[0].id, 'S2');

    const mainEntriesAfterS1 = mesh.board.read(pid, { channel: 'main' }).entries.filter((e) => e.kind === 'task');
    assert.equal(mainEntriesAfterS1.length, 0, 'internal sub-track unlock should NOT post to main');
    const subEntriesAfterS1 = mesh.board.read(pid, { channel: 'sub-mesh' }).entries.filter((e) => e.kind === 'task');
    assert.equal(subEntriesAfterS1.length, 1, 'internal sub-track unlock should post to sub-mesh channel');
    assert.ok(subEntriesAfterS1[0].text.includes('[S2]'));

    // 2) Complete S2 -> cross-track unlocks M2 on main and mentions master
    const r2 = await mesh.manageTask({ action: 'update', projectId: pid, taskId: 'S2', status: 'done' });
    assert.equal(r2.ok, true);
    assert.equal(r2.unlockedTasks.length, 1);
    assert.equal(r2.unlockedTasks[0].id, 'M2');

    const mainEntriesAfterS2 = mesh.board.read(pid, { channel: 'main' }).entries.filter((e) => e.kind === 'task');
    assert.equal(mainEntriesAfterS2.length, 1, 'cross-track unlock should post once to main');
    assert.ok(mainEntriesAfterS2[0].text.includes('跨泳道解锁'));
    assert.ok(mainEntriesAfterS2[0].text.includes('@总控'));

    // 3) Mark another sub-track task blocked -> escalates to main and mentions master
    await mesh.manageTask({ action: 'add', projectId: pid, taskId: 'S3', title: '边界条件收敛排查', track: 'sub-mesh', phase: 'Phase 2', status: 'in_progress' });
    const r3 = await mesh.manageTask({ action: 'update', projectId: pid, taskId: 'S3', status: 'blocked' });
    assert.equal(r3.ok, true);
    const mainEntriesAfterS3 = mesh.board.read(pid, { channel: 'main' }).entries.filter((e) => e.kind === 'task');
    assert.equal(mainEntriesAfterS3.length, 2);
    assert.ok(mainEntriesAfterS3[1].text.includes('子泳道受阻'));
    assert.ok(mainEntriesAfterS3[1].text.includes('@总控'));

    // 4) Sub-worker spawned under sub-track lead reports via mesh_report -> stays in sub-mesh channel and notifies lead (NOT master)
    mesh.addEdge(pid, { from: lead.id, to: worker.id, type: 'handoff' });
    const repRes = await mesh.reportResult({
      projectId: pid,
      fromNodeId: worker.id,
      summary: '子任务网格切分已完成',
      reviewStatus: 'waiting_review',
    });
    assert.equal(repRes.ok, true);
    assert.equal(repRes.entry.channel, 'sub-mesh');
    assert.ok(repRes.entry.text.includes('@子队长'));
    assert.ok(!repRes.entry.text.includes('@总控'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
