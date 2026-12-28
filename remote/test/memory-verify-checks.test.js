'use strict';
// Hard checks around read-only memory verification (2026-12-28): repo freshness, evidence citations,
// dropped facts / large deletions, cross-model agreement, discrepancies reported once as notices, and target selection.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { inspectRepo, checkEvidence, gateResult, createAgentMemoryVerifier } = require('../agent/memory-verify');
const { createMemoryVerifier, detectAmbiguousMemories, resolveVerifyTarget } = require('../server/vault/verify');
const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createReview } = require('../server/vault/review');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

function makeRepos() {
  const root = tmp('ame-mvc-');
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const other = path.join(root, 'other');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'clone', '-q', bare, work);
  fs.mkdirSync(path.join(work, 'src'));
  fs.writeFileSync(path.join(work, 'src', 'solver.py'), ['# solver', 'GMRES_TOL = 1e-4', 'BLOCK_RESTART = 120', 'BLOCK_MAXITER = 800', ''].join('\n'));
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'init');
  git(work, 'branch', '-M', 'main');
  git(work, 'push', '-q', '-u', 'origin', 'main');
  // another clone pushes a newer commit: `work` is now behind the remote without knowing it
  git(root, 'clone', '-q', bare, other);
  fs.writeFileSync(path.join(other, 'NEW.md'), 'x');
  git(other, 'add', '.');
  git(other, 'commit', '-q', '-m', 'newer');
  git(other, 'push', '-q', 'origin', 'main');
  return { root, work, other };
}

test('inspectRepo detects a checkout that is behind its remote; checkEvidence opens cited lines and commits', () => {
  const r = makeRepos();
  try {
    const behind = inspectRepo(r.work);
    assert.equal(behind.git, true);
    assert.equal(behind.stale, true);
    assert.match(behind.staleReasons.join(' '), /落后/);
    const fresh = inspectRepo(r.other);
    assert.equal(fresh.stale, false);

    const head = git(r.work, 'rev-parse', 'HEAD');
    // a commit cited together with its repo path is found there even when the working directory is not a repo
    const elsewhere = checkEvidence([`${r.work.replace(/\\/g, '/')} 的 git log -1 为 ${head}`], { cwd: r.root });
    assert.equal(elsewhere.passed, 1);
    const ev = checkEvidence([
      'src/solver.py:3 `BLOCK_RESTART = 120`：重启长度',
      'src/solver.py:4：BLOCK_MAXITER 为 800',
      'src/solver.py:3 `BLOCK_RESTART = 80`：错误片段',
      'src/solver.py:99：不存在的行',
      'src/missing.py:1：不存在的文件',
      `${head}：初始提交`,
      'deadbee1：不存在的提交',
      '没有可核对引用的说明',
    ], { cwd: r.work, top: r.work });
    assert.equal(ev.checked, 7);
    assert.equal(ev.passed, 3);
    assert.equal(ev.failed.length, 4);

    assert.ok(gateResult({ verdict: 'outdated' }, { repo: behind, evidence: ev }).length >= 2);
    assert.match(gateResult({ verdict: 'false' }, { repo: fresh, evidence: { checked: 0, passed: 0, failed: [] } }).join(''), /没有可核对/);
    assert.deepEqual(gateResult({ verdict: 'confirmed' }, { repo: fresh, evidence: { checked: 2, passed: 2, failed: [] } }), []);
  } finally { fs.rmSync(r.root, { recursive: true, force: true }); }
});

test('agent verifier attaches checks and drops lowRisk when the tree is stale', async () => {
  const r = makeRepos();
  try {
    const harness = { find: () => '/fake/claude', proxyFor: () => '', childEnv: () => ({ ...process.env }) };
    const exec = async () => ({ ok: true, code: 0, err: '', timedOut: false, out: JSON.stringify({
      verdict: 'outdated', summary: 's', evidence: ['src/solver.py:3 `BLOCK_RESTART = 120`：x'], suggestedBody: 'restart=120', lowRisk: true,
    }) });
    const v = createAgentMemoryVerifier({ harness, control: true, exec });
    const res = await v.verify({ cwd: r.work, harness: 'claude', model: 'sonnet', memory: { name: 'm', body: 'restart=80' } });
    assert.equal(res.ok, true);
    assert.equal(res.result.lowRisk, false);
    assert.equal(res.result.checks.repo.stale, true);
    assert.equal(res.result.checks.evidence.passed, 1);
    const res2 = await v.verify({ cwd: r.other, harness: 'claude', model: 'sonnet', memory: { name: 'm', body: 'restart=80' } });
    assert.equal(res2.result.lowRisk, true);
    assert.deepEqual(res2.result.checks.gates, []);
  } finally { fs.rmSync(r.root, { recursive: true, force: true }); }
});

