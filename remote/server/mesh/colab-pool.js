// Google Colab multi-GPU concurrent admission & multi-session idle hold pool.
// Google Colab allows multiple simultaneous runtimes on one account as long as their GPU models differ
// (requesting the same GPU model twice fails with HTTP 412). This module coordinates:
//   1) GPU-model-disjoint concurrent admission up to maxConcurrent (default 4), with automatic lock
//      contraction once a running job reports its acquired GPU (colabGpuActive).
//   2) Per-session idle hold pool (Map<sessionId, holdEntry>) so holding an A100 never gets clobbered
//      when an L4/G4/H100 job runs or enters the hold pool.
//   3) Direct hand-off: if an idle held session matches an incoming job's GPU candidates & highMem spec
//      (and the job did not opt out via reuseSession=false), hand the live card straight to that job.
'use strict';

const DEFAULT_COLAB_MAX_CONCURRENT = 4;
const HIGH_TIER_GPUS = new Set(['A100', 'H100', 'G4']);
const LOCKED_PHASES = new Set(['uploading', 'running', 'reconnecting', 'downloading', 'stopping']);

function normGpu(g) {
  return typeof g === 'string' ? g.trim().slice(0, 24).toUpperCase() : '';
}

function candidateGpusOf(job) {
  const out = [];
  if (!job || typeof job !== 'object') return ['A100'];
  const raw = [job.colabGpu || 'A100', ...(Array.isArray(job.fallbackGpus) ? job.fallbackGpus : [])];
  for (const item of raw) {
    const g = normGpu(String(item || ''));
    if (g && !out.includes(g)) out.push(g);
  }
  return out.length ? out : ['A100'];
}

// Occupied GPU set of a running Colab job:
// - While acquiring/probing, it may land on any of its candidate GPUs -> lock the full candidate set.
// - Once a heartbeat confirms execution on a specific GPU, contract the lock to that single GPU so
//   queued jobs targeting the remaining candidate models can start immediately.
function occupiedGpusOf(job) {
  if (!job || typeof job !== 'object') return [];
  if (job.colabGpuReleased === true) return [];
  const active = normGpu(job.colabGpuActive);
  if (active && LOCKED_PHASES.has(String(job.colabPhase || ''))) return [active];
  const out = [...candidateGpusOf(job)];
  const reuse = normGpu(job.reuseGpu);
  if (reuse && !out.includes(reuse)) out.push(reuse);
  return out;
}

function allowsReuse(job, gpu) {
  const g = normGpu(gpu);
  return job.reuseSession === true || (job.reuseSession == null && HIGH_TIER_GPUS.has(g));
}

function canTakeoverHeld(job, held) {
  if (!job || !held) return false;
  if (job.reuseSession === false) return false;
  if (job.machine !== held.machine) return false;
  if (Boolean(job.colabHighMem) !== Boolean(held.highMem)) return false;
  return candidateGpusOf(job).includes(normGpu(held.gpu));
}

function createColabHoldPool({ now = () => Date.now(), onStopColabSession = null } = {}) {
  const holds = new Map();  // sessionId -> held
  const timers = new Map(); // sessionId -> Timeout

  function clearTimer(sid) {
    const t = timers.get(sid);
    if (t) {
      clearTimeout(t);
      timers.delete(sid);
    }
  }

  function releaseOne(sid, stop = true) {
    const held = holds.get(sid);
    if (!held) return false;
    holds.delete(sid);
    clearTimer(sid);
    held.onClose?.();
    if (stop && onStopColabSession) {
      try { Promise.resolve(onStopColabSession(held)).catch(() => {}); } catch {}
    }
    return true;
  }

  function release(target, stop = true) {
    if (target === undefined || target === null || typeof target === 'boolean') {
      const doStop = typeof target === 'boolean' ? target : stop;
      for (const sid of [...holds.keys()]) releaseOne(sid, doStop);
      return;
    }
    let sid = '';
    if (typeof target === 'string') {
      sid = holds.has(target) ? target : ([...holds.values()].find((h) => h.jobId === target)?.sessionId || '');
    } else if (typeof target === 'object') {
      if (target.sessionId && holds.has(target.sessionId)) sid = target.sessionId;
      else if (target.jobId) sid = [...holds.values()].find((h) => h.jobId === target.jobId)?.sessionId || '';
    }
    if (sid) releaseOne(sid, stop);
  }

  function pruneExpired() {
    const t = now();
    for (const [sid, held] of [...holds.entries()]) {
      if (held.until <= t) releaseOne(sid, true);
    }
  }

  function setDeadline(held, until) {
    if (!held || holds.get(held.sessionId) !== held) return;
    clearTimer(held.sessionId);
    held.until = until;
    const timer = setTimeout(() => {
      if (holds.get(held.sessionId) === held) releaseOne(held.sessionId, true);
    }, Math.max(0, until - now()));
    timer.unref?.();
    timers.set(held.sessionId, timer);
  }

  function put(held, until) {
    if (!held || !held.sessionId) return;
    const sid = held.sessionId;
    if (holds.has(sid)) clearTimer(sid);
    // Same account/gateway cannot legitimately hold two live sessions of the same GPU model.
    for (const [otherSid, other] of [...holds.entries()]) {
      if (otherSid !== sid && other.machine === held.machine && normGpu(other.gpu) === normGpu(held.gpu)) {
        releaseOne(otherSid, true);
      }
    }
    holds.set(sid, held);
    setDeadline(held, until);
  }

  function list() {
    pruneExpired();
    return [...holds.values()];
  }

  function get(filter) {
    pruneExpired();
    if (filter === undefined || filter === null || filter === '') {
      const first = holds.values().next();
      return first.done ? null : first.value;
    }
    if (typeof filter === 'string') {
      return holds.get(filter) || [...holds.values()].find((h) => h.jobId === filter) || null;
    }
    if (typeof filter === 'object') {
      for (const h of holds.values()) {
        if (filter.sessionId && h.sessionId !== filter.sessionId) continue;
        if (filter.jobId && h.jobId !== filter.jobId) continue;
        if (filter.gpu && normGpu(h.gpu) !== normGpu(filter.gpu)) continue;
        if (filter.machine && h.machine !== filter.machine) continue;
        return h;
      }
    }
    return null;
  }

  function summary() {
    return list().map((h) => ({
      jobId: h.jobId,
      sessionId: h.sessionId,
      gpu: h.gpu,
      highMem: Boolean(h.highMem),
      machine: h.machine,
      batchId: h.batchId || '',
      until: h.until,
      extended: Boolean(h.extended),
      hasRequest: Boolean(h.request),
    }));
  }

  return { put, get, list, release, setDeadline, summary };
}

