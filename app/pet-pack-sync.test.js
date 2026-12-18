'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createPetPackServe } = require('../remote/server/pet-pack-serve');
const { syncPackFromNas, wsToHttpBase } = require('./pet/pack-sync');

describe('pet-pack NAS authenticated serve & auto-sync', () => {
  it('converts ws/wss URLs to http/https bases cleanly', () => {
    assert.equal(wsToHttpBase('wss://win98.huatan.org/agent'), 'https://win98.huatan.org');
    assert.equal(wsToHttpBase('ws://192.168.114.6:8788/agent'), 'http://192.168.114.6:8788');
    assert.equal(wsToHttpBase('not-a-url'), '');
  });

  it('rejects unauthenticated requests, streams valid zip, verifies sha256, extracts, and skips when up-to-date', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-packsync-'));
    try {
      // Build a real tiny zip containing demo-pack/manifest.json
      const srcRoot = path.join(tmp, 'src');
      fs.mkdirSync(path.join(srcRoot, 'demo-pack'), { recursive: true });
      fs.writeFileSync(path.join(srcRoot, 'demo-pack', 'manifest.json'), JSON.stringify({ id: 'demo-pack', name: 'Demo', anims: {} }));
      const dataDir = path.join(tmp, 'nas-data');
      fs.mkdirSync(path.join(dataDir, 'pet-packs'), { recursive: true });
      const zipPath = path.join(dataDir, 'pet-packs', 'demo-pack.zip');
      if (process.platform === 'win32') {
        execFileSync('tar.exe', ['-a', '-cf', zipPath, '-C', srcRoot, 'demo-pack']);
      } else {
        execFileSync('zip', ['-qr', zipPath, 'demo-pack'], { cwd: srcRoot });
      }

      const VALID_TOKEN = 'test-agent-token-xyz';
      const serve = createPetPackServe({
        dataDir,
        authAgent: (req) => (req.headers.authorization === `Bearer ${VALID_TOKEN}` ? { name: 'test-pc' } : null),
      });

      const srv = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (r, code, obj) => { r.writeHead(code, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(obj)); };
        const handled = await serve.handle(req, res, url, '127.0.0.1', json);
        if (!handled) json(res, 404, { error: 'not found' });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${srv.address().port}`;
      try {
        // 1) Wrong token rejected cleanly
        const dstDir = path.join(tmp, 'client-packs');
        const bad = await syncPackFromNas('demo-pack', {
          creds: { token: 'wrong-token', server: base },
          bases: [base],
          packsDir: dstDir,
        });
        assert.equal(bad.ok, false);

        // 2) Valid token downloads, verifies SHA-256, and extracts manifest.json
        const stages = [];
        const ok1 = await syncPackFromNas('demo-pack', {
          creds: { token: VALID_TOKEN, server: base },
          bases: [base],
          packsDir: dstDir,
          onProgress: (p) => stages.push(p.stage),
        });
        assert.equal(ok1.ok, true);
        assert.equal(ok1.updated, true);
        assert.ok(fs.existsSync(path.join(dstDir, 'demo-pack', 'manifest.json')));
        assert.ok(stages.includes('downloading') && stages.includes('extracting'));

        // 3) Second call sees matching .pack-sha256 and skips download
        const ok2 = await syncPackFromNas('demo-pack', {
          creds: { token: VALID_TOKEN, server: base },
          bases: [base],
          packsDir: dstDir,
        });
        assert.equal(ok2.ok, true);
        assert.equal(ok2.updated, false);
      } finally {
        srv.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
