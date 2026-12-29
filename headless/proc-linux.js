// Linux process lookups via /proc: which process is the Claude Code session behind a hook, and which tmux
// pane (if any) it runs in. Counterpart of the pet's console-bridge.ps1 ancestor walk on Windows.
'use strict';
const fs = require('fs');
const path = require('path');

// the interactive Claude Code process: the native binary ("claude", or its version-named copy) or an npm install
const CLAUDE_COMM = /^(claude|node|bun|\d+\.\d+\.\d+)$/;
// Codex CLI's own program (an npm install starts it from a node shim: the hook's parent is the program itself)
const CODEX_COMM = /^codex/;
const AGY_COMM = /^agy$/;
// Kiro CLI's own program (comm is "kiro-cli", truncated by the kernel to 15 chars as "kiro-cli"); an npm/standalone
// install may start it from a node shim
const KIRO_COMM = /^kiro-cli$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function comm(pid) {
  try { return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { return null; }
}
function ppid(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return +s.slice(s.lastIndexOf(')') + 2).split(' ')[1] || 0;      // "pid (comm) state ppid ..."; comm may hold spaces
  } catch { return 0; }
}
function environ(pid) {
  const out = {};
  try {
    for (const kv of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
      const i = kv.indexOf('='); if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
    }
  } catch {}
  return out;
}

// walk up from the hook's parent to the session's process (Claude Code, or Codex); the hook may run through a shell first
function find(pid, re) {
  for (let p = +pid, n = 0; p > 1 && n < 8; p = ppid(p), n++) {
    const c = comm(p);
    if (c == null) return null;
    if (re.test(c)) return { pid: p, comm: c, parent: ppid(p) };
  }
  return null;
}
const findClaude = (pid) => find(pid, CLAUDE_COMM);
// Hooks can run inside a Codex sandbox/helper. Keep the outer CLI, not a short-lived nested helper.
function findCodex(pid) {
  let found = null;
  for (let p = +pid, n = 0; p > 1 && n < 16; p = ppid(p), n++) {
    const c = comm(p);
    if (c === 'codex') found = { pid: p, comm: c, parent: ppid(p) };
  }
  return found || find(pid, CODEX_COMM);
}
function findAgy(pid) {
  let found = null;
  for (let p = +pid, n = 0; p > 1 && n < 16; p = ppid(p), n++) {
    const c = comm(p);
    if (c === 'agy') found = { pid: p, comm: c, parent: ppid(p) };
  }
  return found || find(pid, AGY_COMM);
}
function findKiro(pid) {
  let found = null;
  for (let p = +pid, n = 0; p > 1 && n < 16; p = ppid(p), n++) {
    const c = comm(p);
    if (c === 'kiro-cli') found = { pid: p, comm: c, parent: ppid(p) };
  }
  return found || find(pid, KIRO_COMM);
}
function identity(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' + stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch { return null; }
}

// tmux exports TMUX="<socket>,<server pid>,<session>" and TMUX_PANE="%N" to everything started in a pane
function tmuxPaneOf(pid) {
  const e = environ(pid);
  if (!e.TMUX || !/^%\d+$/.test(e.TMUX_PANE || '')) return null;
  return { socket: e.TMUX.split(',')[0], pane: e.TMUX_PANE };
}

// still the same Claude process (the pid was not reused by something else)
function alive(pid, expectComm) {
  const c = pid ? comm(pid) : null;
  return c != null && (!expectComm || c === expectComm);
}

function parseSessionId(sessionId) {
  const s = String(sessionId || '').trim();
  const prefixed = /^(agy|codex|kiro):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(s);
  if (prefixed) return { provider: prefixed[1].toLowerCase(), rawId: prefixed[2].toLowerCase() };
  if (UUID_RE.test(s)) return { provider: 'claude', rawId: s.toLowerCase() };
  return null;
}

function hasFlagWithValue(args, flag, wantLower) {
  const prefix = `${flag}=`;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === flag && i + 1 < args.length && String(args[i + 1]).toLowerCase() === wantLower) return true;
    if (a.startsWith(prefix) && a.slice(prefix.length).toLowerCase() === wantLower) return true;
  }
  return false;
}

