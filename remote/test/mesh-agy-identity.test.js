// An agy session's MCP server finds its own session id from the pet's record of its parent agy.exe (tools/ame-mesh.js).
'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { agySessionFromParent } = require('../../tools/ame-mesh');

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
