'use strict';
// Automatic authenticated pet-pack sync from NAS over LAN (preferred) or WAN dashboard URL.
// Strategy:
//   - First cold install (no local manifest): fast base zip download + extract, followed by incremental catch-up.
//   - Existing install: file-level SHA-256 diff against /api/agent/pet-pack/index, downloading ONLY changed/new files.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { isValidPackId, defaultPacksDir } = require('./pack-loader');

const IGNORED_SEGMENTS = new Set(['tts-ab-samples', '.git', '__MACOSX']);

function isIgnoredRelPath(rel) {
  const parts = String(rel || '').split('/');
  for (const seg of parts) {
    if (!seg || IGNORED_SEGMENTS.has(seg)) return true;
    if (seg.startsWith('.pack-') || seg.endsWith('.tmp') || /\.bak(?:[-.]|$)/i.test(seg)) return true;
  }
  return false;
}

function isSafeRelPath(rel) {
  const s = String(rel || '').replace(/\\/g, '/').trim();
  if (!s || s.startsWith('/') || s.includes('\0')) return false;
  const parts = s.split('/');
  for (const p of parts) {
    if (!p || p === '.' || p === '..') return false;
  }
  return !isIgnoredRelPath(parts.join('/'));
}

function wsToHttpBase(wsUrl) {
  if (!wsUrl || typeof wsUrl !== 'string') return '';
  try {
    const u = new URL(wsUrl.trim());
    const proto = u.protocol === 'wss:' ? 'https:' : (u.protocol === 'ws:' ? 'http:' : u.protocol);
    if (proto !== 'http:' && proto !== 'https:') return '';
    return `${proto}//${u.host}`;
  } catch {
    return '';
  }
}

function readAgentCreds({ repoRoot = path.resolve(__dirname, '..', '..'), homeDir = os.homedir() } = {}) {
  const candidates = [
    process.env.AME_AGENT_CFG,
    path.join(repoRoot, 'remote', 'agent', 'agent.json'),
    path.join(homeDir, '.ametyping', 'agent.json'),
  ].filter(Boolean);
  for (const f of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && typeof j.token === 'string' && j.token.trim() && typeof j.server === 'string' && j.server.trim()) {
        return { token: j.token.trim(), server: j.server.trim(), file: f };
      }
    } catch {}
  }
  return null;
}

function resolveCandidateBases(creds, { homeDir = os.homedir(), dashboardUrl = '' } = {}) {
  const bases = [];
  const push = (b) => { if (b && !bases.includes(b)) bases.push(b); };
  try {
    const lanFile = path.join(homeDir, '.ametyping', 'lan-endpoint.json');
    const j = JSON.parse(fs.readFileSync(lanFile, 'utf8'));
    if (j && typeof j.url === 'string') push(wsToHttpBase(j.url));
  } catch {}
  if (creds && creds.server) push(wsToHttpBase(creds.server));
  if (dashboardUrl) push(wsToHttpBase(dashboardUrl));
  return bases;
}

function fetchJson(baseUrl, reqPath, token, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      timeout: timeoutMs,
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        try { resolve(JSON.parse(buf || '{}')); }
        catch { reject(new Error('invalid json')); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch {} reject(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}

function downloadStream(baseUrl, reqPath, token, dstPath, { expectedSize = 0, onProgress = null, timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const total = Number(res.headers['content-length']) || expectedSize || 0;
      const hdrSha = String(res.headers['x-pack-sha256'] || res.headers['x-file-sha256'] || '').trim().toLowerCase();
      const hash = crypto.createHash('sha256');
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      const ws = fs.createWriteStream(dstPath);
      let received = 0;
      let lastPct = -1;
      res.on('data', (chunk) => {
        received += chunk.length;
        hash.update(chunk);
        if (typeof onProgress === 'function' && total > 0) {
          const pct = Math.min(99, Math.floor((received / total) * 100));
          if (pct !== lastPct && (pct === 0 || pct - lastPct >= 5 || pct === 99)) {
            lastPct = pct;
            try { onProgress({ pct, received, total }); } catch {}
          }
        }
      });
      res.on('error', (e) => { try { ws.destroy(); } catch {} reject(e); });
      ws.on('error', reject);
      ws.on('finish', () => resolve({ bytes: received, sha256: hash.digest('hex'), headerSha256: hdrSha }));
      res.pipe(ws);
    });
    req.on('timeout', () => { try { req.destroy(); } catch {} reject(new Error('download timeout')); });
    req.on('error', reject);
    req.end();
  });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (c) => h.update(c));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

