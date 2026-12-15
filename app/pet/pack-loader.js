'use strict';
// Main-process local pet pack loader and whitelisted pet-pack:// protocol handler.
// Commercial assets live strictly under ~/.ametyping/pet-packs/<packId>/ (never inside Git).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const SCHEME = 'pet-pack';
const OST_HOST = '__ost__';
const PACK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const AUDIO_EXT_RE = /\.(flac|mp3|wav|ogg|m4a)$/i;
const DEFAULT_SOUNDTRACK_DIR = 'D:\\SteamLibrary\\steamapps\\music\\PUKEY GODDESS SHOT TRICK Soundtrack';

// Official soundtrack grouping & durations (verified from Steam Soundtrack FLAC metadata)
const OST_CATALOG = {
  1:  { group: 'story',  sub: '主题曲',     durMs: 255200 },
  2:  { group: 'story',  sub: '主标题',     durMs: 120000 },
  3:  { group: 'battle', sub: '第一夜对酌', durMs: 96000 },
  4:  { group: 'battle', sub: '第二夜对酌', durMs: 90000 },
  5:  { group: 'battle', sub: '第三夜对酌', durMs: 89600 },
  6:  { group: 'battle', sub: '第四夜对酌', durMs: 82500 },
  7:  { group: 'battle', sub: '第五夜对酌', durMs: 81200 },
  8:  { group: 'bar',    sub: '吧台 · 序夜', durMs: 104700 },
  9:  { group: 'bar',    sub: '吧台 · 渐深', durMs: 104700 },
  10: { group: 'bar',    sub: '吧台 · 微醺', durMs: 104700 },
  11: { group: 'bar',    sub: '吧台 · 暗面', durMs: 89900 },
  12: { group: 'bar',    sub: '画廊与梵之室', durMs: 94900 },
  13: { group: 'bar',    sub: '吧台闲谈',   durMs: 105900 },
  14: { group: 'story',  sub: '凯旋',       durMs: 108600 },
  15: { group: 'bar',    sub: '吧台 · 终幕', durMs: 74700 },
  16: { group: 'story',  sub: '醉意余波',   durMs: 60900 },
  17: { group: 'story',  sub: '幽廊秘闻',   durMs: 141800 },
  18: { group: 'story',  sub: '终局挑战',   durMs: 94800 },
  19: { group: 'story',  sub: '夜谈秘辛',   durMs: 98000 },
  20: { group: 'story',  sub: '深渊前夜',   durMs: 95200 },
  21: { group: 'story',  sub: '终幕余韵',   durMs: 96000 },
  22: { group: 'story',  sub: '真结局尾声', durMs: 139800 },
};

const DEFAULT_D_PACKS_DIR = 'D:\\ametyping-pet-packs';

function defaultPacksDir(homeDir) {
  if (!homeDir && process.env.AME_PET_PACKS_DIR) return process.env.AME_PET_PACKS_DIR;
  if (!homeDir && process.platform === 'win32' && fs.existsSync(DEFAULT_D_PACKS_DIR)) return DEFAULT_D_PACKS_DIR;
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

function resolveSoundtrackFile(ostDir, relPath) {
  if (!ostDir || typeof relPath !== 'string' || !relPath) return null;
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
  const root = path.resolve(ostDir);
  const abs = path.resolve(root, ...segments);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (!AUDIO_EXT_RE.test(abs)) return null;
  return abs;
}

function loadSoundtrack(ostDir = DEFAULT_SOUNDTRACK_DIR) {
  if (!ostDir) return null;
  try {
    if (!fs.existsSync(ostDir) || !fs.statSync(ostDir).isDirectory()) return null;
    // Prefer lossless FLAC -> 320k MP3 -> WAV -> root audio files
    const subOrder = ['flac', 'mp3', 'wav', ''];
    let pickedSub = null;
    let files = [];
    for (const sub of subOrder) {
      const dir = sub ? path.join(ostDir, sub) : ostDir;
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const found = fs.readdirSync(dir)
        .filter((f) => AUDIO_EXT_RE.test(f))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (found.length) {
        pickedSub = sub;
        files = found;
        break;
      }
    }
    if (!files.length) return null;

    const fmtLabel = pickedSub ? pickedSub.toUpperCase() : 'OST';
    const tracks = files.map((fname, idx) => {
      const stem = fname.replace(AUDIO_EXT_RE, '');
      const m = /^(\d+)[_\s-]+(.+)$/.exec(stem);
      const num = m ? parseInt(m[1], 10) : idx + 1;
      const rawTitle = (m ? m[2] : stem).replace(/_/g, ' ').trim();
      const meta = OST_CATALOG[num] || { group: 'story', sub: '', durMs: 0 };
      const rel = pickedSub ? `${pickedSub}/${fname}` : fname;
      return {
        id: `ost_${String(num).padStart(3, '0')}`,
        title: meta.sub ? `${rawTitle} · ${meta.sub}` : rawTitle,
        group: meta.group,
        artist: 'Aiobahn +81',
        url: `${SCHEME}://${OST_HOST}/${rel.split('/').map(encodeURIComponent).join('/')}`,
        durationMs: meta.durMs,
      };
    });
    return {
      id: 'steam-ost',
      label: `OST ${fmtLabel}`,
      format: fmtLabel,
      dir: ostDir,
      tracks,
    };
  } catch {
    return null;
  }
}

function registerProtocol(protocol, net, baseDir = defaultPacksDir(), getOstDir = () => DEFAULT_SOUNDTRACK_DIR) {
  protocol.handle(SCHEME, (req) => {
    try {
      const u = new URL(req.url);
      if (u.protocol !== `${SCHEME}:`) return new Response('Bad scheme', { status: 400 });
      const packId = u.hostname;
      const relPath = u.pathname.replace(/^\/+/, '');
      const abs = packId === OST_HOST
        ? resolveSoundtrackFile(typeof getOstDir === 'function' ? getOstDir() : getOstDir, relPath)
        : resolvePackFile(baseDir, packId, relPath);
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
  OST_HOST,
  DEFAULT_SOUNDTRACK_DIR,
  defaultPacksDir,
  isValidPackId,
  resolvePackFile,
  resolveSoundtrackFile,
  listPacks,
  loadPackManifest,
  loadSoundtrack,
  registerScheme,
  registerProtocol,
};
