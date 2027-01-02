// AmeMesh HPC & remote compute integration: Colab, Sugon/SCNet gateways, Mini-Slurm dispatch, and failure advisor.
'use strict';
const crypto = require('crypto');
const { createComputeQueue } = require('../mesh-compute-queue');
const { SUGON_DEFAULT_PER_PROFILE } = require('../compute-health');
const { diagnoseSugonFailure } = require('../mesh-sugon-advisor');
const { createColabStats } = require('./colab-stats');
const { cleanStr, pausedBy } = require('./helpers');

// Environment for a local-agent remote job (sent with 'compute-exec'; the agent merges it over its own env).
// AME_QJOB_ID lets the job's own scripts record which queue job produced their outputs (e.g. data-catalog sidecars).
function buildRemoteComputeEnv(job) {
  const env = {};
  if (!job || typeof job !== 'object') return env;
  if (typeof job.id === 'string' && job.id) env.AME_QJOB_ID = job.id;
  if (Array.isArray(job.assignedGpus) && job.assignedGpus.length) {
    const gpuStr = job.assignedGpus.join(',');
    // the indexes come from nvidia-smi, which numbers by PCI bus; CUDA's default order (fastest first) need not match
    env.CUDA_DEVICE_ORDER = 'PCI_BUS_ID';
    env.CUDA_VISIBLE_DEVICES = gpuStr;
    env.AME_ASSIGNED_GPUS = gpuStr;
  }
  if (Array.isArray(job.assignedNuma) && job.assignedNuma.length) {
    env.AME_ASSIGNED_NUMA = job.assignedNuma.join(',');
  }
  if (job.assignedCpus) env.AME_ASSIGNED_CPUS = job.assignedCpus;
  const physCpus = Number(job.assignedPhysicalCpus) || 0;
  if (physCpus > 0) env.AME_CPUS = String(physCpus);
  if (Number(job.memGiB) > 0) env.AME_MEM_GIB = String(job.memGiB);
  if (job.resource === 'cpu') {
    if (physCpus > 0) {
      env.OMP_NUM_THREADS = String(physCpus);
    } else if (job.assignedCpuCount > 0 && Array.isArray(job.assignedNuma) && job.assignedNuma.length === 1) {
      env.OMP_NUM_THREADS = String(Math.max(1, Math.min(32, Math.floor(job.assignedCpuCount / 2) || job.assignedCpuCount)));
    }
  }
  return env;
}

