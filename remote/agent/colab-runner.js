// Pure deterministic Google Colab CLI runner (zero LLM tokens).
// Supports CCU usage probing, quota-floor guard, smart GPU provisioning with
// classified backoff retry & fallback (H100 -> A100 -> G4 -> L4 -> T4),
// upload (file & auto-tarred dir) -> exec (Python wrapper with --timeout 0 & nonce exit code)
// -> download (file & auto-tarred dir), heartbeat callbacks, timeout/abort handling,
// and guaranteed try/finally `colab stop` billing stop-loss.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const child_process = require('child_process');

const DEFAULT_FALLBACK_GPUS = ['L4', 'T4'];
const DEFAULT_MAX_DURATION_MIN = 120;
const DEFAULT_MIN_BALANCE_CCU = 15;
const DEFAULT_HEARTBEAT_MS = 60000;
const DEFAULT_ACQUIRE_WAIT_SEC = 30;
const MAX_ACQUIRE_WAIT_SEC = 180;
const MAX_ACQUIRE_RETRIES = 30;
const COLAB_NEW_TIMEOUT_MS = 150000;
const COLAB_CLI_REQUEST_TIMEOUT_SEC = '120';
const DEFAULT_UPLOAD_CHUNK_BYTES = 6 * 1024 * 1024;
const DEFAULT_DOWNLOAD_CHUNK_BYTES = 10 * 1024 * 1024;
const TRANSFER_MAX_RETRIES = 3;
const TRANSFER_RETRY_DELAY_MS = 3000;
const STOP_MAX_RETRIES = 3;
const STOP_RETRY_DELAY_MS = 2000;

function cleanStr(v, max = 300) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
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

  // Try JSON format first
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

// Classify `colab new` failure output to guide GPU retry & fallback safely.
// Returns:
//   'entitlement' -> account lacks quota/entitlement for this GPU (400); drop from candidates
//   'cooldown'    -> rate-limited / account usage limit (429 / usage limits); abort retry loop to protect account
//   'capacity'    -> temporary capacity / 412 / 5xx / timeout; eligible for fallback & backoff retry
function classifyProvisionError(errText) {
  const s = String(errText || '');
  if (/not have quota or entitlement|backend rejected accelerator|invalid\s+--gpu|unsupported.*accelerator|\b400\b.*bad\s*request/i.test(s)) {
    return 'entitlement';
  }
  if (/too many requests|\b429\b|rate\s*limit|usage\s+limits?\s+reached|cannot\s+currently\s+connect\s+to\s+a\s+gpu\s+due\s+to\s+usage\s+limits|cooldown/i.test(s)) {
    return 'cooldown';
  }
  return 'capacity';
}

