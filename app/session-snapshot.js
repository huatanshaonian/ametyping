'use strict';
// Crash/BSOD-resilient dual-ledger session store for post-reboot recovery:
// 1) Active ledger (`session-snapshot.json` + `.bak`): tracks currently running sessions.
//    Writes ONLY on structural metadata changes (never on `s.last` tool-step timestamps!),
//    flushes via `fs.fsyncSync(fd)` before atomic rename, and keeps a verified `.bak` fallback.
// 2) Pending restore queue (`session-restore-queue.json` + `.bak`): persisted separately so
//    newly auto-launched workers or pet restarts after boot never overwrite unrestored sessions.
// 3) Multi-source orphan recovery: on boot, also salvages recent dead-PID entries left behind
//    by a BSOD/hard power-off in `~/.claude/sessions`, `codex-sessions`, and `agy-sessions`.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let agyRecords = null;
let codexRecords = null;
try { agyRecords = require('./agy-records'); } catch {}
try { codexRecords = require('./codex-records'); } catch {}

const DEFAULT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_EMPTY_GRACE_MS = 15 * 1000;
const DEFAULT_ORPHAN_MAX_AGE_MS = 24 * 3600 * 1000;
const PROVIDERS = new Set(['claude', 'codex', 'agy', 'opencode', 'kiro']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const defaultPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

function cleanStr(v, max = 300) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function cleanMesh(m) {
  if (!m || typeof m !== 'object') return undefined;
  const projectId = cleanStr(m.projectId, 60);
  if (!projectId) return undefined;
  const out = { projectId };
  const nodeId = cleanStr(m.nodeId, 60);
  const role = cleanStr(m.role, 32).toLowerCase();
  const alias = cleanStr(m.alias, 60);
  const projectName = cleanStr(m.projectName, 80);
  if (nodeId) out.nodeId = nodeId;
  if (role) out.role = role;
  if (alias) out.alias = alias;
  if (projectName) out.projectName = projectName;
  return out;
}

// Mirror dashboard role grouping simplified to two buckets:
// 'master' | 'solo' (primary, shown in "主控+独立" & restored by default) vs 'worker' (auto-resumed by AmeMesh on demand).
function roleCategoryOf(s) {
  const m = s && s.mesh;
  if (!m || !m.projectId) return 'solo';
  const role = String(m.role || '').trim().toLowerCase();
  if (role === 'master') return 'master';
  if (role) return 'worker';
  return m.nodeId ? 'worker' : 'solo';
}

function isPrimaryRole(s) {
  return roleCategoryOf(s) !== 'worker';
}

function isRestorableSession(s, parked = null) {
  if (!s || typeof s !== 'object') return false;
  if (!s.id || s.state === 'ended' || s.headless) return false;
  if (parked && typeof parked.has === 'function' && parked.has(s.id)) return false;
  if (!PROVIDERS.has(s.provider || 'claude')) return false;
  const cwd = cleanStr(s.cwd, 500);
  if (!cwd) return false;
  // Exclude only sessions explicitly identified as non-terminal (IDE plugin / desktop app).
  // Sessions whose async terminal locator is still pending (`terminal === undefined`) are included immediately.
  if (s.terminal === false && s.provider !== 'opencode' && !s.codexDaemon) return false;
  return true;
}

function serializeSession(s) {
  const provider = PROVIDERS.has(s.provider) ? s.provider : 'claude';
  const mesh = cleanMesh(s.mesh);
  const model = s.model && typeof s.model === 'object'
    ? (s.model.id ? { ...(s.model.providerID ? { providerID: cleanStr(s.model.providerID, 60) } : {}), id: cleanStr(s.model.id, 120) } : undefined)
    : (cleanStr(s.model, 120) || undefined);
  const ai = s.ai && typeof s.ai === 'object' && s.ai.slug
    ? { slug: cleanStr(s.ai.slug, 40), name: cleanStr(s.ai.name, 60) }
    : undefined;
  return {
    id: cleanStr(s.id, 120),
    provider,
    rawSession: cleanStr(s.rawSession || s.id, 120),
    cwd: cleanStr(s.cwd, 500),
    project: cleanStr(s.project, 60),
    title: cleanStr(s.title, 80),
    transcript: cleanStr(s.transcript, 600),
    ...(model ? { model } : {}),
    ...(ai ? { ai } : {}),
    ...(cleanStr(s.api, 40) ? { api: cleanStr(s.api, 40) } : {}),
    ...(mesh ? { mesh } : {}),
    last: Number(s.last) || Date.now(),
  };
}

// Structural fingerprint deliberately excludes volatile `last` timestamps so tool calls never trigger disk churn.
function structuralView(item) {
  const { last: _ignoreLast, savedAt: _ignoreSaved, roleCategory: _ignoreRole, cwdExists: _ignoreCwd, ...stable } = item;
  return stable;
}

function modelStringForLaunch(item) {
  if (!item || !item.model) return '';
  if (typeof item.model === 'string') return item.model.trim();
  if (typeof item.model === 'object' && typeof item.model.id === 'string') {
    if (item.provider === 'opencode' && item.model.providerID) return `${item.model.providerID}/${item.model.id}`;
    return item.model.id.trim();
  }
  return '';
}

function isValidLedgerPayload(raw) {
  return Boolean(raw && typeof raw === 'object' && raw.v === 1 && Array.isArray(raw.sessions));
}

function parseHealthyJsonFile(filePath) {
  let buf;
  try { buf = fs.readFileSync(filePath); } catch { return null; }
  if (!buf || buf.length < 2) return null;
  // Detect NTFS un-flushed NUL blocks after a BSOD
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) return null;
  }
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    return isValidLedgerPayload(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readDurableJson(file) {
  if (!file) return null;
  return parseHealthyJsonFile(file) || parseHealthyJsonFile(file + '.bak');
}

function durableWriteJson(file, obj, onWrite = null) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const data = JSON.stringify(obj, null, 2) + '\n';
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    // Preserve previous healthy main file as `.bak` before replacing it
    if (parseHealthyJsonFile(file)) {
      try { fs.copyFileSync(file, file + '.bak'); } catch {}
    }
    fs.renameSync(tmp, file);
    if (typeof onWrite === 'function') onWrite(file);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
  }
  return data;
}

