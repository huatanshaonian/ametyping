'use strict';
// AmeMesh Watchdog deferred terminal close for archived nodes:
// When a node is archived while still actively running (`keptBusy`), it is tagged with
// `pendingTerminalClose: true` instead of force-killing its terminal mid-work.
// Once the node settles into a safe idle state (no permission card, no local bg task,
// no queued/running HPC job) for `pendingCloseGraceSec` (default 25s):
//   - If it only wrapped up (deltaSteps <= 2 since archive) -> silently auto-close its window.
//   - If it performed substantial additional work (deltaSteps >= 3) -> notify Master on the board
//     to inspect any new output and confirm closing, rather than discarding unseen results.

const DEFAULT_GRACE_SEC = 25;
const DEFAULT_MAX_WAIT_MIN = 30;
const MAX_AUTO_CLOSE_DELTA_STEPS = 2;

function isSafeIdleForClose(proj, node, live, hasPendingJobs) {
  if (!live || !live.online) return false;
  const idleState = ['idle', 'done', 'paused'].includes(live.state)
    || (live.state === 'waiting' && !live.asking);
  if (!idleState || live.asking) return false;
  if (live.bgWaiting === true) return false;
  if (Array.isArray(live.agents) && live.agents.some((a) => a && a.state === 'run')) return false;
  if (typeof hasPendingJobs === 'function' && hasPendingJobs(proj, node)) return false;
  return true;
}

