// Two-stage Colab idle/hang watchdog (zero-LLM Stage 1 detection -> 10m response grace -> auto colab stop):
// Stage 1: When the Colab VM reports 5+ min of GPU=0%, ~0 CPU delta, and 0 log/file growth, wake the owner node.
// Stage 2: Wait 10 min from actual delivery; extend while the owner node is actively thinking/working (up to maxExtendMs);
//          cancel the shutdown if the job resumes activity or the node sends `[HPC保留 qjob_...]` / `hpc_logs(..., keepAlive=true)`;
//          otherwise auto-stop the Colab runtime to prevent CCU burn leaks.
'use strict';
const { pausedBy } = require('./helpers');
const { findVaultSource, readTailEvents } = require('../mesh-handoff-brief');

const IDLE_GRACE_MS = 10 * 60e3;
const THINKING_EXTEND_STEP_MS = 2 * 60e3;
const MAX_THINKING_EXTEND_MS = 10 * 60e3;
const KEEP_ALIVE_COOLDOWN_MS = 30 * 60e3;

function keepAliveReceipts(text) {
  return [...String(text || '').matchAll(/^[ \t]*\[(?:HPC保留|HPC续期|keepalive)[ \t]+(qjob_[a-f0-9]+)\](?:[ \t]+\S[^\r\n]*)?[ \t]*$/gim)]
    .map((m) => m[1]);
}

