'use strict';
// Regression tests for launch RPC failure classification in spawnWorker, handoffNode, and handleQuotaExhausted.
// Directory / device / control / worktree / unknown launch errors must abort without cooling down healthy models
// or posting false "[模型池耗尽]" alerts; per-machine missing CLI errors skip locally without global cooldown;
// quota/429 errors keep cooling down and falling back across the pool.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMarks } = require('../server/session-marks');
const { createFsCatalog } = require('../server/fs-catalog');
const { createMesh } = require('../server/mesh');
const { classifyLaunchFailure } = require('../server/mesh/helpers');

describe('classifyLaunchFailure', () => {
  it('aborts on directory, device, control, worktree, and unknown errors (even when stderr mentions quota)', () => {
    const aborts = [
      '不在允许浏览的范围内',
      '找不到这个文件或文件夹',
      '找不到这个文件夹',
      '这不是文件夹',
      '路径不对',
      '这个文件受保护，不能查看',
      '这台电脑没开放文件浏览',
      '这台机器没开远程控制（agent.json 里设 "control": true）',
      '机器「pc-a」未开启远程控制',
      '机器「pc-a」不在线',
      '机器响应超时',
      '发送控制指令失败',
      '本机糖糖没在运行，没法操作',
      '糖糖菜单里没勾「允许远程控制」',
      '目标目录不是 Git 仓库，无法创建 worktree',
      '创建 git worktree 失败：disk quota exceeded',
      '启动入口格式已更新，请刷新看板后再试',
      '无效请求',
      '启动失败',
      'relay_launch_failed',
      '',
    ];
    for (const msg of aborts) {
      assert.equal(classifyLaunchFailure(msg), 'abort', `expected abort for: ${msg}`);
    }
  });

  it('skips only the current candidate when its CLI or local launch entry is missing on that machine', () => {
    const skips = [
      '找不到 opencode',
      '找不到 codex',
      '找不到 agy',
      '找不到 kiro-cli',
      '找不到 claude.exe',
      '这台电脑的本地启动入口不可用，请检查 cc-environments 配置',
    ];
    for (const msg of skips) {
      assert.equal(classifyLaunchFailure(msg), 'skip', `expected skip for: ${msg}`);
    }
  });

  it('keeps cooling down only on quota / rate-limit errors', () => {
    const quotas = [
      '429 codex quota exhausted',
      '429 agy launch failed',
      'RESOURCE_EXHAUSTED',
      'Free usage limit reached',
      'Too many requests',
    ];
    for (const msg of quotas) {
      assert.equal(classifyLaunchFailure(msg), 'quota', `expected quota for: ${msg}`);
    }
  });
});