// Match an interactive CLI process by its /proc/<pid>/comm and NUL-split cmdline argv.
// Excludes non-interactive one-shot headless invocations (-p / --print / codex exec / --no-interactive).
function matchSessionCmdline(sessionId, procComm, argv) {
  const parsed = parseSessionId(sessionId);
  if (!parsed || !Array.isArray(argv) || argv.length < 2) return false;
  const args = argv.filter((x) => typeof x === 'string' && x.length > 0);
  if (args.length < 2) return false;
  const c = String(procComm || '').trim();
  const base = path.basename(args[0] || '');
  const want = parsed.rawId;

  if (parsed.provider === 'agy') {
    if (!AGY_COMM.test(c) && !/^agy$/i.test(base)) return false;
    if (args.includes('-p') || args.includes('--print')) return false;
    return hasFlagWithValue(args, '--conversation', want);
  }
  if (parsed.provider === 'codex') {
    if (!CODEX_COMM.test(c) && !/^codex/i.test(base)) return false;
    const ri = args.indexOf('resume');
    if (ri < 1 || ri + 1 >= args.length) return false;
    if (args.slice(1, ri).includes('exec')) return false;
    return String(args[ri + 1]).toLowerCase() === want;
  }
  if (parsed.provider === 'kiro') {
    if (!KIRO_COMM.test(c) && !/^kiro-cli$/i.test(base)) return false;
    if (args.includes('-p') || args.includes('--no-interactive')) return false;
    return hasFlagWithValue(args, '--resume-id', want);
  }
  if (parsed.provider === 'claude') {
    if (!CLAUDE_COMM.test(c) && !/^(claude|\d+\.\d+\.\d+)$/i.test(base)) return false;
    if (args.includes('-p') || args.includes('--print')) return false;
    return hasFlagWithValue(args, '--resume', want);
  }
  return false;
}

function parseEnvironFromFile(file) {
  const out = {};
  try {
    for (const kv of fs.readFileSync(file, 'utf8').split('\0')) {
      const i = kv.indexOf('=');
      if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
    }
  } catch {}
  return out;
}

function parsePpidFromFile(file) {
  try {
    const s = fs.readFileSync(file, 'utf8');
    return +s.slice(s.lastIndexOf(')') + 2).split(' ')[1] || 0;
  } catch { return 0; }
}

// Scan /proc for an already-running interactive CLI process serving `sessionId`.
// Prefers a process running inside a tmux pane (target != null), then oldest PID.
function findRunningBySession(sessionId, opts = {}) {
  const parsed = parseSessionId(sessionId);
  if (!parsed) return null;
  const procRoot = opts.procRoot || '/proc';
  const ownPid = Number.isInteger(opts.ownPid) ? opts.ownPid : process.pid;
  const checkUid = opts.myUid !== undefined
    ? opts.myUid
    : (procRoot === '/proc' && typeof process.getuid === 'function' ? process.getuid() : null);
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch { return null; }

  const hits = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0 || pid === ownPid) continue;
    const dir = path.join(procRoot, name);
    if (checkUid !== null) {
      try { if (fs.statSync(dir).uid !== checkUid) continue; } catch { continue; }
    }
    let c = '';
    try { c = fs.readFileSync(path.join(dir, 'comm'), 'utf8').trim(); } catch { continue; }
    let rawCmd = '';
    try { rawCmd = fs.readFileSync(path.join(dir, 'cmdline'), 'utf8'); } catch { continue; }
    if (!rawCmd) continue;
    const argv = rawCmd.split('\0').filter((x) => x.length > 0);
    if (!matchSessionCmdline(sessionId, c, argv)) continue;
    const env = parseEnvironFromFile(path.join(dir, 'environ'));
    const target = (env.TMUX && /^%\d+$/.test(env.TMUX_PANE || ''))
      ? { socket: env.TMUX.split(',')[0], pane: env.TMUX_PANE }
      : null;
    delete env.TMUX;
    delete env.TMUX_PANE;
    hits.push({
      pid,
      comm: c,
      parent: parsePpidFromFile(path.join(dir, 'stat')),
      target,
      env: env.PATH ? env : null,
      provider: parsed.provider,
      rawSession: parsed.rawId,
    });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => (b.target ? 1 : 0) - (a.target ? 1 : 0) || a.pid - b.pid);
  return hits[0];
}

module.exports = {
  findClaude, findCodex, findAgy, findKiro, tmuxPaneOf, alive, comm, ppid, environ, identity,
  parseSessionId, matchSessionCmdline, findRunningBySession,
};
