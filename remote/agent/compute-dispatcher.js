'use strict';
// Compute job dispatcher & telemetry probes (local compute, Google Colab, Sugon HPC, Codex rate-limit quota).

const { probeCompute, createXidWatcher } = require('./compute-probe');
const { createQjobManager } = require('./qjob-manager');
const { createCloudJobManager } = require('./cloud-job-manager');
const { findColabBin, probeColabUsage, stopColabSession } = require('./colab-runner');
const {
  loadSugonConfig,
  probeSugonStatus,
  scanSugonFailures,
  querySugonHistory,
  readSugonJobLogs,
  updateSugonProfileKey,
  addSugonProfile,
  updateSugonRayfile,
  updateSugonConcurrency,
} = require('./sugon-runner');
const { readCodexRateLimits } = require('./codex-quota');
const { readAgyQuota } = require('./agy-quota');

const COLAB_PROBE_INTERVAL_MS = 5 * 60 * 1000;
const AGY_QUOTA_INTERVAL_MS = 5 * 60 * 1000; // `agy usage` is a ~8 s network call, keep it sparse
const DEFAULT_IDLE_REUSE_STOP_MS = 45 * 1000;

function createComputeDispatcher({ controlOn, sendJSON, isOnline, getHarness = () => null, probeOptions = null, readAgy = readAgyQuota,
  createQjobs = (o) => createQjobManager(o), createCloudJobs = (o) => createCloudJobManager(o),
  runColab = null, runSugon = null, stopColab = stopColabSession,
  idleReuseStopMs = 0 }) {
  let lastProbeAt = 0;
  let lastProbeSig = '';
  let lastColabProbeAt = 0;
  let colabProbeBusy = false;
  let lastLocalQuotaAt = 0;
  let lastLocalQuotaSig = '';
  let lastAgyQuotaAt = 0;
  let lastAgyQuotaSig = '';
  let agyQuotaBusy = false;
  let lastSugonAt = 0;
  let sugonBusy = false;
  let lastSugonScanAt = 0;
  let sugonScanBusy = false;
  const seenSugonFailures = new Set();

  // local queue jobs and cloud gateway jobs (Colab/Sugon) run apart from this process and are adopted after an agent restart
  const qjobs = createQjobs({ sendJSON, isOnline });
  const xidWatcher = createXidWatcher();
  const activeColabJobs = new Map();       // legacy in-process mock path (only when caller injects runColab)
  const pendingDetachedColab = new Map();  // jobId -> AbortController while waiting for prior stop before spawn
  const activeSugonJobs = new Map();       // legacy in-process mock path (only when caller injects runSugon)
  const idleReusableColabs = new Map();    // sessionId -> { jobId, sessionId, gpu, timer, until }
  const stoppingColabSessions = new Map(); // sessionId -> { gpu, promise }

  const normGpu = (g) => (typeof g === 'string' ? g.trim().slice(0, 24).toUpperCase() : '');
  const colabTargetGpus = (d = {}) => {
    const out = new Set();
    const list = [d.gpu || 'A100', ...(Array.isArray(d.fallbackGpus) ? d.fallbackGpus : ['L4', 'T4']), d.reuseGpu];
    for (const item of list) {
      const g = normGpu(String(item || ''));
      if (g) out.add(g);
    }
    return out;
  };
  const setsOverlap = (a, b) => {
    if (!a || !a.size || !b || !b.size) return true;
    for (const g of a) if (b.has(g)) return true;
    return false;
  };

  function emitColabDone(jobId, res) {
    let keptUntil;
    if (res && res.sessionKept && !res.sessionHandedOff && res.sessionId) {
      keptUntil = holdReusableColabSession(jobId, res.sessionId, res.gpu || '');
    }
    sendJSON({
      t: 'compute-done',
      jobId,
      exitCode: res && typeof res.exitCode === 'number' ? res.exitCode : 1,
      durationMs: (res && res.durationMs) || 0,
      tail: (res && res.tail) || '',
      ...(res && res.memPeakGiB != null ? { memPeakGiB: res.memPeakGiB } : {}),
      ...(res && Array.isArray(res.acquireEvents) && res.acquireEvents.length ? { acquireEvents: res.acquireEvents } : {}),
      ...(res && res.error ? { error: res.error } : {}),
      colab: res ? {
        gpu: res.gpu || '',
        sessionId: res.sessionId || '',
        stopped: Boolean(res.stopped),
        reusable: Boolean(res.sessionKept && !res.sessionHandedOff),
        sessionHandedOff: Boolean(res.sessionHandedOff),
        holdUntil: (res.sessionKept && !res.sessionHandedOff) ? keptUntil : undefined,
        reusedSession: Boolean(res.reusedSession),
        timedOut: Boolean(res.timedOut),
        cancelled: Boolean(res.cancelled),
        oomSuspected: Boolean(res.oomSuspected),
        memTotalMiB: Number(res.memTotalMiB) || 0,
        peakHostMemMiB: Number(res.peakHostMemMiB) || 0,
        peakProcRssMiB: Number(res.peakProcRssMiB) || 0,
        downloadedFiles: Number(res.downloadedFiles) || 0,
        logPath: res.logPath || '',
        incompleteMarkerPath: res.incompleteMarkerPath || '',
      } : undefined,
    });
    maybeReportColabStatus(Date.now(), true);
  }

  function emitSugonDone(jobId, res) {
    sendJSON({
      t: 'compute-done',
      jobId,
      exitCode: res && typeof res.exitCode === 'number' ? res.exitCode : 1,
      durationMs: (res && res.durationMs) || 0,
      tail: (res && res.tail) || '',
      ...(res && res.slurmJobId ? { slurmJobId: res.slurmJobId } : {}),
      ...(res && res.profileId ? { profileId: res.profileId } : {}),
      ...(res && res.transferMethod ? { transferMethod: res.transferMethod } : {}),
      ...(res && res.transferWarning ? { transferWarning: res.transferWarning } : {}),
      ...(res && res.error ? { error: res.error } : {}),
    });
    maybeReportSugonStatus(Date.now(), true);
  }

  const cloudJobs = (!runColab || !runSugon)
    ? createCloudJobs({
      sendJSON,
      isOnline,
      stopColab,
      onColabGpuReleased: (j, hb) => holdReusableColabSession(j.jobId, hb.reusableSessionId, hb.gpu || ''),
      onJobDone: (j, ex) => {
        if (j.provider === 'colab') emitColabDone(j.jobId, ex);
        else emitSugonDone(j.jobId, ex);
      },
    })
    : null;

  function clearIdleReusableTimer(entry) {
    if (entry && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function stopOneIdleEntry(entry) {
    if (!entry) return Promise.resolve();
    const sid = entry.sessionId;
    clearIdleReusableTimer(entry);
    idleReusableColabs.delete(sid);
    const existing = stoppingColabSessions.get(sid);
    if (existing) return existing.promise;
    const gpu = normGpu(entry.gpu);
    const p = Promise.resolve(stopColab(sid)).catch(() => {}).finally(() => {
      if (stoppingColabSessions.get(sid)?.promise === p) stoppingColabSessions.delete(sid);
      maybeReportColabStatus(Date.now(), true);
    });
    stoppingColabSessions.set(sid, { gpu, promise: p });
    return p;
  }

  function stopIdleColabSession(targetSessionId = '', jobId = '') {
    const sid = String(targetSessionId || '').trim();
    const jid = String(jobId || '').trim();
    if (sid) {
      const entry = idleReusableColabs.get(sid);
      if (entry && (!jid || entry.jobId === jid)) return stopOneIdleEntry(entry);
      return stoppingColabSessions.get(sid)?.promise || Promise.resolve();
    }
    if (jid) {
      const entry = [...idleReusableColabs.values()].find((h) => h.jobId === jid);
      return entry ? stopOneIdleEntry(entry) : Promise.resolve();
    }
    // No filter: stop every held session (used on agent shutdown).
    const tasks = [
      ...[...idleReusableColabs.values()].map((e) => stopOneIdleEntry(e)),
      ...[...stoppingColabSessions.values()].map((s) => s.promise),
    ];
    return tasks.length ? Promise.allSettled(tasks) : Promise.resolve();
  }

  function holdReusableColabSession(jobId, sessionId, gpu, deadline = 0) {
    const sid = String(sessionId || '').trim();
    if (!sid) return undefined;
    const prev = idleReusableColabs.get(sid);
    if (prev) clearIdleReusableTimer(prev);
    const gpuNorm = normGpu(gpu);
    const timeoutMs = Number.isFinite(Number(idleReuseStopMs)) && Number(idleReuseStopMs) > 0
      ? Number(idleReuseStopMs)
      : ['A100', 'H100', 'G4'].includes(gpuNorm) ? 15 * 60_000 : DEFAULT_IDLE_REUSE_STOP_MS;
    const until = deadline || Date.now() + timeoutMs;
    const timer = setTimeout(() => {
      stopIdleColabSession(sid, jobId);
    }, Math.max(0, until - Date.now()));
    if (timer.unref) timer.unref();
    idleReusableColabs.set(sid, { jobId, sessionId: sid, gpu: gpuNorm, timer, until });
    return until;
  }

  function updateColabHold(d) {
    const sid = String(d.sessionId || '').trim();
    const h = sid ? idleReusableColabs.get(sid) : null;
    const now = Date.now();
    const ok = Boolean(h && h.jobId === d.jobId && h.sessionId === sid && h.until > now
      && Number.isSafeInteger(d.until) && d.until > now && d.until <= now + 24 * 3600_000);
    if (ok) holdReusableColabSession(h.jobId, h.sessionId, h.gpu, d.until);
    sendJSON({ t: 'colab-hold-result', rid: d.rid, jobId: d.jobId, ok });
  }

  function pushLocalQuota(now = Date.now(), force = false) {
    if (!isOnline() || (!force && now - lastLocalQuotaAt < 60000)) return;
    lastLocalQuotaAt = now;
    try {
      const q = readCodexRateLimits();
      if (!q) return;
      const sig = JSON.stringify(q.windows);
      if (force || sig !== lastLocalQuotaSig) {
        lastLocalQuotaSig = sig;
        sendJSON({ t: 'local-quota', quota: q });
      }
    } catch {}
  }

  // agy (Antigravity CLI) goes to Google directly, so like Codex its quota is read locally, not from Magpie.
  function pushAgyQuota(now = Date.now(), force = false) {
    if (!isOnline() || agyQuotaBusy || (!force && now - lastAgyQuotaAt < AGY_QUOTA_INTERVAL_MS)) return;
    // same binary + proxy env as `agy models` in model-catalog.js (harness-net.json decides the proxy)
    let opts = null;
    try {
      const h = getHarness();
      const bin = h && typeof h.find === 'function' ? h.find('agy') : '';
      if (bin) opts = { bin, env: typeof h.childEnv === 'function' ? h.childEnv(typeof h.proxyFor === 'function' ? h.proxyFor('agy') : '') : undefined };
    } catch {}
    if (!opts) return; // no harness wired in, or agy not installed on this machine
    lastAgyQuotaAt = now;
    agyQuotaBusy = true;
    readAgy(opts)
      .then((q) => {
        if (!q || !isOnline()) return;
        const sig = JSON.stringify(q.windows);
        if (force || sig !== lastAgyQuotaSig) {
          lastAgyQuotaSig = sig;
          sendJSON({ t: 'local-quota', quota: q });
        }
      })
      .catch(() => {})
      .finally(() => { agyQuotaBusy = false; });
  }

  function resetConnection() {
    lastProbeAt = 0;
    lastProbeSig = '';
    lastLocalQuotaAt = 0;
    lastLocalQuotaSig = '';
    lastAgyQuotaSig = '';
    pushLocalQuota(Date.now(), true);
    pushAgyQuota(Date.now(), true);
    // Re-sync active leases and flush any completions produced while disconnected/restarting.
    if (qjobs) {
      if (typeof qjobs.heartbeat === 'function') qjobs.heartbeat();
      if (typeof qjobs.tick === 'function') qjobs.tick();
    }
    if (cloudJobs) {
      if (typeof cloudJobs.heartbeat === 'function') cloudJobs.heartbeat();
      if (typeof cloudJobs.tick === 'function') cloudJobs.tick();
    }
    for (const [jobId, entry] of activeColabJobs) {
      if (!entry.stopping) sendJSON({ t: 'compute-heartbeat', jobId, providerType: 'colab' });
    }
  }

  function maybeReportColabStatus(now = Date.now(), force = false) {
    if (!isOnline() || colabProbeBusy) return;
    if (!force && lastColabProbeAt && now - lastColabProbeAt < COLAB_PROBE_INTERVAL_MS) return;
    const bin = findColabBin();
    if (!bin) return;
    colabProbeBusy = true;
    lastColabProbeAt = now;
    probeColabUsage(null, { bin })
      .then((status) => {
        if (isOnline() && status) {
          const envMax = Number(process.env.COLAB_MAX_CONCURRENT);
          const payload = Number.isInteger(envMax) && envMax >= 1 && envMax <= 8
            ? { ...status, maxConcurrent: envMax }
            : status;
          sendJSON({ t: 'colab-status', status: payload });
        }
      })
      .catch(() => {})
      .finally(() => { colabProbeBusy = false; });
  }

  function maybeReportSugonStatus(now = Date.now(), force = false) {
    if (!isOnline() || sugonBusy) return;
    if (!force && now - lastSugonAt < 5 * 60000) return;
    if (!loadSugonConfig()) return;
    sugonBusy = true;
    lastSugonAt = now;
    probeSugonStatus()
      .then((st) => {
        if (st) sendJSON({ t: 'sugon-status', status: st });
      })
      .catch(() => {})
      .finally(() => { sugonBusy = false; });
  }

  function maybeScanSugonFailures(now = Date.now()) {
    if (!isOnline() || sugonScanBusy) return;
    if (now - lastSugonScanAt < 3 * 60000) return;
    if (!loadSugonConfig()) return;
    sugonScanBusy = true;
    lastSugonScanAt = now;
    scanSugonFailures({ seenFailedIds: seenSugonFailures, lookbackMinutes: 20 })
      .then((alerts) => {
        for (const alert of (Array.isArray(alerts) ? alerts : [])) {
          sendJSON({ t: 'sugon-alert', alert });
        }
      })
      .catch(() => {})
      .finally(() => { sugonScanBusy = false; });
  }

  function maybeReportComputeProbe() {
    if (!isOnline()) return;
    const now = Date.now();
    if (now - lastProbeAt >= 15000) {
      try {
        xidWatcher.maybeRefresh();
        const probe = probeCompute(probeOptions || {});
        probe.xid = xidWatcher.get();
        const lastXid = probe.xid.length ? probe.xid[probe.xid.length - 1].at : 0;
        // a lost GPU, an nvidia-smi error or a new Xid goes out at once
        const sig = `${probe.hasGpu}|${probe.gpuBusy}|${probe.cpuBusy}|${(probe.gpus || []).length}|${probe.gpuError ? 1 : 0}|${lastXid}`;
        if (sig !== lastProbeSig || now - lastProbeAt >= 60000) {
          lastProbeSig = sig;
          lastProbeAt = now;
          sendJSON({ t: 'compute-probe', probe });
        }
      } catch {}
    } else {
      return;
    }
    pushLocalQuota(now);
    pushAgyQuota(now);
    maybeReportColabStatus(now);
    maybeReportSugonStatus(now);
    maybeScanSugonFailures(now);
  }

  function refuseNoControl(jobId) {
    sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: '这台电脑没开远程控制（agent.json "control": true）' });
  }

  function runRemoteCompute(d) {
    if (!controlOn()) return refuseNoControl(d.jobId);
    const jobId = String(d.jobId || '').trim();
    if (!jobId || !String(d.command || '').trim()) return;
    const r = qjobs.start(d);
    if (!r.ok) sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: r.error || '启动作业失败' });
  }

  function killRemoteCompute(jobId) {
    qjobs.kill(jobId);
  }

  function runRemoteColab(d) {
    if (!controlOn()) return refuseNoControl(d.jobId);
    const jobId = String(d.jobId || '').trim();
    const cmdStr = String(d.command || '').trim();
    if (!jobId || !cmdStr) return;

    const requestedReuseSid = typeof d.reuseSessionId === 'string' ? d.reuseSessionId.trim() : '';
    let reuseGpu = typeof d.reuseGpu === 'string' ? d.reuseGpu.trim() : '';
    const targetGpus = colabTargetGpus(d);
    const waitForIdleStops = [];
    if (requestedReuseSid && idleReusableColabs.has(requestedReuseSid)) {
      const held = idleReusableColabs.get(requestedReuseSid);
      if (!reuseGpu) reuseGpu = held.gpu || '';
      clearIdleReusableTimer(held);
      idleReusableColabs.delete(requestedReuseSid);
    } else if (!requestedReuseSid) {
      // Never kill unrelated GPU models held in the pool; only stop a held session whose GPU overlaps this job.
      for (const held of [...idleReusableColabs.values()]) {
        if (!held.gpu || targetGpus.has(held.gpu)) {
          waitForIdleStops.push(stopOneIdleEntry(held));
        }
      }
    }
    const matchingStoppingPromises = () => [
      ...waitForIdleStops,
      ...[...stoppingColabSessions.values()]
        .filter((s) => !s.gpu || targetGpus.has(s.gpu))
        .map((s) => s.promise),
    ];

    const colabOpts = {
      gpu: d.gpu || 'A100',
      fallbackGpus: Array.isArray(d.fallbackGpus) ? d.fallbackGpus : ['L4', 'T4'],
      highMem: Boolean(d.highMem),
      acquireRetries: Number.isFinite(Number(d.acquireRetries)) ? Number(d.acquireRetries) : 0,
      acquireWaitSec: Number.isFinite(Number(d.acquireWaitSec)) ? Number(d.acquireWaitSec) : 30,
      acquireTimeoutMin: Number.isFinite(Number(d.acquireTimeoutMin)) ? Number(d.acquireTimeoutMin) : 0,
      reuseSessionId: requestedReuseSid,
      reuseGpu,
      keepSessionOnSuccess: d.reuseSession === true,
      reuseSession: d.reuseSession == null ? 'auto' : d.reuseSession === true,
      command: cmdStr,
      cwd: typeof d.cwd === 'string' ? d.cwd : '',
      uploadPaths: Array.isArray(d.uploadPaths) ? d.uploadPaths : [],
      downloadPath: typeof d.downloadPath === 'string' ? d.downloadPath : '',
      outputDir: typeof d.outputDir === 'string' ? d.outputDir : '',
      maxDurationMin: Number(d.maxDurationMin) || 120,
      minBalanceCcu: d.minBalanceCcu != null ? Number(d.minBalanceCcu) : 15,
    };

    // Default production path: detached runner (survives agent restarts / fleet updates).
    if (typeof runColab !== 'function' && cloudJobs) {
      if (cloudJobs.has(jobId) || pendingDetachedColab.has(jobId)) return;
      const releaseUnstarted = () => {
        if (requestedReuseSid) Promise.resolve(stopColab(requestedReuseSid)).catch(() => {});
      };
      const launchNow = () => {
        const r = cloudJobs.start({ provider: 'colab', jobId, opts: colabOpts, label: d.label || '' });
        if (!r.ok) releaseUnstarted();
        if (!r.ok) sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: r.error || '启动 Colab 托管作业失败' });
      };
      const stopWaits = matchingStoppingPromises();
      const needWait = Boolean(stopWaits.length || (typeof cloudJobs.hasStopping === 'function' && cloudJobs.hasStopping('colab', targetGpus)));
      if (!needWait) {
        launchNow();
        return;
      }
      const ac = new AbortController();
      pendingDetachedColab.set(jobId, ac);
      (async () => {
        const waits = [
          ...stopWaits,
          ...(typeof cloudJobs.waitStopping === 'function' ? [cloudJobs.waitStopping('colab', 40000, targetGpus)] : []),
        ];
        await Promise.allSettled(waits);
        pendingDetachedColab.delete(jobId);
        if (ac.signal.aborted) {
          releaseUnstarted();
          emitColabDone(jobId, {
            ok: false,
            exitCode: 130,
            durationMs: 0,
            tail: '',
            error: ac.signal.reason === 'agent-shutdown'
              ? 'Colab 作业在等待前一运行时停止期间因网关 Agent 重启被中止'
              : 'Colab 作业在等待前一运行时停止期间已被取消',
            cancelled: true,
            stopped: false,
          });
          return;
        }
        launchNow();
      })().catch((err) => {
        releaseUnstarted();
        pendingDetachedColab.delete(jobId);
        sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: (err && err.message) || '启动 Colab 作业异常' });
      });
      return;
    }

    // Legacy in-process path (when caller/test explicitly injects `runColab`).
    if (activeColabJobs.has(jobId)) return;
    const ac = new AbortController();
    const stoppingPromises = [
      ...[...activeColabJobs.values()].filter((x) => x.stopping && x.promise && setsOverlap(x.gpus, targetGpus)).map((x) => x.promise),
      ...matchingStoppingPromises(),
    ];
    const entry = { ac, stopping: false, promise: null, gpus: targetGpus };
    activeColabJobs.set(jobId, entry);
    const execPromise = (async () => {
      if (stoppingPromises.length) {
        await Promise.allSettled(stoppingPromises);
        if (ac.signal.aborted) {
          return {
            ok: false,
            exitCode: 130,
            durationMs: 0,
            tail: '',
            error: 'Colab 作业在等待前一运行时停止期间已被取消',
            cancelled: true,
            stopped: false,
          };
        }
      }
      return runColab({
        jobId,
        ...colabOpts,
        signal: ac.signal,
        onHeartbeat: (info = {}) => {
          let holdUntil;
          if (info && info.gpuReleased === true && info.reusableSessionId) {
            holdUntil = holdReusableColabSession(jobId, info.reusableSessionId, info.gpu || '');
          }
          sendJSON({
            t: 'compute-heartbeat',
            jobId,
            providerType: 'colab',
            ...(info && info.phase ? { phase: info.phase } : {}),
            ...(info && info.gpu ? { colabGpuActive: info.gpu } : {}),
            ...(info && info.sessionId ? { colabSessionId: info.sessionId } : {}),
            ...(info && info.gpuReleased === true ? { gpuReleased: true } : {}),
            ...(info && info.reusableSessionId ? { reusableSessionId: info.reusableSessionId } : {}),
            ...(Number.isSafeInteger(holdUntil) ? { holdUntil } : {}),
            ...(info && info.memUsedGiB != null ? { memUsedGiB: info.memUsedGiB } : {}),
            ...(info && info.memPeakGiB != null ? { memPeakGiB: info.memPeakGiB } : {}),
            ...(info && typeof info.tail === 'string' && info.tail ? { tail: info.tail.slice(-2000) } : {}),
            ...(info && Number(info.lastOutputAt) > 0 ? { lastOutputAt: Number(info.lastOutputAt) } : {}),
            ...(info && info.gpuUtilPct != null ? { gpuUtilPct: info.gpuUtilPct } : {}),
            ...(info && info.gpuMemMiB != null ? { gpuMemMiB: info.gpuMemMiB } : {}),
            ...(info && info.cpuSec != null ? { cpuSec: info.cpuSec } : {}),
            ...(info && typeof info.idleSuspected === 'boolean' ? { idleSuspected: info.idleSuspected } : {}),
            ...(info && Number(info.idleSec) > 0 ? { idleSec: Number(info.idleSec) } : {}),
            ...(info && info.overtime ? { overtime: true } : {}),
          });
        },
      });
    })()
      .then((res) => {
        activeColabJobs.delete(jobId);
        emitColabDone(jobId, res);
      })
      .catch((err) => {
        activeColabJobs.delete(jobId);
        sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: (err && err.message) || 'Colab 作业运行异常' });
      });
    entry.promise = execPromise;
  }

  function killRemoteColab(jobId, reason = 'cancelled') {
    const id = String(jobId || '');
    const r = typeof reason === 'string' && reason.trim() ? reason.trim() : 'cancelled';
    const pendingAc = pendingDetachedColab.get(id);
    if (pendingAc) {
      try { pendingAc.abort(r); } catch {}
    }
    if (cloudJobs && cloudJobs.has(id)) {
      cloudJobs.kill(id, r);
    }
    const entry = activeColabJobs.get(id);
    if (entry) {
      entry.stopping = true;
      try { entry.ac.abort(r); } catch {}
    }
  }

  async function shutdownColabJobs(timeoutMs = 15000) {
    // Stop agent-side polling timers ONLY; detached Colab/Sugon/local jobs keep running across agent restarts.
    if (cloudJobs && typeof cloudJobs.stopTimers === 'function') cloudJobs.stopTimers();
    if (qjobs && typeof qjobs.stopTimers === 'function') qjobs.stopTimers();
    for (const ac of pendingDetachedColab.values()) {
      try { ac.abort('agent-shutdown'); } catch {}
    }
    const entries = [...activeColabJobs.values()];
    const tasks = entries.map((e) => e.promise);
    for (const entry of entries) {
      entry.stopping = true;
      try { entry.ac.abort('agent-shutdown'); } catch {}
    }
    if (idleReusableColabs.size || stoppingColabSessions.size) {
      tasks.push(stopIdleColabSession());
    }
    if (!tasks.length) return;
    let timer = null;
    try {
      await Promise.race([
        Promise.allSettled(tasks),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          if (timer.unref) timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function runRemoteSugon(d) {
    if (!controlOn()) return refuseNoControl(d.jobId);
    const jobId = String(d.jobId || '').trim();
    const cmdStr = String(d.command || '').trim();
    if (!jobId || !cmdStr) return;
    const sugonOpts = {
      profile: d.sugonProfile || d.profile || '',
      label: d.label || '',
      partition: d.partition || '',
      nodes: Number(d.nodes) || 1,
      ntasks: Number(d.ntasks) || 1,
      gpus: Number(d.gpus) || 0,
      remoteWorkDir: d.remoteWorkDir || '',
      command: cmdStr,
      uploadPaths: Array.isArray(d.uploadPaths) ? d.uploadPaths : [],
      downloadPath: typeof d.downloadPath === 'string' ? d.downloadPath : '',
      outputDir: typeof d.outputDir === 'string' ? d.outputDir : '',
    };
    if (typeof runSugon !== 'function' && cloudJobs) {
      const r = cloudJobs.start({ provider: 'sugon', jobId, opts: sugonOpts, label: d.label || '' });
      if (!r.ok) sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: r.error || '启动曙光托管作业失败' });
      return;
    }
    const ac = new AbortController();
    activeSugonJobs.set(jobId, ac);
    runSugon({
      jobId,
      ...sugonOpts,
      signal: ac.signal,
      onHeartbeat: ({ slurmJobId, profileId, maxWalltime, slurmState } = {}) =>
        sendJSON({ t: 'compute-heartbeat', jobId, slurmJobId, profileId, maxWalltime, slurmState }),
    })
      .then((res) => {
        activeSugonJobs.delete(jobId);
        emitSugonDone(jobId, res);
      })
      .catch((err) => {
        activeSugonJobs.delete(jobId);
        sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: (err && err.message) || '曙光作业运行异常' });
      });
  }

  function killRemoteSugon(jobId) {
    const id = String(jobId || '');
    if (cloudJobs && cloudJobs.has(id)) {
      cloudJobs.kill(id, 'cancelled');
    }
    const ac = activeSugonJobs.get(id);
    if (ac) { try { ac.abort('cancelled'); } catch {} }
  }

  function handleSugonQuery(d) {
    const args = (d.args && typeof d.args === 'object') ? d.args : {};
    const run = d.op === 'history'
      ? querySugonHistory(args)
      : d.op === 'logs'
        ? readSugonJobLogs(args)
        : d.op === 'update-key'
          ? (controlOn()
            ? updateSugonProfileKey(args).then((r) => { maybeReportSugonStatus(Date.now(), true); return r; })
            : Promise.resolve({ ok: false, msg: '这台网关机没开远程控制（agent.json "control": true）' }))
          : d.op === 'add-profile'
            ? (controlOn()
              ? addSugonProfile(args).then((r) => { maybeReportSugonStatus(Date.now(), true); return r; })
              : Promise.resolve({ ok: false, msg: '这台网关机没开远程控制（agent.json "control": true）' }))
            : d.op === 'update-rayfile'
              ? (controlOn()
                ? updateSugonRayfile(args).then((r) => { maybeReportSugonStatus(Date.now(), true); return r; })
                : Promise.resolve({ ok: false, msg: '这台网关机没开远程控制（agent.json "control": true）' }))
              : d.op === 'update-concurrency'
                ? (controlOn()
                  ? updateSugonConcurrency(args).then((r) => { maybeReportSugonStatus(Date.now(), true); return r; })
                  : Promise.resolve({ ok: false, msg: '这台网关机没开远程控制（agent.json "control": true）' }))
                : Promise.resolve({ ok: false, msg: '不支持的 sugon-query 操作：' + d.op });
    run
      .then((r) => sendJSON({ t: 'sugon-query-res', rid: d.rid, ...r }))
      .catch((e) => sendJSON({ t: 'sugon-query-res', rid: d.rid, ok: false, msg: (e && e.message) || '超算查询失败' }));
  }

  return {
    resetConnection,
    pushLocalQuota,
    maybeReportComputeProbe,
    runRemoteCompute,
    killRemoteCompute,
    runRemoteColab,
    killRemoteColab,
    stopIdleColabSession,
    updateColabHold,
    shutdownColabJobs,
    runRemoteSugon,
    killRemoteSugon,
    handleSugonQuery,
  };
}

module.exports = { createComputeDispatcher };
