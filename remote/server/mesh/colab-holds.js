'use strict';
const { randomUUID } = require('crypto');
const { sessionIdsMatch } = require('./helpers');

// Only the queue owns the session. All approval state dies on reuse/release.
function createColabHolds(ctx, queue, resolveGateway, { graceMs = 120000 } = {}) {
  const pending = new Map();
  const fail = msg => ({ ok: false, msg });
  const projectOf = h => ctx.data.projects.find(p => p.id === h.projectId && p.status !== 'completed');
  const active = n => !n.archived && n.sessionId;
  const ownerOf = (p, h) => p?.nodes.find(n => active(n) && n.id === h.nodeId);
  const masterOf = p => p?.nodes.find(n => active(n) && n.role === 'master');

  function send(p, n, message) {
    if (n) Promise.resolve(ctx.deliverToNode(p, n, '[Colab 保卡] ' + message, { isEvent: true }))
      .catch(e => console.error('保卡消息投递失败', e.message));
  }

  function onResult(machine, d) {
    const item = pending.get(d.rid);
    if (item && item.h.machine === machine && item.h.jobId === d.jobId) item.finish(d.ok === true);
  }

  function update(h, until) {
    const { machine, sock } = resolveGateway(h.machine);
    if (!sock || machine !== h.machine) return Promise.resolve(false);
    const rid = randomUUID();
    return new Promise(resolve => {
      const finish = ok => {
        clearTimeout(timer);
        pending.delete(rid);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 5000);
      pending.set(rid, { h, finish });
      try {
        sock.send(JSON.stringify({ t: 'colab-hold', rid, jobId: h.jobId, sessionId: h.sessionId, until }));
      } catch { finish(false); }
    });
  }

  function watch(h, live) {
    if (!h.request && !h.extended) return;
    const idle = !live || ['idle', 'done', 'paused', 'waiting', 'offline', 'ended', 'history'].includes(live.state);
    if (!idle) { if (!h.question) h.idle = false; return; }
    if (h.question || h.idle) return;
    h.idle = true;
    const p = projectOf(h);
    const due = Math.min(h.until, Date.now() + graceMs);
    const id = randomUUID();
    const timer = setTimeout(() => {
      if (queue.colabHold(h.sessionId) === h && h.question?.id === id) queue.releaseColab(h.sessionId);
    }, Math.max(0, due - Date.now()));
    timer.unref?.();
    h.question = { id, due, timer };
    // Bound billing on the gateway too, even if the server later disappears.
    if (due < h.until) update(h, due).then(ok => {
      if (!ok && queue.colabHold(h.sessionId) === h && h.question?.id === id) queue.releaseColab(h.sessionId);
    });
    send(p, ownerOf(p, h), h.gpu + ' 申请节点空闲，是否继续保卡？请在 ' + new Date(due).toISOString()
      + ' 前调用 hpc_colab_hold(action="confirm", jobId="' + h.jobId + '", requestId="' + id + '")，无回复自动退卡。');
  }

  function onState(machine, sessions) {
    const list = typeof queue.colabHolds === 'function'
      ? queue.colabHolds()
      : (queue.colabHold() ? [queue.colabHold()] : []);
    for (const h of list) {
      if (!h || (!h.request && !h.extended)) continue;
      const owner = ownerOf(projectOf(h), h);
      if (!owner) { queue.releaseColab(h.sessionId); continue; }
      if (h.question && h.question.due <= Date.now()) { queue.releaseColab(h.sessionId); continue; }
      if (owner.machine === machine) watch(h, sessions.find(s => s.id === owner.sessionId));
    }
  }

  function notifyTakeover(held, nextJob, mode = 'takeover') {
    if (!held || !held.projectId) return;
    const p = projectOf(held);
    if (!p) return;
    const target = ownerOf(p, held) || masterOf(p);
    if (!target) return;
    const nextLabel = (nextJob && (nextJob.label || nextJob.id)) || '其他作业';
    const nextId = (nextJob && nextJob.id) ? `（${nextJob.id}）` : '';
    const reqNote = held.hadRequest ? '，原保卡续期申请已自动关闭' : '';
    const msg = mode === 'displaced'
      ? `原先保留的 ${held.gpu}（原作业 ${held.jobId}）因新作业「${nextLabel}」${nextId} 申请同型号独立环境已释放${reqNote}；如后续仍需 ${held.gpu}，请提交作业排队等待。`
      : `原先保留的 ${held.gpu}（原作业 ${held.jobId}）已被新作业「${nextLabel}」${nextId} 接手占用${reqNote}；如后续仍需 ${held.gpu}，请提交作业排队等待释放。`;
    send(p, target, msg);
  }

  async function call(a, caller = {}) {
    const h = queue.colabHold({ jobId: a.jobId });
    if (!h || h.jobId !== a.jobId) return fail('没有对应的闲置会话，可能已复接或释放');
    const p = projectOf(h);
    const owner = ownerOf(p, h);
    const master = masterOf(p);
    const matches = n => n && n.machine === caller.machine && (!caller.projectId || caller.projectId === p.id)
      && (!caller.nodeId || caller.nodeId === n.id)
      // Some Mesh-launched clients only export AME_PROJECT_ID and AME_NODE_ID.
      && (caller.sessionId ? sessionIdsMatch(n.sessionId, caller.sessionId)
        : caller.projectId === p.id && caller.nodeId === n.id);
    const isOwner = matches(owner);
    const isMaster = matches(master);
    if (isMaster && isOwner && master.id !== owner.id) return fail('节点身份冲突');
    if (!isOwner && !isMaster) return fail('需要绑定原提交节点或同项目 Master 的 MCP 会话');
    const status = () => ({ ok: true, jobId: h.jobId, gpu: h.gpu, until: h.until,
      request: h.request || null, confirmBy: h.question?.due, confirmationId: h.question?.id });
    if (a.action === 'status') return status();
    if (a.action === 'release') {
      queue.releaseColab(h.sessionId);
      return { ok: true, releaseRequested: true };
    }
    if (h.question && h.question.due <= Date.now()) { queue.releaseColab(h.sessionId); return fail('空闲确认已超时'); }
    if (h.busy) return fail('网关正在确认，请稍后重试');
    if (a.action === 'request') {
      if (!isOwner || !master || master.id === owner.id || (master.machine === owner.machine && sessionIdsMatch(master.sessionId, owner.sessionId))) return fail('需要原提交节点申请、独立 Master 审批');
      if (h.request || h.question) return fail('已有待审批或待确认的请求');
      if (!Number.isInteger(a.minutes) || a.minutes < 1 || a.minutes > 60) return fail('每次可申请 1–60 分钟');
      const id = randomUUID();
      h.idle = false;
      h.request = { id, minutes: a.minutes, reason: String(a.reason || '').slice(0, 300) };
      h.onClose = () => {
        clearTimeout(h.question?.timer);
        for (const item of pending.values()) if (item.h === h) item.finish(false);
      };
      send(p, master, owner.id + ' 申请 ' + h.gpu + ' 延长 ' + a.minutes + ' 分钟。理由 ' + h.request.reason
        + '。请调用 hpc_colab_hold(action="approve" 或 "reject", jobId="' + h.jobId + '", requestId="' + id + '")。');
      watch(h, ctx.liveSessionOf(owner.machine, owner.sessionId));
      return status();
    }
    if (a.action === 'confirm') {
      if (!isOwner || !h.question || h.question.id !== a.requestId || Date.now() >= h.question.due) return fail('无有效空闲询问');
      clearTimeout(h.question.timer);
      h.question = null;
    } else {
      if (!isMaster || !owner || owner.id === master.id || !h.request || h.request.id !== a.requestId) return fail('需要同项目 Master 和有效申请编号');
      if (a.action === 'reject') {
        h.request = null;
        send(p, owner, h.jobId + ' 延长申请已拒绝，未续期。');
        return status();
      }
      if (a.action !== 'approve') return fail('未知操作');
      watch(h, ctx.liveSessionOf(owner.machine, owner.sessionId));
      h.request.approved = true;
      if (h.question) return status();
    }
    const req = h.request?.approved ? h.request : null;
    const until = h.until + (req ? req.minutes * 60000 : 0);
    h.busy = true;
    const ok = await update(h, until);
    h.busy = false;
    if (queue.colabHold(h.sessionId) !== h) return fail('会话已释放或复接');
    if (!ok) {
      queue.releaseColab(h.sessionId);
      return fail('网关未确认，已请求退卡');
    }
    queue.setColabDeadline(h, until);
    if (req) {
      h.extended = true;
      h.request = null;
      send(p, owner, h.jobId + ' 已批准续期至 ' + new Date(until).toISOString());
    }
    return status();
  }
  return { call, onState, onResult, notifyTakeover };
}

module.exports = { createColabHolds };