describe('mesh launch failure handling', () => {
  let tmp, machines, launchHandler, launchCalls, mesh, projId, masterId;

  const coolingEntries = (poolName) =>
    (mesh.modelRouter.getPoolsStatus()[poolName] || []).filter((c) => c.status === 'cooldown');

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-launch-fail-'));
    launchCalls = [];
    launchHandler = async () => ({ ok: true, msg: 'ok' });
    machines = new Map([['pc-a', {
      name: 'pc-a',
      online: true,
      control: true,
      files: true,
      sessions: new Map([
        ['agy:master-1', { id: 'agy:master-1', label: 'Master', state: 'idle', lines: [], perms: [] }],
      ]),
    }]]);
    mesh = createMesh({
      dataDir: tmp,
      machines,
      store: { sessions: () => ({}), info: () => null },
      marks: createMarks({ dataDir: tmp }),
      fsCatalog: createFsCatalog({ dataDir: tmp, machines }),
      getMagpie: () => ({ status: () => ({ accounts: [] }), poll: async () => {} }),
      dispatchControl: async (machineName, payload) => {
        if (payload.t === 'launch') {
          launchCalls.push({ machine: machineName, payload });
          return launchHandler(machineName, payload);
        }
        if (payload.t === 'mesh-close-node') return { ok: true, closed: true, count: 1 };
        return { ok: true, msg: 'ok' };
      },
    });
    mesh.modelRouter.savePools({
      'fast-coder': [
        { harness: 'agy', model: 'gemini-helium-high', magpieProvider: 'agy' },
        { harness: 'codex', model: 'gpt-6.1-terra', magpieProvider: 'openai' },
        { harness: 'claude', model: 'sonnet', magpieProvider: 'claude' },
      ],
    });
    projId = mesh.saveProject({ name: 'LaunchFailTest', workspaces: [{ machine: 'pc-a', path: 'D:\\work', mode: 'rw' }] }).project.id;
    masterId = mesh.upsertNode(projId, { machine: 'pc-a', sessionId: 'agy:master-1', alias: 'master', role: 'master', tool: 'agy', cwd: 'D:\\work' }).node.id;
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('spawnWorker aborts on directory permission denial without cooling down any model or alerting pool exhaustion', async () => {
    launchHandler = async () => ({ ok: false, msg: '不在允许浏览的范围内' });
    const res = await mesh.spawnWorker({
      projectId: projId, fromNodeId: masterId, machine: 'pc-a', cwd: 'D:\\work', pool: 'fast-coder', alias: 'w-deny', goal: 'g',
    });
    assert.equal(res.ok, false);
    assert.equal(res.exhausted, false);
    assert.equal(res.msg, '不在允许浏览的范围内');
    assert.equal(launchCalls.length, 1);
    assert.equal(coolingEntries('fast-coder').length, 0);
    assert.equal(res.node.reviewStatus, 'blocked');
    const board = mesh.readBoard({ projectId: projId, since: 0 });
    assert.ok(!board.entries.some((e) => e.text.includes('模型池耗尽')));
  });

  it('spawnWorker skips a missing local CLI without global cooldown and falls back to the next candidate', async () => {
    launchHandler = async (_m, payload) =>
      payload.tool === 'agy' ? { ok: false, msg: '找不到 agy' } : { ok: true, msg: 'ok' };
    const res = await mesh.spawnWorker({
      projectId: projId, fromNodeId: masterId, machine: 'pc-a', cwd: 'D:\\work', pool: 'fast-coder', alias: 'w-skip', goal: 'g',
    });
    assert.equal(res.ok, true);
    assert.equal(res.node.tool, 'codex');
    assert.deepEqual(launchCalls.map((c) => c.payload.tool), ['agy', 'codex']);
    assert.equal(coolingEntries('fast-coder').length, 0);
  });

  it('spawnWorker returns exhausted=false and skips pool-exhaustion alert when allowed harness is missing on machine', async () => {
    machines.get('pc-a').mcpStatus = { clients: [{ id: 'claude', present: true }] };
    const res = await mesh.spawnWorker({
      projectId: projId, fromNodeId: masterId, machine: 'pc-a', cwd: 'D:\\work', tool: 'agy', pool: 'fast-coder', alias: 'oc-missing', goal: 'g',
    });
    assert.equal(res.ok, false);
    assert.equal(res.exhausted, false);
    assert.equal(launchCalls.length, 0);
    assert.match(res.msg, /未安装允许的 Harness/);
    const board = mesh.readBoard({ projectId: projId, since: 0 });
    assert.ok(!board.entries.some((e) => e.text.includes('模型池耗尽')));
  });

  it('handoffNode aborts on directory denial without cooling down any model and returns exhausted=false', async () => {
    const w1 = mesh.upsertNode(projId, {
      machine: 'pc-a', sessionId: 'codex:w1', alias: 'w1', role: 'worker', tool: 'codex', model: 'gpt-6.1-terra', pool: 'fast-coder', cwd: 'D:\\work',
    }).node;
    launchHandler = async () => ({ ok: false, msg: '不在允许浏览的范围内' });
    const hr = await mesh.reviewNode({
      projectId: projId, nodeId: w1.id, action: 'handoff', pool: 'fast-coder', fromNodeId: masterId,
    });
    assert.equal(hr.ok, false);
    assert.equal(hr.exhausted, false);
    assert.equal(hr.msg, '不在允许浏览的范围内');
    assert.equal(launchCalls.length, 1);
    assert.equal(coolingEntries('fast-coder').length, 0);
    assert.equal(mesh.getProject(projId).nodes.filter((n) => n.role === 'worker' && !n.archived).length, 1);
  });

  it('handleQuotaExhausted cools down only the exhausted worker and posts HANDOFF_LAUNCH_FAILED instead of pool exhaustion when fallback launch is denied', async () => {
    machines.get('pc-a').sessions.set('codex:w1', {
      id: 'codex:w1', label: 'Worker', state: 'error', lines: [{ text: 'Free usage limit reached' }], perms: [],
    });
    const w1 = mesh.upsertNode(projId, {
      machine: 'pc-a', sessionId: 'codex:w1', alias: 'w1', role: 'worker', tool: 'codex', model: 'gpt-6.1-terra', pool: 'fast-coder', cwd: 'D:\\work',
    }).node;
    launchHandler = async () => ({ ok: false, msg: '不在允许浏览的范围内' });
    mesh.watchdog.tick();
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(launchCalls.length, 1);
    const cooled = coolingEntries('fast-coder').map((c) => `${c.harness}|${c.model}`);
    assert.deepEqual(cooled, ['codex|gpt-6.1-terra']);
    const updatedNode = mesh.getProject(projId).nodes.find((n) => n.id === w1.id);
    assert.equal(updatedNode.watchdogAlert.code, 'HANDOFF_LAUNCH_FAILED');
    const board = mesh.readBoard({ projectId: projId, since: 0 });
    assert.ok(board.entries.some((e) => e.text.includes('自动交接启动失败')));
    assert.ok(!board.entries.some((e) => e.text.includes('模型池耗尽')));
  });
});
