'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-oc-'));
process.env.OPENCODE_AME_HOME = path.join(T, 'ame');
const SESS = path.join(process.env.OPENCODE_AME_HOME, 'sessions');
const opencode = require('../app/opencode');
const records = require('../app/opencode-records');

const SID = 'ses_abc123456789';
const TOKEN = 'a'.repeat(64);
const requests = [];
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => body += c);
  req.on('end', () => {
    requests.push({ url: req.url, auth: req.headers['x-ame-bridge'], origin: req.headers.origin, body: body ? JSON.parse(body) : null });
    res.setHeader('Content-Type', 'application/json');
    if (req.headers['x-ame-bridge'] !== TOKEN) { res.statusCode = 403; return res.end('{}'); }
    if (req.url === '/prompt') return res.end(JSON.stringify({ ok: true }));
    if (req.url === '/interrupt') return res.end(JSON.stringify({ ok: true }));
    if (req.url === '/screen') return res.end(JSON.stringify({ ok: true, screen: '> 你好\n你好呀' }));
    res.statusCode = 404; res.end('{}');
  });
});

test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.mkdirSync(SESS, { recursive: true });
  const port = server.address().port;
  fs.writeFileSync(path.join(SESS, `${SID}.jsonl`),
    JSON.stringify({ v: 1, type: 'meta', id: SID, cwd: '/work/proj', title: '演示', timestamp: new Date().toISOString() }) + '\n' +
    JSON.stringify({ v: 1, uuid: 'title:改过的名字', role: 'title', text: '改过的名字', timestamp: new Date().toISOString(), cwd: '/work/proj' }) + '\n');
  fs.writeFileSync(path.join(SESS, `${SID}.json`),
    JSON.stringify({ v: 1, id: SID, provider: 'opencode', pid: process.pid, port, token: TOKEN, directory: '/work/proj', cwd: '/work/proj', title: '演示', transcript: path.join(SESS, `${SID}.jsonl`), updated: Date.now() }));
});
test.after(() => { server.close(); fs.rmSync(T, { recursive: true, force: true }); });

test('ids: namespaced for the dashboard, raw for OpenCode', () => {
  const { normalizeSession, providerOf, rawOf } = require('../app/session-source');
  assert.deepEqual(normalizeSession({ provider: 'opencode', session: SID }).session, 'opencode:' + SID);
  assert.equal(providerOf('opencode:' + SID), 'opencode');
  assert.equal(providerOf('codex:abc'), 'codex');
  assert.equal(providerOf(SID), 'claude');
  assert.equal(rawOf('opencode:' + SID), SID);
  assert.equal(opencode.rawId('opencode:' + SID), SID);
  assert.equal(opencode.nsId(SID), 'opencode:' + SID);
  assert.equal(opencode.isId(SID), true);
  assert.equal(opencode.isId('opencode:' + SID), true);
  assert.equal(opencode.isId('ses_'), false);
  assert.equal(opencode.isId('abc'), false);
});

test('the bridge the plugin left behind is used, with its token', async () => {
  assert.ok(opencode.metaOf('opencode:' + SID));
  const r = await opencode.prompt('opencode:' + SID, '继续');
  assert.deepEqual(r, { ok: true });
  const got = requests[requests.length - 1];
  assert.equal(got.url, '/prompt');
  assert.equal(got.auth, TOKEN);
  assert.equal(got.origin, undefined);
  assert.deepEqual(got.body, { sessionID: SID, text: '继续' });
  assert.deepEqual(await opencode.interrupt(SID), { ok: true });
  assert.deepEqual(await opencode.screen(SID), { ok: true, screen: '> 你好\n你好呀' });
});

test('a session whose host is gone says so instead of hanging', async () => {
  fs.mkdirSync(SESS, { recursive: true });
  fs.writeFileSync(path.join(SESS, 'ses_dead.json'), JSON.stringify({ v: 1, id: 'ses_dead', pid: 999999996, port: 1, token: TOKEN }));
  const r = await opencode.prompt('opencode:ses_dead', 'hi');
  assert.equal(r.ok, false);
  assert.match(r.msg, /没在运行/);
  assert.equal(opencode.transcriptOf('opencode:ses_dead'), null);
});

test('listLive returns only sessions whose host pid is alive', () => {
  const live = opencode.listLive();
  assert.ok(live.some((m) => m.id === SID));
  assert.ok(!live.some((m) => m.id === 'ses_dead'));
});

