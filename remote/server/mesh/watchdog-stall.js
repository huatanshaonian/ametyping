// AmeMesh watchdog W8 (全组停滞): unfinished tasks, but nobody is moving them. Before calling that a stall the
// server checks what it already knows -- the compute queue, timers, nodes that said [waiting …], a task waiting for
// a verifier that is online, the Master at work -- and only a stall none of these explains is reported, once per
// state. When every open task waits on the user's decision, the user is told, not the Master.
'use strict';
const { activeFederationNodes } = require('./federation');
const { isNodeBgWaiting } = require('./watchdog-bg');

const WORKING = ['working', 'thinking', 'reading', 'message'];
const REPEAT_SAME_MS = 3 * 3600e3;   // the same stalled state is not reported again within this

// hasPendingJobs(proj, null): a compute job of the project is queued or running
function createSwarmStall({ liveSessionOf = () => null, hasPendingJobs = () => false, postBoard = null, notify = () => {}, recordEvent = () => {}, save = () => {} } = {}) {
  const liveOf = (n) => (n && n.sessionId ? liveSessionOf(n.machine, n.sessionId) : null);
  const isWorking = (n) => { const l = liveOf(n); return Boolean(l && l.online && WORKING.includes(l.state)); };

  // why the project is not stalled ('' = nothing explains it)
  function excuse(proj, projects, curTime, open, nonMaster) {
    if ((proj.timers || []).length) return 'timer';
    if (nonMaster.some(isWorking)) return 'working';
    if (nonMaster.some((n) => isNodeBgWaiting(liveOf(n)))) return 'bg_working';
    const masters = (proj.nodes || []).filter((n) => n && !n.archived && n.role === 'master');
    if (masters.some(isWorking)) return 'master';
    if (hasPendingJobs(proj, null)) return 'jobs';
    if ((proj.nodes || []).some((n) => n && !n.archived && n.reviewStatus === 'waiting' && (n.waitingUntil || 0) > curTime)) return 'waiting';
    if ((proj.nodes || []).some((n) => n && !n.archived && n.quotaWaiting)) return 'quota_waiting';
    const verifierOnline = (proj.nodes || []).some((n) => n && !n.archived && n.role === 'verifier' && (liveOf(n) || {}).online);
    if (verifierOnline && open.some((t) => t.status === 'review')) return 'review';
    return '';
  }

  // what the Master would see: task states, node states and whether anyone posted since
  const signature = (open, nonMaster) => [...open.map((t) => `${t.id}:${t.status}`), ...nonMaster.map((n) => `${n.id}:${n.reviewStatus || ''}:${n.lastPostSeq || 0}`)].sort().join('|');

  function check(proj, projects, curTime, cfg, pt) {
    const open = (proj.tasks || []).filter((t) => t && t.status !== 'done');
    const nonMaster = [...(proj.nodes || []).filter((n) => n && !n.archived && n.role !== 'master' && n.role !== 'discuss'), ...activeFederationNodes(projects, proj).filter((n) => n.role !== 'discuss')];
    const why = open.length && nonMaster.length ? excuse(proj, projects, curTime, open, nonMaster) : 'nothing';
    if (why) { pt.stallSince = 0; pt.stallAlerted = false; return why; }
    if (!pt.stallSince) pt.stallSince = curTime;
    if (pt.stallAlerted || curTime - pt.stallSince < cfg.swarmStallMin * 60e3) return '';
    pt.stallAlerted = true;
    const sig = signature(open, nonMaster);
    if (pt.lastSig === sig && curTime - (pt.lastAlertAt || 0) < REPEAT_SAME_MS) return 'same';
    pt.lastSig = sig;
    pt.lastAlertAt = curTime;
    const decisions = (proj.decisions || []).filter((x) => x && x.status === 'open');
    const onUser = decisions.length > 0 && open.every((t) => t.status === 'blocked');
    const mins = Math.round((curTime - pt.stallSince) / 60e3);
    recordEvent(proj, {
      source: 'watchdog',
      kind: 'W8_SWARM_STALL',
      summary: onUser
        ? `未完成任务都在等用户拍板（${decisions.length} 项决策），已提醒用户`
        : `项目仍有 ${open.length} 个未完成任务，但没有节点在推进，也没有在途作业、定时器或待命节点（已停滞 ${mins} 分钟）`,
      payload: { unfinishedTasks: open.length, stallDurationMin: mins, onUser },
    });
    if (onUser) {
      notify({ title: `等你拍板 · ${proj.name}`, body: decisions.slice(0, 3).map((x) => x.title || x.question).join('；'), tag: `wd-w8-${proj.id}`, url: `/#proj=${proj.id}` });
    } else {
      if (typeof postBoard === 'function') {
        const master = (proj.nodes || []).find((n) => n.role === 'master' && !n.archived);
        const mention = master ? `@${master.alias || master.id} ` : '@master ';
        Promise.resolve(postBoard({ projectId: proj.id, agent: '看门狗', kind: 'watchdog',
          text: `${mention}[W8] 项目仍有 ${open.length} 个未完成任务，但已 ${mins} 分钟没有节点在推进（没有在途作业、定时器或待命节点）。请检查是要派活、裁定还是收官。` })).catch(() => {});
      }
      notify({ title: '看门狗 · 蜂群全组停滞', body: `${proj.name} 有 ${open.length} 个未完成任务，${mins} 分钟没有节点在推进`, tag: `wd-w8-${proj.id}`, url: `/#proj=${proj.id}` });
    }
    save();
    return onUser ? 'user' : 'master';
  }

  return { check, excuse };
}

module.exports = { createSwarmStall };
