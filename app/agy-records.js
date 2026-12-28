// Antigravity (agy) session transcripts (<root>/brain/<id>/.system_generated/logs/transcript.jsonl)
// as slim records for AmeTyping pet and remote dashboard.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { fileURLToPath } = require('url');
const { aiOf } = require('./ai-providers');
const { parseArgs, cleanUserRequest, describeTool } = require('../agy-hook');

let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {}

const short = (s, n = 80) => {
  const str = String(s || '').replace(/\s+/g, ' ').trim();
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
};
const INTERNAL_VERIFY_RE = /^\s*你是只读的「记忆核查员」/;

function agyRoots(home = os.homedir()) {
  const h = home || os.homedir();
  const candidates = [
    process.env.AGY_HOME,
    h && fs.existsSync(path.join(h, 'brain')) ? h : null,
    h && path.join(h, '.gemini', 'antigravity-cli'),
    h && path.join(h, '.gemini', 'antigravity'),
    h && path.join(h, '.gemini', 'antigravity-ide'),
  ].filter(Boolean);
  const seen = new Set();
  const roots = [];
  for (const c of candidates) {
    const norm = path.resolve(c);
    if (!seen.has(norm) && fs.existsSync(norm)) {
      seen.add(norm);
      roots.push(norm);
    }
  }
  return roots;
}

function idOfFile(file) {
  const m = /[\\/]brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/i.exec(file);
  return m ? m[1] : null;
}

function rootOfFile(file) {
  const m = /^(.*?)[\\/]brain[\\/][^\\/]+[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/i.exec(file);
  return m ? m[1] : null;
}

function allFiles(home) {
  const roots = agyRoots(home);
  const byId = new Map();
  for (const root of roots) {
    const brainDir = path.join(root, 'brain');
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const file = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const prev = byId.get(ent.name);
      if (!prev || st.mtimeMs > prev.mtimeMs) {
        byId.set(ent.name, { file, mtimeMs: st.mtimeMs });
      }
    }
  }
  return Array.from(byId.values()).map((x) => x.file);
}

function recentFiles(maxAgeMs, now = Date.now(), home) {
  const roots = agyRoots(home);
  const byId = new Map();
  for (const root of roots) {
    const brainDir = path.join(root, 'brain');
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const file = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (now - st.mtimeMs <= maxAgeMs) {
        const prev = byId.get(ent.name);
        if (!prev || st.mtimeMs > prev.mtime) {
          byId.set(ent.name, { file, mtime: st.mtimeMs, id: ent.name });
        }
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) => b.mtime - a.mtime);
}

function fileOf(id, home) {
  const rawId = String(id || '').replace(/^agy:/, '');
  if (!rawId) return null;
  const roots = agyRoots(home);
  let best = null, bestMtime = -1;
  for (const root of roots) {
    const file = path.join(root, 'brain', rawId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs;
        best = file;
      }
    } catch {}
  }
  return best;
}

function fileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      let s = uri.replace(/^file:\/\//, '');
      try { s = decodeURIComponent(s); } catch {}
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(s)) {
        s = s.slice(1);
      }
      return path.normalize(s);
    }
  }
  return uri;
}

const dbCache = new Map();
const DB_QUERY_SQL = 'SELECT conversation_id, title, workspace_uris, status, parent_conversation_id, agent_name, last_modified_time FROM conversation_summaries';
const EXTERNAL_DB_SCRIPT = `
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.AME_AGY_DB, { readOnly: true });
  try {
    const rows = db.prepare(${JSON.stringify(DB_QUERY_SQL)}).all();
    process.stdout.write(JSON.stringify(rows));
  } finally {
    db.close();
  }
`;

function dbSignature(dbFile) {
  let st;
  try { st = fs.statSync(dbFile); } catch { return ''; }
  let walMtime = 0, walSize = 0;
  try {
    const wst = fs.statSync(dbFile + '-wal');
    walMtime = wst.mtimeMs;
    walSize = wst.size;
  } catch {}
  return `${st.mtimeMs}:${st.size}:${walMtime}:${walSize}`;
}

