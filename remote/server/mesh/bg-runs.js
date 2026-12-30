// AmeMesh lightweight registry for local `mesh_run(resource="none")` and `watch-pid` background workers.
// Ensures `hasPendingJobs(proj, node)` knows when a node is legitimately waiting on a local detached run
// even when no GPU/CPU Mini-Slurm slot was requested. Stale entries without heartbeats expire automatically.
'use strict';
const { cleanStr, normFolderPath, sessionIdsMatch } = require('./helpers');

const DEFAULT_STALE_MS = 15 * 60e3; // 15 min without heartbeat auto-expires orphaned local workers

function createBgRuns(ctx, { staleMs = DEFAULT_STALE_MS, now = () => Date.now() } = {}) {
  const runs = new Map(); // runId -> { runId, machine, projectId, nodeId, sessionId, cwd, label, startedAt, lastHbAt }

  function prune(ts = now()) {
    for (const [id, r] of runs) {
      if (ts - (r.lastHbAt || r.startedAt || 0) > staleMs) runs.delete(id);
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
      const item = {
        runId,
        ...t,
        label: cleanStr(d.label, 120),
        logFile: cleanStr(d.logFile, 500),
        startedAt: ts,
        lastHbAt: ts,
      };
      runs.set(runId, item);
      return { ok: true, runId, projectId: item.projectId, nodeId: item.nodeId };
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

  function clearByEvent(d = {}, machineName = '') {
    prune();
    const runId = cleanStr(d.runId, 80);
    if (runId && runs.delete(runId)) return true;
    const mach = cleanStr(d.machine || d.fromMachine || machineName, 60);
    const label = cleanStr(d.label, 120);
    const nodeId = cleanStr(d.nodeId, 60);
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

  return { handleRpc, clearByEvent, hasPending, runs };
}

module.exports = { createBgRuns, DEFAULT_STALE_MS };