function defaultQueueFileOf(file) {
  if (!file) return '';
  const dir = path.dirname(file);
  const base = path.basename(file);
  if (base === 'session-snapshot.json') return path.join(dir, 'session-restore-queue.json');
  return `${file}.restore-queue.json`;
}

function projectNameOfCwd(cwd) {
  const s = String(cwd || '').replace(/[\\/]+$/, '');
  return !s || /^[A-Za-z]:$/.test(s) ? '' : s.split(/[\\/]/).pop().slice(0, 60);
}

function scanOrphanRegistries({ home, nowTs, maxAgeMs, pidAlive, existsSync }) {
  if (!home) return [];
  const out = [];

  // 1. Claude Code ~/.claude/sessions/<pid>.json
  const claudeDir = path.join(home, '.claude', 'sessions');
  try {
    for (const name of fs.readdirSync(claudeDir)) {
      if (!/^\d+\.json$/.test(name)) continue;
      const full = path.join(claudeDir, name);
      let st; try { st = fs.statSync(full); } catch { continue; }
      if (nowTs - st.mtimeMs > maxAgeMs) continue;
      let r; try { r = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
      if (!r || !UUID_RE.test(r.sessionId || '') || typeof r.cwd !== 'string' || !r.cwd.trim()) continue;
      if (r.kind && r.kind !== 'interactive' && r.kind !== 'bg') continue;
      if (r.entrypoint === 'ide' || typeof r.parkedJobId === 'string') continue;
      if (pidAlive(r.pid) || !existsSync(r.cwd)) continue;
      out.push(serializeSession({
        id: r.sessionId,
        provider: 'claude',
        rawSession: r.sessionId,
        cwd: r.cwd,
        project: projectNameOfCwd(r.cwd),
        title: typeof r.name === 'string' ? r.name : '',
        last: Number(r.updatedAt) || st.mtimeMs,
      }));
    }
  } catch {}

  // 2. Codex & Agy registries (~/.ametyping/<dir>/<uuid>.json)
  const specs = [
    { provider: 'codex', dir: 'codex-sessions', prefix: 'codex:', rec: codexRecords },
    { provider: 'agy', dir: 'agy-sessions', prefix: 'agy:', rec: agyRecords },
  ];
  for (const sp of specs) {
    const regDir = path.join(home, '.ametyping', sp.dir);
    let names = [];
    try { names = fs.readdirSync(regDir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rawId = name.slice(0, -5);
      if (!UUID_RE.test(rawId)) continue;
      const full = path.join(regDir, name);
      let st; try { st = fs.statSync(full); } catch { continue; }
      if (nowTs - st.mtimeMs > maxAgeMs) continue;
      let r; try { r = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
      if (!r || r.id !== rawId || typeof r.cwd !== 'string' || !r.cwd.trim()) continue;
      // Skip legacy cross-contaminated entries in agy-sessions
      const tr = String(r.transcript || '');
      if (sp.provider === 'agy' && (/[\\/]\.codex[\\/]/i.test(tr) || /[\\/]\.claude[\\/]/i.test(tr))) continue;
      if (sp.provider === 'agy' && sp.rec && typeof sp.rec.fileOf === 'function' && !tr && !sp.rec.fileOf(rawId, home)) continue;
      if (pidAlive(r.pid) || !existsSync(r.cwd)) continue;
      let title = cleanStr(r.title, 80);
      if (sp.rec && typeof sp.rec.titleOf === 'function') {
        try { title = cleanStr(sp.rec.titleOf(rawId, home) || title, 80); } catch {}
      }
      const transcript = tr || (sp.rec && typeof sp.rec.fileOf === 'function' ? (sp.rec.fileOf(rawId, home) || '') : '');
      out.push(serializeSession({
        id: sp.prefix + rawId,
        provider: sp.provider,
        rawSession: rawId,
        cwd: r.cwd,
        project: projectNameOfCwd(r.cwd),
        title,
        transcript,
        last: st.mtimeMs,
      }));
    }
  }
  return out;
}

function createSnapshotStore({
  file,
  queueFile = defaultQueueFileOf(file),
  home = '',
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  emptyGraceMs = DEFAULT_EMPTY_GRACE_MS,
  dropGraceMs = emptyGraceMs,
  orphanMaxAgeMs = DEFAULT_ORPHAN_MAX_AGE_MS,
  existsSync = fs.existsSync,
  pidAlive = defaultPidAlive,
  now = () => Date.now(),
  onDiskWrite = null,
} = {}) {
  const pending = new Map(); // id -> serialized item waiting to be restored
  const dismissedIds = new Map(); // id -> dismissedAt ts (prevents orphan-registry resurrection)
  const retained = new Map(); // id -> serialized item currently held in active ledger
  const dropTimers = new Map(); // id -> Timeout waiting to drop a vanished session
  let bootSavedAt = 0;
  let hadLiveSinceBoot = false;
  let frozen = false;
  let lastActiveSig = '';
  let lastQueueSig = '';

  function clearDropTimer(id) {
    const t = dropTimers.get(id);
    if (t) {
      clearTimeout(t);
      dropTimers.delete(id);
    }
  }

  function clearAllDropTimers() {
    for (const t of dropTimers.values()) clearTimeout(t);
    dropTimers.clear();
  }

  function writeActiveDisk(sessionsList, dismissedAt = 0) {
    if (!file) return;
    const structural = sessionsList.map(structuralView);
    const sig = JSON.stringify({ dismissed: Boolean(dismissedAt), sessions: structural });
    if (sig === lastActiveSig && existsSync(file)) return;
    const savedAt = sessionsList.length ? now() : (bootSavedAt || now());
    try {
      durableWriteJson(file, {
        v: 1,
        savedAt,
        dismissedAt,
        sessions: sessionsList,
      }, onDiskWrite);
      lastActiveSig = sig;
    } catch {}
  }

  function writeQueueDisk() {
    if (!queueFile) return;
    const ts = now();
    for (const [id, at] of dismissedIds) {
      if (ts - at > maxAgeMs) dismissedIds.delete(id);
    }
    const list = [...pending.values()].sort((a, b) => a.id.localeCompare(b.id));
    const disObj = {};
    for (const [id, at] of [...dismissedIds.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      disObj[id] = at;
    }
    const sig = JSON.stringify({ sessions: list.map(structuralView), dismissedIds: disObj });
    if (sig === lastQueueSig && existsSync(queueFile)) return;
    try {
      durableWriteJson(queueFile, {
        v: 1,
        savedAt: bootSavedAt || ts,
        dismissedAt: 0,
        dismissedIds: disObj,
        sessions: list,
      }, onDiskWrite);
      lastQueueSig = sig;
    } catch {}
  }

  function flushRetained() {
    const list = [...retained.values()].sort((a, b) => a.id.localeCompare(b.id));
    if (list.length > 0) writeActiveDisk(list, 0);
    else writeActiveDisk([], now());
  }

  function scheduleDrop(id) {
    if (dropTimers.has(id) || frozen) return;
    const t = setTimeout(() => {
      dropTimers.delete(id);
      if (frozen) return;
      if (retained.delete(id)) {
        // Session stayed closed past the 15s grace while the system kept running normally (not a shutdown/BSOD):
        // remove it from active ledger and mark normally closed in restore queue so old queue copies never resurrect it.
        pending.delete(id);
        dismissedIds.set(id, now());
        writeQueueDisk();
        flushRetained();
      }
    }, dropGraceMs);
    if (t.unref) t.unref();
    dropTimers.set(id, t);
  }

  function loadBoot() {
    pending.clear();
    dismissedIds.clear();
    bootSavedAt = 0;
    const ts = now();
    let queueDirty = false;

    // 1. Load previously persisted unrestored queue (`session-restore-queue.json` or `.bak`)
    const qRaw = readDurableJson(queueFile);
    if (qRaw) {
      if (qRaw.dismissedIds && typeof qRaw.dismissedIds === 'object') {
        for (const [id, at] of Object.entries(qRaw.dismissedIds)) {
          const nAt = Number(at) || 0;
          if (id && nAt > 0 && ts - nAt <= maxAgeMs) dismissedIds.set(id, nAt);
        }
      }
      const qSaved = Number(qRaw.savedAt) || 0;
      if (!qSaved || ts - qSaved <= maxAgeMs) {
        if (qSaved > bootSavedAt) bootSavedAt = qSaved;
        for (const item of qRaw.sessions) {
          if (!item || typeof item !== 'object' || !item.id || !item.cwd) continue;
          if (dismissedIds.has(item.id)) continue;
          const clean = serializeSession(item);
          if (clean.id && clean.cwd) pending.set(clean.id, clean);
        }
      }
    }

    // 2. Merge last active ledger (`session-snapshot.json` or `.bak` fallback if BSOD corrupted primary)
    const aRaw = readDurableJson(file);
    if (aRaw) {
      const savedAt = Number(aRaw.savedAt) || 0;
      const dismissedAt = Number(aRaw.dismissedAt) || 0;
      const valid = !(dismissedAt && dismissedAt >= savedAt) && (!savedAt || ts - savedAt <= maxAgeMs);
      if (valid) {
        if (savedAt > bootSavedAt) bootSavedAt = savedAt;
        for (const item of aRaw.sessions) {
          if (!item || typeof item !== 'object' || !item.id || !item.cwd) continue;
          const clean = serializeSession(item);
          if (!clean.id || !clean.cwd) continue;
          // If session ran more recently than an old dismissal, clear dismissal
          const disAt = dismissedIds.get(clean.id) || 0;
          if (disAt && (Number(clean.last) || savedAt || ts) <= disAt) continue;
          dismissedIds.delete(clean.id);
          const prev = pending.get(clean.id);
          if (!prev || JSON.stringify(structuralView(prev)) !== JSON.stringify(structuralView(clean))) {
            pending.set(clean.id, clean);
            queueDirty = true;
          }
        }
      }
    }

    // 3. Multi-source BSOD fallback: salvage recent dead-PID session files from CLI registries
    if (home && orphanMaxAgeMs > 0) {
      const orphans = scanOrphanRegistries({ home, nowTs: ts, maxAgeMs: orphanMaxAgeMs, pidAlive, existsSync });
      for (const item of orphans) {
        if (pending.has(item.id)) continue;
        const disAt = dismissedIds.get(item.id) || 0;
        if (disAt && (Number(item.last) || 0) <= disAt + 5000) continue;
        pending.set(item.id, item);
        if (!bootSavedAt) bootSavedAt = Number(item.last) || ts;
        queueDirty = true;
      }
    }

    if (queueDirty) writeQueueDisk();
    return [...pending.values()];
  }

  function syncLive(sessions, { parked = null } = {}) {
    if (frozen) return;
    const liveMap = new Map();
    let pendingChanged = false;
    const iter = sessions instanceof Map ? sessions.values() : (Array.isArray(sessions) ? sessions : []);
    for (const s of iter) {
      if (s && s.id && s.state !== 'ended') {
        if (pending.delete(s.id)) pendingChanged = true;
        if (dismissedIds.delete(s.id)) pendingChanged = true;
      }
      if (isRestorableSession(s, parked)) {
        const clean = serializeSession(s);
        liveMap.set(clean.id, clean);
      }
    }

    if (pendingChanged) writeQueueDisk();

    if (liveMap.size > 0) {
      hadLiveSinceBoot = true;
      for (const [id, item] of liveMap) {
        clearDropTimer(id);
        const prev = retained.get(id);
        // Preserve existing `last` in retained when structure hasn't changed, avoiding pointless object churn
        if (prev && JSON.stringify(structuralView(prev)) === JSON.stringify(structuralView(item))) {
          continue;
        }
        retained.set(id, item);
      }
    }

    if (!hadLiveSinceBoot) return;

    for (const id of retained.keys()) {
      if (!liveMap.has(id)) scheduleDrop(id);
    }

    if (retained.size > 0) flushRetained();
  }

  function applyMeshRoles(rolesList) {
    if (!Array.isArray(rolesList) || !rolesList.length) return false;
    const byId = new Map();
    for (const r of rolesList) {
      if (!r || !r.sessionId) continue;
      byId.set(String(r.sessionId), r);
    }
    let pendingChanged = false;
    let retainedChanged = false;
    for (const [targetMap, onChange] of [
      [pending, () => { pendingChanged = true; }],
      [retained, () => { retainedChanged = true; }],
    ]) {
      for (const [id, item] of targetMap) {
        const hit = byId.get(id) || byId.get(item.rawSession);
        if (!hit) continue;
        const nextMesh = cleanMesh({
          projectId: hit.projectId,
          nodeId: hit.nodeId,
          role: hit.role,
          alias: hit.alias,
          projectName: hit.projectName,
        });
        if (JSON.stringify(item.mesh || null) !== JSON.stringify(nextMesh || null)) {
          item.mesh = nextMesh;
          onChange();
        }
      }
    }
    if (pendingChanged) writeQueueDisk();
    if (retainedChanged && hadLiveSinceBoot && !frozen) flushRetained();
    return pendingChanged || retainedChanged;
  }

  function listPending(liveSessions = null) {
    const out = [];
    let pendingChanged = false;
    for (const [id, item] of pending) {
      const live = liveSessions instanceof Map ? liveSessions.get(id) : null;
      if (live && live.state !== 'ended') {
        pending.delete(id);
        pendingChanged = true;
        continue;
      }
      const cwdExists = Boolean(item.cwd && existsSync(item.cwd));
      const roleCategory = roleCategoryOf(item);
      out.push({
        ...item,
        roleCategory,
        cwdExists,
        savedAt: bootSavedAt,
      });
    }
    if (pendingChanged) writeQueueDisk();
    out.sort((a, b) => {
      const ra = a.roleCategory === 'worker' ? 1 : 0;
      const rb = b.roleCategory === 'worker' ? 1 : 0;
      if (ra !== rb) return ra - rb;
      return (b.last || 0) - (a.last || 0);
    });
    return out;
  }

  function getPending(id) {
    return pending.get(id) || null;
  }

  function removePending(id, { markDismissed = true } = {}) {
    const existed = pending.delete(id);
    if (markDismissed && id) dismissedIds.set(id, now());
    if (existed || markDismissed) writeQueueDisk();
    if (existed && pending.size === 0 && !hadLiveSinceBoot) {
      writeActiveDisk([], now());
    }
    return existed;
  }

  function dismissAll() {
    const had = pending.size > 0;
    const ts = now();
    for (const id of pending.keys()) dismissedIds.set(id, ts);
    pending.clear();
    writeQueueDisk();
    if (!hadLiveSinceBoot) {
      writeActiveDisk([], ts);
    }
    return had;
  }

  function freeze() {
    frozen = true;
    clearAllDropTimers();
  }

  // Explicit preview / lock for the rose dome dialog: ONLY include currently live sessions,
  // never sessions that were just closed by the user and are sitting in the background drop grace window.
  function snapshotPreview(sessions, { parked = null } = {}) {
    const out = new Map();
    const iter = sessions instanceof Map ? sessions.values() : (Array.isArray(sessions) ? sessions : []);
    for (const s of iter) {
      if (isRestorableSession(s, parked)) {
        const clean = serializeSession(s);
        out.set(clean.id, clean);
      }
    }
    return [...out.values()].map((item) => ({
      ...item,
      roleCategory: roleCategoryOf(item),
    })).sort((a, b) => {
      const ra = a.roleCategory === 'worker' ? 1 : 0;
      const rb = b.roleCategory === 'worker' ? 1 : 0;
      if (ra !== rb) return ra - rb;
      return (b.last || 0) - (a.last || 0);
    });
  }

  function freezeNow(sessions, { parked = null } = {}) {
    clearAllDropTimers();
    const list = snapshotPreview(sessions, { parked });
    retained.clear();
    for (const item of list) retained.set(item.id, item);
    hadLiveSinceBoot = hadLiveSinceBoot || list.length > 0;
    if (list.length > 0) writeActiveDisk(list, 0);
    else writeActiveDisk([], now());
    frozen = true;
    return list;
  }

  function unfreeze() {
    frozen = false;
  }

  return {
    loadBoot,
    syncLive,
    applyMeshRoles,
    listPending,
    getPending,
    removePending,
    dismissAll,
    freeze,
    freezeNow,
    unfreeze,
    snapshotPreview,
    isFrozen: () => frozen,
    bootSavedAt: () => bootSavedAt,
  };
}

module.exports = {
  createSnapshotStore,
  roleCategoryOf,
  isPrimaryRole,
  isRestorableSession,
  serializeSession,
  structuralView,
  durableWriteJson,
  readDurableJson,
  modelStringForLaunch,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_EMPTY_GRACE_MS,
  DEFAULT_ORPHAN_MAX_AGE_MS,
};
