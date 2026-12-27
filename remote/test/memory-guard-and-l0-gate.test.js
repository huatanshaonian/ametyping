'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { checkMemoryFileWrite, isProtectedMemoryPath } = require('../agent/memory-guard');
const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createReview } = require('../server/vault/review');

const ROOT = path.resolve(__dirname, '..', '..');

function runHook(scriptName, payload, { args = [], env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, scriptName), ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', () => resolve({ out: out.trim(), err: err.trim() }));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe('memory-guard: PreToolUse interception of direct native memory file edits', () => {
  const fakeHome = process.platform === 'win32' ? 'C:\\Users\\Tester' : '/home/tester';

  it('blocks writes to Claude/Codex/AGY/OpenCode native memory paths and allows normal project files & read commands', () => {
    const opts = { home: fakeHome, env: {} };

    // Blocked native memory paths
    for (const p of [
      path.join(fakeHome, '.claude', 'projects', 'G--feko-data-plasma', 'memory', 'notes.md'),
      path.join(fakeHome, '.claude', 'CLAUDE.md'),
      path.join(fakeHome, '.claude', 'rules', 'custom.md'),
      path.join(fakeHome, '.codex', 'memories', 'daily.md'),
      path.join(fakeHome, '.codex', 'AGENTS.md'),
      path.join(fakeHome, '.gemini', 'GEMINI.md'),
      path.join(fakeHome, '.gemini', 'config', 'rules', 'r.md'),
      path.join(fakeHome, '.config', 'opencode', 'AGENTS.md'),
    ]) {
      assert.equal(isProtectedMemoryPath(p, opts), true, `should protect ${p}`);
      const r = checkMemoryFileWrite({ toolName: 'Write', toolInput: { file_path: p }, ...opts });
      assert.equal(r.allow, false, `Write to ${p} must be denied`);
      assert.match(r.reason, /memory_propose/);
    }

    // Allowed normal project files (even named memory.md or AGENTS.md inside a git repo)
    for (const p of [
      path.join(fakeHome, 'work', 'repo', 'README.md'),
      path.join(fakeHome, 'work', 'repo', 'AGENTS.md'),
      path.join(fakeHome, 'work', 'repo', 'docs', 'memory.md'),
    ]) {
      assert.equal(isProtectedMemoryPath(p, opts), false, `should allow ${p}`);
      assert.equal(checkMemoryFileWrite({ toolName: 'write_file', toolInput: { Path: p }, ...opts }).allow, true);
    }

    // apply_patch targeting protected memory file is blocked
    const patchTarget = path.join(fakeHome, '.claude', 'projects', 'D--repo', 'memory', 'state.md');
    const rPatch = checkMemoryFileWrite({
      toolName: 'apply_patch',
      toolInput: { command: `*** Begin Patch\n*** Add File: ${patchTarget}\n+hello\n*** End Patch` },
      ...opts,
    });
    assert.equal(rPatch.allow, false);

    // Shell reads allowed, shell writes blocked
    const claudeMd = path.join(fakeHome, '.claude', 'CLAUDE.md');
    assert.equal(checkMemoryFileWrite({ toolName: 'Bash', toolInput: { command: `cat "${claudeMd}"` }, ...opts }).allow, true);
    assert.equal(checkMemoryFileWrite({ toolName: 'Bash', toolInput: { command: `echo hi >> "${claudeMd}"` }, ...opts }).allow, false);
    assert.equal(checkMemoryFileWrite({ toolName: 'run_command', toolInput: { CommandLine: `Set-Content "${claudeMd}" "hi"` }, ...opts }).allow, false);
  });

  it('denies protected memory edits across master-guard-hook (Claude), codex-hook, and agy-hook subprocesses', async () => {
    const target = path.join(os.homedir(), '.claude', 'projects', 'D--test', 'memory', 'auto.md');

    const rClaude = await runHook('master-guard-hook.js', {
      session_id: 's-claude', tool_name: 'Write', tool_input: { file_path: target, content: 'x' },
    });
    const jClaude = JSON.parse(rClaude.out);
    assert.equal(jClaude.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(jClaude.hookSpecificOutput.permissionDecisionReason, /memory_propose/);

    const rCodex = await runHook('codex-hook.js', {
      hook_event_name: 'PreToolUse', session_id: 's-codex', tool_name: 'apply_patch',
      tool_input: { command: `*** Add File: ${target}\n+hi` },
    });
    const jCodex = JSON.parse(rCodex.out);
    assert.equal(jCodex.decision, 'block');
    assert.match(jCodex.reason, /memory_propose/);

    const rAgy = await runHook('agy-hook.js', {
      conversationId: 'c-agy', hook_event_name: 'PreToolUse', tool_name: 'write_file',
      tool_input: JSON.stringify({ Path: target, Content: 'x' }),
    }, { args: ['PreToolUse'] });
    const jAgy = JSON.parse(rAgy.out);
    assert.equal(jAgy.decision, 'deny');
    assert.match(jAgy.reason, /memory_propose/);
  });
});