function parseSummaryRows(list) {
  const rows = new Map();
  for (const row of list || []) {
    if (!row || !row.conversation_id) continue;
    let cwd = '';
    if (row.workspace_uris) {
      try {
        const uris = JSON.parse(row.workspace_uris);
        if (Array.isArray(uris) && uris[0]) cwd = fileUriToPath(uris[0]);
      } catch {}
    }
    rows.set(row.conversation_id, {
      title: row.title || '',
      cwd: cwd || '',
      status: row.status || '',
      parentConversationId: row.parent_conversation_id || '',
      agentName: row.agent_name || '',
      lastModifiedTime: row.last_modified_time || '',
    });
  }
  return rows;
}

function readSummaryRowsExternal(dbFile) {
  try {
    const raw = execFileSync('node', ['-e', EXTERNAL_DB_SCRIPT], {
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, AME_AGY_DB: dbFile },
    });
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function summaryFromDb(root, id) {
  if (!root || !id) return null;
  const dbFile = path.join(root, 'conversation_summaries.db');
  const sig = dbSignature(dbFile);
  if (!sig) return null;
  let cached = dbCache.get(root);
  if (cached && cached.sig === sig) {
    return cached.rows.get(id) || null;
  }
  // Avoid spawning external node repeatedly if it recently failed on the same DB signature
  if (cached && cached.failedSig === sig && Date.now() - cached.failedAt < 15000) {
    return cached.rows ? (cached.rows.get(id) || null) : null;
  }

  let list = null;
  if (sqlite && sqlite.DatabaseSync) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
      list = db.prepare(DB_QUERY_SQL).all();
    } catch {
      list = null;
    } finally {
      if (db) { try { db.close(); } catch {} }
    }
  } else {
    list = readSummaryRowsExternal(dbFile);
  }

  if (list) {
    cached = { sig, rows: parseSummaryRows(list) };
    dbCache.set(root, cached);
    return cached.rows.get(id) || null;
  }
  dbCache.set(root, {
    sig: cached ? cached.sig : '',
    rows: cached ? cached.rows : new Map(),
    failedSig: sig,
    failedAt: Date.now(),
  });
  return cached && cached.rows ? (cached.rows.get(id) || null) : null;
}

const historyCache = new Map();
function historyMeta(root, id) {
  if (!root || !id) return null;
  const file = path.join(root, 'history.jsonl');
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  let cached = historyCache.get(root);
  if (!cached || cached.mtime !== st.mtimeMs) {
    const map = new Map();
    try {
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry && entry.conversationId) {
            const prev = map.get(entry.conversationId);
            const disp = typeof entry.display === 'string' ? entry.display.trim() : '';
            const ws = typeof entry.workspace === 'string' ? entry.workspace : '';
            if (!prev) {
              map.set(entry.conversationId, { cwd: ws, title: disp });
            } else {
              // Keep the first user message as fallback title instead of overwriting with later short replies.
              if (!prev.title && disp) prev.title = disp;
              if (ws) prev.cwd = ws;
            }
          }
        } catch {}
      }
    } catch {}
    cached = { mtime: st.mtimeMs, entries: map };
    historyCache.set(root, cached);
  }
  return cached.entries.get(id) || null;
}

const subagentIndexCache = new Map(); // root -> { builtAt, byChild: Map<childId, { parent, role, cwd }> }
const SUBAGENT_CACHE_TTL_MS = 5000;

