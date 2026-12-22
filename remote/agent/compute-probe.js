// Local hardware busy probe (per-GPU via nvidia-smi + CPU/NUMA topology) for AmeMesh Mini-Slurm compute queue.
// Zero external dependencies; gracefully degrades when nvidia-smi or Linux sysfs NUMA is absent.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const child_process = require('child_process');

const DEFAULT_GPU_MEM_RATIO = 0.15; // >= 15% VRAM used -> external GPU process active
const DEFAULT_GPU_UTIL_PCT = 25;    // >= 25% GPU utilization -> busy
const DEFAULT_CPU_LOAD_RATIO = 0.85;

function expandCpuList(cpuList) {
  const s = String(cpuList || '').trim();
  if (!s) return [];
  const out = [];
  for (const part of s.split(',')) {
    const seg = part.trim();
    if (!seg) continue;
    const range = seg.split('-');
    if (range.length === 2) {
      const a = Number(range[0]);
      const b = Number(range[1]);
      if (Number.isInteger(a) && Number.isInteger(b) && b >= a && b - a <= 4096) {
        for (let i = a; i <= b; i++) out.push(i);
      }
    } else {
      const n = Number(seg);
      if (Number.isInteger(n) && n >= 0) out.push(n);
    }
  }
  return out;
}

function parseCpuListCount(cpuList) {
  return expandCpuList(cpuList).length;
}

function readLinuxPhysicalCountForCpuList(cpuList, { cpuDir = '/sys/devices/system/cpu', fsImpl = fs } = {}) {
  if (!cpuDir) return 0;
  const cpus = Array.isArray(cpuList) ? cpuList : expandCpuList(cpuList);
  if (!cpus.length) return 0;
  const cores = new Set();
  let matched = 0;
  for (const c of cpus) {
    const topoDir = path.join(cpuDir, `cpu${c}`, 'topology');
    try {
      const sib = fsImpl.readFileSync(path.join(topoDir, 'thread_siblings_list'), 'utf8').trim();
      const canonical = expandCpuList(sib).sort((a, b) => a - b).join(',');
      if (canonical) {
        cores.add(`sib:${canonical}`);
        matched++;
        continue;
      }
    } catch {}
    try {
      const coreId = fsImpl.readFileSync(path.join(topoDir, 'core_id'), 'utf8').trim();
      if (coreId !== '') {
        let pkgId = '0';
        try { pkgId = fsImpl.readFileSync(path.join(topoDir, 'physical_package_id'), 'utf8').trim() || '0'; } catch {}
        cores.add(`pkg:${pkgId}:core:${coreId}`);
        matched++;
      }
    } catch {}
  }
  return matched > 0 ? cores.size : 0;
}

