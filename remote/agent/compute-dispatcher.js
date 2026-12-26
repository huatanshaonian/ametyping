'use strict';
// Compute job dispatcher & telemetry probes (local compute, Google Colab, Sugon HPC, Codex rate-limit quota).

const { probeCompute, createXidWatcher } = require('./compute-probe');
const { createQjobManager } = require('./qjob-manager');
const { findColabBin, probeColabUsage, runColabJob, stopColabSession } = require('./colab-runner');
const {
  loadSugonConfig,
  probeSugonStatus,
  scanSugonFailures,
  querySugonHistory,
  readSugonJobLogs,
  updateSugonProfileKey,
  runSugonJob,
} = require('./sugon-runner');
const { readCodexRateLimits } = require('./codex-quota');
const { readAgyQuota } = require('./agy-quota');

const COLAB_PROBE_INTERVAL_MS = 5 * 60 * 1000;
const AGY_QUOTA_INTERVAL_MS = 5 * 60 * 1000; // `agy usage` is a ~8 s network call, keep it sparse
const DEFAULT_IDLE_REUSE_STOP_MS = 45 * 1000;

function createComputeDispatcher({ controlOn, sendJSON, isOnline, getHarness = () => null, readAgy = readAgyQuota,
  createQjobs = (o) => createQjobManager(o), runColab = runColabJob, stopColab = stopColabSession,
  idleReuseStopMs = DEFAULT_IDLE_REUSE_STOP_MS }) {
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

  // local queue jobs run apart from this process and are picked up again after an agent restart (qjob-manager.js)
  const qjobs = createQjobs({ sendJSON, isOnline });
  const xidWatcher = createXidWatcher();
  const activeColabJobs = new Map();    // jobId -> { ac, promise, stopping }
  const activeSugonJobs = new Map();    // jobId -> AbortController
  let idleReusableColab = null;         // { sessionId, gpu, timer }
  let idleStopPromise = null;

  function clearIdleReusableTimer() {
    if (idleReusableColab && idleReusableColab.timer) {
      clearTimeout(idleReusableColab.timer);
      idleReusableColab.timer = null;
    }
  }

  function stopIdleColabSession(targetSessionId = '') {
    if (!idleReusableColab) return idleStopPromise || Promise.resolve();
    const sid = idleReusableColab.sessionId;
    if (targetSessionId && sid !== String(targetSessionId).trim()) return Promise.resolve();
    clearIdleReusableTimer();
    idleReusableColab = null;
    const p = Promise.resolve(stopColab(sid)).catch(() => {}).finally(() => {
      if (idleStopPromise === p) idleStopPromise = null;
      maybeReportColabStatus(Date.now(), true);
    });
    idleStopPromise = p;
    return p;
  }

  function holdReusableColabSession(sessionId, gpu) {
    const sid = String(sessionId || '').trim();
    if (!sid) return;
    if (idleReusableColab && idleReusableColab.sessionId !== sid) {
      stopIdleColabSession();
    }
    clearIdleReusableTimer();
    const timeoutMs = Number.isFinite(Number(idleReuseStopMs)) && Number(idleReuseStopMs) > 0
      ? Number(idleReuseStopMs)
      : DEFAULT_IDLE_REUSE_STOP_MS;
    const timer = setTimeout(() => {
      stopIdleColabSession(sid);
    }, timeoutMs);
    if (timer.unref) timer.unref();
    idleReusableColab = { sessionId: sid, gpu: gpu || '', timer };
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
    // Re-sync active Colab leases immediately on reconnect so still-running jobs renew and reclaimed orphans get killed.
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
        if (isOnline() && status) sendJSON({ t: 'colab-status', status });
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
        const probe = probeCompute();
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
    if (activeColabJobs.has(jobId)) return;
    const ac = new AbortController();
    const requestedReuseSid = typeof d.reuseSessionId === 'string' ? d.reuseSessionId.trim() : '';
    let reuseGpu = typeof d.reuseGpu === 'string' ? d.reuseGpu.trim() : '';
    let waitForIdleStop = null;
    if (idleReusableColab) {
      if (requestedReuseSid && idleReusableColab.sessionId === requestedReuseSid) {
        if (!reuseGpu) reuseGpu = idleReusableColab.gpu || '';
        clearIdleReusableTimer();
        idleReusableColab = null;
      } else {
        waitForIdleStop = stopIdleColabSession();
      }
    }
    const stoppingPromises = [
      ...[...activeColabJobs.values()].filter((x) => x.stopping && x.promise).map((x) => x.promise),
      ...(waitForIdleStop ? [waitForIdleStop] : []),
      ...(idleStopPromise ? [idleStopPromise] : []),
    ];
    const entry = { ac, stopping: false, promise: null };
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
        gpu: d.gpu || 'A100',
        fallbackGpus: Array.isArray(d.fallbackGpus) ? d.fallbackGpus : ['L4', 'T4'],
        highMem: Boolean(d.highMem),
        acquireRetries: Number.isFinite(Number(d.acquireRetries)) ? Number(d.acquireRetries) : 0,
        acquireWaitSec: Number.isFinite(Number(d.acquireWaitSec)) ? Number(d.acquireWaitSec) : 30,
        acquireTimeoutMin: Number.isFinite(Number(d.acquireTimeoutMin)) ? Number(d.acquireTimeoutMin) : 0,
        reuseSessionId: requestedReuseSid,
        reuseGpu,
        keepSessionOnSuccess: Boolean(d.reuseSession),
        command: cmdStr,
        cwd: typeof d.cwd === 'string' ? d.cwd : '',
        uploadPaths: Array.isArray(d.uploadPaths) ? d.uploadPaths : [],
        downloadPath: typeof d.downloadPath === 'string' ? d.downloadPath : '',
        outputDir: typeof d.outputDir === 'string' ? d.outputDir : '',
        maxDurationMin: Number(d.maxDurationMin) || 120,
        minBalanceCcu: d.minBalanceCcu != null ? Number(d.minBalanceCcu) : 15,
        signal: ac.signal,
        onHeartbeat: (info = {}) => sendJSON({
          t: 'compute-heartbeat',
          jobId,
          providerType: 'colab',
          ...(info && info.phase ? { phase: info.phase } : {}),
          ...(info && info.gpu ? { colabGpuActive: info.gpu } : {}),
          ...(info && info.sessionId ? { colabSessionId: info.sessionId } : {}),
          ...(info && info.memUsedGiB != null ? { memUsedGiB: info.memUsedGiB } : {}),
          ...(info && info.memPeakGiB != null ? { memPeakGiB: info.memPeakGiB } : {}),
        }),
      });
    })()
      .then((res) => {
        activeColabJobs.delete(jobId);
        if (res && res.sessionKept && res.sessionId) {
          holdReusableColabSession(res.sessionId, res.gpu || '');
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
            reusable: Boolean(res.sessionKept),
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
      })
      .catch((err) => {
        activeColabJobs.delete(jobId);
        sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: (err && err.message) || 'Colab 作业运行异常' });
      });
    entry.promise = execPromise;
  }

  function killRemoteColab(jobId) {
    const entry = activeColabJobs.get(String(jobId || ''));
    if (entry) {
      entry.stopping = true;
      try { entry.ac.abort(); } catch {}
    }
  }

  async function shutdownColabJobs(timeoutMs = 15000) {
    const entries = [...activeColabJobs.values()];
    const tasks = entries.map((e) => e.promise);
    for (const entry of entries) {
      entry.stopping = true;
      try { entry.ac.abort(); } catch {}
    }
    if (idleReusableColab || idleStopPromise) {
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
    const ac = new AbortController();
    activeSugonJobs.set(jobId, ac);
    runSugonJob({
      jobId,
      profile: d.sugonProfile || d.profile || '',
      label: d.label || '',
      partition: d.partition || '',
      nodes: Number(d.nodes) || 1,
      ntasks: Number(d.ntasks) || 1,
      gpus: Number(d.gpus) || 0,
      walltime: d.walltime || '',
      remoteWorkDir: d.remoteWorkDir || '',
      command: cmdStr,
      uploadPaths: Array.isArray(d.uploadPaths) ? d.uploadPaths : [],
      downloadPath: typeof d.downloadPath === 'string' ? d.downloadPath : '',
      outputDir: typeof d.outputDir === 'string' ? d.outputDir : '',
      signal: ac.signal,
      onHeartbeat: ({ slurmJobId, profileId } = {}) => sendJSON({ t: 'compute-heartbeat', jobId, slurmJobId, profileId }),
    })
      .then((res) => {
        activeSugonJobs.delete(jobId);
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
      })
      .catch((err) => {
        activeSugonJobs.delete(jobId);
        sendJSON({ t: 'compute-done', jobId, exitCode: 1, durationMs: 0, error: (err && err.message) || '曙光作业运行异常' });
      });
  }

  function killRemoteSugon(jobId) {
    const ac = activeSugonJobs.get(String(jobId || ''));
    if (ac) { try { ac.abort(); } catch {} }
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
    shutdownColabJobs,
    runRemoteSugon,
    killRemoteSugon,
    handleSugonQuery,
  };
}

module.exports = { createComputeDispatcher };
