'use strict';
// Wake guard, shared by the Claude Code / Codex / AGY PreToolUse hooks. Only for AmeMesh nodes (launched with
// AME_NODE_ID); your own sessions are never touched. It catches a *pure* timed wake-up only:
//   - a shell command whose every segment is a wait (sleep / Start-Sleep / timeout /t / ping -n … 127.0.0.1) or
//     harmless noise (echo, date, Write-Host …), adding up to >= 60 s — e.g. `sleep 600 && echo 继续`;
//   - a harness's own wake scheduler: Claude Code ScheduleWakeup / CronCreate.
// Anything doing real work is left alone: scripts that sleep internally, `sleep 5; npm test`, polling loops that wait
// for a file, cron jobs that run a script. A caught wait is turned into an AmeMesh timer (server mesh-timers.js) through
// the local mesh bridge, and the tool call is denied with a note telling the agent to simply end its turn.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const MIN_WAIT_S = 60;
const SHELL_TOOLS = new Set(['bash', 'powershell', 'pwsh', 'shell', 'run_command', 'execute_command', 'run_shell_command',
  'exec_command', 'local_shell', 'terminal', 'run_terminal_command']);
const NOISE = new Set(['echo', 'printf', 'write-host', 'write-output', 'date', 'get-date', 'true', ':', 'clear', 'cls', 'rem']);
const LOCALHOST = /^(127\.0\.0\.1|localhost|::1)$/i;
const SHELL_WRAP = /^(?:bash|sh|zsh|dash|pwsh|powershell|cmd)(?:\.exe)?$/i;