let cachedWinPhysicalCores = null;
function detectWinPhysicalCores({ execFileSync = child_process.execFileSync } = {}) {
  const useCache = execFileSync === child_process.execFileSync;
  if (useCache && cachedWinPhysicalCores !== null) return cachedWinPhysicalCores;
  let count = 0;
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', '(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum'],
      { timeout: 3000, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const n = Number(String(out || '').trim());
    if (Number.isInteger(n) && n >= 1) count = n;
  } catch {}
  if (useCache) cachedWinPhysicalCores = count;
  return count;
}

function detectPhysicalCores({
  cores = 1,
  platform = process.platform,
  cpuDir = '/sys/devices/system/cpu',
  fsImpl = fs,
  execFileSync = child_process.execFileSync,
} = {}) {
  const safeCores = Math.max(1, Number(cores) || 1);
  if (platform === 'linux') {
    const allIdx = [];
    for (let i = 0; i < safeCores; i++) allIdx.push(i);
    const phys = readLinuxPhysicalCountForCpuList(allIdx, { cpuDir, fsImpl });
    if (phys > 0) return Math.min(safeCores, phys);
  } else if (platform === 'win32') {
    const phys = detectWinPhysicalCores({ execFileSync });
    if (phys > 0) return Math.min(safeCores, phys);
  }
  return safeCores;
}

function normalizePciBusId(pciBusId) {
  const raw = String(pciBusId || '').trim().toLowerCase();
  if (!raw) return '';
  // nvidia-smi reports 8-digit domain (00000000:73:00.0), Linux sysfs uses 4-digit domain (0000:73:00.0)
  return raw.replace(/^0000([0-9a-f]{4}:)/, '$1');
}

function readPciNumaNode(pciBusId, { pciDevicesDir = '/sys/bus/pci/devices', fsImpl = fs } = {}) {
  if (!pciBusId) return null;
  const raw = String(pciBusId).trim().toLowerCase();
  const norm = normalizePciBusId(raw);
  const candidates = norm && norm !== raw ? [norm, raw] : [raw];
  for (const bus of candidates) {
    try {
      const txt = fsImpl.readFileSync(path.join(pciDevicesDir, bus, 'numa_node'), 'utf8').trim();
      const val = Number(txt);
      if (Number.isInteger(val) && val >= 0) return val;
    } catch {}
  }
  return null;
}

function parseNvidiaSmiOutput(out, {
  memRatioThreshold = DEFAULT_GPU_MEM_RATIO,
  utilThreshold = DEFAULT_GPU_UTIL_PCT,
  readNumaNode = (bus) => (process.platform === 'linux' ? readPciNumaNode(bus) : null),
} = {}) {
  const gpus = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(',').map((s) => s.trim());
    let index;
    let name = '';
    let pciBusId = '';
    let uuid = '';
    let utilPct;
    let memUsedMiB;
    let memTotalMiB;

    if (parts.length >= 7 && /^GPU-/i.test(parts[3])) {
      // index, name, pci.bus_id, uuid, utilization.gpu, memory.used, memory.total
      index = Number(parts[0]);
      name = parts[1];
      pciBusId = parts[2];
      uuid = parts[3];
      utilPct = Number(parts[4]);
      memUsedMiB = Number(parts[5]);
      memTotalMiB = Number(parts[6]);
    } else if (parts.length >= 6) {
      // index, name, pci.bus_id, utilization.gpu, memory.used, memory.total
      index = Number(parts[0]);
      name = parts[1];
      pciBusId = parts[2];
      utilPct = Number(parts[3]);
      memUsedMiB = Number(parts[4]);
      memTotalMiB = Number(parts[5]);
    } else if (parts.length >= 4) {
      // Legacy 4-column format: index, utilization.gpu, memory.used, memory.total
      index = Number(parts[0]);
      utilPct = Number(parts[1]);
      memUsedMiB = Number(parts[2]);
      memTotalMiB = Number(parts[3]);
    } else {
      continue;
    }

    if (!Number.isFinite(index) || !Number.isFinite(memTotalMiB) || memTotalMiB <= 0) continue;
    const safeUsed = Number.isFinite(memUsedMiB) ? memUsedMiB : 0;
    const safeUtil = Number.isFinite(utilPct) ? utilPct : 0;
    const memRatio = safeUsed / memTotalMiB;
    const busy = memRatio >= memRatioThreshold || safeUtil >= utilThreshold;
    const numaNode = pciBusId && typeof readNumaNode === 'function' ? readNumaNode(pciBusId) : null;
    gpus.push({
      index: Math.trunc(index),
      name,
      ...(pciBusId ? { pciBusId } : {}),
      ...(uuid ? { uuid } : {}),
      memUsedMiB: safeUsed,
      memTotalMiB,
      // Backward-compatible aliases
      memUsedMb: safeUsed,
      memTotalMb: memTotalMiB,
      utilPct: safeUtil,
      busy,
      numaNode: Number.isInteger(numaNode) && numaNode >= 0 ? numaNode : null,
    });
  }
  gpus.sort((a, b) => a.index - b.index);
  return gpus;
}

