// AmeMesh: a worker that stopped without saying anything this round has its last reply handed to the Master
// (as Claude Code agent teams do), instead of being nudged to write one. Read from the NAS vault copy of the
// worker's own transcript (the same source as handoff briefs). Not a hand-in: mesh_report stays the hand-in.
'use strict';
const { syncVault, findVaultSource, readTailEvents } = require('../mesh-handoff-brief');
const { mentionTokenOf } = require('./helpers');

const MAX_CHARS = 1500;
const MIN_CHARS = 40;                     // "好的" / "收到" and the like are not worth a board post
const ACK_RE = /^(好的?|收到|明白|ok(ay)?|done|完成了?|已完成)[。.!！\s]*$/i;

// The assistant's last reply: its messages after the last user / system message, in order.
// If the transcript ends on a tool_call or tool_result after that text, the turn crashed/froze mid-tool and has NO final reply.
function lastReplyText(events) {
  const meaningful = (events || []).filter((e) => e && !e.suppressed && (e.kind === 'message' || e.kind === 'tool_call' || e.kind === 'tool_result'));
  if (!meaningful.length) return '';
  const tail = meaningful[meaningful.length - 1];
  if (tail.kind !== 'message' || tail.role !== 'assistant') return '';
  const msgs = meaningful.filter((e) => e.kind === 'message');
  let i = msgs.length - 1;
  const out = [];
  while (i >= 0 && msgs[i].role === 'assistant') { out.unshift(String(msgs[i].text || '').trim()); i--; }
  return out.filter(Boolean).join('\n\n').trim();
}

function clip(s, n) {
  const t = String(s || '');
  return t.length <= n ? t : t.slice(0, n - 1) + '…';
}

function createLastReply(ctx) {
  // -> { ok: true, seq } when forwarded; { ok: false, why } when there was nothing worth forwarding
  async function forwardLastReply(proj, node, { syncWaitMs = 8000 } = {}) {
    if (!proj || !node || !node.sessionId || !node.machine) return { ok: false, why: 'no-session' };
    const isCowork = proj.mode === 'cowork';
    let target = null;
    if (isCowork) {
      // Only forward when another peer actually spoke to / spawned this node (prevents ping-pong & private chat leaks).
      if (!node.lastSpokeByNodeId) return { ok: false, why: 'no-pending-peer' };
      const spoke = (proj.nodes || []).find((n) => n && !n.archived && n.id === node.lastSpokeByNodeId && n.id !== node.id);
      target = spoke || (proj.nodes || []).find((n) => n && !n.archived && n.id !== node.id) || null;
      if (!target) return { ok: false, why: 'no-active-peer' };
    } else {
      target = (proj.nodes || []).find((n) => n && !n.archived && n.role === 'master' && n.id !== node.id) || null;
    }
    const vault = typeof ctx.getVault === 'function' ? ctx.getVault() : null;
    if (!vault) return { ok: false, why: 'no-vault' };
    let text = '';
    try {
      await syncVault({ vault, rush: typeof ctx.vaultRush === 'function' ? ctx.vaultRush : null, node, waitMs: syncWaitMs });
      const src = findVaultSource(vault, { machine: node.machine, sessionId: node.sessionId, tool: node.tool });
      text = src ? lastReplyText(readTailEvents(vault, src)) : '';
    } catch { return { ok: false, why: 'read-failed' }; }
    if (text.length < MIN_CHARS || ACK_RE.test(text)) return { ok: false, why: 'too-short' };
    const closeHint = target && target.spawned !== true ? '；若确认协作已结束，请调 mesh_trigger(action="project_complete") 收尾' : '';
    const bodyText = isCowork
      ? `${mentionTokenOf(target)} [自动转交] 搭档 ${node.alias || node.id} 停下了，这一轮没有发帖，以下是它停下时的最后回复（如需继续请直接 mesh_send/@ 回复${closeHint}）：\n\n${clip(text, MAX_CHARS)}`
      : `${target ? mentionTokenOf(target) + ' ' : ''}[自动转交] 节点 ${node.alias || node.id} 停下了，这一轮没有发帖或交卷，以下是它停下时的最后回复（不算交卷）：\n\n${clip(text, MAX_CHARS)}`;
    const r = await ctx.postBoard({
      projectId: proj.id,
      agent: `${node.alias || node.id}（自动转交）`,
      kind: 'post',
      autoForward: true,
      text: bodyText,
    });
    if (r && r.ok !== false && isCowork) {
      node.lastSpokeByNodeId = '';
      if (typeof ctx.save === 'function') ctx.save();
    }
    return r && r.ok !== false ? { ok: true, seq: r.entry && r.entry.seq } : { ok: false, why: 'post-failed' };
  }

  return { forwardLastReply };
}

module.exports = { createLastReply, lastReplyText };
