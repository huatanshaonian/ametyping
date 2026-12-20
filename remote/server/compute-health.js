'use strict';
// Mini-Slurm machine health for the compute queue (mesh-compute-queue.js):
//  - GPU baseline: the cards a machine should have (learned from its probes, persisted in the queue state), against
//    what the latest probe shows; a lost card, an nvidia-smi error or a critical Xid marks the machine degraded, and
//    the queue then sends it no new GPU jobs (dell97, 2026-12-14: GPU 0 fell off the bus, the other card failed
//    every CUDA/NCCL job sent to it for days)
//  - memGiB admission: jobs that state their host-RAM need may together reserve up to 90% of the machine
const { cleanStr: cleanStrRaw } = require('./lib/http-util');

const cleanStr = (v, max = 200) => cleanStrRaw(v, max);

// Xid codes that mean the card or its link is broken, not just one application faulting (NVIDIA Xid catalog)
const CRITICAL_XID = new Set([48, 62, 64, 74, 79, 94, 95, 119, 120, 154]);
const MEM_ADMIT_RATIO = 0.9;
const GPU_LOSS_STREAK = 2; // a missing card / nvidia-smi error must show in two probes in a row (one slow probe is no loss)

const shortUuid = (u) => String(u || '').replace(/^GPU-/i, '').slice(0, 8);

// baselines(): the persisted { [machine]: { uuids, maxCount, ackXidAt } } object (mutated in place, then save())
function createGpuHealth({ baselines, getFreshProbe, now = () => Date.now(), save = () => {}, onHealthChange = null }) {
  const health = new Map(); // machine -> { degraded, reasons, streak, since }

  function rawProblems(machine, probe) {
    const b = baselines()[machine];
    const loss = [];
    const xid = [];
    if (!b || !(b.maxCount > 0)) return { loss, xid };
    const gpus = Array.isArray(probe.gpus) ? probe.gpus : [];
    const seen = new Set(gpus.map((g) => g && g.uuid).filter(Boolean));
    if (Array.isArray(b.uuids) && b.uuids.length && seen.size) {
      const missing = b.uuids.filter((u) => !seen.has(u));
      if (missing.length) loss.push(`少了 ${missing.length} 张卡（应有 ${b.uuids.length} 张，现在 ${gpus.length} 张；缺 ${missing.map(shortUuid).join('、')}）`);
    } else if (gpus.length < b.maxCount) {
      loss.push(`显卡只剩 ${gpus.length} 张，应有 ${b.maxCount} 张`);
    }
    if (probe.gpuError) loss.push(`nvidia-smi 报错：${cleanStr(probe.gpuError, 160)}`);
    for (const x of Array.isArray(probe.xid) ? probe.xid : []) {
      if (x && CRITICAL_XID.has(Number(x.code)) && Number(x.at) > (Number(b.ackXidAt) || 0)) {
        xid.push(`内核报 Xid ${Number(x.code)}（PCI ${cleanStr(x.bus, 20) || '?'}，${new Date(Number(x.at)).toISOString().slice(0, 16).replace('T', ' ')} UTC）`);
      }
    }
    return { loss, xid: xid.slice(-1) };
  }

  function publicHealth(m, h) {
    const b = baselines()[m];
    return {
      degraded: Boolean(h && h.degraded),
      reasons: (h && h.reasons) || [],
      since: (h && h.since) || 0,
      expectedGpus: (b && b.maxCount) || 0,
    };
  }

  function notify(m, next, prev) {
    if (next.degraded !== Boolean(prev && prev.degraded) && typeof onHealthChange === 'function') {
      try { onHealthChange(m, publicHealth(m, next), publicHealth(m, prev)); } catch {}
    }
  }

  // Called with every compute-probe: learns the baseline, updates the health, tells onHealthChange when it flips.
  function observeProbe(machine, probe) {
    const m = cleanStr(machine, 60);
    if (!m || !probe || typeof probe !== 'object') return null;
    // a timed-out nvidia-smi says nothing about the cards: keep the last verdict
    if (probe.gpuTimeout) return healthFor(m);
    const gpus = Array.isArray(probe.gpus) ? probe.gpus : [];
    const all = baselines();
    let b = all[m];
    let changed = false;
    if (gpus.length && !probe.gpuError) {
      if (!b) { b = { uuids: [], maxCount: 0, ackXidAt: 0 }; all[m] = b; }
      for (const g of gpus) {
        const u = g && typeof g.uuid === 'string' ? cleanStr(g.uuid, 64) : '';
        if (u && !b.uuids.includes(u)) { b.uuids.push(u); changed = true; }
      }
      const cnt = Math.max(gpus.length, b.uuids.length);
      if (cnt > (b.maxCount || 0)) { b.maxCount = cnt; changed = true; }
    }
    const prev = health.get(m) || { degraded: false, reasons: [], streak: 0, since: 0 };
    const { loss, xid } = rawProblems(m, probe);
    const streak = loss.length ? prev.streak + 1 : 0;
    const reasons = [...(streak >= GPU_LOSS_STREAK ? loss : []), ...xid];
    const next = { degraded: reasons.length > 0, reasons, streak, since: prev.degraded && reasons.length ? prev.since : (reasons.length ? now() : 0) };
    health.set(m, next);
    if (changed) save();
    notify(m, next, prev);
    return publicHealth(m, next);
  }

  function healthFor(machine) {
    const m = cleanStr(machine, 60);
    // no fresh probe: nothing to judge by (an offline machine gets no jobs anyway)
    if (!getFreshProbe(m)) return publicHealth(m, null);
    return publicHealth(m, health.get(m));
  }

  // The cards changed on purpose (removed / swapped), or an Xid was looked at and accepted without a reboot:
  // take what the latest probe shows as the new baseline and forget older Xids.
  function resetBaseline(machine) {
    const m = cleanStr(machine, 60);
    const probe = getFreshProbe(m);
    const gpus = (probe && Array.isArray(probe.gpus)) ? probe.gpus : [];
    const uuids = gpus.map((g) => (g && typeof g.uuid === 'string' ? cleanStr(g.uuid, 64) : '')).filter(Boolean);
    baselines()[m] = { uuids, maxCount: Math.max(gpus.length, uuids.length), ackXidAt: now() };
    const prev = health.get(m);
    const next = { degraded: false, reasons: [], streak: 0, since: 0 };
    health.set(m, next);
    notify(m, next, prev);
  }

  return { observeProbe, healthFor, resetBaseline };
}

