'use strict';
// Agent-side background-task detector & liveness probe across Claude Code, Codex, AGY, and OpenCode:
// 1. Hard "still waiting on background work" signals:
//    - AGY `Stop(fullyIdle: false)` (`petBgWaiting === true`)
//    - Running subagents (`agents` with `state === 'run'`)
//    - Live worker child processes under the CLI PID (excluding persistent MCP servers & terminal helpers)
// 2. Zero-LLM liveness probe (`bgActiveAt`): advances ONLY when real progress occurs:
//    - AGY `.system_generated/tasks/task-*.log` file count / byte size / mtime advances
//    - Subagent activity timestamp / action advances
//    - Worker child-process cumulative CPU time increases (>= 0.15s) or worker PID set advances

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const agy = require('../../app/agy-records');

const SNAPSHOT_TTL_MS = 25_000;
const CPU_PROGRESS_SEC = 0.15;

// Persistent MCP server branches & RPC proxies spawned under CLI PIDs (entire subtree must be ignored).
const MCP_CMD_RE = /\bame-mesh\.js["']?\s+mcp\b|remote[\\/]mcp[\\/]client\.js\b|\b[\w-]*mcp(?:[-_](?:server|cli|bridge))?(?:\.exe|\.js|\.cjs|\.mjs|\.py|\.cmd)?\b|\bapp-server["']?\s+proxy\b/i;
// Pure console/shell wrappers that do not count as active compute tasks on their own when they have no worker child.
const HELPER_NAME_RE = /^(?:conhost|openconsole)(?:\.exe)?$/i;
const IDLE_SHELL_NAME_RE = /^(?:cmd|powershell|pwsh|bash|sh|zsh)(?:\.exe)?$/i;

const PS_PROC_SCRIPT = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,KernelModeTime,UserModeTime,CommandLine | ConvertTo-Json -Compress';

function isMcpProcess(proc) {
  if (!proc) return false;
  const name = String(proc.name || '').trim();
  const cmd = String(proc.cmd || '').trim();
  if (/\bame-mesh\.js["']?\s+__(?:run|watch)_worker\b/i.test(cmd)) return false;
  if (MCP_CMD_RE.test(cmd) || MCP_CMD_RE.test(name)) return true;
  return false;
}

function parseLinuxProc(procRoot = '/proc') {
  const list = [];
  let names = [];
  try { names = fs.readdirSync(procRoot); } catch { return list; }
  const hz = 100; // Linux USER_HZ standard (100 ticks/sec)
  for (const d of names) {
    if (!/^\d+$/.test(d)) continue;
    const pid = +d;
    let stat = '';
    try { stat = fs.readFileSync(path.join(procRoot, d, 'stat'), 'utf8'); } catch { continue; }
    const rp = stat.lastIndexOf(')');
    const lp = stat.indexOf('(');
    if (lp < 0 || rp < 0) continue;
    const name = stat.slice(lp + 1, rp);
    const rest = stat.slice(rp + 2).trim().split(/\s+/);
    const stateCh = rest[0] || '';
    if (stateCh === 'Z') continue; // zombie process
    const ppid = +rest[1] || 0;
    const utime = +rest[11] || 0;
    const stime = +rest[12] || 0;
    let cmd = '';
    try {
      cmd = fs.readFileSync(path.join(procRoot, d, 'cmdline'), 'utf8').replace(/\0+/g, ' ').trim();
    } catch {}
    list.push({
      pid,
      ppid,
      name,
      cmd: cmd || name,
      cpuSec: (utime + stime) / hz,
    });
  }
  return list;
}

function pollWinProcesses() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_PROC_SCRIPT],
      { windowsHide: true, timeout: 6000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        try {
          const raw = JSON.parse(String(stdout).trim());
          const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
          const out = [];
          for (const p of arr) {
            const pid = +p.ProcessId || 0;
            if (pid <= 0) continue;
            const cpu100ns = (Number(p.KernelModeTime) || 0) + (Number(p.UserModeTime) || 0);
            out.push({
              pid,
              ppid: +p.ParentProcessId || 0,
              name: String(p.Name || ''),
              cmd: String(p.CommandLine || p.Name || ''),
              cpuSec: cpu100ns / 1e7,
            });
          }
          resolve(out);
        } catch {
          resolve([]);
        }
      }
    );
  });
}

function indexProcesses(list) {
  const byParent = new Map();
  const byPid = new Map();
  for (const p of list || []) {
    if (!p || !(p.pid > 0)) continue;
    byPid.set(p.pid, p);
    if (!byParent.has(p.ppid)) byParent.set(p.ppid, []);
    byParent.get(p.ppid).push(p);
  }
  return { byParent, byPid };
}

function findWorkerDescendants(rootPid, indexed) {
  const out = [];
  if (!(rootPid > 0) || !indexed || !indexed.byParent) return out;
  const visited = new Set([rootPid]);
  function walk(parentPid) {
    const children = indexed.byParent.get(parentPid) || [];
    for (const ch of children) {
      if (!ch || visited.has(ch.pid)) continue;
      visited.add(ch.pid);
      if (isMcpProcess(ch)) continue; // prune entire MCP server subtree
      const grandChildren = indexed.byParent.get(ch.pid) || [];
      if (HELPER_NAME_RE.test(ch.name)) {
        walk(ch.pid);
        continue;
      }
      // An empty wrapper shell with worker children counts via its children; a shell running `-c <cmd>` or with no children counts if non-interactive
      const hasNonHelperKids = grandChildren.some((g) => g && !HELPER_NAME_RE.test(g.name) && !isMcpProcess(g));
      if (!IDLE_SHELL_NAME_RE.test(ch.name) || (!hasNonHelperKids && /\s(?:-c|\/c|-Command|-EncodedCommand|-File)\s/i.test(ch.cmd))) {
        out.push(ch);
      }
      walk(ch.pid);
    }
  }
  walk(rootPid);
  return out;
}

