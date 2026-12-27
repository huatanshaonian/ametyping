// One escalation per failed job. Pending records live outside the 200-event project
// history so a burst of completions or a server restart cannot erase the deadline.
'use strict';
const { pausedBy } = require('./helpers');
const { findVaultSource, readTailEvents } = require('../mesh-handoff-brief');

const GRACE_MS = 10 * 60e3;

function receipts(text) {
  // Require a disposition on the same line. Echoing the notification, reading
  // the inbox, or simply being active on another job is not an acknowledgement.
  return [...String(text || '').matchAll(/^[ \t]*\[HPC已处理 ((?:qjob|evt)_[a-f0-9]+)\][ \t]+(\S[^\r\n]*)/gm)]
    .filter((m) => !/^(收到|已收到|好的|ok)[。.!！\s]*$/i.test(m[2]))
    .map((m) => m[1]);
}

function createHpcAlerts(ctx) {
  const { data, save, notify } = ctx;
  const pending = data.hpcAlerts || (data.hpcAlerts = {});
  let checking = false;

  function track(proj, node, evt, job) {
    const key = job ? job.id : evt.id;
    const due = evt.ts + GRACE_MS;
    pending[key] = {
      key, due, since: evt.ts, eventId: evt.id, projectId: proj.id, nodeId: node?.id || '',
      machine: evt.machine, batch: job?.batchId || '', label: job?.label || evt.payload.label || key,
      exitCode: evt.payload.exitCode,
    };
    evt.payload.escalation = { state: 'pending', due };
    return `作业 ${key} 异常退出。请核实原因并采取处置措施，勿盲目重投。处理后用 mesh_board_post 单独一行写「[HPC已处理 ${key}] 原因和实际处置」，无法发帖时在本会话最终回复中按同样格式记录。仅收到或仍需用户介入时不要确认。10 分钟内无处理回执会提醒用户。`;
  }

  function finish(item, state, seq) {
    const proj = data.projects.find((p) => p.id === item.projectId);
    const evt = proj?.events?.find((e) => e.id === item.eventId);
    if (evt) evt.payload.escalation = { state, at: Date.now(), ...(seq ? { seq } : {}) };
    delete pending[item.key];
  }

  function acknowledge(proj, node, entry) {
    for (const key of receipts(entry.text)) {
      const item = pending[key];
      if (item && item.projectId === proj.id && item.nodeId === node.id) finish(item, 'handled', entry.seq);
    }
    // postBoard saves the project and acknowledgements together.
  }

  function recovered(job) {
    // A real exit 0 after lease expiry resolves the alert, not the queue's
    // historical lease decision. Never erase an ordinary non-zero failure.
    const item = pending[job.id];
    if (item && item.exitCode === -1) {
      finish(item, 'late-success');
      save();
    }
  }

  function inboxDelivered(proj, node, messages, now = Date.now()) {
    let changed = false;
    for (const m of messages) {
      const item = pending[m.hpcKey];
      if (!item || item.nodeId !== node.id || item.projectId !== proj.id || item.deliveredAt || item.retries) continue;
      item.deliveredAt = now;
      item.due = now + GRACE_MS;
      changed = true;
    }
    if (changed) save();
  }

  function sessionReceipts(node) {
    const ids = new Map();
    if (!node?.sessionId) return ids;
    try {
      const vault = ctx.getVault?.();
      const src = findVaultSource(vault, node);
      if (src && !src.parent) {
        for (const e of readTailEvents(vault, src, { maxBytes: 256 * 1024 })) {
          if (e.kind !== 'message' || e.role !== 'assistant' || e.suppressed) continue;
          for (const id of receipts(e.text)) ids.set(id, e.t ?? Infinity);
        }
      }
    } catch { /* A missing or late archive is not evidence of handling. */ }
    return ids;
  }

  async function tick(now = Date.now()) {
    if (checking || typeof notify !== 'function') return;
    checking = true;
    let dirty = false;
    try {
      const groups = new Map(), seen = new Map();
      for (const item of Object.values(pending)) {
        const proj = data.projects.find((p) => p.id === item.projectId);
        if (!proj || proj.status === 'completed') {
          finish(item, 'closed');
          dirty = true;
          continue;
        }
        if (pausedBy(proj, data.projects)) {
          if (!item.held) { item.held = true; dirty = true; }
          continue;
        }
        if (item.held) { delete item.held; item.due = now + GRACE_MS; dirty = true; }
        if (now < item.due) continue;
        const node = proj.nodes?.find((n) => n.id === item.nodeId);
        if (!seen.has(node)) seen.set(node, sessionReceipts(node));
        if (seen.get(node).get(item.key) >= item.since) {
          finish(item, 'handled');
          dirty = true;
          continue;
        }
        const key = JSON.stringify([proj.id, item.nodeId, item.machine, item.batch || item.key]);
        if (!groups.has(key)) groups.set(key, { proj, node, items: [] });
        groups.get(key).items.push(item);
      }
      for (const { proj, node, items } of groups.values()) {
        const open = items.filter((i) => pending[i.key] === i);
        if (!open.length || pausedBy(proj, data.projects) || proj.status === 'completed') continue;
        const first = open[0];
        const title = open.length > 1 ? `${first.batch} · ${open.length} 个失败作业未确认处理` : `作业失败未确认处理 · ${first.label}`;
        const details = open.slice(0, 3).map((i) => `${i.key} (exit ${i.exitCode})`).join('、');
        let result;
        try {
          result = await notify({
            title, body: `${proj.name} · ${first.machine} · ${node?.alias || node?.id || '无接收节点'}\n${details}`,
            // open the job's record (command, exit code, log tail) in 设备与算力; the record links on to the project
            tag: 'run-' + first.eventId, url: /^qjob_/.test(first.key) ? '/#infra?tab=compute&job=' + encodeURIComponent(first.key) : '/#proj=' + proj.id,
          });
        } catch { result = { sent: 0, of: 1 }; }
        for (const i of open) {
          if (!pending[i.key]) continue;
          if (result?.of > 0 && result.sent === 0 && (i.retries || 0) < 2) {
            i.retries = (i.retries || 0) + 1;
            i.due = now + 60000 * i.retries;
          } else {
            finish(i, result?.sent === 0 ? 'not-sent' : 'escalated');
          }
          dirty = true;
        }
      }
    } finally {
      checking = false;
      if (dirty) save();
    }
  }

  return { track, acknowledge, recovered, inboxDelivered, tick };
}

module.exports = { createHpcAlerts, GRACE_MS };
