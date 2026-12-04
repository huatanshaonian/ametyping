'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createFleet } = require('../server/fleet');

describe('fleet-auto-sync (pull on connect + fingerprint idempotency)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-fleet-sync-'));
  });

  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  function makeFakeSocket(sent) {
    return {
      readyState: 1,
      send(raw) {
        const msg = JSON.parse(raw);
        sent.push(msg);
      },
    };
  }

  it('auto-syncs Skills and Hooks/MCP on connect, skips when unchanged, and re-syncs only changed parts', async () => {
    const sent = [];
    const ws = makeFakeSocket(sent);
    const machines = new Map([['pc-rare', { name: 'pc-rare', online: true, sockets: new Set([ws]) }]]);
    let skills = [{ name: 'ame-team', raw: '# v1\ncontent' }];

    const fleet = createFleet({
      dataDir: tmpDir,
      machines,
      control: true,
      getSkills: () => skills,
      tickMs: 600e3,
    });

    try {
      // Auto-reply to fleet-sync-skills and fleet-sync-hooks
      const origSend = ws.send.bind(ws);
      ws.send = (raw) => {
        origSend(raw);
        const msg = JSON.parse(raw);
        if (msg.t === 'fleet-sync-skills') {
          setImmediate(() => fleet.fromAgent(machines.get('pc-rare'), {
            t: 'fleet-sync-skills-result', rid: msg.rid, ok: true, written: 1, unchanged: 0, targets: ['claude'],
          }, ws));
        } else if (msg.t === 'fleet-sync-hooks') {
          setImmediate(() => fleet.fromAgent(machines.get('pc-rare'), {
            t: 'fleet-sync-hooks-result', rid: msg.rid, ok: true, hooks: [{ id: 'claude', label: 'Claude', present: true, installed: true }],
          }, ws));
        }
      };

      const commit1 = 'a'.repeat(40);
      fleet.fromAgent(machines.get('pc-rare'), {
        t: 'fleet-version',
        mode: 'files',
        commit: commit1,
        auto: true,
        control: true,
        hooks: [{ id: 'claude', label: 'Claude', present: true, installed: true }],
      }, ws);

      // First pull: syncs both Skills and Hook/MCP
      const r1 = await fleet.autoSyncMachine('pc-rare', { by: 'pull' });
      assert.equal(r1.ok, true);
      assert.equal(r1.changed, true);
      assert.deepEqual(r1.synced, ['Skills(1)', 'Hook/MCP']);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-skills').length, 1);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-hooks').length, 1);

      // Second pull with nothing changed: completely idempotent (0 messages sent)
      const r2 = await fleet.autoSyncMachine('pc-rare', { by: 'pull' });
      assert.equal(r2.ok, true);
      assert.equal(r2.changed, false);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-skills').length, 1);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-hooks').length, 1);

      // Update Skill content -> next pull only syncs Skills, skips Hook/MCP
      skills = [{ name: 'ame-team', raw: '# v2\nupdated content' }];
      const r3 = await fleet.autoSyncMachine('pc-rare', { by: 'pull' });
      assert.equal(r3.ok, true);
      assert.equal(r3.changed, true);
      assert.deepEqual(r3.synced, ['Skills(1)']);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-skills').length, 2);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-hooks').length, 1);

      // Missing hook detected on reconnect -> re-syncs Hook/MCP even at same commit
      ws.fleet.hooks = [{ id: 'claude', label: 'Claude', present: true, installed: false }];
      const r4 = await fleet.autoSyncMachine('pc-rare', { by: 'pull' });
      assert.equal(r4.ok, true);
      assert.equal(r4.changed, true);
      assert.deepEqual(r4.synced, ['Hook/MCP']);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-hooks').length, 2);
    } finally {
      fleet.close();
    }
  });
});
