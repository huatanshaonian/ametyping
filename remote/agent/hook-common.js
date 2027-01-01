'use strict';
// Shared runtime helpers for AmeTyping CLI lifecycle & permission hooks
// (agy-hook.js, codex-hook.js, kiro-hook.js, hook-relay.js, permission-hook.js).
// Pure Node built-ins only; included in Fleet agent bundles via remote/agent/.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {
  extractTerms,
  buildLexicalIndex,
  scoreDocLexical,
  passesOfflineLexicalGate,
  preprocessAmeMeshPrompt,
} = require('./memory-lexical');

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
  // Silent bypass for AmeTyping's own internal background sessions (e.g. read-only memory verification)
  if (process.env.AME_INTERNAL_SESSION === '1') {
    const outStr = formatOutput(fallbackOutput);
    process.stdout.write(outStr, () => process.exit(0));
    return;
  }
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
function reportMeshNodeSession({ sessionId, cwd = '', timeoutMs = 1200, env = process.env, home = os.homedir(), useCache = true } = {}) {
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

  const safeKey = `${port}_${projectId}_${nodeId}_${sid}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 140);
  const cacheFile = path.join(os.tmpdir(), `ame-mesh-bound-${safeKey}.ok`);
  if (useCache) {
    try {
      const st = fs.statSync(cacheFile);
      if (Date.now() - st.mtimeMs < 24 * 3600e3) return Promise.resolve(true);
    } catch {}
  }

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
      if (ok && useCache) {
        try { fs.writeFileSync(cacheFile, '1', 'utf8'); } catch {}
      }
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

// The pet telling the server how far a mesh worker window it launched got (window / ready / sent / claimed /
// failed), so a spawn timeout can say where it stuck. Same local mesh bridge as reportMeshNodeSession.
function reportMeshLaunchStage({ stage, detail = '', env = process.env, home = os.homedir(), timeoutMs = 3000 } = {}) {
  const projectId = String(env.AME_PROJECT_ID || '').trim();
  const nodeId = String(env.AME_NODE_ID || '').trim();
  if (!projectId || !nodeId || !stage) return Promise.resolve(false);
  const meshPort = Number(env.AME_MESH_PORT || env.AME_MESH_BRIDGE_PORT) || 3941;
  let token = '';
  let port = meshPort;
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(home, '.ametyping', `mesh-token-${meshPort}`), 'utf8'));
    token = String(auth.token || '');
    if (Number(auth.port) > 0) port = Number(auth.port);
  } catch { return Promise.resolve(false); }
  if (!token) return Promise.resolve(false);
  const payload = JSON.stringify({ op: 'launch_stage', projectId, nodeId, stage: String(stage), detail: String(detail || '').slice(0, 200) });
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mesh/rpc', method: 'POST', timeout: timeoutMs,
      headers: { 'X-Ame-Mesh': token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('timeout', () => { try { req.destroy(); } catch {} resolve(false); });
    req.on('error', () => resolve(false));
    req.end(payload);
  });
}

// Keyword / cwd-based on-demand project L1 brief push for UserPromptSubmit hooks.
// Runs locally (<2ms, zero model calls) and injects each project brief at most once per session.
function matchProjectBriefForPrompt({ prompt = '', sessionId = '', cwd = '', home = os.homedir(), env = process.env } = {}) {
  const e = env || process.env;
  if (e.AME_MEMORY_MODE === 'minimal' || e.AME_MESH_WORKER === '1') return '';
  const pre = preprocessAmeMeshPrompt(prompt);
  if (pre.skip) return '';
  const text = pre.text;
  if (!text) return '';

  const briefsDir = path.join(home, '.ametyping', 'memory', 'briefs');
  let index;
  try { index = JSON.parse(fs.readFileSync(path.join(briefsDir, 'index.json'), 'utf8')); } catch { return ''; }
  const projects = Array.isArray(index && index.projects) ? index.projects : [];
  if (!projects.length) return '';

  const normDir = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const matched = [];
  const addMatch = (p) => { if (p && p.id && !matched.some((x) => x.id === p.id)) matched.push(p); };

  // 1) Check if current cwd is inside a registered project directory (including subdirectories/worktrees)
  const normCwd = normDir(cwd);
  if (normCwd) {
    let best = null;
    for (const p of projects) {
      for (const d of p.dirs || []) {
        const nd = normDir(d);
        if (nd && (normCwd === nd || normCwd.startsWith(nd + '/'))) {
          if (!best || nd.length > best.len) best = { p, len: nd.length };
        }
      }
    }
    if (best) addMatch(best.p);
  }

  // 2) Scan user prompt for project keywords (handles sessions started in D:\ or Desktop)
  const textLow = text.toLowerCase();
  for (const p of projects) {
    if (matched.length >= 2) break;
    const kws = Array.isArray(p.keywords) ? p.keywords : [p.id];
    const hit = kws.some((kw) => {
      const k = String(kw || '').trim().toLowerCase();
      if (k.length < 2) return false;
      if (/^[a-z0-9_-]+$/.test(k)) {
        const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^a-z0-9_])${esc}(?:$|[^a-z0-9_])`, 'i').test(textLow);
      }
      return textLow.includes(k);
    });
    if (hit) addMatch(p);
  }
  if (!matched.length) return '';

  // 3) Per-session deduplication: inject each project brief at most once per session
  const sid = String(sessionId || '').trim();
  const stateFile = path.join(briefsDir, '.injected.json');
  let injected = {};
  if (sid) {
    try { injected = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch {}
    const now = Date.now();
    for (const k of Object.keys(injected)) {
      if (!injected[k] || now - (injected[k].ts || 0) > 86400e3) delete injected[k];
    }
  }
  const already = new Set(sid && injected[sid] && Array.isArray(injected[sid].ids) ? injected[sid].ids : []);
  const parts = [];
  const newlyInjected = [];
  for (const p of matched) {
    if (already.has(p.id)) continue;
    const file = path.join(briefsDir, `${p.id}.md`);
    let content = '';
    try { content = fs.readFileSync(file, 'utf8').trim(); } catch {}
    if (!content) continue;
    const buf = Buffer.from(content, 'utf8');
    const clipped = buf.length > 6000 ? buf.subarray(0, 6000).toString('utf8').replace(/\uFFFD+$/, '') : content;
    parts.push(`[Windose 项目 L1 态势简报 · ${p.name || p.id}（${p.id}）— 仅作参考，实测与当前源码永远优先]\n\n${clipped}`);
    newlyInjected.push(p.id);
  }
  if (!parts.length) return '';

  if (sid && newlyInjected.length) {
    injected[sid] = { ts: Date.now(), ids: [...already, ...newlyInjected] };
    try {
      const tmp = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(injected), 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch {}
  }
  return parts.join('\n\n---\n\n');
}

const HOOK_TRIVIAL_RE = /^(?:可以|好的?|行|嗯|继续|收到|同意|明白|没问题|按你说的做|就这样|ok|okay|yes|yep|go ahead|continue|proceed|lgtm|commit|push)(?:[，,。.！!？?\s]*(?:继续|去做|执行|提交|看看|吧|就行|即可|谢谢)*)$/i;
const HOOK_GENERIC_CMD_RE = /^(?:跑一下(?:单测|单元测试|测试)(?:看看(?:过没过)?)?|看一?下\s*git\s*(?:status|diff|log)|git\s+(?:status|diff|log)\b[^|;&]*|列一下当前目录[^|;&]*|先提交一下代码)$/i;

function cleanHookPrompt(raw) {
  let s = String(raw || '');
  const ur = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  if (ur) s = ur[1];
  return s
    .replace(/<(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isTrivialHookPrompt(cleaned) {
  const s = String(cleaned || '').trim();
  if (s.length < 6) return true;
  if (/^\/[a-z][\w-]*(?:\s|$)/i.test(s) && s.length < 32) return true;
  return HOOK_TRIVIAL_RE.test(s) || HOOK_GENERIC_CMD_RE.test(s);
}

function combineAdditionalContext(...blocks) {
  return blocks.map((b) => String(b || '').trim()).filter(Boolean).join('\n\n---\n\n');
}

// Local disk mirror fallback (~3ms) when the computer is offline / disconnected from NAS.
// Reads ~/.ametyping/memory/exports/*/manifest.json + <id>.md written by memory-sync.js.
function localPrefetchFromExports({ cleaned, cwd = '', excludeIds = [], home = os.homedir() } = {}) {
  const memDir = path.join(home, '.ametyping', 'memory');
  const exportsRoot = path.join(memDir, 'exports');
  let targetDirs;
  try {
    if (!fs.existsSync(exportsRoot)) return [];
    targetDirs = fs.readdirSync(exportsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  if (!targetDirs.length) return [];

  // Resolve active project from ~/.ametyping/memory/briefs/index.json or cwd path segment
  const normDir = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const nc = normDir(cwd);
  let activeProj = '';
  const projKeywords = new Map();
  try {
    const idx = JSON.parse(fs.readFileSync(path.join(memDir, 'briefs', 'index.json'), 'utf8'));
    let best = null;
    for (const p of idx?.projects || []) {
      if (p?.id && Array.isArray(p.keywords)) projKeywords.set(String(p.id).toLowerCase(), p.keywords);
      for (const d of p.dirs || []) {
        const nd = normDir(d);
        if (nd && nc && (nc === nd || nc.startsWith(nd + '/'))) {
          if (!best || nd.length > best.len) best = { id: p.id, len: nd.length };
        }
      }
    }
    if (best) activeProj = best.id;
  } catch {}
  if (!activeProj && nc) {
    for (const t of targetDirs) {
      if (t !== 'global' && t.length >= 3 && (nc.endsWith('/' + t.toLowerCase()) || nc.includes('/' + t.toLowerCase() + '/'))) {
        activeProj = t;
        break;
      }
    }
  }

  const mentionsLocalProject = (tLow, text) => {
    if (text.includes(tLow)) return true;
    if (!activeProj) {
      if (tLow === 'latex' && /main\.tex|refs\.bib|xelatex|bibtex|pdftoppm/.test(text)) return true;
      if (tLow === 'rcs-optimization' && /(?:气动|电磁|隐身|rcs).*优化.*(?:动图|动画|dashboard)|压力云图/.test(text)) return true;
    }
    return false;
  };

  const excludeSet = new Set((excludeIds || []).map((x) => String(x || '').toLowerCase()).filter(Boolean));
  const textLow = String(cleaned || '').toLowerCase();
  const rows = [];
  const seenIds = new Set();

  for (const tName of targetDirs) {
    if (tName !== 'global' && tName !== activeProj && !mentionsLocalProject(tName.toLowerCase(), textLow)) continue;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(exportsRoot, tName, 'manifest.json'), 'utf8'));
    } catch {
      continue;
    }
    for (const it of manifest?.items || []) {
      if (!it || !it.id || seenIds.has(it.id)) continue;
      const idLow = String(it.id).toLowerCase();
      if (excludeSet.has(idLow) || excludeSet.has(idLow.slice(0, 8))) continue;
      // Local exports/<target> only stores global, this machine's own items, and that project's items;
      // any tier==='rule' inside global or activeProj is ALREADY statically loaded in CLAUDE.md/AGENTS.md!
      const isAlreadyStaticRule = (it.tier || 'rule') === 'rule' && (tName === 'global' || tName === activeProj);
      if (isAlreadyStaticRule) continue;

      let md = '';
      try { md = fs.readFileSync(path.join(exportsRoot, tName, it.id + '.md'), 'utf8'); } catch { continue; }
      // Strip leading "# Title\n\n" added by memory-sync.js
      const body = md.replace(/^#[^\n]*\n+/, '').trim();
      if (!body) continue;
      seenIds.add(it.id);
      rows.push({ ...it, body });
    }
  }
  if (!rows.length) return [];

  const { docs, idfOf } = buildLexicalIndex(rows, (m) => m.body);
  const qTerms = [...extractTerms(cleaned)].filter((t) => idfOf(t) > 0);
  if (!qTerms.length) return [];

  const scored = docs.map((d) => {
    const lex = scoreDocLexical(qTerms, d, idfOf);
    let finalScore = lex.lexNorm;
    if (d.m.suspect === 1) finalScore *= 0.45;
    return {
      doc: d,
      titleMatchCount: lex.titleMatchCount,
      bodyMatchCount: lex.bodyMatchCount,
      synHits: lex.synHits,
      finalScore: Number(finalScore.toFixed(4)),
    };
  }).sort((a, b) => b.finalScore - a.finalScore || (b.doc.m.updated || 0) - (a.doc.m.updated || 0));

  const top1 = scored[0] ? scored[0].finalScore : 0;
  const bgStart = scored.length >= 40 ? 20 : 10;
  const bg = scored.slice(bgStart, Math.min(scored.length, bgStart + 80));
  const bgMean = bg.length ? bg.reduce((s, x) => s + x.finalScore, 0) / bg.length : 0;
  const bgStd = bg.length
    ? Math.max(0.035, Math.sqrt(bg.reduce((s, x) => s + (x.finalScore - bgMean) ** 2, 0) / bg.length))
    : 0.05;
  const passed = scored.filter((x) => passesOfflineLexicalGate(x, top1, bgMean, bgStd, scored.length));

  const out = [];
  let usedBytes = 0;
  for (const c of passed) {
    if (out.length >= 3) break;
    if (out.length > 0 && usedBytes + c.doc.bytes > 4500) continue;
    let body = c.doc.cleanBody;
    if (Buffer.byteLength(body, 'utf8') > 4500) {
      body = Buffer.from(body, 'utf8').subarray(0, 4460).toString('utf8').replace(/\uFFFD+$/, '') + '…';
    }
    usedBytes += Buffer.byteLength(body, 'utf8');
    out.push({
      id: c.doc.m.id,
      shortId: c.doc.shortId,
      scope: c.doc.m.scope || 'global',
      owner: c.doc.m.owner || '',
      name: c.doc.m.name,
      body,
      ...(c.doc.m.suspect === 1 ? { warning: '⚠️ 疑似过时/有误：' + (c.doc.m.suspect_reason || '待核实') } : {}),
    });
  }
  return out;
}

function recordAndFormatPrefetched({ items, sid, already, memDir, stateFile, offlineLocal = false }) {
  if (!Array.isArray(items) || !items.length) return '';
  if (sid) {
    try {
      fs.mkdirSync(memDir, { recursive: true });
      let fresh = {};
      try { fresh = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch {}
      const now = Date.now();
      const keys = Object.keys(fresh).filter((k) => fresh[k] && now - (fresh[k].ts || 0) <= 86400e3);
      if (keys.length > 200) {
        keys.sort((a, b) => (fresh[b].ts || 0) - (fresh[a].ts || 0));
        for (const drop of keys.slice(200)) delete fresh[drop];
      }
      const prevIds = new Set(fresh[sid] && Array.isArray(fresh[sid].ids) ? fresh[sid].ids : already);
      for (const it of items) if (it && it.id) prevIds.add(it.id);
      fresh[sid] = { ts: now, ids: [...prevIds] };
      const tmp = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(fresh), 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch {}
  }

  const scopeLabel = (it) => {
    if (it.scope === 'project' && it.owner) return `项目:${it.owner}`;
    if (it.scope === 'machine' && it.owner) return `机器:${it.owner}`;
    return '共享全局';
  };
  const blocks = items.map((it) => {
    const sid8 = String(it.shortId || String(it.id || '').slice(0, 8));
    const warn = it.warning ? `\n> ${it.warning}\n` : '';
    return `### [${sid8}] ${it.name}（${scopeLabel(it)}）${warn}\n${String(it.body || '').trim()}`;
  });
  const modeNote = offlineLocal ? '本地离线镜像匹配' : '按当前话题自动匹配';
  const header = `[Windose 按需预取记忆（共 ${items.length} 条，${modeNote}）— 当前源码与实测永远优先；若发现过时请调 memory_flag]`;
  return `${header}\n\n${blocks.join('\n\n')}`;
}

// Topic-triggered L2 memory auto-prefetch for UserPromptSubmit hooks:
// - ~30ms on LAN, up to 1800ms budget for external Tailscale / DERP links;
// - Automatically falls back to local ~/.ametyping/memory/exports/ mirror (~3ms) when NAS/agent is offline;
// - Deduplicates injected memory IDs per session for 24h and never blocks user input.
function prefetchMemoriesForPrompt({
  prompt = '',
  sessionId = '',
  cwd = '',
  client = 'hook',
  timeoutMs = 1800,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const e = env || process.env;
  if (e.AME_INTERNAL_SESSION === '1' || e.AME_MEMORY_MODE === 'minimal' || e.AME_MEMORY_PREFETCH === '0') {
    return Promise.resolve('');
  }
  const pre = preprocessAmeMeshPrompt(prompt);
  if (pre.skip) return Promise.resolve('');
  const cleaned = pre.text;
  if (isTrivialHookPrompt(cleaned)) return Promise.resolve('');

  const sid = String(sessionId || '').trim();
  const memDir = path.join(home, '.ametyping', 'memory');
  const stateFile = path.join(memDir, '.prefetched.json');
  let state = {};
  if (sid) {
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch {}
    const now = Date.now();
    for (const k of Object.keys(state)) {
      if (!state[k] || now - (state[k].ts || 0) > 86400e3) delete state[k];
    }
  }
  const already = sid && state[sid] && Array.isArray(state[sid].ids) ? state[sid].ids : [];

  const runLocalFallback = () => {
    const localItems = localPrefetchFromExports({ cleaned, cwd, excludeIds: already, home });
    return recordAndFormatPrefetched({ items: localItems, sid, already, memDir, stateFile, offlineLocal: true });
  };

  const meshPort = Number(e.AME_MESH_PORT || e.AME_MESH_BRIDGE_PORT) || 3941;
  let token = '';
  let port = meshPort;
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(home, '.ametyping', `mesh-token-${meshPort}`), 'utf8'));
    token = String(auth.token || '');
    if (Number(auth.port) > 0) port = Number(auth.port);
  } catch {
    return Promise.resolve(runLocalFallback());
  }
  if (!token) return Promise.resolve(runLocalFallback());

  const payload = JSON.stringify({
    service: 'memory',
    client: String(client || 'hook').slice(0, 40),
    op: 'prefetch',
    args: {
      query: cleaned.slice(0, 4000),
      cwd: String(cwd || '').slice(0, 500),
      sessionId: sid.slice(0, 140),
      excludeIds: already.slice(0, 80),
      caller: {
        ...(e.AME_PROJECT_ID || e.AME_MESH_PROJECT_ID ? { projectId: String(e.AME_PROJECT_ID || e.AME_MESH_PROJECT_ID).slice(0, 120) } : {}),
        ...(sid ? { sessionId: sid.slice(0, 120) } : {}),
        ...(cwd ? { cwd: String(cwd).slice(0, 500) } : {}),
      },
    },
  });

  const budget = Math.max(80, Math.min(3000, Number(timeoutMs) || 1800));
  return new Promise((resolve) => {
    let settled = false;
    const done = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text || '');
    };
    const fallback = () => done(runLocalFallback());
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      fallback();
    }, budget);
    if (timer.unref) timer.unref();

    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/mcp/call',
      method: 'POST',
      headers: {
        'X-Ame-Mesh': token,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        raw += c;
        if (raw.length > 131072) {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
          done('');
        }
      });
      res.on('error', () => fallback());
      res.on('end', () => {
        if (res.statusCode !== 200) return fallback();
        let parsed = null;
        try { parsed = JSON.parse(raw || '{}'); } catch { return fallback(); }
        // If local agent is disconnected from NAS (ok: false), fall back to local disk mirror immediately!
        if (!parsed || parsed.ok !== true || !parsed.result) return fallback();
        const items = Array.isArray(parsed.result.items) ? parsed.result.items : [];
        if (!items.length) return done('');
        done(recordAndFormatPrefetched({ items, sid, already, memDir, stateFile, offlineLocal: false }));
      });
    });
    req.on('error', () => fallback());
    req.end(payload);
  });
}

