'use strict';
// An AmeMesh transfer into a folder that does not exist yet creates it -- only inside a writable root, never under a
// protected or hidden name, never outside the roots; an explorer upload (no mkdir) still needs an existing folder.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFiles } = require('../agent/files');

describe('files.target({ mkdir })', () => {
  let base, rw, ro, dotRoot, files;
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mkdir-')));
    rw = path.join(base, 'rw'); ro = path.join(base, 'ro'); dotRoot = path.join(base, 'home');
    for (const d of [rw, ro, dotRoot]) fs.mkdirSync(d);
    files = createFiles({ roots: [rw, { path: ro, readOnly: true }, { path: dotRoot, hideDot: true }], upload: true });
  });
  afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

  it('creates the missing folders inside a writable root', async () => {
    const dir = path.join(rw, 'gallery_3080', 'CORE_P0_BENCH', 'cards');
    const t = await files.target(dir, 'P0-092.png', { mkdir: true });
    assert.equal(t.dir, fs.realpathSync(dir));
    assert.equal(t.path, path.join(fs.realpathSync(dir), 'P0-092.png'));
    assert.ok(fs.statSync(dir).isDirectory());
  });

  it('without mkdir a missing folder is still an error (explorer uploads)', async () => {
    await assert.rejects(files.target(path.join(rw, 'nope'), 'a.txt'), /找不到这个文件或文件夹/);
    assert.equal(fs.existsSync(path.join(rw, 'nope')), false);
  });

  it('refuses outside the roots, in a read-only root, and under protected or hidden names', async () => {
    await assert.rejects(files.target(path.join(base, 'outside', 'x'), 'a.txt', { mkdir: true }), /不在允许浏览的范围内/);
    assert.equal(fs.existsSync(path.join(base, 'outside')), false);
    await assert.rejects(files.target(path.join(ro, 'new'), 'a.txt', { mkdir: true }), /只读/);
    assert.equal(fs.existsSync(path.join(ro, 'new')), false);
    await assert.rejects(files.target(path.join(rw, '.ssh', 'x'), 'a.txt', { mkdir: true }), /受保护/);
    assert.equal(fs.existsSync(path.join(rw, '.ssh')), false);
    await assert.rejects(files.target(path.join(dotRoot, '.cache', 'x'), 'a.txt', { mkdir: true }), /受保护/);
    assert.equal(fs.existsSync(path.join(dotRoot, '.cache')), false);
  });

  it('fs-upload passes the mkdir flag of an AmeMesh up-open', async () => {
    const { createFsUpload } = require('../agent/fs-upload');
    const sent = [];
    const up = createFsUpload(files, (m) => sent.push(m));
    await up.handle({ t: 'fs', rid: 'r1', op: 'up-open', path: path.join(rw, 'newdir'), name: 'a.bin', size: 3, mtime: 0, overwrite: true, mkdir: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent[0].ok, true, JSON.stringify(sent[0]));
    await up.handle({ t: 'fs', rid: 'r2', op: 'up-open', path: path.join(rw, 'newdir2'), name: 'a.bin', size: 3, mtime: 0, overwrite: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent[1].ok, false);
    up.handle({ t: 'fs-cancel', rid: 'r1', drop: true });
    await new Promise((r) => setTimeout(r, 50));
  });

  it('a file where a folder should be is refused', async () => {
    fs.writeFileSync(path.join(rw, 'afile'), 'x');
    await assert.rejects(files.target(path.join(rw, 'afile', 'sub'), 'a.txt', { mkdir: true }), /不是文件夹/);
  });
});