test('mirror files are found and titled', () => {
  assert.equal(opencode.transcriptOf('opencode:' + SID), path.join(SESS, `${SID}.jsonl`));
  assert.equal(records.fileOf(SID), path.join(SESS, `${SID}.jsonl`));
  assert.equal(records.titleOf(SID), '改过的名字');
  assert.deepEqual(records.metaOf(path.join(SESS, `${SID}.jsonl`)), { id: SID, cwd: '/work/proj', title: '演示' });
});

test('the npm shim resolves to the real executable, so a reply is never parsed by cmd.exe', { skip: process.platform !== 'win32' }, () => {
  const bin = path.join(T, 'npmbin');
  const target = path.join(bin, 'node_modules', '@opencode', 'cli', 'bin');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'opencode.exe'), '');
  fs.writeFileSync(path.join(bin, 'opencode.cmd'), '@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n');
  const c = opencode.command({ PATH: bin, APPDATA: path.join(T, 'no-appdata') });
  assert.ok(c && c.args.length === 0);
  assert.equal(path.normalize(c.exe).toLowerCase(), path.normalize(path.join(target, 'opencode.exe')).toLowerCase());
  assert.equal(opencode.command({ PATH: path.join(T, 'nowhere'), APPDATA: path.join(T, 'no-appdata') }), null);
});

