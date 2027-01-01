// AmeMesh topology T1 projects: tracks, parent/mission links, project enrichment & CRUD,
// workspace security fence, node and edge CRUD.
'use strict';
const { normalizeRoleAlias, EDGE_TYPES } = require('../../mesh-repair');
const { recordHistoricalBoundaries } = require('../git-baseline-sync');
const { releaseHeldForProjects } = require('../held-events');
const { normalizeEffort } = require('../../../../app/cli-effort');
const {
  MAX_PROJECTS,
  MAX_NODES,
  MAX_EDGES,
  TOOLS,
  cleanStr,
  normalizeStrArray,
  idGen,
  normFolderPath,
  isSubPath,
  inferToolFromSessionId,
  normalizeSessionId,
  sessionIdsMatch,
  pausedBy,
} = require('../helpers');

function createTopologyProjects(ctx, { syncMarksGroup, liveSessionOf }) {
  const {
    data,
    machines,
    store,
    fsCatalog,
    board,
    knownRoles,
    save,
  } = ctx;

  function normalizeTrackId(raw) {
    const s = cleanStr(raw, 32).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return s || 'main';
  }

  function normalizeTracks(proj) {
    const rawTracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    const rawTasks = Array.isArray(proj.tasks) ? proj.tasks : [];
    if (proj.mode === 'cowork' && !rawTracks.length && !rawTasks.length) return [];
    const nodes = proj.nodes || [];
    const masterNode = nodes.find((n) => n.role === 'master') || null;
    const byId = new Map();
    for (let i = 0; i < rawTracks.length; i++) {
      const tr = rawTracks[i];
      if (!tr || typeof tr !== 'object') continue;
      const id = normalizeTrackId(tr.id || tr.name);
      if (byId.has(id)) continue;
      const visual = Boolean(tr.visual) && id !== 'main'; // a visual-only branch lane (mesh/swarm/lanes.js): no channel, no lead
      byId.set(id, {
        id,
        name: cleanStr(tr.name, 48) || (id === 'main' ? '主线' : id),
        leadNodeId: visual ? '' : (cleanStr(tr.leadNodeId, 60) || (id === 'main' && masterNode ? masterNode.id : '')),
        channel: visual ? 'main' : (cleanStr(tr.channel, 40) || id),
        ...(cleanStr(tr.summary, 160) ? { summary: cleanStr(tr.summary, 160) } : {}),
        desc: cleanStr(tr.desc, 4000),
        order: Number.isFinite(tr.order) ? tr.order : (id === 'main' ? 0 : i + 1),
        createdAt: tr.createdAt || proj.createdAt || Date.now(),
        ...(visual ? {
          visual,
          parentTrackId: cleanStr(tr.parentTrackId, 32) || 'main',
          ...(typeof tr.planned === 'boolean' ? { planned: tr.planned } : {}),
          ...(tr.createdByUser === true ? { createdByUser: true } : {}),
          ...(typeof tr.manualDone === 'boolean' ? { manualDone: tr.manualDone } : {}),
          origin: tr.origin || null,
          docs: Array.isArray(tr.docs) ? tr.docs : [],
        } : {}),
      });
    }
    if (!byId.has('main')) {
      byId.set('main', {
        id: 'main',
        name: '主线',
        leadNodeId: masterNode ? masterNode.id : '',
        channel: 'main',
        desc: '项目主控推进主线',
        order: 0,
        createdAt: proj.createdAt || Date.now(),
      });
    }
    for (const t of proj.tasks || []) {
      const tid = normalizeTrackId(t && t.track);
      if (!byId.has(tid)) {
        byId.set(tid, {
          id: tid,
          name: tid === 'main' ? '主线' : tid,
          leadNodeId: '',
          channel: tid,
          desc: '',
          order: byId.size,
          createdAt: (t && t.createdAt) || Date.now(),
        });
      }
    }
    return [...byId.values()].sort((a, b) => {
      if (a.id === 'main') return -1;
      if (b.id === 'main') return 1;
      return (a.order - b.order) || (a.createdAt - b.createdAt);
    });
  }

  function parentOf(proj) {
    if (!proj || !proj.parentId) return null;
    const p = data.projects.find((x) => x.id === proj.parentId && x.id !== proj.id) || null;
    if (!p) return null;
    // Always resolve to top-level root project to enforce a clean 2-level hierarchy (Root -> Mission)
    if (p.parentId) {
      const root = data.projects.find((x) => x.id === p.parentId && x.id !== proj.id);
      if (root) return root;
    }
    return p;
  }

  function getMissionProxies(parentProj) {
    if (!parentProj || parentProj.independentMissions) return [];
    return data.projects.filter((p) => p.parentId === parentProj.id && p.status !== 'completed').flatMap((p) => {
      const master = (p.nodes || []).find((n) => n.role === 'master' && !n.archived);
      return master ? [{ id: p.id, alias: p.mentionAlias || '', role: 'mission_proxy', wakeMode: 'mentions',
        missionId: p.id, missionName: p.name, targetProject: p, targetNode: master }] : [];
    });
  }

  function normalizeParentId(rawParentId, selfId = '') {
    const pid = cleanStr(rawParentId, 60);
    if (!pid || pid === selfId) return '';
    const target = data.projects.find((x) => x.id === pid);
    if (!target) return '';
    if (target.parentId && target.parentId !== selfId) {
      const root = data.projects.find((x) => x.id === target.parentId);
      if (root) return root.id;
    }
    return target.id;
  }

  function inferParentProject(machineName, folderPath) {
    if (!machineName || !folderPath) return null;
    let best = null;
    for (const p of data.projects) {
      if (!p || p.parentId || p.status === 'completed') continue;
      for (const w of p.workspaces || []) {
        if (!w || w.machine !== machineName || !w.path) continue;
        if (isSubPath(w.path, folderPath)) {
          const score = normFolderPath(w.path).length;
          if (!best || score > best.score) {
            best = { parent: p, workspace: w, score };
          }
        }
      }
    }
    return best;
  }

  function enrichWorkspaceList(list, inherited = false) {
    return (list || []).map((w) => {
      const cat = fsCatalog ? fsCatalog.get(w.machine, w.path) : null;
      return {
        ...w,
        ...(inherited ? { inherited: true } : {}),
        tag: (cat && cat.tag) || w.tag || '',
        tagLabel: (cat && fsCatalog.TAG_LABELS && fsCatalog.TAG_LABELS[cat.tag]) || (cat && cat.tag) || w.tag || '',
        userNote: (cat && cat.userNote) || '',
        aiNote: (cat && cat.aiNote) || '',
        snapshot: (cat && cat.snapshot) || null,
      };
    });
  }

  function enrichProject(proj) {
    const parent = parentOf(proj);
    const ownWorkspaces = enrichWorkspaceList(proj.workspaces || [], false);
    const inheritedWorkspaces = Boolean(parent && !ownWorkspaces.length && Array.isArray(parent.workspaces) && parent.workspaces.length);
    const effectiveWorkspaces = ownWorkspaces.length
      ? ownWorkspaces
      : (parent ? enrichWorkspaceList(parent.workspaces || [], true) : []);
    const workspaces = effectiveWorkspaces;
    const nodes = (proj.nodes || []).map((n) => {
      const live = liveSessionOf(n.machine, n.sessionId);
      const liveMod = n.tool !== 'claude' && live && live.online && live.model ? live.model : '';
      if (liveMod && n.model !== liveMod) n.model = liveMod;
      return {
        ...n,
        key: n.sessionId ? `${n.machine}|${n.sessionId}` : '',
        liveState: live ? live.state : (n.sessionId ? 'offline' : 'spawning'),
        asking: live ? live.asking : false,
        replyWaiting: live ? Boolean(live.replyWaiting) : false,
        bgWaiting: Boolean(live && (live.bgWaiting || (Array.isArray(live.agents) && live.agents.some((a) => a && a.state === 'run')))),
        label: (live && live.label) || n.alias || n.id,
        model: liveMod || n.model || (live && live.model) || '',
        lastAct: (live && live.lastAct) || n.lastAct || '',
        last: (live && live.last) || n.updatedAt || proj.createdAt,
      };
    });
    return {
      ...proj,
      mode: proj.mode === 'cowork' ? 'cowork' : 'team',
      parentId: parent ? parent.id : '',
      parentName: parent ? parent.name : '',
      independentMissions: Boolean(!parent && proj.independentMissions),
      parentIndependentMode: Boolean(parent && parent.independentMissions),
      strictMaster: typeof proj.strictMaster === 'boolean' ? proj.strictMaster : (proj.mode === 'cowork' ? false : Boolean(parent)),
      memoryOwnerId: parent ? parent.id : proj.id,
      memoryOwnerName: parent ? parent.name : proj.name,
      inheritedWorkspaces,
      ownWorkspacesCount: ownWorkspaces.length,
      status: proj.status || (proj.watchdogPaused ? 'paused' : 'active'),
      workspaces,
      nodes,
      tracks: normalizeTracks(proj),
      tasks: proj.tasks || [],
      decisions: proj.decisions || [],
      openDecisionCount: (proj.decisions || []).filter((d) => d && d.status === 'open').length,
      channels: board.getChannels(proj.id),
      boardSeq: board.latestSeq(proj.id),
      triggers: proj.triggers || [],
      events: (proj.events || []).slice(-50),
    };
  }

  function listProjects() {
    return data.projects.map(enrichProject);
  }

  function getProject(id) {
    const p = data.projects.find((x) => x.id === id);
    return p ? enrichProject(p) : null;
  }

  function normSidFor(rawSid, machineName = '') {
    return normalizeSessionId(rawSid, { machine: machineName, machines, store });
  }

  function saveProject(d) {
    const name = cleanStr(d.name, 60);
    let proj = d.id ? data.projects.find((x) => x.id === d.id) : null;
    let adoptedChange = null;
    let independentChange = null;
    if (!proj) {
      if (!name) return { ok: false, msg: '项目名称不能为空' };
      if (data.projects.length >= MAX_PROJECTS) return { ok: false, msg: '项目数量已达上限' };
      const normParentId = normalizeParentId(d.parentId, '');
      const projMode = d.mode === 'cowork' ? 'cowork' : 'team';
      proj = {
        id: idGen('proj'),
        name,
        mode: projMode,
        desc: cleanStr(d.desc, 500),
        parentId: normParentId,
        mentionAlias: cleanStr(d.mentionAlias, 60).replace(/\s+/g, ''),
        maxSiblingRounds: Number.isInteger(d.maxSiblingRounds) && d.maxSiblingRounds > 0 ? Math.min(40, Math.max(1, d.maxSiblingRounds)) : 6,
        autoAcceptMission: d.autoAcceptMission === true,
        independentMissions: !normParentId && d.independentMissions === true,
        strictMaster: typeof d.strictMaster === 'boolean' ? d.strictMaster : (projMode === 'cowork' ? false : Boolean(normParentId)),
        siblingRoundState: {},
        lastParentReport: null,
        groupId: '',
        status: d.watchdogPaused ? 'paused' : 'active',
        autoResumeMaster: d.autoResumeMaster !== false,
        watchdogPaused: !!d.watchdogPaused,
        watchdogPausedAt: d.watchdogPaused ? Date.now() : 0,
        watchdogPauseReason: d.watchdogPaused ? cleanStr(d.watchdogPauseReason, 200) : '',
        completedAt: 0,
        completedSummary: '',
        retroProfile: null,
        totalRejects: 0,
        workspaces: [],
        workspacesLocked: !!d.workspacesLocked,
        nodes: [],
        edges: [],
        tracks: [],
        tasks: [],
        decisions: [],
        transfers: [],
        triggers: [],
        events: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      data.projects.unshift(proj);
    } else {
      if (!Array.isArray(proj.tracks)) proj.tracks = [];
      if (!Array.isArray(proj.tasks)) proj.tasks = [];
      if (!Array.isArray(proj.decisions)) proj.decisions = [];
      if (name) proj.name = name;
      if (d.mode === 'cowork' || d.mode === 'team') {
        proj.mode = d.mode;
        if (d.mode === 'cowork' && typeof d.strictMaster !== 'boolean') proj.strictMaster = false;
      }
      if (typeof d.desc === 'string') proj.desc = cleanStr(d.desc, 500);
      if (typeof d.mentionAlias === 'string') proj.mentionAlias = cleanStr(d.mentionAlias, 60).replace(/\s+/g, '');
      if (Number.isInteger(d.maxSiblingRounds) && d.maxSiblingRounds > 0) proj.maxSiblingRounds = Math.min(40, Math.max(1, d.maxSiblingRounds));
      if (typeof d.autoAcceptMission === 'boolean') proj.autoAcceptMission = d.autoAcceptMission;
      if (typeof d.parentId === 'string') {
        const prevParentId = proj.parentId || '';
        const nextParent = normalizeParentId(d.parentId, proj.id);
        // Prevent making a project with existing child missions into a child itself
        const hasChildren = data.projects.some((x) => x.id !== proj.id && x.parentId === proj.id);
        if (!nextParent || !hasChildren) {
          proj.parentId = nextParent;
          if (nextParent) proj.independentMissions = false;
          if (nextParent && nextParent !== prevParentId) {
            if (typeof d.strictMaster !== 'boolean' && proj.mode !== 'cowork') proj.strictMaster = true;
            adoptedChange = { prevParentId };
          }
        }
      }
      if (typeof d.strictMaster === 'boolean') {
        proj.strictMaster = d.strictMaster;
      }
      if (!proj.parentId && typeof d.independentMissions === 'boolean') {
        const prevIndep = Boolean(proj.independentMissions);
        proj.independentMissions = d.independentMissions;
        if (proj.independentMissions !== prevIndep) {
          independentChange = { independent: proj.independentMissions };
        }
      }
      if (typeof d.autoResumeMaster === 'boolean') proj.autoResumeMaster = d.autoResumeMaster;
      if (typeof d.workspacesLocked === 'boolean') proj.workspacesLocked = d.workspacesLocked;
      if (typeof d.watchdogPaused === 'boolean' && d.watchdogPaused !== !!proj.watchdogPaused) {
        if (ctx.watchdog && typeof ctx.watchdog.setProjectPaused === 'function') {
          ctx.watchdog.setProjectPaused(proj.id, d.watchdogPaused, {
            reason: typeof d.watchdogPauseReason === 'string' ? d.watchdogPauseReason : '',
            by: 'ui',
          });
        } else {
          proj.watchdogPaused = d.watchdogPaused;
          proj.watchdogPausedAt = d.watchdogPaused ? Date.now() : 0;
          proj.watchdogPauseReason = d.watchdogPaused ? cleanStr(d.watchdogPauseReason, 200) : '';
        }
      }
      proj.updatedAt = Date.now();
    }
    if (Array.isArray(d.workspaces)) {
      proj.workspaces = d.workspaces
        .filter((w) => w && typeof w.machine === 'string' && typeof w.path === 'string' && w.machine && w.path)
        .slice(0, 40)
        .map((w) => ({
          machine: cleanStr(w.machine, 60),
          path: cleanStr(w.path, 500),
          mode: w.mode === 'ro' ? 'ro' : 'rw',
          tag: cleanStr(w.tag, 40),
        }));
    }
    syncMarksGroup(proj);
    save();
    if (adoptedChange && ctx.federation && typeof ctx.federation.onAdopted === 'function') {
      ctx.federation.onAdopted(proj, adoptedChange);
    }
    if (independentChange && ctx.federation && typeof ctx.federation.onIndependentModeChanged === 'function') {
      ctx.federation.onIndependentModeChanged(proj, independentChange);
    }
    if (ctx.federation && typeof ctx.federation.syncMasterGuard === 'function') {
      ctx.federation.syncMasterGuard();
    }
    return { ok: true, project: enrichProject(proj) };
  }

  function buildRetroProfile(proj, summary = '') {
    const nodes = proj.nodes || [];
    const tasks = proj.tasks || [];
    const events = proj.events || [];
    const tracks = (proj.tracks || []).filter((t) => t && t.id && t.id !== 'main');
    const roleCounts = {};
    for (const n of nodes) {
      const r = (n && n.role) || 'worker';
      roleCounts[r] = (roleCounts[r] || 0) + 1;
    }
    const nonMasterCount = nodes.filter((n) => n && n.role !== 'master').length;
    const hasVerifier = (roleCounts.verifier || 0) > 0;
    const hasBlockedByChain = tasks.some((t) => t && Array.isArray(t.blockedBy) && t.blockedBy.length > 0);
    const triggerEventCount = events.filter((e) => e && (e.source === 'run' || e.source === 'folder')).length;
    const rejectCount = Number(proj.totalRejects || 0) || events.filter((e) => e && (e.kind === 'ITERATIVE_REJECT' || e.kind === 'ITERATIVE_CIRCUIT_BREAK')).length;
    const completedAt = Date.now();
    const durationMin = proj.createdAt ? Math.max(1, Math.round((completedAt - proj.createdAt) / 60e3)) : 0;

    let topologyPattern = '单兵/轻任务';
    if (tracks.length > 0) {
      topologyPattern = '层级子泳道协同';
    } else if (hasBlockedByChain && triggerEventCount > 0) {
      topologyPattern = '科研/外部触发流水线';
    } else if (hasBlockedByChain) {
      topologyPattern = '顺序流水线接力';
    } else if (nonMasterCount >= 2 && hasVerifier) {
      topologyPattern = '主控并行 + 验收闭环';
    } else if (nonMasterCount >= 2) {
      topologyPattern = '主控并行协同';
    } else if (nonMasterCount === 1 && hasVerifier) {
      topologyPattern = '双人生成-验收闭环';
    } else if (nonMasterCount === 1) {
      topologyPattern = '主控 + 单执行节点';
    }

    return {
      topologyPattern,
      nodeCount: nodes.length,
      roleCounts,
      taskCount: tasks.length,
      doneTaskCount: tasks.filter((t) => t && t.status === 'done').length,
      trackCount: tracks.length,
      rejectCount,
      triggerCount: (proj.triggers || []).length,
      triggerEventCount,
      durationMin,
      summary: cleanStr(summary, 1000),
      completedAt,
    };
  }

  function releaseHeld() {
    releaseHeldForProjects(ctx);
  }

  function setProjectStatus(projectId, nextStatus, opts = {}) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    const status = String(nextStatus || '').trim().toLowerCase();
    if (!['active', 'paused', 'completed'].includes(status)) {
      return { ok: false, msg: '无效的项目状态（仅支持 active / paused / completed）' };
    }
    const curStatus = proj.status || (proj.watchdogPaused ? 'paused' : 'active');
    const summary = cleanStr(opts.summary || opts.reason || '', 1000);
    const by = cleanStr(opts.by || '', 60);

    if (status === 'paused') {
      if (curStatus === 'completed') return { ok: false, msg: '项目已结项，无需暂停' };
      // A hard pause (see pausedBy): watchdog off, and every automatic wake, delivery, spawn and handoff held.
      proj.paused = true;
      proj.pausedAt = Date.now();
      proj.pauseReason = summary;
      if (ctx.watchdog && typeof ctx.watchdog.setProjectPaused === 'function') {
        const r = ctx.watchdog.setProjectPaused(proj.id, true, { reason: summary, by, project: true });
        proj.status = 'paused';
        save();
        return { ...r, status: 'paused', paused: true, project: enrichProject(proj), msg: `已暂停项目「${proj.name}」` };
      }
      proj.status = 'paused';
      proj.watchdogPaused = true;
      proj.watchdogPausedAt = Date.now();
      proj.watchdogPauseReason = summary;
      proj.updatedAt = Date.now();
      save();
      return { ok: true, projectId: proj.id, status: 'paused', project: enrichProject(proj), msg: `已暂停项目「${proj.name}」` };
    }

    if (status === 'active') {
      // Only the user (Web UI) lifts a user pause; a Master's project_reopen must not.
      const wasHeld = proj.paused === true && curStatus !== 'completed';
      if (wasHeld && by !== 'ui') return { ok: false, paused: true, msg: '项目已被用户暂停，只能由用户在项目管理中恢复项目' };
      const wasCompleted = curStatus === 'completed';
      proj.paused = false;
      proj.pausedAt = 0;
      proj.pauseReason = '';
      proj.status = 'active';
      proj.completedAt = 0;
      if (ctx.watchdog && typeof ctx.watchdog.setProjectPaused === 'function' && proj.watchdogPaused) {
        ctx.watchdog.setProjectPaused(proj.id, false, { reason: summary, by, project: wasHeld });
      } else {
        proj.watchdogPaused = false;
        proj.watchdogPausedAt = 0;
        proj.watchdogPauseReason = '';
        if (ctx.watchdog && typeof ctx.watchdog.clearProjectTracking === 'function') {
          ctx.watchdog.clearProjectTracking(proj.id);
        }
        if (wasCompleted) {
          ctx.recordEvent(proj, {
            source: 'watchdog',
            kind: 'PROJECT_REOPENED',
            summary: `项目已重新打开恢复推进${summary ? `（${summary}）` : ''}`,
            payload: { by, reason: summary },
          });
        } else {
          save();
        }
      }
      proj.updatedAt = Date.now();
      save();
      if (wasHeld) releaseHeld();
      return { ok: true, projectId: proj.id, status: 'active', project: enrichProject(proj), msg: `项目「${proj.name}」已恢复为进行中${wasHeld ? '，暂存的消息开始投递' : ''}` };
    }

    // status === 'completed'
    const nowTs = Date.now();
    proj.status = 'completed';
    proj.paused = false;
    proj.watchdogPaused = false;
    proj.watchdogPausedAt = 0;
    proj.watchdogPauseReason = '';
    proj.completedAt = nowTs;
    proj.completedSummary = summary;
    proj.updatedAt = nowTs;

    let clearedAlerts = 0;
    for (const n of proj.nodes || []) {
      if (n && n.watchdogAlert) {
        n.watchdogAlert = null;
        clearedAlerts += 1;
      }
      if (n && n.machine && n.sessionId && ctx.marks && typeof ctx.marks.set === 'function') {
        try { ctx.marks.set({ key: `${n.machine}|${n.sessionId}`, pinned: false }); } catch {}
      }
    }
    if (ctx.watchdog && typeof ctx.watchdog.clearProjectTracking === 'function') {
      ctx.watchdog.clearProjectTracking(proj.id);
    }

    proj.retroProfile = buildRetroProfile(proj, summary);
    if (curStatus !== 'completed' && ctx.federation) ctx.federation.onCompleted(proj, summary);
    ctx.recordEvent(proj, {
      source: 'watchdog',
      kind: 'PROJECT_COMPLETED',
      summary: `项目已结项归档（${proj.retroProfile.topologyPattern}，${proj.retroProfile.nodeCount} 节点，${proj.retroProfile.doneTaskCount}/${proj.retroProfile.taskCount} 任务完成）${summary ? `：${summary}` : ''}`,
      payload: { by, clearedAlerts, retroProfile: proj.retroProfile },
    });

    const parent = parentOf(proj);
    if (curStatus !== 'completed' && opts.notifyParent !== false && parent && !parent.independentMissions
      && (parent.nodes || []).some((n) => n.role === 'master' && !n.archived && n.sessionId)
      && typeof ctx.postBoard === 'function') {
      const artifacts = (proj.nodes || []).flatMap((n) => n.artifacts || []).slice(0, 5);
      const ref = proj.lastParentReport && proj.lastParentReport.seq ? `（前期阶段汇报见 #${proj.lastParentReport.seq}）` : '';
      const text = `@master 子局「${proj.name}」已结项：${summary.split(/[。\n]/)[0]}；任务 ${proj.retroProfile.doneTaskCount}/${proj.retroProfile.taskCount}${artifacts.length ? `；产物 ${artifacts.join('、')}` : ''}${ref}`;
      Promise.resolve(ctx.postBoard({ projectId: parent.id, kind: 'report', text, artifacts })).catch(() => {});
    }

    if (typeof ctx.onProjectArchived === 'function' && curStatus !== 'completed') {
      try {
        const entries = (board && typeof board.read === 'function' ? board.read(proj.id, { since: 0, limit: 200 }).entries : null) || [];
        Promise.resolve(ctx.onProjectArchived(enrichProject(proj), entries)).catch(() => {});
      } catch {}
    }

    if (ctx.federation && typeof ctx.federation.syncMasterGuard === 'function') {
      ctx.federation.syncMasterGuard();
    }

    return {
      ok: true,
      projectId: proj.id,
      status: 'completed',
      clearedAlerts,
      retroProfile: proj.retroProfile,
      project: enrichProject(proj),
      msg: `项目「${proj.name}」已结项归档${clearedAlerts > 0 ? `并清除 ${clearedAlerts} 条告警` : ''}`,
    };
  }

  function deleteProject(id) {
    const idx = data.projects.findIndex((x) => x.id === id);
    if (idx < 0) return { ok: false, msg: '找不到该项目' };
    data.projects.splice(idx, 1);
    // Detach any child missions so they become standalone rather than dangling
    for (const p of data.projects) {
      if (p.parentId === id) p.parentId = '';
    }
    board.removeProject(id);
    save();
    if (ctx.federation && typeof ctx.federation.syncMasterGuard === 'function') ctx.federation.syncMasterGuard();
    return { ok: true };
  }

  function checkWorkspaceList(wsList, projName, machineName, folderPath, needWrite = false) {
    if (!wsList || !wsList.length) return { ok: true };
    const matched = wsList.filter((w) => w.machine === machineName && isSubPath(w.path, folderPath));
    if (!matched.length) {
      return { ok: false, msg: `路径「${machineName}:${folderPath}」不在项目「${projName}」分配的允许访问文件夹范围内` };
    }
    matched.sort((a, b) => b.path.length - a.path.length);
    if (needWrite && matched[0].mode === 'ro') {
      return { ok: false, msg: `路径「${machineName}:${folderPath}」在项目「${projName}」中被设为只读（ro）` };
    }
    return { ok: true, workspace: matched[0] };
  }

  function checkWorkspaceAccess(proj, machineName, folderPath, needWrite = false) {
    // Unlocked cowork projects have no workspace fence; still honor explicit read-only (ro) entries if any.
    if (proj && proj.mode === 'cowork' && proj.workspacesLocked !== true) {
      if (needWrite && Array.isArray(proj.workspaces) && proj.workspaces.length) {
        const matched = proj.workspaces
          .filter((w) => w.machine === machineName && isSubPath(w.path, folderPath))
          .sort((a, b) => b.path.length - a.path.length);
        if (matched.length && matched[0].mode === 'ro') {
          return { ok: false, msg: `路径「${machineName}:${folderPath}」在项目「${proj.name}」中被设为只读（ro）` };
        }
      }
      return { ok: true };
    }
    // Own workspaces override parent fence (child missions inherit parent workspaces only when own list is empty).
    if (proj && Array.isArray(proj.workspaces) && proj.workspaces.length) {
      return checkWorkspaceList(proj.workspaces, proj.name, machineName, folderPath, needWrite);
    }
    const parent = parentOf(proj);
    if (parent && Array.isArray(parent.workspaces) && parent.workspaces.length) {
      const parentCheck = checkWorkspaceList(parent.workspaces, parent.name, machineName, folderPath, needWrite);
      return parentCheck.ok ? { ...parentCheck, inherited: true } : parentCheck;
    }
    return { ok: true };
  }

  function upsertNode(projectId, d) {
    let proj = projectId ? data.projects.find((x) => x.id === projectId) : null;
    if (!proj && d.projectName) {
      const r = saveProject({ name: d.projectName });
      if (!r.ok) return r;
      proj = data.projects.find((x) => x.id === r.project.id);
    }
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    if (proj.nodes.length >= MAX_NODES && !d.id) return { ok: false, msg: '项目节点数已达上限' };

    const machine = cleanStr(d.machine, 60);
    const rawSessionId = cleanStr(d.sessionId, 120);
    const sessionId = rawSessionId ? (normSidFor(rawSessionId, machine) || rawSessionId) : '';
    if (typeof d.role === 'string' && d.role.trim()) {
      const ra = normalizeRoleAlias({ role: cleanStr(d.role, 60), alias: cleanStr(d.alias, 60), knownRoles: knownRoles(), autoAlias: d.autoAlias === true });
      if (ra.fixed) d = { ...d, role: ra.role, alias: ra.alias };
    }
    let node = (d.id && proj.nodes.find((n) => n.id === d.id)) ||
      (machine && sessionId && proj.nodes.find((n) => n.machine === machine && (sessionIdsMatch(n.sessionId, sessionId) || n.sessionId === sessionId)));

    if (!node) {
      const roleVal = cleanStr(d.role, 32) || 'worker';
      const rawAlias = cleanStr(d.alias, 60);
      const inferredTool = TOOLS.includes(d.tool) ? d.tool : inferToolFromSessionId(sessionId);
      node = {
        id: cleanStr(d.id, 40) || idGen('node'),
        machine,
        sessionId,
        alias: rawAlias || (roleVal === 'master' ? 'master' : '协作节点'),
        role: roleVal,
        tool: inferredTool,
        pool: cleanStr(d.pool, 60),
        model: cleanStr(d.model, 120),
        ...(normalizeEffort(d.effort) ? { effort: normalizeEffort(d.effort) } : {}),
        pinModel: Boolean(d.pinModel),
        ...(d.api ? { api: cleanStr(d.api, 40) } : {}),
        cwd: cleanStr(d.cwd, 500),
        goal: cleanStr(d.goal, 1000),
        stopCondition: cleanStr(d.stopCondition, 1000),
        reviewStatus: 'running',
        archived: Boolean(d.archived),
        ...(typeof d.spawned === 'boolean' ? { spawned: d.spawned } : {}),
        autoResumeClosed: typeof d.autoResumeClosed === 'boolean' ? d.autoResumeClosed : roleVal !== 'discuss',
        inbox: [],
        lastReport: '',
        artifacts: [],
        lastReadSeq: 0,
        lastPostSeq: 0,
        lastMentionedSeq: 0,
        lastMentionedAt: 0,
        lastNudgedSeq: 0,
        wakeMode: d.wakeMode === 'all' ? 'all' : 'mentions',
        workspaceMode: d.workspaceMode === 'worktree' ? 'worktree' : 'inherit',
        worktreeBranch: cleanStr(d.worktreeBranch, 120),
        worktreeParentRepo: cleanStr(d.worktreeParentRepo, 500),
        worktreePath: cleanStr(d.worktreePath, 500),
        boundaries: normalizeStrArray(d.boundaries, 40, 300),
        doneWhen: normalizeStrArray(d.doneWhen, 30, 400),
        checks: normalizeStrArray(d.checks, 20, 300),
        verifierNodeId: cleanStr(d.verifierNodeId, 60),
        maxRejects: Number.isFinite(Number(d.maxRejects)) && Number(d.maxRejects) > 0 ? Math.min(20, Math.floor(Number(d.maxRejects))) : 3,
        rejectCount: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      proj.nodes.push(node);
    } else {
      if (machine) node.machine = machine;
      if (sessionId) node.sessionId = sessionId;
      if (typeof d.alias === 'string' && d.alias.trim()) node.alias = cleanStr(d.alias, 60);
      if (typeof d.role === 'string' && d.role.trim()) node.role = cleanStr(d.role, 32);
      if (TOOLS.includes(d.tool)) node.tool = d.tool;
      if (typeof d.pool === 'string') node.pool = cleanStr(d.pool, 60);
      if (typeof d.model === 'string') node.model = cleanStr(d.model, 120);
      if (typeof d.effort === 'string') { const ef = normalizeEffort(d.effort); if (ef) node.effort = ef; else delete node.effort; }
      if (typeof d.api === 'string' && d.api.trim()) node.api = cleanStr(d.api, 40);
      if (typeof d.cwd === 'string' && d.cwd.trim()) node.cwd = cleanStr(d.cwd, 500);
      if (typeof d.goal === 'string') node.goal = cleanStr(d.goal, 1000);
      if (typeof d.stopCondition === 'string') node.stopCondition = cleanStr(d.stopCondition, 1000);
      if (typeof d.reviewStatus === 'string') node.reviewStatus = cleanStr(d.reviewStatus, 40);
      if (typeof d.autoResumeClosed === 'boolean') node.autoResumeClosed = d.autoResumeClosed;
      if (typeof d.pinModel === 'boolean') {
        node.pinModel = d.pinModel;
        if (!d.pinModel) {
          delete node.quotaWaiting;
          if (node.watchdogAlert && node.watchdogAlert.code === 'QUOTA_WAITING') node.watchdogAlert = null;
        }
      }
      if (typeof d.spawned === 'boolean') node.spawned = d.spawned;
      if (d.wakeMode === 'all' || d.wakeMode === 'mentions') node.wakeMode = d.wakeMode;
      if (d.workspaceMode === 'worktree' || d.workspaceMode === 'inherit') node.workspaceMode = d.workspaceMode;
      if (typeof d.worktreeBranch === 'string') node.worktreeBranch = cleanStr(d.worktreeBranch, 120);
      if (typeof d.worktreeParentRepo === 'string') node.worktreeParentRepo = cleanStr(d.worktreeParentRepo, 500);
      if (typeof d.worktreePath === 'string') node.worktreePath = cleanStr(d.worktreePath, 500);
      if (Array.isArray(d.boundaries)) {
        const nextB = normalizeStrArray(d.boundaries, 40, 300);
        recordHistoricalBoundaries(node, nextB);
        node.boundaries = nextB;
      }
      if (Array.isArray(d.doneWhen)) node.doneWhen = normalizeStrArray(d.doneWhen, 30, 400);
      if (Array.isArray(d.checks)) node.checks = normalizeStrArray(d.checks, 20, 300);
      if (typeof d.verifierNodeId === 'string') node.verifierNodeId = cleanStr(d.verifierNodeId, 60);
      if (Number.isFinite(Number(d.maxRejects)) && Number(d.maxRejects) > 0) node.maxRejects = Math.min(20, Math.floor(Number(d.maxRejects)));
      node.updatedAt = Date.now();
    }

    const fromId = cleanStr(d.fromNodeId, 40);
    if (fromId && fromId !== node.id && proj.nodes.some((n) => n.id === fromId)) {
      const fromNode = proj.nodes.find((n) => n.id === fromId);
      const edgeType = d.edgeType === 'cowork' || node.role === 'peer' || node.role === 'discuss'
        ? 'cowork'
        : (fromNode && fromNode.role === 'master' ? 'master-worker' : 'handoff');
      const exists = proj.edges.some((e) => e.from === fromId && e.to === node.id);
      if (!exists && proj.edges.length < MAX_EDGES) {
        proj.edges.push({ from: fromId, to: node.id, type: edgeType });
      }
    }

    syncMarksGroup(proj);
    save();
    if (ctx.federation && typeof ctx.federation.syncMasterGuard === 'function') ctx.federation.syncMasterGuard();
    return { ok: true, node, project: enrichProject(proj) };
  }

  function removeNode(projectId, nodeId) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    const removed = (proj.nodes || []).find((n) => n.id === nodeId) || null;
    proj.nodes = proj.nodes.filter((n) => n.id !== nodeId);
    proj.edges = proj.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);
    if (removed && removed.machine && removed.sessionId && proj.groupId && ctx.marks && typeof ctx.marks.set === 'function') {
      const stillInProj = proj.nodes.some((n) => n.machine === removed.machine && n.sessionId === removed.sessionId);
      if (!stillInProj) {
        const key = `${removed.machine}|${removed.sessionId}`;
        const cur = ctx.marks.get && ctx.marks.get().sessions && ctx.marks.get().sessions[key];
        if (cur && cur.group === proj.groupId) ctx.marks.set({ key, group: '' });
      }
    }
    save();
    if (ctx.federation && typeof ctx.federation.syncMasterGuard === 'function') ctx.federation.syncMasterGuard();
    return { ok: true, project: enrichProject(proj) };
  }

  function addEdge(projectId, { from, to, type = 'cowork' }) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    if (from === to) return { ok: false, msg: '不能连接节点自身' };
    if (!proj.nodes.some((n) => n.id === from) || !proj.nodes.some((n) => n.id === to)) {
      return { ok: false, msg: '节点不存在' };
    }
    const existing = proj.edges.find((e) => (e.from === from && e.to === to) || (type === 'cowork' && e.from === to && e.to === from));
    const edgeType = EDGE_TYPES.includes(type) ? type : 'cowork';
    if (existing) existing.type = edgeType;
    else proj.edges.push({ from, to, type: edgeType });
    save();
    return { ok: true, project: enrichProject(proj) };
  }

  function removeEdge(projectId, { from, to }) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    proj.edges = proj.edges.filter((e) => !(e.from === from && e.to === to));
    save();
    return { ok: true, project: enrichProject(proj) };
  }

  return { parentOf, getMissionProxies, inferParentProject, enrichProject, listProjects, getProject, normSidFor, saveProject, setProjectStatus, deleteProject, checkWorkspaceAccess, upsertNode, removeNode, addEdge, removeEdge };
}

module.exports = { createTopologyProjects };
