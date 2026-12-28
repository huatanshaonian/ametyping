'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createAgentMemoryVerifier,
  buildReadonlyCommand,
  extractJsonPayload,
} = require('../agent/memory-verify');
const {
  createMemoryVerifier,
  detectAmbiguousMemories,
  resolveVerifyTarget,
  VERIFY_POOL,
} = require('../server/vault/verify');
const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createReview } = require('../server/vault/review');

function tmpDir(prefix = 'ame-mv-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('buildReadonlyCommand enforces read-only flags for each harness', () => {
  const c1 = buildReadonlyCommand('claude', '/usr/bin/claude', 'sonnet', 'check this');
  assert.ok(c1.args.includes('--permission-mode'));
  assert.ok(c1.args.includes('plan'));
  assert.ok(c1.args.includes('--allowedTools'));
  assert.ok(c1.args.includes('--model'));
  assert.equal(c1.stdin, 'check this');

  const c2 = buildReadonlyCommand('codex', '/usr/bin/codex', 'gpt-6.1-terra', 'check this');
  assert.deepEqual(c2.args.slice(0, 4), ['exec', '--ephemeral', '--sandbox', 'read-only']);
  assert.equal(c2.stdin, 'check this');
  const c2e = buildReadonlyCommand('codex', '/usr/bin/codex', 'gpt-6.3-astra-high', 'check this');
  assert.deepEqual(c2e.args.slice(-5), ['-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"', '-']);

  // agy ≥1.6.4: --mode plan, prompt on stdin, no -p (it now takes the prompt as its value)
  const c3 = buildReadonlyCommand('agy', '/usr/bin/agy', 'claude-sonnet-5-5-medium', 'check this');
  assert.deepEqual(c3.args.slice(0, 2), ['--mode', 'plan']);
  assert.ok(!c3.args.includes('-p'));
  assert.equal(c3.stdin, 'check this');
  const c3l = buildReadonlyCommand('agy', '/usr/bin/agy', '', 'check this', { agyStyle: 'legacy' });
  assert.deepEqual(c3l.args, ['-p', '--approval-mode', 'plan']);
});

test('extractJsonPayload parses fenced and trailing JSON blocks', () => {
  const fenced = '核查完成：\n```json\n{"verdict":"outdated","summary":"已部署","evidence":["deploy.js:12"],"suggestedBody":"已于 2026-12-01 部署","lowRisk":true}\n```';
  const p1 = extractJsonPayload(fenced);
  assert.equal(p1.verdict, 'outdated');
  assert.deepEqual(p1.evidence, ['deploy.js:12']);

  const trailing = '分析过程...\n{"verdict":"confirmed","summary":"与代码一致","evidence":[],"suggestedBody":"","lowRisk":true}';
  const p2 = extractJsonPayload(trailing);
  assert.equal(p2.verdict, 'confirmed');
});

