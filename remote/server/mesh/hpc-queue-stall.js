'use strict';
// Mini-Slurm queued-job starvation / external-block detector:
// `reclaimStale`, `hpc_idle`, and `overtime` only monitor `running` jobs, while watchdog W1/W3/W8 skip
// nodes that own any `queued` job (`hasPendingJobs === true`). If local queued jobs stay `queued`
// (`startedAt === 0`) while NO same-resource Mini-Slurm job is running on that machine for >= queueBlockAlertMin
// (default 15m) *since the slot actually became idle* (max of earliest createdAt, last competing endedAt of a
// job that ran, and lastRunningSeenAt), they are blocked by an external condition (external GPU compute process,
// <8 GiB free VRAM, host offline, GPU health fault, or RAM/CPU admission) rather than waiting in a serial queue
// or crossing a multi-second handoff gap between consecutive jobs.
// Aggregates alerts by (machine, projectId, resource) so one stalled machine produces one consolidated alert
// instead of per-job storms, and clears once the queue empties or a competing job starts running again.

const { pausedBy } = require('./helpers');

const DEFAULT_QUEUE_BLOCK_MIN = 15;

function fmtGiB(mib) {
  return (Number(mib || 0) / 1024).toFixed(1);
}

function isLocalQueueJob(job) {
  return Boolean(job && job.machine && job.providerType !== 'colab' && job.providerType !== 'sugon');
}

function matchesResource(job, targetResource) {
  if (targetResource === 'gpu') return job.resource === 'gpu';
  return true;
}

function diagnoseQueueBlock(job, { liveMachine = null, health = null } = {}) {
  const mach = String((job && job.machine) || '');
  if (!liveMachine || !liveMachine.online) {
    return `机器「${mach}」当前离线`;
  }
  if (job.resource === 'gpu' && health && (health.degraded || health.blocked)) {
    const detail = (Array.isArray(health.reasons) && health.reasons.length ? health.reasons.join('；') : health.reason) || '掉卡或 Xid 告警';
    return `GPU 健康异常被阻断（${detail}）`;
  }
  const probe = liveMachine.computeProbe || null;
  if (!probe) {
    return `机器「${mach}」暂无最新硬件探针，调度准入未放行`;
  }
  if (job.resource === 'gpu') {
    const gpus = Array.isArray(probe.gpus) ? probe.gpus : [];
    const busyGpus = gpus.filter((g) => g && g.busy);
    if (busyGpus.length > 0) {
      const desc = busyGpus.slice(0, 2).map((g) => {
        const used = Number(g.memUsedMiB) || 0;
        const total = Number(g.memTotalMiB) || 0;
        const free = Math.max(0, total - used);
        const procNote = Number.isInteger(g.computeProcs)
          ? `，计算进程 ${g.computeProcs}${Number.isInteger(g.graphicsProcs) ? `/图形 ${g.graphicsProcs}` : ''}`
          : '';
        return `GPU${g.index} 报 busy（显存 ${fmtGiB(used)}/${fmtGiB(total)} GiB，剩 ${fmtGiB(free)} GiB，利用率 ${Number(g.utilPct) || 0}%${procNote}）`;
      }).join('；');
      return `本机无在跑 GPU 队列作业，但 ${desc}`;
    }
    if (probe.gpuBusy) {
      return `本机无在跑 GPU 队列作业，但探针报告 GPU 外部忙碌（gpuBusy=true）`;
    }
  }
  if (job.resource === 'cpu' && probe.cpuBusy) {
    return `本机无在跑队列作业，但外部 CPU 负载过高（cpuBusy=true）`;
  }
  if (Number(job.memGiB) > 0 && Number(probe.memAvailGiB || probe.memFreeGiB) > 0) {
    const avail = Number(probe.memAvailGiB || probe.memFreeGiB);
    if (avail < Number(job.memGiB)) {
      return `本机可用内存不足（需要 ${job.memGiB} GiB，当前可用 ${avail.toFixed(1)} GiB）`;
    }
  }
  return `本机无同资源在跑队列作业，但资源准入未放行（请调 hpc_status / mesh_status 核查）`;
}

