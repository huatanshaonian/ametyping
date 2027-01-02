// AmeMesh Mini-Slurm Compute Queue: per-GPU & dual-socket NUMA fine-grained slot scheduling
// with external-process hardware busy detection, atomic multi-GPU allocation, HoL anti-starvation,
// FIFO queueing, heartbeat lease, and persistence.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJsonSafe, writeJsonAtomic } = require('./lib/json-store');
const { cleanStr: cleanStrRaw } = require('./lib/http-util');
const {
  createGpuHealth, memoryWait, parseMemGiB, parseCpusRequest,
  inferSlotPhysicalCores, resolveAssignedPhysicalCpus, machinePhysicalSummary, validateQueuePayload, createSugonSlots,
} = require('./compute-health');
const {
  DEFAULT_COLAB_MAX_CONCURRENT, allowsReuse, createColabHoldPool, admitColabJob,
} = require('./mesh/colab-pool');

const RESOURCES = ['gpu', 'cpu'];
const PRIORITIES = { urgent: 0, normal: 1, low: 2 };
const DEFAULT_SLOTS = { gpu: 1, cpu: 1 };
const DEFAULT_LEASE_MS = 10 * 60 * 1000; // 10 min without heartbeat -> auto-reclaim
const PROBE_FRESH_MS = 5 * 60 * 1000;    // ignore probes older than 5 min
const MAX_HISTORY = 120;

// Slurm accepts minutes, MM:SS, HH:MM:SS and D-HH[:MM[:SS]]. Round up partial minutes.
function patrolMinutes(value) {
  const m = /^(?:(\d+)-)?(\d+)(?::(\d{1,2})(?::(\d{1,2}))?)?$/.exec(cleanStr(value, 32));
  if (!m) return 0;
  const hours = m[1] !== undefined || m[4] !== undefined;
  const min = hours ? Number(m[3] || 0) : Number(m[2]);
  const sec = Number((hours ? m[4] : m[3]) || 0);
  if ((hours && min >= 60) || sec >= 60) return 0;
  const total = Number(m[1] || 0) * 1440 + (hours ? Number(m[2]) * 60 : 0) + min + Math.ceil(sec / 60);
  return Number.isSafeInteger(total) ? total : 0;
}

function priorityRank(p) {
  const k = String(p || 'normal').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PRIORITIES, k) ? PRIORITIES[k] : 1;
}

function cleanPriority(p) {
  const k = String(p || 'normal').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PRIORITIES, k) ? k : 'normal';
}

const cleanStr = (v, max = 200) => cleanStrRaw(v, max);

function parseSlotRequest(val, fallback, maxLimit) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'string' && val.trim().toLowerCase() === 'all') return 'all';
  const n = Number(val);
  if (Number.isFinite(n) && n >= 1 && n <= maxLimit && Math.trunc(n) === n) return n;
  return null;
}

