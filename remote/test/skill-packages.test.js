'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { scan, pack, send, digest } = require('../agent/skill-package');
const { createSkillInstall } = require('../agent/skill-install');
const { createSkillLibrary } = require('../server/mesh/skill-library');
const { createFleet } = require('../server/fleet');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-skill-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const builtin = path.join(home, 'builtin'), user = path.join(home, 'user');
  const lib = createSkillLibrary({ dataDir: home, builtinSkillsDirs: [builtin], userSkillsDir: user });
  const ws = { fleet: { control: true } };
  const upload = (d) => lib.upload('test', ws, d);
  const roots = ['a', 'b'].map((p) => path.join(home, p));
  const install = createSkillInstall(home, () => roots);
  return { home, builtin, user, lib, upload, roots, install };
}

function pkg(version, extra = []) {
  return pack('demo', [['SKILL.md', Buffer.from('# 中文说明')], ['scripts/run.py', Buffer.from(version)], ...extra]);
}

test('preview, conflict, versioned update, retention of prior library, no stale overwrite', async (t) => {
  const { lib, home, user, upload } = fixture(t);
  const a = pkg('a', [['refs/example.txt', Buffer.from('old')]]), b = pkg('b');
  assert.equal((await send(a, upload, { preview: true })).preview, true);
  assert.equal(fs.existsSync(user), false);
  assert.equal((await send(a, upload)).hash, a.hash);
  assert.equal((await send(a, upload)).unchanged, true);
  const conflict = await send(b, upload);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.currentHash, a.hash);
  assert.deepEqual(conflict.changed, ['scripts/run.py']);
  assert.deepEqual(conflict.removed, ['refs/example.txt']);
  assert.equal(lib.read('demo').hash, a.hash);
  const result = await send(b, upload, { expectedHash: a.hash });
  assert.equal(result.ok, true);
  assert.equal(lib.read('demo').hash, b.hash);
  const backups = path.join(home, 'mesh-skill-backups');
  assert.equal(scan('demo', path.join(backups, fs.readdirSync(backups)[0])).hash, a.hash);
  const { id } = upload({ phase: 'begin', name: a.name, files: a.files, expectedHash: b.hash });
  fs.writeFileSync(path.join(user, 'demo/SKILL.md'), '# panel');
  upload({ phase: 'chunk', id, offset: 0, data: Buffer.from('olda').toString('base64') });
  assert.throws(() => upload({ phase: 'finish', id }), /已变化/);
  assert.equal(fs.readFileSync(path.join(user, 'demo/SKILL.md'), 'utf8'), '# panel');
});

