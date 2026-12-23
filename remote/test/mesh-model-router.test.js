'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRoleStore } = require('../server/mesh-roles');
const { createModelRouter } = require('../server/mesh-model-router');
const { createMarks } = require('../server/session-marks');
const { createFsCatalog } = require('../server/fs-catalog');
const { createMesh } = require('../server/mesh');

describe('mesh-roles hot-reload role library', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-roles-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loads built-in roles, supports hot override, custom roles, catalog, and reset', () => {
    const store = createRoleStore({ dataDir: tmpDir });
    const list = store.list();
    const names = list.map((r) => r.name);
    assert.deepEqual(names.slice(0, 5), ['master', 'worker', 'verifier', 'peer', 'discuss']);

    const verifier = store.get('verifier');
    assert.equal(verifier.readOnly, true);
    assert.equal(verifier.defaultPool, 'flagship');
    assert.equal(verifier.builtin, true);
    assert.equal(verifier.overridden, false);

    // Save user override for worker
    const overrideRes = store.save('worker', [
      '---',
      'name: worker',
      'summary: 自定义执行者摘要',
      'defaultPool: heavy-reasoner',
      'workspaceMode: worktree',
      'readOnly: false',
      '---',
      '自定义执行规范正文',
    ].join('\n'));
    assert.equal(overrideRes.ok, true);
    assert.equal(overrideRes.role.overridden, true);
    assert.equal(overrideRes.role.defaultPool, 'heavy-reasoner');
    assert.equal(overrideRes.role.workspaceMode, 'worktree');
    assert.match(overrideRes.role.body, /自定义执行规范正文/);

    // External hot-reload: drop a new custom role file directly on disk
    const customDir = path.join(tmpDir, 'mesh-roles');
    fs.writeFileSync(path.join(customDir, 'solver-runner.md'), [
      '---',
      'name: solver-runner',
      'summary: CEM 电磁仿真运行员',
      'defaultPool: fast-coder',
      'workspaceMode: inherit',
      'readOnly: false',
      '---',
      '专职监控 FEKO/MoM 求解作业。',
    ].join('\n'), 'utf8');

    const solverRole = store.get('solver-runner');
    assert.ok(solverRole);
    assert.equal(solverRole.builtin, false);
    assert.equal(solverRole.overridden, false);
    assert.equal(solverRole.summary, 'CEM 电磁仿真运行员');

    const cat = store.catalog();
    assert.ok(cat.some((line) => line.startsWith('solver-runner') && line.includes('CEM 电磁仿真运行员')));

    // Reset worker override -> restores builtin template
    const resetRes = store.reset('worker');
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.role.overridden, false);
    assert.equal(resetRes.role.defaultPool, 'fast-coder');

    // Invalid name rejected
    const badSave = store.save('../evil', '---');
    assert.equal(badSave.ok, false);
  });
});

