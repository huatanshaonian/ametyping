'use strict';
// Shared runtime helpers for AmeTyping CLI lifecycle & permission hooks
// (agy-hook.js, codex-hook.js, kiro-hook.js, hook-relay.js, permission-hook.js).
// Pure Node built-ins only; included in Fleet agent bundles via remote/agent/.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

function cut(s, n = 100, ellipsis = false) {
  const str = String(s || '').replace(/\s+/g, ' ').trim();
  if (str.length <= n) return str;
  return ellipsis ? str.slice(0, Math.max(0, n - 1)) + '…' : str.slice(0, n);
}

function cutRawWs(s, n = 100) {
  return String(s || '').replace(/\s+/g, ' ').slice(0, n);
}

function baseName(f) {
  return f ? path.basename(String(f).replace(/[\\/]+$/, '')) : '';
}

function looksLikeToolFailure(r) {
  if (!r || typeof r !== 'object') return false;
  return Boolean(
    r.is_error === true ||
    r.isError === true ||
    r.success === false ||
    r.status === 'error' ||
    (typeof r.exit_code === 'number' && r.exit_code !== 0)
  );
}

// Safe file tail reader: always closes file descriptor even on short read / race truncation.
function readFileTail(file, maxBytes) {
  if (!file || !fs.existsSync(file)) return '';
  const st = fs.statSync(file);
  const len = Math.min(st.size, maxBytes);
  if (len <= 0) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len));
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// Non-throwing loopback JSON POST with hard timeout and response size cap.
function postLoopbackJson({
  port = Number(process.env.AME_PORT) || 3940,
  route,
  body,
  timeoutMs = 700,
  maxResponseBytes = 65536,
  parseJson = false,
}) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let timer = null;
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(val);
    };

    const payload = typeof body === 'string' ? body : JSON.stringify(body || {});
    timer = setTimeout(() => {
      if (req) { try { req.destroy(); } catch {} }
      done({ ok: false, statusCode: 0, data: null });
    }, Math.max(1, timeoutMs));
    if (timer.unref) timer.unref();

    req = http.request({
      host: '127.0.0.1',
      port,
      path: route,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      if (!parseJson) {
        res.resume();
        res.on('error', () => done({ ok: false, statusCode: res.statusCode || 0, data: null }));
        res.on('end', () => done({ ok: res.statusCode === 200, statusCode: res.statusCode || 0, data: null }));
        res.on('close', () => done({ ok: res.statusCode === 200, statusCode: res.statusCode || 0, data: null }));
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        raw += c;
        if (raw.length > maxResponseBytes) {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
          done({ ok: false, statusCode: res.statusCode || 0, data: null });
        }
      });
      res.on('error', () => done({ ok: false, statusCode: res.statusCode || 0, data: null }));
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw || '{}'); } catch {}
        done({ ok: res.statusCode === 200, statusCode: res.statusCode || 0, data: parsed });
      });
      res.on('close', () => done({ ok: false, statusCode: res.statusCode || 0, data: null }));
    });

    req.on('error', () => done({ ok: false, statusCode: 0, data: null }));
    req.end(payload);
  });
}

// Unified streaming stdin JSON hook runner:
// - Forces UTF-8 decoding (prevents multi-byte CJK split corruption across chunks)
// - Dispatches as soon as a complete JSON object arrives on stdin (does not hang when shell leaves stdin open)
// - Preserves original notification deadline while granting long-poll budget to /permission requests
function runJsonHook({
  initialTimeoutMs = 2000,
  notifyRequestBudgetMs = 700,
  permissionTimeoutMs = 110000,
  maxInputBytes = 2e6,
  fallbackOutput = {},
  formatOutput = (v) => (typeof v === 'string' ? v : JSON.stringify(v)),
  onPayload,
}) {
  const eventAt = Date.now();
  const deadline = eventAt + initialTimeoutMs;
  let finished = false;
  let handled = false;
  let guard = null;

  const finish = (outputVal = fallbackOutput) => {
    if (finished) return;
    finished = true;
    if (guard) clearTimeout(guard);
    const outStr = formatOutput(outputVal);
    process.stdout.write(outStr, () => process.exit(0));
  };

  guard = setTimeout(() => finish(fallbackOutput), initialTimeoutMs);
  if (guard.unref) guard.unref();

  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (handled || finished) return;
    raw += chunk;
    if (raw.length > maxInputBytes) return finish(fallbackOutput);
    consume(false);
  });
  process.stdin.on('error', () => finish(fallbackOutput));
  process.stdin.on('end', () => consume(true));

  function consume(ended) {
    if (handled || finished) return;
    const trimmed = raw.replace(/^\uFEFF/, '');
    if (!trimmed.trim()) {
      if (ended) finish(fallbackOutput);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (ended) finish(fallbackOutput);
      return;
    }
    handled = true;
    Promise.resolve(onPayload(parsed, {
      eventAt,
      deadline,
      notifyBudgetMs: () => Math.min(notifyRequestBudgetMs, deadline - Date.now()),
      setGuardTimeout: (ms, timeoutOut = fallbackOutput) => {
        if (guard) clearTimeout(guard);
        guard = setTimeout(() => finish(timeoutOut), Math.max(1, ms));
      },
      permissionTimeoutMs,
      finish,
    })).catch(() => finish(fallbackOutput));
  }
}

