// AmeMesh topology T0 relay: per-instance pending agent actions, agent control relay,
// marks-group sync and live session lookup.
'use strict';
const crypto = require('crypto');
const { cleanStr, sessionModelString } = require('../helpers');

function createTopologyRelay(ctx) {
  const {
    machines,
    store,
    marks,
    dispatchControl,
  } = ctx;

  const pendingActions = new Map(); // rid -> { machine, resolve, timer }

  const NODE_ID_RE = /^node_[a-zA-Z0-9_-]{4,40}$/;

  // opts.launchPid: PID of the console window the launcher opened for this node; the agent falls back to it
  // when no process carries AME_NODE_ID (e.g. a window that never got a session bound).
  function closeNodeForMachine(machineName, nodeId, role = '', opts = {}) {
    if (role === 'master') {
      return Promise.resolve({ ok: false, closed: false, count: 0, detail: '安全保护：禁止关闭主控会话终端' });
    }
    if (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId)) {
      return Promise.resolve({ ok: false, closed: false, count: 0, detail: '安全拦截：非法的 nodeId 格式' });
    }
    const launchPid = opts && Number.isInteger(opts.launchPid) && opts.launchPid > 0 ? opts.launchPid : 0;
    const sessionId = opts && typeof opts.sessionId === 'string' ? opts.sessionId.trim().slice(0, 120) : '';
    const closeOpts = {
      ...(launchPid ? { launchPid } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    if (machines && typeof machines.closeNodeForMachine === 'function') {
      return machines.closeNodeForMachine(machineName, nodeId, role, closeOpts);
    }
    if (typeof dispatchControl === 'function') {
      const id = 'mcn-' + crypto.randomBytes(8).toString('hex');
      return Promise.resolve(dispatchControl(machineName, { t: 'mesh-close-node', id, nodeId, ...closeOpts })).then((r) => ({
        ok: !!(r && r.ok),
        closed: Boolean(r && r.closed),
        count: +(r && r.count) || 0,
        ...(r && typeof r.gone === 'boolean' ? { gone: r.gone } : {}),
        detail: cleanStr((r && (r.detail || r.msg)) || '', 200),
      }));
    }
    const m = machines && machines.get(machineName);
    if (!m || !m.online || !m.sockets || !m.sockets.size) {
      return Promise.resolve({ ok: false, closed: false, count: 0, detail: `机器「${machineName}」不在线` });
    }
    const sock = [...m.sockets].reverse().find((s) => s.readyState === 1 && s.remoteControlAllowed === true);
    if (!sock) {
      return Promise.resolve({ ok: false, closed: false, count: 0, detail: `机器「${machineName}」未开启远程控制` });
    }
    const id = 'mesh-close-' + crypto.randomBytes(8).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingActions.delete(id)) resolve({ ok: false, closed: false, count: 0, detail: '机器 30 秒内没有回应关闭结果' });
      }, 30000);   // listing processes alone may take 10 s on a busy Windows machine, then the window-PID fallback
      if (timer.unref) timer.unref();
      pendingActions.set(id, { machine: machineName, resolve, timer });
      try {
        sock.send(JSON.stringify({ t: 'mesh-close-node', id, nodeId, ...closeOpts }));
      } catch {
        clearTimeout(timer);
        pendingActions.delete(id);
        resolve({ ok: false, closed: false, count: 0, detail: '发送关闭终端指令失败' });
      }
    });
  }

  function sendToAgent(machineName, payload) {
    if (typeof dispatchControl === 'function') return dispatchControl(machineName, payload);
    const m = machines && machines.get(machineName);
    if (!m || !m.online || !m.sockets || !m.sockets.size) {
      return Promise.resolve({ ok: false, msg: `机器「${machineName}」不在线` });
    }
    const sock = [...m.sockets].reverse().find((s) => s.readyState === 1 && s.remoteControlAllowed === true);
    if (!sock) return Promise.resolve({ ok: false, msg: `机器「${machineName}」未开启远程控制` });
    const rid = 'mesh-' + crypto.randomBytes(10).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingActions.delete(rid)) resolve({ ok: false, msg: '机器响应超时' });
      }, 20000);
      if (timer.unref) timer.unref();
      pendingActions.set(rid, { machine: machineName, resolve, timer });
      try {
        sock.send(JSON.stringify({ ...payload, rid }));
      } catch {
        clearTimeout(timer);
        pendingActions.delete(rid);
        resolve({ ok: false, msg: '发送控制指令失败' });
      }
    });
  }

  function fromAgentResult(machineName, d) {
    const key = d && (typeof d.rid === 'string' ? d.rid : (d.t === 'mesh-close-node-res' && typeof d.id === 'string' ? d.id : ''));
    if (!key || !key.startsWith('mesh-')) return false;
    const p = pendingActions.get(key);
    if (!p || p.machine !== machineName) return true;
    clearTimeout(p.timer);
    pendingActions.delete(key);
    if (d.t === 'mesh-close-node-res') {
      p.resolve({
        ok: true,
        closed: !!d.closed,
        count: +d.count || 0,
        ...(typeof d.gone === 'boolean' ? { gone: d.gone } : {}),
        detail: cleanStr(d.detail, 200),
      });
      return true;
    }
    const res = { ok: !!d.ok, msg: cleanStr(d.msg, 200) };
    if (d.busy === true) res.busy = true;
    if (d.gone === true) res.gone = true;
    if (d.interrupted === true) res.interrupted = true;
    if (d.worktreePath !== undefined) res.worktreePath = cleanStr(String(d.worktreePath || ''), 500);
    if (d.worktreeBranch !== undefined) res.worktreeBranch = cleanStr(String(d.worktreeBranch || ''), 120);
    if (d.worktreeParentRepo !== undefined) res.worktreeParentRepo = cleanStr(String(d.worktreeParentRepo || ''), 500);
    if (d.worktreeBaseBranch !== undefined) res.worktreeBaseBranch = cleanStr(String(d.worktreeBaseBranch || ''), 120);
    if (d.worktreeBaseSha !== undefined) res.worktreeBaseSha = cleanStr(String(d.worktreeBaseSha || ''), 64);
    if (d.exited !== undefined) res.exited = Boolean(d.exited);
    if (d.fromExitFile !== undefined) res.fromExitFile = Boolean(d.fromExitFile);
    if (d.exitCode !== undefined) res.exitCode = Number(d.exitCode);
    if (d.durationMs !== undefined) res.durationMs = Number(d.durationMs) || 0;
    if (d.pidAlive !== undefined) res.pidAlive = d.pidAlive;
    if (d.label !== undefined) res.label = cleanStr(String(d.label || ''), 120);
    if (d.tail !== undefined) res.tail = cleanStr(String(d.tail || ''), 2000);
    if (d.dirty !== undefined) res.dirty = !!d.dirty;
    if (d.unmergedCommits !== undefined) res.unmergedCommits = +d.unmergedCommits || 0;
    if (d.summary !== undefined) res.summary = cleanStr(String(d.summary || ''), 1000);
    if (Number.isInteger(d.launchPid) && d.launchPid > 0) res.launchPid = d.launchPid;
    if (d.gitBaseline && typeof d.gitBaseline === 'object' && d.gitBaseline.isGit) {
      const files = Array.isArray(d.gitBaseline.changedFiles)
        ? d.gitBaseline.changedFiles.map((x) => cleanStr(String(x || ''), 300)).filter(Boolean).slice(0, 200)
        : [];
      const fp = {};
      if (d.gitBaseline.fingerprints && typeof d.gitBaseline.fingerprints === 'object') {
        for (const f of files) {
          const v = d.gitBaseline.fingerprints[f];
          if (typeof v === 'string' && v.length <= 64) fp[f] = v;
        }
      }
      const headSha = typeof d.gitBaseline.headSha === 'string' && /^[0-9a-f]{40}$/i.test(d.gitBaseline.headSha)
        ? d.gitBaseline.headSha
        : '';
      res.gitBaseline = {
        checked: true,
        isGit: true,
        changedFiles: files,
        fingerprints: fp,
        ...(headSha ? { headSha } : {}),
      };
    }
    p.resolve(res);
    return true;
  }

  function syncMarksGroup(proj) {
    if (!marks) return;
    const allGroups = marks.get().groups || [];
    let grp = proj.groupId ? allGroups.find((g) => g.id === proj.groupId) : null;
    if (!grp) {
      grp = allGroups.find((g) => g.name === proj.name);
      if (!grp) {
        const r = marks.group({ op: 'add', name: proj.name });
        if (r && r.ok && r.group) grp = r.group;
      }
      if (grp) proj.groupId = grp.id;
    } else if (grp.name !== proj.name) {
      marks.group({ op: 'rename', id: grp.id, name: proj.name });
    }
    if (!proj.groupId) return;
    for (const n of proj.nodes || []) {
      if (n.sessionId && n.machine) {
        const key = `${n.machine}|${n.sessionId}`;
        marks.set({ key, group: proj.groupId, ...(n.role === 'master' ? { pinned: true } : {}) });
      }
    }
  }

  function liveSessionOf(machineName, sessionId) {
    if (!machineName || !sessionId) return null;
    const m = machines && machines.get(machineName);
    const live = m && m.sessions && m.sessions.get(sessionId);
    if (live) {
      const lastLine = [...(live.lines || [])].reverse().find((l) => l && l.text);
      const hasPerms = Boolean(live.perms && live.perms.length > 0);
      const asking = typeof live.asking === 'boolean'
        ? (hasPerms || live.asking)
        : (hasPerms || (live.state === 'waiting' && lastLine && /需要确认|等待权限/.test(lastLine.text)));
      // On a machine with active remote control (pet / headless daemon up), an explicit via === 'off' means
      // the session came only from a disk transcript scan with no live process: treat it as ended.
      const state = (m.control === true && live.via === 'off') ? 'ended' : (live.state || 'idle');
      return {
        online: !!m.online,
        state,
        steps: Number(live.steps) || 0,
        transcriptMtime: Number(live.transcriptMtime) || 0,
        asking: state === 'ended' ? false : asking,
        replyWaiting: state === 'ended' ? false : Boolean(live.replyWaiting && !asking && state === 'waiting'),
        bgWaiting: state === 'ended' ? false : Boolean(live.bgWaiting),
        bgKind: state === 'ended' ? '' : String(live.bgKind || ''),
        bgStartedAt: state === 'ended' ? 0 : (Number(live.bgStartedAt) || 0),
        bgActiveAt: state === 'ended' ? 0 : (Number(live.bgActiveAt) || 0),
        agents: Array.isArray(live.agents) ? live.agents : [],
        label: live.label || '',
        model: sessionModelString(live.model, sessionId),
        api: typeof live.api === 'string' ? live.api : '',
        lastAct: lastLine ? lastLine.text : '',
        last: live.last || 0,
        via: live.via || 'off',
      };
    }
    const saved = store && store.sessions && (store.sessions()[machineName] || []).find((x) => x.id === sessionId);
    if (saved) {
      return {
        online: !!(m && m.online),
        state: 'history',
        asking: false,
        label: saved.title || saved.project || '',
        model: sessionModelString(saved.model, sessionId),
        api: typeof saved.api === 'string' ? saved.api : '',
        lastAct: '（会话已关闭，可唤醒续聊）',
        last: saved.last || 0,
        via: 'resume',
      };
    }
    return null;
  }

  return { closeNodeForMachine, sendToAgent, fromAgentResult, syncMarksGroup, liveSessionOf };
}

module.exports = { createTopologyRelay };
