'use strict';
// Detached Colab & Sugon gateway jobs that outlive the agent process (mirroring qjob-manager.js).
// Each job runs through cloud-job-runner.js -- in its own systemd user unit on Linux (KillMode=mixed so
// `systemctl --user stop` lets `colab stop` / `scancel` finish before SIGKILL, while `systemctl --user restart
// ame-agent` leaves the unit completely untouched) or as a detached process elsewhere -- tracked under
// ~/.ametyping/cloud-jobs/<jobId>/: meta.json, runner.json, heartbeat.json, cancel.json, exit.json, reported.json.
// A restarted agent adopts every unreported job on startup, keeps forwarding heartbeats, and reports completion once.

const fs = require('fs');
const os = require('os');
const path = require('path');
const child_process = require('child_process');
const { writeJsonAtomic } = require('./qjob-runner');
const { pidAlive, detectSystemd } = require('./qjob-manager');

const DEFAULT_RUNNER = path.join(__dirname, 'cloud-job-runner.js');
const DEFAULT_ROOT = path.join(os.homedir(), '.ametyping', 'cloud-jobs');
const KEEP_MS = 14 * 24 * 3600 * 1000;
const START_GRACE_MS = 60 * 1000;
const DEFAULT_WIN_KILL_GRACE_MS = 35 * 1000;

const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const safeJobId = (id) => (/^[A-Za-z0-9_.-]{1,80}$/.test(String(id || '')) ? String(id) : '');
function extractColabGpus(opts) {
  if (!opts || typeof opts !== 'object') return [];
  const out = [];
  for (const item of [opts.gpu, ...(Array.isArray(opts.fallbackGpus) ? opts.fallbackGpus : []), opts.reuseGpu]) {
    const g = typeof item === 'string' ? item.trim().slice(0, 24).toUpperCase() : '';
    if (g && !out.includes(g)) out.push(g);
  }
  return out;
}

function buildHeartbeatMsg(j, hb) {
  const msg = { t: 'compute-heartbeat', jobId: j.jobId, providerType: j.provider };
  if (!hb || typeof hb !== 'object') return msg;
  if (j.provider === 'colab') {
    if (hb.phase) msg.phase = hb.phase;
    if (hb.gpu) msg.colabGpuActive = hb.gpu;
    if (hb.sessionId) msg.colabSessionId = hb.sessionId;
    if (hb.memUsedGiB != null) msg.memUsedGiB = hb.memUsedGiB;
    if (hb.memPeakGiB != null) msg.memPeakGiB = hb.memPeakGiB;
    if (typeof hb.tail === 'string' && hb.tail) msg.tail = hb.tail.slice(-2000);
    if (Number(hb.lastOutputAt) > 0) msg.lastOutputAt = Number(hb.lastOutputAt);
    if (hb.gpuUtilPct != null) msg.gpuUtilPct = hb.gpuUtilPct;
    if (hb.gpuMemMiB != null) msg.gpuMemMiB = hb.gpuMemMiB;
    if (hb.cpuSec != null) msg.cpuSec = hb.cpuSec;
    if (typeof hb.idleSuspected === 'boolean') msg.idleSuspected = hb.idleSuspected;
    if (Number(hb.idleSec) > 0) msg.idleSec = Number(hb.idleSec);
    if (hb.overtime) msg.overtime = true;
    if (hb.gpuReleased === true) msg.gpuReleased = true;
    if (hb.reusableSessionId) msg.reusableSessionId = hb.reusableSessionId;
  } else if (j.provider === 'sugon') {
    if (hb.slurmJobId) msg.slurmJobId = hb.slurmJobId;
    if (hb.profileId) msg.profileId = hb.profileId;
    if (hb.maxWalltime) msg.maxWalltime = hb.maxWalltime;
    if (hb.slurmState) msg.slurmState = hb.slurmState;
  }
  return msg;
}

