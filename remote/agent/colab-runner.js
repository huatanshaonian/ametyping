// Pure deterministic Google Colab CLI runner (zero LLM tokens).
// Supports CCU usage probing, quota-floor guard, smart GPU provisioning with
// classified backoff retry & fallback (H100 -> A100 -> G4 -> L4 -> T4),
// GPU allocation success-rate telemetry, safe same-batch session reuse,
// detached VM execution with short-poll reconnect resilience across proxy drops,
// full stdout persistence (job.log), periodic incremental & unconditional final
// artifact downloads (+ _INCOMPLETE.json on non-zero/timeout), host OOM/RAM telemetry,
// full-lifecycle heartbeat callbacks, and guaranteed billing stop-loss (`colab stop`).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const child_process = require('child_process');
const {
  DEFAULT_DOWNLOAD_CHUNK_BYTES,
  DEFAULT_POLL_LOG_CHUNK_BYTES,
  normalizeRemotePath,
  isOomExitCode,
  isSessionGoneError,
  buildExecWrapperScript,
  parseExecMarkers,
  buildDetachedLaunchScript,
  buildDetachedPollScript,
  parseLaunchMarker,
  parsePollMarker,
} = require('./colab-scripts');
const {
  resolveGdriveConfig,
  buildRemoteSpoolPath,
  buildRemoteGdrivePushScript,
  parseGdrivePushMarker,
  pullFromGdrive,
} = require('./colab-gdrive');

const DEFAULT_FALLBACK_GPUS = ['L4', 'T4'];
const DEFAULT_MAX_DURATION_MIN = 120;
const DEFAULT_MIN_BALANCE_CCU = 15;
const DEFAULT_HEARTBEAT_MS = 60000;
const DEFAULT_ACQUIRE_WAIT_SEC = 30;
const MAX_ACQUIRE_WAIT_SEC = 300;
const MAX_ACQUIRE_RETRIES = 3000;
const COLAB_NEW_TIMEOUT_MS = 150000;
const COLAB_CLI_REQUEST_TIMEOUT_SEC = '120';
const DEFAULT_UPLOAD_CHUNK_BYTES = 6 * 1024 * 1024;
const DEFAULT_DOWNLOAD_CONCURRENCY = 3;
const TRANSFER_MAX_RETRIES = 3;
const TRANSFER_RETRY_DELAY_MS = 3000;
const STOP_MAX_RETRIES = 3;
const STOP_RETRY_DELAY_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 45000;
const DEFAULT_STABLE_POLL_INTERVAL_MS = 120000;
const DEFAULT_STABLE_POLL_AFTER_MS = 120000;
const DEFAULT_IDLE_WARN_MIN = 5;
const DEFAULT_POLL_TIMEOUT_MS = 90000;
const DEFAULT_POLL_RETRY_DELAY_MS = 15000;
const DEFAULT_MAX_POLL_DISCONNECT_MS = 15 * 60 * 1000;
const DEFAULT_SYNC_INTERVAL_MS = 2 * 60 * 1000;
const LAUNCH_MAX_RETRIES = 3;
const LAUNCH_TIMEOUT_MS = 120000;

function cleanStr(v, max = 300) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function buildColabEnv(extraEnv = {}, proxyUrl = '') {
  const proxy = cleanStr(proxyUrl || process.env.COLAB_PROXY || '', 300);
  const out = { ...(extraEnv || {}) };
  if (proxy) {
    out.HTTP_PROXY = proxy;
    out.HTTPS_PROXY = proxy;
    out.http_proxy = proxy;
    out.https_proxy = proxy;
  }
  return out;
}

function parseControlFallbackProxies(input, primaryProxy = '') {
  const raw = input !== undefined && input !== null
    ? input
    : (process.env.COLAB_CONTROL_FALLBACK_PROXIES || '');
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[\s,;]+/);
  const primary = cleanStr(primaryProxy || process.env.COLAB_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '', 300);
  const out = [];
  for (const item of list) {
    const p = cleanStr(String(item || ''), 300);
    if (!p || p === primary || out.includes(p)) continue;
    out.push(p);
  }
  return out;
}

function formatProxyHost(proxyUrl) {
  try {
    const u = new URL(proxyUrl);
    return u.host || proxyUrl;
  } catch {
    return cleanStr(proxyUrl, 60);
  }
}

function findColabBin({
  env = process.env,
  homedir = os.homedir(),
  existsSync = fs.existsSync,
  platform = process.platform,
} = {}) {
  const names = platform === 'win32' ? ['colab.exe', 'colab.cmd', 'colab.bat', 'colab'] : ['colab'];
  const candidates = [];

  if (homedir) {
    for (const n of names) {
      candidates.push(path.join(homedir, '.local', 'bin', n));
    }
  }

  const pathVar = (env && (env.PATH || env.Path || env.path)) || '';
  const sep = platform === 'win32' ? ';' : ':';
  for (const dir of String(pathVar).split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const n of names) {
      candidates.push(path.join(trimmed, n));
    }
  }

  const seen = new Set();
  for (const p of candidates) {
    if (seen.has(p)) continue;
    seen.add(p);
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return null;
}

function stripUpdateBanner(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*\[colab\]\s*(?:A new version of Colab CLI|Run 'colab update'|To silence this check)/i.test(line))
    .join('\n')
    .trim();
}

function parseColabUsage(stdout, now = () => Date.now()) {
  const raw = stripUpdateBanner(stdout);
  const at = now();
  if (!raw) {
    return {
      available: false,
      balanceCcu: null,
      burnRatePerHour: null,
      activeRuntimes: 0,
      raw: '',
      at,
    };
  }

  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const obj = JSON.parse(raw);
      const bal = obj.balanceCcu ?? obj.balance ?? obj.computeUnitsBalance ?? obj.currentBalance ?? obj.ccu;
      const rate = obj.burnRatePerHour ?? obj.burnRate ?? obj.consumptionRate ?? obj.consumptionRateHourly ?? obj.rate;
      const active = obj.activeRuntimes ?? obj.runtimes ?? obj.activeSessions ?? obj.assignmentsCount ?? 0;
      const balanceCcu = Number.isFinite(Number(bal)) ? Number(bal) : null;
      const burnRatePerHour = Number.isFinite(Number(rate)) ? Number(rate) : null;
      const activeRuntimes = Number.isFinite(Number(active)) ? Math.max(0, Math.trunc(Number(active))) : 0;
      return {
        available: balanceCcu !== null,
        balanceCcu,
        burnRatePerHour,
        activeRuntimes,
        raw: raw.slice(0, 1000),
        at,
      };
    } catch {}
  }

  const balMatch =
    /(?:current\s+balance|compute\s+units?\s+balance|ccu\s+balance|remaining(?:\s+ccu|\s+units?)?|balance|余额)[^\d.-]*(-?\d+(?:\.\d+)?)/i.exec(raw) ||
    /(-?\d+(?:\.\d+)?)\s*(?:compute\s+units?|ccu)\b/i.exec(raw);

  const rateMatch =
    /(?:consumption\s+rate|burn\s+rate|usage\s+rate|rate|消耗率)[^\d.-]*(\d+(?:\.\d+)?)/i.exec(raw) ||
    /(\d+(?:\.\d+)?)\s*(?:ccu\s*)?\/\s*(?:h|hr|hour)\b/i.exec(raw);

  const activeMatch =
    /(?:active\s+(?:runtimes?|sessions?|assignments?)|running\s+runtimes?|runtimes?|活动运行时)[^\d]*(\d+)/i.exec(raw);

  const balanceCcu = balMatch && Number.isFinite(Number(balMatch[1])) ? Number(balMatch[1]) : null;
  const burnRatePerHour = rateMatch && Number.isFinite(Number(rateMatch[1])) ? Number(rateMatch[1]) : null;
  const activeRuntimes = activeMatch && Number.isFinite(Number(activeMatch[1]))
    ? Math.max(0, Math.trunc(Number(activeMatch[1])))
    : 0;

  return {
    available: balanceCcu !== null,
    balanceCcu,
    burnRatePerHour,
    activeRuntimes,
    raw: raw.slice(0, 1000),
    at,
  };
}

function parseSessionId(stdout) {
  const raw = stripUpdateBanner(stdout);
  if (!raw) return '';
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const obj = JSON.parse(raw);
      const id = obj.sessionId || obj.runtimeId || obj.session || obj.id || obj.name || '';
      if (typeof id === 'string' && id.trim()) return id.trim().slice(0, 120);
    } catch {}
  }
  const m = /(?:creating\s+session\s+['"]?([A-Za-z0-9._:/-]{2,120})['"]?|(?:session(?:\s+id)?|runtime(?:\s+id)?|id)\s*[:=]\s*['"]?([A-Za-z0-9._:/-]{2,120})['"]?)/i.exec(raw);
  if (m) return m[1] || m[2] || '';
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('[colab]'));
  if (lines.length === 1 && /^[A-Za-z0-9._:/-]{2,120}$/.test(lines[0])) {
    return lines[0];
  }
  return '';
}

function buildSessionName(jobId = '', nonce = '') {
  const suffix = (nonce || crypto.randomBytes(3).toString('hex')).replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || '000000';
  const base = String(jobId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return base ? `ame_${base}_${suffix}` : `ame_${suffix}`;
}

function classifyProvisionError(errText) {
  const s = String(errText || '');
  if (/not have quota or entitlement|backend rejected accelerator|invalid\s+--gpu|unsupported.*accelerator|\b400\b.*bad\s*request/i.test(s)) {
    return 'entitlement';
  }
  if (/too many requests|\b429\b|rate\s*limit|usage\s+limits?\s+reached|cannot\s+currently\s+connect\s+to\s+a\s+gpu\s+due\s+to\s+usage\s+limits|cooldown|["']?outcome["']?\s*[:=]\s*5\b|denylist|suspected\s+abusive|abusive\s+activity/i.test(s)) {
    return 'cooldown';
  }
  return 'capacity';
}

function computeAcquireBackoffMs(roundIndex, baseWaitSec, rng = Math.random) {
  const base = Number.isFinite(Number(baseWaitSec)) && Number(baseWaitSec) > 0
    ? Math.min(MAX_ACQUIRE_WAIT_SEC, Math.max(1, Number(baseWaitSec)))
    : DEFAULT_ACQUIRE_WAIT_SEC;
  const r = typeof rng === 'function' ? Number(rng()) : 0.5;
  const jitter = 0.85 + Math.min(1, Math.max(0, Number.isFinite(r) ? r : 0.5)) * 0.3;
  return Math.max(500, Math.round(base * jitter * 1000));
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener('abort', done); } catch {}
      }
      resolve();
    };
    // Keep the timer ref'd: inside standalone cloud-job-runner.js processes this sleep
    // may be the only active handle during acquire backoff, so unref() would let Node
    // silently exit(0) before waking up. Abort clears the timer immediately via done().
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

function normalizeUploadSpec(spec) {
  const raw = cleanStr(String(spec || ''), 1000);
  if (!raw) return null;
  let localPath = raw;
  let remotePath = '';

  let splitIdx = -1;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== ':') continue;
    if (i === 1 && /^[A-Za-z]$/.test(raw[0]) && (raw[2] === '\\' || raw[2] === '/')) continue;
    splitIdx = i;
    break;
  }
  if (splitIdx > 0) {
    localPath = raw.slice(0, splitIdx).trim();
    remotePath = raw.slice(splitIdx + 1).trim();
  }
  if (!localPath) return null;
  const baseName = path.basename(localPath.replace(/[\\/]+$/, '')) || 'upload.bin';
  if (!remotePath) {
    remotePath = `/content/${baseName}`;
  } else if (!remotePath.startsWith('/')) {
    remotePath = `/content/${remotePath.replace(/^\/+/, '')}`;
  }
  return { localPath, remotePath, baseName };
}

