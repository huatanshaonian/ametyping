// AmeMesh Swarm delivery: per-instance resume debounce, direct/inbox message delivery to nodes,
// inbox flush and interactive-terminal resume.
'use strict';
const { MAX_INBOX, idGen, deliverPromptFor, pausedBy, sessionModelString, isStaleReadInboxItem } = require('../helpers');
const { pushHeldInbox } = require('../held-events');

function createSwarmDelivery(ctx) {
  const {
    data,
    save,
    sendToAgent,
    liveSessionOf,
  } = ctx;

  const resumingNodes = new Map(); // nodeId -> ts (prevents duplicate terminal windows while resuming)
  const inFlightDeliveries = new Set(); // nodeId currently in an active sendToAgent / resume call (shared with events.js)
  const busyRetryTimers = new Map(); // `${machine}|${sessionId}` -> Timer

  function enqueueInboxDedup(targetNode, item) {
    targetNode.inbox = targetNode.inbox || [];
    const itemSeq = Number(item && item.seq) || 0;
    if (itemSeq > 0) {
      const projKey = String((item && item.projectId) || '');
      const dup = targetNode.inbox.find((m) => m && Number(m.seq) === itemSeq && String(m.projectId || '') === projKey);
      if (dup) {
        if (!item.needsManualWake && dup.needsManualWake) delete dup.needsManualWake;
        return false;
      }
    }
    if (targetNode.inbox.length < MAX_INBOX) {
      targetNode.inbox.push(item);
      return true;
    }
    return false;
  }

  function scheduleBusyInboxRetry(machineName, sessionId) {
    if (!machineName || !sessionId) return;
    const key = `${machineName}|${sessionId}`;
    if (busyRetryTimers.has(key)) return;
    const t = setTimeout(() => {
      busyRetryTimers.delete(key);
      if (typeof ctx.onMachineState !== 'function') return;
      const m = ctx.machines && typeof ctx.machines.get === 'function' ? ctx.machines.get(machineName) : null;
      const live = m && m.online && m.sessions && typeof m.sessions.get === 'function' ? m.sessions.get(sessionId) : null;
      if (!live) return;
      ctx.onMachineState(machineName, [live], { retryOnly: true });
    }, 5000);
    if (t.unref) t.unref();
    busyRetryTimers.set(key, t);
  }

  function buildResumeRequest(proj, node, live) {
    const sid = String(node.sessionId || '');
    const isClaude = !/^(codex|agy|opencode|kiro):/i.test(sid) && (!node.tool || node.tool === 'claude');
    const rawMod = isClaude ? (node.model || '') : ((live && live.model) || node.model || '');
    const resumeModel = sid.startsWith('opencode:') ? '' : sessionModelString(rawMod, sid);
    const rawApi = isClaude ? (node.api || (live && live.api) || '') : '';
    const defaultCpus = node.role !== 'master' && ctx.computeQueue && typeof ctx.computeQueue.defaultCpusFor === 'function'
      ? ctx.computeQueue.defaultCpusFor(node.machine)
      : 0;
    return {
      t: 'resume',
      id: sid,
      ...(node.cwd ? { cwd: node.cwd } : {}),
      ...(resumeModel ? { model: resumeModel } : {}),
      ...(node.effort ? { effort: node.effort } : {}),
      ...(rawApi ? { api: { id: rawApi, local: true } } : {}),
      meshEnv: {
        AME_PROJECT_ID: proj.id,
        AME_NODE_ID: node.id,
        ...(node.role ? { AME_NODE_ROLE: node.role } : {}),
        ...(defaultCpus > 0 ? { AME_CPUS: String(defaultCpus) } : {}),
      },
    };
  }

  // Deliver a message to a target node immediately if idle (or into the Harness's native queue while working for
  // non-master nodes), interrupt a running turn when `interrupt: true`, resume its interactive terminal if closed,
  // or queue in inbox when asking / paused / offline / master-busy.
  // While the user has the project paused, everything but a direct UI action (userAction) is held in the inbox.
  async function deliverToNode(proj, targetNode, envelopeText, { forceWake = false, interrupt = false, seq = 0, boardProjectId = '', userAction = false, hpcKey = '', hpcIdleKey = '', holdWhenWatchdogPaused = false, isEvent = false, eventSummary = '' } = {}) {
    const effectiveBoardId = boardProjectId || (proj && proj.id) || '';
    if (seq > 0 && isStaleReadInboxItem(proj, targetNode, { seq, projectId: effectiveBoardId })) {
      return { ok: true, skippedRead: true, msg: '目标节点已主动读过该黑板楼层，跳过重复唤醒与收件箱排队' };
    }
    const inboxItem = (extra = {}) => ({
      id: idGen('msg'),
      text: envelopeText,
      at: Date.now(),
      projectId: effectiveBoardId,
      ...(hpcKey ? { hpcKey } : {}),
      ...(hpcIdleKey ? { hpcIdleKey } : {}),
      ...(seq ? { seq } : {}),
      ...extra,
    });
    const holder = userAction ? null : pausedBy(proj, data.projects);
    const holdForWatchdog = !userAction && !holder && Boolean(proj && proj.watchdogPaused && holdWhenWatchdogPaused);
    if (holder || holdForWatchdog) {
      pushHeldInbox(targetNode, inboxItem(isEvent ? { isEvent: true, summary: eventSummary } : {}));
      save();
      return {
        ok: true,
        queued: true,
        held: true,
        msg: holder
          ? `项目「${holder.name || holder.id}」已暂停，消息已存入收件箱，恢复项目后投递`
          : `项目「${proj.name || proj.id}」看门狗已暂停，事件已记录暂存，恢复后统一投递`,
      };
    }

    if (!targetNode.sessionId) {
      enqueueInboxDedup(targetNode, inboxItem());
      save();
      return { ok: true, queued: true, msg: '节点正在启动中，消息已放入收件箱，启动完成后自动投递' };
    }

    if (inFlightDeliveries.has(targetNode.id) && !forceWake) {
      enqueueInboxDedup(targetNode, inboxItem());
      save();
      scheduleBusyInboxRetry(targetNode.machine, targetNode.sessionId);
      return { ok: true, queued: true, busy: true, msg: '目标会话正在接收上一条投递消息，已并入收件箱排队' };
    }

    const live = liveSessionOf(targetNode.machine, targetNode.sessionId);
    const state = live ? live.state : 'history';
    const isWorking = ['working', 'thinking', 'reading', 'message'].includes(state);
    const isAsking = live && live.asking;
    const isMaster = targetNode.role === 'master';
    const canQueueWhileBusy = !isMaster && !interrupt;

    // Permission prompt / blocking ask: never inject or Esc blindly; queue until user answers
    if (isAsking && !forceWake) {
      enqueueInboxDedup(targetNode, inboxItem());
      save();
      return {
        ok: true,
        queued: true,
        msg: '目标会话正在等待权限确认，消息已存入收件箱',
      };
    }
    // Master node coalesces worker reports while working so its conversation with the user is not disrupted mid-turn.
    // Non-master nodes deliver straight into the Harness's native queue while working (protected by menu & draft guards).
    if (isWorking && isMaster && !forceWake && !interrupt) {
      enqueueInboxDedup(targetNode, inboxItem());
      save();
      return {
        ok: true,
        queued: true,
        msg: '目标会话正在执行中，消息已存入收件箱，待本轮结束后自动注入',
      };
    }

    const isClosed = state === 'history' || state === 'ended' || !live;
    const allowAuto = targetNode.role === 'master' ? proj.autoResumeMaster !== false : targetNode.autoResumeClosed !== false;
    if (isClosed && !allowAuto && !forceWake) {
      enqueueInboxDedup(targetNode, inboxItem({ needsManualWake: true }));
      save();
      return { ok: true, queued: true, manualWakeRequired: true, msg: '目标会话已关闭（设为手动唤醒），已在项目管理与看板挂起待唤醒提醒' };
    }

    const safeEnvelope = deliverPromptFor(targetNode.tool, envelopeText);
    const tryInteractiveResume = async () => {
      const now = Date.now();
      const prevResumeTs = resumingNodes.get(targetNode.id) || 0;
      if (now - prevResumeTs < 60e3) {
        enqueueInboxDedup(targetNode, inboxItem({ text: safeEnvelope }));
        save();
        return { ok: true, queued: true, resuming: true, msg: '目标会话正在恢复交互终端，消息已合并至收件箱，就绪后自动投递' };
      }
      const resRes = await sendToAgent(targetNode.machine, buildResumeRequest(proj, targetNode, live));
      if (resRes && resRes.alreadyRunning === true) {
        if (Number.isInteger(resRes.launchPid) && resRes.launchPid > 0) targetNode.launchPid = resRes.launchPid;
        resumingNodes.delete(targetNode.id);
        return null; // already adopted on agent side -> fall through to direct `t: 'send'`
      }
      if (resRes && resRes.ok) {
        if (Number.isInteger(resRes.launchPid) && resRes.launchPid > 0) targetNode.launchPid = resRes.launchPid;
        resumingNodes.set(targetNode.id, now);
        enqueueInboxDedup(targetNode, inboxItem({ text: safeEnvelope }));
        if (ctx.watchdog) ctx.watchdog.onNodeCommand(proj.id, targetNode.id);
        targetNode.updatedAt = now;
        save();
        return { ok: true, resumed: true, queued: true, msg: '目标会话已关闭，已自动重新拉起原交互终端，就绪后自动投递消息' };
      }
      return null;
    };

    inFlightDeliveries.add(targetNode.id);
    try {
      if (isClosed && (allowAuto || forceWake)) {
        const resumed = await tryInteractiveResume();
        if (resumed) return resumed;
        // Fall through to legacy `t: 'send'` (headless resume or race where terminal just came alive)
      }

      const r = await sendToAgent(targetNode.machine, {
        t: 'send',
        id: targetNode.sessionId,
        text: safeEnvelope,
        deferIfBusy: !interrupt,
        ...(canQueueWhileBusy ? { allowQueueWhileBusy: true } : {}),
        ...(interrupt ? { interrupt: true } : {}),
        noHeadless: true,
      });
      if (!r.ok) {
        if (seq > 0 && isStaleReadInboxItem(proj, targetNode, { seq, projectId: effectiveBoardId })) {
          return { ok: true, skippedRead: true, msg: '目标节点在投递期间已主动读过该黑板楼层，跳过收件箱暂存' };
        }
        if (r.gone === true && !isClosed && (allowAuto || forceWake)) {
          const resumed = await tryInteractiveResume();
          if (resumed) return resumed;
        }
        enqueueInboxDedup(targetNode, inboxItem(r.busy === true ? {} : { needsManualWake: true }));
        save();
        if (r.busy === true) scheduleBusyInboxRetry(targetNode.machine, targetNode.sessionId);
        return { ok: r.busy === true, queued: true, ...(r.busy === true ? { busy: true } : {}), msg: r.msg || '投递失败，已暂存至节点收件箱' };
      }
      if (ctx.watchdog) ctx.watchdog.onNodeCommand(proj.id, targetNode.id);
      if (seq) {
        const key = boardProjectId && boardProjectId !== proj.id ? 'parentLastNudgedSeq' : 'lastNudgedSeq';
        targetNode[key] = Math.max(targetNode[key] || 0, seq);
      }
      targetNode.updatedAt = Date.now();
      save();
      return {
        ok: true,
        delivered: true,
        ...(r.interrupted ? { interrupted: true } : {}),
        msg: r.interrupted
          ? '已中断目标当前轮次并注入紧急插话'
          : (isClosed ? '目标会话已关闭，已在后台自动唤醒并注入消息' : (isWorking && canQueueWhileBusy ? '已直接送入目标 Harness 运行队列（将在下一工具间隙或本轮后生效）' : '已直接注入目标会话终端')),
      };
    } finally {
      inFlightDeliveries.delete(targetNode.id);
    }
  }

  async function flushInbox(projectId, nodeId) {
    const proj = data.projects.find((x) => x.id === projectId);
    const node = proj && proj.nodes.find((n) => n.id === nodeId);
    if (!proj || !node) return { ok: false, msg: '找不到该节点' };
    if (!node.inbox || !node.inbox.length) return { ok: true, msg: '收件箱为空' };
    const freshMessages = node.inbox.filter((m) => !isStaleReadInboxItem(proj, node, m));
    if (!freshMessages.length) {
      node.inbox = [];
      save();
      return { ok: true, prunedStale: true, msg: '收件箱中的滞后通知均已被该节点主动读过，已静默清理' };
    }
    const messages = freshMessages;
    const combined = messages.map((m) => m.text).join('\n\n---\n\n');
    node.inbox = [];
    save();
    // Only the Web UI's 「立即唤醒投递」 calls this, so it goes through even while the project is paused.
    const result = await deliverToNode(proj, node, combined, { forceWake: true, userAction: true });
    if (result.delivered) {
      ctx.hpcAlerts?.inboxDelivered(proj, node, messages);
      ctx.hpcIdle?.inboxDelivered(proj, node, messages);
    }
    return result;
  }

  // On-demand resume of a specific node's interactive terminal (e.g. one-click Master restore from Projects UI).
  async function resumeNodeTerminal(projectId, nodeId) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    const node = nodeId
      ? (proj.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId)
      : (proj.nodes || []).find((n) => !n.archived && n.role === 'master');
    if (!node) return { ok: false, msg: '找不到目标节点（请先绑定 Master 会话）' };
    if (node.archived) return { ok: false, msg: '该节点已归档退役，无法拉起' };
    if (!node.sessionId) return { ok: false, msg: '该节点尚未绑定 sessionId，无法恢复原对话' };

    const live = liveSessionOf(node.machine, node.sessionId);
    const state = live ? live.state : 'history';
    if (live && state !== 'history' && state !== 'ended') {
      return { ok: true, alreadyOnline: true, nodeId: node.id, sessionId: node.sessionId, msg: '该会话当前在线，无需重复拉起' };
    }
    const now = Date.now();
    const prev = resumingNodes.get(node.id) || 0;
    if (now - prev < 30e3) {
      return { ok: true, resuming: true, nodeId: node.id, sessionId: node.sessionId, msg: '正在拉起该终端窗口，请稍候…' };
    }
    const r = await sendToAgent(node.machine, buildResumeRequest(proj, node, live));
    if (r && r.alreadyRunning === true) {
      if (Number.isInteger(r.launchPid) && r.launchPid > 0) node.launchPid = r.launchPid;
      resumingNodes.delete(node.id);
      node.updatedAt = now;
      save();
      return { ok: true, alreadyOnline: true, nodeId: node.id, sessionId: node.sessionId, msg: '该会话已在目标电脑运行，已接回现有终端' };
    }
    if (!r || !r.ok) {
      return { ok: false, msg: (r && r.msg) || '在目标电脑拉起原会话终端失败' };
    }
    if (Number.isInteger(r.launchPid) && r.launchPid > 0) node.launchPid = r.launchPid;
    resumingNodes.set(node.id, now);
    node.updatedAt = now;
    save();
    return { ok: true, resumed: true, nodeId: node.id, sessionId: node.sessionId, msg: r.msg || '已在目标电脑拉起交互终端恢复原对话' };
  }

  return { resumingNodes, inFlightDeliveries, deliverToNode, flushInbox, resumeNodeTerminal };
}

module.exports = { createSwarmDelivery };
