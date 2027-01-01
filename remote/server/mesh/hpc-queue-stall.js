'use strict';
// Mini-Slurm queued-job starvation / external-block detector:
// `reclaimStale`, `hpc_idle`, and `overtime` only monitor `running` jobs, while watchdog W1/W3/W8 skip
// nodes that own any `queued` job (`hasPendingJobs === true`). If a local job stays `queued` (`startedAt === 0`)
// for >= queueBlockAlertMin (default 15m) while NO same-resource Mini-Slurm job is running on that machine,
// it is blocked by an external condition (external GPU compute process, <8 GiB free VRAM, host offline, GPU health
// fault, or RAM/CPU admission) rather than waiting for a prior queued job to finish.
// Alerts the owner node (or Master) once per stuck job with the exact probe diagnosis and clears on start/cancel.

const { pausedBy } = require('./helpers');

const DEFAULT_QUEUE_BLOCK_MIN = 15;

function fmtGiB(mib) {
  return (Number(mib || 0) / 1024).toFixed(1);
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
  const warned = new Map(); // jobId -> { at, reason }

  function hasCompetingRunningJob(jobs, job) {
    return jobs.some((r) => {
      if (!r || r.status !== 'running' || r.machine !== job.machine) return false;
      if (job.resource === 'gpu') return r.resource === 'gpu';
      return true;
    });
  }

  async function tick(curTime = now()) {
    const q = ctx.computeQueue;
    if (!q || typeof q.list !== 'function') return { checked: 0, alerted: 0 };
    const jobs = (q.list({}).jobs || []);
    const activeQueuedIds = new Set();
    for (const j of jobs) {
      if (j && j.status === 'queued') activeQueuedIds.add(j.id);
    }
    for (const id of [...warned.keys()]) {
      if (!activeQueuedIds.has(id)) warned.delete(id);
    }

    const cfgMin = Number(ctx.watchdog && typeof ctx.watchdog.getConfig === 'function' && ctx.watchdog.getConfig().queueBlockAlertMin);
    const effectiveMin = cfgMin > 0 ? cfgMin : blockMin;
    const thresholdMs = effectiveMin * 60e3;
    const projects = (ctx.data && Array.isArray(ctx.data.projects)) ? ctx.data.projects : [];
    let checked = 0;
    let alerted = 0;

    for (const job of jobs) {
      if (!job || job.status !== 'queued' || Number(job.startedAt) > 0 || job.providerType === 'colab' || job.providerType === 'sugon' || !job.machine) continue;
      checked++;
      const createdAt = Number(job.createdAt) || 0;
      if (!(createdAt > 0) || curTime - createdAt < thresholdMs) continue;
      if (warned.has(job.id)) continue;
      if (hasCompetingRunningJob(jobs, job)) continue;

      const proj = job.projectId ? projects.find((p) => p && p.id === job.projectId) : null;
      if (proj && (proj.status === 'completed' || proj.watchdogPaused || pausedBy(proj, projects))) continue;

      const liveMachine = ctx.machines && typeof ctx.machines.get === 'function' ? ctx.machines.get(job.machine) : null;
      const health = typeof q.healthFor === 'function' ? q.healthFor(job.machine) : null;
      const reason = diagnoseQueueBlock(job, { liveMachine, health });
      const waitMin = Math.max(1, Math.round((curTime - createdAt) / 60e3));
      warned.set(job.id, { at: curTime, reason });
      alerted++;

      const summary = `计算作业「${job.label || job.id}」在 ${job.machine} 排队 ${waitMin} 分钟仍未开跑：${reason}`;
      if (proj) {
        const targetNode = (job.nodeId && (proj.nodes || []).find((n) => n && !n.archived && n.id === job.nodeId))
          || (proj.nodes || []).find((n) => n && !n.archived && n.role === 'master')
          || null;
        if (typeof ctx.recordEvent === 'function') {
          ctx.recordEvent(proj, {
            source: 'watchdog',
            kind: 'HPC_QUEUE_BLOCKED',
            machine: job.machine,
            nodeId: targetNode ? targetNode.id : null,
            summary,
            payload: { jobId: job.id, resource: job.resource || 'none', waitMin, reason },
          });
        }
        if (targetNode && typeof ctx.deliverToNode === 'function') {
          const text = `[AmeMesh 算力排队阻塞预警 | 项目：${proj.name} | 机器：${job.machine}]\n`
            + `作业：${job.label || job.id} (${job.id}，resource=${job.resource || 'none'})\n`
            + `已排队：${waitMin} 分钟（startedAt=0，尚未开跑）\n`
            + `诊断原因：${reason}\n`
            + `请立即核查 hpc_jobs / mesh_status：若该机器被外部进程或显存门槛阻断，请决定改投其他空闲算力机、调 hpc_cancel(jobId="${job.id}") 取消，或用 mesh_board_post 开头写 [blocked] 上报主控裁定（勿继续静默干等）。`;
          await Promise.resolve(ctx.deliverToNode(proj, targetNode, text, {
            holdWhenWatchdogPaused: true,
            isEvent: true,
            eventSummary: summary,
          })).catch(() => {});
        }
      }
      if (typeof ctx.notify === 'function') {
        Promise.resolve(ctx.notify({
          title: `算力排队阻塞 · ${job.machine} (${waitMin}m 未开跑)`,
          body: `${proj ? proj.name + ' / ' : ''}${job.label || job.id}：${reason}`,
          tag: `hpc-qblock-${job.id}`,
          url: `/#infra?tab=compute&job=${encodeURIComponent(job.id)}`,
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
