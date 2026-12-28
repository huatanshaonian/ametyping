// AmeMesh Watchdog: fast auto-recovery & escalation for transient transport/network stream interruptions.
'use strict';
const { looksLikeQuotaError, mentionTokenOf } = require('./helpers');

const ACTIVITY_PREFIX_RE = /^\s*(在跑：|在读 |在改 |在写 |在找|在搜 |在看网页 |派了个助手：|正在：|在整理待办|在用技能 |在用 )/;
const TRANSPORT_ERR_RE = /\b(transport error|stream (?:disconnected|ended|closed|aborted|error)|connection (?:reset|closed|aborted|lost|refused)|econnreset|etimedout|epipe|und_err_socket|socket hang up|fetch failed|network error|incomplete chunked|unexpected eof)\b/i;

const FIRST_RETRY_MS = 30e3;
const NEXT_STEP_MS = 90e3;
const MAX_AUTO_RETRIES = 2;

function looksLikeTransportError(text, state = '') {
  const s = String(text || '');
  if (!s || ACTIVITY_PREFIX_RE.test(s)) return false;
  if (looksLikeQuotaError(s, state)) return false;
  return TRANSPORT_ERR_RE.test(s);
}

function createTransportRecovery({
  deliverToNode = async () => ({ ok: true }),
  postBoard = null,
  recordEvent = () => {},
  notify = async () => ({ sent: 0 }),
  save = () => {},
} = {}) {
  function resetTrack(track) {
    if (!track) return;
    track.transportRetries = 0;
    track.lastTransportActionAt = 0;
    track.transportAlerted = false;
    track.transportSince = 0;
  }

  // Returns true when the node is currently in a transport-error idle state (handled here so W1 does not double-nudge).
  function checkNode({ proj, node, live, track, isIdle, curTime, busyWaiting = false, isCowork = false }) {
    if (!proj || !node || !live || !track || node.role === 'discuss') return false;
    const staleErrorState = live.state === 'error' && !live.asking && curTime - (Number(live.last) || 0) >= FIRST_RETRY_MS;
    const stoppedOnTransport = (isIdle || staleErrorState) && looksLikeTransportError(live.lastAct, live.state);
    if (!stoppedOnTransport || busyWaiting) {
      if (!stoppedOnTransport && track.transportSince) resetTrack(track);
      return false;
    }

    if (!track.transportSince) track.transportSince = curTime;
    const detail = String(live.lastAct || 'transport error').replace(/\s+/g, ' ').trim().slice(0, 100);
    const retries = Number(track.transportRetries) || 0;

    if (retries < MAX_AUTO_RETRIES) {
      const waitMs = retries === 0 ? FIRST_RETRY_MS : NEXT_STEP_MS;
      const refAt = retries === 0 ? track.transportSince : (track.lastTransportActionAt || track.transportSince);
      if (curTime - refAt < waitMs) return true;

      const attempt = retries + 1;
      track.transportRetries = attempt;
      track.lastTransportActionAt = curTime;
      node.watchdogAlert = { code: 'W1_TRANSPORT_RETRY', label: `传输中断自动续跑 (${attempt}/${MAX_AUTO_RETRIES})`, detail, at: curTime };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'W1_TRANSPORT_RETRY',
        machine: node.machine,
        nodeId: node.id,
        summary: `检测到传输中断（${detail}），已发送第 ${attempt}/${MAX_AUTO_RETRIES} 次自动续跑指令`,
        payload: { attempt, maxRetries: MAX_AUTO_RETRIES, detail },
      });
      save();

      const prompt = `[AmeMesh 自动续跑 (${attempt}/${MAX_AUTO_RETRIES})] 检测到上一轮因网络传输错误（${detail}）意外中断。请快速核对最后一步的执行状态（避免重复执行已生效的操作），然后继续完成当前任务。`;
      Promise.resolve(deliverToNode(proj, node, prompt, {}))
        .then((r) => {
          if (!r || (!r.delivered && !r.resumed && !r.resuming && !r.busy)) {
            // Delivery failed outright: fast-forward escalation on the next tick instead of waiting 90s
            track.transportRetries = MAX_AUTO_RETRIES;
            track.lastTransportActionAt = 0;
          }
        })
        .catch(() => {
          track.transportRetries = MAX_AUTO_RETRIES;
          track.lastTransportActionAt = 0;
        });
      return true;
    }

    if (!track.transportAlerted) {
      const refAt = track.lastTransportActionAt || track.transportSince;
      if (refAt > 0 && curTime - refAt < NEXT_STEP_MS) return true;
      track.transportAlerted = true;
      track.activeAlerts.add('W1_TRANSPORT_STALLED');
      node.watchdogAlert = { code: 'W1_TRANSPORT_STALLED', label: '传输中断未恢复', detail, at: curTime };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'W1_TRANSPORT_STALLED',
        machine: node.machine,
        nodeId: node.id,
        summary: `节点因传输错误（${detail}）中断，连续 ${MAX_AUTO_RETRIES} 次自动续跑仍未恢复工作`,
        payload: { retries: MAX_AUTO_RETRIES, detail },
      });
      if (!isCowork && node.role !== 'master' && typeof postBoard === 'function') {
        const master = (proj.nodes || []).find((n) => n && !n.archived && n.role === 'master' && n.id !== node.id);
        const mention = master ? `${mentionTokenOf(master)} ` : '@master ';
        Promise.resolve(postBoard({
          projectId: proj.id,
          agent: '看门狗',
          kind: 'watchdog',
          text: `${mention}[W1-传输中断] 节点 ${node.alias || node.id} (${node.machine}) 遭遇「${detail}」后连续 ${MAX_AUTO_RETRIES} 次自动续跑仍未恢复，请介入检查。`,
        })).catch(() => {});
      }
      notify({
        title: '看门狗 · 节点传输中断未恢复',
        body: `${proj.name} / ${node.alias || node.id} (${node.machine}) 报「${detail}」后自动续跑未恢复`,
        tag: `wd-transport-${node.id}`,
        url: `/#proj=${proj.id}`,
      });
      save();
    }
    return true;
  }

  return { checkNode, resetTrack };
}

module.exports = {
  looksLikeTransportError,
  createTransportRecovery,
  FIRST_RETRY_MS,
  NEXT_STEP_MS,
  MAX_AUTO_RETRIES,
};
