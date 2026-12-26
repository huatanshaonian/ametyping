'use strict';
// Persistent snapshot of active terminal sessions for post-reboot recovery.
// Saves non-empty active terminal sessions atomically to ~/.ametyping/session-snapshot.json,
// delays clearing on empty to survive Windows shutdown storms (where SessionEnd hooks fire
// before the pet process exits), and freezes on powerMonitor shutdown / before-quit.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_EMPTY_GRACE_MS = 15 * 1000;
const PROVIDERS = new Set(['claude', 'codex', 'agy', 'opencode', 'kiro']);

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
  // If we only know projectId + nodeId from a spawn env (no role yet), treat as worker until server confirms master.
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
  const inTerm = Boolean(s.terminal || s.provider === 'opencode' || s.codexDaemon);
  return inTerm;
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

function modelStringForLaunch(item) {
  if (!item || !item.model) return '';
  if (typeof item.model === 'string') return item.model.trim();
  if (typeof item.model === 'object' && typeof item.model.id === 'string') {
    if (item.provider === 'opencode' && item.model.providerID) return `${item.model.providerID}/${item.model.id}`;
    return item.model.id.trim();
  }
  return '';
}

function atomicWriteJson(file, obj) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const data = JSON.stringify(obj, null, 2) + '\n';
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
  return data;
}

function createSnapshotStore({
  file,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  emptyGraceMs = DEFAULT_EMPTY_GRACE_MS,
  dropGraceMs = emptyGraceMs,
  existsSync = fs.existsSync,
  now = () => Date.now(),
} = {}) {
  let pending = new Map(); // id -> serialized item from previous boot
  const retained = new Map(); // id -> serialized item currently held on disk (live + within dropGraceMs)
  const dropTimers = new Map(); // id -> Timeout waiting to drop a vanished session
  let bootSavedAt = 0;
  let hadLiveSinceBoot = false;
  let frozen = false;
  let lastDiskSig = '';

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

  function writeDisk(sessionsList, dismissedAt = 0) {
    if (!file) return;
    const savedAt = sessionsList.length ? now() : (bootSavedAt || now());
    const payload = {
      v: 1,
      savedAt,
      dismissedAt,
      sessions: sessionsList,
    };
    const sig = JSON.stringify({ dismissedAt, sessions: sessionsList });
    if (sig === lastDiskSig && existsSync(file)) return;
    try {
      atomicWriteJson(file, payload);
      lastDiskSig = sig;
    } catch {}
  }

  function flushRetained() {
    const list = [...retained.values()].sort((a, b) => a.id.localeCompare(b.id));
    if (list.length > 0) writeDisk(list, 0);
    else writeDisk([], now());
  }

  function scheduleDrop(id) {
    if (dropTimers.has(id) || frozen) return;
    const t = setTimeout(() => {
      dropTimers.delete(id);
      if (frozen) return;
      if (retained.delete(id)) flushRetained();
    }, dropGraceMs);
    if (t.unref) t.unref();
    dropTimers.set(id, t);
  }

  function loadBoot() {
    pending.clear();
    bootSavedAt = 0;
    if (!file) return [];
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
    if (!raw || raw.v !== 1 || !Array.isArray(raw.sessions)) return [];
    const savedAt = Number(raw.savedAt) || 0;
    const dismissedAt = Number(raw.dismissedAt) || 0;
    if (dismissedAt && dismissedAt >= savedAt) return [];
    if (savedAt && now() - savedAt > maxAgeMs) return [];
    bootSavedAt = savedAt;
    for (const item of raw.sessions) {
      if (!item || typeof item !== 'object' || !item.id || !item.cwd) continue;
      const clean = serializeSession(item);
      if (clean.id && clean.cwd) pending.set(clean.id, clean);
    }
    return [...pending.values()];
  }

  function syncLive(sessions, { parked = null } = {}) {
    if (frozen) return;
    const liveMap = new Map();
    const iter = sessions instanceof Map ? sessions.values() : (Array.isArray(sessions) ? sessions : []);
    for (const s of iter) {
      if (s && s.id && s.state !== 'ended' && pending.has(s.id)) {
        pending.delete(s.id);
      }
      if (isRestorableSession(s, parked)) {
        const clean = serializeSession(s);
        liveMap.set(clean.id, clean);
      }
    }

    if (liveMap.size > 0) {
      hadLiveSinceBoot = true;
      for (const [id, item] of liveMap) {
        clearDropTimer(id);
        retained.set(id, item);
      }
    }

    // Never touch disk before we have observed any live session since boot.
    if (!hadLiveSinceBoot) return;

    // Any previously retained session missing from liveMap stays on disk for dropGraceMs
    // so sequential terminal teardown during Windows shutdown (e.g. 9 -> 8 -> ... -> 1 -> 0)
    // preserves every single session, while manual closes during normal use expire cleanly.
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
    if (retainedChanged && hadLiveSinceBoot && !frozen) flushRetained();
    return pendingChanged || retainedChanged;
  }

  function listPending(liveSessions = null) {
    const out = [];
    for (const [id, item] of pending) {
      const live = liveSessions instanceof Map ? liveSessions.get(id) : null;
      if (live && live.state !== 'ended') {
        pending.delete(id);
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

  function removePending(id) {
    const existed = pending.delete(id);
    if (existed && pending.size === 0 && !hadLiveSinceBoot) {
      writeDisk([], now());
    }
    return existed;
  }

  function dismissAll() {
    const had = pending.size > 0;
    pending.clear();
    if (!hadLiveSinceBoot) {
      writeDisk([], now());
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
    if (list.length > 0) writeDisk(list, 0);
    else writeDisk([], now());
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
  modelStringForLaunch,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_EMPTY_GRACE_MS,
};
