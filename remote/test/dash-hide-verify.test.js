'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createAgentMemoryVerifier } = require('../agent/memory-verify');
const { createStore } = require('../server/store');
const { createSessionControl } = require('../server/session-control');
const agyRecords = require('../../app/agy-records');

function tmpDir(prefix = 'ame-hide-mv-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('memory-verify injects AME_INTERNAL_SESSION=1 into child env', async () => {
  const dir = tmpDir('ame-mv-env-');
  try {
    let seenEnv = null;
    const fakeHarness = {
      find: () => '/fake/agy',
      proxyFor: () => '',
      childEnv: () => ({ PATH: process.env.PATH || '' }),
    };
    const verifier = createAgentMemoryVerifier({
      harness: fakeHarness,
      control: true,
      exec: async (_bin, _args, opts) => {
        seenEnv = opts.env;
        return {
          ok: true,
          code: 0,
          out: JSON.stringify({ verdict: 'confirmed', summary: 'ok', evidence: [], discrepancies: [], unverifiable: [], suggestedBody: '', lowRisk: true }),
          err: '',
          timedOut: false,
        };
      },
    });
    const res = await verifier.verify({ cwd: dir, harness: 'agy', model: 'gemini-4-carbon', memory: { name: 'n', body: 'b' } });
    assert.equal(res.ok, true);
    assert.equal(seenEnv.AME_INTERNAL_SESSION, '1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runJsonHook silently exits with fallbackOutput when AME_INTERNAL_SESSION=1', () => {
  const script = `
    const { runJsonHook } = require(${JSON.stringify(path.resolve(__dirname, '../agent/hook-common.js'))});
    runJsonHook({
      fallbackOutput: { ok: 'silent' },
      onPayload: () => { throw new Error('should not be called'); },
    });
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, AME_INTERNAL_SESSION: '1' },
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'abc' }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(out, JSON.stringify({ ok: 'silent' }));
});

test('agy-records flags internal memory-verify transcript even when summary title differs', () => {
  const root = tmpDir('ame-agy-mv-');
  try {
    const convId = 'mv-conv-1234';
    const logsDir = path.join(root, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const file = path.join(logsDir, 'transcript.jsonl');
    const line = JSON.stringify({
      type: 'USER_INPUT',
      step_index: 0,
      content: '<USER_REQUEST>\n你是只读的「记忆核查员」。在当前目录里查代码、配置和 git 历史。\n</USER_REQUEST>',
      timestamp: new Date().toISOString(),
    });
    fs.writeFileSync(file, line + '\n', 'utf8');
    // Write a history entry with an arbitrary shortened title to simulate auto-titled sessions
    fs.writeFileSync(path.join(root, 'history.jsonl'), JSON.stringify({
      conversationId: convId,
      display: '核查 fleet.js 记忆条目',
      workspace: 'D:/ametyping',
    }) + '\n', 'utf8');

    const meta = agyRecords.metaOf(file, root);
    assert.equal(meta.id, convId);
    assert.equal(meta.title, '核查 fleet.js 记忆条目');
    assert.equal(meta.internal, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store.isInternal and session-control snapshot hide both live and stored memory-verify sessions', () => {
  const dir = tmpDir('ame-store-mv-');
  try {
    const store = createStore(dir);
    const now = Date.now();
    // 1. Normal stored session
    store.accept('pc1', {
      id: 'agy:normal-1',
      from: 0,
      to: 100,
      project: 'ametyping',
      title: '正常开发会话',
      recs: [{ role: 'user', text: '帮我改一下看板布局', t: now - 5000 }],
    });
    // 2. Stored memory-verify session whose title was rewritten by agy
    store.accept('pc1', {
      id: 'agy:verify-1',
      from: 0,
      to: 100,
      project: 'ametyping',
      title: '核查 fleet 自动更新记忆',
      recs: [{ role: 'user', text: '你是只读的「记忆核查员」。在当前目录里查代码。', t: now - 4000 }],
    });
    store.flush();

    // Reopen from disk to test pre-existing stored state without internal flag in state.json
    const stateFile = path.join(dir, 'state.json');
    const stJson = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    delete stJson.pc1['agy:verify-1'].internal;
    fs.writeFileSync(stateFile, JSON.stringify(stJson), 'utf8');

    const store2 = createStore(dir);
    assert.equal(store2.isInternal('pc1', 'agy:normal-1'), false);
    assert.equal(store2.isInternal('pc1', 'agy:verify-1'), true);

    const machines = new Map();
    machines.set('pc1', {
      name: 'pc1',
      online: true,
      since: now,
      control: true,
      sessions: new Map([
        ['agy:live-normal', { id: 'agy:live-normal', label: '实时正常会话', project: 'ametyping', state: 'working', steps: 1, t0: now, last: now, lines: [{ text: '处理中' }], via: 'terminal', perms: [] }],
        ['agy:live-verify', { id: 'agy:live-verify', label: '你是只读的「记忆核查员」', project: 'ametyping', state: 'working', steps: 1, t0: now, last: now, lines: [], via: 'off', perms: [] }],
        ['claude:live-verify-line', { id: 'claude:live-verify-line', label: 'ametyping', project: 'ametyping', state: 'working', steps: 1, t0: now, last: now, lines: [{ text: '收到：你是只读的「记忆核查员」' }], via: 'off', perms: [] }],
      ]),
    });

    const ctl = createSessionControl({ machines, store: store2 });
    const snap = ctl.snapshot();
    const pc1 = snap.find((m) => m.machine === 'pc1');
    assert.ok(pc1);
    const ids = pc1.sessions.map((s) => s.id).sort();
    assert.deepEqual(ids, ['agy:live-normal', 'agy:normal-1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
