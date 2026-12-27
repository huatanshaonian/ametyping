'use strict';
// Local caller identity resolution for AmeMesh:
// 1) Collects ancestor PID chain of the calling MCP/CLI process (cross-platform, cached per process).
// 2) Matches ancestor PIDs against the local pet / headless live session roster (`pid` / `claudePid`)
//    and ~/.ametyping/agy-sessions/*.json (covering Claude Code, Antigravity, Codex, Kiro).
// 3) Tracks short-lived mesh_* tool-call fingerprints reported by Claude PreToolUse hooks and
//    the OpenCode server plugin so multi-session daemons (OpenCode) also resolve unambiguously.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const MESH_OPS = new Set([
  'status', 'scope', 'tree', 'note', 'spawn', 'send', 'report', 'review',
  'transfer', 'run', 'trigger', 'board_post', 'board_read', 'task',
  'decision', 'channel', 'workspace', 'track', 'queue',
]);

function normPath(p) {
  let s = String(p || '').trim().replace(/^(?:\\\\\?\\|\/\/\?\/)/, '').replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(s)) return s.toLowerCase() + '\\';
  if (/^[A-Za-z]:/.test(s)) return s.replace(/[\\/]+/g, '\\').toLowerCase();
  return s.replace(/\/+/g, '/');
}

const MESH_OP_RE = /(?:^|__|[_./:-])mesh_(board_post|board_read|status|scope|tree|note|spawn|send|report|review|transfer|run|trigger|task|decision|channel|workspace|track|queue)$/i;

function parseMeshToolOp(toolName) {
  const s = String(toolName || '').trim();
  if (!s) return '';
  const m = MESH_OP_RE.exec(s);
  if (!m) return '';
  const op = m[1].toLowerCase();
  return MESH_OPS.has(op) ? op : '';
}

function extractToolHint(op, input) {
  const cleanOp = String(op || '').trim().toLowerCase();
  const d = input && typeof input === 'object' ? input : {};
  const s = (v, n = 80) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
  if (cleanOp === 'spawn') {
    return [s(d.machine, 40), normPath(d.cwd || ''), s(d.alias, 40), s(d.mode, 16)].filter(Boolean).join('|');
  }
  if (cleanOp === 'send') {
    return [s(d.toNodeId || d.toSessionId, 60), s(d.text, 48)].filter(Boolean).join('|');
  }
  if (cleanOp === 'board_post') {
    return [s(d.projectId, 40), s(d.channel, 24), s(d.text, 48)].filter(Boolean).join('|');
  }
  if (cleanOp === 'review') {
    return [s(d.nodeId, 48), s(d.action, 20)].filter(Boolean).join('|');
  }
  if (cleanOp === 'report') {
    return [s(d.projectId, 40), s(d.summary, 48)].filter(Boolean).join('|');
  }
  if (cleanOp === 'decision') {
    return [s(d.action, 20), s(d.title || d.decisionId, 48)].filter(Boolean).join('|');
  }
  if (cleanOp === 'workspace') {
    return [s(d.projectName || d.projectId, 48)].filter(Boolean).join('|');
  }
  if (cleanOp === 'task') {
    return [s(d.action, 20), s(d.taskId || d.title, 48)].filter(Boolean).join('|');
  }
  if (cleanOp === 'status' || cleanOp === 'scope' || cleanOp === 'board_read') {
    return s(d.projectId, 48);
  }
  return s(d.projectId || d.path || d.label, 48);
}

function parseLinuxParentPid(statText) {
  const txt = String(statText || '');
  const end = txt.lastIndexOf(')');
  if (end < 0) return 0;
  const fields = txt.slice(end + 1).trim().split(/\s+/);
  // fields[0] = state, fields[1] = ppid
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) && ppid > 1 ? ppid : 0;
}

function defaultReadProcStat(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return '';
  }
}

