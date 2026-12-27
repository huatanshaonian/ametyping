'use strict';
// Crash/BSOD-safe JSON persistence helper with content deduplication, `.bak` fallback,
// `fs.fsyncSync(fd)` physical flush, and priority-aware debounced coalescing.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function parseHealthyJson(filePath) {
  let buf;
  try { buf = fs.readFileSync(filePath); } catch { return null; }
  if (!buf || buf.length < 2) return null;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) return null;
  }
  try {
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readJsonWithBackup(filePath) {
  if (!filePath) return null;
  return parseHealthyJson(filePath) || parseHealthyJson(filePath + '.bak');
}

function writeAtomicJson(filePath, obj, onWrite = null) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const data = JSON.stringify(obj);
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (parseHealthyJson(filePath)) {
      try { fs.copyFileSync(filePath, filePath + '.bak'); } catch {}
    }
    fs.renameSync(tmp, filePath);
    if (typeof onWrite === 'function') onWrite(filePath);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
  }
  return data;
}

function createDebouncedSaver({
  file,
  getData,
  delayMs = 500,
  disabled = () => false,
  onWrite = null,
} = {}) {
  const resolveFile = () => (typeof file === 'function' ? file() : file);
  let lastSig = '';
  let timer = null;
  let dueAt = Infinity;

  // Prime signature from initial disk state if valid so unchanged boot values don't rewrite disk
  try {
    const f = resolveFile();
    const existing = f ? parseHealthyJson(f) : null;
    if (existing) lastSig = JSON.stringify(existing);
  } catch {}

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      dueAt = Infinity;
    }
  }

  function flush() {
    clearTimer();
    if (disabled()) return false;
    const f = resolveFile();
    if (!f) return false;
    let dataObj;
    try { dataObj = getData(); } catch { return false; }
    let sig;
    try { sig = JSON.stringify(dataObj); } catch { return false; }
    if (sig === lastSig && fs.existsSync(f)) return false;
    try {
      writeAtomicJson(f, dataObj, onWrite);
      lastSig = sig;
      return true;
    } catch {
      return false;
    }
  }

  function save(opts = {}) {
    if (disabled()) return false;
    const wait = Number.isFinite(opts.delayMs) ? Math.max(0, opts.delayMs) : delayMs;
    if (wait === 0) return flush();
    const targetAt = Date.now() + wait;
    // Never push an already-scheduled earlier flush further into the future (e.g. a 60s drunk tick after a 500ms setting change);
    // DO shorten a pending slow timer when an interactive setting changes.
    if (timer && dueAt <= targetAt + 20) return false;
    clearTimer();
    dueAt = targetAt;
    timer = setTimeout(() => {
      timer = null;
      dueAt = Infinity;
      flush();
    }, wait);
    if (timer.unref) timer.unref();
    return true;
  }

  return {
    save,
    flush,
    hasPending: () => Boolean(timer),
  };
}

module.exports = {
  parseHealthyJson,
  readJsonWithBackup,
  writeAtomicJson,
  createDebouncedSaver,
};