describe('mesh-model-router', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-router-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('integrates Magpie live quota, skips exhausted provider, and selects healthy fallback', () => {
    let curTime = 1000000;
    let magpieAccounts = [
      {
        provider: 'anthropic',
        name: 'Claude Pro',
        status: 'ok',
        windows: [{ name: '5h', remaining: 0, limit: 100, display: '0%', resetsAt: '2026-11-23T12:00:00Z' }],
      },
      {
        provider: 'openai',
        name: 'OpenAI Plus',
        status: 'ok',
        windows: [{ name: 'daily', remaining: 82, limit: 100, display: '82%' }],
      },
    ];

    const router = createModelRouter({
      dataDir: tmpDir,
      getMagpie: () => ({ status: () => ({ accounts: magpieAccounts }) }),
      now: () => curTime,
    });

    // In fast-coder: agy:gemini-helium-high is #1 and healthy; claude:sonnet (anthropic) is exhausted
    const pick1 = router.selectCandidate('fast-coder');
    assert.equal(pick1.ok, true);
    assert.equal(pick1.candidate.harness, 'agy');
    assert.equal(pick1.candidate.model, 'gemini-helium-high');

    const status1 = router.getPoolsStatus();
    assert.equal(status1['fast-coder'][0].status, 'healthy');
    assert.equal(status1['fast-coder'][1].magpieInfo, '82%');
    assert.equal(status1['fast-coder'][3].status, 'exhausted');

    // Cooldown agy models and codex -> falls back to opencode:magpie/group/opus-main
    router.markCooldown('agy', 'gemini-helium-high', '429 rate limit', curTime + 60e3);
    router.markCooldown('codex', 'gpt-6.2-sol', '429 rate limit', curTime + 60e3);
    router.markCooldown('agy', 'claude-sonnet-5-5-medium', '429 rate limit', curTime + 60e3);
    const pick2 = router.selectCandidate('fast-coder');
    assert.equal(pick2.ok, true);
    assert.equal(pick2.candidate.harness, 'opencode');
    assert.equal(pick2.candidate.model, 'magpie/group/opus-main');

    // Advance past cooldown -> agy Gemini becomes healthy again
    curTime += 61e3;
    const pick3 = router.selectCandidate('fast-coder');
    assert.equal(pick3.ok, true);
    assert.equal(pick3.candidate.harness, 'agy');
    assert.equal(pick3.candidate.model, 'gemini-helium-high');

    // Error status on all matching Magpie accounts also marks exhausted
    magpieAccounts = [
      { provider: 'anthropic', name: 'Claude 1', status: 'error', windows: [] },
    ];
    const statusErr = router.getPoolsStatus();
    assert.equal(statusErr['fast-coder'][3].status, 'exhausted');
  });
});