function listLocalFiles(rootDir) {
  const out = new Map();
  if (!fs.existsSync(rootDir)) return out;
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
      if (ent.isDirectory()) stack.push(rel);
      else if (ent.isFile()) {
        try { out.set(rel, { abs, size: fs.statSync(abs).size }); } catch {}
      }
    }
  }
  return out;
}

function extractZip(zipPath, targetDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(targetDir, { recursive: true });
    if (process.platform === 'win32') {
      execFile('tar.exe', ['-xf', zipPath, '-C', targetDir], { windowsHide: true, timeout: 120000 }, (err, _o, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message || 'tar extract failed')));
        resolve();
      });
    } else {
      execFile('unzip', ['-oq', zipPath, '-d', targetDir], { timeout: 120000 }, (err) => {
        if (!err) return resolve();
        execFile('tar', ['-xf', zipPath, '-C', targetDir], { timeout: 120000 }, (err2, _o, stderr2) => {
          if (err2) return reject(new Error(String(stderr2 || err2.message || 'extract failed')));
          resolve();
        });
      });
    }
  });
}

function fmtSize(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1048576) return `${(b / 1048576).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${b} B`;
}

async function runIncrementalSync({ base, packId, packDir, token, onProgress, concurrency = 6, timeoutMs = 60000 }) {
  const idx = await fetchJson(base, `/api/agent/pet-pack/index?id=${encodeURIComponent(packId)}`, token, 15000);
  if (!idx || !idx.ok || !idx.files || typeof idx.files !== 'object') {
    throw new Error('invalid remote pack index');
  }
  fs.mkdirSync(packDir, { recursive: true });
  const localMap = listLocalFiles(packDir);
  const remoteEntries = Object.entries(idx.files).filter(([rel]) => isSafeRelPath(rel));
  const remoteSet = new Set(remoteEntries.map(([rel]) => rel));

  const toDownload = [];
  for (const [rel, info] of remoteEntries) {
    const loc = localMap.get(rel);
    if (!loc || loc.size !== info.size) {
      toDownload.push({ rel, size: info.size, sha256: String(info.sha256 || '').toLowerCase() });
      continue;
    }
    const localSha = (await sha256File(loc.abs)).toLowerCase();
    if (localSha !== String(info.sha256 || '').toLowerCase()) {
      toDownload.push({ rel, size: info.size, sha256: String(info.sha256 || '').toLowerCase() });
    }
  }
  const toRemove = [];
  for (const [rel, loc] of localMap.entries()) {
    if (!remoteSet.has(rel)) toRemove.push({ rel, abs: loc.abs });
  }

  const totalBytes = toDownload.reduce((s, x) => s + (x.size || 0), 0);
  let doneBytes = 0;
  let doneFiles = 0;
  let cursor = 0;

  if (toDownload.length && typeof onProgress === 'function') {
    try { onProgress({ stage: 'downloading', pct: 0, received: 0, total: totalBytes, doneFiles: 0, fileCount: toDownload.length }); } catch {}
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, toDownload.length)) }, async () => {
    while (cursor < toDownload.length) {
      const item = toDownload[cursor++];
      const dstAbs = path.resolve(packDir, item.rel);
      const rootResolved = path.resolve(packDir);
      if (!dstAbs.startsWith(rootResolved + path.sep)) throw new Error(`unsafe rel path: ${item.rel}`);
      const tmpPath = `${dstAbs}.${process.pid}.${Date.now()}.tmp`;
      try {
        const dl = await downloadStream(
          base,
          `/api/agent/pet-pack/file?id=${encodeURIComponent(packId)}&path=${encodeURIComponent(item.rel)}`,
          token,
          tmpPath,
          { expectedSize: item.size, timeoutMs },
        );
        const expected = item.sha256 || dl.headerSha256;
        if (expected && dl.sha256 !== expected) {
          throw new Error(`SHA-256 mismatch on ${item.rel}`);
        }
        fs.renameSync(tmpPath, dstAbs);
        doneFiles += 1;
        doneBytes += dl.bytes;
        if (typeof onProgress === 'function') {
          const pct = totalBytes > 0 ? Math.min(99, Math.floor((doneBytes / totalBytes) * 100)) : Math.floor((doneFiles / toDownload.length) * 100);
          try { onProgress({ stage: 'downloading', pct, received: doneBytes, total: totalBytes, doneFiles, fileCount: toDownload.length }); } catch {}
        }
      } catch (err) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
        throw err;
      }
    }
  });
  await Promise.all(workers);

  let removed = 0;
  for (const r of toRemove) {
    try { fs.unlinkSync(r.abs); removed += 1; } catch {}
  }

  const idxShaFile = path.join(packDir, '.pack-index-sha256');
  if (idx.indexSha256) {
    try { fs.writeFileSync(idxShaFile, `${String(idx.indexSha256).toLowerCase()}\n`, 'utf8'); } catch {}
  }
  if (typeof onProgress === 'function') {
    try { onProgress({ stage: 'done', pct: 100, received: doneBytes, total: totalBytes, doneFiles, fileCount: toDownload.length }); } catch {}
  }
  return {
    indexSha256: String(idx.indexSha256 || '').toLowerCase(),
    downloaded: toDownload.length,
    removed,
    bytes: doneBytes,
  };
}

