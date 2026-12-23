'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');
const { createMarks } = require('../server/session-marks');
const { createFsCatalog } = require('../server/fs-catalog');
const { createStore } = require('../server/store');
const { createSessionControl } = require('../server/session-control');

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-unarchive-inbox-'));
  const store = createStore(path.join(tmp, 'store'));
  const machines = new Map();
  const dispatched = [];
  const sc = createSessionControl({
    control: true,
    machines,
    store,
    auth: { checkSession: () => ({}), isFresh: () => true },
  });

  let mesh;
  const fakeSock = {
    readyState: 1,
    remoteControlAllowed: true,
    send(raw) {
      const msg = JSON.parse(raw);
      dispatched.push(msg);
      if (msg.t === 'mesh-close-node') {
        setImmediate(() => {
          sc.onCloseNodeRes('pc-a', { t: 'mesh-close-node-res', id: msg.id, closed: true, count: 1, detail: 'closed' });
        });
      } else if (msg.rid && msg.rid.startsWith('mesh-')) {
        setImmediate(() => {
          if (mesh) mesh.fromAgentResult('pc-a', { rid: msg.rid, ok: true, msg: 'ok' });
        });
      }
    },
  };

  const m = sc.machine('pc-a');
  m.online = true;
  m.control = true;
  m.sockets = new Set([fakeSock]);

  mesh = createMesh({
    dataDir: path.join(tmp, 'mesh'),
    machines,
    store,
    marks: createMarks({ dataDir: tmp }),
    fsCatalog: createFsCatalog({ dataDir: tmp, machines }),
  });

  const proj = mesh.saveProject({
    name: '归档恢复与收件箱去重测试',
    workspaces: [{ machine: 'pc-a', path: 'G:\\neural_em\\main', mode: 'rw', tag: 'code' }],
  }).project;

  const master = mesh.upsertNode(proj.id, {
    id: 'node_master01',
    machine: 'pc-a',
    sessionId: 'agy:11111111-1111-4111-8111-111111111111',
    role: 'master',
    tool: 'agy',
    model: 'gemini-4-neon-high',
    alias: 'master',
    cwd: 'G:\\neural_em\\main',
  }).node;
  m.sessions.set(master.sessionId, {
    id: master.sessionId,
    label: 'Main Master',
    cwd: 'G:\\neural_em\\main',
    state: 'idle',
    model: 'Gemini 4 Neon (High)',
    via: 'terminal',
    perms: [],
    lines: [],
  });

  return {
    tmp,
    mesh,
    sc,
    machine: m,
    proj,
    master,
    dispatched,
    cleanup() {
      try { mesh.watchdog.stop(); } catch {}
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe('Unarchive & historical session resume', () => {
  it('reviewNode(action="unarchive") reopens closed archived terminal with preserved model (idle when no note, running+queued when note provided)', async () => {
    const fx = makeFixture();
    try {
      const pptSid = 'agy:c9e09983-c9ca-40da-9464-a3ed1e90d362';
      const worker = fx.mesh.upsertNode(fx.proj.id, {
        id: 'node_ppt01',
        machine: 'pc-a',
        sessionId: pptSid,
        role: 'worker',
        tool: 'agy',
        model: 'Gemini 4 Neon (High)',
        alias: 'worker-ppt',
        cwd: 'G:\\neural_em\\main',
        goal: '制作每周工作汇报 PPT',
      }).node;
      // Session was closed when archived (state = history)
      fx.machine.sessions.set(pptSid, {
        id: pptSid,
        label: 'Create Sub Data Presentation Ppt',
        cwd: 'G:\\neural_em\\main',
        state: 'history',
        model: 'Gemini 4 Neon (High)',
        perms: [],
        lines: [],
      });

      const arch = await fx.mesh.reviewNode({
        projectId: fx.proj.id,
        nodeId: worker.id,
        fromNodeId: fx.master.id,
        action: 'archive',
        closeTerminal: false,
      });
      assert.equal(arch.ok, true);
      assert.equal(arch.node.archived, true);

      // 1) Unarchive without note -> reopens window with original model slug, sets reviewStatus='done' (no W1 idle nudge)
      fx.dispatched.length = 0;
      const unarch1 = await fx.mesh.reviewNode({
        projectId: fx.proj.id,
        nodeId: worker.id,
        fromNodeId: fx.master.id,
        action: 'unarchive',
      });
      assert.equal(unarch1.ok, true);
      assert.equal(unarch1.node.archived, false);
      assert.equal(unarch1.node.reviewStatus, 'done');
      assert.equal(unarch1.terminalResumed, true);
      const resumeCmds1 = fx.dispatched.filter((d) => d.t === 'resume');
      assert.equal(resumeCmds1.length, 1);
      assert.equal(resumeCmds1[0].id, pptSid);
      assert.equal(resumeCmds1[0].model, 'gemini-4-neon-high');
      assert.equal(resumeCmds1[0].meshEnv.AME_NODE_ID, worker.id);

      // Re-archive and clear debounce so we can test unarchive WITH note AND openTerminal=false
      await fx.mesh.reviewNode({ projectId: fx.proj.id, nodeId: worker.id, action: 'archive', closeTerminal: false });

      // 2) Unarchive with openTerminal=false + note -> does NOT open window yet, queues note cleanly
      fx.dispatched.length = 0;
      const unarchQuiet = await fx.mesh.reviewNode({
        projectId: fx.proj.id,
        nodeId: worker.id,
        fromNodeId: fx.master.id,
        action: 'unarchive',
        openTerminal: false,
        note: '稍后按需唤醒补充第 12 页',
      });
      assert.equal(unarchQuiet.ok, true);
      assert.equal(unarchQuiet.node.archived, false);
      assert.equal(unarchQuiet.node.reviewStatus, 'running');
      assert.equal(fx.dispatched.filter((d) => d.t === 'resume').length, 0);
      const liveNodeAfterQuiet = fx.mesh.getProject(fx.proj.id).nodes.find((n) => n.id === worker.id);
      assert.equal(liveNodeAfterQuiet.autoResumeClosed, true);
      assert.equal(liveNodeAfterQuiet.inbox.length, 1);
      assert.equal(Boolean(liveNodeAfterQuiet.inbox[0].needsManualWake), false);

      // 3) Re-archive on a fresh node ID and unarchive WITH note (default openTerminal=true) -> single resume + inbox queued
      const worker2 = fx.mesh.upsertNode(fx.proj.id, {
        id: 'node_ppt02',
        machine: 'pc-a',
        sessionId: 'agy:22222222-c9ca-40da-9464-a3ed1e90d362',
        role: 'worker',
        tool: 'agy',
        model: 'claude-opus-5-5-high',
        alias: 'worker-ppt-2',
        cwd: 'G:\\neural_em\\main',
      }).node;
      await fx.mesh.reviewNode({ projectId: fx.proj.id, nodeId: worker2.id, action: 'archive', closeTerminal: false });
      fx.dispatched.length = 0;

      const unarchWithNote = await fx.mesh.reviewNode({
        projectId: fx.proj.id,
        nodeId: worker2.id,
        fromNodeId: fx.master.id,
        action: 'unarchive',
        note: '请基于原对话继续补充实验对比页',
      });
      assert.equal(unarchWithNote.ok, true);
      assert.equal(unarchWithNote.node.archived, false);
      assert.equal(unarchWithNote.node.reviewStatus, 'running');
      assert.ok(unarchWithNote.boardSeq > 0);
      const resumeCmds2 = fx.dispatched.filter((d) => d.t === 'resume');
      assert.equal(resumeCmds2.length, 1, 'Must pop up window once without duplicate resume');
      assert.equal(resumeCmds2[0].model, 'claude-opus-5-5-high');
      const liveNode2 = fx.mesh.getProject(fx.proj.id).nodes.find((n) => n.id === worker2.id);
      assert.equal(liveNode2.inbox.length, 1);
      assert.match(liveNode2.inbox[0].text, /请基于原对话继续补充实验对比页/);
    } finally {
      fx.cleanup();
    }
  });

  it('sendMessage auto-unarchives for Master, blocks non-Master unless unarchive=true, and spawnWorker(resumeSessionId) adopts standalone or archived sessions', async () => {
    const fx = makeFixture();
    try {
      const archWorker = fx.mesh.upsertNode(fx.proj.id, {
        id: 'node_arch01',
        machine: 'pc-a',
        sessionId: 'codex:aaaa1111-2222-4333-8444-555555555555',
        role: 'worker',
        tool: 'codex',
        model: 'gpt-5.3-codex',
        alias: 'worker-codex',
        cwd: 'G:\\neural_em\\main',
      }).node;
      const peer = fx.mesh.upsertNode(fx.proj.id, {
        id: 'node_peer01',
        machine: 'pc-a',
        sessionId: 'claude:bbbb1111-2222-4333-8444-555555555555',
        role: 'worker',
        tool: 'claude',
        alias: 'worker-peer',
        cwd: 'G:\\neural_em\\main',
      }).node;
      await fx.mesh.reviewNode({ projectId: fx.proj.id, nodeId: archWorker.id, action: 'archive', closeTerminal: false });

      // Peer send without unarchive:true is rejected cleanly
      const peerBlocked = await fx.mesh.sendMessage({
        projectId: fx.proj.id,
        fromNodeId: peer.id,
        toNodeId: archWorker.id,
        text: '能帮我看下输出吗',
      });
      assert.equal(peerBlocked.ok, false);
      assert.equal(peerBlocked.archived, true);

      // Master send auto-unarchives and resumes window
      fx.dispatched.length = 0;
      const masterWake = await fx.mesh.sendMessage({
        projectId: fx.proj.id,
        fromNodeId: fx.master.id,
        toNodeId: archWorker.id,
        text: '请在原会话里把图 4 字体调大',
      });
      assert.equal(masterWake.ok, true);
      assert.equal(masterWake.unarchived, true);
      assert.equal(fx.dispatched.filter((d) => d.t === 'resume' && d.id === archWorker.sessionId).length, 1);

      // spawnWorker with resumeSessionId adopts an existing local session (normalizing bare UUID with tool='agy')
      const standaloneUuid = 'c9e09983-c9ca-40da-9464-a3ed1e90d362';
      fx.machine.sessions.set(`agy:${standaloneUuid}`, {
        id: `agy:${standaloneUuid}`,
        label: 'Create Sub Data Presentation Ppt',
        cwd: 'G:\\neural_em\\main',
        state: 'history',
        model: 'Gemini 4 Neon (High)',
        perms: [],
        lines: [],
      });
      fx.dispatched.length = 0;
      const adopted = await fx.mesh.spawnWorker({
        projectId: fx.proj.id,
        fromNodeId: fx.master.id,
        machine: 'pc-a',
        cwd: 'G:\\neural_em\\main',
        tool: 'agy',
        resumeSessionId: standaloneUuid,
        alias: 'ppt-restored',
        goal: '在原 PPT 会话上继续完善',
        prompt: '请直接沿着之前的汇报大纲继续修改第 5 页',
      });
      assert.equal(adopted.ok, true);
      assert.equal(adopted.resumedExisting, true);
      assert.equal(adopted.node.sessionId, `agy:${standaloneUuid}`);
      assert.equal(adopted.node.model, 'gemini-4-neon-high');
      const resumeAd = fx.dispatched.filter((d) => d.t === 'resume' && d.id === `agy:${standaloneUuid}`);
      assert.equal(resumeAd.length, 1);
      assert.equal(resumeAd[0].model, 'gemini-4-neon-high');

      // Cross-project active session hijack is blocked
      const otherProj = fx.mesh.saveProject({
        name: '另一活跃项目',
        workspaces: [{ machine: 'pc-a', path: 'G:\\neural_em\\main', mode: 'rw' }],
      }).project;
      const otherMaster = fx.mesh.upsertNode(otherProj.id, {
        machine: 'pc-a',
        sessionId: 'agy:99999999-2222-4333-8444-555555555555',
        role: 'master',
        alias: 'master-2',
        cwd: 'G:\\neural_em\\main',
      }).node;
      const hijack = await fx.mesh.spawnWorker({
        projectId: otherProj.id,
        fromNodeId: otherMaster.id,
        machine: 'pc-a',
        cwd: 'G:\\neural_em\\main',
        resumeSessionId: `agy:${standaloneUuid}`,
        goal: '跨项目抢占',
        prompt: '不应该成功',
      });
      assert.equal(hijack.ok, false);
      assert.equal(hijack.conflictProjectId, fx.proj.id);
    } finally {
      fx.cleanup();
    }
  });
});

describe('Stale inbox suppression when target node already read the board floor', () => {
  it('does not jump lastReadSeq over unread inbound posts on self-post, and silently discards already-read seq items on idle flush while preserving unread/event items', async () => {
    const fx = makeFixture();
    try {
      const worker = fx.mesh.upsertNode(fx.proj.id, {
        id: 'node_w01',
        machine: 'pc-a',
        sessionId: 'claude:dddd1111-2222-4333-8444-555555555555',
        role: 'worker',
        tool: 'claude',
        alias: 'worker-ppt',
        cwd: 'G:\\neural_em\\main',
      }).node;
      fx.machine.sessions.set(worker.sessionId, {
        id: worker.sessionId,
        label: 'PPT Worker',
        cwd: 'G:\\neural_em\\main',
        state: 'idle',
        via: 'terminal',
        perms: [],
        lines: [],
      });

      // 08:27:14 — Master is busy reviewing images (`working`), Worker posts @master (#1)
      fx.machine.sessions.get(fx.master.sessionId).state = 'working';
      const wPost = await fx.mesh.postBoard({
        projectId: fx.proj.id,
        fromNodeId: worker.id,
        text: '@master 已将 PPT 拷入每周工作目录 (#1)',
      });
      assert.equal(wPost.ok, true);
      assert.equal(wPost.entry.seq, 1);

      const masterRaw = () => fx.mesh.getProject(fx.proj.id).nodes.find((n) => n.id === fx.master.id);
      assert.equal(masterRaw().inbox.length, 1);
      assert.equal(masterRaw().inbox[0].seq, 1);
      assert.equal(masterRaw().lastReadSeq, 0);

      // 08:30 — While still busy (BEFORE reading #1!), Master posts #2 on board:
      // lastReadSeq MUST stay 0 so #1 is NOT falsely marked read before Master actually reads it!
      const mPost = await fx.mesh.postBoard({
        projectId: fx.proj.id,
        fromNodeId: fx.master.id,
        text: '主控阶段备注 (#2)',
      });
      assert.equal(mPost.ok, true);
      assert.equal(mPost.entry.seq, 2);
      assert.equal(masterRaw().lastReadSeq, 0, 'Own post must not jump lastReadSeq over unread #1');

      // 08:37 — Master actively calls mesh_board_read (reads #1 and #2) -> advances lastReadSeq=2 and prunes #1
      const readRes = fx.mesh.readBoard({
        projectId: fx.proj.id,
        nodeId: fx.master.id,
        since: 0,
      });
      assert.equal(readRes.ok, true);
      assert.equal(readRes.lastReadSeq, 2);
      assert.equal(masterRaw().inbox.length, 0);

      // Even if a race left an already-read seq<=2 notification in inbox alongside an HPC run event (no seq)
      // and an unread #3 notification, transitioning Master to idle silently drops seq<=2 and delivers ONLY the unread items!
      const wPost3 = await fx.mesh.postBoard({
        projectId: fx.proj.id,
        fromNodeId: worker.id,
        text: '@master 新增未读补遗 (#3)',
      });
      assert.equal(wPost3.entry.seq, 3);
      await fx.mesh.emitEvent({
        projectId: fx.proj.id,
        targetNodeId: fx.master.id,
        source: 'run',
        kind: 'exit_ok',
        label: 'FEKO 校验算例',
        exitCode: 0,
        durationMs: 12000,
      });

      // Inject a synthetic lingering stale item (seq: 1 <= lastReadSeq: 2) to test the flush-time guard directly
      const projObj = fx.mesh.listProjects();
      assert.ok(projObj.length >= 1);
      // Access internal inbox via flush/onMachineState behavior:
      // First verify Case A: when ONLY stale seq<=lastReadSeq exists, going idle sends ZERO terminal injections!
      const m2Proj = fx.mesh.saveProject({ name: '纯滞后通知静默丢弃测试' }).project;
      const m2Master = fx.mesh.upsertNode(m2Proj.id, {
        id: 'node_m2',
        machine: 'pc-a',
        sessionId: 'agy:88888888-1111-4111-8111-111111111111',
        role: 'master',
        tool: 'agy',
        alias: 'master-2',
      }).node;
      const m2Worker = fx.mesh.upsertNode(m2Proj.id, {
        id: 'node_w2',
        machine: 'pc-a',
        sessionId: 'claude:77777777-1111-4111-8111-111111111111',
        role: 'worker',
        tool: 'claude',
        alias: 'worker-2',
      }).node;
      fx.machine.sessions.set(m2Master.sessionId, { id: m2Master.sessionId, state: 'working', via: 'terminal', perms: [], lines: [] });
      await fx.mesh.postBoard({ projectId: m2Proj.id, fromNodeId: m2Worker.id, text: '@master 滞后汇报 (#1)' });
      // Simulate lastReadSeq already >= 1 before flush (e.g. cherry-picked or race) while item still in inbox
      m2Master.lastReadSeq = 1;
      assert.equal(m2Master.inbox.length, 1);

      fx.dispatched.length = 0;
      fx.machine.sessions.get(m2Master.sessionId).state = 'idle';
      fx.mesh.onMachineState('pc-a', [fx.machine.sessions.get(m2Master.sessionId)]);
      assert.equal(
        fx.dispatched.filter((d) => d.t === 'send' && d.id === m2Master.sessionId).length,
        0,
        'Stale inbox notification (seq <= lastReadSeq) must be silently discarded without terminal injection'
      );
      assert.equal(m2Master.inbox.length, 0);

      // Now transition primary Master (which has unread #3 + HPC run event, while #1 was read) to idle:
      // #3 and HPC event ARE delivered, #1 is NOT!
      fx.dispatched.length = 0;
      fx.machine.sessions.get(fx.master.sessionId).state = 'idle';
      fx.mesh.onMachineState('pc-a', [fx.machine.sessions.get(fx.master.sessionId)]);
      const masterSends = fx.dispatched.filter((d) => d.t === 'send' && d.id === fx.master.sessionId);
      assert.equal(masterSends.length, 1);
      assert.doesNotMatch(masterSends[0].text, /拷入每周工作目录 \(#1\)/);
      assert.match(masterSends[0].text, /新增未读补遗 \(#3\)/);
      assert.match(masterSends[0].text, /FEKO 校验算例/);

      // Also verify flushInbox prunes stale already-read items without waking
      m2Master.inbox.push({ id: 'msg_stale_flush', text: '旧通知', at: Date.now(), seq: 1, projectId: m2Proj.id });
      fx.dispatched.length = 0;
      const flushRes = await fx.mesh.flushInbox(m2Proj.id, m2Master.id);
      assert.equal(flushRes.ok, true);
      assert.equal(flushRes.prunedStale, true);
      assert.equal(fx.dispatched.length, 0);
    } finally {
      fx.cleanup();
    }
  });
});
