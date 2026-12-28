'use strict';
// Merged, low-rate Slurm queue polling per Sugon center, shared across processes (each Sugon job runs in its own
// cloud-job-runner process). Per center there is one cache file <dir>/<key>.json, refreshed at most once per interval
// by whichever waiting process takes <dir>/<key>.lock first, with ONE `squeue -u $USER` for all of the account's jobs
// (not `-j id1,id2`: on Slurm 24.05 that exits 1 for a single unknown id but 0 for several, so "gone" and "error" blur).
// A failed query (ssh down, slurmctld unreachable) is recorded as ok:false and never read as "the job has finished".
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_DIR = path.join(os.homedir(), '.ametyping', 'sugon-poll');
const DEFAULT_INTERVAL_MS = 60000;
const LOCK_STALE_MS = 2 * 60000;
const RC_MARK = '__AME_SQ_RC=';
const SQUEUE_CMD = `squeue -u $USER -h -o '%i|%T'; echo "${RC_MARK}$?"`;
// states squeue may still show for a job that has stopped
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT', 'NODE_FAIL', 'OUT_OF_MEMORY', 'PREEMPTED', 'BOOT_FAIL', 'DEADLINE']);

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const safeKey = (k) => String(k || 'default').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'default';

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const t = setTimeout(done, Math.max(0, ms));
    function done() { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); }
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

// squeue output -> { ok, states, error }. ok only when ssh worked AND squeue itself exited 0.
function parseSqueueSnapshot(res, stripBanner = (s) => s) {
  const out = stripBanner(String((res && res.stdout) || ''));
  const m = new RegExp(`${RC_MARK}(\\d+)`).exec(out);
  if (!res || !res.ok || !m) {
    return { ok: false, states: {}, error: String((res && (res.stderr || res.error)) || 'SSH 查询失败').trim().slice(-200) || 'SSH 查询失败' };
  }
  if (m[1] !== '0') return { ok: false, states: {}, error: `squeue 退出码 ${m[1]}：${String(res.stderr || '').trim().slice(-160)}` };
  const states = {};
  for (const line of out.split(/\r?\n/)) {
    const lm = /^\s*([0-9][0-9_\[\]-]*)\|([A-Z_]+)\s*$/.exec(line);
    if (lm) states[lm[1]] = lm[2];
  }
  return { ok: true, states, error: '' };
}

function tryLock(lockFile, now) {
  try {
    fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    try {
      const st = fs.statSync(lockFile);
      if (now() - st.mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lockFile); return tryLock(lockFile, () => 0); }
    } catch {}
    return false;
  }
}

// Wait for a center snapshot whose query started at or after `notBefore` (pass the previous result's at + 1 to get a
// newer one), refreshing it ourselves when it is due and nobody else is.
// -> { ok, at, state, error, aborted }; state '' with ok=true means the job is no longer in the queue.
async function waitForSlurmState({
  key, slurmJobId, notBefore = 0, runQuery, signal = null,
  dir = DEFAULT_DIR, intervalMs = DEFAULT_INTERVAL_MS, now = () => Date.now(), stripBanner,
} = {}) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const k = safeKey(key);
  const cacheFile = path.join(dir, `${k}.json`);
  const lockFile = path.join(dir, `${k}.lock`);
  const deadline = now() + Math.max(intervalMs * 2, intervalMs + 30000);
  const id = String(slurmJobId);
  while (true) {
    if (signal && signal.aborted) return { ok: false, aborted: true, at: 0, state: '', error: 'aborted' };
    const cache = readJson(cacheFile);
    // `at` is when that query STARTED: a snapshot begun before our sbatch returned may not list the job yet
    if (cache && Number(cache.at) >= notBefore) {
      return { ok: Boolean(cache.ok), at: Number(cache.at), state: cache.ok ? String((cache.states || {})[id] || '') : '', error: cache.error || '' };
    }
    const age = now() - ((cache && Number(cache.at)) || 0);
    if (age >= intervalMs && tryLock(lockFile, now)) {
      try {
        const at = now();
        const snap = parseSqueueSnapshot(await runQuery(SQUEUE_CMD), stripBanner);
        const tmp = `${cacheFile}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify({ at, ...snap }));
        fs.renameSync(tmp, cacheFile);
      } catch {} finally {
        try { fs.unlinkSync(lockFile); } catch {}
      }
      continue;
    }
    if (now() >= deadline) return { ok: false, at: now(), state: '', error: '等待合并轮询结果超时' };
    await abortableSleep(Math.min(5000, Math.max(5, intervalMs - age, intervalMs / 4)), signal);
  }
}

module.exports = { waitForSlurmState, parseSqueueSnapshot, abortableSleep, TERMINAL, SQUEUE_CMD, DEFAULT_INTERVAL_MS, DEFAULT_DIR };
