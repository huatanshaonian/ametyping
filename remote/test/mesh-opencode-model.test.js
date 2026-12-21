'use strict';
// mesh_spawn with tool=opencode and no model: the model comes from the role's pool (opencode candidates only),
// never from the TUI's last-used model (~/.local/state/opencode/model.json)
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMarks } = require('../server/session-marks');
const { createFsCatalog } = require('../server/fs-catalog');
const { createMesh } = require('../server/mesh');

describe('mesh_spawn tool=opencode without model', () => {
  let tmp, mesh, launches, projId, masterId;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-oc-model-'));
    launches = [];
    const machines = new Map([['pc-a', {
      name: 'pc-a', online: true, control: true, files: true,
      sessions: new Map([['agy:master-1', { id: 'agy:master-1', label: 'Master', state: 'idle', lines: [], perms: [] }]]),
    }]]);
    mesh = createMesh({
      dataDir: tmp,
      machines,
      store: { sessions: () => ({}), info: () => null },
      marks: createMarks({ dataDir: tmp }),
      fsCatalog: createFsCatalog({ dataDir: tmp, machines }),
      getMagpie: () => ({ status: () => ({ accounts: [] }), poll: async () => {} }),
      dispatchControl: async (_m, payload) => { if (payload.t === 'launch') launches.push(payload); return { ok: true, msg: 'ok' }; },
    });
    projId = mesh.saveProject({ name: 'oc 模型', workspaces: [{ machine: 'pc-a', path: 'D:\\work', mode: 'rw' }] }).project.id;
    masterId = mesh.upsertNode(projId, { machine: 'pc-a', sessionId: 'agy:master-1', alias: 'master', role: 'master', tool: 'agy' }).node.id;
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const spawn = (extra) => mesh.spawnWorker({
    projectId: projId, fromNodeId: masterId, machine: 'pc-a', cwd: 'D:\\work', goal: 'g', prompt: 'p', ...extra,
  });

  it('tool=opencode with neither pool nor model is refused, with the candidates of each pool (2026-12-21)', async () => {
    const res = await spawn({ tool: 'opencode', alias: 'oc' });
    assert.equal(res.ok, false);
    assert.equal(res.needsPoolOrModel, true);
    assert.match(res.msg, /fast-coder：magpie\/group\/opus-main/);
    assert.equal(launches.length, 0);
  });

  it('tool=opencode + pool takes the opencode candidate of that pool', async () => {
    const res = await spawn({ tool: 'opencode', pool: 'fast-coder', alias: 'oc' });
    assert.equal(res.ok, true);
    assert.equal(res.node.tool, 'opencode');
    assert.equal(res.node.pool, 'fast-coder');
    assert.equal(res.node.model, 'magpie/group/opus-main');
    assert.equal(res.node.route.by, 'pool');
    assert.equal(res.node.route.toolOnly, 'opencode');
    assert.equal(launches[0].model, 'magpie/group/opus-main');
  });

  it('uses the opencode candidate of an explicitly given pool', async () => {
    const pools = mesh.modelRouter.getPools();
    pools.flagship = [...pools.flagship, { harness: 'opencode', model: 'magpie/kiro/claude-opus-5.5', magpieProvider: 'kiro' }];
    mesh.modelRouter.savePools(pools);
    const res = await spawn({ tool: 'opencode', pool: 'flagship', alias: 'oc-f' });
    assert.equal(res.ok, true);
    assert.equal(res.node.tool, 'opencode');
    assert.equal(launches[0].model, 'magpie/kiro/claude-opus-5.5');
  });

  it('refuses instead of launching on an unknown model when the pool has no usable opencode candidate', async () => {
    mesh.modelRouter.markCooldown('opencode', 'magpie/group/opus-main', 'simulated 429');
    const res = await spawn({ tool: 'opencode', pool: 'fast-coder', alias: 'oc-cd' });
    assert.equal(res.ok, false);
    assert.equal(res.exhausted, true);
    assert.equal(launches.length, 0);
  });

  it('keeps an explicit model as given', async () => {
    const res = await spawn({ tool: 'opencode', model: 'magpie/kiro/claude-opus-5.5', alias: 'oc-m' });
    assert.equal(res.ok, true);
    assert.equal(launches[0].tool, 'opencode');
    assert.equal(launches[0].model, 'magpie/kiro/claude-opus-5.5');
  });

  it('leaves other explicit tools without a model unchanged', async () => {
    const res = await spawn({ tool: 'codex', alias: 'cx' });
    assert.equal(res.ok, true);
    assert.equal(launches[0].tool, 'codex');
    assert.equal(launches[0].model, undefined);
    assert.equal(res.node.route.by, 'explicit');
  });

  it('tool=agy alone is refused too; tool=agy + pool stays on agy even when codex ranks first in the pool', async () => {
    const bad = await spawn({ tool: 'agy', alias: 'ag' });
    assert.equal(bad.ok, false);
    assert.match(bad.msg, /agy 不带模型启动时会沿用它上次用的模型/);
    const ok = await spawn({ tool: 'agy', pool: 'flagship', alias: 'ag2' });
    assert.equal(ok.ok, true, ok.msg);
    assert.equal(launches[0].tool, 'agy');
    assert.ok(launches[0].model, 'a concrete model is passed');
    const none = await spawn({ tool: 'kiro', pool: 'flagship', alias: 'k' });
    assert.equal(none.ok, false);
    assert.match(none.msg, /里没有 kiro 的候选/);
  });

  it('a handoff to tool=agy without a model takes an agy model from the predecessor\'s pool', async () => {
    const w = mesh.upsertNode(projId, { machine: 'pc-a', sessionId: 'codex:w9', alias: 'w9', role: 'worker', tool: 'codex', model: 'gpt-6.1-terra', pool: 'flagship', cwd: 'D:\\work' }).node;
    const hr = await mesh.reviewNode({ projectId: projId, nodeId: w.id, action: 'handoff', tool: 'agy', fromNodeId: masterId });
    assert.equal(hr.ok, true, hr.msg);
    const agyFlagship = mesh.modelRouter.getPools().flagship.filter((c) => c.harness === 'agy').map((c) => c.model);
    assert.equal(launches[launches.length - 1].tool, 'agy');
    assert.ok(agyFlagship.includes(launches[launches.length - 1].model), launches[launches.length - 1].model);
  });

  it('pool selection records why candidates were skipped', async () => {
    const first = mesh.modelRouter.getPools()['fast-coder'][0];
    mesh.modelRouter.markCooldown(first.harness, first.model, 'simulated 429');
    const res = await spawn({ pool: 'fast-coder', alias: 'p1' });
    assert.equal(res.ok, true, res.msg);
    assert.equal(res.node.route.by, 'pool');
    assert.ok(res.node.route.skipped.some((s) => s.key === `${first.harness}|${first.model}` && /冷却/.test(s.why)), JSON.stringify(res.node.route));
    assert.notEqual(res.node.route.picked, `${first.harness}|${first.model}`);
  });
});
