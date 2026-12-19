// AmeMesh watchdog guards: per-node tracking state, which ended sessions may be auto-revived (W5), and which
// launched windows never bound a session (spawn timeout).
'use strict';
const { inferToolFromSessionId, pausedBy } = require('./helpers');

function newNodeTrack(curTime) {
  return {
    state: null,
    stateCategory: null,
    stateSince: curTime,
    askingSince: 0,
    lastProgressAt: curTime,
    idleNudged: false,
    activeAlerts: new Set(),
    errorHistory: [],
    exitTimestamps: [],
    handlingExit: false,
    lastErrorTs: 0,
    mentionNudgeCount: 0,
    lastMentionNudgedAt: 0,
    quotaTriggeredSeq: 0,
    // Seen working/idle/asking by this watchdog instance: only then is "ended" an observed exit (W5).
    seenActive: false,
    firstLookHandled: false,
  };
}

// Work waiting for a node: queued inbox messages, an unread @mention, or an in_progress task it owns.
function nodeHasPendingWork(proj, node) {
  if (Array.isArray(node.inbox) && node.inbox.some((m) => m && !m.needsManualWake)) return true;
  const cursor = Math.max(node.lastReadSeq || 0, node.lastNudgedSeq || 0);
  if ((node.lastMentionedSeq || 0) > cursor) return true;
  return (proj.tasks || []).some((t) => t && t.ownerNodeId === node.id && t.status === 'in_progress');
}

// '' when the bound session belongs to the node's harness (or the node has no tool), else the session's harness.
function sessionToolMismatch(node) {
  const nodeTool = String(node.tool || '').toLowerCase();
  if (!nodeTool || !node.sessionId) return '';
  const sessionTool = inferToolFromSessionId(node.sessionId);
  return sessionTool !== nodeTool ? sessionTool : '';
}

// Workers launched (launchAt) but still without a session after timeoutMs. Nodes from before launchAt existed
// are never listed.
function spawnTimeoutCandidates(projects, curTime, timeoutMs) {
  const out = [];
  if (!(timeoutMs > 0)) return out;
  for (const proj of projects || []) {
    if (!proj || proj.status === 'completed' || proj.watchdogPaused) continue;
    for (const node of proj.nodes || []) {
      if (!node || node.archived || node.sessionId || node.role === 'master' || node.reviewStatus !== 'running') continue;
      const at = Number(node.launchAt) || 0;
      if (at > 0 && curTime - at >= timeoutMs) out.push({ proj, node, ageMs: curTime - at });
    }
  }
  return out;
}

function createWatchdogGuards({ hasPendingJobs = () => false, onSpawnTimeout = null, recordEvent = () => {}, save = () => {} } = {}) {
  const spawnTimeoutsInFlight = new Set();

  function noteCategory(track, category) {
    if (['working', 'idle', 'asking'].includes(category)) track.seenActive = true;
  }

  // true = do not auto-revive this ended session. A session never seen alive (server restart / watchdog resume)
  // did not exit under observation: it is revived once, on the first look, only if it has work waiting and no
  // background job of its own running. A session of another harness than the node's is never resumed (that only
  // opens an empty shell window); it is flagged once instead.
  function holdExit(track, proj, node, curTime) {
    if (!track.seenActive) {
      if (track.firstLookHandled) return true;
      track.firstLookHandled = true;
      if (!nodeHasPendingWork(proj, node) || hasPendingJobs(proj, node)) return true;
    }
    const sessionTool = sessionToolMismatch(node);
    if (!sessionTool) return false;
    if (!track.activeAlerts.has('W5_TOOL_MISMATCH')) {
      track.activeAlerts.add('W5_TOOL_MISMATCH');
      node.watchdogAlert = { code: 'W5_TOOL_MISMATCH', label: '会话与 Harness 不符，未自动恢复', at: curTime };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'W5_TOOL_MISMATCH',
        machine: node.machine,
        nodeId: node.id,
        summary: `节点 Harness 为 ${node.tool}，绑定的会话属于 ${sessionTool}，已跳过自动恢复`,
        payload: { tool: node.tool, sessionTool },
      });
      save();
    }
    return true;
  }

  function sweepSpawnTimeouts(projects, machines, cfg, curTime) {
    if (typeof onSpawnTimeout !== 'function' || cfg.autoRestart === false) return;
    const timeoutMs = (Number(cfg.spawnTimeoutSec) || 0) * 1000;
    for (const { proj, node, ageMs } of spawnTimeoutCandidates(projects, curTime, timeoutMs)) {
      const m = machines && typeof machines.get === 'function' ? machines.get(node.machine) : null;
      if (spawnTimeoutsInFlight.has(node.id) || pausedBy(proj, projects) || !(m && m.online)) continue;
      spawnTimeoutsInFlight.add(node.id);
      Promise.resolve()
        .then(() => onSpawnTimeout(proj, node, ageMs))
        .catch(() => {})
        .finally(() => spawnTimeoutsInFlight.delete(node.id));
    }
  }

  return { noteCategory, holdExit, sweepSpawnTimeouts };
}

module.exports = { newNodeTrack, nodeHasPendingWork, sessionToolMismatch, spawnTimeoutCandidates, createWatchdogGuards };
