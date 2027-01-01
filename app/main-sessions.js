'use strict';
// Session table, transcript chat polling, permission cards, and loopback HTTP server (127.0.0.1:3940) for app/main.js.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createRemoteControl, cleanMeshEnv } = require('./remote-control');
const { createMeshWindowLayout } = require('./mesh-window-layout');
const { createLocator } = require('./session-locate');
const { lineage } = require('./running-sessions');
const transcript = require('./transcript');
const codexRecords = require('./codex-records');
const codexSessions = require('./codex-sessions');
const opencodeRecords = require('./opencode-records');
const agyRecords = require('./agy-records');
const agySessions = require('./agy-sessions');
const kiroRecords = require('./kiro-records');
const kiroSessions = require('./kiro-sessions');
const opencode = require('./opencode');
const { focusTerminal } = require('./focus-terminal');
const { createPermissions } = require('./permissions');
const { normalizeSession } = require('./session-source');
const { PERM_END, createControlGuard, createCliUpdateTracker } = require('./control-guard');
const { createSnapshotStore, roleCategoryOf, modelStringForLaunch } = require('./session-snapshot');
const { sleep } = require('./cli-common');

const WORKING = new Set(['message', 'thinking', 'reading', 'error']);
const TERMINAL_IDLE_STATES = new Set(['done', 'idle', 'paused', 'ended']);
const START_HOOK_EVENTS = new Set(['SessionStart', 'agentSpawn', 'AgentSpawn']);
const STALE_WORK_MS = 10 * 60e3, WAIT_SHOW_MS = 10 * 60e3, AUTOHIDE_MS = 25e3;
const KEEP_MS = +process.env.AME_KEEP_MS || 20 * 60e3;
const ALIVE_CHECK_MS = +process.env.AME_ALIVE_CHECK_MS || 30 * 60e3;
const GONE_CHECK_MS = 2 * 60e3;
const CHAT_KEEP_MS = 12 * 3600e3;

