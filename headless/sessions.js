// Session table for the headless service: the same bookkeeping as the pet's main.js (state per Claude Code
// session, fed by hook events), minus everything about windows. Always in "chat mode": an ended session is
// kept for a while so it can still be resumed from the dashboard.
'use strict';
const proc = require('./proc-linux');
const codexRecords = require('../app/codex-records');
const codexSessions = require('../app/codex-sessions');
const opencodeRecords = require('../app/opencode-records');
const agyRecords = require('../app/agy-records');
const agySessions = require('../app/agy-sessions');
const kiroRecords = require('../app/kiro-records');
const kiroSessions = require('../app/kiro-sessions');

const PROVIDER_RECORDS = {
  codex: codexRecords,
  opencode: opencodeRecords,
  agy: agyRecords,
  kiro: kiroRecords,
};
const PROVIDER_REGISTRIES = {
  codex: codexSessions,
  agy: agySessions,
  kiro: kiroSessions,
};

function syncRecordTitle(s) {
  if (!s || !s.rawSession) return false;
  const recMod = PROVIDER_RECORDS[s.provider];
  if (!recMod || typeof recMod.titleOf !== 'function') return false;
  if (s.provider !== 'codex' && s.provider !== 'agy' && s.title) return false;
  const now = Date.now();
  if (now - (s.titleCheckedAt || 0) < 3000) return false;
  s.titleCheckedAt = now;
  let t = '';
  try { t = String(recMod.titleOf(s.rawSession) || '').trim().slice(0, 60); } catch {}
  if (!t || t === s.title) return false;
  s.title = t;
  const reg = PROVIDER_REGISTRIES[s.provider];
  if (reg) reg.remember(s);
  return true;
}

const WORKING = new Set(['message', 'thinking', 'reading', 'error']);
const TERMINAL_IDLE_STATES = new Set(['done', 'idle', 'paused', 'ended']);
const START_HOOK_EVENTS = new Set(['SessionStart', 'agentSpawn', 'AgentSpawn']);
const STALE_WORK_MS = 10 * 60e3, WAIT_SHOW_MS = 10 * 60e3, KEEP_MS = 12 * 3600e3;

