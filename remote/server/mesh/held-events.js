// Held-event & held-message queue for paused projects and paused watchdogs.
// Guarantees zero event loss while paused (up to MAX_HELD_ITEMS, bypassing the 30-item live inbox cap)
// and splits oversized merged payloads below the 8000-char terminal send limit on resume.
'use strict';
const { idGen, pausedBy } = require('./helpers');

const MAX_HELD_ITEMS = 500;
const CHUNK_CHAR_BUDGET = 6800;

function isEventPaused(proj, projects = []) {
  if (!proj || proj.status === 'completed') return false;
  return Boolean(proj.watchdogPaused || pausedBy(proj, projects));
}

function pushHeldInbox(node, item) {
  node.inbox = Array.isArray(node.inbox) ? node.inbox : [];
  const heldCount = node.inbox.filter((m) => m && m.held).length;
  if (heldCount < MAX_HELD_ITEMS) {
    node.inbox.push({ ...item, held: true });
    return true;
  }
  return false;
}

function holdProjectOrphanEvent(proj, item) {
  proj.heldEvents = Array.isArray(proj.heldEvents) ? proj.heldEvents : [];
  if (proj.heldEvents.length < MAX_HELD_ITEMS) {
    proj.heldEvents.push({ ...item, held: true });
    return true;
  }
  return false;
}

// Split an array of message blocks into <= CHUNK_CHAR_BUDGET chunks so pet-client / headless (<= 8000 chars) never drops them.
function splitDeliveryChunks(items, headerText = '') {
  const sep = '\n\n---\n\n';
  const blocks = items.map((m) => String((m && m.text) || '').trim()).filter(Boolean);
  if (!blocks.length) return [];
  const prefix = headerText ? `${headerText}\n\n` : '';
  const single = prefix + blocks.join(sep);
  if (single.length <= CHUNK_CHAR_BUDGET) return [{ text: single, items }];

  const chunks = [];
  let curTexts = [];
  let curItems = [];
  let curLen = prefix.length;

  for (let i = 0; i < blocks.length; i++) {
    let blk = blocks[i];
    if (blk.length > CHUNK_CHAR_BUDGET - 400) {
      blk = blk.slice(0, CHUNK_CHAR_BUDGET - 420) + '\n…（单条详情过长已截断，完整记录见项目事件日志）';
    }
    const addLen = (curTexts.length ? sep.length : 0) + blk.length;
    if (curTexts.length && curLen + addLen > CHUNK_CHAR_BUDGET) {
      chunks.push({ texts: curTexts, items: curItems });
      curTexts = [blk];
      curItems = [items[i]];
      curLen = blk.length;
    } else {
      curTexts.push(blk);
      curItems.push(items[i]);
      curLen += addLen;
    }
  }
  if (curTexts.length) chunks.push({ texts: curTexts, items: curItems });

  const total = chunks.length;
  return chunks.map((c, idx) => {
    const batchTag = total > 1 ? `（第 ${idx + 1}/${total} 批）` : '';
    const head = idx === 0 && headerText
      ? `${headerText}${batchTag}\n\n`
      : (total > 1 ? `[AmeMesh 暂停期间暂存事件续投 ${batchTag}]\n\n` : '');
    return { text: head + c.texts.join(sep), items: c.items };
  });
}

function buildEventSummaryHeader(proj, heldItems) {
  const evtItems = heldItems.filter((m) => m && m.isEvent);
  if (evtItems.length <= 1 && heldItems.length <= 1) return '';
  if (!evtItems.length) return '';
  const lines = [`[AmeMesh 暂停恢复 · 期间共记录 ${evtItems.length} 条事件${heldItems.length > evtItems.length ? `及 ${heldItems.length - evtItems.length} 条消息` : ''} | 项目：${proj.name}]`];
  const preview = evtItems.slice(0, 20);
  for (let i = 0; i < preview.length; i++) {
    const e = preview[i];
    const tStr = e.at ? new Date(e.at).toTimeString().slice(0, 8) : '--:--:--';
    lines.push(`${i + 1}. [${tStr}] ${e.summary || e.source || '事件'}`);
  }
  if (evtItems.length > preview.length) {
    lines.push(`…另有 ${evtItems.length - preview.length} 条事件详见下方批次与事件日志`);
  }
  return lines.join('\n');
}