function agyTaskSignature(sessionId, home = os.homedir()) {
  const rawId = String(sessionId || '').replace(/^agy:/, '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(rawId)) return '';
  for (const root of agy.agyRoots(home)) {
    const tasksDir = path.join(root, 'brain', rawId, '.system_generated', 'tasks');
    let names;
    try { names = fs.readdirSync(tasksDir); } catch { continue; }
    if (!names.length) continue;
    let count = 0, totalSize = 0, maxMtime = 0;
    for (const n of names) {
      if (!n.endsWith('.log')) continue;
      let st;
      try { st = fs.statSync(path.join(tasksDir, n)); } catch { continue; }
      count++;
      totalSize += st.size;
      if (st.mtimeMs > maxMtime) maxMtime = Math.round(st.mtimeMs);
    }
    if (count > 0) return `${count}:${totalSize}:${maxMtime}`;
  }
  return '';
}

function createBgLiveness({
  platform = process.platform,
  home = os.homedir(),
  snapshotTtlMs = SNAPSHOT_TTL_MS,
  snapshotProvider = null, // optional sync/async () => [{ pid, ppid, name, cmd, cpuSec }]
  taskSigProvider = agyTaskSignature,
  now = () => Date.now(),
} = {}) {
  const tracked = new Map(); // sessionId -> { startedAt, activeAt, agySig, subSig, cpuSec, pidsSig }
  let snapAt = 0;
  let snapIndexed = { byParent: new Map(), byPid: new Map() };
  let polling = false;

  function refreshSnapshotAsync(ts) {
    if (polling || (snapAt > 0 && ts - snapAt < snapshotTtlMs)) return;
    if (typeof snapshotProvider === 'function') {
      polling = true;
      Promise.resolve(snapshotProvider())
        .then((list) => { snapIndexed = indexProcesses(list); snapAt = now(); })
        .catch(() => {})
        .finally(() => { polling = false; });
      return;
    }
    if (platform === 'linux') {
      snapIndexed = indexProcesses(parseLinuxProc('/proc'));
      snapAt = ts;
      return;
    }
    if (platform === 'win32') {
      polling = true;
      pollWinProcesses()
        .then((list) => { snapIndexed = indexProcesses(list); snapAt = now(); })
        .catch(() => {})
        .finally(() => { polling = false; });
    }
  }

  function refreshSnapshotSync(list) {
    snapIndexed = indexProcesses(list);
    snapAt = now();
  }

  function evaluate({ id, state, pid = 0, petBgWaiting = false, agents = [] }) {
    if (!id) return null;
    if (!['idle', 'done', 'paused', 'waiting'].includes(state)) {
      tracked.delete(id);
      return null;
    }
    const ts = now();
    if (pid > 0) refreshSnapshotAsync(ts);

    let kind = '';
    let agySig = '';
    if (petBgWaiting) {
      kind = 'agy-task';
      try { agySig = taskSigProvider(id, home) || ''; } catch {}
    }

    const runAgents = Array.isArray(agents) ? agents.filter((a) => a && a.state === 'run') : [];
    let subSig = '';
    if (runAgents.length > 0) {
      if (!kind) kind = 'subagent';
      subSig = runAgents.map((a) => `${a.id}:${a.last || 0}:${a.act || ''}`).sort().join('|');
    }

    const workers = pid > 0 ? findWorkerDescendants(pid, snapIndexed) : [];
    let cpuSec = 0;
    let pidsSig = '';
    if (workers.length > 0) {
      if (!kind) kind = 'child-proc';
      cpuSec = workers.reduce((sum, w) => sum + (Number(w.cpuSec) || 0), 0);
      pidsSig = workers.map((w) => w.pid).sort((a, b) => a - b).join(',');
    }

    if (!kind) {
      tracked.delete(id);
      return null;
    }

    let rec = tracked.get(id);
    if (!rec) {
      rec = { startedAt: ts, activeAt: ts, agySig, subSig, cpuSec, pidsSig };
      tracked.set(id, rec);
    } else {
      const agyProgressed = Boolean(agySig && agySig !== rec.agySig);
      const subProgressed = Boolean(subSig && subSig !== rec.subSig);
      const pidsChanged = Boolean(pidsSig && pidsSig !== rec.pidsSig);
      const cpuProgressed = workers.length > 0 && cpuSec >= (rec.cpuSec || 0) + CPU_PROGRESS_SEC;
      if (agyProgressed || subProgressed || pidsChanged || cpuProgressed) {
        rec.activeAt = ts;
      }
      if (agySig) rec.agySig = agySig;
      if (subSig) rec.subSig = subSig;
      if (pidsSig) rec.pidsSig = pidsSig;
      if (cpuSec > (rec.cpuSec || 0) || pidsChanged) rec.cpuSec = cpuSec;
    }

    return {
      bgWaiting: true,
      bgKind: kind,
      bgStartedAt: rec.startedAt,
      bgActiveAt: rec.activeAt,
    };
  }

  function prune(liveIds) {
    if (!(liveIds instanceof Set)) return;
    for (const id of tracked.keys()) {
      if (!liveIds.has(id)) tracked.delete(id);
    }
  }

  return { evaluate, prune, refreshSnapshotSync };
}

module.exports = {
  createBgLiveness,
  isMcpProcess,
  indexProcesses,
  findWorkerDescendants,
  agyTaskSignature,
  CPU_PROGRESS_SEC,
};
