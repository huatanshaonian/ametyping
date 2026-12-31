'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ensureCodexMemoriesDisabled } = require('../../install-mesh-mcp');
const { createMemorySync } = require('../agent/memory-sync');
const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createReview } = require('../server/vault/review');
const { createTools } = require('../server/vault/mcp');
const { createMemoryHealth } = require('../server/vault/health');

const ROOT = path.resolve(__dirname, '..', '..');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runHook(scriptName, payload, { args = [], env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, scriptName), ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', reject);
    child.on('close', () => resolve(out.trim()));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe('Unified Memory Framework (P1 + P2 + P3)', () => {
  it('P1: install-hooks sets autoMemoryEnabled=false in Claude settings.json, and ensureCodexMemoriesDisabled pins memories=false in Codex config.toml', () => {
    const tmp = mkTmp('ame-um-p1-');
    try {
      const claudeDir = path.join(tmp, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      const settingsFile = path.join(claudeDir, 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({ env: { FOO: '1' }, autoDreamEnabled: true }, null, 2) + '\n');

      const hooks = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'headless', 'install-hooks.js'), ...args], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir },
        encoding: 'utf8',
      });
      const r1 = hooks();
      assert.equal(r1.status, 0, r1.stderr);
      const afterInstall = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.equal(afterInstall.autoMemoryEnabled, false);
      assert.equal(afterInstall.autoDreamEnabled, false);
      assert.equal(afterInstall.env.FOO, '1');

      const r2 = hooks('--remove');
      assert.equal(r2.status, 0, r2.stderr);
      const afterRemove = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.equal(afterRemove.autoMemoryEnabled, undefined);
      assert.equal(afterRemove.autoDreamEnabled, undefined);
      assert.equal(afterRemove.env.FOO, '1');

      // Codex config.toml: adds [features] memories = false and is idempotent
      const codexDir = path.join(tmp, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      const cfgFile = path.join(codexDir, 'config.toml');
      fs.writeFileSync(cfgFile, 'model = "gpt-6.3"\n\n[features]\nfoo = true\nmemories = true\n', 'utf8');
      const prevCodexEnv = process.env.CODEX_HOME;
      process.env.CODEX_HOME = codexDir;
      try {
        const c1 = ensureCodexMemoriesDisabled(tmp);
        assert.equal(c1.status, 'updated');
        const txt = fs.readFileSync(cfgFile, 'utf8');
        assert.match(txt, /memories = false/);
        assert.match(txt, /foo = true/);
        assert.equal(ensureCodexMemoriesDisabled(tmp).status, 'unchanged');
      } finally {
        if (prevCodexEnv === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevCodexEnv;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1 + P2: memory-sync archives Claude auto-memory files, stops harvesting them, renders <=3KB L2 wiki title index (even for wiki-only projects), and excludes .ame/', async () => {
    const home = mkTmp('ame-um-sync-');
    const projDir = mkTmp('ame-um-proj-');
    try {
      // Seed legacy Claude auto memory files
      const legacyMemDir = path.join(home, '.claude', 'projects', 'G--feko-data-plasma', 'memory');
      fs.mkdirSync(legacyMemDir, { recursive: true });
      fs.writeFileSync(path.join(legacyMemDir, 'MEMORY.md'), '# Old Index\n- stale draft\n');
      fs.writeFileSync(path.join(legacyMemDir, 'draft-state.md'), '25KB progress snapshot');

      const observedSent = [];
      const excludedCalls = [];
      const sync = createMemorySync({
        home,
        name: 'test-pc',
        send: (m) => { if (m && m.t === 'memory-observe') observedSent.push(...(m.items || [])); },
        folder: async (p) => p,
        canWrite: () => true,
        enabled: true,
        autoApply: true,
        worktrees: async () => [],
        gitExclude: async (dir, names) => { excludedCalls.push({ dir, names }); },
      });

      // Generate 60 wiki items to test 3KB index truncation
      const manyWikis = Array.from({ length: 60 }, (_, i) => ({
        id: `${String(i + 1).padStart(8, '0')}-aaaa-bbbb-cccc-dddddddddddd`,
        name: `CST 与 FEKO 电磁仿真测试条目第 ${i + 1} 号详细标题用于测试三千字节索引截断上限`,
        scope: 'global',
        tier: 'wiki',
        suspect: i === 0 ? 1 : 0,
        updated: 1000000 + (60 - i) * 1000,
        body: '这段正文不应出现在静态托管块里。'.repeat(10),
      }));

      await sync.handle({
        t: 'memory-bundle',
        machine: 'test-pc',
        projects: [{ id: 'cem', name: 'CEM 电磁求解器', dirs: [{ path: projDir, source: 'manual' }] }],
        targets: [
          {
            target: 'global',
            revision: sha256('glob-1'),
            items: [
              { id: 'rule0001-1111-2222-3333-444444444444', name: '核心铁律', scope: 'global', tier: 'rule', body: '实测优先。' },
              ...manyWikis,
            ],
          },
          {
            // Project with ONLY L2 wiki items and 0 L0 rules -> must still receive L2 title index!
            target: 'cem',
            revision: sha256('cem-1'),
            items: [
              {
                id: '52e03a34-6051-4b2b-ad95-2bfc829533b4',
                name: 'CST 2022.5 默认开 APM：端口 Z0 和相位会变',
                scope: 'project',
                owner: 'cem',
                tier: 'wiki',
                updated: 2000000,
                body: 'APM 开启时 Z0 从 51.18 变到 50.05。',
              },
            ],
          },
        ],
      });

      // 1) Legacy Claude auto-memory files were NOT observed and WERE moved to archive/claude-auto/
      assert.equal(observedSent.some((x) => /G--feko-data-plasma/.test(x.path || '')), false, 'must stop harvesting claude auto-memory');
      assert.equal(fs.existsSync(path.join(legacyMemDir, 'MEMORY.md')), false, 'legacy MEMORY.md moved out');
      const archivedFile = path.join(home, '.ametyping', 'memory', 'archive', 'claude-auto', 'G--feko-data-plasma', 'draft-state.md');
      assert.equal(fs.existsSync(archivedFile), true, 'legacy auto-memory safely archived');
      assert.equal(fs.readFileSync(archivedFile, 'utf8'), '25KB progress snapshot');

      // 2) Global CLAUDE.md contains L0 rule, Writing Trigger Rules, .ame/state/ guidance, and omits static L2 wiki dump (replaced by Hook auto-prefetch)
      const globalClaude = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
      assert.match(globalClaude, /按需自动预取与主动检索/);
      assert.match(globalClaude, /UserPromptSubmit/);
      assert.match(globalClaude, /\.ame\/state\//);
      assert.ok(!globalClaude.includes('可按需读取的 L2 记忆索引'), 'static truncated 3KB wiki title dump retired');
      assert.ok(!globalClaude.includes('CST 与 FEKO 电磁仿真测试条目'), 'wiki titles no longer bloat static L0 startup file');
      assert.ok(!globalClaude.includes('这段正文不应出现在静态托管块里'));

      // 3) Project AGENTS.md / CLAUDE.md got the compact wiki-only project routing stub even with 0 project L0 rules, and .ame/ was git-excluded
      const projAgents = fs.readFileSync(path.join(projDir, 'AGENTS.md'), 'utf8');
      assert.match(projAgents, /本项目共有 1 条 L2 专项记忆/);
      assert.ok(!projAgents.includes('51.18'));
      assert.ok(excludedCalls.some((c) => c.names.includes('.ame/')), '.ame/ must be added to git exclude');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(projDir, { recursive: true, force: true });
    }
  });

  it('P2: windose-memory MCP supports 8-char short ID in memory_get/memory_flag, kind/evidence tier inference, body dedup, and rate limit', async () => {
    const dir = mkTmp('ame-um-mcp-');
    const vault = openVault(dir);
    try {
      const mem = createMemory(vault);
      const saved = mem.save({
        scope: 'project', owner: 'cem', tier: 'wiki',
        name: 'CST APM 实测', body: 'APM 带来 -0.40 mm 线性相位偏移。',
      });
      const shortId = saved.id.slice(0, 8);
      const tools = createTools({ vault, memory: mem });

      // 1) Short 8-char ID lookup in memory_get & memory_flag
      const got = await tools.call('memory_get', { id: shortId });
      assert.equal(got.id, saved.id);
      assert.match(got.body, /-0\.40 mm/);

      const flagged = await tools.call('memory_flag', { id: shortId, reason: '新版本默认已变' });
      assert.equal(flagged.ok, true);
      assert.equal(flagged.item.id, saved.id);
      assert.equal(flagged.item.suspect, 1);

      // 2) kind inference: correction -> rule, fact -> wiki
      const pRule = await tools.call('memory_propose', {
        scope: 'global', kind: 'correction', title: '用户纠正某偏好', body: '以后统一用新写法。', evidence: '用户原话',
      });
      assert.equal(pRule.tier, 'rule');

      const pWiki = await tools.call('memory_propose', {
        scope: 'project', owner: 'cem', kind: 'fact', title: 'FEKO 某参数实测', body: '实测误差 0.012。', evidence: 'run.py:42',
      });
      assert.equal(pWiki.tier, 'wiki');
      const obs = mem.readObserved('mcp', pWiki.path);
      assert.match(obs.body, /类型：fact/);
      assert.match(obs.body, /实测依据：run\.py:42/);

      // 3) Duplicate against existing enabled memory body is skipped cleanly
      const pDup = await tools.call('memory_propose', {
        scope: 'project', owner: 'cem', kind: 'fact', title: '重复提交', body: '  APM 带来 -0.40 mm 线性相位偏移。 ',
      });
      assert.equal(pDup.duplicate, true);
      assert.equal(pDup.existingId, saved.id);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P3: agy-hook pushes project L1 brief once on UserPromptSubmit, and health.js aggregates audit.log + L0/L2/governance metrics', async () => {
    const fakeHome = mkTmp('ame-um-p3-');
    const dbDir = mkTmp('ame-um-hlth-');
    const vault = openVault(dbDir);
    try {
      // 1) AGY UserPromptSubmit L1 brief push
      const briefsDir = path.join(fakeHome, '.ametyping', 'memory', 'briefs');
      fs.mkdirSync(briefsDir, { recursive: true });
      fs.writeFileSync(path.join(briefsDir, 'cem.md'), 'CEM 项目最新简报：VVD 交叉验证收尾中', 'utf8');
      fs.writeFileSync(path.join(briefsDir, 'index.json'), JSON.stringify({
        projects: [{ id: 'cem', name: 'CEM 电磁求解器', dirs: ['G:/CEM'], keywords: ['cem', 'vvd'] }],
      }), 'utf8');

      const out1 = await runHook('agy-hook.js', {
        conversationId: 'conv-123',
        hook_event_name: 'UserPromptSubmit',
        prompt: '<USER_REQUEST>帮我看下 cem 项目的 VVD 结果</USER_REQUEST>',
        cwd: 'D:/',
      }, {
        args: ['UserPromptSubmit'],
        env: { USERPROFILE: fakeHome, HOME: fakeHome, AME_PORT: '9' },
      });
      const j1 = JSON.parse(out1);
      assert.match(j1.additionalContext || '', /VVD 交叉验证收尾中/);

      // Second prompt in same conversation is deduplicated
      const out2 = await runHook('agy-hook.js', {
        conversationId: 'conv-123',
        hook_event_name: 'UserPromptSubmit',
        prompt: '<USER_REQUEST>继续看 cem</USER_REQUEST>',
        cwd: 'D:/',
      }, {
        args: ['UserPromptSubmit'],
        env: { USERPROFILE: fakeHome, HOME: fakeHome, AME_PORT: '9' },
      });
      assert.equal(JSON.parse(out2 || '{}').additionalContext, undefined);

      // 2) Memory Health computation from audit.log + SQLite
      const mem = createMemory(vault);
      const rev = createReview({ vault, memory: mem });
      mem.save({ scope: 'global', owner: '', tier: 'rule', name: 'G1', body: '全局铁律正文' });
      mem.save({ scope: 'machine', owner: 'pc-a', tier: 'rule', name: 'M1', body: '单机铁律正文' });
      mem.save({ scope: 'project', owner: 'cem', tier: 'wiki', name: 'W1', body: 'L2 百科正文' });

      const nowTs = Date.parse('2026-12-28T08:00:00Z');
      const auditFile = path.join(dbDir, 'audit.log');
      fs.writeFileSync(auditFile, [
        '2026-12-27T10:00:00.000Z mcp-call pc-a antigravity-client memory memory_get',
        '2026-12-27T11:00:00.000Z mcp-call pc-a claude-code memory memory_search',
        '2026-12-27T11:30:00.000Z mcp-call pc-a agy-hook memory memory_prefetch',
        '2026-12-27T12:00:00.000Z mcp-call pc-a claude-code memory memory_propose',
        '2026-12-10T12:00:00.000Z mcp-call dell97 codex-mcp-client memory memory_search',
        '2026-12-27T12:05:00.000Z mcp-call pc-a claude-code hpc hpc_jobs',
      ].join('\n') + '\n');

      const health = createMemoryHealth({ vault, memory: mem, review: rev, auditLogPath: auditFile, now: () => nowTs }).compute();
      assert.equal(health.usage.w7.total, 4);
      assert.equal(health.usage.w7.reads, 3);
      assert.equal(health.usage.w7.prefetch, 1);
      assert.equal(health.usage.w7.propose, 1);
      assert.equal(health.usage.w28.total, 5);
      assert.equal(health.usage.w28.byMachine.dell97, 1);
      assert.equal(health.inventory.ruleCount, 2);
      assert.equal(health.inventory.wikiCount, 1);
      assert.equal(health.l0.byMachine['pc-a'].indexBytes, 0);
      assert.ok(health.l0.byMachine['pc-a'].totalBytes > 0);
    } finally {
      vault.close();
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
