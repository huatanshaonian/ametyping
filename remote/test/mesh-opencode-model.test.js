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

  it('takes the model from the role pool, opencode candidates only', async () => {
    const res = await spawn({ tool: 'opencode', alias: 'oc' });
    assert.equal(res.ok, true);
    assert.equal(res.node.tool, 'opencode');
    assert.equal(res.node.pool, 'fast-coder');
    assert.equal(res.node.model, 'magpie/group/opus-main');
    assert.equal(launches.length, 1);
    assert.equal(launches[0].tool, 'opencode');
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
    const res = await spawn({ tool: 'opencode', alias: 'oc-cd' });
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
  });
});