function subagentDescriptor(root, id) {
  if (!root || !id) return null;
  const now = Date.now();
  let cached = subagentIndexCache.get(root);
  if (!cached || now - cached.builtAt > SUBAGENT_CACHE_TTL_MS) {
    const brainDir = path.join(root, 'brain');
    const byChild = new Map();
    let entries = [];
    try { entries = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { return null; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const subDir = path.join(brainDir, ent.name, '.system_generated', 'subagents');
      let files;
      try { files = fs.readdirSync(subDir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const childId = f.slice(0, -5);
        if (!childId || childId === ent.name) continue;
        try {
          const data = JSON.parse(fs.readFileSync(path.join(subDir, f), 'utf8'));
          const desc = data.subagentDescriptor || {};
          const cwd = Array.isArray(data.workspaceUris) && data.workspaceUris[0] ? fileUriToPath(data.workspaceUris[0]) : '';
          byChild.set(childId, {
            parent: ent.name,
            role: desc.role || desc.typeName || 'subagent',
            cwd,
          });
        } catch {}
      }
    }
    cached = { builtAt: now, byChild };
    subagentIndexCache.set(root, cached);
  }
  return cached.byChild.get(id) || null;
}

function providerOfModel(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (/claude|sonnet|opus|haiku/.test(m)) return 'anthropic';
  if (/gpt|o[134]-|openai/.test(m)) return 'openai';
  if (/deepseek/.test(m)) return 'deepseek';
  return 'google';
}

const AGY_SLUG_RE = /^[a-z0-9][a-z0-9._/-]{0,119}$/;
const AGY_EXACT_LABELS = {
  'orchestrator (neon)': 'gemini-pro-orchestrator-neon',
  'orchestrator (carbon)': 'gemini-pro-orchestrator',
};

const AGY_DISPLAY_LABEL_RE = /^(?:gemini|claude|orchestrator|gpt)\b[A-Za-z0-9 ._()+-]{0,100}$/i;

// Map an AGY human-readable display label (e.g. "Gemini Carbon (Medium)", "Claude Opus 5.5 (High)",
// "Orchestrator (Neon)") or an existing CLI slug to the exact `agy --model <slug>` identifier.
function agyDisplayToSlug(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s || /^none$/i.test(s)) return '';
  if (AGY_SLUG_RE.test(s)) return s;
  if (!AGY_DISPLAY_LABEL_RE.test(s)) return '';
  const low = s.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(AGY_EXACT_LABELS, low)) return AGY_EXACT_LABELS[low];

  // Extract trailing "(High)" / "(XHigh)" / "(Medium)" / "(Low)" effort tag if present
  let base = low;
  let effort = '';
  const efMatch = /^(.*?)\s*\((none|low|medium|high|xhigh|max)\)\s*$/i.exec(base);
  if (efMatch) {
    base = efMatch[1].trim();
    effort = efMatch[2].toLowerCase();
  }

  // "Gemini [4] Neon|Carbon|Hydrogen" -> "gemini-4-<tier>[-<effort>]"
  const gem4 = /^gemini(?:\s+4)?\s+(neon|carbon|hydrogen)$/.exec(base);
  if (gem4) return `gemini-4-${gem4[1]}${effort ? '-' + effort : ''}`;

  // "Gemini Helium" -> "gemini-helium[-<effort>]"
  if (base === 'gemini helium') return `gemini-helium${effort ? '-' + effort : ''}`;

  // "Claude Opus|Sonnet|Haiku 5.5" -> "claude-opus-5-5[-<effort>]"
  const claudeM = /^claude\s+(opus|sonnet|haiku)(?:\s+([0-9]+(?:\.[0-9]+)*))?$/.exec(base);
  if (claudeM) {
    const ver = claudeM[2] ? '-' + claudeM[2].replace(/\./g, '-') : '';
    return `claude-${claudeM[1]}${ver}${effort ? '-' + effort : ''}`;
  }

  // Generic safe fallback for future AGY display labels (e.g. "Gemini 5 Foo (High)" -> "gemini-5-foo-high")
  const slugBase = base.replace(/\./g, '-').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slugBase) return '';
  const candidate = `${slugBase}${effort ? '-' + effort : ''}`;
  return AGY_SLUG_RE.test(candidate) ? candidate : '';
}

