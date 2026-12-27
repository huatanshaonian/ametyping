'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');

function setupHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-pin-model-'));
  const calls = [];
  const notices = [];
  const sessions = new Map();
  const machines = new Map([['pc-a', { name: 'pc-a', online: true, sessions }]]);
  const accounts = [
    { provider: 'openai', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100, display: '90%' }] },
    { provider: 'claude', status: 'ok', windows: [{ name: '5h', remaining: 90, limit: 100, display: '90%' }] },
  ];
  const mesh = createMesh({
    dataDir: dir,
    machines,
    getMagpie: () => ({ status: () => ({ accounts }) }),
    notify: (m) => notices.push(m),
    dispatchControl: async (machine, payload) => {
      calls.push({ machine, payload });
      return { ok: true };
    },
  });
  mesh.modelRouter.savePools({
    'heavy-reasoner': [
      { harness: 'codex', model: 'gpt-6.3-astra', magpieProvider: 'openai' },
      { harness: 'claude', model: 'opus', magpieProvider: 'claude' },
    ],
  });
  const proj = mesh.saveProject({
    name: 'PinModelTest',
    workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }],
  }).project;
  const master = mesh.upsertNode(proj.id, {
    machine: 'pc-a', sessionId: 'claude:master-1', alias: 'master', role: 'master', cwd: 'D:\\repo',
  }).node;
  sessions.set('claude:master-1', { id: 'claude:master-1', state: 'idle', online: true, asking: false });
  return {
    dir, mesh, proj, master, sessions, calls, notices, accounts,
    close: () => {
      try { mesh.watchdog.stop(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('pinModel: Choice A defaults, post-hoc pin/unpin, and Choice 1 quota-wait + auto-resume', () => {
  it('defaults pinModel=true for explicit tool+model without pool, false for pool spawns, and allows explicit override', async () => {
    const h = setupHarness();
    try {
      const { mesh, proj, master } = h;
      const base = { projectId: proj.id, fromNodeId: master.id, fromMachine: 'pc-a', fromSessionId: master.sessionId, machine: 'pc-a', cwd: 'D:\\repo', goal: 'g', prompt: 'p' };

      // 1) Explicit tool + model without pool -> pinModel defaults to true
      const rExplicit = await mesh.spawnWorker({ ...base, tool: 'codex', model: 'gpt-6.3-astra', alias: 'w-explicit' });
      assert.equal(rExplicit.ok, true, rExplicit.msg);
      assert.equal(rExplicit.node.pinModel, true);

      // 2) Explicit tool + model with pinModel:false -> honors override
      const rUnpinOverride = await mesh.spawnWorker({ ...base, tool: 'codex', model: 'gpt-6.3-astra', pinModel: false, alias: 'w-explicit-unpin' });
      assert.equal(rUnpinOverride.ok, true, rUnpinOverride.msg);
      assert.equal(rUnpinOverride.node.pinModel, false);

      // 3) Pool spawn -> pinModel defaults to false
      const rPool = await mesh.spawnWorker({ ...base, pool: 'heavy-reasoner', alias: 'w-pool' });
      assert.equal(rPool.ok, true, rPool.msg);
      assert.equal(rPool.node.pinModel, false);

      // 4) Pool spawn with explicit pinModel:true -> locks picked model
      const rPoolPin = await mesh.spawnWorker({ ...base, pool: 'heavy-reasoner', pinModel: true, alias: 'w-pool-pin' });
      assert.equal(rPoolPin.ok, true, rPoolPin.msg);
      assert.equal(rPoolPin.node.pinModel, true);
    } finally { h.close(); }
  });

  it('allows Master (via mesh_review pin/unpin) and UI (via upsertNode) to toggle pinModel post-hoc while blocking non-master workers', async () => {
    const h = setupHarness();
    try {
      const { mesh, proj, master } = h;
      const w = mesh.upsertNode(proj.id, {
        machine: 'pc-a', sessionId: 'codex:w-toggle', alias: 'w-toggle', role: 'worker',
        tool: 'codex', model: 'gpt-6.3-astra', pool: 'heavy-reasoner', cwd: 'D:\\repo',
      }).node;
      assert.equal(w.pinModel, false);

      // Non-master worker in team mode cannot pin/unpin
      const denied = await mesh.reviewNode({
        projectId: proj.id, nodeId: w.id, action: 'pin',
        fromNodeId: w.id, fromMachine: 'pc-a', fromSessionId: w.sessionId,
      });
      assert.equal(denied.ok, false);
      assert.equal(denied.forbidden, true);

      // Master pins post-hoc
      const pinned = await mesh.reviewNode({
        projectId: proj.id, nodeId: w.id, action: 'pin',
        fromNodeId: master.id, fromMachine: 'pc-a', fromSessionId: master.sessionId,
      });
      assert.equal(pinned.ok, true);
      assert.equal(pinned.pinModel, true);
      assert.equal(mesh.getProject(proj.id).nodes.find((n) => n.id === w.id).pinModel, true);
      assert.ok(mesh.getProject(proj.id).events.some((e) => e.kind === 'MODEL_PINNED' && e.nodeId === w.id));

      // Master unpins post-hoc
      const unpinned = await mesh.reviewNode({
        projectId: proj.id, nodeId: w.id, action: 'unpin',
        fromNodeId: master.id, fromMachine: 'pc-a', fromSessionId: master.sessionId,
      });
      assert.equal(unpinned.ok, true);
      assert.equal(unpinned.pinModel, false);
      assert.equal(mesh.getProject(proj.id).nodes.find((n) => n.id === w.id).pinModel, false);

      // UI checkbox toggle via upsertNode works too
      mesh.upsertNode(proj.id, { id: w.id, pinModel: true });
      assert.equal(mesh.getProject(proj.id).nodes.find((n) => n.id === w.id).pinModel, true);
    } finally { h.close(); }
  });

  it('holds pinned node on quota exhaustion (no auto-handoff, no archive/close) and auto-wakes it once quota recovers', async () => {
    const h = setupHarness();
    try {
      const { mesh, proj, sessions, calls } = h;
      const w = mesh.upsertNode(proj.id, {
        machine: 'pc-a', sessionId: 'codex:w-pin', alias: 'astra-heavy', role: 'worker',
        tool: 'codex', model: 'gpt-6.3-astra', pool: 'heavy-reasoner', pinModel: true,
        cwd: 'D:\\repo', goal: '完成核心物理推导',
      }).node;

      // Worker hits quota error in error state
      sessions.set('codex:w-pin', {
        id: 'codex:w-pin', state: 'error', online: true, perms: [],
        lines: [{ text: 'Error: Free usage limit reached (429)' }],
      });
      mesh.watchdog.tick();
      await new Promise((r) => setTimeout(r, 80));

      // 1) Held in place: NOT archived, NO handoff launch, NO close-node, QUOTA_WAITING set
      const afterHold = mesh.getProject(proj.id);
      const heldNode = afterHold.nodes.find((n) => n.id === w.id);
      assert.equal(heldNode.archived, false);
      assert.equal(afterHold.nodes.filter((n) => n.role === 'worker').length, 1, 'no replacement worker spawned');
      assert.ok(heldNode.quotaWaiting, 'quotaWaiting must be recorded');
      assert.equal(heldNode.watchdogAlert && heldNode.watchdogAlert.code, 'QUOTA_WAITING');
      assert.ok(!calls.some((c) => c.payload.t === 'launch'), 'must not launch replacement');
      assert.ok(!calls.some((c) => c.payload.t === 'mesh-close-node'), 'must not close pinned window');
      assert.ok(afterHold.events.some((e) => e.kind === 'QUOTA_WAITING' && e.nodeId === w.id));

      // 2) While still in cooldown, next tick does NOT wake prematurely
      const sendCountBefore = calls.filter((c) => c.payload.t === 'send' && c.payload.id === 'codex:w-pin').length;
      sessions.set('codex:w-pin', { id: 'codex:w-pin', state: 'idle', online: true, perms: [], lines: [{ text: 'Error: Free usage limit reached (429)' }] });
      mesh.watchdog.tick();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(calls.filter((c) => c.payload.t === 'send' && c.payload.id === 'codex:w-pin').length, sendCountBefore);

      // 3) Cooldown expires / reset card redeemed -> evaluateToolQuota becomes healthy -> watchdog auto-wakes!
      mesh.modelRouter.resetCooldown('codex', 'gpt-6.3-astra');
      mesh.watchdog.tick();
      await new Promise((r) => setTimeout(r, 80));

      const wakeCall = calls.find((c) => c.payload.t === 'send' && c.payload.id === 'codex:w-pin' && /额度已恢复/.test(c.payload.text || ''));
      assert.ok(wakeCall, 'pinned node should be auto-woken when quota recovers');
      const afterResume = mesh.getProject(proj.id);
      const resumedNode = afterResume.nodes.find((n) => n.id === w.id);
      assert.equal(resumedNode.quotaWaiting, undefined);
      assert.equal(resumedNode.watchdogAlert, null);
      assert.ok(afterResume.events.some((e) => e.kind === 'QUOTA_RESUMED' && e.nodeId === w.id));
    } finally { h.close(); }
  });
});