describe('Memory review L2 default tiering and human-only L0 approval gate', () => {
  it('defaults autoReview creates to L2 wiki and holds any L0 rule creation for manual user approval', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-l0-gate-'));
    const vault = openVault(dir);
    try {
      const mem = createMemory(vault);
      mem.project({ id: 'cem', name: 'CEM' });
      const rev = createReview({
        vault,
        memory: mem,
        machines: () => ['pc-a'],
        ask: async () => ({
          summary: '分流测试',
          groups: [
            {
              title: 'CST 实测进入 L2 wiki',
              reason: '具体仿真踩坑，按需检索即可',
              category: 'rewrite',
              operations: [{
                action: 'create', target: '', scope: 'project', owner: 'cem', tier: 'wiki',
                name: 'CST 2022.5 APM 实测', body: '开启 APM 会带来端口 Z0 变化。',
              }],
            },
            {
              title: '新增全局 L0 行为规则（必须人工审批）',
              reason: '声称是全局默认行为',
              category: 'rewrite',
              operations: [{
                action: 'create', target: '', scope: 'global', owner: '', tier: 'rule',
                name: '新成员默认用 agy', body: '所有新成员默认传 tool=agy。',
              }],
            },
            {
              title: '新增本机 L0 规则（也必须人工审批）',
              reason: '声称是本机 L0 铁律',
              category: 'scope',
              operations: [{
                action: 'create', target: '', scope: 'machine', owner: 'pc-a', tier: 'rule',
                name: '本机 L0 约束', body: '始终做某事。',
              }],
            },
          ],
        }),
      });

      mem.observe('pc-a', { items: [{ path: '/tmp/a.md', scope: 'machine', owner: 'pc-a', provider: 'agent-propose', body: '新来源' }] });
      const out = await rev.autoReview();
      assert.equal(out.autoApplied, 1, 'only the L2 wiki create may auto-apply');
      assert.equal(out.pendingManual, 2, 'both L0 rule creates must wait for human approval');

      const published = mem.list();
      assert.equal(published.length, 1);
      assert.equal(published[0].name, 'CST 2022.5 APM 实测');
      assert.equal(published[0].tier, 'wiki');

      // Even sweepAutoApprove (Maker-Checker) must refuse to auto-approve L0 rule creations
      const sw = await rev.sweepAutoApprove();
      assert.equal(sw.approved, 0);
      assert.equal(rev.listPendingProposals().proposals.length, 2);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Maker-Checker isLowRiskCandidate blocks wiki->rule upgrades and machine->global rule promotions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-l0-promo-'));
    const vault = openVault(dir);
    try {
      const mem = createMemory(vault);
      const w = mem.save({ scope: 'global', owner: '', name: '可检索知识', body: '旧知识', tier: 'wiki' });
      const mRule = mem.save({ scope: 'machine', owner: 'pc-a', name: '单机铁律', body: '仅本机生效', tier: 'rule' });
      const rev = createReview({
        vault,
        memory: mem,
        machines: () => ['pc-a'],
        ask: async () => ({ approve: true, risk: 'low', note: 'mock' }),
      });

      rev.manual({
        refs: [
          { kind: 'memory', id: w.id, revision: w.revision },
          { kind: 'memory', id: mRule.id, revision: mRule.revision },
        ],
        groups: [
          {
            title: '把 wiki 升成 L0 rule',
            category: 'rewrite',
            reason: '试图升级到 L0',
            operations: [{ action: 'update', target: 'item1', scope: 'global', owner: '', tier: 'rule', name: '可检索知识', body: '升级成 L0' }],
          },
          {
            title: '把单机 L0 rule 升成全局 L0 rule',
            category: 'scope',
            reason: '试图扩大到全局',
            operations: [{ action: 'update', target: 'item2', scope: 'global', owner: '', tier: 'rule', name: '单机铁律', body: '变成全局铁律' }],
          },
        ],
      });

      const sw = await rev.sweepAutoApprove();
      assert.equal(sw.approved, 0);
      assert.equal(rev.listPendingProposals().proposals.length, 2);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