const metaCache = new Map();
// The model the conversation runs on now:
// - PLANNER_RESPONSE steps carry `"model": "<cli-slug>"` (e.g. "gemini-4-carbon-medium");
// - USER_INPUT steps carry `<USER_SETTINGS_CHANGE> ... changed setting Model Selection from X to Y. No need...`
//   whenever the user switches `/model` (even before the next turn runs).
// Walk head then tail in chronological order so whichever happened last in the session wins.
const SELECTION_RE = /changed setting `Model Selection` from [\s\S]{0,120}? to ([\s\S]{1,120}?)\.(?:\s|\\[rn])+No need/g;
const PLANNER_MODEL_RE = /"type"\s*:\s*"PLANNER_RESPONSE"[\s\S]*?"model"\s*:\s*"([A-Za-z0-9._/-]{1,120})"/;
const PLANNER_MODEL_REV_RE = /"model"\s*:\s*"([A-Za-z0-9._/-]{1,120})"[\s\S]*?"type"\s*:\s*"PLANNER_RESPONSE"/;

function scanTranscriptModels(file, size, head) {
  let displayModel = '';
  let cliModel = '';
  const modM = /\bModel:\s*([^\s\r\n"\\]+)/i.exec(head);
  if (modM) {
    displayModel = modM[1].trim();
    cliModel = agyDisplayToSlug(displayModel) || (AGY_SLUG_RE.test(displayModel) ? displayModel : '');
  }
  const scanChunk = (text, skipFirstLine = false) => {
    if (!text) return;
    const lines = text.split('\n');
    const startIdx = skipFirstLine && lines.length > 1 ? 1 : 0;
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      if (line.includes('PLANNER_RESPONSE') && line.includes('"model"')) {
        const pm = PLANNER_MODEL_RE.exec(line) || PLANNER_MODEL_REV_RE.exec(line);
        if (pm && pm[1]) {
          cliModel = pm[1].trim();
          displayModel = cliModel;
        }
      }
      if (line.includes('Model Selection') && /"type"\s*:\s*"USER_INPUT"/.test(line)) {
        let m;
        SELECTION_RE.lastIndex = 0;
        let picked = '';
        while ((m = SELECTION_RE.exec(line))) picked = m[1];
        picked = picked.replace(/\\[rnt]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (picked && !/^none$/i.test(picked)) {
          displayModel = picked;
          const mapped = agyDisplayToSlug(picked);
          if (mapped) cliModel = mapped;
        }
      }
    }
  };
  scanChunk(head, false);
  if (size > 131072) {
    try {
      const fd = fs.openSync(file, 'r');
      const len = Math.min(524288, size - 131072), buf = Buffer.alloc(len);
      const offset = size - len;
      try { fs.readSync(fd, buf, 0, len, offset); } finally { fs.closeSync(fd); }
      scanChunk(buf.toString('utf8'), offset > 131072);
    } catch {}
  }
  const resolvedCli = cliModel || agyDisplayToSlug(displayModel);
  return { modelName: resolvedCli || displayModel, cliModel: resolvedCli };
}

function metadataOf(file, home) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = metaCache.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit.meta;

  const id = idOfFile(file);
  if (!id) return null;
  const root = rootOfFile(file) || (agyRoots(home)[0] || '');

  const db = summaryFromDb(root, id);
  const hist = historyMeta(root, id);
  const subDesc = subagentDescriptor(root, id);

  let fileTitle = '', fileCwd = '', modelName = '', cliModel = '';
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(131072);
    let n = 0;
    try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    const head = buf.toString('utf8', 0, n);
    const reqM = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(head);
    if (reqM) fileTitle = reqM[1].replace(/\\[rnt]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    const scanned = scanTranscriptModels(file, st.size, head);
    modelName = scanned.modelName;
    cliModel = scanned.cliModel;
    const cwdM = /Active Workspaces:\r?\n-\s*([^\r\n]+)/.exec(head);
    if (cwdM) fileCwd = cwdM[1].trim();
  } catch {}

  const parent = (db && db.parentConversationId) || (subDesc && subDesc.parent) || null;
  const agentName = (db && db.agentName) || (subDesc && subDesc.role) || null;
  const title = (db && db.title) || (hist && hist.title) || fileTitle || null;
  const cwd = (db && db.cwd) || (hist && hist.cwd) || (subDesc && subDesc.cwd) || fileCwd || null;
  const modelObj = modelName ? { providerID: providerOfModel(modelName), id: modelName } : null;
  const internal = Boolean(
    INTERNAL_VERIFY_RE.test(fileTitle || '')
    || INTERNAL_VERIFY_RE.test((hist && hist.title) || '')
    || INTERNAL_VERIFY_RE.test((db && db.title) || '')
  );

  const meta = {
    id,
    cwd: cwd || null,
    title: title || null,
    model: modelObj || null,
    cliModel: cliModel || null,
    ai: aiOf(modelObj),
    sub: Boolean(parent),
    parent: parent || null,
    agentName: agentName || null,
    ...(internal ? { internal: true } : {}),
  };

  metaCache.set(file, { mtime: st.mtimeMs, meta });
  if (metaCache.size > 500) metaCache.delete(metaCache.keys().next().value);
  return meta;
}

function metaOf(file, home) {
  const m = metadataOf(file, home);
  if (!m) return null;
  return {
    id: m.id,
    cwd: m.cwd,
    title: m.title,
    model: m.model,
    ...(m.cliModel ? { cliModel: m.cliModel } : {}),
    ai: m.ai,
    sub: m.sub,
    parent: m.parent,
    agentName: m.agentName,
    ...(m.internal ? { internal: true } : {}),
  };
}

function resumeModelOf(fileOrId, home) {
  if (!fileOrId) return '';
  const isPath = /[\\/]/.test(String(fileOrId)) || String(fileOrId).endsWith('.jsonl');
  const file = isPath ? String(fileOrId) : fileOf(fileOrId, home);
  if (!file) return '';
  const m = metadataOf(file, home);
  if (m) return m.cliModel || (m.model && agyDisplayToSlug(m.model.id)) || '';
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(st.size, 131072));
    let n = 0;
    try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    return scanTranscriptModels(file, st.size, buf.toString('utf8', 0, n)).cliModel || '';
  } catch {
    return '';
  }
}