// Server-side harness: a fake machine whose agent answers with scripted results per call.
function serverFixture(script) {
  const dir = tmp('ame-mvs-');
  const vault = openVault(dir);
  const memory = createMemory(vault, { linked: () => [] });
  memory.project({ id: 'cem', name: 'CEM', paths: [{ machine: 'pc1', path: '/w/cem' }] });
  const pool = [{ harness: 'claude', model: 'sonnet' }, { harness: 'codex', model: 'gpt' }];
  const router = { selectCandidate(_p, { exclude = [] } = {}) { const ex = new Set(exclude); const c = pool.find((x) => !ex.has(`${x.harness}|${x.model}`) && !ex.has(x.harness)); return c ? { ok: true, candidate: c } : { ok: false }; }, markCooldown() {} };
  const sent = [];
  let ref = null;
  const sock = { readyState: 1, memoryAllowed: true, send(raw) {
    const msg = JSON.parse(raw); if (msg.t !== 'memory-verify') return; sent.push(msg);
    const result = script(msg, sent.length);
    setImmediate(() => ref.handleMessage('pc1', { t: 'memory-verify-result', rid: msg.rid, ok: true, harness: msg.harness, model: msg.model, cwd: msg.cwd, result }));
  } };
  const machines = new Map([['pc1', { name: 'pc1', online: true, sockets: [sock] }]]);
  ref = createMemoryVerifier({ machines, memory, getModelRouter: () => router, log: () => {} });
  const todos = [];
  const review = createReview({ vault, memory, machines: () => ['pc1'], verifier: ref, onDiscrepancy: (d) => { todos.push(d); return { ok: true }; },
    ask: async (_p, _s, task) => (task === 'memoryApprove' ? { approve: true, risk: 'low', note: 'ok' } : { summary: '', groups: [] }) });
  review.setAutoApproveEnabled(true);
  return { dir, vault, memory, review, sent, todos, machines, close() { review.close(); vault.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const okChecks = { repo: { head: 'a'.repeat(40), branch: 'main', stale: false, staleReasons: [] }, evidence: { checked: 1, passed: 1, failed: [] }, gates: [] };

test('rewrites that drop dated numbers or most of the text are queued, not auto-approved', async () => {
  const f = serverFixture(() => ({ verdict: 'outdated', summary: 's', evidence: ['a.py:1'], suggestedBody: '余额待查。', lowRisk: true, checks: okChecks }));
  try {
    const m = f.memory.save({ scope: 'project', owner: 'cem', name: 'Colab 余额', body: '2026-11-25 探针上报 1140.73 CCU，是否已更新待确认。' });
    const r = await f.review.verifyMemory({ id: m.id });
    assert.equal(r.changed, true);
    assert.equal(r.autoApproved, false);
    assert.match(r.gates.join(''), /2026-11-25/);
    assert.match(r.gates.join(''), /1140\.73CCU/);
    assert.equal(f.sent.length, 1, 'no cross-check once a hard gate failed');
    assert.equal(f.memory.list().find((x) => x.id === m.id).body, m.body);
    const p = f.review.listPendingProposals().proposals.find((x) => x.reviewId === r.reviewId);
    assert.match(p.reason, /不自动放行/);
  } finally { f.close(); }
});

test('an agent without checks never auto-approves; a disagreeing second model blocks; agreement approves', async () => {
  let mode = 'old', calls = 0;
  const f = serverFixture(() => {
    calls++;
    if (mode === 'old') return { verdict: 'outdated', summary: 's', evidence: [], suggestedBody: 'restart=120', lowRisk: true };
    if (mode === 'disagree') return calls % 2 === 1
      ? { verdict: 'outdated', summary: 'first', evidence: ['a.py:1'], suggestedBody: 'restart=120', lowRisk: true, checks: okChecks }
      : { verdict: 'confirmed', summary: 'second says fine', evidence: [], suggestedBody: '', lowRisk: true, checks: okChecks };
    return { verdict: 'outdated', summary: 'both', evidence: ['a.py:1'], suggestedBody: 'restart=120', lowRisk: true, checks: okChecks };
  });
  try {
    const mk = (name) => f.memory.save({ scope: 'project', owner: 'cem', name, body: 'restart=80', tier: 'wiki' });
    const a = mk('a');
    const r1 = await f.review.verifyMemory({ id: a.id });
    assert.equal(r1.autoApproved, false);
    assert.match(r1.gates.join(''), /版本过旧/);

    mode = 'disagree'; calls = 0;
    const b = mk('b');
    const before = f.sent.length;
    const r2 = await f.review.verifyMemory({ id: b.id });
    assert.equal(f.sent.length - before, 2);
    assert.notEqual(f.sent.at(-1).harness, f.sent.at(-2).harness);
    assert.equal(r2.autoApproved, false);
    assert.equal(r2.cross.agree, false);

    mode = 'agree';
    const c = mk('c');
    const r3 = await f.review.verifyMemory({ id: c.id });
    assert.equal(r3.cross.agree, true);
    assert.equal(r3.autoApproved, true);
    assert.equal(f.memory.list().find((x) => x.id === c.id).body, 'restart=120');
  } finally { f.close(); }
});

test('a rewrite that drops facts about other machines is held for review', async () => {
  const f = serverFixture(() => ({ verdict: 'outdated', summary: 's', evidence: ['a.py:1'], suggestedBody: '- Codex：npm 版用 npm 更新，独立安装版用 codex update。', lowRisk: true, checks: okChecks }));
  try {
    const m = f.memory.save({ scope: 'project', owner: 'cem', name: 'harness 安装来源', tier: 'wiki',
      body: '- Codex：dell97 上是独立安装器装的，用 codex update 更新。本机和 dell211 上是 npm 装的。' });
    const r = await f.review.verifyMemory({ id: m.id });
    assert.equal(r.autoApproved, false);
    assert.match(r.gates.join(''), /本机/);
  } finally { f.close(); }
});

test('agent claims mode keeps a contradiction only when its fleet snapshot evidence checks out', async () => {
  const dir = tmp('ame-mvclaims-');
  try {
    const harness = { find: () => '/fake/claude', proxyFor: () => '', childEnv: () => ({ ...process.env }) };
    let prompt = '';
    const exec = async (_b, _a, o) => { prompt = o.stdin; return { ok: true, code: 0, err: '', timedOut: false, out: JSON.stringify({ summary: 's', claims: [
      { text: 'dell211 上是 npm 装的', verdict: 'contradicted', correction: 'dell211 上是独立安装器装的', evidence: ['fleet:dell211.codex `独立安装器`：快照'] },
      { text: 'dell211 用 0.170', verdict: 'contradicted', correction: 'dell211 用 0.180', evidence: ['fleet:dell211.codex `0.999.0`：编的'] },
      { text: 'dell211 有 E 盘', verdict: 'confirmed', evidence: [] },
    ] }) }; };
    const v = createAgentMemoryVerifier({ harness, control: true, exec, home: dir });
    const facts = { dell211: { online: true, platform: 'win32', harnesses: { codex: { installed: true, version: '0.180.0', method: '独立安装器', path: 'C:/x' } } } };
    const r = await v.verify({ mode: 'claims', focusMachine: 'dell211', harness: 'claude', model: 'sonnet', facts,
      memory: { name: 'm', scope: 'machine', owner: 'dell211', body: 'dell211 上是 npm 装的；dell211 用 0.170' } });
    assert.equal(r.ok, true);
    assert.match(prompt, /^你是只读的「记忆核查员」/, 'internal-session prefix keeps it off the dashboard');
    assert.match(prompt, /各机实测快照/);
    const [a, b, c] = r.result.claims;
    assert.equal(a.verdict, 'contradicted');
    assert.equal(b.verdict, 'unverifiable');
    assert.match(b.note, /0\.999\.0/);
    assert.equal(c.verdict, 'confirmed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('agy on Linux starts through ~/.ametyping/launch.sh like mesh sessions; a stale machine directory falls back to home', async () => {
  const home = tmp('ame-mvagy-');
  try {
    fs.mkdirSync(path.join(home, '.ametyping'));
    fs.writeFileSync(path.join(home, '.ametyping', 'launch.sh'), 'source ~/proxy.sh\n');
    let call = null;
    const harness = { find: () => '/home/x/.local/bin/agy', proxyFor: () => '', childEnv: () => ({ ...process.env }) };
    const v = createAgentMemoryVerifier({ harness, control: true, home, platform: 'linux', agyStyle: () => 'mode',
      exec: async (bin, args, o) => { call = { bin, args, cwd: o.cwd, env: o.env }; return { ok: true, code: 0, err: '', timedOut: false, out: '{"verdict":"confirmed","summary":"ok","evidence":[],"suggestedBody":"","lowRisk":true}' }; } });
    const r = await v.verify({ cwd: 'G:\\cem_runs', harness: 'agy', model: 'claude-sonnet-5-5-medium', memory: { name: 'm', scope: 'machine', owner: 'dell211', body: 'x' } });
    assert.equal(r.ok, true);
    assert.equal(call.bin, 'bash');
    assert.equal(call.args[3], path.join(home, '.ametyping', 'launch.sh'));
    assert.deepEqual(call.args.slice(4, 7), ['/home/x/.local/bin/agy', '--mode', 'plan']);
    assert.equal(call.cwd, home, 'missing hinted directory falls back to home');
    assert.equal(call.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('server fans a cross-machine memory out to each named machine and merges contradictions by sentence', async () => {
  const dir = tmp('ame-mvfan-');
  const vault = openVault(dir);
  try {
    const memory = createMemory(vault, { linked: () => [] });
    memory.project({ id: 'ametyping', name: 'AmeTyping', paths: [{ machine: 'dell97', path: '/home/dell/ametyping' }] });
    const sent = [];
    let ref = null;
    const mkSock = (name) => ({ readyState: 1, memoryAllowed: true, send(raw) {
      const msg = JSON.parse(raw); if (msg.t !== 'memory-verify') return; sent.push({ machine: name, msg });
      const result = msg.mode === 'claims'
        ? { verdict: 'claims', claims: name === 'dell211'
          ? [{ text: '本机和 dell211 上是 npm 装的', verdict: 'contradicted', correction: '本机和 dell211 上是 npm 装的（dell211 已核）', evidence: ['fleet:dell211.codex `npm`'] }]
          : [{ text: '本机和 dell211 上是 npm 装的', verdict: 'confirmed', evidence: [] }] }
        : { verdict: 'unverifiable', summary: '仓库里查不到', evidence: [], suggestedBody: '', lowRisk: true, checks: okChecks };
      setImmediate(() => ref.handleMessage(name, { t: 'memory-verify-result', rid: msg.rid, ok: true, harness: msg.harness, model: msg.model, cwd: msg.cwd, result }));
    } });
    const fleet = (method) => ({ platform: 'linux', commit: 'c'.repeat(40), harnesses: [{ id: 'codex', installed: true, version: '0.180.0', path: '/x', method }] });
    const machines = new Map([
      ['dell97', { name: 'dell97', online: true, sockets: [mkSock('dell97')], fleet: fleet('self') }],
      ['dell211', { name: 'dell211', online: true, sockets: [mkSock('dell211')], fleet: fleet('npm') }],
      ['huatanshaonian', { name: 'huatanshaonian', online: true, sockets: [mkSock('huatanshaonian')], fleet: fleet('npm') }],
      ['remote3080', { name: 'remote3080', online: false, sockets: [] }],
    ]);
    const pool = [{ harness: 'claude', model: 'sonnet' }];
    ref = createMemoryVerifier({ machines, memory, log: () => {}, getModelRouter: () => ({ selectCandidate(_p, { exclude = [] } = {}) { const c = pool.find((x) => !exclude.includes(`${x.harness}|${x.model}`)); return c ? { ok: true, candidate: c } : { ok: false }; }, markCooldown() {} }) });
    const review = createReview({ vault, memory, verifier: ref, machines: () => [...machines.keys()], ask: async () => ({ summary: '', groups: [] }) });
    const m = memory.save({ scope: 'project', owner: 'ametyping', name: 'harness 安装来源', tier: 'wiki',
      body: '来源：huatanshaonian:C:/x.md\n\n- Codex：dell97 上是独立安装器装的。本机和 dell211 上是 npm 装的。remote3080 未装。' });
    const r = await review.verifyMemory({ id: m.id });
    // primary on dell97 (project dir) + claims on dell211 and huatanshaonian ("本机"); remote3080 is offline
    assert.deepEqual(sent.map((s) => `${s.machine}:${s.msg.mode || 'verify'}`), ['dell97:verify', 'dell211:claims', 'huatanshaonian:claims']);
    assert.equal(sent[0].msg.facts.dell211.harnesses.codex.method, 'npm');
    assert.equal(sent[0].msg.facts.dell97.harnesses.codex.method, '独立安装器');
    assert.equal(sent[1].msg.memory.scope, 'machine');
    assert.equal(sent[1].msg.cwd, '');
    assert.equal(r.changed, true);
    assert.equal(r.fixesApplied.length, 1);
    assert.equal(r.autoApproved, false);
    assert.match(r.gates.join(''), /跨机器更正/);
    const p = review.listPendingProposals().proposals.find((x) => x.reviewId === r.reviewId);
    assert.match(p.operations[0].body, /dell211 已核/);
    assert.match(p.operations[0].body, /dell97 上是独立安装器装的/, 'other sentences untouched');
    assert.match(p.reason, /remote3080：未核/);
    review.close();
  } finally { vault.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('discrepancies are reported once (a notice, keyed per memory and text)', async () => {
  const f = serverFixture(() => ({ verdict: 'confirmed', summary: 's', evidence: [], suggestedBody: '', lowRisk: true, checks: okChecks,
    discrepancies: ['tools/x.js:8 仍写严禁提交，与 L1 允许提交不一致'] }));
  try {
    const m = f.memory.save({ scope: 'project', owner: 'cem', name: '门禁', body: 'L1 允许验证后提交，是否已同步待确认' });
    const r1 = await f.review.verifyMemory({ id: m.id });
    assert.equal(r1.todosAdded, 1);
    await f.review.verifyMemory({ id: m.id });
    assert.equal(f.todos.length, 1);
    assert.equal(f.todos[0].project, 'cem');
    assert.match(f.todos[0].text, /门禁/);
  } finally { f.close(); }
});

test('global memories need an explicit project path; only ambiguous and suspect memories become candidates', () => {
  const dir = tmp('ame-mvt-');
  const vault = openVault(dir);
  try {
    const memory = createMemory(vault, { linked: () => [] });
    memory.project({ id: 'ametyping', name: 'AmeTyping', paths: [{ machine: 'pc1', path: 'D:/ametyping' }] });
    const machines = new Map([['pc1', { name: 'pc1', online: true, sockets: [{ readyState: 1, memoryAllowed: true }] }]]);
    const byName = memory.save({ scope: 'global', owner: '', name: 'Colab 额度', body: '见 AmeTyping 项目记忆，余额待确认' });
    const byPath = memory.save({ scope: 'global', owner: '', name: '部署', body: 'D:\\ametyping\\remote\\deploy 是否已部署待确认' });
    assert.equal(resolveVerifyTarget(byName, memory, machines), null);
    assert.equal(resolveVerifyTarget(byPath, memory, machines).cwd, 'D:/ametyping');

    const sus = memory.save({ scope: 'project', owner: 'ametyping', name: '旧端口', body: '端口 3456' });
    memory.flag(sus.id, { reason: '已改 3457' });
    memory.save({ scope: 'project', owner: 'ametyping', name: '旧流程', body: '流程 A' });
    const found = detectAmbiguousMemories(memory.list(), memory, machines);
    const why = Object.fromEntries(found.map((x) => [x.name, x.why]));
    assert.equal(why['旧端口'], 'suspect');
    assert.equal(why['旧流程'], undefined, 'a plain memory is never a candidate');
    assert.equal(why['Colab 额度'], 'ambiguous');
  } finally { vault.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
