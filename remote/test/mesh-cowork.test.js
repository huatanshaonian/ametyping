'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');
const { createWatchdog } = require('../server/mesh-watchdog');
const { createLastReply } = require('../server/mesh/last-reply');
const { createPetClient } = require('../agent/pet-client');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('mesh cowork mode', () => {
  let dir;
  let mesh;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cowork-'));
  });

  afterEach(() => {
    try { mesh && mesh.watchdog.stop(); } catch {}
    mesh = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setupMesh({ launchHandler } = {}) {
    const dispatched = [];
    const machines = new Map([['pc-a', {
      name: 'pc-a',
      online: true,
      control: true,
      files: true,
      mcpStatus: { clients: [{ id: 'codex', present: true }, { id: 'claude', present: true }, { id: 'agy', present: true }] },
      sessions: new Map([
        ['agy:host1', { id: 'agy:host1', state: 'idle', lines: [], perms: [], online: true }],
      ]),
    }]]);
    const accounts = [{ provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100, display: '90%' }] }];
    mesh = createMesh({
      dataDir: dir,
      machines,
      getMagpie: () => ({ status: () => ({ accounts }) }),
      dispatchControl: async (machine, payload) => {
        dispatched.push({ machine, payload });
        if (payload.t === 'launch' && typeof launchHandler === 'function') {
          return launchHandler(machine, payload);
        }
        if (payload.t === 'launch') {
          return {
            ok: true,
            ...(payload.workspaceMode === 'worktree'
              ? {
                  worktreePath: path.join(payload.cwd, '.ame-worktrees', payload.worktreeAlias || 'peer-wt'),
                  worktreeBranch: payload.worktreeBranch || 'mesh/peer-wt',
                  worktreeParentRepo: payload.cwd,
                }
              : {}),
          };
        }
        if (payload.t === 'mesh-close-node') return { ok: true, closed: true };
        return { ok: true };
      },
    });
    mesh.modelRouter.savePools({
      'fast-coder': [{ harness: 'codex', model: 'gpt-6.1-terra' }, { harness: 'claude', model: 'sonnet', magpieProvider: 'claude' }],
    });
    return { dispatched, machines };
  }

  it('spawns a cowork project with peer default, auto-worktree, strictMaster=false and no unboundMasterWarning', async () => {
    const { dispatched } = setupMesh();
    const parent = mesh.saveProject({ name: 'BigRepo', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    assert.equal(parent.mode, 'team');

    const sp = await mesh.spawnWorker({
      mode: 'cowork',
      fromMachine: 'pc-a',
      fromSessionId: 'agy:host1',
      callerCwd: 'D:\\repo',
      machine: 'pc-a',
      cwd: 'D:\\repo',
      pool: 'fast-coder',
      alias: 'buddy-a',
      goal: '并行排查并修复前端状态同步',
      prompt: '请先看 remote/public/js/apps/projects.js',
    });
    assert.equal(sp.ok, true);
    assert.equal(sp.warning, undefined);
    assert.equal(sp.project.mode, 'cowork');
    assert.equal(sp.project.parentId, parent.id);
    assert.equal(sp.project.strictMaster, false, 'cowork under parent must NOT lock initiator with strictMaster');

    const host = sp.project.nodes.find((n) => n.sessionId === 'agy:host1');
    assert.ok(host);
    assert.equal(host.role, 'peer', 'cowork must NEVER create a master node');
    assert.equal(sp.project.nodes.some((n) => n.role === 'master'), false);
    assert.deepEqual(sp.project.tracks, [], 'cowork without tasks must not synthesize a master main track');
    assert.equal(sp.node.role, 'peer');
    assert.equal(sp.node.workspaceMode, 'worktree');
    assert.ok(sp.node.worktreeBranch);
    assert.ok(sp.project.edges.some((e) => e.from === host.id && e.to === sp.node.id && e.type === 'cowork'));

    // Another unrelated session inspecting mesh_status (even with bindMaster: true) must NEVER be bound into cowork
    const outsider = mesh.scopedViewFor({ projectId: sp.project.id, machine: 'pc-a', sessionId: 'agy:stranger', bindMaster: true });
    assert.equal(outsider.ok, true);
    assert.equal(outsider.self, null);
    assert.equal(outsider.masterBound, undefined);
    assert.equal(mesh.getProject(sp.project.id).nodes.some((n) => n.sessionId === 'agy:stranger'), false);

    // Cowork blackboard skips Team status-tag state machine ([blocked]/[done]) and HANDIN_HINT
    const postBlocked = await mesh.postBoard({ projectId: sp.project.id, fromNodeId: host.id, fromMachine: 'pc-a', text: '[blocked] 卡在接口确认' });
    assert.equal(postBlocked.ok, true);
    assert.equal(postBlocked.status, undefined);
    assert.equal(mesh.getProject(sp.project.id).nodes.find((n) => n.id === host.id).reviewStatus, 'running');
    const postDone = await mesh.postBoard({ projectId: sp.project.id, fromNodeId: host.id, fromMachine: 'pc-a', text: '[done] 搞定了' });
    assert.equal(postDone.ok, true);
    assert.equal(postDone.notice, undefined);

    // A second peer can join the cowork room without existingMaster conflict and can complete the project
    const sp2 = await mesh.spawnWorker({
      projectId: sp.project.id,
      fromMachine: 'pc-a',
      fromSessionId: 'codex:peer2',
      callerCwd: 'D:\\repo',
      machine: 'pc-a',
      cwd: 'D:\\repo',
      pool: 'fast-coder',
      alias: 'buddy-b',
      goal: '一起排查',
      prompt: '查日志',
    });
    assert.equal(sp2.ok, true);
    assert.equal(sp2.project.nodes.filter((n) => n.role === 'master').length, 0);
    const peer2 = sp2.project.nodes.find((n) => n.sessionId === 'codex:peer2');
    assert.ok(peer2 && peer2.role === 'peer');

    let peer2Complete = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'r-comp1', op: 'trigger', action: 'project_complete',
      projectId: sp.project.id, fromNodeId: peer2.id, sessionId: 'codex:peer2', summary: 'peer2 已完成',
    }, { send: (s) => { peer2Complete = JSON.parse(s); } });
    assert.equal(peer2Complete && peer2Complete.ok, true);
    assert.equal(peer2Complete.pending, true, 'must wait for initiator host consensus before closing cowork');
    assert.ok(peer2Complete.waitingOn.some((w) => w.id === host.id));
    assert.equal(mesh.getProject(sp.project.id).status, 'active');

    let hostComplete = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'r-comp2', op: 'trigger', action: 'project_complete',
      projectId: sp.project.id, fromNodeId: host.id, sessionId: 'agy:host1', summary: '全部完成',
    }, { send: (s) => { hostComplete = JSON.parse(s); } });
    assert.equal(hostComplete && hostComplete.ok, true);
    assert.equal(hostComplete.completed, true);
    assert.equal(mesh.getProject(sp.project.id).status, 'completed');
    // Spawned buddies archived; user-opened initiator & peer2 preserved
    assert.equal(hostComplete.closedNodes.length, 2);
    assert.equal(hostComplete.preservedNodes.length, 2);
    assert.equal(mesh.getProject(sp.project.id).nodes.find((n) => n.id === sp.node.id).archived, true);
    assert.equal(mesh.getProject(sp.project.id).nodes.find((n) => n.id === host.id).archived, false);

    const launch = dispatched.find((x) => x.payload.t === 'launch');
    assert.ok(launch);
    assert.equal(launch.payload.workspaceMode, 'worktree');
    assert.equal(launch.payload.worktreeFallback, true);
    assert.match(launch.payload.prompt, /AmeMesh 轻量协同会话 \(Cowork\)/);
    assert.match(launch.payload.prompt, /无需调 mesh_report 交卷/);
    assert.doesNotMatch(launch.payload.prompt, /等待主控会话 Review/);
  });

  it('auto-falls back to inherit when cowork target is non-Git, and respects explicit workspaceMode', async () => {
    const { dispatched } = setupMesh({
      launchHandler: (_m, payload) => {
        if (payload.worktreeFallback) {
          return { ok: true, worktreeFallback: true, worktreeFallbackReason: '目标目录不是 Git 仓库，无法创建 worktree' };
        }
        return { ok: true };
      },
    });
    const sp = await mesh.spawnWorker({
      mode: 'cowork',
      machine: 'pc-a',
      cwd: 'D:\\docs-only',
      pool: 'fast-coder',
      alias: 'buddy-doc',
      goal: '整理文档',
      prompt: '一起梳理文档',
    });
    assert.equal(sp.ok, true);
    assert.equal(sp.warning, undefined);
    assert.equal(sp.worktreeFallback, true);
    assert.equal(sp.node.workspaceMode, 'inherit');
    assert.match(sp.msg, /非 Git 仓库/);

    const spInherit = await mesh.spawnWorker({
      projectId: sp.project.id,
      machine: 'pc-a',
      cwd: 'D:\\docs-only',
      pool: 'fast-coder',
      workspaceMode: 'inherit',
      alias: 'buddy-read',
      goal: '共用目录',
      prompt: '只读查日志',
    });
    assert.equal(spInherit.ok, true);
    const launchInherit = dispatched.filter((x) => x.payload.t === 'launch')[1];
    assert.equal(launchInherit.payload.workspaceMode, undefined);
    assert.equal(launchInherit.payload.worktreeFallback, undefined);
  });

  it('pet-client gracefully falls back on non-Git dir only when worktreeFallback=true', async () => {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-nongit-'));
    try {
      const launched = [];
      const http = require('http');
      const fakePet = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          launched.push(JSON.parse(body || '{}'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, pid: 12345 }));
        });
      });
      await new Promise((r) => fakePet.listen(0, '127.0.0.1', r));
      const petPort = fakePet.address().port;
      const tokenFile = path.join(nonGitDir, 'pet.token');
      fs.writeFileSync(tokenFile, 'test-token', 'utf8');
      try {
        const client = createPetClient({
          controlEnabled: true,
          petPort,
          petTokenFile: tokenFile,
          browse: { enabled: true, folder: async (p) => p },
          sessionFile: () => null,
          sendJSON: () => {},
          isOnline: () => true,
          onAfterControl: () => {},
        });
        const strictRes = await client.control({ t: 'launch', cwd: nonGitDir, prompt: 'hi', tool: 'claude', workspaceMode: 'worktree' });
        assert.equal(strictRes.ok, false);
        assert.match(strictRes.msg, /不是 Git 仓库/);

        const autoRes = await client.control({ t: 'launch', cwd: nonGitDir, prompt: 'hi', tool: 'claude', workspaceMode: 'worktree', worktreeFallback: true });
        assert.equal(autoRes.ok, true);
        assert.equal(autoRes.worktreeFallback, true);
        assert.equal(launched.length, 1);
        assert.equal(launched[0].cwd, nonGitDir);
      } finally {
        fakePet.close();
      }
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it('allows peer nodes in cowork projects to archive/unarchive each other and auto-archive on window exit', async () => {
    const { machines } = setupMesh();
    const proj = mesh.saveProject({ name: 'PeerOps', mode: 'cowork', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    const p1 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'codex:p1', role: 'peer', alias: 'peer1', tool: 'codex', cwd: 'D:\\repo' }).node;
    const p2 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'claude:p2', role: 'peer', alias: 'peer2', tool: 'claude', cwd: 'D:\\repo' }).node;

    const arch = await mesh.reviewNode({ projectId: proj.id, nodeId: p2.id, action: 'archive', fromNodeId: p1.id, _origin: 'rpc', closeTerminal: false });
    assert.equal(arch.ok, true);
    assert.equal(mesh.getProject(proj.id).nodes.find((n) => n.id === p2.id).archived, true);

    // peer1 can auto-unarchive peer2 via mesh_send without being master
    const sendRes = await mesh.sendMessage({ projectId: proj.id, fromNodeId: p1.id, toNodeId: p2.id, text: '回来一起看个问题' });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.unarchived, true);
    assert.equal(mesh.getProject(proj.id).nodes.find((n) => n.id === p2.id).archived, false);

    // Transient onMachineState empty/ended frame must NOT immediately auto-archive (prevents restart wipes)
    machines.get('pc-a').sessions.set('codex:p1', { id: 'codex:p1', state: 'idle', cwd: 'D:\\repo' });
    mesh.onMachineState('pc-a', [{ id: 'codex:p1', state: 'idle', cwd: 'D:\\repo' }]);
    assert.equal(mesh.getProject(proj.id).nodes.find((n) => n.id === p1.id).archived, false);

    machines.get('pc-a').sessions.set('codex:p1', { id: 'codex:p1', state: 'ended', cwd: 'D:\\repo' });
    mesh.onMachineState('pc-a', [{ id: 'codex:p1', state: 'ended', cwd: 'D:\\repo' }]);
    assert.equal(mesh.getProject(proj.id).nodes.find((n) => n.id === p1.id).archived, false, 'single-frame ended must wait for watchdog grace');
  });

  it('watchdog in cowork mode: keeps W1_FORWARD and W7, skips W1_NUDGE/W1_IDLE/W3/W8, auto-archives on W5', async () => {
    let curTime = 1000000;
    const sent = [];
    const notices = [];
    const posts = [];
    let forwardReplyResult = { ok: false, why: 'too-short' };

    const proj = {
      id: 'proj_cw',
      name: 'CoworkWD',
      mode: 'cowork',
      status: 'active',
      nodes: [
        { id: 'node_host', machine: 'pc-a', sessionId: 'agy:host', role: 'master', alias: '发起会话', reviewStatus: 'running' },
        { id: 'node_peer', machine: 'pc-a', sessionId: 'codex:peer', role: 'peer', alias: '搭档A', reviewStatus: 'running', lastMentionedSeq: 0, lastMentionedAt: 0, lastPostSeq: 0 },
      ],
      tasks: [{ id: 'T1', title: 'open task', status: 'in_progress' }],
      events: [],
      timers: [],
    };
    const live = new Map([
      ['pc-a|agy:host', { online: true, state: 'idle', asking: false, lastAct: '' }],
      ['pc-a|codex:peer', { online: true, state: 'working', asking: false, lastAct: '' }],
    ]);

    const wd = createWatchdog({
      dataDir: dir,
      getProjects: () => [proj],
      getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
      liveSessionOf: (m, sid) => live.get(`${m}|${sid}`) || null,
      sendToAgent: (m, p) => { sent.push({ m, p }); return Promise.resolve({ ok: true }); },
      deliverToNode: () => {},
      postBoard: (p) => { posts.push(p); return Promise.resolve({ ok: true, entry: { seq: posts.length } }); },
      notify: (n) => notices.push(n),
      recordEvent: (p, ev) => p.events.push(ev),
      save: () => {},
      now: () => curTime,
      startupGraceMs: 0,
      reconnectGraceMs: 0,
      onIdleReply: async () => forwardReplyResult,
    });
    wd.updateConfig({ idleNudgeMin: 2, idleAlertMin: 3, silentAlertMin: 5, mentionTimeoutMin: 2, swarmStallMin: 2, exitConfirmSec: 0 });

    // 1) W3 skipped while peer works for 10 min (> silentAlertMin=5)
    wd.tick();
    curTime += 10 * 60e3;
    wd.tick();
    assert.equal(proj.events.some((e) => e.kind === 'W3_SILENT'), false);

    // 2) Transition to idle with nothing worth forwarding: NO W1_NUDGE, NO W1_IDLE, NO W8
    live.set('pc-a|codex:peer', { online: true, state: 'idle', asking: false, lastAct: '' });
    wd.tick();
    curTime += 10 * 60e3;
    wd.tick();
    await sleep(20);
    assert.equal(sent.some((x) => String(x.p.text || '').includes('W1') || String(x.p.text || '').includes('mesh_report')), false);
    assert.equal(proj.events.some((e) => e.kind === 'W1_NUDGE' || e.kind === 'W1_IDLE' || e.kind === 'W8_SWARM_STALL'), false);

    // 3) New work round -> idle with substantive last reply -> W1_FORWARD DOES fire
    live.set('pc-a|codex:peer', { online: true, state: 'working', asking: false, lastAct: '' });
    wd.tick();
    curTime += 60e3;
    forwardReplyResult = { ok: true, seq: 12 };
    live.set('pc-a|codex:peer', { online: true, state: 'idle', asking: false, lastAct: '' });
    wd.tick();
    curTime += 3 * 60e3;
    wd.tick();
    await sleep(20);
    assert.equal(proj.events.some((e) => e.kind === 'W1_FORWARD'), true);

    // 4) W7 mention nudge STILL fires when mentioned and idle past mentionTimeoutMin
    proj.nodes[1].lastMentionedSeq = 20;
    proj.nodes[1].lastMentionedAt = curTime;
    curTime += 3 * 60e3;
    wd.tick();
    assert.equal(proj.events.some((e) => e.kind === 'W7_NUDGE'), true);
    assert.equal(sent.some((x) => String(x.p.text || '').includes('Watchdog 催醒')), true);

    // 5) W5 session ended -> auto-archived, no relaunch / W5_EXIT
    live.set('pc-a|codex:peer', { online: true, state: 'ended', asking: false, lastAct: '' });
    curTime += 60e3;
    wd.tick();
    assert.equal(proj.nodes[1].archived, true);
    assert.equal(proj.events.some((e) => e.kind === 'COWORK_AUTO_ARCHIVE'), true);
    assert.equal(proj.events.some((e) => e.kind === 'W5_RESTARTED' || e.kind === 'W5_EXIT'), false);
  });

  it('cowork last-reply forwards one-way to lastSpokeByNodeId in a 3-peer room without ping-pong, and initiator fast-closes idle buddies', async () => {
    const { machines } = setupMesh();
    const proj = mesh.saveProject({ name: 'ThreePeers', mode: 'cowork', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    const p1 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'agy:p1', role: 'peer', spawned: false, alias: 'peer1', cwd: 'D:\\repo' }).node;
    const p2 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'claude:p2', role: 'peer', spawned: true, alias: 'peer2', cwd: 'D:\\repo' }).node;
    const p3 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'codex:p3', role: 'peer', spawned: false, alias: 'peer3', cwd: 'D:\\repo' }).node;

    // peer3 asks peer2 -> peer2.lastSpokeByNodeId becomes peer3.id
    await mesh.sendMessage({ projectId: proj.id, fromNodeId: p3.id, toNodeId: p2.id, text: '帮我测一下 CPU 吞吐' });
    const liveProj = mesh.getProject(proj.id);
    assert.equal(liveProj.nodes.find((n) => n.id === p2.id).lastSpokeByNodeId, p3.id);

    const posted = [];
    const transcriptBuf = Buffer.from([
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'run bench' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '测试已完成：16 核吞吐达到 128 Mcells·step/s，与 slice 对拍残差 1.2e-7。' }] } }),
    ].join('\n') + '\n', 'utf8');
    const fakeVault = {
      list: ({ machine, session }) => (machine === 'pc-a' && (session === 'p2' || session === 'claude:p2')
        ? [{ machine: 'pc-a', key: 'k1', generation: 1, kind: 'native', provider: 'claude', bytes: transcriptBuf.length, updated: Date.now() }]
        : []),
      data: function* () { yield transcriptBuf; },
    };
    const lr = createLastReply({
      getVault: () => fakeVault,
      postBoard: async (d) => {
        posted.push(d);
        return mesh.postBoard(d);
      },
      save: () => {},
    });

    const pRef = { ...liveProj, nodes: liveProj.nodes.map((n) => ({ ...n })) };
    const n2 = pRef.nodes.find((n) => n.id === p2.id);
    const n3 = pRef.nodes.find((n) => n.id === p3.id);

    // peer2 silent stop -> forwards specifically to @peer3 (NOT @peer1!), clears peer2.lastSpokeByNodeId
    const fwd = await lr.forwardLastReply(pRef, n2, { syncWaitMs: 10 });
    assert.equal(fwd.ok, true);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].autoForward, true);
    assert.match(posted[0].text, /^@peer3 \[自动转交\]/);
    assert.equal(n2.lastSpokeByNodeId, '');
    // Recipient peer3 did NOT get lastSpokeByNodeId set by autoForward -> stopping afterward causes zero ping-pong
    assert.equal(n3.lastSpokeByNodeId || '', '');
    const noLoop = await lr.forwardLastReply(pRef, n3, { syncWaitMs: 10 });
    assert.equal(noLoop.ok, false);
    assert.equal(noLoop.why, 'no-pending-peer');

    // Initiator fast-close: when spawned buddy is thinking -> pending; when buddy becomes idle -> closes cleanly
    machines.get('pc-a').sessions.set('claude:p2', { id: 'claude:p2', state: 'thinking', cwd: 'D:\\repo' });
    const cw2 = mesh.saveProject({ name: 'FastClose', mode: 'cowork', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    const initN = mesh.upsertNode(cw2.id, { machine: 'pc-a', sessionId: 'agy:init', role: 'peer', spawned: false, alias: 'init', cwd: 'D:\\repo' }).node;
    const budN = mesh.upsertNode(cw2.id, { machine: 'pc-a', sessionId: 'claude:p2', role: 'peer', spawned: true, alias: 'bud', cwd: 'D:\\repo' }).node;
    let rBusy = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'r-busy', op: 'trigger', action: 'project_complete',
      projectId: cw2.id, fromNodeId: initN.id, sessionId: 'agy:init',
    }, { send: (s) => { rBusy = JSON.parse(s); } });
    assert.equal(rBusy.ok, true);
    assert.equal(rBusy.pending, true, 'must not force-close while spawned buddy is still thinking');

    machines.get('pc-a').sessions.set('claude:p2', { id: 'claude:p2', state: 'idle', cwd: 'D:\\repo' });
    let rIdle = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'r-idle', op: 'trigger', action: 'project_complete',
      projectId: cw2.id, fromNodeId: initN.id, sessionId: 'agy:init',
    }, { send: (s) => { rIdle = JSON.parse(s); } });
    assert.equal(rIdle.ok, true);
    assert.equal(rIdle.completed, true);
    assert.equal(rIdle.closedNodes.length, 1);
    assert.equal(rIdle.closedNodes[0].id, budN.id);
    assert.equal(rIdle.preservedNodes.length, 1);
    assert.equal(rIdle.preservedNodes[0].id, initN.id);
  });

  it('cowork allows spawning in new folders without workspace fence lock, files.js allows .ame-worktrees under hideDot, and headless agy detects file-token hint', async () => {
    const { createFiles } = require('../agent/files');
    const { needsFileTokenHint } = require('../../headless/agy');
    setupMesh();

    // 1) Cowork project with an existing auto-recorded path still allows spawning peers on new paths/machines
    const sp1 = await mesh.spawnWorker({
      mode: 'cowork',
      fromMachine: 'pc-a',
      fromSessionId: 'claude:init-ws',
      callerCwd: 'D:\\repo-a',
      machine: 'pc-a',
      cwd: 'D:\\repo-a',
      pool: 'fast-coder',
      alias: 'p-a',
      goal: 'g1',
      prompt: 'p1',
    });
    assert.equal(sp1.ok, true);
    assert.equal(sp1.project.workspacesLocked, false);

    const sp2 = await mesh.spawnWorker({
      projectId: sp1.project.id,
      fromMachine: 'pc-a',
      fromSessionId: 'claude:init-ws',
      callerCwd: 'D:\\repo-a',
      machine: 'pc-a',
      cwd: 'D:\\repo-b-brand-new',
      pool: 'fast-coder',
      alias: 'p-b',
      goal: 'g2',
      prompt: 'p2',
    });
    assert.equal(sp2.ok, true, 'unlocked cowork must allow spawning in new directories');
    assert.ok(sp2.project.workspaces.some((w) => w.path === 'D:\\repo-b-brand-new'));

    // 2) Calling configureWorkspaces as a cowork peer succeeds and stays unlocked unless lock:true
    const wsRes = mesh.configureWorkspaces({
      projectId: sp1.project.id,
      fromMachine: 'pc-a',
      fromSessionId: 'claude:init-ws',
      workspaces: [
        { machine: 'pc-a', path: 'D:\\repo-a', mode: 'rw' },
        { machine: 'pc-a', path: 'D:\\repo-ro', mode: 'ro' },
      ],
    });
    assert.equal(wsRes.ok, true);
    assert.equal(wsRes.workspacesLocked, false, 'cowork mesh_workspace must NOT auto-lock by default');

    // Explicit ro path is still honored
    const spRo = await mesh.spawnWorker({
      projectId: sp1.project.id,
      fromMachine: 'pc-a',
      fromSessionId: 'claude:init-ws',
      machine: 'pc-a',
      cwd: 'D:\\repo-ro',
      pool: 'fast-coder',
      alias: 'p-ro',
      goal: 'g3',
      prompt: 'p3',
    });
    assert.equal(spRo.ok, false);
    assert.match(spRo.msg, /只读/);

    // 3) files.js allows .ame-worktrees under hideDot:true while keeping .ssh/.claude/.env protected
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-hidedot-'));
    try {
      const wtDir = path.join(fakeHome, 'CEM_1', 'repo', '.ame-worktrees', 'mom-ant-1');
      const sshDir = path.join(fakeHome, '.ssh');
      fs.mkdirSync(wtDir, { recursive: true });
      fs.mkdirSync(sshDir, { recursive: true });
      fs.writeFileSync(path.join(wtDir, 'ok.txt'), 'hello');
      fs.writeFileSync(path.join(wtDir, '.env'), 'SECRET=1');
      fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'KEY');

      const browse = createFiles({ roots: [{ path: fakeHome, hideDot: true }] });
      const resolvedWt = await browse.folder(wtDir);
      assert.equal(resolvedWt, fs.realpathSync(wtDir));
      await assert.rejects(() => browse.folder(sshDir), /受保护/);
      await assert.rejects(() => browse.open(path.join(wtDir, '.env')), /受保护/);

      // 4) headless/agy needsFileTokenHint only activates on headless Linux when oauth token file exists
      assert.equal(needsFileTokenHint({}, { platform: 'linux', home: fakeHome }), false);
      const tokDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
      fs.mkdirSync(tokDir, { recursive: true });
      fs.writeFileSync(path.join(tokDir, 'antigravity-oauth-token-unified'), 'tok');
      assert.equal(needsFileTokenHint({}, { platform: 'linux', home: fakeHome }), true);
      assert.equal(needsFileTokenHint({ SSH_CONNECTION: '1 2 3 4' }, { platform: 'linux', home: fakeHome }), false);
      assert.equal(needsFileTokenHint({ DISPLAY: ':0' }, { platform: 'linux', home: fakeHome }), false);
      assert.equal(needsFileTokenHint({}, { platform: 'win32', home: fakeHome }), false);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('hardens cowork: initiator-only close, completed/archived post warnings, projectName conflict guard, and watchdog grace/timer/waiting-idle protection', async () => {
    setupMesh();
    // 1) Spawned buddy cannot unilaterally close an initiator-owned cowork project (even if initiator is archived/offline)
    const sp = await mesh.spawnWorker({
      mode: 'cowork',
      projectName: '曙光 CST 复现',
      fromMachine: 'pc-a',
      fromSessionId: 'claude:plasma-1',
      callerCwd: 'D:\\cst',
      machine: 'pc-a',
      cwd: 'D:\\cst',
      pool: 'fast-coder',
      alias: 'buddy-1',
      goal: 'run cst',
      prompt: 'go',
    });
    assert.equal(sp.ok, true);
    const initNode = sp.project.nodes.find((n) => n.sessionId === 'claude:plasma-1');
    assert.equal(initNode.spawned, false);
    assert.equal(sp.node.spawned, true);

    // Passing a different projectName without projectId while bound to an active project is explicitly rejected
    const conflict = await mesh.spawnWorker({
      mode: 'cowork',
      projectName: 'MoM 天线模式完善 12-27',
      fromMachine: 'pc-a',
      fromSessionId: 'claude:plasma-1',
      callerCwd: 'D:\\cst',
      machine: 'pc-a',
      cwd: 'D:\\mom',
      pool: 'fast-coder',
      alias: 'mom-vvd',
      goal: 'mom',
      prompt: 'mom',
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.projectConflict, true);
    assert.match(conflict.msg, /防止两件无关事项混入同一黑板/);

    // Spawned buddy calling project_complete only proposes to initiator (never closes directly)
    let budComp = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'rc-bud', op: 'trigger', action: 'project_complete',
      projectId: sp.project.id, fromNodeId: sp.node.id, summary: 'buddy done',
    }, { send: (s) => { budComp = JSON.parse(s); } });
    assert.equal(budComp.ok, true);
    assert.equal(budComp.pending, true);
    assert.equal(budComp.initiatorOnly, true);
    assert.equal(mesh.getProject(sp.project.id).status, 'active');

    // Archive buddy -> posting @buddy-1 in active project warns explicitly about skippedArchived
    await mesh.reviewNode({ projectId: sp.project.id, nodeId: sp.node.id, action: 'archive', closeTerminal: false, _origin: 'ui' });
    const warnPost = await mesh.postBoard({
      projectId: sp.project.id,
      fromNodeId: initNode.id,
      fromMachine: 'pc-a',
      text: '@buddy-1 还在吗？',
    });
    assert.equal(warnPost.ok, true);
    assert.equal(warnPost.deliveries.length, 0);
    assert.equal(warnPost.skippedArchived.length, 1);
    assert.match(warnPost.warning, /已归档，未收到本帖/);

    // Initiator closes project -> posting or sendMessage to completed project fails explicitly (no silent drop)
    let initComp = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'rc-init', op: 'trigger', action: 'project_complete',
      projectId: sp.project.id, fromNodeId: initNode.id, summary: 'all done',
    }, { send: (s) => { initComp = JSON.parse(s); } });
    assert.equal(initComp.completed, true);

    const postClosed = await mesh.postBoard({
      projectId: sp.project.id,
      fromNodeId: initNode.id,
      fromMachine: 'pc-a',
      text: '已结项后再发一条',
    });
    assert.equal(postClosed.ok, false);
    assert.equal(postClosed.completed, true);
    const sendClosed = await mesh.sendMessage({
      projectId: sp.project.id,
      fromNodeId: initNode.id,
      toNodeId: sp.node.id,
      text: '已结项后直发',
    });
    assert.equal(sendClosed.ok, false);
    assert.equal(sendClosed.completed, true);

    // 2) Watchdog hardening: respects startupGrace & exitConfirmSec, protects initiator (spawned:false) and timer/job nodes,
    //    and treats Claude's `waiting` (with asking:false) as idle so W1_FORWARD fires!
    let tNow = 5000000;
    let fwdCount = 0;
    const pWd = {
      id: 'proj_wd_hard',
      name: 'WDHard',
      mode: 'cowork',
      status: 'active',
      nodes: [
        { id: 'n_init', machine: 'pc-a', sessionId: 'claude:init', role: 'peer', spawned: false, alias: 'plasma', reviewStatus: 'running', discussSeenAlive: true },
        { id: 'n_timer', machine: 'pc-a', sessionId: 'agy:sugon', role: 'peer', spawned: true, alias: 'cst-sugon', reviewStatus: 'running', discussSeenAlive: true },
        { id: 'n_bud', machine: 'pc-a', sessionId: 'claude:bud', role: 'peer', spawned: true, alias: 'bud', reviewStatus: 'running', discussSeenAlive: true, lastPostAt: 0 },
      ],
      timers: [{ id: 'tm1', nodeId: 'n_timer', fireAt: tNow + 120e3 }],
      events: [],
    };
    const liveMap = new Map([
      ['pc-a|claude:init', { online: true, state: 'ended', asking: false }],
      ['pc-a|agy:sugon', { online: true, state: 'ended', asking: false }],
      ['pc-a|claude:bud', { online: true, state: 'working', asking: false }],
    ]);
    const wd = createWatchdog({
      dataDir: dir,
      getProjects: () => [pWd],
      getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
      liveSessionOf: (m, sid) => liveMap.get(`${m}|${sid}`) || null,
      recordEvent: (p, ev) => p.events.push(ev),
      save: () => {},
      now: () => tNow,
      startupGraceMs: 60e3,
      reconnectGraceMs: 30e3,
      onIdleReply: async () => { fwdCount += 1; return { ok: true, seq: 12 }; },
    });
    wd.updateConfig({ exitConfirmSec: 45, idleNudgeMin: 3 });

    // During startupGrace: NOBODY is archived
    wd.tick();
    assert.equal(pWd.nodes.some((n) => n.archived), false);

    // Past startupGrace + exitConfirmSec: initiator (spawned:false) and timer-holding node STILL protected!
    tNow += 120e3;
    wd.tick();
    assert.equal(pWd.nodes.find((n) => n.id === 'n_init').archived, undefined, 'initiator must never auto-archive');
    assert.equal(pWd.nodes.find((n) => n.id === 'n_timer').archived, undefined, 'node with active timer must not auto-archive');

    // Remove timer -> after exitConfirmSec, spawned buddy n_timer archives cleanly
    pWd.timers = [];
    wd.tick();
    assert.equal(pWd.nodes.find((n) => n.id === 'n_timer').archived, true);

    // Claude `waiting` with asking:false triggers W1_FORWARD after idleNudgeMin
    liveMap.set('pc-a|claude:bud', { online: true, state: 'waiting', asking: false });
    wd.tick();
    tNow += 4 * 60e3;
    wd.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fwdCount, 1, 'Claude waiting (asking=false) must be treated as idle for W1_FORWARD');
  });

  it('polish fixes: initiator force close, W3_SILENT clear on post, cowork W7/W1 hints, unarchive conflict & own-node resolveCaller', async () => {
    const { machines } = setupMesh();
    const sessMap = new Map([
      ['claude:init-f', { id: 'claude:init-f', state: 'idle', online: true }],
      ['claude:bud-f', { id: 'claude:bud-f', state: 'working', online: true }],
    ]);
    machines.get('pc-a').sessions = sessMap;

    // 1) Initiator force=true closes cowork room immediately even when a spawned buddy is working; buddy force=true stays blocked
    const sp = await mesh.spawnWorker({
      mode: 'cowork',
      projectName: '强制解散测试',
      fromMachine: 'pc-a',
      fromSessionId: 'claude:init-f',
      callerCwd: 'D:\\f',
      machine: 'pc-a',
      cwd: 'D:\\f',
      tool: 'claude',
      alias: 'bud-f',
      prompt: 'work',
    });
    assert.equal(sp.ok, true);
    const initNode = sp.project.nodes.find((n) => n.sessionId === 'claude:init-f');
    const budNode = sp.node;
    // Bind buddy session as actively working
    mesh.upsertNode(sp.project.id, { id: budNode.id, machine: 'pc-a', sessionId: 'claude:bud-f', role: 'peer', alias: 'bud-f' });

    // Initiator without force waits on working buddy (before buddy agrees) and gets force=true hint
    let initWait = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'r-iw', op: 'trigger', action: 'project_complete',
      projectId: sp.project.id, fromNodeId: initNode.id, summary: 'wait check',
    }, { send: (s) => { initWait = JSON.parse(s); } });
    assert.equal(initWait.pending, true);
    assert.match(initWait.msg, /force=true/);

    // Buddy passing force=true STILL cannot close initiator-owned cowork
    let budForce = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'r-bf', op: 'trigger', action: 'project_complete',
      projectId: sp.project.id, fromNodeId: budNode.id, force: true, summary: 'bud force',
    }, { send: (s) => { budForce = JSON.parse(s); } });
    assert.equal(budForce.pending, true);
    assert.equal(budForce.initiatorOnly, true);

    // Reset budNode.readyToClose (simulating buddy resumed work on a new post) -> initiator WITH force=true closes immediately
    await mesh.postBoard({ projectId: sp.project.id, fromNodeId: initNode.id, fromMachine: 'pc-a', text: '@bud-f 补充一条，先不等了' });
    let initForce = null;
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'r-if', op: 'trigger', action: 'project_complete',
      projectId: sp.project.id, fromNodeId: initNode.id, force: true, summary: 'force dissolve',
    }, { send: (s) => { initForce = JSON.parse(s); } });
    assert.equal(initForce.completed, true);
    assert.equal(mesh.getProject(sp.project.id).status, 'completed');

    // 2) Unarchive conflict guard & explicit own-node resolveCaller safety
    const pOld = mesh.saveProject({ name: 'OldProj', mode: 'cowork' }).project;
    const oldN = mesh.upsertNode(pOld.id, { machine: 'pc-a', sessionId: 'claude:shared-1', role: 'peer', alias: 'old-n', archived: true }).node;
    const pNew = mesh.saveProject({ name: 'NewProj', mode: 'team' }).project;
    const newN = mesh.upsertNode(pNew.id, { machine: 'pc-a', sessionId: 'claude:shared-1', role: 'master', alias: 'master' }).node;

    const unarchBlocked = await mesh.reviewNode({ projectId: pOld.id, nodeId: oldN.id, action: 'unarchive', _origin: 'ui' });
    assert.equal(unarchBlocked.ok, false);
    assert.equal(unarchBlocked.conflictProjectId, pNew.id);

    // Even if two active projects somehow carry the same sessionId, explicit projectId + exact nodeId matching sessionId still posts cleanly
    const pRawOld = mesh.listProjects().find((x) => x.id === pOld.id);
    assert.ok(pRawOld);
    mesh.upsertNode(pOld.id, { id: oldN.id, machine: 'pc-a', sessionId: 'claude:shared-1', role: 'peer', alias: 'old-n', archived: false });
    const ownPost = await mesh.postBoard({
      projectId: pNew.id,
      fromNodeId: newN.id,
      fromMachine: 'pc-a',
      fromSessionId: 'claude:shared-1',
      text: '明确节点ID和会话一致时不应被误判跨项目',
    });
    assert.equal(ownPost.ok, true, ownPost.msg);

    // 3) W3_SILENT cleared by onNodeCommand & cowork W7 mentions initiator/lastSpokeByNodeId (not @master)
    let tNow = 8000000;
    const wdPosts = [];
    const pTeam = {
      id: 'p_w3', name: 'W3Test', mode: 'team', status: 'active',
      nodes: [{ id: 'n_w', machine: 'pc-a', sessionId: 'claude:w', role: 'worker', alias: 'w', reviewStatus: 'running' }],
      events: [],
    };
    const pCw = {
      id: 'p_cw7', name: 'CW7Test', mode: 'cowork', status: 'active',
      nodes: [
        { id: 'n_i', machine: 'pc-a', sessionId: 'claude:i', role: 'peer', spawned: false, alias: 'plasma', reviewStatus: 'running' },
        { id: 'n_b', machine: 'pc-a', sessionId: 'claude:b', role: 'peer', spawned: true, alias: 'bud', reviewStatus: 'running', lastSpokeByNodeId: 'n_i', lastMentionedSeq: 5, lastMentionedAt: tNow, lastPostSeq: 0 },
      ],
      events: [],
    };
    const wdLive = new Map([
      ['pc-a|claude:w', { online: true, state: 'working', asking: false }],
      ['pc-a|claude:i', { online: true, state: 'idle', asking: false }],
      ['pc-a|claude:b', { online: true, state: 'idle', asking: false }],
    ]);
    const wd = createWatchdog({
      dataDir: dir,
      getProjects: () => [pTeam, pCw],
      getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
      liveSessionOf: (m, sid) => wdLive.get(`${m}|${sid}`) || null,
      recordEvent: (p, ev) => p.events.push(ev),
      postBoard: async (d) => { wdPosts.push(d); return { ok: true }; },
      save: () => {},
      now: () => tNow,
      startupGraceMs: 0,
    });
    wd.updateConfig({ silentAlertMin: 10, mentionTimeoutMin: 1 });
    wd.tick();
    tNow += 11 * 60e3;
    wd.tick();
    assert.equal(pTeam.nodes[0].watchdogAlert && pTeam.nodes[0].watchdogAlert.code, 'W3_SILENT');
    // Posting on board triggers onNodeCommand -> clears W3_SILENT!
    wd.onNodeCommand(pTeam.id, 'n_w');
    assert.equal(pTeam.nodes[0].watchdogAlert, null);

    // Advance cowork W7 through 2 nudges + escalation -> must mention @plasma, NOT @master
    tNow += 2 * 60e3; wd.tick();
    tNow += 2 * 60e3; wd.tick();
    await new Promise((r) => setTimeout(r, 20));
    const w7Post = wdPosts.find((p) => p.projectId === pCw.id && /\[W7\]/.test(p.text));
    assert.ok(w7Post, 'cowork W7 post expected');
    assert.match(w7Post.text, /@plasma /);
    assert.doesNotMatch(w7Post.text, /@master/);

    // 4) W1_FORWARD in cowork omits project_complete hint when target is a spawned buddy, keeps it for initiator
    const postedTexts = [];
    const replyBuf = Buffer.from([
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'check' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '这是一段超过四十个字符的完整测试回复内容，用于验证自动转交文案是否区分发起人与搭档。' }] } }),
    ].join('\n') + '\n', 'utf8');
    const fakeVault = {
      list: ({ machine, session }) => (machine === 'pc-a' && (session === 'b' || session === 'claude:b')
        ? [{ machine: 'pc-a', key: 'k-b', generation: 1, kind: 'native', provider: 'claude', bytes: replyBuf.length, updated: Date.now() }]
        : []),
      data: function* () { yield replyBuf; },
    };
    const lr = createLastReply({
      getVault: () => fakeVault,
      postBoard: async (d) => { postedTexts.push(d.text); return { ok: true, entry: { seq: 1 } }; },
      save: () => {},
    });
    const cwProj3 = {
      id: 'p_lr3', mode: 'cowork',
      nodes: [
        { id: 'init', alias: 'plasma', spawned: false, machine: 'pc-a', sessionId: 'claude:i' },
        { id: 'budA', alias: 'budA', spawned: true, machine: 'pc-a', sessionId: 'claude:a' },
        { id: 'budB', alias: 'budB', spawned: true, machine: 'pc-a', sessionId: 'claude:b', lastSpokeByNodeId: 'budA' },
      ],
    };
    const rToBud = await lr.forwardLastReply(cwProj3, cwProj3.nodes[2], { syncWaitMs: 0 });
    assert.equal(rToBud.ok, true);
    assert.doesNotMatch(postedTexts[0], /project_complete/);

    cwProj3.nodes[2].lastSpokeByNodeId = 'init';
    const rToInit = await lr.forwardLastReply(cwProj3, cwProj3.nodes[2], { syncWaitMs: 0 });
    assert.equal(rToInit.ok, true);
    assert.match(postedTexts[1], /project_complete/);
  });
});