function titleOf(id, home) {
  const rawId = String(id || '').replace(/^agy:/, '');
  if (!rawId) return null;
  const file = fileOf(rawId, home);
  const root = file ? rootOfFile(file) : (agyRoots(home)[0] || '');

  if (root) {
    const db = summaryFromDb(root, rawId);
    if (db && db.title) return short(db.title, 80);
    const hist = historyMeta(root, rawId);
    if (hist && hist.title) return short(hist.title, 80);
  }

  if (file) {
    try {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(65536);
      let n = 0;
      try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
      const head = buf.toString('utf8', 0, n);
      const reqM = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(head);
      if (reqM) return short(reqM[1].replace(/\\[rnt]/g, ' '), 80);
    } catch {}
  }

  return null;
}

function toolExtra(name, args = {}) {
  const n = String(name || '');
  const a = args || {};
  if (n === 'run_command' || n === 'Bash') {
    const cmd = a.CommandLine || a.command || '';
    return cmd ? { op: 'cmd', cmd: String(cmd).slice(0, 600) } : undefined;
  }
  if (n === 'write_file' || n === 'write_to_file' || n === 'Write') {
    const p = a.Path || a.TargetFile || a.file_path || '';
    return p ? { op: 'write', p: [String(p)].slice(0, 50) } : undefined;
  }
  if (n === 'edit_file' || n === 'replace_file_content' || n === 'multi_replace_file_content' || n === 'Edit') {
    const p = a.Path || a.TargetFile || a.file_path || '';
    return p ? { op: 'edit', p: [String(p)].slice(0, 50) } : undefined;
  }
  if (n === 'read_file' || n === 'view_file' || n === 'view_file_outline' || n === 'view_code_item' || n === 'Read') {
    const p = a.Path || a.AbsolutePath || a.FilePath || a.file_path || '';
    return p ? { op: 'read', p: [String(p)].slice(0, 50) } : undefined;
  }
  return undefined;
}

