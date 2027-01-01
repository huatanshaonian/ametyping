// AmeMesh watchdog guards: per-node tracking state, which ended sessions may be auto-revived (W5), which
// launched windows never bound a session (spawn timeout), W1's "posted this round", and [waiting …] expiry.
'use strict';
const { inferToolFromSessionId, pausedBy, idGen, MAX_INBOX } = require('./helpers');

function newNodeTrack(curTime) {
  return {
    state: null,
    stateCategory: null,
    stateSince: curTime,
    askingSince: 0,
    lastProgressAt: curTime,
    idleNudged: false,
    activeAlerts: new Set(),
    errorHistory: [],
    exitTimestamps: [],
    handlingExit: false,
    lastErrorTs: 0,
    mentionNudgeCount: 0,
    lastMentionNudgedAt: 0,
    quotaTriggeredSeq: 0,
    // Seen working/idle/asking by this watchdog instance: only then is "ended" an observed exit (W5).
    seenActive: false,
    firstLookHandled: false,
    lastWorkStart: 0, // when the session last went from not-working to working
    unreportedNudgeCount: 0,
    stepsAtLastNudge: 0,
    lastNudgeSentAt: 0,
    stalledMtime: 0,
    masterAlertedCodes: new Set(),
  };
}

// Work waiting for a node: queued inbox messages, an unread @mention, or an in_progress task it owns.
function nodeHasPendingWork(proj, node) {
  if (Array.isArray(node.inbox) && node.inbox.some((m) => m && !m.needsManualWake)) return true;
  const cursor = Math.max(node.lastReadSeq || 0, node.lastNudgedSeq || 0);
  if ((node.lastMentionedSeq || 0) > cursor) return true;
  return (proj.tasks || []).some((t) => t && t.ownerNodeId === node.id && t.status === 'in_progress');
}

// '' when the bound session belongs to the node's harness (or the node has no tool), else the session's harness.
function sessionToolMismatch(node) {
  const nodeTool = String(node.tool || '').toLowerCase();
  if (!nodeTool || !node.sessionId) return '';
  const sessionTool = inferToolFromSessionId(node.sessionId);
  return sessionTool !== nodeTool ? sessionTool : '';
}

// Workers launched (launchAt) but still without a session after timeoutMs. Nodes from before launchAt existed
// are never listed.
function spawnTimeoutCandidates(projects, curTime, timeoutMs) {
  const out = [];
  if (!(timeoutMs > 0)) return out;
  for (const proj of projects || []) {
    if (!proj || proj.status === 'completed' || proj.watchdogPaused) continue;
    for (const node of proj.nodes || []) {
      if (!node || node.archived || node.sessionId || node.role === 'master' || node.reviewStatus !== 'running') continue;
      const at = Number(node.launchAt) || 0;
      if (at > 0 && curTime - at >= timeoutMs) out.push({ proj, node, ageMs: curTime - at });
    }
  }
  return out;
}

const WORKING = ['working', 'thinking', 'reading', 'message'];

