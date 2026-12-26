// AmeMesh Swarm events: pending-spawn binding, machine/session state hooks,
// folder/run trigger sync and event emission.
'use strict';
const { formatWakePrompt } = require('../../mesh-board');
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
  autoArchiveDiscussNode,
} = require('../helpers');

function createSwarmEvents(ctx, { resumingNodes, deliverToNode }) {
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

  function onMachineState(machineName, sessionsList) {
    let dirty = false;
    const now = Date.now();
    for (const [k, arr] of pendingSpawns) {
      const keep = arr.filter((x) => now - x.t0 < 900e3);
      if (keep.length) pendingSpawns.set(k, keep); else pendingSpawns.delete(k);
    }

    for (const s of sessionsList || []) {
      if (!s || typeof s.id !== 'string') continue;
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

      const isIdle = s.state === 'idle' || s.state === 'done';
      const hasPerms = Array.isArray(s.perms) && s.perms.length > 0;
      const canInject = !s.via || s.via !== 'off';
      if (isIdle && !hasPerms && canInject) {
        const found = findBySession(machineName, s.id);
        // A user-paused project keeps its inbox and unread mentions until it is resumed.
        if (found && !pausedBy(found.project, data.projects)) {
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
            autoMsgs = node.inbox.filter((m) => !m.needsManualWake);
            if (autoMsgs.length > 0) {
              node.inbox = node.inbox.filter((m) => m.needsManualWake);
              parts.push(...autoMsgs.map((m) => m.text));
              const maxFlushedSeq = autoMsgs.filter((m) => !m.projectId || m.projectId === found.project.id).reduce((mx, m) => Math.max(mx, m.seq || 0), 0);
              if (maxFlushedSeq) node.lastNudgedSeq = Math.max(node.lastNudgedSeq || 0, maxFlushedSeq);
              const parentSeq = autoMsgs.filter((m) => m.projectId && m.projectId !== found.project.id).reduce((mx, m) => Math.max(mx, m.seq || 0), 0);
              if (parentSeq) node.parentLastNudgedSeq = Math.max(node.parentLastNudgedSeq || 0, parentSeq);
              dirty = true;
            }
          }

          const cursor = Math.max(node.lastReadSeq || 0, node.lastNudgedSeq || 0);
          let unreadWakeText = '';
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
              unreadWakeText = unread
                .map((entry) => formatWakePrompt({ project: found.project, entry, targetNode: node }))
                .join('\n\n---\n\n');
              parts.push(unreadWakeText);
            }
            node.lastNudgedSeq = Math.max(node.lastNudgedSeq || 0, node.lastMentionedSeq || 0);
            dirty = true;
          }

          if (parts.length > 0) {
            const combined = parts.join('\n\n---\n\n');
            sendToAgent(machineName, { t: 'send', id: s.id, text: combined, deferIfBusy: true }).then((r) => {
              if (r?.ok) {
                ctx.hpcAlerts?.inboxDelivered(found.project, node, autoMsgs);
              } else {
                const fallbackMsgs = [...autoMsgs.map((m) => ({ ...m, ...(r && r.busy ? {} : { needsManualWake: true }) }))];
                if (unreadWakeText) {
                  fallbackMsgs.push({ id: idGen('msg'), text: unreadWakeText, at: Date.now(), ...(r && r.busy ? {} : { needsManualWake: true }) });
                }
                node.inbox = [...fallbackMsgs, ...(node.inbox || [])].slice(0, MAX_INBOX);
                save();
              }
            }).catch(() => {});
          }
        }
      }
    }
    // Auto-archive `discuss` and `cowork` peer nodes on this machine once their live session exits (`/exit` or window closed).
    const liveById = new Map((sessionsList || []).filter((x) => x && typeof x.id === 'string').map((x) => [x.id, x]));
    for (const proj of data.projects) {
      if (!proj || proj.status === 'completed') continue;
      for (const node of proj.nodes || []) {
        if (!node || node.archived || !isAutoArchiveOnExit(proj, node) || node.machine !== machineName || !node.sessionId) continue;
        if (!node.discussSeenAlive || resumingNodes.has(node.id)) continue;
        const cur = liveById.get(node.sessionId);
        if (!cur || cur.state === 'ended' || cur.state === 'history') {
          if (autoArchiveDiscussNode(proj, node, recordEvent, now)) dirty = true;
        }
      }
    }
    if (dirty) save();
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
    const lastSeen = recentEventDebounce.get(job?.id || dedupeKey) || 0;
    if (nowTs - lastSeen < 5000) {
      return { ok: true, deduped: true };
    }
    recentEventDebounce.set(job?.id || dedupeKey, nowTs);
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

    const summary = d.summary || (d.source === 'run'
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
    const failed = d.source === 'run' && d.exitCode !== 0 && (!job || job.status === 'failed');
    const instruction = failed && proj.status !== 'completed' ? ctx.hpcAlerts.track(proj, targetNode, evt, job) : '';
    recordEvent(proj, evt);

    // 外部事件（目录触发 / 后台计算完成回调）到达时，自动恢复 Master 的静默等待（watchdog_pause）；
    // 用户在项目管理里「暂停项目」时不自动恢复，事件照常记录，投递进收件箱等恢复后再发
    if (proj.status !== 'completed' && proj.watchdogPaused && !pausedBy(proj, data.projects) && ctx.watchdog && typeof ctx.watchdog.setProjectPaused === 'function') {
      ctx.watchdog.setProjectPaused(proj.id, false, {
        auto: true,
        reason: summary,
        by: d.source || 'event',
      });
    }

    let envelopeText = '';
    const machLabel = d.machine || (targetNode ? targetNode.machine : '');
    if (d.source === 'run') {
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

    if (targetNode) {
      if (targetNode.reviewStatus === 'blocked' || targetNode.reviewStatus === 'waiting') {
        targetNode.reviewStatus = 'running';
        targetNode.waitingUntil = 0;
      }
      await deliverToNode(proj, targetNode, envelopeText, instruction ? { hpcKey: job?.id || evt.id } : {});
    }

    if (d.source === 'run' && typeof notify === 'function') {
      if (d.exitCode === 0 && (!targetNode || !targetNode.sessionId)) {
        notify({
          title: `后台作业已完成 · ${d.label || '后台作业'}`,
          body: `${proj.name} (${machLabel})（未绑定可唤醒会话，请到看板查看结果）`,
          tag: `run-${evt.id}`,
          url: `/#proj=${proj.id}`,
        });
      }
    }

    save();
    return { ok: true, event: evt, delivered: !!targetNode };
  }

  return { onMachineState, onSessionMeta, syncAgentTriggers, upsertTrigger, removeTrigger, emitEvent };
}

module.exports = { createSwarmEvents };
