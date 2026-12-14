'use strict';
// Handoff freshness and same-group failover:
// - agent `vault-rush`: immediate rescan finds a session file created after the last 5-minute scan and uploads it first;
// - vault service `rush()`: request/response over the archiving socket, null on timeout or no socket;
// - syncVault / buildHandoffBrief: wait until the vault holds the sizes the agent reported (capped), never block on old agents;
// - watchdog quota failover for a node without a pool: infer its group from the pools and switch inside it.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createNativeArchive, catalog } = require('../agent/native-archive');
const { createVaultService } = require('../server/vault/service');
const { openVault, hash, CHUNK } = require('../server/vault/database');
const { syncVault, buildHandoffBrief } = require('../server/mesh-handoff-brief');
const { createMesh } = require('../server/mesh');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SID_A = '11111111-2222-4333-8444-555555555555';
const SID_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const line = (text) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

function putSource(vault, machine, { key, session, file, body }) {
  const buf = Buffer.from(body, 'utf8');
  const b = vault.begin(machine, { key, provider: 'claude', session, parent: '', kind: 'native', path: file, cwd: 'D:/repo', size: buf.length, mtime: 1 });
  for (let start = 0; start < buf.length; start += CHUNK) {
    const part = buf.subarray(start, start + CHUNK);
    vault.append(machine, { key, generation: b.generation, start, data: part.toString('base64'), sha256: hash(part) });
  }
  vault.finish(machine, { key, generation: b.generation, sha256: hash(buf) });
  return buf.length;
}

