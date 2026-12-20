#!/usr/bin/env node
// Runs one Mini-Slurm queue job apart from the agent, so restarting or OOM-killing the agent leaves the job running:
//   node qjob-runner.js <jobDir>
// <jobDir>/spec.json holds { command, cwd, env }. stdout and stderr are appended to <jobDir>/out.log, and when the
// command ends <jobDir>/exit.json gets { exitCode, signal, durationMs, endedAt }. The agent (compute-dispatcher.js)
// watches the directory, so a new agent process can pick the job up again after a restart.
// On Linux it is started in its own systemd user unit (systemd-run), elsewhere as a detached process.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Linux cgroup v2: how many processes of this process's cgroup (the job's systemd unit) any OOM killer -- the unit's
// MemoryMax or the global one -- has killed. null when it cannot be read (Windows, no cgroup v2).
function readOomKills({ fsImpl = fs } = {}) {
  try {
    const m = /^0::(\/.*)$/m.exec(fsImpl.readFileSync('/proc/self/cgroup', 'utf8'));
    if (!m) return null;
    const ev = fsImpl.readFileSync(path.join('/sys/fs/cgroup', m[1].trim(), 'memory.events'), 'utf8');
    const k = /^oom_kill\s+(\d+)/m.exec(ev);
    return k ? Number(k[1]) : null;
  } catch {
    return null;
  }
}

function runJob(dir, { spawnImpl = spawn, onExit = (code) => process.exit(code), oomKills = readOomKills } = {}) {
  const specFile = path.join(dir, 'spec.json');
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  // it carries the agent's whole environment: keep it on disk no longer than needed
  try { fs.rmSync(specFile, { force: true }); } catch {}
  const exitFile = path.join(dir, 'exit.json');
  const out = fs.openSync(path.join(dir, 'out.log'), 'a');
  const startedAt = Date.now();
  const oomBase = oomKills();
  let done = false;
  const finish = (exitCode, extra = {}) => {
    if (done) return;
    done = true;
    // A killed command (exit 137) or a SIGTERM from systemd after an OOM kill both end up here: the cgroup counter
    // tells an OOM kill apart. Whether the queue asked for a cancel is for the agent to say (cancel.json), not us.
    const oomNow = oomKills();
    if (oomNow !== null && oomNow > (oomBase || 0)) extra = { ...extra, oomKilled: true };
    try { writeJsonAtomic(exitFile, { exitCode, durationMs: Date.now() - startedAt, endedAt: Date.now(), ...extra }); } catch {}
    try { fs.closeSync(out); } catch {}
    onExit(exitCode);
  };

  let child;
  try {
    child = spawnImpl(String(spec.command || ''), {
      cwd: spec.cwd || undefined,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, ...(spec.env && typeof spec.env === 'object' ? spec.env : {}) },
    });
  } catch (e) {
    finish(1, { error: '启动作业命令失败：' + (e && e.message) });
    return null;
  }
  try { writeJsonAtomic(path.join(dir, 'runner.json'), { runnerPid: process.pid, childPid: child.pid || 0, startedAt }); } catch {}
  child.on('exit', (code, signal) => finish(code !== null ? code : 128 + (signal === 'SIGKILL' ? 9 : 15), signal ? { signal } : {}));
  child.on('error', (e) => finish(1, { error: '启动作业命令失败：' + (e && e.message) }));
  // `systemctl --user stop` signals the whole unit at once; record how it ended before going down with it
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    try { process.on(sig, () => { try { child.kill(sig); } catch {} finish(143, { signal: sig }); }); } catch {}
  }
  return child;
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { console.error('用法：node qjob-runner.js <作业目录>'); process.exit(2); }
  runJob(path.resolve(dir));
}

module.exports = { runJob, writeJsonAtomic, readOomKills };
