// Codex CLI sessions (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) as the same slim records as Claude Code's
// (transcript.js recordsOf): what you and Codex said in full, each tool call as one line, tool output and
// reasoning left out. Sub-threads (auto review and the like: session_meta.parent_thread_id) are not sessions of
// their own and are skipped. Titles come from ~/.codex/session_index.jsonl (thread_name).
// Read by the pet (the panel's conversation) and by the remote agent (the dashboard's).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const codexRoot = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const codexSessionsDir = () => path.join(codexRoot(), 'sessions');
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
// text Codex adds to the conversation itself (context, instructions), not something you typed
const HARNESS = /^\s*(<(environment_context|user_instructions|permissions|user_shell_command|turn_aborted|subagent_notification)|# AGENTS\.md instructions)/;

function toolLine(name, args) {
  name = String(name || '').replace(/^functions\./, '');
  if (name === 'shell' || name === 'exec_command' || name === 'shell_command') {
    let a = args; try { a = typeof args === 'string' ? JSON.parse(args) : args; } catch {}
    const cmd = Array.isArray(a && a.command) ? a.command[a.command.length - 1] : (a && (a.command || a.cmd)) || '';
    return `运行 ${cut(cmd, 90)}`;
  }
  if (name === 'apply_patch') {
    const files = [...String(args || '').matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map((m) => path.basename(m[1].trim()));
    return `修改 ${cut(files.join(' '), 80) || '文件'}`;
  }
  if (name === 'update_plan') return '更新计划';
  return `使用 ${name}`;
}
// the structured detail next to the line (as in app/transcript.js toolExtra): full command, patched files (paths as
// Codex wrote them, often relative to the session's folder), the plan's steps
function toolExtra(name, args) {
  name = String(name || '').replace(/^functions\./, '');
  if (name === 'shell' || name === 'exec_command' || name === 'shell_command') {
    let a = args; try { a = typeof args === 'string' ? JSON.parse(args) : args; } catch {}
    const cmd = Array.isArray(a && a.command) ? a.command[a.command.length - 1] : (a && (a.command || a.cmd)) || '';
    return cmd ? { op: 'cmd', cmd: String(cmd).slice(0, 600) } : undefined;
  }
  if (name === 'apply_patch') {
    const p = [...String(args || '').matchAll(/\*\*\* (?:Update|Add) File: (.+)/g)].map((m) => m[1].trim());
    return p.length ? { op: 'edit', p: p.slice(0, 50) } : undefined;
  }
  if (name === 'update_plan') {
    let a = args; try { if (typeof args === 'string') a = JSON.parse(args); } catch {}
    const steps = a && Array.isArray(a.plan) ? a.plan : [];
    return steps.length ? { op: 'todo', todos: steps.slice(0, 40).map((s) => [String(s.step || '').slice(0, 200), String(s.status || '')]) } : undefined;
  }
  return undefined;
}
const toolRec = (name, args, t) => { const x = toolExtra(name, args); return x ? { role: 'tool', items: [toolLine(name, args)], t, x } : { role: 'tool', items: [toolLine(name, args)], t }; };

// the records one rollout line contributes
function recordsOf(o) {
  const out = [];
  if (!o || typeof o !== 'object') return out;
  const parsedT = o.timestamp ? Date.parse(o.timestamp) : NaN;
  const t = Number.isFinite(parsedT) ? parsedT : Date.now();
  const p = o.payload || {};
  if (o.type === 'response_item' && p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
    const text = (p.content || []).filter((c) => c && typeof c.text === 'string' && /^(input|output)_text$/.test(c.type)).map((c) => c.text).join('\n').trim();
    if (!text || (p.role === 'user' && HARNESS.test(text))) return out;
    out.push(p.role === 'user' ? { role: 'user', text, t } : { role: 'assistant', text, t, mid: p.id || undefined });
  } else if (o.type === 'response_item' && p.type === 'function_call') {
    out.push(toolRec(p.name, p.arguments, t));
  } else if (o.type === 'response_item' && p.type === 'custom_tool_call') {
    out.push(toolRec(p.name, p.input, t));
  } else if (o.type === 'response_item' && p.type === 'local_shell_call') {
    out.push(toolRec('shell', p.action, t));
  } else if (o.type === 'turn_context') {
    const mode = p.permission_mode || (p.collaboration_mode && p.collaboration_mode.mode === 'plan' ? 'plan' : p.approval_policy === 'never' ? 'dontAsk' : 'default');
    out.push({ role: 'mode', text: String(mode).slice(0, 24), t });
  } else if (o.type === 'compacted') {
    out.push({ role: 'sys', text: '（上下文已压缩）', t });
  } else if (o.type === 'event_msg' && p.type === 'turn_aborted') {
    out.push({ role: 'sys', text: '已中断', t });
  } else if (o.type === 'event_msg' && p.type === 'task_complete' && p.error) {
    const errMsg = typeof p.error === 'string' ? p.error.trim() : String((p.error && (p.error.message || p.error.codex_error_info)) || '').trim();
    if (errMsg) out.push({ role: 'sys', error: true, text: '出错: ' + errMsg.slice(0, 300), t });
  } else if (o.type === 'event_msg' && (p.type === 'error' || p.type === 'stream_error')) {
    const errMsg = String(p.message || (p.error && (p.error.message || p.error)) || '').trim();
    if (errMsg) out.push({ role: 'sys', error: true, text: '出错: ' + errMsg.slice(0, 300), t });
  } else if (o.type === 'event_msg' && p.type === 'token_count' && p.info && p.info.last_token_usage) {
    // how full the context is ("used/window"), as Codex reports it after each request
    const used = +p.info.last_token_usage.total_tokens || 0, win = +p.info.model_context_window || 0;
    if (used > 0) out.push({ role: 'ctx', text: used + '/' + win, t });
  }
  return out;
}

const metaFileCache = new Map(); // file -> { mtime, size, payload }
// { id, cwd, sub } from the first line (session_meta)
function metadataOf(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = metaFileCache.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.payload;
  let payload = null;
  try {
    // the whole first line: it carries Codex's instructions too (over 20 KB since 0.16x), so read on to its end
    const fd = fs.openSync(file, 'r'), parts = [];
    try {
      for (let at = 0; at < 1 << 20;) {
        const buf = Buffer.alloc(65536), n = fs.readSync(fd, buf, 0, buf.length, at);
        const nl = buf.subarray(0, n).indexOf(10);
        parts.push(buf.subarray(0, nl >= 0 ? nl : n));
        if (nl >= 0 || n < buf.length) break;
        at += n;
      }
    } finally { fs.closeSync(fd); }
    const o = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (o && o.type === 'session_meta' && o.payload && o.payload.id) payload = o.payload;
  } catch { payload = null; }
  if (payload) {
    metaFileCache.set(file, { mtime: st.mtimeMs, size: st.size, payload });
    if (metaFileCache.size > 500) metaFileCache.delete(metaFileCache.keys().next().value);
  }
  return payload;
}
const CODEX_EFFORT_RE = /-(low|medium|high|xhigh|max|ultra)$/i;
const CODEX_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const modelCache = new Map(); // file -> { mtime, size, cliModel }

// Read the most recent turn_context model + reasoning effort from a Codex rollout file.
// Combines `<slug>-<effort>` (e.g. "gpt-6.3-astra-high") so launch/resume restores both model and effort.
function resumeModelOf(fileOrId) {
  if (!fileOrId) return '';
  const raw = String(fileOrId).replace(/^codex:/, '');
  const file = (/[\\/]/.test(raw) || raw.endsWith('.jsonl')) ? raw : fileOf(raw);
  if (!file) return '';
  let st;
  try { st = fs.statSync(file); } catch { return ''; }
  const hit = modelCache.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.cliModel;

  let lastModel = '';
  let lastEffort = '';
  const scanText = (txt) => {
    for (const l of txt.split('\n')) {
      if (!l || (!l.includes('"turn_context"') && !l.includes('"session_meta"'))) continue;
      try {
        const o = JSON.parse(l);
        const p = o && o.payload;
        if (!p || typeof p !== 'object') continue;
        if (o.type === 'session_meta' && typeof p.model === 'string' && CODEX_MODEL_ID_RE.test(p.model)) {
          lastModel = p.model;
        } else if (o.type === 'turn_context') {
          if (typeof p.model === 'string' && CODEX_MODEL_ID_RE.test(p.model)) lastModel = p.model;
          const ef = p.effort || (p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.reasoning_effort) || '';
          if (typeof ef === 'string' && /^(low|medium|high|xhigh|max|ultra)$/i.test(ef)) lastEffort = ef.toLowerCase();
        }
      } catch {}
    }
  };
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const headLen = Math.min(st.size, 65536);
      const headBuf = Buffer.alloc(headLen);
      fs.readSync(fd, headBuf, 0, headLen, 0);
      scanText(headBuf.toString('utf8'));
      if (st.size > 65536) {
        const tailLen = Math.min(196608, st.size - 65536);
        const tailBuf = Buffer.alloc(tailLen);
        fs.readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
        scanText(tailBuf.toString('utf8'));
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}

  let cliModel = '';
  if (lastModel && !/^codex-auto-review$/i.test(lastModel)) {
    cliModel = (!CODEX_EFFORT_RE.test(lastModel) && lastEffort) ? `${lastModel}-${lastEffort}` : lastModel;
  }
  modelCache.set(file, { mtime: st.mtimeMs, size: st.size, cliModel });
  if (modelCache.size > 500) modelCache.delete(modelCache.keys().next().value);
  return cliModel;
}

function metaOf(file) {
  const p = metadataOf(file);
  if (!p) return null;
  const sub = !!p.parent_thread_id || !!(p.source && typeof p.source === 'object' && p.source.subagent);
  const cliModel = sub ? '' : resumeModelOf(file);
  return {
    id: p.id,
    cwd: p.cwd || '',
    sub,
    ...(cliModel ? { cliModel, model: { providerID: 'openai', id: cliModel } } : {}),
  };
}

// A resumed thread keeps its original date directory. Filter by file mtime, never the directory's date.
function recentFiles(withinMs) {
  const out = [], now = Date.now();
  for (const file of allFiles()) {
    let st; try { st = fs.statSync(file); } catch { continue; }
    if (now - st.mtimeMs <= withinMs) out.push({ file, mtime: st.mtimeMs });
  }
  return out;
}
// every rollout file (for telling the server where stored sessions live)
function allFiles() {
  const out = [];
  (function walk(d, depth) {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  })(codexSessionsDir(), 0);
  return out;
}

// the rollout file of a thread id (its name ends with the id); the newest folders first
function fileOf(id) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) return null;
  const hit = (list) => list.find((f) => f.endsWith(`-${id}.jsonl`));
  return hit(allFiles()) || null;
}