describe('agent native-archive vault-rush', () => {
  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-rush-home-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it('a session file created after the last scan is invisible to the round robin until a rush rescans and prioritizes it', async () => {
    const dir = path.join(home, '.claude', 'projects', 'D--repo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SID_A}.jsonl`), line('old session') + '\n');
    const sent = [];
    const arc = createNativeArchive({ send: (d) => sent.push(d), home });
    arc.ready();
    await arc.tick();
    const beginA = sent.find((d) => d.t === 'vault-request' && d.action === 'begin');
    assert.ok(beginA);
    assert.equal(beginA.session, SID_A);
    // Server says A is already complete, so nothing else is pending.
    arc.handle({ t: 'vault-result', rid: beginA.rid, ok: true, complete: true, offset: beginA.size });
    await sleep(20);
    sent.length = 0;

    fs.writeFileSync(path.join(dir, `${SID_B}.jsonl`), line('fresh worker session') + '\n');
    await arc.tick();
    assert.equal(sent.length, 0, 'B is not known before the 5-minute rescan');

    const handled = arc.handle({ t: 'vault-rush', rid: 'r1', sessions: [SID_B, `claude:${SID_B}`] });
    assert.equal(handled, true);
    const reply = sent.find((d) => d.t === 'vault-rush-result');
    assert.equal(reply.rid, 'r1');
    assert.equal(reply.ok, true);
    assert.equal(reply.files.length, 1);
    assert.equal(reply.files[0].session, SID_B);
    assert.equal(reply.files[0].size, fs.statSync(path.join(dir, `${SID_B}.jsonl`)).size);
    const keyB = catalog(home).find((c) => c.session === SID_B).key;
    assert.equal(reply.files[0].key, keyB);
    await sleep(20);
    const beginB = sent.find((d) => d.t === 'vault-request' && d.action === 'begin');
    assert.ok(beginB, 'rush starts the upload right away');
    assert.equal(beginB.key, keyB);
  });

  it('answers ok=false with no files while not connected, and ignores a malformed rid', () => {
    const sent = [];
    const arc = createNativeArchive({ send: (d) => sent.push(d), home });
    assert.equal(arc.handle({ t: 'vault-rush', rid: 'r2', sessions: [SID_A] }), true);
    assert.deepEqual(sent[0], { t: 'vault-rush-result', rid: 'r2', ok: false, files: [] });
    assert.equal(arc.handle({ t: 'vault-rush', rid: 42 }), true);
    assert.equal(sent.length, 1);
  });
});

describe('vault service rush()', () => {
  let dir;
  let svc;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-rush-svc-')); });
  afterEach(() => { try { svc && svc.close(); } catch {} svc = null; fs.rmSync(dir, { recursive: true, force: true }); });

  it('sends vault-rush to the archiving socket and resolves with validated files; null without a socket or on timeout', async () => {
    const out = [];
    const ws = { readyState: 1, vaultAllowed: true, send: (s) => out.push(JSON.parse(s)) };
    const machines = new Map([['pc-a', { sockets: new Set([ws]) }], ['pc-b', { sockets: new Set() }]]);
    svc = createVaultService({ dir, machines, control: true, fresh: () => true, audit: () => {} });

    const p = svc.rush('pc-a', [SID_A]);
    assert.equal(out[0].t, 'vault-rush');
    assert.deepEqual(out[0].sessions, [SID_A]);
    const key = 'a'.repeat(64);
    // A reply claiming to come from another machine is ignored.
    assert.equal(svc.message('pc-b', { t: 'vault-rush-result', rid: out[0].rid, files: [] }, ws), true);
    svc.message('pc-a', { t: 'vault-rush-result', rid: out[0].rid, ok: true, files: [{ key, session: SID_A, size: 10 }, { key: 'bad', size: 1 }] }, ws);
    assert.deepEqual(await p, [{ key, session: SID_A, size: 10 }]);

    assert.equal(await svc.rush('pc-b', [SID_A]), null);
    assert.equal(await svc.rush('pc-a', [SID_A], { timeoutMs: 30 }), null);
  });
});

describe('syncVault / buildHandoffBrief wait for the rushed upload', () => {
  let dir;
  let vault;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-rush-sync-')); vault = openVault(path.join(dir, 'vault')); });
  afterEach(() => { try { vault.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

  const node = { id: 'n1', alias: 'coder', role: 'worker', machine: 'pc-a', sessionId: SID_B, tool: 'claude' };
  const key = hash(Buffer.from('claude\0root\0b.jsonl'));
  const body = [line('started the fix'), line('ran tests: 3 failing in quota-scorer')].join('\n') + '\n';

  it('without a rush function, or when the agent does not answer, does not wait at all', async () => {
    assert.deepEqual(await syncVault({ vault, rush: null, node }), { rushed: false });
    const r = await syncVault({ vault, rush: async () => null, node, sleep: () => assert.fail('must not wait') });
    assert.equal(r.rushed, false);
    assert.match(r.msg, /未响应立即重扫/);
  });

  it('waits until the vault holds the reported size, then the brief is built from the fresh transcript', async () => {
    let polls = 0;
    const size = Buffer.byteLength(body);
    const sleepFill = async () => { polls++; if (polls === 2) putSource(vault, 'pc-a', { key, session: SID_B, file: 'C:/u/b.jsonl', body }); };
    const brief = await buildHandoffBrief({
      vault, node, dataDir: dir,
      rush: async (machine, sessions) => { assert.equal(machine, 'pc-a'); assert.ok(sessions.includes(SID_B)); return [{ key, session: SID_B, size }]; },
      syncOpts: { sleep: sleepFill, pollMs: 0 },
    });
    assert.equal(polls, 2);
    assert.equal(brief.sync.caughtUp, true);
    assert.equal(brief.via, 'rule', 'no model configured in this fixture');
    assert.match(brief.summary, /3 failing in quota-scorer/);
  });

  it('gives up after the cap and still builds from what is already archived', async () => {
    putSource(vault, 'pc-a', { key, session: SID_B, file: 'C:/u/b.jsonl', body });
    let t = 0;
    const r = await syncVault({ vault, node, rush: async () => [{ key, session: SID_B, size: 1e9 }],
      waitMs: 3000, sleep: async () => { t += 1000; }, now: () => t });
    assert.equal(r.caughtUp, false);
    assert.equal(r.waitedMs, 3000);
    assert.match(r.msg, /仍未收全/);
  });
});

describe('watchdog quota failover switches inside the inferred group when the node has no pool', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-rush-group-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup(sessionId) {
    const calls = [];
    const machines = new Map([['pc-a', {
      name: 'pc-a', online: true, control: true, files: true,
      sessions: new Map([
        ['agy:m1', { id: 'agy:m1', state: 'idle', lines: [], perms: [] }],
        [sessionId, { id: sessionId, state: 'error', lastAct: 'Error: usage limit reached', lines: [{ text: 'Error: usage limit reached' }], perms: [] }],
      ]),
    }]]);
    const accounts = [{ provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100, display: '90%' }] }];
    const mesh = createMesh({
      dataDir: dir,
      machines,
      getMagpie: () => ({ status: () => ({ accounts }) }),
      dispatchControl: async (m, payload) => { calls.push(payload); return payload.t === 'mesh-close-node' ? { ok: true, closed: true } : { ok: true }; },
    });
    mesh.modelRouter.savePools({
      'fast-coder': [{ harness: 'claude', model: 'sonnet', magpieProvider: 'claude' }, { harness: 'claude', model: 'haiku', magpieProvider: 'claude' }],
      flagship: [{ harness: 'claude', model: 'opus', magpieProvider: 'claude' }],
    });
    const proj = mesh.saveProject({ name: 'GroupTest', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
    mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'agy:m1', role: 'master', alias: 'master', tool: 'agy', cwd: 'D:\\repo' });
    return { mesh, proj, calls };
  }

  it('claude:sonnet without a pool is handed to claude:haiku in fast-coder (the group that lists sonnet)', async () => {
    const { mesh, proj, calls } = setup(SID_A);
    const w = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: SID_A, alias: 'w', role: 'worker', tool: 'claude', model: 'sonnet', cwd: 'D:\\repo' }).node;
    assert.equal(w.pool, '');
    mesh.watchdog.tick();
    await sleep(120);
    const p = mesh.getProject(proj.id);
    const succ = p.nodes.find((n) => n.handoffFrom === w.id);
    assert.ok(succ, 'auto handoff happened');
    assert.equal(succ.model, 'haiku');
    assert.equal(succ.pool, 'fast-coder');
    assert.ok(calls.some((c) => c.t === 'launch' && c.model === 'haiku'));
    assert.ok(mesh.readBoard({ projectId: proj.id, since: 0, limit: 20 }).entries.some((e) => /同组「fast-coder」内自动换模型/.test(e.text)));
  });

  it('a model-less claude node skips every claude model of the group and reports the group exhausted', async () => {
    const { mesh, proj, calls } = setup(SID_A);
    const w = mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: SID_A, alias: 'w', role: 'worker', tool: 'claude', cwd: 'D:\\repo' }).node;
    mesh.watchdog.tick();
    await sleep(120);
    assert.equal(calls.filter((c) => c.t === 'launch').length, 0);
    const p = mesh.getProject(proj.id);
    assert.equal(p.nodes.find((n) => n.id === w.id).watchdogAlert.code, 'POOL_EXHAUSTED');
    assert.ok(p.events.some((e) => e.kind === 'POOL_EXHAUSTED' && e.payload.inferred === true));
  });

  it('a tool that no pool lists keeps the manual-handoff alert', async () => {
    const { mesh, proj, calls } = setup('kiro:k1');
    mesh.upsertNode(proj.id, { machine: 'pc-a', sessionId: 'kiro:k1', alias: 'k', role: 'worker', tool: 'kiro', cwd: 'D:\\repo' });
    mesh.watchdog.tick();
    await sleep(120);
    assert.equal(calls.filter((c) => c.t === 'launch').length, 0);
    assert.ok(mesh.getProject(proj.id).events.some((e) => e.kind === 'QUOTA_EXHAUSTED'));
  });
});