function chooseInstallRoot({ packsDir = '', homeDir = os.homedir() } = {}) {
  if (packsDir) return packsDir;
  return defaultPacksDir(homeDir);
}

async function syncPackFromNas(packId, opts = {}) {
  if (!isValidPackId(packId)) return { ok: false, msg: '无效的素材包名称' };
  const creds = opts.creds || readAgentCreds(opts);
  if (!creds || !creds.token) {
    return { ok: false, skipped: true, msg: '本机未配置 agent.json，跳过自动拉取 NAS 素材包' };
  }
  const bases = Array.isArray(opts.bases) && opts.bases.length
    ? opts.bases
    : resolveCandidateBases(creds, opts);
  if (!bases.length) return { ok: false, skipped: true, msg: '未找到可用的 NAS 地址' };

  const installRoot = chooseInstallRoot(opts);
  const packDir = path.join(installRoot, packId);
  const manifestPath = path.join(packDir, 'manifest.json');
  const shaFile = path.join(packDir, '.pack-sha256');
  const idxShaFile = path.join(packDir, '.pack-index-sha256');
  const localSha = (() => { try { return fs.readFileSync(shaFile, 'utf8').trim().toLowerCase(); } catch { return ''; } })();
  const localIdxSha = (() => { try { return fs.readFileSync(idxShaFile, 'utf8').trim().toLowerCase(); } catch { return ''; } })();

  let base = '';
  let meta = null;
  let lastErr = '';
  for (const b of bases) {
    try {
      const m = await fetchJson(b, `/api/agent/pet-pack/meta?id=${encodeURIComponent(packId)}`, creds.token, opts.metaTimeoutMs || 6000);
      if (m && m.ok && (m.sha256 || m.indexSha256)) {
        base = b;
        meta = m;
        break;
      }
    } catch (e) {
      lastErr = (e && e.message) || 'unreachable';
    }
  }
  if (!meta) {
    return { ok: false, msg: `无法从 NAS 获取素材包信息（${lastErr || 'not found'}）` };
  }

  const hasLocal = fs.existsSync(manifestPath);
  const remoteIdxSha = String(meta.indexSha256 || '').toLowerCase();
  const remoteZipSha = String(meta.zipSha256 || meta.sha256 || '').toLowerCase();

  // Fast skip when already up to date
  if (!opts.force && hasLocal) {
    if (meta.hasDir && remoteIdxSha && localIdxSha === remoteIdxSha) {
      return { ok: true, updated: false, mode: 'incremental', packDir, sha256: remoteIdxSha, msg: '本地素材包已是最新版本' };
    }
    if (!meta.hasDir && remoteZipSha && localSha === remoteZipSha) {
      return { ok: true, updated: false, mode: 'zip', packDir, sha256: remoteZipSha, msg: '本地素材包已是最新版本' };
    }
  }

  // Case A: Existing local install + NAS supports file-level incremental sync -> diff & download only changed files!
  if (hasLocal && meta.hasDir) {
    try {
      const inc = await runIncrementalSync({
        base, packId, packDir, token: creds.token, onProgress: opts.onProgress,
        concurrency: opts.concurrency || 6,
      });
      if (inc.downloaded === 0 && inc.removed === 0) {
        return { ok: true, updated: false, mode: 'incremental', packDir, sha256: inc.indexSha256, downloaded: 0, removed: 0, msg: '本地素材包已是最新版本' };
      }
      const parts = [];
      if (inc.downloaded) parts.push(`更新 ${inc.downloaded} 个文件（${fmtSize(inc.bytes)}）`);
      if (inc.removed) parts.push(`清理 ${inc.removed} 个旧文件`);
      return {
        ok: true,
        updated: true,
        mode: 'incremental',
        packDir,
        sha256: inc.indexSha256,
        downloaded: inc.downloaded,
        removed: inc.removed,
        bytes: inc.bytes,
        msg: `素材包增量同步完成：${parts.join('，')}`,
      };
    } catch (e) {
      return { ok: false, msg: `增量同步失败：${(e && e.message) || 'unknown error'}` };
    }
  }

  // Case B: Cold install with no zip on NAS -> pull directory directly
  if (!meta.hasZip && meta.hasDir) {
    try {
      const inc = await runIncrementalSync({
        base, packId, packDir, token: creds.token, onProgress: opts.onProgress,
        concurrency: opts.concurrency || 6,
      });
      return {
        ok: true,
        updated: true,
        mode: 'incremental',
        packDir,
        sha256: inc.indexSha256,
        downloaded: inc.downloaded,
        bytes: inc.bytes,
        msg: `素材包下载完成（${inc.downloaded} 个文件，${fmtSize(inc.bytes)}）`,
      };
    } catch (e) {
      return { ok: false, msg: `同步素材包失败：${(e && e.message) || 'unknown error'}` };
    }
  }

  // Case C: Cold first install via full zip (+ automatic incremental catch-up if NAS dir has newer files!)
  fs.mkdirSync(installRoot, { recursive: true });
  const tmpZip = path.join(installRoot, `.${packId}-${process.pid}-${Date.now()}.zip.tmp`);
  try {
    if (typeof opts.onProgress === 'function') {
      try { opts.onProgress({ stage: 'downloading', pct: 0, received: 0, total: meta.size || 0 }); } catch {}
    }
    const dl = await downloadStream(
      base,
      `/api/agent/pet-pack/download?id=${encodeURIComponent(packId)}`,
      creds.token,
      tmpZip,
      {
        expectedSize: meta.size || 0,
        onProgress: (p) => { if (typeof opts.onProgress === 'function') opts.onProgress({ stage: 'downloading', ...p }); },
        timeoutMs: opts.downloadTimeoutMs || 180000,
      },
    );
    const expectedSha = remoteZipSha || dl.headerSha256;
    if (expectedSha && dl.sha256 !== expectedSha) {
      return { ok: false, msg: `素材包 SHA-256 校验失败（期望 ${expectedSha.slice(0, 10)}，实际 ${dl.sha256.slice(0, 10)}）` };
    }
    if (typeof opts.onProgress === 'function') {
      try { opts.onProgress({ stage: 'extracting', pct: 100 }); } catch {}
    }
    await extractZip(tmpZip, installRoot);
    fs.mkdirSync(packDir, { recursive: true });
    fs.writeFileSync(shaFile, `${dl.sha256}\n`, 'utf8');

    let deltaCount = 0;
    let deltaBytes = 0;
    if (meta.hasDir) {
      const inc = await runIncrementalSync({
        base, packId, packDir, token: creds.token, onProgress: opts.onProgress,
        concurrency: opts.concurrency || 6,
      });
      deltaCount = inc.downloaded;
      deltaBytes = inc.bytes;
    } else if (typeof opts.onProgress === 'function') {
      try { opts.onProgress({ stage: 'done', pct: 100 }); } catch {}
    }
    return {
      ok: true,
      updated: true,
      mode: deltaCount ? 'zip+incremental' : 'zip',
      packDir,
      sha256: remoteIdxSha || dl.sha256,
      bytes: dl.bytes + deltaBytes,
      downloaded: deltaCount,
      msg: deltaCount
        ? `素材包首次安装完成（底包 ${fmtSize(dl.bytes)} + 增量 ${deltaCount} 个文件）`
        : `素材包已从 NAS 同步完成（${fmtSize(dl.bytes)}）`,
    };
  } catch (e) {
    return { ok: false, msg: `同步素材包失败：${(e && e.message) || 'unknown error'}` };
  } finally {
    try { if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip); } catch {}
  }
}

module.exports = {
  wsToHttpBase,
  readAgentCreds,
  resolveCandidateBases,
  syncPackFromNas,
  isSafeRelPath,
};
