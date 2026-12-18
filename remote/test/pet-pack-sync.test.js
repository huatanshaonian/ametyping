'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const { createPetPackServe } = require('../server/pet-pack-serve');
const { syncPackFromNas } = require('../../app/pet/pack-sync');

function jsonRes(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

describe('pet-pack incremental sync (server + client)', () => {
  it('enforces auth + path traversal guard, supports cold zip+delta install and file-level incremental updates', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-pet-inc-'));
    const dataDir = path.join(tmp, 'nas-data');
    const packRoot = path.join(dataDir, 'pet-packs', 'demo-pack');
    const clientRoot = path.join(tmp, 'client-packs');
    fs.mkdirSync(path.join(packRoot, 'audio'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'pet-packs', 'secret.txt'), 'TOP_SECRET', 'utf8');
    fs.writeFileSync(path.join(packRoot, 'manifest.json'), JSON.stringify({ id: 'demo-pack', v: 1 }), 'utf8');
    fs.writeFileSync(path.join(packRoot, 'audio', 'a.ogg'), 'OGG_DATA_A_V1', 'utf8');
    fs.writeFileSync(path.join(packRoot, 'audio', 'old.ogg'), 'OLD_TRACK', 'utf8');

    // Create base zip at v1
    const zipPath = path.join(dataDir, 'pet-packs', 'demo-pack.zip');
    execFileSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-a', '-cf', zipPath, '-C', path.join(dataDir, 'pet-packs'), 'demo-pack'], { windowsHide: true });

    // Add a newer delta file + an ignored .bak file directly to unpacked dir AFTER zip creation
    fs.writeFileSync(path.join(packRoot, 'manifest.json.bak-test'), 'IGNORED_BAK', 'utf8');
    fs.mkdirSync(path.join(packRoot, 'audio', 'custom'), { recursive: true });
    fs.writeFileSync(path.join(packRoot, 'audio', 'custom', 'c1.ogg'), 'CUSTOM_VOICE_1', 'utf8');

    const fileRequests = [];
    const serve = createPetPackServe({
      dataDir,
      authAgent: (req) => (req.headers.authorization === 'Bearer SECRET_TOK' ? { name: 'test-pc' } : null),
    });

    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/api/agent/pet-pack/file') fileRequests.push(u.searchParams.get('path'));
      const handled = await serve.handle(req, res, u, '127.0.0.1', jsonRes);
      if (!handled) jsonRes(res, 404, { ok: false });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;

    try {
      // 1) Auth rejected without valid token
      const unauth = await fetch(`${base}/api/agent/pet-pack/index?id=demo-pack`);
      assert.equal(unauth.status, 401);

      // 2) Path traversal & ignored backup files blocked
      for (const bad of ['../secret.txt', '..\\secret.txt', '/etc/passwd', 'manifest.json.bak-test', '.pack-index-sha256']) {
        const r = await fetch(`${base}/api/agent/pet-pack/file?id=demo-pack&path=${encodeURIComponent(bad)}`, {
          headers: { Authorization: 'Bearer SECRET_TOK' },
        });
        assert.equal(r.status, 400, `Expected 400 for ${bad}, got ${r.status}`);
      }

      // 3) Cold install pulls base zip + catches newer c1.ogg delta file!
      fileRequests.length = 0;
      const rCold = await syncPackFromNas('demo-pack', {
        creds: { token: 'SECRET_TOK', server: base },
        bases: [base],
        packsDir: clientRoot,
      });
      assert.equal(rCold.ok, true);
      assert.equal(rCold.updated, true);
      assert.equal(rCold.mode, 'zip+incremental');
      assert.equal(rCold.downloaded, 1);
      assert.deepEqual(fileRequests, ['audio/custom/c1.ogg']);
      assert.equal(fs.readFileSync(path.join(clientRoot, 'demo-pack', 'audio', 'custom', 'c1.ogg'), 'utf8'), 'CUSTOM_VOICE_1');
      assert.equal(fs.existsSync(path.join(clientRoot, 'demo-pack', 'manifest.json.bak-test')), false);

      // 4) Second sync with no changes -> 0 downloads
      fileRequests.length = 0;
      const rSame = await syncPackFromNas('demo-pack', {
        creds: { token: 'SECRET_TOK', server: base },
        bases: [base],
        packsDir: clientRoot,
      });
      assert.equal(rSame.ok, true);
      assert.equal(rSame.updated, false);
      assert.equal(fileRequests.length, 0);

      // 5) Incremental update: modify manifest.json, add c2.ogg, delete old.ogg (do NOT touch a.ogg or c1.ogg!)
      fs.writeFileSync(path.join(packRoot, 'manifest.json'), JSON.stringify({ id: 'demo-pack', v: 2 }), 'utf8');
      fs.writeFileSync(path.join(packRoot, 'audio', 'custom', 'c2.ogg'), 'CUSTOM_VOICE_2', 'utf8');
      fs.unlinkSync(path.join(packRoot, 'audio', 'old.ogg'));

      const rInc = await syncPackFromNas('demo-pack', {
        creds: { token: 'SECRET_TOK', server: base },
        bases: [base],
        packsDir: clientRoot,
      });
      assert.equal(rInc.ok, true);
      assert.equal(rInc.updated, true);
      assert.equal(rInc.mode, 'incremental');
      assert.equal(rInc.downloaded, 2);
      assert.equal(rInc.removed, 1);
      assert.deepEqual([...fileRequests].sort(), ['audio/custom/c2.ogg', 'manifest.json']);
      assert.equal(JSON.parse(fs.readFileSync(path.join(clientRoot, 'demo-pack', 'manifest.json'), 'utf8')).v, 2);
      assert.equal(fs.readFileSync(path.join(clientRoot, 'demo-pack', 'audio', 'custom', 'c2.ogg'), 'utf8'), 'CUSTOM_VOICE_2');
      assert.equal(fs.existsSync(path.join(clientRoot, 'demo-pack', 'audio', 'old.ogg')), false);
    } finally {
      srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
