// An agy session's MCP server finds its own session id from the pet's record of its parent agy.exe (tools/ame-mesh.js).
'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { agySessionFromParent, MCP_TOOLS } = require('../../tools/ame-mesh');
const { createMesh } = require('../server/mesh');

describe('agy session id from the parent agy.exe', () => {
  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-agy-id-')); fs.mkdirSync(path.join(home, '.ametyping', 'agy-sessions'), { recursive: true }); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });
  const put = (id, rec, mtime) => {
    const f = path.join(home, '.ametyping', 'agy-sessions', id + '.json');
    fs.writeFileSync(f, JSON.stringify({ id, ...rec }));
    if (mtime) fs.utimesSync(f, mtime / 1000, mtime / 1000);
  };
  const agyT = (id) => `C:\\Users\\x\\.gemini\\antigravity-cli\\brain\\${id}\\.system_generated\\logs\\transcript_full.jsonl`;

  it('picks the agy record with the parent pid, the newest when a pid was reused', () => {
    put('32f7104a-1055-48f8-b4d7-64fb493236b3', { pid: 80820, transcript: agyT('32f7104a') }, Date.now());
    put('11111111-1055-48f8-b4d7-64fb493236b3', { pid: 80820, transcript: agyT('11111111') }, Date.now() - 86400e3);
    put('01a298c5-dbf6-7da2-ad16-6ae2e43fa539', { pid: 555, transcript: 'C:\\Users\\x\\.codex\\sessions\\rollout.jsonl' });
    assert.equal(agySessionFromParent({ home, ppid: 80820 }), 'agy:32f7104a-1055-48f8-b4d7-64fb493236b3');
    assert.equal(agySessionFromParent({ home, ppid: 555 }), '', 'a Codex record is not an agy session');
    assert.equal(agySessionFromParent({ home, ppid: 999 }), '');
  });

  it('no records folder: nothing', () => {
    assert.equal(agySessionFromParent({ home: path.join(home, 'none'), ppid: 80820 }), '');
  });
});

describe('mesh_send says who sent it, or that it could not tell', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-send-who-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('the tool takes fromNodeId and sessionId', () => {
    const t = MCP_TOOLS.find((x) => x.name === 'mesh_send');
    assert.ok(t.inputSchema.properties.fromNodeId && t.inputSchema.properties.sessionId);
  });

  it('an unplaced sender is filed under 项目管理中心 and told to pass its identity; a known one is not', async () => {
    const mesh = createMesh({ dataDir: dir, machines: new Map(), dispatchControl: async () => ({ ok: true }) });
    const proj = mesh.saveProject({ name: 'Who', workspaces: [{ machine: 'pc', path: 'D:\\r', mode: 'rw' }] }).project;
    const m = mesh.upsertNode(proj.id, { machine: 'pc', sessionId: 'agy:11111111-2222-4333-8444-555555555555', role: 'master', alias: 'master' }).node;
    const w = mesh.upsertNode(proj.id, { machine: 'pc', sessionId: 'codex:66666666-7777-4888-9999-aaaaaaaaaaaa', role: 'worker', alias: 'w' }).node;
    const anon = await mesh.sendMessage({ projectId: proj.id, toNodeId: w.id, text: 'hi', _origin: 'rpc' });
    assert.equal(anon.senderUnknown, true);
    assert.match(anon.msg, /fromNodeId 或 sessionId/);
    const known = await mesh.sendMessage({ projectId: proj.id, toNodeId: w.id, text: 'hi', fromSessionId: m.sessionId, fromMachine: 'pc', _origin: 'rpc' });
    assert.ok(!known.senderUnknown, known.msg);
    const last = mesh.readBoard({ projectId: proj.id, since: 0, limit: 10 }).entries.slice(-2);
    assert.equal(last[0].agent, '项目管理中心');
    assert.equal(last[1].agent, 'master');
  });
});
