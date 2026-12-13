'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openVault, hash, CHUNK } = require('../server/vault/database');
const {
  sessionCandidates,
  findVaultSource,
  readTailEvents,
  editedFiles,
  buildHandoffBrief,
} = require('../server/mesh-handoff-brief');
const { createMesh } = require('../server/mesh');

const SID = '3f2a9c1e-5b7d-4e2f-9a10-0c1d2e3f4a5b';

function putSource(vault, machine, { provider = 'claude', session = SID, file = 'C:/u/.claude/projects/x/s.jsonl', lines, kind = 'native', parent = '' }) {
  const buf = Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  const key = hash(Buffer.from(provider + '\0' + file));
  const b = vault.begin(machine, { key, provider, session, parent, kind, path: file, cwd: 'D:/repo', size: buf.length, mtime: 1 });
  for (let start = 0; start < buf.length; start += CHUNK) {
    const part = buf.subarray(start, start + CHUNK);
    vault.append(machine, { key, generation: b.generation, start, data: part.toString('base64'), sha256: hash(part) });
  }
  vault.finish(machine, { key, generation: b.generation, sha256: hash(buf) });
  return { key, size: buf.length };
}

const user = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const said = (text, tools = []) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }, ...tools] } });
const edit = (id, file) => ({ type: 'tool_use', id, name: 'Edit', input: { file_path: file, old_string: 'a', new_string: 'b' } });
const result = (id, text, isError = false) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } });

function workerTranscript() {
  return [
    user('实现路由模块并补单测'),
    said('先改 quota-scorer', [edit('t1', 'remote/server/mesh/quota-scorer.js')]),
    result('t1', 'ok'),
    said('跑单测', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'node --test remote/test/mesh-model-router.test.js' } }]),
    result('t2', 'not ok 3 - picks ample harness first', true),
    said('第 3 条断言失败，原因是 expiringFirst 排序反了，准备修 scorer 第 120 行'),
  ];
}

