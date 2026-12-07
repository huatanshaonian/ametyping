'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');
const { partitionTasksByHumanBlock, ruleBasedJudge } = require('../server/mesh-auto-judge');

function makeMeshHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mesh-dec-'));
  const sent = [];
  const notifications = [];
  const machines = new Map([
    ['huatanshaonian', { online: true, sockets: new Set(), sessions: new Map([['agy:m1', { id: 'agy:m1', state: 'idle', label: '主控对话' }]]) }],
    ['dell97', { online: true, sockets: new Set(), sessions: new Map([['cl:w1', { id: 'cl:w1', state: 'idle', label: '求解器' }]]) }],
  ]);
  const mesh = createMesh({
    dataDir: tmp,
    machines,
    dispatchControl: async (machine, payload) => {
      sent.push({ machine, payload });
      return { ok: true, msg: 'delivered' };
    },
    notify: (n) => notifications.push(n),
  });
  return {
    tmp,
    mesh,
    sent,
    notifications,
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

describe('Human Decision Queue & Non-Blocking L3 Bypass', () => {
  it('suspends bound tasks, auto-attaches context refs, posts without waking workers, and unlocks + wakes Master on resolve', async () => {
    const h = makeMeshHarness();
    try {
      const pRes = h.mesh.saveProject({ name: '多场耦合大项目' });
      assert.equal(pRes.ok, true);
      const pid = pRes.project.id;

      const mRes = h.mesh.upsertNode(pid, { machine: 'huatanshaonian', sessionId: 'agy:m1', role: 'master', alias: '总控' });
      const wRes = h.mesh.upsertNode(pid, { machine: 'dell97', sessionId: 'cl:w1', role: 'worker', alias: '求解器' });
      const masterId = mRes.node.id;
      const workerId = wRes.node.id;

      await h.mesh.manageTask({ action: 'add', projectId: pid, taskId: 'T1', title: '选择插值基函数并实现', status: 'in_progress', ownerNodeId: workerId });
      await h.mesh.manageTask({ action: 'add', projectId: pid, taskId: 'T2', title: '依赖 T1 的全机联调', status: 'pending', blockedBy: ['T1'], ownerNodeId: masterId });
      await h.mesh.manageTask({ action: 'add', projectId: pid, taskId: 'T3', title: '不依赖 T1 的网格质量报告', status: 'pending', ownerNodeId: workerId });

      const prevPost = await h.mesh.postBoard({ projectId: pid, fromNodeId: workerId, text: '发现双三次样条与线性插值两种可选方案，请总控汇总' });
      const prevSeq = prevPost.entry.seq;
      h.sent.length = 0;

      // Master asks a structured decision binding T1 with context refs
      const askRes = await h.mesh.manageDecision({
        action: 'ask',
        projectId: pid,
        fromNodeId: masterId,
        sourceNodeId: workerId,
        title: '近场插值基函数选型',
        question: `参考 #${prevSeq}，请拍板近场插值基函数方案，其余无依赖任务 T3 先行推进。`,
        options: [
          { id: 'bicubic', label: 'A. 双三次样条', detail: '精度高，显存 +15%', recommended: true },
          { id: 'linear', label: 'B. 线性插值', detail: '最快但边沿误差偏大' },
        ],
        taskIds: ['T1'],
        files: ['solver/interp.py:42-88'],
        quote: '双三次样条与线性插值',
      });

      assert.equal(askRes.ok, true);
      assert.equal(askRes.decision.status, 'open');
      assert.deepEqual(askRes.suspendedTaskIds, ['T1']);
      assert.equal(askRes.decision.boardSeq > prevSeq, true);
      // Must NOT wake workers on ask
      assert.equal(h.sent.length, 0);
      // Must emit push notification with deep link
      assert.equal(h.notifications.length, 1);
      assert.match(h.notifications[0].url, new RegExp(`decision=${askRes.decision.id}`));

      // Check auto-attached contextRefs: session (worker), board (#prevSeq), file (solver/interp.py:42-88), task (T1)
      const refs = askRes.decision.contextRefs;
      assert.ok(refs.some((r) => r.type === 'session' && r.machine === 'dell97' && r.sessionId === 'cl:w1' && r.quote === '双三次样条与线性插值'));
      assert.ok(refs.some((r) => r.type === 'board' && r.seq === prevSeq));
      assert.ok(refs.some((r) => r.type === 'file' && r.path === 'solver/interp.py' && r.line === 42 && r.endLine === 88));
      assert.ok(refs.some((r) => r.type === 'task' && r.taskId === 'T1'));

      // Verify T1 was suspended with human_decision reason while T3 remains runnable
      const projAfterAsk = h.mesh.getProject(pid);
      assert.equal(projAfterAsk.openDecisionCount, 1);
      const t1AfterAsk = projAfterAsk.tasks.find((t) => t.id === 'T1');
      assert.equal(t1AfterAsk.status, 'blocked');
      assert.equal(t1AfterAsk.blockReason, 'human_decision');
      assert.equal(t1AfterAsk.waitingDecisionId, askRes.decision.id);

      // L3 judge MUST continue on independent T3 despite T1 waiting on human decision!
      const judge1 = ruleBasedJudge({ project: projAfterAsk, autoJudgeCount: 0, maxAutoJudge: 5 });
      assert.equal(judge1.verdict, 'CONTINUE');
      assert.match(judge1.followupPrompt, /T3/);
      assert.doesNotMatch(judge1.followupPrompt, /T2/);

      // Once independent T3 is done, only human-blocked T1 and downstream T2 remain -> MUST ESCALATE!
      await h.mesh.manageTask({ action: 'update', projectId: pid, taskId: 'T3', status: 'done' });
      const projOnlyWaiting = h.mesh.getProject(pid);
      const judge2 = ruleBasedJudge({ project: projOnlyWaiting, autoJudgeCount: 1, maxAutoJudge: 5 });
      assert.equal(judge2.verdict, 'ESCALATE');
      assert.match(judge2.reason, /独立支路已推进完毕/);

      // Human resolves decision -> unlocks T1 (restores in_progress) and wakes Master
      const resRes = await h.mesh.manageDecision({
        action: 'resolve',
        projectId: pid,
        decisionId: askRes.decision.id,
        optionId: 'bicubic',
        reply: '选 A，记得落盘 npz 显存统计',
      });
      assert.equal(resRes.ok, true);
      assert.equal(resRes.decision.status, 'resolved');
      assert.equal(resRes.decision.resolution.optionLabel, 'A. 双三次样条');
      assert.equal(resRes.unlockedTasks.length, 1);
      assert.equal(resRes.unlockedTasks[0].id, 'T1');
      assert.equal(resRes.unlockedTasks[0].status, 'in_progress');
      assert.equal(resRes.unlockedTasks[0].blockReason, undefined);
      assert.equal(resRes.unlockedTasks[0].waitingDecisionId, undefined);

      // Master must be woken with the resolution message
      assert.equal(h.sent.length, 1);
      assert.equal(h.sent[0].machine, 'huatanshaonian');
      assert.equal(h.sent[0].payload.id, 'agy:m1');
      assert.match(h.sent[0].payload.text, /A\. 双三次样条/);
      assert.match(h.sent[0].payload.text, /T1/);

      // Project openDecisionCount drops to 0 and L3 judge now continues T1
      const projAfterRes = h.mesh.getProject(pid);
      assert.equal(projAfterRes.openDecisionCount, 0);
      const judge3 = ruleBasedJudge({ project: projAfterRes, autoJudgeCount: 1, maxAutoJudge: 5 });
      assert.equal(judge3.verdict, 'CONTINUE');
    } finally {
      h.cleanup();
    }
  });

  it('partitions transitive dependencies and still escalates on technical (hard) blocks', () => {
    const tasks = [
      { id: 'A', title: '人工拍板项', status: 'blocked', blockReason: 'human_decision', waitingDecisionId: 'dec-1' },
      { id: 'B', title: '直接下游', status: 'pending', blockedBy: ['A'] },
      { id: 'C', title: '间接下游', status: 'pending', blockedBy: ['B'] },
      { id: 'D', title: '独立任务', status: 'pending' },
    ];
    const part = partitionTasksByHumanBlock(tasks, [{ id: 'dec-1', status: 'open', taskIds: ['A'] }]);
    assert.deepEqual(part.humanBlocked.map((t) => t.id), ['A']);
    assert.deepEqual(part.waitingDownstream.map((t) => t.id), ['B', 'C']);
    assert.deepEqual(part.runnableOpen.map((t) => t.id), ['D']);
    assert.equal(part.hardBlocked.length, 0);

    // Adding a technical error block must still ESCALATE
    const hardRes = ruleBasedJudge({
      project: {
        tasks: [...tasks, { id: 'E', title: '编译报错卡死', status: 'blocked' }],
      },
    });
    assert.equal(hardRes.verdict, 'ESCALATE');
    assert.match(hardRes.reason, /技术阻塞/);
  });

  it('supports dismiss and reopen lifecycle cleanly', async () => {
    const h = makeMeshHarness();
    try {
      const pid = h.mesh.saveProject({ name: '测试搁置' }).project.id;
      await h.mesh.manageTask({ action: 'add', projectId: pid, taskId: 'X1', title: '待定任务', status: 'pending' });
      const ask = await h.mesh.manageDecision({ action: 'ask', projectId: pid, title: '是否拆分模块', question: '要不要拆？', taskIds: ['X1'] });
      assert.equal(h.mesh.getProject(pid).tasks[0].status, 'blocked');

      const dis = await h.mesh.manageDecision({ action: 'dismiss', projectId: pid, decisionId: ask.decision.id });
      assert.equal(dis.ok, true);
      assert.equal(dis.decision.status, 'dismissed');
      assert.equal(h.mesh.getProject(pid).tasks[0].status, 'pending');

      const reo = await h.mesh.manageDecision({ action: 'reopen', projectId: pid, decisionId: ask.decision.id });
      assert.equal(reo.ok, true);
      assert.equal(reo.decision.status, 'open');
    } finally {
      h.cleanup();
    }
  });
});
