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

// Validates the explicit physical-core quota `cpus` of a submit -> { value } or { error }
function parseCpusRequest(cpus) {
  if (cpus === undefined || cpus === null || cpus === '' || String(cpus).trim().toLowerCase() === 'auto') return { value: 0 };
  const v = Number(cpus);
  if (!Number.isFinite(v) || v < 1 || v > 1024 || Math.trunc(v) !== v) {
    return { error: 'cpus 需为 1~1024 的正整数（申请的物理核数配额）' };
  }
  return { value: v };
}

// Physical core count of a NUMA node: prefers explicit probe physicalCpuCount, then machine physicalCores share,
// then classic Linux 2-way SMT disjoint equal-range cpulist (e.g. "0-25,52-77" -> 26), else logical cpuCount.
function inferSlotPhysicalCores(node, probe = null) {
  if (!node || typeof node !== 'object') return 0;
  if (Number.isFinite(Number(node.physicalCpuCount)) && Number(node.physicalCpuCount) > 0) {
    return Math.trunc(Number(node.physicalCpuCount));
  }
  const logical = Math.max(0, Math.trunc(Number(node.cpuCount) || 0));
  if (probe && Number.isFinite(Number(probe.physicalCores)) && Number(probe.physicalCores) > 0) {
    const totalLogical = Math.max(1, Number(probe.cpuCount || probe.cores) || logical || 1);
    const totalPhys = Math.min(totalLogical, Math.trunc(Number(probe.physicalCores)));
    return logical > 0 ? Math.max(1, Math.min(logical, Math.round(totalPhys * (logical / totalLogical)))) : totalPhys;
  }
  const segs = String(node.cpuList || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (segs.length === 2) {
    const m0 = /^(\d+)-(\d+)$/.exec(segs[0]);
    const m1 = /^(\d+)-(\d+)$/.exec(segs[1]);
    if (m0 && m1) {
      const a0 = Number(m0[1]), b0 = Number(m0[2]), a1 = Number(m1[1]), b1 = Number(m1[2]);
      const len0 = b0 - a0 + 1, len1 = b1 - a1 + 1;
      if (len0 >= 1 && len0 === len1 && a1 > b0 + 1) return len0;
    }
  }
  return logical;
}

// Machine-wide reserved physical cores for OS / SSH / agent / background daemons so solver MPI ranks never starve the host.
function defaultReservedPhysicalCores(totalPhysical, customReserved) {
  if (totalPhysical <= 0) return 0;
  if (customReserved !== undefined && customReserved !== null && Number.isInteger(Number(customReserved)) && Number(customReserved) >= 0) {
    return Math.min(Math.max(0, totalPhysical - 1), Number(customReserved));
  }
  if (totalPhysical >= 16) return 4;
  if (totalPhysical >= 8) return 2;
  if (totalPhysical >= 4) return 1;
  return 0;
}

function resolveAssignedPhysicalCpus({ numaIds = [], numaNodes = [], probe = null, requestedCpus = 0, customSlot = {} } = {}) {
  const nodes = Array.isArray(numaNodes) ? numaNodes : [];
  const totalPhysical = nodes.reduce((s, n) => s + inferSlotPhysicalCores(n, probe), 0);
  const picked = (Array.isArray(numaIds) && numaIds.length)
    ? numaIds.map((id) => nodes.find((n) => n && n.id === id)).filter(Boolean)
    : (nodes.length === 1 ? nodes : []);
  const matchedPhysical = picked.reduce((s, n) => s + inferSlotPhysicalCores(n, probe), 0);
  const req = Number(requestedCpus) > 0 ? Math.trunc(Number(requestedCpus)) : 0;
  if (req > 0) {
    // Cap at the allocated slot's physical cores when known so Hyper-Threading logical threads are never oversubscribed.
    return matchedPhysical > 0 ? Math.max(1, Math.min(req, matchedPhysical)) : req;
  }
  if (matchedPhysical <= 0) return 0;
  const machineReserve = defaultReservedPhysicalCores(totalPhysical || matchedPhysical, customSlot && customSlot.reservedCpus);
  const slotReserve = totalPhysical > 0 ? Math.round(machineReserve * (matchedPhysical / totalPhysical)) : machineReserve;
  let usable = Math.max(1, matchedPhysical - slotReserve);
  if (customSlot && Number.isFinite(Number(customSlot.maxCpus)) && Number(customSlot.maxCpus) >= 1) {
    usable = Math.min(usable, Math.trunc(Number(customSlot.maxCpus)));
  }
  return usable;
}

function machinePhysicalSummary(topo, probe = null, customSlot = {}) {
  const nodes = (topo && Array.isArray(topo.numaNodes)) ? topo.numaNodes : [];
  const totalPhysical = nodes.reduce((s, n) => s + inferSlotPhysicalCores(n, probe), 0)
    || (probe && Number(probe.physicalCores) > 0 ? Math.trunc(Number(probe.physicalCores)) : 0);
  if (totalPhysical <= 0) return { physicalCores: 0, usablePhysicalCpus: 0, defaultSlotPhysicalCpus: 0 };
  const allIds = nodes.map((n) => n.id);
  const usablePhysicalCpus = resolveAssignedPhysicalCpus({ numaIds: allIds, numaNodes: nodes, probe, customSlot });
  const firstIds = nodes.length ? [nodes[0].id] : [];
  const defaultSlotPhysicalCpus = firstIds.length
    ? resolveAssignedPhysicalCpus({ numaIds: firstIds, numaNodes: nodes, probe, customSlot })
    : usablePhysicalCpus;
  return { physicalCores: totalPhysical, usablePhysicalCpus, defaultSlotPhysicalCpus };
}

const MAX_COMMAND_LEN = 32768;
const MAX_PATH_LEN = 1000;
const MAX_UPLOAD_PATHS = 100;

function validateNoTruncateStr(val, fieldName, maxLen) {
  if (val === undefined || val === null || val === '') return { value: '' };
  const s = String(val).trim();
  if (s.length > maxLen) {
    return { error: `${fieldName} 长度超过上限（当前 ${s.length} / 上限 ${maxLen} 字符），已拒绝提交以防静默截断${fieldName === 'command' ? '；请将长脚本保存为文件再执行' : ''}` };
  }
  return { value: s };
}

function validateQueuePayload({ command, cwd, uploadPaths, downloadPath, outputDir, remoteWorkDir } = {}) {
  const cmd = validateNoTruncateStr(command, 'command', MAX_COMMAND_LEN);
  if (cmd.error) return cmd;
  const cwdRes = validateNoTruncateStr(cwd, 'cwd', MAX_PATH_LEN);
  if (cwdRes.error) return cwdRes;
  const dlRes = validateNoTruncateStr(downloadPath, 'downloadPath', MAX_PATH_LEN);
  if (dlRes.error) return dlRes;
  const outRes = validateNoTruncateStr(outputDir, 'outputDir', MAX_PATH_LEN);
  if (outRes.error) return outRes;
  const rwdRes = validateNoTruncateStr(remoteWorkDir, 'remoteWorkDir', MAX_PATH_LEN);
  if (rwdRes.error) return rwdRes;
  const cleanUploads = [];
  if (Array.isArray(uploadPaths)) {
    const nonEmpty = uploadPaths.map((x) => String(x || '').trim()).filter(Boolean);
    if (nonEmpty.length > MAX_UPLOAD_PATHS) {
      return { error: `uploadPaths 数量超过上限（当前 ${nonEmpty.length} / 上限 ${MAX_UPLOAD_PATHS} 项），已拒绝提交以防静默丢文件；请改为上传父目录` };
    }
    for (let i = 0; i < nonEmpty.length; i++) {
      if (nonEmpty[i].length > MAX_PATH_LEN) {
        return { error: `uploadPaths[${i}] 长度超过上限（当前 ${nonEmpty[i].length} / 上限 ${MAX_PATH_LEN} 字符），已拒绝提交以防截断路径` };
      }
      cleanUploads.push(nonEmpty[i]);
    }
  }
  return {
    command: cmd.value,
    cwd: cwdRes.value,
    downloadPath: dlRes.value,
    outputDir: outRes.value,
    remoteWorkDir: rwdRes.value,
    uploadPaths: cleanUploads,
  };
}

// Sugon slots are counted per center (sugonProfile): each center has its own Slurm queue.
// Cap: profile.maxConcurrent (sugon.json) > provider-level maxConcurrent > SUGON_DEFAULT_PER_PROFILE.
const SUGON_DEFAULT_PER_PROFILE = 8;
function createSugonSlots(meta = {}, jobs = []) {
  const asCap = (v) => (Number.isFinite(Number(v)) && Number(v) >= 1 ? Math.trunc(Number(v)) : null);
  const profiles = Array.isArray(meta.profiles) ? meta.profiles : [];
  const keyOf = (j) => j.sugonProfile || meta.defaultProfile || 'default';
  const running = new Map();
  for (const j of jobs) {
    if (j.providerType === 'sugon' && j.status === 'running') running.set(keyOf(j), (running.get(keyOf(j)) || 0) + 1);
  }
  return {
    // -> { ok, key, running, cap }; ok=true takes the slot
    take(job) {
      const key = keyOf(job);
      const pf = profiles.find((p) => p && p.id === key);
      const cap = asCap(pf && pf.maxConcurrent) || asCap(meta.maxConcurrent) || SUGON_DEFAULT_PER_PROFILE;
      const n = running.get(key) || 0;
      if (n < cap) running.set(key, n + 1);
      return { ok: n < cap, key, running: n, cap };
    },
  };
}

module.exports = {
  createSugonSlots,
  SUGON_DEFAULT_PER_PROFILE,
  createGpuHealth,
  memoryWait,
  parseMemGiB,
  parseCpusRequest,
  inferSlotPhysicalCores,
  defaultReservedPhysicalCores,
  resolveAssignedPhysicalCpus,
  machinePhysicalSummary,
  validateQueuePayload,
  MAX_COMMAND_LEN,
  MAX_PATH_LEN,
  MAX_UPLOAD_PATHS,
  CRITICAL_XID,
  MEM_ADMIT_RATIO,
  GPU_LOSS_STREAK,
};
