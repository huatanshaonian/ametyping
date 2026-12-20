'use strict';
// Mini-Slurm queue jobs that outlive the agent process.
// Each job runs through qjob-runner.js -- in its own systemd user unit on Linux (so `systemctl --user restart ame-agent`
// and systemd-oomd acting on the agent's cgroup leave it alone), as a detached process elsewhere -- and is tracked by
// files under ~/.ametyping/qjobs/<jobId>/: meta.json (how it was started), out.log (all output), runner.json (pids),
// exit.json (written when the command ends), reported.json (compute-done reached the server).
// A new agent process picks up every started, unreported job again: heartbeats go on and the result is reported once.

const fs = require('fs');
const os = require('os');
const path = require('path');
const child_process = require('child_process');
const { writeJsonAtomic } = require('./qjob-runner');

const RUNNER = path.join(__dirname, 'qjob-runner.js');
const DEFAULT_ROOT = path.join(os.homedir(), '.ametyping', 'qjobs');
const TAIL_LINES = 40;
const TAIL_BYTES = 64 * 1024;
const KEEP_MS = 14 * 24 * 3600 * 1000;   // reported job directories (with their out.log) are kept two weeks
const START_GRACE_MS = 60 * 1000;         // runner.json may not exist yet right after the start
const DEFAULT_MEM_RATIO = 0.85;           // Linux: MemoryMax of one job unit, as a share of the machine's RAM

const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const safeJobId = (id) => (/^[A-Za-z0-9_.-]{1,80}$/.test(String(id || '')) ? String(id) : '');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

function readTail(file, lines = TAIL_LINES) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join('\n');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

