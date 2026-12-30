'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSessions } = require('../../headless/sessions');
const { createBgLiveness, indexProcesses, findWorkerDescendants } = require('../agent/bg-liveness');
const { createBgRuns } = require('../server/mesh/bg-runs');
const { looksLikeWaitingReply } = require('../server/mesh/last-reply');
const { createWatchdog } = require('../server/mesh-watchdog');

describe('background task waiting, liveness hang probe, and local mesh_run tracking', () => {
  it('pet/headless session state tracks bgWaiting on Stop(fullyIdle:false) and clears on next turn or final done', () => {
    const sess = createSessions();
    sess.event('idle', { session: 'agy:1', forceIdle: true, bgWaiting: true, eventAt: 1000, text: '等待后台任务/子智能体完成…' });
    assert.equal(sess.map.get('agy:1').state, 'idle');
    assert.equal(sess.map.get('agy:1').bgWaiting, true);

    // Next turn clears bgWaiting
    sess.event('thinking', { session: 'agy:1', eventAt: 2000, text: '思考中...' });
    assert.equal(sess.map.get('agy:1').bgWaiting, false);

    // Final Stop(done) keeps bgWaiting false
    sess.event('done', { session: 'agy:1', eventAt: 3000, text: '完成了' });
    assert.equal(sess.map.get('agy:1').bgWaiting, false);
  });

  it('bg-liveness filters out persistent MCP server subtrees while detecting real child workers & tracking CPU/log progress', () => {
    const procsMcpOnly = [
      { pid: 100, ppid: 1, name: 'claude.exe', cmd: 'claude.exe', cpuSec: 5.0 },
      { pid: 101, ppid: 100, name: 'node.exe', cmd: '"C:\\Program Files\\nodejs\\node.exe" D:\\ametyping\\tools\\ame-mesh.js mcp', cpuSec: 0.2 },
      { pid: 102, ppid: 101, name: 'conhost.exe', cmd: 'conhost.exe 0x4', cpuSec: 0 },
      { pid: 103, ppid: 100, name: 'node.exe', cmd: 'node D:\\ametyping\\remote\\mcp\\client.js memory', cpuSec: 0.1 },
      { pid: 104, ppid: 100, name: 'python.exe', cmd: 'notebooklm-mcp.exe', cpuSec: 0.4 },
    ];
    assert.deepEqual(findWorkerDescendants(100, indexProcesses(procsMcpOnly)), []);

    // Add a real background pytest worker + local __run_worker
    const procsWithWorker = [
      ...procsMcpOnly,
      { pid: 200, ppid: 100, name: 'cmd.exe', cmd: 'cmd.exe /c pytest tests/', cpuSec: 0.0 },
      { pid: 201, ppid: 200, name: 'python.exe', cmd: 'python -m pytest tests/test_fdtd_multigpu.py', cpuSec: 1.2 },
      { pid: 202, ppid: 101, name: 'node.exe', cmd: 'node D:\\ametyping\\tools\\ame-mesh.js __run_worker "{}"', cpuSec: 0.1 },
    ];
    // Note: 202 is under 101 (MCP), in practice __run_worker is detached (ppid=1 or independent), test direct child too:
    const procsDirectRun = [
      ...procsMcpOnly,
      { pid: 200, ppid: 100, name: 'cmd.exe', cmd: 'cmd.exe /c pytest tests/', cpuSec: 0.0 },
      { pid: 201, ppid: 200, name: 'python.exe', cmd: 'python -m pytest tests/test_fdtd_multigpu.py', cpuSec: 1.2 },
    ];
    const workers = findWorkerDescendants(100, indexProcesses(procsDirectRun));
    assert.deepEqual(workers.map((w) => w.pid), [201]);

    // Liveness tracking: advances on CPU delta or AGY task log growth, freezes when hung
    let clock = 10_000;
    let taskSig = '1:500:10000';
    let cpu = 1.0;
    const probe = createBgLiveness({
      platform: 'linux',
      now: () => clock,
      taskSigProvider: () => taskSig,
      snapshotProvider: () => [
        ...procsMcpOnly,
        { pid: 301, ppid: 100, name: 'python', cmd: 'python test.py', cpuSec: cpu },
      ],
    });
    probe.refreshSnapshotSync([
      ...procsMcpOnly,
      { pid: 301, ppid: 100, name: 'python', cmd: 'python test.py', cpuSec: cpu },
    ]);

    // t=10s: initial detection
    let r = probe.evaluate({ id: 's1', state: 'idle', pid: 100, petBgWaiting: false, agents: [] });
    assert.equal(r.bgWaiting, true);
    assert.equal(r.bgKind, 'child-proc');
    assert.equal(r.bgStartedAt, 10_000);
    assert.equal(r.bgActiveAt, 10_000);

    // t=40s: 0 CPU delta -> bgActiveAt stays at 10_000 (hang detectable!)
    clock = 40_000;
    r = probe.evaluate({ id: 's1', state: 'idle', pid: 100, petBgWaiting: false, agents: [] });
    assert.equal(r.bgActiveAt, 10_000);

    // t=70s: CPU increased by +2.5s -> bgActiveAt advances to 70_000!
    clock = 70_000;
    cpu = 3.5;
    probe.refreshSnapshotSync([
      ...procsMcpOnly,
      { pid: 301, ppid: 100, name: 'python', cmd: 'python test.py', cpuSec: cpu },
    ]);
    r = probe.evaluate({ id: 's1', state: 'idle', pid: 100, petBgWaiting: false, agents: [] });
    assert.equal(r.bgActiveAt, 70_000);

    // AGY task log growth advances bgActiveAt even without direct CLI child processes
    let agyR = probe.evaluate({ id: 'agy:11111111-2222-3333-4444-555555555555', state: 'idle', pid: 999, petBgWaiting: true, agents: [] });
    assert.equal(agyR.bgKind, 'agy-task');
    assert.equal(agyR.bgActiveAt, 70_000);
    clock = 100_000;
    agyR = probe.evaluate({ id: 'agy:11111111-2222-3333-4444-555555555555', state: 'idle', pid: 999, petBgWaiting: true, agents: [] });
    assert.equal(agyR.bgActiveAt, 70_000); // log unchanged
    clock = 130_000;
    taskSig = '1:2048:130000'; // log grew!
    agyR = probe.evaluate({ id: 'agy:11111111-2222-3333-4444-555555555555', state: 'idle', pid: 999, petBgWaiting: true, agents: [] });
    assert.equal(agyR.bgActiveAt, 130_000);
  });

  it('bg-runs tracks local mesh_run(resource="none") start/heartbeat/stop and auto-expires stale orphans', () => {
    let clock = 50_000;
    const proj = {
      id: 'proj_1',
      nodes: [{ id: 'node_w', machine: 'pc', sessionId: 'codex:w1', cwd: 'G:\\CEM\\work' }],
    };
    const bgRuns = createBgRuns({ data: { projects: [proj] } }, { staleMs: 60_000, now: () => clock });
    assert.equal(bgRuns.hasPending(proj, proj.nodes[0]), false);

    const st = bgRuns.handleRpc(
      { action: 'start', runId: 'lrun_1', label: 'pytest', cwd: 'G:\\CEM\\work' },
      { machineName: 'pc' }
    );
    assert.equal(st.ok, true);
    assert.equal(st.projectId, 'proj_1');
    assert.equal(st.nodeId, 'node_w');
    assert.equal(bgRuns.hasPending(proj, proj.nodes[0]), true);
    assert.equal(bgRuns.hasPending(proj, null), true);

    // Heartbeat keeps it alive past original stale window
    clock += 45_000;
    assert.equal(bgRuns.handleRpc({ action: 'heartbeat', runId: 'lrun_1' }).ok, true);
    clock += 30_000;
    assert.equal(bgRuns.hasPending(proj, proj.nodes[0]), true);

    // Exit event clears it immediately
    assert.equal(bgRuns.clearByEvent({ runId: 'lrun_1' }, 'pc'), true);
    assert.equal(bgRuns.hasPending(proj, proj.nodes[0]), false);

    // Orphan without heartbeat expires after staleMs
    bgRuns.handleRpc({ action: 'start', runId: 'lrun_2', projectId: 'proj_1', nodeId: 'node_w', label: 'orphan' });
    assert.equal(bgRuns.hasPending(proj, proj.nodes[0]), true);
    clock += 61_000;
    assert.equal(bgRuns.hasPending(proj, proj.nodes[0]), false);
  });

  it('looksLikeWaitingReply catches background test waiting replies (#374) without delaying human/master questions', () => {
    const floor374 = '已修复共形 TEM 端口窗口上缘样板切片与记录面投影的 float32 求和一致口径，重新运行全套 test_fdtd_multigpu.py 单测，等待完成通知。';
    assert.equal(looksLikeWaitingReply(floor374), true);
    assert.equal(looksLikeWaitingReply('test_fdtd_multigpu.py 已推进到第 5 项单测，继续等待剩余两项跑完后统一核查断言细节。'), true);

    // Waiting on Master / user decision must NOT be deferred!
    assert.equal(looksLikeWaitingReply('已完成两种边界方案对比，现在等待主控裁定采用哪一种参数。'), false);
    assert.equal(looksLikeWaitingReply('修改方案已整理完毕，等你确认后我再开始改代码。'), false);
    assert.equal(looksLikeWaitingReply('单测全部通过，结果已保存为 npz。'), false);
  });

  it('watchdog suppresses W1 forward while bgWaiting is healthy, wakes worker on 10m hang, and escalates to Master if unresponsive', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wd-bg-'));
    try {
      let clock = 1_000_000;
      const agentSends = [];
      const masterDeliveries = [];
      const events = [];
      let idleReplyCalls = 0;

      const master = { id: 'node_m', role: 'master', alias: '主控', machine: 'pc', sessionId: 'm1', reviewStatus: 'running' };
      const worker = { id: 'node_w', role: 'worker', alias: 'fdtd-mgpu', machine: 'pc', sessionId: 'agy:w1', reviewStatus: 'running' };
      const proj = { id: 'proj_vvd', name: 'VVD', status: 'active', nodes: [master, worker], tasks: [{ id: 't1', status: 'in_progress', ownerNodeId: 'node_w' }] };

      const liveSessions = new Map([
        ['m1', { online: true, state: 'idle', asking: false, steps: 1, via: 'terminal' }],
        ['agy:w1', { online: true, state: 'idle', asking: false, bgWaiting: true, bgKind: 'agy-task', bgStartedAt: clock, bgActiveAt: clock, steps: 5, via: 'terminal', lastAct: '等待后台任务/子智能体完成…' }],
      ]);

      const wd = createWatchdog({
        dataDir: tmpDir,
        now: () => clock,
        startupGraceMs: 0,
        reconnectGraceMs: 0,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc', { online: true }]]),
        liveSessionOf: (_m, sid) => liveSessions.get(sid) || null,
        sendToAgent: async (_m, payload) => { agentSends.push(payload); return { ok: true }; },
        deliverToNode: async (_p, target, text) => { masterDeliveries.push({ to: target.id, text }); return { ok: true, delivered: true }; },
        recordEvent: (_p, e) => events.push(e),
        onIdleReply: async () => { idleReplyCalls++; return { ok: true, seq: 999 }; },
      });
      wd.updateConfig({ idleNudgeMin: 3, idleAlertMin: 5, bgHangMin: 10, bgMaxMin: 30, swarmStallMin: 5 });

      // Initial tick at t=0
      wd.tick();
      assert.equal(idleReplyCalls, 0);

      // t=4m, 8m, 14m with healthy advancing bgActiveAt -> ZERO W1 forwards, ZERO nudges, ZERO W8 stall!
      for (const addMin of [4, 4, 6]) {
        clock += addMin * 60e3;
        liveSessions.get('agy:w1').bgActiveAt = clock - 20e3; // active 20s ago
        wd.tick();
      }
      assert.equal(idleReplyCalls, 0);
      assert.equal(agentSends.length, 0);
      assert.equal(events.filter((e) => e.kind === 'W8_SWARM_STALL').length, 0);

      // Now simulate a hang: bgActiveAt freezes for 10 full minutes
      const frozenAt = liveSessions.get('agy:w1').bgActiveAt;
      clock = frozenAt + 10 * 60e3 + 1000;
      wd.tick();
      await new Promise((r) => setTimeout(r, 10));

      // Stage 1: Woke worker first, did NOT auto-forward or bother Master yet
      assert.equal(idleReplyCalls, 0);
      assert.equal(agentSends.length, 1);
      assert.match(agentSends[0].text, /无 CPU 与日志进展/);
      assert.equal(events.some((e) => e.kind === 'W1_BG_CHECK'), true);
      assert.equal(masterDeliveries.length, 0);

      // Stage 2: 5 min later worker still has 0 new steps and 0 posts -> escalates to Master!
      clock += 5 * 60e3 + 1000;
      wd.tick();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(events.some((e) => e.kind === 'W1_BG_HANG'), true);
      assert.equal(masterDeliveries.length, 1);
      assert.equal(masterDeliveries[0].to, 'node_m');
      assert.match(masterDeliveries[0].text, /W1_BG_HANG/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('watchdog defers W1 auto-forward by one cycle when onIdleReply reports a waiting-phrase reply', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wd-defer-'));
    try {
      let clock = 2_000_000;
      const replyOptsSeen = [];
      const events = [];
      const master = { id: 'node_m', role: 'master', machine: 'pc', sessionId: 'm1', reviewStatus: 'running' };
      const worker = { id: 'node_w', role: 'worker', machine: 'pc', sessionId: 'w1', reviewStatus: 'running' };
      const proj = { id: 'proj_1', name: 'P', status: 'active', nodes: [master, worker] };
      const liveSessions = new Map([
        ['m1', { online: true, state: 'idle', asking: false, via: 'terminal' }],
        ['w1', { online: true, state: 'idle', asking: false, bgWaiting: false, via: 'terminal' }],
      ]);

      const wd = createWatchdog({
        dataDir: tmpDir,
        now: () => clock,
        startupGraceMs: 0,
        reconnectGraceMs: 0,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc', { online: true }]]),
        liveSessionOf: (_m, sid) => liveSessions.get(sid) || null,
        recordEvent: (_p, e) => events.push(e),
        onIdleReply: async (_p, _n, opts) => {
          replyOptsSeen.push(opts);
          if (opts && opts.allowWaitingDefer) return { ok: false, deferred: true, why: 'waiting-phrase' };
          return { ok: true, seq: 380 };
        },
      });
      wd.updateConfig({ idleNudgeMin: 3, idleAlertMin: 10 });

      wd.tick();
      // First 3 min mark -> deferred quietly, no W1_FORWARD yet
      clock += 3 * 60e3 + 1000;
      wd.tick();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(replyOptsSeen.length, 1);
      assert.equal(replyOptsSeen[0].allowWaitingDefer, true);
      assert.equal(events.some((e) => e.kind === 'W1_FORWARD'), false);

      // Still sitting idle 3 min later -> second check sets allowWaitingDefer: false and forwards normally
      clock += 3 * 60e3 + 1000;
      wd.tick();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(replyOptsSeen.length, 2);
      assert.equal(replyOptsSeen[1].allowWaitingDefer, false);
      assert.equal(events.some((e) => e.kind === 'W1_FORWARD'), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
