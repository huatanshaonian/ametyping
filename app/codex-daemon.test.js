'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const daemon = require('./codex-daemon');
const menu = require('./codex-menu');
const registry = require('./codex-sessions');
const { createRemoteControl } = require('./remote-control');

function harness(state = 'idle', fields = {}) {
  const id = randomUUID();
  const calls = [];
  const connect = action => action(async (method, params) => {
    if (params && Object.prototype.hasOwnProperty.call(params, 'threadId') && params.threadId !== undefined) {
      assert.equal(params.threadId, id);
    }
    calls.push([method, params]);
    if (method === 'thread/read') return { thread: { id, status: { type: state }, cwd: 'D:/proj', model: 'gpt-6-codex', reasoningEffort: 'high', ...fields } };
    if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: state === 'active' ? 'inProgress' : 'completed' }] };
    if (method === 'model/list') return { data: [{ model: 'gpt-6-codex', displayName: 'GPT-6 Codex', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }], isDefault: true }] };
    if (method === 'permissionProfile/list') return { data: [{ name: 'full-auto', description: 'Auto approve workspace edits' }] };
    if (method === 'account/rateLimits/read') return { rateLimits: { limitName: 'codex', primary: { usedPercent: 25, resetsAt: 1800000000 } } };
    if (method === 'account/usage/read') return { threadUsage: { totalTokens: 12000 } };
    if (method === 'mcpServerStatus/list') return { data: [{ name: 'windose-hpc', authStatus: 'ok', tools: { hpc_status: {} } }] };
    if (method === 'hooks/list') return { data: [{ event: 'Stop', command: 'codex-hook.js' }] };
    if (method === 'skills/list') return { data: [{ skills: [{ name: 'datacat', description: 'CEM catalog' }] }] };
    if (method === 'plugin/list') return { marketplaces: [{ plugins: [{ name: 'demo', installed: true, enabled: true }] }] };
    if (method === 'thread/fork') return { thread: { id: 'forked-thread-id' } };
    if (method === 'thread/shellCommand') return { stdout: 'hello' };
    return {};
  });
  return { send: text => daemon.control(id, text, connect), calls, id };
}

test('route multiline text and paths without terminal input', async () => {
  const h = harness();
  const text = '/tmp/some/file\n中文\n第二行';
  assert.ok((await h.send(text)).ok);
  assert.deepEqual(h.calls[1], ['turn/start', { threadId: h.id, input: [{ type: 'text', text }] }]);
});
test('steer and interrupt bind to the latest active turn', async () => {
  const h = harness('active');
  assert.ok((await h.send('补充')).ok);
  assert.equal(h.calls[2][0], 'turn/steer');
  assert.equal(h.calls[2][1].expectedTurnId, 'turn');
  assert.ok((await h.send('/interrupt')).ok);
  assert.deepEqual(h.calls[5], ['turn/interrupt', { threadId: h.id, turnId: 'turn' }]);
});
test('no write on mismatched ID, pending approval, unloaded thread or stale turn', async () => {
  for (const h of [harness('idle', { id: 'other' }), harness('notLoaded'), harness('active', {
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
  }), harness('idle', { canAcceptDirectInput: false })]) {
    assert.equal((await h.send('hello')).ok, false);
    assert.equal(h.calls.length, 1);
  }
  const seen = [];
  const r = await daemon.control('a', 'x', f => f(async method => {
    seen.push(method);
    return { thread: { id: 'a', status: { type: 'active' } }, data: [{ id: 'old', status: 'completed' }] };
  }));
  assert.equal(r.busy, true);
  assert.deepEqual(seen, ['thread/read', 'thread/turns/list']);
});
test('native operations and TUI slash commands never become model prompts', async () => {
  for (const [text, method] of Object.entries({
    '/compact': 'thread/compact/start', '/rename 新名称': 'thread/name/set',
    '/goal': 'thread/goal/get', '/goal test': 'thread/goal/set', '/goal clear': 'thread/goal/clear',
    '/queue later': 'thread/queue/add', '/model model-x high': 'thread/settings/update',
    '/permissions never': 'thread/settings/update', '/permissions full-auto': 'thread/settings/update',
    '/status': 'thread/read', '/pwd': 'thread/read',
    '/model': 'model/list', '/permissions': 'permissionProfile/list',
    '/mcp': 'mcpServerStatus/list', '/hooks': 'hooks/list', '/skills': 'skills/list', '/plugins': 'plugin/list',
    '/fork': 'thread/fork', '/archive': 'thread/archive', '/unarchive': 'thread/unarchive',
    '/delete --confirm': 'thread/delete', '/revert': 'thread/turns/list', '/revert turn': 'thread/revert',
    '/review': 'review/start', '/review branch main': 'review/start', '/review commit abc123': 'review/start',
    '/! echo hi': 'thread/shellCommand',
  })) {
    const h = harness();
    const res = await h.send(text);
    assert.ok(res.ok, text + ' -> ' + JSON.stringify(res));
    assert.equal(h.calls.at(-1)[0], method, text);
  }
  // /usage aggregates rateLimits + tokenUsage and produces structured output
  {
    const h = harness();
    const res = await h.send('/usage');
    assert.ok(res.ok);
    assert.match(res.output, /已用 25%/);
    assert.match(res.output, /totalTokens: 12000/);
  }
  // /model and /permissions without arguments return picker payloads
  {
    const h = harness();
    const m = await h.send('/model');
    assert.equal(m.picker.kind, 'model');
    assert.equal(m.picker.items[0].id, 'gpt-6-codex');
    const p = await h.send('/permissions');
    assert.equal(p.picker.kind, 'permissions');
    assert.equal(p.picker.items[0].id, 'full-auto');
    assert.equal((await h.send('/permissions --menu')).menu, true);
  }
  // /delete without --confirm is refused safely without issuing thread/delete
  {
    const h = harness();
    const r = await h.send('/delete');
    assert.equal(r.ok, false);
    assert.match(r.msg, /--confirm/);
    assert.equal(h.calls.length, 1);
  }
  for (const op of 'keymap vim experimental rename new resume worktree init config recap plan voice agents btw copy export diff mention daemon warnings theme apps logout quit exit feedback ps stop clear run queue future-command'.split(' ')) {
    const h = harness();
    assert.ok((await h.send('/' + op)).menu, op);
    assert.equal(h.calls.length, 1);
  }
});