function probeGpu({ memRatioThreshold = DEFAULT_GPU_MEM_RATIO, utilThreshold = DEFAULT_GPU_UTIL_PCT, execFileSync = child_process.execFileSync, readNumaNode } = {}) {
  let out = '';
  let gpuError = '';
  let gpuTimeout = false;
  try {
    out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=index,name,pci.bus_id,uuid,utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 2000, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
  } catch (e) {
    if (e && e.code === 'ENOENT') return { hasGpu: false, gpus: [], gpuBusy: false }; // no NVIDIA driver here
    // A GPU that fell off the bus makes nvidia-smi exit non-zero while it still lists the others: keep what it printed
    out = String((e && e.stdout) || '');
    gpuTimeout = Boolean(e && (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM'));
    gpuError = gpuTimeout ? 'nvidia-smi 超时' : (String((e && e.stderr) || '').trim() || out.trim() || String((e && e.message) || '')).split(/\r?\n/)[0].slice(0, 200);
  }
  const gpus = parseNvidiaSmiOutput(out, { memRatioThreshold, utilThreshold, readNumaNode });
  const extra = { ...(gpuError ? { gpuError } : {}), ...(gpuTimeout ? { gpuTimeout } : {}) };
  if (!gpus.length) return { hasGpu: false, gpus: [], gpuBusy: false, ...extra };
  // Backward-compatible machine-level gpuBusy: true when ALL GPUs are busy
  const gpuBusy = gpus.every((g) => g.busy);
  return { hasGpu: true, gpus, gpuBusy, ...extra };
}

// Host RAM: Linux MemAvailable (what new jobs can really get), elsewhere what Node reports
function probeMem({ platform = process.platform, fsImpl = fs } = {}) {
  const MiB = 1024 * 1024;
  if (platform === 'linux') {
    try {
      const txt = fsImpl.readFileSync('/proc/meminfo', 'utf8');
      const kb = (k) => { const m = new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, 'm').exec(txt); return m ? Number(m[1]) : NaN; };
      const total = kb('MemTotal');
      const avail = kb('MemAvailable');
      if (Number.isFinite(total) && Number.isFinite(avail)) return { memTotalMiB: Math.round(total / 1024), memAvailMiB: Math.round(avail / 1024) };
    } catch {}
  }
  return { memTotalMiB: Math.round(os.totalmem() / MiB), memAvailMiB: Math.round(os.freemem() / MiB) };
}

// NVIDIA Xid lines in the kernel log of the current boot, e.g.
//   1797251062.123456 host kernel: NVRM: Xid (PCI:0000:73:00): 79, GPU has fallen off the bus.
function parseXidLines(out) {
  const list = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^(\d+(?:\.\d+)?)\s.*NVRM: Xid \(PCI:([0-9a-fA-F:.]+)\):\s*(\d+),\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    list.push({ at: Math.round(Number(m[1]) * 1000), bus: m[2].toLowerCase(), code: Number(m[3]), msg: m[4].slice(0, 160) });
  }
  // journalctl --grep does not always print in time order (seen on dell97)
  return list.sort((a, b) => a.at - b.at).slice(-10);
}

// Linux only: re-read the Xid lines at most once a minute, in the background (journalctl can take a moment)
function createXidWatcher({ platform = process.platform, execFile = child_process.execFile, intervalMs = 60000, now = () => Date.now() } = {}) {
  let list = [];
  let lastAt = 0;
  let busy = false;
  let disabled = platform !== 'linux';
  function maybeRefresh() {
    if (disabled || busy || now() - lastAt < intervalMs) return;
    busy = true;
    lastAt = now();
    execFile('journalctl', ['-k', '-b', '-o', 'short-unix', '--no-pager', '-n', '20', '--grep', 'NVRM: Xid'],
      { timeout: 15000, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        busy = false;
        // exit 1 with no output = no match; anything about permissions or pattern support: stop trying
        if (err && /permission|not seeing messages|pattern matching|unrecognized option|ENOENT/i.test(String(stderr || '') + String(err.code || ''))) { disabled = true; return; }
        list = parseXidLines(stdout);
      });
  }
  return { maybeRefresh, get: () => list.slice() };
}

