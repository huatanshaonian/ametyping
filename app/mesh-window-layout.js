'use strict';
// Automatic Windows multi-monitor layout for AmeMesh terminals:
// - Non-master mesh sessions (workers / reviewers / discuss / peers) -> 2x2 grid on the secondary landscape monitor
//   (e.g. DISPLAY1), stacking when all 4 slots are occupied and silently raising active workers without stealing focus.
// - Master mesh sessions (newly spawned or resumed) -> top-down cascading layers on the portrait monitor
//   (e.g. DISPLAY3), leaving manual focus/clicking to the user (no auto-raise).
// - Manual / non-mesh sessions are untouched; machines without matching monitors safely no-op.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWinLayoutDriver } = require('./mesh-window-driver');

const ACTIVE_EVENTS = new Set(['message', 'thinking', 'reading', 'working', 'waiting']);
const ACTIVE_STATES = new Set(['message', 'thinking', 'reading', 'working', 'waiting']);

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  worker: {
    display: '',          // '' => auto-pick largest non-primary landscape monitor
    cols: 2,
    rows: 2,
    autoRaise: true,
    raiseCooldownMs: 2500,
  },
  master: {
    display: '',          // '' => auto-pick largest portrait monitor (height > width)
    heightRatio: 0.63,    // ~1210 px on a 1080x1920 screen, 3 layers fit cleanly above bottom area
    cascadeStep: 95,      // vertical stagger in px (title bar + ~3 lines visible per layer)
    maxLayers: 3,
  },
});

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const w = src.worker && typeof src.worker === 'object' ? src.worker : {};
  const m = src.master && typeof src.master === 'object' ? src.master : {};
  return {
    enabled: src.enabled !== false,
    worker: {
      display: typeof w.display === 'string' ? w.display.trim() : DEFAULT_CONFIG.worker.display,
      cols: clampInt(w.cols, 1, 4, DEFAULT_CONFIG.worker.cols),
      rows: clampInt(w.rows, 1, 4, DEFAULT_CONFIG.worker.rows),
      autoRaise: w.autoRaise !== false,
      raiseCooldownMs: clampInt(w.raiseCooldownMs, 0, 60000, DEFAULT_CONFIG.worker.raiseCooldownMs),
    },
    master: {
      display: typeof m.display === 'string' ? m.display.trim() : DEFAULT_CONFIG.master.display,
      heightRatio: clampNum(m.heightRatio, 0.35, 0.95, DEFAULT_CONFIG.master.heightRatio),
      cascadeStep: clampInt(m.cascadeStep, 32, 300, DEFAULT_CONFIG.master.cascadeStep),
      maxLayers: clampInt(m.maxLayers, 1, 6, DEFAULT_CONFIG.master.maxLayers),
    },
  };
}

function loadConfig(homeDir = os.homedir()) {
  const cfgPath = path.join(homeDir, '.ametyping', 'window-layout.json');
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
  } catch {
    return normalizeConfig(null);
  }
}

// Classify a meshEnv object into 'master' | 'worker' | null (null => non-mesh, leave untouched).
function classifyMeshRole(meshEnv) {
  if (!meshEnv || typeof meshEnv !== 'object') return null;
  const hasMesh = Boolean(
    (typeof meshEnv.AME_NODE_ID === 'string' && meshEnv.AME_NODE_ID.trim())
    || (typeof meshEnv.AME_PROJECT_ID === 'string' && meshEnv.AME_PROJECT_ID.trim())
  );
  if (!hasMesh) return null;
  const role = typeof meshEnv.AME_NODE_ROLE === 'string' ? meshEnv.AME_NODE_ROLE.trim().toLowerCase() : '';
  return role === 'master' ? 'master' : 'worker';
}

function classifySessionRole(session) {
  if (!session || !session.mesh || typeof session.mesh !== 'object') return null;
  if (!session.mesh.projectId && !session.mesh.nodeId) return null;
  const role = typeof session.mesh.role === 'string' ? session.mesh.role.trim().toLowerCase() : '';
  return role === 'master' ? 'master' : 'worker';
}

function matchScreenByName(screens, name) {
  if (!name) return null;
  const want = name.toLowerCase();
  return screens.find((s) => {
    const dev = String(s.deviceName || '').toLowerCase();
    return dev === want || dev.endsWith(want);
  }) || null;
}

