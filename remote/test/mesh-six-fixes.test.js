'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createGitWorktree, removeGitWorktree, collectGitAudit, closeNodeTerminal } = require('../agent/worktree');
const { createGitBaselines } = require('../agent/git-baselines');
const { createMesh } = require('../server/mesh');
const { createWatchdog } = require('../server/mesh-watchdog');
const { evaluateGitAudit } = require('../server/mesh/helpers');
const { handleEvent } = require('../../agy-hook');
const { createSessions } = require('../../headless/sessions');
const agyRecords = require('../../app/agy-records');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...args) =>
  cp.execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('AmeMesh 6 field regressions (2026-12-28)', () => {
  it('1) exempts .ame-worktrees/ via git info/exclude + dual-end filter, preserves historical peer boundaries, and advances baseline per round', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-six-1-'));
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, 'solvers', 'fdtd'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'docs', 'review'), { recursive: true });
    try {
      git(repoDir, 'init', '-q', '-b', 'main');
      git(repoDir, 'config', 'user.email', 'test@example.com');
      git(repoDir, 'config', 'user.name', 'Tester');
      fs.writeFileSync(path.join(repoDir, 'solvers', 'fdtd', 'ports.py'), 'x = 1\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'docs', 'review', 'r.md'), '# r0\n', 'utf8');
      git(repoDir, 'add', '.');
      git(repoDir, 'commit', '-qm', 'init');

      // Creating a sibling worktree adds /.ame-worktrees/ to .git/info/exclude and never pollutes parent status or audit
      const wt = createGitWorktree(repoDir, 'case-json', 'mesh/case-json');
      assert.equal(wt.ok, true);
      assert.equal(git(repoDir, 'status', '--porcelain'), '', '.ame-worktrees must be excluded locally via .git/info/exclude');
      const snap = collectGitAudit(repoDir);
      assert.ok(!snap.changedFiles.some((f) => f.startsWith('.ame-worktrees')));

      // Even if an older agent sends .ame-worktrees/ in changedFiles, server evaluateGitAudit ignores it
      const evalWithWt = evaluateGitAudit(
        { boundaries: ['docs/'] },
        { checked: true, isGit: true, changedFiles: ['.ame-worktrees/', 'docs/review/r.md'] }
      );
      assert.equal(evalWithWt.ok, true);
      assert.deepEqual(evalWithWt.outOfBounds, []);

      // Multi-round reuse on shared repo: author commits ports.py, narrows boundaries, then verifier starts round 2
      const gitBaselines = createGitBaselines({ file: path.join(tmp, 'baselines.json') });
      const machines = new Map([['pc', {
        name: 'pc', online: true, control: true, files: true,
        sessions: new Map([
          ['agy:m', { id: 'agy:m', state: 'idle', lines: [], perms: [] }],
          ['agy:author', { id: 'agy:author', state: 'idle', lines: [], perms: [] }],
          ['codex:rev', { id: 'codex:rev', state: 'idle', lines: [], perms: [] }],
        ]),
      }]]);
      const mesh = createMesh({
        dataDir: path.join(tmp, 'mesh'),
        machines,
        dispatchControl: async (_m, payload) => {
          if (payload.t === 'mesh-git-baseline') {
            const s = collectGitAudit(payload.cwd);
            if (s && s.headSha && payload.nodeId) gitBaselines.record(payload.nodeId, s.headSha);
            return { ok: true, gitBaseline: s };
          }
          return { ok: true };
        },
      });
      try {
        const proj = mesh.saveProject({ name: 'RoundBase', workspaces: [{ machine: 'pc', path: repoDir, mode: 'rw' }] }).project;
        const master = mesh.upsertNode(proj.id, { machine: 'pc', sessionId: 'agy:m', role: 'master', alias: 'master', cwd: repoDir }).node;
        const author = mesh.upsertNode(proj.id, {
          machine: 'pc', sessionId: 'agy:author', role: 'worker', alias: 'fdtd-w', cwd: repoDir,
          boundaries: ['solvers/fdtd/', 'docs/'],
        }).node;
        const initBase = collectGitAudit(repoDir);
        gitBaselines.record('node_rev01', initBase.headSha);
        const rev = mesh.upsertNode(proj.id, {
          id: 'node_rev01', machine: 'pc', sessionId: 'codex:rev', role: 'verifier', alias: 'fdtd-review', cwd: repoDir,
          boundaries: ['docs/review/'],
        }).node;

        // Round 1 of verifier finishes -> reviewStatus = 'done'
        await mesh.reviewNode({ projectId: proj.id, fromNodeId: master.id, nodeId: rev.id, action: 'approve' });

        // Author commits ports.py on shared repo, and Master later narrows author's boundaries to ['docs/']
        fs.writeFileSync(path.join(repoDir, 'solvers', 'fdtd', 'ports.py'), 'x = 2\n', 'utf8');
        git(repoDir, 'add', 'solvers/fdtd/ports.py');
        git(repoDir, 'commit', '-qm', 'fix ports');
        const headAfterPorts = git(repoDir, 'rev-parse', 'HEAD');
        mesh.upsertNode(proj.id, { id: author.id, machine: 'pc', sessionId: 'agy:author', boundaries: ['docs/'] });

        // Master wakes verifier on board for Round 2 -> baseline must auto-advance to headAfterPorts!
        await mesh.postBoard({ projectId: proj.id, fromNodeId: master.id, text: '@fdtd-review 请复核第二轮提交' });
        assert.equal(gitBaselines.headOf(rev.id), headAfterPorts);

        // Verifier writes only docs/review/r.md and commits
        fs.writeFileSync(path.join(repoDir, 'docs', 'review', 'r.md'), '# r2\n', 'utf8');
        git(repoDir, 'add', 'docs/review/r.md');
        git(repoDir, 'commit', '-qm', 'review round 2');

        const auditRound2 = collectGitAudit(repoDir, { baseSha: gitBaselines.headOf(rev.id) });
        const rep = await mesh.reportResult({
          projectId: proj.id,
          nodeId: rev.id,
          summary: '第二轮只读复核完成',
          gitAudit: auditRound2,
        });
        assert.equal(rep.ok, true);
        assert.equal(rep.audit.ok, true, `Unexpected audit warning: ${JSON.stringify(rep.audit)}`);
        assert.deepEqual(rep.audit.outOfBounds, []);

        removeGitWorktree(wt.worktreePath, repoDir, wt.worktreeBranch, true);
      } finally {
        mesh.watchdog.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2) updates AGY model when user switches to Carbon mid-session even after >384KB transcript growth', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-six-2-'));
    const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const logDir = path.join(tmp, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const tf = path.join(logDir, 'transcript.jsonl');
    try {
      const headLine = JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>T1</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini Neon (Medium). No need to comment.\n</USER_SETTINGS_CHANGE>',
      });
      const middlePadding = JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        content: 'X'.repeat(200000),
      });
      const tailPlanner = JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-high',
        content: 'Switched to carbon high',
      });
      fs.writeFileSync(tf, [headLine, middlePadding, tailPlanner].join('\n') + '\n', 'utf8');

      const meta = agyRecords.metaOf(tf, tmp);
      assert.ok(meta && meta.model);
      assert.equal(meta.model.id, 'gemini-4-carbon-high');
      assert.equal(meta.cliModel, 'gemini-4-carbon-high');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3) buffers >30 events without loss while paused and splits oversized merged payloads below 8000 chars on resume', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-six-3-'));
    const sends = [];
    const machines = new Map([['pc', {
      name: 'pc', online: true, control: true, files: true,
      sessions: new Map([['agy:m', { id: 'agy:m', state: 'idle', lines: [], perms: [] }]]),
    }]]);
    const mesh = createMesh({
      dataDir: tmp,
      machines,
      dispatchControl: async (_m, payload) => {
        if (payload.t === 'send') sends.push(payload);
        return { ok: true };
      },
    });
    try {
      const proj = mesh.saveProject({ name: 'PauseBurst' }).project;
      const master = mesh.upsertNode(proj.id, { machine: 'pc', sessionId: 'agy:m', role: 'master', alias: 'master' }).node;

      mesh.watchdog.setProjectPaused(proj.id, true, { by: 'ui', reason: '午休暂停' });

      // Emit 35 events (exceeding MAX_INBOX = 30) with sizeable log tails
      for (let i = 1; i <= 35; i++) {
        const r = await mesh.emitEvent({
          projectId: proj.id,
          nodeId: master.id,
          source: 'run',
          kind: 'exit_ok',
          label: `JOB_${String(i).padStart(2, '0')}`,
          exitCode: 0,
          durationMs: 1000,
          tail: `result_${i}_` + 'A'.repeat(220),
        });
        assert.equal(r.ok, true);
        assert.equal(r.held, true);
      }

      assert.equal(mesh.getProject(proj.id).watchdogPaused, true, 'must stay paused across all 35 events');
      assert.equal(sends.length, 0, 'zero wakes while paused');
      assert.equal(mesh.getProject(proj.id).nodes[0].inbox.filter((m) => m.held).length, 35, 'none of the 35 events dropped');

      // Resume -> first chunk delivered immediately (< 8000 chars), remaining chunks queued in inbox and flushed when idle
      mesh.watchdog.setProjectPaused(proj.id, false, { by: 'ui' });
      await sleep(30);
      assert.equal(sends.length, 1);
      assert.ok(sends[0].text.length <= 7500, `Chunk exceeded safe terminal limit: ${sends[0].text.length}`);
      assert.match(sends[0].text, /共记录 35 条事件/);
      assert.match(sends[0].text, /JOB_01/);

      // Drain remaining chunks on subsequent idle state report
      mesh.onMachineState('pc', [{ id: 'agy:m', state: 'idle' }]);
      await sleep(30);
      const allText = sends.map((s) => s.text).join('\n');
      assert.ok(sends.every((s) => s.text.length <= 7500));
      for (let i = 1; i <= 35; i++) {
        assert.ok(allText.includes(`JOB_${String(i).padStart(2, '0')}`), `Missing JOB_${i} after resume`);
      }
    } finally {
      mesh.watchdog.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('5) closeNodeTerminal kills by sessionPid when AME_NODE_ID is absent, and never claims gone=true when process was not found and pet sees it alive', async () => {
    // 1. Live session in pet, no matching process found -> gone MUST be false
    const notFound = await closeNodeTerminal({
      nodeId: 'node_nomatch99',
      role: 'worker',
      sessionId: 'agy:798d01d0-aa11-4db1-bb12-4c33ba522179',
      sessionPid: 0,
      petUp: true,
      sessionLiveInPet: true,
    });
    assert.equal(notFound.closed, false);
    assert.equal(notFound.gone, false, 'Must NOT report gone=true while session is still live in pet');

    // 2. Kills stuck child process directly via sessionPid even without AME_NODE_ID in CommandLine
    const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' });
    try {
      await sleep(300);
      const res = await closeNodeTerminal({
        nodeId: 'node_bysesspid',
        role: 'worker',
        sessionId: 'agy:11111111-2222-4333-8444-555555555555',
        sessionPid: child.pid,
        petUp: true,
        sessionLiveInPet: true,
      });
      assert.equal(res.closed, true);
      assert.equal(res.gone, true);
    } finally {
      try { child.kill('SIGKILL'); } catch {}
    }
  });

  it('6) Stop(ERROR) transitions session immediately to idle (not 10-min WORKING), and watchdog auto-retries transport errors within 30s then escalates if stuck', async () => {
    // Part A: agy-hook Stop with ERROR marks turnEnded=true and headless session table settles to idle immediately
    const hookOut = handleEvent({
      conversationId: '10bc84d6-3e1d-4606-ba54-fbcac30e140d',
      hook_event_name: 'Stop',
      terminationReason: 'ERROR',
      error: 'transport error: stream disconnected before completion',
    });
    assert.equal(hookOut.endpoint, '/event/error');
    assert.equal(hookOut.payload.turnEnded, true);

    const sessions = createSessions();
    sessions.event('thinking', { session: 'agy:10bc84d6', provider: 'agy', text: '思考中...' });
    assert.equal(sessions.map.get('agy:10bc84d6').state, 'thinking');
    sessions.event('error', { ...hookOut.payload, session: 'agy:10bc84d6' });
    const s = sessions.map.get('agy:10bc84d6');
    assert.equal(s.state, 'idle', 'Turn-ending error must immediately drop to idle instead of waiting 10 min');
    assert.match(s.lines[s.lines.length - 1].text, /transport error/);

    // Part B: Watchdog auto-retries after 30s, retries a 2nd time after 90s, and escalates to Master & notify if still stuck
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-six-6-'));
    let curTime = 1_800_000_000_000;
    const deliveries = [];
    const boardPosts = [];
    const notifs = [];
    const proj = {
      id: 'proj_t',
      name: 'FDTD验证',
      status: 'active',
      nodes: [
        { id: 'node_m', alias: 'master', role: 'master', machine: 'pc', sessionId: 's_m', reviewStatus: 'running' },
        { id: 'node_w', alias: 'fdtd-w', role: 'worker', machine: 'pc', sessionId: 'agy:w', reviewStatus: 'running', inbox: [] },
      ],
      events: [],
    };
    const wd = createWatchdog({
      dataDir: tmp,
      getProjects: () => [proj],
      getMachines: () => new Map([['pc', { name: 'pc', online: true }]]),
      liveSessionOf: (_m, sid) => sid === 'agy:w'
        ? { online: true, state: 'idle', asking: false, lastAct: '出错: transport error: connection reset', last: curTime }
        : { online: true, state: 'idle', asking: false, lastAct: '', last: curTime },
      deliverToNode: async (_p, n, text) => { deliveries.push({ nodeId: n.id, text }); return { ok: true, delivered: true }; },
      postBoard: async (d) => { boardPosts.push(d); return { ok: true }; },
      recordEvent: (p, e) => p.events.push(e),
      notify: async (m) => { notifs.push(m); return { sent: 1 }; },
      now: () => curTime,
    });
    try {
      wd.tick();
      assert.equal(deliveries.length, 0, ' waits 30s cooldown before first retry');

      curTime += 31e3;
      wd.tick();
      await sleep(10);
      assert.equal(deliveries.length, 1, '1st auto-retry fired at 30s');
      assert.match(deliveries[0].text, /自动续跑 \(1\/2\)/);

      curTime += 91e3;
      wd.tick();
      await sleep(10);
      assert.equal(deliveries.length, 2, '2nd auto-retry fired 90s later');
      assert.match(deliveries[1].text, /自动续跑 \(2\/2\)/);

      curTime += 91e3;
      wd.tick();
      await sleep(10);
      assert.equal(proj.nodes[1].watchdogAlert.code, 'W1_TRANSPORT_STALLED');
      assert.equal(boardPosts.length, 1, 'Escalated to Master on board');
      assert.match(boardPosts[0].text, /@master.*传输中断/);
      assert.equal(notifs.length, 1, 'Pushed phone notification');
    } finally {
      wd.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