function readNumaNodes({
  cores = 1,
  physicalCores = 0,
  cpuBusy = false,
  platform = process.platform,
  numaDir = '/sys/devices/system/node',
  cpuDir = '',
  fsImpl = fs,
} = {}) {
  const safeCores = Math.max(1, Number(cores) || 1);
  const safePhys = Number.isInteger(physicalCores) && physicalCores > 0 ? Math.min(safeCores, physicalCores) : 0;
  if (platform === 'linux') {
    try {
      const entries = fsImpl.readdirSync(numaDir, { withFileTypes: true });
      const nodeIds = [];
      for (const ent of entries) {
        const name = typeof ent === 'string' ? ent : ent.name;
        const m = /^node(\d+)$/.exec(name);
        if (m) nodeIds.push(Number(m[1]));
      }
      nodeIds.sort((a, b) => a - b);
      const nodes = [];
      for (const id of nodeIds) {
        try {
          const cpuList = fsImpl.readFileSync(path.join(numaDir, `node${id}`, 'cpulist'), 'utf8').trim();
          const count = parseCpuListCount(cpuList);
          if (count > 0 || cpuList) {
            const logical = count || Math.max(1, Math.floor(safeCores / nodeIds.length));
            const topoPhys = cpuDir ? readLinuxPhysicalCountForCpuList(cpuList, { cpuDir, fsImpl }) : 0;
            const nodePhys = topoPhys || (safePhys > 0 ? Math.max(1, Math.round(safePhys * (logical / safeCores))) : 0);
            nodes.push({
              id,
              cpuList,
              cpuCount: logical,
              ...(nodePhys > 0 ? { physicalCpuCount: Math.min(logical, nodePhys) } : {}),
              busy: Boolean(cpuBusy),
            });
          }
        } catch {}
      }
      if (nodes.length > 0) return nodes;
    } catch {}
  }
  // Windows / macOS / single-socket fallback: 1 NUMA slot covering all logical CPUs
  return [
    {
      id: 0,
      cpuList: safeCores > 1 ? `0-${safeCores - 1}` : '0',
      cpuCount: safeCores,
      ...(safePhys > 0 ? { physicalCpuCount: safePhys } : {}),
      busy: Boolean(cpuBusy),
    },
  ];
}

function probeCpu({
  loadRatioThreshold = DEFAULT_CPU_LOAD_RATIO,
  platform = process.platform,
  numaDir = '/sys/devices/system/node',
  cpuDir = '/sys/devices/system/cpu',
  fsImpl = fs,
  execFileSync = child_process.execFileSync,
  cores: coresOverride,
  physicalCores: physicalOverride,
} = {}) {
  const cores = Math.max(1, Number(coresOverride) || (os.cpus() || []).length);
  const physicalCores = Number(physicalOverride) > 0
    ? Math.min(cores, Math.trunc(Number(physicalOverride)))
    : detectPhysicalCores({ cores, platform, cpuDir, fsImpl, execFileSync });
  const load1 = Array.isArray(os.loadavg()) ? Number(os.loadavg()[0]) || 0 : 0;
  // On Windows os.loadavg() always returns [0, 0, 0]; treat as not overloaded unless explicitly measured
  const loadRatio = platform === 'win32' ? 0 : load1 / cores;
  const cpuBusy = loadRatio >= loadRatioThreshold;
  const numaNodes = readNumaNodes({ cores, physicalCores, cpuBusy, platform, numaDir, cpuDir, fsImpl });
  return {
    cores,
    cpuCount: cores,
    physicalCores,
    load1: Number(load1.toFixed(2)),
    loadRatio: Number(loadRatio.toFixed(3)),
    cpuBusy,
    numaNodes,
  };
}

function probeCompute(opts = {}) {
  const gpu = probeGpu(opts);
  const cpu = probeCpu(opts);
  return {
    at: Date.now(),
    ...gpu,
    ...cpu,
    ...probeMem(opts),
  };
}

module.exports = {
  probeGpu,
  probeCpu,
  probeMem,
  probeCompute,
  parseXidLines,
  createXidWatcher,
  parseNvidiaSmiOutput,
  expandCpuList,
  parseCpuListCount,
  readLinuxPhysicalCountForCpuList,
  detectPhysicalCores,
  normalizePciBusId,
  readPciNumaNode,
  readNumaNodes,
};