function defaultExecFn(bin, args, opts = {}) {
  return new Promise((resolve) => {
    const cwd = (typeof opts.cwd === 'string' && opts.cwd.trim() && fs.existsSync(opts.cwd.trim()))
      ? opts.cwd.trim()
      : undefined;
    const mergedEnv = opts.env ? { ...process.env, ...opts.env } : process.env;
    const maxStdout = Number.isFinite(Number(opts.maxStdoutBytes)) && Number(opts.maxStdoutBytes) > 0
      ? Math.trunc(Number(opts.maxStdoutBytes))
      : 32000;
    const child = child_process.spawn(bin, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: mergedEnv,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let timedOut = false;

    const killChild = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          child_process.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          child.kill('SIGTERM');
          const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000);
          if (t.unref) t.unref();
        }
      } catch {}
    };

    const onAbort = () => killChild();

    if (opts.signal) {
      if (opts.signal.aborted) killChild();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, opts.timeoutMs);
      if (timer.unref) timer.unref();
    }

    const done = (code, errMsg = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (opts.signal) {
        try { opts.signal.removeEventListener('abort', onAbort); } catch {}
      }
      const exitCode = code !== null && code !== undefined ? Number(code) : 1;
      const finalErr = errMsg || (timedOut ? `timeout after ${opts.timeoutMs}ms` : '');
      resolve({
        ok: exitCode === 0 && !finalErr,
        code: timedOut ? 124 : exitCode,
        timedOut,
        stdout,
        stderr: finalErr ? (stderr ? `${stderr}\n${finalErr}` : finalErr) : stderr,
      });
    };

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        stdout = (stdout + s).slice(-maxStdout);
        if (typeof opts.onOutput === 'function') opts.onOutput(s);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        stderr = (stderr + s).slice(-16000);
        if (typeof opts.onOutput === 'function') opts.onOutput(s);
      });
    }
    child.on('close', (code) => done(code));
    child.on('error', (err) => done(1, err && err.message ? err.message : 'spawn failed'));
  });
}

function isTransientNetError(text) {
  return /408\s+client\s+error|request\s+timeout|connection\s+aborted|connection\s+was\s+lost|connectionreseterror|connection\s+reset|econnreset|etimedout|timed\s*out|temporarily\s+unavailable|remote\s+end\s+closed|ssl.*eof|sslerror|proxyerror|newconnectionerror|httpsconnectionpool|httpconnectionpool|max\s+retries\s+exceeded|tunnel\s+connection\s+failed|failed\s+to\s+establish\s+a\s+new\s+connection|bad\s+gateway|502|503|504|\beof\b/i.test(String(text || ''));
}

function isSessionAlreadyGone(text) {
  return /not\s+found|no\s+such\s+session|does\s+not\s+exist|already\s+stopped|no\s+active\s+session/i.test(String(text || ''));
}

function resolveUploadTmpDir() {
  if (process.platform !== 'win32') {
    try {
      if (fs.existsSync('/var/tmp')) {
        const dir = path.join('/var/tmp', 'ame-colab-tmp');
        fs.mkdirSync(dir, { recursive: true });
        return dir;
      }
    } catch {}
  }
  return os.tmpdir();
}

function safeRmdirIfEmpty(dirPath) {
  if (!dirPath) return;
  try { fs.rmdirSync(dirPath); } catch {}
}

function splitFileToTempChunks(filePath, chunkBytes, prefix, tmpDir = resolveUploadTmpDir()) {
  const stat = fs.statSync(filePath);
  fs.mkdirSync(tmpDir, { recursive: true });
  const fd = fs.openSync(filePath, 'r');
  const parts = [];
  try {
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, stat.size));
    let offset = 0;
    let idx = 0;
    while (offset < stat.size) {
      const toRead = Math.min(chunkBytes, stat.size - offset);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const partPath = path.join(tmpDir, `${prefix}-${String(idx).padStart(3, '0')}.part`);
      fs.writeFileSync(partPath, buf.subarray(0, bytesRead));
      parts.push(partPath);
      offset += bytesRead;
      idx++;
    }
  } finally {
    fs.closeSync(fd);
  }
  return parts;
}

function concatFilesToTarget(partPaths, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const outFd = fs.openSync(targetPath, 'w');
  try {
    for (const p of partPaths) {
      const data = fs.readFileSync(p);
      fs.writeSync(outFd, data, 0, data.length);
    }
  } finally {
    fs.closeSync(outFd);
  }
}

function sessionFlagArgs(sessionId) {
  return sessionId ? ['--session', sessionId] : [];
}

async function stopColabSession(sessionId, opts = {}) {
  const sid = cleanStr(sessionId, 120);
  if (!sid) return { stopped: false, stopError: '' };
  const bin = opts.bin || (opts.execFn ? 'colab' : findColabBin(opts));
  if (!bin) return { stopped: false, stopError: '未检测到 colab CLI' };
  const run = typeof opts.execFn === 'function' ? opts.execFn : defaultExecFn;
  const doSleep = typeof opts.sleepFn === 'function' ? opts.sleepFn : sleepWithSignal;
  const stopDelayMs = Number.isFinite(Number(opts.stopRetryDelayMs)) && Number(opts.stopRetryDelayMs) >= 0
    ? Number(opts.stopRetryDelayMs)
    : STOP_RETRY_DELAY_MS;
  const primaryProxy = opts.proxy || '';
  const fallbacks = parseControlFallbackProxies(opts.controlFallbackProxies, primaryProxy);
  const proxyChain = [primaryProxy, ...fallbacks];

  let lastStopErr = '';
  for (let attempt = 1; attempt <= STOP_MAX_RETRIES; attempt++) {
    for (let pi = 0; pi < proxyChain.length; pi++) {
      const env = buildColabEnv({}, proxyChain[pi]);
      try {
        const stopRes = await run(bin, ['stop', ...sessionFlagArgs(sid)], { timeoutMs: 30000, env });
        const stopCode = stopRes && typeof stopRes.code === 'number' ? stopRes.code : (stopRes && stopRes.ok ? 0 : 1);
        if (stopCode === 0) return { stopped: true, stopError: '' };
        lastStopErr = cleanStr(stripUpdateBanner((stopRes && (stopRes.stderr || stopRes.stdout)) || `colab stop exit ${stopCode}`), 180);
        if (isSessionAlreadyGone(lastStopErr)) {
          return { stopped: false, stopError: lastStopErr };
        }
      } catch (e) {
        lastStopErr = cleanStr((e && e.message) || 'colab stop 异常', 180);
      }
    }
    if (attempt < STOP_MAX_RETRIES && stopDelayMs > 0) {
      await doSleep(stopDelayMs);
    }
  }
  return { stopped: false, stopError: lastStopErr };
}

async function probeColabUsage(execFn = null, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const bin = opts.bin || (execFn ? 'colab' : findColabBin(opts));
  if (!bin) {
    return {
      available: false,
      balanceCcu: null,
      burnRatePerHour: null,
      activeRuntimes: 0,
      error: '未检测到 colab CLI',
      raw: '',
      at: now(),
    };
  }
  const run = typeof execFn === 'function' ? execFn : defaultExecFn;
  const doSleep = typeof opts.sleepFn === 'function' ? opts.sleepFn : sleepWithSignal;
  const maxAttempts = Number.isFinite(Number(opts.retries)) ? Math.max(1, Math.trunc(Number(opts.retries)) + 1) : 3;
  const retryDelayMs = Number.isFinite(Number(opts.retryDelayMs)) ? Math.max(0, Number(opts.retryDelayMs)) : 1500;
  const primaryProxy = opts.proxy || '';
  const fallbacks = parseControlFallbackProxies(opts.controlFallbackProxies, primaryProxy);
  const proxyChain = [primaryProxy, ...fallbacks];

  let lastResult = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let transient = false;
    for (let pi = 0; pi < proxyChain.length; pi++) {
      if (opts.signal && opts.signal.aborted) break;
      const env = buildColabEnv({}, proxyChain[pi]);
      try {
        const res = await run(bin, ['usage'], { timeoutMs: opts.timeoutMs || 20000, env, signal: opts.signal });
        const code = res && typeof res.code === 'number' ? res.code : (res && res.ok ? 0 : 1);
        const stdout = (res && res.stdout) || '';
        const stderr = (res && res.stderr) || '';
        if (code === 0) {
          const parsed = parseColabUsage(stdout, now);
          if (parsed.available) return parsed;
          const combined = stripUpdateBanner(`${stderr}\n${stdout}`);
          lastResult = {
            ...parsed,
            error: cleanStr(combined || '无法解析 colab usage 的 CCU 余额', 200),
          };
          if (isTransientNetError(combined)) {
            transient = true;
            continue;
          }
          return lastResult;
        }
        const errText = cleanStr(stripUpdateBanner(stderr || stdout) || `colab usage exit ${code}`, 200);
        lastResult = {
          available: false,
          balanceCcu: null,
          burnRatePerHour: null,
          activeRuntimes: 0,
          error: errText,
          raw: cleanStr(stripUpdateBanner(stdout || stderr), 1000),
          at: now(),
        };
        if (isTransientNetError(errText)) {
          transient = true;
          continue;
        }
        return lastResult;
      } catch (e) {
        const errText = cleanStr((e && e.message) || 'colab usage 调用异常', 200);
        lastResult = {
          available: false,
          balanceCcu: null,
          burnRatePerHour: null,
          activeRuntimes: 0,
          error: errText,
          raw: '',
          at: now(),
        };
        if (isTransientNetError(errText)) {
          transient = true;
          continue;
        }
        return lastResult;
      }
    }
    if (attempt < maxAttempts && transient && !(opts.signal && opts.signal.aborted)) {
      await doSleep(retryDelayMs, opts.signal);
      continue;
    }
    return lastResult;
  }
  return lastResult;
}