function releaseHeldForProjects(ctx) {
  const { data, save } = ctx;
  const projects = (data && data.projects) || [];
  let releasedTotal = 0;

  for (const p of projects) {
    if (!p || p.status === 'completed' || isEventPaused(p, projects)) continue;

    // Route any orphan project-level heldEvents to their targetNode or active Master first
    if (Array.isArray(p.heldEvents) && p.heldEvents.length > 0) {
      const fallbackNode = (p.nodes || []).find((n) => n && !n.archived && n.role === 'master')
        || (p.nodes || []).find((n) => n && !n.archived)
        || null;
      if (fallbackNode) {
        const orphans = p.heldEvents.splice(0, p.heldEvents.length);
        for (const ev of orphans) {
          const dest = (ev.targetNodeId && (p.nodes || []).find((n) => n && !n.archived && n.id === ev.targetNodeId)) || fallbackNode;
          pushHeldInbox(dest, ev);
        }
      }
    }

    for (const n of p.nodes || []) {
      const held = n && !n.archived && Array.isArray(n.inbox) ? n.inbox.filter((m) => m && m.held) : [];
      if (!held.length) continue;
      n.inbox = n.inbox.filter((m) => !(m && m.held));
      const maxSeq = (own) => held.filter((m) => (!m.projectId || m.projectId === p.id) === own).reduce((mx, m) => Math.max(mx, m.seq || 0), 0);
      if (maxSeq(true)) n.lastNudgedSeq = Math.max(n.lastNudgedSeq || 0, maxSeq(true));
      if (maxSeq(false)) n.parentLastNudgedSeq = Math.max(n.parentLastNudgedSeq || 0, maxSeq(false));

      const header = buildEventSummaryHeader(p, held);
      const chunks = splitDeliveryChunks(held, header);
      releasedTotal += held.length;

      if (typeof ctx.deliverToNode === 'function' && chunks.length) {
        const [first, ...rest] = chunks;
        for (const extra of rest) {
          const hpcKeys = extra.items.map((x) => x && x.hpcKey).filter(Boolean);
          n.inbox.push({
            id: idGen('msg'),
            text: extra.text,
            at: Date.now(),
            projectId: p.id,
            ...(hpcKeys[0] ? { hpcKey: hpcKeys[0] } : {}),
            ...(hpcKeys.length > 1 ? { hpcKeys } : {}),
          });
        }
        const firstHpcKeys = first.items.map((x) => x && x.hpcKey).filter(Boolean);
        const firstIdleKeys = first.items.map((x) => x && x.hpcIdleKey).filter(Boolean);
        Promise.resolve(ctx.deliverToNode(p, n, first.text, {
          ...(firstHpcKeys[0] ? { hpcKey: firstHpcKeys[0] } : {}),
          ...(firstIdleKeys[0] ? { hpcIdleKey: firstIdleKeys[0] } : {}),
        }))
          .then((r) => {
            if (r && r.delivered && firstHpcKeys.length) {
              ctx.hpcAlerts?.inboxDelivered(p, n, firstHpcKeys.map((k) => ({ hpcKey: k })));
            }
            if (r && r.delivered && firstIdleKeys.length) {
              ctx.hpcIdle?.inboxDelivered(p, n, firstIdleKeys.map((k) => ({ hpcIdleKey: k })));
            }
          })
          .catch(() => {});
      } else {
        for (const ch of chunks) {
          n.inbox.push({ id: idGen('msg'), text: ch.text, at: Date.now(), projectId: p.id });
        }
      }
    }
  }
  if (typeof save === 'function') save();
  return releasedTotal;
}

module.exports = {
  MAX_HELD_ITEMS,
  CHUNK_CHAR_BUDGET,
  isEventPaused,
  pushHeldInbox,
  holdProjectOrphanEvent,
  splitDeliveryChunks,
  releaseHeldForProjects,
};