function areaOf(s) {
  const w = s.workArea || s.bounds || {};
  return Math.max(0, Number(w.w) || 0) * Math.max(0, Number(w.h) || 0);
}

// Pick target monitors for workers (non-primary landscape) and masters (portrait).
// Returns { workerScreen, masterScreen } where either may be null (meaning safely skip placement).
function pickDisplays(screens, cfg = DEFAULT_CONFIG) {
  const list = Array.isArray(screens) ? screens.filter((s) => s && (s.workArea || s.bounds)) : [];
  if (!list.length) return { workerScreen: null, masterScreen: null };

  const normCfg = normalizeConfig(cfg);
  let workerScreen = matchScreenByName(list, normCfg.worker.display);
  if (!workerScreen && !normCfg.worker.display) {
    const candidates = list
      .filter((s) => !s.primary && (s.workArea || s.bounds).w >= (s.workArea || s.bounds).h)
      .sort((a, b) => areaOf(b) - areaOf(a));
    workerScreen = candidates[0] || null;
  }

  let masterScreen = matchScreenByName(list, normCfg.master.display);
  if (!masterScreen && !normCfg.master.display) {
    const candidates = list
      .filter((s) => (s.workArea || s.bounds).h > (s.workArea || s.bounds).w)
      .sort((a, b) => areaOf(b) - areaOf(a));
    masterScreen = candidates[0] || null;
  }

  return { workerScreen, masterScreen };
}

function computeGridSlots(workArea, cols = 2, rows = 2) {
  const c = clampInt(cols, 1, 4, 2);
  const r = clampInt(rows, 1, 4, 2);
  const slots = [];
  for (let row = 0; row < r; row++) {
    const y0 = workArea.y + Math.floor((workArea.h * row) / r);
    const y1 = workArea.y + Math.floor((workArea.h * (row + 1)) / r);
    for (let col = 0; col < c; col++) {
      const x0 = workArea.x + Math.floor((workArea.w * col) / c);
      const x1 = workArea.x + Math.floor((workArea.w * (col + 1)) / c);
      slots.push({
        index: row * c + col,
        row,
        col,
        x: x0,
        y: y0,
        w: x1 - x0,
        h: y1 - y0,
      });
    }
  }
  return slots;
}

function pointInRect(px, py, rect) {
  return px >= rect.x && px < rect.x + rect.w && py >= rect.y && py < rect.y + rect.h;
}

function rectCenter(r) {
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}

// Choose the best grid slot on the worker monitor:
// 1. Empty slot first
// 2. Slot with fewest currently-active windows (prefer slots that only hold idle/ended terminals)
// 3. Slot with fewest total windows
// 4. Least recently assigned / lowest index
function chooseWorkerSlot({ slots, windows = [], activeHwnds = new Set(), slotLastUsed = new Map(), ignoreHwnd = '' } = {}) {
  if (!Array.isArray(slots) || !slots.length) return null;
  const ignore = String(ignoreHwnd || '');
  const counts = slots.map((slot) => ({
    slot,
    total: 0,
    active: 0,
    lastUsed: slotLastUsed.get(slot.index) || 0,
  }));

  for (const w of windows) {
    if (!w || String(w.hwnd) === ignore) continue;
    const rect = w.dwm || w.rect;
    if (!rect || rect.w <= 80 || rect.h <= 80) continue;
    const c = rectCenter(rect);
    const entry = counts.find((e) => pointInRect(c.x, c.y, e.slot));
    if (!entry) continue;
    entry.total += 1;
    if (activeHwnds.has(String(w.hwnd))) entry.active += 1;
  }

  counts.sort((a, b) => {
    const aEmpty = a.total === 0 ? 0 : 1;
    const bEmpty = b.total === 0 ? 0 : 1;
    if (aEmpty !== bEmpty) return aEmpty - bEmpty;
    if (a.active !== b.active) return a.active - b.active;
    if (a.total !== b.total) return a.total - b.total;
    if (a.lastUsed !== b.lastUsed) return a.lastUsed - b.lastUsed;
    return a.slot.index - b.slot.index;
  });

  return counts[0].slot;
}