function normalizeGpuList(gpu, fallbackGpus) {
  const list = [];
  const raw = [gpu || 'A100', ...(Array.isArray(fallbackGpus) ? fallbackGpus : DEFAULT_FALLBACK_GPUS)];
  for (const item of raw) {
    const g = cleanStr(String(item || ''), 24).toUpperCase();
    if (g && !list.includes(g)) list.push(g);
  }
  return list.length ? list : ['A100', 'L4', 'T4'];
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

function tarCreateDir(srcDir, archivePath) {
  const res = child_process.spawnSync('tar', ['-czf', archivePath, '-C', srcDir, '.'], {
    windowsHide: true,
    encoding: 'utf8',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(cleanStr(res.stderr || res.stdout || `tar exit ${res.status}`, 200));
  }
}

function isGzipFile(filePath) {
  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.allocUnsafe(2);
    const n = fs.readSync(fd, hdr, 0, 2, 0);
    return n === 2 && hdr[0] === 0x1f && hdr[1] === 0x8b;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function tarExtractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const flags = isGzipFile(archivePath) ? ['-xzf', archivePath, '-C', destDir] : ['-xf', archivePath, '-C', destDir];
  const res = child_process.spawnSync('tar', flags, {
    windowsHide: true,
    encoding: 'utf8',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(cleanStr(res.stderr || res.stdout || `tar extract exit ${res.status}`, 200));
  }
}

function resolveLogDir(outputDir) {
  const dlLocal = cleanStr(outputDir, 1000);
  if (!dlLocal) return '';
  try {
    if (fs.existsSync(dlLocal) && fs.statSync(dlLocal).isDirectory()) return dlLocal;
  } catch {}
  if (dlLocal.endsWith('/') || dlLocal.endsWith('\\') || !path.extname(dlLocal)) return dlLocal;
  return path.dirname(dlLocal);
}

function formatOomMessage({ exitCode, memTotalMiB, peakHostMemMiB, peakProcRssMiB, oomKillCount }) {
  const parts = [];
  if (peakHostMemMiB > 0 && memTotalMiB > 0) {
    parts.push(`主机峰值 ${(peakHostMemMiB / 1024).toFixed(1)}/${(memTotalMiB / 1024).toFixed(1)} GiB`);
  } else if (peakHostMemMiB > 0) {
    parts.push(`主机峰值 ${(peakHostMemMiB / 1024).toFixed(1)} GiB`);
  }
  if (peakProcRssMiB > 0) {
    parts.push(`进程 RSS 峰值 ${(peakProcRssMiB / 1024).toFixed(1)} GiB`);
  }
  if (oomKillCount > 0) {
    parts.push(`cgroup oom_kill=${oomKillCount}`);
  }
  const detail = parts.length ? `，${parts.join('，')}` : '';
  return `疑似主机内存溢出（OOM / SIGKILL，退出码 ${exitCode}${detail}）；标准 T4 机型主机内存仅约 12.7 GB，大作业请启用 colabHighMem: true（约 51 GB）`;
}

function normalizeAbortReason(signal) {
  const r = signal && signal.reason;
  if (typeof r === 'string' && r.trim()) return r.trim();
  return 'cancelled';
}

function describeAbortError(abortReason, stage = 'running', hasSession = true) {
  if (abortReason === 'idle-timeout') {
    return 'Colab 作业连续空跑（GPU/CPU/日志无活动）且 10 分钟未收到保留信号，已自动中止并释放运行时';
  }
  if (abortReason === 'agent-shutdown') {
    if (stage === 'acquiring') {
      return hasSession
        ? '作业在申请 Colab 运行时期间因网关 Agent 关停/重启被中止并释放运行时'
        : '作业在申请 Colab 运行时前因网关 Agent 关停/重启被中止';
    }
    return 'Colab 作业因网关 Agent 关停/重启被中止并释放运行时';
  }
  if (abortReason.startsWith('terminated:')) {
    const sig = abortReason.slice('terminated:'.length) || 'SIGTERM';
    if (stage === 'acquiring') {
      return hasSession
        ? `作业在申请 Colab 运行时期间收到外部终止信号（${sig}），已中止并释放运行时`
        : `作业在申请 Colab 运行时前收到外部终止信号（${sig}），已中止`;
    }
    return `Colab 作业托管进程收到外部终止信号（${sig}），已中止并释放运行时`;
  }
  if (stage === 'acquiring') {
    return hasSession
      ? '作业在申请 Colab 运行时期间已被取消并释放运行时'
      : '作业在申请 Colab 运行时前已被取消';
  }
  return 'Colab 作业已被手动中止并释放运行时';
}

async function runColabJob({
  jobId = '',
  gpu = 'A100',
  fallbackGpus = DEFAULT_FALLBACK_GPUS,
  highMem = false,
  acquireRetries = 0,
  acquireWaitSec = DEFAULT_ACQUIRE_WAIT_SEC,
  acquireTimeoutMin = 0,
  reuseSessionId = '',
  reuseGpu = '',
  keepSessionOnSuccess = false,
  reuseSession = false,
  command = '',
  cwd = '',
  uploadPaths = [],
  downloadPath = '',
  outputDir = '',
  uploadChunkBytes = DEFAULT_UPLOAD_CHUNK_BYTES,
  downloadChunkBytes = DEFAULT_DOWNLOAD_CHUNK_BYTES,
  downloadConcurrency = DEFAULT_DOWNLOAD_CONCURRENCY,
  gdriveEnabled = undefined,
  gdriveConfigPath = '',
  gdriveRcloneBin = '',
  maxDurationMin = DEFAULT_MAX_DURATION_MIN,
  minBalanceCcu = DEFAULT_MIN_BALANCE_CCU,
  onHeartbeat = null,
  onAcquireEvent = null,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS,
  pollIntervalMs = undefined,
  stablePollIntervalMs = undefined,
  stablePollAfterMs = DEFAULT_STABLE_POLL_AFTER_MS,
  idleWarnMin = DEFAULT_IDLE_WARN_MIN,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  pollRetryDelayMs = DEFAULT_POLL_RETRY_DELAY_MS,
  maxPollDisconnectMs = DEFAULT_MAX_POLL_DISCONNECT_MS,
  maxPollErrors = 0,
  syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
  stopRetryDelayMs = STOP_RETRY_DELAY_MS,
  proxy = '',
  controlFallbackProxies = undefined,
  signal = null,
  execFn = null,
  sleepFn = null,
  rng = Math.random,
  nonce = '',
  bin = null,
  now = () => Date.now(),
} = {}) {
  const startMs = now();
  const rawCmd = typeof command === 'string' ? command.trim() : '';
  if (rawCmd.length > 32768) {
    return { ok: false, exitCode: 1, durationMs: 0, error: `command 长度超过上限（当前 ${rawCmd.length} / 上限 32768 字符），拒绝静默截断`, tail: '' };
  }
  const cmdStr = rawCmd;
  if (!cmdStr) {
    return {
      ok: false,
      exitCode: 1,
      error: '缺少要执行的命令（command）',
      durationMs: 0,
      tail: '',
      stopped: false,
    };
  }

  const colabBin = bin || (execFn ? 'colab' : findColabBin());
  if (!colabBin) {
    return {
      ok: false,
      exitCode: 1,
      error: '本机未安装 colab CLI，无法执行 Google Colab 作业',
      durationMs: Math.max(0, now() - startMs),
      tail: '',
      stopped: false,
    };
  }

  const run = typeof execFn === 'function' ? execFn : defaultExecFn;
  const doSleep = typeof sleepFn === 'function' ? sleepFn : sleepWithSignal;
  const floorCcu = Number.isFinite(Number(minBalanceCcu)) ? Math.max(0, Number(minBalanceCcu)) : DEFAULT_MIN_BALANCE_CCU;
  const maxDurMin = Number.isFinite(Number(maxDurationMin)) && Number(maxDurationMin) > 0
    ? Number(maxDurationMin)
    : DEFAULT_MAX_DURATION_MIN;
  const maxRetries = Number.isFinite(Number(acquireRetries)) && Number(acquireRetries) > 0
    ? Math.min(MAX_ACQUIRE_RETRIES, Math.trunc(Number(acquireRetries)))
    : 0;
  const acqTimeoutMs = Number.isFinite(Number(acquireTimeoutMin)) && Number(acquireTimeoutMin) > 0
    ? Math.round(Number(acquireTimeoutMin) * 60 * 1000)
    : 0;
  const hasExplicitPoll = pollIntervalMs !== undefined && pollIntervalMs !== null && Number.isFinite(Number(pollIntervalMs)) && Number(pollIntervalMs) >= 0;
  const pollMs = hasExplicitPoll ? Number(pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS;
  const stablePollMs = stablePollIntervalMs !== undefined && stablePollIntervalMs !== null && Number.isFinite(Number(stablePollIntervalMs)) && Number(stablePollIntervalMs) >= 0
    ? Number(stablePollIntervalMs)
    : (hasExplicitPoll ? pollMs : DEFAULT_STABLE_POLL_INTERVAL_MS);
  const stableAfterMs = Number.isFinite(Number(stablePollAfterMs)) && Number(stablePollAfterMs) >= 0
    ? Number(stablePollAfterMs)
    : DEFAULT_STABLE_POLL_AFTER_MS;
  const idleWarnMs = Number.isFinite(Number(idleWarnMin)) && Number(idleWarnMin) > 0
    ? Math.round(Number(idleWarnMin) * 60 * 1000)
    : 0;
  const pollToMs = Number.isFinite(Number(pollTimeoutMs)) && Number(pollTimeoutMs) > 0
    ? Number(pollTimeoutMs)
    : DEFAULT_POLL_TIMEOUT_MS;
  const pollRetryMs = Number.isFinite(Number(pollRetryDelayMs)) && Number(pollRetryDelayMs) >= 0
    ? Number(pollRetryDelayMs)
    : DEFAULT_POLL_RETRY_DELAY_MS;
  const pollDisconnectLimitMs = Number.isFinite(Number(maxPollDisconnectMs)) && Number(maxPollDisconnectMs) > 0
    ? Number(maxPollDisconnectMs)
    : DEFAULT_MAX_POLL_DISCONNECT_MS;
  const pollMaxErr = Number.isFinite(Number(maxPollErrors)) && Number(maxPollErrors) > 0
    ? Math.trunc(Number(maxPollErrors))
    : 0;
  const syncMs = Number.isFinite(Number(syncIntervalMs)) && Number(syncIntervalMs) > 0
    ? Number(syncIntervalMs)
    : DEFAULT_SYNC_INTERVAL_MS;
  const runNonce = cleanStr(nonce, 24) || crypto.randomBytes(6).toString('hex');
  const stopDelayMs = Number.isFinite(Number(stopRetryDelayMs)) && Number(stopRetryDelayMs) >= 0
    ? Number(stopRetryDelayMs)
    : STOP_RETRY_DELAY_MS;
  const ctrlFallbacks = parseControlFallbackProxies(controlFallbackProxies, proxy);

  const rolling = [];
  let lastOutputAt = 0;
  let overtimeEmitted = false;
  const hbState = {
    phase: 'probing',
    gpu: '',
    sessionId: '',
    round: 0,
    maxRetries,
    acquireAttempts: 0,
    memUsedGiB: null,
    memPeakGiB: null,
    gpuUtilPct: null,
    gpuMemMiB: null,
    cpuSec: null,
    idleSuspected: false,
    idleSec: 0,
  };
  const emitHeartbeat = (extra = {}) => {
    if (typeof onHeartbeat !== 'function') return;
    try {
      onHeartbeat({
        jobId,
        sessionId: hbState.sessionId,
        gpu: hbState.gpu,
        phase: hbState.phase,
        round: hbState.round,
        maxRetries: hbState.maxRetries,
        acquireAttempts: hbState.acquireAttempts,
        ...(hbState.memUsedGiB != null ? { memUsedGiB: hbState.memUsedGiB } : {}),
        ...(hbState.memPeakGiB != null ? { memPeakGiB: hbState.memPeakGiB } : {}),
        ...(hbState.gpuUtilPct != null ? { gpuUtilPct: hbState.gpuUtilPct } : {}),
        ...(hbState.gpuMemMiB != null ? { gpuMemMiB: hbState.gpuMemMiB } : {}),
        ...(hbState.cpuSec != null ? { cpuSec: hbState.cpuSec } : {}),
        ...(hbState.idleSuspected ? { idleSuspected: true, idleSec: hbState.idleSec } : {}),
        ...(rolling.length ? { tail: rolling.join('\n').slice(-2000) } : {}),
        ...(lastOutputAt > 0 ? { lastOutputAt } : {}),
        ...(overtimeEmitted ? { overtime: true } : {}),
        elapsedMs: Math.max(0, now() - startMs),
        ...extra,
      });
    } catch {}
  };

  let hbTimer = null;
  if (typeof onHeartbeat === 'function' && heartbeatIntervalMs > 0) {
    hbTimer = setInterval(() => emitHeartbeat(), heartbeatIntervalMs);
    if (hbTimer.unref) hbTimer.unref();
  }

  const acquireEvents = [];
  const noteAcquireEvent = (ev) => {
    acquireEvents.push(ev);
    if (typeof onAcquireEvent === 'function') {
      try { onAcquireEvent(ev); } catch {}
    }
  };

  const stopSessionBestEffort = (sid) => stopColabSession(sid, {
    bin: colabBin,
    execFn: run,
    sleepFn: doSleep,
    stopRetryDelayMs: stopDelayMs,
    proxy,
    controlFallbackProxies: ctrlFallbacks,
  });

  // The dispatcher has disarmed its idle timer. Release the handed-off VM if
  // preflight exits before the normal per-session cleanup takes ownership.
  let unclaimedReuse = cleanStr(reuseSessionId, 120);
  try {
    // 1) Pre-flight CCU balance red-line check
    const usage = await probeColabUsage(run, { bin: colabBin, now, sleepFn: doSleep, signal, proxy, controlFallbackProxies: ctrlFallbacks });
    if (signal && signal.aborted) {
      return {
        ok: false,
        exitCode: 130,
        error: '作业在申请 Colab 运行时前已被取消',
        cancelled: true,
        triedGpus: [],
        acquireAttempts: 0,
        acquireEvents,
        usage,
        stopped: false,
        durationMs: Math.max(0, now() - startMs),
        tail: '',
      };
    }
    if (!usage.available || usage.balanceCcu === null) {
      return {
        ok: false,
        exitCode: 1,
        error: `Colab 额度检查失败，拒绝开卡：${usage.error || '无法读取余额'}`,
        usage,
        acquireEvents,
        rejectedByQuota: true,
        stopped: false,
        durationMs: Math.max(0, now() - startMs),
        tail: '',
      };
    }
    if (usage.balanceCcu < floorCcu) {
      return {
        ok: false,
        exitCode: 1,
        error: `Colab CCU 余额不足（当前 ${usage.balanceCcu} < 红线 ${floorCcu}），已拦截开卡止损`,
        usage,
        acquireEvents,
        rejectedByQuota: true,
        stopped: false,
        durationMs: Math.max(0, now() - startMs),
        tail: '',
      };
    }

    // 2) Provision runtime (or reuse an existing live session from the same batch)
    const gpuCandidates = normalizeGpuList(gpu, fallbackGpus);
    const activeCandidates = [...gpuCandidates];
    const droppedGpus = [];
    const triedGpus = [];
    const desiredSession = buildSessionName(jobId, runNonce);
    let selectedGpu = '';
    let sessionId = '';
    let reusedSession = false;
    let lastNewErr = '';
    let cooldownHit = false;
    let acquireAttempts = 0;
    let mayHaveLeakedSession = false;

    const cleanReuseSid = unclaimedReuse;
    if (cleanReuseSid && !(signal && signal.aborted)) {
      hbState.phase = 'acquiring';
      hbState.sessionId = cleanReuseSid;
      try {
        const stRes = await run(colabBin, ['status', '--session', cleanReuseSid], {
          cwd,
          timeoutMs: 25000,
          signal,
          env: buildColabEnv({ COLAB_CLI_REQUEST_TIMEOUT: '20' }, proxy),
        });
        const stCode = stRes && typeof stRes.code === 'number' ? stRes.code : (stRes && stRes.ok ? 0 : 1);
        if (stCode === 0 && !(signal && signal.aborted)) {
          sessionId = cleanReuseSid;
          selectedGpu = cleanStr(reuseGpu || gpu || 'T4', 24).toUpperCase();
          reusedSession = true;
        }
      } catch {}
    }

    if (unclaimedReuse && !reusedSession) await stopSessionBestEffort(unclaimedReuse);
    unclaimedReuse = '';
    if (!selectedGpu) {
      hbState.phase = 'acquiring';
      hbState.sessionId = '';
      for (let round = 0; round <= maxRetries; round++) {
        hbState.round = round;
        if (!activeCandidates.length) break;
        if (signal && signal.aborted) break;
        if (acqTimeoutMs > 0 && round > 0 && (now() - startMs) >= acqTimeoutMs) break;

        for (let idx = 0; idx < activeCandidates.length; idx++) {
          const candidate = activeCandidates[idx];
          if (signal && signal.aborted) break;

          acquireAttempts++;
          hbState.acquireAttempts = acquireAttempts;
          hbState.gpu = candidate;
          if (!triedGpus.includes(candidate)) triedGpus.push(candidate);

          const newArgs = ['new', '--session', desiredSession, '--gpu', candidate];
          if (highMem) newArgs.push('--high-mem');
          const tTry = now();

          try {
            const res = await run(colabBin, newArgs, {
              cwd,
              timeoutMs: COLAB_NEW_TIMEOUT_MS,
              signal,
              env: buildColabEnv({
                COLAB_CLI_REQUEST_TIMEOUT: COLAB_CLI_REQUEST_TIMEOUT_SEC,
                // Disable inner 3x CLI retry loop so outer backoff controls exact POST /tun/m/assign pacing.
                COLAB_CLI_ASSIGN_RETRIES: '0',
              }, proxy),
            });
            const code = res && typeof res.code === 'number' ? res.code : (res && res.ok ? 0 : 1);
            const latencyMs = Math.max(0, now() - tTry);
            if (code === 0) {
              selectedGpu = candidate;
              const parsedSid = parseSessionId(res && res.stdout);
              sessionId = parsedSid || desiredSession;
              hbState.sessionId = sessionId;
              noteAcquireEvent({ at: now(), gpu: candidate, highMem: Boolean(highMem), outcome: 'ok', latencyMs });
              break;
            }
            if ((res && res.timedOut) || (signal && signal.aborted)) {
              mayHaveLeakedSession = true;
            }
            if (signal && signal.aborted) {
              noteAcquireEvent({ at: now(), gpu: candidate, highMem: Boolean(highMem), outcome: 'aborted', latencyMs });
              break;
            }
            const rawErr = stripUpdateBanner((res && (res.stderr || res.stdout)) || `exit ${code}`);
            lastNewErr = cleanStr(rawErr, 240);
            const errKind = (res && res.timedOut) ? 'timeout' : classifyProvisionError(rawErr);
            noteAcquireEvent({ at: now(), gpu: candidate, highMem: Boolean(highMem), outcome: errKind, latencyMs, error: cleanStr(rawErr, 140) });
            if (errKind === 'entitlement') {
              droppedGpus.push(candidate);
              activeCandidates.splice(idx, 1);
              idx--;
            } else if (errKind === 'cooldown') {
              cooldownHit = true;
              break;
            }
          } catch (e) {
            const latencyMs = Math.max(0, now() - tTry);
            if (signal && signal.aborted) {
              mayHaveLeakedSession = true;
              noteAcquireEvent({ at: now(), gpu: candidate, highMem: Boolean(highMem), outcome: 'aborted', latencyMs });
              break;
            }
            lastNewErr = cleanStr((e && e.message) || 'colab new 异常', 240);
            const errKind = classifyProvisionError(lastNewErr);
            noteAcquireEvent({ at: now(), gpu: candidate, highMem: Boolean(highMem), outcome: errKind, latencyMs, error: cleanStr(lastNewErr, 140) });
            if (errKind === 'cooldown') {
              cooldownHit = true;
              break;
            }
          }
        }

        if (selectedGpu || cooldownHit || !activeCandidates.length || (signal && signal.aborted)) break;
        if (round < maxRetries) {
          const waitMs = computeAcquireBackoffMs(round, acquireWaitSec, rng);
          if (acqTimeoutMs > 0 && (now() - startMs + waitMs) > acqTimeoutMs) break;
          hbState.gpu = '';
          emitHeartbeat({
            sessionId: '',
            gpu: '',
            phase: 'acquiring',
            round: round + 1,
            maxRetries,
            nextWaitMs: waitMs,
          });
          await doSleep(waitMs, signal);
          if (signal && signal.aborted) break;
        }
      }
    }

    if (signal && signal.aborted) {
      const abortReason = normalizeAbortReason(signal);
      const sidToStop = sessionId || (mayHaveLeakedSession ? desiredSession : '');
      let stopRes = { stopped: false, stopError: '' };
      if (sidToStop) {
        hbState.phase = 'stopping';
        stopRes = await stopSessionBestEffort(sidToStop);
      }
      const baseErr = describeAbortError(abortReason, 'acquiring', Boolean(sidToStop));
      const warn = (!stopRes.stopped && stopRes.stopError && sessionId)
        ? `；警告：colab stop 失败（${stopRes.stopError}），请人工核查运行时状态`
        : '';
      return {
        ok: false,
        exitCode: 130,
        error: baseErr + warn,
        cancelled: abortReason === 'cancelled',
        abortReason,
        gpu: selectedGpu,
        triedGpus,
        droppedGpus,
        acquireAttempts,
        acquireEvents,
        sessionId: sidToStop,
        usage,
        stopped: stopRes.stopped,
        stopError: stopRes.stopError,
        durationMs: Math.max(0, now() - startMs),
        tail: '',
      };
    }

    if (!selectedGpu) {
      if (mayHaveLeakedSession) {
        hbState.phase = 'stopping';
        await stopSessionBestEffort(desiredSession);
      }
      const reasonTag = cooldownHit
        ? '触发账号限流/使用配额冷却或风控提示（请到 Colab 网页端核查），已立即停止重试保护账号'
        : (activeCandidates.length === 0 && droppedGpus.length
          ? `候选 GPU（${droppedGpus.join(', ')}）均被后端拒绝（无资格或配额）`
          : `无可用库存（已尝试 ${acquireAttempts} 次：${triedGpus.join(' -> ')}）`);
      return {
        ok: false,
        exitCode: 1,
        error: `无法申请 Colab GPU 运行时（${reasonTag}）：${lastNewErr || '无可用库存'}`,
        triedGpus,
        droppedGpus,
        acquireAttempts,
        acquireEvents,
        cooldownHit,
        usage,
        stopped: false,
        durationMs: Math.max(0, now() - startMs),
        tail: '',
      };
    }

    hbState.gpu = selectedGpu;
    hbState.sessionId = sessionId;
    hbState.phase = 'running';
    emitHeartbeat();

    // 3) Execute lifecycle inside try/finally to guarantee billing stop-loss & temp cleanup
    const dlRemote = cleanStr(downloadPath, 1000);
    const dlLocal = cleanStr(outputDir, 1000);
    const logDir = resolveLogDir(dlLocal);
    let logFilePath = '';
    if (logDir) {
      try {
        fs.mkdirSync(logDir, { recursive: true });
        logFilePath = path.join(logDir, 'job.log');
        fs.writeFileSync(logFilePath, '', 'utf8');
      } catch {
        logFilePath = '';
      }
    }

    const appendJobLog = (bufOrStr) => {
      if (!logFilePath || !bufOrStr) return;
      try { fs.appendFileSync(logFilePath, bufOrStr); } catch {}
    };

    const pushLines = (text) => {
      if (!text) return;
      for (const line of String(text).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (/^\s*\[colab\]\s*(?:A new version of Colab CLI|Run 'colab update'|To silence this check)/i.test(trimmed)) {
          continue;
        }
        if (trimmed.includes(`__AME_COLAB_EXIT_${runNonce}=`)
          || trimmed.includes(`__AME_COLAB_LAUNCHED_${runNonce}=`)
          || trimmed.includes(`__AME_COLAB_POLL_${runNonce}=`)
          || trimmed.includes(`__AME_COLAB_DL_FILE_${runNonce}=`)
          || trimmed.includes(`__AME_COLAB_DL_ARCHIVE_${runNonce}=`)
          || trimmed.includes(`__AME_COLAB_DL_PARTS_${runNonce}=`)
          || trimmed.includes(`__AME_COLAB_DL_MISSING_${runNonce}=`)) {
          continue;
        }
        lastOutputAt = now();
        rolling.push(line);
        if (rolling.length > 40) rolling.shift();
      }
    };

    const execController = new AbortController();
    let timedOut = false;
    let cancelled = false;
    let abortReason = '';
    let ok = false;
    let exitCode = 1;
    let errMsg = '';
    let stopped = false;
    let stopError = '';
    let sessionKept = false;
    let sessionHandedOff = false;
    let stoppedEarly = false;
    let scriptFailed = false;
    let sessionGone = false;
    let oomSuspected = false;
    let oomKillCount = 0;
    let memTotalMiB = 0;
    let peakHostMemMiB = 0;
    let peakProcRssMiB = 0;
    let downloadedFiles = 0;
    let incompleteMarkerPath = '';
    const localTempFiles = [];

    const onExternalAbort = () => {
      cancelled = true;
      abortReason = normalizeAbortReason(signal);
      execController.abort();
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const maxDurationMs = Math.max(1, Math.round(maxDurMin * 60 * 1000));
    const markOvertime = () => {
      if (overtimeEmitted || cancelled || (signal && signal.aborted)) return;
      overtimeEmitted = true;
      const note = `[colab-runner] 已运行达预计时长 (${maxDurMin} 分钟)，不中断计算，已发送状态巡检提醒`;
      rolling.push(note);
      if (rolling.length > 40) rolling.shift();
      appendJobLog(note + '\n');
      emitHeartbeat({ overtime: true, maxDurationMin: maxDurMin });
    };
    const timeoutTimer = setTimeout(markOvertime, Math.max(1, maxDurationMs - Math.max(0, now() - startMs)));
    if (timeoutTimer.unref) timeoutTimer.unref();

    const runLogged = async (args, extraOpts = {}) => {
      let streamed = false;
      const useProxy = extraOpts.proxyOverride !== undefined ? extraOpts.proxyOverride : proxy;
      const env = buildColabEnv(extraOpts.env || {}, useProxy);
      const res = await run(colabBin, args, {
        cwd,
        signal: extraOpts.signal !== undefined ? extraOpts.signal : execController.signal,
        ...extraOpts,
        env,
        onOutput: (chunk) => {
          streamed = true;
          if (!extraOpts.quietLog) pushLines(chunk);
        },
      });
      if (!streamed && !extraOpts.quietLog) {
        pushLines(res && res.stdout);
        pushLines(res && res.stderr);
      }
      return res;
    };

    // Lightweight control-plane failover (launch/poll only; NEVER used for bulk upload/download to avoid metered proxy traffic).
    const runControlExecWithFallback = async (args, extraOpts = {}, parseFn = null) => {
      const sig = extraOpts.signal !== undefined ? extraOpts.signal : execController.signal;
      const chain = [proxy, ...ctrlFallbacks];
      let lastRes = null;
      let lastCode = 1;
      let lastParsed = null;
      for (let pi = 0; pi < chain.length; pi++) {
        if (sig && sig.aborted) break;
        const res = await runLogged(args, { ...extraOpts, proxyOverride: chain[pi] });
        const cliCode = res && typeof res.code === 'number' ? res.code : (res && res.ok ? 0 : 1);
        const parsed = (cliCode === 0 && typeof parseFn === 'function') ? parseFn(res && res.stdout) : null;
        lastRes = res;
        lastCode = cliCode;
        lastParsed = parsed;
        const okCheck = cliCode === 0 && (typeof parseFn !== 'function' || Boolean(parsed));
        if (okCheck) {
          if (pi > 0) {
            const fbNote = `[colab-runner] 主代理连接异常，已立即切换控制兜底代理 (${formatProxyHost(chain[pi])}) 查询成功`;
            pushLines(fbNote);
            appendJobLog(fbNote + '\n');
          }
          return { res, cliCode, parsed, fellBack: pi > 0, usedProxy: chain[pi] };
        }
        const rawErr = stripUpdateBanner((res && (res.stderr || res.stdout)) || '');
        if (isSessionGoneError(rawErr)) { sessionGone = true; break; }
      }
      return { res: lastRes, cliCode: lastCode, parsed: lastParsed, fellBack: false, usedProxy: proxy };
    };

    const runTransferWithRetry = async (args, label, extraOpts = {}) => {
      let lastRes = null;
      const sig = extraOpts.signal !== undefined ? extraOpts.signal : execController.signal;
      for (let attempt = 1; attempt <= TRANSFER_MAX_RETRIES; attempt++) {
        if (sig && sig.aborted) break;
        const res = await runLogged(args, extraOpts);
        const code = res && typeof res.code === 'number' ? res.code : (res && res.ok ? 0 : 1);
        lastRes = res;
        if (code === 0) return res;
        const errTxt = stripUpdateBanner((res && (res.stderr || res.stdout)) || '');
        if (isSessionGoneError(errTxt)) { sessionGone = true; return res; }
        if (attempt < TRANSFER_MAX_RETRIES && isTransientNetError(errTxt)) {
          const msg = `[colab-runner] ${label} 第 ${attempt}/${TRANSFER_MAX_RETRIES} 次遇瞬态超时/断连，${TRANSFER_RETRY_DELAY_MS / 1000}s 后重试`;
          pushLines(msg);
          appendJobLog(msg + '\n');
          await doSleep(TRANSFER_RETRY_DELAY_MS, sig);
          continue;
        }
        return res;
      }
      return lastRes;
    };

    const sessArgs = sessionFlagArgs(sessionId);
    const upChunkSize = Number.isFinite(Number(uploadChunkBytes)) && Number(uploadChunkBytes) > 0
      ? Math.trunc(Number(uploadChunkBytes))
      : DEFAULT_UPLOAD_CHUNK_BYTES;
    const dlChunkSize = Number.isFinite(Number(downloadChunkBytes)) && Number(downloadChunkBytes) > 0
      ? Math.trunc(Number(downloadChunkBytes))
      : DEFAULT_DOWNLOAD_CHUNK_BYTES;
    const dlConcurrency = Number.isFinite(Number(downloadConcurrency)) && Number(downloadConcurrency) >= 1
      ? Math.min(6, Math.trunc(Number(downloadConcurrency)))
      : DEFAULT_DOWNLOAD_CONCURRENCY;
    const shouldProbeGdrive = gdriveEnabled !== false && (!execFn || gdriveEnabled === true || Boolean(gdriveConfigPath));
    const gdrive = shouldProbeGdrive
      ? resolveGdriveConfig({ configPath: gdriveConfigPath, rcloneBin: gdriveRcloneBin })
      : { enabled: false };
    const gdriveSpoolTarget = gdrive.enabled
      ? buildRemoteSpoolPath({ remoteName: gdrive.remoteName, spoolDir: gdrive.spoolDir, jobId, nonce: runNonce })
      : '';
    const gdriveRemoteConf = `/tmp/_ame_rclone_${runNonce}.conf`;
    let gdriveReady = false;
    let gdrivePushedSnap = {};
    let gdriveHasPendingPull = false;
    let gdrivePendingCount = 0;
    let gdriveLastMeta = { isFile: false, fileName: '' };

    let syncSnapshot = {};
    let pendingRemoteSyncCleanup = false;
    const downloadPrepared = async (dl, { allowOnTimeout = false } = {}) => {
      if (!dl || !dlLocal) return { ok: true, count: 0, missing: false };
      if (dl.mode === 'empty') {
        if (dl.snapshot && typeof dl.snapshot === 'object') syncSnapshot = dl.snapshot;
        return { ok: true, count: 0, missing: false };
      }
      if (dl.mode === 'missing') {
        return { ok: false, count: 0, missing: true, error: `远端产物不存在：${dl.remotePath || dlRemote}` };
      }
      const sig = allowOnTimeout ? (signal || undefined) : execController.signal;
      const isArchive = Boolean(dl.isArchive);
      const looksLikeDirOut = dlLocal.endsWith('/') || dlLocal.endsWith('\\')
        || (fs.existsSync(dlLocal) && fs.statSync(dlLocal).isDirectory())
        || !path.extname(dlLocal)
        || isArchive;
      const dlBaseDir = looksLikeDirOut ? dlLocal : path.dirname(dlLocal);
      const dlPartsDir = path.join(dlBaseDir, '.ame_parts_tmp');

      let localFileTarget = dlLocal;
      const remoteHint = String(dl.fileName || dl.remotePath || '');
      const arcExt = remoteHint.endsWith('.gz') ? '.tar.gz' : '.tar';
      if (isArchive) {
        fs.mkdirSync(dlLocal, { recursive: true });
        fs.mkdirSync(dlPartsDir, { recursive: true });
        localFileTarget = path.join(dlPartsDir, `_ame_dl_${runNonce}_${Date.now()}${arcExt}`);
      } else if (looksLikeDirOut) {
        fs.mkdirSync(dlLocal, { recursive: true });
        localFileTarget = path.join(dlLocal, dl.fileName || path.basename(normalizeRemotePath(dlRemote)) || 'artifact.bin');
      } else {
        fs.mkdirSync(path.dirname(dlLocal), { recursive: true });
      }

      const localPartFiles = [];
      try {
        if (dl.mode === 'parts' && Array.isArray(dl.parts) && dl.parts.length) {
          fs.mkdirSync(dlPartsDir, { recursive: true });
          const totalParts = dl.parts.length;
          const stamp = Date.now();
          for (let p = 0; p < totalParts; p++) {
            localPartFiles.push(path.join(dlPartsDir, `ame-colab-dlchunk-${runNonce}-${stamp}-${String(p).padStart(3, '0')}.part`));
          }
          const workers = Math.min(dlConcurrency, totalParts);
          let nextIdx = 0;
          let firstErr = '';
          const workerRun = async () => {
            while (!firstErr) {
              if (sig && sig.aborted) { firstErr = '下载已中止'; return; }
              const p = nextIdx++;
              if (p >= totalParts) return;
              const dlRes = await runTransferWithRetry(
                ['download', ...sessArgs, dl.parts[p], localPartFiles[p]],
                `下载产物分块 ${p + 1}/${totalParts}`,
                { signal: sig, timeoutMs: 180000 }
              );
              const dlCode = dlRes && typeof dlRes.code === 'number' ? dlRes.code : (dlRes && dlRes.ok ? 0 : 1);
              if (dlCode !== 0 && !firstErr) {
                firstErr = `下载产物分块失败 (${dl.parts[p]} [${p + 1}/${totalParts}])：${cleanStr(stripUpdateBanner((dlRes && (dlRes.stderr || dlRes.stdout)) || `exit ${dlCode}`), 180)}`;
                return;
              }
            }
          };
          await Promise.all(Array.from({ length: workers }, () => workerRun()));
          if (firstErr) {
            return { ok: false, count: 0, error: firstErr };
          }
          try {
            if (localPartFiles.every((f) => fs.existsSync(f))) {
              concatFilesToTarget(localPartFiles, localFileTarget);
              if (isArchive) tarExtractArchive(localFileTarget, dlLocal);
            }
          } catch (e) {
            return { ok: false, count: 0, error: `合并或解压分块产物失败 (${localFileTarget})：${cleanStr((e && e.message) || 'concat/extract error', 180)}` };
          }
        } else {
          const remoteTarget = dl.remotePath || normalizeRemotePath(dlRemote);
          const dlRes = await runTransferWithRetry(
            ['download', ...sessArgs, remoteTarget, localFileTarget],
            `下载产物 (${path.basename(remoteTarget)})`,
            { signal: sig, timeoutMs: 180000 }
          );
          const dlCode = dlRes && typeof dlRes.code === 'number' ? dlRes.code : (dlRes && dlRes.ok ? 0 : 1);
          if (dlCode !== 0) {
            return {
              ok: false,
              count: 0,
              error: `下载产物失败 (${remoteTarget} -> ${localFileTarget})：${cleanStr(stripUpdateBanner((dlRes && (dlRes.stderr || dlRes.stdout)) || `exit ${dlCode}`), 180)}`,
            };
          }
          if (isArchive && fs.existsSync(localFileTarget)) {
            try {
              tarExtractArchive(localFileTarget, dlLocal);
            } catch (e) {
              return { ok: false, count: 0, error: `解压产物归档失败 (${localFileTarget} -> ${dlLocal})：${cleanStr((e && e.message) || 'tar extract error', 180)}` };
            }
          }
        }
      } finally {
        // Immediately reclaim chunk & temporary archive disk space (do not accumulate across sync cycles).
        for (const f of localPartFiles) safeUnlink(f);
        if (isArchive) safeUnlink(localFileTarget);
        safeRmdirIfEmpty(dlPartsDir);
      }

      if (dl.mode === 'parts' || isArchive) pendingRemoteSyncCleanup = true;
      if (dl.snapshot && typeof dl.snapshot === 'object') syncSnapshot = dl.snapshot;
      const cnt = Number(dl.changedCount) || 1;
      downloadedFiles += cnt;
      return { ok: true, count: cnt, missing: false };
    };

    const pushOutputsToGdrive = async ({ minAgeSec = 0, cleanupConf = false, allowOnTimeout = false } = {}) => {
      if (!gdriveReady || !dlRemote || !dlLocal) return { ok: false, error: 'Google Drive 未就绪' };
      const scriptPath = path.join(os.tmpdir(), `ame-colab-gdrive-${runNonce}.py`);
      const scriptCode = buildRemoteGdrivePushScript({
        nonce: runNonce,
        downloadPath: normalizeRemotePath(dlRemote),
        remoteTarget: gdriveSpoolTarget,
        rcloneConfRemote: gdriveRemoteConf,
        pushedSnapshot: gdrivePushedSnap,
        minAgeSec,
        cleanupConf,
      });
      fs.writeFileSync(scriptPath, scriptCode, 'utf8');
      if (!localTempFiles.includes(scriptPath)) localTempFiles.push(scriptPath);
      const sig = allowOnTimeout ? (signal || undefined) : execController.signal;
      const { res, cliCode, parsed } = await runControlExecWithFallback(
        ['exec', ...sessArgs, '--timeout', '600', '-f', scriptPath],
        { signal: sig, timeoutMs: 615000, quietLog: true },
        (out) => parseGdrivePushMarker(out, runNonce)
      );
      if (cliCode === 0 && parsed && parsed.ok) {
        if (parsed.snapshot && typeof parsed.snapshot === 'object') gdrivePushedSnap = parsed.snapshot;
        if (!parsed.empty) {
          gdriveHasPendingPull = true;
          gdrivePendingCount += Number(parsed.changedCount) || 1;
          gdriveLastMeta = { isFile: Boolean(parsed.isFile), fileName: parsed.fileName || '' };
        }
        return {
          ok: true,
          empty: Boolean(parsed.empty),
          changedCount: Number(parsed.changedCount) || 0,
          totalBytes: Number(parsed.totalBytes) || 0,
        };
      }
      return {
        ok: false,
        missing: Boolean(parsed && parsed.missing),
        error: cleanStr((parsed && parsed.error) || stripUpdateBanner((res && (res.stderr || res.stdout)) || `gdrive push exit ${cliCode}`), 220),
      };
    };

    const pullOutputsFromGdrive = async ({ removeEmptyRoot = false, allowOnTimeout = false } = {}) => {
      if (!gdrive.enabled || !dlLocal) return { ok: false, error: 'Google Drive 未配置' };
      const pullRes = await pullFromGdrive({
        rcloneBin: gdrive.rcloneBin,
        configPath: gdrive.configPath,
        remoteTarget: gdriveSpoolTarget,
        localDir: dlLocal,
        isFile: gdriveLastMeta.isFile,
        fileName: gdriveLastMeta.fileName,
        removeEmptyRoot,
        env: buildColabEnv({}, proxy),
        signal: allowOnTimeout ? (signal || undefined) : execController.signal,
        execFn: run,
      });
      if (pullRes.ok) {
        gdriveHasPendingPull = false;
        if (gdrivePendingCount > 0) {
          downloadedFiles += gdrivePendingCount;
          gdrivePendingCount = 0;
        }
      }
      return pullRes;
    };

    try {
      // 3a) Optional uploads (supports single file, local:remote, auto-tarred dirs, and chunked large uploads)
      if (gdrive.enabled && dlRemote && dlLocal && !execController.signal.aborted) {
        const confUp = await runTransferWithRetry(
          ['upload', ...sessArgs, gdrive.configPath, gdriveRemoteConf],
          '上传 Google Drive 中转配置 (drive.file)'
        );
        const confCode = confUp && typeof confUp.code === 'number' ? confUp.code : (confUp && confUp.ok ? 0 : 1);
        if (confCode === 0) {
          gdriveReady = true;
          const gdNote = `[colab-runner] 已启用 Google Drive 高速中转通道 (${gdriveSpoolTarget})`;
          pushLines(gdNote);
          appendJobLog(gdNote + '\n');
        } else {
          const gdWarn = `[colab-runner] Google Drive 中转配置上传失败，自动使用 32MB×${dlConcurrency} 并发直传通道`;
          pushLines(gdWarn);
          appendJobLog(gdWarn + '\n');
        }
      }
      const rawUploads = Array.isArray(uploadPaths)
        ? uploadPaths
        : (typeof uploadPaths === 'string' && uploadPaths.trim() ? [uploadPaths.trim()] : []);
      if (rawUploads.length) hbState.phase = 'uploading';
      const dirUploads = [];
      const chunkedUploads = [];
      const upTmpDir = resolveUploadTmpDir();

      for (let i = 0; i < rawUploads.length; i++) {
        if (execController.signal.aborted) break;
        const spec = normalizeUploadSpec(rawUploads[i]);
        if (!spec) continue;

        let uploadLocal = spec.localPath;
        let uploadRemote = spec.remotePath;
        let tmpArc = '';
        let localParts = [];

        let isDir = false;
        try {
          if (fs.existsSync(spec.localPath) && fs.statSync(spec.localPath).isDirectory()) {
            isDir = true;
          }
        } catch {}

        try {
          if (isDir) {
            fs.mkdirSync(upTmpDir, { recursive: true });
            tmpArc = path.join(upTmpDir, `ame-colab-up-${runNonce}-${i}.tar.gz`);
            tarCreateDir(spec.localPath, tmpArc);
            uploadLocal = tmpArc;
            uploadRemote = `/content/_ame_up_${runNonce}_${i}.tar.gz`;
            dirUploads.push({
              archiveRemote: uploadRemote,
              extractDir: spec.remotePath,
            });
          }

          let fileSize = 0;
          try {
            if (fs.existsSync(uploadLocal) && fs.statSync(uploadLocal).isFile()) {
              fileSize = fs.statSync(uploadLocal).size;
            }
          } catch {}

          if (fileSize > upChunkSize) {
            localParts = splitFileToTempChunks(uploadLocal, upChunkSize, `ame-colab-upchunk-${runNonce}-${i}`, upTmpDir);
            const remoteParts = [];
            for (let p = 0; p < localParts.length; p++) {
              if (execController.signal.aborted) break;
              const remotePart = `/content/_ame_upchunk_${runNonce}_${i}_${String(p).padStart(3, '0')}.part`;
              remoteParts.push(remotePart);
              const upRes = await runTransferWithRetry(
                ['upload', ...sessArgs, localParts[p], remotePart],
                `上传分块 ${p + 1}/${localParts.length} (${path.basename(spec.localPath)})`
              );
              const upCode = upRes && typeof upRes.code === 'number' ? upRes.code : (upRes && upRes.ok ? 0 : 1);
              if (upCode !== 0) {
                exitCode = upCode;
                errMsg = `上传文件分块失败 (${spec.localPath} [${p + 1}/${localParts.length}])：${cleanStr(stripUpdateBanner((upRes && (upRes.stderr || upRes.stdout)) || `exit ${upCode}`), 180)}`;
                throw new Error(errMsg);
              }
            }
            chunkedUploads.push({ remotePath: uploadRemote, parts: remoteParts });
          } else {
            const upRes = await runTransferWithRetry(
              ['upload', ...sessArgs, uploadLocal, uploadRemote],
              `上传文件 (${path.basename(spec.localPath)})`
            );
            const upCode = upRes && typeof upRes.code === 'number' ? upRes.code : (upRes && upRes.ok ? 0 : 1);
            if (upCode !== 0) {
              exitCode = upCode;
              errMsg = `上传文件失败 (${spec.localPath} -> ${uploadRemote})：${cleanStr(stripUpdateBanner((upRes && (upRes.stderr || upRes.stdout)) || `exit ${upCode}`), 180)}`;
              throw new Error(errMsg);
            }
          }
        } finally {
          for (const lp of localParts) safeUnlink(lp);
          if (tmpArc) safeUnlink(tmpArc);
        }
      }

      // 3b) Detached launch + short-poll execution loop (immune to streaming WebSocket drops)
      hbState.phase = 'running';
      let launched = false;
      let logOffset = 0;
      let logTotalBytes = 0;
      let remoteLogPath = `/content/_ame_job_${runNonce}.log`;
      let finalState = '';
      let lastSyncAt = now();
      let finalDownloadPrepared = null;

      const absorbMem = (info) => {
        if (!info || typeof info !== 'object') return;
        if (Number(info.memTotalMiB) > 0) memTotalMiB = Math.max(memTotalMiB, Number(info.memTotalMiB));
        if (Number(info.peakHostMemMiB) > 0) peakHostMemMiB = Math.max(peakHostMemMiB, Number(info.peakHostMemMiB));
        if (Number(info.peakProcRssMiB) > 0) peakProcRssMiB = Math.max(peakProcRssMiB, Number(info.peakProcRssMiB));
        const curMiB = Number(info.hostUsedMiB) || Number(info.procRssMiB) || 0;
        const pkMiB = peakHostMemMiB || peakProcRssMiB || 0;
        if (curMiB > 0) hbState.memUsedGiB = Math.round((curMiB / 1024) * 10) / 10;
        if (pkMiB > 0) hbState.memPeakGiB = Math.round((pkMiB / 1024) * 10) / 10;
        if (info.gpuUtilPct !== undefined && info.gpuUtilPct !== null && Number.isFinite(Number(info.gpuUtilPct))) {
          hbState.gpuUtilPct = Math.max(0, Math.trunc(Number(info.gpuUtilPct)));
        }
        if (info.gpuMemMiB !== undefined && info.gpuMemMiB !== null && Number.isFinite(Number(info.gpuMemMiB))) {
          hbState.gpuMemMiB = Math.max(0, Math.trunc(Number(info.gpuMemMiB)));
        }
        if (info.cpuSec !== undefined && info.cpuSec !== null && Number.isFinite(Number(info.cpuSec))) {
          hbState.cpuSec = Math.max(0, Number(info.cpuSec));
        }
      };

      const absorbPollLog = (poll) => {
        if (!poll || typeof poll !== 'object') return;
        if (poll.logPath) remoteLogPath = String(poll.logPath);
        if (Number.isFinite(Number(poll.logTotalBytes))) logTotalBytes = Math.max(logTotalBytes, Number(poll.logTotalBytes));
        if (poll.logB64) {
          try {
            const buf = Buffer.from(String(poll.logB64), 'base64');
            if (buf.length > 0) {
              appendJobLog(buf);
              pushLines(buf.toString('utf8'));
            }
          } catch {}
        }
        if (Number.isFinite(Number(poll.logNextOffset)) && Number(poll.logNextOffset) > logOffset) {
          logOffset = Number(poll.logNextOffset);
        }
      };

      const runPollOnce = async ({ prepareSync = false, killJob = false, allowOnTimeout = false } = {}) => {
        const pollPath = path.join(os.tmpdir(), `ame-colab-poll-${runNonce}.py`);
        const shouldCleanSync = pendingRemoteSyncCleanup;
        const pollCode = buildDetachedPollScript({
          nonce: runNonce,
          logOffset,
          logMaxBytes: DEFAULT_POLL_LOG_CHUNK_BYTES,
          downloadPath: dlRemote && dlLocal ? dlRemote : '',
          downloadChunkBytes: dlChunkSize,
          syncSnapshot,
          prepareSync,
          cleanupSync: shouldCleanSync,
          killJob,
        });
        fs.writeFileSync(pollPath, pollCode, 'utf8');
        if (!localTempFiles.includes(pollPath)) localTempFiles.push(pollPath);
        const sig = allowOnTimeout ? (signal || undefined) : execController.signal;
        const cliTimeoutSec = String(Math.max(30, Math.round(pollToMs / 1000)));
        const r = await runControlExecWithFallback(
          ['exec', ...sessArgs, '--timeout', cliTimeoutSec, '-f', pollPath],
          { signal: sig, timeoutMs: pollToMs + 15000, maxStdoutBytes: 256 * 1024, quietLog: true },
          (out) => parsePollMarker(out, runNonce)
        );
        if (shouldCleanSync && r && r.cliCode === 0 && r.parsed) pendingRemoteSyncCleanup = false;
        return r;
      };

      if (!execController.signal.aborted) {
        const launchPath = path.join(os.tmpdir(), `ame-colab-launch-${runNonce}.py`);
        const launchCode = buildDetachedLaunchScript({
          command: cmdStr,
          nonce: runNonce,
          chunkedUploads,
          dirUploads,
        });
        fs.writeFileSync(launchPath, launchCode, 'utf8');
        localTempFiles.push(launchPath);

        let lastLaunchErr = '';
        for (let attempt = 1; attempt <= LAUNCH_MAX_RETRIES; attempt++) {
          if (execController.signal.aborted) break;
          const { res: launchRes, cliCode, parsed } = await runControlExecWithFallback(
            ['exec', ...sessArgs, '--timeout', '120', '-f', launchPath],
            { timeoutMs: LAUNCH_TIMEOUT_MS + 15000, quietLog: true },
            (out) => {
              const p = parseLaunchMarker(out, runNonce);
              return p.launched ? p : null;
            }
          );
          if (cliCode === 0 && parsed && parsed.launched) {
            launched = true;
            break;
          }
          const rawErr = stripUpdateBanner((launchRes && (launchRes.stderr || launchRes.stdout)) || `colab exec launch exit ${cliCode}`);
          lastLaunchErr = cleanStr(rawErr, 220);
          if (attempt < LAUNCH_MAX_RETRIES && !isSessionGoneError(rawErr)) {
            const msg = `[colab-runner] 后台启动第 ${attempt}/${LAUNCH_MAX_RETRIES} 次连接异常，${Math.round(pollRetryMs / 1000)}s 后重试（幂等防重跑）`;
            pushLines(msg);
            appendJobLog(msg + '\n');
            await doSleep(pollRetryMs, execController.signal);
            continue;
          }
          break;
        }

        if (!launched && !execController.signal.aborted) {
          exitCode = 1;
          errMsg = lastLaunchErr || 'Colab 远端后台启动失败（未收到启动标记）';
        }
      }

      if (launched && !execController.signal.aborted) {
        let consecutivePollErrors = 0;
        let sessionGoneErrors = 0;
        let firstPollErrorAt = 0;
        let lastActiveAt = now();
        let baseCpuSec = null;
        let lastIdleLogBytes = 0;

        while (!execController.signal.aborted) {
          if (!overtimeEmitted && (now() - startMs) >= maxDurationMs) markOvertime();
          const wantSync = Boolean(dlRemote && dlLocal) && ((now() - lastSyncAt) >= syncMs);
          const { res, cliCode, parsed } = await runPollOnce({ prepareSync: wantSync && !gdriveReady });

          if (execController.signal.aborted) break;

          if (cliCode !== 0 || !parsed) {
            const rawErr = stripUpdateBanner((res && (res.stderr || res.stdout)) || `colab poll exit ${cliCode}`);
            const gone = isSessionGoneError(rawErr);
            if (gone) sessionGoneErrors++;
            else sessionGoneErrors = 0;
            consecutivePollErrors++;
            if (!firstPollErrorAt) firstPollErrorAt = now();
            const disconnectedMs = Math.max(0, now() - firstPollErrorAt);
            hbState.phase = 'reconnecting';

            if (gone && sessionGoneErrors >= 2) {
              exitCode = 1;
              errMsg = `Colab VM 运行时已断开或被 Google 回收：${cleanStr(rawErr, 180)}`;
              break;
            }
            if ((pollMaxErr > 0 && consecutivePollErrors >= pollMaxErr) || disconnectedMs >= pollDisconnectLimitMs) {
              const mins = Math.max(1, Math.round(disconnectedMs / 60000));
              exitCode = 1;
              errMsg = `Colab 轮询已连续失联 ${mins} 分钟（重连 ${consecutivePollErrors} 次均失败）：${cleanStr(rawErr, 180)}`;
              break;
            }

            const retryWait = pollRetryMs > 0 ? Math.min(60000, pollRetryMs * consecutivePollErrors) : 0;
            const warnLine = `[colab-runner] 轮询断连（第 ${consecutivePollErrors} 次，已失联 ${Math.round(disconnectedMs / 1000)}s / 上限 ${Math.round(pollDisconnectLimitMs / 1000)}s），${Math.round(retryWait / 1000)}s 后重连同一会话（远端进程继续运行）：${cleanStr(rawErr, 120)}`;
            pushLines(warnLine);
            appendJobLog(warnLine + '\n');
            await doSleep(retryWait, execController.signal);
            continue;
          }

          consecutivePollErrors = 0;
          sessionGoneErrors = 0;
          firstPollErrorAt = 0;
          hbState.phase = 'running';
          absorbPollLog(parsed);
          absorbMem(parsed.stat);

          if (parsed.state === 'running') {
            const st = parsed.stat && typeof parsed.stat === 'object' ? parsed.stat : null;
            const logAdvanced = logTotalBytes > lastIdleLogBytes;
            if (logAdvanced) lastIdleLogBytes = logTotalBytes;
            const syncAdvanced = Boolean(parsed.dl && Number(parsed.dl.changedCount) > 0);
            const gpuActive = Boolean(st && st.gpuUtilPct != null && Number(st.gpuUtilPct) > 0);
            let cpuActive = false;
            if (st && st.cpuSec != null && Number.isFinite(Number(st.cpuSec))) {
              const curCpu = Number(st.cpuSec);
              if (baseCpuSec === null) baseCpuSec = curCpu;
              else if (curCpu - baseCpuSec >= 0.5) {
                cpuActive = true;
                baseCpuSec = curCpu;
              }
            }
            if (logAdvanced || syncAdvanced || gpuActive || cpuActive) {
              lastActiveAt = now();
              if (hbState.idleSuspected) {
                hbState.idleSuspected = false;
                hbState.idleSec = 0;
                emitHeartbeat({ idleSuspected: false, idleSec: 0 });
              }
            } else if (st && st.gpuUtilPct !== null && st.gpuUtilPct !== undefined && Number(st.gpuUtilPct) === 0 && idleWarnMs > 0) {
              const idleMs = Math.max(0, now() - lastActiveAt);
              hbState.idleSec = Math.round(idleMs / 1000);
              if (idleMs >= idleWarnMs) {
                const firstWarn = !hbState.idleSuspected;
                hbState.idleSuspected = true;
                if (firstWarn) {
                  const idleNote = `[colab-runner] 检测到连续 ${Math.max(1, Math.round(idleMs / 60000))} 分钟 GPU=0% / CPU无增量 / 日志无新增，已上报空跑预警`;
                  rolling.push(idleNote);
                  if (rolling.length > 40) rolling.shift();
                  appendJobLog(idleNote + '\n');
                  emitHeartbeat({ idleSuspected: true, idleSec: hbState.idleSec });
                }
              }
            }
          }

          if (wantSync && parsed.state === 'running') {
            lastSyncAt = now();
            if (gdriveReady) {
              const gp = await pushOutputsToGdrive({ minAgeSec: 5, cleanupConf: false });
              if (gp.ok && !gp.empty) {
                const mb = (gp.totalBytes / (1024 * 1024)).toFixed(1);
                const pNote = `[colab-runner] Google Drive 增量推盘完成（${gp.changedCount} 个文件，${mb} MiB），开始流式拉回 NAS`;
                pushLines(pNote);
                appendJobLog(pNote + '\n');
                const gl = await pullOutputsFromGdrive({ removeEmptyRoot: false });
                if (!gl.ok && gl.error) {
                  const pullWarn = `[colab-runner] Google Drive 中途拉取失败（下次重试，不中断计算）：${gl.error}`;
                  pushLines(pullWarn);
                  appendJobLog(pullWarn + '\n');
                }
              } else if (!gp.ok && !gp.missing && gp.error) {
                const pushWarn = `[colab-runner] Google Drive 中途推盘异常（下次重试，不中断计算）：${gp.error}`;
                pushLines(pushWarn);
                appendJobLog(pushWarn + '\n');
              }
            } else if (parsed.dl && parsed.dl.mode !== 'empty' && parsed.dl.mode !== 'missing') {
              const syncRes = await downloadPrepared(parsed.dl);
              if (!syncRes.ok && syncRes.error) {
                const syncWarn = `[colab-runner] 中途增量同步失败（下次重试，不中断计算）：${syncRes.error}`;
                pushLines(syncWarn);
                appendJobLog(syncWarn + '\n');
              }
            }
          }

          if (parsed.state === 'done') {
            finalState = 'done';
            const done = parsed.done || {};
            absorbMem(done);
            exitCode = Number.isFinite(Number(done.exitCode)) ? Math.trunc(Number(done.exitCode)) : 1;
            scriptFailed = Number.isInteger(done.exitCode) && done.exitCode !== 0;
            oomKillCount = Number(done.oomKillCount) || 0;
            oomSuspected = Boolean(done.oomSuspected) || isOomExitCode(exitCode);
            if (exitCode === 0) {
              ok = true;
            } else if (oomSuspected) {
              errMsg = formatOomMessage({ exitCode, memTotalMiB, peakHostMemMiB, peakProcRssMiB, oomKillCount });
            } else {
              errMsg = `远端命令退出码 ${exitCode}`;
            }
            if (parsed.dl) finalDownloadPrepared = parsed.dl;
            break;
          }

          if (parsed.state === 'dead') {
            finalState = 'dead';
            exitCode = 1;
            errMsg = 'Colab 远端进程异常消失（未写入退出码，可能内核/容器被强制回收或 OOM）';
            oomSuspected = true;
            if (parsed.dl) finalDownloadPrepared = parsed.dl;
            break;
          }

          if (!overtimeEmitted && (now() - startMs) >= maxDurationMs) markOvertime();
          // Drain bursty logs immediately before sleeping for the regular poll interval.
          if (logOffset < logTotalBytes) {
            continue;
          }
          const nextPollMs = (now() - startMs) >= stableAfterMs ? stablePollMs : pollMs;
          await doSleep(nextPollMs, execController.signal);
        }
      }

      // 3c) Final log drain & UNCONDITIONAL artifact recovery (even on non-zero exit / OOM / timeout!)
      const canFinalizeOnVm = launched && !cancelled && !(signal && signal.aborted);
      if (canFinalizeOnVm) {
        if (timedOut) {
          // Stop remote process group cleanly and collect partial outputs + remaining logs before colab stop.
          hbState.phase = 'downloading';
          const killPoll = await runPollOnce({
            prepareSync: Boolean(dlRemote && dlLocal && !gdriveReady),
            killJob: true,
            allowOnTimeout: true,
          }).catch(() => null);
          if (killPoll && killPoll.parsed) {
            absorbPollLog(killPoll.parsed);
            absorbMem(killPoll.parsed.done || killPoll.parsed.stat);
            if (killPoll.parsed.dl) finalDownloadPrepared = killPoll.parsed.dl;
          }
        } else if (finalState === 'done' || finalState === 'dead') {
          // Drain remaining stdout into job.log
          const unreadBytes = Math.max(0, logTotalBytes - logOffset);
          if (unreadBytes > 256 * 1024 && logFilePath) {
            const fullLogDir = path.join(logDir, '.ame_parts_tmp');
            fs.mkdirSync(fullLogDir, { recursive: true });
            const fullLogTmp = path.join(fullLogDir, `ame-colab-full-log-${runNonce}.log`);
            try {
              const logDl = await runTransferWithRetry(
                ['download', ...sessArgs, remoteLogPath, fullLogTmp],
                '下载完整运行日志 (job.log)',
                { signal: signal || undefined, timeoutMs: 120000 }
              );
              const logDlCode = logDl && typeof logDl.code === 'number' ? logDl.code : (logDl && logDl.ok ? 0 : 1);
              if (logDlCode === 0 && fs.existsSync(fullLogTmp)) {
                try {
                  fs.copyFileSync(fullLogTmp, logFilePath);
                  const tailBuf = fs.readFileSync(fullLogTmp);
                  pushLines(tailBuf.subarray(Math.max(0, tailBuf.length - 8192)).toString('utf8'));
                  logOffset = tailBuf.length;
                } catch {}
              }
            } finally {
              safeUnlink(fullLogTmp);
              safeRmdirIfEmpty(fullLogDir);
            }
          } else {
            for (let drain = 0; drain < 20 && logOffset < logTotalBytes; drain++) {
              const dr = await runPollOnce({ prepareSync: false, allowOnTimeout: true }).catch(() => null);
              if (!dr || !dr.parsed) break;
              const prevOff = logOffset;
              absorbPollLog(dr.parsed);
              if (logOffset <= prevOff) break;
            }
          }

          let usedGdriveFinal = false;
          if (dlRemote && dlLocal && gdriveReady) {
            hbState.phase = 'uploading_gdrive';
            const pushFinal = await pushOutputsToGdrive({ minAgeSec: 0, cleanupConf: true, allowOnTimeout: true });
            if (pushFinal.ok) {
              usedGdriveFinal = true;
              const mb = (pushFinal.totalBytes / (1024 * 1024)).toFixed(1);
              if (!pushFinal.empty) {
                const fNote = `[colab-runner] 最终产物已推上 Google Drive（${pushFinal.changedCount} 个文件，${mb} MiB）`;
                pushLines(fNote);
                appendJobLog(fNote + '\n');
              }
              // All outputs are safely spooled in Google Drive -> immediately release or stop the GPU before pulling to NAS!
              const reusableNow = reuseSession === true || (reuseSession === 'auto' && ['A100', 'H100', 'G4'].includes(selectedGpu));
              const canKeepNow = ((ok && keepSessionOnSuccess) || ((ok || scriptFailed) && reusableNow))
                && !sessionGone && Boolean(sessionId) && !timedOut && !cancelled && !(signal && signal.aborted);
              if (canKeepNow) {
                sessionHandedOff = true;
                sessionKept = false;
                stopped = false;
                hbState.phase = 'pulling_gdrive';
                const relNote = `[colab-runner] 产物已安全入云盘，提前释放 ${selectedGpu} (${sessionId}) 供下一单立即点火，后台流式拉回 NAS`;
                pushLines(relNote);
                appendJobLog(relNote + '\n');
                emitHeartbeat({ phase: 'pulling_gdrive', gpuReleased: true, gpu: selectedGpu, sessionId, reusableSessionId: sessionId });
              } else if (sessionId) {
                hbState.phase = 'stopping';
                const stopRes = await stopSessionBestEffort(sessionId);
                stoppedEarly = true;
                stopped = stopRes.stopped;
                stopError = stopRes.stopError;
                hbState.phase = 'pulling_gdrive';
                const stopNote = `[colab-runner] 产物已安全入云盘，已提前 colab stop 停表止损，网关后台流式拉回 NAS`;
                pushLines(stopNote);
                appendJobLog(stopNote + '\n');
                emitHeartbeat({ phase: 'pulling_gdrive', gpuReleased: true, gpu: selectedGpu, sessionId: '' });
              }
              if (gdriveHasPendingPull || !pushFinal.empty) {
                const pullFinal = await pullOutputsFromGdrive({ removeEmptyRoot: true, allowOnTimeout: true });
                if (!pullFinal.ok) {
                  if (ok) {
                    ok = false;
                    exitCode = 1;
                    errMsg = `从 Google Drive 拉回产物失败：${pullFinal.error || 'rclone move error'}`;
                  } else if (pullFinal.error) {
                    const pWarn = `[colab-runner] 失败后从 Google Drive 抢救拉取未完全成功：${pullFinal.error}`;
                    pushLines(pWarn);
                    appendJobLog(pWarn + '\n');
                  }
                }
              }
            } else if (pushFinal.missing) {
              usedGdriveFinal = true;
              if (ok) {
                ok = false;
                exitCode = 1;
                errMsg = `远端产物不存在：${dlRemote}`;
              }
            } else {
              const fbWarn = `[colab-runner] Google Drive 最终推盘失败（${pushFinal.error}），自动回退 32MB×${dlConcurrency} 并发直传通道`;
              pushLines(fbWarn);
              appendJobLog(fbWarn + '\n');
            }
          }

          if (!usedGdriveFinal && dlRemote && dlLocal && !finalDownloadPrepared) {
            hbState.phase = 'downloading';
            const prep = await runPollOnce({ prepareSync: true, allowOnTimeout: true }).catch(() => null);
            if (prep && prep.parsed) {
              absorbPollLog(prep.parsed);
              if (prep.parsed.dl) finalDownloadPrepared = prep.parsed.dl;
            }
          }
        }

        if (dlRemote && dlLocal && finalDownloadPrepared) {
          hbState.phase = 'downloading';
          const dlRes = await downloadPrepared(finalDownloadPrepared, { allowOnTimeout: true });
          if (!dlRes.ok) {
            if (ok) {
              // Exit 0 but final download failed -> fail the job so missing artifacts are never silent.
              ok = false;
              exitCode = 1;
              errMsg = dlRes.error || '下载产物失败';
            } else if (!dlRes.missing && dlRes.error) {
              const dlNote = `[colab-runner] 失败后抢救下载未完全成功：${dlRes.error}`;
              pushLines(dlNote);
              appendJobLog(dlNote + '\n');
            }
          }
        }
      }
    } catch (e) {
      scriptFailed = false;
      ok = false;
      if (!errMsg) {
        errMsg = cleanStr((e && e.message) || 'Colab 作业执行异常', 220);
      }
    } finally {
      clearTimeout(timeoutTimer);
      if (signal) {
        try { signal.removeEventListener('abort', onExternalAbort); } catch {}
      }
      for (const f of localTempFiles) safeUnlink(f);

      // A reported script exit is distinct from upload, transport or VM failure.
      if (sessionHandedOff || stoppedEarly) {
        // GPU session was already handed off to the hold pool or cleanly stopped before Drive-to-NAS pull.
      } else {
        const reusable = reuseSession === true || (reuseSession === 'auto' && ['A100', 'H100', 'G4'].includes(selectedGpu));
        if (((ok && keepSessionOnSuccess) || ((ok || scriptFailed) && reusable)) && !sessionGone && sessionId && !timedOut && !cancelled && !(signal && signal.aborted)) {
          sessionKept = true;
          stopped = false;
        } else {
          // Unconditionally stop the cloud runtime to prevent CCU billing leaks.
          hbState.phase = 'stopping';
          const stopRes = await stopSessionBestEffort(sessionId);
          stopped = stopRes.stopped;
          stopError = stopRes.stopError;
        }
      }
    }

    if (timedOut) {
      ok = false;
      exitCode = 124;
      errMsg = `Colab 作业超过最大时长上限（${maxDurMin} 分钟），已强制终止并释放运行时`;
    } else if (cancelled) {
      ok = false;
      const effReason = abortReason || normalizeAbortReason(signal);
      exitCode = effReason === 'idle-timeout' ? 124 : 130;
      errMsg = describeAbortError(effReason, 'running', Boolean(sessionId));
    }

    // Write explicit _INCOMPLETE.json marker whenever a job did not exit 0 so partial artifacts are never mistaken for complete.
    if (!ok && logDir) {
      try {
        fs.mkdirSync(logDir, { recursive: true });
        incompleteMarkerPath = path.join(logDir, '_INCOMPLETE.json');
        fs.writeFileSync(incompleteMarkerPath, JSON.stringify({
          jobId,
          status: timedOut ? 'timeout' : (cancelled ? (abortReason && abortReason !== 'cancelled' ? 'aborted' : 'cancelled') : 'failed'),
          incomplete: true,
          exitCode,
          ...(abortReason ? { abortReason } : {}),
          oomSuspected,
          oomKillCount,
          memTotalMiB,
          peakHostMemMiB,
          peakProcRssMiB,
          downloadedFiles,
          logPath: logFilePath,
          error: errMsg,
          at: new Date(now()).toISOString(),
        }, null, 2) + '\n', 'utf8');
        if (downloadedFiles > 0 && !cancelled) {
          errMsg = errMsg
            ? `${errMsg}（已抢救下载 ${downloadedFiles} 个产物文件到输出目录，并写入 _INCOMPLETE.json）`
            : `已抢救下载 ${downloadedFiles} 个产物文件到输出目录，并写入 _INCOMPLETE.json`;
        }
      } catch {}
    }

    if (!sessionKept && !sessionHandedOff && !stopped && stopError) {
      const warn = `警告：colab stop 失败（${stopError}），请人工核查运行时状态`;
      errMsg = errMsg ? `${errMsg}；${warn}` : warn;
    }

    const memPeakGiB = (peakHostMemMiB || peakProcRssMiB)
      ? Math.round(((peakHostMemMiB || peakProcRssMiB) / 1024) * 10) / 10
      : null;

    return {
      ok,
      exitCode,
      gpu: selectedGpu,
      triedGpus,
      droppedGpus,
      acquireAttempts,
      acquireEvents,
      sessionId,
      reusedSession,
      sessionKept,
      sessionHandedOff,
      overtime: overtimeEmitted,
      timedOut,
      cancelled: cancelled && (!abortReason || abortReason === 'cancelled'),
      ...(abortReason ? { abortReason } : {}),
      stopped,
      stopError,
      oomSuspected,
      oomKillCount,
      memTotalMiB,
      peakHostMemMiB,
      peakProcRssMiB,
      memPeakGiB,
      logPath: logFilePath,
      incompleteMarkerPath,
      downloadedFiles,
      usage,
      durationMs: Math.max(0, now() - startMs),
      tail: rolling.join('\n').slice(-2000),
      error: errMsg,
    };
  } finally {
    if (unclaimedReuse) await stopSessionBestEffort(unclaimedReuse);
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
  }
}

module.exports = {
  findColabBin,
  buildColabEnv,
  parseControlFallbackProxies,
  stripUpdateBanner,
  parseColabUsage,
  parseSessionId,
  buildSessionName,
  classifyProvisionError,
  computeAcquireBackoffMs,
  sleepWithSignal,
  normalizeUploadSpec,
  normalizeRemotePath,
  isOomExitCode,
  isSessionGoneError,
  buildExecWrapperScript,
  parseExecMarkers,
  buildDetachedLaunchScript,
  buildDetachedPollScript,
  parseLaunchMarker,
  parsePollMarker,
  stopColabSession,
  probeColabUsage,
  runColabJob,
  DEFAULT_FALLBACK_GPUS,
  DEFAULT_MAX_DURATION_MIN,
  DEFAULT_MIN_BALANCE_CCU,
  DEFAULT_ACQUIRE_WAIT_SEC,
  MAX_ACQUIRE_WAIT_SEC,
  MAX_ACQUIRE_RETRIES,
  DEFAULT_MAX_POLL_DISCONNECT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STABLE_POLL_INTERVAL_MS,
  DEFAULT_IDLE_WARN_MIN,
  DEFAULT_DOWNLOAD_CONCURRENCY,
  DEFAULT_SYNC_INTERVAL_MS,
};