// Split on ; && || | & and newlines outside quotes.
function splitSegments(cmd) {
  const out = [];
  let cur = '', q = '';
  const s = String(cmd || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q) q = ''; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '\n' || c === '\r' || c === ';' || c === '|' || c === '&') {
      if (c === '&' && /[<>]$/.test(cur)) { cur += c; continue; } // 2>&1, >&2
      out.push(cur); cur = '';
      if ((c === '&' || c === '|') && s[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

const unquote = (t) => String(t || '').replace(/^(['"])([\s\S]*)\1$/, '$2');

function tokens(seg) {
  const out = [];
  const re = /"[^"]*"|'[^']*'|\S+/g;
  let m;
  while ((m = re.exec(seg))) out.push(m[0]);
  return out;
}

// `bash -lc "…"`, `powershell -NoProfile -Command "…"`, `cmd /c …` and Codex's ["bash","-lc","…"] -> the inner script.
function unwrap(command) {
  let cmd = command;
  if (Array.isArray(cmd)) {
    const parts = cmd.map(String);
    const i = parts.findIndex((p) => /^(-l?c|-command|\/c)$/i.test(p));
    cmd = SHELL_WRAP.test(path.basename(parts[0] || '')) && i > 0 ? parts.slice(i + 1).join(' ') : parts.join(' ');
  }
  let s = String(cmd || '').trim();
  for (let n = 0; n < 3; n++) {
    const t = tokens(s);
    if (!t.length || !SHELL_WRAP.test(path.basename(unquote(t[0])))) break;
    const i = t.findIndex((x) => /^(-l?c|-command|\/c|\/k)$/i.test(x));
    if (i < 0) break;
    s = unquote(t.slice(i + 1).join(' ')).trim();
  }
  return s;
}

function durationToken(t) {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/i.exec(t);
  return m ? Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase()]) : null;
}

// One segment -> { kind: 'wait', secs } | { kind: 'noise', text } | null (does something real).
function classifySegment(rawSeg) {
  const seg = rawSeg.replace(/^@/, '')
    .replace(/\s*\d?>>?\s*&?\d\b/g, '')            // 2>&1, >&2
    .replace(/\s*\d?>>?\s*(\$null|nul|\/dev\/null|"[^"]*"|'[^']*'|\S+)/gi, '') // > /dev/null, > log
    .trim();
  if (!seg || seg.startsWith('#')) return { kind: 'noise', text: '' };
  const t = tokens(seg);
  const cmd = path.basename(unquote(t[0])).toLowerCase().replace(/\.exe$/, '');
  const args = t.slice(1);
  if (NOISE.has(cmd)) return { kind: 'noise', text: cmd === 'echo' || cmd.startsWith('write-') || cmd === 'printf' ? args.map(unquote).filter((a) => !/^-/.test(a)).join(' ') : '' };
  if (cmd === 'sleep' || cmd === 'start-sleep') {
    let secs = 0;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (/^-(s|seconds)$/.test(a)) { const v = Number(args[++i]); if (!Number.isFinite(v)) return null; secs += v; continue; }
      if (/^-(m|ms|milliseconds)$/.test(a)) { const v = Number(args[++i]); if (!Number.isFinite(v)) return null; secs += v / 1000; continue; }
      const d = durationToken(a);
      if (d === null) return null;
      secs += d;
    }
    return args.length ? { kind: 'wait', secs } : null;
  }
  if (cmd === 'timeout') { // Windows `timeout /t N [/nobreak]`; GNU `timeout N cmd` runs a command, so not a wait
    const i = args.findIndex((a) => /^[/-]t$/i.test(a));
    const rest = args.filter((a, k) => k !== i && k !== i + 1);
    const v = i >= 0 ? Number(args[i + 1]) : NaN;
    return Number.isFinite(v) && v >= 0 && rest.every((a) => /^\/nobreak$/i.test(a)) ? { kind: 'wait', secs: v } : null;
  }
  if (cmd === 'ping') { // the old Windows idiom: ping -n 601 127.0.0.1 > nul
    const i = args.findIndex((a) => /^[/-]n$/i.test(a));
    const target = args.filter((a, k) => k !== i && k !== i + 1);
    const n = i >= 0 ? Number(args[i + 1]) : NaN;
    return Number.isFinite(n) && target.length === 1 && LOCALHOST.test(target[0]) ? { kind: 'wait', secs: Math.max(0, n - 1) } : null;
  }
  return null;
}

// Whole command -> { seconds, text } when it is a pure timed wait of >= MIN_WAIT_S, else null.
function classifyCommand(command) {
  const segs = splitSegments(unwrap(command));
  if (!segs.length) return null;
  let secs = 0, waits = 0;
  const said = [];
  for (const s of segs) {
    const c = classifySegment(s);
    if (!c) return null;
    if (c.kind === 'wait') { secs += c.secs; waits++; } else if (c.text) said.push(c.text);
  }
  if (!waits || secs < MIN_WAIT_S) return null;
  return { seconds: Math.round(secs), text: said.join(' ').trim() };
}

const commandOf = (input) => {
  const i = input && typeof input === 'object' ? input : {};
  return i.command !== undefined ? i.command : (i.CommandLine || i.cmd || i.script || '');
};

// Sync, no I/O: is this tool call, by this session, a pure timed wake-up to take over?
function detectWake({ toolName, toolInput, env = process.env } = {}) {
  if (!String(env.AME_NODE_ID || env.AME_MESH_NODE_ID || '').trim() || env.AME_WAKE_GUARD === 'off') return null;
  const tool = String(toolName || '').trim().toLowerCase();
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (tool === 'schedulewakeup') {
    if (input.stop === true) return null;
    const secs = Math.max(MIN_WAIT_S, Math.round(Number(input.delaySeconds) || 0));
    return { origin: 'ScheduleWakeup', seconds: secs, text: String(input.reason || '').slice(0, 300), preview: `ScheduleWakeup ${secs}s` };
  }
  if (tool === 'croncreate') return { origin: 'CronCreate', recurring: true, seconds: 0, text: '', preview: 'CronCreate' };
  if (!SHELL_TOOLS.has(tool)) return null;
  const cmd = commandOf(input);
  const c = classifyCommand(cmd);
  if (!c) return null;
  const preview = (Array.isArray(cmd) ? cmd.join(' ') : String(cmd)).replace(/\s+/g, ' ').trim().slice(0, 60);
  return { origin: 'shell', seconds: c.seconds, text: c.text, preview };
}

const span = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} 小时${s % 3600 >= 60 ? ` ${Math.round((s % 3600) / 60)} 分钟` : ''}` : `${Math.max(1, Math.round(s / 60))} 分钟`);
const HEAD = '[AmeMesh 定时唤醒接管] 你是 AmeMesh 协同节点，';
const ALT = '等后台算例用 mesh_run（跑完自动唤醒），等文件生成用 mesh_trigger(action="add") 目录触发器。';

// The deny text when the timer could not be registered automatically (or for a recurring cron).
function fallbackReason(wake, why = '') {
  if (wake.recurring) {
    return `${HEAD}不使用 ${wake.origin} 的循环定时。需要过一段时间回来检查时，调用 mesh_trigger(action="timer", after="20m", text="醒来后要做什么")，然后直接结束本轮回复；每次醒来按需再登记下一次。${ALT}`;
  }
  const text = (wake.text || '继续之前的任务').replace(/"/g, "'").slice(0, 120);
  return `${HEAD}检测到纯定时等待（${wake.preview}，约 ${span(wake.seconds)}），已拦下。请改用 mesh_trigger(action="timer", after="${wake.seconds}s", text="${text}") 登记定时唤醒，然后直接结束本轮回复，到点会收到唤醒消息。${ALT}${why ? `（自动登记未成功：${why}）` : ''}`;
}

function postBridge(payload, { env = process.env, home = os.homedir(), timeoutMs = 2500 } = {}) {
  const meshPort = Number(env.AME_MESH_PORT || env.AME_MESH_BRIDGE_PORT) || 3941;
  let token = '', port = meshPort;
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(home, '.ametyping', `mesh-token-${meshPort}`), 'utf8'));
    token = String(auth.token || '');
    if (Number(auth.port) > 0) port = Number(auth.port);
  } catch {}
  if (!token) return Promise.resolve({ ok: false, msg: '本机 agent 的 mesh 通道不可用' });
  const body = JSON.stringify(payload);
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { try { req.destroy(); } catch {} finish({ ok: false, msg: '登记超时' }); }, timeoutMs);
    const req = http.request({ host: '127.0.0.1', port, path: '/mesh/rpc', method: 'POST',
      headers: { 'X-Ame-Mesh': token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; if (raw.length > 65536) req.destroy(); });
      res.on('end', () => { try { finish(JSON.parse(raw)); } catch { finish({ ok: false, msg: '登记返回无法解析' }); } });
    });
    req.on('error', (e) => finish({ ok: false, msg: e.message }));
    req.end(body);
  });
}

// Registers the wait as an AmeMesh timer and returns the deny reason to show the agent.
async function takeOverWake(wake, { env = process.env, sessionId = '', cwd = '', home = os.homedir(), timeoutMs = 2500 } = {}) {
  if (!wake || wake.recurring) return fallbackReason(wake || { recurring: true, origin: 'cron' });
  const nodeId = String(env.AME_NODE_ID || env.AME_MESH_NODE_ID || '').trim();
  const projectId = String(env.AME_PROJECT_ID || env.AME_MESH_PROJECT_ID || '').trim();
  const r = await postBridge({ op: 'trigger', action: 'timer', source: 'hook', projectId, fromNodeId: nodeId, nodeId,
    sessionId, callerCwd: cwd, after: wake.seconds,
    text: wake.text || `定时等待结束（原本要 ${wake.preview}），请继续之前的任务。` }, { env, home, timeoutMs }).catch((e) => ({ ok: false, msg: e.message }));
  if (r && r.ok) return `${HEAD}检测到纯定时等待（${wake.preview}），已改用 AmeMesh 定时器代办：${r.msg || ''} ${ALT}`;
  return fallbackReason(wake, (r && r.msg) || '未知原因');
}

module.exports = { MIN_WAIT_S, splitSegments, unwrap, classifySegment, classifyCommand, detectWake, fallbackReason, takeOverWake };