function createComputeQueue({
  dataDir, getMachineProbe = () => null, onDispatchRemote = null, onCancelRemote = null, onStopColabSession = null,
  onColabTakeover = null, onChange = () => {}, onHealthChange = null, isExcluded = () => false, onJobLost = () => {}, onJobOvertime = () => {},
  onJobHeartbeat = null, now = () => Date.now(), leaseMs = DEFAULT_LEASE_MS,
}) {
  const file = path.join(dataDir, 'mesh-compute-queue.json');
  // slots[machine] = { gpu: n, cpu: m }; gpuBaseline[machine] = { uuids: [...], maxCount, ackXidAt } (the GPUs it should have)
  let state = { jobs: [], slots: {}, gpuBaseline: {} };
  const holdPool = createColabHoldPool({ now, onStopColabSession });
  const colabHold = (filter) => holdPool.get(filter);
  const colabHolds = () => holdPool.list();
  const releaseColab = (target, stop = true) => holdPool.release(target, stop);
  const setColabDeadline = (held, until) => holdPool.setDeadline(held, until);
  const providers = new Map([
    ['local-agent', { id: 'local-agent', name: '局域网/Tailscale 算力机', status: 'active', note: '通过 AmeTyping Agent 实时探针与无头作业执行' }],
    ['colab', { id: 'colab', name: 'Google Colab (CLI)', status: 'planned', note: '已预留云算力接入槽位（支持 A100/L4/T4/G4）' }],
    ['sugon', { id: 'sugon', name: '曙光超算 (Sugon / SCNet)', status: 'planned', note: '支持 SSH+Slurm 与 OpenAPI v2；在网关机配置 ~/.config/ame-hpc/sugon.json 自动激活' }],
    ['cloud-vm', { id: 'cloud-vm', name: '云服务器 / 弹性 GPU', status: 'planned', note: '已预留 AWS/GCP/租用 GPU 云主机接入接口' }],
  ]);

  function registerProvider(p) {
    if (!p || typeof p !== 'object' || !p.id) return { ok: false, msg: '缺少 provider.id' };
    const id = cleanStr(p.id, 40);
    providers.set(id, { id, name: cleanStr(p.name, 80) || id, status: cleanStr(p.status, 24) || 'planned',
      note: cleanStr(p.note, 300), meta: (p.meta && typeof p.meta === 'object') ? p.meta : undefined });
    return { ok: true, provider: providers.get(id) };
  }
  const getProvider = (id) => providers.get(cleanStr(id, 40)) || null;
  function listProviders() {
    return [...providers.values()].map((p) => {
      if (!p || p.id !== 'colab') return p;
      const meta = (p.meta && typeof p.meta === 'object') ? p.meta : {};
      const maxConcurrent = Number.isFinite(Number(meta.maxConcurrent)) && Number(meta.maxConcurrent) >= 1
        ? Math.trunc(Number(meta.maxConcurrent))
        : DEFAULT_COLAB_MAX_CONCURRENT;
      const running = state.jobs.filter((j) => j.providerType === 'colab' && j.status === 'running' && !j.colabGpuReleased);
      const queued = state.jobs.filter((j) => j.providerType === 'colab' && j.status === 'queued');
      const heldSessions = holdPool.summary();
      return {
        ...p,
        meta: {
          ...meta,
          maxConcurrent,
          runningCount: running.length,
          queuedCount: queued.length,
          heldSessions,
          activeJobs: running.map((j) => ({
            jobId: j.id,
            label: j.label || j.id,
            gpu: j.colabGpuActive || j.reuseGpu || j.colabGpu || 'A100',
            phase: j.colabPhase || 'acquiring',
            sessionId: j.colabSessionId || j.reuseSessionId || '',
            reused: Boolean(j.reuseSessionId),
          })),
        },
      };
    });
  }

  function load() {
    const raw = readJsonSafe(file);
    if (raw && typeof raw === 'object') {
      state.jobs = Array.isArray(raw.jobs) ? raw.jobs : [];
      state.slots = (raw.slots && typeof raw.slots === 'object' && !Array.isArray(raw.slots)) ? raw.slots : {};
      state.gpuBaseline = (raw.gpuBaseline && typeof raw.gpuBaseline === 'object' && !Array.isArray(raw.gpuBaseline)) ? raw.gpuBaseline : {};
    }
  }

  function save() {
    try {
      // Trim finished history beyond MAX_HISTORY
      const active = state.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
      const done = state.jobs.filter((j) => j.status !== 'queued' && j.status !== 'running').slice(-MAX_HISTORY);
      state.jobs = [...done, ...active];
      writeJsonAtomic(file, state, { indent: 2, trailingNewline: true, mode: 0o600, mkdirMode: 0o700 });
    } catch {}
  }

  load();

  function getFreshProbe(machine) {
    const probe = typeof getMachineProbe === 'function' ? getMachineProbe(machine) : null;
    if (!probe || typeof probe !== 'object') return null;
    if (probe.at && now() - probe.at > PROBE_FRESH_MS) return null;
    return probe;
  }

  function topologyFor(machine) {
    const custom = state.slots[machine] || {};
    const customGpu = Number.isFinite(Number(custom.gpu)) && Number(custom.gpu) > 0 ? Math.trunc(Number(custom.gpu)) : 0;
    const customCpu = Number.isFinite(Number(custom.cpu)) && Number(custom.cpu) > 0 ? Math.trunc(Number(custom.cpu)) : 0;
    const probe = getFreshProbe(machine);

    // Build GPU list
    let gpus = [];
    if (probe && Array.isArray(probe.gpus) && probe.gpus.length > 0) {
      gpus = probe.gpus
        .filter((g) => g && Number.isFinite(Number(g.index)))
        .map((g) => ({
          index: Math.trunc(Number(g.index)),
          name: cleanStr(g.name || '', 80),
          busy: Boolean(g.busy),
          numaNode: Number.isInteger(g.numaNode) && g.numaNode >= 0 ? g.numaNode : null,
        }))
        .sort((a, b) => a.index - b.index);
      if (customGpu > 0) {
        if (customGpu < gpus.length) gpus = gpus.slice(0, customGpu);
        else {
          const used = new Set(gpus.map((g) => g.index));
          let idx = 0;
          while (gpus.length < customGpu) {
            if (!used.has(idx)) {
              gpus.push({ index: idx, name: '', busy: false, numaNode: null });
              used.add(idx);
            }
            idx++;
          }
        }
      }
    } else {
      const cap = customGpu || DEFAULT_SLOTS.gpu;
      const extBusy = Boolean(probe && probe.hasGpu && probe.gpuBusy);
      for (let i = 0; i < cap; i++) {
        gpus.push({ index: i, name: '', busy: extBusy, numaNode: null });
      }
    }

    // Build NUMA / CPU slot list
    let numaNodes = [];
    if (probe && Array.isArray(probe.numaNodes) && probe.numaNodes.length > 0) {
      numaNodes = probe.numaNodes
        .filter((n) => n && Number.isFinite(Number(n.id)))
        .map((n) => {
          const phys = inferSlotPhysicalCores(n, probe);
          return {
            id: Math.trunc(Number(n.id)),
            cpuList: cleanStr(n.cpuList || '', 120),
            cpuCount: Number.isFinite(Number(n.cpuCount)) && Number(n.cpuCount) > 0 ? Math.trunc(Number(n.cpuCount)) : 0,
            ...(phys > 0 ? { physicalCpuCount: phys } : {}),
            busy: Boolean(n.busy),
          };
        })
        .sort((a, b) => a.id - b.id);
      if (customCpu > 0) {
        if (customCpu < numaNodes.length) numaNodes = numaNodes.slice(0, customCpu);
        else {
          const used = new Set(numaNodes.map((n) => n.id));
          let id = 0;
          while (numaNodes.length < customCpu) {
            if (!used.has(id)) {
              numaNodes.push({ id, cpuList: '', cpuCount: 0, busy: Boolean(probe.cpuBusy) });
              used.add(id);
            }
            id++;
          }
        }
      }
    } else {
      const cap = customCpu || DEFAULT_SLOTS.cpu;
      const extBusy = Boolean(probe && probe.cpuBusy);
      for (let i = 0; i < cap; i++) {
        numaNodes.push({ id: i, cpuList: '', cpuCount: 0, busy: extBusy });
      }
    }

    return { gpus, numaNodes, probeFresh: Boolean(probe) };
  }

  // GPU baseline / lost-card / Xid health (compute-health.js); the baseline lives in state.gpuBaseline
  const gpuHealth = createGpuHealth({ baselines: () => state.gpuBaseline, getFreshProbe, now, save, onHealthChange });
  const { observeProbe, healthFor } = gpuHealth;

  function slotsFor(machine) {
    const topo = topologyFor(machine);
    return {
      gpu: topo.gpus.length,
      cpu: topo.numaNodes.length,
    };
  }

  // resetGpuBaseline: the machine's cards changed on purpose (card removed / swapped), or an Xid was looked at and
  // accepted without a reboot -- take what the latest probe shows as the new baseline and forget older Xids.
  function defaultCpusFor(machine) {
    const m = cleanStr(machine, 60);
    if (!m) return 0;
    return machinePhysicalSummary(topologyFor(m), getFreshProbe(m), state.slots[m] || {}).defaultSlotPhysicalCpus;
  }

  function setSlots({ machine, gpu, cpu, reservedCpus, maxCpus, resetGpuBaseline = false } = {}) {
    const m = cleanStr(machine, 60);
    if (!m) return { ok: false, msg: '缺少 machine 参数' };
    const cur = { ...(state.slots[m] || {}) };
    if (gpu !== undefined && Number.isFinite(Number(gpu)) && Number(gpu) >= 1 && Number(gpu) <= 16) cur.gpu = Math.trunc(Number(gpu));
    if (cpu !== undefined && Number.isFinite(Number(cpu)) && Number(cpu) >= 1 && Number(cpu) <= 32) cur.cpu = Math.trunc(Number(cpu));
    if (reservedCpus !== undefined && Number.isInteger(Number(reservedCpus)) && Number(reservedCpus) >= 0) cur.reservedCpus = Number(reservedCpus);
    if (maxCpus !== undefined && Number.isInteger(Number(maxCpus)) && Number(maxCpus) >= 0) { if (Number(maxCpus) === 0) delete cur.maxCpus; else cur.maxCpus = Number(maxCpus); }
    state.slots[m] = cur;
    if (resetGpuBaseline === true || resetGpuBaseline === 'true') gpuHealth.resetBaseline(m);
    reconcile();
    save();
    return { ok: true, machine: m, slots: slotsFor(m), health: healthFor(m) };
  }

  const gibOf = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v) * 10) / 10 : null);
  function noteMem(job, { memUsedGiB, memPeakGiB } = {}) {
    const cur = gibOf(memUsedGiB);
    const peak = gibOf(memPeakGiB);
    if (cur !== null) job.memUsedGiB = cur;
    if (peak !== null || cur !== null) job.memPeakGiB = Math.max(Number(job.memPeakGiB) || 0, peak || 0, cur || 0);
  }
  // what a running job holds for the admission: its stated memGiB, or what it really uses when that is more
  // (dell97 12-19: P0-063 stated 45 GiB and held 90.7 GB; two jobs let in beside it ended in global OOM kills)
  const memHeldGiB = (j) => Math.max(Number(j.memGiB) || 0, Number(j.memUsedGiB) || 0);

  function reclaimStale() {
    const t = now();
    let changed = false;
    const lost = [];
    for (const j of state.jobs) {
      if (j.status === 'running' && t - (j.heartbeatAt || j.startedAt || j.createdAt) > leaseMs) {
        j.status = 'failed';
        j.reason = '心跳超时自动回收槽位';
        j.heartbeatLost = true;
        j.endedAt = t;
        changed = true;
        lost.push(j);
      }
    }
    for (const j of lost) {
      // Colab burns paid CCU without an external GPU probe: reclaim must stop the runner and runtime.
      if (j.mode === 'remote' && j.providerType === 'colab' && typeof onCancelRemote === 'function') {
        try { Promise.resolve(onCancelRemote({ ...j })).catch(() => {}); } catch {}
      }
      // a job reclaimed this way never sends its own "done": its node (and through it the user) must still hear of it
      try { onJobLost({ ...j }); } catch {}
    }
    return changed;
  }

  function resolveNumaCpuInfo(numaIds, numaNodes, job = null, probe = null, customSlot = {}) {
    const matched = numaIds.map((id) => numaNodes.find((n) => n.id === id)).filter(Boolean);
    const assignedCpus = matched.map((n) => n.cpuList).filter(Boolean).join(',');
    const assignedCpuCount = matched.reduce((sum, n) => sum + (Number(n.cpuCount) || 0), 0);
    const assignedPhysicalCpus = resolveAssignedPhysicalCpus({ numaIds, numaNodes, probe, requestedCpus: job && job.cpus, customSlot });
    return { assignedCpus, assignedCpuCount, assignedPhysicalCpus };
  }

  function reconcile() {
    let changed = reclaimStale();
    const newlyDispatched = [];
    const queuedWithIdx = state.jobs
      .map((job, idx) => ({ job, idx }))
      .filter((x) => x.job.status === 'queued')
      .sort((a, b) =>
        (priorityRank(a.job.priority) - priorityRank(b.job.priority)) ||
        ((a.job.createdAt || 0) - (b.job.createdAt || 0)) ||
        (a.idx - b.idx)
      );

    // ---- 0) Cloud provider ('colab') independent multi-GPU concurrency pool ----
    const queuedColab = queuedWithIdx.filter((x) => x.job.providerType === 'colab').map((x) => x.job);
    if (queuedColab.length) {
      const colabProv = providers.get('colab');
      const colabMeta = (colabProv && colabProv.meta) || {};
      const maxColabConcurrent = Number.isFinite(Number(colabMeta.maxConcurrent)) && Number(colabMeta.maxConcurrent) >= 1
        ? Math.trunc(Number(colabMeta.maxConcurrent))
        : DEFAULT_COLAB_MAX_CONCURRENT;
      const runningColabJobs = state.jobs.filter((j) => j.providerType === 'colab' && j.status === 'running');
      for (const job of queuedColab) {
        if (!job.machine && colabMeta.machine) {
          job.machine = colabMeta.machine;
        }
        if (!job.machine) {
          job.waitReason = '等待 Google Colab 网关机上线（尚未检测到上报 colab-status 的节点）';
          continue;
        }
        const decision = admitColabJob(job, {
          runningJobs: runningColabJobs,
          holdPool,
          maxConcurrent: maxColabConcurrent,
        });
        if (!decision.ok) {
          job.waitReason = decision.waitReason;
          continue;
        }
        if (decision.reuseHeld) {
          const held = decision.reuseHeld;
          job.reuseSessionId = held.sessionId;
          job.reuseGpu = held.gpu;
          const hadRequest = Boolean(held.request);
          releaseColab(held.sessionId, false);
          const sameOwner = job.projectId === held.projectId
            && (job.batchId || '') === (held.batchId || '')
            && (!held.nodeId || job.nodeId === held.nodeId);
          if (!sameOwner && typeof onColabTakeover === 'function') {
            try { Promise.resolve(onColabTakeover({ ...held, hadRequest }, { ...job }, 'takeover')).catch(() => {}); } catch {}
          }
        } else if (decision.conflictHolds.length) {
          for (const held of decision.conflictHolds) {
            const hadRequest = Boolean(held.request);
            releaseColab(held.sessionId, true);
            const sameOwner = job.projectId === held.projectId
              && (job.batchId || '') === (held.batchId || '')
              && (!held.nodeId || job.nodeId === held.nodeId);
            if (!sameOwner && typeof onColabTakeover === 'function') {
              try { Promise.resolve(onColabTakeover({ ...held, hadRequest }, { ...job }, 'displaced')).catch(() => {}); } catch {}
            }
          }
        }
        job.status = 'running';
        job.startedAt = now();
        job.heartbeatAt = job.startedAt;
        job.waitReason = '';
        runningColabJobs.push(job);
        if (job.mode === 'remote') newlyDispatched.push(job);
        changed = true;
      }
    }

    // ---- 0b) External HPC provider ('sugon') independent concurrency pool ----
    const queuedSugon = queuedWithIdx.filter((x) => x.job.providerType === 'sugon').map((x) => x.job);
    if (queuedSugon.length) {
      const sugonProv = providers.get('sugon');
      const sugonMeta = (sugonProv && sugonProv.meta) || {};
      const slots = createSugonSlots(sugonMeta, state.jobs); // per-center (sugonProfile) caps
      for (const job of queuedSugon) {
        if (!job.machine && sugonMeta.machine) job.machine = sugonMeta.machine;
        if (!job.machine) {
          job.waitReason = '等待曙光超算网关机上线（请在 ubuntu_hpc 配置 ~/.config/ame-hpc/sugon.json）';
          continue;
        }
        const slot = slots.take(job);
        if (slot.ok) {
          job.status = 'running';
          job.startedAt = now();
          job.heartbeatAt = job.startedAt;
          job.waitReason = '';
          if (job.mode === 'remote') newlyDispatched.push(job);
          changed = true;
        } else {
          job.waitReason = `曙光 ${slot.key} 并发槽位已满（运行中 ${slot.running}/${slot.cap}），排队等待释放`;
        }
      }
    }

    // Group local-agent queued jobs by machine
    const localQueued = queuedWithIdx.filter((x) => x.job.providerType !== 'colab' && x.job.providerType !== 'sugon');
    const machinesSet = new Set(localQueued.map((x) => x.job.machine));

    for (const machine of machinesSet) {
      if (isExcluded(machine)) {
        for (const x of localQueued) if (x.job.machine === machine) x.job.waitReason = `${machine} 已标记为不用于 HPC，不派发作业（请取消或改投其他机器）`;
        continue;
      }
      const topo = topologyFor(machine);
      const probe = getFreshProbe(machine);
      const gpuHealth = healthFor(machine);
      let reservedGiB = state.jobs
        .filter((j) => j.providerType !== 'colab' && j.providerType !== 'sugon' && j.machine === machine && j.status === 'running')
        .reduce((s, j) => s + memHeldGiB(j), 0);

      // ---- 1) GPU per-card scheduling with atomic multi-GPU + HoL anti-starvation ----
      const managedGpus = new Set();
      for (const j of state.jobs) {
        if (j.providerType !== 'colab' && j.providerType !== 'sugon' && j.machine === machine && j.resource === 'gpu' && j.status === 'running') {
          const ids = Array.isArray(j.assignedGpus) && j.assignedGpus.length ? j.assignedGpus : [0];
          for (const id of ids) managedGpus.add(id);
        }
      }

      let gpuHolReserved = null;
      const queuedGpu = localQueued.filter((x) => x.job.machine === machine && x.job.resource === 'gpu').map((x) => x.job);
      for (const job of queuedGpu) {
        const totalGpus = topo.gpus.length;
        const reqCount = job.gpus === 'all' ? totalGpus : Math.max(1, Number(job.gpus) || 1);

        // a lost card usually takes the "good" one down with it for CUDA/NCCL jobs (dell97, 12-15): send nothing new
        if (gpuHealth.degraded) {
          job.waitReason = `${machine} 显卡异常，暂停派发新的 GPU 作业：${gpuHealth.reasons.join('；')}`;
          continue;
        }

        if (reqCount > totalGpus) {
          job.waitReason = `${machine} 仅有 ${totalGpus} 张 GPU，无法满足 ${reqCount} 卡请求`;
          continue;
        }

        if (gpuHolReserved) {
          job.waitReason = `等待队头多卡作业 ${gpuHolReserved.id}（${gpuHolReserved.label}）优先获取 GPU（防饥饿预约）`;
          continue;
        }

        const freeGpus = topo.gpus.filter((g) => !managedGpus.has(g.index) && !g.busy);
        const extBusyGpus = topo.gpus.filter((g) => !managedGpus.has(g.index) && g.busy);

        const memWaitGpu = freeGpus.length >= reqCount ? memoryWait(machine, job, probe, reservedGiB) : '';
        if (memWaitGpu) {
          job.waitReason = memWaitGpu;
          continue;
        }

        if (freeGpus.length >= reqCount) {
          const picked = freeGpus.slice(0, reqCount);
          job.assignedGpus = picked.map((g) => g.index);

          // Populate NUMA affinity from assigned GPUs
          const affinitySet = [];
          for (const g of picked) {
            if (Number.isInteger(g.numaNode) && g.numaNode >= 0 && !affinitySet.includes(g.numaNode)) {
              affinitySet.push(g.numaNode);
            }
          }
          if (!affinitySet.length && topo.numaNodes.length === 1) {
            affinitySet.push(topo.numaNodes[0].id);
          }
          job.assignedNuma = affinitySet;
          const { assignedCpus, assignedCpuCount, assignedPhysicalCpus } = resolveNumaCpuInfo(affinitySet, topo.numaNodes, job, probe, state.slots[machine]);
          job.assignedCpus = assignedCpus;
          job.assignedCpuCount = assignedCpuCount;
          job.assignedPhysicalCpus = assignedPhysicalCpus;

          job.status = 'running';
          job.startedAt = now();
          job.heartbeatAt = job.startedAt;
          job.waitReason = '';
          reservedGiB += memHeldGiB(job);
          for (const id of job.assignedGpus) managedGpus.add(id);
          if (job.mode === 'remote') newlyDispatched.push(job);
          changed = true;
        } else {
          if (extBusyGpus.length > 0 && managedGpus.size === 0) {
            job.waitReason = `${machine} 的 GPU 正被外部进程占用（空闲 ${freeGpus.length}/${totalGpus}，需要 ${reqCount}），等待空闲`;
          } else if (extBusyGpus.length > 0) {
            job.waitReason = `${machine} 的 GPU 可用卡不足（空闲 ${freeGpus.length}/${totalGpus}，含外部进程占用，需要 ${reqCount}）`;
          } else {
            job.waitReason = `${machine} 的 GPU 槽位不足（已占 ${managedGpus.size}/${totalGpus}，需要 ${reqCount}）`;
          }
          // Head-of-Line reservation: prevent subsequent smaller GPU jobs from starving a waiting multi-GPU job
          if (reqCount > 1) {
            gpuHolReserved = job;
          }
        }
      }

      // ---- 2) CPU / NUMA slot scheduling with dual-socket concurrency + HoL anti-starvation ----
      const managedNuma = new Set();
      for (const j of state.jobs) {
        if (j.providerType !== 'colab' && j.providerType !== 'sugon' && j.machine === machine && j.resource === 'cpu' && j.status === 'running') {
          const ids = Array.isArray(j.assignedNuma) && j.assignedNuma.length ? j.assignedNuma : [0];
          for (const id of ids) managedNuma.add(id);
        }
      }

      let cpuHolReserved = null;
      const queuedCpu = localQueued.filter((x) => x.job.machine === machine && x.job.resource === 'cpu').map((x) => x.job);
      for (const job of queuedCpu) {
        const totalNuma = topo.numaNodes.length;
        const reqNuma = job.numa === 'all' ? totalNuma : Math.max(1, Number(job.numa) || 1);

        if (reqNuma > totalNuma) {
          job.waitReason = `${machine} 仅有 ${totalNuma} 个 NUMA 槽位，无法满足 ${reqNuma} 路请求`;
          continue;
        }

        if (cpuHolReserved) {
          job.waitReason = `等待队头多路 CPU 作业 ${cpuHolReserved.id}（${cpuHolReserved.label}）优先获取 NUMA 槽位（防饥饿预约）`;
          continue;
        }

        const freeNumas = topo.numaNodes.filter((n) => !managedNuma.has(n.id) && !n.busy);
        const extBusyNumas = topo.numaNodes.filter((n) => !managedNuma.has(n.id) && n.busy);

        const memWaitCpu = freeNumas.length >= reqNuma ? memoryWait(machine, job, probe, reservedGiB) : '';
        if (memWaitCpu) {
          job.waitReason = memWaitCpu;
          continue;
        }

        if (freeNumas.length >= reqNuma) {
          const picked = freeNumas.slice(0, reqNuma);
          job.assignedNuma = picked.map((n) => n.id);
          const { assignedCpus, assignedCpuCount, assignedPhysicalCpus } = resolveNumaCpuInfo(job.assignedNuma, topo.numaNodes, job, probe, state.slots[machine]);
          job.assignedCpus = assignedCpus;
          job.assignedCpuCount = assignedCpuCount;
          job.assignedPhysicalCpus = assignedPhysicalCpus;

          job.status = 'running';
          job.startedAt = now();
          job.heartbeatAt = job.startedAt;
          job.waitReason = '';
          reservedGiB += memHeldGiB(job);
          for (const id of job.assignedNuma) managedNuma.add(id);
          if (job.mode === 'remote') newlyDispatched.push(job);
          changed = true;
        } else {
          if (extBusyNumas.length > 0 && managedNuma.size === 0) {
            job.waitReason = `${machine} 的 CPU 正被外部进程占用（空闲 NUMA ${freeNumas.length}/${totalNuma}，需要 ${reqNuma}），等待空闲`;
          } else {
            job.waitReason = `${machine} 的 CPU/NUMA 槽位不足（已占 ${managedNuma.size}/${totalNuma}，需要 ${reqNuma}）`;
          }
          if (reqNuma > 1) {
            cpuHolReserved = job;
          }
        }
      }
    }
    if (changed) save();
    if (newlyDispatched.length && typeof onDispatchRemote === 'function') {
      for (const job of newlyDispatched) {
        try { Promise.resolve(onDispatchRemote(job)).catch(() => {}); } catch {}
      }
    }
    if (changed && typeof onChange === 'function') {
      try { onChange(); } catch {}
    }
    return changed;
  }

  function enqueue({
    machine, resource = 'gpu', gpus, numa, cpus, priority = 'normal', mode = 'local', providerType = 'local-agent',
    colabGpu = '', gpu = '', fallbackGpus, colabHighMem = false, reuseSession, acquireRetries, acquireWaitSec, acquireTimeoutMin,
    maxDurationMin, minBalanceCcu, uploadPaths, downloadPath = '', outputDir = '', sugonProfile = '', profile = '',
    partition = '', nodes, ntasks, walltime = '', remoteWorkDir = '', cwd = '', label = '', projectId = '', nodeId = '',
    batchId = '', notifyMode = '', memGiB, command = '',
  } = {}) {
    const provType = cleanStr(providerType, 32) || 'local-agent';
    let m = cleanStr(machine, 60);
    if (provType === 'colab' && !m) {
      const colabProv = providers.get('colab');
      if (colabProv && colabProv.meta && colabProv.meta.machine) {
        m = cleanStr(colabProv.meta.machine, 60);
      }
      if (!m) return { ok: false, msg: '当前无已激活的 Google Colab 网关机，请先在安装 colab CLI 的节点启动 Agent' };
    }
    if (provType === 'sugon' && !m) {
      const sugonProv = providers.get('sugon');
      if (sugonProv && sugonProv.meta && sugonProv.meta.machine) {
        m = cleanStr(sugonProv.meta.machine, 60);
      }
      if (!m) return { ok: false, msg: '当前无已激活的曙光超算网关机，请先在 ubuntu_hpc 配置 ~/.config/ame-hpc/sugon.json' };
    }
    const r = String(resource || 'gpu').trim().toLowerCase();
    if (!m) return { ok: false, msg: '缺少 machine 参数' };
    if (!RESOURCES.includes(r)) return { ok: false, msg: 'resource 仅支持 gpu 或 cpu' };
    if (provType !== 'colab' && provType !== 'sugon' && isExcluded(m)) return { ok: false, msg: `${m} 已标记为不用于 HPC（显卡另有用途），请改投其他算力机` };

    let reqGpus = 0;
    let reqNuma = 0;
    if (r === 'gpu') {
      reqGpus = parseSlotRequest(gpus, 1, 16);
      if (reqGpus === null) return { ok: false, msg: 'gpus 仅支持 1~16 的正整数或 "all"' };
      if (numa !== undefined && numa !== null && numa !== '') {
        reqNuma = parseSlotRequest(numa, 0, 32);
        if (reqNuma === null) return { ok: false, msg: 'numa 仅支持 1~32 的正整数或 "all"' };
      }
    } else {
      reqNuma = parseSlotRequest(numa, 1, 32);
      if (reqNuma === null) return { ok: false, msg: 'numa 仅支持 1~32 的正整数或 "all"' };
    }
    const mem = parseMemGiB(memGiB);
    if (mem.error) return { ok: false, msg: mem.error };
    const reqMemGiB = mem.value;
    const cpuReq = parseCpusRequest(cpus);
    if (cpuReq.error) return { ok: false, msg: cpuReq.error };

    const vPayload = validateQueuePayload({ command, cwd, uploadPaths, downloadPath, outputDir, remoteWorkDir });
    if (vPayload.error) return { ok: false, msg: vPayload.error };
    const clampInt = (v, lo, hi, fb) => (Number.isFinite(Number(v)) && Number(v) >= lo ? Math.min(hi, Math.max(lo, Math.trunc(Number(v)))) : fb);
    const explicitMin = Number.isFinite(Number(maxDurationMin)) && Number(maxDurationMin) > 0
      ? Math.max(1, Math.trunc(Number(maxDurationMin))) : 0;
    const wallMin = provType === 'sugon' ? patrolMinutes(walltime) : 0;
    if (provType === 'sugon' && !explicitMin && cleanStr(walltime, 32) && !wallMin) {
      return { ok: false, msg: 'walltime 需为正的巡检时长，如 12:00:00' };
    }
    const providerOpts = provType === 'colab' ? {
      colabGpu: cleanStr(colabGpu || gpu || 'A100', 24).toUpperCase() || 'A100',
      fallbackGpus: Array.isArray(fallbackGpus) ? fallbackGpus.map((x) => cleanStr(String(x || ''), 24).toUpperCase()).filter(Boolean).slice(0, 8) : ['L4', 'T4'],
      colabHighMem: Boolean(colabHighMem),
      ...(typeof reuseSession === 'boolean' ? { reuseSession } : {}),
      acquireRetries: clampInt(acquireRetries, 0, 3000, 0),
      acquireWaitSec: Number.isFinite(Number(acquireWaitSec)) && Number(acquireWaitSec) > 0 ? clampInt(acquireWaitSec, 5, 300, 30) : 30,
      acquireTimeoutMin: clampInt(acquireTimeoutMin, 0, 1440, 0),
      maxDurationMin: explicitMin || 120,
      minBalanceCcu: Number.isFinite(Number(minBalanceCcu)) && Number(minBalanceCcu) >= 0 ? Number(minBalanceCcu) : 15,
      uploadPaths: vPayload.uploadPaths,
      downloadPath: vPayload.downloadPath,
      outputDir: vPayload.outputDir,
    } : provType === 'sugon' ? {
      sugonProfile: cleanStr(sugonProfile || profile, 60),
      partition: cleanStr(partition, 80),
      nodes: clampInt(nodes, 1, 1024, 1),
      ntasks: clampInt(ntasks, 1, 65536, 1),
      walltime: cleanStr(walltime, 32),
      maxDurationMin: explicitMin || wallMin || null, // resolved profile arrives with the first gateway heartbeat
      remoteWorkDir: vPayload.remoteWorkDir,
      uploadPaths: vPayload.uploadPaths,
      downloadPath: vPayload.downloadPath,
      outputDir: vPayload.outputDir,
    } : explicitMin ? { maxDurationMin: explicitMin } : {};

    const t = now();
    const cleanBatchId = cleanStr(batchId, 60);
    const rawNotify = String(notifyMode || '').trim().toLowerCase();
    const cleanNotifyMode = ['batch_or_error', 'each', 'error_only'].includes(rawNotify)
      ? rawNotify
      : (cleanBatchId ? 'batch_or_error' : 'each');
    const job = {
      id: 'qjob_' + crypto.randomBytes(5).toString('hex'),
      machine: m,
      resource: r,
      gpus: reqGpus,
      numa: reqNuma,
      ...(cpuReq.value > 0 ? { cpus: cpuReq.value } : {}),
      ...(reqMemGiB > 0 ? { memGiB: reqMemGiB } : {}),
      priority: cleanPriority(priority),
      mode: mode === 'remote' ? 'remote' : 'local',
      providerType: provType,
      ...providerOpts,
      cwd: vPayload.cwd,
      assignedGpus: [],
      assignedNuma: [],
      assignedCpus: '',
      assignedCpuCount: 0,
      assignedPhysicalCpus: 0,
      label: cleanStr(label, 120) || `${r.toUpperCase()} 计算作业`,
      projectId: cleanStr(projectId, 40),
      nodeId: cleanStr(nodeId, 40),
      ...(cleanBatchId ? { batchId: cleanBatchId } : {}),
      notifyMode: cleanNotifyMode,
      command: vPayload.command,
      status: 'queued',
      waitReason: '',
      exitCode: null,
      durationMs: 0,
      tail: '',
      createdAt: t,
      startedAt: 0,
      heartbeatAt: 0,
      endedAt: 0,
    };
    state.jobs.push(job);
    reconcile();
    save();
    const position = job.status === 'queued'
      ? state.jobs.filter((x) => x.machine === m && x.resource === r && x.status === 'queued').findIndex((x) => x.id === job.id) + 1
      : 0;
    return { ok: true, job, granted: job.status === 'running', position };
  }

  function poll(jobId) {
    reconcile();
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, msg: '找不到排队作业：' + String(jobId || '') };
    if (job.status === 'running') {
      job.heartbeatAt = now();
    }
    save();
    const position = job.status === 'queued'
      ? state.jobs.filter((x) => x.machine === job.machine && x.resource === job.resource && x.status === 'queued').findIndex((x) => x.id === job.id) + 1
      : 0;
    return { ok: true, job, granted: job.status === 'running', position };
  }

  // Match independent sacct alerts even when the scanner wins the race with compute-done.
  function noteSlurm(job, { slurmJobId, profileId }) {
    if (job.providerType !== 'sugon' || !slurmJobId) return;
    job.slurmJobId = cleanStr(String(slurmJobId), 60);
    job.sugonProfile = cleanStr(profileId, 80) || job.sugonProfile;
  }

  function findSugonJob(profileId, slurmJobId) {
    return state.jobs.find((j) => j.providerType === 'sugon' && j.sugonProfile === profileId && j.slurmJobId === String(slurmJobId));
  }

  // mem: { memUsedGiB, memPeakGiB } the agent measured for the job's unit (Linux); kept for the memory admission
  function heartbeat(jobId, mem = {}) {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) {
      if (mem && mem.providerType === 'colab' && typeof onCancelRemote === 'function') {
        try {
          Promise.resolve(onCancelRemote({
            id: cleanStr(jobId, 60), machine: cleanStr(mem.machine, 60), providerType: 'colab', mode: 'remote',
          })).catch(() => {});
        } catch {}
        return { ok: false, msg: '找不到作业', killSent: true };
      }
      return { ok: false, msg: '找不到作业' };
    }
    if (job.status === 'running') {
      const t = now();
      job.heartbeatAt = t;
      noteMem(job, mem);
      noteSlurm(job, mem);
      if (typeof mem.tail === 'string' && mem.tail) job.tail = mem.tail.slice(-2000);
      if (Number(mem.lastOutputAt) > 0) job.lastOutputAt = Number(mem.lastOutputAt);
      if (mem.gpuUtilPct !== undefined && mem.gpuUtilPct !== null && Number.isFinite(Number(mem.gpuUtilPct))) job.gpuUtilPct = Math.max(0, Math.trunc(Number(mem.gpuUtilPct)));
      if (mem.gpuMemMiB !== undefined && mem.gpuMemMiB !== null && Number.isFinite(Number(mem.gpuMemMiB))) job.gpuMemMiB = Math.max(0, Math.trunc(Number(mem.gpuMemMiB)));
      if (mem.cpuSec !== undefined && mem.cpuSec !== null && Number.isFinite(Number(mem.cpuSec))) job.cpuSec = Math.max(0, Number(mem.cpuSec));
      if (typeof mem.idleSuspected === 'boolean') job.idleSuspected = mem.idleSuspected;
      let colabGpuNarrowed = false;
      if (job.providerType === 'colab') {
        const prevGpu = job.colabGpuActive || '';
        const prevPhase = job.colabPhase || '';
        if (typeof mem.phase === 'string' && mem.phase.trim()) job.colabPhase = cleanStr(mem.phase, 32);
        if (typeof mem.colabGpuActive === 'string' && mem.colabGpuActive.trim()) {
          job.colabGpuActive = cleanStr(mem.colabGpuActive, 24).toUpperCase();
        }
        if (typeof mem.colabSessionId === 'string' && mem.colabSessionId.trim()) {
          job.colabSessionId = cleanStr(mem.colabSessionId, 120);
        }
        // Once a Colab job locks onto its actual GPU (leaving acquiring/probing), release unused fallback models.
        if (job.colabGpuActive && job.colabPhase && job.colabPhase !== 'acquiring' && job.colabPhase !== 'probing'
          && (job.colabGpuActive !== prevGpu || prevPhase === '' || prevPhase === 'acquiring' || prevPhase === 'probing')) {
          colabGpuNarrowed = true;
        }
        // Early GPU hand-off: outputs already spooled to Google Drive, so release GPU slot/session to next job
        // immediately while this job finishes streaming from Drive to NAS before emitting compute-done.
        if (mem.gpuReleased === true && !job.colabGpuReleased) {
          job.colabGpuReleased = true;
          colabGpuNarrowed = true;
          const sid = cleanStr(mem.reusableSessionId || '', 120);
          if (sid && (!mem.machine || mem.machine === job.machine)) {
            const gpu = cleanStr(mem.colabGpuActive || job.colabGpuActive || job.colabGpu, 24).toUpperCase();
            const held = {
              sessionId: sid, gpu, highMem: Boolean(job.colabHighMem),
              batchId: job.batchId || '', machine: job.machine, projectId: job.projectId, nodeId: job.nodeId, jobId: job.id,
            };
            const maxUntil = t + (['A100', 'H100', 'G4'].includes(gpu) ? 900000 : 45000);
            const until = Number.isSafeInteger(mem.holdUntil) ? Math.min(maxUntil, mem.holdUntil) : maxUntil;
            if (allowsReuse(job, gpu) && until > t) {
              holdPool.put(held, until);
            }
          }
        }
      }
      let patrolStart = job.startedAt ?? job.createdAt ?? t;
      if (job.providerType === 'sugon') {
        // Managed workers also heartbeat during upload and PENDING. Only count from observed execution.
        const running = mem.slurmState === 'RUNNING' || mem.slurmState === 'R';
        if (!job.maxDurationMin && (mem.maxWalltime || running)) {
          job.maxDurationMin = patrolMinutes(job.walltime) || patrolMinutes(mem.maxWalltime) || 1440;
        }
        if (running) job.slurmStartedAt ??= t;
        patrolStart = running ? job.slurmStartedAt : null;
      }
      const maxMs = patrolStart !== null && Number(job.maxDurationMin) > 0 ? Number(job.maxDurationMin) * 60000 : 0;
      const elapsedMs = maxMs > 0 ? Math.max(0, t - patrolStart) : 0;
      const dueOvertime = maxMs > 0 && (Boolean(mem.overtime) || elapsedMs >= maxMs)
        && (!job.overtimeNotifiedAt || (t - job.overtimeNotifiedAt) >= Math.max(30 * 60000, maxMs));
      if (dueOvertime) job.overtimeNotifiedAt = t;
      save();
      if (colabGpuNarrowed) reconcile();
      if (typeof onJobHeartbeat === 'function') { try { onJobHeartbeat(job, mem, t); } catch {} }
      if (dueOvertime) { try { onJobOvertime({ ...job, elapsedMs: Math.max(elapsedMs, maxMs) }); } catch {} }
      return { ok: true, job, ...(dueOvertime ? { overtimeNotified: true } : {}) };
    }
    // Re-issue colab-kill if an orphaned Colab runner keeps heartbeating after reclaim/cancel/done (e.g. post-reconnect).
    if (job.providerType === 'colab' && job.mode === 'remote' && typeof onCancelRemote === 'function') {
      try { Promise.resolve(onCancelRemote({ ...job, machine: cleanStr(mem.machine, 60) || job.machine })).catch(() => {}); } catch {}
      return { ok: true, job, killSent: true };
    }
    return { ok: true, job };
  }

  function complete(jobId, { ok = true, reason = '', exitCode = null, durationMs = 0, tail = '', memPeakGiB, slurmJobId, profileId, reusableSessionId = '', colabActiveGpu = '', holdUntil, gateway = '' } = {}) {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, msg: '找不到作业' };
    if (job.status !== 'queued' && job.status !== 'running') return { ok: true, job, duplicate: true };
    noteSlurm(job, { slurmJobId, profileId });
    noteMem(job, { memPeakGiB });
    job.status = ok ? 'done' : 'failed';
    job.reason = cleanStr(reason, 200);
    if (exitCode !== null && exitCode !== undefined) job.exitCode = Number(exitCode);
    if (durationMs) job.durationMs = Math.max(0, Number(durationMs) || 0);
    if (tail) job.tail = String(tail).slice(-2000);
    job.endedAt = now();
    if (job.providerType === 'colab' && reusableSessionId && (!gateway || gateway === job.machine)) {
      const gpu = cleanStr(colabActiveGpu || job.colabGpuActive || job.colabGpu, 24).toUpperCase();
      const held = { sessionId: cleanStr(reusableSessionId, 120), gpu, highMem: Boolean(job.colabHighMem),
        batchId: job.batchId || '', machine: job.machine, projectId: job.projectId, nodeId: job.nodeId, jobId };
      const maxUntil = now() + (['A100', 'H100', 'G4'].includes(gpu) ? 900000 : 45000);
      const until = Number.isSafeInteger(holdUntil) ? Math.min(maxUntil, holdUntil) : maxUntil;
      if (!allowsReuse(job, gpu) || until <= now()) {
        if (onStopColabSession) {
          try { Promise.resolve(onStopColabSession(held)).catch(() => {}); } catch {}
        }
      } else {
        holdPool.put(held, until);
      }
    }
    reconcile();
    save();
    if (typeof onChange === 'function') { try { onChange(); } catch {} }
    return { ok: true, job };
  }

  function setPriority(jobId, priority = 'urgent') {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, msg: '找不到作业' };
    if (job.status !== 'queued') return { ok: false, msg: '仅排队中的作业可调整优先级' };
    job.priority = cleanPriority(priority);
    reconcile();
    save();
    if (typeof onChange === 'function') { try { onChange(); } catch {} }
    return { ok: true, job };
  }

  function cancel(jobId) {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, msg: '找不到作业' };
    const wasRunningRemote = job.status === 'running' && job.mode === 'remote';
    if (job.status === 'queued' || job.status === 'running') { job.status = 'cancelled'; job.reason = '已取消'; job.endedAt = now(); }
    if (wasRunningRemote && typeof onCancelRemote === 'function') { try { Promise.resolve(onCancelRemote(job)).catch(() => {}); } catch {} }
    reconcile(); save();
    if (typeof onChange === 'function') { try { onChange(); } catch {} }
    return { ok: true, job };
  }
  function requeue(jobId, waitReason = '') {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job || job.status !== 'running') return { ok: false, msg: '仅运行中的作业可放回排队' };
    job.status = 'queued'; job.startedAt = 0; job.heartbeatAt = 0; job.assignedGpus = []; job.assignedNuma = [];
    delete job.reuseSessionId;
    delete job.reuseGpu;
    delete job.colabGpuActive;
    delete job.colabPhase;
    delete job.colabSessionId;
    delete job.colabGpuReleased;
    delete job.slurmStartedAt;
    delete job.overtimeNotifiedAt;
    job.assignedCpus = ''; job.assignedCpuCount = 0; job.assignedPhysicalCpus = 0;
    job.waitReason = cleanStr(waitReason, 200) || '网关机正在重启，重连后自动派发';
    save();
    if (typeof onChange === 'function') { try { onChange(); } catch {} }
    return { ok: true, job };
  }
  function clearDone() {
    state.jobs = state.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    save();
    if (typeof onChange === 'function') { try { onChange(); } catch {} }
    return { ok: true, jobs: state.jobs };
  }

  function list({ machine = '', resource = '' } = {}) {
    reconcile();
    const m = cleanStr(machine, 60);
    const r = cleanStr(resource, 20).toLowerCase();
    const jobs = state.jobs.filter((j) => (!m || j.machine === m) && (!r || j.resource === r));
    const result = { ok: true, jobs, slots: { ...state.slots }, providers: listProviders() };
    if (m) {
      result.topology = topologyFor(m);
      result.health = healthFor(m);
    }
    return result;
  }

  function markKeepAlive(jobId, untilTs) {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, msg: '找不到作业' };
    job.idleKeepAliveUntil = Number(untilTs) || 0;
    job.idleSuspected = false;
    save();
    return { ok: true, job };
  }

  return {
    colabHold, colabHolds, releaseColab, setColabDeadline,
    enqueue, poll, heartbeat, markKeepAlive, findSugonJob, complete, cancel, requeue, setPriority, clearDone, setSlots, list, reconcile,
    slotsFor, defaultCpusFor, topologyFor, observeProbe, healthFor, registerProvider, getProvider, listProviders,
  };
}

module.exports = { createComputeQueue };
