// AmeMesh Swarm events: pending-spawn binding, machine/session state hooks,
// folder/run trigger sync and event emission.
'use strict';
const { formatWakePrompt } = require('../../mesh-board');
const { isEventPaused, holdProjectOrphanEvent } = require('../held-events');
const {
  MAX_INBOX,
  cleanStr,
  idGen,
  normFolderPath,
  inferToolFromSessionId,
  sessionIdsMatch,
  pausedBy,
  sessionModelString,
  isStaleReadInboxItem,
  isAutoArchiveOnExit,
} = require('../helpers');

function createSwarmEvents(ctx, { resumingNodes, inFlightDeliveries = new Set(), deliverToNode }) {
  const {
    data,
    machines,
    store,
    notify,
    pendingSpawns,
    save,
    recordEvent,
    board,
    sendToAgent,
    syncMarksGroup,
    enrichProject,
    findBySession,
    checkWorkspaceAccess,
  } = ctx;

  function bindPendingSpawn(machineName, sessionId, rawCwd, now = Date.now(), sessionStartTs = 0) {
    if (!machineName || !sessionId || !rawCwd) return false;
    const spKey = `${machineName}|${normFolderPath(rawCwd)}`;
    const waiting = pendingSpawns.get(spKey);
    if (!waiting || !waiting.length) return false;
    const alreadyBound = data.projects.some((p) => (p.nodes || []).some((n) => n.machine === machineName && n.sessionId === sessionId));
    if (alreadyBound) return false;

    for (let i = waiting.length - 1; i >= 0; i--) {
      const p = data.projects.find((x) => x.id === waiting[i].projectId);
      const nd = p && (p.nodes || []).find((n) => n.id === waiting[i].nodeId);
      if (!nd || nd.sessionId) waiting.splice(i, 1);
    }
    if (!waiting.length) {
      pendingSpawns.delete(spKey);
      return false;
    }

    const sTool = inferToolFromSessionId(sessionId);
    const pickIdx = waiting.findIndex((w) => {
      const p = data.projects.find((x) => x.id === w.projectId);
      const nd = p && (p.nodes || []).find((n) => n.id === w.nodeId);
      if (!nd || nd.sessionId) return false;
      // Never bind a session from a different harness (e.g. a leftover Claude session into an AGY slot).
      if (nd.tool && String(nd.tool).toLowerCase() !== sTool) return false;
      // Skip pre-existing sessions that started well before this spawn request.
      if (sessionStartTs > 0 && w.t0 > 0 && sessionStartTs < w.t0 - 15e3) return false;
      return true;
    });
    if (pickIdx < 0) return false;
    const [match] = waiting.splice(pickIdx, 1);
    if (!waiting.length) pendingSpawns.delete(spKey);
    const proj = data.projects.find((p) => p.id === match.projectId);
    const node = proj && (proj.nodes || []).find((n) => n.id === match.nodeId);
    if (node && !node.sessionId) {
      node.sessionId = sessionId;
      node.updatedAt = now;
      syncMarksGroup(proj);
      if (node.role === 'master' && ctx.federation && typeof ctx.federation.syncMasterGuard === 'function') {
        ctx.federation.syncMasterGuard(machineName);
      }
      return true;
    }
    return false;
  }

  const retryTimers = new Map(); // `${machine}|${sessionId}` -> Timer for deferred busy/typing inbox retry
  const inFlightFlush = inFlightDeliveries; // shared nodeId lock across deliverToNode and onMachineState
  const BUSY_RETRY_MS = 5000;

  function clearRetryTimer(machineName, sessionId) {
    const key = `${machineName}|${sessionId}`;
    const t = retryTimers.get(key);
    if (t) {
      clearTimeout(t);
      retryTimers.delete(key);
    }
  }

  function scheduleBusyRetry(machineName, sessionId) {
    if (!machineName || !sessionId) return;
    const key = `${machineName}|${sessionId}`;
    if (retryTimers.has(key)) return;
    const t = setTimeout(() => {
      retryTimers.delete(key);
      const m = machines && typeof machines.get === 'function' ? machines.get(machineName) : null;
      const live = m && m.online && m.sessions && typeof m.sessions.get === 'function' ? m.sessions.get(sessionId) : null;
      if (!live) return;
      onMachineState(machineName, [live], { retryOnly: true });
    }, BUSY_RETRY_MS);
    if (t.unref) t.unref();
    retryTimers.set(key, t);
  }

  function onMachineState(machineName, sessionsList, opts = {}) {
    const retryOnly = Boolean(opts && opts.retryOnly === true);
    if (!retryOnly) ctx.colabHolds?.onState(machineName, sessionsList || []);
    let dirty = false;
    const now = Date.now();
    if (!retryOnly) {
      for (const [k, arr] of pendingSpawns) {
        const keep = arr.filter((x) => now - x.t0 < 900e3);
        if (keep.length) pendingSpawns.set(k, keep); else pendingSpawns.delete(k);
      }
    }

    for (const s of sessionsList || []) {
      if (!s || typeof s.id !== 'string') continue;
      if (!retryOnly) {
        const savedInfo = store && store.info && store.info(machineName, s.id);
        const sCwd = s.cwd || (savedInfo && savedInfo.cwd) || '';
        if (sCwd && bindPendingSpawn(machineName, s.id, sCwd, now, Number(s.t0) || 0)) {
          dirty = true;
        }
        // Keep bound node's model/api in sync if the user switched `/model` mid-session (e.g. inside an interactive Master window).
        if (s.model || s.api || s.state) {
          const matched = findBySession(machineName, s.id);
          if (matched && matched.node && matched.node.sessionId === s.id) {
            if (s.model) {
              const liveMod = sessionModelString(s.model, s.id);
              if (liveMod && matched.node.tool !== 'claude' && matched.node.model !== liveMod) {
                matched.node.model = liveMod;
                dirty = true;
              }
            }
            if (typeof s.api === 'string' && s.api && matched.node.api !== s.api) {
              matched.node.api = cleanStr(s.api, 40);
              dirty = true;
            }
            if (!matched.node.archived && isAutoArchiveOnExit(matched.project, matched.node) && !['history', 'ended', 'offline'].includes(s.state) && !matched.node.discussSeenAlive) {
              matched.node.discussSeenAlive = true;
              dirty = true;
            }
          }
        }
      }

      const hasPerms = Array.isArray(s.perms) && s.perms.length > 0;
      const isAsking = hasPerms || s.asking === true;
      const isIdle = (['idle', 'done', 'paused'].includes(s.state) || (s.state === 'waiting' && !isAsking)) && !isAsking;
      const canInject = !s.via || s.via !== 'off';
      if (isIdle && !isAsking && canInject) {
        const found = findBySession(machineName, s.id);
        // A user-paused project keeps its inbox and unread mentions until it is resumed.
        if (found && !pausedBy(found.project, data.projects) && !inFlightFlush.has(found.node.id)) {
          const node = found.node;
          resumingNodes.delete(node.id);
          const parts = [];
          let autoMsgs = [];
          if (Array.isArray(node.inbox) && node.inbox.length > 0) {
            const staleMsgs = node.inbox.filter((m) => isStaleReadInboxItem(found.project, node, m));
            if (staleMsgs.length > 0) {
              node.inbox = node.inbox.filter((m) => !isStaleReadInboxItem(found.project, node, m));
              for (const sm of staleMsgs) {
                const isOther = Boolean(sm.projectId && sm.projectId !== found.project.id);
                const k = isOther ? 'parentLastNudgedSeq' : 'lastNudgedSeq';
                node[k] = Math.max(node[k] || 0, Number(sm.seq) || 0);
              }
              dirty = true;
            }
            autoMsgs = node.inbox.filter((m) => !m.needsManualWake && !m.held);
            if (autoMsgs.length > 0) {
              node.inbox = node.inbox.filter((m) => m.needsManualWake || m.held);
              parts.push(...autoMsgs.map((m) => m.text));
              const maxFlushedSeq = autoMsgs.filter((m) => !m.projectId || m.projectId === found.project.id).reduce((mx, m) => Math.max(mx, m.seq || 0), 0);
              if (maxFlushedSeq) node.lastNudgedSeq = Math.max(node.lastNudgedSeq || 0, maxFlushedSeq);
              const parentSeq = autoMsgs.filter((m) => m.projectId && m.projectId !== found.project.id).reduce((mx, m) => Math.max(mx, m.seq || 0), 0);
              if (parentSeq) node.parentLastNudgedSeq = Math.max(node.parentLastNudgedSeq || 0, parentSeq);
              dirty = true;
            }
          }

          const coveredSeqs = new Set(
            [...autoMsgs, ...(node.inbox || [])]
              .filter((m) => m && (!m.projectId || m.projectId === found.project.id) && Number(m.seq) > 0)
              .map((m) => Number(m.seq))
          );
          const cursor = Math.max(node.lastReadSeq || 0, node.lastNudgedSeq || 0);
          let unreadWakeText = '';
          let unreadMaxSeq = 0;
          if ((node.lastMentionedSeq || 0) > cursor) {
            const { entries } = board.read(found.project.id, { since: cursor, limit: 20 });
            const aliasL = String(node.alias || '').toLowerCase();
            const idL = String(node.id || '').toLowerCase();
            const subscribedChannels = new Set(
              board.getChannels(found.project.id)
                .filter((c) => !c.archived && Array.isArray(c.subscribers) && c.subscribers.includes(node.id))
                .map((c) => String(c.name || '').toLowerCase())
            );
            const unread = entries.filter((e) => {
              if (coveredSeqs.has(e.seq)) return false;
              if (e.nodeId && e.nodeId === node.id) return false;
              if (e.mentionAll || node.wakeMode === 'all') return true;
              const mc = Array.isArray(e.mentionChannels) ? e.mentionChannels.map((x) => String(x).toLowerCase()) : [];
              const ech = String(e.channel || 'main').toLowerCase();
              if (subscribedChannels.size && ((ech !== 'main' && subscribedChannels.has(ech)) || mc.some((c) => subscribedChannels.has(c)))) {
                return true;
              }
              const ms = Array.isArray(e.mentions) ? e.mentions.map((x) => String(x).toLowerCase()) : [];
              const roleL = String(node.role || '').toLowerCase();
              if (Array.isArray(e.targets)) return e.targets.includes(node.id) || Boolean(e.targetsAll);
              return (aliasL && ms.includes(aliasL)) || (idL && ms.includes(idL)) || (roleL && ms.includes(roleL));
            });
            if (unread.length > 0) {
              unreadMaxSeq = unread.reduce((mx, e) => Math.max(mx, Number(e.seq) || 0), 0);
              unreadWakeText = unread
                .map((entry) => formatWakePrompt({ project: found.project, entry, targetNode: node }))
                .join('\n\n---\n\n');
              parts.push(unreadWakeText);
            }
            const hasHeldSeqs = (node.inbox || []).some((m) => m && (m.needsManualWake || m.held) && (!m.projectId || m.projectId === found.project.id) && Number(m.seq) > cursor);
            if (!hasHeldSeqs) {
              node.lastNudgedSeq = Math.max(node.lastNudgedSeq || 0, node.lastMentionedSeq || 0);
              dirty = true;
            } else if (unreadMaxSeq > 0) {
              node.lastNudgedSeq = Math.max(node.lastNudgedSeq || 0, unreadMaxSeq);
              dirty = true;
            }
          }

          if (parts.length > 0) {
            const combined = parts.join('\n\n---\n\n');
            inFlightFlush.add(node.id);
            sendToAgent(machineName, { t: 'send', id: s.id, text: combined, deferIfBusy: true }).then((r) => {
              inFlightFlush.delete(node.id);
              if (r?.ok) {
                clearRetryTimer(machineName, s.id);
                const hpcItems = autoMsgs.flatMap((m) => Array.isArray(m.hpcKeys) ? m.hpcKeys.map((k) => ({ hpcKey: k })) : [m]);
                ctx.hpcAlerts?.inboxDelivered(found.project, node, hpcItems);
                ctx.hpcIdle?.inboxDelivered(found.project, node, autoMsgs);
              } else {
                const existingSeqs = new Set(
                  (node.inbox || [])
                    .filter((m) => m && (!m.projectId || m.projectId === found.project.id) && Number(m.seq) > 0)
                    .map((m) => Number(m.seq))
                );
                const fallbackMsgs = autoMsgs
                  .filter((m) => !(Number(m.seq) > 0 && (!m.projectId || m.projectId === found.project.id) && existingSeqs.has(Number(m.seq))))
                  .map((m) => ({ ...m, ...(r && r.busy ? {} : { needsManualWake: true }) }));
                if (unreadWakeText && !(unreadMaxSeq > 0 && existingSeqs.has(unreadMaxSeq))) {
                  fallbackMsgs.push({
                    id: idGen('msg'),
                    text: unreadWakeText,
                    at: Date.now(),
                    projectId: found.project.id,
                    ...(unreadMaxSeq > 0 ? { seq: unreadMaxSeq } : {}),
                    ...(r && r.busy ? {} : { needsManualWake: true }),
                  });
                }
                node.inbox = [...fallbackMsgs, ...(node.inbox || [])].slice(0, MAX_INBOX);
                save();
                if (r && r.busy === true) scheduleBusyRetry(machineName, s.id);
              }
            }).catch(() => { inFlightFlush.delete(node.id); });
          }
        }
      }
    }
    // Auto-archive on exit is handled solely by mesh-watchdog W5 (after startup/reconnect grace, exitConfirmSec,
    // and active timer/job checks) so transient empty state frames on agent/NAS restart never archive live nodes.
    if (dirty) save();
    if (retryOnly) return;
    syncAgentTriggers(machineName);
    if (ctx.federation && typeof ctx.federation.syncMasterGuard === 'function') {
      ctx.federation.syncMasterGuard(machineName);
    }
    if (ctx.watchdog) ctx.watchdog.tick();
  }

  function onSessionMeta(machineName, sessionId, cwd) {
    if (bindPendingSpawn(machineName, sessionId, cwd)) {
      save();
    }
  }

  function syncAgentTriggers(machineName) {
    if (!machineName) return;
    const triggers = [];
    for (const p of data.projects) {
      for (const t of p.triggers || []) {
        if (t.machine === machineName && t.type === 'folder' && t.enabled !== false) {
          triggers.push({
            id: t.id,
            projectId: p.id,
            machine: t.machine,
            path: t.path,
            glob: t.glob,
            maxDepth: t.maxDepth || 4,
            label: t.label,
          });
        }
      }
    }
    const m = machines && machines.get(machineName);
    if (m && m.sockets) {
      for (const ws of m.sockets) {
        try { ws.send(JSON.stringify({ t: 'mesh-triggers', triggers })); } catch {}
      }
    }
  }

  function upsertTrigger(projectId, d = {}) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '项目不存在' };
    if (d.type !== 'process' && d.path) {
      const acc = checkWorkspaceAccess(proj, d.machine, d.path, false);
      if (!acc.ok) return { ok: false, msg: acc.msg };
    }
    proj.triggers = proj.triggers || [];
    let trig = d.id || d.triggerId ? proj.triggers.find((t) => t.id === (d.id || d.triggerId)) : null;
    if (!trig) {
      if (proj.triggers.length >= 50) return { ok: false, msg: '触发器数量已达上限 (50)' };
      trig = {
        id: idGen('trig'),
        projectId: proj.id,
        type: 'folder',
        machine: cleanStr(d.machine, 60),
        targetNodeId: cleanStr(d.targetNodeId, 40) || null,
        label: cleanStr(d.label, 80) || cleanStr(d.path, 120) || '触发器',
        path: cleanStr(d.path, 500),
        glob: cleanStr(d.glob, 80) || '*',
        maxDepth: Math.max(1, Math.min(6, Math.floor(+d.maxDepth || 4))),
        enabled: d.enabled !== false,
        createdAt: Date.now(),
        lastTriggeredAt: null,
        fireTimestamps: [],
      };
      proj.triggers.push(trig);
    } else {
      trig.type = 'folder';
      if (d.machine) trig.machine = cleanStr(d.machine, 60);
      if (d.targetNodeId !== undefined) trig.targetNodeId = cleanStr(d.targetNodeId, 40) || null;
      if (d.label) trig.label = cleanStr(d.label, 80);
      if (d.path) trig.path = cleanStr(d.path, 500);
      if (d.glob) trig.glob = cleanStr(d.glob, 80);
      if (d.maxDepth !== undefined) trig.maxDepth = Math.max(1, Math.min(6, Math.floor(+d.maxDepth || 4)));
      if (d.enabled !== undefined) trig.enabled = !!d.enabled;
    }
    save();
    syncAgentTriggers(trig.machine);
    return { ok: true, trigger: trig, project: enrichProject(proj) };
  }

  function removeTrigger(projectId, triggerId) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '项目不存在' };
    const trig = (proj.triggers || []).find((t) => t.id === triggerId);
    const m = trig ? trig.machine : null;
    proj.triggers = (proj.triggers || []).filter((t) => t.id !== triggerId);
    save();
    if (m) syncAgentTriggers(m);
    return { ok: true, project: enrichProject(proj) };
  }

  const recentEventDebounce = new Map();

  async function emitEvent(d, job = null) {
    if (!d || typeof d !== 'object') return { ok: false, msg: '无效事件' };
    const nowTs = Date.now();
    const dedupeKey = `${d.projectId || ''}|${d.triggerId || ''}|${d.source || ''}|${d.machine || ''}|${d.sessionId || ''}|${d.nodeId || ''}|${d.kind || ''}|${d.label || ''}|${(d.files || []).join(',')}`;
    const debounceId = job?.id ? `${job.id}:${d.kind || ''}` : dedupeKey;
    const lastSeen = recentEventDebounce.get(debounceId) || 0;
    if (nowTs - lastSeen < 5000) {
      return { ok: true, deduped: true };
    }
    recentEventDebounce.set(debounceId, nowTs);
    if (recentEventDebounce.size > 500) {
      for (const [k, v] of recentEventDebounce.entries()) {
        if (nowTs - v > 60000) recentEventDebounce.delete(k);
      }
    }

    let proj = d.projectId ? data.projects.find((p) => p.id === d.projectId) : null;
    if (!proj && d.sessionId && d.machine) {
      proj = data.projects.find((p) => (p.nodes || []).some((n) => n.machine === d.machine && n.sessionId === d.sessionId));
    }
    if (!proj && d.cwd && d.machine) {
      const normCwd = normFolderPath(d.cwd);
      proj = data.projects.find((p) =>
        (p.nodes || []).some((n) => n.machine === d.machine && normFolderPath(n.cwd) === normCwd) ||
        (p.workspaces || []).some((w) => w.machine === d.machine && normFolderPath(w.path) === normCwd)
      );
    }
    if (!proj && data.projects.length === 1) {
      proj = data.projects[0];
    }
    if (!proj) return { ok: false, msg: '未找到匹配的项目' };

    let trig = null;
    if (d.triggerId) {
      trig = (proj.triggers || []).find((t) => t.id === d.triggerId);
      if (trig) {
        if (trig.enabled === false) return { ok: false, msg: '触发器已禁用' };
        const maxPerHour = (ctx.watchdog && ctx.watchdog.getConfig().triggerMaxPerHour) || 6;
        trig.fireTimestamps = (trig.fireTimestamps || []).filter((t) => nowTs - t <= 3600e3);
        if (trig.fireTimestamps.length >= maxPerHour) {
          return { ok: false, msg: `触发器已达每小时上限 (${maxPerHour}次)` };
        }
        trig.fireTimestamps.push(nowTs);
        trig.lastTriggeredAt = nowTs;
      }
    }

    let targetNode = null;
    if (d.targetNodeId) {
      targetNode = (proj.nodes || []).find((n) => n.id === d.targetNodeId);
    }
    if (!targetNode && d.nodeId) {
      targetNode = (proj.nodes || []).find((n) => n.id === d.nodeId && !n.archived);
    }
    if (!targetNode && trig && trig.targetNodeId) {
      targetNode = (proj.nodes || []).find((n) => n.id === trig.targetNodeId);
    }
    if (!targetNode && d.sessionId && d.machine) {
      targetNode = (proj.nodes || []).find((n) => n.machine === d.machine && sessionIdsMatch(n.sessionId, d.sessionId));
    }
    if (!targetNode) {
      // Only fall back to the active Master node — never arbitrarily attribute an unbound job to proj.nodes[0].
      targetNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master') || null;
    }

    const isOvertime = d.source === 'run' && d.kind === 'overtime';
    const isIdleWarn = d.source === 'run' && d.kind === 'idle_warn';
    const isNonTerminalRun = isOvertime || isIdleWarn;
    if (d.source === 'run' && !isNonTerminalRun && ctx.bgRuns && typeof ctx.bgRuns.clearByEvent === 'function') {
      ctx.bgRuns.clearByEvent(d, d.machine || d.fromMachine || '', targetNode, proj.id);
    }
    const summary = d.summary || (isIdleWarn
      ? `计算作业「${d.label || '后台作业'}」连续 ${d.idleMin || 5}m 无计算活动（${d.graceMin || 10}m 未保留将自动停表）`
      : isOvertime
      ? `计算作业「${d.label || '后台作业'}」已达巡检时长 (${d.maxDurationMin || '?'}m，仍在运行)`
      : d.source === 'run'
      ? `计算作业「${d.label || '后台作业'}」退出 (${d.exitCode})`
      : d.source === 'folder'
      ? `目录「${d.path || ''}」检测到文件就绪 (${(d.files || []).join(', ')})`
      : '外部事件');
    const evt = {
      id: idGen('evt'),
      projectId: proj.id,
      ts: nowTs,
      source: d.source || 'run',
      kind: d.kind || '',
      machine: d.machine || (targetNode ? targetNode.machine : ''),
      nodeId: targetNode ? targetNode.id : null,
      summary,
      payload: { ...d, ...(job ? { jobId: job.id } : {}) },
    };
    // A successful last job may still carry an exit_err summary of earlier
    // failures. Their individual deadlines already exist (or were handled).
    const failed = d.source === 'run' && !isNonTerminalRun && d.exitCode !== 0 && (!job || job.status === 'failed');
    const instruction = failed && proj.status !== 'completed' ? ctx.hpcAlerts.track(proj, targetNode, evt, job) : '';
    recordEvent(proj, evt);
    if (d.source === 'run' && !isNonTerminalRun && targetNode && ctx.watchdog && typeof ctx.watchdog.onRunExited === 'function') {
      ctx.watchdog.onRunExited(proj.id, targetNode.id, evt);
    }

    let envelopeText = '';
    const machLabel = d.machine || (targetNode ? targetNode.machine : '');
    if (isIdleWarn) {
      const jid = (job && job.id) || d.jobId || '';
      const gMin = d.graceMin || 10;
      envelopeText = `[AmeMesh 计算作业空跑预警 | 项目：${proj.name} | 机器：${machLabel}]\n` +
        `作业名称：${d.label || '后台作业'}\n` +
        `${d.statusLine ? d.statusLine + '\n' : ''}` +
        `${d.tail ? '最新日志尾部：\n' + d.tail + '\n' : '（当前尚无日志尾部输出）\n'}` +
        `【${gMin} 分钟自动关机倒计时】该作业仍在运行并消耗 CCU，但 GPU、CPU 与日志均无活动：\n` +
        `1) 若确认卡死/空跑：请立即调 hpc_cancel${jid ? `(jobId="${jid}")` : ''} 提前终止并停表；\n` +
        `2) 若不想关机（确认属正常等待，需继续保留运行时）：请在 ${gMin} 分钟内发保留信号——用 mesh_board_post 或在本轮回复中单独写一行「[HPC保留 ${jid || 'qjob_...'}] 保留原因」，或调 hpc_logs(${jid ? `jobId="${jid}", ` : ''}keepAlive=true)；\n` +
        `3) 若 ${gMin} 分钟内未收到保留信号（你正在思考/执行工具期间会自动顺延等待，不会抢先关机）且作业仍无计算活动，系统将自动执行 colab stop 关机止损。`;
    } else if (isOvertime) {
      const jid = (job && job.id) || d.jobId || '';
      envelopeText = `[AmeMesh 计算作业超时巡检提醒 | 项目：${proj.name} | 机器：${machLabel}]\n` +
        `作业名称：${d.label || '后台作业'}\n` +
        `${d.statusLine ? d.statusLine + '\n' : ''}` +
        `${d.tail ? '最新日志尾部：\n' + d.tail + '\n' : '（当前尚无日志尾部输出）\n'}` +
        `该作业已达预计时长但【未被中断】，运行时仍在继续计费与执行。请立即调 hpc_jobs / hpc_logs${jid ? `(jobId="${jid}")` : ''}（或查看网关 outputDir/job.log）核查：\n` +
        `1) 若步进/输出仍在正常推进，无需重投或取消，继续等待完成即可；\n` +
        `2) 若确认进程卡死、无进展空跑或死循环，请调 hpc_cancel${jid ? `(jobId="${jid}")` : ''} 终止作业并释放运行时止损。`;
    } else if (d.source === 'run') {
      const alreadyHandedIn = targetNode && (targetNode.reviewStatus === 'waiting_review' || targetNode.reviewStatus === 'done') && d.exitCode === 0;
      const defaultHint = alreadyHandedIn
        ? '你当前已处于已交卷/待检视状态；若本次退出符合预期，无需重复调用 mesh_report。'
        : '请检查计算结果并继续后续处理；契约目标全部达成时用 mesh_report 交卷，否则不必汇报。';
      envelopeText = `[AmeMesh 计算进程结束事件 | 项目：${proj.name} | 机器：${machLabel}]\n作业名称：${d.label || '后台作业'}\n退出码：${d.exitCode}（耗时 ${Math.round((d.durationMs || 0) / 1000)}s）\n${d.tail ? '日志末尾：\n' + d.tail + '\n' : ''}${instruction || defaultHint}`;
    } else if (d.source === 'folder') {
      envelopeText = `[AmeMesh 目录文件就绪事件 | 项目：${proj.name} | 机器：${machLabel}]\n监听目录：${d.path}\n新增/变更文件：${(d.files || []).join(', ')}\n请读取上述文件继续任务。`;
    } else {
      envelopeText = `[AmeMesh 外部事件 | 项目：${proj.name}]\n${summary}`;
    }

    const eventPaused = isEventPaused(proj, data.projects);
    const hpcKey = instruction ? (job?.id || evt.id) : '';
    const hpcIdleKey = isIdleWarn ? (job?.id || d.jobId || '') : '';
    let delivRes = null;
    if (targetNode) {
      if (!eventPaused && (targetNode.reviewStatus === 'blocked' || targetNode.reviewStatus === 'waiting')) {
        targetNode.reviewStatus = 'running';
        targetNode.waitingUntil = 0;
      }
      delivRes = await deliverToNode(proj, targetNode, envelopeText, {
        ...(hpcKey ? { hpcKey } : {}),
        ...(hpcIdleKey ? { hpcIdleKey } : {}),
        holdWhenWatchdogPaused: true,
        isEvent: true,
        eventSummary: summary,
      });
    } else if (eventPaused) {
      holdProjectOrphanEvent(proj, {
        id: idGen('msg'),
        at: nowTs,
        projectId: proj.id,
        source: d.source || 'run',
        kind: d.kind || '',
        summary,
        text: envelopeText,
        isEvent: true,
        ...(hpcKey ? { hpcKey } : {}),
        ...(hpcIdleKey ? { hpcIdleKey } : {}),
      });
      delivRes = { ok: true, queued: true, held: true };
    }

    if (!eventPaused && d.source === 'run' && typeof notify === 'function') {
      if (isIdleWarn && (!targetNode || !targetNode.sessionId)) {
        notify({
          title: `⚠ Colab 作业空跑预警（${d.graceMin || 10} 分钟未保留将自动停表）· ${d.label || '后台作业'}`,
          body: `${proj.name} (${machLabel})（未绑定可唤醒会话，${d.graceMin || 10} 分钟内无计算活动将自动停表）`,
          tag: `run-${evt.id}`,
          url: job?.id ? `/#infra?tab=compute&job=${encodeURIComponent(job.id)}` : `/#proj=${proj.id}`,
        });
      } else if (isOvertime && (!targetNode || !targetNode.sessionId)) {
        notify({
          title: `⏱ 计算作业已达巡检时长（仍在运行）· ${d.label || '后台作业'}`,
          body: `${proj.name} (${machLabel})（未绑定可唤醒会话，请到看板核查是否空跑）`,
          tag: `run-${evt.id}`,
          url: job?.id ? `/#infra?tab=compute&job=${encodeURIComponent(job.id)}` : `/#proj=${proj.id}`,
        });
      } else if (!isNonTerminalRun && d.exitCode === 0 && (!targetNode || !targetNode.sessionId)) {
        notify({
          title: `后台作业已完成 · ${d.label || '后台作业'}`,
          body: `${proj.name} (${machLabel})（未绑定可唤醒会话，请到看板查看结果）`,
          tag: `run-${evt.id}`,
          url: `/#proj=${proj.id}`,
        });
      }
    }

    save();
    return {
      ok: true,
      event: evt,
      ...(delivRes && delivRes.held ? { held: true } : {}),
      delivered: Boolean(targetNode && !(delivRes && delivRes.held)),
    };
  }

  return { onMachineState, onSessionMeta, syncAgentTriggers, upsertTrigger, removeTrigger, emitEvent };
}

module.exports = { createSwarmEvents };