function createMeshHpc(ctx) {
  const { dataDir, data, machines, getMagpie, getEgress, onChange, notify } = ctx;
  const colabStats = createColabStats({ dataDir });
  const degradedAlertedProjects = new Map(); // machine -> Set<projectId>

  function resolveGateway(providerId, preferredMachine = '') {
    const prov = computeQueue.getProvider(providerId);
    const gw = (prov && prov.meta && prov.meta.machine) || '';
    const candidates = [preferredMachine, gw].filter(Boolean);
    let sawDraining = false;
    for (const name of candidates) {
      const m = machines && machines.get(name);
      const socks = m && m.sockets ? [...m.sockets].reverse() : [];
      const sock = socks.find((s) => s.readyState === 1 && s.remoteControlAllowed === true && !s.draining);
      if (sock) return { machine: name, sock, draining: false };
      if (socks.some((s) => s.readyState === 1 && s.remoteControlAllowed === true && s.draining)) sawDraining = true;
    }
    return { machine: candidates[0] || '', sock: null, draining: sawDraining };
  }

  const resolveColabGateway = (preferredMachine = '') => resolveGateway('colab', preferredMachine);
  const resolveSugonGateway = (preferredMachine = '') => resolveGateway('sugon', preferredMachine);

  function onColabStatus(machineName, status = {}) {
    const mName = cleanStr(machineName, 60);
    if (!mName || !status || typeof status !== 'object') return;
    const available = Boolean(status.available);
    const balanceCcu = Number.isFinite(Number(status.balanceCcu)) ? Number(status.balanceCcu) : null;
    const burnRatePerHour = Number.isFinite(Number(status.burnRatePerHour)) ? Number(status.burnRatePerHour) : null;
    const activeRuntimes = Number.isFinite(Number(status.activeRuntimes)) ? Math.max(0, Math.trunc(Number(status.activeRuntimes))) : 0;
    const maxConcurrent = Number.isFinite(Number(status.maxConcurrent)) && Number(status.maxConcurrent) >= 1
      ? Math.min(8, Math.trunc(Number(status.maxConcurrent)))
      : undefined;
    const at = Number(status.at) || Date.now();
    const errTxt = cleanStr(status.error || '', 160);
    const note = available
      ? `网关机 ${mName} · 剩余 ${balanceCcu != null ? balanceCcu.toFixed(2) : '—'} CCU · 消耗 ${burnRatePerHour != null ? burnRatePerHour.toFixed(2) : '0.00'}/h · 活动运行时 ${activeRuntimes}`
      : `网关机 ${mName} · Colab CLI 不可用${errTxt ? `（${errTxt}）` : ''}`;
    computeQueue.registerProvider({
      id: 'colab',
      name: 'Google Colab (WSL CLI)',
      status: available ? 'active' : 'offline',
      note,
      meta: {
        machine: mName,
        available,
        balanceCcu,
        burnRatePerHour,
        activeRuntimes,
        ...(maxConcurrent ? { maxConcurrent } : {}),
        acquireStats: colabStats.summary(),
        error: errTxt,
        at,
      },
    });
    computeQueue.reconcile();
    onChange();
  }

  const keyExpiryNotifiedAt = new Map(); // profileId -> last push ts (24h dedupe)
  function onSugonStatus(machineName, status = {}) {
    const mName = cleanStr(machineName, 60);
    if (!mName || !status || typeof status !== 'object') return;
    const available = Boolean(status.available);
    const mode = cleanStr(status.mode || '', 24);
    const host = cleanStr(status.host || '', 160);
    const partitions = Array.isArray(status.partitions) ? status.partitions.map((x) => cleanStr(x, 60)).filter(Boolean).slice(0, 12) : [];
    const activeJobs = Number.isFinite(Number(status.activeJobs)) ? Math.max(0, Math.trunc(Number(status.activeJobs))) : 0;
    const runningJobs = Number.isFinite(Number(status.runningJobs)) ? Math.max(0, Math.trunc(Number(status.runningJobs))) : 0;
    const queuedJobs = Number.isFinite(Number(status.queuedJobs)) ? Math.max(0, Math.trunc(Number(status.queuedJobs))) : 0;
    const at = Number(status.at) || Date.now();
    const errTxt = cleanStr(status.error || '', 160);
    const note = available
      ? `网关机 ${mName} (${mode || 'ssh'}) · 分区 ${partitions.slice(0, 4).join(', ') || status.defaultPartition || 'normal'} · 运行 ${runningJobs} / 排队 ${queuedJobs}`
      : `网关机 ${mName} · 曙光超算暂不可用${errTxt ? `（${errTxt}）` : ''}`;
    const profiles = Array.isArray(status.profiles) ? status.profiles.slice(0, 32) : [];
    const expiringKeys = Array.isArray(status.expiringKeys) ? status.expiringKeys.slice(0, 16) : [];
    computeQueue.registerProvider({
      id: 'sugon',
      name: '曙光超算 (Sugon / SCNet)',
      status: available ? 'active' : 'offline',
      note,
      meta: {
        machine: mName,
        available,
        mode,
        host,
        defaultProfile: cleanStr(status.defaultProfile || '', 60),
        ...(Number(status.maxConcurrent) >= 1 ? { maxConcurrent: Math.trunc(Number(status.maxConcurrent)) } : {}),
        builtinMaxConcurrent: SUGON_DEFAULT_PER_PROFILE,
        defaultPartition: cleanStr(status.defaultPartition || '', 60),
        partitions,
        onlineCount: Number.isFinite(Number(status.onlineCount)) ? Number(status.onlineCount) : profiles.filter((x) => x && x.available).length,
        totalCount: Number.isFinite(Number(status.totalCount)) ? Number(status.totalCount) : profiles.length,
        profiles,
        expiringKeys,
        activeJobs,
        runningJobs,
        queuedJobs,
        error: errTxt,
        at,
      },
    });
    if (typeof notify === 'function' && expiringKeys.length) {
      const nowMs = Date.now();
      const due = expiringKeys.filter((k) => {
        if (!k || !k.id) return false;
        const prev = keyExpiryNotifiedAt.get(k.id) || 0;
        return nowMs - prev >= 24 * 3600e3;
      });
      if (due.length) {
        for (const k of due) keyExpiryNotifiedAt.set(k.id, nowMs);
        const hasExpired = due.some((k) => k.keyExpired || (k.keyDaysLeft != null && k.keyDaysLeft <= 0));
        const allExpired = due.every((k) => k.keyExpired || (k.keyDaysLeft != null && k.keyDaysLeft <= 0));
        try {
          notify({
            title: allExpired ? '曙光超算 SSH 密钥已过期' : hasExpired ? '曙光超算 SSH 密钥已过期/即将到期' : '曙光超算 SSH 密钥即将到期',
            body: due.map((k) => {
              const expired = k.keyExpired || (k.keyDaysLeft != null && k.keyDaysLeft <= 0);
              const suffix = expired ? '已过期' : `剩 ${k.keyDaysLeft != null ? k.keyDaysLeft : '?'} 天`;
              return `${k.label || k.id}：${k.keyExpireAt}（${suffix}）`;
            }).join('\n') + '\n请在 Win98「算力与作业」中点「更新密钥」直接上传新文件。',
            tag: 'sugon-key-expiry', url: '/#infra?tab=compute',
          });
        } catch {}
      }
    }
    computeQueue.reconcile();
    onChange();
  }

  function dispatchFailed(job, error) {
    return onComputeDone(job.machine, { jobId: job.id, error, exitCode: 1, tail: error });
  }

  function dispatchRemoteComputeJob(job) {
    if (!job || !job.command) return;
    if (job.providerType === 'sugon') {
      const { machine: gwMachine, sock, draining } = resolveSugonGateway(job.machine);
      if (!sock) {
        if (draining) { computeQueue.requeue(job.id, `曙光网关机 ${gwMachine} 正在重启，重连后自动派发`); return; }
        return dispatchFailed(job, `曙光超算网关机 ${gwMachine || '(未就绪)'} 不在线或未开启远程控制，无法提交曙光作业`);
      }
      if (gwMachine && job.machine !== gwMachine) job.machine = gwMachine;
      try {
        sock.send(JSON.stringify({
          t: 'sugon-exec',
          jobId: job.id,
          sugonProfile: job.sugonProfile || '',
          label: job.label || '',
          partition: job.partition || '',
          nodes: job.nodes || 1,
          ntasks: job.ntasks || 1,
          gpus: job.resource === 'gpu' ? (Number(job.gpus) || 0) : 0,
          remoteWorkDir: job.remoteWorkDir || '',
          command: job.command,
          uploadPaths: Array.isArray(job.uploadPaths) ? job.uploadPaths : [],
          downloadPath: job.downloadPath || '',
          outputDir: job.outputDir || '',
        }));
      } catch (e) {
        return dispatchFailed(job, '下发曙光作业失败：' + (e && e.message));
      }
      return;
    }
    if (job.providerType === 'colab') {
      const { machine: gwMachine, sock, draining } = resolveColabGateway(job.machine);
      if (!sock) {
        if (draining) { computeQueue.requeue(job.id, `Colab 网关机 ${gwMachine} 正在重启，重连后自动派发`); return; }
        return dispatchFailed(job, `Google Colab 网关机 ${gwMachine || '(未就绪)'} 不在线或未开启远程控制，无法执行 Colab 作业`);
      }
      if (gwMachine && job.machine !== gwMachine) {
        job.machine = gwMachine;
        delete job.reuseSessionId;
        delete job.reuseGpu;
      }
      try {
        sock.send(JSON.stringify({
          t: 'colab-exec',
          jobId: job.id,
          gpu: job.colabGpu || 'A100',
          fallbackGpus: Array.isArray(job.fallbackGpus) ? job.fallbackGpus : ['L4', 'T4'],
          highMem: Boolean(job.colabHighMem),
          reuseSession: job.reuseSession,
          ...(job.reuseSessionId ? { reuseSessionId: job.reuseSessionId } : {}),
          ...(job.reuseGpu ? { reuseGpu: job.reuseGpu } : {}),
          acquireRetries: Number.isFinite(Number(job.acquireRetries)) ? Number(job.acquireRetries) : 0,
          acquireWaitSec: Number.isFinite(Number(job.acquireWaitSec)) ? Number(job.acquireWaitSec) : 30,
          acquireTimeoutMin: Number.isFinite(Number(job.acquireTimeoutMin)) ? Number(job.acquireTimeoutMin) : 0,
          command: job.command,
          cwd: job.cwd || '',
          label: job.label || '',
          uploadPaths: Array.isArray(job.uploadPaths) ? job.uploadPaths : [],
          downloadPath: job.downloadPath || '',
          outputDir: job.outputDir || '',
          maxDurationMin: job.maxDurationMin || 120,
          minBalanceCcu: job.minBalanceCcu != null ? job.minBalanceCcu : 15,
        }));
      } catch (e) {
        return dispatchFailed(job, '下发 Colab 作业失败：' + (e && e.message));
      }
      return;
    }
    if (!job.machine) return;
    const m = machines && machines.get(job.machine);
    const socks = m && m.sockets ? [...m.sockets].reverse() : [];
    const sock = socks.find((s) => s.readyState === 1 && s.remoteControlAllowed === true && !s.draining);
    if (!sock) {
      if (socks.some((s) => s.readyState === 1 && s.remoteControlAllowed === true && s.draining)) {
        computeQueue.requeue(job.id, `算力机 ${job.machine} 正在重启，重连后自动派发`);
        return;
      }
      return dispatchFailed(job, `机器 ${job.machine} 不在线或未开启远程控制，无法执行远程算例`);
    }
    const env = buildRemoteComputeEnv(job);
    try {
      sock.send(JSON.stringify({
        t: 'compute-exec',
        jobId: job.id,
        command: job.command,
        cwd: job.cwd || '',
        label: job.label || '',
        env,
      }));
    } catch (e) {
      return dispatchFailed(job, '下发远程作业失败：' + (e && e.message));
    }
  }

  function cancelRemoteComputeJob(job, reason = 'cancelled') {
    if (!job) return;
    if (job.providerType === 'colab') {
      const { sock } = resolveColabGateway(job.machine);
      if (sock) {
        try { sock.send(JSON.stringify({ t: 'colab-kill', jobId: job.id, ...(reason && reason !== 'cancelled' ? { reason } : {}) })); } catch {}
      }
      return;
    }
    if (job.providerType === 'sugon') {
      const { sock } = resolveSugonGateway(job.machine);
      if (sock) {
        try { sock.send(JSON.stringify({ t: 'sugon-kill', jobId: job.id })); } catch {}
      }
      return;
    }
    if (!job.machine) return;
    const m = machines && machines.get(job.machine);
    const sock = m && m.sockets && [...m.sockets].reverse().find((s) => s.readyState === 1 && s.remoteControlAllowed === true);
    if (sock) {
      try { sock.send(JSON.stringify({ t: 'compute-kill', jobId: job.id })); } catch {}
    }
  }

  function stopIdleColabSession({ machine = '', sessionId = '', jobId = '' } = {}) {
    if (!sessionId) return;
    const { sock, machine: target } = resolveColabGateway(machine);
    if (sock && target === machine) {
      try { sock.send(JSON.stringify({ t: 'colab-stop-session', sessionId, jobId })); } catch {}
    }
  }

  const recentSugonAlerts = new Map(); // key -> ts (dedupe 30 min)
  async function onSugonAlert(machineName, alert = {}, job = null) {
    if (!alert || typeof alert !== 'object') return { ok: false };
    if (!job && alert.slurmJobId && computeQueue.findSugonJob(alert.profileId, alert.slurmJobId)) {
      return { ok: true, deduped: true };
    }
    const managed = Boolean(job?.projectId);
    const key = `${alert.profileId || ''}:${alert.slurmJobId || alert.jobId || ''}`;
    const nowMs = Date.now();
    if (key !== ':' && recentSugonAlerts.has(key) && nowMs - recentSugonAlerts.get(key) < 30 * 60000) {
      return { ok: true, deduped: true };
    }
    if (key !== ':') recentSugonAlerts.set(key, nowMs);
    if (recentSugonAlerts.size > 200) {
      for (const [k, ts] of recentSugonAlerts) {
        if (nowMs - ts > 60 * 60000) recentSugonAlerts.delete(k);
      }
    }

    const diag = await diagnoseSugonFailure({
      alert,
      dataDir,
      egress: typeof getEgress === 'function' ? getEgress() : null,
      magpie: typeof getMagpie === 'function' ? getMagpie() : null,
    });
    const targetPid = cleanStr(alert.projectId, 40);
    const knownProject = !!targetPid && data.projects.some((p) => p.id === targetPid);
    if (!managed && typeof notify === 'function') {
      try {
        notify({
          title: diag.header,
          body: `${diag.category}：${diag.rootCause}\n建议：${diag.suggestion}`,
          tag: `sugon-alert-${alert.slurmJobId || nowMs}`,
          url: job ? `/#infra?tab=compute&job=${encodeURIComponent(job.id)}` : knownProject ? `/#proj=${encodeURIComponent(targetPid)}` : '/#infra?tab=compute',
        });
      } catch {}
    }
    if (knownProject) {
      try {
        await ctx.postBoard({
          projectId: targetPid,
          agent: '超算巡检',
          kind: 'alert',
          text: managed ? diag.summaryText : `@master ${diag.summaryText}`,
        });
      } catch {}
    }
    return { ok: true, diagnosis: diag };
  }

  async function onComputeDone(machineName, d = {}) {
    const jobId = cleanStr(d.jobId, 60);
    if (!jobId) return;
    const exitCode = Number.isFinite(Number(d.exitCode)) ? Number(d.exitCode) : 1;
    const ok = exitCode === 0;
    const durationMs = Math.max(0, Number(d.durationMs) || 0);
    let tail = typeof d.tail === 'string' ? d.tail.slice(-2000) : '';
    if (Array.isArray(d.acquireEvents) && d.acquireEvents.length) {
      colabStats.record(d.acquireEvents);
      const colabProv = computeQueue.getProvider('colab');
      if (colabProv && colabProv.meta) {
        colabProv.meta.acquireStats = colabStats.summary();
      }
    }
    const r = computeQueue.complete(jobId, {
      slurmJobId: d.slurmJobId, profileId: d.profileId,
      memPeakGiB: d.memPeakGiB,
      gateway: machineName, holdUntil: d.colab?.holdUntil,
      reusableSessionId: d.colab?.reusable && !d.colab.cancelled && !d.colab.timedOut && !d.colab.stopped ? (d.colab.sessionId || '') : '',
      colabActiveGpu: (d.colab && d.colab.gpu) || '',
      ok,
      reason: ok ? '' : (cleanStr(d.error, 160) || `exit ${exitCode}`),
      exitCode,
      durationMs,
      tail,
    });
    // A kill or a replayed completion can arrive after the terminal state was saved.
    if (!r.job) return;
    if (r.duplicate) {
      if (r.job.status === 'cancelled' && d.colab?.reusable && machineName === r.job.machine) {
        stopIdleColabSession({ machine: machineName, jobId, sessionId: d.colab.sessionId });
      }
      if (ok && r.job.machine === machineName && r.job.heartbeatLost) ctx.hpcAlerts.recovered(r.job);
      return;
    }
    const job = r.job;
    const held = computeQueue.colabHold({ jobId });
    if (held?.jobId === jobId) {
      tail += '\n[Colab] ' + held.gpu + ' 已保留至 ' + new Date(held.until).toISOString()
        + '，后续同卡型作业可直接接手（原 batchId=' + (held.batchId || '空') + '），管理用 hpc_colab_hold(action="status", jobId="' + jobId + '")';
    }
    if (job.providerType === 'sugon' && !ok) {
      onSugonAlert(machineName || job.machine, {
        profileId: d.profileId || job.sugonProfile || '',
        profileLabel: d.profileId || job.sugonProfile || '曙光超算',
        slurmJobId: d.slurmJobId || job.id,
        jobName: job.label || job.id,
        partition: job.partition || '',
        state: cleanStr(d.error, 80) || 'FAILED',
        exitCode: String(exitCode),
        elapsed: durationMs ? `${Math.round(durationMs / 1000)}s` : '',
        command: job.command || '',
        logTail: tail,
        projectId: job.projectId || '',
      }, job).catch(() => {});
    }
    if (job.projectId) {
      const notifyMode = job.notifyMode || (job.batchId ? 'batch_or_error' : 'each');
      try {
        if (notifyMode === 'error_only') {
          if (!ok) {
            await ctx.emitEvent({
              source: 'run',
              kind: 'exit_err',
              machine: machineName || job.machine,
              projectId: job.projectId,
              nodeId: job.nodeId || '',
              label: job.label || job.command.slice(0, 60),
              exitCode,
              durationMs,
              tail,
              cwd: job.cwd || '',
            }, job);
          }
        } else if (notifyMode === 'batch_or_error') {
          const allJobs = (computeQueue.list({}).jobs || []);
          const group = job.batchId
            ? allJobs.filter((j) => j && j.projectId === job.projectId && j.batchId === job.batchId)
            : allJobs.filter((j) => j && j.projectId === job.projectId && (j.notifyMode || (j.batchId ? 'batch_or_error' : 'each')) === 'batch_or_error' && !j.batchId);
          const remaining = group.filter((j) => j.status === 'running' || j.status === 'queued').length;
          const batchTag = job.batchId || job.projectId;
          if (remaining > 0) {
            // Mid-batch: stay silent on exit 0 to save tokens; alert immediately on non-zero failure.
            if (!ok) {
              await ctx.emitEvent({
                source: 'run',
                kind: 'exit_err',
                machine: machineName || job.machine,
                projectId: job.projectId,
                nodeId: job.nodeId || '',
                label: `[批次异常 ${batchTag} · 余 ${remaining} 在途] ${job.label || job.command.slice(0, 50)}`,
                exitCode,
                durationMs,
                tail,
                cwd: job.cwd || '',
              }, job);
            }
          } else {
            // Last job in batch finished: emit a single consolidated summary event.
            const doneJobs = group.filter((j) => j.status === 'done');
            const failedJobs = group.filter((j) => j.status === 'failed');
            const cancelledJobs = group.filter((j) => j.status === 'cancelled');
            const total = group.length || 1;
            const totalDurationMs = group.reduce((s, j) => s + (Number(j.durationMs) || 0), 0) || durationMs;
            const summaryLines = [
              `批次「${batchTag}」全部结束：共 ${total} 个作业，成功 ${doneJobs.length}，失败 ${failedJobs.length}${cancelledJobs.length ? `，取消 ${cancelledJobs.length}` : ''}。`,
            ];
            if (failedJobs.length) {
              summaryLines.push('失败清单（前 10 项）：');
              for (const fj of failedJobs.slice(0, 10)) {
                summaryLines.push(`- ${fj.id} | ${fj.label || fj.command.slice(0, 40)} | exit=${fj.exitCode ?? '?'} | ${fj.reason || 'failed'}`);
              }
            }
            if (!ok && tail) {
              summaryLines.push(`末条失败日志尾：\n${tail.slice(-600)}`);
            }
            await ctx.emitEvent({
              source: 'run',
              kind: failedJobs.length > 0 ? 'exit_err' : 'exit_ok',
              machine: machineName || job.machine,
              projectId: job.projectId,
              nodeId: job.nodeId || '',
              label: `[批次完成] ${batchTag} (${doneJobs.length}/${total} 成功${failedJobs.length ? `, ${failedJobs.length} 失败` : ''}${cancelledJobs.length ? `, ${cancelledJobs.length} 取消` : ''})`,
              exitCode: failedJobs.length > 0 ? (ok ? 1 : exitCode) : 0,
              durationMs: totalDurationMs,
              tail: summaryLines.join('\n').slice(0, 2000),
              cwd: job.cwd || '',
            }, job);
          }
        } else {
          await ctx.emitEvent({
            source: 'run',
            kind: ok ? 'exit_ok' : 'exit_err',
            machine: machineName || job.machine,
            projectId: job.projectId,
            nodeId: job.nodeId || '',
            label: job.label || job.command.slice(0, 60),
            exitCode,
            durationMs,
            tail,
            cwd: job.cwd || '',
          }, job);
        }
      } catch (err) { console.error('HPC 作业事件投递失败', job.id, err.message); }
    }
  }

  const sugonQueryPending = new Map(); // rid -> { resolve, timer }
  function onSugonQueryRes(machineName, d = {}) {
    const rid = cleanStr(d.rid, 80);
    const p = rid && sugonQueryPending.get(rid);
    if (!p) return;
    clearTimeout(p.timer);
    sugonQueryPending.delete(rid);
    const { t, rid: _rid, ...rest } = d;
    p.resolve(rest);
  }

  function querySugon(op, args = {}, timeoutMs = 25000) {
    const { machine: gwMachine, sock } = resolveSugonGateway('');
    if (!sock) {
      return Promise.resolve({ ok: false, msg: `曙光超算网关机 ${gwMachine || '(未就绪)'} 不在线或未开启远程控制` });
    }
    const rid = 'sq_' + crypto.randomBytes(6).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        sugonQueryPending.delete(rid);
        resolve({ ok: false, msg: '查询曙光超算超时（网关机未在规定时间内返回）' });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      sugonQueryPending.set(rid, { resolve, timer });
      try {
        sock.send(JSON.stringify({ t: 'sugon-query', rid, op, args }));
      } catch (e) {
        clearTimeout(timer);
        sugonQueryPending.delete(rid);
        resolve({ ok: false, msg: '下发超算查询失败：' + (e && e.message) });
      }
    });
  }

  function notifyProjectsOnHealthChange(mName, h) {
    if (typeof ctx.postBoard !== 'function') return;
    const projects = (data && Array.isArray(data.projects)) ? data.projects : [];
    const jobs = (computeQueue && typeof computeQueue.list === 'function' ? computeQueue.list({ machine: mName }).jobs : []) || [];
    const queuedByProject = new Map();
    for (const j of jobs) {
      if (!j || j.status !== 'queued' || j.resource !== 'gpu' || j.providerType === 'colab' || j.providerType === 'sugon' || !j.projectId) continue;
      if (!queuedByProject.has(j.projectId)) queuedByProject.set(j.projectId, []);
      queuedByProject.get(j.projectId).push(j);
    }

    if (h.degraded) {
      if (!queuedByProject.size) return;
      const reasonText = (Array.isArray(h.reasons) && h.reasons.length ? h.reasons.join('；') : '') || '掉卡或 Xid 告警';
      let alerted = degradedAlertedProjects.get(mName);
      if (!alerted) {
        alerted = new Set();
        degradedAlertedProjects.set(mName, alerted);
      }
      for (const [projectId, pJobs] of queuedByProject) {
        const proj = projects.find((p) => p && p.id === projectId);
        if (!proj || proj.status === 'completed' || pausedBy(proj, projects)) continue;
        alerted.add(projectId);
        const sample = pJobs.slice(0, 5).map((j) => `${j.label || j.id} (${j.id})`).join('、');
        const more = pJobs.length > 5 ? ` 等共 ${pJobs.length} 个` : '';
        const text = `@master [算力异常] 机器 ${mName} 显卡降级（${reasonText}），已暂停派发新的 GPU 作业。`
          + `本项目当前有 ${pJobs.length} 个 GPU 作业在 ${mName} 排队挂起：${sample}${more}。`
          + `正在运行的作业不受影响；请核查 hpc_status / hpc_jobs，决定改投其他可用算力机、取消排队单，或等待主机重启恢复（确认换卡/减卡后可重置基线）。`;
        Promise.resolve(ctx.postBoard({
          projectId,
          agent: '算力巡检',
          kind: 'alert',
          text,
        })).catch(() => {});
      }
      return;
    }

    const prevAlerted = degradedAlertedProjects.get(mName);
    degradedAlertedProjects.delete(mName);
    const toNotify = new Set([...(prevAlerted || []), ...queuedByProject.keys()]);
    for (const projectId of toNotify) {
      const proj = projects.find((p) => p && p.id === projectId);
      if (!proj || proj.status === 'completed' || pausedBy(proj, projects)) continue;
      const queuedCount = (queuedByProject.get(projectId) || []).length;
      const tail = queuedCount > 0 ? `本项目仍有 ${queuedCount} 个排队 GPU 作业将自动恢复调度。` : '新提交的 GPU 作业将正常派发。';
      Promise.resolve(ctx.postBoard({
        projectId,
        agent: '算力巡检',
        kind: 'alert',
        text: `[算力恢复] 机器 ${mName} 显卡已恢复（应有 ${h.expectedGpus} 张卡均已在线），恢复派发 GPU 作业。${tail}`,
        skipWake: true,
      })).catch(() => {});
    }
  }

  let colabHolds = null;
  const computeQueue = createComputeQueue({
    dataDir,
    getMachineProbe: (mName) => (machines && machines.get(mName) && machines.get(mName).computeProbe) || null,
    onDispatchRemote: dispatchRemoteComputeJob,
    onCancelRemote: cancelRemoteComputeJob,
    onStopColabSession: stopIdleColabSession,
    onColabTakeover: (held, nextJob, mode) => colabHolds && colabHolds.notifyTakeover(held, nextJob, mode),
    onChange: () => onChange(),
    isExcluded: (mName) => typeof ctx.isHpcExcluded === 'function' && ctx.isHpcExcluded(mName),
    // a job lost for a missed heartbeat ends like a failed one: its node is woken and the user is told
    onJobLost: (job) => {
      if (!job || !job.projectId || typeof ctx.emitEvent !== 'function') return;
      Promise.resolve(ctx.emitEvent({ source: 'run', kind: 'exit_err', machine: job.machine, projectId: job.projectId, nodeId: job.nodeId || '',
        label: `${job.label || String(job.command || '').slice(0, 60)}（心跳超时，按失败回收）`, exitCode: -1,
        durationMs: Math.max(0, (job.endedAt || 0) - (job.startedAt || job.createdAt || 0)),
        tail: '执行这个作业的机器长时间没有回报心跳，作业状态已丢失并按失败回收。请检查那台机器和作业的实际情况。', cwd: job.cwd || '' }, job)).catch(() => {});
    },
    onJobOvertime: (job) => {
      if (!job) return;
      const nowMs = Date.now();
      const elapsedMs = Number(job.elapsedMs) || Math.max(0, nowMs - (job.startedAt || job.createdAt || nowMs));
      const elapsedMin = Math.max(1, Math.round(elapsedMs / 60000));
      const idleSec = job.lastOutputAt ? Math.max(0, Math.round((nowMs - job.lastOutputAt) / 1000)) : null;
      const statusLine = [
        `作业 ID：${job.id}`,
        `预设巡检时长：${job.maxDurationMin} 分钟（已运行约 ${elapsedMin} 分钟，仍在运行，未中断）`,
        ...(job.slurmJobId ? [`Slurm 作业 ${job.slurmJobId}，请核查 slurm-${job.slurmJobId}.out 或求解器的 job.out 是否持续推进`] : []),
        ...(job.colabGpu ? [`GPU：${job.colabGpu}`] : []),
        ...(job.gpuUtilPct != null ? [`GPU 利用率：${job.gpuUtilPct}%`] : []),
        ...(job.cpuSec != null ? [`累计 CPU：${job.cpuSec}s`] : []),
        ...(job.memUsedGiB != null ? [`内存：${job.memUsedGiB} GiB${job.memPeakGiB ? ` / 峰值 ${job.memPeakGiB} GiB` : ''}`] : []),
        ...(idleSec !== null ? [`距上次输出：${idleSec}s`] : []),
        ...(job.outputDir ? [`网关目录：${job.outputDir}`] : []),
      ].join(' · ');
      if (job.projectId && typeof ctx.emitEvent === 'function') {
        Promise.resolve(ctx.emitEvent({
          source: 'run', kind: 'overtime', machine: job.machine, projectId: job.projectId, nodeId: job.nodeId || '',
          label: job.label || String(job.command || '').slice(0, 60), durationMs: elapsedMs,
          maxDurationMin: job.maxDurationMin, statusLine, tail: job.tail || '', cwd: job.cwd || '',
        }, job)).catch(() => {});
      } else if (typeof notify === 'function') {
        try {
          notify({
            title: `⏱ 计算作业已达巡检时长（仍在运行）· ${job.label || job.id}`,
            body: `${statusLine}\n请到「算力与作业」查看日志，确认正常推进或手动取消止损。`,
            tag: `overtime-${job.id}`, url: `/#infra?tab=compute&job=${encodeURIComponent(job.id)}`,
          });
        } catch {}
      }
    },
    onJobHeartbeat: (job, hb, ts) => {
      if (ctx.hpcIdle && typeof ctx.hpcIdle.onHeartbeat === 'function') {
        ctx.hpcIdle.onHeartbeat(job, hb, ts);
      }
    },
    onHealthChange: (mName, h) => {
      if (typeof ctx.isHpcExcluded === 'function' && ctx.isHpcExcluded(mName)) return; // not an HPC machine: no GPU alerts
      if (typeof notify === 'function') {
        try {
          notify(h.degraded
            ? { title: `⚠ ${mName} 显卡异常，已暂停派发新的 GPU 作业`, body: `${h.reasons.join('；')}\n正在运行的作业不受影响。重启恢复后自动解除；确认换卡/减卡后可重置基线（set_slots resetGpuBaseline）。`, tag: `gpu-health-${mName}`, url: '/#infra?tab=compute' }
            : { title: `${mName} 显卡已恢复`, body: `应有 ${h.expectedGpus} 张卡均已在线，恢复派发 GPU 作业。`, tag: `gpu-health-${mName}`, url: '/#infra?tab=compute', resolve: true });
        } catch {}
      }
      try { notifyProjectsOnHealthChange(mName, h); } catch {}
    },
  });

  async function stopIdleColabJob(job, { waitedMs = 600000 } = {}) {
    if (!job || job.status !== 'running') return { ok: false };
    // Send colab-kill BEFORE completing queue slot so gateway awaits colab stop before starting any queued sibling.
    cancelRemoteComputeJob(job, 'idle-timeout');
    const waitedMin = Math.max(1, Math.round(Number(waitedMs) / 60000));
    const reason = `连续空跑（GPU=0%/CPU无增量/日志无新增）且 ${waitedMin} 分钟内未收到 [HPC保留] 信号，已自动执行 colab stop 停表止损`;
    await onComputeDone(job.machine, {
      jobId: job.id,
      exitCode: 124,
      durationMs: Math.max(0, Date.now() - (job.startedAt || job.createdAt || Date.now())),
      error: reason,
      tail: job.tail ? `${job.tail}\n[hpc-idle] ${reason}` : `[hpc-idle] ${reason}`,
    });
    return { ok: true, stopped: true };
  }

  colabHolds = require('./colab-holds').createColabHolds(ctx, computeQueue, resolveColabGateway);
  return {
    computeQueue,
    colabHolds,
    onColabStatus,
    onSugonStatus,
    onSugonAlert,
    onSugonQueryRes,
    querySugon,
    onComputeDone,
    stopIdleColabJob,
  };
}