// memGiB admission: what running jobs on the machine have stated (reservedGiB), plus this one, against its RAM.
// -> '' when the job may start, else the wait reason
function memoryWait(machine, job, probe, reservedGiB) {
  const want = Number(job.memGiB) || 0;
  if (!(want > 0) || !probe) return '';
  const totalGiB = (Number(probe.memTotalMiB) || 0) / 1024;
  if (!(totalGiB > 0)) return '';
  const cap = totalGiB * MEM_ADMIT_RATIO;
  if (want > cap) return `${machine} 内存 ${totalGiB.toFixed(0)} GiB，作业申报 ${want} GiB 超过可分配上限 ${cap.toFixed(0)} GiB`;
  if (reservedGiB + want > cap) {
    return `${machine} 内存不足：运行中作业已占用/申报 ${reservedGiB.toFixed(0)} GiB（取两者较大），加上本作业 ${want} GiB 超过 ${cap.toFixed(0)} GiB（总内存的 ${Math.round(MEM_ADMIT_RATIO * 100)}%），等待释放`;
  }
  // nothing of ours reserved yet: still respect what other programs use right now
  const availGiB = (Number(probe.memAvailMiB) || 0) / 1024;
  if (reservedGiB === 0 && Number.isFinite(Number(probe.memAvailMiB)) && want > availGiB) {
    return `${machine} 当前可用内存 ${availGiB.toFixed(0)} GiB，少于作业申报的 ${want} GiB（被其他程序占用），等待释放`;
  }
  return '';
}

// Validates the memGiB of a submit -> { value } or { error }
function parseMemGiB(memGiB) {
  if (memGiB === undefined || memGiB === null || memGiB === '') return { value: 0 };
  const v = Number(memGiB);
  if (!Number.isFinite(v) || v <= 0 || v > 4096) return { error: 'memGiB 需为 0~4096 之间的正数（预计内存占用，GiB）' };
  return { value: Math.round(v * 10) / 10 };
}

module.exports = { createGpuHealth, memoryWait, parseMemGiB, CRITICAL_XID, MEM_ADMIT_RATIO, GPU_LOSS_STREAK };
