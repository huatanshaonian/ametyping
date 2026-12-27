'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { createFleet } = require('../server/fleet');
const { createAgentConfig } = require('../agent/agent-config');
const { createHarness } = require('../agent/harness');
const write = (f, value) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value));
};
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
async function until(ok) {
  for (let i = 0; i < 200; i++) { if (ok()) return; await new Promise((done) => setTimeout(done, 15)); }
  assert.fail('timed out: ' + String(ok));
}
const cc = (model) => ({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_AUTH_TOKEN: 'private-key', HTTP_PROXY: 'private-proxy' } });
const oc = (id) => ({ model: 'magpie/' + id, providers: { magpie: { models: { [id]: { modelID: id, name: 'Model' } } } } });
function setup(t, source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-client-source-')), machines = new Map();
  const stateFile = path.join(root, 'fleet/state.json');
  write(stateFile, { settings: { gateway: 'https://gw.example', auto: false, models: { opus: 'nas/a' }, opencode: oc('nas/a') } });
  if (source) write(path.join(root, 'fleet/client-source.json'), { machine: source });
  const issued = [];
  const fleet = createFleet({ dataDir: root, machines, control: true, magpieKeys: {
    available: () => ({ ok: true }), usable: async () => true,
    issue: async (name, opts) => {
      assert.equal(opts.rotate, false);
      issued.push(name);
      await new Promise((resolve) => setTimeout(resolve, 8));
      return { name, id: 'key-' + name, secret: 'device-secret-' + name };
    },
  } });
  t.after(() => { fleet.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const save = async (body) => {
    let result;
    await fleet.handle({ method: 'POST' }, null, new URL('http://local/api/fleet/settings'), '', (_, __, r) => { result = r; },
      async () => JSON.stringify(body), () => true);
    return result;
  };
  function machine(name) {
    const home = path.join(root, name), conf = createAgentConfig({ home, env: {} });
    const m = { name, online: true, sockets: new Set() }, sent = [];
    machines.set(name, m);
    let ws;
    function reconnect() {
      if (ws) { m.sockets.delete(ws); fleet.dropSocket(ws); }
      ws = { readyState: 1, send(text) {
        const d = JSON.parse(text), socket = this;
        const reply = (t, result) => setImmediate(() => fleet.fromAgent(m, { t, rid: d.rid, ...result }, socket));
        if (d.t === 'fleet-client-read') {
          try { reply('fleet-client-read-result', { ok: true, template: conf.readTemplate(d.targets) }); }
          catch { reply('fleet-client-read-result', { ok: false }); }
        } else if (d.t === 'agent-config') {
          sent.push(d.targets);
          reply('agent-config-result', conf.apply(d));
        }
      } };
      m.sockets.add(ws);
    }
    reconnect();
    function hello(targets, control = true) {
      fleet.fromAgent(m, { t: 'fleet-version', control, clientReconcile: true, clientTemplateVersion: 1,
        magpieKey: conf.keyInfo(), harnesses: targets?.map((id) => ({ id, installed: true })) }, ws);
    }
    return { sent, hello, reconnect, changed: () => fleet.fromAgent(m, { t: 'fleet-client-changed' }, ws),
      cc: path.join(home, '.claude/settings.json'), oc: path.join(home, '.config/opencode/opencode.json') };
  }
  return { fleet, machine, save, issued, stateFile };
}

test('auto-enroll only installed clients; newly installed OC reuses CC key, no duplicate issue or uninstalled writes', async (t) => {
  const { machine, fleet, issued } = setup(t);
  const a = machine('one');
  a.hello(); a.hello(['codex', 'agy']); a.hello(['claude'], false);
  assert.equal(issued.length, 0);
  a.hello(['claude']); a.hello(['claude']); a.hello(['claude']);
  await until(() => fs.existsSync(a.cc) && !fleet.view().client.behind.length);
  assert.deepEqual(a.sent, [['claude']]); assert.ok(!fs.existsSync(a.oc));
  a.hello(['claude', 'opencode']);
  await until(() => fs.existsSync(a.oc) && !fleet.view().client.behind.length);
  a.hello(['opencode']);
  await until(() => a.sent.length === 3);
  assert.deepEqual(a.sent[2], ['opencode']);
  assert.deepEqual(issued, ['windose-one']);
});

test('template machine: first connect, offline edits, follower repair, switch, invalid source and NAS edits', async (t) => {
  const { machine, fleet, save, issued, stateFile } = setup(t, 'source');
  const a = machine('source'), b = machine('other'), both = ['claude', 'opencode'];
  const model = (m) => read(m.cc).env.ANTHROPIC_DEFAULT_OPUS_MODEL;
  const local = oc('local/initial');
  local.providers.magpie.settings = { apiKey: 'private-oc', baseURL: 'https://private.invalid' };
  local.agents = { general: { model: local.model, prompt: 'private-agent' } };
  local.providers.magpie.models['local/initial'].options = { headers: { Authorization: 'private-header' } };
  write(a.cc, cc('local/initial')); write(a.oc, local);
  a.hello(both); b.hello(both);
  await until(() => fs.existsSync(b.oc) && !fleet.view().client.behind.length);
  assert.equal(model(a), 'local/initial'); assert.equal(model(b), 'local/initial');
  assert.equal(read(b.oc).model, local.model);
  assert.equal(read(a.oc).agents.general.prompt, 'private-agent');
  assert.doesNotMatch(JSON.stringify([read(stateFile), read(b.oc), fleet.view()]), /private[-.]/);
  assert.notEqual(read(a.cc).env.ANTHROPIC_AUTH_TOKEN, read(b.cc).env.ANTHROPIC_AUTH_TOKEN);
  assert.equal(fleet.syncClientModels({ opencode: ['magpie/other'] }), null);
  const rev = fleet.view().client.rev;
  write(b.cc, cc('bad/change')); b.changed();
  await until(() => model(b) === 'local/initial');
  assert.equal(fleet.view().client.rev, rev);
  const follower = read(b.oc);
  follower.agents.general.prompt = 'follower-only';
  follower.plugins = ['local-plugin'];
  write(b.oc, follower);
  write(a.cc, cc('local/next')); write(a.oc, oc('local/next')); a.changed();
  await until(() => model(b) === 'local/next' && read(b.oc).model === 'magpie/local/next' && !fleet.view().client.behind.length);
  assert.deepEqual(read(b.oc).agents, { general: { prompt: 'follower-only' } });
  assert.deepEqual(read(b.oc).plugins, ['local-plugin']);
  assert.equal((await save({ opencode: { ...oc('valid'), model: 'magpie/missing' } })).ok, false);
  const stable = fleet.view().client.rev;
  a.reconnect(); a.hello(both);
  await until(() => a.sent.length >= 3);
  assert.equal(fleet.view().client.rev, stable);
  write(a.cc, cc('offline/edit')); a.reconnect(); a.hello(both);
  await until(() => model(b) === 'offline/edit');
  write(a.cc, '{'); a.changed();
  await until(() => fleet.view().client.behind.includes('source'));
  assert.equal(model(b), 'offline/edit'); assert.equal(fs.readFileSync(a.cc, 'utf8'), '{');
  write(a.cc, cc('offline/edit')); a.changed();
  await until(() => !fleet.view().client.behind.length);
  assert.ok((await save({ models: { opus: 'nas/edited' } })).ok);
  await until(() => model(a) === 'nas/edited' && model(b) === 'nas/edited');
  assert.equal((await save({ clientSource: 'missing' })).ok, false);
  assert.equal(fleet.view().settings.clientSource, 'source');
  write(b.cc, cc('new/source'));
  assert.ok((await save({ clientSource: 'other' })).ok);
  await until(() => model(a) === 'new/source' && !fleet.view().client.behind.length);
  assert.equal(read(stateFile).settings.clientSource, 'other');
  write(a.cc, cc('wrong')); a.changed();
  await until(() => model(a) === 'new/source');
  assert.equal(issued.length, 2);
});

test('agent detects install and uninstall in a newly created executable directory without polling', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-installs-'));
  const bin = path.join(home, 'bin'), harness = createHarness({ home, env: { PATH: bin } });
  const changes = [];
  const close = harness.watchClients(() => changes.push(harness.find('claude')), { debounceMs: 30 });
  t.after(() => { close(); fs.rmSync(home, { recursive: true, force: true }); });
  const f = path.join(bin, 'claude');
  write(f, 'fixture');
  await until(() => changes.length === 1);
  assert.equal(changes[0], f);
  fs.unlinkSync(f);
  await until(() => changes.length === 2);
  assert.notEqual(changes[1], f);
});