test('agent memory verifier enforces control gate, directory check, and quota detection', async () => {
  const dir = tmpDir('ame-mv-cwd-');
  try {
    const noCtrl = createAgentMemoryVerifier({ control: false });
    const r0 = await noCtrl.verify({ cwd: dir, harness: 'claude', memory: { name: 'x', body: 'y' } });
    assert.equal(r0.ok, false);
    assert.equal(r0.code, 'no_control');

    const fakeHarness = {
      find: (id) => (id === 'claude' ? '/fake/claude' : ''),
      proxyFor: () => '',
      childEnv: () => ({ ...process.env }),
    };

    const quotaExec = async () => ({ ok: false, code: 1, out: '', err: '429 rate limit exceeded', timedOut: false });
    const vQuota = createAgentMemoryVerifier({ harness: fakeHarness, control: true, exec: quotaExec });
    const rQuota = await vQuota.verify({ cwd: dir, harness: 'claude', model: 'sonnet', memory: { name: 'a', body: 'b' } });
    assert.equal(rQuota.ok, false);
    assert.equal(rQuota.quota, true);
    assert.equal(rQuota.code, 'quota');

    const okExec = async () => ({
      ok: true,
      code: 0,
      out: JSON.stringify({
        verdict: 'outdated',
        summary: '已合入 main 并部署',
        evidence: ['remote/server/server.js:167'],
        suggestedBody: '该功能已于 2026-12-09 合入 main 并完成部署。',
        lowRisk: true,
      }),
      err: '',
      timedOut: false,
    });
    // agy runs with the mesh's background environment (no update check) and the --mode plan flag style
    let agyCall = null;
    const agyHarness = { ...fakeHarness, find: () => '/fake/agy' };
    const vAgy = createAgentMemoryVerifier({ harness: agyHarness, control: true, agyStyle: () => 'mode',
      exec: async (bin, args, o) => { agyCall = { args, env: o.env }; return okExec(); } });
    await vAgy.verify({ cwd: dir, harness: 'agy', model: 'gemini-4-neon-medium', memory: { name: 'a', body: 'b' } });
    assert.deepEqual(agyCall.args.slice(0, 2), ['--mode', 'plan']);
    assert.equal(agyCall.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

    const vOk = createAgentMemoryVerifier({ harness: fakeHarness, control: true, exec: okExec });
    const rOk = await vOk.verify({ cwd: dir, harness: 'claude', model: 'sonnet', memory: { name: 'a', body: '是否部署还需实际查看' } });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.result.verdict, 'outdated');
    assert.equal(rOk.result.evidence[0], 'remote/server/server.js:167');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server verifier reuses AmeTeam fast-coder pool, falls back on quota, and integrates with low-risk auto-approve', async () => {
  const dir = tmpDir('ame-mv-vault-');
  const vault = openVault(dir);
  const memory = createMemory(vault, { linked: () => [] });
  try {
    memory.project({ id: 'ametyping', name: 'AmeTyping', paths: [{ machine: 'pc1', path: 'D:/ametyping' }] });
    const m1 = memory.save({
      scope: 'project',
      owner: 'ametyping',
      name: '部署状态记录',
      body: '新记忆模块是否部署还需实际查看。',
      enabled: true,
      tier: 'wiki',
      source: 'test',
    });
    const m2 = memory.save({
      scope: 'project',
      owner: 'ametyping',
      name: '明确规范',
      body: '所有测试必须通过 node --test 验证。',
      enabled: true,
      source: 'test',
    });

    const cooldownCalls = [];
    const poolCandidates = [
      { harness: 'agy', model: 'claude-sonnet-5-5-medium' },
      { harness: 'claude', model: 'sonnet' },
      { harness: 'codex', model: 'gpt-6.2-sol' },
    ];
    const cooled = new Set();
    const fakeModelRouter = {
      selectCandidate(poolName, { exclude = [] } = {}) {
        assert.equal(poolName, VERIFY_POOL);
        const ex = new Set(exclude);
        const next = poolCandidates.find((c) => !ex.has(`${c.harness}|${c.model}`) && !ex.has(c.harness) && !cooled.has(`${c.harness}|${c.model}`));
        return next ? { ok: true, pool: poolName, candidate: next } : { ok: false, exhausted: true };
      },
      markCooldown(harness, model, reason) {
        cooldownCalls.push({ harness, model, reason });
        cooled.add(`${harness}|${model}`);
      },
    };

    const sent = [];
    let verifierRef = null;
    const fakeSocket = {
      readyState: 1,
      memoryAllowed: true,
      send(raw) {
        const msg = JSON.parse(raw);
        sent.push(msg);
        if (msg.t === 'memory-verify') {
          setImmediate(() => {
            if (msg.harness === 'agy') {
              // First candidate hits quota -> triggers markCooldown and fallback to claude:sonnet
              verifierRef.handleMessage('pc1', {
                t: 'memory-verify-result',
                rid: msg.rid,
                ok: false,
                code: 'quota',
                quota: true,
                harness: 'agy',
                model: msg.model,
                msg: '429 quota exceeded',
              });
            } else {
              verifierRef.handleMessage('pc1', {
                t: 'memory-verify-result',
                rid: msg.rid,
                ok: true,
                harness: msg.harness,
                model: msg.model,
                cwd: msg.cwd,
                durationMs: 420,
                result: {
                  verdict: 'outdated',
                  summary: '实测已合入 main 并上线运行',
                  evidence: ['remote/server/vault/verify.js:1'],
                  suggestedBody: '新记忆模块已合入 main 并部署运行（依据：remote/server/vault/verify.js:1）。',
                  lowRisk: true,
                  // a current agent reports its hard checks
                  checks: { repo: { head: 'a'.repeat(40), branch: 'main', stale: false, staleReasons: [] }, evidence: { checked: 1, passed: 1, failed: [] }, gates: [] },
                },
              });
            }
          });
        }
      },
    };
    const machines = new Map([['pc1', { name: 'pc1', online: true, sockets: [fakeSocket] }]]);

    verifierRef = createMemoryVerifier({
      machines,
      memory,
      getModelRouter: () => fakeModelRouter,
    });

    // Ambiguous detection should only pick m1, not m2
    const detected = detectAmbiguousMemories(memory.list(), memory, machines);
    assert.equal(detected.length, 1);
    assert.equal(detected[0].id, m1.id);
    assert.deepEqual(resolveVerifyTarget(m1, memory, machines), { machine: 'pc1', cwd: 'D:/ametyping', source: 'project-dir' });

    const ask = async (_prompt, _schema, task) => {
      if (task === 'memoryApprove') {
        return { approve: true, risk: 'low', note: '有明确文件实测证据，低风险放行' };
      }
      return { summary: '', groups: [] };
    };

    const review = createReview({
      vault,
      memory,
      ask,
      machines: () => ['pc1'],
      verifier: verifierRef,
    });

    // Enable low-risk auto-approve and run batch verification
    review.setAutoApproveEnabled(true);
    const batch = await review.verifyAmbiguousBatch({ limit: 5, autoApprove: true });
    assert.equal(batch.ok, true);
    assert.equal(batch.verified, 1);
    assert.equal(batch.autoApproved, 1);
    assert.equal(cooldownCalls.length, 1);
    assert.equal(cooldownCalls[0].harness, 'agy');
    // agy (quota) -> claude answers -> outdated verdict is cross-checked by a different model (codex)
    assert.equal(sent.length, 3);
    assert.equal(sent[1].harness, 'claude');
    assert.equal(sent[1].model, 'sonnet');
    assert.equal(sent[2].harness, 'codex');

    const updated = memory.list().find((x) => x.id === m1.id);
    assert.match(updated.body, /已合入 main 并部署运行/);

    // Verify rollback works cleanly
    const approvals = review.listAutoApprovals(10);
    assert.equal(approvals.length, 1);
    const rb = review.rollbackAutoApproval(approvals[0].id);
    assert.equal(rb.ok, true);
    const restored = memory.list().find((x) => x.id === m1.id);
    assert.equal(restored.body, '新记忆模块是否部署还需实际查看。');

    review.close();
    verifierRef.close();
  } finally {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyAmbiguousBatch processes all ambiguous memories without cap at concurrency 3', async () => {
  const dir = tmpDir('ame-mv-conc-');
  const vault = openVault(dir);
  const memory = createMemory(vault, { linked: () => [] });
  try {
    memory.project({ id: 'ametyping', name: 'AmeTyping', paths: [{ machine: 'pc1', path: 'D:/ametyping' }] });
    for (let i = 1; i <= 7; i++) {
      memory.save({
        scope: 'project',
        owner: 'ametyping',
        name: `模糊记忆-${i}`,
        body: `第 ${i} 条功能是否部署还需实际查看。`,
        enabled: true,
        source: 'test',
      });
    }

    let inFlight = 0, maxInFlight = 0;
    const order = [];
    const fakeVerifier = {
      detectAmbiguous() {
        return memory.list().filter((m) => m.enabled).map((m) => ({
          id: m.id,
          name: m.name,
          scope: m.scope,
          owner: m.owner,
          matched: '是否部署',
          target: { machine: 'pc1', cwd: 'D:/ametyping', source: 'project-dir' },
        }));
      },
      async verifyMemory(row) {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        order.push(row.name);
        await new Promise((r) => setTimeout(r, 25));
        inFlight--;
        return {
          ok: true,
          machine: 'pc1',
          cwd: 'D:/ametyping',
          harness: 'claude',
          model: 'sonnet',
          pool: 'fast-coder',
          durationMs: 25,
          result: {
            verdict: 'outdated',
            summary: '已核实',
            evidence: ['test.js:1'],
            suggestedBody: `${row.name} 已实测确认部署完成。`,
            lowRisk: true,
          },
        };
      },
    };

    const review = createReview({
      vault,
      memory,
      ask: async () => ({ summary: '', groups: [] }),
      machines: () => ['pc1'],
      verifier: fakeVerifier,
    });

    const batch = await review.verifyAmbiguousBatch({ autoApprove: false });
    assert.equal(batch.ok, true);
    assert.equal(batch.actionable, 7);
    assert.equal(batch.verified, 7);
    assert.equal(batch.queued, 7);
    assert.equal(maxInFlight, 3);
    assert.equal(order.length, 7);

    review.close();
  } finally {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const { buildVerifyPrompt } = require('../agent/memory-verify');
const PROV = '来源：nas:nightly/2026-12-11/811dd56240c6（日报）。依据类型：用户要求。';

test('opencode is refused for verification because `opencode run` cannot be forced read-only', () => {
  assert.throws(() => buildReadonlyCommand('opencode', '/usr/bin/opencode', 'magpie/group/opus-main', 'x'), /不支持/);
});

test('verify prompt classifies claims, separates provenance, and forbids audit-log prose', () => {
  const p = buildVerifyPrompt({ memory: { name: 'n', scope: 'project', owner: 'ametyping', body: PROV + '\n\n- 已合入 main，并部署到 NAS 和 Fleet。' }, cwd: 'D:/x' });
  assert.match(p, /A 目录可查/);
  assert.match(p, /B 目录外的运行状态/);
  assert.match(p, /C 记录类/);
  assert.match(p, /discrepancies/);
  const bodyPart = p.slice(p.indexOf('【记忆正文】'));
  assert.ok(!bodyPart.includes('811dd56240c6'), 'provenance must not be in the body section');
  assert.ok(bodyPart.includes('已合入 main'));
  assert.ok(p.includes('【来源说明'));
});

test('agent verifier re-attaches provenance, keeps discrepancies, and drops bodies for unverifiable', async () => {
  const dir = tmpDir('ame-mv-prov-');
  try {
    const fakeHarness = { find: () => '/fake/claude', proxyFor: () => '', childEnv: () => ({}) };
    let out = {};
    const exec = async () => ({ ok: true, code: 0, out: JSON.stringify(out), err: '', timedOut: false });
    const v = createAgentMemoryVerifier({ harness: fakeHarness, control: true, exec });
    const memory = { name: 'a', body: PROV + '\n\n- 规则正文。\n- 已部署到 NAS。' };
    out = { verdict: 'confirmed', summary: 's', evidence: ['a.js:1'], discrepancies: ['b.js:2 仍禁止提交'], unverifiable: ['已部署到 NAS'], suggestedBody: '- 规则正文。', lowRisk: true };
    const r1 = await v.verify({ cwd: dir, harness: 'claude', memory });
    assert.equal(r1.result.suggestedBody, PROV + '\n\n- 规则正文。');
    assert.deepEqual(r1.result.discrepancies, ['b.js:2 仍禁止提交']);
    assert.deepEqual(r1.result.unverifiable, ['已部署到 NAS']);
    out = { verdict: 'unverifiable', summary: 's', evidence: [], suggestedBody: '- 可能已部署，待确认。', lowRisk: true };
    const r2 = await v.verify({ cwd: dir, harness: 'claude', memory });
    assert.equal(r2.result.suggestedBody, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server verifier skips non-read-only harnesses from the pool', async () => {
  const dir = tmpDir('ame-mv-ro-');
  const vault = openVault(dir);
  const memory = createMemory(vault, { linked: () => [] });
  try {
    memory.project({ id: 'p', name: 'P', paths: [{ machine: 'pc1', path: dir }] });
    const m = memory.save({ scope: 'project', owner: 'p', name: 'x', body: '是否部署还需实际查看', enabled: true, source: 'test' });
    const pool = [{ harness: 'opencode', model: 'magpie/group/opus-main' }, { harness: 'codex', model: 'gpt-6.1-terra' }];
    const router = { selectCandidate(_p, { exclude = [], availableHarnesses } = {}) {
      const ex = new Set(exclude);
      const c = pool.find((x) => !ex.has(x.harness) && !ex.has(`${x.harness}|${x.model}`) && (!availableHarnesses || availableHarnesses.includes(x.harness)));
      return c ? { ok: true, candidate: c } : { ok: false };
    } };
    const sent = [];
    let ref;
    const sock = { readyState: 1, memoryAllowed: true, send(raw) {
      const msg = JSON.parse(raw); sent.push(msg);
      setImmediate(() => ref.handleMessage('pc1', { t: 'memory-verify-result', rid: msg.rid, ok: true, harness: msg.harness, model: msg.model, result: { verdict: 'confirmed', summary: 'ok', evidence: [], suggestedBody: '', lowRisk: true } }));
    } };
    const machines = new Map([['pc1', { name: 'pc1', online: true, sockets: [sock], harnesses: [{ id: 'opencode', installed: true }, { id: 'codex', installed: true }] }]]);
    ref = createMemoryVerifier({ machines, memory, getModelRouter: () => router, log: null });
    const r = await ref.verifyMemory(m);
    assert.equal(r.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].harness, 'codex');
    assert.match(sent[0].question, /是否部署/);
    ref.close();
  } finally {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('batch verification skips memories with a pending verify proposal or recently verified unchanged', async () => {
  const dir = tmpDir('ame-mv-dedupe-');
  const vault = openVault(dir);
  const memory = createMemory(vault, { linked: () => [] });
  try {
    memory.project({ id: 'p', name: 'P', paths: [{ machine: 'pc1', path: 'D:/p' }] });
    const changing = memory.save({ scope: 'project', owner: 'p', name: '改动', body: PROV + '\n\n功能是否部署还需实际查看。', enabled: true, source: 'test' });
    const stable = memory.save({ scope: 'project', owner: 'p', name: '稳定', body: '规则是否同步还需核对。', enabled: true, source: 'test' });
    const calls = [];
    const fakeVerifier = {
      detectAmbiguous: () => memory.list().filter((m) => m.enabled).map((m) => ({ id: m.id, name: m.name, matched: '是否', target: { machine: 'pc1', cwd: 'D:/p' } })),
      async verifyMemory(row, opts) {
        calls.push({ name: row.name, question: opts.question });
        const changed = row.id === changing.id;
        return { ok: true, machine: 'pc1', cwd: 'D:/p', harness: 'claude', model: 'sonnet', result: {
          verdict: changed ? 'outdated' : 'confirmed', summary: 's', evidence: ['x.js:1'],
          discrepancies: changed ? ['y.js:2 与规则不一致'] : [], unverifiable: [],
          suggestedBody: changed ? '功能代码位于 remote/x.js。' : '', lowRisk: true } };
      },
    };
    const review = createReview({ vault, memory, ask: async () => ({ summary: '', groups: [] }), machines: () => ['pc1'], verifier: fakeVerifier });
    const b1 = await review.verifyAmbiguousBatch({ autoApprove: false });
    assert.equal(b1.verified, 2);
    assert.equal(b1.queued, 1);
    assert.equal(calls[0].question, '', 'batch relies on the default question from the verifier');
    const proposal = vault.db.prepare("SELECT result FROM memory_reviews WHERE kind='verify'").get();
    const op = JSON.parse(proposal.result).groups[0];
    assert.equal(op.operations[0].body, PROV + '\n\n功能代码位于 remote/x.js。', 'server re-attaches provenance');
    assert.match(op.reason, /规则与代码落实不一致.*y\.js:2/);
    const b2 = await review.verifyAmbiguousBatch({ autoApprove: false });
    assert.equal(b2.actionable, 0);
    assert.equal(b2.skippedDuplicate, 2);
    assert.equal(calls.length, 2);
    // A manual verify (e.g. with a custom question) is never deduplicated.
    const manual = await review.verifyMemory({ id: stable.id, question: '看一下' });
    assert.equal(manual.ok, true);
    assert.equal(calls.length, 3);
    review.close();
  } finally {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