function createSessions() {
  const map = new Map();   // id -> { id, provider, rawSession, project, title, state, lines[], steps, t0, last, born, cwd, transcript,
                           //         claudePid, claudeComm, fromPid, target:{socket,pane}|null, headless }

  function ensure(id, d) {
    let s = map.get(id);
    if (!s) {
      const t = Date.now();
      s = { id, provider: d.provider || 'claude', rawSession: d.rawSession || id, project: '', state: 'idle',
        lines: [], steps: 0, t0: t, last: t, born: t };
      map.set(id, s);
    }
    return s;
  }

  // one hook event (type = the /event/<type> the relay posted)
  function event(type, d) {
    const id = d.session || 'unknown', t = Date.now();
    if (type === 'quit') {
      const q = map.get(id);
      if (q && q.provider === 'codex') codexSessions.forget(q.rawSession);
      if (q && q.provider === 'agy') agySessions.forget(q.rawSession);
      if (q && q.provider === 'kiro') kiroSessions.forget(q.rawSession);
      if (q) Object.assign(q, { state: 'ended', claudePid: null, claudeComm: null, fromPid: null, target: null, headless: false, last: t });
      return;
    }
    const s = ensure(id, d);
    if (d.project && !((d.provider === 'codex' || d.provider === 'agy') && d.agentId)) s.project = String(d.project).slice(0, 40);
    if (d.title) s.title = String(d.title).slice(0, 60);
    syncRecordTitle(s);
    if (d.transcript) s.transcript = String(d.transcript);
    if (d.cwd && !((d.provider === 'codex' || d.provider === 'agy') && d.agentId)) s.cwd = String(d.cwd);
    if (d.model) s.model = d.model;
    if (d.ai) s.ai = d.ai;
    if (typeof d.api === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(d.api)) s.api = d.api;
    // OpenCode has no per-session process and no terminal to type into: the plugin's host (the OpenCode server) is
    // what is alive, and a reply goes through its API. `terminal` here means "can be replied to from the dashboard".
    if (s.provider === 'opencode' && Number.isInteger(d.pid) && d.pid > 0) {
      s.claudePid = d.pid; s.claudeComm = null; s.fromPid = null; s.target = null; s.headless = false; s.terminal = true;
    }
    codexSessions.remember(s);
    agySessions.remember(s);
    kiroSessions.remember(s);
    if (type === 'meta') { s.last = t; return; }                    // a title / folder update: no state change
    const evAt = Number(d.eventAt) || 0;
    if (evAt > 0 && s.lastEventAt > 0 && evAt < s.lastEventAt) return;
    if (evAt > 0 && (!s.lastEventAt || evAt > s.lastEventAt)) s.lastEventAt = evAt;
    if (type === 'idle') {
      s.last = t;
      s.compacting = false;
      const preserveReplyWait = s.state === 'waiting' && s.replyWaiting === true && !d.compacting && !d.bgWaiting
        && (d.hookEvent === 'session.idle' || d.hookEvent === 'Notification');
      const isStartup = START_HOOK_EVENTS.has(d.hookEvent) && d.forceIdle !== true;
      if (!preserveReplyWait && (!isStartup || s.state === 'ended' || s.state === 'idle' || d.compacting)) {
        s.state = 'idle';
        s.bgWaiting = Boolean(d.bgWaiting === true);
        s.asking = false;
        s.replyWaiting = false;
      }
      if (d.text && !preserveReplyWait) {
        const prevLine = s.lines[s.lines.length - 1];
        const txt = String(d.text).slice(0, 300);
        if (!(prevLine && prevLine.text === txt)) s.lines.push({ text: txt, t, type: 'idle' });
        s.lines = s.lines.slice(-60);
      }
      return;
    }
    if (d.agentId && TERMINAL_IDLE_STATES.has(s.state) && type !== 'waiting') {
      const text = d.text ? String(d.text).slice(0, 300) : '';
      const lastLine = s.lines[s.lines.length - 1];
      if (text && !(lastLine && lastLine.text === text)) s.lines.push({ text, t, type });
      s.lines = s.lines.slice(-60);
      return;
    }
    if (d.compacting === true) {
      if (s.state === 'done' || s.state === 'idle') { s.steps = 0; s.t0 = t; }
      s.compacting = true;
    } else if (type === 'message' || d.tool || d.hookEvent === 'PreToolUse' || d.hookEvent === 'PostToolUse') {
      s.compacting = false;
    }
    if (type === 'done' && s.compacting && s.steps === 0) {
      s.compacting = false;
      s.state = 'idle';
      s.bgWaiting = false;
      s.asking = false;
      s.replyWaiting = false;
      s.last = t;
      const lastLine = s.lines[s.lines.length - 1];
      if (!(lastLine && lastLine.text === '上下文已压缩')) s.lines.push({ text: '上下文已压缩', t, type: 'idle' });
      s.lines = s.lines.slice(-60);
      return;
    }
    if (type === 'message' || s.state === 'done') { s.steps = 0; s.t0 = t; }
    if ((type === 'thinking' || type === 'reading') && !d.compacting) s.steps++;
    s.state = (type === 'error' && d.turnEnded === true) ? 'idle' : type; s.last = t;
    s.bgWaiting = false;
    if (s.state === 'waiting') {
      if (typeof d.asking === 'boolean') s.asking = d.asking;
      else s.asking = Boolean(d.text && /确认/.test(String(d.text)));
      s.replyWaiting = !s.asking && Boolean(d.replyWaiting === true);
    } else {
      s.asking = false;
      s.replyWaiting = false;
    }
    const text = d.text ? String(d.text).slice(0, 300) : '';
    const lastLine = s.lines[s.lines.length - 1];
    if (text && !(lastLine && lastLine.text === text)) s.lines.push({ text, t, type });
    s.lines = s.lines.slice(-60);
  }

  // expire stale states and drop long-inactive sessions
  function expire() {
    const t = Date.now();
    for (const [id, s] of map) {
      if (WORKING.has(s.state) && t - s.last > STALE_WORK_MS) s.state = 'idle';
      if (s.state === 'waiting' && !s.replyWaiting && t - s.last > WAIT_SHOW_MS) { s.state = 'idle'; s.asking = false; }
      // its process gone without a word -- killed, crashed, or Codex closed (which sends no SessionEnd when its terminal
      // goes): ended, as if it had said so. Left as it was it would stay "idle, in a terminal" for hours.
      if (s.claudePid && !s.headless && s.state !== 'ended' && !proc.alive(s.claudePid, s.claudeComm)) {
        Object.assign(s, { state: 'ended', claudePid: null, claudeComm: null, fromPid: null, target: null });
      }
      // long quiet, but its Claude is still open in the terminal: still an active session
      if (t - s.last > KEEP_MS && !(s.claudePid && proc.alive(s.claudePid, s.claudeComm))) map.delete(id);
    }
  }

  function label(s) {
    syncRecordTitle(s);
    if (s.title) return s.title;
    const same = [...map.values()].filter((o) => o.provider === s.provider && o.project === s.project && !o.title);
    const base = s.project || (s.provider === 'codex' ? 'Codex' : s.provider === 'opencode' ? 'OpenCode' : s.provider === 'agy' ? 'Antigravity' : s.provider === 'kiro' ? 'Kiro' : 'Claude');
    return same.length > 1 ? `${base} #${String(s.rawSession || s.id).slice(0, 4)}` : base;
  }

  // how a reply from the dashboard reaches this session (same values as the pet: the server knows them)
  function via(s) {
    if (s.state === 'ended') return 'resume';
    if (s.headless) return 'busy';
    if (s.provider === 'opencode') return s.claudePid ? 'terminal' : 'unknown';   // a live plugin can take a reply
    if (s.claudePid && s.codexDaemon) return 'codex-api';
    if (s.claudePid && s.target) return 'terminal';
    return s.claudePid ? 'none' : 'unknown';
  }

  const list = () => [...map.values()].sort((x, y) => x.born - y.born);
  return { map, ensure, event, expire, label, via, list };
}

module.exports = { createSessions };
