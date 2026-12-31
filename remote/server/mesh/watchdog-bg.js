// AmeMesh Watchdog background-wait handler:
// When a worker ends its turn while waiting on an active native background command or subagent (`bgWaiting`),
// suppresses false W1 auto-forwarding/nudges while liveness (`bgActiveAt`) advances; if the background task
// hangs (0 CPU & 0 log growth >= bgHangMin) or exceeds unmanaged ceiling (bgMaxMin), wakes the worker first,
// then escalates to Master only if the worker remains unresponsive.
'use strict';

const DEFAULT_BG_HANG_MIN = 10;
const DEFAULT_BG_MAX_MIN = 30;

function isNodeBgWaiting(live) {
  if (!live || !live.online) return false;
  if (live.bgWaiting === true) return true;
  return Array.isArray(live.agents) && live.agents.some((a) => a && a.state === 'run');
}

function latestAgentActivity(live) {
  if (!live || !Array.isArray(live.agents)) return 0;
  let mx = 0;
  for (const a of live.agents) {
    if (a && a.state === 'run' && Number(a.last) > mx) mx = Number(a.last);
  }
  return mx;
}

function createBgWatchdog({
  sendToAgent = async () => ({ ok: true }),
  deliverToNode = async () => ({ ok: true }),
  masterAlerter = null,
  recordEvent = () => {},
  notify = async () => ({ sent: 0 }),
  save = () => {},
} = {}) {
  function resetTrack(node, track, saveOnClear = false) {
    if (!track) return;
    const had = Boolean(track.bgSince || track.bgWarnedAt || track.bgEscalated);
    track.bgSince = 0;
    track.bgWarnedAt = 0;
    track.bgWarnedActiveAt = 0;
    track.bgEscalated = false;
    track.stepsAtBgWarn = 0;
    track.activeAlerts.delete('W1_BG_HANG');
    if (masterAlerter) masterAlerter.clearCode(track, 'W1_BG_HANG');
    if (had && node && node.watchdogAlert && (node.watchdogAlert.code === 'W1_BG_HANG' || node.watchdogAlert.code === 'W1_BG_CHECK')) {
      node.watchdogAlert = null;
      if (saveOnClear) save();
    }
  }

  // Returns true when this node is waiting on a native background task/subagent (so W1 / W3-Stall must skip it).
  function checkNode({ proj, node, live, track, cfg, curTime, isIdle, hasManagedJobs = false, isCowork = false }) {
    if (!proj || !node || !track || node.role === 'master' || node.role === 'discuss') return false;
    if (hasManagedJobs) track.hadManagedJobsAt = curTime;
    if (!isIdle || hasManagedJobs || !isNodeBgWaiting(live)) {
      resetTrack(node, track, true);
      return false;
    }

    if (!track.bgSince) {
      const rawStart = Number(live.bgStartedAt) > 0 ? Number(live.bgStartedAt) : curTime;
      track.bgSince = Math.max(rawStart, Number(track.hadManagedJobsAt) || 0);
    }
    const rawActive = Number(live.bgActiveAt) > 0 ? Number(live.bgActiveAt) : latestAgentActivity(live);
    const activeAt = Math.max(rawActive || 0, track.bgSince);

    // If background activity resumed after an earlier hang warning, clear the warning state.
    if (track.bgWarnedAt && activeAt > (track.bgWarnedActiveAt || track.bgWarnedAt)) {
      track.bgWarnedAt = 0;
      track.bgWarnedActiveAt = 0;
      track.bgEscalated = false;
      track.activeAlerts.delete('W1_BG_HANG');
      if (masterAlerter) masterAlerter.clearCode(track, 'W1_BG_HANG');
      if (node.watchdogAlert && (node.watchdogAlert.code === 'W1_BG_HANG' || node.watchdogAlert.code === 'W1_BG_CHECK')) {
        node.watchdogAlert = null;
        save();
      }
    }

    const bgHangMin = Number(cfg && cfg.bgHangMin) > 0 ? Number(cfg.bgHangMin) : DEFAULT_BG_HANG_MIN;
    const bgMaxMin = Number(cfg && cfg.bgMaxMin) > 0 ? Number(cfg.bgMaxMin) : DEFAULT_BG_MAX_MIN;
    const silentMs = Math.max(0, curTime - activeAt);
    const totalMs = Math.max(0, curTime - track.bgSince);
    const isHung = silentMs >= bgHangMin * 60e3;
    const isOvertime = !isHung && totalMs >= bgMaxMin * 60e3;

    if (!isHung && !isOvertime) {
      return true; // Healthy background task in progress: do not auto-forward or nudge
    }

    const silentMin = Math.max(1, Math.round(silentMs / 60e3));
    const totalMin = Math.max(1, Math.round(totalMs / 60e3));

    if (!track.bgWarnedAt) {
      track.bgWarnedAt = curTime;
      track.bgWarnedActiveAt = activeAt;
      track.stepsAtBgWarn = Number(live.steps) || 0;
      const label = isHung ? '后台任务疑似挂死' : '后台等待超时';
      const summary = isHung
        ? `节点等待的后台任务已连续 ${silentMin} 分钟无 CPU 与日志进展，已唤醒节点自检`
        : `节点等待的非托管后台任务已持续 ${totalMin} 分钟未结束，已唤醒节点核查`;
      const prompt = isHung
        ? `[AmeMesh 看门狗提醒] 检测到你正在等待的后台任务已连续 ${silentMin} 分钟无 CPU 与日志进展，疑似挂死或等待交互输入。请立即检查后台任务输出与状态：若已卡死请终止重跑（长算例建议用 mesh_run 托管）；若遇阻塞请用 mesh_board_post 开头写 [blocked] 说明。`
        : `[AmeMesh 看门狗提醒] 你等待的非托管后台任务已持续 ${totalMin} 分钟仍未结束。请核查任务是否在正常推进：长耗时算例请改用 mesh_run 托管或发黑板 [waiting 至 HH:MM] 报备进度；若异常空转请终止处理。`;
      node.watchdogAlert = { code: 'W1_BG_CHECK', label, at: curTime };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'W1_BG_CHECK',
        machine: node.machine,
        nodeId: node.id,
        summary,
        payload: { bgKind: live.bgKind || 'bg', silentMin, totalMin, isHung, isOvertime },
      });
      Promise.resolve(sendToAgent(node.machine, { t: 'send', id: node.sessionId, text: prompt, deferIfBusy: true })).then((r) => {
        if ((!r || !r.ok) && !(r && r.busy)) {
          deliverToNode(proj, node, prompt, {}).catch(() => {});
        }
      }).catch(() => {});
      save();
      return true;
    }

    // Check if the worker woke up and acted/posted after the warning
    const progressed = (Number(live.steps) || 0) > (track.stepsAtBgWarn || 0)
      || (Number(node.lastPostAt) || 0) > track.bgWarnedAt
      || (Number(node.lastActAt) || 0) > track.bgWarnedAt;
    if (progressed) {
      resetTrack(node, track, true);
      return true;
    }

    const escMin = Number(cfg && cfg.bgEscalateMin) > 0
      ? Number(cfg.bgEscalateMin)
      : (Number(cfg && cfg.idleAlertMin) > 0 ? Number(cfg.idleAlertMin) : 5);
    if (!track.bgEscalated && !isCowork && curTime - track.bgWarnedAt >= escMin * 60e3) {
      track.bgEscalated = true;
      track.activeAlerts.add('W1_BG_HANG');
      const escSummary = isHung
        ? `等待的后台任务连续 ${silentMin} 分钟无 CPU/日志进展且唤醒后无响应，疑似挂死`
        : `非托管后台等待已超 ${totalMin} 分钟且唤醒后无响应`;
      node.watchdogAlert = { code: 'W1_BG_HANG', label: '后台任务挂死未响应', at: curTime };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'W1_BG_HANG',
        machine: node.machine,
        nodeId: node.id,
        summary: escSummary,
        payload: { bgKind: live.bgKind || 'bg', silentMin, totalMin },
      });
      if (masterAlerter) {
        masterAlerter.alertMasterOnce(proj, node, track, 'W1_BG_HANG', escSummary, live.lastAct || '', isCowork);
      }
      notify({
        title: '看门狗 · 节点后台任务疑似挂死',
        body: `${proj.name} / ${node.alias || node.id} (${node.machine})：${escSummary}`,
        tag: `wd-bghang-${node.id}`,
        url: `/#proj=${proj.id}`,
      });
      save();
    }
    return true;
  }

  return { checkNode, resetTrack };
}

module.exports = {
  isNodeBgWaiting,
  createBgWatchdog,
  DEFAULT_BG_HANG_MIN,
  DEFAULT_BG_MAX_MIN,
};
