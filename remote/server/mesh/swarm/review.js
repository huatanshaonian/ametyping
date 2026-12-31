// AmeMesh Swarm review & messaging: node review/approval, peer messages and result reports.
'use strict';
const { formatWakePrompt } = require('../../mesh-board');
const { archiveGate } = require('../federation');
const { checkSentArtifacts } = require('../transfer-notify');
const { refreshNodeBaseline } = require('../git-baseline-sync');
const {
  cleanStr,
  formatEnvelope,
  mentionTokenOf,
  evaluateGitAudit,
  formatAuditWarnings,
  pausedBy,
  advanceReadCursorOnOwnPost,
  sessionIdsMatch,
} = require('../helpers');

function createSwarmReview(ctx, { deliverToNode, resumeNodeTerminal, boardProxies, parentAccess, collectPeerBoundaries, postBoard, handoffNode, closeNodeWindow }) {
  const {
    data,
    notify,
    save,
    recordEvent,
    board,
    sendToAgent,
    closeNodeForMachine,
    liveSessionOf,
    enrichProject,
    findBySession,
    resolveCaller,
  } = ctx;

  function clearPendingClose(n) {
    if (!n) return;
    n.pendingTerminalClose = false;
    n.pendingCloseSince = 0;
    n.pendingCloseNotified = false;
  }

  async function reviewNode({ projectId, nodeId, action = 'approve', note = '', pool = '', tool = '', model = '', effort = '', pinModel, machine = '', alias = '', boardRefs = null, closeTerminal, openTerminal = true, forceClose = false, summarize, fromNodeId, fromMachine, fromSessionId, callerCwd, _origin } = {}) {
    const safeFromNodeId = fromNodeId && fromNodeId !== nodeId ? fromNodeId : undefined;
    const resolved = resolveCaller({ projectId, nodeId: safeFromNodeId, machine: fromMachine, sessionId: fromSessionId, callerCwd });
    let proj = resolved.project;
    if (!proj && nodeId) {
      for (const p of data.projects) {
        if ((p.nodes || []).some((n) => n.id === nodeId || n.alias === nodeId)) { proj = p; break; }
      }
    }
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    const target = (proj.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId);
    if (!target) return { ok: false, msg: '找不到目标节点：' + String(nodeId || '') };
    const cleanNote = cleanStr(note, 2000);
    const act = String(action || 'approve').trim().toLowerCase();
    const callerNode = (resolved && resolved.node) || null;
    if (['archive', 'unarchive', 'restore', 'handoff', 'pin', 'unpin', 'pin_model'].includes(act) && _origin !== 'ui' && callerNode && callerNode.role !== 'master' && proj.mode !== 'cowork') {
      return { ok: false, forbidden: true, msg: '仅 Master 主控节点或 Web 管理面板可执行节点的归档、恢复、交接与模型固定操作' };
    }
    if (callerNode) callerNode.lastActAt = Date.now();   // approving / rejecting a hand-in answers its @ (watchdog W7)
    const masterNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master' && n.id !== target.id) || null;
    const reviewerNode = callerNode || (_origin === 'ui' ? masterNode : null);
    if (reviewerNode && ['approve', 'archive', 'reject', 'handoff'].includes(act) && Number(target.lastPostSeq) > 0) {
      const tSeq = Number(target.lastPostSeq);
      if (Array.isArray(reviewerNode.inbox) && reviewerNode.inbox.length) {
        reviewerNode.inbox = reviewerNode.inbox.filter((m) => !(m && Number(m.seq) === tSeq && (!m.projectId || m.projectId === proj.id)));
      }
      if (Math.max(reviewerNode.lastReadSeq || 0, reviewerNode.lastNudgedSeq || 0) >= tSeq - 1) {
        reviewerNode.lastNudgedSeq = Math.max(reviewerNode.lastNudgedSeq || 0, tSeq);
      }
    }

    if (act === 'approve') {
      target.reviewStatus = 'done';
      target.rejectCount = 0;
      target.watchdogAlert = null;
      if (cleanNote) target.lastAct = '已批准结单：' + cleanNote.slice(0, 120);
      target.updatedAt = Date.now();
      let masterNotified = false;
      if (callerNode && callerNode.role === 'verifier' && masterNode) {
        await postBoard({
          projectId: proj.id,
          fromNodeId: callerNode.id,
          text: `${mentionTokenOf(masterNode)} [验收通过] 节点「${target.alias || target.id}」已通过 ${callerNode.alias || callerNode.id} 复核结单${cleanNote ? '：' + cleanNote : ''}。`,
        });
        masterNotified = true;
      }
      save();
      refreshNodeBaseline({ sendToAgent, save, node: target }).catch(() => {});
      return {
        ok: true,
        projectId: proj.id,
        action: 'approve',
        masterNotified,
        node: { id: target.id, alias: target.alias, reviewStatus: target.reviewStatus, archived: !!target.archived },
        msg: `已批准节点「${target.alias || target.id}」结单${masterNotified ? '并通知主控' : ''}`,
      };
    }

    if (act === 'archive') {
      // A worker's window closes with its archive unless closeTerminal:false keeps it (to look at it). Explicit
      // closeTerminal:true on a node still running is refused (forceClose overrides); by default it is archived and
      // the window left open, saying so.
      let keptBusy = false;
      const archiveLive = liveSessionOf(target.machine, target.sessionId);
      if (closeTerminal === undefined && target.role !== 'master' && archiveGate(target, archiveLive, forceClose)) {
        closeTerminal = false;
        keptBusy = true;
      } else if (closeTerminal === undefined) closeTerminal = target.role !== 'master';
      if (closeTerminal === true) {
        const blocked = archiveGate(target, archiveLive, forceClose);
        if (blocked) return blocked;
      }
      target.reviewStatus = 'done';
      target.archived = true;
      target.autoResumeClosed = false;
      target.watchdogAlert = null;
      let terminalClosed = false;
      let closeMsg = '';
      const manualHint = '（终端未能自动关闭，请手动关闭窗口）';
      if (closeTerminal === true) {
        clearPendingClose(target);
        if (target.role === 'master') {
          closeMsg = '（安全保护：禁止关闭主控会话终端）';
          target.terminalCloseFailed = false;
        } else {
          const cr = await closeNodeWindow(target);
          terminalClosed = cr.closed;
          target.terminalCloseFailed = !terminalClosed;
          closeMsg = terminalClosed ? '，已关闭节点终端' : `（终端未能自动关闭：${cr.detail || '原因不明'}，请手动关闭窗口）`;
          if (!terminalClosed && typeof notify === 'function') {
            notify({ title: '归档节点的终端未能自动关闭', body: `${proj.name} / ${target.alias || target.id}：${cr.detail || '原因不明'}，请手动关闭窗口`, tag: `close-fail-${target.id}`, url: `/#proj=${proj.id}` });
          }
        }
      } else {
        target.terminalCloseFailed = false;
        if (keptBusy) {
          target.pendingTerminalClose = true;
          target.pendingCloseSince = Date.now();
          target.pendingCloseBaseSteps = Number(archiveLive && archiveLive.steps) || 0;
          target.pendingCloseNotified = false;
          closeMsg = '（节点仍在运行，窗口保留未关，已登记待其空闲后自动关闭；如归档后继续执行了新任务将先向主控确认，如需立刻强关请传 closeTerminal:true, forceClose:true）';
        } else {
          clearPendingClose(target);
        }
      }
      if (closeTerminal === true && target.role !== 'master' && !terminalClosed) {
        target.lastAct = cleanNote
          ? `已归档退役：${cleanNote.slice(0, 120)}${closeMsg || manualHint}`
          : `已归档退役（保留拓扑痕迹）${closeMsg || manualHint}`;
      } else {
        target.lastAct = cleanNote
          ? `已归档退役：${cleanNote.slice(0, 120)}${terminalClosed ? '（已退出会话）' : ''}`
          : `已归档退役（保留拓扑痕迹${terminalClosed ? '，已退出会话' : ''}）`;
      }
      target.updatedAt = Date.now();
      save();
      const allNonMasterArchived = (proj.nodes || []).every((n) => !n || n.role === 'master' || n.archived);
      if (typeof ctx.onProjectArchived === 'function' && proj.status !== 'completed' && allNonMasterArchived) {
        try {
          const entries = (board && typeof board.read === 'function' ? board.read(proj.id, { since: 0, limit: 200 }).entries : null) || [];
          Promise.resolve(ctx.onProjectArchived(proj, entries)).catch(() => {});
        } catch {}
      }
      return {
        ok: true,
        projectId: proj.id,
        action: 'archive',
        terminalClosed,
        node: {
          id: target.id,
          alias: target.alias,
          reviewStatus: target.reviewStatus,
          archived: true,
          terminalCloseFailed: Boolean(target.terminalCloseFailed),
          pendingTerminalClose: Boolean(target.pendingTerminalClose),
        },
        msg: `节点「${target.alias || target.id}」已归档退役${closeMsg}`,
      };
    }

    if (act === 'reject') {
      target.rejectCount = (target.rejectCount || 0) + 1;
      proj.totalRejects = (proj.totalRejects || 0) + 1;
      const maxRejects = Number.isFinite(Number(target.maxRejects)) && Number(target.maxRejects) > 0 ? Number(target.maxRejects) : 3;
      const fromId = callerNode ? callerNode.id : (masterNode ? masterNode.id : null);

      if (target.rejectCount > maxRejects) {
        target.reviewStatus = 'blocked';
        target.watchdogAlert = null;
        target.lastAct = `迭代打回已达上限 (${target.rejectCount}/${maxRejects})，等待主控介入`;
        target.updatedAt = Date.now();
        recordEvent(proj, {
          source: 'watchdog',
          kind: 'ITERATIVE_CIRCUIT_BREAK',
          machine: target.machine,
          nodeId: target.id,
          summary: `节点「${target.alias || target.id}」连续返工第 ${target.rejectCount} 次（上限 ${maxRejects} 次），已触发迭代熔断`,
          payload: { rejectCount: target.rejectCount, maxRejects, note: cleanNote.slice(0, 200) },
        });
        const masterMention = masterNode ? `${mentionTokenOf(masterNode)} ` : '@master ';
        const postRes = await postBoard({
          projectId: proj.id,
          fromNodeId: fromId,
          text: `${masterMention}[迭代熔断] 节点「${target.alias || target.id}」已连续返工 ${target.rejectCount} 次（上限 ${maxRejects} 次），已暂停自动打回并置为 blocked，请主控介入拍板${cleanNote ? '：' + cleanNote : ''}。`,
        });
        if (typeof notify === 'function') {
          Promise.resolve(notify({
            title: `迭代熔断 · ${proj.name}`,
            body: `节点 ${target.alias || target.id} 已连续返工 ${target.rejectCount} 次（上限 ${maxRejects}），需要主控介入`,
            tag: `iter-break-${target.id}`,
            url: `/#proj=${proj.id}`,
          })).catch(() => {});
        }
        save();
        return {
          ok: true,
          projectId: proj.id,
          action: 'reject',
          circuitBroken: true,
          rejectCount: target.rejectCount,
          maxRejects,
          node: { id: target.id, alias: target.alias, reviewStatus: target.reviewStatus, archived: !!target.archived, rejectCount: target.rejectCount },
          ...(postRes && postRes.entry ? { boardSeq: postRes.entry.seq, deliveries: postRes.deliveries } : {}),
          msg: `节点「${target.alias || target.id}」返工次数已超上限 (${target.rejectCount}/${maxRejects})，已触发迭代熔断并通知主控`,
        };
      }

      target.reviewStatus = 'running';
      target.archived = false;
      target.terminalCloseFailed = false;
      clearPendingClose(target);
      target.watchdogAlert = null;
      target.updatedAt = Date.now();
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'ITERATIVE_REJECT',
        machine: target.machine,
        nodeId: target.id,
        summary: `打回节点「${target.alias || target.id}」返工 (${target.rejectCount}/${maxRejects})${cleanNote ? '：' + cleanNote.slice(0, 80) : ''}`,
        payload: { rejectCount: target.rejectCount, maxRejects },
      });
      let postRes = null;
      if (cleanNote) {
        postRes = await postBoard({
          projectId: proj.id,
          fromNodeId: fromId,
          text: `${mentionTokenOf(target)} [打回返工 ${target.rejectCount}/${maxRejects}] ${cleanNote}`,
        });
      }
      save();
      return {
        ok: true,
        projectId: proj.id,
        action: 'reject',
        circuitBroken: false,
        rejectCount: target.rejectCount,
        maxRejects,
        node: { id: target.id, alias: target.alias, reviewStatus: target.reviewStatus, archived: false, rejectCount: target.rejectCount },
        ...(postRes && postRes.entry ? { boardSeq: postRes.entry.seq, deliveries: postRes.deliveries } : {}),
        msg: `已打回节点「${target.alias || target.id}」返工（第 ${target.rejectCount}/${maxRejects} 轮）`,
      };
    }

    if (act === 'unarchive' || act === 'restore') {
      const isUiOrigin = _origin === 'ui';
      const holder = isUiOrigin ? null : pausedBy(proj, data.projects);
      if (holder) {
        return { ok: false, paused: true, msg: `项目「${holder.name || holder.id}」已被用户暂停，暂不恢复归档节点；请等待用户在项目管理中恢复项目。` };
      }
      if (target.sessionId) {
        const conflictProj = data.projects.find((p) => p && p.id !== proj.id && p.status !== 'completed'
          && (p.nodes || []).some((n) => n && !n.archived && (!target.machine || !n.machine || n.machine === target.machine) && sessionIdsMatch(n.sessionId, target.sessionId)));
        if (conflictProj) {
          return {
            ok: false,
            conflictProjectId: conflictProj.id,
            msg: `节点「${target.alias || target.id}」对应的会话当前已归属活跃项目「${conflictProj.name || conflictProj.id}」，不能在此项目中解除归档（避免同一会话双项目冲突）。`,
          };
        }
      }
      const wasArchived = Boolean(target.archived);
      target.archived = false;
      target.autoResumeClosed = target.role !== 'discuss';
      target.discussSeenAlive = false;
      target.terminalCloseFailed = false;
      clearPendingClose(target);
      target.watchdogAlert = null;
      target.reviewStatus = cleanNote ? 'running' : 'done';
      target.updatedAt = Date.now();
      recordEvent(proj, {
        source: isUiOrigin ? 'ui' : 'mesh',
        kind: 'UNARCHIVE',
        machine: target.machine,
        nodeId: target.id,
        summary: `节点「${target.alias || target.id}」已解除归档${openTerminal !== false && target.sessionId ? '并请求恢复原对话窗口' : ''}${cleanNote ? '：' + cleanNote.slice(0, 80) : ''}`,
        payload: { wasArchived, openTerminal: openTerminal !== false, hasNote: Boolean(cleanNote) },
      });

      const live = target.sessionId ? liveSessionOf(target.machine, target.sessionId) : null;
      const isClosed = !live || live.state === 'history' || live.state === 'ended';
      let terminalRes = null;
      let deliveryRes = null;
      let boardSeq = 0;
      if (cleanNote) {
        await refreshNodeBaseline({ sendToAgent, save, node: target });
      }

      if (cleanNote) {
        const fromLabel = callerNode ? (callerNode.alias || callerNode.id) : (isUiOrigin ? '管理员' : '主控会话');
        const toTag = target.alias || target.id;
        const entry = board.append(proj.id, {
          channel: 'main',
          kind: 'post',
          agent: fromLabel,
          nodeId: callerNode ? callerNode.id : null,
          text: `@${toTag} [恢复归档续做] ${cleanNote}`,
          mentions: [toTag],
        });
        boardSeq = entry.seq;
        if (callerNode) {
          callerNode.lastPostSeq = entry.seq;
          callerNode.lastPostAt = entry.ts;
          advanceReadCursorOnOwnPost(callerNode, entry.seq);
        }
        target.lastMentionedSeq = entry.seq;
        target.lastMentionedAt = entry.ts;
        const envelope = formatEnvelope({
          project: proj,
          fromNode: callerNode,
          toNode: target,
          type: target.role === 'peer' ? 'cowork' : 'command',
          text: cleanNote,
        });
        const wakeText = envelope.length >= 500 ? formatWakePrompt({ project: proj, entry, targetNode: target }) : envelope;
        if (openTerminal === false && isClosed) {
          target.autoResumeClosed = false;
          deliveryRes = await deliverToNode(proj, target, wakeText, { forceWake: false, seq: entry.seq, userAction: isUiOrigin });
          target.autoResumeClosed = true;
          if (Array.isArray(target.inbox) && target.inbox.length) {
            delete target.inbox[target.inbox.length - 1].needsManualWake;
          }
        } else {
          deliveryRes = await deliverToNode(proj, target, wakeText, {
            forceWake: openTerminal !== false && isClosed,
            seq: entry.seq,
            userAction: isUiOrigin,
          });
          terminalRes = !isClosed
            ? { ok: true, alreadyOnline: true }
            : { ok: Boolean(deliveryRes && deliveryRes.ok), resumed: Boolean(deliveryRes && deliveryRes.resumed), resuming: Boolean(deliveryRes && deliveryRes.resuming), msg: (deliveryRes && deliveryRes.msg) || '' };
        }
      } else if (openTerminal !== false && target.sessionId && typeof resumeNodeTerminal === 'function') {
        terminalRes = await resumeNodeTerminal(proj.id, target.id);
      }

      const termNote = !target.sessionId
        ? '（该节点无历史 sessionId，仅解除归档状态）'
        : openTerminal === false
          ? '（未自动拉起窗口，后续发消息时按需唤醒）'
          : (terminalRes && terminalRes.alreadyOnline)
            ? '，原会话当前已在线'
            : (terminalRes && terminalRes.ok)
              ? '，已在目标电脑重新拉起原对话窗口'
              : `（已解除归档，但拉起原窗口未成功：${(terminalRes && terminalRes.msg) || '原因不明'}）`;
      target.lastAct = `已解除归档恢复原会话${termNote}${cleanNote ? '：' + cleanNote.slice(0, 80) : ''}`;
      target.updatedAt = Date.now();
      save();
      return {
        ok: true,
        projectId: proj.id,
        action: 'unarchive',
        wasArchived,
        terminalResumed: Boolean(terminalRes && (terminalRes.resumed || terminalRes.resuming)),
        alreadyOnline: Boolean(terminalRes && terminalRes.alreadyOnline),
        ...(terminalRes && !terminalRes.ok ? { terminalError: terminalRes.msg || '' } : {}),
        ...(boardSeq ? { boardSeq } : {}),
        ...(deliveryRes ? { delivery: deliveryRes } : {}),
        node: { id: target.id, alias: target.alias, sessionId: target.sessionId, reviewStatus: target.reviewStatus, archived: false },
        msg: `节点「${target.alias || target.id}」已解除归档${termNote}${cleanNote ? '，续做指令已投递' : ''}`,
      };
    }

    if (act === 'pin' || act === 'unpin' || act === 'pin_model') {
      const nextPin = act === 'unpin' ? false : (act === 'pin' ? true : pinModel !== false);
      target.pinModel = nextPin;
      if (!nextPin) {
        delete target.quotaWaiting;
        if (target.watchdogAlert && target.watchdogAlert.code === 'QUOTA_WAITING') target.watchdogAlert = null;
      }
      target.updatedAt = Date.now();
      recordEvent(proj, {
        source: _origin === 'ui' ? 'ui' : 'mesh',
        kind: nextPin ? 'MODEL_PINNED' : 'MODEL_UNPINNED',
        machine: target.machine,
        nodeId: target.id,
        summary: `节点「${target.alias || target.id}」已${nextPin ? '固定当前模型（额度耗尽不自动换人，等待恢复自动续跑）' : '取消固定模型（恢复自动回落交接）'}`,
        payload: { pinModel: nextPin, tool: target.tool || '', model: target.model || '' },
      });
      save();
      return {
        ok: true,
        projectId: proj.id,
        action: nextPin ? 'pin' : 'unpin',
        pinModel: nextPin,
        node: { id: target.id, alias: target.alias, tool: target.tool, model: target.model, pinModel: nextPin, reviewStatus: target.reviewStatus, archived: !!target.archived },
        msg: `节点「${target.alias || target.id}」已${nextPin ? '开启固定模型（额度耗尽保留原窗口等待恢复自动续跑）' : '取消固定模型（恢复自动回落交接）'}`,
      };
    }

    if (act === 'handoff') {
      if (typeof handoffNode !== 'function') return { ok: false, msg: '当前环境未启用标准化交接引擎' };
      return handoffNode({
        proj,
        target,
        pool,
        tool,
        model, effort,
        pinModel,
        machine,
        alias,
        boardRefs,
        note: cleanNote,
        reason: cleanNote || (_origin === 'ui' ? '用户手动交接' : 'master_handoff'),
        closeTerminal: closeTerminal !== false,
        forceClose: forceClose === true,
        auto: false,
        callerNode,
        // Only the server-stamped UI origin may replace a Master; agent RPC strips and re-stamps `_origin` as 'rpc'.
        allowMaster: _origin === 'ui',
        summarize: summarize !== false,
        userAction: _origin === 'ui',
      });
    }

    return { ok: false, msg: '无效的 review action（仅支持 approve / reject / archive / unarchive / handoff / pin / unpin）' };
  }

  async function sendMessage({
    projectId,
    fromNodeId,
    fromMachine,
    fromSessionId,
    callerCwd,
    toNodeId,
    toMachine,
    toSessionId,
    text,
    goal,
    stopCondition,
    type,
    forceWake = false,
    interrupt = false,
    unarchive = false,
    _origin,
  }) {
    const cleanText = cleanStr(text, 6000);
    if (!cleanText) return { ok: false, msg: '消息内容不能为空' };

    const callerResolved = resolveCaller({
      projectId,
      nodeId: fromNodeId,
      machine: fromMachine,
      sessionId: fromSessionId,
      callerCwd,
    });
    let proj = callerResolved.project;
    let fromNode = callerResolved.node;
    if (!proj && toMachine && toSessionId) {
      const f = findBySession(toMachine, toSessionId);
      if (f) proj = f.project;
    }
    if (!proj && toNodeId) {
      const f = resolveCaller({ nodeId: toNodeId });
      if (f.project) proj = f.project;
    }
    if (!proj) return { ok: false, msg: '找不到对应的协同项目拓扑' };
    if (proj.status === 'completed' && _origin !== 'ui') {
      return { ok: false, completed: true, projectId: proj.id, msg: `项目「${proj.name}」（${proj.id}）已结项，无法直发消息；如需续做请先调用 mesh_trigger(action="project_reopen") 重开。` };
    }

    const proxyTarget = boardProxies(proj).find((n) => n.id === toNodeId || (n.alias && n.alias === toNodeId));
    if (proxyTarget) {
      if (callerResolved.isCrossProject && !parentAccess(callerResolved)) return { ok: false, crossProject: true, msg: '无权向该项目发送消息' };
      if (!callerResolved.node && !parentAccess(callerResolved) && _origin !== 'ui') {
        return { ok: false, unregistered: true, msg: '未登记会话无权向子局派活' };
      }
      return postBoard({ projectId: proj.id, fromNodeId, fromMachine, fromSessionId, callerCwd,
        text: `@${proxyTarget.id} ${cleanText}`, mentions: [proxyTarget.id], skipTextMentionParse: true, _origin },
      { targetOnlyId: proxyTarget.id, forceWake, targetContract: { goal, stopCondition } });
    }
    if (callerResolved.isCrossProject) {
      const src = callerResolved.sourceProject;
      const sender = callerResolved.sourceNode;
      if (!src || !sender || sender.role !== 'master' || proj.parentId !== src.id || toNodeId !== 'master') {
        return { ok: false, crossProject: true, msg: '无权向该项目发送消息' };
      }
      if (src.independentMissions) {
        return {
          ok: false,
          crossProject: true,
          independentMode: true,
          msg: `父课题「${src.name}」当前处于独立模式（主控仅作讨论，子局会话内部独立运行），已拦截跨项目直发。`,
        };
      }
      const target = (proj.nodes || []).find((n) => !n.archived && n.role === 'master');
      if (!target) return { ok: false, msg: '目标子局无主控节点' };
      if (typeof goal === 'string' && goal.trim()) target.goal = cleanStr(goal, 1000);
      if (typeof stopCondition === 'string' && stopCondition.trim()) target.stopCondition = cleanStr(stopCondition, 1000);
      target.reviewStatus = 'running';
      const envelope = formatEnvelope({ project: proj, fromNode: sender, toNode: target, type: 'command',
        text: `[跨局来源：${src.name} (${src.id}) / ${sender.alias || sender.id}] ${cleanText}` });
      return deliverToNode(proj, target, envelope, { forceWake, userAction: _origin === 'ui' });
    }

    if (!fromNode && fromNodeId) fromNode = proj.nodes.find((n) => n.id === fromNodeId || n.alias === fromNodeId) || null;
    let toNode = toNodeId ? proj.nodes.find((n) => n.id === toNodeId || n.alias === toNodeId) : null;
    if (!toNode && toMachine && toSessionId) {
      toNode = proj.nodes.find((n) => n.machine === toMachine && n.sessionId === toSessionId) || null;
    }
    if (!toNode) {
      if (proj.independentMissions && toNodeId && data.projects.some((p) => p.parentId === proj.id && (p.id === toNodeId || p.mentionAlias === toNodeId))) {
        return { ok: false, independentMode: true, msg: `课题「${proj.name}」当前处于独立模式（主控仅作讨论），各子局会话在各自项目内部独立运行，不从父课题跨局派发消息。` };
      }
      return { ok: false, msg: '在当前项目拓扑中找不到目标会话节点' };
    }
    const wantInterrupt = interrupt === true;
    if (wantInterrupt) {
      if (_origin !== 'ui' && (!fromNode || fromNode.role !== 'master')) return { ok: false, forbidden: true, msg: '仅 Master 主控或管理面板允许使用 interrupt 紧急中断插话' };
      if (toNode.role === 'master') return { ok: false, forbidden: true, msg: '安全保护：禁止对 Master 主控节点执行 interrupt 紧急中断' };
    }

    let autoUnarchived = false;
    if (toNode.archived) {
      const isUiOrigin = _origin === 'ui';
      const canUnarchive = Boolean(unarchive === true || isUiOrigin || proj.mode === 'cowork' || (fromNode && fromNode.role === 'master'));
      if (!canUnarchive) {
        return {
          ok: false,
          archived: true,
          msg: `目标节点「${toNode.alias || toNode.id}」已归档退役；如需唤醒其原对话继续工作，请由 Master 调用 mesh_review(nodeId="${toNode.id}", action="unarchive") 或在 mesh_send 中传 unarchive=true。`,
        };
      }
      const holder = isUiOrigin ? null : pausedBy(proj, data.projects);
      if (holder) {
        return { ok: false, paused: true, msg: `项目「${holder.name || holder.id}」已被用户暂停，暂不恢复归档节点。` };
      }
      if (toNode.sessionId) {
        const conflictProj = data.projects.find((p) => p && p.id !== proj.id && p.status !== 'completed'
          && (p.nodes || []).some((n) => n && !n.archived && (!toNode.machine || !n.machine || n.machine === toNode.machine) && sessionIdsMatch(n.sessionId, toNode.sessionId)));
        if (conflictProj) {
          return {
            ok: false,
            conflictProjectId: conflictProj.id,
            msg: `目标节点「${toNode.alias || toNode.id}」对应的会话当前已归属活跃项目「${conflictProj.name || conflictProj.id}」，无法在此项目自动解除归档。`,
          };
        }
      }
      toNode.archived = false;
      toNode.autoResumeClosed = toNode.role !== 'discuss' && proj.mode !== 'cowork';
      toNode.discussSeenAlive = false;
      toNode.terminalCloseFailed = false;
      clearPendingClose(toNode);
      toNode.watchdogAlert = null;
      autoUnarchived = true;
      recordEvent(proj, {
        source: isUiOrigin ? 'ui' : 'mesh',
        kind: 'UNARCHIVE',
        machine: toNode.machine,
        nodeId: toNode.id,
        summary: `发消息自动解除节点「${toNode.alias || toNode.id}」归档并唤醒原会话`,
        payload: { by: fromNode ? fromNode.id : 'ui' },
      });
    }

    const prevToStatus = toNode.reviewStatus;
    if (typeof goal === 'string' && goal.trim()) toNode.goal = cleanStr(goal, 1000);
    if (typeof stopCondition === 'string' && stopCondition.trim()) toNode.stopCondition = cleanStr(stopCondition, 1000);
    toNode.reviewStatus = 'running';
    if (autoUnarchived || ['done', 'approved'].includes(prevToStatus) || (toNode.role === 'verifier' && prevToStatus === 'waiting_review')) {
      await refreshNodeBaseline({ sendToAgent, save, node: toNode });
    }

    const edge = fromNode && proj.edges.find((e) =>
      (e.from === fromNode.id && e.to === toNode.id) || (e.from === toNode.id && e.to === fromNode.id)
    );
    const msgType = type || (edge && edge.type === 'cowork' ? 'cowork' : toNode.role === 'peer' ? 'cowork' : 'command');
    const bodyForEnvelope = wantInterrupt ? `[紧急插话] ${cleanText}` : cleanText;
    const envelope = formatEnvelope({ project: proj, fromNode, toNode, type: msgType, text: bodyForEnvelope, goal, stopCondition });

    const toTag = toNode.alias || toNode.id;
    const entry = board.append(proj.id, {
      channel: 'main',
      kind: 'post',
      agent: fromNode ? (fromNode.alias || fromNode.id) : '项目管理中心',
      nodeId: fromNode ? fromNode.id : null,
      text: `@${toTag} ${bodyForEnvelope}`,
      mentions: [toTag],
    });
    if (fromNode) {
      fromNode.lastPostSeq = entry.seq;
      fromNode.lastPostAt = entry.ts;      // a mesh_send reply is speaking up too (watchdog W1)
      fromNode.lastSpokeByNodeId = '';
      fromNode.readyToClose = false;
      advanceReadCursorOnOwnPost(fromNode, entry.seq);
    }
    toNode.lastMentionedSeq = entry.seq;
    toNode.lastMentionedAt = entry.ts;
    if (fromNode) toNode.lastSpokeByNodeId = fromNode.id;
    toNode.readyToClose = false;

    const wakeText = envelope.length >= 500 ? formatWakePrompt({ project: proj, entry, targetNode: toNode }) : envelope;
    const liveTo = toNode.sessionId ? liveSessionOf(toNode.machine, toNode.sessionId) : null;
    const toClosed = !liveTo || liveTo.state === 'history' || liveTo.state === 'ended';
    const res = await deliverToNode(proj, toNode, wakeText, { forceWake: forceWake || (autoUnarchived && toClosed), interrupt: wantInterrupt, seq: entry.seq, userAction: _origin === 'ui' });
    if (autoUnarchived && res && typeof res === 'object') {
      res.unarchived = true;
    }
    // an agent the server could not place: say so, so it passes its fromNodeId / sessionId next time
    if (!fromNode && _origin !== 'ui' && res && typeof res === 'object') {
      res.senderUnknown = true;
      res.msg = `${res.msg || ''}（没认出发送方，这条记在「项目管理中心」名下；下次请带上 fromNodeId 或 sessionId）`;
    }
    return res;
  }

  async function reportResult({
    projectId,
    fromNodeId,
    nodeId,
    fromMachine,
    machine,
    fromSessionId,
    sessionId,
    callerCwd,
    cwd,
    summary,
    reviewStatus = 'waiting_review',
    artifacts = [],
    doneWhenStatus = null,
    checksOutput = '',
    gitAudit = null,
    boundaries = null,
    toParent = false,
  } = {}) {
    const { project: proj, node: workerNode } = resolveCaller({
      projectId,
      nodeId: fromNodeId || nodeId,
      machine: fromMachine || machine,
      sessionId: fromSessionId || sessionId,
      callerCwd: callerCwd || cwd,
    });
    if (!proj || !workerNode) return { ok: false, msg: '找不到汇报节点所属的项目拓扑' };

    // mesh_report is the hand-in: every doneWhen item of the node's contract needs its own result line. A contract
    // without doneWhen (older ones) only needs the summary. Blocked / waiting go on the board as post tags.
    const handIn = !['blocked'].includes(reviewStatus);
    const contractItems = Array.isArray(workerNode.doneWhen) ? workerNode.doneWhen.filter(Boolean) : [];
    if (handIn && contractItems.length) {
      const given = Array.isArray(doneWhenStatus)
        ? doneWhenStatus.filter((x) => (typeof x === 'string' ? x.trim() : x && (x.item || x.title || typeof x.ok === 'boolean'))).length
        : 0;
      if (given < contractItems.length) {
        return {
          ok: false,
          missingDoneWhen: contractItems.slice(given).map((t, i) => `${given + i + 1}. ${String(t).replace(/^\s*\d+[\.\)、]\s*/, '')}`),
          msg: `交卷未完成：契约有 ${contractItems.length} 条验收条件（doneWhen），doneWhenStatus 只回填了 ${given} 条。请按顺序逐条写明「通过 / 未通过 + 依据」后再调用 mesh_report。还没做完或遇到阻塞时，改用 mesh_board_post 并在开头写 [blocked] 或 [waiting 至 HH:MM]。`,
        };
      }
    }

    workerNode.reviewStatus = ['waiting_review', 'done', 'blocked', 'approved'].includes(reviewStatus) ? reviewStatus : 'waiting_review';
    workerNode.waitingUntil = 0;
    let reportText = cleanStr(summary, 4000);
    if (Array.isArray(doneWhenStatus) && doneWhenStatus.length) {
      const statusText = doneWhenStatus
        .map((x) => (typeof x === 'string' ? cleanStr(x, 200) : `${cleanStr(x.item || x.title || '', 200)}:${x.ok ? '通过' : '未通过'}`))
        .filter(Boolean)
        .join('；');
      if (statusText) reportText += `\n验收自检：${statusText}`;
    }
    if (typeof checksOutput === 'string' && checksOutput.trim()) {
      reportText += `\n验证输出：${cleanStr(checksOutput, 1000)}`;
    }
    const auditRes = evaluateGitAudit(workerNode, gitAudit, boundaries, collectPeerBoundaries(proj, workerNode));
    const warnings = formatAuditWarnings(auditRes);
    // artifacts claimed on another machine must match a completed mesh_transfer (mesh/transfer-notify.js)
    const notArrived = checkSentArtifacts(proj, workerNode, artifacts);
    if (notArrived.length) warnings.push(`[产物核对] 以下跨机产物没有对应的完成传输：${notArrived.join('；')}`);
    if (warnings.length) {
      reportText += `\n${warnings.join('\n')}`;
    }
    workerNode.lastReport = reportText;
    if (Array.isArray(artifacts)) {
      workerNode.artifacts = artifacts.map((a) => cleanStr(a, 400)).filter(Boolean).slice(0, 20);
    }
    workerNode.updatedAt = Date.now();
    if (ctx.watchdog) {
      ctx.watchdog.onNodeReport(proj.id, workerNode.id, workerNode.reviewStatus);
    }

    const epTracks = enrichProject(proj).tracks || [];
    const subLeadEdge = (proj.edges || []).find((e) => {
      if (e.to !== workerNode.id || (e.type !== 'master-worker' && e.type !== 'handoff')) return false;
      return epTracks.some((tr) => tr.id !== 'main' && tr.leadNodeId && tr.leadNodeId === e.from && tr.leadNodeId !== workerNode.id);
    });
    const subTrackForWorker = subLeadEdge
      ? epTracks.find((tr) => tr.id !== 'main' && tr.leadNodeId === subLeadEdge.from)
      : null;

    const inEdge = subLeadEdge || proj.edges.find((e) => e.to === workerNode.id && e.type === 'master-worker');
    const fallbackMaster = (inEdge && proj.nodes.find((n) => n.id === inEdge.from)) ||
      proj.nodes.find((n) => n.role === 'master' && n.id !== workerNode.id);

    // Iterative Loop: when a worker submits waiting_review (not blocked) and has an assigned active verifier
    // (explicit verifierNodeId or outgoing handoff edge to a verifier), route directly to the verifier without disturbing Master.
    let verifierTarget = null;
    if (workerNode.reviewStatus === 'waiting_review' && workerNode.role !== 'master' && workerNode.role !== 'verifier') {
      if (workerNode.verifierNodeId) {
        verifierTarget = (proj.nodes || []).find((n) => !n.archived && n.id !== workerNode.id && (n.id === workerNode.verifierNodeId || n.alias === workerNode.verifierNodeId)) || null;
      }
      if (!verifierTarget) {
        const handoffEdge = (proj.edges || []).find((e) => e.from === workerNode.id && e.type === 'handoff');
        if (handoffEdge) {
          const cand = (proj.nodes || []).find((n) => !n.archived && n.id === handoffEdge.to && n.role === 'verifier');
          if (cand) verifierTarget = cand;
        }
      }
    }

    const masterNode = verifierTarget || fallbackMaster;
    const reportChannel = subTrackForWorker ? (subTrackForWorker.channel || subTrackForWorker.id) : 'main';

    const masterTag = masterNode ? (masterNode.alias || masterNode.id) : '';
    const statusTag = workerNode.reviewStatus === 'blocked' ? '[blocked]' : '[done]';
    const entry = board.append(proj.id, {
      channel: reportChannel,
      kind: 'report',
      agent: workerNode.alias || workerNode.id,
      nodeId: workerNode.id,
      text: `${masterTag ? '@' + masterTag + ' ' : ''}${statusTag} ${workerNode.lastReport}`,
      mentions: masterTag ? [masterTag] : [],
      artifacts: workerNode.artifacts || [],
      done: workerNode.reviewStatus === 'done' || workerNode.reviewStatus === 'waiting_review',
      audit: auditRes,
    });
    workerNode.lastPostSeq = entry.seq;
    workerNode.lastPostAt = entry.ts;
    advanceReadCursorOnOwnPost(workerNode, entry.seq);
    if (masterNode) {
      masterNode.lastMentionedSeq = entry.seq;
      masterNode.lastMentionedAt = entry.ts;
    }

    save();
    let parentSkipped = '';
    if (toParent === true && workerNode.role === 'master' && proj.parentId) {
      const parent = data.projects.find((p) => p.id === proj.parentId);
      if (parent && parent.independentMissions) {
        parentSkipped = 'independent_mode';
      } else if (parent && (parent.nodes || []).some((n) => n.role === 'master' && !n.archived && n.sessionId)) {
        const parentPost = await postBoard({ projectId: parent.id, fromNodeId: workerNode.id,
          fromMachine: workerNode.machine, fromSessionId: workerNode.sessionId,
          text: `@master 阶段汇报：${cleanStr(summary, 1000)}`, artifacts: workerNode.artifacts || [] });
        if (parentPost.ok) { proj.lastParentReport = { seq: parentPost.entry.seq, at: parentPost.entry.ts }; save(); }
      }
    }
    if (!masterNode) {
      return {
        ok: true,
        msg: '已记录节点汇报（当前拓扑未配置主控节点）',
        ...(parentSkipped ? { parentSkipped } : {}),
        entry,
        audit: auditRes,
        project: enrichProject(proj),
      };
    }

    const envelope = formatEnvelope({
      project: proj,
      fromNode: workerNode,
      toNode: masterNode,
      type: 'report',
      text: workerNode.lastReport,
      artifacts: workerNode.artifacts,
    });
    const deliv = await deliverToNode(proj, masterNode, envelope, { seq: entry.seq });
    return {
      ok: true,
      ...(notArrived.length ? { artifactsNotArrived: notArrived } : {}),
      masterDelivery: deliv,
      ...(parentSkipped ? { parentSkipped } : {}),
      entry,
      audit: auditRes,
      project: enrichProject(proj),
    };
  }

  return { reviewNode, sendMessage, reportResult };
}

module.exports = { createSwarmReview };