function createArchiveCloseWatchdog({
  liveSessionOf = () => null,
  hasPendingJobs = () => false,
  onCloseNodeWindow = null,
  postBoard = null,
  recordEvent = () => {},
  notify = async () => ({ sent: 0 }),
  save = () => {},
} = {}) {
  const idleSince = new Map(); // `${proj.id}|${node.id}` -> ts
  const inFlight = new Set();

  function clearProject(projectId) {
    const prefix = `${projectId}|`;
    for (const k of [...idleSince.keys()]) {
      if (k.startsWith(prefix)) idleSince.delete(k);
    }
  }

  function checkProject(proj, cfg, curTime) {
    if (!proj || proj.watchdogPaused || proj.status === 'completed') return;
    const graceMs = Math.max(0, Number.isFinite(Number(cfg && cfg.pendingCloseGraceSec)) ? Number(cfg.pendingCloseGraceSec) : DEFAULT_GRACE_SEC) * 1000;
    const maxWaitMs = Math.max(1, Number.isFinite(Number(cfg && cfg.pendingCloseMaxWaitMin)) ? Number(cfg.pendingCloseMaxWaitMin) : DEFAULT_MAX_WAIT_MIN) * 60e3;

    for (const node of proj.nodes || []) {
      if (!node || !node.archived || node.pendingTerminalClose !== true || node.role === 'master') continue;
      const key = `${proj.id}|${node.id}`;
      if (!node.sessionId) {
        node.pendingTerminalClose = false;
        idleSince.delete(key);
        save();
        continue;
      }

      const live = liveSessionOf(node.machine, node.sessionId);
      if (!live || ['history', 'ended'].includes(live.state)) {
        node.pendingTerminalClose = false;
        node.terminalCloseFailed = false;
        idleSince.delete(key);
        save();
        continue;
      }
      if (!live.online) {
        idleSince.delete(key);
        continue;
      }

      if (!isSafeIdleForClose(proj, node, live, hasPendingJobs)) {
        idleSince.delete(key);
        const since = Number(node.pendingCloseSince) || 0;
        if (!node.pendingCloseNotified && since > 0 && curTime - since >= maxWaitMs) {
          node.pendingCloseNotified = true;
          const mins = Math.round((curTime - since) / 60e3);
          const summary = `已归档节点「${node.alias || node.id}」等待空闲关窗已超 ${mins} 分钟，仍在运行未自动关闭`;
          recordEvent(proj, {
            source: 'watchdog',
            kind: 'ARCHIVE_CLOSE_WAIT_TIMEOUT',
            machine: node.machine,
            nodeId: node.id,
            summary,
            payload: { waitMin: mins },
          });
          notify({
            title: '归档节点仍在运行，窗口暂未关闭',
            body: `${proj.name} / ${node.alias || node.id} (${node.machine}) 归档后已持续运行 ${mins} 分钟`,
            tag: `archive-wait-${node.id}`,
            url: `/#proj=${proj.id}`,
          });
          save();
        }
        continue;
      }

      if (!idleSince.has(key)) {
        idleSince.set(key, curTime);
        if (graceMs > 0) continue;
      }
      if (curTime - idleSince.get(key) < graceMs) continue;
      if (inFlight.has(key)) continue;

      const baseSteps = Number(node.pendingCloseBaseSteps) || 0;
      const curSteps = Number(live.steps) || 0;
      const deltaSteps = Math.max(0, curSteps - baseSteps);

      if (deltaSteps > MAX_AUTO_CLOSE_DELTA_STEPS) {
        node.pendingTerminalClose = false;
        node.pendingCloseNotified = true;
        idleSince.delete(key);
        const master = (proj.nodes || []).find((n) => n && !n.archived && n.role === 'master');
        const mention = master ? `@${master.alias || master.id} ` : '@master ';
        const summary = `已归档节点「${node.alias || node.id}」现已空闲，但归档后又执行了 ${deltaSteps} 步，暂未自动关窗，已提醒主控确认`;
        node.lastAct = `已归档退役（归档后又执行了 ${deltaSteps} 步，待主控确认关窗）`;
        node.updatedAt = curTime;
        recordEvent(proj, {
          source: 'watchdog',
          kind: 'ARCHIVE_CLOSE_CONFIRM',
          machine: node.machine,
          nodeId: node.id,
          summary,
          payload: { deltaSteps, baseSteps, curSteps },
        });
        if (typeof postBoard === 'function') {
          Promise.resolve(postBoard({
            projectId: proj.id,
            agent: '看门狗',
            kind: 'watchdog',
            text: `${mention}已归档节点 ${node.alias || node.id} (${node.machine}) 现已停止运行，但它在归档后又额外执行了 ${deltaSteps} 个步骤（可能包含未汇报的新产出），为防丢失已暂缓自动关窗。请核对确认后调用 mesh_review(nodeId="${node.id}", action="archive", closeTerminal=true, forceClose=true) 关闭窗口，或 unarchive 恢复。`,
          })).catch(() => {});
        }
        save();
        continue;
      }

      if (typeof onCloseNodeWindow !== 'function') continue;
      inFlight.add(key);
      Promise.resolve(onCloseNodeWindow(node))
        .then((cr) => {
          inFlight.delete(key);
          idleSince.delete(key);
          if (!node.archived || node.pendingTerminalClose !== true) return;
          node.pendingTerminalClose = false;
          const closed = Boolean(cr && cr.closed);
          node.terminalCloseFailed = !closed;
          node.updatedAt = Date.now();
          if (closed) {
            node.lastAct = '已归档退役（空闲后已自动关闭窗口）';
            recordEvent(proj, {
              source: 'watchdog',
              kind: 'ARCHIVE_AUTO_CLOSED',
              machine: node.machine,
              nodeId: node.id,
              summary: `已归档节点「${node.alias || node.id}」空闲后已自动关闭终端窗口`,
              payload: { deltaSteps },
            });
          } else {
            const detail = String((cr && cr.detail) || '原因不明').slice(0, 120);
            node.lastAct = `已归档退役（空闲后自动关闭窗口失败：${detail}，请手动关闭）`;
            recordEvent(proj, {
              source: 'watchdog',
              kind: 'ARCHIVE_AUTO_CLOSE_FAILED',
              machine: node.machine,
              nodeId: node.id,
              summary: `已归档节点「${node.alias || node.id}」空闲后自动关窗失败：${detail}`,
              payload: { detail },
            });
            notify({
              title: '归档节点的终端未能自动关闭',
              body: `${proj.name} / ${node.alias || node.id}：${detail}，请手动关闭窗口`,
              tag: `close-fail-${node.id}`,
              url: `/#proj=${proj.id}`,
            });
          }
          save();
        })
        .catch(() => {
          inFlight.delete(key);
        });
    }
  }

  return { checkProject, clearProject, isSafeIdleForClose };
}

module.exports = {
  createArchiveCloseWatchdog,
  DEFAULT_GRACE_SEC,
  DEFAULT_MAX_WAIT_MIN,
  MAX_AUTO_CLOSE_DELTA_STEPS,
};
