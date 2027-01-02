'use strict';
// Regression tests for the 5 AmeMesh improvements:
//   1) bg-run exit marker + check-run probe + watchdog exit replay (no false hang alerts)
//   2) slim board_post RPC (no full project) + compact/focusNode/full mesh_status
//   3) mesh_run default log path under ~/.ametyping/run-logs/ (keeps git worktree clean)
//   4) mesh_spawn excludeTools routing filter
//   5) createGitWorktree default base from main/master latest commit + explicit baseRef override
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const { createMesh } = require('../server/mesh');
const { createBgWatchdog } = require('../server/mesh/watchdog-bg');
const { createBgRuns } = require('../server/mesh/bg-runs');
const { createGitWorktree } = require('../agent/worktree');
const { createPetClient } = require('../agent/pet-client');

describe('AmeMesh 5 improvements', () => {
  let tmpDir;
  let mesh;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-five-'));
  });
  afterEach(() => {
    try { mesh && mesh.watchdog.stop(); } catch {}
    mesh = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1) watchdog replays missed bg-run exit (recentExit & check-run .exit probe) instead of reporting hang', async () => {
    let curTime = 10_000_000;
    const sent = [];
    const events = [];
    const proj = { id: 'p1', name: 'P1', nodes: [], events: [] };
    const node = { id: 'n1', alias: 'w1', role: 'worker', machine: 'pc-a', sessionId: 'codex:1', lastPostAt: 0, lastActAt: 0, lastWorkAt: 0 };
    proj.nodes.push(node);

    const bgRuns = createBgRuns({ data: { projects: [proj] } }, { now: () => curTime });
    bgRuns.handleRpc({ action: 'start', runId: 'r1', projectId: 'p1', nodeId: 'n1', pid: 999999, label: 'solver-A', logFile: '/tmp/a.log' }, { machineName: 'pc-a' });
    bgRuns.clearByEvent({ runId: 'r1', label: 'solver-A', exitCode: 1, durationMs: 42000, logFile: '/tmp/a.log', tail: 'OOM at step 5' }, 'pc-a', node, 'p1');

    const bgWatch = createBgWatchdog({
      sendToAgent: async (m, payload) => { sent.push({ m, payload }); return { ok: true }; },
      getBgRunInfo: (p, n) => bgRuns.latestForNode(p, n),
      recordEvent: (p, e) => events.push(e),
    });

    const track = { activeAlerts: new Set(), bgSince: curTime - 15 * 60e3 };
    const live = { online: true, state: 'idle', bgWaiting: true, bgStartedAt: curTime - 15 * 60e3, bgActiveAt: curTime - 15 * 60e3, steps: 3 };
    bgWatch.checkNode({ proj, node, live, track, cfg: { bgHangMin: 10 }, curTime, isIdle: true });

    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'W1_BG_EXIT_REPLAY');
    assert.match(sent[0].payload.text, /后台作业已退出（看门狗补发）/);
    assert.match(sent[0].payload.text, /退出码：1/);
    assert.match(sent[0].payload.text, /OOM at step 5/);

    // Probe path: no recentExit in memory, but agent check-run finds <log>.exit on disk
    const logPath = path.join(tmpDir, 'probe.log');
    fs.writeFileSync(`${logPath}.exit`, JSON.stringify({ exitCode: 0, label: 'probe-job', durationMs: 12000, tail: 'SELFCHECK OK' }));
    const pet = createPetClient({
      controlEnabled: true,
      petPort: 1,
      browse: { enabled: false },
      sessionFile: () => null,
      onAfterControl: () => {},
    });
    const probeRes = await pet.control({ t: 'check-run', pid: 999999, logFile: logPath, exitFile: `${logPath}.exit` });
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.exited, true);
    assert.equal(probeRes.fromExitFile, true);
    assert.equal(probeRes.exitCode, 0);
    assert.equal(probeRes.tail, 'SELFCHECK OK');

    const sent2 = [];
    const events2 = [];
    const bgWatch2 = createBgWatchdog({
      sendToAgent: async (m, payload) => {
        if (payload.t === 'check-run') return pet.control(payload);
        sent2.push({ m, payload });
        return { ok: true };
      },
      getBgRunInfo: () => ({ active: { pid: 999999, logFile: logPath, exitFile: `${logPath}.exit`, label: 'probe-job' }, recentExit: null }),
      recordEvent: (p, e) => events2.push(e),
    });
    const track2 = { activeAlerts: new Set(), bgSince: curTime - 15 * 60e3 };
    bgWatch2.checkNode({ proj, node, live, track: track2, cfg: { bgHangMin: 10 }, curTime, isIdle: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(events2[0].kind, 'W1_BG_EXIT_REPLAY');
    assert.match(sent2[0].payload.text, /SELFCHECK OK/);
  });

  it('2) board_post RPC omits bulky project; mesh_status defaults to compact and supports focusNode & detail=full', async () => {
    const machines = new Map([['pc-a', {
      name: 'pc-a', online: true, control: true, files: true,
      mcpStatus: { clients: [{ id: 'agy', present: true }, { id: 'codex', present: true }] },
      sessions: new Map([['claude-m', { id: 'claude-m', state: 'idle', lines: [], perms: [], online: true }]]),
    }]]);
    mesh = createMesh({ dataDir: tmpDir, machines, dispatchControl: async () => ({ ok: true }) });
    const proj = mesh.saveProject({ name: '瘦身测试' }).project;
    const m = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'claude-m', role: 'master', alias: '主控' }).node;
    const arch = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'old-1', role: 'worker', alias: 'old-w', archived: true, goal: 'G'.repeat(500) }).node;
    assert.ok(arch);

    // board_post via fromAgentRpc must NOT attach `project`
    const replies = [];
    const mockWs = { send: (raw) => replies.push(JSON.parse(raw)) };
    await mesh.fromAgentRpc('pc-a', {
      t: 'mesh-req', rid: 'bp1', op: 'board_post', projectId: proj.id, fromNodeId: m.id, sessionId: 'claude-m', text: '测试发帖瘦身',
    }, mockWs);
    assert.equal(replies[0].ok, true);
    assert.ok(replies[0].entry);
    assert.equal(replies[0].project, undefined, 'board_post RPC must not return full project');

    // compact status hides archived nodes and summarizes events
    const compact = mesh.scopedViewFor({ projectId: proj.id, nodeId: m.id, machine: 'pc-a', sessionId: 'claude-m' });
    assert.equal(compact.detail, 'compact');
    assert.equal(compact.project.nodes.length, 1);
    assert.equal(compact.project.archivedNodesCount, 1);
    assert.equal(compact.project.events, undefined);
    assert.ok(Array.isArray(compact.project.recentEvents));

    // focusNode inspects even an archived node in detail
    const focused = mesh.scopedViewFor({ projectId: proj.id, nodeId: m.id, machine: 'pc-a', sessionId: 'claude-m', focusNode: 'old-w' });
    assert.equal(focused.project.nodes.length, 1);
    assert.equal(focused.project.nodes[0].alias, 'old-w');
    assert.equal(focused.project.nodes[0].goal.length, 500);

    // detail=full restores full node list & events
    const full = mesh.scopedViewFor({ projectId: proj.id, nodeId: m.id, machine: 'pc-a', sessionId: 'claude-m', detail: 'full' });
    assert.equal(full.detail, 'full');
    assert.equal(full.project.nodes.length, 2);
    assert.ok(Array.isArray(full.project.events));
  });

  it('4) mesh_spawn excludeTools skips excluded harnesses and rejects conflicting explicit tool', async () => {
    const machines = new Map([['pc-a', {
      name: 'pc-a', online: true, control: true, files: true,
      mcpStatus: { clients: [{ id: 'agy', present: true }, { id: 'codex', present: true }] },
      sessions: new Map([['claude-m', { id: 'claude-m', state: 'idle', lines: [], perms: [], online: true }]]),
    }]]);
    mesh = createMesh({ dataDir: tmpDir, machines, dispatchControl: async () => ({ ok: true }) });
    mesh.modelRouter.savePools({
      flagship: [
        { harness: 'codex', model: 'gpt-6.3-astra-medium', magpieProvider: 'openai' },
        { harness: 'agy', model: 'gemini-4-neon-medium', magpieProvider: 'agy' },
      ],
    });
    const proj = mesh.saveProject({ name: '排除测试', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'claude-m', role: 'master', alias: '主控' });

    const conflict = await mesh.spawnWorker({
      projectId: proj.id, fromMachine: 'pc-a', fromSessionId: 'claude-m',
      machine: 'pc-a', cwd: 'D:\\repo', pool: 'flagship', tool: 'codex', excludeTools: ['codex'],
      alias: 'bad', goal: 'g', prompt: 'p',
    });
    assert.equal(conflict.ok, false);
    assert.match(conflict.msg, /冲突/);

    const ok = await mesh.spawnWorker({
      projectId: proj.id, fromMachine: 'pc-a', fromSessionId: 'claude-m',
      machine: 'pc-a', cwd: 'D:\\repo', pool: 'flagship', excludeTools: ['codex'],
      alias: 'no-codex', goal: 'g', prompt: 'p',
    });
    assert.equal(ok.ok, true, ok.msg);
    assert.equal(ok.node.tool, 'agy');
    assert.deepEqual(ok.node.route.excludeTools, ['codex']);
  });

  it('5) createGitWorktree defaults to main/master latest commit even when HEAD is on an older branch, and honors explicit baseRef', () => {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => cp.execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'master');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
    git('add', 'a.txt');
    git('commit', '-m', 'c1');
    const c1 = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'old-branch');
    git('checkout', 'master');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'v2\n');
    git('add', 'a.txt');
    git('commit', '-m', 'c2');
    const c2 = git('rev-parse', 'HEAD');
    // Move repo HEAD back to old-branch (c1) — simulating a stale checked-out branch
    git('checkout', 'old-branch');
    assert.equal(git('rev-parse', 'HEAD'), c1);

    // Default (no baseRef): must branch from master latest (c2), NOT stale HEAD (c1)
    const wtDefault = createGitWorktree(repo, 'from-trunk', 'feat/trunk-test');
    assert.equal(wtDefault.ok, true, wtDefault.msg);
    assert.equal(wtDefault.worktreeBaseBranch, 'master');
    assert.equal(wtDefault.worktreeBaseSha, c2);
    assert.equal(cp.execFileSync('git', ['-C', wtDefault.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), c2);

    // Explicit baseRef='HEAD': branches from current HEAD (c1)
    const wtHead = createGitWorktree(repo, 'from-head', 'feat/head-test', 'HEAD');
    assert.equal(wtHead.ok, true, wtHead.msg);
    assert.equal(wtHead.worktreeBaseBranch, 'HEAD');
    assert.equal(wtHead.worktreeBaseSha, c1);
    assert.equal(cp.execFileSync('git', ['-C', wtHead.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), c1);
  });
});
