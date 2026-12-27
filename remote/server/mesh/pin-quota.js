// AmeMesh pinned-model quota handling: hold the original session/window when a pinned node hits
// quota/rate-limit instead of auto-handing off, and auto-wake it once quota recovers.
'use strict';
const { cleanStr, mentionTokenOf, isCoworkProject } = require('./helpers');

function clearQuotaWaiting(node) {
  if (!node) return false;
  let changed = false;
  if (node.quotaWaiting) {
    delete node.quotaWaiting;
    changed = true;
  }
  if (node.watchdogAlert && node.watchdogAlert.code === 'QUOTA_WAITING') {
    node.watchdogAlert = null;
    changed = true;
  }
  return changed;
}

function resolveEscalationMention(proj, node) {
  if (isCoworkProject(proj)) {
    const spoke = node && node.lastSpokeByNodeId
      ? (proj.nodes || []).find((n) => n && !n.archived && n.id === node.lastSpokeByNodeId && n.id !== node.id)
      : null;
    const initiator = (proj.nodes || []).find((n) => n && !n.archived && n.spawned === false && (!node || n.id !== node.id));
    const target = spoke || initiator || null;
    return target ? `${mentionTokenOf(target)} ` : '';
  }
  const masterNode = (proj.nodes || []).find((n) => n && !n.archived && n.role === 'master' && (!node || n.id !== node.id));
  return `${mentionTokenOf(masterNode)} `;
}

async function holdPinnedQuota({ proj, node, reason = 'quota', modelRouter, postBoard, recordEvent, notify, save }) {
  const curTime = Date.now();
  const tool = node.tool || 'claude';
  const model = node.model || '';
  const modelKey = `${tool}${model ? ':' + model : ''}`;
  const cleanReason = cleanStr(reason, 160) || 'quota';
  const ev = modelRouter && typeof modelRouter.evaluateToolQuota === 'function'
    ? modelRouter.evaluateToolQuota(tool, model)
    : null;
  node.quotaWaiting = {
    at: curTime,
    tool,
    model,
    reason: cleanReason,
    resetAt: (ev && Number(ev.resetAt)) || 0,
    nextCheckAt: 0,
  };
  node.watchdogAlert = {
    code: 'QUOTA_WAITING',
    label: '固定模型等待额度恢复',
    detail: cleanStr(cleanReason, 80),
    at: curTime,
  };
  node.updatedAt = curTime;
  recordEvent(proj, {
    source: 'watchdog',
    kind: 'QUOTA_WAITING',
    machine: node.machine,
    nodeId: node.id,
    summary: `固定模型节点 ${node.alias || node.id} (${modelKey}) 触发额度/限流，已保留原窗口等待额度恢复`,
    payload: { tool, model, reason: cleanReason, resetAt: node.quotaWaiting.resetAt },
  });
  const mention = resolveEscalationMention(proj, node);
  if (typeof postBoard === 'function') {
    await postBoard({
      projectId: proj.id,
      agent: '模型路由',
      kind: 'watchdog',
      text: `${mention}[固定模型等待恢复] 节点 ${node.alias || node.id} (${modelKey}) 触发额度/限流（${cleanReason}）。因已开启固定模型（pinModel），未自动换模型交接、已保留原窗口；额度恢复后将自动唤醒续跑（如需立即换人可调 mesh_review(action="unpin"/"handoff")）。`,
    });
  }
  if (typeof notify === 'function') {
    notify({
      title: '看门狗 · 固定模型等待额度恢复',
      body: `${proj.name} / ${node.alias || node.id} (${modelKey}) 已保留原窗口，恢复后自动续跑`,
      tag: `quota-wait-${node.id}`,
      url: `/#proj=${proj.id}`,
    });
  }
  save();
  return { ok: true, held: true, pinned: true };
}

function createPinnedQuotaWatcher({
  checkQuota = null,
  deliverToNode = async () => ({ ok: true }),
  postBoard = null,
  recordEvent = () => {},
  notify = () => {},
  save = () => {},
  now = () => Date.now(),
} = {}) {
  const waking = new Set();

  function checkNode(proj, node, live, category, curTime = now()) {
    if (!node || node.archived || !node.quotaWaiting) return false;
    if (node.pinModel !== true || category === 'working') {
      if (clearQuotaWaiting(node)) save();
      return false;
    }
    if (waking.has(node.id)) return true;
    if (node.quotaWaiting.nextCheckAt && curTime < node.quotaWaiting.nextCheckAt) return true;
    if (category === 'offline' || category === 'asking') return true;
    const ev = typeof checkQuota === 'function' ? checkQuota(node) : null;
    if (!ev || ev.healthy !== true) return true;

    const tool = node.tool || 'claude';
    const model = node.model || '';
    const modelKey = `${tool}${model ? ':' + model : ''}`;
    waking.add(node.id);
    const wakeText = `[AmeMesh 看门狗] 固定模型（${modelKey}）额度已恢复，请检查当前工作区进度并继续未完成任务。`;
    Promise.resolve(deliverToNode(proj, node, wakeText, { forceWake: true }))
      .then(async (r) => {
        if (r && r.ok !== false) {
          clearQuotaWaiting(node);
          node.updatedAt = now();
          recordEvent(proj, {
            source: 'watchdog',
            kind: 'QUOTA_RESUMED',
            machine: node.machine,
            nodeId: node.id,
            summary: `固定模型节点 ${node.alias || node.id} (${modelKey}) 额度已恢复，已自动唤醒续跑`,
            payload: { tool, model },
          });
          if (typeof postBoard === 'function') {
            await postBoard({
              projectId: proj.id,
              agent: '看门狗',
              kind: 'watchdog',
              text: `[额度恢复续跑] 固定模型节点 ${node.alias || node.id} (${modelKey}) 额度已恢复，已自动唤醒原窗口继续任务。`,
              skipWake: true,
            }).catch(() => {});
          }
          if (typeof notify === 'function') {
            notify({
              title: '看门狗 · 固定模型已自动续跑',
              body: `${proj.name} / ${node.alias || node.id} (${modelKey}) 额度恢复，已自动唤醒续跑`,
              tag: `quota-resume-${node.id}`,
              url: `/#proj=${proj.id}`,
            });
          }
          save();
        } else if (node.quotaWaiting) {
          node.quotaWaiting.nextCheckAt = now() + 5 * 60e3;
          save();
        }
      })
      .catch(() => {
        if (node.quotaWaiting) {
          node.quotaWaiting.nextCheckAt = now() + 5 * 60e3;
          save();
        }
      })
      .finally(() => waking.delete(node.id));
    return true;
  }

  return { checkNode };
}

module.exports = { clearQuotaWaiting, holdPinnedQuota, createPinnedQuotaWatcher };