// Compute cascading full-width layer slots on the portrait master monitor.
function computeMasterLayers(workArea, cfg = DEFAULT_CONFIG.master) {
  const heightRatio = clampNum(cfg && cfg.heightRatio, 0.35, 0.95, DEFAULT_CONFIG.master.heightRatio);
  const cascadeStep = clampInt(cfg && cfg.cascadeStep, 32, 300, DEFAULT_CONFIG.master.cascadeStep);
  const maxLayers = clampInt(cfg && cfg.maxLayers, 1, 6, DEFAULT_CONFIG.master.maxLayers);
  const winH = Math.min(workArea.h, Math.max(300, Math.round(workArea.h * heightRatio)));
  const maxOffset = Math.max(0, workArea.h - winH);
  const step = maxLayers > 1 ? Math.min(cascadeStep, Math.floor(maxOffset / (maxLayers - 1)) || cascadeStep) : 0;

  const layers = [];
  for (let i = 0; i < maxLayers; i++) {
    const y = workArea.y + Math.min(maxOffset, i * step);
    layers.push({
      index: i,
      x: workArea.x,
      y,
      w: workArea.w,
      h: winH,
    });
  }
  return layers;
}

// Pick the first unoccupied master cascade layer (matching top Y within tolerance),
// else the least stacked / least recently used layer.
function chooseMasterLayer({ workArea, windows = [], cfg = DEFAULT_CONFIG.master, layerLastUsed = new Map(), ignoreHwnd = '' } = {}) {
  const layers = computeMasterLayers(workArea, cfg);
  if (!layers.length) return null;
  const ignore = String(ignoreHwnd || '');
  const tol = Math.max(24, Math.floor((layers.length > 1 ? (layers[1].y - layers[0].y) : 80) * 0.4));

  const buckets = layers.map((layer) => ({
    layer,
    count: 0,
    lastUsed: layerLastUsed.get(layer.index) || 0,
  }));

  for (const w of windows) {
    if (!w || String(w.hwnd) === ignore) continue;
    const rect = w.dwm || w.rect;
    if (!rect || rect.w <= 80 || rect.h <= 80) continue;
    const c = rectCenter(rect);
    if (!pointInRect(c.x, c.y, workArea)) continue;
    let best = null;
    let bestDist = Infinity;
    for (const b of buckets) {
      const dist = Math.abs(rect.y - b.layer.y);
      if (dist <= tol && dist < bestDist) {
        best = b;
        bestDist = dist;
      }
    }
    if (best) best.count += 1;
  }

  buckets.sort((a, b) => {
    if (a.count !== b.count) return a.count - b.count;
    if (a.lastUsed !== b.lastUsed) return a.lastUsed - b.lastUsed;
    return a.layer.index - b.layer.index;
  });

  return buckets[0].layer;
}

function shouldAutoRaise({ role, eventType, lastRaiseAt = 0, now = Date.now(), cfg = DEFAULT_CONFIG } = {}) {
  const norm = normalizeConfig(cfg);
  if (!norm.enabled || !norm.worker.autoRaise) return false;
  if (role !== 'worker') return false;
  if (!ACTIVE_EVENTS.has(String(eventType || ''))) return false;
  if (lastRaiseAt > 0 && now - lastRaiseAt < norm.worker.raiseCooldownMs) return false;
  return true;
}