async function handleSugonKeyRoute({ p, d = {}, ip = '', querySugon, audit = () => {} }) {
  if (p === '/api/mesh/sugon/update-key') {
    const r = await querySugon('update-key', {
      profileId: cleanStr(d.profileId, 60),
      keyContent: typeof d.keyContent === 'string' ? d.keyContent.slice(0, 16384) : '',
      keyFileName: cleanStr(d.keyFileName, 160),
      keyExpireAt: cleanStr(d.keyExpireAt, 40),
      rayfileToken: cleanStr(d.rayfileToken, 200),
    }, 25000);
    if (r && r.ok) audit('mesh-sugon-key', ip, cleanStr(d.profileId, 60), cleanStr(d.keyExpireAt, 40));
    return r || { ok: false, msg: '更新密钥失败' };
  }
  if (p === '/api/mesh/sugon/add-profile') {
    const r = await querySugon('add-profile', {
      id: cleanStr(d.id, 60),
      label: cleanStr(d.label, 80),
      region: cleanStr(d.region, 60),
      account: cleanStr(d.account, 60),
      hostName: cleanStr(d.hostName, 160),
      port: Number(d.port) || 22,
      sshHost: cleanStr(d.sshHost, 80),
      defaultPartition: cleanStr(d.defaultPartition, 80),
      remoteWorkDir: cleanStr(d.remoteWorkDir, 300),
      maxWalltime: cleanStr(d.maxWalltime, 32),
      keyContent: typeof d.keyContent === 'string' ? d.keyContent.slice(0, 16384) : '',
      keyFileName: cleanStr(d.keyFileName, 160),
      keyExpireAt: cleanStr(d.keyExpireAt, 40),
    }, 25000);
    if (r && r.ok) audit('mesh-sugon-add', ip, cleanStr(r.profileId || d.id, 60), cleanStr(d.hostName, 120));
    return r || { ok: false, msg: '添加超算密钥失败' };
  }
  if (p === '/api/mesh/sugon/update-rayfile') {
    const r = await querySugon('update-rayfile', {
      profileId: cleanStr(d.profileId, 60),
      action: cleanStr(d.action, 20) || 'save',
      shareUrl: cleanStr(d.shareUrl, 500),
      shareCode: cleanStr(d.shareCode, 40),
      host: cleanStr(d.host, 160),
      port: Number(d.port) || 0,
      user: cleanStr(d.user, 80),
      token: cleanStr(d.token, 200),
      shareRoot: cleanStr(d.shareRoot, 200),
      remoteRoot: cleanStr(d.remoteRoot, 300),
      expireAt: cleanStr(d.expireAt, 40),
    }, 25000);
    if (r && r.ok) audit('mesh-sugon-rayfile', ip, cleanStr(d.profileId, 60), cleanStr(d.action || 'save', 20));
    return r || { ok: false, msg: '更新快传配置失败' };
  }
  if (p === '/api/mesh/sugon/update-concurrency') {
    const cap = (v) => (v === null || v === '' ? null : Number(v));
    const perProfile = {};
    if (d.perProfile && typeof d.perProfile === 'object') {
      for (const [k, v] of Object.entries(d.perProfile).slice(0, 32)) perProfile[cleanStr(k, 60)] = cap(v);
    }
    const r = await querySugon('update-concurrency', {
      ...(d.defaultMax !== undefined ? { defaultMax: cap(d.defaultMax) } : {}),
      perProfile,
    }, 25000);
    if (r && r.ok) audit('mesh-sugon-concurrency', ip, '', cleanStr(r.msg, 200));
    return r || { ok: false, msg: '更新并发上限失败' };
  }
  return null;
}

module.exports = { createMeshHpc, buildRemoteComputeEnv, handleSugonKeyRoute };
