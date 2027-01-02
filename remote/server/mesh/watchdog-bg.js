// AmeMesh Watchdog background-wait handler:
// When a worker ends its turn while waiting on an active native background command or subagent (`bgWaiting`),
// suppresses false W1 auto-forwarding/nudges while liveness (`bgActiveAt`) advances; if the background task
// appears hung (0 CPU & 0 log growth >= bgHangMin) or exceeds unmanaged ceiling (bgMaxMin), FIRST checks whether
// the tracked `mesh_run` already exited (via recent exit record or agent `check-run` PID + `<log>.exit` probe):
// if exited, replays the exit notice to wake the worker instead of misreporting a hang; otherwise wakes the worker
// first, then escalates to Master only if the worker remains unresponsive.
'use strict';

const DEFAULT_BG_HANG_MIN = 10;
const DEFAULT_BG_MAX_MIN = 30;
const RECENT_EXIT_GRACE_MS = 30 * 60e3;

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
  getBgRunInfo = () => null,
  masterAlerter = null,
  recordEvent = () => {},
  notify = async () => ({ sent: 0 }),
  save = () => {},
} = {}) {
  const probingNodes = new Set();

  function resetTrack(node, track, saveOnClear = false) {
    if (!track) return;
    const had = Boolean(track.bgSince || track.bgWarnedAt || track.bgEscalated || track.bgExitReplayedAt);
    track.bgSince = 0;
    track.bgWarnedAt = 0;
    track.bgWarnedActiveAt = 0;
    track.bgEscalated = false;
    track.bgExitReplayedAt = 0;
    track.bgExitReplayInfo = null;
    track.stepsAtBgWarn = 0;
    track.activeAlerts.delete('W1_BG_HANG');
    if (masterAlerter) masterAlerter.clearCode(track, 'W1_BG_HANG');
    if (had && node && node.watchdogAlert && (node.watchdogAlert.code === 'W1_BG_HANG' || node.watchdogAlert.code === 'W1_BG_CHECK' || node.watchdogAlert.code === 'W1_BG_EXIT_REPLAY')) {
      node.watchdogAlert = null;
      if (saveOnClear) save();
    }
  }

  function noteRunExited(track, curTime, evt) {
    if (!track) return;
    track.hadManagedJobsAt = curTime;
    // Reset stale bgSince so a 25s cached bg-liveness snapshot right after exit never instant-fires W1_BG_CHECK.
    if (!track.bgWarnedAt) track.bgSince = curTime;
    if (evt) {
      const p = evt.payload || {};
      track.lastRunExit = {
        ts: curTime,
        label: p.label || evt.summary || '后台作业',
        exitCode: typeof p.exitCode === 'number' ? p.exitCode : (evt.kind === 'exit_ok' ? 0 : 1),
        durationMs: Number(p.durationMs) || 0,
        logFile: p.logFile || '',
        tail: p.tail || '',
      };
    }
  }

  function sendReplayNotice({ proj, node, live, track, curTime, exitInfo }) {
    track.bgWarnedAt = curTime;
    track.bgExitReplayedAt = curTime;
    track.bgExitReplayInfo = exitInfo;
    track.stepsAtBgWarn = Number(live.steps) || 0;
    const codeLabel = typeof exitInfo.exitCode === 'number' ? exitInfo.exitCode : '未知';
    const label = exitInfo.label || '后台作业';
    const durStr = exitInfo.durationMs ? `（耗时 ${Math.round(exitInfo.durationMs / 1000)}s）` : '';
    const prompt = `[AmeMesh 后台作业已退出（看门狗补发） | 项目：${proj.name} | 机器：${node.machine}]\n`
      + `作业名称：${label}\n`
      + `退出码：${codeLabel}${durStr}\n`
      + `${exitInfo.logFile ? `日志文件：${exitInfo.logFile}\n` : ''}`
      + `${exitInfo.tail ? `日志末尾：\n${exitInfo.tail}\n` : ''}`
      + '该后台作业早已退出（并非挂死），此前的退出通知未能唤醒你。请立即检查日志与结果并继续推进；契约目标全部达成时用 mesh_report 交卷。';
    node.watchdogAlert = { code: 'W1_BG_EXIT_REPLAY', label: `作业已退出(${codeLabel})，已补发唤醒`, at: curTime };
    recordEvent(proj, {
      source: 'watchdog',
      kind: 'W1_BG_EXIT_REPLAY',
      machine: node.machine,
      nodeId: node.id,
      summary: `检测到后台作业「${label}」已退出（码 ${codeLabel}），已向节点补发退出事件（非挂死）`,
      payload: { label, exitCode: exitInfo.exitCode, logFile: exitInfo.logFile || '' },
    });
    Promise.resolve(sendToAgent(node.machine, { t: 'send', id: node.sessionId, text: prompt, deferIfBusy: true })).then((r) => {
      if ((!r || !r.ok) && !(r && r.busy)) {
        deliverToNode(proj, node, prompt, { isEvent: true }).catch(() => {});
      }
    }).catch(() => {});
    save();
  }

  function sendHangWarning({ proj, node, live, track, curTime, activeAt, isHung, isOvertime, silentMin, totalMin }) {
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
    if (track.bgWarnedAt && !track.bgExitReplayedAt && activeAt > (track.bgWarnedActiveAt || track.bgWarnedAt)) {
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
      // 1) Check in-memory recent exit first (zero RPC cost)
      const bgInfo = typeof getBgRunInfo === 'function' ? getBgRunInfo(proj, node) : null;
      const recent = (bgInfo && bgInfo.recentExit) || (track.lastRunExit && (curTime - track.lastRunExit.ts <= RECENT_EXIT_GRACE_MS) ? track.lastRunExit : null);
      const lastActTs = Math.max(Number(node.lastPostAt) || 0, Number(node.lastActAt) || 0, Number(node.lastWorkAt) || 0);
      const recentEndTs = recent ? (Number(recent.endedAt || recent.ts) || 0) : 0;
      if (recent && recentEndTs > 0 && (curTime - recentEndTs <= RECENT_EXIT_GRACE_MS) && lastActTs < recentEndTs) {
        sendReplayNotice({ proj, node, live, track, curTime, exitInfo: recent });
        return true;
      }

      // 2) If there is a tracked logFile / exitFile / pid, probe the agent before declaring a hang
      const probeTarget = (bgInfo && bgInfo.active) || recent;
      if (probeTarget && (probeTarget.pid > 0 || probeTarget.exitFile || probeTarget.logFile)) {
        if (probingNodes.has(node.id)) return true;
        probingNodes.add(node.id);
        Promise.resolve(sendToAgent(node.machine, {
          t: 'check-run',
          pid: probeTarget.pid || 0,
          logFile: probeTarget.logFile || '',
          exitFile: probeTarget.exitFile || '',
        })).then((res) => {
          if (res && res.ok && res.exited) {
            sendReplayNotice({
              proj, node, live, track, curTime,
              exitInfo: {
                label: res.label || probeTarget.label || '后台作业',
                exitCode: typeof res.exitCode === 'number' ? res.exitCode : undefined,
                durationMs: Number(res.durationMs) || 0,
                logFile: probeTarget.logFile || '',
                tail: res.tail || '',
              },
            });
          } else {
            sendHangWarning({ proj, node, live, track, curTime, activeAt, isHung, isOvertime, silentMin, totalMin });
          }
        }).catch(() => {
          sendHangWarning({ proj, node, live, track, curTime, activeAt, isHung, isOvertime, silentMin, totalMin });
        }).finally(() => {
          probingNodes.delete(node.id);
        });
        return true;
      }

      sendHangWarning({ proj, node, live, track, curTime, activeAt, isHung, isOvertime, silentMin, totalMin });
      return true;
    }

    // Check if the worker woke up and acted/posted after the warning/replay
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
      const replay = track.bgExitReplayInfo;
      const escSummary = replay
        ? `后台作业「${replay.label || '后台作业'}」早已退出（码 ${typeof replay.exitCode === 'number' ? replay.exitCode : '未知'}），补发退出事件后节点仍无响应`
        : (isHung
          ? `等待的后台任务连续 ${silentMin} 分钟无 CPU/日志进展且唤醒后无响应，疑似挂死`
          : `非托管后台等待已超 ${totalMin} 分钟且唤醒后无响应`);
      node.watchdogAlert = { code: 'W1_BG_HANG', label: replay ? '退出事件补发后无响应' : '后台任务挂死未响应', at: curTime };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'W1_BG_HANG',
        machine: node.machine,
        nodeId: node.id,
        summary: escSummary,
        payload: { bgKind: live.bgKind || 'bg', silentMin, totalMin, ...(replay ? { replayedExitCode: replay.exitCode } : {}) },
      });
      if (masterAlerter) {
        masterAlerter.alertMasterOnce(proj, node, track, 'W1_BG_HANG', escSummary, live.lastAct || '', isCowork);
      }
      notify({
        title: replay ? '看门狗 · 节点未响应作业退出' : '看门狗 · 节点后台任务疑似挂死',
        body: `${proj.name} / ${node.alias || node.id} (${node.machine})：${escSummary}`,
        tag: `wd-bghang-${node.id}`,
        url: `/#proj=${proj.id}`,
      });
      save();
    }
    return true;
  }

  return { checkNode, resetTrack, noteRunExited };
}

module.exports = {
  isNodeBgWaiting,
  createBgWatchdog,
  DEFAULT_BG_HANG_MIN,
  DEFAULT_BG_MAX_MIN,
};