function computeAcquireBackoffMs(roundIndex, baseWaitSec, rng = Math.random) {
  const base = Number.isFinite(Number(baseWaitSec)) && Number(baseWaitSec) > 0
    ? Math.min(MAX_ACQUIRE_WAIT_SEC, Math.max(1, Number(baseWaitSec)))
    : DEFAULT_ACQUIRE_WAIT_SEC;
  const scaled = Math.min(MAX_ACQUIRE_WAIT_SEC, base * Math.pow(1.5, Math.max(0, roundIndex)));
  const r = typeof rng === 'function' ? Number(rng()) : 0.5;
  const jitter = 0.85 + Math.min(1, Math.max(0, Number.isFinite(r) ? r : 0.5)) * 0.3; // [0.85, 1.15]
  return Math.max(500, Math.round(scaled * jitter * 1000));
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
    const timer = setTimeout(done, ms);
    if (timer.unref) timer.unref();
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

// Parse upload spec: supports "/local/path.tar.gz" or "/local/path.tar.gz:/content/target.tar.gz"
// while safely preserving Windows drive letters like "C:\foo\bar.bin".
function normalizeUploadSpec(spec) {
  const raw = cleanStr(String(spec || ''), 600);
  if (!raw) return null;
  let localPath = raw;
  let remotePath = '';

  // Find a colon separator that is NOT a Windows drive letter (index 1 followed by \ or /)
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

function normalizeRemotePath(remotePath) {
  const raw = cleanStr(remotePath, 400);
  if (!raw) return '';
  if (raw.startsWith('/')) return raw;
  return `/content/${raw.replace(/^\.\/+/, '')}`;
}

function buildExecWrapperScript({
  command,
  nonce,
  chunkedUploads = [],
  dirUploads = [],
  downloadPath = '',
  downloadChunkBytes = DEFAULT_DOWNLOAD_CHUNK_BYTES,
}) {
  const exitPrefix = `__AME_COLAB_EXIT_${nonce}=`;
  const dlFilePrefix = `__AME_COLAB_DL_FILE_${nonce}=`;
  const dlArchivePrefix = `__AME_COLAB_DL_ARCHIVE_${nonce}=`;
  const dlPartsPrefix = `__AME_COLAB_DL_PARTS_${nonce}=`;
  const dlMissingPrefix = `__AME_COLAB_DL_MISSING_${nonce}=`;
  const dlNorm = downloadPath ? normalizeRemotePath(downloadPath) : '';
  const dlArchivePath = `/content/_ame_dl_${nonce}.tar.gz`;
  const dlChunkLimit = Number.isFinite(Number(downloadChunkBytes)) && Number(downloadChunkBytes) > 0
    ? Math.trunc(Number(downloadChunkBytes))
    : DEFAULT_DOWNLOAD_CHUNK_BYTES;

  const lines = [
    'import json, os, sys, tarfile, subprocess, traceback',
    'os.makedirs("/content", exist_ok=True)',
    'os.chdir("/content")',
  ];

  if (Array.isArray(chunkedUploads) && chunkedUploads.length) {
    lines.push(`_ame_chunked_uploads = ${JSON.stringify(chunkedUploads)}`);
    lines.push('for _cu in _ame_chunked_uploads:');
    lines.push('    _target = _cu["remotePath"]');
    lines.push('    os.makedirs(os.path.dirname(_target) or "/content", exist_ok=True)');
    lines.push('    with open(_target, "wb") as _out:');
    lines.push('        for _part in _cu["parts"]:');
    lines.push('            with open(_part, "rb") as _inp:');
    lines.push('                while True:');
    lines.push('                    _buf = _inp.read(1048576)');
    lines.push('                    if not _buf: break');
    lines.push('                    _out.write(_buf)');
    lines.push('            try: os.remove(_part)');
    lines.push('            except OSError: pass');
  }

  if (Array.isArray(dirUploads) && dirUploads.length) {
    lines.push(`_ame_dir_uploads = ${JSON.stringify(dirUploads)}`);
    lines.push('for _item in _ame_dir_uploads:');
    lines.push('    _arc = _item["archiveRemote"]');
    lines.push('    _dst = _item["extractDir"]');
    lines.push('    os.makedirs(_dst, exist_ok=True)');
    lines.push('    with tarfile.open(_arc, "r:gz") as _tf:');
    lines.push('        try: _tf.extractall(_dst, filter="data")');
    lines.push('        except TypeError: _tf.extractall(_dst)');
    lines.push('    try: os.remove(_arc)');
    lines.push('    except OSError: pass');
  }

  lines.push(`_ame_cmd = ${JSON.stringify(String(command || ''))}`);
  lines.push('_ame_rc = 1');
  lines.push('try:');
  lines.push('    _ame_proc = subprocess.Popen(');
  lines.push('        ["bash", "-lc", _ame_cmd],');
  lines.push('        cwd="/content",');
  lines.push('        stdout=subprocess.PIPE,');
  lines.push('        stderr=subprocess.STDOUT,');
  lines.push('        text=True,');
  lines.push('        bufsize=1,');
  lines.push('    )');
  lines.push('    if _ame_proc.stdout is not None:');
  lines.push('        for _ame_line in _ame_proc.stdout:');
  lines.push('            sys.stdout.write(_ame_line)');
  lines.push('            sys.stdout.flush()');
  lines.push('    _ame_rc = _ame_proc.wait()');
  lines.push('except Exception:');
  lines.push('    traceback.print_exc()');
  lines.push('    _ame_rc = 1');

  if (dlNorm) {
    lines.push('if _ame_rc == 0:');
    lines.push(`    _ame_dl = ${JSON.stringify(dlNorm)}.rstrip("/") or "/content"`);
    lines.push(`    _ame_chunk_limit = ${dlChunkLimit}`);
    lines.push('    _ame_src = ""');
    lines.push('    _ame_is_arc = False');
    lines.push('    if os.path.isdir(_ame_dl):');
    lines.push(`        _ame_src = ${JSON.stringify(dlArchivePath)}`);
    lines.push('        _ame_is_arc = True');
    lines.push('        with tarfile.open(_ame_src, "w:gz") as _tf:');
    lines.push('            for _entry in os.listdir(_ame_dl):');
    lines.push('                _tf.add(os.path.join(_ame_dl, _entry), arcname=_entry)');
    lines.push('    elif os.path.isfile(_ame_dl):');
    lines.push('        _ame_src = _ame_dl');
    lines.push('    else:');
    lines.push(`        print(${JSON.stringify(dlMissingPrefix)} + _ame_dl, flush=True)`);
    lines.push('    if _ame_src:');
    lines.push('        _ame_sz = os.path.getsize(_ame_src)');
    lines.push('        if _ame_sz > _ame_chunk_limit:');
    lines.push('            _ame_parts = []');
    lines.push('            with open(_ame_src, "rb") as _rf:');
    lines.push('                _pidx = 0');
    lines.push('                while True:');
    lines.push('                    _chunk = _rf.read(_ame_chunk_limit)');
    lines.push('                    if not _chunk: break');
    lines.push(`                    _ppath = f"/content/_ame_dl_${nonce}.part{_pidx:03d}"`);
    lines.push('                    with open(_ppath, "wb") as _wf: _wf.write(_chunk)');
    lines.push('                    _ame_parts.append(_ppath)');
    lines.push('                    _pidx += 1');
    lines.push('            if _ame_is_arc:');
    lines.push('                try: os.remove(_ame_src)');
    lines.push('                except OSError: pass');
    lines.push(`            print(${JSON.stringify(dlPartsPrefix)} + json.dumps({"parts": _ame_parts, "isArchive": _ame_is_arc, "fileName": os.path.basename(_ame_src), "totalBytes": _ame_sz}), flush=True)`);
    lines.push('        elif _ame_is_arc:');
    lines.push(`            print(${JSON.stringify(dlArchivePrefix)} + _ame_src, flush=True)`);
    lines.push('        else:');
    lines.push(`            print(${JSON.stringify(dlFilePrefix)} + _ame_src, flush=True)`);
  }

  lines.push(`print(${JSON.stringify(exitPrefix)} + str(_ame_rc), flush=True)`);
  return lines.join('\n') + '\n';
}

function parseExecMarkers(stdout, nonce) {
  const text = String(stdout || '');
  const esc = String(nonce || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rcRe = new RegExp(`__AME_COLAB_EXIT_${esc}=(-?\\d+)`, 'g');
  let exitCode = null;
  let m;
  while ((m = rcRe.exec(text)) !== null) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) exitCode = Math.trunc(n);
  }
  const fileMatch = new RegExp(`__AME_COLAB_DL_FILE_${esc}=([^\\r\\n]+)`).exec(text);
  const archiveMatch = new RegExp(`__AME_COLAB_DL_ARCHIVE_${esc}=([^\\r\\n]+)`).exec(text);
  const partsMatch = new RegExp(`__AME_COLAB_DL_PARTS_${esc}=([^\\r\\n]+)`).exec(text);
  const missingMatch = new RegExp(`__AME_COLAB_DL_MISSING_${esc}=([^\\r\\n]+)`).exec(text);
  let downloadParts = null;
  if (partsMatch) {
    try {
      const parsed = JSON.parse(partsMatch[1].trim());
      if (parsed && Array.isArray(parsed.parts) && parsed.parts.length) {
        downloadParts = parsed;
      }
    } catch {}
  }
  return {
    exitCode,
    downloadFile: fileMatch ? fileMatch[1].trim() : '',
    downloadArchive: archiveMatch ? archiveMatch[1].trim() : '',
    downloadParts,
    downloadMissing: missingMatch ? missingMatch[1].trim() : '',
  };
}

function defaultExecFn(bin, args, opts = {}) {
  return new Promise((resolve) => {
    const cwd = (typeof opts.cwd === 'string' && opts.cwd.trim() && fs.existsSync(opts.cwd.trim()))
      ? opts.cwd.trim()
      : undefined;
    const mergedEnv = opts.env ? { ...process.env, ...opts.env } : process.env;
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

    const onAbort = () => {
      killChild();
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        killChild();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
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
        stdout = (stdout + s).slice(-32000);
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
  return /408\s+client\s+error|request\s+timeout|connection\s+aborted|connectionreseterror|connection\s+reset|econnreset|etimedout|timed\s*out|temporarily\s+unavailable|remote\s+end\s+closed|ssl.*eof|bad\s+gateway|502|503|504/i.test(String(text || ''));
}

function splitFileToTempChunks(filePath, chunkBytes, prefix) {
  const stat = fs.statSync(filePath);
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
      const partPath = path.join(os.tmpdir(), `${prefix}-${String(idx).padStart(3, '0')}.part`);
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

  let lastResult = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await run(bin, ['usage'], { timeoutMs: opts.timeoutMs || 20000 });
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
        if (attempt < maxAttempts && isTransientNetError(combined)) {
          await doSleep(retryDelayMs, opts.signal);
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
      if (attempt < maxAttempts && isTransientNetError(errText)) {
        await doSleep(retryDelayMs, opts.signal);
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
      if (attempt < maxAttempts && isTransientNetError(errText)) {
        await doSleep(retryDelayMs, opts.signal);
        continue;
      }
      return lastResult;
    }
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

function sessionFlagArgs(sessionId) {
  return sessionId ? ['--session', sessionId] : [];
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

function tarExtractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const res = child_process.spawnSync('tar', ['-xzf', archivePath, '-C', destDir], {
    windowsHide: true,
    encoding: 'utf8',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(cleanStr(res.stderr || res.stdout || `tar extract exit ${res.status}`, 200));
  }
}

async function runColabJob({
  jobId = '',
  gpu = 'A100',
  fallbackGpus = DEFAULT_FALLBACK_GPUS,
  highMem = false,
  acquireRetries = 0,
  acquireWaitSec = DEFAULT_ACQUIRE_WAIT_SEC,
  acquireTimeoutMin = 0,
  command = '',
  cwd = '',
  uploadPaths = [],
  downloadPath = '',
  outputDir = '',
  uploadChunkBytes = DEFAULT_UPLOAD_CHUNK_BYTES,
  downloadChunkBytes = DEFAULT_DOWNLOAD_CHUNK_BYTES,
  maxDurationMin = DEFAULT_MAX_DURATION_MIN,
  minBalanceCcu = DEFAULT_MIN_BALANCE_CCU,
  onHeartbeat = null,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS,
  stopRetryDelayMs = STOP_RETRY_DELAY_MS,
  signal = null,
  execFn = null,
  sleepFn = null,
  rng = Math.random,
  nonce = '',
  bin = null,
  now = () => Date.now(),
} = {}) {
  const startMs = now();
  const cmdStr = cleanStr(command, 8000);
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
  const runNonce = cleanStr(nonce, 24) || crypto.randomBytes(6).toString('hex');
  const stopDelayMs = Number.isFinite(Number(stopRetryDelayMs)) && Number(stopRetryDelayMs) >= 0
    ? Number(stopRetryDelayMs)
    : STOP_RETRY_DELAY_MS;

  const hbState = {
    phase: 'probing',
    gpu: '',
    sessionId: '',
    round: 0,
    maxRetries,
    acquireAttempts: 0,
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
        elapsedMs: Math.max(0, now() - startMs),
        ...extra,
      });
    } catch {}
  };

  // Start periodic heartbeat BEFORE quota probe and GPU provisioning so long acquire loops never trip lease timeout.
  let hbTimer = null;
  if (typeof onHeartbeat === 'function' && heartbeatIntervalMs > 0) {
    hbTimer = setInterval(() => emitHeartbeat(), heartbeatIntervalMs);
    if (hbTimer.unref) hbTimer.unref();
  }

  try {
  // 1) Pre-flight CCU balance red-line check (with transient network retry)
  const usage = await probeColabUsage(run, { bin: colabBin, now, sleepFn: doSleep, signal });
  if (signal && signal.aborted) {
    return {
      ok: false,
      exitCode: 130,
      error: '作业在申请 Colab 运行时前已被取消',
      cancelled: true,
      triedGpus: [],
      acquireAttempts: 0,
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
      rejectedByQuota: true,
      stopped: false,
      durationMs: Math.max(0, now() - startMs),
      tail: '',
    };
  }

  // 2) Provision runtime with explicit session name, GPU fallback & classified backoff retry
  const gpuCandidates = normalizeGpuList(gpu, fallbackGpus);
  const activeCandidates = [...gpuCandidates];
  const droppedGpus = [];
  const triedGpus = [];
  const desiredSession = buildSessionName(jobId, runNonce);
  let selectedGpu = '';
  let sessionId = '';
  let lastNewErr = '';
  let cooldownHit = false;
  let acquireAttempts = 0;
  let mayHaveLeakedSession = false;

  const isSessionAlreadyGone = (text) =>
    /not\s+found|no\s+such\s+session|does\s+not\s+exist|already\s+stopped|no\s+active\s+session/i.test(String(text || ''));

  const stopSessionBestEffort = async (sid) => {
    if (!sid) return { stopped: false, stopError: '' };
    let lastStopErr = '';
    for (let attempt = 1; attempt <= STOP_MAX_RETRIES; attempt++) {
      try {
        const stopArgs = ['stop', ...sessionFlagArgs(sid)];
        const stopRes = await run(colabBin, stopArgs, { timeoutMs: 30000 });
        const stopCode = stopRes && typeof stopRes.code === 'number' ? stopRes.code : (stopRes && stopRes.ok ? 0 : 1);
        if (stopCode === 0) return { stopped: true, stopError: '' };
        lastStopErr = cleanStr(stripUpdateBanner((stopRes && (stopRes.stderr || stopRes.stdout)) || `colab stop exit ${stopCode}`), 180);
        if (isSessionAlreadyGone(lastStopErr)) {
          return { stopped: false, stopError: lastStopErr };
        }
      } catch (e) {
        lastStopErr = cleanStr((e && e.message) || 'colab stop 异常', 180);
      }
      if (attempt < STOP_MAX_RETRIES && stopDelayMs > 0) {
        // Never pass the aborted job signal into stop-loss backoff sleep.
        await doSleep(stopDelayMs);
      }
    }
    return { stopped: false, stopError: lastStopErr };
  };

  hbState.phase = 'acquiring';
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

      try {
        const res = await run(colabBin, newArgs, {
          cwd,
          timeoutMs: COLAB_NEW_TIMEOUT_MS,
          signal,
          env: { COLAB_CLI_REQUEST_TIMEOUT: COLAB_CLI_REQUEST_TIMEOUT_SEC },
        });
        const code = res && typeof res.code === 'number' ? res.code : (res && res.ok ? 0 : 1);
        if (code === 0) {
          selectedGpu = candidate;
          const parsedSid = parseSessionId(res && res.stdout);
          sessionId = parsedSid || desiredSession;
          hbState.sessionId = sessionId;
          break;
        }
        if ((res && res.timedOut) || (signal && signal.aborted)) {
          mayHaveLeakedSession = true;
        }
        if (signal && signal.aborted) break;
        const rawErr = stripUpdateBanner((res && (res.stderr || res.stdout)) || `exit ${code}`);
        lastNewErr = cleanStr(rawErr, 240);
        const errKind = classifyProvisionError(rawErr);
        if (errKind === 'entitlement') {
          droppedGpus.push(candidate);
          activeCandidates.splice(idx, 1);
          idx--;
        } else if (errKind === 'cooldown') {
          cooldownHit = true;
          break;
        }
      } catch (e) {
        if (signal && signal.aborted) {
          mayHaveLeakedSession = true;
          break;
        }
        lastNewErr = cleanStr((e && e.message) || 'colab new 异常', 240);
        const errKind = classifyProvisionError(lastNewErr);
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

  if (signal && signal.aborted) {
    const sidToStop = sessionId || (mayHaveLeakedSession ? desiredSession : '');
    let stopRes = { stopped: false, stopError: '' };
    if (sidToStop) {
      hbState.phase = 'stopping';
      stopRes = await stopSessionBestEffort(sidToStop);
    }
    const baseErr = sidToStop ? '作业在申请 Colab 运行时期间已被取消并释放运行时' : '作业在申请 Colab 运行时前已被取消';
    const warn = (!stopRes.stopped && stopRes.stopError && sessionId)
      ? `；警告：colab stop 失败（${stopRes.stopError}），请人工核查运行时状态`
      : '';
    return {
      ok: false,
      exitCode: 130,
      error: baseErr + warn,
      cancelled: true,
      gpu: selectedGpu,
      triedGpus,
      droppedGpus,
      acquireAttempts,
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
      ? '触发账号限流/使用配额冷却，已立即停止重试保护账号'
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

  // 3) Execute lifecycle inside try/finally to guarantee `colab stop` and temp cleanup
  const rolling = [];
  const pushLines = (text) => {
    if (!text) return;
    for (const line of String(text).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^\s*\[colab\]\s*(?:A new version of Colab CLI|Run 'colab update'|To silence this check)/i.test(trimmed)) {
        continue;
      }
      if (trimmed.includes(`__AME_COLAB_EXIT_${runNonce}=`)
        || trimmed.includes(`__AME_COLAB_DL_FILE_${runNonce}=`)
        || trimmed.includes(`__AME_COLAB_DL_ARCHIVE_${runNonce}=`)
        || trimmed.includes(`__AME_COLAB_DL_PARTS_${runNonce}=`)
        || trimmed.includes(`__AME_COLAB_DL_MISSING_${runNonce}=`)) {
        continue;
      }
      rolling.push(line);
      if (rolling.length > 40) rolling.shift();
    }
  };
  const runLogged = async (args, extraOpts = {}) => {
    let streamed = false;
    const res = await run(colabBin, args, {
      cwd,
      signal: execController.signal,
      ...extraOpts,
      onOutput: (chunk) => {
        streamed = true;
        pushLines(chunk);
      },
    });
    if (!streamed) {
      pushLines(res && res.stdout);
      pushLines(res && res.stderr);
    }
    return res;
  };

  const execController = new AbortController();
  let timedOut = false;
  let cancelled = false;
  let ok = false;
  let exitCode = 1;
  let errMsg = '';
  let stopped = false;
  let stopError = '';
  const localTempFiles = [];

  const onExternalAbort = () => {
    cancelled = true;
    execController.abort();
  };
  if (signal) {
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const maxDurationMs = Math.max(1, Math.round(maxDurMin * 60 * 1000));
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    execController.abort();
  }, maxDurationMs);

  const runTransferWithRetry = async (args, label) => {
    let lastRes = null;
    for (let attempt = 1; attempt <= TRANSFER_MAX_RETRIES; attempt++) {
      if (execController.signal.aborted) break;
      const res = await runLogged(args);
      const code = res && typeof res.code === 'number' ? res.code : (res && res.ok ? 0 : 1);
      lastRes = res;
      if (code === 0) return res;
      const errTxt = stripUpdateBanner((res && (res.stderr || res.stdout)) || '');
      if (attempt < TRANSFER_MAX_RETRIES && isTransientNetError(errTxt)) {
        pushLines(`[colab-runner] ${label} 第 ${attempt}/${TRANSFER_MAX_RETRIES} 次遇瞬态超时/断连，${TRANSFER_RETRY_DELAY_MS / 1000}s 后重试`);
        await doSleep(TRANSFER_RETRY_DELAY_MS, execController.signal);
        continue;
      }
      return res;
    }
    return lastRes;
  };

  try {
    const sessArgs = sessionFlagArgs(sessionId);
    const upChunkSize = Number.isFinite(Number(uploadChunkBytes)) && Number(uploadChunkBytes) > 0
      ? Math.trunc(Number(uploadChunkBytes))
      : DEFAULT_UPLOAD_CHUNK_BYTES;
    const dlChunkSize = Number.isFinite(Number(downloadChunkBytes)) && Number(downloadChunkBytes) > 0
      ? Math.trunc(Number(downloadChunkBytes))
      : DEFAULT_DOWNLOAD_CHUNK_BYTES;

    // 3a) Optional uploads (supports single file, local:remote, auto-tarred dirs, and chunked large uploads)
    const rawUploads = Array.isArray(uploadPaths)
      ? uploadPaths
      : (typeof uploadPaths === 'string' && uploadPaths.trim() ? [uploadPaths.trim()] : []);
    if (rawUploads.length) hbState.phase = 'uploading';
    const dirUploads = [];
    const chunkedUploads = [];

    for (let i = 0; i < rawUploads.length; i++) {
      if (execController.signal.aborted) break;
      const spec = normalizeUploadSpec(rawUploads[i]);
      if (!spec) continue;

      let uploadLocal = spec.localPath;
      let uploadRemote = spec.remotePath;

      let isDir = false;
      try {
        if (fs.existsSync(spec.localPath) && fs.statSync(spec.localPath).isDirectory()) {
          isDir = true;
        }
      } catch {}

      if (isDir) {
        const tmpArc = path.join(os.tmpdir(), `ame-colab-up-${runNonce}-${i}.tar.gz`);
        localTempFiles.push(tmpArc);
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
        const localParts = splitFileToTempChunks(uploadLocal, upChunkSize, `ame-colab-upchunk-${runNonce}-${i}`);
        localTempFiles.push(...localParts);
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
    }

    // 3b) Remote command execution via Python wrapper (`colab exec --timeout 0 -f <wrapper.py>`)
    hbState.phase = 'running';
    const dlRemote = cleanStr(downloadPath, 300);
    const dlLocal = cleanStr(outputDir, 500);
    let execMarkers = { exitCode: null, downloadFile: '', downloadArchive: '', downloadParts: null, downloadMissing: '' };

    if (!execController.signal.aborted) {
      const wrapperPath = path.join(os.tmpdir(), `ame-colab-exec-${runNonce}.py`);
      const wrapperCode = buildExecWrapperScript({
        command: cmdStr,
        nonce: runNonce,
        chunkedUploads,
        dirUploads,
        downloadPath: dlRemote && dlLocal ? dlRemote : '',
        downloadChunkBytes: dlChunkSize,
      });
      fs.writeFileSync(wrapperPath, wrapperCode, 'utf8');
      localTempFiles.push(wrapperPath);

      const execRes = await runLogged(['exec', ...sessArgs, '--timeout', '0', '-f', wrapperPath]);
      const cliCode = execRes && typeof execRes.code === 'number' ? execRes.code : (execRes && execRes.ok ? 0 : 1);

      if (cliCode !== 0) {
        exitCode = cliCode;
        errMsg = cleanStr(stripUpdateBanner((execRes && (execRes.stderr || execRes.stdout)) || `colab exec 退出码 ${cliCode}`), 220);
      } else {
        execMarkers = parseExecMarkers(execRes && execRes.stdout, runNonce);
        if (execMarkers.exitCode === null) {
          exitCode = 1;
          errMsg = 'Colab 远端执行异常中断（未收到退出码标记，可能内核崩溃或 VM 被回收）';
        } else if (execMarkers.exitCode !== 0) {
          exitCode = execMarkers.exitCode;
          errMsg = cleanStr(stripUpdateBanner((execRes && execRes.stderr) || `远端命令退出码 ${execMarkers.exitCode}`), 220);
        } else {
          exitCode = 0;
          ok = true;
        }
      }
    }

    // 3c) Optional artifact download (supports single file, auto-tarred directory, and chunked large downloads)
    if (ok && !execController.signal.aborted && dlRemote && dlLocal) {
      hbState.phase = 'downloading';
      if (execMarkers.downloadMissing) {
        ok = false;
        exitCode = 1;
        errMsg = `远端产物不存在：${execMarkers.downloadMissing}`;
      } else if (execMarkers.downloadParts) {
        const { parts, isArchive, fileName } = execMarkers.downloadParts;
        const looksLikeDirOut = dlLocal.endsWith('/') || dlLocal.endsWith('\\')
          || (fs.existsSync(dlLocal) && fs.statSync(dlLocal).isDirectory())
          || !path.extname(dlLocal)
          || isArchive;
        let localFileTarget = dlLocal;
        if (isArchive) {
          fs.mkdirSync(dlLocal, { recursive: true });
          localFileTarget = path.join(dlLocal, `_ame_dl_${runNonce}.tar.gz`);
          localTempFiles.push(localFileTarget);
        } else if (looksLikeDirOut) {
          fs.mkdirSync(dlLocal, { recursive: true });
          localFileTarget = path.join(dlLocal, fileName || path.basename(normalizeRemotePath(dlRemote)) || 'artifact.bin');
        } else {
          fs.mkdirSync(path.dirname(dlLocal), { recursive: true });
        }

        const localPartFiles = [];
        for (let p = 0; p < parts.length; p++) {
          if (execController.signal.aborted) break;
          const partLocal = path.join(os.tmpdir(), `ame-colab-dlchunk-${runNonce}-${String(p).padStart(3, '0')}.part`);
          localTempFiles.push(partLocal);
          localPartFiles.push(partLocal);
          const dlRes = await runTransferWithRetry(
            ['download', ...sessArgs, parts[p], partLocal],
            `下载产物分块 ${p + 1}/${parts.length}`
          );
          const dlCode = dlRes && typeof dlRes.code === 'number' ? dlRes.code : (dlRes && dlRes.ok ? 0 : 1);
          if (dlCode !== 0) {
            ok = false;
            exitCode = dlCode;
            errMsg = `下载产物分块失败 (${parts[p]} [${p + 1}/${parts.length}])：${cleanStr(stripUpdateBanner((dlRes && (dlRes.stderr || dlRes.stdout)) || `exit ${dlCode}`), 180)}`;
            break;
          }
        }

        if (ok && !execController.signal.aborted) {
          try {
            if (localPartFiles.every((f) => fs.existsSync(f))) {
              concatFilesToTarget(localPartFiles, localFileTarget);
              if (isArchive) {
                tarExtractArchive(localFileTarget, dlLocal);
              }
            }
          } catch (e) {
            ok = false;
            exitCode = 1;
            errMsg = `合并或解压分块产物失败 (${localFileTarget})：${cleanStr((e && e.message) || 'concat/extract error', 180)}`;
          }
        }
      } else {
        const isArchive = Boolean(execMarkers.downloadArchive);
        const remoteTarget = isArchive
          ? execMarkers.downloadArchive
          : (execMarkers.downloadFile || normalizeRemotePath(dlRemote));
        const looksLikeDirOut = dlLocal.endsWith('/') || dlLocal.endsWith('\\')
          || (fs.existsSync(dlLocal) && fs.statSync(dlLocal).isDirectory())
          || !path.extname(dlLocal)
          || isArchive;

        let localFileTarget = dlLocal;
        if (isArchive) {
          fs.mkdirSync(dlLocal, { recursive: true });
          localFileTarget = path.join(dlLocal, `_ame_dl_${runNonce}.tar.gz`);
          localTempFiles.push(localFileTarget);
        } else if (looksLikeDirOut) {
          fs.mkdirSync(dlLocal, { recursive: true });
          localFileTarget = path.join(dlLocal, path.basename(remoteTarget) || 'artifact.bin');
        } else {
          fs.mkdirSync(path.dirname(dlLocal), { recursive: true });
        }

        const dlRes = await runTransferWithRetry(
          ['download', ...sessArgs, remoteTarget, localFileTarget],
          `下载产物 (${path.basename(remoteTarget)})`
        );
        const dlCode = dlRes && typeof dlRes.code === 'number' ? dlRes.code : (dlRes && dlRes.ok ? 0 : 1);
        if (dlCode !== 0) {
          ok = false;
          exitCode = dlCode;
          errMsg = `下载产物失败 (${remoteTarget} -> ${localFileTarget})：${cleanStr(stripUpdateBanner((dlRes && (dlRes.stderr || dlRes.stdout)) || `exit ${dlCode}`), 180)}`;
        } else if (isArchive && fs.existsSync(localFileTarget)) {
          try {
            tarExtractArchive(localFileTarget, dlLocal);
          } catch (e) {
            ok = false;
            exitCode = 1;
            errMsg = `解压产物归档失败 (${localFileTarget} -> ${dlLocal})：${cleanStr((e && e.message) || 'tar extract error', 180)}`;
          }
        }
      }
    }
  } catch (e) {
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

    // Unconditionally stop the cloud runtime to prevent CCU billing leaks.
    hbState.phase = 'stopping';
    const stopRes = await stopSessionBestEffort(sessionId);
    stopped = stopRes.stopped;
    stopError = stopRes.stopError;
  }

  if (timedOut) {
    ok = false;
    exitCode = 124;
    errMsg = `Colab 作业超过最大时长上限（${maxDurMin} 分钟），已强制终止并释放运行时`;
  } else if (cancelled) {
    ok = false;
    exitCode = 130;
    errMsg = 'Colab 作业已被手动中止并释放运行时';
  }

  if (!stopped && stopError) {
    const warn = `警告：colab stop 失败（${stopError}），请人工核查运行时状态`;
    errMsg = errMsg ? `${errMsg}；${warn}` : warn;
  }

  return {
    ok,
    exitCode,
    gpu: selectedGpu,
    triedGpus,
    droppedGpus,
    acquireAttempts,
    sessionId,
    timedOut,
    cancelled,
    stopped,
    stopError,
    usage,
    durationMs: Math.max(0, now() - startMs),
    tail: rolling.join('\n').slice(-2000),
    error: errMsg,
  };
  } finally {
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
  }
}

module.exports = {
  findColabBin,
  stripUpdateBanner,
  parseColabUsage,
  parseSessionId,
  buildSessionName,
  classifyProvisionError,
  computeAcquireBackoffMs,
  normalizeUploadSpec,
  buildExecWrapperScript,
  parseExecMarkers,
  probeColabUsage,
  runColabJob,
  DEFAULT_FALLBACK_GPUS,
  DEFAULT_MAX_DURATION_MIN,
  DEFAULT_MIN_BALANCE_CCU,
  DEFAULT_ACQUIRE_WAIT_SEC,
};
