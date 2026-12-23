'use strict';
// Regressions for the 2026-12 field report (7 AmeMesh issues):
// 1 cross-harness / stale auto-binding + W5 resume of another harness's session
// 2 quota cooldowns survive a restart; explicit tool records the role's default pool
// 3 spawn timeout closes the window and hands off once; launch PID close fallback
// 4 gitAudit: MSYS repo root, commits since baseline, claim adopts the task contract
// 5 Claude folder trust for mesh launches
// 6 watchdog does not revive sessions it never saw alive unless they have work waiting
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createMeshTopology } = require('../server/mesh/topology');
const { createWatchdog, createMesh } = require('../server/mesh');
const { createModelRouter } = require('../server/mesh-model-router');
const { evaluateGitAudit } = require('../server/mesh/helpers');
const { collectGitAudit, closeByLaunchPidWin32, parseTasklistImage } = require('../agent/worktree');
const { createGitBaselines } = require('../agent/git-baselines');
const { ensureClaudeTrust } = require('../../app/claude-trust');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID_OLD = '0a0a0a0a-1111-4222-8333-444444444444';
const UUID_NEW = '0b0b0b0b-1111-4222-8333-444444444444';

describe('1. late auto-binding (maybeBindNodeSession)', () => {
  function setup(sessionsAt) {
    const t0 = Date.now();
    const node = { id: 'node_aaaa1111', machine: 'pc1', sessionId: '', role: 'worker', tool: 'agy', alias: 'w', createdAt: t0, updatedAt: t0 };
    const data = { projects: [{ id: 'proj_1', status: 'active', nodes: [node], edges: [], tasks: [] }] };
    let saves = 0;
    const sessions = sessionsAt(t0);
    const machines = new Map([['pc1', { online: true, sessions: new Map(sessions.map((s) => [s.id, s])) }]]);
    const topo = createMeshTopology({ data, save: () => { saves += 1; }, machines });
    return { topo, node, t0, saves: () => saves };
  }

  it('refuses a session of another harness', () => {
    const { topo, node } = setup((t0) => [{ id: UUID_NEW, t0 }]);
    topo.resolveCaller({ projectId: 'proj_1', nodeId: node.id, machine: 'pc1', sessionId: UUID_NEW });
    assert.equal(node.sessionId, '', 'a bare Claude UUID must not bind to an agy node');
  });

  it('refuses a session that started well before the node was created', () => {
    const { topo, node } = setup((t0) => [{ id: `agy:${UUID_OLD}`, t0: t0 - 3 * 24 * 3600e3 }]);
    topo.resolveCaller({ projectId: 'proj_1', nodeId: node.id, machine: 'pc1', sessionId: `agy:${UUID_OLD}` });
    assert.equal(node.sessionId, '');
  });

  it('binds a fresh session of the same harness', () => {
    const { topo, node, saves } = setup((t0) => [{ id: `agy:${UUID_NEW}`, t0: t0 + 2000 }]);
    topo.resolveCaller({ projectId: 'proj_1', nodeId: node.id, machine: 'pc1', sessionId: `agy:${UUID_NEW}` });
    assert.equal(node.sessionId, `agy:${UUID_NEW}`);
    assert.equal(saves(), 1);
  });
});

