// Handle `launch_stage` reports from local pet / Linux headless launcher.
// Records `node.launchStage`, and immediately escalates `resume_failed` (with tmux pane capture) to Master/UI.
'use strict';
const { cleanStr, pausedBy, mentionTokenOf } = require('./helpers');

const RESUME_ALERT_DEBOUNCE_MS = 5 * 60e3;

function handleLaunchStage(ctx, machineName, d = {}) {
  const { data, save } = ctx;
  const p = (data.projects || []).find((x) => x.id === d.projectId);
  const n = p && (p.nodes || []).find((x) => x.id === d.nodeId && x.machine === machineName && !x.archived);
  if (!n) return { ok: false };

  const now = Date.now();
  const stage = cleanStr(d.stage, 20);
  const detail = cleanStr(d.detail, 400);
  n.launchStage = { stage, detail, at: now };

  if (stage === 'ready' && n.watchdogAlert && n.watchdogAlert.code === 'RESUME_STALLED') {
    n.watchdogAlert = null;
  }

  if (stage === 'resume_failed') {
    const prevAt = Number(n.lastResumeFailedAlertAt) || 0;
    const summary = detail || `恢复节点「${n.alias || n.id}」的交互会话失败或卡在启动画面`;
    n.watchdogAlert = { code: 'RESUME_STALLED', label: '恢复会话卡住', detail: summary.slice(0, 200), at: now };
    if (now - prevAt >= RESUME_ALERT_DEBOUNCE_MS) {
      n.lastResumeFailedAlertAt = now;
      if (typeof ctx.recordEvent === 'function') {
        ctx.recordEvent(p, {
          source: 'watchdog',
          kind: 'RESUME_STALLED',
          machine: machineName,
          nodeId: n.id,
          summary,
          payload: { stage, detail: summary },
        });
      }
      if (!pausedBy(p, data.projects)) {
        if (n.role !== 'master' && typeof ctx.postBoard === 'function') {
          const master = (p.nodes || []).find((x) => x && !x.archived && x.role === 'master' && x.id !== n.id);
          const mention = master ? `${mentionTokenOf(master)} ` : '@master ';
          Promise.resolve(ctx.postBoard({
            projectId: p.id,
            agent: '看门狗',
            kind: 'watchdog',
            text: `${mention}[恢复会话卡住] 节点 ${n.alias || n.id} (${machineName}) ${summary}。可在看板查看终端画面或介入处理。`,
          })).catch(() => {});
        }
        if (typeof ctx.notify === 'function') {
          Promise.resolve(ctx.notify({
            title: '看门狗 · 恢复会话卡住',
            body: `${p.name} / ${n.alias || n.id} (${machineName})：${summary}`.slice(0, 300),
            tag: `resume-stalled-${n.id}`,
            url: `/#proj=${p.id}`,
          })).catch(() => {});
        }
      }
    }
  }

  save();
  return { ok: true };
}

module.exports = { handleLaunchStage, RESUME_ALERT_DEBOUNCE_MS };
