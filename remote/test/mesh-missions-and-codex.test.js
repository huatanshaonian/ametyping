'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const { deliverPromptFor } = require('../server/mesh/helpers');
const codexCli = require('../../app/codex-cli');
const { reportMeshNodeSession } = require('../agent/hook-common');
const { createMesh } = require('../server/mesh');
const { createWeekly } = require('../server/summary/weekly');

describe('Codex Enter fix, Hook bind cache & Root-Mission hierarchy', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-missions-'));
  });

  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('Bug 1a: deliverPromptFor sanitizes @mentions to full-width for codex and opencode', () => {
    const raw = '完成后请 @master 并通知 @worker-base（保留 email a@b.com）';
    const cx = deliverPromptFor('codex', raw);
    assert.ok(cx.includes('＠master'));
    assert.ok(cx.includes('＠worker-base'));
    assert.ok(cx.includes('a@b.com'));
    assert.equal(deliverPromptFor('claude', raw), raw);
  });

  it('Bug 1b: codexCli.send retries Enter once when draft remains unsubmitted, and skips retry when already running', async () => {
    // Case 1: unsubmitted draft remains on screen -> retries Enter once
    const keys1 = [];
    const bridge1 = {
      send: async () => ({ ok: true }),
      type: async () => ({ ok: true }),
      key: async (_pid, k) => { keys1.push(k); return { ok: true }; },
      screen: async () => '› 请完成任务 A\n  ? for shortcuts',
    };
    await codexCli.send(bridge1, 100, 'line1\nline2', { settleMs: 0, verifyDelayMs: 0 });
    assert.deepEqual(keys1, ['ctrlj', 'enter', 'enter']);

    // Case 2: already running -> no duplicate Enter
    const keys2 = [];
    let reads2 = 0;
    const bridge2 = {
      send: async () => ({ ok: true }),
      type: async () => ({ ok: true }),
      key: async (_pid, k) => { keys2.push(k); return { ok: true }; },
      screen: async () => (++reads2 === 1 ? '› Ask Codex to do anything' : '• Working (2s • esc to interrupt)\n› Ask Codex to do anything'),
    };
    await codexCli.send(bridge2, 100, 'line1\nline2', { settleMs: 0, verifyDelayMs: 0 });
    assert.deepEqual(keys2, ['ctrlj', 'enter']);
    keys2.length = 0;
    const busy = await codexCli.send(bridge2, 100, 'line1\nline2', { settleMs: 0, verifyDelayMs: 0 });
    assert.equal(busy.busy, true);
    assert.deepEqual(keys2, []);
  });

  it('Bug 2: reportMeshNodeSession caches successful binding to avoid repeated RPC overhead', async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const fakeHome = path.join(tmpDir, 'home');
    fs.mkdirSync(path.join(fakeHome, '.ametyping'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.ametyping', `mesh-token-${port}`), JSON.stringify({ token: 'tok-1', port }));
    try {
      const opts = {
        sessionId: 'codex:11111111-1111-1111-1111-111111111111',
        cwd: 'G:\\CEM',
        timeoutMs: 1200,
        env: { AME_MESH_PORT: String(port), AME_PROJECT_ID: 'proj_cache_t', AME_NODE_ID: 'node_cache_t' },
        home: fakeHome,
      };
      const ok1 = await reportMeshNodeSession(opts);
      const ok2 = await reportMeshNodeSession(opts);
      assert.equal(ok1, true);
      assert.equal(ok2, true);
      assert.equal(hits, 1, 'second call should hit local cache without extra HTTP RPC');
    } finally {
      srv.close();
    }
  });

  it('Architecture: Root Project -> Child Mission inherits workspace fence, allows independent override, routes memoryOwnerId and detaches safely on delete', async () => {
    let archivedProj = null;
    const mesh = createMesh({
      dataDir: tmpDir,
      machines: new Map([
        ['huatanshaonian', { name: 'huatanshaonian', online: true }],
        ['dell97', { name: 'dell97', online: true }],
      ]),
      dispatchControl: async () => ({ ok: true }),
      onProjectArchived: (p) => { archivedProj = p; },
    });
    try {
      const rootRes = mesh.saveProject({
        name: 'CEM_PO',
        workspaces: [
          { machine: 'huatanshaonian', path: 'G:/CEM', mode: 'rw', tag: 'code' },
          { machine: 'dell97', path: '/data/CEM_1', mode: 'ro', tag: 'solver' },
        ],
      });
      assert.equal(rootRes.ok, true);
      const rootId = rootRes.project.id;

      // Create child mission without own workspaces -> inherits root workspaces & memoryOwnerId
      const mRes = mesh.saveProject({ name: 'step0_cem_base_spec', parentId: rootId });
      assert.equal(mRes.ok, true);
      const mission = mRes.project;
      assert.equal(mission.parentId, rootId);
      assert.equal(mission.parentName, 'CEM_PO');
      assert.equal(mission.memoryOwnerId, rootId);
      assert.equal(mission.inheritedWorkspaces, true);
      assert.equal(mission.workspaces.length, 2);
      assert.equal(mission.workspaces[0].inherited, true);

      // Inherited fence check: inside G:/CEM allowed, outside denied, ro write denied
      const rawMission = mesh.getProject(mission.id);
      const inhCheck = mesh.checkWorkspaceAccess(rawMission, 'huatanshaonian', 'G:/CEM/cem_base', true);
      assert.equal(inhCheck.ok, true);
      assert.equal(mesh.checkWorkspaceAccess(rawMission, 'huatanshaonian', 'D:/secret', true).ok, false);
      assert.equal(mesh.checkWorkspaceAccess(rawMission, 'dell97', '/data/CEM_1/out', true).ok, false);
      assert.equal(mesh.checkWorkspaceAccess(rawMission, 'dell97', '/data/CEM_1/out', false).ok, true);

      // Spawning a worker in an inherited child mission must NOT push cwd into child.workspaces and break inheritance
      const root2 = mesh.saveProject({
        name: 'CEM_MULTI',
        workspaces: [
          { machine: 'huatanshaonian', path: 'G:/CEM', mode: 'rw' },
          { machine: 'dell97', path: '/data/CEM_2', mode: 'rw' },
        ],
      }).project;
      const mInh = mesh.saveProject({ name: 'multi_dir_mission', parentId: root2.id }).project;
      const sp1 = await mesh.spawnWorker({
        projectId: mInh.id, machine: 'huatanshaonian', cwd: 'G:/CEM/sub1',
        tool: 'claude', alias: 'w1', prompt: 'work1', _origin: 'ui',
      });
      assert.equal(sp1.ok, true, sp1.msg);
      assert.equal(mesh.getProject(mInh.id).inheritedWorkspaces, true, 'first spawn must keep parent fence inheritance');
      const sp2 = await mesh.spawnWorker({
        projectId: mInh.id, machine: 'dell97', cwd: '/data/CEM_2/sub2',
        tool: 'claude', alias: 'w2', prompt: 'work2', _origin: 'ui',
      });
      assert.equal(sp2.ok, true, sp2.msg);
      assert.equal(mesh.getProject(mInh.id).inheritedWorkspaces, true);

      // Own workspaces on child mission replace parent fence independently (can both narrow and widen)
      mesh.saveProject({
        id: mission.id,
        name: mission.name,
        workspaces: [
          { machine: 'huatanshaonian', path: 'G:/CEM/cem_base', mode: 'rw' },
          { machine: 'huatanshaonian', path: 'D:/escape', mode: 'rw' },
        ],
      });
      const independent = mesh.getProject(mission.id);
      assert.equal(independent.inheritedWorkspaces, false);
      assert.equal(mesh.checkWorkspaceAccess(independent, 'huatanshaonian', 'G:/CEM/cem_base', true).ok, true);
      assert.equal(mesh.checkWorkspaceAccess(independent, 'huatanshaonian', 'G:/CEM/other', true).ok, false);
      assert.equal(mesh.checkWorkspaceAccess(independent, 'huatanshaonian', 'D:/escape', true).ok, true);
      assert.equal(mesh.checkWorkspaceAccess(independent, 'dell97', '/data/CEM_1/out', false).ok, false);

      // 2-level enforcement: creating child under a child normalizes to root
      const sub2 = mesh.saveProject({ name: 'nested-attempt', parentId: mission.id });
      assert.equal(sub2.project.parentId, rootId);

      // Completing child mission passes enriched project with parentId to onProjectArchived
      const comp = mesh.setProjectStatus(mission.id, 'completed', { summary: '第0步完成' });
      assert.equal(comp.ok, true);
      assert.ok(archivedProj);
      assert.equal(archivedProj.parentId, rootId);
      assert.equal(archivedProj.memoryOwnerId, rootId);

      // Deleting root project detaches child missions instead of leaving dangling parentId
      mesh.deleteProject(rootId);
      const detached = mesh.getProject(mission.id);
      assert.equal(detached.parentId, '');
    } finally {
      mesh.watchdog.stop();
    }
  });

  it('Workflow closure: mesh_status suggests parent by cwd, configureWorkspaces auto-attaches parentId, and completed missions are skipped in cwd fallback', () => {
    const mesh = createMesh({
      dataDir: tmpDir,
      machines: new Map(),
    });
    try {
      const rootRes = mesh.saveProject({
        name: 'CEM_PO',
        workspaces: [{ machine: 'huatanshaonian', path: 'G:/CEM', mode: 'rw', tag: 'code' }],
      });
      const rootId = rootRes.project.id;

      // 1. mesh_status from G:/CEM/cem_base suggests CEM_PO as parent
      const st = mesh.scopedViewFor({ machine: 'huatanshaonian', callerCwd: 'G:/CEM/cem_base' });
      assert.equal(st.ok, true);
      assert.ok(st.suggestedParent);
      assert.equal(st.suggestedParent.id, rootId);
      assert.equal(st.suggestedParent.name, 'CEM_PO');

      // 2. configureWorkspaces creating a new mission without explicit parentId auto-attaches to CEM_PO
      const cfgRes = mesh.configureWorkspaces({
        projectName: 'step1_gmres_precond',
        fromMachine: 'huatanshaonian',
        fromSessionId: 'agy:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        callerCwd: 'G:/CEM/cem_base',
      });
      assert.equal(cfgRes.ok, true);
      assert.equal(cfgRes.project.parentId, rootId);
      assert.equal(cfgRes.project.inheritedWorkspaces, true);

      // 3. Explicit parentId: "" creates a standalone root project even inside G:/CEM
      const soloRes = mesh.configureWorkspaces({
        projectName: '独立新课题',
        parentId: '',
        fromMachine: 'huatanshaonian',
        fromSessionId: 'agy:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        callerCwd: 'G:/CEM/cem_base',
      });
      assert.equal(soloRes.ok, true);
      assert.equal(soloRes.project.parentId, '');

      // 4. Completing a mission excludes it from unbound callerCwd fallback
      mesh.setProjectStatus(cfgRes.project.id, 'completed', { summary: 'done' });
      const stAfter = mesh.scopedViewFor({ machine: 'huatanshaonian', callerCwd: 'G:/CEM/cem_base' });
      assert.notEqual(stAfter.project && stAfter.project.id, cfgRes.project.id);
    } finally {
      mesh.watchdog.stop();
    }
  });

  it('Weekly sync: calls beforeWeekly hook and injects refreshed project overviews into weekly prompt', async () => {
    let seenPrompt = '';
    let savedWeek = null;
    const fakeReports = {
      get: (d) => (d === '2026-12-01' ? {
        date: d,
        headline: '推进 CEM 基座',
        projects: [{ name: 'CEM_PO', category: 'research', minutes: 90, summary: '完成 HMatrix 伴随乘', done: ['G-B1 通过'] }],
        stats: { minutes: 90, sessions: 2 },
      } : null),
      saveWeek: (w) => { savedWeek = w; },
      list: () => [],
      hasWeek: () => false,
    };
    const weekly = createWeekly({
      reports: fakeReports,
      beforeWeekly: async () => ([{
        id: 'proj_cem',
        name: 'CEM_PO',
        role: '电磁求解器核心基座',
        tracks: [{ title: 'HMatrix + Block GMRES', status: '已合入主线并验证' }],
      }]),
      ask: async (prompt) => {
        seenPrompt = prompt;
        return {
          headline: '完成 CEM 基座第 0 步',
          projects: [{ name: 'CEM_PO', category: 'research', summary: '完成基座验证', progress: ['HMatrix 伴随乘通过'] }],
          highlights: ['第 0 步全门通过'],
        };
      },
    });
    const w = await weekly.generateWeek('2026-11-30');
    assert.ok(w);
    assert.ok(savedWeek);
    assert.match(seenPrompt, /各大课题最新项目总览/);
    assert.match(seenPrompt, /CEM_PO：电磁求解器核心基座/);
    assert.match(seenPrompt, /HMatrix \+ Block GMRES\[已合入主线并验证\]/);
  });
});
