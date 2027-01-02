// AmeMesh lightweight registry for local `mesh_run(resource="none")` and `watch-pid` background workers.
// Ensures `hasPendingJobs(proj, node)` knows when a node is legitimately waiting on a local detached run
// even when no GPU/CPU Mini-Slurm slot was requested. Also keeps recent exit records and PID/exitFile hints
// so the watchdog can distinguish an already-exited run from a hung process and replay missed exit notices.
'use strict';
const { cleanStr, normFolderPath, sessionIdsMatch } = require('./helpers');

const DEFAULT_STALE_MS = 15 * 60e3; // 15 min without heartbeat auto-expires orphaned local workers
const RECENT_EXIT_TTL_MS = 60 * 60e3; // retain recent exit metadata for 60 min for watchdog replay

function createBgRuns(ctx, { staleMs = DEFAULT_STALE_MS, now = () => Date.now() } = {}) {
  const runs = new Map(); // runId -> { runId, machine, projectId, nodeId, sessionId, cwd, label, pid, workerPid, logFile, exitFile, startedAt, lastHbAt }
  const recentExits = new Map(); // nodeKey -> { runId, projectId, nodeId, machine, label, pid, exitCode, durationMs, logFile, exitFile, tail, endedAt }

  const nodeKeyOf = (projectId, nodeId, sessionId, machine) => {
    if (projectId && nodeId) return `${projectId}|${nodeId}`;
    if (machine && sessionId) return `s|${machine}|${sessionId}`;
    return '';
  };

  function prune(ts = now()) {
    for (const [id, r] of runs) {
      if (ts - (r.lastHbAt || r.startedAt || 0) > staleMs) runs.delete(id);
    }
    for (const [k, ex] of recentExits) {
      if (ts - (ex.endedAt || 0) > RECENT_EXIT_TTL_MS) recentExits.delete(k);
    }
  }

  function resolveTarget(d, { machineName = '', callerNodeId = '', callerCwd = '' } = {}) {
    const projects = (ctx.data && ctx.data.projects) || [];
    let projectId = cleanStr(d.projectId, 60);
    let nodeId = cleanStr(d.nodeId || callerNodeId, 60);
    const sessionId = cleanStr(d.sessionId || d.fromSessionId, 120);
    const cwd = cleanStr(d.cwd || callerCwd, 500);
    const machine = cleanStr(d.machine || machineName, 60);

    let proj = projectId ? projects.find((p) => p && p.id === projectId) : null;
    if (!proj && nodeId) {
      proj = projects.find((p) => (p.nodes || []).some((n) => n && n.id === nodeId));
    }
    if (!proj && sessionId && machine) {
      proj = projects.find((p) => (p.nodes || []).some((n) => n && n.machine === machine && sessionIdsMatch(n.sessionId, sessionId)));
    }
    if (!proj && cwd && machine) {
      const nc = normFolderPath(cwd);
      proj = projects.find((p) => (p.nodes || []).some((n) => n && !n.archived && n.machine === machine && normFolderPath(n.cwd) === nc));
    }
    if (proj) {
      projectId = proj.id;
      if (!nodeId) {
        const hit = (sessionId && (proj.nodes || []).find((n) => n && !n.archived && (!machine || n.machine === machine) && sessionIdsMatch(n.sessionId, sessionId)))
          || (cwd && (proj.nodes || []).find((n) => n && !n.archived && (!machine || n.machine === machine) && normFolderPath(n.cwd) === normFolderPath(cwd)))
          || null;
        if (hit) nodeId = hit.id;
      }
    }
    return { projectId, nodeId, sessionId, cwd, machine };
  }

  function handleRpc(d = {}, meta = {}) {
    const ts = now();
    prune(ts);
    const act = String(d.action || 'list').trim().toLowerCase();
    const runId = cleanStr(d.runId, 80);

    if (act === 'start') {
      if (!runId) return { ok: false, msg: '缺少 runId' };
      const t = resolveTarget(d, meta);
      const logFile = cleanStr(d.logFile, 500);
      const item = {
        runId,
        ...t,
        label: cleanStr(d.label, 120),
        pid: Number.isInteger(+d.pid) && +d.pid > 0 ? +d.pid : 0,
        workerPid: Number.isInteger(+d.workerPid) && +d.workerPid > 0 ? +d.workerPid : 0,
        logFile,
        exitFile: cleanStr(d.exitFile, 510) || (logFile ? `${logFile}.exit` : ''),
        startedAt: ts,
        lastHbAt: ts,
      };
      runs.set(runId, item);
      return { ok: true, runId, projectId: item.projectId, nodeId: item.nodeId };
    }
    if (act === 'update') {
      const item = runId && runs.get(runId);
      if (!item) return { ok: false, gone: true };
      if (Number.isInteger(+d.pid) && +d.pid > 0) item.pid = +d.pid;
      if (d.logFile) item.logFile = cleanStr(d.logFile, 500);
      if (d.exitFile) item.exitFile = cleanStr(d.exitFile, 510);
      item.lastHbAt = ts;
      return { ok: true };
    }
    if (act === 'heartbeat') {
      const item = runId && runs.get(runId);
      if (!item) return { ok: false, gone: true };
      item.lastHbAt = ts;
      return { ok: true };
    }
    if (act === 'stop') {
      const existed = Boolean(runId && runs.delete(runId));
      return { ok: true, removed: existed };
    }
    return { ok: true, runs: [...runs.values()] };
  }

  function recordExit(d = {}, machineName = '', resolvedNode = null, resolvedProjId = '') {
    const ts = now();
    prune(ts);
    const projectId = resolvedProjId || cleanStr(d.projectId, 60);
    const nodeId = (resolvedNode && resolvedNode.id) || cleanStr(d.nodeId, 60);
    const machine = cleanStr(d.machine || d.fromMachine || machineName, 60);
    const sessionId = (resolvedNode && resolvedNode.sessionId) || cleanStr(d.sessionId, 120);
    const key = nodeKeyOf(projectId, nodeId, sessionId, machine);
    if (!key) return;
    const logFile = cleanStr(d.logFile, 500);
    recentExits.set(key, {
      runId: cleanStr(d.runId, 80),
      projectId,
      nodeId,
      machine,
      label: cleanStr(d.label, 120) || '后台作业',
      pid: Number.isInteger(+d.pid) && +d.pid > 0 ? +d.pid : 0,
      exitCode: typeof d.exitCode === 'number' ? d.exitCode : (d.kind === 'exit_ok' ? 0 : 1),
      durationMs: Number(d.durationMs) || 0,
      logFile,
      exitFile: cleanStr(d.exitFile, 510) || (logFile ? `${logFile}.exit` : ''),
      tail: cleanStr(d.tail, 2000),
      endedAt: ts,
    });
  }

  function clearByEvent(d = {}, machineName = '', resolvedNode = null, resolvedProjId = '') {
    prune();
    recordExit(d, machineName, resolvedNode, resolvedProjId);
    const runId = cleanStr(d.runId, 80);
    if (runId && runs.delete(runId)) return true;
    const mach = cleanStr(d.machine || d.fromMachine || machineName, 60);
    const label = cleanStr(d.label, 120);
    const nodeId = (resolvedNode && resolvedNode.id) || cleanStr(d.nodeId, 60);
    let cleared = false;
    for (const [id, r] of runs) {
      if (mach && r.machine && r.machine !== mach) continue;
      if (nodeId && r.nodeId && r.nodeId === nodeId && (!label || r.label === label)) {
        runs.delete(id);
        cleared = true;
      }
    }
    return cleared;
  }

  function hasPending(proj, node = null, ts = now()) {
    if (!proj) return false;
    prune(ts);
    for (const r of runs.values()) {
      if (r.projectId !== proj.id) continue;
      if (!node) return true;
      if (r.nodeId && r.nodeId === node.id) return true;
      if (!r.nodeId && r.sessionId && node.sessionId && (!r.machine || r.machine === node.machine) && sessionIdsMatch(r.sessionId, node.sessionId)) {
        return true;
      }
    }
    return false;
  }

  function latestForNode(proj, node, ts = now()) {
    if (!proj || !node) return null;
    prune(ts);
    let active = null;
    for (const r of runs.values()) {
      if (r.projectId !== proj.id) continue;
      const match = (r.nodeId && r.nodeId === node.id)
        || (!r.nodeId && r.sessionId && node.sessionId && (!r.machine || r.machine === node.machine) && sessionIdsMatch(r.sessionId, node.sessionId));
      if (match && (!active || (r.startedAt || 0) >= (active.startedAt || 0))) active = r;
    }
    const key1 = nodeKeyOf(proj.id, node.id, node.sessionId, node.machine);
    const key2 = nodeKeyOf('', '', node.sessionId, node.machine);
    const recentExit = (key1 && recentExits.get(key1)) || (key2 && recentExits.get(key2)) || null;
    if (!active && !recentExit) return null;
    return { active, recentExit };
  }

  return { handleRpc, clearByEvent, recordExit, hasPending, latestForNode, runs, recentExits };
}

module.exports = { createBgRuns, DEFAULT_STALE_MS };