describe('1+6. watchdog W5 guards', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wd-guard-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup(nodeExtra = {}, { jobs = false } = {}) {
    let curTime = 1_000_000;
    const node = { id: 'node_w1', machine: 'pc1', sessionId: UUID_NEW, role: 'worker', tool: 'claude', reviewStatus: 'running', ...nodeExtra };
    const proj = { id: 'proj_w', name: 'W', status: 'active', nodes: [node], tasks: [], edges: [] };
    const live = new Map([[`pc1|${node.sessionId}`, { online: true, state: 'history' }]]);
    const sent = [];
    const events = [];
    const wd = createWatchdog({
      dataDir: dir,
      getProjects: () => [proj],
      getMachines: () => new Map([['pc1', { online: true }]]),
      liveSessionOf: (m, s) => live.get(`${m}|${s}`) || null,
      sendToAgent: async (m, p) => { sent.push(p); return { ok: true }; },
      recordEvent: (p, e) => events.push(e),
      now: () => curTime,
      startupGraceMs: 0,
      reconnectGraceMs: 0,
      hasPendingJobs: () => jobs,
    });
    return { wd, node, proj, live, sent, events, advance: (ms) => { curTime += ms; } };
  }

  it('a session already ended at the first look (restart / watchdog resume) is left in history (and flagged)', () => {
    const { wd, sent, node, advance } = setup();
    wd.tick();
    advance(60e3); // exitConfirmSec
    wd.tick();
    assert.equal(sent.length, 0, 'not reopened');
    assert.equal(node.watchdogAlert.code, 'W5_CLOSED', 'the user is told it is closed (2026-12-21 audit)');
  });

  it('...but is revived once when it has unread inbox messages', () => {
    const { wd, sent, node, advance } = setup({ inbox: [{ text: 'hi' }] });
    wd.tick();
    advance(60e3);
    wd.tick();
    assert.equal(sent.length, 1);
    assert.equal(node.watchdogAlert.code, 'W5_RESTARTED');
  });

  it('...and not while one of its background jobs is still running', () => {
    const { wd, sent, proj, node, advance } = setup({}, { jobs: true });
    proj.tasks.push({ id: 't1', ownerNodeId: node.id, status: 'in_progress' });
    wd.tick();
    advance(60e3);
    wd.tick();
    assert.equal(sent.length, 0);
  });

  it('an exit observed live still restarts (seen alive, then history)', () => {
    const { wd, sent, live, node, advance } = setup();
    live.set(`pc1|${node.sessionId}`, { online: true, state: 'working' });
    wd.tick();
    advance(60e3);
    live.set(`pc1|${node.sessionId}`, { online: true, state: 'history' });
    wd.tick();
    assert.equal(sent.length, 0, 'not before exitConfirmSec');
    advance(60e3);
    wd.tick();
    assert.equal(sent.length, 1);
  });

  it('never resumes a session of another harness than the node (empty shell window)', () => {
    const { wd, sent, live, node, events, advance } = setup({ tool: 'agy' });
    live.set(`pc1|${node.sessionId}`, { online: true, state: 'working' });
    wd.tick();
    advance(60e3);
    live.set(`pc1|${node.sessionId}`, { online: true, state: 'history' });
    wd.tick();
    advance(60e3);
    wd.tick();
    wd.tick();
    assert.equal(sent.length, 0);
    assert.equal(node.watchdogAlert.code, 'W5_TOOL_MISMATCH');
    assert.equal(events.filter((e) => e.kind === 'W5_TOOL_MISMATCH').length, 1);
  });
});

describe('2. quota cooldowns', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cooldown-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('a cooldown survives a new router instance (server restart) and expires on time', () => {
    let t = 5_000_000;
    const r1 = createModelRouter({ dataDir: dir, now: () => t });
    r1.markCooldown('claude', 'opus', '5h limit', t + 3600e3);
    const r2 = createModelRouter({ dataDir: dir, now: () => t });
    assert.equal(r2.evaluateToolQuota('claude', 'opus').status, 'cooldown');
    // an explicit tool without a model runs the default model: any cooldown of that harness blocks it
    assert.equal(r2.evaluateToolQuota('claude', '').healthy, false);
    assert.equal(r2.evaluateToolQuota('codex', '').status === 'cooldown', false);
    t += 3601e3;
    const r3 = createModelRouter({ dataDir: dir, now: () => t });
    assert.notEqual(r3.evaluateToolQuota('claude', 'opus').status, 'cooldown');
    r2.resetCooldown('claude');
    const r4 = createModelRouter({ dataDir: dir, now: () => t - 3601e3 });
    assert.notEqual(r4.evaluateToolQuota('claude', 'opus').status, 'cooldown');
  });
});

