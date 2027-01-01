// AmeMesh Swarm tracks & tasks: track records, track management and task board.
'use strict';
const { cleanStr, normalizeStrArray, idGen, mentionTokenOf } = require('../helpers');
const { recordHistoricalBoundaries } = require('../git-baseline-sync');

function createSwarmTasks(ctx, { boardProxies, postBoard }) {
  const {
    save,
    board,
    enrichProject,
    resolveCaller,
  } = ctx;

  function sanitizeTrackId(raw) {
    const s = cleanStr(raw, 32).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return s || '';
  }

  // A node reused for another task (claim) takes that task's contract, so gitAudit, review and the verifier
  // follow the task it is now doing instead of the one it was spawned for. Empty task fields keep the node's.
  // rawBaseline: the agent's git snapshot at claim time, the new diff base for this task.
  function adoptTaskContract(proj, task, rawBaseline) {
    const owner = (proj.nodes || []).find((n) => n && n.id === task.ownerNodeId && !n.archived);
    if (!owner) return;
    if (task.boundaries && task.boundaries.length) {
      recordHistoricalBoundaries(owner, task.boundaries);
      owner.boundaries = [...task.boundaries];
    }
    if (task.doneWhen && task.doneWhen.length) owner.doneWhen = [...task.doneWhen];
    if (task.checks && task.checks.length) owner.checks = [...task.checks];
    if (task.verifierNodeId) owner.verifierNodeId = task.verifierNodeId;
    owner.currentTaskId = task.id;
    if (rawBaseline && typeof rawBaseline === 'object' && rawBaseline.isGit && Array.isArray(rawBaseline.changedFiles)) {
      const files = rawBaseline.changedFiles.map((x) => cleanStr(String(x || ''), 300)).filter(Boolean).slice(0, 200);
      const fp = {};
      const rawFp = rawBaseline.fingerprints && typeof rawBaseline.fingerprints === 'object' ? rawBaseline.fingerprints : {};
      for (const f of files) if (typeof rawFp[f] === 'string' && rawFp[f].length <= 64) fp[f] = rawFp[f];
      const headSha = typeof rawBaseline.headSha === 'string' && /^[0-9a-f]{40}$/i.test(rawBaseline.headSha) ? rawBaseline.headSha : '';
      owner.gitBaseline = { files, fingerprints: fp, headSha, capturedAt: Date.now(), taskId: task.id };
    }
    owner.updatedAt = Date.now();
  }

  // A task's track may be written as an existing lane / track name (visual lanes have opaque ids); otherwise an id.
  function trackRef(proj, raw) {
    const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    const want = norm(cleanStr(raw, 48));
    const hit = want && (proj.tracks || []).find((t) => t && norm(t.name) === want);
    return hit ? hit.id : (sanitizeTrackId(raw) || 'main');
  }

  const TRACK_SUMMARY_MAX = 160;
  const TRACK_DESC_MAX = 4000;

  function ensureTrackRecord(proj, trackId, opts = {}) {
    proj.tracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    const id = sanitizeTrackId(trackId) || 'main';
    let tr = proj.tracks.find((x) => x && x.id === id);
    if (!tr) {
      tr = {
        id,
        name: cleanStr(opts.name, 48) || (id === 'main' ? '主线' : id),
        leadNodeId: cleanStr(opts.leadNodeId, 60),
        channel: cleanStr(opts.channel, 40) || id,
        ...(cleanStr(opts.summary, TRACK_SUMMARY_MAX) ? { summary: cleanStr(opts.summary, TRACK_SUMMARY_MAX) } : {}),
        desc: cleanStr(opts.desc, TRACK_DESC_MAX),
        order: Number.isFinite(opts.order) ? opts.order : (id === 'main' ? 0 : proj.tracks.length + 1),
        createdAt: Date.now(),
      };
      proj.tracks.push(tr);
    }
    return tr;
  }

  function manageTrack(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    proj.tracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    const action = cleanStr(d.action, 20) || 'list';

    const resolveNodeRef = (raw) => {
      const val = cleanStr(raw, 60);
      if (!val) return '';
      const matched = (proj.nodes || []).find((n) => n.id === val || n.alias === val);
      return matched ? matched.id : val;
    };

    if (action === 'list') {
      const ep = enrichProject(proj);
      return { ok: true, tracks: ep.tracks, project: ep };
    }

    const fromUi = d._origin === 'ui';

    if (action === 'upsert' || action === 'add' || action === 'update') {
      const rawId = sanitizeTrackId(d.trackId || d.id || d.channel || d.name);
      const id = rawId || (d.name ? `sub-${Date.now().toString(36).slice(-4)}` : '');
      if (!id) return { ok: false, msg: '泳道 ID 或名称不能为空' };
      const existing = proj.tracks.find((x) => x && x.id === id);
      const name = cleanStr(d.name, 48) || (existing ? existing.name : (id === 'main' ? '主线' : id));
      const leadNodeId = typeof d.leadNodeId === 'string' ? resolveNodeRef(d.leadNodeId) : (existing ? existing.leadNodeId : '');
      const rawCh = typeof d.channel === 'string' && d.channel.trim()
        ? cleanStr(d.channel, 40).replace(/^#+/, '').toLowerCase()
        : (existing ? existing.channel : id);
      const channel = (id === 'main') ? 'main' : (rawCh || id);
      const rawSummary = typeof d.summary === 'string' ? d.summary.trim() : null;
      const summary = rawSummary !== null ? cleanStr(rawSummary, TRACK_SUMMARY_MAX) : (existing ? (existing.summary || '') : '');
      const rawDesc = typeof d.desc === 'string' ? d.desc.trim() : null;
      const desc = rawDesc !== null ? cleanStr(rawDesc, TRACK_DESC_MAX) : (existing ? existing.desc : '');
      const warnings = [];
      if (rawSummary !== null && rawSummary.length > TRACK_SUMMARY_MAX) {
        warnings.push(`一句话总结(summary)超过 ${TRACK_SUMMARY_MAX} 字（原 ${rawSummary.length} 字），已在第 ${TRACK_SUMMARY_MAX} 字处截断`);
      }
      if (rawDesc !== null && rawDesc.length > TRACK_DESC_MAX) {
        warnings.push(`展开说明(desc)超过 ${TRACK_DESC_MAX} 字（原 ${rawDesc.length} 字），已在第 ${TRACK_DESC_MAX} 字处截断`);
      }
      const order = Number.isFinite(d.order) ? d.order : (existing ? existing.order : (id === 'main' ? 0 : proj.tracks.length + 1));
      const defaultMachine = (resolved.node && resolved.node.machine) || cleanStr(d.fromMachine || d.machine, 60);

      if (existing) {
        if (existing.visual && existing.createdByUser && !fromUi) {
          const normEq = (a, b) => String(a || '').normalize('NFKC').trim() === String(b || '').normalize('NFKC').trim();
          const wantsName = typeof d.name === 'string' && d.name.trim() && !normEq(d.name, existing.name);
          const wantsSummary = rawSummary !== null && !normEq(summary, existing.summary);
          const wantsDesc = rawDesc !== null && !normEq(desc, existing.desc);
          const wantsParent = (typeof d.parentTrackId === 'string' || typeof d.parent === 'string')
            && cleanStr(d.parentTrackId || d.parent, 48)
            && cleanStr(d.parentTrackId || d.parent, 48) !== (existing.parentTrackId || 'main');
          const wantsDocs = Array.isArray(d.docs);
          if (wantsName || wantsSummary || wantsDesc || wantsParent || wantsDocs) {
            return {
              ok: false,
              userOwned: true,
              msg: '这条泳道分支由用户创建，Master/Agent 不能修改其名称、总结、说明、归属或文档；仅可调整状态（planned=true/false 或 done=true/false）。',
            };
          }
          if (typeof d.planned === 'boolean') existing.planned = d.planned;
          if (typeof d.done === 'boolean') existing.manualDone = d.done;
          save();
          const ep = enrichProject(proj);
          return { ok: true, track: ep.tracks.find((x) => x.id === id), tracks: ep.tracks, project: ep };
        }
        existing.name = name;
        existing.leadNodeId = existing.visual ? '' : leadNodeId;
        existing.channel = existing.visual ? 'main' : channel;
        if (rawSummary !== null) {
          if (summary) existing.summary = summary;
          else delete existing.summary;
        }
        existing.desc = desc;
        existing.order = order;
        if (existing.visual) {
          if (typeof d.planned === 'boolean') existing.planned = d.planned;
          if (typeof d.done === 'boolean') existing.manualDone = d.done;
          if (typeof d.parentTrackId === 'string' || typeof d.parent === 'string') {
            const rawP = cleanStr(d.parentTrackId || d.parent, 48);
            const normP = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
            let nextParent = 'main';
            if (rawP && rawP !== 'main' && rawP !== '主线') {
              const hit = proj.tracks.find((x) => x && (x.id === rawP || normP(x.name) === normP(rawP)));
              if (hit && hit.id !== existing.id) {
                // Prevent parent cycles
                let cur = hit.id;
                let cyclic = false;
                const seen = new Set([existing.id]);
                while (cur && cur !== 'main') {
                  if (seen.has(cur)) { cyclic = true; break; }
                  seen.add(cur);
                  const nodeT = proj.tracks.find((x) => x && x.id === cur);
                  cur = nodeT && nodeT.visual ? nodeT.parentTrackId : '';
                }
                if (!cyclic) nextParent = hit.id;
              }
            }
            existing.parentTrackId = nextParent;
          }
          if (Array.isArray(d.docs)) {
            const prevDocs = Array.isArray(existing.docs) ? existing.docs : [];
            existing.docs = d.docs
              .slice(0, 20)
              .map((it) => (typeof it === 'string' ? { path: it } : (it && typeof it === 'object' ? it : null)))
              .filter((x) => x && cleanStr(x.path, 400))
              .map((x) => {
                const p = cleanStr(x.path, 400);
                const prev = prevDocs.find((pd) => pd && pd.path === p) || null;
                const mach = cleanStr(x.machine, 60) || (prev && prev.machine) || defaultMachine;
                const note = cleanStr(x.note, 200) || (x.note === undefined && prev && prev.note ? prev.note : '');
                return { machine: mach, path: p, ...(note ? { note } : {}) };
              });
          }
        }
      } else {
        if (proj.tracks.length >= 24) return { ok: false, msg: '项目泳道数量已达上限 (24)' };
        proj.tracks.push({ id, name, leadNodeId, channel, ...(summary ? { summary } : {}), desc, order, createdAt: Date.now() });
      }

      // 子泳道自动建立同名黑板频道，并仅订阅小队长（绝不自动订阅主 Master）
      if (id !== 'main' && !(existing && existing.visual) && channel && channel !== 'main' && /^[A-Za-z0-9_\u4e00-\u9fa5-]{1,32}$/.test(channel)) {
        const chList = board.getChannels(proj.id);
        const hasCh = chList.some((c) => String(c.name || '').toLowerCase() === channel && !c.archived);
        if (!hasCh) {
          board.append(proj.id, {
            channel,
            kind: 'control',
            agent: '泳道管理',
            nodeId: null,
            text: `[频道控制] 创建子泳道频道 #${channel}（${name}）`,
            control: { op: 'channel_create', channel, desc: desc || `子项目泳道：${name}` },
          });
        }
        if (leadNodeId) {
          const leadNode = (proj.nodes || []).find((n) => n.id === leadNodeId);
          if (!leadNode || leadNode.role !== 'master') {
            const chObj = board.getChannels(proj.id).find((c) => String(c.name || '').toLowerCase() === channel);
            const alreadySub = chObj && Array.isArray(chObj.subscribers) && chObj.subscribers.includes(leadNodeId);
            if (!alreadySub) {
              board.append(proj.id, {
                channel,
                kind: 'control',
                agent: '泳道管理',
                nodeId: null,
                text: `[频道控制] 子泳道负责人 ${leadNodeId} 自动订阅频道 #${channel}`,
                control: { op: 'channel_subscribe', channel, nodeId: leadNodeId },
              });
            }
          }
        }
      }

      save();
      const ep = enrichProject(proj);
      return { ok: true, ...(warnings.length ? { warning: warnings.join('；') } : {}), track: ep.tracks.find((x) => x.id === id), tracks: ep.tracks, project: ep };
    }

    if (action === 'remove') {
      const id = sanitizeTrackId(d.trackId || d.id);
      if (!id || id === 'main') return { ok: false, msg: '默认主线泳道 main 不可删除' };
      const target = proj.tracks.find((x) => x && x.id === id);
      if (target && target.visual && target.createdByUser && !fromUi) {
        return { ok: false, userOwned: true, msg: '这条泳道分支由用户创建，Master/Agent 不能删除；如需收口请调用 track_upsert(trackId=..., done=true) 标记完成。' };
      }
      const before = proj.tracks.length;
      proj.tracks = proj.tracks.filter((x) => x && x.id !== id);
      for (const t of proj.tasks || []) {
        if ((t.track || 'main') === id) {
          t.track = 'main';
          t.updatedAt = Date.now();
        }
      }
      for (const n of proj.nodes || []) if (n && n.lane === id) delete n.lane;
      if (proj.tracks.length === before && !(proj.tasks || []).some((t) => t.track === id)) {
        // Still save in case tasks were migrated
      }
      save();
      const ep = enrichProject(proj);
      return { ok: true, tracks: ep.tracks, project: ep };
    }

    return { ok: false, msg: '未知的 track 操作：' + action };
  }

  async function manageTask(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    proj.tasks = proj.tasks || [];
    const action = cleanStr(d.action, 20) || 'list';
    // Phase 1a: cross-project task writes are rejected; read-only actions stay available.
    if (resolved.isCrossProject && action !== 'list' && action !== 'track_list') {
      const fromName = (resolved.sourceProject && (resolved.sourceProject.name || resolved.sourceProject.id)) || '其他活跃项目';
      return {
        ok: false,
        crossProject: true,
        msg: `跨项目任务写入暂未开放（Phase 1a）：当前会话归属「${fromName}」，不能修改项目 ${proj.id} 的任务；请核对 projectId。`,
      };
    }

    if (action !== 'list' && action !== 'track_list' && resolved.node) resolved.node.lastActAt = Date.now(); // answers an @ (W7)
    const resolveOwnerId = (rawOwner) => {
      const val = cleanStr(rawOwner, 60);
      if (!val) return '';
      const matched = (proj.nodes || []).find((n) => n.id === val || n.alias === val);
      return matched ? matched.id : val;
    };

    if (action === 'track_list') return manageTrack({ ...d, action: 'list' });
    if (action === 'track_upsert') return manageTrack({ ...d, action: 'upsert' });
    if (action === 'track_remove') return manageTrack({ ...d, action: 'remove' });

    if (action === 'list') {
      return { ok: true, tasks: proj.tasks, tracks: enrichProject(proj).tracks, project: enrichProject(proj) };
    }

    if (action === 'add') {
      const title = cleanStr(d.title, 200);
      if (!title) return { ok: false, msg: '任务标题不能为空' };
      if (proj.tasks.length >= 200) return { ok: false, msg: '项目任务数量已达上限 (200)' };
      const now = Date.now();
      const trackId = trackRef(proj, d.track);
      if (trackId !== 'main') ensureTrackRecord(proj, trackId);
      const task = {
        id: cleanStr(d.taskId || d.id, 40) || idGen('task'),
        title,
        desc: cleanStr(d.desc, 2000),
        track: trackId,
        phase: cleanStr(d.phase, 60),
        milestone: Boolean(d.milestone),
        ownerNodeId: resolveOwnerId(d.ownerNodeId),
        status: ['pending', 'in_progress', 'review', 'done', 'blocked'].includes(d.status) ? d.status : 'pending',
        ...(d.status === 'blocked' && d.blockReason ? { blockReason: cleanStr(d.blockReason, 40) } : {}),
        ...(d.status === 'blocked' && d.waitingDecisionId ? { waitingDecisionId: cleanStr(d.waitingDecisionId, 60) } : {}),
        blockedBy: normalizeStrArray(d.blockedBy, 20, 40),
        boundaries: normalizeStrArray(d.boundaries, 40, 300),
        doneWhen: normalizeStrArray(d.doneWhen, 30, 400),
        checks: normalizeStrArray(d.checks, 20, 300),
        ...(d.verifierNodeId ? { verifierNodeId: resolveOwnerId(d.verifierNodeId) } : {}),
        boardRefs: Array.isArray(d.boardRefs)
          ? d.boardRefs.map((x) => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0)
          : [],
        artifacts: normalizeStrArray(d.artifacts, 20, 400),
        missionId: cleanStr(d.missionId, 60),
        rejectNote: cleanStr(d.rejectNote, 2000),
        createdAt: now,
        updatedAt: now,
      };
      proj.tasks.push(task);
      save();
      return { ok: true, task, tasks: proj.tasks, project: enrichProject(proj) };
    }

    const targetId = cleanStr(d.taskId || d.id, 40);
    const task = proj.tasks.find((t) => t.id === targetId);
    if (!task) return { ok: false, msg: '找不到指定任务' };

    if (action === 'claim') {
      const hasPendingDep = (task.blockedBy || []).some((depId) => {
        const dep = proj.tasks.find((x) => x.id === depId);
        return dep && dep.status !== 'done';
      });
      if (hasPendingDep) {
        return { ok: false, msg: '前置依赖任务尚未完成，无法认领' };
      }
      const ownerId = (resolved.node && resolved.node.id) || resolveOwnerId(d.ownerNodeId || d.nodeId);
      if (ownerId) task.ownerNodeId = ownerId;
      if (task.status === 'pending') task.status = 'in_progress';
      task.updatedAt = Date.now();
      adoptTaskContract(proj, task, d.gitBaseline);
      save();
      return { ok: true, task, tasks: proj.tasks, project: enrichProject(proj) };
    }

    if (action === 'update') {
      const prevStatus = task.status;
      if (typeof d.title === 'string' && d.title.trim()) task.title = cleanStr(d.title, 200);
      if (typeof d.desc === 'string') task.desc = cleanStr(d.desc, 2000);
      if (typeof d.track === 'string') {
        const nextTrack = trackRef(proj, d.track);
        task.track = nextTrack;
        if (nextTrack !== 'main') ensureTrackRecord(proj, nextTrack);
      }
      if (typeof d.phase === 'string') task.phase = cleanStr(d.phase, 60);
      if (typeof d.milestone === 'boolean') task.milestone = d.milestone;
      if (typeof d.ownerNodeId === 'string') task.ownerNodeId = resolveOwnerId(d.ownerNodeId);
      if (['pending', 'in_progress', 'review', 'done', 'blocked'].includes(d.status)) task.status = d.status;
      if (task.status !== 'blocked') {
        delete task.blockReason;
        delete task.waitingDecisionId;
        delete task.prevStatusBeforeDecision;
      } else {
        if (typeof d.blockReason === 'string') {
          const br = cleanStr(d.blockReason, 40);
          if (br) task.blockReason = br;
          else delete task.blockReason;
        }
        if (typeof d.waitingDecisionId === 'string') {
          const wd = cleanStr(d.waitingDecisionId, 60);
          if (wd) task.waitingDecisionId = wd;
          else delete task.waitingDecisionId;
        }
      }
      if (Array.isArray(d.blockedBy)) task.blockedBy = normalizeStrArray(d.blockedBy, 20, 40);
      if (Array.isArray(d.boundaries)) task.boundaries = normalizeStrArray(d.boundaries, 40, 300);
      if (Array.isArray(d.doneWhen)) task.doneWhen = normalizeStrArray(d.doneWhen, 30, 400);
      if (Array.isArray(d.checks)) task.checks = normalizeStrArray(d.checks, 20, 300);
      if (typeof d.verifierNodeId === 'string') task.verifierNodeId = resolveOwnerId(d.verifierNodeId);
      if (Array.isArray(d.boardRefs)) {
        task.boardRefs = d.boardRefs.map((x) => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0);
      }
      if (Array.isArray(d.artifacts)) task.artifacts = normalizeStrArray(d.artifacts, 20, 400);
      if (ctx.federation) ctx.federation.onTaskUpdate(proj, task, prevStatus, d);
      task.updatedAt = Date.now();
      save();

      const epTracks = enrichProject(proj).tracks || [];
      const findTrack = (tid) => epTracks.find((x) => x.id === (tid || 'main')) || null;
      const srcTrackId = task.track || 'main';
      const srcTrack = findTrack(srcTrackId);
      const srcIsSubTrack = srcTrackId !== 'main' && !(srcTrack && srcTrack.visual); // visual lanes stay under the main Master's rules
      const masterNode = (proj.nodes || []).find((n) => n.role === 'master') || null;
      const unlockedTasks = [];
      let notifiedMasterOnMain = false;

      if (prevStatus !== 'done' && task.status === 'done') {
        for (const t of proj.tasks) {
          if (t.status !== 'pending' || !Array.isArray(t.blockedBy) || !t.blockedBy.includes(task.id)) continue;
          const allDepsDone = t.blockedBy.every((depId) => {
            const dep = proj.tasks.find((x) => x.id === depId);
            return dep && dep.status === 'done';
          });
          if (allDepsDone) {
            const dstTrackId = t.track || 'main';
            const dstTrack = findTrack(dstTrackId);
            const isCrossTrack = srcTrackId !== dstTrackId;
            const targetChannel = dstTrackId === 'main' ? 'main' : ((dstTrack && dstTrack.channel) || dstTrackId);
            const leadNode = dstTrack && dstTrack.leadNodeId
              ? (proj.nodes || []).find((n) => n.id === dstTrack.leadNodeId || n.alias === dstTrack.leadNodeId)
              : null;
            const ownerNode = (t.ownerNodeId && (proj.nodes || []).find((n) => !n.archived && (n.id === t.ownerNodeId || n.alias === t.ownerNodeId))) ||
              (dstTrackId === 'main' ? masterNode : (leadNode || masterNode)) || null;
            const missionTarget = t.missionId && boardProxies(proj).find((p) => p.id === t.missionId);
            const prefix = missionTarget ? `@${missionTarget.id} ` : (ownerNode ? `${mentionTokenOf(ownerNode)} ` : '');
            const upstreamArtifacts = Array.isArray(task.artifacts) && task.artifacts.length
              ? `\n上游产物：${task.artifacts.slice(0, 6).join('、')}`
              : '';
            const downstreamDoneWhen = Array.isArray(t.doneWhen) && t.doneWhen.length
              ? `\n验收要求：${t.doneWhen.slice(0, 4).join('；')}`
              : '';
            const isDirectHandoff = Boolean(t.ownerNodeId && ownerNode && (!masterNode || ownerNode.id !== masterNode.id));
            if (isDirectHandoff && ownerNode.reviewStatus !== 'running') {
              ownerNode.reviewStatus = 'running';
              ownerNode.updatedAt = Date.now();
            }
            const crossNote = isCrossTrack
              ? `[跨泳道解锁] 泳道「${(srcTrack && srcTrack.name) || srcTrackId}」的前置任务 [${task.id}] 已完成，任务 [${t.id}]「${t.title}」已自动解锁，可开始执行。${upstreamArtifacts}${downstreamDoneWhen}`
              : `${isDirectHandoff ? '[流水线自动接力] ' : ''}前置任务 [${task.id}] 已完成，任务 [${t.id}]「${t.title}」已自动解锁，可开始执行。${upstreamArtifacts}${downstreamDoneWhen}`;
            await postBoard({
              projectId: proj.id,
              channel: targetChannel,
              agent: '任务调度',
              kind: 'task',
              text: `${prefix}${crossNote}`,
              artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
            });
            if (targetChannel === 'main' && masterNode && ownerNode && ownerNode.id === masterNode.id) {
              notifiedMasterOnMain = true;
            }
            unlockedTasks.push(t);
          }
        }
        // 子泳道的关键里程碑完成时，自动向主线汇报（不依赖是否有下游任务）
        if (srcIsSubTrack && task.milestone && !notifiedMasterOnMain) {
          const masterPrefix = masterNode ? `${mentionTokenOf(masterNode)} ` : '';
          await postBoard({
            projectId: proj.id,
            channel: 'main',
            agent: '任务调度',
            kind: 'task',
            text: `${masterPrefix}[里程碑达成] 子泳道「${(srcTrack && srcTrack.name) || srcTrackId}」的关键节点 [${task.id}]「${task.title}」已完成。`,
          });
        }
      } else if (prevStatus !== 'blocked' && task.status === 'blocked' && srcIsSubTrack) {
        // 子泳道任务受阻时自动向主线呼救
        const masterPrefix = masterNode ? `${mentionTokenOf(masterNode)} ` : '';
        await postBoard({
          projectId: proj.id,
          channel: 'main',
          agent: '任务调度',
          kind: 'task',
          text: `${masterPrefix}[子泳道受阻] 泳道「${(srcTrack && srcTrack.name) || srcTrackId}」的任务 [${task.id}]「${task.title}」标记为受阻，请关注或介入协调。`,
        });
      }
      return { ok: true, task, unlockedTasks, tasks: proj.tasks, project: enrichProject(proj) };
    }

    if (action === 'remove') {
      proj.tasks = proj.tasks.filter((t) => t.id !== targetId);
      save();
      return { ok: true, tasks: proj.tasks, project: enrichProject(proj) };
    }

    return { ok: false, msg: '未知的 task 操作：' + action };
  }

  return { manageTrack, manageTask };
}

module.exports = { createSwarmTasks };