function createWatchdogGuards({ hasPendingJobs = () => false, onSpawnTimeout = null, onResumeNode = async () => ({ ok: false }), liveSessionOf = () => null,
  onAlertMaster = null, recordEvent = () => {}, notify = () => {}, save = () => {} } = {}) {
  const spawnTimeoutsInFlight = new Set();

  // called before track.stateCategory moves on: a switch into working starts a new round of work (W1 below)
  // and persists node.lastWorkAt so a server restart never forgets that an older @mention was already worked on.
  function noteCategory(track, category, curTime = Date.now(), node = null) {
    if (['working', 'idle', 'asking'].includes(category)) track.seenActive = true;
    if (category === 'working' && track.stateCategory !== 'working') {
      track.lastWorkStart = curTime;
      if (node) {
        const hadPendingMention = (Number(node.lastMentionedAt) || 0) > (Number(node.lastWorkAt) || 0);
        node.lastWorkAt = curTime;
        if (hadPendingMention) save();
      }
    }
  }

  // W1 ("done but said nothing") does not apply to a node that posted on the board in this round of work: a
  // post is speaking up, whether or not it went through mesh_report
  function postedThisRound(node, track) {
    const at = Number(node.lastPostAt) || 0;
    return at > 0 && at >= (track.lastWorkStart || 0);
  }

  // W1 is not for: a node that posted this round, one whose background job is still queued/running (the protocol
  // says "end the turn, the job wakes you"), or a verifier with nothing handed in to it (idle is its normal state)
  function skipW1(proj, node, track) {
    if (node.role === 'discuss' || node.quotaWaiting) return true;
    if (postedThisRound(node, track) || hasPendingJobs(proj, node)) return true;
    if (node.role !== 'verifier') return false;
    const hasWaitingReviewee = (proj.nodes || []).some((n) => n && !n.archived && n.id !== node.id && n.reviewStatus === 'waiting_review'
      && (n.verifierNodeId === node.id || (node.alias && n.verifierNodeId === node.alias)));
    if (hasWaitingReviewee) return false;
    const lastDoneAt = Math.max(Number(node.lastPostAt) || 0, Number(node.lastActAt) || 0);
    const directlyMentioned = (Number(node.lastMentionedAt) || 0) > lastDoneAt;
    const hasAssignedGoal = Boolean(typeof node.goal === 'string' && node.goal.trim());
    const hasActiveTask = ((proj && proj.tasks) || []).some((t) => t && t.ownerNodeId === node.id && t.status === 'in_progress');
    if (directlyMentioned || hasAssignedGoal || hasActiveTask) return false;
    return true;
  }

  // W5 recovery: reopen the session's interactive window (resume); once reopened, enqueue a concise recovery
  // self-check for non-master workers (only if their inbox is empty) so they inspect local/remote jobs after a
  // crash or reboot. Master windows reopen silently.
  const RESUME_CHECK_MS = 120e3;
  function resumeExited(proj, node, track, curTime) {
    track.resumeAt = curTime;
    track.resumeFailed = false;
    if (node.reviewStatus === 'waiting') { node.reviewStatus = 'running'; node.waitingUntil = 0; }
    node.watchdogAlert = { code: 'W5_RESTARTED', label: '意外退出，已重新打开窗口', at: curTime };
    recordEvent(proj, { source: 'watchdog', kind: 'W5_RESTARTED', machine: node.machine, nodeId: node.id,
      summary: '会话意外退出，看门狗已重新打开它的窗口（1/1）', payload: { restartCount: 1 } });
    save();
    Promise.resolve(onResumeNode(proj, node))
      .then((r) => {
        if (!r || r.ok === false) return resumeFailed(proj, node, track, Date.now(), (r && r.msg) || '没能重新打开');
        if (node.role !== 'master' && !(node.inbox || []).some((m) => m && !m.needsManualWake)) {
          node.inbox = node.inbox || [];
          if (node.inbox.length < MAX_INBOX) {
            node.inbox.push({
              id: idGen('msg'),
              at: Date.now(),
              projectId: proj.id,
              text: '[AmeMesh 看门狗] 检测到本会话曾意外退出（或所在机器重启），已重新打开交互窗口。请快速核对之前在跑的本地/远端作业与现场状态：若本地算例中断请评估恢复或汇报，若远端作业仍正常则继续等待或更新定时唤醒。',
            });
            save();
          }
        }
      })
      .catch((e) => resumeFailed(proj, node, track, Date.now(), (e && e.message) || '没能重新打开'));
  }
  function resumeFailed(proj, node, track, curTime, why) {
    if (track.resumeFailed) return;
    track.resumeFailed = true;
    const summary = `会话意外退出，重新打开失败：${String(why).slice(0, 120)}`;
    node.watchdogAlert = { code: 'W5_RESUME_FAILED', label: '意外退出，重新打开失败', at: curTime };
    recordEvent(proj, { source: 'watchdog', kind: 'W5_RESUME_FAILED', machine: node.machine, nodeId: node.id,
      summary, payload: { reason: String(why).slice(0, 200) } });
    if (typeof onAlertMaster === 'function') onAlertMaster(proj, node, track, 'W5_RESUME_FAILED', summary);
    notify({ title: '看门狗 · 会话重新打开失败', body: `${proj.name} / ${node.alias || node.id} (${node.machine})：${String(why).slice(0, 100)}`,
      tag: `wd-w5-${node.id}`, url: `/#proj=${proj.id}` });
    save();
  }
  // called each tick while the session is still ended after a resume
  function checkResume(proj, node, track, curTime) {
    if (!track.resumeAt || track.resumeFailed) return;
    const st = node && node.launchStage;
    const stageFailed = st && (st.stage === 'resume_failed' || st.stage === 'failed') && Number(st.at) >= track.resumeAt - 5000;
    if (stageFailed) {
      resumeFailed(proj, node, track, curTime, st.detail || '恢复交互终端卡住或已退出');
      return;
    }
    if (curTime - track.resumeAt >= RESUME_CHECK_MS) {
      const extra = st && Number(st.at) >= track.resumeAt - 5000 && st.detail ? `（${st.detail}）` : '';
      resumeFailed(proj, node, track, curTime, `${Math.round(RESUME_CHECK_MS / 1000)} 秒内没有重新上线${extra}`);
    }
  }

  // a node that said [waiting …] is back to running when its time is up or when it works again (woken by a job
  // event or a message); true when it changed. An archived node stays as it is.
  function resumeWaiting(node, curTime) {
    if (!node || node.archived || node.reviewStatus !== 'waiting') return false;
    const live = node.sessionId ? liveSessionOf(node.machine, node.sessionId) : null;
    const working = Boolean(live && live.online && WORKING.includes(live.state));
    if (!working && (node.waitingUntil || 0) > curTime) return false;
    node.reviewStatus = 'running';
    node.waitingUntil = 0;
    return true;
  }

  // true = do not auto-revive this ended session. A session never seen alive (server restart / watchdog resume)
  // did not exit under observation: it is revived once, on the first look, only if it has work waiting and no
  // background job of its own running. A session of another harness than the node's is never resumed (that only
  // opens an empty shell window); it is flagged once instead.
  function holdExit(track, proj, node, curTime) {
    if (!track.seenActive) {
      if (track.firstLookHandled) return true;
      track.firstLookHandled = true;
      // waiting on its own job: the job's end wakes it (and reopens the window) -- nothing to tell anyone yet
      if (hasPendingJobs(proj, node)) return true;
      // closed with nothing waiting for it: not reopened, but the user hears of it (a running node nobody watches)
      if (!nodeHasPendingWork(proj, node)) {
        // once per closed session: a watchdog pause/resume or a server restart does not push it again
        if (node.closedFlaggedSid === node.sessionId) return true;
        node.closedFlaggedSid = node.sessionId;
        flag(proj, node, curTime, 'W5_CLOSED', '会话已关闭，未自动恢复',
          `节点 ${node.alias || node.id} 的会话已关闭（看门狗开始巡检时就是关闭的），没有待处理的消息或任务，未自动恢复；需要时在黑板 @ 它或在看板唤醒`);
        return true;
      }
    }
    const sessionTool = sessionToolMismatch(node);
    if (!sessionTool) return false;
    if (!track.activeAlerts.has('W5_TOOL_MISMATCH')) {
      track.activeAlerts.add('W5_TOOL_MISMATCH');
      flag(proj, node, curTime, 'W5_TOOL_MISMATCH', '会话与 Harness 不符，未自动恢复',
        `节点 ${node.alias || node.id} 的 Harness 为 ${node.tool}，绑定的会话属于 ${sessionTool}，已跳过自动恢复；请在看板核对它绑定的会话`, { tool: node.tool, sessionTool });
    }
    return true;
  }

  // an alert on the node, an event, and a push to the user: a case nobody else would hear of
  function flag(proj, node, curTime, code, label, summary, payload = {}) {
    node.watchdogAlert = { code, label, at: curTime };
    recordEvent(proj, { source: 'watchdog', kind: code, machine: node.machine, nodeId: node.id, summary, payload });
    notify({ title: `看门狗 · ${label}`, body: `${proj.name}：${summary}`.slice(0, 300), tag: `wd-${code}-${node.id}`, url: `/#proj=${proj.id}` });
    save();
  }

  // the node's session is in neither the live list nor the stored ones while its machine is online: every rule
  // would skip it, so say so once
  function flagNoSession(proj, node, track, curTime) {
    if (track.activeAlerts.has('W9_NO_SESSION')) return;
    track.activeAlerts.add('W9_NO_SESSION');
    if (node.noSessionFlaggedSid === node.sessionId) return;   // already told about this session (pause/resume, restart)
    node.noSessionFlaggedSid = node.sessionId;
    flag(proj, node, curTime, 'W9_NO_SESSION', '找不到节点的会话',
      `节点 ${node.alias || node.id} 绑定的会话 ${String(node.sessionId).slice(0, 24)} 在 ${node.machine} 上找不到（机器在线），看门狗无法巡检它；请在看板核对或重新绑定`);
  }

  function sweepSpawnTimeouts(projects, machines, cfg, curTime) {
    if (typeof onSpawnTimeout !== 'function' || cfg.autoRestart === false) return;
    const timeoutMs = (Number(cfg.spawnTimeoutSec) || 0) * 1000;
    for (const { proj, node, ageMs } of spawnTimeoutCandidates(projects, curTime, timeoutMs)) {
      const m = machines && typeof machines.get === 'function' ? machines.get(node.machine) : null;
      if (spawnTimeoutsInFlight.has(node.id) || pausedBy(proj, projects) || !(m && m.online)) continue;
      spawnTimeoutsInFlight.add(node.id);
      Promise.resolve()
        .then(() => onSpawnTimeout(proj, node, ageMs))
        .catch(() => {})
        .finally(() => spawnTimeoutsInFlight.delete(node.id));
    }
  }

  // W7 is for an @ nobody picked up (not delivered, stuck, never woke). It counts as handled once the node, after
  // the @, read that floor via mesh_board_read (lastReadSeq >= lastMentionedSeq), posted or acted through mesh,
  // or woke up and went to work on it (persisted in node.lastWorkAt across server restarts).
  function mentionHandled(node, track) {
    const seq = Number(node.lastMentionedSeq) || 0;
    if (seq > 0 && (Number(node.lastReadSeq) || 0) >= seq) return true;
    const at = Number(node.lastMentionedAt) || 0;
    if (!at) return true;
    return (Number(node.lastPostAt) || 0) >= at
      || (Number(node.lastActAt) || 0) >= at
      || (Number(node.lastWorkAt) || 0) > at
      || (Number(track.lastWorkStart) || 0) > at;
  }

  return { noteCategory, postedThisRound, skipW1, mentionHandled, resumeExited, checkResume, resumeWaiting, holdExit, flagNoSession, sweepSpawnTimeouts };
}

module.exports = { newNodeTrack, nodeHasPendingWork, sessionToolMismatch, spawnTimeoutCandidates, createWatchdogGuards };
