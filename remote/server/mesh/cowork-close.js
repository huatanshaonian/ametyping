'use strict';
// Cowork consensus close:
// - Any active peer may propose closing a cowork room via `mesh_trigger(action="project_complete")`.
// - If other active members have not yet agreed (e.g. initiator still deciding, or a spawned buddy is
//   still actively working), post a proposal on the board and wait for consensus instead of forcing close.
// - Once all active members agree (or the initiator closes when spawned buddies are already idle/done),
//   archive & close all mesh-spawned buddy windows while preserving the initiator / user-opened windows.

const { cleanStr, mentionTokenOf } = require('./helpers');

const ACTIVE_WORK_STATES = new Set(['working', 'thinking', 'reading', 'message']);

function needsConfirmation(callerNode, otherNode, liveSessionOf) {
  if (!otherNode || otherNode.archived) return false;
  if (otherNode.readyToClose === true) return false;
  const callerIsInitiator = Boolean(callerNode && callerNode.spawned !== true);
  if (callerIsInitiator && otherNode.spawned === true) {
    const live = otherNode.sessionId && typeof liveSessionOf === 'function'
      ? liveSessionOf(otherNode.machine, otherNode.sessionId)
      : null;
    const st = live ? live.state : 'offline';
    if (!(live && live.asking) && !ACTIVE_WORK_STATES.has(st)) return false;
  }
  return true;
}

async function handleCoworkComplete(ctx, proj, callerNode, { summary = '', by = '', notifyParent, force = false } = {}) {
  const cleanSummary = cleanStr(summary, 1000);
  if (callerNode) {
    callerNode.readyToClose = true;
    if (cleanSummary) callerNode.closeSummary = cleanSummary;
    callerNode.updatedAt = Date.now();
  }

  // If the cowork project has any initiator / user-opened window (`spawned === false`), a mesh-spawned buddy
  // (`spawned === true`) can never unilaterally close the project — even if the initiator is temporarily offline
  // or archived, and even if `force: true` is passed. It may only record readiness and notify the initiator.
  const initiators = (proj.nodes || []).filter((n) => n && n.spawned === false);
  if (callerNode && callerNode.spawned === true && initiators.length > 0) {
    const activeInitiators = initiators.filter((n) => !n.archived);
    const mentions = (activeInitiators.length ? activeInitiators : initiators).map((n) => mentionTokenOf(n)).join(' ');
    const summaryPart = cleanSummary ? `（结论：${cleanSummary}）` : '';
    if (typeof ctx.postBoard === 'function') {
      await ctx.postBoard({
        projectId: proj.id,
        fromNodeId: callerNode.id,
        agent: callerNode.alias || callerNode.id,
        kind: 'post',
        text: `${mentions} [提议结束协同] 我已完成本轮任务${summaryPart}。本项目由发起人统筹收尾，如确认全部完成请由发起人调用 mesh_trigger(action="project_complete") 结项；如有后续请直接回复。`,
      });
    }
    ctx.save();
    return {
      ok: true,
      pending: true,
      completed: false,
      initiatorOnly: true,
      projectId: proj.id,
      waitingOn: initiators.map((n) => ({ id: n.id, alias: n.alias || n.id })),
      msg: `本项目由发起人（${initiators.map((n) => n.alias || n.id).join('、')}）决定结项；已记录你的完成意愿并通知发起人，未直接关闭项目。`,
    };
  }

  const canForce = force === true && (!callerNode || callerNode.spawned !== true);
  const activeOthers = (proj.nodes || []).filter((n) => n && !n.archived && (!callerNode || n.id !== callerNode.id));
  const waitingOn = canForce ? [] : activeOthers.filter((n) => needsConfirmation(callerNode, n, ctx.liveSessionOf));

  if (waitingOn.length > 0) {
    const mentions = waitingOn.map((n) => mentionTokenOf(n)).join(' ');
    const summaryPart = cleanSummary ? `（结论：${cleanSummary}）` : '';
    if (typeof ctx.postBoard === 'function') {
      await ctx.postBoard({
        projectId: proj.id,
        fromNodeId: callerNode ? callerNode.id : undefined,
        agent: (callerNode && (callerNode.alias || callerNode.id)) || by || '搭档',
        kind: 'post',
        text: `${mentions} [提议结束协同] 我已完成本次协作${summaryPart}。若你确认无后续事项，请调用 mesh_trigger(action="project_complete") 即可共同解除本次协同（系统将关闭拉起的搭档窗口，保留发起主窗口不动）；若还有后续任务，直接回复即可。`,
      });
    }
    ctx.save();
    const forceHint = (!callerNode || callerNode.spawned !== true) ? '（如需立刻强制解散，可再次调用并传 force=true）' : '';
    return {
      ok: true,
      pending: true,
      completed: false,
      projectId: proj.id,
      waitingOn: waitingOn.map((n) => ({ id: n.id, alias: n.alias || n.id })),
      msg: `已记录完成意愿并通知 ${waitingOn.map((n) => n.alias || n.id).join('、')} 确认；全员一致后将自动解除协同并关闭拉起的搭档窗口。${forceHint}`,
    };
  }

  const closedNodes = [];
  const preservedNodes = [];
  for (const n of [...(proj.nodes || [])]) {
    if (!n || n.archived) continue;
    if (n.spawned === true) {
      if (typeof ctx.reviewNode === 'function') {
        const rr = await ctx.reviewNode({
          projectId: proj.id,
          nodeId: n.id,
          action: 'archive',
          closeTerminal: true,
          forceClose: canForce,
          _origin: 'ui',
          note: canForce ? '轻量协同由发起人强制解散，自动退场' : '轻量协同全员确认结束，自动退场',
        });
        closedNodes.push({ id: n.id, alias: n.alias || n.id, terminalClosed: Boolean(rr && rr.terminalClosed) });
      }
    } else {
      preservedNodes.push({ id: n.id, alias: n.alias || n.id });
      if (n.machine && n.sessionId && proj.groupId && ctx.marks && typeof ctx.marks.set === 'function') {
        const key = `${n.machine}|${n.sessionId}`;
        const cur = ctx.marks.get && ctx.marks.get().sessions && ctx.marks.get().sessions[key];
        if (cur && cur.group === proj.groupId) ctx.marks.set({ key, group: '' });
      }
    }
  }

  const mergedSummary = cleanSummary
    || (proj.nodes || []).map((n) => n && n.closeSummary).filter(Boolean).join('；').slice(0, 1000);
  const doneRes = ctx.setProjectStatus(proj.id, 'completed', {
    summary: mergedSummary,
    by: by || (callerNode && (callerNode.alias || callerNode.id)) || 'peer',
    notifyParent,
  });
  return {
    ...doneRes,
    completed: true,
    pending: false,
    closedNodes,
    preservedNodes,
    msg: `轻量协同「${proj.name}」已全员确认结束：已归档关闭 ${closedNodes.length} 个拉起的搭档窗口，保留 ${preservedNodes.length} 个发起/原窗口不动。`,
  };
}

module.exports = { handleCoworkComplete };