function contextWindowOf(model, reportedWin = 0) {
  const win = Number(reportedWin) || 0;
  if (win >= 16000) return win;
  const id = String((model && (model.id || model.name)) || model || '').toLowerCase();
  if (!id) return 1000000;
  if (/1m|1000k|gemini|neon|carbon|helium|hydrogen|orchestrator/.test(id)) return 1000000;
  if (/gpt-[56]|codex/.test(id)) return 272000;
  if (/deepseek/.test(id)) return 128000;
  if (/claude|opus|sonnet|haiku/.test(id)) return 200000;
  return 1000000;
}

function recordsOf(o, st) {
  const out = [];
  if (!o || typeof o !== 'object') return out;

  const uid = o.uuid || (o.step_index != null ? 'step-' + o.step_index : (o.stepIdx != null ? 'step-' + o.stepIdx : undefined));
  const rawTs = o.timestamp || o.created_at || o.createdAt;
  if (!Object.isFrozen(o)) {
    o.uuid = uid;
    o.timestamp = rawTs;
  }
  const parsedT = rawTs ? Date.parse(rawTs) : NaN;
  const t = Number.isFinite(parsedT) ? parsedT : Date.now();

  if (o.type === 'USER_INPUT') {
    const raw = o.content || '';
    if (/<(?:EPHEMERAL_MESSAGE|TASK_NOTIFICATION)>/i.test(raw) && !/<USER_REQUEST>/i.test(raw)) {
      return out;
    }
    const text = cleanUserRequest(raw);
    if (text) {
      out.push({ role: 'user', text, t });
    }
    return out;
  }

  if (o.type === 'PLANNER_RESPONSE') {
    if (Array.isArray(o.tool_calls)) {
      for (const tc of o.tool_calls) {
        if (!tc) continue;
        const name = tc.name || '';
        const args = parseArgs(tc.args || tc.input || tc.arguments);
        const line = describeTool(name, args);
        const x = toolExtra(name, args);
        out.push(x ? { role: 'tool', items: [line], t, x } : { role: 'tool', items: [line], t });
      }
    }

    if (o.content && typeof o.content === 'string' && o.content.trim()) {
      out.push({
        role: 'assistant',
        text: o.content.trim(),
        t,
        mid: o.step_index != null ? 'step-' + o.step_index : undefined,
      });
    }

    const tu = o.token_usage || {};
    const used = (Number(o.input_tokens || tu.input_tokens || tu.inputTokens || tu.prompt_tokens) || 0) +
                 (Number(o.output_tokens || tu.output_tokens || tu.outputTokens || tu.completion_tokens) || 0) +
                 (Number(o.cache_read_tokens || tu.cache_read_tokens || tu.cacheReadTokens) || 0);
    if (used > 0) {
      const win = contextWindowOf(o.model || (st && st.model), o.context_window || tu.context_window || tu.contextWindow);
      out.push({ role: 'ctx', text: `${used}/${win}`, t });
    }
    return out;
  }

  return out;
}

module.exports = {
  agyRoots,
  allFiles,
  recentFiles,
  fileOf,
  metadataOf,
  metaOf,
  resumeModelOf,
  agyDisplayToSlug,
  titleOf,
  recordsOf,
  contextWindowOf,
  fileUriToPath,
  idOfFile,
  rootOfFile,
};
