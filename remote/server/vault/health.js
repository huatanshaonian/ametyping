'use strict';
// Memory framework health & utilization metrics:
// - Parses NAS audit.log (+ audit.log.old) for windose-memory MCP calls over 7d and 28d windows (cached by mtime+size);
// - Measures L0 static rule byte budgets per machine, L2 wiki inventory, pending review queue age, and auto-approve rollback rate.

const fs = require('fs');
const path = require('path');
const { stripProvenance } = require('../../agent/memory-provenance');

const DAY_MS = 86400e3;

function createMemoryHealth({ vault, memory, review, auditLogPath = '', now = () => Date.now() }) {
  let cachedSig = '';
  let cachedAuditEntries = [];

  function resolveAuditFiles() {
    if (!auditLogPath) return [];
    return [auditLogPath + '.old', auditLogPath].filter((f) => {
      try { return fs.existsSync(f) && fs.statSync(f).isFile(); } catch { return false; }
    });
  }

  function loadAuditMemoryCalls() {
    const files = resolveAuditFiles();
    if (!files.length) return [];
    const sig = files.map((f) => {
      try { const st = fs.statSync(f); return `${f}:${st.size}:${Math.trunc(st.mtimeMs)}`; } catch { return f; }
    }).join('|');
    if (sig === cachedSig) return cachedAuditEntries;

    const entries = [];
    for (const f of files) {
      let raw = '';
      try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
      for (const line of raw.split('\n')) {
        if (!line.includes(' mcp-call ') || !line.includes(' memory ')) continue;
        const parts = line.trim().split(/\s+/);
        // <isoTs> mcp-call <machine> <client> memory <tool>
        if (parts.length < 6 || parts[1] !== 'mcp-call' || parts[4] !== 'memory') continue;
        const ts = Date.parse(parts[0]);
        if (!Number.isFinite(ts)) continue;
        entries.push({ ts, machine: parts[2], client: parts[3], tool: parts[5] });
      }
    }
    cachedSig = sig;
    cachedAuditEntries = entries;
    return entries;
  }

  function summarizeWindow(entries, cur, days) {
    const cutoff = cur - days * DAY_MS;
    const byTool = {};
    const byMachine = {};
    const byClient = {};
    let total = 0;
    let propose = 0;
    let reads = 0;
    let flags = 0;
    for (const e of entries) {
      if (e.ts < cutoff || e.ts > cur + 60e3) continue;
      total++;
      byTool[e.tool] = (byTool[e.tool] || 0) + 1;
      byMachine[e.machine] = (byMachine[e.machine] || 0) + 1;
      byClient[e.client] = (byClient[e.client] || 0) + 1;
      if (e.tool === 'memory_propose') propose++;
      else if (e.tool === 'memory_get' || e.tool === 'memory_search') reads++;
      else if (e.tool === 'memory_flag') flags++;
    }
    return {
      days,
      total,
      propose,
      proposePerDay: Number((propose / days).toFixed(2)),
      reads,
      readsPerDay: Number((reads / days).toFixed(2)),
      flags,
      byTool,
      byMachine,
      byClient,
    };
  }

  function compute() {
    const cur = now();
    const calls = loadAuditMemoryCalls();
    const w7 = summarizeWindow(calls, cur, 7);
    const w28 = summarizeWindow(calls, cur, 28);

    const enabled = memory.list().filter((m) => m.enabled);
    const tierOf = (m) => (m.tier === 'brief' || m.tier === 'wiki' ? m.tier : 'rule');
    const ruleBytesOf = (m) => Buffer.byteLength(`## 记忆 · ${m.name}\n\n${stripProvenance(m.body).trim()}\n`, 'utf8');

    const globalRules = enabled.filter((m) => m.scope === 'global' && tierOf(m) === 'rule');
    const globalWikis = enabled.filter((m) => m.scope === 'global' && tierOf(m) === 'wiki');
    const globalRuleBytes = globalRules.reduce((s, m) => s + ruleBytesOf(m), 0);

    const machineNames = new Set(enabled.filter((m) => m.scope === 'machine' && m.owner).map((m) => m.owner));
    const l0ByMachine = {};
    let maxMachineL0Bytes = globalRuleBytes;
    for (const mName of machineNames) {
      const mRules = enabled.filter((m) => m.scope === 'machine' && m.owner === mName && tierOf(m) === 'rule');
      const mWikis = enabled.filter((m) => m.scope === 'machine' && m.owner === mName && tierOf(m) === 'wiki');
      const mRuleBytes = mRules.reduce((s, m) => s + ruleBytesOf(m), 0);
      const rawIndexBytes = [...globalWikis, ...mWikis].reduce((s, x) => s + Buffer.byteLength(`- [${String(x.id).slice(0, 8)}] ${x.name}\n`, 'utf8'), 0);
      const indexBytes = rawIndexBytes > 0 ? Math.min(3072, rawIndexBytes + 96) : 0;
      const totalBytes = globalRuleBytes + mRuleBytes + indexBytes;
      l0ByMachine[mName] = {
        ruleCount: globalRules.length + mRules.length,
        ownRuleCount: mRules.length,
        ruleBytes: globalRuleBytes + mRuleBytes,
        indexBytes,
        totalBytes,
      };
      if (totalBytes > maxMachineL0Bytes) maxMachineL0Bytes = totalBytes;
    }

    const wikis = enabled.filter((m) => tierOf(m) === 'wiki');
    const briefs = enabled.filter((m) => tierOf(m) === 'brief');
    const suspects = enabled.filter((m) => m.suspect === 1);

    const queue = review && typeof review.listPendingProposals === 'function'
      ? review.listPendingProposals().proposals || []
      : [];
    const oldestCreated = queue.reduce((mn, p) => (p.created && (!mn || p.created < mn) ? p.created : mn), 0);
    const oldestPendingDays = oldestCreated ? Number(((cur - oldestCreated) / DAY_MS).toFixed(1)) : 0;

    let autoTotal = 0;
    let autoRolledBack = 0;
    try {
      const cut30 = cur - 30 * DAY_MS;
      const row = vault.db.prepare(
        'SELECT count(*) AS total, coalesce(sum(CASE WHEN rolled_back=1 THEN 1 ELSE 0 END), 0) AS rb FROM memory_auto_approvals WHERE created >= ?'
      ).get(cut30);
      autoTotal = Number(row?.total) || 0;
      autoRolledBack = Number(row?.rb) || 0;
    } catch {}
    const rollbackRate = autoTotal > 0 ? Number(((autoRolledBack / autoTotal) * 100).toFixed(1)) : 0;

    // Drift signals that previously went unnoticed: near-duplicate pairs, flags left without a revision, rule-tier inflation.
    let duplicatePairs = null;
    try {
      const d = review && typeof review.semanticDuplicates === 'function' ? review.semanticDuplicates({ threshold: 0.85 }) : null;
      if (d && d.semantic === 'ok') duplicatePairs = d.pairs.length;
    } catch {}
    const suspectTargets = new Set();
    for (const p of queue) for (const op of p.operations || []) if (op.before && op.before.id) suspectTargets.add(op.before.id);
    const unhandledSuspects = suspects.filter((m) => !suspectTargets.has(m.id));
    const oldestSuspectDays = unhandledSuspects.reduce((mx, m) => Math.max(mx, m.suspect_at ? (cur - m.suspect_at) / DAY_MS : 0), 0);
    const nonBrief = enabled.filter((m) => tierOf(m) !== 'brief');
    const ruleSharePct = nonBrief.length ? Number(((nonBrief.filter((m) => tierOf(m) === 'rule').length / nonBrief.length) * 100).toFixed(1)) : 0;

    return {
      at: cur,
      targets: {
        proposePerDay: 3,
        readsPerDay: 8,
        maxL0Bytes: 16 * 1024,
        maxPendingCount: 20,
        maxPendingDays: 7,
        maxRollbackPct: 10,
        maxDuplicatePairs: 5,
        maxUnhandledSuspects: 0,
        maxRuleSharePct: 40,
      },
      usage: { w7, w28 },
      l0: {
        globalRuleCount: globalRules.length,
        globalRuleBytes,
        maxMachineL0Bytes,
        byMachine: l0ByMachine,
      },
      inventory: {
        totalEnabled: enabled.length,
        ruleCount: enabled.filter((m) => tierOf(m) === 'rule').length,
        wikiCount: wikis.length,
        wikiBytes: wikis.reduce((s, m) => s + Buffer.byteLength(m.body || '', 'utf8'), 0),
        briefCount: briefs.length,
        suspectCount: suspects.length,
        ruleSharePct,
        duplicatePairs,
      },
      governance: {
        pendingCount: queue.length,
        oldestPendingDays,
        autoApprovals30d: autoTotal,
        autoRolledBack30d: autoRolledBack,
        rollbackPct30d: rollbackRate,
        unhandledSuspects: unhandledSuspects.length,
        oldestUnhandledSuspectDays: Number(oldestSuspectDays.toFixed(1)),
      },
    };
  }

  return { compute };
}

module.exports = { createMemoryHealth };