function defaultQueryWinParents(startPid, maxDepth) {
  try {
    const script = [
      `$p = ${Number(startPid) | 0}; $out = @();`,
      `for ($i = 0; $i -lt ${Math.max(1, Math.min(10, Number(maxDepth) || 6))}; $i++) {`,
      '  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue;',
      '  if (-not $proc -or $proc.ParentProcessId -le 0 -or $proc.ParentProcessId -eq $p) { break }',
      '  $p = [int]$proc.ParentProcessId; $out += $p',
      '}',
      '$out -join ","',
    ].join(' ');
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return raw ? raw.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
}

let cachedDefaultAncestors = null;
let cachedDefaultKey = '';

function collectAncestorPids({
  pid = process.pid,
  ppid = process.ppid,
  maxDepth = 6,
  platform = process.platform,
  readProcStat = defaultReadProcStat,
  queryWinParents = defaultQueryWinParents,
  useCache = false,
} = {}) {
  const start = Number(pid) | 0;
  const parent = Number(ppid) | 0;
  if (useCache && cachedDefaultAncestors && cachedDefaultKey === `${start}|${parent}|${maxDepth}|${platform}`) {
    return [...cachedDefaultAncestors];
  }
  const limit = Math.max(1, Math.min(12, Number(maxDepth) || 6));
  const out = [];
  const seen = new Set();
  const push = (n) => {
    const v = Number(n) | 0;
    if (v > 0 && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  };
  push(start);
  push(parent);

  if (platform === 'linux') {
    let cur = parent > 0 ? parent : start;
    for (let i = 0; i < limit && cur > 1; i++) {
      const next = parseLinuxParentPid(readProcStat(cur));
      if (!next || seen.has(next)) break;
      push(next);
      cur = next;
    }
  } else if (platform === 'win32') {
    const winPids = queryWinParents(parent > 0 ? parent : start, limit);
    for (const p of winPids) push(p);
  }

  const finalList = out.slice(0, limit + 2);
  if (useCache) {
    cachedDefaultAncestors = [...finalList];
    cachedDefaultKey = `${start}|${parent}|${maxDepth}|${platform}`;
  }
  return finalList;
}

function readAgySessionByPids(pids, { home = os.homedir() } = {}) {
  const list = Array.isArray(pids) ? pids.map((x) => Number(x) | 0).filter((n) => n > 0) : [];
  if (!list.length) return '';
  const dir = path.join(home, '.ametyping', 'agy-sessions');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return ''; }
  const byPid = new Map();
  for (const n of names) {
    const f = path.join(dir, n);
    let j, mtime;
    try {
      j = JSON.parse(fs.readFileSync(f, 'utf8'));
      mtime = fs.statSync(f).mtimeMs;
    } catch { continue; }
    const p = Number(j && j.pid) | 0;
    if (!(p > 0) || !/^[0-9a-f-]{36}$/i.test(String((j && j.id) || ''))) continue;
    if (!/[\\/]\.gemini[\\/]antigravity/i.test(String((j && j.transcript) || ''))) continue;
    const prev = byPid.get(p);
    if (!prev || mtime > prev.mtime) byPid.set(p, { id: `agy:${j.id}`, mtime });
  }
  for (const p of list) {
    const hit = byPid.get(p);
    if (hit) return hit.id;
  }
  return '';
}

// Match ancestor PIDs (closest ancestor first) against the local pet / headless live session roster.
// Never matches OpenCode (shared server PID across multiple sessions) or ended sessions; never guesses on ties.
function resolveSessionByPids(pids, petSessions, { home = os.homedir() } = {}) {
  const list = Array.isArray(pids) ? pids.map((x) => Number(x) | 0).filter((n) => n > 0) : [];
  if (!list.length) return '';

  const rows = Array.isArray(petSessions)
    ? petSessions
    : (petSessions && typeof petSessions.values === 'function' ? [...petSessions.values()] : []);

  for (const targetPid of list) {
    const hits = new Set();
    for (const s of rows) {
      if (!s || typeof s.id !== 'string' || !s.id) continue;
      if (s.state === 'ended' || s.state === 'history') continue;
      if (s.provider === 'opencode' || s.id.startsWith('opencode:')) continue;
      const spid = Number(s.pid || s.claudePid) | 0;
      if (spid === targetPid) hits.add(s.id);
    }
    if (hits.size === 1) return [...hits][0];
    if (hits.size > 1) return ''; // ambiguous PID collision: refuse to guess
  }

  return readAgySessionByPids(list, { home });
}

function createToolCallTracker({ ttlMs = 15000, maxEntries = 64, now = () => Date.now() } = {}) {
  const entries = [];

  function prune(t) {
    while (entries.length && (t - entries[0].ts > ttlMs || entries.length > maxEntries)) {
      entries.shift();
    }
  }

  function record({ sessionId = '', op = '', cwd = '', hint = '', ts } = {}) {
    const sid = String(sessionId || '').trim().slice(0, 120);
    const cleanOp = String(op || '').trim().toLowerCase();
    if (!sid || !cleanOp) return false;
    const t = Number(ts) || now();
    prune(t);
    entries.push({
      sessionId: sid,
      op: cleanOp,
      cwd: normPath(cwd),
      hint: String(hint || '').trim().slice(0, 200),
      ts: t,
      used: false,
    });
    if (entries.length > maxEntries) entries.shift();
    return true;
  }

  function match({ op = '', cwd = '', hint = '', ts } = {}) {
    const cleanOp = String(op || '').trim().toLowerCase();
    if (!cleanOp) return '';
    const t = Number(ts) || now();
    prune(t);
    const live = entries.filter((e) => !e.used && e.op === cleanOp && t - e.ts <= ttlMs);
    if (!live.length) return '';

    const cleanHint = String(hint || '').trim().slice(0, 200);
    const cleanCwd = normPath(cwd);

    const pickUnique = (cands) => {
      const sids = new Set(cands.map((c) => c.sessionId));
      if (sids.size !== 1) return '';
      // Mark the newest matching entry consumed so rapid subsequent calls do not reuse stale hints.
      const chosen = cands[cands.length - 1];
      chosen.used = true;
      return chosen.sessionId;
    };

    if (cleanHint) {
      const byHint = live.filter((e) => e.hint && e.hint === cleanHint);
      if (byHint.length) return pickUnique(byHint);
    }
    if (cleanCwd) {
      const byCwd = live.filter((e) => e.cwd && e.cwd === cleanCwd);
      if (byCwd.length) return pickUnique(byCwd);
    }
    return pickUnique(live);
  }

  return { record, match, size: () => entries.length };
}

module.exports = {
  normPath,
  parseMeshToolOp,
  extractToolHint,
  parseLinuxParentPid,
  collectAncestorPids,
  readAgySessionByPids,
  resolveSessionByPids,
  createToolCallTracker,
};