function admitColabJob(job, { runningJobs = [], holdPool, maxConcurrent = DEFAULT_COLAB_MAX_CONCURRENT } = {}) {
  const cap = Number.isFinite(Number(maxConcurrent)) && Number(maxConcurrent) >= 1
    ? Math.trunc(Number(maxConcurrent))
    : DEFAULT_COLAB_MAX_CONCURRENT;
  const gpuRunning = runningJobs.filter((j) => j && j.colabGpuReleased !== true);
  const candidates = candidateGpusOf(job);

  // 1) Disallow overlapping GPU models with currently running Colab jobs (prevents HTTP 412).
  for (const r of gpuRunning) {
    const occ = occupiedGpusOf(r);
    const overlap = candidates.filter((g) => occ.includes(g));
    if (overlap.length) {
      return {
        ok: false,
        waitReason: `Colab 候选卡型（${overlap.join('/')}）与运行中作业 ${r.label || r.id} 占用重叠，排队等待防 412`,
      };
    }
  }

  const heldList = holdPool ? holdPool.list() : [];

  // 2) Direct hand-off: if an idle held session matches this job, take it over immediately
  //    (preferring the highest-priority GPU in the job's candidate list).
  const compatibleHolds = heldList
    .filter((h) => canTakeoverHeld(job, h))
    .sort((a, b) => candidates.indexOf(normGpu(a.gpu)) - candidates.indexOf(normGpu(b.gpu)));
  if (compatibleHolds.length) {
    if (gpuRunning.length >= cap) {
      return {
        ok: false,
        waitReason: `Google Colab 并发槽位已满（运行中 ${gpuRunning.length}/${cap}），排队等待释放`,
      };
    }
    return { ok: true, reuseHeld: compatibleHolds[0], conflictHolds: [] };
  }

  // 3) No direct hand-off -> job will provision a new runtime.
  //    Only release held sessions that collide on GPU model (e.g. highMem mismatch or reuseSession=false);
  //    leave unrelated GPU models untouched in the hold pool.
  const conflictHolds = heldList.filter((h) => h.machine === job.machine && candidates.includes(normGpu(h.gpu)));
  const otherHeldCount = heldList.length - conflictHolds.length;
  const activeAfterStart = gpuRunning.length + otherHeldCount;
  if (activeAfterStart >= cap) {
    const holdNote = otherHeldCount > 0 ? `，保活中 ${otherHeldCount}` : '';
    return {
      ok: false,
      waitReason: `Google Colab 并发槽位已满（运行中 ${gpuRunning.length}${holdNote} / 上限 ${cap}），排队等待释放`,
    };
  }
  return { ok: true, reuseHeld: null, conflictHolds };
}

module.exports = {
  DEFAULT_COLAB_MAX_CONCURRENT,
  HIGH_TIER_GPUS,
  candidateGpusOf,
  occupiedGpusOf,
  allowsReuse,
  canTakeoverHeld,
  createColabHoldPool,
  admitColabJob,
};
