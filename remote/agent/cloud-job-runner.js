#!/usr/bin/env node
// Runs one Colab or Sugon gateway job apart from the agent, so restarting/updating `ame-agent` leaves
// the cloud job running uninterrupted (mirroring qjob-runner.js for local GPU jobs):
//   node cloud-job-runner.js <jobDir>
// <jobDir>/spec.json holds { provider: 'colab' | 'sugon', jobId, opts }.
// Periodic heartbeats are written to <jobDir>/heartbeat.json; the final result goes to <jobDir>/exit.json.
// Cancellation arrives via <jobDir>/cancel.json (polled every 250ms, works on Linux/macOS/Windows) and/or SIGTERM,
// allowing runColabJob/runSugonJob to cleanly stop the remote runtime (colab stop / scancel) before exiting.
'use strict';
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('./qjob-runner');

const CANCEL_POLL_MS = 250;
const DEFAULT_ABORT_GRACE_MS = 35000;

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function runCloudJob(dir, {
  runColabFn = null,
  runSugonFn = null,
  onExit = (code) => process.exit(code),
  cancelPollMs = CANCEL_POLL_MS,
  abortGraceMs = DEFAULT_ABORT_GRACE_MS,
  registerSignals = true,
  now = () => Date.now(),
} = {}) {
  const specFile = path.join(dir, 'spec.json');
  const exitFile = path.join(dir, 'exit.json');
  const hbFile = path.join(dir, 'heartbeat.json');
  const cancelFile = path.join(dir, 'cancel.json');
  const startedAt = now();

  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  } catch (e) {
    try {
      writeJsonAtomic(exitFile, {
        ok: false,
        exitCode: 1,
        durationMs: 0,
        endedAt: now(),
        tail: '',
        error: '读取云作业配置失败：' + ((e && e.message) || e),
      });
    } catch {}
    onExit(0);
    return null;
  }
  try { fs.rmSync(specFile, { force: true }); } catch {}

  // Restore the agent's environment (e.g. COLAB_PROXY, COLAB_CONTROL_FALLBACK_PROXIES, HTTP(S)_PROXY, PATH from
  // ame-agent.service.d/proxy.conf) since `systemd-run --user` transient units start with a clean systemd env.
  if (spec && spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)) {
    for (const [k, v] of Object.entries(spec.env)) {
      if (typeof v === 'string') process.env[k] = v;
    }
  }

  const provider = spec && spec.provider === 'sugon' ? 'sugon' : (spec && spec.provider === 'colab' ? 'colab' : '');
  const jobId = String((spec && spec.jobId) || '').trim();
  const opts = (spec && spec.opts && typeof spec.opts === 'object') ? spec.opts : {};

  try {
    writeJsonAtomic(path.join(dir, 'runner.json'), {
      runnerPid: process.pid,
      provider,
      jobId,
      startedAt,
    });
  } catch {}

  let finished = false;
  let cancelTimer = null;
  let abortGraceTimer = null;
  const sigHandlers = [];

  const cleanupHooks = () => {
    if (cancelTimer) { clearInterval(cancelTimer); cancelTimer = null; }
    if (abortGraceTimer) { clearTimeout(abortGraceTimer); abortGraceTimer = null; }
    for (const [sig, fn] of sigHandlers) {
      try { process.removeListener(sig, fn); } catch {}
    }
    sigHandlers.length = 0;
  };

  const finish = (result) => {
    if (finished) return;
    finished = true;
    cleanupHooks();
    const payload = {
      ...(result && typeof result === 'object' ? result : {}),
      exitCode: (result && typeof result.exitCode === 'number') ? result.exitCode : (result && result.ok ? 0 : 1),
      durationMs: (result && Number(result.durationMs) > 0) ? Number(result.durationMs) : Math.max(0, now() - startedAt),
      endedAt: now(),
    };
    try { writeJsonAtomic(exitFile, payload); } catch {}
    onExit(0);
  };

  if (!provider) {
    finish({ ok: false, exitCode: 1, tail: '', error: `不支持的云作业类型：${String(spec && spec.provider || '')}` });
    return null;
  }

  const ac = new AbortController();
  const triggerAbort = (reason) => {
    if (ac.signal.aborted) return;
    try { ac.abort(reason); } catch { try { ac.abort(); } catch {} }
    if (!abortGraceTimer && abortGraceMs > 0) {
      abortGraceTimer = setTimeout(() => {
        const hb = readJsonSafe(hbFile) || {};
        finish({
          ok: false,
          exitCode: 130,
          cancelled: reason === 'cancelled',
          sessionId: hb.sessionId || '',
          gpu: hb.gpu || '',
          stopped: false,
          tail: '',
          error: reason === 'cancelled'
            ? '云作业取消收尾超时，托管进程已强制退出'
            : `云作业中止收尾超时（${String(reason || 'aborted')}），托管进程已强制退出`,
        });
      }, abortGraceMs);
      if (abortGraceTimer.unref) abortGraceTimer.unref();
    }
  };

  const checkCancelFile = () => {
    if (ac.signal.aborted) return;
    const c = readJsonSafe(cancelFile);
    if (c) triggerAbort(typeof c.reason === 'string' && c.reason ? c.reason : 'cancelled');
  };

  if (cancelPollMs > 0) {
    // Keep cancelTimer ref'd while the job is running (cleared in cleanupHooks/finish)
    // so a standalone runner process can never exit silently if an async wait temporarily leaves no other ref'd handle.
    cancelTimer = setInterval(checkCancelFile, cancelPollMs);
  }
  checkCancelFile();

  if (registerSignals) {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      const handler = () => {
        const c = readJsonSafe(cancelFile);
        const reason = c ? (typeof c.reason === 'string' && c.reason ? c.reason : 'cancelled') : `terminated:${sig}`;
        triggerAbort(reason);
      };
      try {
        process.on(sig, handler);
        sigHandlers.push([sig, handler]);
      } catch {}
    }
  }

  const onHeartbeat = (info = {}) => {
    if (finished) return;
    try {
      const prev = readJsonSafe(hbFile) || {};
      writeJsonAtomic(hbFile, {
        ...prev,
        ...(info && typeof info === 'object' ? info : {}),
        at: now(),
      });
    } catch {}
  };

  try {
    let res;
    if (provider === 'colab') {
      const fn = typeof runColabFn === 'function' ? runColabFn : require('./colab-runner').runColabJob;
      res = await fn({ ...opts, jobId, signal: ac.signal, onHeartbeat });
    } else {
      const fn = typeof runSugonFn === 'function' ? runSugonFn : require('./sugon-runner').runSugonJob;
      res = await fn({ ...opts, jobId, signal: ac.signal, onHeartbeat });
    }
    finish(res || { ok: false, exitCode: 1, error: '云作业未返回结果' });
    return res;
  } catch (e) {
    finish({
      ok: false,
      exitCode: 1,
      tail: '',
      error: (e && e.message) || (provider === 'colab' ? 'Colab 作业运行异常' : '曙光作业运行异常'),
    });
    return null;
  }
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { console.error('用法：node cloud-job-runner.js <作业目录>'); process.exit(2); }
  runCloudJob(path.resolve(dir));
}

module.exports = { runCloudJob };