function createMeshWindowLayout({
  sessions = null,
  home = () => os.homedir(),
  platform = process.platform,
  driver = null,
  readConfig = null,
  now = Date.now,
} = {}) {
  const winDriver = driver || createWinLayoutDriver();
  const getCfg = () => normalizeConfig(typeof readConfig === 'function' ? readConfig() : loadConfig(home()));

  const pidToHwnd = new Map();      // pid -> { hwnd, role, slotIndex, nodeId, at }
  const nodeToHwnd = new Map();     // nodeId -> hwnd
  const sessionToHwnd = new Map();  // sessionId -> hwnd
  const slotLastUsed = new Map();   // worker slot index -> timestamp
  const layerLastUsed = new Map();  // master layer index -> timestamp
  const lastRaiseByHwnd = new Map();
  let lastWorkerArea = null;
  let lastGlobalRaiseAt = 0;
  let placeChain = Promise.resolve();
  const pendingRaiseLookups = new Set();

  function activeWorkerHwnds() {
    const set = new Set();
    if (!sessions || typeof sessions.values !== 'function') return set;
    for (const s of sessions.values()) {
      if (!s || !ACTIVE_STATES.has(s.state)) continue;
      const h = sessionToHwnd.get(s.id)
        || (s.mesh && s.mesh.nodeId && nodeToHwnd.get(s.mesh.nodeId))
        || (s.claudePid && pidToHwnd.get(s.claudePid) && pidToHwnd.get(s.claudePid).hwnd)
        || '';
      if (h) set.add(String(h));
    }
    return set;
  }

  function rememberBinding({ pid, hwnd, role, slotIndex, nodeId, sessionId }) {
    if (!hwnd) return;
    const h = String(hwnd);
    if (Number.isInteger(pid) && pid > 0) {
      pidToHwnd.set(pid, { hwnd: h, role, slotIndex, nodeId: nodeId || '', at: now() });
    }
    if (nodeId) nodeToHwnd.set(String(nodeId), h);
    if (sessionId) sessionToHwnd.set(String(sessionId), h);
  }

  // Place a newly launched / resumed mesh terminal window (serialized so parallel spawns pick distinct slots).
  function onLaunched({ pid, meshEnv, resume = '' } = {}) {
    if (platform !== 'win32') return Promise.resolve({ skipped: true, reason: 'non-win32' });
    const role = classifyMeshRole(meshEnv);
    if (!role) return Promise.resolve({ skipped: true, reason: 'non-mesh' });
    const cleanPid = Number.isInteger(pid) && pid > 0 ? pid : 0;
    if (!cleanPid) return Promise.resolve({ skipped: true, reason: 'no-pid' });

    const run = async () => {
      const cfg = getCfg();
      if (!cfg.enabled) return { skipped: true, reason: 'disabled' };
      const snap = await winDriver.inspectAndFind(cleanPid, 3500);
      if (!snap || !snap.hwnd) return { ok: false, reason: 'window-not-found' };

      const { workerScreen, masterScreen } = pickDisplays(snap.screens, cfg);
      const nodeId = meshEnv && meshEnv.AME_NODE_ID ? String(meshEnv.AME_NODE_ID) : '';

      if (role === 'master') {
        if (!masterScreen) return { skipped: true, reason: 'no-master-display' };
        const area = masterScreen.workArea || masterScreen.bounds;
        const layer = chooseMasterLayer({
          workArea: area,
          windows: snap.windows,
          cfg: cfg.master,
          layerLastUsed,
          ignoreHwnd: snap.hwnd,
        });
        if (!layer) return { skipped: true, reason: 'no-master-layer' };
        const ok = await winDriver.placeWindow(snap.hwnd, layer);
        if (ok) {
          layerLastUsed.set(layer.index, now());
          rememberBinding({ pid: cleanPid, hwnd: snap.hwnd, role, slotIndex: layer.index, nodeId, sessionId: resume || '' });
        }
        return { ok, role, hwnd: snap.hwnd, slot: layer };
      }

      if (!workerScreen) return { skipped: true, reason: 'no-worker-display' };
      const area = workerScreen.workArea || workerScreen.bounds;
      lastWorkerArea = area;
      const slots = computeGridSlots(area, cfg.worker.cols, cfg.worker.rows);
      const slot = chooseWorkerSlot({
        slots,
        windows: snap.windows,
        activeHwnds: activeWorkerHwnds(),
        slotLastUsed,
        ignoreHwnd: snap.hwnd,
      });
      if (!slot) return { skipped: true, reason: 'no-worker-slot' };
      const ok = await winDriver.placeWindow(snap.hwnd, slot);
      if (ok) {
        slotLastUsed.set(slot.index, now());
        lastRaiseByHwnd.set(String(snap.hwnd), now());
        rememberBinding({ pid: cleanPid, hwnd: snap.hwnd, role, slotIndex: slot.index, nodeId, sessionId: resume || '' });
      }
      return { ok, role, hwnd: snap.hwnd, slot };
    };

    const next = placeChain.then(run, run);
    placeChain = next.catch(() => {});
    return next;
  }

  // Event-driven auto-raise for active non-master mesh sessions on the worker monitor.
  async function onSessionActivity(session, eventType) {
    if (platform !== 'win32' || !session) return { skipped: true, reason: 'invalid' };
    const role = classifySessionRole(session);
    if (role !== 'worker') return { skipped: true, reason: 'not-worker' };

    const cfg = getCfg();
    const t = now();
    let hwnd = sessionToHwnd.get(session.id)
      || (session.mesh && session.mesh.nodeId && nodeToHwnd.get(session.mesh.nodeId))
      || (session.claudePid && pidToHwnd.get(session.claudePid) && pidToHwnd.get(session.claudePid).hwnd)
      || '';

    const lastAt = hwnd ? (lastRaiseByHwnd.get(String(hwnd)) || 0) : 0;
    if (!shouldAutoRaise({ role, eventType, lastRaiseAt: lastAt, now: t, cfg })) {
      return { skipped: true, reason: 'filtered-or-cooldown' };
    }
    if (lastGlobalRaiseAt > 0 && t - lastGlobalRaiseAt < Math.min(800, cfg.worker.raiseCooldownMs)) {
      return { skipped: true, reason: 'global-throttle' };
    }

    if (hwnd && !sessionToHwnd.has(session.id)) sessionToHwnd.set(session.id, String(hwnd));

    if (!hwnd) {
      const pid = Number.isInteger(session.claudePid) && session.claudePid > 0 ? session.claudePid : 0;
      if (!pid || pendingRaiseLookups.has(session.id)) return { skipped: true, reason: 'no-hwnd' };
      pendingRaiseLookups.add(session.id);
      try {
        const snap = await winDriver.inspectAndFind(pid, 0);
        if (!snap || !snap.hwnd) return { skipped: true, reason: 'lookup-miss' };
        const { workerScreen } = pickDisplays(snap.screens, cfg);
        if (workerScreen) lastWorkerArea = workerScreen.workArea || workerScreen.bounds;
        hwnd = snap.hwnd;
        rememberBinding({
          pid,
          hwnd,
          role: 'worker',
          slotIndex: -1,
          nodeId: session.mesh && session.mesh.nodeId ? session.mesh.nodeId : '',
          sessionId: session.id,
        });
      } finally {
        pendingRaiseLookups.delete(session.id);
      }
    }

    if (!lastWorkerArea) {
      const snap = await winDriver.inspectAndFind(0, 0);
      if (snap && snap.screens.length) {
        const { workerScreen } = pickDisplays(snap.screens, cfg);
        if (workerScreen) lastWorkerArea = workerScreen.workArea || workerScreen.bounds;
      }
    }
    if (!lastWorkerArea) return { skipped: true, reason: 'no-worker-display' };

    const tRaise = now();
    const prevAt = lastRaiseByHwnd.get(String(hwnd)) || 0;
    if (!shouldAutoRaise({ role, eventType, lastRaiseAt: prevAt, now: tRaise, cfg })) {
      return { skipped: true, reason: 'cooldown' };
    }

    lastRaiseByHwnd.set(String(hwnd), tRaise);
    lastGlobalRaiseAt = tRaise;
    const status = await winDriver.raiseWindow(hwnd, lastWorkerArea);
    if (status === 'gone') {
      sessionToHwnd.delete(session.id);
      if (session.mesh && session.mesh.nodeId) nodeToHwnd.delete(session.mesh.nodeId);
    }
    return { ok: status === 'ok', status, hwnd };
  }

  function onSessionEnded(sessionId, nodeId = '') {
    const h = sessionToHwnd.get(sessionId);
    sessionToHwnd.delete(sessionId);
    if (nodeId) nodeToHwnd.delete(nodeId);
    if (h) {
      lastRaiseByHwnd.delete(h);
      for (const [p, info] of pidToHwnd) {
        if (info && info.hwnd === h) pidToHwnd.delete(p);
      }
    }
  }

  return {
    onLaunched,
    onSessionActivity,
    onSessionEnded,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  ACTIVE_EVENTS,
  normalizeConfig,
  loadConfig,
  classifyMeshRole,
  classifySessionRole,
  pickDisplays,
  computeGridSlots,
  chooseWorkerSlot,
  computeMasterLayers,
  chooseMasterLayer,
  shouldAutoRaise,
  createMeshWindowLayout,
};