// Linux with a reachable systemd user manager -> jobs get their own units
function detectSystemd({ platform = process.platform, execFileSync = child_process.execFileSync } = {}) {
  if (platform !== 'linux') return false;
  try {
    execFileSync('systemctl', ['--user', 'show-environment'], { timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

function createQjobManager({
  sendJSON,
  isOnline,
  root = DEFAULT_ROOT,
  platform = process.platform,
  useSystemd = null,                     // null: detect once on the first start
  execFileSync = child_process.execFileSync,
  execFile = child_process.execFile,
  spawn = child_process.spawn,
  totalMemBytes = os.totalmem(),
  now = () => Date.now(),
  tickMs = 5000,
  heartbeatMs = 60000,
  autoTimers = true,
} = {}) {
  const jobs = new Map(); // jobId -> { jobId, dir, mode, unit, startedAt, runnerPid, cancelRequested }
  let systemdOk = useSystemd;

  function track(dir, meta) {
    const j = {
      jobId: meta.jobId,
      dir,
      mode: meta.mode || 'detached',
      unit: meta.unit || '',
      startedAt: Number(meta.startedAt) || now(),
      runnerPid: Number(meta.runnerPid) || 0,
      cancelRequested: false,
    };
    jobs.set(j.jobId, j);
    return j;
  }

  // A new agent process: pick the unreported jobs up again; drop old reported directories
  function adopt() {
    let names = [];
    try { names = fs.readdirSync(root); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      const dir = path.join(root, name);
      const meta = readJSON(path.join(dir, 'meta.json'));
      if (!meta || meta.jobId !== name) continue;
      const reported = readJSON(path.join(dir, 'reported.json'));
      if (reported) {
        if (now() - (Number(reported.at) || 0) > KEEP_MS) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
        continue;
      }
      if (!jobs.has(name)) { track(dir, meta); n++; }
    }
    return n;
  }

  // One cap for every job: a job that runs away is stopped alone, before the agent and the other jobs suffer.
  // (memGiB only decides on the server when a job may start: an estimate a bit too low must not kill the job.)
  const memoryMaxMiB = () => Math.max(256, Math.floor((totalMemBytes * DEFAULT_MEM_RATIO) / (1024 * 1024)));

  // -> { ok, mode } ; ok false only when the job could not be started at all
  function start(d) {
    const jobId = safeJobId(d && d.jobId);
    const command = String((d && d.command) || '').trim();
    if (!jobId || !command) return { ok: false, error: '作业编号或命令无效' };
    if (jobs.has(jobId)) return { ok: true, mode: jobs.get(jobId).mode, duplicate: true };
    const dir = path.join(root, jobId);
    const old = readJSON(path.join(dir, 'meta.json'));
    if (old && old.jobId === jobId) {
      // already started by an earlier agent process: never start it twice
      if (!readJSON(path.join(dir, 'reported.json'))) track(dir, old);
      return { ok: true, mode: old.mode, duplicate: true };
    }
    const cwd = (typeof d.cwd === 'string' && d.cwd.trim() && fs.existsSync(d.cwd.trim())) ? d.cwd.trim() : os.homedir();
    const extraEnv = (d.env && typeof d.env === 'object' && !Array.isArray(d.env)) ? d.env : {};
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // the job sees the agent's own environment, as before; spec.json is removed by the runner once read
      writeJsonAtomic(path.join(dir, 'spec.json'), { command, cwd, env: { ...process.env, ...extraEnv } });
    } catch (e) {
      return { ok: false, error: '写作业目录失败：' + (e && e.message) };
    }

    const startedAt = now();
    let mode = '';
    let unit = '';
    let runnerPid = 0;
    let note = '';
    if (systemdOk === null) systemdOk = detectSystemd({ platform, execFileSync });
    if (systemdOk) {
      unit = `ame-qjob-${jobId}`;
      try {
        execFileSync('systemd-run', ['--user', '--collect', '--quiet', '--unit', unit,
          // OOMPolicy=continue: after an OOM kill systemd must not SIGTERM the runner too -- it would look like a cancel
          `--property=MemoryMax=${memoryMaxMiB()}M`, '--property=OOMPolicy=continue', process.execPath, RUNNER, dir],
        { timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
        mode = 'systemd';
      } catch (e) {
        note = 'systemd-run 失败，改用独立进程：' + String((e && (e.stderr || e.message)) || '').trim().slice(-160);
        unit = '';
      }
    }
    if (!mode) {
      try {
        const child = spawn(process.execPath, [RUNNER, dir], { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', () => {});
        child.unref();
        runnerPid = child.pid || 0;
        mode = 'detached';
      } catch (e) {
        return { ok: false, error: '启动作业失败：' + (e && e.message) };
      }
    }
    const meta = { jobId, mode, unit, startedAt, runnerPid, command, cwd, label: String(d.label || '').slice(0, 120), ...(note ? { note } : {}) };
    try { writeJsonAtomic(path.join(dir, 'meta.json'), meta); } catch {}
    track(dir, meta);
    return { ok: true, mode, ...(note ? { note } : {}) };
  }

  // the queue asked for this job to stop (kept on disk: an agent restart in between must not forget it)
  const cancelAsked = (j) => j.cancelRequested || fs.existsSync(path.join(j.dir, 'cancel.json'));

  function reasonOf(j, ex, exitCode) {
    if (typeof ex.error === 'string' && ex.error) return ex.error;
    if (exitCode === 0) return '';
    const peak = j.memPeakGiB ? `，内存峰值约 ${j.memPeakGiB} GiB` : '';
    if (ex.oomKilled) return `被 OOM killer 杀掉（内存不足${peak}）`;
    if (cancelAsked(j)) return '已取消';
    if (ex.signal) return `作业被 ${ex.signal} 终止（不是队列取消，可能是手动 kill 或关机）`;
    return '';
  }

  function report(j, ex) {
    if (!isOnline()) return false; // retried on the next tick
    const out = path.join(j.dir, 'out.log');
    const exitCode = Number.isFinite(Number(ex.exitCode)) ? Number(ex.exitCode) : 1;
    const error = reasonOf(j, ex, exitCode);
    sendJSON({
      t: 'compute-done',
      jobId: j.jobId,
      exitCode,
      durationMs: Number(ex.durationMs) > 0 ? Number(ex.durationMs) : Math.max(0, now() - j.startedAt),
      tail: readTail(out),
      ...(error ? { error } : {}),
      ...(ex.oomKilled ? { oomKilled: true } : {}),
      ...(j.memPeakGiB ? { memPeakGiB: j.memPeakGiB } : {}),
    });
    try { writeJsonAtomic(path.join(j.dir, 'reported.json'), { at: now(), exitCode }); } catch {}
    jobs.delete(j.jobId);
    return true;
  }

  function tick() {
    for (const j of [...jobs.values()]) {
      const exitFile = path.join(j.dir, 'exit.json');
      let ex = readJSON(exitFile);
      if (ex) { report(j, ex); continue; }
      if (now() - j.startedAt < START_GRACE_MS) continue;
      const r = readJSON(path.join(j.dir, 'runner.json'));
      const pid = (r && Number(r.runnerPid)) || j.runnerPid;
      if (pidAlive(pid)) continue;
      ex = readJSON(exitFile); // it may have been written just now
      report(j, ex || { exitCode: 1, error: cancelAsked(j) ? '已取消' : '作业进程意外退出，没有留下退出码（可能被 OOM killer 或手动杀掉）' });
    }
  }

  // Linux systemd units only: what the job's cgroup holds now (page cache + pinned/shared memory included, as the
  // OOM killer counts it) and its peak, in GiB. Windows jobs report nothing.
  function sampleMem(j) {
    if (j.mode !== 'systemd' || !j.unit) return null;
    try {
      const out = String(execFileSync('systemctl', ['--user', 'show', j.unit, '-p', 'MemoryCurrent', '-p', 'MemoryPeak'],
        { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
      const val = (k) => { const m = new RegExp(`^${k}=(\\d+)\\s*$`, 'm').exec(out); return m ? Math.round(Number(m[1]) / 1024 ** 3 * 10) / 10 : null; };
      const cur = val('MemoryCurrent');
      const peak = val('MemoryPeak');
      if (cur === null) return null;
      j.memPeakGiB = Math.max(j.memPeakGiB || 0, peak || 0, cur);
      return { memUsedGiB: cur, memPeakGiB: j.memPeakGiB };
    } catch {
      return null;
    }
  }

  function heartbeat() {
    if (!isOnline()) return;
    for (const j of jobs.values()) sendJSON({ t: 'compute-heartbeat', jobId: j.jobId, ...(sampleMem(j) || {}) });
  }

  function kill(jobId) {
    const j = jobs.get(String(jobId || ''));
    if (!j) return false;
    j.cancelRequested = true;
    try { writeJsonAtomic(path.join(j.dir, 'cancel.json'), { at: now() }); } catch {}
    const r = readJSON(path.join(j.dir, 'runner.json'));
    const pid = (r && Number(r.runnerPid)) || j.runnerPid;
    try {
      if (j.mode === 'systemd' && j.unit) {
        execFile('systemctl', ['--user', 'stop', j.unit], { timeout: 30000 }, () => {});
      } else if (platform === 'win32') {
        if (pid) spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
      } else if (pid) {
        try { process.kill(-pid, 'SIGTERM'); } catch { process.kill(pid, 'SIGTERM'); }
      }
    } catch {}
    return true;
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
  }

  adopt();
  if (autoTimers) startTimers();

  return {
    start,
    kill,
    tick,
    heartbeat,
    adopt,
    stopTimers,
    list: () => [...jobs.values()].map((j) => ({ ...j })),
    has: (jobId) => jobs.has(String(jobId || '')),
  };
}

module.exports = { createQjobManager, readTail, pidAlive, detectSystemd, DEFAULT_ROOT };