// L1 session briefs are on-demand via windose-memory MCP (memory_brief) by default to avoid context pollution.
// Opt in to startup injection only when AME_MEMORY_AUTO_BRIEF=1 is explicitly set (still skipped in minimal/worker mode).
function readL1BriefIfMain({ home = os.homedir(), cwd = '', projectId = '', env = process.env } = {}) {
  const e = env || process.env;
  if (e.AME_MEMORY_AUTO_BRIEF !== '1') return '';
  if (e.AME_MEMORY_MODE === 'minimal' || e.AME_MESH_WORKER === '1') return '';
  const memRoot = path.join(home, '.ametyping', 'memory');
  const briefsDir = path.join(memRoot, 'briefs');
  const safeRead = (f) => {
    try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; }
  };
  const parts = [];
  const globalText = safeRead(path.join(briefsDir, 'global.md'));
  if (globalText) parts.push(globalText);

  let pid = typeof projectId === 'string' ? projectId.trim() : '';
  if (!pid && cwd) {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(memRoot, 'state.json'), 'utf8'));
      const norm = (p) => path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
      const targetCwd = norm(cwd);
      for (const [k, files] of Object.entries(state.targets || {})) {
        if (k === 'global' || !Array.isArray(files)) continue;
        if (files.some((f) => norm(path.dirname(f)) === targetCwd)) { pid = k; break; }
      }
    } catch {}
  }
  if (pid && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(pid) && pid !== 'global') {
    const projText = safeRead(path.join(briefsDir, pid + '.md'));
    if (projText) parts.push(projText);
  }

  const combined = parts.join('\n\n').trim();
  if (!combined) return '';
  const buf = Buffer.from(combined, 'utf8');
  if (buf.length <= 16000) return combined;
  return buf.subarray(0, 16000).toString('utf8').replace(/\uFFFD+$/, '');
}

// Fast non-blocking mesh worker session backfill: when launched by mesh_spawn (AME_PROJECT_ID + AME_NODE_ID
// present in env), notify the local agent's mesh-bridge so the server binds node.sessionId immediately without
// relying on the pendingSpawns timeout window or MCP env passthrough.
function reportMeshNodeSession({ sessionId, cwd = '', timeoutMs = 250, env = process.env, home = os.homedir() } = {}) {
  const projectId = String(env.AME_PROJECT_ID || env.AME_MESH_PROJECT_ID || '').trim();
  const nodeId = String(env.AME_NODE_ID || env.AME_MESH_NODE_ID || '').trim();
  const sid = String(sessionId || '').trim();
  if (!projectId || !nodeId || !sid) return Promise.resolve(false);
  const meshPort = Number(env.AME_MESH_PORT || env.AME_MESH_BRIDGE_PORT) || 3941;
  let token = '';
  let port = meshPort;
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(home, '.ametyping', `mesh-token-${meshPort}`), 'utf8'));
    token = String(auth.token || '');
    if (Number(auth.port) > 0) port = Number(auth.port);
  } catch {
    return Promise.resolve(false);
  }
  if (!token) return Promise.resolve(false);
  const payload = JSON.stringify({
    op: 'bind_session',
    projectId,
    nodeId,
    sessionId: sid,
    callerCwd: String(cwd || ''),
  });
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      done(false);
    }, Math.max(50, timeoutMs));
    if (timer.unref) timer.unref();

    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/mesh/rpc',
      method: 'POST',
      headers: {
        'X-Ame-Mesh': token,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      res.resume();
      res.on('error', () => done(false));
      res.on('end', () => done(res.statusCode === 200));
      res.on('close', () => done(res.statusCode === 200));
    });
    req.on('error', () => done(false));
    req.end(payload);
  });
}

module.exports = {
  cut,
  cutRawWs,
  baseName,
  looksLikeToolFailure,
  readFileTail,
  postLoopbackJson,
  runJsonHook,
  readL1BriefIfMain,
  reportMeshNodeSession,
};