function createCloudJobManager({
  sendJSON,
  isOnline,
  onJobDone = null,
  onColabGpuReleased = null,
  stopColab = null,
  root = DEFAULT_ROOT,
  runnerPath = DEFAULT_RUNNER,
  platform = process.platform,
  useSystemd = null,
  execFileSync = child_process.execFileSync,
  execFile = child_process.execFile,
  spawn = child_process.spawn,
  now = () => Date.now(),
  env = process.env,
  tickMs = 2000,
  heartbeatMs = 60000,
  winKillGraceMs = DEFAULT_WIN_KILL_GRACE_MS,
  autoTimers = true,
} = {}) {
  const jobs = new Map(); // jobId -> { jobId, provider, dir, mode, unit, startedAt, runnerPid, cancelRequested, lastHbAt, stoppingWatchers }
  const rescueInFlight = new Set();
  const forceKillTimers = new Map();
  let systemdOk = useSystemd;

  function track(dir, meta) {
    const j = {
      jobId: meta.jobId,
      provider: meta.provider === 'sugon' ? 'sugon' : 'colab',
      dir,
      mode: meta.mode || 'detached',
      unit: meta.unit || '',
      startedAt: Number(meta.startedAt) || now(),
      runnerPid: Number(meta.runnerPid) || 0,
      colabGpus: Array.isArray(meta.colabGpus) ? meta.colabGpus : [],
      cancelRequested: fs.existsSync(path.join(dir, 'cancel.json')),
      gpuReleasedNotified: false,
      lastHbAt: 0,
    };
    jobs.set(j.jobId, j);
    return j;
  }

  function adopt() {
    let names = [];
    try { names = fs.readdirSync(root); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      const dir = path.join(root, name);
      const meta = readJSON(path.join(dir, 'meta.json'));
      if (!meta || meta.jobId !== name || (meta.provider !== 'colab' && meta.provider !== 'sugon')) continue;
      const reported = readJSON(path.join(dir, 'reported.json'));
      if (reported) {
        if (now() - (Number(reported.at) || 0) > KEEP_MS) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
        continue;
      }
      if (!jobs.has(name)) { track(dir, meta); n++; }
    }
    return n;
  }

  function start({ provider, jobId: rawId, opts = {}, label = '' } = {}) {
    const prov = provider === 'sugon' ? 'sugon' : (provider === 'colab' ? 'colab' : '');
    const jobId = safeJobId(rawId);
    if (!prov || !jobId) return { ok: false, error: '云作业编号或类型无效' };
    if (jobs.has(jobId)) return { ok: true, mode: jobs.get(jobId).mode, duplicate: true };
    const dir = path.join(root, jobId);
    const old = readJSON(path.join(dir, 'meta.json'));
    if (old && old.jobId === jobId) {
      if (!readJSON(path.join(dir, 'reported.json'))) track(dir, old);
      return { ok: true, mode: old.mode, duplicate: true };
    }
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Transient systemd units do not inherit ame-agent.service.d/*.conf (e.g. COLAB_PROXY / HTTPS_PROXY / PATH);
      // mirror qjob-manager.js by passing the agent's env via spec.json (removed immediately by the runner).
      writeJsonAtomic(path.join(dir, 'spec.json'), { provider: prov, jobId, opts, env: { ...(env || {}) } });
    } catch (e) {
      return { ok: false, error: '写云作业目录失败：' + (e && e.message) };
    }

    const startedAt = now();
    let mode = '';
    let unit = '';
    let runnerPid = 0;
    let note = '';
    if (systemdOk === null) systemdOk = detectSystemd({ platform, execFileSync });
    if (systemdOk) {
      unit = `ame-cloud-${jobId}`;
      try {
        execFileSync('systemd-run', [
          '--user', '--collect', '--quiet', '--unit', unit,
          // KillMode=mixed: SIGTERM goes only to cloud-job-runner.js so its `colab stop`/`scancel` child finishes cleanly;
          // TimeoutStopSec=35 guarantees systemd still SIGKILLs the whole unit if cleanup hangs.
          '--property=KillMode=mixed', '--property=TimeoutStopSec=35',
          process.execPath, runnerPath, dir,
        ], { timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
        mode = 'systemd';
      } catch (e) {
        note = 'systemd-run 失败，改用独立进程：' + String((e && (e.stderr || e.message)) || '').trim().slice(-160);
        unit = '';
      }
    }
    if (!mode) {
      try {
        const child = spawn(process.execPath, [runnerPath, dir], { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', () => {});
        child.unref();
        runnerPid = child.pid || 0;
        mode = 'detached';
      } catch (e) {
        return { ok: false, error: '启动云作业托管进程失败：' + (e && e.message) };
      }
    }
    const colabGpus = prov === 'colab' ? extractColabGpus(opts) : [];
    const meta = { jobId, provider: prov, mode, unit, startedAt, runnerPid, label: String(label || '').slice(0, 120), ...(colabGpus.length ? { colabGpus } : {}), ...(note ? { note } : {}) };
    try { writeJsonAtomic(path.join(dir, 'meta.json'), meta); } catch {}
    track(dir, meta);
    return { ok: true, mode, ...(note ? { note } : {}) };
  }

  const cancelAsked = (j) => j.cancelRequested || fs.existsSync(path.join(j.dir, 'cancel.json'));

  function clearForceKillTimer(jobId) {
    const t = forceKillTimers.get(jobId);
    if (t) { clearTimeout(t); forceKillTimers.delete(jobId); }
  }

  function report(j, ex) {
    if (!isOnline()) return false;
    clearForceKillTimer(j.jobId);
    const exitCode = (ex && typeof ex.exitCode === 'number') ? ex.exitCode : (ex && ex.ok ? 0 : 1);
    if (typeof onJobDone === 'function') {
      onJobDone(j, ex);
    } else {
      sendJSON({
        t: 'compute-done',
        jobId: j.jobId,
        exitCode,
        durationMs: (ex && Number(ex.durationMs) > 0) ? Number(ex.durationMs) : Math.max(0, now() - j.startedAt),
        tail: (ex && typeof ex.tail === 'string') ? ex.tail : '',
        ...(ex && ex.error ? { error: ex.error } : {}),
      });
    }
    try { writeJsonAtomic(path.join(j.dir, 'reported.json'), { at: now(), exitCode }); } catch {}
    jobs.delete(j.jobId);
    return true;
  }

  function tick() {
    for (const j of [...jobs.values()]) {
      const exitFile = path.join(j.dir, 'exit.json');
      let ex = readJSON(exitFile);
      if (ex) { report(j, ex); continue; }

      // Forward fresh runner heartbeats promptly (captures acquiring -> running -> sessionId -> mem telemetry).
      const hb = readJSON(path.join(j.dir, 'heartbeat.json'));
      if (hb && Number(hb.at) > j.lastHbAt && isOnline()) {
        j.lastHbAt = Number(hb.at);
        let holdUntil;
        if (j.provider === 'colab' && hb.gpuReleased === true && hb.reusableSessionId && !j.gpuReleasedNotified) {
          j.gpuReleasedNotified = true;
          if (typeof onColabGpuReleased === 'function') {
            try { holdUntil = onColabGpuReleased(j, hb); } catch {}
          }
        }
        const msg = buildHeartbeatMsg(j, hb);
        if (Number.isSafeInteger(holdUntil)) msg.holdUntil = holdUntil;
        sendJSON(msg);
      }

      if (now() - j.startedAt < START_GRACE_MS) continue;
      const r = readJSON(path.join(j.dir, 'runner.json'));
      const pid = (r && Number(r.runnerPid)) || j.runnerPid;
      if (pidAlive(pid)) continue;
      ex = readJSON(exitFile);
      if (ex) { report(j, ex); continue; }

      // Runner died without writing exit.json (e.g. SIGKILL / unexpected crash).
      // For Colab, best-effort stop any active session recorded in heartbeat.json to prevent CCU leaks
      // (skip if the job already handed off its GPU via gpuReleased=true before Drive pull).
      if (j.provider === 'colab' && hb && hb.sessionId && !hb.gpuReleased && typeof stopColab === 'function') {
        if (rescueInFlight.has(j.jobId)) continue;
        rescueInFlight.add(j.jobId);
        Promise.resolve(stopColab(hb.sessionId))
          .catch(() => ({ stopped: false, stopError: 'stopColab 调用失败' }))
          .then((stopRes) => {
            rescueInFlight.delete(j.jobId);
            if (!jobs.has(j.jobId)) return;
            const stopped = Boolean(stopRes && stopRes.stopped);
            const stopErr = (stopRes && stopRes.stopError) || '';
            const baseErr = cancelAsked(j)
              ? 'Colab 作业已取消'
              : 'Colab 作业托管进程意外退出（未留下退出码）';
            const suffix = stopped
              ? '，已自动释放残留运行时'
              : `；警告：自动释放残留运行时 ${hb.sessionId} 失败${stopErr ? `（${stopErr}）` : ''}，请人工核查`;
            report(j, {
              ok: false,
              exitCode: 1,
              sessionId: hb.sessionId,
              gpu: hb.gpu || '',
              stopped,
              cancelled: cancelAsked(j),
              error: baseErr + suffix,
              tail: '',
            });
          });
        continue;
      }

      report(j, {
        ok: false,
        exitCode: 1,
        cancelled: cancelAsked(j),
        error: cancelAsked(j)
          ? `${j.provider === 'colab' ? 'Colab' : '曙光'}作业已取消`
          : `${j.provider === 'colab' ? 'Colab' : '曙光'}作业托管进程意外退出（未留下退出码）`,
        tail: '',
      });
    }
  }

  function heartbeat() {
    if (!isOnline()) return;
    for (const j of jobs.values()) {
      const hb = readJSON(path.join(j.dir, 'heartbeat.json'));
      if (hb && Number(hb.at) > j.lastHbAt) j.lastHbAt = Number(hb.at);
      sendJSON(buildHeartbeatMsg(j, hb));
    }
  }

  function kill(jobId, reason = 'cancelled') {
    const j = jobs.get(String(jobId || ''));
    if (!j) return false;
    j.cancelRequested = true;
    try { writeJsonAtomic(path.join(j.dir, 'cancel.json'), { at: now(), reason: String(reason || 'cancelled') }); } catch {}
    const r = readJSON(path.join(j.dir, 'runner.json'));
    const pid = (r && Number(r.runnerPid)) || j.runnerPid;
    try {
      if (j.mode === 'systemd' && j.unit) {
        execFile('systemctl', ['--user', 'stop', j.unit], { timeout: 45000 }, () => {});
      } else if (platform === 'win32') {
        // On Windows, cancel.json wakes cloud-job-runner.js within 250ms to cleanly run colab stop/scancel;
        // only fall back to taskkill if the runner still hasn't exited after winKillGraceMs.
        if (pid && !forceKillTimers.has(j.jobId)) {
          const t = setTimeout(() => {
            forceKillTimers.delete(j.jobId);
            if (!fs.existsSync(path.join(j.dir, 'exit.json')) && pidAlive(pid)) {
              try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch {}
            }
          }, winKillGraceMs);
          if (t.unref) t.unref();
          forceKillTimers.set(j.jobId, t);
        }
      } else if (pid) {
        // Signal the runner process only (not -pid) so its `colab stop` / `scancel` cleanup child is not interrupted.
        try { process.kill(pid, 'SIGTERM'); } catch {}
      }
    } catch {}
    return true;
  }

  function matchesStoppingGpus(j, targetGpus) {
    if (!targetGpus || j.provider !== 'colab' || !Array.isArray(j.colabGpus) || !j.colabGpus.length) return true;
    const set = targetGpus instanceof Set
      ? targetGpus
      : new Set((Array.isArray(targetGpus) ? targetGpus : []).map((g) => String(g || '').trim().toUpperCase()).filter(Boolean));
    if (!set.size) return true;
    return j.colabGpus.some((g) => set.has(g));
  }

  function hasStopping(provider, targetGpus = null) {
    for (const j of jobs.values()) {
      if (j.provider === provider && cancelAsked(j) && !fs.existsSync(path.join(j.dir, 'exit.json')) && matchesStoppingGpus(j, targetGpus)) return true;
    }
    return false;
  }

  async function waitStopping(provider, timeoutMs = 40000, targetGpus = null) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (hasStopping(provider, targetGpus) && Date.now() < deadline) {
      tick();
      if (!hasStopping(provider, targetGpus)) break;
      await new Promise((r) => {
        const t = setTimeout(r, 200);
        if (t.unref) t.unref();
      });
    }
    tick();
  }

  let tickTimer = null;
  let hbTimer = null;
  function startTimers() {
    if (tickTimer) return;
    tickTimer = setInterval(tick, tickMs);
    hbTimer = setInterval(heartbeat, heartbeatMs);
    if (tickTimer.unref) tickTimer.unref();
    if (hbTimer.unref) hbTimer.unref();
  }
  function stopTimers() {
    clearInterval(tickTimer);
    clearInterval(hbTimer);
    tickTimer = null;
    hbTimer = null;
    for (const t of forceKillTimers.values()) clearTimeout(t);
    forceKillTimers.clear();
  }

  adopt();
  if (autoTimers) startTimers();

  return {
    start,
    kill,
    tick,
    heartbeat,
    adopt,
    hasStopping,
    waitStopping,
    stopTimers,
    list: (provider = '') => [...jobs.values()].filter((j) => !provider || j.provider === provider).map((j) => ({ ...j })),
    has: (jobId) => jobs.has(String(jobId || '')),
  };
}

module.exports = { createCloudJobManager, buildHeartbeatMsg, DEFAULT_ROOT };
