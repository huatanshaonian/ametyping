'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');

describe('AmeMesh standardized handoff & error-state quota failover', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-handoff-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupHarness({ failTools = new Set(), accounts = [] } = {}) {
    const calls = [];
    const machines = new Map([
      ['pc-a', {
        name: 'pc-a',
        online: true,
        control: true,
        files: true,
        sessions: new Map([
          ['agy:master-1', { id: 'agy:master-1', label: 'Master', state: 'idle', lines: [], perms: [] }],
          ['codex:w1', {
            id: 'codex:w1',
            label: 'Worker1',
            state: 'error',
            lastAct: 'Free usage limit reached',
            lines: [{ text: 'Finished step 1 edits' }, { text: 'Error: Free usage limit reached' }],
            perms: [],
          }],
        ]),
      }],
    ]);
    const mesh = createMesh({
      dataDir: tmpDir,
      machines,
      getMagpie: () => ({ status: () => ({ accounts }) }),
      dispatchControl: async (machineName, payload) => {
        calls.push({ machine: machineName, payload });
        if (payload.t === 'launch' && failTools.has(payload.tool)) {
          return { ok: false, msg: `429 ${payload.tool} launch failed` };
        }
        if (payload.t === 'mesh-close-node') {
          return { ok: true, closed: true, count: 1 };
        }
        return { ok: true, msg: 'ok' };
      },
      onChange: () => {},
      audit: () => {},
    });
    const proj = mesh.saveProject({
      name: 'HandoffTest',
      workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }],
    }).project;
    const master = mesh.upsertNode(proj.id, {
      machine: 'pc-a',
      sessionId: 'agy:master-1',
      alias: 'master',
      role: 'master',
      tool: 'agy',
      cwd: 'D:\\repo',
    }).node;
    return { mesh, proj, master, machines, calls };
  }

  it('Master mesh_review(action="handoff") inherits contract, transfers tasks/verifier/track, pins boardRefs, archives old node, and links handoff edge', async () => {
    const { mesh, proj, master, calls } = setupHarness({
      accounts: [
        { provider: 'openai', status: 'ok', windows: [{ name: '5h', remaining: 5, limit: 100, display: '5%' }] },
        { provider: 'agy', source: 'local-cli', status: 'ok', windows: [{ name: 'Gemini 5h', pool: 'gemini', remaining: 30, limit: 100, display: '30%' }] },
        { provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100, display: '90%' }] },
      ],
    });
    mesh.modelRouter.savePools({
      'fast-coder': [
        { harness: 'agy', model: 'gemini-4-hydrogen-medium', magpieProvider: 'antigravity' },
        { harness: 'codex', model: 'gpt-6.1-terra', magpieProvider: 'openai' },
        { harness: 'claude', model: 'sonnet', magpieProvider: 'claude' },
      ],
    });

    const w1 = mesh.upsertNode(proj.id, {
      machine: 'pc-a',
      sessionId: 'codex:w1',
      alias: 'coder-a',
      role: 'worker',
      tool: 'codex',
      model: 'gpt-6.1-terra',
      pool: 'fast-coder',
      cwd: 'D:\\repo',
      goal: '实现路由模块',
      stopCondition: '单测全绿后汇报',
      worktreeBranch: 'feat/router',
      boundaries: ['remote/server/mesh/quota-scorer.js'],
      doneWhen: ['1. 单测全绿', '2. 卫生门禁通过'],
      checks: ['node --test remote/test/mesh-model-router.test.js'],
    }).node;
    const w2 = mesh.upsertNode(proj.id, {
      machine: 'pc-a',
      sessionId: '',
      alias: 'coder-b',
      role: 'worker',
      tool: 'agy',
      verifierNodeId: w1.id,
    }).node;

    // Post board entries and attach a task owned by w1
    const p1 = await mesh.postBoard({ projectId: proj.id, fromNodeId: master.id, text: '架构基准：四档余量分层规则' });
    const p2 = await mesh.postBoard({ projectId: proj.id, fromNodeId: w1.id, text: '已完成前半段实现，遇到 5h 限额' });
    const tRes = await mesh.manageTask({
      projectId: proj.id,
      action: 'add',
      taskId: 'T1',
      title: '完成路由单测',
      ownerNodeId: w1.id,
      status: 'in_progress',
      boardRefs: [p1.entry.seq],
    });
    assert.equal(tRes.ok, true);

    const hr = await mesh.reviewNode({
      projectId: proj.id,
      nodeId: w1.id,
      action: 'handoff',
      boardRefs: [p1.entry.seq, p2.entry.seq],
      note: '从 #2 的断点继续补完单测',
      fromNodeId: master.id,
    });
    assert.equal(hr.ok, true);
    assert.equal(hr.action, 'handoff');
    // Picks claude:sonnet (90% ample) over agy (30% moderate) and excludes exhausted codex
    assert.equal(hr.toNode.tool, 'claude');
    assert.equal(hr.toNode.model, 'sonnet');
    assert.equal(hr.toNode.alias, 'coder-a-r2');
    assert.equal(hr.toNode.handoffFrom, w1.id);
    assert.deepEqual(hr.transferredTasks, ['T1']);
    assert.deepEqual(hr.transferredVerifiers, [w2.id]);
    assert.deepEqual(hr.boardRefs, [p1.entry.seq, p2.entry.seq]);
    assert.equal(hr.terminalClosed, true);

    // Check launch payload includes contract, pinned boardRefs, seqList directive, git status check, and env
    const launchCall = calls.find((c) => c.payload.t === 'launch');
    assert.ok(launchCall);
    assert.equal(launchCall.payload.env.AME_MESH_WORKER, '1');
    assert.equal(launchCall.payload.meshEnv.AME_NODE_ID, hr.toNode.id);
    assert.match(launchCall.payload.prompt, /标准化交接接力/);
    assert.match(launchCall.payload.prompt, /mesh_board_read\(seqList=\[1, 2\]\)/);
    assert.match(launchCall.payload.prompt, /git status \/ git diff/);
    assert.match(launchCall.payload.prompt, /从 #2 的断点继续补完单测/);
    assert.match(launchCall.payload.prompt, /feat\/router/);

    // Check predecessor archived + edges + transferred pointers on live project
    const updatedProj = mesh.getProject(proj.id);
    const oldNode = updatedProj.nodes.find((n) => n.id === w1.id);
    const newNode = updatedProj.nodes.find((n) => n.id === hr.toNode.id);
    const peerNode = updatedProj.nodes.find((n) => n.id === w2.id);
    assert.equal(oldNode.archived, true);
    assert.equal(oldNode.handoffTo, newNode.id);
    assert.equal(newNode.handoffFrom, w1.id);
    assert.deepEqual(newNode.boundaries, ['remote/server/mesh/quota-scorer.js']);
    assert.equal(peerNode.verifierNodeId, newNode.id);
    assert.equal(updatedProj.tasks.find((t) => t.id === 'T1').ownerNodeId, newNode.id);
    assert.ok(updatedProj.edges.some((e) => e.from === w1.id && e.to === newNode.id && e.type === 'handoff'));
    assert.ok(updatedProj.edges.some((e) => e.from === master.id && e.to === newNode.id && e.type === 'master-worker'));
    assert.ok(calls.some((c) => c.payload.t === 'mesh-close-node' && c.payload.nodeId === w1.id));
  });

  it('watchdog triggers auto-handoff when non-master node lands in error state with quota error, and cleans up failed launch candidates', async () => {
    const { mesh, proj, calls } = setupHarness({
      failTools: new Set(['agy']),
      accounts: [
        { provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 85, limit: 100, display: '85%' }] },
      ],
    });
    mesh.modelRouter.savePools({
      'fast-coder': [
        { harness: 'codex', model: 'gpt-6.1-terra', magpieProvider: 'openai' },
        { harness: 'agy', model: 'gemini-4-hydrogen-medium', magpieProvider: 'antigravity' },
        { harness: 'claude', model: 'sonnet', magpieProvider: 'claude' },
      ],
    });

    const w1 = mesh.upsertNode(proj.id, {
      machine: 'pc-a',
      sessionId: 'codex:w1', // state='error', lastAct='Free usage limit reached'
      alias: 'worker-err',
      role: 'worker',
      tool: 'codex',
      model: 'gpt-6.1-terra',
      pool: 'fast-coder',
      cwd: 'D:\\repo',
      goal: '处理异常回落',
    }).node;

    // Run a single watchdog tick -> detects error-state quota error and invokes handleQuotaExhausted -> handoffNode
    mesh.watchdog.tick();
    await new Promise((r) => setTimeout(r, 80));

    // AGY launch failed and was cleaned up; Claude succeeded as worker-err-r2
    const updatedProj = mesh.getProject(proj.id);
    const activeWorkers = updatedProj.nodes.filter((n) => n.role === 'worker' && !n.archived);
    assert.equal(activeWorkers.length, 1);
    assert.equal(activeWorkers[0].tool, 'claude');
    assert.equal(activeWorkers[0].alias, 'worker-err-r2');
    assert.equal(updatedProj.nodes.find((n) => n.id === w1.id).archived, true);
    assert.ok(calls.some((c) => c.payload.t === 'launch' && c.payload.tool === 'agy'));
    assert.ok(calls.some((c) => c.payload.t === 'launch' && c.payload.tool === 'claude'));
  });

  it('blocks handoff on master and protects actively running worker terminal unless forceClose=true', async () => {
    const { mesh, proj, master, machines } = setupHarness();
    const resMaster = await mesh.reviewNode({ projectId: proj.id, nodeId: master.id, action: 'handoff', fromNodeId: master.id });
    assert.equal(resMaster.ok, false);
    assert.match(resMaster.msg, /主控/);

    machines.get('pc-a').sessions.set('claude:busy-1', { id: 'claude:busy-1', label: 'Busy', state: 'working', lastAct: 'editing...', lines: [], perms: [] });
    const busy = mesh.upsertNode(proj.id, {
      machine: 'pc-a',
      sessionId: 'claude:busy-1',
      alias: 'busy-w',
      role: 'worker',
      tool: 'claude',
      pool: 'fast-coder',
      cwd: 'D:\\repo',
    }).node;

    const blocked = await mesh.reviewNode({ projectId: proj.id, nodeId: busy.id, action: 'handoff', fromNodeId: master.id });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.activeSession, true);

    // Passing closeTerminal=false allows handoff without killing active window
    const allowed = await mesh.reviewNode({ projectId: proj.id, nodeId: busy.id, action: 'handoff', closeTerminal: false, fromNodeId: master.id });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.terminalClosed, false);
  });

  it('handoff preserves predecessor gitBaseline.headSha and injects protocol + dynamic AME_CPUS envelope so committed predecessor edits pass gitAudit', async () => {
    const { mesh, proj, master, calls } = setupHarness({
      accounts: [{ provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100, display: '90%' }] }],
    });
    mesh.modelRouter.savePools({
      'fast-coder': [
        { harness: 'codex', model: 'gpt-6.1-terra', magpieProvider: 'openai' },
        { harness: 'claude', model: 'sonnet', magpieProvider: 'claude' },
      ],
    });
    const baseSha = '1111111111111111111111111111111111111111';
    const afterCommitSha = '2222222222222222222222222222222222222222';
    const w1 = mesh.upsertNode(proj.id, {
      machine: 'pc-a',
      sessionId: 'codex:w1',
      alias: 'worker-git',
      role: 'worker',
      tool: 'codex',
      model: 'gpt-6.1-terra',
      pool: 'fast-coder',
      cwd: 'D:\\repo',
      boundaries: ['src/solver.py'],
      doneWhen: ['1. 单测通过'],
    }).node;
    // Simulate gitBaseline captured when w1 first launched before w1 committed its work
    w1.gitBaseline = { files: [], fingerprints: {}, headSha: baseSha, capturedAt: Date.now() };

    const hr = await mesh.reviewNode({
      projectId: proj.id,
      nodeId: w1.id,
      action: 'handoff',
      pool: 'fast-coder',
      fromNodeId: master.id,
    });
    assert.equal(hr.ok, true, hr.msg);
    const launchCall = calls.find((c) => c.payload.t === 'launch' && c.payload.meshEnv && c.payload.meshEnv.AME_NODE_ID === hr.toNode.id);
    assert.ok(launchCall, 'Expected launch call for successor');
    assert.equal(launchCall.payload.baselineHeadSha, baseSha);
    assert.match(launchCall.payload.prompt, /mesh_report/);
    assert.match(launchCall.payload.prompt, /AME_CPUS/);

    // Successor verifies predecessor's commit (working tree is clean, HEAD moved from baseSha to afterCommitSha) and calls mesh_report
    const rep = await mesh.reportResult({
      projectId: proj.id,
      fromNodeId: hr.toNode.id,
      summary: '前任提交已复核通过',
      doneWhenStatus: ['1. 单测通过：通过，pytest 12/12'],
      gitAudit: {
        checked: true,
        isGit: true,
        repoRoot: 'D:/repo',
        headSha: afterCommitSha,
        changedFiles: [],
        committedFiles: ['src/solver.py'],
      },
    });
    assert.equal(rep.ok, true, rep.msg);
    assert.equal(rep.audit.ok, true);
    assert.equal(rep.audit.emptyChange, false);
    assert.doesNotMatch(rep.entry.text, /边界对账告警/);
  });
});