describe('2+3. spawn with explicit tool, spawn timeout', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-spawn-to-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup() {
    const calls = [];
    const machines = new Map([['pc-a', { name: 'pc-a', online: true, control: true, files: true, sessions: new Map([['agy:m1', { id: 'agy:m1', state: 'idle', lines: [], perms: [] }]]) }]]);
    const mesh = createMesh({
      dataDir: dir,
      machines,
      dispatchControl: async (m, payload) => {
        calls.push(payload);
        if (payload.t === 'mesh-close-node') return { ok: true, closed: true };
        if (payload.t === 'launch') return { ok: true, launchPid: 4321 };
        return { ok: true };
      },
    });
    mesh.modelRouter.savePools({
      'fast-coder': [{ harness: 'claude', model: 'sonnet' }, { harness: 'claude', model: 'haiku' }],
      flagship: [{ harness: 'claude', model: 'opus' }],
    });
    const proj = mesh.saveProject({ name: 'SpawnTO', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'agy:m1', role: 'master', alias: 'master', tool: 'agy', cwd: 'D:\\repo' });
    return { mesh, proj, calls };
  }

  it('explicit tool records the role default pool and the launch PID', async () => {
    const { mesh, proj, calls } = setup();
    const r = await mesh.spawnWorker({ projectId: proj.id, machine: 'pc-a', cwd: 'D:\\repo', tool: 'claude', model: 'sonnet', goal: 'g', alias: 'w1' });
    assert.equal(r.ok, true, r.msg);
    const n = mesh.getProject(proj.id).nodes.find((x) => x.alias === 'w1');
    assert.equal(n.pool, 'fast-coder');
    assert.equal(n.launchPid, 4321);
    assert.ok(n.launchAt > 0);
    assert.ok(calls.some((c) => c.t === 'launch'));
  });

  it('a window that never binds is handed off once inside the pool, then blocked and closed', async () => {
    const { mesh, proj, calls } = setup();
    const w = mesh.upsertNode(proj.id, { machine: 'pc-a', alias: 'w', role: 'worker', tool: 'claude', model: 'sonnet', pool: 'fast-coder', cwd: 'D:\\repo' }).node;
    w.launchAt = Date.now() - 400e3;
    w.launchPid = 777;
    mesh.watchdog.tick();
    await sleep(150);
    let p = mesh.getProject(proj.id);
    const succ = p.nodes.find((n) => n.handoffFrom === w.id);
    assert.ok(succ, 'handed off');
    assert.equal(succ.model, 'haiku');
    assert.equal(succ.spawnRetryOf, w.id);
    const close1 = calls.find((c) => c.t === 'mesh-close-node' && c.nodeId === w.id);
    assert.ok(close1, 'empty window closed');
    assert.equal(close1.launchPid, 777);
    assert.ok(p.events.some((e) => e.kind === 'SPAWN_TIMEOUT'));

    const launches = calls.filter((c) => c.t === 'launch').length;
    const s = mesh.upsertNode(proj.id, { id: succ.id }).node; // the stored node (getProject returns a view)
    s.launchAt = Date.now() - 400e3;
    mesh.watchdog.tick();
    await sleep(150);
    p = mesh.getProject(proj.id);
    const s2 = p.nodes.find((n) => n.id === succ.id);
    assert.equal(calls.filter((c) => c.t === 'launch').length, launches, 'no second retry');
    assert.equal(s2.reviewStatus, 'blocked');
    assert.equal(s2.watchdogAlert.code, 'SPAWN_TIMEOUT');
    mesh.watchdog.tick();
    await sleep(50);
    assert.equal(mesh.getProject(proj.id).events.filter((e) => e.kind === 'SPAWN_TIMEOUT').length, 2, 'blocked node is not fired again');
  });

  it('7. a project with an SMB share on the machine never gets Codex', async () => {
    const { mesh, proj, calls } = setup();
    mesh.modelRouter.savePools({ 'fast-coder': [{ harness: 'codex', model: 'gpt-x' }, { harness: 'claude', model: 'sonnet' }] });
    mesh.configureWorkspaces({ projectId: proj.id, workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }, { machine: 'pc-a', path: '\\\\192.168.114.6\\hpc_storage', mode: 'ro' }], _origin: 'ui' });
    const p0 = mesh.getProject(proj.id);
    assert.ok(p0.workspaces.some((w) => /^\\\\/.test(w.path)), 'UNC workspace stored: ' + JSON.stringify(p0.workspaces));
    const bad = await mesh.spawnWorker({ projectId: proj.id, machine: 'pc-a', cwd: 'D:\\repo', tool: 'codex', goal: 'g', alias: 'cx' });
    assert.equal(bad.ok, false);
    assert.match(bad.msg, /SMB/);
    const r = await mesh.spawnWorker({ projectId: proj.id, machine: 'pc-a', cwd: 'D:\\repo', pool: 'fast-coder', goal: 'g', alias: 'w7' });
    assert.equal(r.ok, true, r.msg);
    const launch = calls.filter((c) => c.t === 'launch').pop();
    assert.equal(launch.tool, 'claude');
  });

  it('launchPid survives the agent result relay', async () => {
    const sent = [];
    const sock = { readyState: 1, remoteControlAllowed: true, send: (s) => sent.push(JSON.parse(s)) };
    const machines = new Map([['pc1', { online: true, sockets: new Set([sock]) }]]);
    const relay = require('../server/mesh/topology/relay').createTopologyRelay({ machines });
    const p = relay.sendToAgent('pc1', { t: 'launch', cwd: 'D:/r' });
    relay.fromAgentResult('pc1', { t: 'result', rid: sent[0].rid, ok: true, msg: 'x', launchPid: 55 });
    assert.equal((await p).launchPid, 55);
  });
});