const apiId = (v) => (typeof v === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(v) ? v : '');
const meshId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,60}$/.test(v) ? v : '');
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function createSessionRuntime({
  app,
  ipcMain,
  screen,
  port,
  settings,
  save = () => {},
  bridge,
  getWin,
  getBubbleWin,
  chatMode,
  folded,
  placeBubble,
  hideBubble,
  sendPanel,
  keepAmeOnTop,
  morning,
  mailNotice,
  quotaNotice,
  queryMeshRoles = null,
  translateTitles = null,
  onRestoreChanged = () => {},
}) {
  const sessions = new Map();
  const chats = new Map();
  const pendingMeshLaunches = [];
  const meshRoleCache = new Map(); // sessionId -> { projectId, projectName, nodeId, role, alias }
  const watchedSessionPids = new Set(); // PIDs subscribed to OS kernel Process.Exited events via bridge
  const titleZhCache = new Map(); // English title -> Chinese title
  const titleFailAt = new Map(); // English title -> ts
  const titleQueue = new Set();
  let titleQueueTimer = null;
  let titleTranslating = false;
  let chatSel = null;
  let hideTimer = null;
  let cachedMachine = '';
  let cachedMachineAt = 0;
  let restoringBatch = false;
  let roleSyncRunning = false;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const normTitle = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  function needsTitleZh(raw) {
    const s = normTitle(raw);
    if (s.length < 4 || /[\u4e00-\u9fff]/.test(s) || UUID_RE.test(s) || /^(?:[A-Za-z]:[\\/]|[\\/])/.test(s)) return false;
    return (s.match(/[A-Za-z]{2,}/g) || []).length >= 2;
  }

  async function flushTitleQueue() {
    if (titleTranslating || typeof translateTitles !== 'function' || !titleQueue.size) return;
    const batch = [...titleQueue].slice(0, 24);
    for (const k of batch) titleQueue.delete(k);
    titleTranslating = true;
    try {
      const r = await translateTitles(batch);
      const map = r && r.ok && r.map && typeof r.map === 'object' ? r.map : null;
      let changed = false;
      const nowTs = Date.now();
      for (const k of batch) {
        const zh = map && typeof map[k] === 'string' ? normTitle(map[k]).slice(0, 60) : '';
        if (zh) {
          if (titleZhCache.get(k) !== zh) {
            titleZhCache.set(k, zh);
            changed = true;
          }
          titleFailAt.delete(k);
        } else {
          titleFailAt.set(k, nowTs);
        }
      }
      if (changed) {
        pushBubble(null);
        onRestoreChanged();
      }
    } catch {
      const nowTs = Date.now();
      for (const k of batch) titleFailAt.set(k, nowTs);
    } finally {
      titleTranslating = false;
      if (titleQueue.size) {
        titleQueueTimer = setTimeout(() => { titleQueueTimer = null; flushTitleQueue(); }, 400);
        if (titleQueueTimer.unref) titleQueueTimer.unref();
      }
    }
  }

  function displayTitleOf(provider, rawTitle) {
    const k = normTitle(rawTitle);
    if (!k) return '';
    if (provider !== 'agy' || !needsTitleZh(k)) return k;
    const hit = titleZhCache.get(k);
    if (hit) return hit;
    if (typeof translateTitles === 'function' && !titleQueue.has(k)) {
      const fAt = titleFailAt.get(k) || 0;
      if (!fAt || Date.now() - fAt >= 60000) {
        titleQueue.add(k);
        if (!titleQueueTimer) {
          titleQueueTimer = setTimeout(() => { titleQueueTimer = null; flushTitleQueue(); }, 250);
          if (titleQueueTimer.unref) titleQueueTimer.unref();
        }
      }
    }
    return k;
  }

  const snapshotStore = createSnapshotStore({
    file: path.join(app.getPath('home'), '.ametyping', 'session-snapshot.json'),
    home: app.getPath('home'),
  });
  snapshotStore.loadBoot();

  function restorableList() {
    return snapshotStore.listPending(sessions).map((item) => ({
      ...item,
      label: displayTitleOf(item.provider, item.title) || item.project || (item.provider === 'codex' ? 'Codex' : item.provider === 'opencode' ? 'OpenCode' : item.provider === 'agy' ? 'Antigravity' : item.provider === 'kiro' ? 'Kiro' : 'Claude'),
    }));
  }

  function restorableSummary() {
    const items = restorableList().filter((x) => x.cwdExists);
    const primary = items.filter((x) => x.roleCategory !== 'worker').length;
    return { primary, total: items.length };
  }

  function applyCachedRole(s) {
    if (!s || !s.id) return false;
    const hit = meshRoleCache.get(s.id) || (s.rawSession && meshRoleCache.get(s.rawSession));
    if (!hit) return false;
    const next = {
      projectId: hit.projectId,
      ...(hit.nodeId ? { nodeId: hit.nodeId } : {}),
      ...(hit.role ? { role: hit.role } : {}),
      ...(hit.alias ? { alias: hit.alias } : {}),
      ...(hit.projectName ? { projectName: hit.projectName } : {}),
    };
    if (JSON.stringify(s.mesh || null) === JSON.stringify(next)) return false;
    s.mesh = next;
    return true;
  }

  async function refreshMeshRoles() {
    if (typeof queryMeshRoles !== 'function' || roleSyncRunning) return false;
    roleSyncRunning = true;
    try {
      const r = await queryMeshRoles(localMachineName());
      if (!r || !r.ok || !Array.isArray(r.roles)) return false;
      meshRoleCache.clear();
      for (const item of r.roles) {
        if (item && item.sessionId) meshRoleCache.set(String(item.sessionId), item);
      }
      let changed = false;
      for (const s of sessions.values()) {
        if (applyCachedRole(s)) changed = true;
      }
      if (snapshotStore.applyMeshRoles(r.roles)) changed = true;
      if (changed) {
        snapshotStore.syncLive(sessions, { parked: sessionLineage().parked });
        pushBubble(null);
        onRestoreChanged();
      }
      return changed;
    } catch {
      return false;
    } finally {
      roleSyncRunning = false;
    }
  }

  function localMachineName() {
    if (cachedMachine && Date.now() - cachedMachineAt < 30000) return cachedMachine;
    cachedMachineAt = Date.now();
    const candidates = [
      process.env.AME_AGENT_CONFIG,
      path.join(app.getPath('home'), '.ametyping', 'agent.json'),
      path.join(__dirname, '..', 'remote', 'agent', 'agent.json'),
    ].filter(Boolean);
    for (const f of candidates) {
      try {
        const c = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (c && typeof c.name === 'string' && c.name.trim()) {
          cachedMachine = c.name.trim();
          return cachedMachine;
        }
      } catch {}
    }
    cachedMachine = os.hostname() || '';
    return cachedMachine;
  }

  function matchPendingMesh(cwd) {
    const now = Date.now();
    for (let i = pendingMeshLaunches.length - 1; i >= 0; i--) {
      if (now - pendingMeshLaunches[i].at > 90000) pendingMeshLaunches.splice(i, 1);
    }
    if (!cwd) return null;
    const nc = normPath(cwd);
    const hit = pendingMeshLaunches.find((x) => normPath(x.cwd) === nc);
    return hit ? hit.mesh : null;
  }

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

  function syncRecordTitle(s, force = false) {
    if (!s || !s.rawSession) return false;
    const recMod = PROVIDER_RECORDS[s.provider];
    if (!recMod || typeof recMod.titleOf !== 'function') return false;
    // Codex caches session_index.jsonl by mtimeMs and agy caches conversation_summaries.db by mtime+wal,
    // so re-checking is cheap and picks up /rename or newly generated official agy titles.
    if (s.provider !== 'codex' && s.provider !== 'agy' && s.title) return false;
    const now = Date.now();
    if (!force && now - (s.titleCheckedAt || 0) < 3000) return false;
    s.titleCheckedAt = now;
    let t = '';
    try { t = String(recMod.titleOf(s.rawSession) || '').trim().slice(0, 60); } catch {}
    if (!t || t === s.title) return false;
    s.title = t;
    const reg = PROVIDER_REGISTRIES[s.provider];
    if (reg) reg.remember(s);
    return true;
  }

  function sessionLabel(s) {
    syncRecordTitle(s);
    if (s.title) return displayTitleOf(s.provider, s.title);
    const same = [...sessions.values()].filter((o) => o.provider === s.provider && o.project === s.project && !o.title);
    const base = s.project || (s.provider === 'codex' ? 'Codex' : s.provider === 'opencode' ? 'OpenCode' : s.provider === 'agy' ? 'Antigravity' : s.provider === 'kiro' ? 'Kiro' : 'Claude');
    return same.length > 1 ? `${base} #${String(s.rawSession || s.id).slice(0, 4)}` : base;
  }

  let lineageAt = 0, lineageNow = { bg: new Set(), parked: new Set() };
  function sessionLineage() {
    if (Date.now() - lineageAt > 3000) {
      lineageAt = Date.now();
      try { lineageNow = lineage(app.getPath('home'), pidAlive); } catch {}
    }
    return lineageNow;
  }

  const listed = () => {
    const { parked } = sessionLineage();
    return [...sessions.values()].filter((s) => !parked.has(s.id));
  };

  function replyVia(s) {
    if (s.state === 'ended') return 'resume';
    if (s.headless) return 'busy';
    if (s.provider === 'opencode') return s.claudePid ? 'terminal' : 'unknown';
    if (s.claudePid && s.codexDaemon) return 'codex-api';
    if (s.claudePid && s.terminal) return 'terminal';
    return s.claudePid ? 'none' : 'unknown';
  }

  const permissions = createPermissions((sid, end) => {
    const s = sessions.get(sid), say = end && PERM_END[end.why];
    if (s && !permissions.list(sid).length) {
      if (end && end.why === 'decided') {
        const isAllow = end.choice === 'allow' || end.choice === 'always' || end.choice === 'answer' || end.choice === 'chat';
        s.asking = false;
        if (s.state === 'waiting') {
          onClaudeEvent(isAllow ? 'thinking' : 'idle', { session: sid, asking: false, forceIdle: !isAllow, text: `${say(end)}：${end.tool}` });
        } else {
          pushBubble(null);
        }
      } else if (end && (end.why === 'closed' || end.why === 'defer' || end.why === 'timeout')) {
        s.asking = false;
        if (s.state === 'waiting') {
          const label = say ? `${say(end)}：${end.tool}` : (end.why === 'defer' ? `已交回终端处理：${end.tool}` : `确认已超时：${end.tool}`);
          onClaudeEvent('idle', { session: sid, asking: false, forceIdle: true, text: label });
        } else {
          pushBubble(null);
        }
      } else if (say && s.state === 'waiting') {
        s.asking = false;
        onClaudeEvent('thinking', { session: sid, asking: false, text: `${say(end)}：${end.tool}` });
      } else {
        s.asking = false;
        pushBubble(null);
      }
    } else {
      pushBubble(null);
    }
    if (end && end.why === 'decided') {
      const win = getWin();
      if (win && !win.isDestroyed()) {
        const isAllow = end.choice === 'allow' || end.choice === 'always' || end.choice === 'answer' || end.choice === 'chat';
        win.webContents.send('claude', isAllow ? 'approved' : 'denied');
      }
    }
  });

  ipcMain.handle('permission-decide', (e, id, choice, extra) => {
    const bubbleWin = getBubbleWin();
    if (!bubbleWin || bubbleWin.isDestroyed() || e.sender !== bubbleWin.webContents) return { ok: false };
    return { ok: permissions.decide(id, choice, extra) };
  });
  app.on('before-quit', () => {
    snapshotStore.freeze();
    permissions.clear();
  });

  function syncExitWatches() {
    if (!bridge || typeof bridge.watchExit !== 'function') return;
    const activePids = new Set();
    for (const s of sessions.values()) {
      if (!s || !s.claudePid || s.headless || s.state === 'ended' || s.provider === 'opencode') continue;
      const pid = s.claudePid | 0;
      if (pid <= 0) continue;
      activePids.add(pid);
      if (!watchedSessionPids.has(pid)) {
        watchedSessionPids.add(pid);
        bridge.watchExit(pid).catch(() => { watchedSessionPids.delete(pid); });
      }
    }
    for (const pid of [...watchedSessionPids]) {
      if (!activePids.has(pid)) {
        watchedSessionPids.delete(pid);
        if (typeof bridge.unwatchExit === 'function') bridge.unwatchExit(pid).catch(() => {});
      }
    }
  }

  if (bridge && typeof bridge.onExit === 'function') {
    bridge.onExit((pid) => {
      watchedSessionPids.delete(pid);
      const gone = [];
      for (const [id, s] of sessions) {
        if (s && s.claudePid === pid && !s.headless && s.state !== 'ended' && s.provider !== 'opencode') {
          gone.push(id);
        }
      }
      for (const id of gone) {
        permissions.advance({ session: id, hookEvent: 'SessionEnd' });
        onClaudeEvent('quit', { session: id });
      }
    });
  }

  function pushBubble(changedId) {
    syncExitWatches();
    const { bg, parked } = sessionLineage();
    snapshotStore.syncLive(sessions, { parked });
    const bubbleWin = getBubbleWin();
    if (!bubbleWin || bubbleWin.isDestroyed()) { sendPanel(); return; }
    const chatUi = chatMode() || settings.panelMode === 'pchan';
    const list = listed().sort((x, y) => x.born - y.born).map((s) => ({
      id: s.id, label: sessionLabel(s), project: s.project, state: s.state, asking: Boolean(s.asking || permissions.list(s.id).length > 0), ...(s.replyWaiting && !s.asking && !permissions.list(s.id).length ? { replyWaiting: true } : {}), lines: s.lines, steps: s.steps, t0: s.t0, last: s.last, bg: bg.has(s.id),
      provider: s.provider, via: replyVia(s), canFocus: Boolean(!s.codexDaemon && s.claudePid && s.state !== 'ended' && !s.headless), permissions: permissions.list(s.id), ai: s.ai || undefined, model: s.model || undefined,
      mesh: s.mesh || undefined, roleCategory: roleCategoryOf(s),
    }));
    const restorable = restorableList();
    sendPanel();
    if (!list.length && !restorable.length && !chatUi) { hideBubble(); return; }
    bubbleWin.webContents.send('bubble-state', {
      sessions: list,
      restorable,
      filter: settings.bubbleFilter === 'primary' ? 'primary' : 'all',
      changedId,
      mode: chatUi ? 'chat' : settings.panelMode,
      sound: settings.petSound !== false,
      machine: localMachineName(),
      shade: settings.shade || '',
    });
    if (changedId && settings.panelMode !== 'off') {
      placeBubble();
      if (!folded() && !bubbleWin.isVisible()) bubbleWin.showInactive();
      keepAmeOnTop();
    }
    clearTimeout(hideTimer);
    if (!chatUi && !list.some((s) => WORKING.has(s.state) || s.state === 'waiting' || s.permissions.length)) {
      hideTimer = setTimeout(function check() {
        const bw = getBubbleWin();
        if (!bw || bw.isDestroyed()) return;
        const c = screen.getCursorScreenPoint(), bb = bw.getBounds();
        const over = c.x >= bb.x && c.x < bb.x + bb.width && c.y >= bb.y && c.y < bb.y + bb.height;
        if (over) hideTimer = setTimeout(check, 3000); else hideBubble();
      }, AUTOHIDE_MS);
    }
  }

  const anyWorking = (exceptId) => [...sessions.values()].some((s) => s.id !== exceptId && WORKING.has(s.state));
  const { locate: locateSession, procAlive } = createLocator({ bridge, onChange: () => pushBubble(null) });

  function onClaudeEvent(type, d) {
    const win = getWin();
    const id = d.session || 'unknown', t = Date.now();
    if (type === 'quit') {
      const q = sessions.get(id);
      meshWindowLayout.onSessionEnded(id, q && q.mesh && q.mesh.nodeId ? q.mesh.nodeId : '');
      if (q && q.provider === 'codex') codexSessions.forget(q.rawSession);
      if (q && q.provider === 'agy') agySessions.forget(q.rawSession);
      if (q && q.provider === 'kiro') kiroSessions.forget(q.rawSession);
      if (chatMode() && q) { q.state = 'ended'; q.claudePid = null; q.headless = false; q.fromPid = null; q.last = t; }
      else sessions.delete(id);
      if (win && !win.isDestroyed() && ![...sessions.values()].some((s) => WORKING.has(s.state))) win.webContents.send('claude', 'idle');
      return pushBubble(null);
    }
    let s = sessions.get(id);
    if (!s) {
      s = { id, provider: d.provider || 'claude', rawSession: d.rawSession || id, project: '', state: 'idle', lines: [], steps: 0, t0: t, last: t, born: t };
      sessions.set(id, s);
    }
    s.dormant = false;
    if (d.project && !((d.provider === 'codex' || d.provider === 'agy') && d.agentId)) s.project = String(d.project).slice(0, 40);
    if (d.title) s.title = String(d.title).slice(0, 60);
    syncRecordTitle(s);
    if (d.transcript) s.transcript = String(d.transcript);
    if (d.cwd && !((d.provider === 'codex' || d.provider === 'agy') && d.agentId)) s.cwd = String(d.cwd);
    if (meshId(d.projectId)) {
      const prevRole = s.mesh && s.mesh.role;
      const roleVal = typeof d.nodeRole === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(d.nodeRole) ? d.nodeRole.toLowerCase() : prevRole;
      s.mesh = {
        projectId: meshId(d.projectId),
        ...(meshId(d.nodeId) ? { nodeId: meshId(d.nodeId) } : {}),
        ...(roleVal ? { role: roleVal } : {}),
      };
    } else if (!s.mesh && s.cwd) {
      const pm = matchPendingMesh(s.cwd);
      if (pm) s.mesh = pm;
    }
    applyCachedRole(s);
    if (d.model) s.model = d.model;
    if (d.ai) s.ai = d.ai;
    if (s.provider === 'agy' && !d.model && s.transcript && !(s.modelReadAt > t - 15000)) {
      s.modelReadAt = t;
      try { const m = agyRecords.metaOf(s.transcript); if (m && m.model) { s.model = m.model; s.ai = m.ai || s.ai; } } catch {}
    }
    if (apiId(d.api)) s.api = apiId(d.api);
    if (s.provider === 'opencode' && Number.isInteger(d.pid) && d.pid > 0) {
      s.claudePid = d.pid; s.fromPid = null; s.headless = false; s.terminal = true;
    }
    codexSessions.remember(s);
    agySessions.remember(s);
    kiroSessions.remember(s);
    if (type === 'meta') { s.last = t; pushBubble(null); return; }
    // Guard against out-of-order async hooks (e.g. Claude Code PostToolUse arriving after Stop, or late Notification):
    // metadata above is still merged, while stale state transitions are dropped.
    const evAt = Number(d.eventAt) || 0;
    if (evAt > 0 && s.lastEventAt > 0 && evAt < s.lastEventAt) {
      pushBubble(null);
      return;
    }
    if (evAt > 0 && (!s.lastEventAt || evAt > s.lastEventAt)) s.lastEventAt = evAt;
    const hasOpenPerms = permissions.list(id).length > 0;
    if (type === 'idle') {
      s.last = t;
      s.compacting = false;
      const preserveReplyWait = s.state === 'waiting' && s.replyWaiting === true && !hasOpenPerms && !d.compacting && !d.bgWaiting
        && (d.hookEvent === 'session.idle' || d.hookEvent === 'Notification');
      const isStartup = START_HOOK_EVENTS.has(d.hookEvent) && d.forceIdle !== true;
      if (!preserveReplyWait && (!isStartup || s.state === 'ended' || s.state === 'idle' || d.compacting)) {
        s.state = 'idle';
        s.bgWaiting = Boolean(d.bgWaiting === true);
        if (!hasOpenPerms) s.asking = false;
        s.replyWaiting = false;
      }
      if (d.text && !preserveReplyWait) {
        const prevLine = s.lines[s.lines.length - 1];
        const txt = String(d.text).slice(0, 300);
        if (!(prevLine && prevLine.text === txt)) s.lines.push({ text: txt, t, type: 'idle' });
        s.lines = s.lines.slice(-60);
      }
      if (!preserveReplyWait && win && !win.isDestroyed() && !anyWorking(id)) win.webContents.send('claude', 'idle');
      return pushBubble(null);
    }
    // Background subagent / /btw tool activity must not pull an already finished/idle parent session back to working.
    if (d.agentId && TERMINAL_IDLE_STATES.has(s.state) && type !== 'waiting') {
      const text = d.text ? String(d.text).slice(0, 300) : '';
      const lastLine = s.lines[s.lines.length - 1];
      if (text && !(lastLine && lastLine.text === text)) s.lines.push({ text, t, type });
      s.lines = s.lines.slice(-60);
      return pushBubble(null);
    }
    if (d.compacting === true) {
      if (s.state === 'done' || s.state === 'idle') { s.steps = 0; s.t0 = t; }
      s.compacting = true;
    } else if (type === 'message' || d.tool || d.hookEvent === 'PreToolUse' || d.hookEvent === 'PostToolUse') {
      s.compacting = false;
    }
    // Pure /compact maintenance turn finishing with 0 tool steps: settle quietly to idle without firing done/tada
    if (type === 'done' && s.compacting && s.steps === 0) {
      s.compacting = false;
      s.state = 'idle';
      s.bgWaiting = false;
      if (!hasOpenPerms) s.asking = false;
      s.replyWaiting = false;
      s.last = t;
      const prevLine = s.lines[s.lines.length - 1];
      if (!(prevLine && prevLine.text === '上下文已压缩')) s.lines.push({ text: '上下文已压缩', t, type: 'idle' });
      s.lines = s.lines.slice(-60);
      if (win && !win.isDestroyed()) win.webContents.send('claude', anyWorking(id) ? 'thinking' : 'idle');
      return pushBubble(null);
    }
    if (type === 'message' || s.state === 'done') { s.steps = 0; s.t0 = t; if (type === 'message' && s.lines.length) s.lines.push({ sep: true, t }); }
    if ((type === 'thinking' || type === 'reading') && !d.compacting) s.steps++;
    s.state = (type === 'error' && d.turnEnded === true) ? 'idle' : type; s.last = t;
    s.bgWaiting = false;
    if (s.state === 'waiting') {
      if (typeof d.asking === 'boolean') s.asking = d.asking || hasOpenPerms;
      else s.asking = hasOpenPerms || Boolean(d.text && /确认/.test(String(d.text)));
      s.replyWaiting = !s.asking && Boolean(d.replyWaiting === true);
    } else {
      if (!hasOpenPerms) s.asking = false;
      s.replyWaiting = false;
    }
    const text = d.text ? String(d.text).slice(0, 300) : '';
    const lastLine = s.lines[s.lines.length - 1];
    if (text && !(lastLine && lastLine.text === text)) s.lines.push({ text, t, type });
    s.lines = s.lines.slice(-60);
    if (win && !win.isDestroyed()) {
      if (type === 'done') win.webContents.send('claude', anyWorking(id) ? 'done-partial' : 'done');
      else if (type === 'waiting') win.webContents.send('claude', s.replyWaiting && !s.asking ? 'reply-waiting' : 'waiting');
      else win.webContents.send('claude', type === 'paused' ? (anyWorking(id) ? 'thinking' : 'idle') : type);
    }
    meshWindowLayout.onSessionActivity(s, type).catch(() => {});
    if (text || type === 'done') pushBubble(id);
  }

  // Point-in-time dead PID sweep (used only on-demand before rose dome preview/lock; normal teardown is event-driven via bridge.onExit)
  function pruneDeadPids() {
    const dead = [];
    for (const [id, s] of sessions) {
      if (!s || !s.claudePid || s.headless || s.state === 'ended') continue;
      const alive = s.provider === 'opencode'
        ? Boolean(opencode.metaOf(s.rawSession, app.getPath('home')))
        : pidAlive(s.claudePid);
      if (!alive) dead.push(id);
    }
    for (const id of dead) {
      permissions.advance({ session: id, hookEvent: 'SessionEnd' });
      onClaudeEvent('quit', { session: id });
    }
    return dead.length;
  }

  // Expire stale states and drop long-inactive sessions
  setInterval(() => {
    const win = getWin();
    if (!win || win.isDestroyed()) return;
    const t = Date.now();
    let changed = false;
    let titleChanged = false;
    for (const [id, s] of sessions) {
      if (syncRecordTitle(s)) titleChanged = true;
      if (WORKING.has(s.state) && t - s.last > STALE_WORK_MS) { s.state = 'idle'; changed = true; }
      if (s.claudePid && !s.headless && !s.checking && s.state !== 'ended' && t - s.last > 60e3 && t - (s.aliveAt || 0) > GONE_CHECK_MS) {
        s.checking = true; s.aliveAt = t;
        const checkAlive = s.provider === 'opencode'
          ? Promise.resolve(Boolean(opencode.metaOf(s.rawSession, app.getPath('home'))))
          : procAlive(s.claudePid);
        checkAlive.then((alive) => {
          s.checking = false;
          if (!alive && sessions.get(id) === s) {
            permissions.advance({ session: id, hookEvent: 'SessionEnd' });
            onClaudeEvent('quit', { session: id });
          }
        });
      }
      if (s.state === 'waiting' && !s.replyWaiting && t - s.last > WAIT_SHOW_MS && !permissions.list(id).length) { s.state = 'idle'; s.asking = false; changed = true; }
      if (t - s.last > (chatMode() ? CHAT_KEEP_MS : KEEP_MS) && !s.dormant && !s.checking) {
        if (!s.claudePid) { sessions.delete(id); chats.delete(id); changed = true; continue; }
        s.checking = true;
        procAlive(s.claudePid).then((alive) => {
          s.checking = false;
          if (sessions.get(id) !== s) return;
          if (alive) { s.dormant = true; s.aliveAt = Date.now(); } else { sessions.delete(id); chats.delete(id); }
          pushBubble(null);
        });
      }
      if (s.dormant && s.claudePid && !s.checking && t - (s.aliveAt || 0) > ALIVE_CHECK_MS) {
        s.checking = true; s.aliveAt = t;
        procAlive(s.claudePid).then((alive) => {
          s.checking = false;
          if (!alive && sessions.get(id) === s) { sessions.delete(id); chats.delete(id); pushBubble(null); }
        });
      }
    }
    if (changed) {
      if (![...sessions.values()].some((s) => WORKING.has(s.state))) win.webContents.send('claude', 'idle');
      pushBubble(null);
    } else if (titleChanged) {
      pushBubble(null);
    }
  }, 5000);

  // ---- Chat mode: full conversation + /btw replies ----
  function findTranscript(id) {
    const root = path.join(app.getPath('home'), '.claude', 'projects');
    try {
      for (const d of fs.readdirSync(root)) {
        const f = path.join(root, d, `${id}.jsonl`);
        if (fs.existsSync(f)) return f;
      }
    } catch {}
    return null;
  }

  function pushChat(force) {
    const bubbleWin = getBubbleWin();
    const liveS = chatSel && sessions.get(chatSel);
    const snapS = !liveS && chatSel ? snapshotStore.getPending(chatSel) : null;
    const s = liveS || snapS;
    const chatUi = chatMode() || settings.panelMode === 'pchan';
    if (!s || !chatUi || !bubbleWin || bubbleWin.isDestroyed() || !bubbleWin.isVisible()) return;
    const recMod = PROVIDER_RECORDS[s.provider];
    if (recMod) {
      if (liveS && syncRecordTitle(liveS, force)) pushBubble(null);
      if (!s.transcript && (snapS || Date.now() - (s.lookedAt || 0) > 5000)) {
        if (liveS) s.lookedAt = Date.now();
        s.transcript = recMod.fileOf(s.rawSession);
      }
    }
    if (recMod && !s.transcript) {
      if (force || (liveS && s.chatPushed !== s.last)) {
        if (liveS) s.chatPushed = s.last;
        const banner = snapS
          ? '关机前会话（未找到本地聊天记录，可直接点击右上角「恢复终端」）'
          : (s.provider === 'codex' ? 'Codex 实时进度' : s.provider === 'opencode' ? 'OpenCode 实时进度' : s.provider === 'agy' ? 'Antigravity 实时进度' : 'Kiro 实时进度');
        bubbleWin.webContents.send('chat-log', {
          id: s.id,
          msgs: [
            { role: 'sys', text: banner, t: s.born || s.last || Date.now() },
            ...((s.lines || []).filter((l) => !l.sep).map((l) => ({ role: 'sys', text: l.text, t: l.t }))),
          ],
        });
      }
      return;
    }
    if (!s.transcript && s.provider === 'claude') s.transcript = findTranscript(s.id);
    if (!s.transcript) {
      if (snapS && force) {
        bubbleWin.webContents.send('chat-log', {
          id: s.id,
          msgs: [{ role: 'sys', text: '关机前会话（未找到本地聊天记录，可直接点击右上角「恢复终端」）', t: s.last || Date.now() }],
        });
      }
      return;
    }
    let c = chats.get(s.id);
    if (!c || c.file !== s.transcript) { c = { file: s.transcript }; chats.set(s.id, c); }
    let changed = false;
    try { changed = transcript.poll(c, recMod ? recMod.recordsOf : undefined); } catch (e) { console.error('transcript: ' + e.message); }
    if (liveS && c.title && !s.title) { s.title = String(c.title).slice(0, 60); pushBubble(null); }
    if ((changed || force) && c.msgs) bubbleWin.webContents.send('chat-log', { id: s.id, msgs: c.msgs.slice(-200) });
  }
  setInterval(() => pushChat(false), 1000);

  function btwToChat(s, it) {
    const bubbleWin = getBubbleWin();
    const c = chats.get(s.id);
    if (!c || !c.msgs) return;
    const add = [];
    if (!it.shownQ) { it.shownQ = true; add.push({ role: 'user', text: '/btw ' + it.q, t: it.t }); (c.msgs.btwAsked = c.msgs.btwAsked || new Set()).add('/btw ' + it.q); }
    if (it.a && !it.shownA) { it.shownA = true; add.push({ role: 'btw', text: it.a, t: it.ta }); }
    if (!add.length) return;
    transcript.mergeRecords(c.msgs, add);
    if (chatSel === s.id && bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.webContents.send('chat-log', { id: s.id, msgs: c.msgs.slice(-200) });
  }
  ipcMain.on('chat-select', (_e, id) => { chatSel = id; pushChat(true); });

  const cliUpdates = createCliUpdateTracker();
  const meshWindowLayout = createMeshWindowLayout({
    sessions,
    home: () => app.getPath('home'),
  });
  const { chatSend, chatKey, chatScreen, launch, btwList } = createRemoteControl({
    sessions,
    permissions,
    bridge,
    procAlive,
    pushBubble,
    home: () => app.getPath('home'),
    onBtw: btwToChat,
    onCliUpdate: cliUpdates.record,
    onWindowLaunched: (info) => meshWindowLayout.onLaunched(info),
  });
  ipcMain.handle('chat-send', (_e, id, text) => (String(text || '').trim() ? chatSend(id, String(text)) : { ok: false, msg: '' }));
  ipcMain.handle('bubble-focus-terminal', async (_e, id) => {
    const s = typeof id === 'string' && sessions.get(id);
    if (!s) return { ok: false, msg: '会话已不存在' };
    if (s.state === 'ended' || !s.claudePid) return { ok: false, msg: '该会话已结束或未关联本地终端进程' };
    return focusTerminal(s.claudePid, s.title || sessionLabel(s));
  });

  async function restoreOne(id) {
    const item = typeof id === 'string' ? snapshotStore.getPending(id) : null;
    if (!item) return { ok: false, msg: '该待恢复会话已不在列表里' };
    const existing = sessions.get(item.id);
    if (existing && existing.claudePid && await procAlive(existing.claudePid)) {
      snapshotStore.removePending(item.id, { markDismissed: false });
      pushBubble(null);
      onRestoreChanged();
      return { ok: true, alreadyOpen: true, msg: '这个会话已经开着了' };
    }
    if (!item.cwd || !fs.existsSync(item.cwd)) {
      return { ok: false, msg: `原文件夹已不存在：${item.cwd || '(空)'}` };
    }
    const apiArg = item.provider === 'claude' && item.api ? { id: item.api, local: true } : null;
    const meshEnv = item.mesh && item.mesh.projectId && item.mesh.nodeId
      ? {
          AME_PROJECT_ID: item.mesh.projectId,
          AME_NODE_ID: item.mesh.nodeId,
          ...(item.mesh.role ? { AME_NODE_ROLE: item.mesh.role } : {}),
        }
      : null;
    const modelArg = item.provider === 'opencode' ? '' : modelStringForLaunch(item);
    if (meshEnv) {
      pendingMeshLaunches.push({ cwd: item.cwd, mesh: item.mesh, at: Date.now() });
    }
    const res = await launch(item.cwd, '', item.id, item.provider, apiArg, meshEnv, modelArg);
    if (res && res.ok) {
      snapshotStore.removePending(item.id, { markDismissed: false });
      pushBubble(null);
      onRestoreChanged();
    }
    return res || { ok: false, msg: '恢复失败' };
  }

  async function restoreAll({ includeWorkers = false } = {}) {
    if (restoringBatch) return { ok: false, msg: '正在批量恢复中，请稍候…' };
    const candidates = restorableList().filter((item) => item.cwdExists && (includeWorkers || item.roleCategory !== 'worker'));
    if (!candidates.length) {
      return { ok: false, msg: includeWorkers ? '没有可恢复的会话' : '没有可恢复的主控或独立会话' };
    }
    restoringBatch = true;
    let launched = 0, skipped = 0, failed = 0;
    const errors = [];
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (i > 0) await sleep(650);
        const r = await restoreOne(candidates[i].id);
        if (r && r.ok) {
          if (r.alreadyOpen) skipped++;
          else launched++;
        } else {
          failed++;
          errors.push(`${candidates[i].label}：${(r && r.msg) || '失败'}`);
        }
      }
    } finally {
      restoringBatch = false;
      pushBubble(null);
      onRestoreChanged();
    }
    const msg = launched
      ? `已拉起 ${launched} 个终端窗口${skipped ? `，${skipped} 个已在运行` : ''}${failed ? `，${failed} 个失败` : ''}`
      : (skipped ? `${skipped} 个会话已经在运行中` : `未能拉起会话：${errors[0] || '请检查目录与环境'}`);
    return { ok: launched > 0 || (skipped > 0 && failed === 0), total: candidates.length, launched, skipped, failed, errors, msg };
  }

  function dismissRestorable(id) {
    const changed = typeof id === 'string' && id ? snapshotStore.removePending(id) : snapshotStore.dismissAll();
    if (changed) {
      pushBubble(null);
      onRestoreChanged();
    }
    return { ok: true, changed };
  }

  ipcMain.handle('bubble-set-filter', (_e, mode) => {
    const next = mode === 'primary' ? 'primary' : 'all';
    if (settings.bubbleFilter !== next) {
      settings.bubbleFilter = next;
      save();
    }
    pushBubble(null);
    return { ok: true, filter: next };
  });
  ipcMain.handle('bubble-restore-one', (_e, id) => restoreOne(id));
  ipcMain.handle('bubble-restore-all', (_e, opts) => restoreAll(opts || {}));
  ipcMain.handle('bubble-restore-dismiss', (_e, id) => dismissRestorable(id));

  setTimeout(() => { refreshMeshRoles().catch(() => {}); }, 2500);
  const roleTimer = setInterval(() => { refreshMeshRoles().catch(() => {}); }, 30000);
  if (roleTimer.unref) roleTimer.unref();

  // ---- Control & Hook HTTP server ----
  const { writeToken, removeToken, controlOk } = createControlGuard(port, () => app.getPath('home'));
  app.on('will-quit', removeToken);

  function controlState() {
    return listed().sort((x, y) => x.born - y.born).map((s) => ({
      id: s.id, label: sessionLabel(s), project: s.project, provider: s.provider, state: s.state, asking: Boolean(s.asking || permissions.list(s.id).length > 0), ...(s.replyWaiting && !s.asking && !permissions.list(s.id).length ? { replyWaiting: true } : {}), ...(s.bgWaiting ? { bgWaiting: true } : {}), steps: s.steps || 0, via: replyVia(s), bg: sessionLineage().bg.has(s.id),
      pid: s.claudePid || undefined, cwd: s.cwd || undefined,
      t0: s.t0, last: s.last, lines: s.lines.filter((l) => !l.sep).slice(-8), btw: btwList(s), api: s.api || undefined,
      ai: s.ai || undefined, model: s.model || undefined, mesh: s.mesh || undefined,
      perms: permissions.list(s.id).map((p) => ({
        id: p.id, provider: p.provider, tool: p.tool, cwd: p.cwd, subagent: p.subagent, always: p.always, ask: p.ask || undefined,
        input: JSON.stringify(p.input || {}, null, 2).slice(0, 8000),
      })),
    }));
  }

  async function onControl(req, res, body) {
    const out = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (!controlOk(req)) return out(403, { ok: false });
    if (req.method === 'GET' && req.url === '/control/state') {
      return out(200, { control: !!settings.remoteControl, sessions: controlState(), cliUpdates: cliUpdates.values() });
    }
    let d = {};
    try { d = JSON.parse(body || '{}'); } catch {}
    if (req.method === 'POST' && req.url === '/control/report') return out(200, { ok: morning().setNote(d) });
    if (req.method === 'POST' && req.url === '/control/quota') {
      if (settings.quotaBubble === false) return out(200, { ok: false, muted: true });
      return out(200, { ok: quotaNotice().add(d) });
    }
    if (req.method === 'POST' && req.url === '/control/mail') return out(200, { ok: mailNotice().add(d) });
    if (req.method === 'POST' && req.url === '/control/reminder') {
      const w = getWin();
      if (w && !w.isDestroyed() && d && typeof d.text === 'string' && d.text.trim()) {
        try { w.webContents.send('pet-reminder', d); } catch {}
        return out(200, { ok: true });
      }
      return out(200, { ok: false, msg: 'pet window not ready' });
    }
    if (req.method === 'POST' && req.url === '/control/shade') {
      const sh = typeof d.shade === 'string' && ['dusk', 'night', 'plum', 'desert', 'green'].includes(d.shade) ? d.shade : '';
      if (settings.shade !== sh) {
        settings.shade = sh;
        save();
        const bw = getBubbleWin();
        if (bw && !bw.isDestroyed()) bw.webContents.send('bubble-shade', sh);
      }
      return out(200, { ok: true, shade: sh });
    }
    if (req.method === 'POST' && req.url === '/control/title') {
      const s = typeof d.id === 'string' && sessions.get(d.id), t = typeof d.title === 'string' ? d.title.trim().slice(0, 60) : '';
      if (s && t && t !== s.title) {
        s.title = t;
        const reg = PROVIDER_REGISTRIES[s.provider];
        if (reg) reg.remember(s);
        pushBubble(null);
      }
      return out(200, { ok: !!s });
    }
    if (!settings.remoteControl) return out(200, { ok: false, msg: '桌宠菜单里没勾「允许远程控制」' });
    if (req.method === 'POST' && req.url === '/control/send') {
      const text = typeof d.text === 'string' ? d.text : '';
      if (typeof d.id !== 'string' || !text.trim() || text.length > 8000) return out(400, { ok: false, msg: '内容为空或太长' });
      return out(200, await chatSend(d.id, text, {
        deferIfBusy: d.deferIfBusy === true,
        allowQueueWhileBusy: d.allowQueueWhileBusy === true,
        interrupt: d.interrupt === true,
        noHeadless: d.noHeadless === true,
      }));
    }
    if (req.method === 'POST' && req.url === '/control/key') {
      if (typeof d.id !== 'string' || typeof d.key !== 'string') return out(400, { ok: false, msg: '无效请求' });
      return out(200, await chatKey(d.id, d.key, d.screen === true, d.hl === true));
    }
    if (req.method === 'POST' && req.url === '/control/screen') {
      if (typeof d.id !== 'string') return out(400, { ok: false, msg: '无效请求' });
      return out(200, await chatScreen(d.id, d.hl === true));
    }
    if (req.method === 'POST' && req.url === '/control/launch') {
      if (typeof d.cwd !== 'string' || !d.cwd || (d.prompt != null && typeof d.prompt !== 'string')) return out(400, { ok: false, msg: '无效请求' });
      const mEnv = cleanMeshEnv(d.meshEnv);
      if (mEnv && mEnv.AME_PROJECT_ID) {
        const meshInfo = {
          projectId: mEnv.AME_PROJECT_ID,
          ...(mEnv.AME_NODE_ID ? { nodeId: mEnv.AME_NODE_ID } : {}),
          ...(mEnv.AME_NODE_ROLE ? { role: mEnv.AME_NODE_ROLE.toLowerCase() } : {}),
        };
        pendingMeshLaunches.push({ cwd: d.cwd, mesh: meshInfo, at: Date.now() });
        if (typeof d.resume === 'string' && sessions.has(d.resume)) sessions.get(d.resume).mesh = meshInfo;
      }
      return out(200, await launch(d.cwd, d.prompt || '', typeof d.resume === 'string' ? d.resume : '', ['codex', 'opencode', 'agy', 'kiro'].includes(d.tool) ? d.tool : 'claude', d.api, d.meshEnv, d.model, d.effort));
    }
    if (req.method === 'POST' && req.url === '/control/decide') {
      if (typeof d.session !== 'string' || !permissions.list(d.session).some((p) => p.id === d.id)) return out(200, { ok: false, msg: '这个确认已经结束了' });
      return out(200, permissions.decide(d.id, d.choice, { answers: d.answers }) ? { ok: true } : { ok: false, msg: '请求已结束' });
    }
    return out(404, { ok: false });
  }

  http.createServer((req, res) => {
    const m = req.method === 'POST' && /^\/event\/([a-z]+)$/.exec(req.url);
    const permission = req.method === 'POST' && req.url === '/permission';
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > (permission ? 2e6 : 20000)) req.destroy(); });
    req.on('end', async () => {
      if (req.url.startsWith('/control/')) return onControl(req, res, body).catch(() => { try { res.writeHead(500); res.end('{}'); } catch {} });
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch {}
      if (!d || typeof d !== 'object' || Array.isArray(d)) d = {};
      d = normalizeSession(d);
      const win = getWin();
      const bubbleWin = getBubbleWin();
      if (permission) {
        if (!win || win.isDestroyed() || !bubbleWin || bubbleWin.isDestroyed()) { res.end('{}'); return; }
        if (typeof d.session !== 'string' || !d.session || typeof d.tool !== 'string' || !d.tool) {
          res.writeHead(400); res.end('{}'); return;
        }
        permissions.add(d, res);
        onClaudeEvent('waiting', { ...d, asking: true, text: `需要确认：${d.tool}` });
        pushBubble(d.session);
        if (d.pid && d.provider !== 'opencode') locateSession(sessions.get(d.session), d.pid).catch(() => {});
        return;
      }
      if (m) permissions.advance(d);
      if (m && d.pid && win && !win.isDestroyed()) {
        const id = d.session || 'unknown';
        let s = sessions.get(id);
        if (!s) { onClaudeEvent('idle', { ...d, session: id }); s = sessions.get(id); }
        if (s && s.provider !== 'opencode') await Promise.race([locateSession(s, d.pid).catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
      }
      res.writeHead(m ? 200 : 404); res.end();
      if (!m || !win || win.isDestroyed()) return;
      onClaudeEvent(m[1], d);
    });
  }).on('error', () => {}).listen(port, '127.0.0.1', () => {
    try { writeToken(); } catch (e) { console.error('control token: ' + e.message); }
  });

  return {
    sessions,
    sessionLabel,
    pushBubble,
    onClaudeEvent,
    refreshMeshRoles,
    restorableList,
    restorableSummary,
    restoreOne,
    restoreAll,
    dismissRestorable,
    freezeSnapshot: () => snapshotStore.freeze(),
    freezeSnapshotNow: () => {
      pruneDeadPids();
      return snapshotStore.freezeNow(sessions, { parked: sessionLineage().parked });
    },
    unfreezeSnapshot: () => snapshotStore.unfreeze(),
    snapshotPreview: () => {
      pruneDeadPids();
      return snapshotStore.snapshotPreview(sessions, { parked: sessionLineage().parked }).map((item) => ({
        ...item,
        title: displayTitleOf(item.provider, item.title) || item.title,
      }));
    },
  };
}

module.exports = { createSessionRuntime };
