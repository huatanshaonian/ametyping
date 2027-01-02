'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pausedBy, looksLikeQuotaError, looksLikeErrorLine, sessionModelString, autoArchiveDiscussNode, isCoworkProject, isAutoArchiveOnExit } = require('./mesh/helpers');
const { newNodeTrack, createWatchdogGuards } = require('./mesh/watchdog-guards');
const { createSwarmStall } = require('./mesh/watchdog-stall');
const { createPinnedQuotaWatcher } = require('./mesh/pin-quota');
const { createTransportRecovery } = require('./mesh/watchdog-transport');
const { createMasterAlerter } = require('./mesh/watchdog-master-alert');
const { createBgWatchdog } = require('./mesh/watchdog-bg');
const { createArchiveCloseWatchdog } = require('./mesh/watchdog-archive-close');

const DEFAULT_CONFIG = {
  idleNudgeMin: 3,
  idleAlertMin: 10,
  askingAlertMin: 10,
  silentAlertMin: 60,
  transcriptStallMin: 15,
  loopWindowMin: 10,
  loopCount: 5,
  loopNudge: true,
  autoRestart: true,
  restartWindowMin: 30,
  exitConfirmSec: 60, // W5: a session must stay ended this long to count as an exit (a pet/agent restart is a gap of seconds); 0 = at once
  offlineAlertMin: 2,
  folderPollSec: 30,
  triggerMaxPerHour: 6,
  mentionTimeoutMin: 10,
  swarmStallMin: 5,
  maxClaudePerProject: 2,
  spawnTimeoutSec: 180, // launched worker without a session after this: window closed, handed off once (0 = off)
  expiringFirstHarnesses: ['codex', 'agy', 'claude'], subMasterHarnesses: ['agy'],
};

function normalizeErrorSig(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/(?:[a-zA-Z]:)?[\\/][^\s:]+/g, '') // remove paths
    .replace(/0x[0-9a-fA-F]+/g, '')             // remove hex
    .replace(/\d+/g, '')                        // remove numbers
    .replace(/[^\w\u4e00-\u9fa5]/g, ' ')        // punctuation to space
    .replace(/\s+/g, ' ')                       // collapse whitespace
    .trim()
    .toLowerCase();
}

function loadMeshConfig(dataDir) {
  const cfgFile = path.join(dataDir, 'mesh-config.json');
  let cachedConfig = { ...DEFAULT_CONFIG };
  let cachedMtimeMs = 0;

  function ensureConfig() {
    if (!fs.existsSync(cfgFile)) {
      try {
        fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
        fs.writeFileSync(cfgFile, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
      } catch {}
    }
  }

  function getConfig() {
    ensureConfig();
    try {
      const stat = fs.statSync(cfgFile);
      if (stat.mtimeMs !== cachedMtimeMs) {
        const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        cachedConfig = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
        cachedMtimeMs = stat.mtimeMs;
      }
    } catch {}
    return { ...cachedConfig };
  }

  function updateConfig(patch) {
    const cur = getConfig();
    const updated = { ...cur, ...(patch && typeof patch === 'object' ? patch : {}) };
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, JSON.stringify(updated, null, 2) + '\n', 'utf8');
    cachedConfig = updated;
    try {
      cachedMtimeMs = fs.statSync(cfgFile).mtimeMs;
    } catch {}
    return { ...cachedConfig };
  }

  ensureConfig();
  getConfig();

  return { getConfig, updateConfig, cfgFile };
}