const { parseMeshToolOp, extractToolHint } = require('./caller-identity');

function reportMeshToolHint({ sessionId, toolName, input, cwd = '', env = process.env, home = os.homedir(), timeoutMs = 350 } = {}) {
  const sid = String(sessionId || '').trim();
  const op = parseMeshToolOp(toolName);
  if (!sid || !op) return Promise.resolve(false);
  const meshPort = Number((env && (env.AME_MESH_PORT || env.AME_MESH_BRIDGE_PORT)) || 3941) || 3941;
  let token = '';
  let port = meshPort;
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(home, '.ametyping', `mesh-token-${meshPort}`), 'utf8'));
    token = String(auth.token || '');
    if (Number(auth.port) > 0) port = Number(auth.port);
  } catch { return Promise.resolve(false); }
  if (!token) return Promise.resolve(false);
  const payload = JSON.stringify({
    sessionId: sid,
    op,
    cwd: String(cwd || '').slice(0, 500),
    hint: extractToolHint(op, input),
    ts: Date.now(),
  });
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (!done) { done = true; clearTimeout(timer); resolve(ok); } };
    const timer = setTimeout(() => { try { req.destroy(); } catch {} finish(false); }, Math.max(50, timeoutMs));
    if (timer.unref) timer.unref();
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/mesh/tool-hint',
      method: 'POST',
      headers: {
        'X-Ame-Mesh': token,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      res.resume();
      res.on('error', () => finish(false));
      res.on('end', () => finish(res.statusCode === 200));
    });
    req.on('error', () => finish(false));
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
  reportMeshLaunchStage,
  reportMeshToolHint,
  matchProjectBriefForPrompt,
  cleanHookPrompt,
  isTrivialHookPrompt,
  combineAdditionalContext,
  localPrefetchFromExports,
  prefetchMemoriesForPrompt,
};
