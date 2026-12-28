// AmeMesh timers: the one sanctioned way for a mesh node to "wake me again in N minutes". Registered with
// mesh_trigger(action="timer"), or by the wake-guard hook when a node runs a pure `sleep` wait (remote/agent/wake-guard.js).
// Kept on the project (proj.timers), shown in 项目管理, delivered through deliverToNode — so a user-paused project holds
// the wake in the inbox until it is resumed — and they survive a crashed session or a server restart.
'use strict';
const { idGen, cleanStr } = require('./mesh/helpers');

const MIN_S = 60;
const MAX_S = 7 * 86400;
const MAX_PER_NODE = 5;
const MAX_PER_PROJECT = 50;

// "20m", "1h30m", "90s", "2d", 900, "900" (seconds) -> seconds, or 0 when unreadable.
function parseAfter(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  const s = String(v || '').trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));
  const re = /(\d+(?:\.\d+)?)\s*(d|h|m|s)/g;
  let total = 0, used = '', m;
  while ((m = re.exec(s))) { total += Number(m[1]) * { d: 86400, h: 3600, m: 60, s: 1 }[m[2]]; used += m[0]; }
  return used.replace(/\s/g, '') === s.replace(/\s/g, '') ? Math.round(total) : 0;
}

const fmtClock = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const fmtSpan = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} 小时${s % 3600 >= 60 ? ` ${Math.round((s % 3600) / 60)} 分钟` : ''}` : `${Math.max(1, Math.round(s / 60))} 分钟`);

function createMeshTimers(ctx, { now = () => Date.now() } = {}) {
  // ctx keys are read at call time: deliverToNode and resolveCaller are assembled after this factory may run.
  const projects = () => (ctx.data && ctx.data.projects) || [];
  const view = (t) => ({ id: t.id, nodeId: t.nodeId, dueAt: t.dueAt, text: t.text, createdAt: t.createdAt, source: t.source });

  function add(proj, node, { after, text = '', source = 'mesh' } = {}) {
    const secs = parseAfter(after);
    if (!secs) return { ok: false, msg: 'after 无法识别，请写成 "20m"、"1h30m"、"900s" 或秒数' };
    if (secs < MIN_S) return { ok: false, msg: `定时唤醒至少 ${MIN_S} 秒；更短的等待请直接在命令里完成` };
    if (secs > MAX_S) return { ok: false, msg: '定时唤醒最长 7 天' };
    const cleanText = cleanStr(text, 1000) || '定时等待结束，请继续之前的任务。';
    proj.timers = Array.isArray(proj.timers) ? proj.timers : [];
    const dueAt = now() + secs * 1000;
    // The same reminder re-armed (a node polling the same thing) moves the existing timer instead of stacking another.
    const same = proj.timers.find((t) => t.nodeId === node.id && t.text === cleanText);
    if (same) {
      same.dueAt = dueAt;
      same.source = source;
    } else {
      if (proj.timers.filter((t) => t.nodeId === node.id).length >= MAX_PER_NODE) return { ok: false, msg: `每个节点最多同时挂 ${MAX_PER_NODE} 个定时器，请先 timer_cancel 不需要的` };
      if (proj.timers.length >= MAX_PER_PROJECT) return { ok: false, msg: '本项目定时器数量已达上限' };
      proj.timers.push({ id: idGen('tmr'), nodeId: node.id, dueAt, text: cleanText, createdAt: now(), source });
    }
    const timer = same || proj.timers[proj.timers.length - 1];
    ctx.recordEvent(proj, {
      source: 'timer', kind: 'TIMER_SET', machine: node.machine, nodeId: node.id,
      summary: `${node.alias || node.id} 登记定时唤醒：${fmtSpan(secs)}后（${fmtClock(dueAt)}）${source === 'hook' ? '，由纯 sleep 等待自动转换' : ''}`,
      payload: { timerId: timer.id, dueAt, source },
    });
    return {
      ok: true, timer: view(timer), dueAt, seconds: secs,
      msg: `已登记定时唤醒，${fmtSpan(secs)}后（${fmtClock(dueAt)}）唤醒「${node.alias || node.id}」。请直接结束本轮回复，不要再用 sleep 等待；项目被暂停时唤醒会推迟到恢复后。`,
    };
  }

  function cancel(proj, timerId, byNode) {
    const t = (proj.timers || []).find((x) => x.id === timerId);
    if (!t) return { ok: false, msg: '找不到该定时器：' + String(timerId || '') };
    if (byNode && byNode.role !== 'master' && t.nodeId !== byNode.id) return { ok: false, msg: '只能取消自己的定时器' };
    proj.timers = proj.timers.filter((x) => x !== t);
    ctx.recordEvent(proj, { source: 'timer', kind: 'TIMER_CANCELLED', nodeId: t.nodeId, summary: `已取消定时唤醒（原定 ${fmtClock(t.dueAt)}）`, payload: { timerId: t.id } });
    return { ok: true, cancelled: t.id };
  }

  // Agent RPC: mesh_trigger(action = timer | timer_list | timer_cancel). The caller wakes itself; a Master may also
  // set a timer for another node of its project (toNodeId).
  function handleRpc(d, { callerNodeId, machineName, callerCwd } = {}) {
    const resolved = ctx.resolveCaller({ projectId: d.projectId, nodeId: callerNodeId, machine: d.machine || machineName,
      sessionId: d.sessionId || d.fromSessionId, callerCwd, readOnly: d.action === 'timer_list' }) || {};
    const proj = resolved.project;
    if (!proj || resolved.isCrossProject) return { ok: false, msg: '找不到当前会话所属的协同项目（定时唤醒只对项目节点开放）' };
    if (d.action === 'timer_list') return { ok: true, projectId: proj.id, timers: (proj.timers || []).map(view) };
    const caller = resolved.node;
    if (!caller) return { ok: false, msg: '当前会话不是本项目的登记节点，无法登记定时唤醒' };
    if (d.action === 'timer_cancel') return cancel(proj, d.timerId, caller);
    let target = caller;
    if (d.toNodeId && d.toNodeId !== caller.id) {
      if (caller.role !== 'master') return { ok: false, msg: '只有 Master 可以给其他节点登记定时唤醒' };
      target = (proj.nodes || []).find((n) => !n.archived && (n.id === d.toNodeId || n.alias === d.toNodeId));
      if (!target) return { ok: false, msg: '找不到目标节点：' + d.toNodeId };
    }
    return add(proj, target, { after: d.after, text: d.text || d.reason, source: d.source === 'hook' ? 'hook' : 'mesh' });
  }

  // Web UI: cancel from the node card.
  function handleUi(d) {
    const proj = projects().find((p) => p.id === d.projectId);
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    if (d.op === 'cancel') return cancel(proj, d.timerId, null);
    return { ok: false, msg: '未知的定时器操作' };
  }

  async function tick() {
    const t0 = now();
    let changed = false;
    for (const proj of projects()) {
      if (!proj || !Array.isArray(proj.timers) || !proj.timers.length) continue;
      if (proj.status === 'completed') { proj.timers = []; changed = true; continue; }
      const due = proj.timers.filter((t) => t.dueAt <= t0);
      if (!due.length) continue;
      proj.timers = proj.timers.filter((t) => t.dueAt > t0);
      changed = true;
      for (const t of due) {
        const node = (proj.nodes || []).find((n) => n.id === t.nodeId);
        if (!node || node.archived) continue;
        const text = `[AmeMesh 定时唤醒 | 项目：${proj.name}]\n${t.text}\n（定时器 ${t.id}，登记于 ${fmtClock(t.createdAt)}；需要继续等待请再调用 mesh_trigger(action="timer")，不要用 sleep。）`;
        let r = null;
        try {
          r = typeof ctx.deliverToNode === 'function'
            ? await ctx.deliverToNode(proj, node, text, {
                holdWhenWatchdogPaused: true,
                isEvent: true,
                eventSummary: `定时唤醒「${node.alias || node.id}」：${t.text.slice(0, 60)}`,
              })
            : null;
        } catch {}
        ctx.recordEvent(proj, {
          source: 'timer', kind: 'TIMER_FIRED', machine: node.machine, nodeId: node.id,
          summary: `定时唤醒「${node.alias || node.id}」${r && r.held ? '（暂停中，已暂存待恢复后投递）' : ''}`,
          payload: { timerId: t.id, held: Boolean(r && r.held), delivered: Boolean(r && r.delivered) },
        });
      }
    }
    if (changed && typeof ctx.save === 'function') ctx.save();
  }

  return { add, cancel, handleRpc, handleUi, tick };
}

module.exports = { createMeshTimers, parseAfter };
