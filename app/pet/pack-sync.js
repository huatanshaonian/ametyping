'use strict';
// Automatic authenticated pet-pack sync from NAS over LAN (preferred) or WAN dashboard URL.
// Reuses existing local AmeTyping Agent credentials (agent.json) + LAN endpoint discovery;
// verifies SHA-256 before atomic extraction so partial downloads never corrupt local packs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { isValidPackId, defaultPacksDir } = require('./pack-loader');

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
  // Prefer LAN 2.5GbE agent HTTP endpoint if discovered by local agent (e.g. http://192.168.114.6:8788)
  try {
    const lanFile = path.join(homeDir, '.ametyping', 'lan-endpoint.json');
    const j = JSON.parse(fs.readFileSync(lanFile, 'utf8'));
    if (j && typeof j.url === 'string') push(wsToHttpBase(j.url));
  } catch {}
  if (creds && creds.server) push(wsToHttpBase(creds.server));
  if (dashboardUrl) push(wsToHttpBase(dashboardUrl));
  return bases;
}

function fetchJson(baseUrl, reqPath, token, timeoutMs = 4500) {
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
      const hdrSha = String(res.headers['x-pack-sha256'] || '').trim().toLowerCase();
      const hash = crypto.createHash('sha256');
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

function chooseInstallRoot({ packsDir = '', homeDir = os.homedir() } = {}) {
  if (packsDir) return packsDir;
  return defaultPacksDir(homeDir);
}

/**
 * Sync a pet pack from NAS into local packs directory.
 * Skips download when local manifest exists and local `.pack-sha256` already matches NAS (unless force=true).
 */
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
  const localSha = (() => { try { return fs.readFileSync(shaFile, 'utf8').trim().toLowerCase(); } catch { return ''; } })();

  // 1) Probe candidate NAS bases (LAN first, then WAN) for pack metadata
  let base = '';
  let meta = null;
  let lastErr = '';
  for (const b of bases) {
    try {
      const m = await fetchJson(b, `/api/agent/pet-pack/meta?id=${encodeURIComponent(packId)}`, creds.token, opts.metaTimeoutMs || 4500);
      if (m && m.ok && m.sha256) {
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

  if (!opts.force && fs.existsSync(manifestPath) && localSha && localSha === String(meta.sha256).toLowerCase()) {
    return { ok: true, updated: false, packDir, sha256: localSha, msg: '本地素材包已是最新版本' };
  }

  // 2) Stream zip to temp file & verify SHA-256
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
    const expectedSha = String(meta.sha256 || dl.headerSha256 || '').toLowerCase();
    if (expectedSha && dl.sha256 !== expectedSha) {
      return { ok: false, msg: `素材包 SHA-256 校验失败（期望 ${expectedSha.slice(0, 10)}，实际 ${dl.sha256.slice(0, 10)}）` };
    }

    // 3) Extract cleanly into installRoot (zip contains top-level <packId>/)
    if (typeof opts.onProgress === 'function') {
      try { opts.onProgress({ stage: 'extracting', pct: 100 }); } catch {}
    }
    await extractZip(tmpZip, installRoot);
    if (!fs.existsSync(manifestPath)) {
      return { ok: false, msg: '解压完成但未找到 manifest.json' };
    }
    fs.writeFileSync(shaFile, dl.sha256 + '\n', 'utf8');
    return { ok: true, updated: true, packDir, bytes: dl.bytes, sha256: dl.sha256, via: base, msg: '素材包同步完成' };
  } catch (e) {
    return { ok: false, msg: `拉取素材包失败：${(e && e.message) || 'unknown'}` };
  } finally {
    try { fs.rmSync(tmpZip, { force: true }); } catch {}
  }
}

module.exports = {
  wsToHttpBase,
  readAgentCreds,
  resolveCandidateBases,
  chooseInstallRoot,
  syncPackFromNas,
};