describe('3. launch PID close fallback (agent)', () => {
  it('parses tasklist CSV and refuses a PID reused by an unrelated program', async () => {
    assert.equal(parseTasklistImage('"powershell.exe","123","Console","1","80,080 K"\r\n'), 'powershell.exe');
    assert.equal(parseTasklistImage('INFO: No tasks are running which match the specified criteria.'), '');
    const killed = [];
    const exec = async (file, args) => {
      if (file === 'tasklist.exe') return { stdout: '"chrome.exe","999","Console","1","1 K"' };
      killed.push(args);
      return { stdout: '' };
    };
    const r = await closeByLaunchPidWin32(999, { exec, alive: () => true });
    assert.equal(r.closed, false);
    assert.equal(killed.length, 0);
    const exec2 = async (file, args) => (file === 'tasklist.exe' ? { stdout: '"powershell.exe","998","Console","1","1 K"' } : (killed.push(args), { stdout: '' }));
    let alive = true;
    const r2 = await closeByLaunchPidWin32(998, { exec: exec2, alive: () => { const a = alive; alive = false; return a; } });
    assert.equal(r2.closed, true);
    assert.deepEqual(killed[0], ['/PID', '998', '/T', '/F']);
  });
});

describe('4. gitAudit', () => {
  it('an MSYS-style repo root (/g/repo) still makes absolute boundaries relative', () => {
    const r = evaluateGitAudit({ cwd: 'G:/repo/sub' },
      { checked: true, isGit: true, repoRoot: '/g/repo', changedFiles: ['sub/geogen/a.py'] },
      ['G:/repo/sub/geogen'], []);
    assert.equal(r.ok, true, JSON.stringify(r.outOfBounds));
  });

  it('a clean tree whose HEAD moved since the baseline is not reported as "no changes"', () => {
    const node = { cwd: 'D:/r', gitBaseline: { files: [], headSha: 'a'.repeat(40) } };
    const r = evaluateGitAudit(node, { checked: true, isGit: true, repoRoot: 'D:/r', headSha: 'b'.repeat(40), changedFiles: [] }, ['src'], []);
    assert.equal(r.emptyChange, false);
    assert.equal(r.committedUnlisted, true);
    const same = evaluateGitAudit(node, { checked: true, isGit: true, repoRoot: 'D:/r', headSha: 'a'.repeat(40), changedFiles: [] }, ['src'], []);
    assert.equal(same.emptyChange, true);
  });

  it('collectGitAudit lists commits since a node baseline for a node working in place', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-ga-inplace-'));
    try {
      const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' }).trim();
      git('init', '-q');
      fs.writeFileSync(path.join(repo, 'a.txt'), '1');
      git('add', '.');
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      fs.mkdirSync(path.join(repo, 'src'));
      fs.writeFileSync(path.join(repo, 'src', 'b.txt'), '2');
      git('add', '.');
      git('commit', '-qm', 'work');
      assert.deepEqual(collectGitAudit(repo).committedFiles, []);
      const audit = collectGitAudit(repo, { baseSha: base });
      assert.deepEqual(audit.committedFiles, ['src/b.txt']);
      const r = evaluateGitAudit({ cwd: repo }, audit, ['src'], []);
      assert.equal(r.ok, true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('git-baselines store keeps the latest HEAD per node', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-gb-'));
    try {
      const gb = createGitBaselines({ file: path.join(d, 'b.json') });
      assert.equal(gb.record('node_abcd1234', 'c'.repeat(40)), true);
      assert.equal(gb.record('bad id', 'c'.repeat(40)), false);
      gb.record('node_abcd1234', 'd'.repeat(40));
      assert.equal(gb.headOf('node_abcd1234'), 'd'.repeat(40));
      assert.equal(gb.headOf('node_zzzz9999'), '');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('claim hands the task contract and a fresh baseline to the reused node', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-claim-'));
    try {
      const mesh = createMesh({ dataDir: dir, machines: new Map(), dispatchControl: async () => ({ ok: true }) });
      const proj = mesh.saveProject({ name: 'Claim', workspaces: [{ machine: 'pc1', path: 'D:\\repo', mode: 'rw' }] }).project;
      const w = mesh.upsertNode(proj.id, { machine: 'pc1', sessionId: UUID_NEW, alias: 'w', role: 'worker', tool: 'claude', boundaries: ['t2/'], verifierNodeId: 'node_old' }).node;
      const v = mesh.upsertNode(proj.id, { machine: 'pc1', sessionId: UUID_OLD, alias: 'v', role: 'verifier', tool: 'claude' }).node;
      const t = (await mesh.manageTask({ projectId: proj.id, action: 'add', title: 'T3', boundaries: ['t3/'], doneWhen: ['1. x'], verifierNodeId: 'v' })).task;
      const r = await mesh.manageTask({ projectId: proj.id, action: 'claim', taskId: t.id, fromNodeId: w.id, fromMachine: 'pc1', fromSessionId: UUID_NEW,
        gitBaseline: { checked: true, isGit: true, changedFiles: ['t2/x.js'], fingerprints: { 't2/x.js': '1:2' }, headSha: 'e'.repeat(40) } });
      assert.equal(r.ok, true, r.msg);
      const n = mesh.getProject(proj.id).nodes.find((x) => x.id === w.id);
      assert.deepEqual(n.boundaries, ['t3/']);
      assert.deepEqual(n.doneWhen, ['1. x']);
      assert.equal(n.verifierNodeId, v.id);
      assert.equal(n.currentTaskId, t.id);
      assert.deepEqual(n.gitBaseline.files, ['t2/x.js']);
      assert.equal(n.gitBaseline.headSha, 'e'.repeat(40));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('5. Claude folder trust for mesh launches', () => {
  it('adds only the folder entry, keeps everything else, and is idempotent', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-ctrust-'));
    try {
      const file = path.join(d, '.claude.json');
      const orig = { numStartups: 3, projects: { 'D:\\other': { hasTrustDialogAccepted: true, allowedTools: ['x'] } }, oauthAccount: { a: 1 } };
      fs.writeFileSync(file, JSON.stringify(orig, null, 2));
      const target = path.join(d, 'work');
      const r1 = ensureClaudeTrust(target, { file });
      assert.equal(r1.changed, true, r1.msg);
      const after = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(after.projects[path.resolve(target)].hasTrustDialogAccepted, true);
      assert.deepEqual(after.projects['D:\\other'], orig.projects['D:\\other']);
      assert.deepEqual(after.oauthAccount, orig.oauthAccount);
      assert.equal(after.numStartups, 3);
      const r2 = ensureClaudeTrust(target, { file });
      assert.equal(r2.changed, false);
      fs.writeFileSync(file, '{ broken');
      assert.equal(ensureClaudeTrust(target, { file }).ok, false);
      assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