test('user Markdown overlays built-in scripts, upload cannot replace built-in or use disabled control', async (t) => {
  const { lib, builtin, user, upload } = fixture(t);
  fs.mkdirSync(path.join(builtin, 'demo/scripts'), { recursive: true });
  fs.writeFileSync(path.join(builtin, 'demo/scripts/run.py'), 'a');
  for (const base of [builtin, user]) {
    fs.mkdirSync(path.join(base, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(base, 'demo/SKILL.md'), base === builtin ? 'v1' : '# 中文说明');
  }
  assert.equal(lib.read('demo').hash, pkg('a').hash);
  assert.match((await send(pkg('b'), upload, { expectedHash: pkg('a').hash })).msg, /内置/);
  assert.equal(lib.upload('pc', { fleet: { control: false } }, {}).ok, false);
});

test('chunked binary, two destinations, per-file deltas, backups and no implicit deletion', async (t) => {
  const { roots, home, upload, lib, install } = fixture(t);
  const bytes = Buffer.alloc(980000, 255);
  const a = pkg('a', [['refs/binary.bin', bytes], ['refs/empty', Buffer.alloc(0)]]);
  let chunks = 0;
  const r = await send(a, (d) => {
    assert.ok(JSON.stringify(d).length < 65536);
    if (d.phase === 'chunk') chunks++;
    return upload(d);
  });
  assert.ok(chunks > 1 && r.ok);
  assert.equal((await send(lib.read('demo'), install)).written, 8);
  for (const root of roots) assert.equal(scan('demo', path.join(root, 'demo')).hash, a.hash);
  const repeat = await send(a, (d) => { assert.notEqual(d.phase, 'chunk'); return install(d); });
  assert.equal(repeat.unchanged, 8);
  fs.writeFileSync(path.join(roots[0], 'demo/local.txt'), 'manual');
  const b = pkg('b');
  const update = await send(b, (d) => {
    if (d.phase === 'chunk') assert.equal(Buffer.from(d.data, 'base64').toString(), 'b');
    return install(d);
  });
  assert.equal(update.written, 2);
  assert.equal(update.unchanged, 2);
  assert.equal(fs.readFileSync(path.join(roots[0], 'demo/local.txt'), 'utf8'), 'manual');
  assert.deepEqual(fs.readFileSync(path.join(roots[1], 'demo/refs/binary.bin')), bytes);
  assert.equal(fs.readdirSync(path.join(home, '.ametyping/config-backups/skills')).length, 2);
});

test('reject invalid paths, oversized packages, links and conflicting paths before writes', async (t) => {
  const { home, roots, install } = fixture(t);
  const text = Buffer.from('x');
  for (const bad of ['../evil', 'scripts/脚本.py', '/abs', 'A:\\evil', 'a//b', '.env', 'a/nul.txt', 'a./b', 'node_modules/a']) {
    assert.throws(() => pkg('x', [[bad, text]]), /路径/);
  }
  for (const bad of ['SCRIPTS/x', 'scripts', 'skill.md']) assert.throws(() => pkg('x', [[bad, text]]), /冲突/);
  const big = Buffer.alloc(5 * 1024 * 1024);
  assert.throws(() => pkg('x', [['a', big], ['b', big]]), /大小/);
  assert.throws(() => pkg('x', Array.from({ length: 199 }, (_, i) => [String(i), text])), /200/);
  const external = path.join(home, 'external');
  fs.mkdirSync(external);
  fs.mkdirSync(path.join(roots[0], 'demo'), { recursive: true });
  fs.symlinkSync(external, path.join(roots[0], 'demo/scripts'), 'junction');
  assert.equal((await send(pkg('a'), install)).ok, false);
  assert.equal(fs.existsSync(path.join(external, 'run.py')), false);
  assert.throws(() => scan('demo', path.join(roots[0], 'demo')), /链接/);
  assert.equal(install({ phase: 'begin', name: 'demo', files: [{ path: '../x', size: 0, hash: digest('') }] }).ok, false);
});

test('truncated and corrupt transfers leave existing files intact and can be retried', async (t) => {
  const { roots, install } = fixture(t);
  const a = pkg('a'), b = pkg('b');
  await send(a, install);
  const interrupted = install({ phase: 'begin', name: b.name, files: b.files });
  install.reset();
  assert.equal(install({ phase: 'finish', id: interrupted.id }).ok, false);
  for (const data of ['', 'Yw==']) {
    const { id } = install({ phase: 'begin', name: b.name, files: b.files });
    if (data) install({ phase: 'chunk', id, offset: 0, data });
    assert.equal(install({ phase: 'finish', id }).ok, false);
    assert.equal(scan('demo', path.join(roots[0], 'demo')).hash, a.hash);
  }
  assert.equal((await send(b, install)).ok, true);
});

test('cleanup is opt-in, never adopts manual files, rechecks the preview and preserves edits', async (t) => {
  const { roots, install } = fixture(t);
  const manual = path.join(roots[0], 'demo/SKILL.md'), edited = path.join(roots[1], 'demo/scripts/run.py');
  fs.mkdirSync(path.dirname(manual), { recursive: true });
  fs.writeFileSync(manual, '# 中文说明');
  await send(pkg('a'), install);
  const preview = () => install({ phase: 'preview', active: [] });
  const retire = (token) => install({ phase: 'retire', active: [], token });
  const old = preview();
  assert.equal(old.files.length, 3);
  assert.equal(old.files.includes(manual), false);
  assert.equal(install({ phase: 'preview', active: ['demo/SKILL.md'] }).files.length, 2);
  fs.writeFileSync(edited, 'local edits');
  assert.equal(retire(old.token).ok, false);
  const fresh = preview();
  assert.deepEqual(fresh.conflicts, [edited]);
  assert.equal(retire(fresh.token).moved, 2);
  assert.equal(fs.readFileSync(edited, 'utf8'), 'local edits');
  assert.equal(fs.readFileSync(manual, 'utf8'), '# 中文说明');
  assert.equal(preview().files.length, 0);
});

test('automatic sync detects script-only edits and refuses false success on a legacy agent', async (t) => {
  const { home, roots, install } = fixture(t);
  let current = pkg('a'), chunks = 0;
  const ws = { readyState: 1, fleet: { control: true, skillPackages: true }, send(raw) {
    const d = JSON.parse(raw);
    assert.equal(d.t, 'fleet-sync-skills');
    if (d.skills.phase === 'chunk') chunks++;
    const reply = install(d.skills);
    fleet.fromAgent(machine, { t: 'fleet-sync-skills-result', rid: d.rid, ...reply }, ws);
  } };
  const machine = { name: 'pc', sockets: new Set([ws]) };
  const fleet = createFleet({ dataDir: home, machines: new Map([['pc', machine]]), control: true, getSkills: () => [current] });
  t.after(() => fleet.close());
  assert.equal((await fleet.autoSyncMachine('pc')).changed, true);
  assert.equal((await fleet.autoSyncMachine('pc')).changed, false);
  current = pkg('b');
  ws.fleet.skillPackages = false;
  assert.equal((await fleet.autoSyncMachine('pc')).ok, false);
  ws.fleet.skillPackages = true;
  assert.equal((await fleet.autoSyncMachine('pc')).changed, true);
  assert.equal(chunks, 2);
  assert.equal(scan('demo', path.join(roots[0], 'demo')).hash, current.hash);
});