function createWatchdog({
  dataDir,
  getProjects = () => [],
  getMachines = () => new Map(),
  liveSessionOf = () => null,
  deliverToNode = async () => ({ ok: true }),
  sendToAgent = async () => ({ ok: true }),
  recordEvent: recordLocalEvent = () => {},
  notify = async () => ({ sent: 0 }),
  save = () => {},
  now = () => Date.now(),
  onQuotaExhausted = null,
  onL3Idle = null,
  l3IdleMs = 60e3,
  postBoard = null,
  checkQuota = null,
  startupGraceMs = 45e3,
  reconnectGraceMs = 30e3,
  hasPendingJobs = () => false, // (proj, node) -> a background compute job of this node is still queued/running
  onSpawnTimeout = null,
  onResumeNode = null, // (proj, node) -> { ok } reopen a closed session's terminal (mesh: resumeNodeTerminal)
  onCloseNodeWindow = null, // (node) -> { closed, detail } close deferred archived node terminal once idle
  onIdleReply = null, // (proj, node) -> { ok } a worker stopped unreported: hand its last reply to the Master (W1)
  onProjectResumed = null, // (proj) -> release held events/messages once watchdog pause lifts
  getBgRunInfo = null, // (proj, node) -> { active, recentExit } for W1_BG exit-vs-hang check
}) {
  const { getConfig, updateConfig } = loadMeshConfig(dataDir);
  const nodeTrack = new Map();
  const projTrack = new Map();
  const machOfflineSince = new Map();
  const machReconnectedAt = new Map();
  const startedAt = now();
  const resumeNode = onResumeNode || ((p, n) => {
    const mod = n.model && !String(n.sessionId || '').startsWith('opencode:') ? sessionModelString(n.model, n.sessionId) : '';
    return sendToAgent(n.machine, { t: 'resume', id: n.sessionId, ...(n.cwd ? { cwd: n.cwd } : {}), ...(mod ? { model: mod } : {}), ...(n.api ? { api: { id: n.api, local: true } } : {}), meshEnv: { AME_PROJECT_ID: p.id, AME_NODE_ID: n.id, ...(n.role ? { AME_NODE_ROLE: n.role } : {}) } });
  });
  const masterAlerter = createMasterAlerter({
    deliverToNode, checkQuota, onQuotaExhausted,
    recordEvent: (p, e) => recordEvent(p, e), notify: (m) => notify(m), save: () => save(),
  });
  const guards = createWatchdogGuards({
    hasPendingJobs, onSpawnTimeout, onResumeNode: resumeNode, liveSessionOf,
    onAlertMaster: (p, n, tr, code, sum) => masterAlerter.alertMasterOnce(p, n, tr, code, sum),
    recordEvent: (p, e) => recordEvent(p, e), notify: (m) => notify(m), save: () => save(),
  });
  const stall = createSwarmStall({ liveSessionOf, hasPendingJobs, postBoard, notify, recordEvent: (p, e) => recordEvent(p, e), save: () => save() });
  const pinQuota = createPinnedQuotaWatcher({ checkQuota, deliverToNode, postBoard, recordEvent: (p, e) => recordEvent(p, e), notify: (m) => notify(m), save: () => save(), now });
  const transport = createTransportRecovery({ deliverToNode, postBoard, recordEvent: (p, e) => recordEvent(p, e), notify: (m) => notify(m), save: () => save() });
  const bgWatch = createBgWatchdog({ sendToAgent, deliverToNode, getBgRunInfo, masterAlerter, recordEvent: (p, e) => recordEvent(p, e), notify: (m) => notify(m), save: () => save() });
  const archiveClose = createArchiveCloseWatchdog({
    liveSessionOf, hasPendingJobs, onCloseNodeWindow, postBoard,
    recordEvent: (p, e) => recordEvent(p, e), notify: (m) => notify(m), save: () => save(),
  });
  let timer = null;

  function recordEvent(proj, event) {
    recordLocalEvent(proj, event);
    const node = (proj.nodes || []).find((n) => n.id === event.nodeId);
    const parent = proj.parentId && getProjects().find((p) => p.id === proj.parentId);
    if (node && node.role === 'master' && parent && !parent.independentMissions && /^(W2_ASKING|W4_LOOP|W5_EXIT|W6_OFFLINE|W7_UNANSWERED_MENTION)$/.test(event.kind || '')
      && (parent.nodes || []).some((n) => n.role === 'master' && !n.archived && n.sessionId) && typeof postBoard === 'function') {
      Promise.resolve(postBoard({ projectId: parent.id, kind: 'watchdog', text: `@master 子局「${proj.name}」${event.kind}：${event.summary}` })).catch(() => {});
    }
  }

  function onNodeReport(projectId, nodeId, reviewStatus = 'running') {
    const key = `${projectId}|${nodeId}`;
    const track = nodeTrack.get(key);
    if (track) {
      track.lastProgressAt = now();
      track.idleNudged = false;
      track.unreportedNudgeCount = 0;
      track.stalledMtime = 0;
      track.errorHistory = [];
      track.activeAlerts.delete('W3_SILENT');
      track.activeAlerts.delete('W4_LOOP');
      masterAlerter.clearCode(track, 'W3_SILENT');
      masterAlerter.clearCode(track, 'W3_TRANSCRIPT_STALL');
      masterAlerter.clearCode(track, 'W4_LOOP');
      if (reviewStatus !== 'running') {
        track.activeAlerts.clear();
        if (track.masterAlertedCodes) track.masterAlertedCodes.clear();
        track.handlingExit = false;
      }
    }
    const projects = getProjects();
    const proj = projects.find((p) => p.id === projectId);
    const node = proj && (proj.nodes || []).find((n) => n.id === nodeId);
    if (node && reviewStatus !== 'running') {
      node.watchdogAlert = null;
    }
  }

  function onNodeCommand(projectId, nodeId) {
    const key = `${projectId}|${nodeId}`;
    const track = nodeTrack.get(key);
    if (track) {
      track.lastProgressAt = now();
      track.unreportedNudgeCount = 0;
      track.stalledMtime = 0;
      track.activeAlerts.delete('W3_SILENT');
      masterAlerter.clearCode(track, 'W3_SILENT');
      masterAlerter.clearCode(track, 'W3_TRANSCRIPT_STALL');
    }
    const projects = getProjects();
    const proj = projects.find((p) => p.id === projectId);
    const node = proj && (proj.nodes || []).find((n) => n.id === nodeId);
    if (node && node.watchdogAlert && node.watchdogAlert.code === 'W3_SILENT') {
      node.watchdogAlert = null;
      save();
    }
  }

  function dismissAlert(projectId, nodeId) {
    const projects = getProjects();
    const proj = projects.find((p) => p.id === projectId);
    const node = proj && (proj.nodes || []).find((n) => n.id === nodeId);
    if (node) {
      node.watchdogAlert = null;
      save();
    }
    const key = `${projectId}|${nodeId}`;
    const track = nodeTrack.get(key);
    if (track) {
      track.activeAlerts.clear();
      if (track.masterAlertedCodes) track.masterAlertedCodes.clear();
      track.idleNudged = false;
      track.unreportedNudgeCount = 0;
    }
    return { ok: true };
  }

  function clearProjectTracking(projectId) {
    const prefix = `${projectId}|`;
    for (const key of nodeTrack.keys()) {
      if (key.startsWith(prefix)) nodeTrack.delete(key);
    }
    projTrack.delete(projectId);
    archiveClose.clearProject(projectId);
  }

  function setProjectPaused(projectId, paused, opts = {}) {
    const projects = getProjects();
    const proj = projects.find((p) => p.id === projectId);
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    const curTime = now();
    const nextPaused = !!paused;
    const prevPaused = !!proj.watchdogPaused;
    const reason = typeof opts.reason === 'string' ? opts.reason.trim().slice(0, 200) : '';
    const autoResumed = !nextPaused && opts.auto === true, byProject = opts.project === true; // project: user 「暂停项目」
    if (!nextPaused && proj.paused === true && !byProject) return { ok: false, paused: true, projectId: proj.id, msg: '项目已被用户暂停，只能由用户在项目管理中恢复项目' };
    proj.watchdogPaused = nextPaused;
    proj.watchdogPausedAt = nextPaused ? curTime : 0;
    proj.watchdogPauseReason = nextPaused ? reason : '';
    if (proj.status !== 'completed') {
      proj.status = nextPaused ? 'paused' : 'active';
    }
    proj.updatedAt = curTime;
    clearProjectTracking(proj.id);
    let clearedAlerts = 0;
    if (nextPaused) {
      for (const node of proj.nodes || []) if (node && node.watchdogAlert) { node.watchdogAlert = null; clearedAlerts += 1; }
    }

    if (prevPaused !== nextPaused || clearedAlerts > 0 || byProject) {
      const summary = byProject
        ? `${nextPaused ? '项目已暂停：停止看门狗、自动唤醒、投递、派活与交接，消息存入收件箱' : '项目已恢复：暂存的消息开始投递'}${reason ? `（${reason}）` : ''}`
        : nextPaused
        ? `看门狗已暂停${reason ? `（${reason}）` : ''}${clearedAlerts > 0 ? `，已清除 ${clearedAlerts} 条告警` : ''}`
        : (autoResumed
          ? `外部触发事件到达，看门狗已自动恢复${reason ? `（${reason}）` : ''}`
          : `看门狗已恢复巡检${reason ? `（${reason}）` : ''}`);
      recordEvent(proj, {
        source: 'watchdog',
        kind: byProject ? (nextPaused ? 'PROJECT_PAUSED' : 'PROJECT_RESUMED') : (nextPaused ? 'WATCHDOG_PAUSED' : 'WATCHDOG_RESUMED'),
        summary,
        payload: { paused: nextPaused, reason, clearedAlerts, auto: autoResumed, by: opts.by || '', project: byProject },
      });
    } else {
      save();
    }

    if (!nextPaused && prevPaused && !byProject && typeof onProjectResumed === 'function') {
      try { onProjectResumed(proj); } catch {}
    }

    return {
      ok: true,
      projectId: proj.id,
      watchdogPaused: proj.watchdogPaused,
      watchdogPausedAt: proj.watchdogPausedAt,
      watchdogPauseReason: proj.watchdogPauseReason,
      clearedAlerts,
      changed: prevPaused !== nextPaused,
      msg: nextPaused
        ? `已暂停项目「${proj.name}」的看门狗${clearedAlerts > 0 ? `并清除 ${clearedAlerts} 条告警` : ''}`
        : `已恢复项目「${proj.name}」的看门狗巡检`,
    };
  }

  function tick() {
    const cfg = getConfig();
    const curTime = now();
    const projects = getProjects();
    const machines = typeof getMachines === 'function' ? getMachines() : new Map();

    // 1. Update machine offline timestamps for all machines running mesh nodes
    const runningMachines = new Set();
    for (const proj of projects) {
      if (proj.watchdogPaused || proj.status === 'completed') continue;
      for (const node of proj.nodes || []) {
        if ((node.reviewStatus === 'running' || node.reviewStatus === 'waiting') && node.machine) {
          runningMachines.add(node.machine);
        }
      }
    }

    for (const machineName of runningMachines) {
      const m = machines && machines.get(machineName);
      const isOnline = !!(m && m.online);
      if (!isOnline) {
        if (!machOfflineSince.has(machineName)) {
          machOfflineSince.set(machineName, curTime);
        }
      } else {
        if (machOfflineSince.has(machineName)) {
          machOfflineSince.delete(machineName);
          machReconnectedAt.set(machineName, curTime);
        }
      }
    }

    guards.sweepSpawnTimeouts(projects, machines, cfg, curTime);

    // 2. Evaluate rules for running nodes
    for (const proj of projects) {
      if (proj.watchdogPaused || proj.status === 'completed' || pausedBy(proj, projects)) {
        clearProjectTracking(proj.id);
        continue;
      }
      const isCowork = isCoworkProject(proj);
      archiveClose.checkProject(proj, cfg, curTime);
      for (const node of proj.nodes || []) {
        if (guards.resumeWaiting(node, curTime)) save(); // [waiting …] ran out or the node is working again
        if ((node.reviewStatus !== 'running' && node.reviewStatus !== 'waiting') || !node.sessionId) continue;

        const key = `${proj.id}|${node.id}`;
        let track = nodeTrack.get(key);
        if (!track) {
          track = newNodeTrack(curTime);
          nodeTrack.set(key, track);
        }

        const live = liveSessionOf(node.machine, node.sessionId);
        const liveState = live ? live.state : 'history';
        const liveOnline = !!(live && live.online);
        const liveAsking = !!(live && live.asking);

        // State category mapping
        let category;
        if (!liveOnline) {
          category = 'offline';
        } else if (liveAsking) {
          category = 'asking';
        } else if (['idle', 'done', 'waiting'].includes(liveState)) {
          category = 'idle';
        } else if (['working', 'thinking', 'reading', 'message'].includes(liveState)) {
          category = 'working';
        } else if (['history', 'ended'].includes(liveState)) {
          category = 'ended';
        } else {
          category = liveState || 'unknown';
        }
        guards.noteCategory(track, category, curTime, node);

        if (track.stateCategory !== category) {
          if (category === 'working') {
            transport.resetTrack(track);
            track.activeAlerts.delete('W1_TRANSPORT_STALLED');
            if (node.watchdogAlert && /^W1_TRANSPORT_/.test(node.watchdogAlert.code)) node.watchdogAlert = null;
          }
          if (track.stateCategory === 'idle') {
            track.idleNudged = false;
            track.replyForwarded = false;
            track.waitingReplyDeferred = false;
            track.activeAlerts.delete('W1_IDLE');
            if (node.watchdogAlert && (node.watchdogAlert.code === 'W1_NUDGE' || node.watchdogAlert.code === 'W1_IDLE')) node.watchdogAlert = null;
          }
          if (track.stateCategory === 'asking') {
            track.activeAlerts.delete('W2_ASKING');
            masterAlerter.clearCode(track, 'W2_ASKING');
            if (node.watchdogAlert && node.watchdogAlert.code === 'W2_ASKING') node.watchdogAlert = null;
          }
          if (track.stateCategory === 'ended' && ['working', 'idle', 'asking'].includes(category)) track.handlingExit = false;
          if (track.stateCategory === 'offline' && category !== 'offline') {
            track.activeAlerts.delete('W6_OFFLINE');
            masterAlerter.clearCode(track, 'W6_OFFLINE');
            if (node.watchdogAlert && node.watchdogAlert.code === 'W6_OFFLINE') node.watchdogAlert = null;
          }
          track.stateCategory = category;
          track.state = liveState;
          track.stateSince = curTime;
        } else {
          track.state = liveState;
        }
        masterAlerter.refreshNudgeProgress(node, live, track);

        // Auto-clear stale W5 alerts once the session is healthy and active again (also clears alerts persisted across restarts)
        if (['working', 'idle', 'asking'].includes(category)) { track.resumeAt = 0; node.closedFlaggedSid = ''; } // it came back
        if (['working', 'idle', 'asking'].includes(category) && node.watchdogAlert && /^W5_(RESTARTED|EXIT|RESUME_FAILED|CLOSED)$/.test(node.watchdogAlert.code)) {
          track.activeAlerts.delete('W5_EXIT');
          masterAlerter.clearCode(track, 'W5_EXIT');
          masterAlerter.clearCode(track, 'W5_RESUME_FAILED');
          track.handlingExit = false;
          node.watchdogAlert = null;
          save();
        }

        // Asking duration tracking
        if (liveAsking) {
          if (!track.askingSince) track.askingSince = curTime;
        } else {
          track.askingSince = 0;
        }

        // no record of the session at all on an online machine: every rule below would skip it silently
        if (!live && (machines.get(node.machine) || {}).online) {
          if (curTime - startedAt >= startupGraceMs && curTime - (machReconnectedAt.get(node.machine) || 0) >= reconnectGraceMs) guards.flagNoSession(proj, node, track, curTime);
          continue;
        }
        if (live) {
          node.noSessionFlaggedSid = '';
          if (track.activeAlerts.delete('W9_NO_SESSION') && node.watchdogAlert && node.watchdogAlert.code === 'W9_NO_SESSION') node.watchdogAlert = null;
        }

        // W6: 机器掉线
        const offlineSince = machOfflineSince.get(node.machine) || 0;
        if (!liveOnline || offlineSince > 0) {
          const offDuration = curTime - (offlineSince || curTime);
          if (offDuration >= cfg.offlineAlertMin * 60e3 && !track.activeAlerts.has('W6_OFFLINE')) {
            const w6Summary = `机器 ${node.machine} 离线超过 ${cfg.offlineAlertMin} 分钟`;
            track.activeAlerts.add('W6_OFFLINE');
            node.watchdogAlert = { code: 'W6_OFFLINE', label: '机器离线', at: curTime };
            recordEvent(proj, { source: 'watchdog', kind: 'W6_OFFLINE', machine: node.machine, nodeId: node.id,
              summary: w6Summary, payload: { machine: node.machine, offlineDurationMin: Math.round(offDuration / 60e3) } });
            masterAlerter.alertMasterOnce(proj, node, track, 'W6_OFFLINE', w6Summary, '', isCowork);
            notify({ title: '看门狗 · 节点机器离线', body: `机器 ${node.machine} 已离线超过 ${cfg.offlineAlertMin} 分钟（影响项目：${proj.name}）`,
              tag: `wd-w6-${node.machine}`, url: `/#proj=${proj.id}` });
            save();
          }
          continue; // Machine is offline, skip online session rules
        }

        const isQuotaWaiting = pinQuota.checkNode(proj, node, live, category, curTime);

        // W5: 会话意外退出（所有退出判定必须先过重启/重连宽限期与 exitConfirmSec，避免代理重连闪断误归档）
        if (['history', 'ended'].includes(liveState)) {
          const inStartupGrace = startupGraceMs > 0 && (curTime - startedAt) < startupGraceMs;
          const reconnectedAt = machReconnectedAt.get(node.machine) || 0;
          const inReconnectGrace = reconnectGraceMs > 0 && reconnectedAt > 0 && (curTime - reconnectedAt) < reconnectGraceMs;
          const masterWithNoActiveWorkers = node.role === 'master'
            && !(proj.nodes || []).some((n) => n && n.role !== 'master' && !n.archived && n.reviewStatus === 'running');
          if (inStartupGrace || inReconnectGrace || masterWithNoActiveWorkers) {
            continue;
          }
          // not yet confirmed: the local pet/agent restarting empties the live table for a few seconds
          const exitConfirmMs = Math.max(0, Number(cfg.exitConfirmSec) || 0) * 1000;
          if (!track.handlingExit && curTime - (track.stateSince || curTime) < exitConfirmMs) continue;
          // Cowork initiator / user-opened windows (`spawned === false`) and pinned nodes waiting on quota are never auto-archived or W5-relaunched.
          if ((isCowork && node.spawned === false) || isQuotaWaiting) continue;
          if (isAutoArchiveOnExit(proj, node)) {
            const hasTimer = (proj.timers || []).some((t) => t && t.nodeId === node.id);
            if (hasTimer || hasPendingJobs(proj, node)) continue;
            if ((node.discussSeenAlive || track.seenActive) && autoArchiveDiscussNode(proj, node, recordEvent, curTime)) save();
            continue;
          }
          if (guards.holdExit(track, proj, node, curTime)) continue; // never-seen-alive / other harness's session
          if (!track.handlingExit) {
            track.handlingExit = true;
            track.exitTimestamps = (track.exitTimestamps || []).filter((t) => curTime - t <= cfg.restartWindowMin * 60e3);
            track.exitTimestamps.push(curTime);

            const allowRestart = cfg.autoRestart !== false && (node.role === 'master' ? proj.autoResumeMaster !== false : node.autoResumeClosed !== false);
            if (track.exitTimestamps.length === 1 && allowRestart) {
              guards.resumeExited(proj, node, track, curTime); // window reopened in the foreground, nothing typed
            } else {
              const w5Summary = `会话短时间内第 ${track.exitTimestamps.length} 次退出，已暂停自动重启，需介入处理`;
              track.activeAlerts.add('W5_EXIT');
              node.watchdogAlert = { code: 'W5_EXIT', label: '多次意外退出', at: curTime };
              recordEvent(proj, { source: 'watchdog', kind: 'W5_EXIT', machine: node.machine, nodeId: node.id,
                summary: `会话短时间内第 ${track.exitTimestamps.length} 次退出，需人工介入`, payload: { restartCount: track.exitTimestamps.length } });
              masterAlerter.alertMasterOnce(proj, node, track, 'W5_EXIT', w5Summary, '', isCowork);
              notify({ title: '看门狗 · 会话意外退出需人工介入',
                body: `${proj.name} / ${node.alias || node.id} (${node.machine}) 短时间内第 ${track.exitTimestamps.length} 次退出，已暂停自动重启`,
                tag: `wd-w5-${node.id}`, url: `/#proj=${proj.id}` });
              save();
            }
          } else guards.checkResume(proj, node, track, curTime); // still closed after the reopen: report it
          continue;
        }
        if (node.reviewStatus !== 'running') continue; // healthy [waiting] node: W5 exit watch only, skip W2/W4/W7/W1/W3

        // W2: 卡在权限确认
        if (liveAsking) {
          const askDuration = curTime - (track.askingSince || curTime);
          if (askDuration >= cfg.askingAlertMin * 60e3 && !track.activeAlerts.has('W2_ASKING')) {
            const w2Summary = `等待权限确认超过 ${cfg.askingAlertMin} 分钟`;
            track.activeAlerts.add('W2_ASKING');
            node.watchdogAlert = { code: 'W2_ASKING', label: '卡在权限确认', at: curTime };
            recordEvent(proj, { source: 'watchdog', kind: 'W2_ASKING', machine: node.machine, nodeId: node.id,
              summary: w2Summary, payload: { askingDurationMin: Math.round(askDuration / 60e3) } });
            masterAlerter.alertMasterOnce(proj, node, track, 'W2_ASKING', w2Summary, live.lastAct || '', isCowork);
            notify({ title: '看门狗 · 权限确认超时', body: `${proj.name} / ${node.alias || node.id} 等待权限确认已超过 ${cfg.askingAlertMin} 分钟`,
              tag: `wd-w2-${node.id}`, url: `/#proj=${proj.id}` });
            save();
          }
          continue;
        }

        // W4: 反复报同一个错（discuss 节点由用户现场对话把控，不自动注入提醒）
        const isErr = node.role !== 'discuss' && looksLikeErrorLine(live.lastAct, liveState); // "在跑：<command with fail in it>" is no error
        if (isErr && live.lastAct) {
          const sig = normalizeErrorSig(live.lastAct);
          if (sig && live.last && live.last !== track.lastErrorTs) {
            track.lastErrorTs = live.last;
            track.errorHistory.push({ sig, t: curTime });
          }
        }
        track.errorHistory = (track.errorHistory || []).filter((e) => curTime - e.t <= cfg.loopWindowMin * 60e3);
        if (!track.activeAlerts.has('W4_LOOP')) {
          const sigCounts = new Map();
          let loopedSig = null;
          for (const e of track.errorHistory) {
            const c = (sigCounts.get(e.sig) || 0) + 1;
            sigCounts.set(e.sig, c);
            if (c >= cfg.loopCount) {
              loopedSig = e.sig;
              break;
            }
          }
          if (loopedSig) {
            const loopDetail = (live.lastAct || loopedSig).slice(0, 80);
            track.activeAlerts.add('W4_LOOP');
            node.watchdogAlert = { code: 'W4_LOOP', label: '错误死循环', detail: loopDetail, at: curTime };
            if (cfg.loopNudge) {
              sendToAgent(node.machine, {
                t: 'send', id: node.sessionId, deferIfBusy: true,
                text: '[AmeMesh Watchdog 提醒] 检测到短时间内反复出现相同错误。请停止盲目重试，用 mesh_board_post 发帖、开头写 [blocked]，附上错误详情等待检视。',
              });
            }
            recordEvent(proj, { source: 'watchdog', kind: 'W4_LOOP', machine: node.machine, nodeId: node.id,
              summary: `错误死循环告警：${loopDetail}`, payload: { sig: loopedSig, errorCount: cfg.loopCount } });
            masterAlerter.alertMasterOnce(proj, node, track, 'W4_LOOP', `短时间内连续 ${cfg.loopCount} 次出现相同错误`, loopDetail, isCowork);
            notify({ title: '看门狗 · 错误循环告警', body: `${proj.name} / ${node.alias || node.id} 反复报错：${loopDetail}`,
              tag: `wd-w4-${node.id}`, url: `/#proj=${proj.id}` });
            save();
          }
        }

        // W7 & First-Turn Quota Check: 点名未回帖 / 静默额度耗尽检测
        const isIdle = ['idle', 'done', 'waiting'].includes(liveState) && !liveAsking;
        const lastMentionedSeq = node.lastMentionedSeq || 0;
        const lastPostSeq = node.lastPostSeq || 0;

        // First-turn or post-mention quota/rate-limit error detection on ANY idle/error non-master node
        const hasQuotaErr = (isIdle || liveState === 'error') && looksLikeQuotaError(live.lastAct, liveState); // not plain prose mentioning "quota"
        if (node.role !== 'master' && hasQuotaErr) {
          const actSig = `${live.lastAct || ''}|${lastMentionedSeq}`;
          if (typeof onQuotaExhausted === 'function' && track.quotaTriggeredAct !== actSig) {
            track.quotaTriggeredAct = actSig;
            track.quotaTriggeredSeq = lastMentionedSeq;
            Promise.resolve(onQuotaExhausted(proj, node, live.lastAct)).catch(() => {});
          }
        } else if (!hasQuotaErr) {
          track.quotaTriggeredAct = '';
        }

        if (lastPostSeq >= lastMentionedSeq || guards.mentionHandled(node, track)) { // replied, acted, or woke up on it
          track.mentionNudgeCount = 0;
          track.lastMentionNudgedAt = 0;
          track.quotaTriggeredSeq = 0;
          if (track.activeAlerts.has('W7_UNANSWERED_MENTION')) {
            track.activeAlerts.delete('W7_UNANSWERED_MENTION');
            if (node.watchdogAlert && node.watchdogAlert.code === 'W7_UNANSWERED_MENTION') {
              node.watchdogAlert = null;
            }
          }
        } else if (!isQuotaWaiting && node.role !== 'discuss' && node.lastMentionedAt > 0 && isIdle) {
          if (hasQuotaErr) {
            // Already handled by the universal quota check above; do not nudge
          } else if (curTime - node.lastMentionedAt >= cfg.mentionTimeoutMin * 60e3) {
            if ((track.mentionNudgeCount || 0) < 2) {
              // counted from when it stopped: an @ that reached a busy node waits in its inbox until then
              const idleFrom = Math.max(node.lastMentionedAt, Number(track.stateSince) || 0);
              const refTime = track.mentionNudgeCount === 0
                ? idleFrom
                : (track.lastMentionNudgedAt || idleFrom);
              if (curTime - refTime >= cfg.mentionTimeoutMin * 60e3) {
                track.mentionNudgeCount = (track.mentionNudgeCount || 0) + 1;
                track.lastMentionNudgedAt = curTime;
                recordEvent(proj, {
                  source: 'watchdog',
                  kind: 'W7_NUDGE',
                  machine: node.machine,
                  nodeId: node.id,
                  summary: `点名 #${lastMentionedSeq} 未回帖，已发送第 ${track.mentionNudgeCount}/2 次催醒`,
                  payload: { mentionedSeq: lastMentionedSeq, nudgeCount: track.mentionNudgeCount },
                });
                const w7Text = `[AmeMesh Watchdog 催醒 (${track.mentionNudgeCount}/2)] 你在黑板 #${lastMentionedSeq} 被 @，看起来还没处理（之后没有醒来工作过，也没有任何回应）。请 mesh_board_read 看一下：需要回应或动手的就处理，不需要就忽略。`;
                Promise.resolve(sendToAgent(node.machine, { t: 'send', id: node.sessionId, text: w7Text, deferIfBusy: true })).then((r) => {
                  if ((!r || !r.ok) && !(r && r.busy)) deliverToNode(proj, node, w7Text, { seq: lastMentionedSeq }).catch(() => {});
                }).catch(() => {});
                save();
              }
            } else if (!track.activeAlerts.has('W7_UNANSWERED_MENTION')) {
              const refTime = track.lastMentionNudgedAt || node.lastMentionedAt;
              if (curTime - refTime >= cfg.mentionTimeoutMin * 60e3) {
                track.activeAlerts.add('W7_UNANSWERED_MENTION');
                node.watchdogAlert = { code: 'W7_UNANSWERED_MENTION', label: '点名未回帖', at: curTime };
                recordEvent(proj, {
                  source: 'watchdog',
                  kind: 'W7_UNANSWERED_MENTION',
                  machine: node.machine,
                  nodeId: node.id,
                  summary: `节点在 #${lastMentionedSeq} 被 @ 后连续 2 次催醒仍未回帖`,
                  payload: { mentionedSeq: lastMentionedSeq, nudgeCount: track.mentionNudgeCount },
                });
                if (typeof postBoard === 'function') {
                  const targetNode = isCowork
                    ? (proj.nodes || []).find((n) => n && !n.archived && n.id !== node.id && n.id === node.lastSpokeByNodeId)
                      || (proj.nodes || []).find((n) => n && !n.archived && n.id !== node.id && n.spawned === false)
                    : (proj.nodes || []).find((n) => n.role === 'master' && n.id !== node.id);
                  const escalateMention = targetNode ? `@${targetNode.alias || targetNode.id} ` : (isCowork ? '' : '@master ');
                  Promise.resolve(postBoard({
                    projectId: proj.id,
                    agent: '看门狗',
                    kind: 'watchdog',
                    text: `${escalateMention}[W7] 节点 ${node.alias || node.id} 在 #${lastMentionedSeq} 被 @ 后连续 2 次催醒仍未回帖响应，请介入检查。`,
                  })).catch(() => {});
                }
                notify({
                  title: '看门狗 · 节点点名未回帖',
                  body: `${proj.name} / ${node.alias || node.id} 在 #${lastMentionedSeq} 被 @ 后连续 2 次催醒仍未回帖`,
                  tag: `wd-w7-${node.id}`,
                  url: `/#proj=${proj.id}`,
                });
                save();
              }
            }
          }
        }

        // W1-Transport & W1: 瞬态传输中断快速自动续跑 / 干完忘了汇报（含防假唤醒死循环直升 Master）
        const hasInboxWork = Boolean((node.inbox && node.inbox.some((m) => !m.needsManualWake && !m.held)) || (proj.timers || []).some((t) => t && t.nodeId === node.id));
        const hasManagedJobs = hasPendingJobs(proj, node);
        const busyWaiting = hasInboxWork || hasManagedJobs;
        const skipThisW1 = guards.skipW1(proj, node, track);
        const handledBg = !isQuotaWaiting && !hasQuotaErr && bgWatch.checkNode({ proj, node, live, track, cfg, curTime, isIdle, hasManagedJobs, isCowork });
        const handledTransport = !handledBg && !isQuotaWaiting && !hasQuotaErr && transport.checkNode({
          proj, node, live, track, isIdle, curTime, busyWaiting, isCowork,
        });
        const escalateW1ToMaster = (reasonText, mins) => {
          track.activeAlerts.add('W1_IDLE');
          node.watchdogAlert = { code: 'W1_IDLE', label: '干完未汇报', at: curTime };
          recordEvent(proj, { source: 'watchdog', kind: 'W1_IDLE', machine: node.machine, nodeId: node.id,
            summary: reasonText, payload: { idleDurationMin: mins, unreportedNudgeCount: track.unreportedNudgeCount || 0 } });
          const masterNode = (proj.nodes || []).find((n) => n && !n.archived && n.role === 'master' && n.id !== node.id);
          if (masterNode) {
            deliverToNode(proj, masterNode, `[AmeMesh 看门狗告警 | 项目：${proj.name}]\n节点 ${node.alias || node.id} (${node.machine}) ${reasonText}。请留意或介入检视。`);
          }
          notify({ title: '看门狗 · 节点干完未汇报', body: `${proj.name} / ${node.alias || node.id} (${node.machine}) ${reasonText}`,
            tag: `wd-w1-${node.id}`, url: `/#proj=${proj.id}` });
          save();
        };
        if (!handledBg && !handledTransport && node.role !== 'master' && isIdle && !hasInboxWork && !skipThisW1) {
          const idleDuration = curTime - (track.stateSince || curTime);
          if (idleDuration >= cfg.idleNudgeMin * 60e3 && !track.idleNudged) {
            track.idleNudged = true;
            // Already nudged once before with 0 new steps/posts since (e.g. PreInvocation fake-wake on dead quota): do NOT loop W1_NUDGE; check quota & escalate to Master at once!
            if (!isCowork && (track.unreportedNudgeCount || 0) >= 1) {
              const q = typeof checkQuota === 'function' ? checkQuota(node) : null;
              if (q && q.healthy === false && !node.pinModel && typeof onQuotaExhausted === 'function') {
                Promise.resolve(onQuotaExhausted(proj, node, q.reason || q.magpieInfo || '催醒后无任何新步骤且检测到模型额度已耗尽')).catch(() => {});
              } else if (!track.activeAlerts.has('W1_IDLE')) {
                const qHint = q && q.healthy === false ? `（额度检查：${q.reason || q.magpieInfo || '已耗尽'}）` : '';
                escalateW1ToMaster(`此前已发送汇报催醒但无任何新工具步骤或发帖产出${qHint}，疑似会话卡住或模型断流`, Math.round(idleDuration / 60e3));
              }
            } else {
              const nudge = () => {
                track.unreportedNudgeCount = (track.unreportedNudgeCount || 0) + 1;
                track.stepsAtLastNudge = Number(live && live.steps) || 0;
                track.lastNudgeSentAt = curTime;
                const w1Text = '[AmeMesh Watchdog 提醒] 当前节点已空闲，这一轮还没在黑板上说明进展。完成了契约目标：调用 mesh_report 交卷（doneWhenStatus 逐条回填）；遇到阻塞：mesh_board_post 开头写 [blocked] 说明原因；在等算例或别人：mesh_board_post 开头写 [waiting 至 HH:MM]。';
                node.watchdogAlert = { code: 'W1_NUDGE', label: '已提醒汇报', at: curTime };
                recordEvent(proj, { source: 'watchdog', kind: 'W1_NUDGE', machine: node.machine, nodeId: node.id,
                  summary: '已提醒节点提交阶段汇报', payload: { idleDurationMin: Math.round(idleDuration / 60e3) } });
                Promise.resolve(sendToAgent(node.machine, { t: 'send', id: node.sessionId, text: w1Text, deferIfBusy: true })).then((r) => {
                  if ((!r || !r.ok) && !(r && r.busy)) {
                    track.idleNudged = false;
                    deliverToNode(proj, node, w1Text, {}).catch(() => {});
                  }
                }).catch(() => { track.idleNudged = false; });
                save();
              };
              if (typeof onIdleReply !== 'function') { if (!isCowork) nudge(); }
              else {
                Promise.resolve(onIdleReply(proj, node, { allowWaitingDefer: !track.waitingReplyDeferred })).catch(() => null).then((r) => {
                  if (r && r.deferred) { track.waitingReplyDeferred = true; track.idleNudged = false; track.stateSince = curTime; return; }
                  if (!(r && r.ok)) { if (!isCowork) nudge(); return; }
                  track.replyForwarded = true;
                  track.unreportedNudgeCount = 0;
                  recordEvent(proj, { source: 'watchdog', kind: 'W1_FORWARD', machine: node.machine, nodeId: node.id,
                    summary: `节点停下未汇报，已把最后回复转交${isCowork ? '搭档' : ' Master'}${r.seq ? '（#' + r.seq + '）' : ''}`, payload: { seq: r.seq || 0 } });
                  save();
                });
              }
            }
          }
          if (!isCowork && idleDuration >= (cfg.idleNudgeMin + cfg.idleAlertMin) * 60e3 && !track.replyForwarded && !track.activeAlerts.has('W1_IDLE')) {
            escalateW1ToMaster(`已空闲超过 ${cfg.idleNudgeMin + cfg.idleAlertMin} 分钟未提交阶段汇报`, Math.round(idleDuration / 60e3));
          }
        }

        // W3-Stall: 会话文件停写探针（默认 15 分钟 0 写入即联查额度并唤醒 Master，无需等满 60 分钟）
        if (!isQuotaWaiting && !hasQuotaErr && !handledTransport && !handledBg) {
          masterAlerter.checkTranscriptStall({
            proj, node, live, track, cfg, curTime, busyWaiting, skipNode: skipThisW1, isCowork,
          });
        }

        // W3: 长时间工作不汇报 (仅适用于非主控执行节点，排除人机自由讨论与轻量协同)
        const isWorking = ['working', 'thinking', 'reading', 'message'].includes(liveState);
        if (!isCowork && node.role !== 'master' && node.role !== 'discuss' && isWorking) {
          const silentMaxMin = node.maxSilentMin || cfg.silentAlertMin;
          const workAnchor = Math.max(Number(track.lastProgressAt) || 0, Number(track.lastWorkStart) || 0) || curTime;
          const workSilentDuration = curTime - workAnchor;
          if (workSilentDuration >= silentMaxMin * 60e3 && !track.activeAlerts.has('W3_SILENT')) {
            const w3Summary = `连续工作超过 ${silentMaxMin} 分钟无阶段汇报`;
            track.activeAlerts.add('W3_SILENT');
            node.watchdogAlert = { code: 'W3_SILENT', label: '疑似卡住', at: curTime };
            recordEvent(proj, { source: 'watchdog', kind: 'W3_SILENT', machine: node.machine, nodeId: node.id,
              summary: w3Summary, payload: { silentDurationMin: Math.round(workSilentDuration / 60e3) } });
            masterAlerter.alertMasterOnce(proj, node, track, 'W3_SILENT', w3Summary, live.lastAct || '', isCowork);
            notify({ title: '看门狗 · 节点疑似卡住', body: `${proj.name} / ${node.alias || node.id} 已连续工作超过 ${silentMaxMin} 分钟无阶段汇报`,
              tag: `wd-w3-${node.id}`, url: `/#proj=${proj.id}` });
            save();
          }
        }
      }

      // W8: 全组停滞 -- only a stall that no job, timer, waiting node, verifier or working Master explains (mesh/watchdog-stall.js)
      let pt = projTrack.get(proj.id);
      if (!pt) {
        pt = { stallSince: 0, stallAlerted: false };
        projTrack.set(proj.id, pt);
      }
      if (!isCowork) stall.check(proj, projects, curTime, cfg, pt);

      // L3 Auto-Mode Judge: when deliveryGate==='L3' and Master + all active Workers are idle, invoke pure-API judge
      if (typeof onL3Idle === 'function' && proj.deliveryGate === 'L3' && proj.autoJudgeDone !== true) {
        const activeNodes = (proj.nodes || []).filter((n) => n && !n.archived);
        const masterNode = activeNodes.find((n) => n.role === 'master' && n.sessionId);
        const masterLive = masterNode ? liveSessionOf(masterNode.machine, masterNode.sessionId) : null;
        const masterIdle = !!(masterLive && masterLive.online && !masterLive.asking && ['idle', 'done'].includes(masterLive.state));
        const anyNodeBusyOrAsking = activeNodes.some((n) => {
          if (!n.sessionId) return false;
          const live = liveSessionOf(n.machine, n.sessionId);
          return !!(live && live.online && (live.asking || ['working', 'thinking', 'reading', 'message'].includes(live.state)));
        });
        if (masterNode && masterIdle && !anyNodeBusyOrAsking) {
          if (!pt.l3IdleSince) pt.l3IdleSince = curTime;
          const cooled = curTime - (proj.lastAutoJudgeAt || 0) >= 90e3;
          if (!pt.l3Busy && cooled && curTime - pt.l3IdleSince >= l3IdleMs) {
            pt.l3Busy = true;
            Promise.resolve(onL3Idle(proj, masterNode))
              .catch(() => {})
              .finally(() => {
                pt.l3Busy = false;
                pt.l3IdleSince = 0;
              });
          }
        } else {
          pt.l3IdleSince = 0;
        }
      } else {
        pt.l3IdleSince = 0;
      }
    }
  }

  function start(intervalMs = 15000) {
    if (timer) clearInterval(timer);
    timer = setInterval(() => tick(), intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function onRunExited(projectId, nodeId, evt = null) {
    if (!projectId || !nodeId) return;
    const key = `${projectId}|${nodeId}`;
    let track = nodeTrack.get(key);
    if (!track) {
      track = newNodeTrack(now());
      nodeTrack.set(key, track);
    }
    bgWatch.noteRunExited(track, now(), evt);
  }

  return { getConfig, updateConfig, dismissAlert, clearProjectTracking, setProjectPaused, onNodeReport, onNodeCommand, onRunExited, tick, start, stop, nodeTrack };
}

module.exports = { DEFAULT_CONFIG, loadMeshConfig, createWatchdog, normalizeErrorSig };