function createHpcIdleWatch(ctx, {
  graceMs = IDLE_GRACE_MS,
  extendStepMs = THINKING_EXTEND_STEP_MS,
  maxExtendMs = MAX_THINKING_EXTEND_MS,
  cooldownMs = KEEP_ALIVE_COOLDOWN_MS,
} = {}) {
  const { data, save, notify } = ctx;
  const pending = data.hpcIdleAlerts || (data.hpcIdleAlerts = {});
  let checking = false;

  function findJob(jobId) {
    const q = ctx.computeQueue;
    if (!q || typeof q.list !== 'function') return null;
    return (q.list({}).jobs || []).find((j) => j && j.id === jobId) || null;
  }

  function resolveTarget(job) {
    const proj = job && job.projectId ? (data.projects || []).find((p) => p.id === job.projectId) : null;
    if (!proj) return { proj: null, node: null };
    const node = (job.nodeId && (proj.nodes || []).find((n) => n.id === job.nodeId && !n.archived))
      || (proj.nodes || []).find((n) => !n.archived && n.role === 'master')
      || null;
    return { proj, node };
  }

  function finish(item, state, now = Date.now(), extra = {}) {
    const proj = (data.projects || []).find((p) => p.id === item.projectId);
    const evt = proj?.events?.find((e) => e.id === item.eventId);
    if (evt) evt.payload.idleResolution = { state, at: now, ...extra };
    delete pending[item.key];
  }

  function keepAlive(jobId, by = 'signal', now = Date.now()) {
    const id = String(jobId || '').trim();
    if (!id) return { ok: false, msg: '缺少 jobId' };
    if (ctx.computeQueue && typeof ctx.computeQueue.markKeepAlive === 'function') {
      ctx.computeQueue.markKeepAlive(id, now + cooldownMs);
    }
    const item = pending[id];
    if (item) finish(item, 'kept-alive', now, { by });
    save();
    return { ok: true, jobId: id, keptUntil: now + cooldownMs, clearedPending: Boolean(item) };
  }

  function acknowledge(proj, node, entry, now = Date.now()) {
    for (const id of keepAliveReceipts(entry && entry.text)) {
      const item = pending[id];
      const job = findJob(id);
      if ((item && item.projectId === proj.id) || (job && job.projectId === proj.id)) {
        keepAlive(id, `board#${(entry && entry.seq) || 0}`, now);
      }
    }
  }

  function inboxDelivered(proj, node, messages, now = Date.now()) {
    let changed = false;
    for (const m of messages || []) {
      const key = m && m.hpcIdleKey;
      const item = key && pending[key];
      if (!item || item.projectId !== proj.id || (item.nodeId && item.nodeId !== node.id) || item.deliveredAt) continue;
      item.deliveredAt = now;
      item.due = now + graceMs;
      item.maxDue = now + graceMs + maxExtendMs;
      changed = true;
    }
    if (changed) save();
  }

  function sessionKeepAlives(node) {
    const ids = new Map();
    if (!node?.sessionId) return ids;
    try {
      const vault = ctx.getVault?.();
      const src = findVaultSource(vault, node);
      if (src && !src.parent) {
        for (const e of readTailEvents(vault, src, { maxBytes: 256 * 1024 })) {
          if (e.kind !== 'message' || e.role !== 'assistant' || e.suppressed) continue;
          for (const id of keepAliveReceipts(e.text)) ids.set(id, e.t ?? Infinity);
        }
      }
    } catch {}
    return ids;
  }

  function onHeartbeat(job, hb = {}, now = Date.now()) {
    if (!job || job.providerType !== 'colab' || job.status !== 'running') return { ok: false };
    if (hb.idleSuspected === false) {
      if (pending[job.id]) {
        finish(pending[job.id], 'activity-resumed', now);
        save();
        return { ok: true, cleared: true };
      }
      return { ok: true };
    }
    if (hb.idleSuspected !== true) return { ok: true };
    if (Number(job.idleKeepAliveUntil) > now) return { ok: true, suppressed: true };
    if (pending[job.id]) {
      if (Number(hb.idleSec) > 0) pending[job.id].idleSec = Number(hb.idleSec);
      return { ok: true, alreadyPending: true };
    }

    const { proj, node } = resolveTarget(job);
    const idleSec = Math.max(1, Number(hb.idleSec) || 300);
    const idleMin = Math.max(1, Math.round(idleSec / 60));
    const graceMin = Math.max(1, Math.round(graceMs / 60000));
    const item = {
      key: job.id,
      projectId: proj ? proj.id : '',
      nodeId: node ? node.id : (job.nodeId || ''),
      machine: job.machine || '',
      label: job.label || job.id,
      since: now,
      due: now + graceMs,
      maxDue: now + graceMs + maxExtendMs,
      deliveredAt: 0,
      idleSec,
      eventId: '',
    };
    pending[job.id] = item;

    const statusLine = [
      `作业 ID：${job.id}`,
      `已连续约 ${idleMin} 分钟无计算进展（GPU 利用率 0% · CPU 时间无增量 · 日志无新增）`,
      ...(job.colabGpu ? [`GPU：${job.colabGpu}`] : []),
      ...(job.memUsedGiB != null ? [`内存：${job.memUsedGiB} GiB`] : []),
      ...(job.outputDir ? [`网关目录：${job.outputDir}`] : []),
    ].join(' · ');

    if (proj && proj.status !== 'completed' && typeof ctx.emitEvent === 'function') {
      Promise.resolve(ctx.emitEvent({
        source: 'run', kind: 'idle_warn', machine: job.machine, projectId: proj.id, nodeId: job.nodeId || '',
        label: job.label || String(job.command || '').slice(0, 60), idleMin, graceMin,
        statusLine, tail: job.tail || '', cwd: job.cwd || '',
      }, job)).then((res) => {
        if (pending[job.id] === item && res && res.event) {
          item.eventId = res.event.id;
          if (res.delivered) item.deliveredAt = now;
          save();
        }
      }).catch(() => {});
    } else if (typeof notify === 'function') {
      try {
        notify({
          title: `⚠ Colab 作业空跑预警（${graceMin} 分钟未保留将自动停表）· ${job.label || job.id}`,
          body: `${statusLine}\n若需保留请查看作业状态，否则 ${graceMin} 分钟后将自动执行 colab stop 停表止损。`,
          tag: `idle-${job.id}`, url: `/#infra?tab=compute&job=${encodeURIComponent(job.id)}`,
        });
      } catch {}
    }
    save();
    return { ok: true, warned: true, item };
  }

  async function tick(now = Date.now()) {
    if (checking) return;
    checking = true;
    let dirty = false;
    try {
      const seen = new Map();
      for (const item of Object.values(pending)) {
        const job = findJob(item.key);
        if (!job || job.status !== 'running') {
          finish(item, 'job-ended', now);
          dirty = true;
          continue;
        }
        if (Number(job.idleKeepAliveUntil) > now) {
          finish(item, 'kept-alive', now);
          dirty = true;
          continue;
        }
        const proj = item.projectId ? (data.projects || []).find((p) => p.id === item.projectId) : null;
        if (proj && proj.status === 'completed') {
          finish(item, 'closed', now);
          dirty = true;
          continue;
        }
        if (proj && pausedBy(proj, data.projects)) {
          if (!item.held) { item.held = true; dirty = true; }
          continue;
        }
        if (item.held) {
          delete item.held;
          item.due = now + graceMs;
          item.maxDue = now + graceMs + maxExtendMs;
          dirty = true;
        }

        const node = proj
          ? ((item.nodeId && (proj.nodes || []).find((n) => n.id === item.nodeId && !n.archived))
            || (proj.nodes || []).find((n) => !n.archived && n.role === 'master') || null)
          : null;
        if (node) {
          if (!seen.has(node)) seen.set(node, sessionKeepAlives(node));
          if (seen.get(node).get(item.key) >= item.since) {
            keepAlive(item.key, 'assistant-reply', now);
            dirty = true;
            continue;
          }
        }
        if (now < item.due) continue;

        // If the submitting node is still actively thinking/working (or the prompt is queued in its busy inbox),
        // extend the deadline instead of killing the runtime mid-thought (up to item.maxDue safety ceiling).
        const inInbox = Boolean(node && Array.isArray(node.inbox) && node.inbox.some((m) => m && m.hpcIdleKey === item.key));
        const live = node && node.sessionId ? ctx.liveSessionOf?.(node.machine, node.sessionId) : null;
        const isThinking = Boolean(live && (['working', 'thinking', 'reading', 'message'].includes(live.state) || live.asking));
        if ((inInbox || isThinking) && now < item.maxDue) {
          item.due = Math.min(item.maxDue, now + Math.min(extendStepMs, graceMs));
          item.extendedForThinking = (item.extendedForThinking || 0) + 1;
          dirty = true;
          continue;
        }

        finish(item, 'auto-stopped', now);
        dirty = true;
        if (typeof ctx.stopIdleColabJob === 'function') {
          try { await ctx.stopIdleColabJob(job, { idleSec: item.idleSec, waitedMs: Math.max(0, now - item.since) }); } catch {}
        }
      }
    } finally {
      checking = false;
      if (dirty) save();
    }
  }

  return { onHeartbeat, keepAlive, acknowledge, inboxDelivered, tick };
}

module.exports = { createHpcIdleWatch, keepAliveReceipts, IDLE_GRACE_MS };