describe('mesh-handoff-brief: vault transcript tail → structured handoff brief', () => {
  let tmpDir;
  let vault;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-brief-'));
    vault = openVault(path.join(tmpDir, 'vault'));
  });

  afterEach(() => {
    try { vault.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('maps mesh session ids onto vault session keys for every harness prefix', () => {
    assert.ok(sessionCandidates(`claude:${SID}`, 'claude').includes(SID));
    assert.ok(sessionCandidates('codex:abc', 'codex').includes('codex:abc'));
    assert.ok(sessionCandidates('abc', 'agy').includes('agy:abc'));
    assert.deepEqual(sessionCandidates('', 'claude'), []);
  });

  it('finds the main native transcript (not tool-output, not sub-agent) for a prefixed claude session id', () => {
    putSource(vault, 'pc-a', { lines: workerTranscript() });
    putSource(vault, 'pc-a', { file: 'C:/u/.claude/projects/x/sub.jsonl', parent: SID, lines: [said('sub-agent noise')] });
    putSource(vault, 'pc-a', { file: 'C:/u/.claude/tool-output/1.txt', kind: 'tool-output', lines: [said('raw output')] });
    const src = findVaultSource(vault, { machine: 'pc-a', sessionId: `claude:${SID}`, tool: 'claude' });
    assert.ok(src);
    assert.equal(src.kind, 'native');
    assert.equal(src.parent, '');
    assert.equal(src.path, 'C:/u/.claude/projects/x/s.jsonl');
    assert.equal(findVaultSource(vault, { machine: 'pc-b', sessionId: SID, tool: 'claude' }), null);
  });

  it('reads only the tail of a multi-chunk transcript and drops the cut-off first line', () => {
    const filler = Array.from({ length: 2600 }, (_, i) => said(`filler-${i} ${'x'.repeat(400)}`));
    const { size } = putSource(vault, 'pc-a', { lines: [...filler, ...workerTranscript()] });
    assert.ok(size > 2 * CHUNK, 'fixture must span three chunks');
    const src = findVaultSource(vault, { machine: 'pc-a', sessionId: SID, tool: 'claude' });
    const events = readTailEvents(vault, src, { maxBytes: 64 * 1024 });
    assert.ok(events.length > 0);
    assert.ok(!events.some((e) => /filler-0 /.test(e.text)), 'the head of the transcript must not be parsed');
    assert.match(events[events.length - 1].text, /expiringFirst 排序反了/);
    assert.deepEqual(editedFiles(events), ['remote/server/mesh/quota-scorer.js']);
  });

  it('extracts codex apply_patch targets as edited files', () => {
    const events = [{ kind: 'tool_call', details: { name: 'apply_patch' }, text: '*** Begin Patch\n*** Update File: remote/a.js\n@@\n*** Add File: remote/b.js\n*** End Patch' }];
    assert.deepEqual(editedFiles(events).sort(), ['remote/a.js', 'remote/b.js']);
  });

  it('summarizes with Magpie group/opus-main by default and formats a structured brief with a source pointer', async () => {
    putSource(vault, 'pc-a', { lines: workerTranscript() });
    const runs = [];
    const magpie = {
      status: () => ({ enabled: true, models: [{ id: 'antigravity/gemini-4-flash' }, { id: 'group/opus-main' }] }),
      run: async (req) => { runs.push(req); return {}; },
    };
    const callPure = async ({ spec, prompt }) => {
      runs.push({ spec, prompt });
      return {
        provider: 'Magpie API',
        model: spec.model,
        data: {
          done: ['quota-scorer.js 已改'],
          inProgress: '修 scorer 第 120 行的 expiringFirst 排序',
          blockers: ['mesh-model-router 单测第 3 条失败'],
          keyFiles: ['remote/server/mesh/quota-scorer.js'],
          nextSteps: ['修排序后重跑 node --test remote/test/mesh-model-router.test.js'],
          pitfalls: [],
        },
      };
    };
    const node = { id: 'n1', alias: 'coder-a', role: 'worker', machine: 'pc-a', sessionId: `claude:${SID}`, tool: 'claude', goal: '实现路由模块' };
    const r = await buildHandoffBrief({ vault, node, relayMachine: 'pc-a', dataDir: tmpDir, magpie, callPure });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'llm');
    assert.equal(r.model, 'group/opus-main');
    assert.equal(runs[0].spec.model, 'group/opus-main');
    assert.match(runs[0].prompt, /第 3 条断言失败/);
    assert.match(runs[0].prompt, /remote\/server\/mesh\/quota-scorer\.js/);
    assert.match(r.summary, /前任会话摘要/);
    assert.match(r.summary, /中断时正在：修 scorer/);
    assert.match(r.summary, /建议下一步/);
    assert.doesNotMatch(r.summary, /避坑/, 'empty sections are omitted');
    assert.match(r.pointer, /本机文件 C:\/u\/\.claude\/projects\/x\/s\.jsonl/);
  });

  it('falls back to a rule excerpt when the model call fails, and skips the model entirely for rule-only', async () => {
    putSource(vault, 'pc-a', { lines: workerTranscript() });
    const node = { id: 'n1', alias: 'coder-a', role: 'worker', machine: 'pc-a', sessionId: SID, tool: 'claude' };
    const magpie = { status: () => ({ enabled: true, models: [{ id: 'group/opus-main' }] }), run: async () => ({}) };
    const failing = await buildHandoffBrief({ vault, node, relayMachine: 'pc-b', dataDir: tmpDir, magpie, callPure: async () => { throw new Error('HTTP 429'); } });
    assert.equal(failing.via, 'rule');
    assert.match(failing.summary, /规则提取/);
    assert.match(failing.summary, /expiringFirst 排序反了/);
    assert.match(failing.summary, /最近一次出错的工具结果：not ok 3/);
    assert.match(failing.msg, /HTTP 429/);
    assert.match(failing.pointer, /机器 pc-a 上的 .*不在你的机器上/);

    fs.writeFileSync(path.join(tmpDir, 'ai-settings.json'), JSON.stringify({ handoffSummary: { model: 'rule-only' } }));
    let called = 0;
    const ruleOnly = await buildHandoffBrief({ vault, node, dataDir: tmpDir, magpie, callPure: async () => { called++; return {}; } });
    assert.equal(called, 0);
    assert.equal(ruleOnly.via, 'rule');
  });

  it('returns via=none without throwing when the vault is missing or has no record', async () => {
    const node = { id: 'n1', machine: 'pc-a', sessionId: SID, tool: 'claude' };
    assert.equal((await buildHandoffBrief({ vault: null, node })).via, 'none');
    assert.equal((await buildHandoffBrief({ vault, node })).via, 'none');
    assert.equal((await buildHandoffBrief({ vault, node: { id: 'n2', machine: 'pc-a' } })).via, 'none');
  });
});

