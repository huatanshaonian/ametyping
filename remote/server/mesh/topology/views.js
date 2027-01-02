// AmeMesh topology T3 views: available folders, mission summaries, scoped node views and workspace configuration.
'use strict';
const {
  NOISE_CWD_RE,
  cleanStr,
  normFolderPath,
  shortSidLabel,
  summarizeSnapshot,
  summarizeCatalogItem,
} = require('../helpers');

function createTopologyViews(ctx, { liveSessionOf, parentOf, inferParentProject, enrichProject, saveProject, unboundMasterWarning, bindConflictMessage, ensureMasterSessionBind, resolveCaller }) {
  const {
    data,
    store,
    fsCatalog,
    board,
    roleStore,
    modelRouter,
    save,
  } = ctx;

  function missionSummary(mission) {
    const master = (mission.nodes || []).find((n) => n.role === 'master' && !n.archived) || null;
    const live = master && liveSessionOf(master.machine, master.sessionId);
    const tasks = mission.tasks || [];
    let summary = cleanStr(mission.completedSummary, 200);
    while (Buffer.byteLength(summary, 'utf8') > 400) summary = summary.slice(0, -1);
    return {
      id: mission.id,
      name: mission.name,
      mentionAlias: mission.mentionAlias || '',
      mentionToken: `@${mission.id}`,
      status: mission.status || (mission.watchdogPaused ? 'paused' : 'active'),
      paused: mission.paused === true,
      subMaster: master ? { id: master.id, alias: master.alias || '', machine: master.machine || '',
        liveState: live ? live.state : (master.sessionId ? 'offline' : 'spawning') } : null,
      taskDone: tasks.filter((t) => t && t.status === 'done').length,
      taskTotal: tasks.length,
      openDecisionCount: (mission.decisions || []).filter((d) => d && d.status === 'open').length,
      completedSummary: summary,
      updatedAt: mission.updatedAt || 0,
    };
  }

  function compactMissions(missions) {
    const rows = missions.map(missionSummary);
    // Keep identity fields and all rows. Trim summaries first, then display strings only if
    // unusually long metadata itself would otherwise exceed the 10-mission status budget.
    if (rows.length > 10) return rows;
    const size = () => Buffer.byteLength(JSON.stringify(rows), 'utf8');
    const fields = [
      (row) => [row, 'completedSummary'],
      (row) => [row.subMaster, 'alias'],
      (row) => [row, 'mentionAlias'],
      (row) => [row.subMaster, 'machine'],
      (row) => [row, 'name'],
    ];
    for (const pick of fields) {
      while (size() > 8192) {
        let changed = false;
        for (const row of rows) {
          const [obj, key] = pick(row);
          if (!obj || !obj[key]) continue;
          const chars = Array.from(obj[key]);
          if (key === 'name') {
            if (chars.length <= 8) continue;
            chars.splice(chars.length - 2, 1);
          } else {
            chars.pop();
          }
          obj[key] = chars.join('');
          changed = true;
          if (size() <= 8192) break;
        }
        if (!changed) break;
      }
      if (size() <= 8192) break;
    }
    return rows;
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

  function compactNodeForStatus(n) {
    if (!n) return n;
    return {
      id: n.id,
      machine: n.machine || '',
      sessionId: n.sessionId || '',
      alias: n.alias || '',
      role: n.role || 'worker',
      tool: n.tool || '',
      pool: n.pool || '',
      model: n.model || '',
      ...(n.effort ? { effort: n.effort } : {}),
      ...(n.pinModel ? { pinModel: true } : {}),
      cwd: n.cwd || '',
      workspaceMode: n.workspaceMode || 'inherit',
      ...(n.worktreeBranch ? { worktreeBranch: n.worktreeBranch } : {}),
      ...(n.worktreePath ? { worktreePath: n.worktreePath } : {}),
      ...(n.lane ? { lane: n.lane } : {}),
      goal: cleanStr(n.goal, 220),
      ...(n.stopCondition ? { stopCondition: cleanStr(n.stopCondition, 200) } : {}),
      reviewStatus: n.reviewStatus || 'running',
      ...(n.archived ? { archived: true } : {}),
      liveState: n.liveState || '',
      ...(n.asking ? { asking: true } : {}),
      ...(n.bgWaiting ? { bgWaiting: true } : {}),
      ...(n.watchdogAlert ? { watchdogAlert: n.watchdogAlert } : {}),
      lastReadSeq: n.lastReadSeq || 0,
      lastPostSeq: n.lastPostSeq || 0,
      lastMentionedSeq: n.lastMentionedSeq || 0,
      ...(Array.isArray(n.inbox) && n.inbox.length ? { inboxCount: n.inbox.length } : {}),
      ...(Array.isArray(n.artifacts) && n.artifacts.length ? { artifactsCount: n.artifacts.length } : {}),
      ...(n.lastReport ? { lastReport: cleanStr(n.lastReport, 300) } : {}),
      ...(n.lastAct ? { lastAct: cleanStr(n.lastAct, 160) } : {}),
      ...(n.route && n.route.picked ? { routePicked: n.route.picked } : {}),
      last: n.last || 0,
    };
  }

  function compactProjectForStatus(enriched, { includeTree = false, includeArchived = false, focusNode = '' } = {}) {
    const allNodes = Array.isArray(enriched.nodes) ? enriched.nodes : [];
    const focusRef = cleanStr(focusNode, 80);
    let nodesOut;
    let focusedNode = null;
    if (focusRef) {
      const hit = allNodes.find((n) => n && (n.id === focusRef || n.alias === focusRef));
      if (hit) {
        const { gitBaseline, ...restHit } = hit;
        focusedNode = {
          ...restHit,
          ...(gitBaseline ? { gitBaseline: { headSha: gitBaseline.headSha || '', filesCount: Array.isArray(gitBaseline.files) ? gitBaseline.files.length : 0 } } : {}),
        };
        nodesOut = [focusedNode];
      } else {
        nodesOut = [];
      }
    } else {
      const activeNodes = includeArchived ? allNodes : allNodes.filter((n) => n && !n.archived);
      nodesOut = activeNodes.map(compactNodeForStatus);
    }
    const archivedNodesCount = allNodes.filter((n) => n && n.archived).length;
    const allEvents = Array.isArray(enriched.events) ? enriched.events : [];
    const recentEvents = allEvents.slice(-8).map((e) => ({
      id: e.id,
      ts: e.ts,
      source: e.source,
      kind: e.kind,
      ...(e.nodeId ? { nodeId: e.nodeId } : {}),
      summary: cleanStr(e.summary, 180),
    }));
    const allTransfers = Array.isArray(enriched.transfers) ? enriched.transfers : [];
    const activeTransfers = allTransfers.filter((t) => t && t.status !== 'done' && t.status !== 'cancelled').slice(-10);
    const tracks = (enriched.tracks || []).map((t) => ({
      id: t.id,
      name: t.name,
      ...(t.visual ? { visual: true, parentTrackId: t.parentTrackId || 'main' } : { channel: t.channel || t.id, leadNodeId: t.leadNodeId || '' }),
      ...(typeof t.planned === 'boolean' ? { planned: t.planned } : {}),
      ...(t.manualDone === true ? { manualDone: true } : {}),
      ...(t.createdByUser === true ? { createdByUser: true } : {}),
      ...(t.summary ? { summary: t.summary } : {}),
      ...(t.desc ? { desc: cleanStr(t.desc, 160) } : {}),
    }));
    const tasks = (enriched.tasks || []).map((t) => ({
      id: t.id,
      title: t.title,
      track: t.track || 'main',
      ...(t.phase ? { phase: t.phase } : {}),
      status: t.status || 'pending',
      ...(t.ownerNodeId ? { ownerNodeId: t.ownerNodeId } : {}),
      ...(t.missionId ? { missionId: t.missionId } : {}),
      ...(Array.isArray(t.blockedBy) && t.blockedBy.length ? { blockedBy: t.blockedBy } : {}),
    }));
    return {
      id: enriched.id,
      name: enriched.name,
      mode: enriched.mode,
      status: enriched.status,
      ...(enriched.paused ? { paused: true, pauseReason: enriched.pauseReason || '' } : {}),
      ...(enriched.watchdogPaused ? { watchdogPaused: true, watchdogPauseReason: enriched.watchdogPauseReason || '' } : {}),
      parentId: enriched.parentId,
      parentName: enriched.parentName,
      ...(enriched.independentMissions ? { independentMissions: true } : {}),
      ...(enriched.parentIndependentMode ? { parentIndependentMode: true } : {}),
      strictMaster: enriched.strictMaster,
      memoryOwnerId: enriched.memoryOwnerId,
      boardSeq: enriched.boardSeq,
      openDecisionCount: enriched.openDecisionCount,
      workspacesLocked: !!enriched.workspacesLocked,
      workspaces: (enriched.workspaces || []).map((w) => ({
        machine: w.machine,
        path: w.path,
        mode: w.mode,
        ...(w.tag ? { tag: w.tag } : {}),
        ...(w.inherited ? { inherited: true } : {}),
        ...(includeTree ? { snapshot: w.snapshot } : { snapshot: summarizeSnapshot(w.snapshot, false) }),
      })),
      nodes: nodesOut,
      archivedNodesCount,
      ...(focusRef ? { focusNode: focusRef, focusedFound: Boolean(focusedNode) } : {}),
      edges: enriched.edges || [],
      tracks,
      tasks,
      decisions: (enriched.decisions || []).filter((d) => d && d.status === 'open'),
      channels: enriched.channels || [],
      triggersCount: (enriched.triggers || []).length,
      eventsCount: allEvents.length,
      recentEvents,
      transfersCount: allTransfers.length,
      ...(activeTransfers.length ? { activeTransfers } : {}),
    };
  }

  function scopedViewFor({ projectId, nodeId, machine, sessionId, callerCwd, includeTree = false, bindMaster = false, detail = 'compact', includeArchived = false, focusNode = '' }) {
    let { project: proj, node: selfNode, isCrossProject } = resolveCaller({ projectId, nodeId, machine, sessionId, callerCwd, readOnly: true });
    let masterBound = false;
    // Strictly read-only by default; explicit `bindMaster: true` is required to late-bind an empty Team Master slot.
    if (bindMaster === true && proj && proj.mode !== 'cowork' && !selfNode && sessionId && !isCrossProject) {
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
            ...(p.independentMissions && !par ? { independentMissions: true } : {}),
            ...(par && par.independentMissions ? { parentIndependentMode: true } : {}),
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
    const isFull = detail === 'full';
    const projectView = isFull
      ? (includeTree
        ? enriched
        : { ...enriched, workspaces: (enriched.workspaces || []).map((w) => ({ ...w, snapshot: summarizeSnapshot(w.snapshot, false) })) })
      : compactProjectForStatus(enriched, { includeTree, includeArchived, focusNode });
    const parent = parentOf(proj);
    if (parent) {
      const parentMaster = (parent.nodes || []).find((n) => n.role === 'master' && !n.archived) || null;
      const parentLive = parentMaster && liveSessionOf(parentMaster.machine, parentMaster.sessionId);
      const subMaster = (proj.nodes || []).find((n) => n.role === 'master' && !n.archived) || null;
      projectView.parentSummary = {
        id: parent.id, name: parent.name,
        independentMissions: Boolean(parent.independentMissions),
        ...(parent.independentMissions ? { modeNote: '父课题当前处于独立模式（主控仅作讨论）：所有会话请在本子局内部闭环运行，看门狗仅向本局 Sub-Master 汇报，无需上报父课题' } : {}),
        hasBoundMaster: Boolean(parentMaster && parentMaster.sessionId),
        masterLiveState: parentLive ? parentLive.state : (parentMaster ? (parentMaster.sessionId ? 'offline' : 'spawning') : ''),
        parentBoardSeq: board.latestSeq(parent.id),
        parentLastReadSeq: (subMaster && subMaster.parentLastReadSeq) || 0,
      };
      projectView.siblings = parent.independentMissions
        ? []
        : data.projects.filter((p) => p.parentId === parent.id && p.id !== proj.id)
          .map((p) => ({ id: p.id, name: p.name, mentionAlias: p.mentionAlias || '',
            mentionToken: `@${p.id}`, status: p.status || (p.watchdogPaused ? 'paused' : 'active') }));
    } else {
      projectView.missions = compactMissions(data.projects.filter((p) => p.parentId === proj.id));
    }
    const warning = unboundMasterWarning(proj);
    const masterGuard = (selfNode && selfNode.role === 'master' && enriched.strictMaster)
      ? {
          strictMaster: true,
          rule: '已开启「主控禁动手」：仅允许读写 .md、git/只读命令、ame-mesh 调度与 hpc 只读查询；写代码/跑脚本/投算例请派给 Worker。',
        }
      : null;
    const selfEnriched = selfNode ? enriched.nodes.find((n) => n.id === selfNode.id) : null;
    const selfView = selfEnriched ? (isFull ? selfEnriched : compactNodeForStatus(selfEnriched)) : null;
    return {
      ok: true,
      detail: isFull ? 'full' : 'compact',
      project: projectView,
      self: selfView,
      ...(masterBound ? { masterBound: true } : {}),
      ...(warning ? { warning } : {}),
      ...(masterGuard ? { masterGuard } : {}),
      roleCatalog,
      pools,
      machines: machList,
    };
  }

  function configureWorkspaces({
    projectId,
    projectName,
    parentId,
    independentMissions,
    workspaces,
    deliveryGate,
    maxAutoJudge,
    lock,
    userApproved = false,
    reason = '',
    fromNodeId,
    fromMachine,
    fromSessionId,
    callerCwd,
    _origin = '',
  } = {}) {
    const isUiOrigin = _origin === 'ui';
    const resolved = resolveCaller({
      projectId,
      nodeId: fromNodeId,
      machine: fromMachine,
      sessionId: fromSessionId,
      callerCwd,
    });
    if (resolved.node && resolved.node.role !== 'master' && (!resolved.project || resolved.project.mode !== 'cowork')) {
      return { ok: false, msg: '仅 Master 主控节点有权配置项目工作区安全围栏' };
    }
    // 1a: a caller already owning a node in another active project must not touch this one at all.
    if (resolved.isCrossProject) {
      const fromName = (resolved.sourceProject && (resolved.sourceProject.name || resolved.sourceProject.id)) || '其他活跃项目';
      return {
        ok: false,
        crossProject: true,
        msg: `跨项目身份串台已拦截：当前会话归属「${fromName}」，不能配置目标项目 ${resolved.project.id} 的工作区围栏；请核对 projectId，或改用目标项目自身的 Master 会话。`,
      };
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
      const r = saveProject({
        name: projectName || `协同项目 ${new Date().toISOString().slice(5, 10)}`,
        parentId: resolvedParentId,
        ...(typeof independentMissions === 'boolean' ? { independentMissions } : {}),
      });
      if (!r.ok) return r;
      proj = data.projects.find((x) => x.id === r.project.id);
    } else if (typeof parentId === 'string' || typeof independentMissions === 'boolean') {
      saveProject({
        id: proj.id,
        ...(typeof parentId === 'string' ? { parentId } : {}),
        ...(typeof independentMissions === 'boolean' ? { independentMissions } : {}),
      });
    }
    if (!proj) return { ok: false, msg: '找不到所属项目' };

    const activeMasterBound = (proj.nodes || []).some((n) => n && !n.archived && n.role === 'master' && Boolean(n.sessionId));
    if (!isUiOrigin && fromSessionId && !resolved.node && activeMasterBound
      && Array.isArray(workspaces) && workspaces.length) {
      return {
        ok: false,
        unregistered: true,
        msg: `未登记会话（${shortSidLabel(fromSessionId)}）无权改动已绑定 Master 的项目 ${proj.id} 的安全围栏；请先补绑：mesh_status(projectId="${proj.id}", sessionId="<当前会话UUID>")，或改用 UI 操作。`,
      };
    }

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
      const bindFailMsg = bindConflictMessage(bindRes, proj, fromSessionId);
      if (bindFailMsg) {
        return { ok: false, masterBound: false, ...(bindRes.conflict ? { conflictProjectId: bindRes.conflictProjectId } : {}), msg: bindFailMsg };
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
      } else {
        const bindFailMsg = bindConflictMessage(bindRes, proj, fromSessionId);
        if (bindFailMsg) {
          return { ok: false, masterBound: false, ...(bindRes.conflict ? { conflictProjectId: bindRes.conflictProjectId } : {}), msg: bindFailMsg };
        }
      }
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
    proj.workspacesLocked = proj.mode === 'cowork' ? lock === true : lock !== false;
    proj.updatedAt = Date.now();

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

  return { collectAvailableFolders, scopedViewFor, configureWorkspaces };
}

module.exports = { createTopologyViews };
