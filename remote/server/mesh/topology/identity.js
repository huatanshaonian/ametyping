// AmeMesh topology T2 identity: session/node ownership lookup, Master session binding and caller resolution.
'use strict';
const {
  cleanStr,
  normFolderPath,
  isSubPath,
  inferToolFromSessionId,
  sessionIdsMatch,
  shortSidLabel,
  sessionModelString,
} = require('../helpers');

function createTopologyIdentity(ctx, { syncMarksGroup, parentOf, normSidFor, upsertNode }) {
  const {
    data,
    save,
  } = ctx;

  function unboundMasterWarning(proj) {
    if (!proj || proj.mode === 'cowork') return '';
    const hasBoundMaster = (proj.nodes || []).some((n) => !n.archived && n.role === 'master' && Boolean(n.sessionId));
    if (hasBoundMaster) return '';
    return `当前项目（${proj.id}）尚未绑定 Master 会话，@master 黑板通知与作业回调无法自动回推；请调用 mesh_status(projectId="${proj.id}", sessionId="<当前会话UUID或agy:<UUID>>", bindMaster=true) 补绑（不受围栏锁定限制）。`;
  }

  // Only live projects and non-archived nodes can own a session. Completed projects keep their
  // historical nodes for auditing, but must never block a fresh project bound to the same session.
  // Within one project a session may appear on several historical nodes; pick the newest match,
  // not whichever happens to sit first in the array.
  function pickLatestNode(nodes, predicate, projectUpdatedAt = 0) {
    let best = null;
    let bestAt = 0;
    for (const n of nodes || []) {
      if (!n || n.archived || !predicate(n)) continue;
      // Per the plan, a node without its own updatedAt inherits the project's timestamp; the comparison
      // must therefore be `n.updatedAt || p.updatedAt`, not a bare 0 fallback.
      const at = n.updatedAt || projectUpdatedAt || 0;
      if (!best || at > bestAt) {
        best = n;
        bestAt = at;
      }
    }
    return best;
  }

  function findActiveSessionOwner(machineName, normSid, excludeProjectId = '') {
    if (!normSid) return null;
    const hits = [];
    for (const p of data.projects) {
      if (!p || p.status === 'completed' || (excludeProjectId && p.id === excludeProjectId)) continue;
      const node = pickLatestNode(p.nodes, (n) => Boolean(n.sessionId)
        && (!machineName || !n.machine || n.machine === machineName)
        && sessionIdsMatch(n.sessionId, normSid), p.updatedAt);
      if (node) hits.push({ project: p, node });
    }
    if (!hits.length) return null;
    if (hits.length > 1) {
      hits.sort((a, b) => ((b.node.updatedAt || b.project.updatedAt || 0) - (a.node.updatedAt || a.project.updatedAt || 0)));
    }
    return hits[0];
  }

  function findActiveNodeOwner(nodeId, excludeProjectId = '') {
    const val = String(nodeId || '').trim();
    if (!val) return null;
    for (const p of data.projects) {
      if (!p || p.status === 'completed' || (excludeProjectId && p.id === excludeProjectId)) continue;
      const node = (p.nodes || []).find((n) => n && !n.archived && n.id === val);
      if (node) return { project: p, node };
    }
    return null;
  }

  function hasPendingSpawnForNode(node) {
    const ps = ctx.pendingSpawns;
    if (!ps || !node || !node.id || typeof ps.values !== 'function') return false;
    for (const arr of ps.values()) {
      if (Array.isArray(arr) && arr.some((w) => w && w.nodeId === node.id)) return true;
    }
    return false;
  }

  function findBySession(machineName, sessionId) {
    if (!sessionId) return null;
    const normSid = normSidFor(sessionId, machineName);
    const hits = [];
    for (const p of data.projects) {
      if (!p || p.status === 'completed') continue;
      // Match only a real bound sessionId or the node id; a generic alias (e.g. 主控会话) must never
      // resolve a caller across projects. Within a project keep the newest matching node.
      const node = pickLatestNode(p.nodes, (n) =>
        (n.machine === machineName && ((normSid && sessionIdsMatch(n.sessionId, normSid)) || n.sessionId === sessionId))
        || n.id === sessionId, p.updatedAt);
      if (node) hits.push({ project: p, node });
    }
    if (!hits.length) return null;
    if (hits.length > 1) {
      hits.sort((a, b) => ((b.node.updatedAt || b.project.updatedAt || 0) - (a.node.updatedAt || a.project.updatedAt || 0)));
    }
    return hits[0];
  }

  function findProjectNode(projectId, nodeId) {
    if (projectId) {
      const proj = data.projects.find((x) => x.id === projectId);
      if (!proj) return { proj: null, node: null };
      const node = (proj.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId) || null;
      return { proj, node };
    }
    if (nodeId) {
      for (const p of data.projects) {
        const node = (p.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId);
        if (node) return { proj: p, node };
      }
    }
    return { proj: null, node: null };
  }

  function knownSessionMeta(machineName, sid) {
    if (!machineName || !sid) return { model: '', api: '' };
    const machines = ctx.machines;
    const m = machines && typeof machines.get === 'function' ? machines.get(machineName) : null;
    const live = m && m.sessions && typeof m.sessions.get === 'function' ? m.sessions.get(sid) : null;
    const store = ctx.store;
    const saved = store && typeof store.sessions === 'function' ? (store.sessions()[machineName] || []).find((x) => x && x.id === sid) : null;
    const model = sessionModelString((live && live.model) || (saved && saved.model), sid);
    const api = cleanStr((live && live.api) || (saved && saved.api) || '', 40);
    return { model, api };
  }

  // Best-known start time of a session: live scanner t0 first, then the first stored record. 0 = unknown.
  function sessionStartOf(machineName, sid) {
    if (!machineName || !sid) return 0;
    const machines = ctx.machines;
    const m = machines && typeof machines.get === 'function' ? machines.get(machineName) : null;
    const live = m && m.sessions && typeof m.sessions.get === 'function' ? m.sessions.get(sid) : null;
    if (live && Number(live.t0) > 0) return Number(live.t0);
    const store = ctx.store;
    const saved = store && typeof store.sessions === 'function' ? (store.sessions()[machineName] || []).find((x) => x && x.id === sid) : null;
    return saved && Number(saved.first) > 0 ? Number(saved.first) : 0;
  }

  // Late auto-binding must never attach a session of another harness, nor a session that already
  // existed well before the node was created (e.g. a days-old agy session reusing the nodeId).
  function autoBindRejectReason(node, cleanSid, targetMachine) {
    const nodeTool = String(node.tool || '').toLowerCase();
    if (nodeTool && inferToolFromSessionId(cleanSid) !== nodeTool) return 'tool_mismatch';
    const createdAt = Number(node.createdAt) || 0;
    const startedAt = sessionStartOf(targetMachine, cleanSid);
    if (createdAt > 0 && startedAt > 0 && startedAt < createdAt - 15e3) return 'stale_session';
    return '';
  }

  function maybeBindNodeSession(matchedProj, node, rawSessionId, rawMachine) {
    if (!matchedProj || !node || node.sessionId) return;
    const cleanMach = cleanStr(rawMachine, 60);
    if (cleanMach && node.machine && cleanMach !== node.machine) return;
    const targetMachine = node.machine || cleanMach;
    const cleanSid = normSidFor(rawSessionId, targetMachine);
    if (!cleanSid) return;
    if (cleanSid === node.id || cleanSid === node.alias) return;
    if (autoBindRejectReason(node, cleanSid, targetMachine)) return;
    const alreadyUsed = data.projects.some((p) => p && p.status !== 'completed' &&
      (p.nodes || []).some((n) => n !== node && !n.archived && (!targetMachine || n.machine === targetMachine) && sessionIdsMatch(n.sessionId, cleanSid))
    );
    if (alreadyUsed) return;
    node.sessionId = cleanSid;
    if (!node.machine && cleanMach) node.machine = cleanMach;
    const meta = knownSessionMeta(targetMachine, cleanSid);
    if (!node.model && meta.model) node.model = meta.model;
    if (!node.api && meta.api) node.api = meta.api;
    node.updatedAt = Date.now();
    if (ctx.pendingSpawns) {
      for (const [spKey, arr] of ctx.pendingSpawns.entries()) {
        const filtered = arr.filter((w) => w.nodeId !== node.id);
        if (filtered.length !== arr.length) {
          if (filtered.length) ctx.pendingSpawns.set(spKey, filtered);
          else ctx.pendingSpawns.delete(spKey);
        }
      }
    }
    syncMarksGroup(matchedProj);
    save();
  }

  function bindConflictMessage(bindRes, proj, rawSid = '') {
    if (!bindRes) return '';
    const sid = shortSidLabel(rawSid || bindRes.sessionId || '');
    if (bindRes.conflict) {
      return `Master 补绑失败：会话 ${sid} 已绑定在其他活跃项目（${bindRes.conflictProjectId}），不能同时作为本项目（${proj.id}）的 Master；请核对 projectId，或先结束原项目。`;
    }
    if (bindRes.existingMaster) {
      return `Master 补绑失败：项目 ${proj.id} 已有绑定的 Master（${bindRes.existingMaster.alias || bindRes.existingMaster.id}），会话 ${sid} 未登记；请核对 projectId 或改用原 Master 会话。`;
    }
    if (bindRes.slotMismatch) {
      return `Master 补绑失败：项目 ${proj.id} 的 Master 空槽位已带工作目录或正在启动，会话 ${sid} 的机器/目录不匹配，已阻止抢占；请从该槽位目录发起，或显式携带槽位 nodeId。`;
    }
    return '';
  }

  // Explicitly bind or backfill the Master node's sessionId when the caller provides a valid sessionId.
  // Never guesses a session when sessionId is omitted; never overwrites an already-bound active Master.
  function ensureMasterSessionBind(proj, { machine = '', sessionId = '', callerCwd = '', callerNodeId = '' } = {}) {
    if (!proj) return { bound: false, node: null, sessionId: '' };
    const cleanMach = cleanStr(machine, 60);
    const normSid = normSidFor(sessionId, cleanMach);
    if (!normSid) return { bound: false, node: null, sessionId: '' };

    if (callerNodeId) {
      const explicitNode = (proj.nodes || []).find((n) => n.id === callerNodeId || n.alias === callerNodeId);
      if (explicitNode && explicitNode.role !== 'master') {
        return { bound: false, node: explicitNode, sessionId: normSid };
      }
    }

    // If this session is already bound to any node in this project, do not hijack it.
    const existingSame = (proj.nodes || []).find((n) =>
      (!cleanMach || !n.machine || n.machine === cleanMach) && sessionIdsMatch(n.sessionId, normSid)
    );
    if (existingSame) return { bound: false, node: existingSame, sessionId: existingSame.sessionId };

    // A session already owning a live node in another active project must not be rebound here.
    // Completed projects are ignored so the same session can start a brand new project afterwards.
    const crossOwner = findActiveSessionOwner(cleanMach, normSid, proj.id);
    if (crossOwner) {
      return { bound: false, node: null, conflict: true, conflictProjectId: crossOwner.project.id, sessionId: normSid };
    }

    // Cowork projects are flat peer rooms with no Master: any non-conflicting session joins as a peer.
    if (proj.mode === 'cowork') {
      if (!cleanMach) return { bound: false, node: null, sessionId: normSid };
      const meta = knownSessionMeta(cleanMach, normSid);
      const cwdBase = cleanStr(String(callerCwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop(), 40);
      const pr = upsertNode(proj.id, {
        machine: cleanMach,
        sessionId: normSid,
        role: 'peer',
        spawned: false,
        alias: cwdBase || cleanMach || '搭档',
        cwd: callerCwd || '',
        ...(meta.model ? { model: meta.model } : {}),
        ...(meta.api ? { api: meta.api } : {}),
      });
      if (!pr.ok) return { bound: false, node: null, sessionId: normSid };
      return { bound: true, node: pr.node, sessionId: normSid };
    }

    const activeMaster = (proj.nodes || []).find((n) => !n.archived && n.role === 'master') || null;
    if (activeMaster && activeMaster.sessionId) {
      if (sessionIdsMatch(activeMaster.sessionId, normSid)) {
        return { bound: false, node: activeMaster, sessionId: activeMaster.sessionId };
      }
      // Never hand another session's Master back as if it were the caller.
      return { bound: false, node: null, existingMaster: activeMaster, sessionId: normSid };
    }

    if (activeMaster && !activeMaster.sessionId) {
      // Empty Master slot: an unrelated session must not grab a slot that already has a cwd or a
      // pending spawn. Only the slot's own real nodeId may self-bind, or a caller from the same
      // machine whose directory is *inside* the slot's cwd (a parent directory is not inside it).
      const explicitSlotOwner = Boolean(callerNodeId && callerNodeId === activeMaster.id);
      if (!explicitSlotOwner) {
        const slotHasCwd = Boolean(activeMaster.cwd);
        const slotPending = hasPendingSpawnForNode(activeMaster);
        if (slotHasCwd || slotPending) {
          const machOk = !activeMaster.machine || activeMaster.machine === cleanMach;
          const cwdOk = Boolean(slotHasCwd && callerCwd && isSubPath(activeMaster.cwd, callerCwd));
          if (!machOk || !cwdOk) {
            return { bound: false, node: null, slotMismatch: true, sessionId: normSid };
          }
        }
      }
      activeMaster.sessionId = normSid;
      if (!activeMaster.machine && cleanMach) activeMaster.machine = cleanMach;
      activeMaster.tool = inferToolFromSessionId(normSid);
      const meta = knownSessionMeta(activeMaster.machine || cleanMach, normSid);
      if (meta.model) activeMaster.model = meta.model;
      if (meta.api) activeMaster.api = meta.api;
      if (!activeMaster.cwd && callerCwd) activeMaster.cwd = cleanStr(callerCwd, 500);
      activeMaster.updatedAt = Date.now();
      syncMarksGroup(proj);
      save();
      return { bound: true, node: activeMaster, sessionId: normSid };
    }

    if (!cleanMach) return { bound: false, node: null, sessionId: normSid };
    const meta = knownSessionMeta(cleanMach, normSid);
    const mr = upsertNode(proj.id, {
      machine: cleanMach,
      sessionId: normSid,
      role: 'master',
      alias: '主控会话',
      cwd: callerCwd || '',
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.api ? { api: meta.api } : {}),
    });
    if (!mr.ok) return { bound: false, node: null, sessionId: normSid };
    return { bound: true, node: mr.node, sessionId: normSid };
  }

  function resolveCaller({ projectId, nodeId, machine, sessionId, callerCwd, readOnly } = {}) {
    if (projectId === 'parent') {
      const source = sessionId && machine ? findBySession(machine, normSidFor(sessionId, machine))
        : resolveCaller({ nodeId, machine, sessionId, callerCwd, readOnly: true });
      if (!source || !source.node || (nodeId && source.node.id !== nodeId && source.node.alias !== nodeId)) {
        return { project: null, node: null };
      }
      const parent = source.project && parentOf(source.project);
      return parent ? { project: parent, node: null, sourceProject: source.project, sourceNode: source.node, isCrossProject: true }
        : { project: null, node: null };
    }
    const proj = projectId ? data.projects.find((x) => x.id === projectId) || null : null;
    if (projectId && !proj) return { project: null, node: null };
    const normSid = normSidFor(sessionId, machine);

    if (proj && nodeId) {
      const byId = (proj.nodes || []).find((n) => n.id === nodeId) || null;
      const node = byId || (proj.nodes || []).find((n) => n.alias === nodeId) || null;
      if (node) {
        // A generic alias (e.g. two Masters both named `master`) must not re-home a session that
        // already belongs to another active project. When the caller explicitly targets a nodeId
        // in `proj` whose bound sessionId already matches `normSid`, trust this project's own node.
        if (normSid) {
          const ownMatched = Boolean(byId && byId.sessionId && sessionIdsMatch(byId.sessionId, normSid));
          const owner = ownMatched ? null : findActiveSessionOwner(machine, normSid, proj.id);
          if (owner) {
            return {
              project: proj,
              node: null,
              sourceProject: owner.project,
              sourceNode: owner.node,
              isCrossProject: true,
            };
          }
          if (node.sessionId && !sessionIdsMatch(node.sessionId, normSid)) {
            return { project: proj, node: null };
          }
          // An alias cannot claim an empty Master slot: callers that support late binding
          // must go through ensureMasterSessionBind and its machine/cwd checks.
          if (!byId && node.role === 'master' && !node.sessionId) {
            return { project: proj, node: null };
          }
        }
        // Read-only callers (e.g. decision `list`) must never late-bind a session or save.
        if (!readOnly) maybeBindNodeSession(proj, node, normSid || sessionId, machine);
        return { project: proj, node };
      }
      // Explicit nodeId that lives in another active project: treat as cross-project, do not re-home it.
      const nodeOwner = findActiveNodeOwner(nodeId, proj.id);
      if (nodeOwner) {
        return {
          project: proj,
          node: null,
          sourceProject: nodeOwner.project,
          sourceNode: nodeOwner.node,
          isCrossProject: true,
        };
      }
    }

    if (!projectId && nodeId) {
      for (const p of data.projects) {
        const node = (p.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId);
        if (node) {
          if (!readOnly) maybeBindNodeSession(p, node, normSid || sessionId, machine);
          return { project: p, node };
        }
      }
    }

    if (machine && (normSid || sessionId)) {
      const matchSid = normSid || sessionId;
      if (proj) {
        const node = (proj.nodes || []).find((n) =>
          (n.machine === machine && (sessionIdsMatch(n.sessionId, matchSid) || n.sessionId === sessionId))
          || n.id === sessionId || n.alias === sessionId
        ) || null;
        if (node) return { project: proj, node };

        // Caller is not part of the explicitly requested project. Resolve its real (active) ownership
        // so call sites can tell a cross-project attempt apart from a plain unbound session.
        const ownership = findActiveSessionOwner(machine, matchSid, proj.id);
        if (ownership && ownership.project && ownership.project.id !== proj.id) {
          return {
            project: proj,
            node: null,
            sourceProject: ownership.project,
            sourceNode: ownership.node,
            isCrossProject: true,
          };
        }
      } else {
        const found = findBySession(machine, matchSid);
        if (found) return found;
      }
    }

    // Only fall back to callerCwd matching when the caller did NOT provide an explicit sessionId;
    // otherwise an unbound Master calling from the same cwd as a Worker would be misidentified as that Worker.
    if (machine && callerCwd && !normSid) {
      const normCaller = normFolderPath(callerCwd);
      const searchProjs = proj ? [proj] : data.projects.filter((p) => p && p.status !== 'completed');
      const candidates = [];
      for (const p of searchProjs) {
        for (const n of p.nodes || []) {
          if (n.machine !== machine) continue;
          // A Master without a recorded cwd is never a cwd match (anonymous, session-less callers must
          // not resolve it, even from inside the project fence) — the spec requires nodeId=null here.
          const cwdMatch = n.cwd
            ? (normFolderPath(n.cwd) === normCaller || isSubPath(n.cwd, callerCwd))
            : false;
          if (cwdMatch) {
            candidates.push({ project: p, node: n });
          }
        }
      }
      if (candidates.length) {
        candidates.sort((a, b) => {
          const aMaster = a.node.role === 'master' ? 1 : 0;
          const bMaster = b.node.role === 'master' ? 1 : 0;
          if (bMaster !== aMaster) return bMaster - aMaster;
          const aExact = normFolderPath(a.node.cwd) === normCaller ? 1 : 0;
          const bExact = normFolderPath(b.node.cwd) === normCaller ? 1 : 0;
          if (bExact !== aExact) return bExact - aExact;
          const aRun = a.node.reviewStatus === 'running' ? 1 : 0;
          const bRun = b.node.reviewStatus === 'running' ? 1 : 0;
          if (bRun !== aRun) return bRun - aRun;
          return (b.node.updatedAt || 0) - (a.node.updatedAt || 0);
        });
        return candidates[0];
      }
    }

    return { project: proj, node: null };
  }

  return { unboundMasterWarning, findBySession, findProjectNode, bindConflictMessage, ensureMasterSessionBind, resolveCaller };
}

module.exports = { createTopologyIdentity };
