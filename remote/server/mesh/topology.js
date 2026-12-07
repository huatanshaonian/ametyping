// AmeMesh project & node topology CRUD, workspace security fence, live session resolution, and agent control relay.
'use strict';
const crypto = require('crypto');
const { normalizeRoleAlias, EDGE_TYPES } = require('../mesh-repair');
const {
  MAX_PROJECTS,
  MAX_NODES,
  MAX_EDGES,
  TOOLS,
  NOISE_CWD_RE,
  cleanStr,
  normalizeStrArray,
  idGen,
  normFolderPath,
  isSubPath,
  inferToolFromSessionId,
  normalizeSessionId,
  sessionIdsMatch,
  summarizeSnapshot,
  summarizeCatalogItem,
} = require('./helpers');

function createMeshTopology(ctx) {
  const {
    data,
    machines,
    store,
    marks,
    fsCatalog,
    dispatchControl,
    board,
    roleStore,
    knownRoles,
    modelRouter,
    save,
  } = ctx;

  const pendingActions = new Map(); // rid -> { machine, resolve, timer }
  const NODE_ID_RE = /^node_[a-zA-Z0-9_-]{4,40}$/;

  function closeNodeForMachine(machineName, nodeId, role = '') {
    if (role === 'master') {
      return Promise.resolve({ ok: false, closed: false, count: 0, detail: '安全保护：禁止关闭主控会话终端' });
    }
    if (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId)) {
      return Promise.resolve({ ok: false, closed: false, count: 0, detail: '安全拦截：非法的 nodeId 格式' });
    }
    if (machines && typeof machines.closeNodeForMachine === 'function') {
      return machines.closeNodeForMachine(machineName, nodeId, role);
    }
    if (typeof dispatchControl === 'function') {
      const id = 'mcn-' + crypto.randomBytes(8).toString('hex');
      return Promise.resolve(dispatchControl(machineName, { t: 'mesh-close-node', id, nodeId })).then((r) => ({
        ok: !!(r && r.ok),
        closed: Boolean(r && r.closed),
        count: +(r && r.count) || 0,
        detail: cleanStr((r && (r.detail || r.msg)) || '', 200),
      }));
    }
    const m = machines && machines.get(machineName);
    if (!m || !m.online || !m.sockets || !m.sockets.size) {
      return Promise.resolve({ ok: false, closed: false, count: 0, detail: `机器「${machineName}」不在线` });
    }
    const sock = [...m.sockets].reverse().find((s) => s.readyState === 1 && s.remoteControlAllowed === true);
    if (!sock) {
      return Promise.resolve({ ok: false, closed: false, count: 0, detail: `机器「${machineName}」未开启远程控制` });
    }
    const id = 'mesh-close-' + crypto.randomBytes(8).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingActions.delete(id)) resolve({ ok: false, closed: false, count: 0, detail: '机器响应超时' });
      }, 12000);
      if (timer.unref) timer.unref();
      pendingActions.set(id, { machine: machineName, resolve, timer });
      try {
        sock.send(JSON.stringify({ t: 'mesh-close-node', id, nodeId }));
      } catch {
        clearTimeout(timer);
        pendingActions.delete(id);
        resolve({ ok: false, closed: false, count: 0, detail: '发送关闭终端指令失败' });
      }
    });
  }

  function sendToAgent(machineName, payload) {
    if (typeof dispatchControl === 'function') return dispatchControl(machineName, payload);
    const m = machines && machines.get(machineName);
    if (!m || !m.online || !m.sockets || !m.sockets.size) {
      return Promise.resolve({ ok: false, msg: `机器「${machineName}」不在线` });
    }
    const sock = [...m.sockets].reverse().find((s) => s.readyState === 1 && s.remoteControlAllowed === true);
    if (!sock) return Promise.resolve({ ok: false, msg: `机器「${machineName}」未开启远程控制` });
    const rid = 'mesh-' + crypto.randomBytes(10).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingActions.delete(rid)) resolve({ ok: false, msg: '机器响应超时' });
      }, 20000);
      if (timer.unref) timer.unref();
      pendingActions.set(rid, { machine: machineName, resolve, timer });
      try {
        sock.send(JSON.stringify({ ...payload, rid }));
      } catch {
        clearTimeout(timer);
        pendingActions.delete(rid);
        resolve({ ok: false, msg: '发送控制指令失败' });
      }
    });
  }

  function fromAgentResult(machineName, d) {
    const key = d && (typeof d.rid === 'string' ? d.rid : (d.t === 'mesh-close-node-res' && typeof d.id === 'string' ? d.id : ''));
    if (!key || !key.startsWith('mesh-')) return false;
    const p = pendingActions.get(key);
    if (!p || p.machine !== machineName) return true;
    clearTimeout(p.timer);
    pendingActions.delete(key);
    if (d.t === 'mesh-close-node-res') {
      p.resolve({
        ok: true,
        closed: !!d.closed,
        count: +d.count || 0,
        detail: cleanStr(d.detail, 200),
      });
      return true;
    }
    const res = { ok: !!d.ok, msg: cleanStr(d.msg, 200) };
    if (d.worktreePath !== undefined) res.worktreePath = cleanStr(String(d.worktreePath || ''), 500);
    if (d.worktreeBranch !== undefined) res.worktreeBranch = cleanStr(String(d.worktreeBranch || ''), 120);
    if (d.worktreeParentRepo !== undefined) res.worktreeParentRepo = cleanStr(String(d.worktreeParentRepo || ''), 500);
    if (d.dirty !== undefined) res.dirty = !!d.dirty;
    if (d.unmergedCommits !== undefined) res.unmergedCommits = +d.unmergedCommits || 0;
    if (d.summary !== undefined) res.summary = cleanStr(String(d.summary || ''), 1000);
    if (d.gitBaseline && typeof d.gitBaseline === 'object' && d.gitBaseline.isGit) {
      const files = Array.isArray(d.gitBaseline.changedFiles)
        ? d.gitBaseline.changedFiles.map((x) => cleanStr(String(x || ''), 300)).filter(Boolean).slice(0, 200)
        : [];
      const fp = {};
      if (d.gitBaseline.fingerprints && typeof d.gitBaseline.fingerprints === 'object') {
        for (const f of files) {
          const v = d.gitBaseline.fingerprints[f];
          if (typeof v === 'string' && v.length <= 64) fp[f] = v;
        }
      }
      const headSha = typeof d.gitBaseline.headSha === 'string' && /^[0-9a-f]{40}$/i.test(d.gitBaseline.headSha)
        ? d.gitBaseline.headSha
        : '';
      res.gitBaseline = {
        checked: true,
        isGit: true,
        changedFiles: files,
        fingerprints: fp,
        ...(headSha ? { headSha } : {}),
      };
    }
    p.resolve(res);
    return true;
  }

  function syncMarksGroup(proj) {
    if (!marks) return;
    const allGroups = marks.get().groups || [];
    let grp = proj.groupId ? allGroups.find((g) => g.id === proj.groupId) : null;
    if (!grp) {
      grp = allGroups.find((g) => g.name === proj.name);
      if (!grp) {
        const r = marks.group({ op: 'add', name: proj.name });
        if (r && r.ok && r.group) grp = r.group;
      }
      if (grp) proj.groupId = grp.id;
    } else if (grp.name !== proj.name) {
      marks.group({ op: 'rename', id: grp.id, name: proj.name });
    }
    if (!proj.groupId) return;
    for (const n of proj.nodes || []) {
      if (n.sessionId && n.machine) {
        const key = `${n.machine}|${n.sessionId}`;
        marks.set({ key, group: proj.groupId, ...(n.role === 'master' ? { pinned: true } : {}) });
      }
    }
  }

  function liveSessionOf(machineName, sessionId) {
    if (!machineName || !sessionId) return null;
    const m = machines && machines.get(machineName);
    const live = m && m.sessions && m.sessions.get(sessionId);
    if (live) {
      const lastLine = [...(live.lines || [])].reverse().find((l) => l && l.text);
      const asking = (live.perms && live.perms.length > 0) || (live.state === 'waiting' && lastLine && /需要确认|等待权限/.test(lastLine.text));
      return {
        online: !!m.online,
        state: live.state || 'idle',
        asking,
        label: live.label || '',
        model: live.model || '',
        lastAct: lastLine ? lastLine.text : '',
        last: live.last || 0,
        via: live.via || 'off',
      };
    }
    const saved = store && store.sessions && (store.sessions()[machineName] || []).find((x) => x.id === sessionId);
    if (saved) {
      return {
        online: !!(m && m.online),
        state: 'history',
        asking: false,
        label: saved.title || saved.project || '',
        lastAct: '（会话已关闭，可唤醒续聊）',
        last: saved.last || 0,
        via: 'resume',
      };
    }
    return null;
  }

  function normalizeTrackId(raw) {
    const s = cleanStr(raw, 32).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return s || 'main';
  }

  function normalizeTracks(proj) {
    const nodes = proj.nodes || [];
    const masterNode = nodes.find((n) => n.role === 'master') || null;
    const rawTracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    const byId = new Map();
    for (let i = 0; i < rawTracks.length; i++) {
      const tr = rawTracks[i];
      if (!tr || typeof tr !== 'object') continue;
      const id = normalizeTrackId(tr.id || tr.name);
      if (byId.has(id)) continue;
      byId.set(id, {
        id,
        name: cleanStr(tr.name, 48) || (id === 'main' ? '主线' : id),
        leadNodeId: cleanStr(tr.leadNodeId, 60) || (id === 'main' && masterNode ? masterNode.id : ''),
        channel: cleanStr(tr.channel, 40) || id,
        desc: cleanStr(tr.desc, 200),
        order: Number.isFinite(tr.order) ? tr.order : (id === 'main' ? 0 : i + 1),
        createdAt: tr.createdAt || proj.createdAt || Date.now(),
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
      return {
        ...n,
        key: n.sessionId ? `${n.machine}|${n.sessionId}` : '',
        liveState: live ? live.state : (n.sessionId ? 'offline' : 'spawning'),
        asking: live ? live.asking : false,
        label: (live && live.label) || n.alias || n.id,
        model: n.model || (live && live.model) || '',
        lastAct: (live && live.lastAct) || n.lastAct || '',
        last: (live && live.last) || n.updatedAt || proj.createdAt,
      };
    });
    return {
      ...proj,
      parentId: parent ? parent.id : '',
      parentName: parent ? parent.name : '',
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

  function unboundMasterWarning(proj) {
    if (!proj) return '';
    const hasBoundMaster = (proj.nodes || []).some((n) => !n.archived && n.role === 'master' && Boolean(n.sessionId));
    if (hasBoundMaster) return '';
    return `当前项目（${proj.id}）尚未绑定 Master 会话，@master 黑板通知与作业回调无法自动回推；请调用 mesh_status(projectId="${proj.id}", sessionId="<当前会话UUID或agy:<UUID>>") 补绑（不受围栏锁定限制）。`;
  }

  function findBySession(machineName, sessionId) {
    const normSid = normSidFor(sessionId, machineName);
    for (const p of data.projects) {
      const node = (p.nodes || []).find((n) =>
        (n.machine === machineName && ((normSid && sessionIdsMatch(n.sessionId, normSid)) || n.sessionId === sessionId))
        || n.id === sessionId || n.alias === sessionId
      );
      if (node) return { project: p, node };
    }
    return null;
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

  function maybeBindNodeSession(matchedProj, node, rawSessionId, rawMachine) {
    if (!matchedProj || !node || node.sessionId) return;
    const cleanMach = cleanStr(rawMachine, 60);
    if (cleanMach && node.machine && cleanMach !== node.machine) return;
    const targetMachine = node.machine || cleanMach;
    const cleanSid = normSidFor(rawSessionId, targetMachine);
    if (!cleanSid) return;
    if (cleanSid === node.id || cleanSid === node.alias) return;
    const alreadyUsed = data.projects.some((p) =>
      (p.nodes || []).some((n) => n !== node && (!targetMachine || n.machine === targetMachine) && sessionIdsMatch(n.sessionId, cleanSid))
    );
    if (alreadyUsed) return;
    node.sessionId = cleanSid;
    if (!node.machine && cleanMach) node.machine = cleanMach;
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

    const activeMaster = (proj.nodes || []).find((n) => !n.archived && n.role === 'master') || null;
    if (activeMaster && activeMaster.sessionId) {
      return { bound: false, node: activeMaster, sessionId: activeMaster.sessionId };
    }

    if (activeMaster && !activeMaster.sessionId) {
      activeMaster.sessionId = normSid;
      if (!activeMaster.machine && cleanMach) activeMaster.machine = cleanMach;
      activeMaster.tool = inferToolFromSessionId(normSid);
      if (!activeMaster.cwd && callerCwd) activeMaster.cwd = cleanStr(callerCwd, 500);
      activeMaster.updatedAt = Date.now();
      syncMarksGroup(proj);
      save();
      return { bound: true, node: activeMaster, sessionId: normSid };
    }

    if (!cleanMach) return { bound: false, node: null, sessionId: normSid };
    const mr = upsertNode(proj.id, {
      machine: cleanMach,
      sessionId: normSid,
      role: 'master',
      alias: '主控会话',
      cwd: callerCwd || '',
    });
    if (!mr.ok) return { bound: false, node: null, sessionId: normSid };
    return { bound: true, node: mr.node, sessionId: normSid };
  }

  function resolveCaller({ projectId, nodeId, machine, sessionId, callerCwd } = {}) {
    const proj = projectId ? data.projects.find((x) => x.id === projectId) || null : null;
    if (projectId && !proj) return { project: null, node: null };
    const normSid = normSidFor(sessionId, machine);

    if (proj && nodeId) {
      const node = (proj.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId) || null;
      if (node) {
        maybeBindNodeSession(proj, node, normSid || sessionId, machine);
        return { project: proj, node };
      }
    }

    if (!projectId && nodeId) {
      for (const p of data.projects) {
        const node = (p.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId);
        if (node) {
          maybeBindNodeSession(p, node, normSid || sessionId, machine);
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
          const cwdMatch = n.cwd
            ? (normFolderPath(n.cwd) === normCaller || isSubPath(n.cwd, callerCwd))
            : Boolean(proj && n.role === 'master');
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

  function collectAvailableFolders(includeTree = false) {
    const out = [];
    const seen = new Set();
    const addKey = (m, p) => `${m}|${normFolderPath(p)}`;

    if (fsCatalog) {
      for (const item of fsCatalog.list()) {
        if (!item || !item.machine || !item.path) continue;
        const k = addKey(item.machine, item.path);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(summarizeCatalogItem(item, includeTree));
      }
    }

    for (const p of data.projects) {
      for (const w of p.workspaces || []) {
        if (!w || !w.machine || !w.path) continue;
        const k = addKey(w.machine, w.path);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({
          key: k,
          machine: w.machine,
          path: w.path,
          tag: w.tag || '',
          userNote: '',
          aiNote: '',
          source: 'project_workspace',
          projectId: p.id,
          projectName: p.name,
          snapshot: null,
        });
      }
    }

    if (store && typeof store.sessions === 'function') {
      const allByMachine = store.sessions() || {};
      for (const [mName, list] of Object.entries(allByMachine)) {
        if (!Array.isArray(list)) continue;
        let added = 0;
        const sorted = [...list].sort((a, b) => (b.last || 0) - (a.last || 0));
        for (const s of sorted) {
          if (added >= 15) break;
          const rawCwd = s && (s.cwd || (store.info && store.info(mName, s.id)?.cwd));
          if (!rawCwd || typeof rawCwd !== 'string') continue;
          const normSlash = rawCwd.replace(/\\/g, '/').replace(/\/$/, '');
          if (NOISE_CWD_RE.test(normSlash)) continue;
          const k = addKey(mName, rawCwd);
          if (seen.has(k)) continue;
          seen.add(k);
          added++;
          out.push({
            key: k,
            machine: mName,
            path: rawCwd,
            tag: '',
            userNote: '',
            aiNote: '',
            source: 'recent_session',
            lastUsedAt: s.last || 0,
            snapshot: null,
          });
        }
      }
    }
    return out;
  }

  function scopedViewFor({ projectId, nodeId, machine, sessionId, callerCwd, includeTree = false }) {
    let { project: proj, node: selfNode } = resolveCaller({ projectId, nodeId, machine, sessionId, callerCwd });
    let masterBound = false;
    if (proj && !selfNode && sessionId) {
      const bindRes = ensureMasterSessionBind(proj, { machine, sessionId, callerCwd, callerNodeId: nodeId });
      if (bindRes.bound && bindRes.node) {
        selfNode = bindRes.node;
        masterBound = true;
      }
    }
    const roleCatalog = roleStore.catalog();
    const pools = modelRouter.getPoolsSummary();
    const machList = ctx.machinesSummary();
    if (!proj) {
      const inferred = inferParentProject(machine, callerCwd);
      return {
        ok: true,
        project: null,
        self: null,
        callerCwd: callerCwd || '',
        ...(inferred ? {
          suggestedParent: {
            id: inferred.parent.id,
            name: inferred.parent.name,
            matchedPath: inferred.workspace.path,
            mode: inferred.workspace.mode,
          },
        } : {}),
        projects: data.projects.map((p) => {
          const par = parentOf(p);
          return {
            id: p.id,
            name: p.name,
            status: p.status || (p.watchdogPaused ? 'paused' : 'active'),
            parentId: par ? par.id : '',
            parentName: par ? par.name : '',
            workspacesCount: (p.workspaces || []).length,
            nodesCount: (p.nodes || []).length,
            workspacesLocked: !!p.workspacesLocked,
            workspaces: (p.workspaces || []).map((w) => ({ machine: w.machine, path: w.path, mode: w.mode })),
          };
        }),
        roleCatalog,
        pools,
        availableFolders: collectAvailableFolders(!!includeTree),
        machines: machList,
      };
    }
    const enriched = enrichProject(proj);
    const projectView = includeTree
      ? enriched
      : { ...enriched, workspaces: (enriched.workspaces || []).map((w) => ({ ...w, snapshot: summarizeSnapshot(w.snapshot, false) })) };
    const warning = unboundMasterWarning(proj);
    return {
      ok: true,
      project: projectView,
      self: selfNode ? projectView.nodes.find((n) => n.id === selfNode.id) : null,
      ...(masterBound ? { masterBound: true } : {}),
      ...(warning ? { warning } : {}),
      roleCatalog,
      pools,
      machines: machList,
    };
  }

  function saveProject(d) {
    const name = cleanStr(d.name, 60);
    let proj = d.id ? data.projects.find((x) => x.id === d.id) : null;
    if (!proj) {
      if (!name) return { ok: false, msg: '项目名称不能为空' };
      if (data.projects.length >= MAX_PROJECTS) return { ok: false, msg: '项目数量已达上限' };
      const normParentId = normalizeParentId(d.parentId, '');
      proj = {
        id: idGen('proj'),
        name,
        desc: cleanStr(d.desc, 500),
        parentId: normParentId,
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
      if (typeof d.desc === 'string') proj.desc = cleanStr(d.desc, 500);
      if (typeof d.parentId === 'string') {
        const nextParent = normalizeParentId(d.parentId, proj.id);
        // Prevent making a project with existing child missions into a child itself
        const hasChildren = data.projects.some((x) => x.id !== proj.id && x.parentId === proj.id);
        if (!nextParent || !hasChildren) {
          proj.parentId = nextParent;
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
      if (ctx.watchdog && typeof ctx.watchdog.setProjectPaused === 'function') {
        const r = ctx.watchdog.setProjectPaused(proj.id, true, { reason: summary, by });
        proj.status = 'paused';
        save();
        return { ...r, status: 'paused', project: enrichProject(proj) };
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
      const wasCompleted = curStatus === 'completed';
      proj.status = 'active';
      proj.completedAt = 0;
      if (ctx.watchdog && typeof ctx.watchdog.setProjectPaused === 'function' && proj.watchdogPaused) {
        ctx.watchdog.setProjectPaused(proj.id, false, { reason: summary, by });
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
      return { ok: true, projectId: proj.id, status: 'active', project: enrichProject(proj), msg: `项目「${proj.name}」已恢复为进行中` };
    }

    // status === 'completed'
    const nowTs = Date.now();
    proj.status = 'completed';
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
    }
    if (ctx.watchdog && typeof ctx.watchdog.clearProjectTracking === 'function') {
      ctx.watchdog.clearProjectTracking(proj.id);
    }

    proj.retroProfile = buildRetroProfile(proj, summary);
    ctx.recordEvent(proj, {
      source: 'watchdog',
      kind: 'PROJECT_COMPLETED',
      summary: `项目已结项归档（${proj.retroProfile.topologyPattern}，${proj.retroProfile.nodeCount} 节点，${proj.retroProfile.doneTaskCount}/${proj.retroProfile.taskCount} 任务完成）${summary ? `：${summary}` : ''}`,
      payload: { by, clearedAlerts, retroProfile: proj.retroProfile },
    });

    if (typeof ctx.onProjectArchived === 'function' && curStatus !== 'completed') {
      try {
        const entries = (board && typeof board.read === 'function' ? board.read(proj.id, { since: 0, limit: 200 }).entries : null) || [];
        Promise.resolve(ctx.onProjectArchived(enrichProject(proj), entries)).catch(() => {});
      } catch {}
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
    const parent = parentOf(proj);
    // Child missions can only narrow, never exceed, their parent root project's workspace fence
    if (parent && parent.workspaces && parent.workspaces.length) {
      const parentCheck = checkWorkspaceList(parent.workspaces, parent.name, machineName, folderPath, needWrite);
      if (!parentCheck.ok) return parentCheck;
    }
    if (proj.workspaces && proj.workspaces.length) {
      return checkWorkspaceList(proj.workspaces, proj.name, machineName, folderPath, needWrite);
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
        cwd: cleanStr(d.cwd, 500),
        goal: cleanStr(d.goal, 1000),
        stopCondition: cleanStr(d.stopCondition, 1000),
        reviewStatus: 'running',
        archived: Boolean(d.archived),
        autoResumeClosed: d.autoResumeClosed !== false,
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
      if (typeof d.cwd === 'string' && d.cwd.trim()) node.cwd = cleanStr(d.cwd, 500);
      if (typeof d.goal === 'string') node.goal = cleanStr(d.goal, 1000);
      if (typeof d.stopCondition === 'string') node.stopCondition = cleanStr(d.stopCondition, 1000);
      if (typeof d.reviewStatus === 'string') node.reviewStatus = cleanStr(d.reviewStatus, 40);
      if (typeof d.autoResumeClosed === 'boolean') node.autoResumeClosed = d.autoResumeClosed;
      if (d.wakeMode === 'all' || d.wakeMode === 'mentions') node.wakeMode = d.wakeMode;
      if (d.workspaceMode === 'worktree' || d.workspaceMode === 'inherit') node.workspaceMode = d.workspaceMode;
      if (typeof d.worktreeBranch === 'string') node.worktreeBranch = cleanStr(d.worktreeBranch, 120);
      if (typeof d.worktreeParentRepo === 'string') node.worktreeParentRepo = cleanStr(d.worktreeParentRepo, 500);
      if (typeof d.worktreePath === 'string') node.worktreePath = cleanStr(d.worktreePath, 500);
      if (Array.isArray(d.boundaries)) node.boundaries = normalizeStrArray(d.boundaries, 40, 300);
      if (Array.isArray(d.doneWhen)) node.doneWhen = normalizeStrArray(d.doneWhen, 30, 400);
      if (Array.isArray(d.checks)) node.checks = normalizeStrArray(d.checks, 20, 300);
      if (typeof d.verifierNodeId === 'string') node.verifierNodeId = cleanStr(d.verifierNodeId, 60);
      if (Number.isFinite(Number(d.maxRejects)) && Number(d.maxRejects) > 0) node.maxRejects = Math.min(20, Math.floor(Number(d.maxRejects)));
      node.updatedAt = Date.now();
    }

    const fromId = cleanStr(d.fromNodeId, 40);
    if (fromId && fromId !== node.id && proj.nodes.some((n) => n.id === fromId)) {
      const fromNode = proj.nodes.find((n) => n.id === fromId);
      const edgeType = d.edgeType === 'cowork' || node.role === 'peer'
        ? 'cowork'
        : (fromNode && fromNode.role === 'master' ? 'master-worker' : 'handoff');
      const exists = proj.edges.some((e) => e.from === fromId && e.to === node.id);
      if (!exists && proj.edges.length < MAX_EDGES) {
        proj.edges.push({ from: fromId, to: node.id, type: edgeType });
      }
    }

    syncMarksGroup(proj);
    save();
    return { ok: true, node, project: enrichProject(proj) };
  }

  function configureWorkspaces({
    projectId,
    projectName,
    parentId,
    workspaces,
    deliveryGate,
    maxAutoJudge,
    lock = true,
    userApproved = false,
    reason = '',
    fromNodeId,
    fromMachine,
    fromSessionId,
    callerCwd,
  } = {}) {
    const resolved = resolveCaller({
      projectId,
      nodeId: fromNodeId,
      machine: fromMachine,
      sessionId: fromSessionId,
      callerCwd,
    });
    if (resolved.node && resolved.node.role !== 'master') {
      return { ok: false, msg: '仅 Master 主控节点有权配置项目工作区安全围栏' };
    }
    let proj = resolved.project || (projectId ? data.projects.find((x) => x.id === projectId) : null);
    if (!proj) {
      let resolvedParentId = typeof parentId === 'string' ? parentId : '';
      if (parentId === undefined) {
        const probeMachine = fromMachine || (Array.isArray(workspaces) && workspaces[0] && workspaces[0].machine) || '';
        const probePath = callerCwd || (Array.isArray(workspaces) && workspaces[0] && workspaces[0].path) || '';
        const inferred = inferParentProject(probeMachine, probePath);
        if (inferred) resolvedParentId = inferred.parent.id;
      }
      const r = saveProject({ name: projectName || `协同项目 ${new Date().toISOString().slice(5, 10)}`, parentId: resolvedParentId });
      if (!r.ok) return r;
      proj = data.projects.find((x) => x.id === r.project.id);
    } else if (typeof parentId === 'string') {
      saveProject({ id: proj.id, parentId });
    }
    if (!proj) return { ok: false, msg: '找不到所属项目' };

    // Allow pure Master late-binding (projectId + sessionId without modifying workspaces) even when locked.
    if ((!Array.isArray(workspaces) || !workspaces.length) && fromMachine && fromSessionId) {
      const bindRes = ensureMasterSessionBind(proj, {
        machine: fromMachine,
        sessionId: fromSessionId,
        callerCwd,
        callerNodeId: fromNodeId,
      });
      if (bindRes.bound && bindRes.node) {
        return {
          ok: true,
          masterBound: true,
          self: enrichProject(proj).nodes.find((n) => n.id === bindRes.node.id) || bindRes.node,
          workspaces: proj.workspaces,
          workspacesLocked: proj.workspacesLocked,
          project: enrichProject(proj),
          msg: `已补绑 Master 主控会话（${bindRes.sessionId}），未改动安全围栏`,
        };
      }
    }

    if (proj.workspacesLocked === true && userApproved !== true) {
      return {
        ok: false,
        locked: true,
        msg: '项目工作区安全围栏已锁定（workspacesLocked=true）。除非获得用户明确授意并传入 userApproved=true 与 reason，否则禁止改动或扩权。',
      };
    }

    if (!Array.isArray(workspaces) || !workspaces.length) {
      return { ok: false, msg: 'workspaces 不能为空数组，请提供至少一个 { machine, path, mode } 规则' };
    }
    const cleaned = workspaces
      .filter((w) => w && typeof w.machine === 'string' && typeof w.path === 'string' && w.machine.trim() && w.path.trim())
      .slice(0, 40)
      .map((w) => ({
        machine: cleanStr(w.machine, 60),
        path: cleanStr(w.path, 500),
        mode: w.mode === 'ro' ? 'ro' : 'rw',
        tag: cleanStr(w.tag, 40),
      }));
    if (!cleaned.length) {
      return { ok: false, msg: 'workspaces 中没有有效的 { machine, path } 条目' };
    }

    const wasLocked = proj.workspacesLocked === true;
    const normGate = typeof deliveryGate === 'string' ? deliveryGate.trim().toUpperCase() : '';
    if (['L1', 'L2', 'L3'].includes(normGate)) {
      proj.deliveryGate = normGate;
      proj.autoJudgeCount = 0;
      proj.autoJudgeDone = false;
    }
    if (Number.isFinite(Number(maxAutoJudge)) && Number(maxAutoJudge) >= 1) {
      proj.maxAutoJudge = Math.min(20, Math.trunc(Number(maxAutoJudge)));
    }
    proj.workspaces = cleaned;
    proj.workspacesLocked = lock !== false;
    proj.updatedAt = Date.now();

    let masterNode = resolved.node;
    let masterBound = false;
    if (!masterNode && fromMachine && fromSessionId) {
      const bindRes = ensureMasterSessionBind(proj, {
        machine: fromMachine,
        sessionId: fromSessionId,
        callerCwd,
        callerNodeId: fromNodeId,
      });
      if (bindRes.node) {
        masterNode = bindRes.node;
        masterBound = bindRes.bound;
      }
    }

    const fenceList = cleaned.map((w) => `${w.machine}:${w.path} (${w.mode})`).join('；');
    const cleanReason = cleanStr(reason, 200);
    const noteText = wasLocked
      ? `[安全围栏已按用户授意更新并${proj.workspacesLocked ? '重新锁定' : '解锁'}] 原因：${cleanReason || '用户明确授意'}\n允许范围：${fenceList}`
      : `[项目安全围栏已由 Master 初始化并${proj.workspacesLocked ? '锁定' : '暂未锁定'}]\n允许范围：${fenceList}`;
    board.append(proj.id, {
      channel: 'main',
      kind: wasLocked ? 'control' : 'brief',
      agent: (masterNode && (masterNode.alias || masterNode.id)) || 'Master',
      nodeId: masterNode ? masterNode.id : '',
      text: noteText,
      control: wasLocked ? { op: 'workspaces_update', locked: proj.workspacesLocked, reason: cleanReason } : undefined,
    });
    save();
    const warning = unboundMasterWarning(proj);
    return {
      ok: true,
      ...(masterBound ? { masterBound: true } : {}),
      ...(warning ? { warning } : {}),
      workspaces: proj.workspaces,
      workspacesLocked: proj.workspacesLocked,
      project: enrichProject(proj),
      msg: proj.workspacesLocked ? '安全围栏已配置并锁定（后续除非用户明确授意，不再允许改动）' : '安全围栏已配置',
    };
  }

  function removeNode(projectId, nodeId) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    proj.nodes = proj.nodes.filter((n) => n.id !== nodeId);
    proj.edges = proj.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);
    save();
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

  return {
    sendToAgent,
    closeNodeForMachine,
    fromAgentResult,
    syncMarksGroup,
    liveSessionOf,
    enrichProject,
    listProjects,
    getProject,
    findBySession,
    findProjectNode,
    ensureMasterSessionBind,
    unboundMasterWarning,
    resolveCaller,
    collectAvailableFolders,
    scopedViewFor,
    saveProject,
    setProjectStatus,
    inferParentProject,
    deleteProject,
    configureWorkspaces,
    checkWorkspaceAccess,
    upsertNode,
    removeNode,
    addEdge,
    removeEdge,
  };
}

module.exports = { createMeshTopology };