test('headless Linux sessions report codex-api when attached to codex daemon', () => {
  const { createSessions } = require('../headless/sessions');
  const s = createSessions();
  const row = s.ensure('codex:abc', { provider: 'codex', rawSession: 'abc' });
  row.claudePid = 4242;
  row.codexDaemon = true;
  assert.equal(s.via(row), 'codex-api');
});
test('two sessions on one daemon retain independent registrations and send targets', async () => {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ame-daemon-'));
  const sessions = new Map();
  const sent = [];
  const rc = createRemoteControl({ sessions, permissions: { list: () => [] }, bridge: {},
    codexControl: async (id, text) => { sent.push([id, text]); return { ok: true }; } });
  const ids = [randomUUID(), randomUUID()];
  for (const rawSession of ids) {
    const s = { id: 'codex:' + rawSession, provider: 'codex', codexDaemon: true, claudePid: 123,
      rawSession, processIdentity: '1234567', cwd: home, state: 'idle' };
    registry.remember(s, home);
    sessions.set(s.id, s);
    assert.ok((await rc.chatSend(s.id, 'text')).ok);
  }
  assert.equal(registry.list(home).length, 2);
  assert.deepEqual(sent, ids.map(id => [id, 'text']));
  for (const id of ids) registry.forget(id, home);
});
test('native menu starts with exact thread, rejects recycled PID', async () => {
  const s = { rawSession: randomUUID(), cwd: 'C:/project', claudePid: 123 };
  const events = [];
  const bridge = {
    launch: async (_, args) => { assert.deepEqual(args.slice(-2), ['resume', s.rawSession]); return 456; },
    descendants: async () => [{ pid: 456, name: 'codex.exe' }],
    identity: async () => 'original',
    screen: async () => '› Ask Codex to do anything',
    send: async (...args) => { events.push(args); return { ok: true }; },
  };
  assert.ok((await menu.open(bridge, s, '/permissions', () => ({ exe: 'codex.exe', args: [] }))).ok);
  assert.deepEqual(events, [[456, '/permissions']]);
  bridge.identity = async () => 'different';
  assert.equal(await menu.target(bridge, s), null);
});
