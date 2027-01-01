// AmeMesh Swarm blackboard: mission proxies, parent-master access, peer boundaries,
// board post/read and channel management.
'use strict';
const { formatWakePrompt } = require('../../mesh-board');
const {
  cleanStr,
  normalizeStrArray,
  normFolderPath,
  shortSidLabel,
  evaluateGitAudit,
  formatAuditWarnings,
  advanceReadCursorOnOwnPost,
} = require('../helpers');
const { parseStatusTag, HANDIN_HINT } = require('../post-status');
const { refreshNodeBaseline } = require('../git-baseline-sync');

function createSwarmBoard(ctx, { deliverToNode, laneOfEntry }) {
  const {
    notify,
    save,
    board,
    liveSessionOf,
    enrichProject,
    ensureMasterSessionBind,
    resolveCaller,
  } = ctx;

  function boardProxies(proj) {
    const used = new Set((proj.nodes || []).flatMap((n) => [n.id, n.alias, n.role, liveSessionOf(n.machine, n.sessionId)?.label]).filter(Boolean).map((s) => s.toLowerCase()));
    const proxies = ctx.getMissionProxies(proj);
    used.add('master');
    for (const p of proxies) used.add(p.id.toLowerCase());
    return proxies.map((p) => {
      const alias = p.alias && !used.has(p.alias.toLowerCase()) ? p.alias : '';
      used.add(p.id.toLowerCase());
      if (alias) used.add(alias.toLowerCase());
      return { ...p, alias };
    });
  }

  function parentAccess(resolved) {
    return Boolean(resolved.isCrossProject && resolved.sourceProject && resolved.sourceNode
      && resolved.sourceNode.role === 'master' && !resolved.sourceNode.archived
      && resolved.sourceProject.parentId === resolved.project.id
      && !resolved.project.independentMissions);
  }

  function collectPeerBoundaries(proj, node) {
    if (!proj || !Array.isArray(proj.nodes) || !node || !node.machine || !node.cwd) return [];
    const targetCwd = normFolderPath(node.cwd);
    if (!targetCwd) return [];
    const nodeStartAt = node.createdAt || 0;
    const seen = new Set();
    const out = [];
    for (const n of proj.nodes) {
      if (!n || n.id === node.id) continue;
      if (n.machine !== node.machine) continue;
      if (!n.cwd || normFolderPath(n.cwd) !== targetCwd) continue;
      if (n.archived && (n.updatedAt || 0) < nodeStartAt) continue;
      const peerLists = [
        ...(Array.isArray(n.boundaries) ? n.boundaries : []),
        ...(Array.isArray(n.historicalBoundaries) ? n.historicalBoundaries : []),
      ];
      if (!peerLists.length) continue;
      for (const b of peerLists) {
        const s = String(b || '').trim();
        if (s && !seen.has(s)) {
          seen.add(s);
          out.push(s);
        }
      }
    }
    return out;
  }

  async function postBoard(d = {}, internal = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    const isUiOrigin = d._origin === 'ui';
    const rawKind = cleanStr(d.kind, 20) || 'post';
    if (proj.status === 'completed' && !isUiOrigin && rawKind !== 'system' && rawKind !== 'watchdog' && d.allowCompleted !== true) {
      return {
        ok: false,
        completed: true,
        projectId: proj.id,
        msg: `项目「${proj.name}」（${proj.id}）已结项，无法继续发帖；如需续做请先调用 mesh_trigger(action="project_reopen") 重开，或新开项目。`,
      };
    }
    // Phase 1a: cross-project writes are rejected. (Phase 1b will allow Sub-Master -> parent board.)
    const proxySource = parentAccess(resolved);
    if (resolved.isCrossProject && !proxySource && !isUiOrigin) {
      if (proj.independentMissions && resolved.sourceProject && resolved.sourceProject.parentId === proj.id) {
        return {
          ok: false,
          crossProject: true,
          independentMode: true,
          msg: `父课题「${proj.name}」当前处于独立模式（主项目 Master 仅作讨论，子局会话内部独立运行），请直接在本子局黑板协同，无需写入父黑板。`,
        };
      }
      const fromName = (resolved.sourceProject && (resolved.sourceProject.name || resolved.sourceProject.id)) || '其他活跃项目';
      return {
        ok: false,
        crossProject: true,
        msg: `跨项目写入暂未开放（Phase 1a）：当前会话归属「${fromName}」，不能直接写入项目 ${proj.id} 的黑板；请传本项目的 projectId，或改用 UI 发帖。`,
      };
    }

    const rawMachine = d.fromMachine || d.machine;
    const rawSession = d.fromSessionId || d.sessionId;
    let fromNode = proxySource ? resolved.sourceNode : (resolved.node || null);
    let unregisteredSession = '';
    if (!fromNode && rawMachine && rawSession) {
      const bindRes = ensureMasterSessionBind(proj, {
        machine: rawMachine,
        sessionId: rawSession,
        callerCwd: d.callerCwd || d.cwd,
        callerNodeId: d.fromNodeId || d.nodeId,
      });
      if (bindRes.node) {
        fromNode = bindRes.node;
      } else if (!isUiOrigin && (bindRes.conflict || bindRes.existingMaster || bindRes.slotMismatch)) {
        // Allowed to post (keeps existing agent flows working) but never impersonates Master/管理员.
        unregisteredSession = rawSession;
      }
    }

    let text = cleanStr(d.text, 12000);
    if (!text) return { ok: false, msg: '发帖内容不能为空' };

    const kind = cleanStr(d.kind, 20) || 'post';
    const shouldAudit = Boolean(d.done || kind === 'report' || d.gitAudit);
    const auditRes = shouldAudit
      ? evaluateGitAudit(fromNode, d.gitAudit, d.boundaries, collectPeerBoundaries(proxySource ? resolved.sourceProject : proj, fromNode))
      : null;
    const warnings = formatAuditWarnings(auditRes);
    if (warnings.length) {
      text = `${text}\n${warnings.join('\n')}`;
    }

    const unregisteredLabel = unregisteredSession ? `未登记会话 ${shortSidLabel(unregisteredSession)}` : '';
    // 「管理员」 is reserved for the trusted Web UI entry (`_origin === 'ui'`) or a truly internal call
    // that carries neither session nor machine. An agent RPC caller that knows its machine must never
    // be labelled as the human 管理员.
    const allowAdminLabel = isUiOrigin || (!rawMachine && !rawSession);
    let agentName;
    if (unregisteredSession) {
      agentName = unregisteredLabel;
    } else if (proxySource) {
      agentName = `${resolved.sourceProject.name} / ${fromNode.alias || fromNode.id}`;
    } else if (fromNode) {
      agentName = fromNode.alias || fromNode.id;
    } else if (allowAdminLabel) {
      agentName = cleanStr(d.agent, 60) || '管理员';
    } else {
      const claimed = cleanStr(d.agent, 60);
      agentName = (claimed && claimed !== '管理员') ? claimed : '未登记会话';
    }
    const artifacts = normalizeStrArray(d.artifacts, 20, 400);
    const entry = board.append(proj.id, {
      channel: cleanStr(d.channel, 40) || 'main',
      kind,
      agent: agentName,
      nodeId: proxySource ? resolved.sourceProject.id : (fromNode ? fromNode.id : null),
      ...(proxySource ? { excludeId: resolved.sourceProject.id, crossProject: { fromProjectId: resolved.sourceProject.id,
        fromProjectName: resolved.sourceProject.name, fromNodeId: fromNode.id, fromAlias: fromNode.alias || '' } } : {}),
      text,
      ...(Array.isArray(d.mentions) ? { mentions: d.mentions } : {}),
      ...(typeof d.mentionAll === 'boolean' ? { mentionAll: d.mentionAll } : {}),
      ...(d.skipTextMentionParse === true ? { skipTextMentionParse: true } : {}),
      ...(d.decisionId ? { decisionId: cleanStr(d.decisionId, 60) } : {}),
      ...(Array.isArray(d.supersedes) ? { supersedes: d.supersedes } : {}),
      artifacts,
      done: Boolean(d.done),
      audit: auditRes,
    });

    const isAutoForward = d.autoForward === true;
    if (fromNode) {
      if (!proxySource && !isUiOrigin) {
        ctx.hpcAlerts?.acknowledge(proj, fromNode, entry);
        ctx.hpcIdle?.acknowledge(proj, fromNode, entry);
      }
      const postKey = proxySource ? 'parentLastPostSeq' : 'lastPostSeq';
      const readKey = proxySource ? 'parentLastReadSeq' : 'lastReadSeq';
      fromNode[postKey] = entry.seq;
      advanceReadCursorOnOwnPost(fromNode, entry.seq, readKey);
      if (!proxySource) {
        fromNode.lastPostAt = entry.ts;           // the watchdog's W1: a node that posted has spoken up
        if (!isAutoForward) fromNode.lastSpokeByNodeId = '';
      }
      fromNode.updatedAt = Date.now();
    }

    // Cowork is a flat chat room without Team's status-tag state machine or mesh_report hand-in nags.
    const isCowork = proj.mode === 'cowork';
    const tag = !isCowork && fromNode && !proxySource && fromNode.role !== 'master' ? parseStatusTag(text, entry.ts) : null;
    if (tag && tag.kind === 'blocked') {
      fromNode.reviewStatus = 'blocked';
      fromNode.waitingUntil = 0;
      fromNode.lastReport = cleanStr(text, 4000);
      if (ctx.watchdog) ctx.watchdog.onNodeReport(proj.id, fromNode.id, 'blocked');
    } else if (tag && tag.kind === 'waiting') {
      fromNode.reviewStatus = 'waiting';
      fromNode.waitingUntil = tag.until;
      if (ctx.watchdog) ctx.watchdog.onNodeReport(proj.id, fromNode.id, 'waiting');
    } else if (fromNode && !proxySource && fromNode.role !== 'master' && ctx.watchdog) {
      ctx.watchdog.onNodeCommand(proj.id, fromNode.id);           // a progress post counts as progress (W3)
    }
    const notice = !isCowork && ((tag && tag.kind === 'done') || d.done) ? HANDIN_HINT : '';

    const wakeChannelSet = new Set((entry.mentionChannels || []).map((c) => String(c).toLowerCase()));
    const entryChannel = String(entry.channel || 'main').toLowerCase();
    if (entryChannel && entryChannel !== 'main') {
      wakeChannelSet.add(entryChannel);
    }
    const channelSubscribedIds = new Set();
    if (wakeChannelSet.size > 0) {
      for (const chObj of board.getChannels(proj.id)) {
        if (chObj.archived) continue;
        if (wakeChannelSet.has(String(chObj.name || '').toLowerCase())) {
          for (const subId of chObj.subscribers || []) {
            channelSubscribedIds.add(subId);
          }
        }
      }
    }

    const resolvedIds = new Set(Array.isArray(entry.targets) ? entry.targets : []);
    const isBroadcastAll = Boolean(entry.mentionAll || entry.targetsAll);
    let targets = [...(proj.nodes || []), ...boardProxies(proj)].filter((n) => {
      if (n.archived) return false;
      if (fromNode && n.id === fromNode.id) return false;
      if (proxySource && n.id === resolved.sourceProject.id) return false;
      if (internal.targetOnlyId) return n.id === internal.targetOnlyId;
      if (isBroadcastAll || n.wakeMode === 'all') return true;
      if (channelSubscribedIds.has(n.id)) return true;
      return resolvedIds.has(n.id);
    });
    const skippedArchived = (proj.nodes || [])
      .filter((n) => n && n.archived && (!fromNode || n.id !== fromNode.id)
        && (resolvedIds.has(n.id) || (isBroadcastAll && targets.length === 0)))
      .map((n) => ({ id: n.id, alias: n.alias || n.id }));

    if (tag && tag.kind === 'waiting') targets = targets.filter((n) => n.role !== 'master');
    if (tag && tag.kind === 'blocked' && !targets.some((n) => n.role === 'master')) {
      const inEdge = (proj.edges || []).find((e) => e.to === fromNode.id && e.type === 'master-worker');
      const master = (inEdge && (proj.nodes || []).find((n) => n.id === inEdge.from && !n.archived))
        || (proj.nodes || []).find((n) => n.role === 'master' && !n.archived && n.id !== fromNode.id);
      if (master) targets.push(master);
    }

    proj.siblingRoundState = proj.siblingRoundState || {};
    const round = proj.siblingRoundState[entryChannel] || { count: 0, lastMissionId: '', paused: false, pausedAt: 0 };
    if (isUiOrigin || (!proxySource && fromNode && fromNode.role === 'master')) {
      Object.assign(round, { count: 0, lastMissionId: '', paused: false, pausedAt: 0 });
    } else if (proxySource && d.skipWake !== true && !round.paused && targets.some((n) => n.role === 'mission_proxy') && round.lastMissionId !== resolved.sourceProject.id) {
      round.count += 1;
      round.lastMissionId = resolved.sourceProject.id;
      if (round.count >= (proj.maxSiblingRounds || 6)) {
        round.paused = true;
        round.pausedAt = Date.now();
        Promise.resolve(postBoard({ projectId: proj.id, agent: '系统', kind: 'system', text: '@master 兄弟子局协同已达轮次上限，请介入。' })).catch(() => {});
      }
    }
    proj.siblingRoundState[entryChannel] = round;
    if (proxySource && round.paused) targets = targets.filter((n) => n.role === 'master');

    const deliveries = [];
    for (const targetNode of targets) {
      const proxy = targetNode.role === 'mission_proxy';
      const actualNode = proxy ? targetNode.targetNode : targetNode;
      const actualProject = proxy ? targetNode.targetProject : proj;
      if (internal.targetContract && targetNode.id === internal.targetOnlyId && d.skipWake !== true) {
        const contract = internal.targetContract;
        if (typeof contract.goal === 'string' && contract.goal.trim()) actualNode.goal = cleanStr(contract.goal, 1000);
        if (typeof contract.stopCondition === 'string' && contract.stopCondition.trim()) actualNode.stopCondition = cleanStr(contract.stopCondition, 1000);
        actualNode.reviewStatus = 'running';
      }
      // a watchdog / system / autoForward notice is not a question to answer: W7 and lastSpokeByNodeId ignore it
      if (kind !== 'watchdog' && kind !== 'system' && !isAutoForward) {
        actualNode[proxy ? 'parentLastMentionedSeq' : 'lastMentionedSeq'] = entry.seq;
        actualNode[proxy ? 'parentLastMentionedAt' : 'lastMentionedAt'] = entry.ts;
        if (fromNode && !proxy) {
          actualNode.lastSpokeByNodeId = fromNode.id;
          if (!/^\[提议结束协同\]/.test(text) && !/\s\[提议结束协同\]/.test(text)) actualNode.readyToClose = false;
        }
      }
      if (d.skipWake !== true) {
        const startsNewRound = !proxy && actualNode.role !== 'master' && actualNode.role !== 'discuss'
          && (isUiOrigin || (fromNode && fromNode.role === 'master'))
          && kind !== 'watchdog' && kind !== 'system' && !isAutoForward
          && (actualNode.reviewStatus === 'done' || actualNode.reviewStatus === 'approved'
            || (actualNode.role === 'verifier' && actualNode.reviewStatus === 'waiting_review'));
        if (startsNewRound) {
          actualNode.reviewStatus = 'running';
          actualNode.updatedAt = Date.now();
          await refreshNodeBaseline({ sendToAgent: ctx.sendToAgent, save, node: actualNode });
        }
        let wakePrompt = formatWakePrompt({ project: proj, entry, targetNode });
        if (proxy) wakePrompt += `\n不传 projectId 默认作用于本子局；回复或读取父黑板请显式传 projectId="${proj.id}" 或 "parent"。`;
        const deliv = await deliverToNode(actualProject, actualNode, wakePrompt, { seq: entry.seq, boardProjectId: proj.id, forceWake: internal.forceWake === true, userAction: isUiOrigin });
        deliveries.push({ nodeId: targetNode.id, alias: targetNode.alias, ...deliv });
      }
    }

    const mentionsMaster = Array.isArray(entry.mentions)
      && entry.mentions.some((m) => String(m || '').toLowerCase() === 'master');
    const deliveredBoundMaster = targets.some((t) => t.role === 'master' && Boolean(t.sessionId));
    let masterUnbound = false;
    if (mentionsMaster && !deliveredBoundMaster && d.skipWake !== true) {
      masterUnbound = true;
      if (typeof notify === 'function') {
        const isWatchdog = kind === 'watchdog' || /^@master\s+\[W\d+\]/i.test(text);
        notify({
          title: isWatchdog ? `蜂群看门狗告警 · ${proj.name}` : `@master 新消息 (#${entry.seq}) · ${proj.name}`,
          body: `${agentName}：${text.replace(/\s+/g, ' ').slice(0, 140)}（主控未绑定，请到看板查看或用 mesh_status 补绑）`,
          tag: `mesh-master-${proj.id}-${entry.seq}`,
          url: `/#proj=${proj.id}`,
        });
      }
    }

    const archivedWarning = skippedArchived.length && d.skipWake !== true
      ? `以下被 @ 的节点已归档，未收到本帖：${skippedArchived.map((x) => x.alias).join('、')}（如需唤醒请用 mesh_send 或 mesh_review(action="unarchive")）`
      : '';
    save();
    return {
      ok: true,
      ...(notice ? { notice } : {}),
      ...(archivedWarning ? { warning: archivedWarning, skippedArchived } : {}),
      ...(tag && tag.kind !== 'done' ? { status: fromNode.reviewStatus, ...(tag.kind === 'waiting' ? { waitingUntil: tag.until } : {}) } : {}),
      entry,
      deliveries,
      ...(proxySource && round.paused ? { siblingPaused: true } : {}),
      ...(masterUnbound ? { masterUnbound: true } : {}),
      project: enrichProject(proj),
      projectId: proj.id,
    };
  }

  function readBoard(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.nodeId || d.fromNodeId,
      machine: d.machine || d.fromMachine,
      sessionId: d.sessionId || d.fromSessionId,
      callerCwd: d.callerCwd || d.cwd,
      readOnly: true,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    if (resolved.isCrossProject && !parentAccess(resolved) && d._origin !== 'ui') return { ok: false, crossProject: true, msg: '无权读取其他项目黑板' };
    const isParent = parentAccess(resolved);
    const node = isParent ? resolved.sourceNode : (resolved.node || null);

    let seqList = null;
    if (Array.isArray(d.seqList)) {
      seqList = d.seqList.map((x) => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0);
    } else if (typeof d.seqList === 'string' && d.seqList.trim()) {
      seqList = d.seqList.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isSafeInteger(n) && n > 0);
    }

    const cleanCh = cleanStr(d.channel, 40);
    const cleanLane = cleanStr(d.lane, 32);
    const { entries, latestSeq } = board.read(proj.id, {
      since: Number(d.since) || 0,
      limit: Number(d.limit) || 50,
      channel: cleanCh,
      seqList,
      lane: cleanLane,
      laneOf: typeof laneOfEntry === 'function' ? (e) => laneOfEntry(proj, e) : null,
    });

    if (node) {
      const readKey = isParent ? 'parentLastReadSeq' : 'lastReadSeq';
      const prevRead = Number(node[readKey]) || 0;
      const readSeqs = new Set(entries.map((e) => e.seq));
      const partialFilter = Boolean((Array.isArray(seqList) && seqList.length) || cleanCh || cleanLane);
      if (entries.length) {
        if (partialFilter) {
          let cur = prevRead;
          while (readSeqs.has(cur + 1)) cur += 1;
          node[readKey] = cur;
        } else {
          const maxSeq = entries.reduce((mx, e) => (e.seq > mx ? e.seq : mx), 0);
          node[readKey] = Math.max(prevRead, maxSeq);
        }
      }
      let inboxChanged = false;
      if (Array.isArray(node.inbox) && node.inbox.length) {
        // Only clear inbox items belonging to this project; items from other boards (e.g. parent)
        // are kept. Items without a projectId belong to this project (legacy) and keep the old
        // "no seq -> cleared" semantics on unfiltered reads.
        const clearLegacyNoSeq = entries.length > 0 && !partialFilter;
        const beforeLen = node.inbox.length;
        node.inbox = node.inbox.filter((m) => {
          if (!m) return false;
          const itemProjId = m.projectId || (isParent ? resolved.sourceProject.id : proj.id);
          if (itemProjId !== proj.id) return true;
          if (!m.seq) return !clearLegacyNoSeq;
          if (readSeqs.has(m.seq)) return false;
          return m.seq > (node[readKey] || 0);
        });
        inboxChanged = node.inbox.length !== beforeLen;
      }
      if ((node[readKey] || 0) !== prevRead || inboxChanged) save();
    }

    return {
      ok: true,
      projectId: proj.id,
      entries,
      latestSeq,
      lastReadSeq: node ? node[isParent ? 'parentLastReadSeq' : 'lastReadSeq'] || 0 : 0,
    };
  }

  function manageChannel(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    let proj = resolved.project;
    if (!proj && d.nodeId) {
      const byNode = resolveCaller({ projectId: d.projectId, nodeId: d.nodeId });
      proj = byNode.project;
    }
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    const fromNode = resolved.node || null;

    const action = cleanStr(d.action, 20) || 'list';
    if (action === 'list') {
      return { ok: true, channels: board.getChannels(proj.id), project: enrichProject(proj) };
    }

    const rawCh = cleanStr(d.channel, 40);
    if (!rawCh || !/^[A-Za-z0-9_\u4e00-\u9fa5-]{1,32}$/.test(rawCh)) {
      return { ok: false, msg: '频道名不合法，仅支持 1~32 位字母、数字、中文、下划线或连字符' };
    }
    const ch = rawCh.toLowerCase();

    const resolveTargetNodeId = (raw) => {
      const val = cleanStr(raw, 60);
      if (!val) return '';
      const matched = [...(proj.nodes || []), ...boardProxies(proj)].find((n) => n.id === val || n.alias === val);
      return matched ? matched.id : val;
    };
    const targetNodeId = resolveTargetNodeId(d.nodeId) || (fromNode ? fromNode.id : '');
    const cleanDesc = cleanStr(d.desc, 200);
    const agentName = cleanStr(d.agent, 60) || (fromNode ? (fromNode.alias || fromNode.id) : '管理员');

    if (action === 'create') {
      const entry = board.append(proj.id, {
        channel: ch,
        kind: 'control',
        agent: agentName,
        nodeId: fromNode ? fromNode.id : null,
        text: `[频道控制] 创建频道 #${ch}${cleanDesc ? '：' + cleanDesc : ''}`,
        control: { op: 'channel_create', channel: ch, desc: cleanDesc },
      });
      save();
      return { ok: true, entry, channels: board.getChannels(proj.id), project: enrichProject(proj) };
    }

    if (action === 'subscribe' || action === 'unsubscribe') {
      if (!targetNodeId) return { ok: false, msg: '请指定要操作的节点 nodeId' };
      const label = action === 'subscribe' ? '订阅' : '退订';
      const entry = board.append(proj.id, {
        channel: ch,
        kind: 'control',
        agent: agentName,
        nodeId: fromNode ? fromNode.id : null,
        text: `[频道控制] 节点 ${targetNodeId} ${label}频道 #${ch}`,
        control: { op: `channel_${action}`, channel: ch, nodeId: targetNodeId },
      });
      save();
      return { ok: true, entry, channels: board.getChannels(proj.id), project: enrichProject(proj) };
    }

    if (action === 'archive') {
      if (ch === 'main') return { ok: false, msg: '默认频道 main 不可归档' };
      const entry = board.append(proj.id, {
        channel: ch,
        kind: 'control',
        agent: agentName,
        nodeId: fromNode ? fromNode.id : null,
        text: `[频道控制] 归档频道 #${ch}`,
        control: { op: 'channel_archive', channel: ch },
      });
      save();
      return { ok: true, entry, channels: board.getChannels(proj.id), project: enrichProject(proj) };
    }

    return { ok: false, msg: '未知的 channel 操作：' + action };
  }

  return { boardProxies, parentAccess, collectPeerBoundaries, postBoard, readBoard, manageChannel };
}

module.exports = { createSwarmBoard };
