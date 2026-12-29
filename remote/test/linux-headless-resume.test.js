'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const procLinux = require('../../headless/proc-linux');
const { createLinuxAdopter } = require('../../headless/adopt-linux');
const { parsePaneOutput, summarizePaneTail, followMeshResume } = require('../../headless/launch');
const { createMesh } = require('../server/mesh');
const { createWatchdogGuards, newNodeTrack } = require('../server/mesh/watchdog-guards');
const { handleLaunchStage } = require('../server/mesh/launch-stage');

const UUID1 = '1d833a9a-9e0a-4978-af4d-84a81a0d1c35';
const UUID2 = '22222222-3333-4444-5555-666666666666';

describe('Linux headless proc-linux session matching and /proc scan', () => {
  it('matches interactive resume processes per provider and excludes headless -p / exec invocations', () => {
    // AGY interactive vs -p headless
    assert.equal(procLinux.matchSessionCmdline(`agy:${UUID1}`, 'agy', ['/home/u/.local/bin/agy', '--model', 'gemini-4-neon-medium', '--conversation', UUID1]), true);
    assert.equal(procLinux.matchSessionCmdline(`agy:${UUID1}`, 'agy', ['/home/u/.local/bin/agy', `--conversation=${UUID1.toUpperCase()}`]), true);
    assert.equal(procLinux.matchSessionCmdline(`agy:${UUID1}`, 'agy', ['/home/u/.local/bin/agy', '--conversation', UUID1, '-p', '--dangerously-skip-permissions']), false);
    assert.equal(procLinux.matchSessionCmdline(`agy:${UUID1}`, 'agy', ['/home/u/.local/bin/agy', '--conversation', UUID2]), false);

    // Codex interactive resume vs codex exec resume
    assert.equal(procLinux.matchSessionCmdline(`codex:${UUID1}`, 'codex', ['codex', '-c', 'check_for_update_on_startup=false', 'resume', UUID1]), true);
    assert.equal(procLinux.matchSessionCmdline(`codex:${UUID1}`, 'codex', ['codex', 'exec', 'resume', UUID1]), false);

    // Kiro interactive vs --no-interactive
    assert.equal(procLinux.matchSessionCmdline(`kiro:${UUID1}`, 'kiro-cli', ['kiro-cli', 'chat', '--resume-id', UUID1]), true);
    assert.equal(procLinux.matchSessionCmdline(`kiro:${UUID1}`, 'kiro-cli', ['kiro-cli', 'chat', '--resume-id', UUID1, '--no-interactive']), false);

    // Claude interactive vs -p
    assert.equal(procLinux.matchSessionCmdline(UUID1, 'claude', ['claude', '--resume', UUID1]), true);
    assert.equal(procLinux.matchSessionCmdline(UUID1, 'claude', ['claude', '-p', '--resume', UUID1]), false);
    assert.equal(procLinux.matchSessionCmdline('opencode:ses_abc1234', 'opencode', ['opencode', '-s', 'ses_abc1234']), false);
  });

  it('findRunningBySession scans /proc, skips headless -p, and prefers a tmux-attached interactive process', () => {
    const fakeProc = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-fake-proc-'));
    try {
      const addProc = (pid, { comm, argv, ppid = 100, env = {} }) => {
        const dir = path.join(fakeProc, String(pid));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'comm'), comm + '\n');
        fs.writeFileSync(path.join(dir, 'cmdline'), argv.join('\0') + '\0');
        fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${comm}) S ${ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 20 0 1 0 12345\n`);
        const envStr = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\0') + '\0';
        fs.writeFileSync(path.join(dir, 'environ'), envStr);
      };

      // 1) Headless -p process (must be ignored)
      addProc(1001, { comm: 'agy', argv: ['/usr/bin/agy', '--conversation', UUID1, '-p'], env: { PATH: '/usr/bin' } });
      // 2) Interactive process without tmux
      addProc(1002, { comm: 'agy', argv: ['/usr/bin/agy', '--conversation', UUID1], env: { PATH: '/usr/bin' } });
      // 3) Interactive process inside tmux (must win over 1002)
      addProc(1005, {
        comm: 'agy',
        argv: ['/home/dell/.local/bin/agy', '--model', 'gemini-4-neon-medium', '--conversation', UUID1],
        env: { PATH: '/usr/bin', TMUX: '/tmp/tmux-1000/default,999,0', TMUX_PANE: '%14', AME_NODE_ID: 'node_1' },
      });

      const found = procLinux.findRunningBySession(`agy:${UUID1}`, { procRoot: fakeProc, myUid: null, ownPid: 99999 });
      assert.ok(found);
      assert.equal(found.pid, 1005);
      assert.equal(found.comm, 'agy');
      assert.deepEqual(found.target, { socket: '/tmp/tmux-1000/default', pane: '%14' });
      assert.equal(found.env.PATH, '/usr/bin');
      assert.equal(found.env.TMUX, undefined);
      assert.equal(found.env.TMUX_PANE, undefined);
    } finally {
      fs.rmSync(fakeProc, { recursive: true, force: true });
    }
  });
});

describe('Linux adopter: immediate resume adoption, shell->exec transition, and /proc recovery', () => {
  it('adopts a freshly spawned sh pane without misclassifying exec transition as ended, then locks comm & persists', async () => {
    const map = new Map();
    const sessions = {
      map,
      ensure(id, d) {
        let s = map.get(id);
        if (!s) {
          s = { id, provider: d.provider || 'claude', rawSession: d.rawSession || id, state: 'idle', lines: [], steps: 0, t0: Date.now(), last: Date.now(), born: Date.now() };
          map.set(id, s);
        }
        return s;
      },
    };
    let currentComm = 'sh';
    const remembered = [];
    const fakeProc = {
      parseSessionId: procLinux.parseSessionId,
      comm: () => currentComm,
      identity: (pid) => `boot:${pid}`,
      tmuxPaneOf: () => ({ socket: '/tmp/tmux-1000/default', pane: '%7' }),
      environ: () => ({ PATH: '/usr/bin' }),
      alive: (pid, expectComm) => currentComm != null && (!expectComm || currentComm === expectComm),
      findRunningBySession: () => null,
    };
    const adopter = createLinuxAdopter({
      sessions,
      proc: fakeProc,
      providers: {
        agy: {
          registry: { remember: (s) => remembered.push({ id: s.id, pid: s.claudePid, comm: s.claudeComm }) },
          records: { titleOf: () => 'MoM Antenna', fileOf: () => '/tmp/transcript.jsonl' },
        },
      },
      pollIntervalMs: 20,
      pollMaxTries: 10,
    });

    try {
      const sid = `agy:${UUID1}`;
      const s = adopter.adoptProcess(sid, { pid: 4200, comm: 'sh', target: { socket: '/tmp/tmux-1000/default', pane: '%7' } }, { cwd: '/home/dell/CEM_1/cem_mom_antenna' });
      assert.equal(s.state, 'idle');
      assert.equal(s.claudePid, 4200);
      // While still `sh`, claudeComm is null so `alive(4200, null)` stays true across `exec agy`
      assert.equal(s.claudeComm, null);
      assert.equal(fakeProc.alive(s.claudePid, s.claudeComm), true);

      // Simulate shell exec'ing into agy
      currentComm = 'agy';
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(s.claudeComm, 'agy');
      assert.equal(s.processIdentity, 'boot:4200');
      assert.equal(s.title, 'MoM Antenna');
      assert.equal(remembered.length, 1);
      assert.deepEqual(remembered[0], { id: sid, pid: 4200, comm: 'agy' });
    } finally {
      adopter.dispose();
    }
  });

  it('findOrAdoptRunning recovers an untracked running session from /proc and reuses it on subsequent checks', () => {
    const map = new Map();
    const sessions = {
      map,
      ensure(id, d) {
        let s = map.get(id);
        if (!s) {
          s = { id, provider: d.provider || 'claude', rawSession: d.rawSession || id, state: 'idle', lines: [], steps: 0, t0: Date.now(), last: Date.now(), born: Date.now() };
          map.set(id, s);
        }
        return s;
      },
    };
    let scans = 0;
    const fakeProc = {
      parseSessionId: procLinux.parseSessionId,
      comm: () => 'agy',
      identity: (pid) => `boot:${pid}`,
      tmuxPaneOf: () => ({ socket: '/tmp/tmux-1000/default', pane: '%9' }),
      environ: () => ({ PATH: '/usr/bin' }),
      alive: (pid, c) => pid === 7777 && (!c || c === 'agy'),
      findRunningBySession: (id) => {
        scans++;
        if (id === `agy:${UUID1}`) {
          return { pid: 7777, comm: 'agy', target: { socket: '/tmp/tmux-1000/default', pane: '%9' }, env: { PATH: '/usr/bin' } };
        }
        return null;
      },
    };
    const adopter = createLinuxAdopter({ sessions, proc: fakeProc });
    const sid = `agy:${UUID1}`;

    const first = adopter.findOrAdoptRunning(sid, { cwd: '/repo' });
    assert.ok(first);
    assert.equal(first.adopted, true);
    assert.equal(first.s.claudePid, 7777);
    assert.deepEqual(first.s.target, { socket: '/tmp/tmux-1000/default', pane: '%9' });
    assert.equal(scans, 1);

    const second = adopter.findOrAdoptRunning(sid);
    assert.ok(second);
    assert.equal(second.adopted, false);
    assert.equal(scans, 1, 'second call hits sessions.map without rescanning /proc');
  });
});

describe('headless/launch.js pane parsing, resume stall capture, and launch pid return', () => {
  it('parsePaneOutput and summarizePaneTail clean tmux output and ANSI codes', () => {
    assert.deepEqual(parsePaneOutput('2400557\t%12\t/tmp/tmux-1000/default\n'), {
      pid: 2400557,
      pane: '%12',
      target: { socket: '/tmp/tmux-1000/default', pane: '%12' },
    });
    assert.deepEqual(parsePaneOutput(''), { pid: 0, pane: '', target: null });

    const ansi = '\x1b[31mError: Select login method\x1b[0m\n───────────\n\n  1. Google OAuth\n  2. API Key\n';
    assert.equal(summarizePaneTail(ansi), 'Error: Select login method | 1. Google OAuth | 2. API Key');
  });

  it('followMeshResume reports ready on success and captures pane tail on stopped/timeout/gone', async () => {
    const reports = [];
    const report = async (r) => { reports.push(r); return true; };
    const meshEnv = { AME_PROJECT_ID: 'proj_1', AME_NODE_ID: 'node_1' };

    const okRes = await followMeshResume({
      name: 'agy-demo-111',
      tool: 'agy',
      meshEnv,
      answered: Promise.resolve('ready'),
      report,
    });
    assert.equal(okRes.stage, 'ready');
    assert.deepEqual(reports.map((r) => r.stage), ['window', 'ready']);

    reports.length = 0;
    const stallRes = await followMeshResume({
      name: 'agy-demo-222',
      tool: 'agy',
      meshEnv,
      answered: Promise.resolve('stopped:未登录 Antigravity'),
      capturePane: async () => 'You are currently not signed in.\nSelect login method:\n> 1. Sign in with Google',
      report,
    });
    assert.equal(stallRes.stage, 'resume_failed');
    assert.equal(reports[1].stage, 'resume_failed');
    assert.match(reports[1].detail, /agy-demo-222/);
    assert.match(reports[1].detail, /未登录 Antigravity/);
    assert.match(reports[1].detail, /Select login method/);

    // When tmux pane already exited (capturePane returns null), falls back to last observed screen
    reports.length = 0;
    const goneRes = await followMeshResume({
      name: 'agy-demo-333',
      tool: 'agy',
      meshEnv,
      answered: Promise.resolve('gone'),
      capturePane: async () => null,
      screenState: { lastText: 'Fatal: failed to open sqlite database' },
      report,
    });
    assert.equal(goneRes.stage, 'resume_failed');
    assert.match(reports[1].detail, /退出/);
    assert.match(reports[1].detail, /failed to open sqlite database/);
  });

  it('launch() passes -P -F to tmux new-session and returns pid & target on resume', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-launch-pane-'));
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'agy'), '');

    const launchModPath = require.resolve('../../headless/launch');
    const origExecFile = cp.execFile;
    let seenArgs = null;
    cp.execFile = (file, args, opts, cb) => {
      const done = typeof opts === 'function' ? opts : cb;
      const tmuxArgs = file === 'systemd-run' ? args.slice(args.indexOf('tmux') + 1) : args;
      if (tmuxArgs[0] === 'new-session') {
        seenArgs = tmuxArgs;
        return done(null, '2400557\t%18\t/tmp/tmux-1000/default\n', '');
      }
      return done(null, 'Type your message\n', '');
    };

    delete require.cache[launchModPath];
    const { launch } = require('../../headless/launch');
    try {
      const res = await launch({ cwd: tmp, resume: `agy:${UUID1}`, env: { PATH: bin }, tool: 'agy' });
      assert.equal(res.ok, true);
      assert.equal(res.pid, 2400557);
      assert.deepEqual(res.target, { socket: '/tmp/tmux-1000/default', pane: '%18' });
      assert.ok(seenArgs.includes('-P'));
      assert.ok(seenArgs.includes('-F'));
    } finally {
      cp.execFile = origExecFile;
      delete require.cache[launchModPath];
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Server delivery alreadyRunning handling & launch_stage resume_failed escalation', () => {
  it('delivery falls through to direct send when agent reports alreadyRunning, and resumeNodeTerminal treats it as alreadyOnline', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-already-run-'));
    try {
      const calls = [];
      const machines = new Map([['dell97', { name: 'dell97', online: true, control: true, sessions: new Map() }]]);
      const mesh = createMesh({
        dataDir: dir,
        machines,
        dispatchControl: async (m, payload) => {
          calls.push({ m, payload });
          if (payload.t === 'resume') {
            return { ok: false, alreadyRunning: true, launchPid: 2400557, msg: '这个会话还开着' };
          }
          if (payload.t === 'send') {
            return { ok: true };
          }
          return { ok: true };
        },
      });
      try {
        const proj = mesh.saveProject({ name: 'MomProj', workspaces: [{ machine: 'dell97', path: '/home/dell/CEM', mode: 'rw' }] }).project;
        const node = mesh.upsertNode(proj.id, {
          machine: 'dell97', sessionId: `agy:${UUID1}`, alias: 'mom-w', role: 'worker', tool: 'agy', cwd: '/home/dell/CEM',
        }).node;

        // 1) resumeNodeTerminal sees alreadyRunning -> returns ok:true, alreadyOnline:true, records launchPid
        const rTerm = await mesh.resumeNodeTerminal(proj.id, node.id);
        assert.equal(rTerm.ok, true);
        assert.equal(rTerm.alreadyOnline, true);
        assert.equal(mesh.getProject(proj.id).nodes.find((n) => n.id === node.id).launchPid, 2400557);

        // 2) sendMessage / deliverToNode sees alreadyRunning on resume -> immediately falls through to `t: 'send'`
        calls.length = 0;
        const rSend = await mesh.sendMessage({ projectId: proj.id, toNodeId: node.id, text: '补充要求 #296', _origin: 'ui' });
        assert.equal(rSend.ok, true);
        assert.equal(rSend.delivered, true);
        assert.equal(calls.filter((c) => c.payload.t === 'resume').length, 1);
        assert.equal(calls.filter((c) => c.payload.t === 'send').length, 1);
      } finally {
        mesh.watchdog.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handleLaunchStage escalates resume_failed with pane capture to Master & watchdog checkResume surfaces detail immediately', () => {
    const posts = [];
    const notices = [];
    const events = [];
    const proj = {
      id: 'proj_res',
      name: 'MomProj',
      status: 'active',
      nodes: [
        { id: 'n_m', machine: 'pc-a', role: 'master', alias: 'master', sessionId: 'claude:m' },
        { id: 'n_w', machine: 'dell97', role: 'worker', alias: 'mom-w', sessionId: `agy:${UUID1}` },
      ],
      events,
    };
    const ctx = {
      data: { projects: [proj] },
      save: () => {},
      recordEvent: (p, e) => events.push(e),
      postBoard: async (d) => { posts.push(d); return { ok: true }; },
      notify: async (n) => { notices.push(n); },
    };

    const detail = '恢复 agy 交互会话未就绪（tmux agy-cem-9a69f8：卡在交互提示（未登录 Antigravity））｜画面：Select login method';
    const r1 = handleLaunchStage(ctx, 'dell97', { projectId: 'proj_res', nodeId: 'n_w', stage: 'resume_failed', detail });
    assert.equal(r1.ok, true);
    assert.equal(proj.nodes[1].watchdogAlert.code, 'RESUME_STALLED');
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /@master \[恢复会话卡住\].*Select login method/);
    assert.equal(notices.length, 1);
    assert.equal(events.length, 1);

    // Debounce suppresses duplicate spam within 5 min
    handleLaunchStage(ctx, 'dell97', { projectId: 'proj_res', nodeId: 'n_w', stage: 'resume_failed', detail });
    assert.equal(posts.length, 1);

    // Watchdog checkResume immediately fails with the captured screen detail instead of waiting 120s
    const wdEvents = [];
    const guards = createWatchdogGuards({
      recordEvent: (p, e) => wdEvents.push(e),
      notify: () => {},
      save: () => {},
    });
    const track = newNodeTrack(Date.now());
    track.resumeAt = Date.now() - 10e3; // only 10s elapsed (< 120s)
    guards.checkResume(proj, proj.nodes[1], track, Date.now());
    assert.equal(track.resumeFailed, true);
    assert.equal(wdEvents.length, 1);
    assert.equal(wdEvents[0].kind, 'W5_RESUME_FAILED');
    assert.match(wdEvents[0].summary, /Select login method/);
  });

  it('headless JS files pass syntax check and chatKey/chatScreen do not reference undefined noHeadless', () => {
    const root = path.resolve(__dirname, '../..');
    for (const rel of ['headless/proc-linux.js', 'headless/adopt-linux.js', 'headless/launch.js', 'headless/ame-headless.js', 'remote/server/mesh/launch-stage.js']) {
      cp.execFileSync(process.execPath, ['-c', path.join(root, rel)], { stdio: 'pipe' });
    }
    const src = fs.readFileSync(path.join(root, 'headless/ame-headless.js'), 'utf8');
    const keyAndScreen = src.slice(src.indexOf('async function chatKey('), src.indexOf('// ---- control API for the agent ----'));
    assert.ok(keyAndScreen.includes('async function chatScreen('));
    assert.doesNotMatch(keyAndScreen, /\bnoHeadless\b/);
  });
});
