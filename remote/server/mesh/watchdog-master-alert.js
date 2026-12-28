// AmeMesh Watchdog Master escalation & transcript-write stall probe:
// Ensures every silent stall (quota freeze with 0 transcript writes, W1 fake-wake loop, W2-W6 node failures)
// deterministically wakes the active Master once per incident, eliminating the need for Master polling timers.
'use strict';

function findAlertMaster(proj, node, isCowork = false) {
  if (!proj || !Array.isArray(proj.nodes)) return null;
  if (isCowork) {
    return proj.nodes.find((n) => n && !n.archived && (!node || n.id !== node.id) && node && n.id === node.lastSpokeByNodeId)
      || proj.nodes.find((n) => n && !n.archived && (!node || n.id !== node.id) && n.spawned === false)
      || null;
  }
  return proj.nodes.find((n) => n && !n.archived && n.role === 'master' && (!node || n.id !== node.id)) || null;
}

function createMasterAlerter({
  deliverToNode = async () => ({ ok: true }),
  checkQuota = null,
  onQuotaExhausted = null,
  recordEvent = () => {},
  notify = async () => ({ sent: 0 }),
  save = () => {},
} = {}) {
  function alertMasterOnce(proj, node, track, code, headline, detail = '', isCowork = false) {
    if (!proj || !node || node.role === 'master') return false;
    const set = track && (track.masterAlertedCodes || (track.masterAlertedCodes = new Set()));
    if (set && set.has(code)) return false;
    const master = findAlertMaster(proj, node, isCowork);
    if (!master) return false;
    if (set) set.add(code);
    const lines = [
      `[AmeMesh 看门狗异常上报 (${code}) | 项目：${proj.name}]`,
      `异常节点：${node.alias || node.id} (${node.machine || '未知机器'}${node.tool ? ' · ' + node.tool : ''}${node.model ? ':' + node.model : ''})`,
      `异常摘要：${headline}`,
      detail ? `现场详情：${detail}` : null,
      '→ 请按需检视状态、下发指令，或调 mesh_review(action="handoff") 交接换人。',
    ].filter(Boolean);
    Promise.resolve(deliverToNode(proj, master, lines.join('\n'), {})).catch(() => {});
    return true;
  }

  function clearCode(track, code) {
    if (track && track.masterAlertedCodes) track.masterAlertedCodes.delete(code);
  }

  // Probe active running workers/verifiers whose transcript file stopped receiving bytes (e.g. Gemini stream freeze on quota cut).
  function checkTranscriptStall({ proj, node, live, track, cfg, curTime, busyWaiting = false, skipNode = false, isCowork = false }) {
    const stallMin = Number(cfg && cfg.transcriptStallMin);
    if (!(stallMin > 0) || !proj || !node || !live || !track) return false;
    if (node.role === 'master' || node.role === 'discuss' || isCowork) return false;
    const mtime = Number(live.transcriptMtime) || 0;
    if (!(mtime > 0)) return false;

    if (track.stalledMtime && mtime > track.stalledMtime) {
      track.stalledMtime = 0;
      clearCode(track, 'W3_TRANSCRIPT_STALL');
      if (node.watchdogAlert && node.watchdogAlert.code === 'W3_TRANSCRIPT_STALL') {
        node.watchdogAlert = null;
        save();
      }
    }
    if (busyWaiting || skipNode || live.asking) return false;

    const refAt = Math.max(
      mtime,
      Number(track.lastWorkStart) || 0,
      Number(node.lastMentionedAt) || 0,
      Number(node.launchAt) || 0
    );
    const silentMs = curTime - refAt;
    if (silentMs < stallMin * 60e3) return false;
    if (track.stalledMtime === mtime) return true;
    track.stalledMtime = mtime;

    const q = typeof checkQuota === 'function' ? checkQuota(node) : null;
    const quotaDead = Boolean(q && q.healthy === false);
    if (quotaDead && !node.pinModel && typeof onQuotaExhausted === 'function') {
      const reason = q.reason || q.magpieInfo || '会话日志停写且检测到模型额度已耗尽';
      Promise.resolve(onQuotaExhausted(proj, node, reason)).catch(() => {});
      return true;
    }

    const mins = Math.max(stallMin, Math.round((curTime - mtime) / 60e3));
    const quotaNote = quotaDead ? `；额度检查显示异常（${q.reason || q.magpieInfo || '已耗尽'}）` : '';
    const actNote = live.lastAct ? `，最后动作：「${String(live.lastAct).slice(0, 80)}」` : '';
    const summary = `会话文件已连续 ${mins} 分钟无新写入（状态 ${live.state || 'unknown'}${actNote}${quotaNote}）`;

    node.watchdogAlert = { code: 'W3_TRANSCRIPT_STALL', label: '会话停写疑似卡住', at: curTime };
    recordEvent(proj, {
      source: 'watchdog',
      kind: 'W3_TRANSCRIPT_STALL',
      machine: node.machine,
      nodeId: node.id,
      summary,
      payload: { silentMin: mins, transcriptMtime: mtime, liveState: live.state || '', quotaDead },
    });
    alertMasterOnce(proj, node, track, 'W3_TRANSCRIPT_STALL', summary);
    notify({
      title: '看门狗 · 节点会话停写疑似卡住',
      body: `${proj.name} / ${node.alias || node.id} (${node.machine})：${summary}`,
      tag: `wd-stall-${node.id}`,
      url: `/#proj=${proj.id}`,
    });
    save();
    return true;
  }

  // Update progress watermarks: clear unreportedNudgeCount only when real progress happened (new tool steps or mesh post/action).
  function refreshNudgeProgress(node, live, track) {
    if (!node || !track || !(track.unreportedNudgeCount > 0)) return;
    const curSteps = Number(live && live.steps) || 0;
    const lastNudgeAt = Number(track.lastNudgeSentAt) || 0;
    const spokeOrActed = (Number(node.lastPostAt) || 0) > lastNudgeAt || (Number(node.lastActAt) || 0) > lastNudgeAt;
    const ranNewSteps = curSteps > (Number(track.stepsAtLastNudge) || 0);
    if (spokeOrActed || ranNewSteps) {
      track.unreportedNudgeCount = 0;
      track.stepsAtLastNudge = curSteps;
      track.lastNudgeSentAt = 0;
    }
  }

  return { alertMasterOnce, clearCode, checkTranscriptStall, refreshNudgeProgress };
}

module.exports = { createMasterAlerter, findAlertMaster };