// thread titles (id -> name); re-read only when the index file changes
let titles = new Map(), titlesAt = 0, titlesFile = '';
function titleOf(id) {
  const f = path.join(codexRoot(), 'session_index.jsonl');
  try {
    const m = fs.statSync(f).mtimeMs;
    if (m !== titlesAt || f !== titlesFile) {
      titlesAt = m; titlesFile = f; titles = new Map();
      for (const l of fs.readFileSync(f, 'utf8').split('\n')) { try { const o = JSON.parse(l); if (o.id && o.thread_name) titles.set(o.id, String(o.thread_name)); } catch {} }
    }
  } catch {}
  return titles.get(id) || '';
}

const tailStatusCache = new Map(); // file -> { mtime, size, status }
function tailStatusOf(file) {
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = tailStatusCache.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.status;

  let turnEnded = false, errorText = '', at = 0;
  try {
    const len = Math.min(st.size, 65536);
    const from = st.size - len;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, len, from); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8').split('\n');
    if (from > 0 && lines.length > 1) lines.shift();
    for (const l of lines) {
      if (!l || !l.includes('"event_msg"')) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      if (!o || o.type !== 'event_msg' || !o.payload) continue;
      const p = o.payload;
      const t = o.timestamp ? Date.parse(o.timestamp) : 0;
      if (p.type === 'task_started') {
        turnEnded = false;
        errorText = '';
        if (t > 0) at = t;
      } else if (p.type === 'task_complete') {
        turnEnded = true;
        const errMsg = typeof p.error === 'string'
          ? p.error.trim()
          : String((p.error && (p.error.message || p.error.codex_error_info)) || '').trim();
        errorText = errMsg ? '出错: ' + errMsg.replace(/\s+/g, ' ').slice(0, 240) : '';
        if (t > 0) at = t;
      } else if (p.type === 'turn_aborted') {
        turnEnded = true;
        errorText = '';
        if (t > 0) at = t;
      } else if (p.type === 'error' || p.type === 'stream_error') {
        const errMsg = String(p.message || (p.error && (p.error.message || p.error)) || '').trim();
        if (errMsg) {
          errorText = '出错: ' + errMsg.replace(/\s+/g, ' ').slice(0, 240);
          if (t > 0) at = t;
        }
      }
    }
  } catch {}
  const status = { turnEnded, errorText, at: at || st.mtimeMs, mtime: st.mtimeMs };
  tailStatusCache.set(file, { mtime: st.mtimeMs, size: st.size, status });
  if (tailStatusCache.size > 300) tailStatusCache.delete(tailStatusCache.keys().next().value);
  return status;
}

module.exports = { recordsOf, metaOf, metadataOf, resumeModelOf, tailStatusOf, recentFiles, allFiles, fileOf, titleOf };
