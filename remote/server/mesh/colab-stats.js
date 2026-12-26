// Persistent Google Colab GPU allocation success-rate tracker.
// Stores a rolling window of `colab new` attempts to help pick GPUs and time windows.
'use strict';
const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');
const { cleanStr } = require('./helpers');

const MAX_EVENTS = 500;
const SUMMARY_WINDOW_MS = 7 * 24 * 3600 * 1000;
const HOUR_BLOCKS = ['00-06', '06-12', '12-18', '18-24'];

function hourBlockOf(ts) {
  // Use UTC+8 (China Standard Time) for human-readable daily windows.
  const h = new Date(ts + 8 * 3600 * 1000).getUTCHours();
  if (h < 6) return '00-06';
  if (h < 12) return '06-12';
  if (h < 18) return '12-18';
  return '18-24';
}

function createColabStats({ dataDir, now = () => Date.now() }) {
  const file = path.join(dataDir, 'colab-acquire-stats.json');
  const loaded = readJsonSafe(file);
  let events = Array.isArray(loaded && loaded.events) ? loaded.events : [];

  function save() {
    try {
      if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
      writeJsonAtomic(file, { events }, { indent: 2, trailingNewline: true, mode: 0o600, mkdirMode: 0o700 });
    } catch {}
  }

  function record(list) {
    const arr = Array.isArray(list) ? list : (list ? [list] : []);
    let added = 0;
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') continue;
      const gpu = cleanStr(raw.gpu, 24).toUpperCase();
      const outcome = cleanStr(raw.outcome, 24);
      if (!gpu || !outcome) continue;
      const at = Number.isFinite(Number(raw.at)) && Number(raw.at) > 0 ? Math.trunc(Number(raw.at)) : now();
      events.push({
        at,
        gpu,
        highMem: Boolean(raw.highMem),
        outcome,
        latencyMs: Math.max(0, Math.trunc(Number(raw.latencyMs) || 0)),
        ...(raw.error ? { error: cleanStr(raw.error, 140) } : {}),
      });
      added++;
    }
    if (added > 0) save();
    return added;
  }

  function summary(nowMs = now()) {
    const cutoff = nowMs - SUMMARY_WINDOW_MS;
    const recent = events.filter((e) => e && e.at >= cutoff);
    const byGpu = {};
    for (const e of recent) {
      if (!byGpu[e.gpu]) {
        byGpu[e.gpu] = {
          attempts: 0,
          ok: 0,
          successRatePct: 0,
          lastOkAt: 0,
          byHourBlock: Object.fromEntries(HOUR_BLOCKS.map((b) => [b, { ok: 0, attempts: 0 }])),
        };
      }
      const g = byGpu[e.gpu];
      const blk = hourBlockOf(e.at);
      g.attempts++;
      g.byHourBlock[blk].attempts++;
      if (e.outcome === 'ok') {
        g.ok++;
        g.byHourBlock[blk].ok++;
        if (e.at > g.lastOkAt) g.lastOkAt = e.at;
      }
    }
    const out = {};
    for (const [gpu, g] of Object.entries(byGpu)) {
      const blocks = {};
      for (const blk of HOUR_BLOCKS) {
        const b = g.byHourBlock[blk];
        if (b.attempts > 0) blocks[blk] = `${b.ok}/${b.attempts}`;
      }
      out[gpu] = {
        attempts: g.attempts,
        ok: g.ok,
        successRatePct: g.attempts > 0 ? Math.round((g.ok / g.attempts) * 1000) / 10 : 0,
        ...(g.lastOkAt ? { lastOkAt: g.lastOkAt } : {}),
        byHourBlock: blocks,
      };
    }
    return { windowDays: 7, totalAttempts: recent.length, byGpu: out };
  }

  return { record, summary };
}

module.exports = { createColabStats, hourBlockOf };
