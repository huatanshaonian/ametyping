'use strict';
// Main-process local pet pack loader and whitelisted pet-pack:// protocol handler.
// Commercial assets live strictly under ~/.ametyping/pet-packs/<packId>/ (never inside Git).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const SCHEME = 'pet-pack';
const PACK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function defaultPacksDir(homeDir) {
  return path.join(homeDir || os.homedir(), '.ametyping', 'pet-packs');
}

function isValidPackId(packId) {
  return typeof packId === 'string' && PACK_ID_RE.test(packId);
}

/**
 * Safely resolve pet-pack://<packId>/<relPath> strictly inside <baseDir>/<packId>.
 * Returns absolute path string, or null if traversal / invalid characters are detected.
 */
function resolvePackFile(baseDir, packId, relPath) {
  if (!baseDir || !isValidPackId(packId) || typeof relPath !== 'string' || !relPath) return null;
  if (relPath.includes('\0') || relPath.includes('\\')) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null;
  if (/^[a-zA-Z]:/.test(decoded) || decoded.startsWith('/')) return null;

  const segments = decoded.split('/').filter((s) => s.length > 0);
  if (!segments.length || segments.some((s) => s === '.' || s === '..')) return null;

  const packRoot = path.resolve(baseDir, packId);
  const abs = path.resolve(packRoot, ...segments);
  const rel = path.relative(packRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

function listPacks(baseDir = defaultPacksDir()) {
  const out = [];
  try {
    if (!fs.existsSync(baseDir)) return out;
    for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !isValidPackId(ent.name)) continue;
      const manifestPath = path.join(baseDir, ent.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (m && (m.schemaVersion === 1 || m.schemaVersion === 2) && m.anims && typeof m.anims === 'object') {
          out.push({ id: ent.name, name: String(m.name || ent.name), animCount: Object.keys(m.anims).length });
        }
      } catch {}
    }
  } catch {}
  return out;
}

function loadPackManifest(packId, baseDir = defaultPacksDir()) {
  if (!isValidPackId(packId) || packId === 'builtin') return null;
  const manifestPath = resolvePackFile(baseDir, packId, 'manifest.json');
  if (!manifestPath || !fs.existsSync(manifestPath)) return null;
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
    const m = JSON.parse(raw);
    if (!m || (m.schemaVersion !== 1 && m.schemaVersion !== 2) || !m.anims || typeof m.anims !== 'object') return null;
    const canvas = m.canvas && typeof m.canvas === 'object' ? m.canvas : {};
    return {
      ...m,
      id: packId,
      name: String(m.name || packId),
      canvas: {
        width: Number.isFinite(+canvas.width) && +canvas.width >= 120 ? Math.round(+canvas.width) : 320,
        height: Number.isFinite(+canvas.height) && +canvas.height >= 120 ? Math.round(+canvas.height) : 320,
        padTopRatio: Number.isFinite(+canvas.padTopRatio) ? +canvas.padTopRatio : 0.22,
        padSideRatio: Number.isFinite(+canvas.padSideRatio) ? +canvas.padSideRatio : 0.15,
      },
    };
  } catch {
    return null;
  }
}

function registerScheme(protocol) {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        stream: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
}

function registerProtocol(protocol, net, baseDir = defaultPacksDir()) {
  protocol.handle(SCHEME, (req) => {
    try {
      const u = new URL(req.url);
      if (u.protocol !== `${SCHEME}:`) return new Response('Bad scheme', { status: 400 });
      const packId = u.hostname;
      const relPath = u.pathname.replace(/^\/+/, '');
      const abs = resolvePackFile(baseDir, packId, relPath);
      if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return new Response('Not found', { status: 404 });
      }
      const headers = {};
      const range = req.headers.get('range');
      if (range) headers.range = range;
      return net.fetch(pathToFileURL(abs).toString(), { method: req.method, headers });
    } catch {
      return new Response('Invalid request', { status: 400 });
    }
  });
}

module.exports = {
  SCHEME,
  defaultPacksDir,
  isValidPackId,
  resolvePackFile,
  listPacks,
  loadPackManifest,
  registerScheme,
  registerProtocol,
};