test('the installer edits JSONC textually: comments survive, a re-run is a no-op, --remove restores', () => {
  const R = path.resolve(__dirname, '..');
  const file = path.join(T, 'opencode.jsonc');
  fs.writeFileSync(file, '{\n  // mine\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": ["other"],\n  "model": "x"\n}\n');
  let r = spawnSync(process.execPath, [path.join(R, 'install-opencode-plugin.js'), '--config', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  let text = fs.readFileSync(file, 'utf8');
  assert.match(text, /\/\/ mine/);
  assert.ok(require('../install-opencode-plugin').parseJsonc(text).plugins.includes(path.join(R, 'opencode-plugin').split(path.sep).join('/')));
  assert.match(text, /"other"/);
  r = spawnSync(process.execPath, [path.join(R, 'install-opencode-plugin.js'), '--config', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  r = spawnSync(process.execPath, [path.join(R, 'install-opencode-plugin.js'), '--config', file, '--remove'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const after = require('../install-opencode-plugin').parseJsonc(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.plugins, ['other']);
  assert.equal(after.model, 'x');
});

test('a config with no plugins key gets one, and the file stays valid JSONC', () => {
  const R = path.resolve(__dirname, '..');
  const file = path.join(T, 'new.json');
  fs.writeFileSync(file, '{\n  "model": "x"\n}\n');
  const r = spawnSync(process.execPath, [path.join(R, 'install-opencode-plugin.js'), '--config', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cfg.model, 'x');
  assert.equal(cfg.plugins.length, 1);
  assert.match(cfg.plugins[0], /opencode-plugin$/);
});

// OpenCode v2's interactive TUI has no --model flag (only `opencode run` has): `opencode -m x/y` prints its usage and
// exits with 1, so the window Windose opened flashed and was gone. A chosen model goes in by creating the session
// first (POST /api/session takes model + location) and opening it with -s.
test('parseModel: provider is before the first slash, the rest is the model id, #variant is optional', () => {
  assert.deepEqual(opencode.parseModel('google-ai-plan/gemini-4-neon'), { providerID: 'google-ai-plan', id: 'gemini-4-neon' });
  assert.deepEqual(opencode.parseModel(' magpie/antigravity/gemini-4-hydrogen#high '), { providerID: 'magpie', id: 'antigravity/gemini-4-hydrogen', variant: 'high' });
  for (const bad of ['', 'gemini', '/x', 'x/', null, undefined, 42]) assert.equal(opencode.parseModel(bad), null, String(bad));
});

function withFakeBin(fn) {
  const bin = path.join(T, 'fakebin-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(bin, { recursive: true });
  const exe = path.join(bin, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  fs.writeFileSync(exe, '');
  const old = process.env.PATH;
  process.env.PATH = bin;
  try { return fn(exe); } finally { process.env.PATH = old; }
}

test('launchSpec: a preset session is opened with -s and keeps the first message; no -m anywhere', () => {
  withFakeBin((exe) => {
    const plain = opencode.launchSpec({ prompt: ' fix bug ' });
    assert.equal(plain.exe, exe);
    assert.deepEqual(plain.args, ['--prompt', 'fix bug']);
    assert.deepEqual(opencode.launchSpec({}).args, []);
    assert.deepEqual(opencode.launchSpec({ session: 'opencode:' + SID, prompt: 'fix bug' }).args, ['-s', SID, '--prompt', 'fix bug']);
    assert.deepEqual(opencode.launchSpec({ session: SID }).args, ['-s', SID]);
    // resuming ignores the message, as before, and wins over a preset session
    assert.deepEqual(opencode.launchSpec({ resume: 'opencode:' + SID, prompt: 'x' }).args, ['-s', SID]);
    for (const a of [plain.args, opencode.launchSpec({ session: SID, prompt: 'p' }).args]) assert.ok(!a.includes('-m') && !a.includes('--model'));
  });
});

test('createSession asks the service for a session with the model and the folder, and checks what came back', async () => {
  await withFakeBin(async (exe) => {
    const seen = [];
    const ok = (file, args, opts, cb) => {
      seen.push({ file, args });
      const body = JSON.parse(args[args.indexOf('-d') + 1]);
      cb(null, JSON.stringify({ data: { id: 'ses_new123456789', model: { ...body.model, variant: 'default' } } }), '');
    };
    const r = await opencode.createSession({ cwd: '/work/proj', model: 'google-ai-plan/gemini-4-neon', title: 't', run: ok });
    assert.deepEqual(r, { ok: true, id: 'ses_new123456789' });
    assert.equal(seen[0].file, exe);
    assert.deepEqual(seen[0].args.slice(0, 3), ['api', 'POST', '/api/session']);
    assert.deepEqual(JSON.parse(seen[0].args[seen[0].args.indexOf('-d') + 1]),
      { model: { providerID: 'google-ai-plan', id: 'gemini-4-neon' }, location: { directory: '/work/proj' }, title: 't' });

    // the server stored another model than the one asked for: not trusted
    const other = await opencode.createSession({ cwd: '/w', model: 'a/b', run: (f, a, o, cb) => cb(null, JSON.stringify({ data: { id: 'ses_new123456789', model: { providerID: 'x', id: 'y' } } }), '') });
    assert.equal(other.ok, false); assert.match(other.msg, /a\/b/);
    // no session id / not JSON / the command failed / bad model text: all answered, none thrown
    const noId = await opencode.createSession({ cwd: '/w', model: 'a/b', run: (f, a, o, cb) => cb(null, '{"data":{}}', '') });
    assert.equal(noId.ok, false);
    const junk = await opencode.createSession({ cwd: '/w', model: 'a/b', run: (f, a, o, cb) => cb(null, 'nope', '') });
    assert.equal(junk.ok, false);
    const failed = await opencode.createSession({ cwd: '/w', model: 'a/b', run: (f, a, o, cb) => cb(new Error('boom'), '', 'service down') });
    assert.equal(failed.ok, false); assert.match(failed.msg, /service down/);
    let ran = false;
    const bad = await opencode.createSession({ cwd: '/w', model: 'nomodel', run: () => { ran = true; } });
    assert.equal(bad.ok, false);
    assert.equal(ran, false, 'a model without provider/ never reaches the service');
    const thrown = await opencode.createSession({ cwd: '/w', model: 'a/b', run: () => { throw new Error('spawn EACCES'); } });
    assert.equal(thrown.ok, false); assert.match(thrown.msg, /EACCES/);
  });
  // no opencode on PATH at all: answered without running anything
  const oldPath = process.env.PATH; const oldApp = process.env.APPDATA;
  process.env.PATH = path.join(T, 'nowhere'); process.env.APPDATA = path.join(T, 'no-appdata');
  try {
    let ran2 = false;
    const none = await opencode.createSession({ cwd: '/w', model: 'a/b', run: () => { ran2 = true; } });
    assert.equal(none.ok, false); assert.match(none.msg, /找不到/); assert.equal(ran2, false);
  } finally { process.env.PATH = oldPath; if (oldApp === undefined) delete process.env.APPDATA; else process.env.APPDATA = oldApp; }
});

test('opencode.control routes native commands, pickers, TUI guards, and normal text', async () => {
  const apiCalls = [];
  const prompts = [];
  let interrupted = 0;
  const fakeApi = async (method, apiPath, body) => {
    apiCalls.push([method, apiPath, body]);
    if (apiPath === '/api/model') return { ok: true, data: [{ providerID: 'magpie', modelID: 'opus-main', name: 'Opus Main', variants: [{ id: 'high' }] }] };
    if (apiPath === '/api/agent') return { ok: true, data: [{ id: 'build', name: 'Build' }, { id: 'plan', name: 'Plan' }] };
    if (apiPath === `/api/session/${SID}`) return { ok: true, data: { id: SID, title: '演示', model: { providerID: 'magpie', id: 'opus-main' }, agentID: 'build', location: { directory: '/work' } } };
    if (apiPath === `/api/experimental/session/${SID}/context/usage`) return { ok: true, data: { used: 1000, limit: 200000 } };
    if (apiPath === `/api/session/${SID}/context`) return { ok: true, data: [{ id: 'm1', type: 'user', text: 'hi' }] };
    if (apiPath === `/api/session/${SID}/fork`) return { ok: true, data: { id: 'ses_forked001' } };
    if (apiPath === `/api/session/${SID}/diff`) return { ok: true, data: [{ status: 'M', path: 'a.js' }] };
    if (apiPath === `/api/session/${SID}/inbox`) return { ok: true, data: [{ id: 'inb_1', text: 'queued msg' }] };
    if (apiPath === '/api/mcp') return { ok: true, data: [{ name: 'windose-memory', status: 'connected' }] };
    if (apiPath === '/api/experimental/usage/limits') return { ok: true, data: { remaining: '80%' } };
    if (apiPath === `/api/session/${SID}/shell`) return { ok: true, data: { stdout: 'ok' } };
    return { ok: true, data: {} };
  };
  const opts = {
    apiCall: fakeApi,
    promptFn: async (id, text) => { prompts.push([id, text]); return { ok: true }; },
    interruptFn: async () => { interrupted++; return { ok: true }; },
    titleFn: async () => ({ ok: true }),
  };

  assert.ok((await opencode.control('opencode:' + SID, '普通回复', opts)).ok);
  assert.ok((await opencode.control('opencode:' + SID, '/tmp/file.txt\n看这个', opts)).ok);
  assert.equal(prompts.length, 2);

  assert.ok((await opencode.control('opencode:' + SID, '/interrupt', opts)).ok);
  assert.equal(interrupted, 1);

  const mPick = await opencode.control('opencode:' + SID, '/model', opts);
  assert.equal(mPick.ok, true);
  assert.equal(mPick.picker.kind, 'model');
  assert.equal(mPick.picker.items[0].id, 'magpie/opus-main');

  assert.ok((await opencode.control('opencode:' + SID, '/model magpie/opus-main#high', opts)).ok);
  assert.deepEqual(apiCalls.at(-1), ['POST', `/api/session/${SID}/model`, { model: { providerID: 'magpie', id: 'opus-main', variant: 'high' } }]);

  const aPick = await opencode.control('opencode:' + SID, '/agent', opts);
  assert.equal(aPick.picker.kind, 'agent');
  assert.equal(aPick.picker.items.length, 2);
  assert.ok((await opencode.control('opencode:' + SID, '/agent plan', opts)).ok);
  assert.deepEqual(apiCalls.at(-1), ['POST', `/api/session/${SID}/agent`, { agent: 'plan' }]);

  assert.ok((await opencode.control('opencode:' + SID, '/compact', opts)).ok);
  assert.ok((await opencode.control('opencode:' + SID, '/rename 新标题', opts)).ok);
  const fk = await opencode.control('opencode:' + SID, '/fork', opts);
  assert.match(fk.output, /ses_forked001/);
  assert.ok((await opencode.control('opencode:' + SID, '/undo', opts)).ok);
  assert.ok((await opencode.control('opencode:' + SID, '/redo', opts)).ok);
  const df = await opencode.control('opencode:' + SID, '/diff', opts);
  assert.match(df.output, /a\.js/);
  assert.ok((await opencode.control('opencode:' + SID, '/status', opts)).output.includes('magpie/opus-main'));
  assert.ok((await opencode.control('opencode:' + SID, '/mcp', opts)).output.includes('windose-memory'));
  assert.ok((await opencode.control('opencode:' + SID, '/usage', opts)).output.includes('80%'));
  assert.ok((await opencode.control('opencode:' + SID, '/reload', opts)).ok);
  assert.ok((await opencode.control('opencode:' + SID, '/inbox', opts)).output.includes('queued msg'));
  assert.ok((await opencode.control('opencode:' + SID, '/inbox clear', opts)).ok);
  assert.ok((await opencode.control('opencode:' + SID, '/! echo hi', opts)).ok);
  // Custom / built-in server command forwards to /command
  assert.ok((await opencode.control('opencode:' + SID, '/review HEAD~1', opts)).ok);
  assert.deepEqual(apiCalls.at(-1), ['POST', `/api/session/${SID}/command`, { name: 'review', text: 'HEAD~1' }]);
  // Local TUI-only commands are blocked instead of becoming prompts
  const blocked = await opencode.control('opencode:' + SID, '/themes', opts);
  assert.equal(blocked.ok, false);
  assert.match(blocked.msg, /TUI/);
  assert.equal(prompts.length, 2);
});