describe('handoffNode with vault briefs and UI-only Master handoff', () => {
  let tmpDir;
  let vault;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-handoff2-'));
    vault = openVault(path.join(tmpDir, 'vault'));
  });

  afterEach(() => {
    try { vault.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setup({ magpieRun = null } = {}) {
    const calls = [];
    const machines = new Map([['pc-a', {
      name: 'pc-a', online: true, control: true, files: true,
      sessions: new Map([
        [SID, { id: SID, state: 'idle', lines: [{ text: 'TERMINAL-TAIL-LINE' }], perms: [] }],
        ['agy:master-1', { id: 'agy:master-1', state: 'idle', lines: [], perms: [] }],
      ]),
    }]]);
    const accounts = [{ provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100, display: '90%' }] }];
    const mesh = createMesh({
      dataDir: tmpDir,
      machines,
      getVault: () => vault,
      getMagpie: () => ({
        status: () => ({ accounts, enabled: Boolean(magpieRun), models: [{ id: 'group/opus-main' }] }),
        run: magpieRun || (async () => { throw new Error('disabled'); }),
      }),
      dispatchControl: async (machineName, payload) => {
        calls.push({ machine: machineName, payload });
        if (payload.t === 'mesh-close-node') return { ok: true, closed: true, count: 1 };
        return { ok: true, msg: 'ok' };
      },
      onChange: () => {},
      audit: () => {},
    });
    mesh.modelRouter.savePools({
      'fast-coder': [{ harness: 'claude', model: 'sonnet', magpieProvider: 'claude' }],
      flagship: [{ harness: 'claude', model: 'opus', magpieProvider: 'claude' }],
    });
    const proj = mesh.saveProject({ name: 'BriefTest', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    const master = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'agy:master-1', alias: 'master', role: 'master', tool: 'agy', cwd: 'D:\\repo' }).node;
    return { mesh, proj, master, calls };
  }

  it('worker handoff injects the vault brief + transcript pointer and drops the raw terminal tail', async () => {
    putSource(vault, 'pc-a', { lines: workerTranscript() });
    const { mesh, proj, master, calls } = setup({
      magpieRun: async () => ({ done: ['scorer 已改'], inProgress: '修排序', blockers: [], keyFiles: [], nextSteps: ['重跑单测'], pitfalls: [] }),
    });
    const w1 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: `claude:${SID}`, alias: 'coder-a', role: 'worker', tool: 'claude', model: 'sonnet', pool: 'fast-coder', cwd: 'D:\\repo', goal: '实现路由模块' }).node;
    // A very long board must not push the first-step directive out of the launch budget.
    for (let i = 0; i < 8; i++) await mesh.postBoard({ projectId: proj.id, fromNodeId: master.id, text: `进展 ${i} ${'长'.repeat(900)}` });
    w1.lastReport = 'R'.repeat(3000);

    const hr = await mesh.reviewNode({ projectId: proj.id, nodeId: w1.id, action: 'handoff', fromNodeId: master.id, tool: 'claude', model: 'sonnet' });
    assert.equal(hr.ok, true, hr.msg);
    assert.equal(hr.brief.via, 'llm');
    assert.equal(hr.brief.model, 'group/opus-main');
    const prompt = calls.find((c) => c.payload.t === 'launch').payload.prompt;
    assert.match(prompt, /前任会话摘要 · Magpie API·group\/opus-main/);
    assert.match(prompt, /中断时正在：修排序/);
    assert.match(prompt, /前任原生会话记录：本机文件 C:\/u\/\.claude\/projects\/x\/s\.jsonl/);
    assert.doesNotMatch(prompt, /TERMINAL-TAIL-LINE/);
    assert.ok(prompt.length <= 7800, `prompt length ${prompt.length}`);
    assert.match(prompt, /\[必做第一步\][^\n]*$/);
    const post = mesh.readBoard({ projectId: proj.id, since: 0, limit: 50 }).entries.find((e) => /标准化交接/.test(e.text));
    assert.match(post.text, /前任会话：Magpie API·group\/opus-main 摘要/);
  });

  it('worker handoff without a vault record keeps the terminal tail fallback', async () => {
    const { mesh, proj, master, calls } = setup();
    const w1 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: `claude:${SID}`, alias: 'coder-a', role: 'worker', tool: 'claude', pool: 'fast-coder', cwd: 'D:\\repo' }).node;
    const hr = await mesh.reviewNode({ projectId: proj.id, nodeId: w1.id, action: 'handoff', fromNodeId: master.id, tool: 'claude', model: 'sonnet' });
    assert.equal(hr.ok, true, hr.msg);
    assert.equal(hr.brief.via, 'none');
    assert.match(calls.find((c) => c.payload.t === 'launch').payload.prompt, /TERMINAL-TAIL-LINE/);
  });

  it('HTTP handoff requires a fresh TOTP step-up, while archive/approve through the same route do not', async () => {
    const { mesh, proj, master, calls } = setup();
    const call = async (body, fresh) => {
      let out = null;
      const req = { method: 'POST' };
      const res = {};
      await mesh.handle(req, res, new URL('http://x/api/mesh/review'), '127.0.0.1', (_r, _c, j) => { out = j; },
        async () => JSON.stringify(body), () => fresh);
      return out;
    };
    const stale = await call({ projectId: proj.id, nodeId: master.id, action: 'handoff' }, false);
    assert.equal(stale.need, 'totp');
    assert.equal(calls.filter((c) => c.payload.t === 'launch').length, 0);
    const fresh = await call({ projectId: proj.id, nodeId: master.id, action: 'handoff' }, true);
    assert.equal(fresh.ok, true, fresh.msg);
    assert.equal(fresh.master, true, 'the HTTP route stamps _origin=ui, which is what unlocks a Master handoff');
    const w = mesh.upsertNode(proj.id, { machine: 'pc-a', alias: 'idle-w', role: 'worker', cwd: 'D:\\repo' }).node;
    const archive = await call({ projectId: proj.id, nodeId: w.id, action: 'archive' }, false);
    assert.equal(archive.ok, true);
  });

  it('an explicitly chosen pool still never re-picks the predecessor tool|model, unless the tool is pinned', async () => {
    const { mesh, proj, master, calls } = setup();
    const w = mesh.upsertNode(proj.id, { machine: 'pc-a', alias: 'opus-w', role: 'worker', tool: 'claude', model: 'opus', pool: 'fast-coder', cwd: 'D:\\repo' }).node;
    const viaPool = await mesh.reviewNode({ projectId: proj.id, nodeId: w.id, action: 'handoff', pool: 'flagship', fromNodeId: master.id });
    assert.equal(viaPool.ok, false, 'flagship only holds claude|opus, which is the predecessor itself');
    assert.equal(viaPool.exhausted, true);
    assert.equal(calls.filter((c) => c.payload.t === 'launch').length, 0);
    const pinned = await mesh.reviewNode({ projectId: proj.id, nodeId: w.id, action: 'handoff', tool: 'claude', model: 'opus', fromNodeId: master.id });
    assert.equal(pinned.ok, true, pinned.msg);
  });

  it('Master handoff is refused for agents (rpc / self) and runs only from the UI origin', async () => {
    const { mesh, proj, master, calls } = setup();
    const w1 = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: `claude:${SID}`, alias: 'coder-a', role: 'worker', tool: 'claude', pool: 'fast-coder', cwd: 'D:\\repo', fromNodeId: master.id }).node;
    await mesh.manageTask({ projectId: proj.id, action: 'add', taskId: 'T1', title: '主控自己的验收任务', ownerNodeId: master.id, status: 'in_progress' });
    await mesh.manageTask({ projectId: proj.id, action: 'add', taskId: 'T2', title: 'worker 的任务', ownerNodeId: w1.id, status: 'in_progress' });

    for (const origin of [undefined, 'rpc']) {
      const denied = await mesh.reviewNode({ projectId: proj.id, nodeId: master.id, action: 'handoff', fromNodeId: w1.id, _origin: origin });
      assert.equal(denied.ok, false);
      assert.match(denied.msg, /主控/);
    }
    assert.equal(calls.filter((c) => c.payload.t === 'launch').length, 0);

    const hr = await mesh.reviewNode({ projectId: proj.id, nodeId: master.id, action: 'handoff', note: '额度用完，换 opus 接手', _origin: 'ui' });
    assert.equal(hr.ok, true, hr.msg);
    assert.equal(hr.master, true);
    assert.equal(hr.toNode.tool, 'claude');
    assert.equal(hr.toNode.model, 'opus', 'Master defaults to the flagship pool');
    assert.deepEqual(hr.transferredTasks, ['T1']);
    assert.equal(hr.terminalClosed, false);
    assert.ok(!calls.some((c) => c.payload.t === 'mesh-close-node' && c.payload.nodeId === master.id), 'old Master terminal is kept');

    const launch = calls.find((c) => c.payload.t === 'launch').payload;
    assert.equal(launch.env.AME_MESH_WORKER, undefined);
    assert.equal(launch.meshEnv.AME_NODE_ID, hr.toNode.id);
    assert.match(launch.prompt, /\[主控交接\]/);
    assert.match(launch.prompt, /在岗节点（1）：\n  - coder-a/);
    assert.match(launch.prompt, /\[T2\] \(in_progress\) worker 的任务/);
    assert.match(launch.prompt, /mesh_tree \/ mesh_status/);
    assert.match(launch.prompt, /额度用完，换 opus 接手/);

    const p = mesh.getProject(proj.id);
    const oldM = p.nodes.find((n) => n.id === master.id);
    const newM = p.nodes.find((n) => n.id === hr.toNode.id);
    assert.equal(oldM.archived, true);
    assert.equal(newM.role, 'master');
    assert.equal(newM.archived, false);
    assert.equal(newM.sessionId, '');
    assert.equal(p.nodes.filter((n) => n.role === 'master' && !n.archived).length, 1);
    assert.ok(p.edges.some((e) => e.from === master.id && e.to === newM.id && e.type === 'handoff'));
    assert.ok(!p.edges.some((e) => e.from === master.id && e.to === newM.id && e.type === 'master-worker'));
    assert.ok(p.edges.some((e) => e.from === newM.id && e.to === w1.id && e.type === 'master-worker'));
    assert.equal(p.tasks.find((t) => t.id === 'T2').ownerNodeId, w1.id);
  });
});