describe('mesh Swarm Phase 2 integration (roles + model pool fallback + HTTP API)', () => {
  it('injects external role rules, auto-fallbacks on spawn failure, alerts on pool exhaustion, and serves roles/pools HTTP API', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mesh-p2-'));
    try {
      const launchCalls = [];
      let failHarnesses = new Set(['claude']);
      let magpiePolled = 0;

      const machines = new Map();
      machines.set('pc-a', {
        name: 'pc-a',
        online: true,
        control: true,
        files: true,
        sessions: new Map([
          ['agy:master-1', { id: 'agy:master-1', label: 'Master', state: 'idle', lines: [], perms: [] }],
          ['codex:idle-1', { id: 'codex:idle-1', label: 'Idle Codex', state: 'idle', lines: [], perms: [] }],
        ]),
      });

      const mesh = createMesh({
        dataDir: tmp,
        machines,
        store: { sessions: () => ({}), info: () => null },
        marks: createMarks({ dataDir: tmp }),
        fsCatalog: createFsCatalog({ dataDir: tmp, machines }),
        getMagpie: () => ({
          status: () => ({ accounts: [] }),
          poll: async () => { magpiePolled += 1; },
        }),
        dispatchControl: async (machineName, payload) => {
          launchCalls.push({ machine: machineName, payload });
          if (payload.t === 'launch' && failHarnesses.has(payload.tool)) {
            return { ok: false, msg: `429 ${payload.tool} quota exhausted` };
          }
          return { ok: true, msg: 'ok' };
        },
      });

      const projRes = mesh.saveProject({
        name: 'Phase2 联调测试',
        workspaces: [{ machine: 'pc-a', path: 'D:\\work', mode: 'rw' }],
      });
      const projId = projRes.project.id;
      const masterNode = mesh.upsertNode(projId, {
        machine: 'pc-a',
        sessionId: 'agy:master-1',
        alias: 'master',
        role: 'master',
        tool: 'agy',
      }).node;
      mesh.upsertNode(projId, {
        machine: 'pc-a',
        sessionId: 'codex:idle-1',
        alias: 'helper-codex',
        role: 'worker',
        tool: 'codex',
      });

      // 1. scopedViewFor exposes roleCatalog and pools summary for Master
      const scope = mesh.scopedViewFor({ projectId: projId, nodeId: masterNode.id });
      assert.equal(scope.ok, true);
      assert.ok(Array.isArray(scope.roleCatalog) && scope.roleCatalog.some((l) => l.startsWith('verifier')));
      assert.ok(Array.isArray(scope.pools) && scope.pools.some((p) => p.name === 'flagship'));

      // 2. Spawn verifier (defaults to flagship pool; AGY Gemini is #1 and supports high concurrency up to 10)
      const spRes = await mesh.spawnWorker({
        projectId: projId,
        fromNodeId: masterNode.id,
        machine: 'pc-a',
        cwd: 'D:\\work\\verify',
        alias: 'verifier-1',
        role: 'verifier',
        goal: '验收黑板实现',
      });
      assert.equal(spRes.ok, true);
      assert.equal(spRes.node.role, 'verifier');
      assert.equal(spRes.node.pool, 'flagship');
      assert.equal(spRes.node.tool, 'agy');
      assert.equal(spRes.node.model, 'gemini-4-neon-medium');

      const launchAttemptTools = launchCalls.filter((c) => c.payload.t === 'launch').map((c) => c.payload.tool);
      assert.deepEqual(launchAttemptTools, ['agy']);
      const agyLaunch = launchCalls[0].payload;
      assert.match(agyLaunch.prompt, /只读硬约束|NEVER modify business code/);
      assert.match(agyLaunch.prompt, /readOnly=true/);

      // Mark claude in cooldown and verify pools HTTP API + reset-cooldown
      mesh.modelRouter.markCooldown('claude', 'opus', 'simulated 429');
      const poolsBefore = mesh.modelRouter.getPoolsStatus();
      assert.equal(poolsBefore.flagship.find((c) => c.harness === 'claude').status, 'cooldown');

      // 3. Exhaust entire pool -> returns { ok: false, exhausted: true } and posts watchdog alert on board
      failHarnesses = new Set(['claude', 'codex', 'agy', 'opencode']);
      const exRes = await mesh.spawnWorker({
        projectId: projId,
        fromNodeId: masterNode.id,
        machine: 'pc-a',
        cwd: 'D:\\work\\fail',
        alias: 'worker-fail',
        role: 'worker',
        pool: 'fast-coder',
        goal: '必败测试',
      });
      assert.equal(exRes.ok, false);
      assert.equal(exRes.exhausted, true);

      const boardAfter = mesh.readBoard({ projectId: projId, since: 0 });
      assert.ok(boardAfter.entries.some((e) => e.kind === 'watchdog' && e.text.includes('模型池耗尽')));

      // 4. HTTP API routes for /api/mesh/roles and /api/mesh/pools
      const responses = [];
      const jsonFn = (res, code, body) => responses.push({ code, body });

      await mesh.handle({ method: 'GET' }, {}, new URL('http://localhost/api/mesh/roles'), '127.0.0.1', jsonFn, async () => '{}', () => true);
      assert.equal(responses[0].body.ok, true);
      assert.equal(responses[0].body.roles.length, 5);

      await mesh.handle(
        { method: 'POST' },
        {},
        new URL('http://localhost/api/mesh/roles'),
        '127.0.0.1',
        jsonFn,
        async () => JSON.stringify({ name: 'plot-analyst', raw: '---\nname: plot-analyst\nsummary: 绘图分析\ndefaultPool: fast-coder\n---\n生成高精度图表。' }),
        () => true
      );
      assert.equal(responses[1].body.ok, true);
      assert.equal(responses[1].body.role.name, 'plot-analyst');

      await mesh.handle({ method: 'GET' }, {}, new URL('http://localhost/api/mesh/pools'), '127.0.0.1', jsonFn, async () => '{}', () => true);
      assert.equal(responses[2].body.ok, true);
      assert.equal(responses[2].body.pools.flagship.find((c) => c.harness === 'claude').status, 'cooldown');

      await mesh.handle(
        { method: 'POST' },
        {},
        new URL('http://localhost/api/mesh/pools'),
        '127.0.0.1',
        jsonFn,
        async () => JSON.stringify({ op: 'reset-cooldown', harness: 'claude', model: 'opus' }),
        () => true
      );
      assert.equal(responses[3].body.ok, true);
      assert.equal(responses[3].body.pools.flagship.find((c) => c.harness === 'claude').status, 'healthy');

      await mesh.handle(
        { method: 'POST' },
        {},
        new URL('http://localhost/api/mesh/pools'),
        '127.0.0.1',
        jsonFn,
        async () => JSON.stringify({ op: 'probe', harness: 'codex' }),
        () => true
      );
      assert.equal(responses[4].body.ok, true);
      assert.equal(responses[4].body.probed, true);
      assert.equal(magpiePolled, 1);
      assert.ok(launchCalls.some((c) => c.payload.t === 'send' && c.payload.id === 'codex:idle-1' && c.payload.text === '/usage'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('deprioritizes <10% low-quota candidates, spreads concurrency across harnesses, and filters by installed harnesses', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-router-spread-'));
    try {
      const mockMagpie = {
        status: () => ({
          accounts: [
            { provider: 'anthropic', status: 'ok', windows: [{ remaining: 5, limit: 100, display: '5/100' }] },
            { provider: 'openai', status: 'ok', windows: [{ remaining: 80, limit: 100, display: '80/100' }] },
          ],
        }),
      };
      const router = createModelRouter({ dataDir: tmp, getMagpie: () => mockMagpie });

      const pick1 = router.selectCandidate('fast-coder');
      assert.equal(pick1.ok, true);
      assert.equal(pick1.candidate.harness, 'agy');

      // AGY < 10 active still stays on AGY (high concurrency)
      const pickStillAgy = router.selectCandidate('fast-coder', {
        activeCounts: { byHarness: { agy: 9 }, byCandidate: { 'agy|gemini-helium-high': 9 } },
      });
      assert.equal(pickStillAgy.ok, true);
      assert.equal(pickStillAgy.candidate.harness, 'agy');

      // AGY reaches 10 -> spills over to codex
      const pick2 = router.selectCandidate('fast-coder', {
        activeCounts: { byHarness: { agy: 10 }, byCandidate: { 'agy|gemini-helium-high': 10 } },
      });
      assert.equal(pick2.ok, true);
      assert.equal(pick2.candidate.harness, 'codex');

      const pick3 = router.selectCandidate('fast-coder', { availableHarnesses: ['claude'] });
      assert.equal(pick3.ok, true);
      assert.equal(pick3.candidate.harness, 'claude');
      assert.equal(pick3.candidate.status, 'low_quota');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('treats ANY exhausted window (e.g. 5h=0 while 7d=56 on cc-ubuntu/claude) as exhausted, scopes AGY Claude vs Gemini, and enforces spawnWorker validation/default-pool/explicit-tool-quota', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-router-5h-'));
    try {
      const mockMagpie = {
        status: () => ({
          accounts: [
            {
              provider: 'cc-ubuntu/claude',
              name: 'cc-ubuntu/claude · Remote Magpie',
              status: 'ok',
              windows: [
                { name: '5 hours', pool: '', remaining: 0, limit: null, used: 100, unlimited: false },
                { name: '7 days', pool: '', remaining: 56, limit: null, used: 44, unlimited: false },
              ],
            },
          ],
        }),
      };
      // agy quota comes from the agent's local `agy usage` report, not from Magpie
      const agyLocal = {
        provider: 'agy',
        name: 'Antigravity (Local)',
        source: 'local-cli',
        status: 'ok',
        windows: [
          { name: 'Claude/GPT 5 hours', pool: 'claude', remaining: 0, limit: 100, used: 100, unlimited: false },
          { name: 'Gemini 5 hours', pool: 'gemini', remaining: 80, limit: 100, used: 20, unlimited: false },
        ],
      };

      const router = createModelRouter({ dataDir: tmp, getMagpie: () => mockMagpie, getLocalQuotas: () => [agyLocal] });
      // cc-ubuntu/claude 5h=0 -> claude MUST be exhausted even though 7d=56
      const claudeEval = router.evaluateToolQuota('claude', 'sonnet');
      assert.equal(claudeEval.healthy, false);
      assert.equal(claudeEval.status, 'exhausted');

      // AGY Claude 5h=0 -> AGY Claude exhausted, AGY Gemini still healthy
      const agyClaude = router.evaluateToolQuota('agy', 'claude-sonnet-5-5-medium');
      assert.equal(agyClaude.healthy, false);
      assert.equal(agyClaude.status, 'exhausted');
      const agyGemini = router.evaluateToolQuota('agy', 'gemini-helium-high');
      assert.equal(agyGemini.healthy, true);

      // Integrate with mesh.spawnWorker
      const launchCalls = [];
      const machines = new Map([
        ['pc-a', {
          name: 'pc-a',
          online: true,
          control: true,
          sessions: new Map(),
        }],
      ]);
      const mesh = createMesh({
        dataDir: tmp,
        machines,
        getMagpie: () => mockMagpie,
        dispatchControl: async (machineName, payload) => {
          launchCalls.push({ machine: machineName, payload });
          return { ok: true, msg: 'ok' };
        },
        onChange: () => {},
        audit: () => {},
      });
      const proj = mesh.saveProject({ name: 'SpawnGate', workspaces: [{ machine: 'pc-a', path: 'D:\\work', mode: 'rw' }] }).project;
      const master = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'agy:master-1', role: 'master', alias: 'master' }).node;

      // 1. Unknown param `harness` must be rejected (never silently default to claude)
      const badParam = await mesh.spawnWorker({
        projectId: proj.id,
        fromNodeId: master.id,
        machine: 'pc-a',
        cwd: 'D:\\work',
        harness: 'codex',
        goal: 'test unknown param',
        prompt: 'hi',
      });
      assert.equal(badParam.ok, false);
      assert.deepEqual(badParam.invalidParams, ['harness']);
      assert.equal(launchCalls.length, 0);

      // 2. Explicit tool='claude' when 5h exhausted must be refused with exhausted=true
      const explicitExhausted = await mesh.spawnWorker({
        projectId: proj.id,
        fromNodeId: master.id,
        machine: 'pc-a',
        cwd: 'D:\\work',
        tool: 'claude',
        goal: 'test explicit exhausted',
        prompt: 'hi',
      });
      assert.equal(explicitExhausted.ok, false);
      assert.equal(explicitExhausted.exhausted, true);
      assert.equal(launchCalls.length, 0);

      // 3. Neither pool nor tool -> automatically routes via default fast-coder pool (picks AGY Gemini)
      const autoPool = await mesh.spawnWorker({
        projectId: proj.id,
        fromNodeId: master.id,
        machine: 'pc-a',
        cwd: 'D:\\work',
        alias: 'auto-worker',
        goal: 'test default pool',
        prompt: 'hi',
      });
      assert.equal(autoPool.ok, true);
      assert.equal(autoPool.node.pool, 'fast-coder');
      assert.equal(autoPool.node.tool, 'agy');
      assert.equal(autoPool.node.model, 'gemini-helium-high');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('mesh concurrency caps (harness / harness+model, project hard + global soft)', () => {
  const { resolveConcurrencyCaps, normalizeConcurrencyCaps, projectCapHit } = require('../server/mesh-model-router');

  it('resolves defaults, carries the old maxClaudePerProject, and normalizes rules', () => {
    assert.deepEqual(resolveConcurrencyCaps({}).map((r) => [r.harness, r.projectMax, r.globalSoft]), [['claude', 2, 0], ['agy', 0, 10]]);
    assert.equal(resolveConcurrencyCaps({ maxClaudePerProject: 0 })[0].projectMax, 0);
    assert.equal(resolveConcurrencyCaps({ maxClaudePerProject: 4 })[0].projectMax, 4);
    assert.deepEqual(resolveConcurrencyCaps({ concurrencyCaps: [] }), []);
    const norm = normalizeConcurrencyCaps([
      { harness: ' Codex ', model: 'gpt-6.2-terra', projectMax: '3', globalSoft: -1 },
      { harness: 'codex', model: 'GPT-6.2-TERRA', projectMax: 9 },
      { harness: '', model: 'x' },
    ]);
    assert.deepEqual(norm, [{ harness: 'codex', model: 'gpt-6.2-terra', projectMax: 3, globalSoft: 0 }]);
    assert.equal(normalizeConcurrencyCaps('nope'), null);
  });

  it('project hard caps match harness-wide and per-model rules', () => {
    const caps = [
      { harness: 'claude', model: '', projectMax: 2, globalSoft: 0 },
      { harness: 'codex', model: 'gpt-6.2-terra', projectMax: 1, globalSoft: 0 },
    ];
    const counts = { byHarness: { claude: 2, codex: 1 }, byCandidate: { 'claude|opus': 2, 'codex|gpt-6.2-terra': 1 } };
    assert.ok(projectCapHit(caps, 'claude', 'sonnet', counts));
    assert.ok(projectCapHit(caps, 'codex', 'gpt-6.2-terra', counts));
    assert.equal(projectCapHit(caps, 'codex', 'gpt-6.2-sol', counts), null);
  });

  it('selectCandidate skips hard-capped candidates and applies soft caps to any harness+model', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-router-caps-'));
    try {
      const router = createModelRouter({ dataDir: tmp, getMagpie: () => null });
      router.savePools({
        p: [
          { harness: 'codex', model: 'gpt-6.2-terra' },
          { harness: 'claude', model: 'sonnet' },
          { harness: 'opencode', model: 'gpt-6.2-sol' },
        ],
      });
      const caps = [
        { harness: 'codex', model: 'gpt-6.2-terra', projectMax: 0, globalSoft: 3 },
        { harness: 'claude', model: '', projectMax: 1, globalSoft: 0 },
      ];
      // codex under its soft cap keeps first place even though it carries more load than the others
      const p1 = router.selectCandidate('p', { concurrencyCaps: caps, activeCounts: { byHarness: { codex: 2 }, byCandidate: { 'codex|gpt-6.2-terra': 2 } } });
      assert.equal(p1.candidate.harness, 'codex');
      // over the soft cap it falls behind; claude is hard-capped in this project, so opencode wins
      const p2 = router.selectCandidate('p', {
        concurrencyCaps: caps,
        activeCounts: { byHarness: { codex: 3 }, byCandidate: { 'codex|gpt-6.2-terra': 3 } },
        projectCounts: { byHarness: { claude: 1 }, byCandidate: { 'claude|sonnet': 1 } },
      });
      assert.equal(p2.candidate.harness, 'opencode');
      // only soft-capped codex left: still usable
      const p3 = router.selectCandidate('p', {
        concurrencyCaps: caps,
        exclude: ['opencode'],
        activeCounts: { byHarness: { codex: 5 }, byCandidate: { 'codex|gpt-6.2-terra': 5 } },
        projectCounts: { byHarness: { claude: 1 }, byCandidate: {} },
      });
      assert.equal(p3.candidate.harness, 'codex');
      // no caps at all: agy no longer special, plain load spreading
      const p4 = router.selectCandidate('p', { concurrencyCaps: [], activeCounts: { byHarness: { codex: 1 }, byCandidate: {} } });
      assert.equal(p4.candidate.harness, 'claude');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it('default pools use account-supported Codex models and provider-prefixed OpenCode IDs', () => {
  const { DEFAULT_POOLS } = require('../server/mesh-model-router');
  const all = Object.values(DEFAULT_POOLS).flat();
  assert.ok(!all.some((c) => c.harness === 'codex' && c.model === 'gpt-6.2-terra'));
  // (user 2026-12-22: everyday coding on gpt-6.2-sol, flagship astra at medium, heavy reasoning astra at high)
  assert.ok(DEFAULT_POOLS['fast-coder'].some((c) => c.harness === 'codex' && c.model === 'gpt-6.2-sol'));
  assert.ok(DEFAULT_POOLS.flagship.some((c) => c.harness === 'codex' && c.model === 'gpt-6.3-astra-medium'));
  assert.ok(DEFAULT_POOLS['heavy-reasoner'].some((c) => c.harness === 'codex' && c.model === 'gpt-6.3-astra-high'));
  for (const c of all.filter((x) => x.harness === 'opencode')) {
    assert.match(c.model, /^[\w.-]+\/[\w./-]+$/, `opencode model needs provider/ prefix: ${c.model}`);
  }
});

describe('quota-sufficiency band routing & effectiveRank & reconnect local-quota', () => {
  it('prefers ample (>=50%) candidates over moderate (25-49%) and caution (10-24%), and annotates effectiveRank + dynamic primary', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-router-bands-'));
    try {
      const accounts = [
        { provider: 'openai', status: 'ok', windows: [{ name: '5h', remaining: 40, limit: 100, display: '40%' }] },
        { provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 82, limit: 100, display: '82%' }] },
      ];
      const agyLocal = { provider: 'agy', source: 'local-cli', status: 'ok', windows: [{ name: 'Gemini 5h', pool: 'gemini', remaining: 18, limit: 100, display: '18%' }] };
      const router = createModelRouter({
        dataDir: tmp,
        getMagpie: () => ({ status: () => ({ accounts }) }),
        getLocalQuotas: () => [agyLocal],
      });
      router.savePools({
        demo: [
          { harness: 'agy', model: 'gemini-helium-medium', magpieProvider: 'antigravity' },
          { harness: 'codex', model: 'gpt-6.1-terra', magpieProvider: 'openai' },
          { harness: 'claude', model: 'sonnet', magpieProvider: 'claude' },
        ],
      });

      // Band order: claude (82%, ample=0) > codex (40%, moderate=1) > agy (18%, caution=2)
      const pick = router.selectCandidate('demo');
      assert.equal(pick.ok, true);
      assert.equal(pick.candidate.harness, 'claude');
      assert.equal(pick.candidate.quotaBand, 0);
      assert.equal(pick.candidate.quotaLevel, 'ample');

      const st = router.getPoolsStatus().demo;
      assert.equal(st[0].harness, 'agy');
      assert.equal(st[0].effectiveRank, 3);
      assert.equal(st[0].quotaLevel, 'caution');
      assert.equal(st[1].harness, 'codex');
      assert.equal(st[1].effectiveRank, 2);
      assert.equal(st[1].quotaLevel, 'moderate');
      assert.equal(st[2].harness, 'claude');
      assert.equal(st[2].effectiveRank, 1);

      const summary = router.getPoolsSummary().find((p) => p.name === 'demo');
      assert.equal(summary.primary, 'claude:sonnet');

      // Within the same non-plenty band (both moderate 25-49%), higher exact bottleneck ratio wins
      accounts[1].windows[0].remaining = 32; // claude
      const pickMod = router.selectCandidate('demo');
      assert.equal(pickMod.candidate.harness, 'codex'); // 40% > 32% > 18%
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('compute-dispatcher resetConnection forces immediate local-quota resend even when signature is unchanged', () => {
    const { createComputeDispatcher } = require('../agent/compute-dispatcher');
    const sent = [];
    const disp = createComputeDispatcher({
      controlOn: () => true,
      sendJSON: (obj) => sent.push(obj),
      isOnline: () => true,
    });
    disp.pushLocalQuota(Date.now(), true);
    const firstCount = sent.filter((m) => m.t === 'local-quota').length;
    // Second non-forced call within 60s or with identical sig does not resend
    disp.pushLocalQuota(Date.now() + 120000, false);
    assert.equal(sent.filter((m) => m.t === 'local-quota').length, firstCount);
    // Reconnect resets sig & throttle -> if local Codex quota file exists on host, resends immediately
    disp.resetConnection();
    const afterReconnect = sent.filter((m) => m.t === 'local-quota').length;
    if (firstCount > 0) {
      assert.equal(afterReconnect, firstCount + 1);
    } else {
      assert.equal(afterReconnect, 0);
    }
  });
});