function createHpcQueueStallWatch(ctx, { blockMin = DEFAULT_QUEUE_BLOCK_MIN, now = () => Date.now() } = {}) {
  const warned = new Map(); // `${machine}|${projectId}|${resource}` -> { at, reason, count, jobIds }
  const lastRunningSeenAt = new Map(); // `${machine}|gpu` or `${machine}|*` -> ts

  function hasCompetingRunningJob(jobs, machine, resource) {
    return jobs.some((r) => isLocalQueueJob(r) && r.status === 'running' && r.machine === machine && matchesResource(r, resource));
  }

  function lastCompetingEndedAt(jobs, machine, resource) {
    let latest = 0;
    for (const r of jobs) {
      if (!isLocalQueueJob(r) || r.machine !== machine || !matchesResource(r, resource)) continue;
      // Ignore queued-and-cancelled jobs (startedAt === 0): they never held a compute slot.
      if (!(Number(r.startedAt) > 0)) continue;
      const endedAt = Number(r.endedAt) || 0;
      if (endedAt > latest) latest = endedAt;
    }
    return latest;
  }

  function recordRunningSnapshot(jobs, curTime) {
    for (const r of jobs) {
      if (!isLocalQueueJob(r) || r.status !== 'running') continue;
      lastRunningSeenAt.set(`${r.machine}|*`, curTime);
      if (r.resource === 'gpu') lastRunningSeenAt.set(`${r.machine}|gpu`, curTime);
    }
  }

  function lastBusySeen(machine, resource) {
    return lastRunningSeenAt.get(`${machine}|${resource === 'gpu' ? 'gpu' : '*'}`) || 0;
  }

  function pickTargetNode(proj, groupJobs) {
    const activeNodes = (proj.nodes || []).filter((n) => n && !n.archived);
    const ownerIds = [...new Set(groupJobs.map((j) => j.nodeId).filter(Boolean))];
    if (ownerIds.length === 1) {
      const owner = activeNodes.find((n) => n.id === ownerIds[0]);
      if (owner) return owner;
    }
    const master = activeNodes.find((n) => n.role === 'master');
    if (master) return master;
    for (const id of ownerIds) {
      const match = activeNodes.find((n) => n.id === id);
      if (match) return match;
    }
    return null;
  }

  async function tick(curTime = now()) {
    const q = ctx.computeQueue;
    if (!q || typeof q.list !== 'function') return { checked: 0, alerted: 0 };
    const jobs = (q.list({}).jobs || []);

    recordRunningSnapshot(jobs, curTime);

    const groups = new Map();
    let checked = 0;
    for (const job of jobs) {
      if (!isLocalQueueJob(job) || job.status !== 'queued' || Number(job.startedAt) > 0) continue;
      checked++;
      const resource = job.resource || 'none';
      const projectId = job.projectId || '';
      const key = `${job.machine}|${projectId}|${resource}`;
      let g = groups.get(key);
      if (!g) {
        g = { key, machine: job.machine, projectId, resource, jobs: [] };
        groups.set(key, g);
      }
      g.jobs.push(job);
    }

    for (const key of [...warned.keys()]) {
      const g = groups.get(key);
      if (!g || hasCompetingRunningJob(jobs, g.machine, g.resource)) {
        warned.delete(key);
      }
    }

    const cfgMin = Number(ctx.watchdog && typeof ctx.watchdog.getConfig === 'function' && ctx.watchdog.getConfig().queueBlockAlertMin);
    const effectiveMin = cfgMin > 0 ? cfgMin : blockMin;
    const thresholdMs = effectiveMin * 60e3;
    const projects = (ctx.data && Array.isArray(ctx.data.projects)) ? ctx.data.projects : [];
    let alerted = 0;

    for (const g of groups.values()) {
      if (hasCompetingRunningJob(jobs, g.machine, g.resource)) continue;
      if (warned.has(g.key)) continue;

      g.jobs.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      const createdTimes = g.jobs.map((j) => Number(j.createdAt) || 0).filter((t) => t > 0);
      if (!createdTimes.length) continue;
      const earliestCreatedAt = createdTimes[0];
      const lastEnded = lastCompetingEndedAt(jobs, g.machine, g.resource);
      const lastSeen = lastBusySeen(g.machine, g.resource);
      const blockedSince = Math.max(earliestCreatedAt, lastEnded, lastSeen);
      if (curTime - blockedSince < thresholdMs) continue;

      const proj = g.projectId ? projects.find((p) => p && p.id === g.projectId) : null;
      if (proj && (proj.status === 'completed' || proj.watchdogPaused || pausedBy(proj, projects))) continue;

      const headJob = g.jobs[0];
      const liveMachine = ctx.machines && typeof ctx.machines.get === 'function' ? ctx.machines.get(g.machine) : null;
      const health = typeof q.healthFor === 'function' ? q.healthFor(g.machine) : null;
      const reason = diagnoseQueueBlock(headJob, { liveMachine, health });
      const waitMin = Math.max(1, Math.round((curTime - blockedSince) / 60e3));
      const count = g.jobs.length;
      const jobIds = g.jobs.map((j) => j.id);
      warned.set(g.key, { at: curTime, reason, count, jobIds });
      alerted++;

      const sample = g.jobs.slice(0, 5).map((j) => `${j.label || j.id} (${j.id})`).join('、');
      const more = count > 5 ? ` 等共 ${count} 个` : '';
      const summary = count === 1
        ? `计算作业「${headJob.label || headJob.id}」在 ${g.machine} 空转阻塞 ${waitMin} 分钟仍未开跑：${reason}`
        : `机器 ${g.machine} 上共 ${count} 个 ${g.resource} 排队作业已空转阻塞 ${waitMin} 分钟仍未开跑（${sample}${more}）：${reason}`;

      if (proj) {
        const targetNode = pickTargetNode(proj, g.jobs);
        if (typeof ctx.recordEvent === 'function') {
          ctx.recordEvent(proj, {
            source: 'watchdog',
            kind: 'HPC_QUEUE_BLOCKED',
            machine: g.machine,
            nodeId: targetNode ? targetNode.id : null,
            summary,
            payload: { jobId: headJob.id, jobIds: jobIds.slice(0, 20), count, resource: g.resource, waitMin, reason },
          });
        }
        if (targetNode && typeof ctx.deliverToNode === 'function') {
          const jobLine = count === 1
            ? `作业：${headJob.label || headJob.id} (${headJob.id}，resource=${g.resource})`
            : `受阻作业（共 ${count} 个，resource=${g.resource}）：${sample}${more}`;
          const cancelHint = count === 1 ? `调 hpc_cancel(jobId="${headJob.id}") 取消` : `调 hpc_cancel 取消`;
          const text = `[AmeMesh 算力排队阻塞预警 | 项目：${proj.name} | 机器：${g.machine}]\n`
            + `${jobLine}\n`
            + `已空转阻塞：${waitMin} 分钟（本机无同资源在跑作业且队列未拉起）\n`
            + `诊断原因：${reason}\n`
            + `请立即核查 hpc_jobs / mesh_status：若该机器被外部进程或显存门槛阻断，请决定改投其他空闲算力机、${cancelHint}，或用 mesh_board_post 开头写 [blocked] 上报主控裁定（勿继续静默干等）。`;
          await Promise.resolve(ctx.deliverToNode(proj, targetNode, text, {
            holdWhenWatchdogPaused: true,
            isEvent: true,
            eventSummary: summary,
          })).catch(() => {});
        }
      }
      if (typeof ctx.notify === 'function') {
        const bodyLead = count === 1
          ? `${proj ? proj.name + ' / ' : ''}${headJob.label || headJob.id}`
          : `${proj ? proj.name + ' / ' : ''}共 ${count} 个 ${g.resource} 排队作业（${headJob.label || headJob.id} 等）`;
        Promise.resolve(ctx.notify({
          title: `算力排队阻塞 · ${g.machine} (${waitMin}m 未开跑${count > 1 ? ` · ${count}单` : ''})`,
          body: `${bodyLead}：${reason}`,
          tag: `hpc-qblock-${g.machine}-${g.projectId || 'global'}-${g.resource}`,
          url: `/#infra?tab=compute&job=${encodeURIComponent(headJob.id)}`,
        })).catch(() => {});
      }
    }

    return { checked, alerted };
  }

  return { tick, warned };
}

module.exports = {
  createHpcQueueStallWatch,
  diagnoseQueueBlock,
  DEFAULT_QUEUE_BLOCK_MIN,
};
