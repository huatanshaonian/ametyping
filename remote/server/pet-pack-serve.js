'use strict';
// Authenticated agent-token streaming endpoints for syncing commercial pet-packs from NAS:
//   GET /api/agent/pet-pack/meta?id=<packId>
//   GET /api/agent/pet-pack/download?id=<packId>
// Packs live under <dataDir>/pet-packs/<packId>.zip (never exposed without valid agent Bearer token).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PACK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function createPetPackServe({ dataDir, authAgent, audit = () => {} }) {
  const dir = path.join(dataDir, 'pet-packs');
  const shaCache = new Map(); // file -> { size, mtimeMs, sha256 }

  function resolveZip(packId) {
    if (!PACK_ID_RE.test(String(packId || ''))) return '';
    const p = path.join(dir, `${packId}.zip`);
    try {
      const st = fs.statSync(p);
      return st.isFile() ? p : '';
    } catch {
      return '';
    }
  }

  function sha256Of(filePath, st) {
    const prev = shaCache.get(filePath);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return Promise.resolve(prev.sha256);
    return new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      const rs = fs.createReadStream(filePath);
      rs.on('data', (c) => h.update(c));
      rs.on('error', reject);
      rs.on('end', () => {
        const sha256 = h.digest('hex');
        shaCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, sha256 });
        resolve(sha256);
      });
    });
  }

  async function handle(req, res, url, ip, json) {
    const p = url.pathname;
    if (req.method !== 'GET' || (p !== '/api/agent/pet-pack/meta' && p !== '/api/agent/pet-pack/download')) {
      return false;
    }
    const agent = authAgent(req, url);
    if (!agent) {
      audit('pet-pack-reject', ip, p);
      json(res, 401, { ok: false, error: 'unauthorized' });
      return true;
    }
    const packId = String(url.searchParams.get('id') || '').trim();
    const zipPath = resolveZip(packId);
    if (!zipPath) {
      json(res, 404, { ok: false, error: 'pack not found', id: packId });
      return true;
    }
    const st = fs.statSync(zipPath);
    const sha256 = await sha256Of(zipPath, st);
    if (p === '/api/agent/pet-pack/meta') {
      json(res, 200, { ok: true, id: packId, size: st.size, sha256, updatedAt: Math.round(st.mtimeMs) });
      return true;
    }
    audit('pet-pack-download', agent.name || ip, `${packId} (${Math.round(st.size / 1048576)}MB)`);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': String(st.size),
      'X-Pack-Sha256': sha256,
      'Cache-Control': 'no-store',
    });
    const rs = fs.createReadStream(zipPath);
    rs.on('error', () => { try { res.destroy(); } catch {} });
    rs.pipe(res);
    return true;
  }

  return { handle };
}

module.exports = { createPetPackServe };
