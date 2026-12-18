'use strict';
// Authenticated agent-token streaming endpoints for syncing commercial pet-packs from NAS:
//   GET /api/agent/pet-pack/meta?id=<packId>
//   GET /api/agent/pet-pack/index?id=<packId>
//   GET /api/agent/pet-pack/file?id=<packId>&path=<relPath>
//   GET /api/agent/pet-pack/download?id=<packId>
// Supports both cold full-zip install (<packId>.zip) and file-level incremental sync (<packId>/).
// Never exposed without a valid agent Bearer token.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PACK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IGNORED_SEGMENTS = new Set(['tts-ab-samples', '.git', '__MACOSX']);

function isIgnoredRelPath(rel) {
  const parts = String(rel || '').split('/');
  for (const seg of parts) {
    if (!seg || IGNORED_SEGMENTS.has(seg)) return true;
    if (seg.startsWith('.pack-') || seg.endsWith('.tmp') || /\.bak(?:[-.]|$)/i.test(seg)) return true;
  }
  return false;
}

function normalizeRelPath(raw) {
  const s = String(raw || '').replace(/\\/g, '/').trim();
  if (!s || s.startsWith('/') || s.includes('\0')) return '';
  const parts = s.split('/');
  for (const p of parts) {
    if (!p || p === '.' || p === '..') return '';
  }
  const clean = parts.join('/');
  return isIgnoredRelPath(clean) ? '' : clean;
}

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

  function resolvePackDir(packId) {
    if (!PACK_ID_RE.test(String(packId || ''))) return '';
    const p = path.join(dir, packId);
    try {
      const st = fs.statSync(p);
      return st.isDirectory() ? p : '';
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

  function walkDirFiles(rootDir) {
    const out = [];
    const stack = [''];
    while (stack.length) {
      const relDir = stack.pop();
      const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
      let entries;
      try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
      catch { continue; }
      for (const ent of entries) {
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (isIgnoredRelPath(rel)) continue;
        const abs = path.join(absDir, ent.name);
        if (ent.isDirectory()) {
          stack.push(rel);
        } else if (ent.isFile()) {
          try {
            const st = fs.statSync(abs);
            out.push({ rel, abs, st });
          } catch {}
        }
      }
    }
    out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    return out;
  }

  async function buildDirIndex(packDir) {
    const list = walkDirFiles(packDir);
    const files = {};
    const indexHash = crypto.createHash('sha256');
    let totalBytes = 0;
    let latestMtimeMs = 0;
    for (const item of list) {
      const sha256 = await sha256Of(item.abs, item.st);
      files[item.rel] = { size: item.st.size, sha256 };
      totalBytes += item.st.size;
      if (item.st.mtimeMs > latestMtimeMs) latestMtimeMs = item.st.mtimeMs;
      indexHash.update(`${item.rel}\t${item.st.size}\t${sha256}\n`);
    }
    return {
      indexSha256: indexHash.digest('hex'),
      totalBytes,
      fileCount: list.length,
      updatedAt: Math.round(latestMtimeMs),
      files,
    };
  }

  async function handle(req, res, url, ip, json) {
    const p = url.pathname;
    if (
      req.method !== 'GET'
      || (p !== '/api/agent/pet-pack/meta'
        && p !== '/api/agent/pet-pack/index'
        && p !== '/api/agent/pet-pack/file'
        && p !== '/api/agent/pet-pack/download')
    ) {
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
    const packDir = resolvePackDir(packId);
    if (!zipPath && !packDir) {
      json(res, 404, { ok: false, error: 'pack not found', id: packId });
      return true;
    }

    if (p === '/api/agent/pet-pack/meta') {
      const zipStat = zipPath ? fs.statSync(zipPath) : null;
      const zipSha256 = zipStat ? await sha256Of(zipPath, zipStat) : '';
      const dirIdx = packDir ? await buildDirIndex(packDir) : null;
      json(res, 200, {
        ok: true,
        id: packId,
        hasZip: Boolean(zipStat),
        hasDir: Boolean(dirIdx),
        size: zipStat ? zipStat.size : (dirIdx ? dirIdx.totalBytes : 0),
        dirBytes: dirIdx ? dirIdx.totalBytes : 0,
        fileCount: dirIdx ? dirIdx.fileCount : 0,
        sha256: zipSha256 || (dirIdx ? dirIdx.indexSha256 : ''),
        zipSha256,
        indexSha256: dirIdx ? dirIdx.indexSha256 : '',
        updatedAt: Math.max(zipStat ? Math.round(zipStat.mtimeMs) : 0, dirIdx ? dirIdx.updatedAt : 0),
      });
      return true;
    }

    if (p === '/api/agent/pet-pack/index') {
      if (!packDir) {
        json(res, 404, { ok: false, error: 'incremental pack dir not found', id: packId });
        return true;
      }
      const dirIdx = await buildDirIndex(packDir);
      json(res, 200, { ok: true, id: packId, ...dirIdx });
      return true;
    }

    if (p === '/api/agent/pet-pack/file') {
      if (!packDir) {
        json(res, 404, { ok: false, error: 'incremental pack dir not found', id: packId });
        return true;
      }
      const rel = normalizeRelPath(url.searchParams.get('path'));
      if (!rel) {
        json(res, 400, { ok: false, error: 'invalid path' });
        return true;
      }
      const rootResolved = path.resolve(packDir);
      const targetResolved = path.resolve(packDir, rel);
      if (targetResolved !== rootResolved && !targetResolved.startsWith(rootResolved + path.sep)) {
        json(res, 403, { ok: false, error: 'forbidden path' });
        return true;
      }
      let st;
      try { st = fs.statSync(targetResolved); } catch { st = null; }
      if (!st || !st.isFile()) {
        json(res, 404, { ok: false, error: 'file not found', path: rel });
        return true;
      }
      const sha256 = await sha256Of(targetResolved, st);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(st.size),
        'X-File-Sha256': sha256,
        'Cache-Control': 'no-store',
      });
      const rs = fs.createReadStream(targetResolved);
      rs.on('error', () => { try { res.destroy(); } catch {} });
      rs.pipe(res);
      return true;
    }

    // Full zip download (cold first install & backward compatibility)
    if (!zipPath) {
      json(res, 404, { ok: false, error: 'zip archive not found', id: packId });
      return true;
    }
    const st = fs.statSync(zipPath);
    const sha256 = await sha256Of(zipPath, st);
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

  return { handle, normalizeRelPath, isIgnoredRelPath };
}

module.exports = { createPetPackServe, normalizeRelPath, isIgnoredRelPath };
