// AmeMesh Swarm coordination: message delivery, quota failover, L3 auto-judge, blackboard/channels/tasks,
// worker spawning & worktree lifecycle, review/report/send, inbox flush, and folder/run event triggers.
'use strict';
const path = require('path');
const { formatWakePrompt } = require('../mesh-board');
const { normalizeRoleAlias } = require('../mesh-repair');
const { judgeL3Stall } = require('../mesh-auto-judge');
const { resolveConcurrencyCaps, projectCapHit, capLabel } = require('../mesh-model-router');
const { archiveGate } = require('./federation');
const {
  MAX_INBOX,
  TOOLS,
  SPAWN_ALLOWED_KEYS,
  cleanStr,
  normalizeStrArray,
  idGen,
  normFolderPath,
  isSubPath,
  formatEnvelope,
  mentionTokenOf,
  deliverPromptFor,
  inferToolFromSessionId,
  sessionIdsMatch,
  evaluateGitAudit,
  formatAuditWarnings,
} = require('./helpers');
const SWARM_SPAWN_ALLOWED_KEYS = new Set([...SPAWN_ALLOWED_KEYS, 'memoryMode', '_origin']);

function createMeshSwarm(ctx) {
  const {
    dataDir,
    data,
    machines,
    store,
    fsCatalog,
    getMagpie,
    getEgress,
    notify,
    pendingSpawns,
    save,
    recordEvent,
    roleStore,
    knownRoles,
    board,
    modelRouter,
    sendToAgent,
    closeNodeForMachine,
    syncMarksGroup,
    liveSessionOf,
    enrichProject,
    findBySession,
    findProjectNode,
    ensureMasterSessionBind,
    unboundMasterWarning,
    resolveCaller,
    saveProject,
    checkWorkspaceAccess,
    upsertNode,
  } = ctx;

  const resumingNodes = new Map(); // nodeId -> ts (prevents duplicate terminal windows while resuming)

  function boardProxies(proj) {
    const used = new Set((proj.nodes || []).flatMap((n) => [n.id, n.alias, n.role, liveSessionOf(n.machine, n.sessionId)?.label]).filter(Boolean).map((s) => s.toLowerCase()));
    const proxies = ctx.getMissionProxies(proj);
    used.add('master');
    for (const p of proxies) used.add(p.id.toLowerCase());
    return proxies.map((p) => {
      const alias = p.alias && !used.has(p.alias.toLowerCase()) ? p.alias : '';
      used.add(p.id.toLowerCase());
      if (alias) used.add(alias.toLowerCase());
      return { ...p, alias };
    });
  }

  function parentAccess(resolved) {
    return Boolean(resolved.isCrossProject && resolved.sourceProject && resolved.sourceNode
      && resolved.sourceNode.role === 'master' && !resolved.sourceNode.archived
      && resolved.sourceProject.parentId === resolved.project.id);
  }

  // Readable short session label for sender attribution / messages (keep in sync with topology).
  function shortSidLabel(rawSid) {
    const s = String(rawSid || '').trim();
    if (!s) return '';
    const cut = s.indexOf(':');
    const core = cut >= 0 ? s.slice(cut + 1) : s;
    const cleaned = core.replace(/[^A-Za-z0-9_-]/g, '') || s;
    return cleaned.slice(0, 8);
  }

  // Deliver a message to a target node immediately if idle, resume its interactive terminal if closed, or queue in inbox if working
  async function deliverToNode(proj, targetNode, envelopeText, { forceWake = false, seq = 0, boardProjectId = '' } = {}) {
    const inboxItem = (extra = {}) => ({
      id: idGen('msg'),
      text: envelopeText,
      at: Date.now(),
      projectId: boardProjectId || proj.id,
      ...(seq ? { seq } : {}),
      ...extra,
    });
    if (!targetNode.sessionId) {
      targetNode.inbox = targetNode.inbox || [];
      if (targetNode.inbox.length < MAX_INBOX) {
        targetNode.inbox.push(inboxItem());
      }
      save();
      return { ok: true, queued: true, msg: '节点正在启动中，消息已放入收件箱，启动完成后自动投递' };
    }

    const live = liveSessionOf(targetNode.machine, targetNode.sessionId);
    const state = live ? live.state : 'history';
    const isWorking = ['working', 'thinking', 'reading', 'message'].includes(state);
    const isAsking = live && live.asking;

    if ((isWorking || isAsking) && !forceWake) {
      targetNode.inbox = targetNode.inbox || [];
      if (targetNode.inbox.length < MAX_INBOX) {
        targetNode.inbox.push(inboxItem());
      }
      save();
      return {
        ok: true,
        queued: true,
        msg: isAsking ? '目标会话正在等待权限确认，消息已存入收件箱' : '目标会话正在执行中，消息已存入收件箱，待本轮结束后自动注入',
      };
    }

    const isClosed = state === 'history' || state === 'ended' || !live;
    const allowAuto = targetNode.role === 'master' ? proj.autoResumeMaster !== false : targetNode.autoResumeClosed !== false;
    if (isClosed && !allowAuto && !forceWake) {
      targetNode.inbox = targetNode.inbox || [];
      if (targetNode.inbox.length < MAX_INBOX) {
        targetNode.inbox.push(inboxItem({ needsManualWake: true }));
      }
      save();
      return { ok: true, queued: true, manualWakeRequired: true, msg: '目标会话已关闭（设为手动唤醒），已在项目管理与看板挂起待唤醒提醒' };
    }

    const safeEnvelope = deliverPromptFor(targetNode.tool, envelopeText);
    if (isClosed && (allowAuto || forceWake)) {
      const now = Date.now();
      const prevResumeTs = resumingNodes.get(targetNode.id) || 0;
      if (now - prevResumeTs < 60e3) {
        targetNode.inbox = targetNode.inbox || [];
        if (targetNode.inbox.length < MAX_INBOX) {
          targetNode.inbox.push(inboxItem({ text: safeEnvelope }));
        }
        save();
        return { ok: true, queued: true, resuming: true, msg: '目标会话正在恢复交互终端，消息已合并至收件箱，就绪后自动投递' };
      }
      const resRes = await sendToAgent(targetNode.machine, {
        t: 'resume',
        id: targetNode.sessionId,
        ...(targetNode.cwd ? { cwd: targetNode.cwd } : {}),
        meshEnv: { AME_PROJECT_ID: proj.id, AME_NODE_ID: targetNode.id },
      });
      if (resRes && resRes.ok) {
        resumingNodes.set(targetNode.id, now);
        targetNode.inbox = targetNode.inbox || [];
        if (targetNode.inbox.length < MAX_INBOX) {
          targetNode.inbox.push(inboxItem({ text: safeEnvelope }));
        }
        if (ctx.watchdog) ctx.watchdog.onNodeCommand(proj.id, targetNode.id);
        targetNode.updatedAt = now;
        save();
        return { ok: true, resumed: true, queued: true, msg: '目标会话已关闭，已自动重新拉起原交互终端，就绪后自动投递消息' };
      }
      // Fall through to legacy `t: 'send'` (headless resume or race where terminal just came alive)
    }

    const r = await sendToAgent(targetNode.machine, { t: 'send', id: targetNode.sessionId, text: safeEnvelope });
    if (!r.ok) {
      targetNode.inbox = targetNode.inbox || [];
      if (targetNode.inbox.length < MAX_INBOX) {
        targetNode.inbox.push(inboxItem(r.busy === true ? {} : { needsManualWake: true }));
      }
      save();
      return { ok: r.busy === true, queued: true, ...(r.busy === true ? { busy: true } : {}), msg: r.msg || '投递失败，已暂存至节点收件箱' };
    }
    if (ctx.watchdog) ctx.watchdog.onNodeCommand(proj.id, targetNode.id);
    if (seq) {
      const key = boardProjectId && boardProjectId !== proj.id ? 'parentLastNudgedSeq' : 'lastNudgedSeq';
      targetNode[key] = Math.max(targetNode[key] || 0, seq);
    }
    targetNode.updatedAt = Date.now();
    save();
    return { ok: true, delivered: true, msg: isClosed ? '目标会话已关闭，已在后台自动唤醒并注入消息' : '已直接注入目标会话终端' };
  }

  // Unfinished (not done, not archived) nodes of one project, by harness and by harness|model
  function projectModelCounts(proj) {
    const byHarness = {};
    const byCandidate = {};
    if (!proj || !Array.isArray(proj.nodes)) return { byHarness, byCandidate };
    for (const n of proj.nodes) {
      if (!n || n.archived || n.reviewStatus === 'done') continue;
      const h = String(n.tool || '').trim();
      if (!h) continue;
      byHarness[h] = (byHarness[h] || 0) + 1;
      const ck = `${h}|${String(n.model || '').trim()}`;
      byCandidate[ck] = (byCandidate[ck] || 0) + 1;
    }
    return { byHarness, byCandidate };
  }

  function getConcurrencyCaps() {
    return resolveConcurrencyCaps(ctx.watchdog ? ctx.watchdog.getConfig() : {});
  }

  function activeModelCounts() {
    const byHarness = {};
    const byCandidate = {};
    for (const p of data.projects) {
      for (const n of p.nodes || []) {
        if (!n || n.archived || n.reviewStatus !== 'running') continue;
        const h = String(n.tool || '').trim();
        if (!h) continue;
        byHarness[h] = (byHarness[h] || 0) + 1;
        const ck = `${h}|${String(n.model || '').trim()}`;
        byCandidate[ck] = (byCandidate[ck] || 0) + 1;
      }
    }
    return { byHarness, byCandidate };
  }

  function machineHarnesses(machineName) {
    const m = machines && machines.get(machineName);
    const clients = Array.isArray(m && m.mcpStatus && m.mcpStatus.clients) ? m.mcpStatus.clients : [];
    return clients.filter((c) => c && c.present && c.id).map((c) => c.id);
  }

  async function handleQuotaExhausted(proj, node, reason = 'quota') {
    if (!proj || !node) return;
    const prevKey = `${node.tool || 'claude'}|${node.model || ''}`;
    modelRouter.markCooldown(node.tool || 'claude', node.model || '', reason);
    const masterNode = (proj.nodes || []).find((n) => n.role === 'master' && n.id !== node.id);
    const masterMention = `${mentionTokenOf(masterNode)} `;

    if (node.pool) {
      const exclude = [prevKey];
      const relayCwd = node.cwd || ((proj.workspaces || []).find((w) => w.machine === node.machine) || {}).path || '';
      const roleDef = roleStore.get(node.role);
      const availHarnesses = machineHarnesses(node.machine);

      const liveM = machines && machines.get(node.machine);
      const liveSess = liveM && liveM.sessions && node.sessionId ? liveM.sessions.get(node.sessionId) : null;
      const recentLines = liveSess && Array.isArray(liveSess.lines)
        ? liveSess.lines.filter((l) => l && l.text).slice(-10).map((l) => `  - ${String(l.text).slice(0, 180)}`)
        : [];
      const recentBoard = board.read(proj.id, { since: 0, limit: 12 }).entries || [];
      const boardSummary = recentBoard.slice(-6).map((e) => `  - #${e.seq} [${e.agent}]: ${String(e.text || '').replace(/\s+/g, ' ').slice(0, 160)}`);
      const myTasks = (proj.tasks || []).filter((t) => t.status !== 'done' && (!t.ownerNodeId || t.ownerNodeId === node.id));

      for (let attempt = 0; attempt < 10; attempt++) {
        const pick = modelRouter.selectCandidate(node.pool, {
          exclude,
          activeCounts: activeModelCounts(),
          availableHarnesses: availHarnesses.length ? availHarnesses : null,
          projectCounts: projectModelCounts(proj),
          concurrencyCaps: getConcurrencyCaps(),
        });
        if (!pick.ok || !pick.candidate) break;
        const fb = pick.candidate;
        const fbTool = TOOLS.includes(fb.harness) ? fb.harness : 'claude';
        const fbModel = fb.model || '';
        const fbKey = `${fb.harness}|${fbModel}`;

        await postBoard({
          projectId: proj.id,
          agent: '模型路由',
          kind: 'watchdog',
          text: `节点 ${node.alias || node.id} (${node.tool}${node.model ? ':' + node.model : ''}) 命中额度/限流熔断（${cleanStr(reason, 80)}），自动回落至 ${fbTool}${fbModel ? ':' + fbModel : ''}（模型池 ${node.pool}）接力执行。`,
          skipWake: true,
        });

        if (!relayCwd) {
          node.tool = fbTool;
          node.model = fbModel;
          node.updatedAt = Date.now();
          save();
          return;
        }

        const sinceSeq = Math.max(0, node.lastReadSeq || 0);
        const relayLines = [
          `[AmeMesh 跨 Harness 上下文完整接力 | 项目：${proj.name}]`,
          `- 接管节点：${node.alias || node.id} (projectId="${proj.id}", nodeId="${node.id}")`,
          `- 接力原因：原模型 ${prevKey} 额度耗尽/限流，由模型池「${node.pool}」自动切换至 ${fbTool}${fbModel ? ':' + fbModel : ''}`,
          roleDef && roleDef.body ? `- 角色规范（${roleDef.name}）：\n${roleDef.body}` : null,
          roleDef && roleDef.readOnly ? '- [只读角色硬约束] 你是只读验收角色，严禁修改任何业务代码或产出文件。' : null,
          fb.quirks ? `- 模型微调提示：${fb.quirks}` : null,
          node.goal ? `- 当前目标：${node.goal}` : null,
          node.stopCondition ? `- 停机条件：${node.stopCondition}` : null,
          Array.isArray(node.boundaries) && node.boundaries.length ? `- 允许修改边界（Boundaries）：${node.boundaries.join(', ')}` : null,
          Array.isArray(node.doneWhen) && node.doneWhen.length ? `- 验收条件（Done When）：\n${node.doneWhen.map((x, i) => `  ${i + 1}. ${String(x).replace(/^\s*\d+[\.\)、]\s*/, '')}`).join('\n')}` : null,
          Array.isArray(node.checks) && node.checks.length ? `- 必跑验证命令：${node.checks.join(' ; ')}` : null,
          node.lastReport ? `- 上次阶段汇报：${node.lastReport.slice(0, 400)}` : null,
          myTasks.length ? `- 待完成任务：\n${myTasks.map((t) => `  - [${t.id}] (${t.status}) ${t.title}`).join('\n')}` : null,
          recentLines.length ? `- 前任会话最后进展（上下文继承）：\n${recentLines.join('\n')}` : null,
          boardSummary.length ? `- 最近黑板记录：\n${boardSummary.join('\n')}` : null,
          `- 如需更多历史细节可调用 mesh_board_read(since=${sinceSeq})，请基于上述继承上下文无缝继续完成任务。`,
        ].filter(Boolean);

        const prevTool = node.tool;
        const prevModel = node.model;
        const prevSid = node.sessionId;
        node.tool = fbTool;
        node.model = fbModel;
        node.sessionId = '';
        node.reviewStatus = 'running';
        node.lastAct = '';
        node.updatedAt = Date.now();

        const spKey = `${node.machine}|${normFolderPath(relayCwd)}`;
        const spList = pendingSpawns.get(spKey) || [];
        spList.push({ projectId: proj.id, nodeId: node.id, t0: Date.now() });
        pendingSpawns.set(spKey, spList);

        const launchRes = await sendToAgent(node.machine, {
          t: 'launch',
          cwd: relayCwd,
          prompt: deliverPromptFor(fbTool, relayLines.join('\n').slice(0, 7800)),
          tool: fbTool,
          ...(fbModel ? { model: fbModel } : {}),
          meshEnv: { AME_PROJECT_ID: proj.id, AME_NODE_ID: node.id },
        });
        if (launchRes && launchRes.ok) {
          save();
          return;
        }
        const rem = (pendingSpawns.get(spKey) || []).filter((x) => x.nodeId !== node.id);
        if (rem.length) pendingSpawns.set(spKey, rem);
        else pendingSpawns.delete(spKey);
        node.tool = prevTool;
        node.model = prevModel;
        node.sessionId = prevSid;
        modelRouter.markCooldown(fb.harness, fbModel, (launchRes && launchRes.msg) || 'relay_launch_failed');
        exclude.push(fbKey);
      }

      node.watchdogAlert = { code: 'POOL_EXHAUSTED', label: '模型池全部耗尽', at: Date.now() };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'POOL_EXHAUSTED',
        machine: node.machine,
        nodeId: node.id,
        summary: `模型池「${node.pool}」内所有候选均已冷却或耗尽`,
        payload: { pool: node.pool, reason: cleanStr(reason, 120) },
      });
      await postBoard({
        projectId: proj.id,
        agent: '模型路由',
        kind: 'watchdog',
        text: `${masterMention}[模型池耗尽] 节点 ${node.alias || node.id} 所属模型池「${node.pool}」内所有候选模型均已冷却或耗尽（原因：${cleanStr(reason, 120)}），请介入降级模型组或等待额度重置。`,
      });
      if (typeof notify === 'function') {
        notify({
          title: '看门狗 · 模型池全部耗尽',
          body: `${proj.name} / 模型池「${node.pool}」内所有候选均不可用`,
          tag: `pool-exhausted-${proj.id}-${node.pool}`,
          url: `/#proj=${proj.id}`,
        });
      }
      save();
      return;
    }

    recordEvent(proj, {
      source: 'watchdog',
      kind: 'QUOTA_EXHAUSTED',
      machine: node.machine,
      nodeId: node.id,
      summary: `节点 ${node.alias || node.id} (${prevKey}) 额度耗尽，已熔断冷却`,
      payload: { reason: cleanStr(reason, 120) },
    });
    await postBoard({
      projectId: proj.id,
      agent: '模型路由',
      kind: 'watchdog',
      text: `${masterMention}[额度耗尽] 节点 ${node.alias || node.id} (${prevKey}) 触发额度/限流熔断，未绑定模型池无法自动回落，请手动处理。`,
    });
    if (typeof notify === 'function') {
      notify({
        title: '看门狗 · 节点额度耗尽',
        body: `${proj.name} / ${node.alias || node.id} (${prevKey}) 额度耗尽`,
        tag: `quota-${node.id}`,
        url: `/#proj=${proj.id}`,
      });
    }
    save();
  }

  async function handleL3Idle(proj, masterNode) {
    if (!proj || !masterNode || proj.deliveryGate !== 'L3' || proj.autoJudgeDone === true) return null;
    proj.lastAutoJudgeAt = Date.now();
    const live = liveSessionOf(masterNode.machine, masterNode.sessionId);
    const masterLastOutput = [
      masterNode.lastReport || '',
      (live && (live.tail || live.lastAct || live.preview)) || '',
    ].filter(Boolean).join('\n---\n');
    let boardEntries = [];
    try {
      const b = board.read(proj.id, { since: 0, limit: 30 });
      boardEntries = (b && Array.isArray(b.entries)) ? b.entries.slice(-15) : [];
    } catch {}

    const count = Number(proj.autoJudgeCount) || 0;
    const cap = Number(proj.maxAutoJudge) || 5;
    const verdictRes = await judgeL3Stall({
      project: proj,
      masterLastOutput,
      boardEntries,
      autoJudgeCount: count,
      maxAutoJudge: cap,
      dataDir,
      egress: typeof getEgress === 'function' ? getEgress() : null,
      magpie: typeof getMagpie === 'function' ? getMagpie() : null,
    });

    const tagInfo = `${verdictRes.provider}${verdictRes.model ? ' · ' + verdictRes.model : ''}`;
    if (verdictRes.verdict === 'CONTINUE' && verdictRes.followupPrompt) {
      proj.autoJudgeCount = count + 1;
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'L3_AUTO_CONTINUE',
        machine: masterNode.machine,
        nodeId: masterNode.id,
        summary: `L3 裁判续推 (${proj.autoJudgeCount}/${cap})：${verdictRes.reason}`,
        payload: { provider: verdictRes.provider, model: verdictRes.model },
      });
      try {
        await postBoard({
          projectId: proj.id,
          agent: 'L3 裁判',
          kind: 'control',
          text: `[L3 自动续推 ${proj.autoJudgeCount}/${cap} · ${tagInfo}] ${verdictRes.reason}`,
        });
      } catch {}
      await sendToAgent(masterNode.machine, {
        t: 'send',
        id: masterNode.sessionId,
        text: `[L3 Auto-Mode 裁判指令 ${proj.autoJudgeCount}/${cap}]\n${verdictRes.followupPrompt}`,
      });
      save();
      return verdictRes;
    }

    proj.autoJudgeDone = true;
    const isDone = verdictRes.verdict === 'DONE';
    recordEvent(proj, {
      source: 'watchdog',
      kind: isDone ? 'L3_AUTO_DONE' : 'L3_AUTO_ESCALATE',
      machine: masterNode.machine,
      nodeId: masterNode.id,
      summary: `L3 裁判${isDone ? '确认完成' : '请求人工介入'}：${verdictRes.reason}`,
      payload: { verdict: verdictRes.verdict, provider: verdictRes.provider, model: verdictRes.model },
    });
    try {
      await postBoard({
        projectId: proj.id,
        agent: 'L3 裁判',
        kind: isDone ? 'control' : 'alert',
        text: `[L3 裁判 · ${verdictRes.verdict} · ${tagInfo}] ${verdictRes.reason}`,
      });
    } catch {}
    if (typeof notify === 'function') {
      try {
        notify({
          title: isDone ? `L3 项目已完成 · ${proj.name}` : `L3 项目需人工拍板 · ${proj.name}`,
          body: `${verdictRes.reason}（已自动续推 ${count}/${cap} 轮）`,
          tag: `l3-judge-${proj.id}`,
          url: `/#proj=${proj.id}`,
        });
      } catch {}
    }
    save();
    return verdictRes;
  }

  function collectPeerBoundaries(proj, node) {
    if (!proj || !Array.isArray(proj.nodes) || !node || !node.machine || !node.cwd) return [];
    const targetCwd = normFolderPath(node.cwd);
    if (!targetCwd) return [];
    const nodeStartAt = node.createdAt || 0;
    const seen = new Set();
    const out = [];
    for (const n of proj.nodes) {
      if (!n || n.id === node.id) continue;
      if (n.machine !== node.machine) continue;
      if (!n.cwd || normFolderPath(n.cwd) !== targetCwd) continue;
      if (n.archived && (n.updatedAt || 0) < nodeStartAt) continue;
      if (!Array.isArray(n.boundaries) || !n.boundaries.length) continue;
      for (const b of n.boundaries) {
        const s = String(b || '').trim();
        if (s && !seen.has(s)) {
          seen.add(s);
          out.push(s);
        }
      }
    }
    return out;
  }

  async function postBoard(d = {}, internal = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    const isUiOrigin = d._origin === 'ui';
    // Phase 1a: cross-project writes are rejected. (Phase 1b will allow Sub-Master -> parent board.)
    const proxySource = parentAccess(resolved);
    if (resolved.isCrossProject && !proxySource && !isUiOrigin) {
      const fromName = (resolved.sourceProject && (resolved.sourceProject.name || resolved.sourceProject.id)) || '其他活跃项目';
      return {
        ok: false,
        crossProject: true,
        msg: `跨项目写入暂未开放（Phase 1a）：当前会话归属「${fromName}」，不能直接写入项目 ${proj.id} 的黑板；请传本项目的 projectId，或改用 UI 发帖。`,
      };
    }

    const rawMachine = d.fromMachine || d.machine;
    const rawSession = d.fromSessionId || d.sessionId;
    let fromNode = proxySource ? resolved.sourceNode : (resolved.node || null);
    let unregisteredSession = '';
    if (!fromNode && rawMachine && rawSession) {
      const bindRes = ensureMasterSessionBind(proj, {
        machine: rawMachine,
        sessionId: rawSession,
        callerCwd: d.callerCwd || d.cwd,
        callerNodeId: d.fromNodeId || d.nodeId,
      });
      if (bindRes.node) {
        fromNode = bindRes.node;
      } else if (!isUiOrigin && (bindRes.conflict || bindRes.existingMaster || bindRes.slotMismatch)) {
        // Allowed to post (keeps existing agent flows working) but never impersonates Master/管理员.
        unregisteredSession = rawSession;
      }
    }

    let text = cleanStr(d.text, 12000);
    if (!text) return { ok: false, msg: '发帖内容不能为空' };

    const kind = cleanStr(d.kind, 20) || 'post';
    const shouldAudit = Boolean(d.done || kind === 'report' || d.gitAudit);
    const auditRes = shouldAudit
      ? evaluateGitAudit(fromNode, d.gitAudit, d.boundaries, collectPeerBoundaries(proxySource ? resolved.sourceProject : proj, fromNode))
      : null;
    const warnings = formatAuditWarnings(auditRes);
    if (warnings.length) {
      text = `${text}\n${warnings.join('\n')}`;
    }

    const unregisteredLabel = unregisteredSession ? `未登记会话 ${shortSidLabel(unregisteredSession)}` : '';
    // 「管理员」 is reserved for the trusted Web UI entry (`_origin === 'ui'`) or a truly internal call
    // that carries neither session nor machine. An agent RPC caller that knows its machine must never
    // be labelled as the human 管理员.
    const allowAdminLabel = isUiOrigin || (!rawMachine && !rawSession);
    let agentName;
    if (unregisteredSession) {
      agentName = unregisteredLabel;
    } else if (proxySource) {
      agentName = `${resolved.sourceProject.name} / ${fromNode.alias || fromNode.id}`;
    } else if (fromNode) {
      agentName = fromNode.alias || fromNode.id;
    } else if (allowAdminLabel) {
      agentName = cleanStr(d.agent, 60) || '管理员';
    } else {
      const claimed = cleanStr(d.agent, 60);
      agentName = (claimed && claimed !== '管理员') ? claimed : '未登记会话';
    }
    const artifacts = normalizeStrArray(d.artifacts, 20, 400);
    const entry = board.append(proj.id, {
      channel: cleanStr(d.channel, 40) || 'main',
      kind,
      agent: agentName,
      nodeId: proxySource ? resolved.sourceProject.id : (fromNode ? fromNode.id : null),
      ...(proxySource ? { excludeId: resolved.sourceProject.id, crossProject: { fromProjectId: resolved.sourceProject.id,
        fromProjectName: resolved.sourceProject.name, fromNodeId: fromNode.id, fromAlias: fromNode.alias || '' } } : {}),
      text,
      ...(Array.isArray(d.mentions) ? { mentions: d.mentions } : {}),
      ...(typeof d.mentionAll === 'boolean' ? { mentionAll: d.mentionAll } : {}),
      ...(d.skipTextMentionParse === true ? { skipTextMentionParse: true } : {}),
      ...(d.decisionId ? { decisionId: cleanStr(d.decisionId, 60) } : {}),
      artifacts,
      done: Boolean(d.done),
      audit: auditRes,
    });

    if (fromNode) {
      const postKey = proxySource ? 'parentLastPostSeq' : 'lastPostSeq';
      const readKey = proxySource ? 'parentLastReadSeq' : 'lastReadSeq';
      fromNode[postKey] = entry.seq;
      fromNode[readKey] = Math.max(fromNode[readKey] || 0, entry.seq);
      fromNode.updatedAt = Date.now();
    }

    const wakeChannelSet = new Set((entry.mentionChannels || []).map((c) => String(c).toLowerCase()));
    const entryChannel = String(entry.channel || 'main').toLowerCase();
    if (entryChannel && entryChannel !== 'main') {
      wakeChannelSet.add(entryChannel);
    }
    const channelSubscribedIds = new Set();
    if (wakeChannelSet.size > 0) {
      for (const chObj of board.getChannels(proj.id)) {
        if (chObj.archived) continue;
        if (wakeChannelSet.has(String(chObj.name || '').toLowerCase())) {
          for (const subId of chObj.subscribers || []) {
            channelSubscribedIds.add(subId);
          }
        }
      }
    }

    const resolvedIds = new Set(Array.isArray(entry.targets) ? entry.targets : []);
    let targets = [...(proj.nodes || []), ...boardProxies(proj)].filter((n) => {
      if (n.archived) return false;
      if (fromNode && n.id === fromNode.id) return false;
      if (proxySource && n.id === resolved.sourceProject.id) return false;
      if (internal.targetOnlyId) return n.id === internal.targetOnlyId;
      if (entry.mentionAll || entry.targetsAll || n.wakeMode === 'all') return true;
      if (channelSubscribedIds.has(n.id)) return true;
      return resolvedIds.has(n.id);
    });

    proj.siblingRoundState = proj.siblingRoundState || {};
    const round = proj.siblingRoundState[entryChannel] || { count: 0, lastMissionId: '', paused: false, pausedAt: 0 };
    if (isUiOrigin || (!proxySource && fromNode && fromNode.role === 'master')) {
      Object.assign(round, { count: 0, lastMissionId: '', paused: false, pausedAt: 0 });
    } else if (proxySource && d.skipWake !== true && !round.paused && targets.some((n) => n.role === 'mission_proxy') && round.lastMissionId !== resolved.sourceProject.id) {
      round.count += 1;
      round.lastMissionId = resolved.sourceProject.id;
      if (round.count >= (proj.maxSiblingRounds || 6)) {
        round.paused = true;
        round.pausedAt = Date.now();
        Promise.resolve(postBoard({ projectId: proj.id, agent: '系统', kind: 'system', text: '@master 兄弟子局协同已达轮次上限，请介入。' })).catch(() => {});
      }
    }
    proj.siblingRoundState[entryChannel] = round;
    if (proxySource && round.paused) targets = targets.filter((n) => n.role === 'master');

    const deliveries = [];
    for (const targetNode of targets) {
      const proxy = targetNode.role === 'mission_proxy';
      const actualNode = proxy ? targetNode.targetNode : targetNode;
      const actualProject = proxy ? targetNode.targetProject : proj;
      if (internal.targetContract && targetNode.id === internal.targetOnlyId && d.skipWake !== true) {
        const contract = internal.targetContract;
        if (typeof contract.goal === 'string' && contract.goal.trim()) actualNode.goal = cleanStr(contract.goal, 1000);
        if (typeof contract.stopCondition === 'string' && contract.stopCondition.trim()) actualNode.stopCondition = cleanStr(contract.stopCondition, 1000);
        actualNode.reviewStatus = 'running';
      }
      actualNode[proxy ? 'parentLastMentionedSeq' : 'lastMentionedSeq'] = entry.seq;
      actualNode[proxy ? 'parentLastMentionedAt' : 'lastMentionedAt'] = entry.ts;
      if (d.skipWake !== true) {
        let wakePrompt = formatWakePrompt({ project: proj, entry, targetNode });
        if (proxy) wakePrompt += `\n不传 projectId 默认作用于本子局；回复或读取父黑板请显式传 projectId="${proj.id}" 或 "parent"。`;
        const deliv = await deliverToNode(actualProject, actualNode, wakePrompt, { seq: entry.seq, boardProjectId: proj.id, forceWake: internal.forceWake === true });
        deliveries.push({ nodeId: targetNode.id, alias: targetNode.alias, ...deliv });
      }
    }

    const mentionsMaster = Array.isArray(entry.mentions)
      && entry.mentions.some((m) => String(m || '').toLowerCase() === 'master');
    const deliveredBoundMaster = targets.some((t) => t.role === 'master' && Boolean(t.sessionId));
    let masterUnbound = false;
    if (mentionsMaster && !deliveredBoundMaster && d.skipWake !== true) {
      masterUnbound = true;
      if (typeof notify === 'function') {
        const isWatchdog = kind === 'watchdog' || /^@master\s+\[W\d+\]/i.test(text);
        notify({
          title: isWatchdog ? `蜂群看门狗告警 · ${proj.name}` : `@master 新消息 (#${entry.seq}) · ${proj.name}`,
          body: `${agentName}：${text.replace(/\s+/g, ' ').slice(0, 140)}（主控未绑定，请到看板查看或用 mesh_status 补绑）`,
          tag: `mesh-master-${proj.id}-${entry.seq}`,
          url: `/#proj=${proj.id}`,
        });
      }
    }

    save();
    return { ok: true, entry, deliveries, ...(proxySource && round.paused ? { siblingPaused: true } : {}), ...(masterUnbound ? { masterUnbound: true } : {}), project: enrichProject(proj), projectId: proj.id };
  }

  function readBoard(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.nodeId || d.fromNodeId,
      machine: d.machine || d.fromMachine,
      sessionId: d.sessionId || d.fromSessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    if (resolved.isCrossProject && !parentAccess(resolved) && d._origin !== 'ui') return { ok: false, crossProject: true, msg: '无权读取其他项目黑板' };
    const isParent = parentAccess(resolved);
    const node = isParent ? resolved.sourceNode : (resolved.node || null);

    let seqList = null;
    if (Array.isArray(d.seqList)) {
      seqList = d.seqList.map((x) => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0);
    } else if (typeof d.seqList === 'string' && d.seqList.trim()) {
      seqList = d.seqList.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isSafeInteger(n) && n > 0);
    }

    const { entries, latestSeq } = board.read(proj.id, {
      since: Number(d.since) || 0,
      limit: Number(d.limit) || 50,
      channel: cleanStr(d.channel, 40),
      seqList,
    });

    if (node && entries.length) {
      const maxSeq = entries.reduce((mx, e) => (e.seq > mx ? e.seq : mx), 0);
      const readKey = isParent ? 'parentLastReadSeq' : 'lastReadSeq';
      node[readKey] = Math.max(node[readKey] || 0, maxSeq);
      if (Array.isArray(node.inbox) && node.inbox.length) {
        // Only clear inbox items belonging to this project; items from other boards (e.g. parent)
        // are kept. Items without a projectId belong to this project (legacy) and keep the old
        // "no seq -> cleared" semantics.
        node.inbox = node.inbox.filter((m) => {
          if (!m) return false;
          const itemProjId = m.projectId || (isParent ? resolved.sourceProject.id : proj.id);
          if (itemProjId !== proj.id) return true;
          return Boolean(m.seq) && m.seq > node[readKey];
        });
      }
      save();
    }

    return {
      ok: true,
      projectId: proj.id,
      entries,
      latestSeq,
      lastReadSeq: node ? node[isParent ? 'parentLastReadSeq' : 'lastReadSeq'] || 0 : 0,
    };
  }

  function manageChannel(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    let proj = resolved.project;
    if (!proj && d.nodeId) {
      const byNode = resolveCaller({ projectId: d.projectId, nodeId: d.nodeId });
      proj = byNode.project;
    }
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    const fromNode = resolved.node || null;

    const action = cleanStr(d.action, 20) || 'list';
    if (action === 'list') {
      return { ok: true, channels: board.getChannels(proj.id), project: enrichProject(proj) };
    }

    const rawCh = cleanStr(d.channel, 40);
    if (!rawCh || !/^[A-Za-z0-9_\u4e00-\u9fa5-]{1,32}$/.test(rawCh)) {
      return { ok: false, msg: '频道名不合法，仅支持 1~32 位字母、数字、中文、下划线或连字符' };
    }
    const ch = rawCh.toLowerCase();

    const resolveTargetNodeId = (raw) => {
      const val = cleanStr(raw, 60);
      if (!val) return '';
      const matched = [...(proj.nodes || []), ...boardProxies(proj)].find((n) => n.id === val || n.alias === val);
      return matched ? matched.id : val;
    };
    const targetNodeId = resolveTargetNodeId(d.nodeId) || (fromNode ? fromNode.id : '');
    const cleanDesc = cleanStr(d.desc, 200);
    const agentName = cleanStr(d.agent, 60) || (fromNode ? (fromNode.alias || fromNode.id) : '管理员');

    if (action === 'create') {
      const entry = board.append(proj.id, {
        channel: ch,
        kind: 'control',
        agent: agentName,
        nodeId: fromNode ? fromNode.id : null,
        text: `[频道控制] 创建频道 #${ch}${cleanDesc ? '：' + cleanDesc : ''}`,
        control: { op: 'channel_create', channel: ch, desc: cleanDesc },
      });
      save();
      return { ok: true, entry, channels: board.getChannels(proj.id), project: enrichProject(proj) };
    }

    if (action === 'subscribe' || action === 'unsubscribe') {
      if (!targetNodeId) return { ok: false, msg: '请指定要操作的节点 nodeId' };
      const label = action === 'subscribe' ? '订阅' : '退订';
      const entry = board.append(proj.id, {
        channel: ch,
        kind: 'control',
        agent: agentName,
        nodeId: fromNode ? fromNode.id : null,
        text: `[频道控制] 节点 ${targetNodeId} ${label}频道 #${ch}`,
        control: { op: `channel_${action}`, channel: ch, nodeId: targetNodeId },
      });
      save();
      return { ok: true, entry, channels: board.getChannels(proj.id), project: enrichProject(proj) };
    }

    if (action === 'archive') {
      if (ch === 'main') return { ok: false, msg: '默认频道 main 不可归档' };
      const entry = board.append(proj.id, {
        channel: ch,
        kind: 'control',
        agent: agentName,
        nodeId: fromNode ? fromNode.id : null,
        text: `[频道控制] 归档频道 #${ch}`,
        control: { op: 'channel_archive', channel: ch },
      });
      save();
      return { ok: true, entry, channels: board.getChannels(proj.id), project: enrichProject(proj) };
    }

    return { ok: false, msg: '未知的 channel 操作：' + action };
  }

  function sanitizeTrackId(raw) {
    const s = cleanStr(raw, 32).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return s || '';
  }

  function ensureTrackRecord(proj, trackId, opts = {}) {
    proj.tracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    const id = sanitizeTrackId(trackId) || 'main';
    let tr = proj.tracks.find((x) => x && x.id === id);
    if (!tr) {
      tr = {
        id,
        name: cleanStr(opts.name, 48) || (id === 'main' ? '主线' : id),
        leadNodeId: cleanStr(opts.leadNodeId, 60),
        channel: cleanStr(opts.channel, 40) || id,
        desc: cleanStr(opts.desc, 200),
        order: Number.isFinite(opts.order) ? opts.order : (id === 'main' ? 0 : proj.tracks.length + 1),
        createdAt: Date.now(),
      };
      proj.tracks.push(tr);
    }
    return tr;
  }

  function manageTrack(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    proj.tracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    const action = cleanStr(d.action, 20) || 'list';

    const resolveNodeRef = (raw) => {
      const val = cleanStr(raw, 60);
      if (!val) return '';
      const matched = (proj.nodes || []).find((n) => n.id === val || n.alias === val);
      return matched ? matched.id : val;
    };

    if (action === 'list') {
      const ep = enrichProject(proj);
      return { ok: true, tracks: ep.tracks, project: ep };
    }

    if (action === 'upsert' || action === 'add' || action === 'update') {
      const rawId = sanitizeTrackId(d.trackId || d.id || d.channel || d.name);
      const id = rawId || (d.name ? `sub-${Date.now().toString(36).slice(-4)}` : '');
      if (!id) return { ok: false, msg: '泳道 ID 或名称不能为空' };
      const existing = proj.tracks.find((x) => x && x.id === id);
      const name = cleanStr(d.name, 48) || (existing ? existing.name : (id === 'main' ? '主线' : id));
      const leadNodeId = typeof d.leadNodeId === 'string' ? resolveNodeRef(d.leadNodeId) : (existing ? existing.leadNodeId : '');
      const rawCh = typeof d.channel === 'string' && d.channel.trim()
        ? cleanStr(d.channel, 40).replace(/^#+/, '').toLowerCase()
        : (existing ? existing.channel : id);
      const channel = (id === 'main') ? 'main' : (rawCh || id);
      const desc = typeof d.desc === 'string' ? cleanStr(d.desc, 200) : (existing ? existing.desc : '');
      const order = Number.isFinite(d.order) ? d.order : (existing ? existing.order : (id === 'main' ? 0 : proj.tracks.length + 1));

      if (existing) {
        existing.name = name;
        existing.leadNodeId = leadNodeId;
        existing.channel = channel;
        existing.desc = desc;
        existing.order = order;
      } else {
        if (proj.tracks.length >= 24) return { ok: false, msg: '项目泳道数量已达上限 (24)' };
        proj.tracks.push({ id, name, leadNodeId, channel, desc, order, createdAt: Date.now() });
      }

      // 子泳道自动建立同名黑板频道，并仅订阅小队长（绝不自动订阅主 Master）
      if (id !== 'main' && channel && channel !== 'main' && /^[A-Za-z0-9_\u4e00-\u9fa5-]{1,32}$/.test(channel)) {
        const chList = board.getChannels(proj.id);
        const hasCh = chList.some((c) => String(c.name || '').toLowerCase() === channel && !c.archived);
        if (!hasCh) {
          board.append(proj.id, {
            channel,
            kind: 'control',
            agent: '泳道管理',
            nodeId: null,
            text: `[频道控制] 创建子泳道频道 #${channel}（${name}）`,
            control: { op: 'channel_create', channel, desc: desc || `子项目泳道：${name}` },
          });
        }
        if (leadNodeId) {
          const leadNode = (proj.nodes || []).find((n) => n.id === leadNodeId);
          if (!leadNode || leadNode.role !== 'master') {
            const chObj = board.getChannels(proj.id).find((c) => String(c.name || '').toLowerCase() === channel);
            const alreadySub = chObj && Array.isArray(chObj.subscribers) && chObj.subscribers.includes(leadNodeId);
            if (!alreadySub) {
              board.append(proj.id, {
                channel,
                kind: 'control',
                agent: '泳道管理',
                nodeId: null,
                text: `[频道控制] 子泳道负责人 ${leadNodeId} 自动订阅频道 #${channel}`,
                control: { op: 'channel_subscribe', channel, nodeId: leadNodeId },
              });
            }
          }
        }
      }

      save();
      const ep = enrichProject(proj);
      return { ok: true, track: ep.tracks.find((x) => x.id === id), tracks: ep.tracks, project: ep };
    }

    if (action === 'remove') {
      const id = sanitizeTrackId(d.trackId || d.id);
      if (!id || id === 'main') return { ok: false, msg: '默认主线泳道 main 不可删除' };
      const before = proj.tracks.length;
      proj.tracks = proj.tracks.filter((x) => x && x.id !== id);
      for (const t of proj.tasks || []) {
        if ((t.track || 'main') === id) {
          t.track = 'main';
          t.updatedAt = Date.now();
        }
      }
      if (proj.tracks.length === before && !(proj.tasks || []).some((t) => t.track === id)) {
        // Still save in case tasks were migrated
      }
      save();
      const ep = enrichProject(proj);
      return { ok: true, tracks: ep.tracks, project: ep };
    }

    return { ok: false, msg: '未知的 track 操作：' + action };
  }

  async function manageTask(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    proj.tasks = proj.tasks || [];
    const action = cleanStr(d.action, 20) || 'list';
    // Phase 1a: cross-project task writes are rejected; read-only actions stay available.
    if (resolved.isCrossProject && action !== 'list' && action !== 'track_list') {
      const fromName = (resolved.sourceProject && (resolved.sourceProject.name || resolved.sourceProject.id)) || '其他活跃项目';
      return {
        ok: false,
        crossProject: true,
        msg: `跨项目任务写入暂未开放（Phase 1a）：当前会话归属「${fromName}」，不能修改项目 ${proj.id} 的任务；请核对 projectId。`,
      };
    }

    const resolveOwnerId = (rawOwner) => {
      const val = cleanStr(rawOwner, 60);
      if (!val) return '';
      const matched = (proj.nodes || []).find((n) => n.id === val || n.alias === val);
      return matched ? matched.id : val;
    };

    if (action === 'track_list') return manageTrack({ ...d, action: 'list' });
    if (action === 'track_upsert') return manageTrack({ ...d, action: 'upsert' });
    if (action === 'track_remove') return manageTrack({ ...d, action: 'remove' });

    if (action === 'list') {
      return { ok: true, tasks: proj.tasks, tracks: enrichProject(proj).tracks, project: enrichProject(proj) };
    }

    if (action === 'add') {
      const title = cleanStr(d.title, 200);
      if (!title) return { ok: false, msg: '任务标题不能为空' };
      if (proj.tasks.length >= 200) return { ok: false, msg: '项目任务数量已达上限 (200)' };
      const now = Date.now();
      const trackId = sanitizeTrackId(d.track) || 'main';
      if (trackId !== 'main') ensureTrackRecord(proj, trackId);
      const task = {
        id: cleanStr(d.taskId || d.id, 40) || idGen('task'),
        title,
        desc: cleanStr(d.desc, 2000),
        track: trackId,
        phase: cleanStr(d.phase, 60),
        milestone: Boolean(d.milestone),
        ownerNodeId: resolveOwnerId(d.ownerNodeId),
        status: ['pending', 'in_progress', 'review', 'done', 'blocked'].includes(d.status) ? d.status : 'pending',
        ...(d.status === 'blocked' && d.blockReason ? { blockReason: cleanStr(d.blockReason, 40) } : {}),
        ...(d.status === 'blocked' && d.waitingDecisionId ? { waitingDecisionId: cleanStr(d.waitingDecisionId, 60) } : {}),
        blockedBy: normalizeStrArray(d.blockedBy, 20, 40),
        boundaries: normalizeStrArray(d.boundaries, 40, 300),
        doneWhen: normalizeStrArray(d.doneWhen, 30, 400),
        checks: normalizeStrArray(d.checks, 20, 300),
        boardRefs: Array.isArray(d.boardRefs)
          ? d.boardRefs.map((x) => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0)
          : [],
        artifacts: normalizeStrArray(d.artifacts, 20, 400),
        missionId: cleanStr(d.missionId, 60),
        rejectNote: cleanStr(d.rejectNote, 2000),
        createdAt: now,
        updatedAt: now,
      };
      proj.tasks.push(task);
      save();
      return { ok: true, task, tasks: proj.tasks, project: enrichProject(proj) };
    }

    const targetId = cleanStr(d.taskId || d.id, 40);
    const task = proj.tasks.find((t) => t.id === targetId);
    if (!task) return { ok: false, msg: '找不到指定任务' };

    if (action === 'claim') {
      const hasPendingDep = (task.blockedBy || []).some((depId) => {
        const dep = proj.tasks.find((x) => x.id === depId);
        return dep && dep.status !== 'done';
      });
      if (hasPendingDep) {
        return { ok: false, msg: '前置依赖任务尚未完成，无法认领' };
      }
      const ownerId = (resolved.node && resolved.node.id) || resolveOwnerId(d.ownerNodeId || d.nodeId);
      if (ownerId) task.ownerNodeId = ownerId;
      if (task.status === 'pending') task.status = 'in_progress';
      task.updatedAt = Date.now();
      save();
      return { ok: true, task, tasks: proj.tasks, project: enrichProject(proj) };
    }

    if (action === 'update') {
      const prevStatus = task.status;
      if (typeof d.title === 'string' && d.title.trim()) task.title = cleanStr(d.title, 200);
      if (typeof d.desc === 'string') task.desc = cleanStr(d.desc, 2000);
      if (typeof d.track === 'string') {
        const nextTrack = sanitizeTrackId(d.track) || 'main';
        task.track = nextTrack;
        if (nextTrack !== 'main') ensureTrackRecord(proj, nextTrack);
      }
      if (typeof d.phase === 'string') task.phase = cleanStr(d.phase, 60);
      if (typeof d.milestone === 'boolean') task.milestone = d.milestone;
      if (typeof d.ownerNodeId === 'string') task.ownerNodeId = resolveOwnerId(d.ownerNodeId);
      if (['pending', 'in_progress', 'review', 'done', 'blocked'].includes(d.status)) task.status = d.status;
      if (task.status !== 'blocked') {
        delete task.blockReason;
        delete task.waitingDecisionId;
        delete task.prevStatusBeforeDecision;
      } else {
        if (typeof d.blockReason === 'string') {
          const br = cleanStr(d.blockReason, 40);
          if (br) task.blockReason = br;
          else delete task.blockReason;
        }
        if (typeof d.waitingDecisionId === 'string') {
          const wd = cleanStr(d.waitingDecisionId, 60);
          if (wd) task.waitingDecisionId = wd;
          else delete task.waitingDecisionId;
        }
      }
      if (Array.isArray(d.blockedBy)) task.blockedBy = normalizeStrArray(d.blockedBy, 20, 40);
      if (Array.isArray(d.boundaries)) task.boundaries = normalizeStrArray(d.boundaries, 40, 300);
      if (Array.isArray(d.doneWhen)) task.doneWhen = normalizeStrArray(d.doneWhen, 30, 400);
      if (Array.isArray(d.checks)) task.checks = normalizeStrArray(d.checks, 20, 300);
      if (Array.isArray(d.boardRefs)) {
        task.boardRefs = d.boardRefs.map((x) => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0);
      }
      if (Array.isArray(d.artifacts)) task.artifacts = normalizeStrArray(d.artifacts, 20, 400);
      if (ctx.federation) ctx.federation.onTaskUpdate(proj, task, prevStatus, d);
      task.updatedAt = Date.now();
      save();

      const epTracks = enrichProject(proj).tracks || [];
      const findTrack = (tid) => epTracks.find((x) => x.id === (tid || 'main')) || null;
      const srcTrackId = task.track || 'main';
      const srcTrack = findTrack(srcTrackId);
      const masterNode = (proj.nodes || []).find((n) => n.role === 'master') || null;
      const unlockedTasks = [];
      let notifiedMasterOnMain = false;

      if (prevStatus !== 'done' && task.status === 'done') {
        for (const t of proj.tasks) {
          if (t.status !== 'pending' || !Array.isArray(t.blockedBy) || !t.blockedBy.includes(task.id)) continue;
          const allDepsDone = t.blockedBy.every((depId) => {
            const dep = proj.tasks.find((x) => x.id === depId);
            return dep && dep.status === 'done';
          });
          if (allDepsDone) {
            const dstTrackId = t.track || 'main';
            const dstTrack = findTrack(dstTrackId);
            const isCrossTrack = srcTrackId !== dstTrackId;
            const targetChannel = dstTrackId === 'main' ? 'main' : ((dstTrack && dstTrack.channel) || dstTrackId);
            const leadNode = dstTrack && dstTrack.leadNodeId
              ? (proj.nodes || []).find((n) => n.id === dstTrack.leadNodeId || n.alias === dstTrack.leadNodeId)
              : null;
            const ownerNode = (t.ownerNodeId && (proj.nodes || []).find((n) => !n.archived && (n.id === t.ownerNodeId || n.alias === t.ownerNodeId))) ||
              (dstTrackId === 'main' ? masterNode : (leadNode || masterNode)) || null;
            const missionTarget = t.missionId && boardProxies(proj).find((p) => p.id === t.missionId);
            const prefix = missionTarget ? `@${missionTarget.id} ` : (ownerNode ? `${mentionTokenOf(ownerNode)} ` : '');
            const upstreamArtifacts = Array.isArray(task.artifacts) && task.artifacts.length
              ? `\n上游产物：${task.artifacts.slice(0, 6).join('、')}`
              : '';
            const downstreamDoneWhen = Array.isArray(t.doneWhen) && t.doneWhen.length
              ? `\n验收要求：${t.doneWhen.slice(0, 4).join('；')}`
              : '';
            const isDirectHandoff = Boolean(t.ownerNodeId && ownerNode && (!masterNode || ownerNode.id !== masterNode.id));
            if (isDirectHandoff && ownerNode.reviewStatus !== 'running') {
              ownerNode.reviewStatus = 'running';
              ownerNode.updatedAt = Date.now();
            }
            const crossNote = isCrossTrack
              ? `[跨泳道解锁] 泳道「${(srcTrack && srcTrack.name) || srcTrackId}」的前置任务 [${task.id}] 已完成，任务 [${t.id}]「${t.title}」已自动解锁，可开始执行。${upstreamArtifacts}${downstreamDoneWhen}`
              : `${isDirectHandoff ? '[流水线自动接力] ' : ''}前置任务 [${task.id}] 已完成，任务 [${t.id}]「${t.title}」已自动解锁，可开始执行。${upstreamArtifacts}${downstreamDoneWhen}`;
            await postBoard({
              projectId: proj.id,
              channel: targetChannel,
              agent: '任务调度',
              kind: 'task',
              text: `${prefix}${crossNote}`,
              artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
            });
            if (targetChannel === 'main' && masterNode && ownerNode && ownerNode.id === masterNode.id) {
              notifiedMasterOnMain = true;
            }
            unlockedTasks.push(t);
          }
        }
        // 子泳道的关键里程碑完成时，自动向主线汇报（不依赖是否有下游任务）
        if (srcTrackId !== 'main' && task.milestone && !notifiedMasterOnMain) {
          const masterPrefix = masterNode ? `${mentionTokenOf(masterNode)} ` : '';
          await postBoard({
            projectId: proj.id,
            channel: 'main',
            agent: '任务调度',
            kind: 'task',
            text: `${masterPrefix}[里程碑达成] 子泳道「${(srcTrack && srcTrack.name) || srcTrackId}」的关键节点 [${task.id}]「${task.title}」已完成。`,
          });
        }
      } else if (prevStatus !== 'blocked' && task.status === 'blocked' && srcTrackId !== 'main') {
        // 子泳道任务受阻时自动向主线呼救
        const masterPrefix = masterNode ? `${mentionTokenOf(masterNode)} ` : '';
        await postBoard({
          projectId: proj.id,
          channel: 'main',
          agent: '任务调度',
          kind: 'task',
          text: `${masterPrefix}[子泳道受阻] 泳道「${(srcTrack && srcTrack.name) || srcTrackId}」的任务 [${task.id}]「${task.title}」标记为受阻，请关注或介入协调。`,
        });
      }
      return { ok: true, task, unlockedTasks, tasks: proj.tasks, project: enrichProject(proj) };
    }

    if (action === 'remove') {
      proj.tasks = proj.tasks.filter((t) => t.id !== targetId);
      save();
      return { ok: true, tasks: proj.tasks, project: enrichProject(proj) };
    }

    return { ok: false, msg: '未知的 task 操作：' + action };
  }

  // ---------- Human-in-the-loop Decision Queue (Non-blocking bypass + Context Deep Links) ----------
  function parseFileRefSpec(raw, defaultMachine = '') {
    const s = String(raw || '').trim();
    if (!s) return null;
    // Match trailing :line or :line-endLine (careful not to strip Windows drive letter C:\...)
    let filePath = s;
    let line = 0;
    let endLine = 0;
    const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(s);
    if (m && m[1].length > 1) {
      filePath = m[1].trim();
      line = parseInt(m[2], 10) || 0;
      endLine = m[3] ? (parseInt(m[3], 10) || 0) : 0;
    }
    const base = filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;
    return {
      type: 'file',
      machine: cleanStr(defaultMachine, 60),
      path: cleanStr(filePath, 400),
      ...(line > 0 ? { line } : {}),
      ...(endLine > line ? { endLine } : {}),
      label: line > 0 ? `${base}:${line}${endLine > line ? '-' + endLine : ''}` : base,
    };
  }

  function normalizeDecisionOptions(rawOptions, defaultOptionRaw = '') {
    const arr = Array.isArray(rawOptions) ? rawOptions : [];
    const out = [];
    const seen = new Set();
    const defLow = cleanStr(defaultOptionRaw, 120).toLowerCase();
    for (let i = 0; i < arr.length && out.length < 10; i++) {
      const item = arr[i];
      if (!item) continue;
      if (typeof item === 'string') {
        const lbl = cleanStr(item, 160);
        if (!lbl) continue;
        const oid = `opt${out.length + 1}`;
        seen.add(oid);
        out.push({
          id: oid,
          label: lbl,
          detail: '',
          recommended: Boolean(defLow && (oid === defLow || lbl.toLowerCase() === defLow)),
        });
      } else if (typeof item === 'object') {
        const lbl = cleanStr(item.label || item.title || item.text || item.id, 160);
        if (!lbl) continue;
        let oid = cleanStr(item.id, 40) || `opt${out.length + 1}`;
        while (seen.has(oid)) oid = `${oid}_${out.length + 1}`;
        seen.add(oid);
        const rec = Boolean(item.recommended || (defLow && (oid.toLowerCase() === defLow || lbl.toLowerCase() === defLow)));
        out.push({
          id: oid,
          label: lbl,
          detail: cleanStr(item.detail || item.desc || item.prosCons || '', 300),
          recommended: rec,
        });
      }
    }
    return out;
  }

  function normalizeContextRefs(proj, rawRefs = [], { sourceNode = null, defaultMachine = '', channel = 'main', boardRefs = [], files = [], taskIds = [], quote = '', ts = 0 } = {}) {
    const refs = [];
    const keys = new Set();
    const pushRef = (r) => {
      if (!r || !r.type) return;
      const key = r.type === 'session' ? `session:${r.machine}:${r.sessionId}:${r.quote || ''}:${r.turnIndex || ''}`
        : r.type === 'board' ? `board:${r.channel || 'main'}:${r.seq}`
        : r.type === 'file' ? `file:${r.machine}:${r.path}:${r.line || 0}`
        : r.type === 'task' ? `task:${r.taskId}`
        : '';
      if (!key || keys.has(key)) return;
      keys.add(key);
      refs.push(r);
    };

    for (const item of Array.isArray(rawRefs) ? rawRefs.slice(0, 20) : []) {
      if (!item || typeof item !== 'object') continue;
      const type = cleanStr(item.type, 20).toLowerCase();
      if (type === 'session') {
        const targetNode = item.nodeId ? (proj.nodes || []).find((n) => n.id === item.nodeId || n.alias === item.nodeId) : null;
        const mach = cleanStr(item.machine || (targetNode && targetNode.machine) || defaultMachine, 60);
        const sid = cleanStr(item.sessionId || (targetNode && targetNode.sessionId), 120);
        if (mach && sid) {
          pushRef({
            type: 'session',
            machine: mach,
            sessionId: sid,
            nodeId: cleanStr(item.nodeId || (targetNode && targetNode.id) || '', 60),
            label: cleanStr(item.label || (targetNode ? `会话 · ${targetNode.alias || targetNode.id}` : '定位会话上下文'), 80),
            ...(item.quote ? { quote: cleanStr(item.quote, 200) } : {}),
            ...(Number.isInteger(item.turnIndex) && item.turnIndex >= 0 ? { turnIndex: item.turnIndex } : {}),
            ...(Number(item.ts) > 0 ? { ts: Number(item.ts) } : {}),
          });
        }
      } else if (type === 'board') {
        const seq = parseInt(item.seq, 10);
        if (Number.isSafeInteger(seq) && seq > 0) {
          pushRef({
            type: 'board',
            seq,
            channel: cleanStr(item.channel || channel, 40) || 'main',
            label: cleanStr(item.label || `黑板 #${seq}`, 60),
          });
        }
      } else if (type === 'file') {
        const fpath = cleanStr(item.path, 400);
        if (fpath) {
          const line = parseInt(item.line, 10) || 0;
          const endLine = parseInt(item.endLine || item.to, 10) || 0;
          const base = fpath.split(/[\\/]/).filter(Boolean).pop() || fpath;
          pushRef({
            type: 'file',
            machine: cleanStr(item.machine || defaultMachine, 60),
            path: fpath,
            ...(line > 0 ? { line } : {}),
            ...(endLine > line ? { endLine } : {}),
            label: cleanStr(item.label || (line > 0 ? `${base}:${line}${endLine > line ? '-' + endLine : ''}` : base), 80),
          });
        }
      } else if (type === 'task') {
        const tid = cleanStr(item.taskId || item.id, 40);
        if (tid) {
          const tObj = (proj.tasks || []).find((t) => t.id === tid);
          pushRef({
            type: 'task',
            taskId: tid,
            label: cleanStr(item.label || (tObj ? `[${tid}] ${tObj.title}` : `[${tid}]`), 80),
          });
        }
      }
    }

    // Auto-attach caller/source session context link so user can jump straight to 糖糖看板
    if (sourceNode && sourceNode.machine && sourceNode.sessionId) {
      pushRef({
        type: 'session',
        machine: sourceNode.machine,
        sessionId: sourceNode.sessionId,
        nodeId: sourceNode.id,
        label: `定位会话 · ${sourceNode.alias || sourceNode.id}`,
        ...(quote ? { quote: cleanStr(quote, 200) } : {}),
        ...(ts > 0 ? { ts } : {}),
      });
    }

    for (const seq of boardRefs) {
      const n = parseInt(seq, 10);
      if (Number.isSafeInteger(n) && n > 0) {
        pushRef({ type: 'board', seq: n, channel, label: `黑板 #${n}` });
      }
    }

    for (const rawFile of files) {
      const parsed = parseFileRefSpec(rawFile, defaultMachine);
      if (parsed) pushRef(parsed);
    }

    for (const tid of taskIds) {
      const tObj = (proj.tasks || []).find((t) => t.id === tid);
      pushRef({
        type: 'task',
        taskId: tid,
        label: tObj ? `[${tid}] ${tObj.title}` : `[${tid}]`,
      });
    }

    return refs.slice(0, 20);
  }

  async function manageDecision(d = {}) {
    const rawAct = cleanStr(d.action, 20).toLowerCase() || 'list';
    const action = rawAct === 'create' || rawAct === 'add' ? 'ask'
      : rawAct === 'reply' || rawAct === 'answer' ? 'resolve'
      : rawAct === 'cancel' ? 'dismiss'
      : rawAct;
    // `list` is read-only: resolving the caller must not late-bind a session (resolveCaller's
    // maybeBindNodeSession path), otherwise a plain listing would mutate the empty Master slot.
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
      readOnly: action === 'list',
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    proj.decisions = Array.isArray(proj.decisions) ? proj.decisions : [];
    proj.tasks = Array.isArray(proj.tasks) ? proj.tasks : [];

    let fromNode = resolved.node || null;

    // Bind only for write actions.
    if (action !== 'list' && !fromNode && (d.fromMachine || d.machine) && (d.fromSessionId || d.sessionId)) {
      const bindRes = ensureMasterSessionBind(proj, {
        machine: d.fromMachine || d.machine,
        sessionId: d.fromSessionId || d.sessionId,
        callerCwd: d.callerCwd || d.cwd,
        callerNodeId: d.fromNodeId || d.nodeId,
      });
      if (bindRes.node) fromNode = bindRes.node;
    }

    // Phase 1a: cross-project and unregistered session writes are rejected; list stays readable.
    if (action !== 'list') {
      if (resolved.isCrossProject) {
        const fromName = (resolved.sourceProject && (resolved.sourceProject.name || resolved.sourceProject.id)) || '其他活跃项目';
        return {
          ok: false,
          crossProject: true,
          msg: `跨项目决策写入暂未开放（Phase 1a）：当前会话归属「${fromName}」，不能修改项目 ${proj.id} 的决策；请核对 projectId。`,
        };
      }
      const isUiOrigin = d._origin === 'ui';
      const rawSession = d.fromSessionId || d.sessionId;
      if (!isUiOrigin && rawSession && !fromNode) {
        return {
          ok: false,
          unregistered: true,
          msg: `未登记会话（${shortSidLabel(rawSession)}）无权在项目 ${proj.id} 上发起或处理决策；请先补绑 Master 会话，或仅使用 action='list' 只读查看。`,
        };
      }
    }

    if (action === 'list') {
      const st = cleanStr(d.status, 20).toLowerCase();
      const list = st && st !== 'all'
        ? proj.decisions.filter((x) => x && x.status === st)
        : proj.decisions;
      return { ok: true, decisions: list, project: enrichProject(proj) };
    }

    if (action === 'ask') {
      const question = cleanStr(d.question || d.text || d.desc, 4000);
      const title = cleanStr(d.title, 160) || cleanStr(question.split(/\r?\n/)[0], 80);
      if (!question && !title) return { ok: false, msg: '决策问题或标题不能为空' };
      if (proj.decisions.length >= 200) return { ok: false, msg: '项目决策条目数量已达上限 (200)' };

      const now = Date.now();
      const channel = cleanStr(d.channel, 40) || 'main';
      const options = normalizeDecisionOptions(d.options, d.defaultOption || '');
      const recOpt = options.find((o) => o.recommended) || null;
      const defaultOption = cleanStr(d.defaultOption, 120) || (recOpt ? recOpt.id : '');

      const sourceNode = d.sourceNodeId
        ? ((proj.nodes || []).find((n) => n.id === d.sourceNodeId || n.alias === d.sourceNodeId) || fromNode)
        : fromNode;
      const defaultMachine = cleanStr(
        d.machine || (sourceNode && sourceNode.machine) || (fromNode && fromNode.machine) || ((proj.workspaces || [])[0] && proj.workspaces[0].machine) || '',
        60
      );

      // Collect taskIds and suspend them as waiting_human (non-blocking for other independent tasks)
      const requestedTaskIds = normalizeStrArray(d.taskIds || (d.taskId ? [d.taskId] : []), 20, 40);
      const decId = cleanStr(d.decisionId || d.id, 40) || idGen('dec');
      const suspendedTaskIds = [];
      for (const tid of requestedTaskIds) {
        const task = proj.tasks.find((t) => t.id === tid);
        if (!task || task.status === 'done') continue;
        if (task.status !== 'blocked') {
          task.prevStatusBeforeDecision = task.status;
        }
        task.status = 'blocked';
        task.blockReason = 'human_decision';
        task.waitingDecisionId = decId;
        task.updatedAt = now;
        suspendedTaskIds.push(task.id);
      }

      // Auto-parse #seq refs from question text + explicit boardRefs
      const parsedSeqs = [];
      const seqRe = /#(\d+)/g;
      let m;
      while ((m = seqRe.exec(question)) !== null) {
        const n = parseInt(m[1], 10);
        if (Number.isSafeInteger(n) && n > 0) parsedSeqs.push(n);
      }
      const explicitSeqs = Array.isArray(d.boardRefs)
        ? d.boardRefs.map((x) => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0)
        : [];
      const boardRefs = [...new Set([...explicitSeqs, ...parsedSeqs])];

      const files = normalizeStrArray([
        ...(Array.isArray(d.files) ? d.files : []),
        ...(Array.isArray(d.artifacts) ? d.artifacts : []),
      ], 16, 400);

      const contextRefs = normalizeContextRefs(proj, d.contextRefs, {
        sourceNode,
        defaultMachine,
        channel,
        boardRefs,
        files,
        taskIds: requestedTaskIds,
        quote: cleanStr(d.quote || d.contextQuote || '', 200),
        ts: now,
      });

      const createdByAlias = cleanStr(d.agent, 60) || (fromNode ? (fromNode.alias || fromNode.id) : '管理员');
      const optSummary = options.length
        ? '\n选项：\n' + options.map((o, idx) => `  ${idx + 1}. ${o.label}${o.recommended ? ' [推荐]' : ''}${o.detail ? ` — ${o.detail}` : ''}`).join('\n')
        : '';
      const taskNote = suspendedTaskIds.length ? `\n挂起任务：${suspendedTaskIds.map((t) => `[${t}]`).join(' ')}（其余无依赖任务继续推进）` : '';
      const boardText = `[待我决策 · ${decId}] ${title}${question && question !== title ? `\n${question}` : ''}${optSummary}${taskNote}`;

      const postRes = await postBoard({
        projectId: proj.id,
        channel,
        kind: 'decision',
        agent: createdByAlias,
        fromNodeId: fromNode ? fromNode.id : undefined,
        text: boardText,
        skipTextMentionParse: true,
        decisionId: decId,
        artifacts: files,
      });
      const boardSeq = (postRes && postRes.entry && postRes.entry.seq) || 0;

      const dec = {
        id: decId,
        title,
        question: question || title,
        options,
        defaultOption,
        status: 'open',
        createdByNodeId: fromNode ? fromNode.id : '',
        createdByAlias,
        createdAt: now,
        updatedAt: now,
        boardSeq,
        channel,
        taskIds: requestedTaskIds,
        contextRefs,
        resolution: null,
      };
      proj.decisions.unshift(dec);
      if (proj.decisions.length > 200) proj.decisions = proj.decisions.slice(0, 200);

      recordEvent(proj, {
        source: 'mesh',
        kind: 'HUMAN_DECISION_REQUESTED',
        machine: defaultMachine,
        nodeId: fromNode ? fromNode.id : null,
        summary: `新增待我决策「${title}」${suspendedTaskIds.length ? `（已挂起 ${suspendedTaskIds.join(', ')}，旁路继续）` : ''}`,
        payload: { decisionId: dec.id, taskIds: suspendedTaskIds, boardSeq },
      });

      if (typeof notify === 'function') {
        try {
          notify({
            title: `待我决策 · ${proj.name}`,
            body: `${title}${suspendedTaskIds.length ? `（已挂起 ${suspendedTaskIds.join('/')}，其他独立支路继续推进）` : ''}`,
            tag: `decision-${proj.id}-${dec.id}`,
            url: `/#proj=${encodeURIComponent(proj.id)}&tab=board&decision=${encodeURIComponent(dec.id)}`,
          });
        } catch {}
      }

      save();
      return {
        ok: true,
        decision: dec,
        suspendedTaskIds,
        decisions: proj.decisions,
        project: enrichProject(proj),
      };
    }

    const decId = cleanStr(d.decisionId || d.id, 60);
    const dec = proj.decisions.find((x) => x && x.id === decId);
    if (!dec) return { ok: false, msg: '找不到指定的决策条目' };

    if (action === 'resolve') {
      if (dec.status !== 'open' && !d.force) {
        return { ok: false, msg: `该决策当前状态为 ${dec.status}，无法重复批复` };
      }
      const optionId = cleanStr(d.optionId, 60);
      const pickedOpt = optionId ? (dec.options || []).find((o) => o.id === optionId || o.label === optionId) : null;
      const replyText = cleanStr(d.reply || d.text || d.note, 4000);
      if (!pickedOpt && !optionId && !replyText) {
        return { ok: false, msg: '请选择一个方案或填写批复内容' };
      }

      const now = Date.now();
      const by = cleanStr(d.by || d.agent, 60) || (fromNode ? (fromNode.alias || fromNode.id) : '管理员');
      const reopenTasks = d.reopenTasks !== false;
      const unlockedTasks = [];
      if (reopenTasks) {
        for (const t of proj.tasks) {
          if (!t) continue;
          const bound = t.waitingDecisionId === dec.id || ((dec.taskIds || []).includes(t.id) && t.blockReason === 'human_decision');
          if (!bound) continue;
          delete t.blockReason;
          delete t.waitingDecisionId;
          const restore = (t.prevStatusBeforeDecision && t.prevStatusBeforeDecision !== 'blocked')
            ? t.prevStatusBeforeDecision
            : 'pending';
          t.status = restore;
          delete t.prevStatusBeforeDecision;
          t.updatedAt = now;
          unlockedTasks.push(t);
        }
      }

      // Reset L3 auto-judge done flag so autonomous progress can resume after human answers
      proj.autoJudgeDone = false;

      // Determine wake targets: default Master (+ optional explicit wakeNodeIds; if no Master, wake unlocked task owners)
      const masterNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master') || null;
      const wakeSet = new Set();
      if (masterNode) wakeSet.add(masterNode.alias || masterNode.id);
      for (const wid of normalizeStrArray(d.wakeNodeIds, 10, 60)) {
        const wn = (proj.nodes || []).find((n) => !n.archived && (n.id === wid || n.alias === wid));
        if (wn) wakeSet.add(wn.alias || wn.id);
      }
      if (!masterNode) {
        for (const ut of unlockedTasks) {
          if (!ut.ownerNodeId) continue;
          const on = (proj.nodes || []).find((n) => !n.archived && (n.id === ut.ownerNodeId || n.alias === ut.ownerNodeId));
          if (on) wakeSet.add(on.alias || on.id);
        }
      }
      const mentionList = [...wakeSet];
      const mentionPrefix = mentionList.map((m) => `@${m}`).join(' ');
      const choiceText = pickedOpt ? pickedOpt.label : optionId;
      const parts = [
        `${mentionPrefix ? mentionPrefix + ' ' : ''}[人类已拍板 · ${dec.id}] ${dec.title}${dec.boardSeq ? `（关联 #${dec.boardSeq}）` : ''}`,
        choiceText ? `选定方案：${choiceText}` : null,
        replyText ? `批复说明：${replyText}` : null,
        unlockedTasks.length ? `已自动解锁任务：${unlockedTasks.map((t) => `[${t.id}] ${t.title}`).join('、')}，请继续推进。` : '请结合以上决定继续推进相关工作。',
      ].filter(Boolean);

      const postRes = await postBoard({
        projectId: proj.id,
        channel: dec.channel || 'main',
        kind: 'decision',
        agent: by,
        text: parts.join('\n'),
        mentions: mentionList,
        decisionId: dec.id,
      });

      dec.status = 'resolved';
      dec.updatedAt = now;
      dec.resolution = {
        optionId: pickedOpt ? pickedOpt.id : optionId,
        optionLabel: choiceText || '',
        reply: replyText,
        by,
        at: now,
        boardSeq: (postRes && postRes.entry && postRes.entry.seq) || 0,
      };

      recordEvent(proj, {
        source: 'ui',
        kind: 'HUMAN_DECISION_RESOLVED',
        machine: masterNode ? masterNode.machine : '',
        nodeId: masterNode ? masterNode.id : null,
        summary: `已拍板「${dec.title}」${choiceText ? ` → ${choiceText}` : ''}${unlockedTasks.length ? `（解锁 ${unlockedTasks.map((t) => t.id).join(', ')}）` : ''}`,
        payload: { decisionId: dec.id, optionId: dec.resolution.optionId, unlockedTaskIds: unlockedTasks.map((t) => t.id) },
      });

      save();
      return {
        ok: true,
        decision: dec,
        unlockedTasks,
        woken: (postRes && postRes.woken) || [],
        decisions: proj.decisions,
        project: enrichProject(proj),
      };
    }

    if (action === 'dismiss') {
      const now = Date.now();
      const unlockedTasks = [];
      for (const t of proj.tasks) {
        if (!t) continue;
        if (t.waitingDecisionId === dec.id) {
          delete t.blockReason;
          delete t.waitingDecisionId;
          t.status = (t.prevStatusBeforeDecision && t.prevStatusBeforeDecision !== 'blocked')
            ? t.prevStatusBeforeDecision
            : 'pending';
          delete t.prevStatusBeforeDecision;
          t.updatedAt = now;
          unlockedTasks.push(t);
        }
      }
      dec.status = 'dismissed';
      dec.updatedAt = now;
      dec.resolution = {
        optionId: '',
        optionLabel: '',
        reply: cleanStr(d.reason || d.reply || '已搁置/取消该决策请求', 500),
        by: cleanStr(d.by || d.agent, 60) || '管理员',
        at: now,
        boardSeq: 0,
      };
      save();
      return { ok: true, decision: dec, unlockedTasks, decisions: proj.decisions, project: enrichProject(proj) };
    }

    if (action === 'reopen') {
      dec.status = 'open';
      dec.resolution = null;
      dec.updatedAt = Date.now();
      save();
      return { ok: true, decision: dec, decisions: proj.decisions, project: enrichProject(proj) };
    }

    return { ok: false, msg: '未知的 decision 操作：' + action };
  }

  async function spawnWorker(rawParams = {}) {
    if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
      const unknownKeys = Object.keys(rawParams).filter((k) => rawParams[k] !== undefined && !SWARM_SPAWN_ALLOWED_KEYS.has(k));
      if (unknownKeys.length) {
        return {
          ok: false,
          invalidParams: unknownKeys,
          msg: `mesh_spawn 收到未定义参数：${unknownKeys.join(', ')}。请改用 pool（推荐，如 fast-coder / flagship / heavy-reasoner，由系统按额度自动选型），或显式指定 tool（claude/codex/opencode/agy/kiro）、model 与 alias；禁止凭记忆传参。`,
        };
      }
    }
    const {
      projectId,
      projectName,
      fromNodeId,
      fromMachine,
      fromSessionId,
      callerCwd,
      machine,
      cwd,
      role = 'worker',
      pool = '',
      tool = '',
      model = '',
      api = '',
      alias = '',
      goal = '',
      stopCondition = '',
      prompt = '',
      boundaries = [],
      doneWhen = [],
      checks = [],
      workspaceMode = '',
      branch = '',
      memoryMode = 'minimal',
      verifierNodeId = '',
      maxRejects = 3,
    } = rawParams || {};
    const cleanMemoryMode = ['minimal', 'project', 'full'].includes(String(memoryMode || '').trim())
      ? String(memoryMode).trim()
      : 'minimal';
    const resolved = resolveCaller({
      projectId,
      nodeId: fromNodeId,
      machine: fromMachine,
      sessionId: fromSessionId,
      callerCwd,
    });
    if (rawParams.asMission === true) return ctx.federation.spawnMission(rawParams, resolved);
    let proj = resolved.project;
    if (!proj) {
      let inferredParentId = typeof rawParams.parentId === 'string' ? rawParams.parentId : '';
      if (rawParams.parentId === undefined && typeof ctx.inferParentProject === 'function') {
        const inferred = ctx.inferParentProject(fromMachine || machine, callerCwd || cwd);
        if (inferred && inferred.parent) inferredParentId = inferred.parent.id;
      }
      const r = saveProject({ name: projectName || `协同项目 ${new Date().toISOString().slice(5, 10)}`, parentId: inferredParentId });
      if (!r.ok) return r;
      proj = data.projects.find((x) => x.id === r.project.id);
    }

    const isUiOrigin = Boolean(rawParams && rawParams._origin === 'ui');
    // Phase 1a: a caller owning another active project's node must not spawn into this project.
    if (resolved.isCrossProject) {
      const fromName = (resolved.sourceProject && (resolved.sourceProject.name || resolved.sourceProject.id)) || '其他活跃项目';
      return {
        ok: false,
        crossProject: true,
        msg: `跨项目派活暂未开放（Phase 1a）：当前会话归属「${fromName}」，不能向项目 ${proj.id} 派发节点；请核对 projectId。`,
      };
    }

    let masterNode = resolved.node;
    if (!masterNode && fromNodeId && !fromSessionId) {
      masterNode = proj.nodes.find((n) => n.id === fromNodeId || n.alias === fromNodeId) || null;
    }
    if (masterNode && masterNode.role !== 'master' && !fromNodeId && !fromSessionId) {
      masterNode = proj.nodes.find((n) => n.role === 'master') || null;
    }
    if (!masterNode && fromMachine && fromSessionId) {
      const bindRes = ensureMasterSessionBind(proj, {
        machine: fromMachine,
        sessionId: fromSessionId,
        callerCwd,
        callerNodeId: fromNodeId,
      });
      if (bindRes.node) {
        masterNode = bindRes.node;
      } else if (!isUiOrigin && fromSessionId && (bindRes.conflict || bindRes.existingMaster || bindRes.slotMismatch)) {
        const sid = shortSidLabel(fromSessionId);
        const reason = bindRes.conflict
          ? `该会话已绑定在其他活跃项目（${bindRes.conflictProjectId}）`
          : bindRes.slotMismatch
            ? '该项目 Master 空槽位已有工作目录/正在启动且与当前机器或目录不匹配'
            : `该项目已有绑定的 Master（${bindRes.existingMaster.alias || bindRes.existingMaster.id}）`;
        return {
          ok: false,
          unregistered: true,
          ...(bindRes.conflict ? { conflictProjectId: bindRes.conflictProjectId } : {}),
          msg: `未登记会话（${sid}）无法向项目 ${proj.id} 派活：${reason}；请先用 mesh_status(projectId="${proj.id}", sessionId="<当前会话UUID>") 补绑，或改用项目自身 Master / UI 派活。`,
        };
      }
    }

    const access = checkWorkspaceAccess(proj, machine, cwd, true);
    if (!access.ok) return access;
    if (!proj.workspaces.some((w) => w.machine === machine && isSubPath(w.path, cwd))) {
      proj.workspaces.push({ machine: cleanStr(machine, 60), path: cleanStr(cwd, 500), mode: 'rw', tag: 'worker' });
    }

    const roleAlias = normalizeRoleAlias({ role: cleanStr(role, 60) || 'worker', alias: cleanStr(alias, 60), knownRoles: knownRoles() });
    const cleanRole = cleanStr(roleAlias.role, 32) || 'worker';
    const cleanAlias = roleAlias.alias;
    const defaultAlias = `${machine}:${path.win32.basename(String(cwd || '')) || cwd}`;
    const roleDef = roleStore.get(cleanRole);
    const effectiveWorkspaceMode = (workspaceMode === 'worktree' || workspaceMode === 'inherit')
      ? workspaceMode
      : (roleDef && roleDef.workspaceMode === 'worktree' ? 'worktree' : 'inherit');
    const cleanBranch = cleanStr(branch, 120);
    const cleanTool = cleanStr(tool, 40);
    if (cleanTool && !TOOLS.includes(cleanTool)) {
      return {
        ok: false,
        msg: `不支持的 tool 值「${cleanTool}」（仅支持 ${TOOLS.join(' / ')}）；常规派活推荐不传 tool，直接传 pool（如 fast-coder / flagship / heavy-reasoner）。`,
      };
    }
    // Record the calling Master's own directory the first time it dispatches a job. This must (a) happen
    // only after parameter validation so a rejected call leaves state untouched, (b) rely solely on an
    // explicitly supplied callerCwd — never the worker's target `cwd`, which belongs to a different
    // directory — and (c) apply only when the caller really is this Master.
    const callerIsMaster = masterNode && masterNode.role === 'master'
      && ((resolved.node && resolved.node.id === masterNode.id)
        || (fromNodeId && fromNodeId === masterNode.id));
    if (callerIsMaster && !masterNode.cwd && callerCwd && machine
      && (!masterNode.machine || masterNode.machine === machine)) {
      masterNode.cwd = cleanStr(callerCwd, 500);
      masterNode.updatedAt = Date.now();
    }
    const hasExplicitTool = Boolean(cleanTool && TOOLS.includes(cleanTool));
    const cleanPool = cleanStr(pool, 60);
    const cleanModel = cleanStr(model, 120);
    const effectivePool = cleanPool || (!hasExplicitTool ? ((roleDef && roleDef.defaultPool) || 'fast-coder') : '');

    const workerNodeId = idGen('node');

    const normBoundaries = normalizeStrArray(boundaries, 40, 300);
    const normDoneWhen = normalizeStrArray(doneWhen, 30, 400);
    const normChecks = normalizeStrArray(checks, 20, 300);

    const cat = fsCatalog ? fsCatalog.get(machine, cwd) : null;
    const baseContextLines = [
      `[AmeMesh 协同任务契约 | 项目：${proj.name}]`,
      masterNode ? `- 主控节点：${masterNode.alias || masterNode.id} (${masterNode.machine})` : null,
      `- 节点身份标识（调用 mesh_board_post / mesh_report / mesh_send / mesh_task / mesh_run 时务必携带，避免同目录多节点并行时身份串台）：projectId="${proj.id}", nodeId="${workerNodeId}", role="${cleanRole}"`,
      `- 工作目录：${cwd}`,
      roleDef && roleDef.body ? `- 角色规范（${roleDef.name}）：\n${roleDef.body}` : null,
      roleDef && roleDef.readOnly ? '- [只读验收硬约束] 当前角色 readOnly=true：严禁修改、新建或删除任何业务代码与配置文件，仅可读取源码、审阅黑板并运行验证命令。' : null,
      cat && cat.tag ? `- 目录角色标签：${fsCatalog.TAG_LABELS[cat.tag] || cat.tag}` : null,
      cat && cat.userNote ? `- 用户目录备注（请严格遵守）：${cat.userNote}` : null,
      cat && cat.aiNote ? `- AI 历史备注：${cat.aiNote}` : null,
      goal ? `- 本阶段目标（Goal）：${goal}` : null,
      stopCondition ? `- 停机与检视边界（Stop & Review Gate）：${stopCondition}` : `- 停机与检视边界：完成指定目标或遇到阻塞时停下，汇报结果并等待主控会话 Review`,
      normBoundaries.length ? `- 允许修改边界（Boundaries，严禁越界修改其他文件）：${normBoundaries.join(', ')}` : null,
      normDoneWhen.length ? `- 验收条件（Done When，交卷时逐条核对）：\n${normDoneWhen.map((item, idx) => `  ${idx + 1}. ${String(item).replace(/^\s*\d+[\.\)、]\s*/, '')}`).join('\n')}` : null,
      normChecks.length ? `- 必跑验证命令（Checks）：${normChecks.join(' ; ')}` : null,
      '- 协作黑板约定：可通过 mesh_board_post 与成员公开协同（正文里用 at+节点别名 点名、用 #楼层号 引用历史帖子）；严禁擅自 git commit/push。',
      '- 长时间计算约定：预计耗时超过 10 分钟的求解或跑批任务，请使用 mesh_run 工具或 `node tools/ame-mesh.js run --label "任务名" -- <命令>` 在后台脱离运行，随后可调用 mesh_report(reviewStatus="blocked") 等待计算结束自动唤醒。',
    ].filter(Boolean);

    const buildFullPrompt = (quirksText) => {
      const lines = [...baseContextLines];
      if (quirksText) lines.push(`- 模型微调提示：${quirksText}`);
      if (prompt) lines.push(`\n具体执行指令：\n${prompt}`);
      return lines.join('\n').slice(0, 7800);
    };

    const masterMention = `${mentionTokenOf(masterNode)} `;
    const spKey = `${machine}|${normFolderPath(cwd)}`;
    const worktreeLaunchFields = effectiveWorkspaceMode === 'worktree'
      ? {
          workspaceMode: 'worktree',
          worktreeBranch: cleanBranch,
          worktreeAlias: cleanAlias || workerNodeId,
        }
      : {};

    const finalizeLaunchedWorker = (nr, launchRes, launchPromptText) => {
      if (effectiveWorkspaceMode === 'worktree' && launchRes.worktreePath) {
        nr.node.cwd = cleanStr(launchRes.worktreePath, 500);
        nr.node.worktreePath = cleanStr(launchRes.worktreePath, 500);
        nr.node.worktreeBranch = cleanStr(launchRes.worktreeBranch || cleanBranch, 120);
        nr.node.worktreeParentRepo = cleanStr(launchRes.worktreeParentRepo || cwd, 500);
        nr.node.updatedAt = Date.now();

        const wtKey = `${machine}|${normFolderPath(nr.node.worktreePath)}`;
        if (wtKey !== spKey) {
          const origRem = (pendingSpawns.get(spKey) || []).filter((x) => x.nodeId !== nr.node.id);
          if (origRem.length) pendingSpawns.set(spKey, origRem);
          else pendingSpawns.delete(spKey);

          const wtList = pendingSpawns.get(wtKey) || [];
          if (!wtList.some((x) => x.nodeId === nr.node.id)) {
            wtList.push({ projectId: proj.id, nodeId: nr.node.id, t0: Date.now() });
            pendingSpawns.set(wtKey, wtList);
          }
        }
        try {
          Promise.resolve(sendToAgent(machine, { t: 'memory-apply', target: proj.id })).catch(() => {});
        } catch {}
      }

      if (launchRes && launchRes.gitBaseline && launchRes.gitBaseline.isGit && Array.isArray(launchRes.gitBaseline.changedFiles)) {
        nr.node.gitBaseline = {
          files: launchRes.gitBaseline.changedFiles.slice(0, 200),
          fingerprints: (launchRes.gitBaseline.fingerprints && typeof launchRes.gitBaseline.fingerprints === 'object')
            ? launchRes.gitBaseline.fingerprints
            : {},
          headSha: launchRes.gitBaseline.headSha || '',
          capturedAt: Date.now(),
        };
      }

      const leadSubTrack = (masterNode && masterNode.role !== 'master')
        ? (enrichProject(proj).tracks || []).find((tr) => tr.id !== 'main' && tr.leadNodeId === masterNode.id)
        : null;
      const briefChannel = leadSubTrack ? (leadSubTrack.channel || leadSubTrack.id) : 'main';
      const briefEntry = board.append(proj.id, {
        channel: briefChannel,
        kind: 'brief',
        agent: masterNode ? (masterNode.alias || masterNode.id) : '主控会话',
        nodeId: masterNode ? masterNode.id : null,
        text: `@${nr.node.alias || nr.node.id} 派活契约已下发\n${launchPromptText}`,
        mentions: [nr.node.alias || nr.node.id],
        skipTextMentionParse: true,
      });
      nr.node.lastReadSeq = briefEntry.seq;
      if (masterNode) {
        masterNode.lastPostSeq = briefEntry.seq;
        masterNode.lastReadSeq = Math.max(masterNode.lastReadSeq || 0, briefEntry.seq);
      }
      save();
      const warning = unboundMasterWarning(proj);
      return {
        ok: true,
        node: nr.node,
        project: enrichProject(proj),
        ...(warning ? { warning } : {}),
        msg: launchRes.msg || '已在目标电脑启动协同会话',
      };
    };

    if (effectivePool) {
      const exclude = [];
      let nr = null;
      let lastErr = '';
      let launchPrompt = '';
      let launched = false;

      for (let attempt = 0; attempt < 15; attempt++) {
        const availHarnesses = machineHarnesses(machine);
        const pick = modelRouter.selectCandidate(effectivePool, {
          exclude,
          activeCounts: activeModelCounts(),
          availableHarnesses: availHarnesses.length ? availHarnesses : null,
          projectCounts: projectModelCounts(proj),
          concurrencyCaps: getConcurrencyCaps(),
        });
        if (!pick.ok || !pick.candidate) {
          lastErr = pick.msg || lastErr || `模型池「${effectivePool}」无可用候选`;
          break;
        }
        const cand = pick.candidate;
        const attemptTool = TOOLS.includes(cand.harness) ? cand.harness : 'claude';
        const attemptModel = cand.model || cleanModel || '';
        launchPrompt = buildFullPrompt(cand.quirks || '');

        if (!nr) {
          nr = upsertNode(proj.id, {
            id: workerNodeId,
            machine,
            sessionId: '',
            alias: cleanAlias || defaultAlias,
            role: cleanRole,
            tool: attemptTool,
            pool: effectivePool,
            model: attemptModel,
            cwd,
            goal,
            stopCondition,
            workspaceMode: effectiveWorkspaceMode,
            worktreeBranch: cleanBranch,
            boundaries: normBoundaries,
            doneWhen: normDoneWhen,
            checks: normChecks,
            verifierNodeId: cleanStr(verifierNodeId, 60),
            maxRejects,
            fromNodeId: masterNode ? masterNode.id : undefined,
            edgeType: cleanRole === 'peer' ? 'cowork' : 'master-worker',
          });
          if (!nr.ok) return nr;
        } else {
          nr.node.tool = attemptTool;
          nr.node.model = attemptModel;
          nr.node.pool = effectivePool;
          nr.node.updatedAt = Date.now();
        }

        const list = pendingSpawns.get(spKey) || [];
        if (!list.some((x) => x.nodeId === nr.node.id)) {
          list.push({ projectId: proj.id, nodeId: nr.node.id, t0: Date.now() });
          pendingSpawns.set(spKey, list);
        }

        const launchRes = await sendToAgent(machine, {
          t: 'launch',
          cwd,
          prompt: deliverPromptFor(attemptTool, launchPrompt),
          tool: attemptTool,
          ...(attemptModel ? { model: attemptModel } : {}),
          api: api ? { id: api, local: true } : undefined,
          env: { AME_MEMORY_MODE: cleanMemoryMode, AME_MESH_WORKER: '1' },
          meshEnv: { AME_PROJECT_ID: proj.id, AME_NODE_ID: workerNodeId },
          ...worktreeLaunchFields,
        });
        if (launchRes && launchRes.ok) {
          launched = true;
          return finalizeLaunchedWorker(nr, launchRes, launchPrompt);
        }

        lastErr = (launchRes && launchRes.msg) || '启动失败';
        modelRouter.markCooldown(cand.harness, cand.model || '', lastErr);
        exclude.push(`${cand.harness}|${cand.model || ''}`);
      }

      if (!launched) {
        const rem = (pendingSpawns.get(spKey) || []).filter((x) => x.nodeId !== workerNodeId);
        if (rem.length) pendingSpawns.set(spKey, rem);
        else pendingSpawns.delete(spKey);
        if (nr && nr.node) {
          nr.node.reviewStatus = 'blocked';
          nr.node.lastAct = '启动失败：' + lastErr;
        }
        await postBoard({
          projectId: proj.id,
          agent: '模型路由',
          kind: 'watchdog',
          text: `${masterMention}[模型池耗尽] 为节点 ${cleanAlias || workerNodeId} 选型失败，模型池「${effectivePool}」所有候选均不可用（${cleanStr(lastErr, 120)}）。`,
        });
        save();
        return {
          ok: false,
          exhausted: true,
          msg: lastErr || `模型池「${effectivePool}」内所有候选均不可用`,
          ...(nr && nr.node ? { node: nr.node } : {}),
          project: enrichProject(proj),
        };
      }
    }

    const explicitTool = hasExplicitTool ? cleanTool : 'claude';
    if (typeof modelRouter.evaluateToolQuota === 'function') {
      const qEval = modelRouter.evaluateToolQuota(explicitTool, cleanModel);
      if (qEval && !qEval.healthy) {
        return {
          ok: false,
          exhausted: true,
          msg: `指定 Harness「${explicitTool}${cleanModel ? ':' + cleanModel : ''}」当前无法拉起：${qEval.reason || qEval.magpieInfo || '额度已耗尽或处于冷却'}。请改用 pool（如 fast-coder / flagship）由系统自动分流，或更换其他可用 Harness。`,
        };
      }
    }
    const capHit = projectCapHit(getConcurrencyCaps(), explicitTool, cleanModel, projectModelCounts(proj));
    if (capHit) {
      return {
        ok: false,
        msg: `当前项目未完成的 ${capLabel(capHit.rule)} 成员已达上限（${capHit.rule.projectMax} 个），请改用 pool 自动分流到其他 Harness（如 agy），或在「AI 与额度 › 全局模型池 › 并发上限」中调高上限`,
      };
    }
    const fullPrompt = buildFullPrompt('');

    const nr = upsertNode(proj.id, {
      id: workerNodeId,
      machine,
      sessionId: '',
      alias: cleanAlias || defaultAlias,
      role: cleanRole,
      tool: explicitTool,
      pool: '',
      model: cleanModel,
      cwd,
      goal,
      stopCondition,
      workspaceMode: effectiveWorkspaceMode,
      worktreeBranch: cleanBranch,
      boundaries: normBoundaries,
      doneWhen: normDoneWhen,
      checks: normChecks,
      verifierNodeId: cleanStr(verifierNodeId, 60),
      maxRejects,
      fromNodeId: masterNode ? masterNode.id : undefined,
      edgeType: cleanRole === 'peer' ? 'cowork' : 'master-worker',
    });
    if (!nr.ok) return nr;

    const list = pendingSpawns.get(spKey) || [];
    list.push({ projectId: proj.id, nodeId: nr.node.id, t0: Date.now() });
    pendingSpawns.set(spKey, list);

    const launchRes = await sendToAgent(machine, {
      t: 'launch',
      cwd,
      prompt: deliverPromptFor(explicitTool, fullPrompt),
      tool: explicitTool,
      ...(cleanModel ? { model: cleanModel } : {}),
      api: api ? { id: api, local: true } : undefined,
      env: { AME_MEMORY_MODE: cleanMemoryMode, AME_MESH_WORKER: '1' },
      meshEnv: { AME_PROJECT_ID: proj.id, AME_NODE_ID: workerNodeId },
      ...worktreeLaunchFields,
    });
    if (!launchRes.ok) {
      nr.node.reviewStatus = 'blocked';
      nr.node.lastAct = '启动失败：' + (launchRes.msg || '');
      save();
      return { ok: false, msg: launchRes.msg || '在目标机器启动会话失败', node: nr.node, project: enrichProject(proj) };
    }
    return finalizeLaunchedWorker(nr, launchRes, fullPrompt);
  }

  async function checkNodeWorktree(projectId, nodeId) {
    const { proj, node } = findProjectNode(projectId, nodeId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    if (!node) return { ok: false, msg: '找不到该节点' };
    if (node.workspaceMode !== 'worktree' || !node.worktreePath) {
      return { ok: true, isWorktree: false };
    }
    const r = await sendToAgent(node.machine, {
      t: 'worktree-check',
      worktreePath: node.worktreePath,
      parentRepo: node.worktreeParentRepo || '',
      branch: node.worktreeBranch || '',
    });
    return {
      ok: !!r.ok,
      isWorktree: true,
      dirty: !!r.dirty,
      unmergedCommits: +r.unmergedCommits || 0,
      branch: node.worktreeBranch || r.worktreeBranch || '',
      worktreePath: node.worktreePath,
      msg: r.msg || '',
    };
  }

  async function removeNodeWorktree(projectId, nodeId, { force = false } = {}) {
    const { proj, node } = findProjectNode(projectId, nodeId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    if (!node) return { ok: false, msg: '找不到该节点' };
    if (node.workspaceMode !== 'worktree' || !node.worktreePath) {
      return { ok: true, isWorktree: false, msg: '该节点未使用独立 worktree' };
    }
    return sendToAgent(node.machine, {
      t: 'worktree-remove',
      worktreePath: node.worktreePath,
      parentRepo: node.worktreeParentRepo || '',
      branch: node.worktreeBranch || '',
      force: !!force,
    });
  }

  async function reviewNode({ projectId, nodeId, action = 'approve', note = '', closeTerminal = false, forceClose = false, fromNodeId, fromMachine, fromSessionId, callerCwd } = {}) {
    const safeFromNodeId = fromNodeId && fromNodeId !== nodeId ? fromNodeId : undefined;
    const resolved = resolveCaller({ projectId, nodeId: safeFromNodeId, machine: fromMachine, sessionId: fromSessionId, callerCwd });
    let proj = resolved.project;
    if (!proj && nodeId) {
      for (const p of data.projects) {
        if ((p.nodes || []).some((n) => n.id === nodeId || n.alias === nodeId)) { proj = p; break; }
      }
    }
    if (!proj) return { ok: false, msg: '找不到对应的协同项目' };
    const target = (proj.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId);
    if (!target) return { ok: false, msg: '找不到目标节点：' + String(nodeId || '') };
    const cleanNote = cleanStr(note, 2000);
    const act = String(action || 'approve').trim().toLowerCase();
    const callerNode = (resolved && resolved.node) || null;
    const masterNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master' && n.id !== target.id) || null;

    if (act === 'approve') {
      target.reviewStatus = 'done';
      target.rejectCount = 0;
      target.watchdogAlert = null;
      if (cleanNote) target.lastAct = '已批准结单：' + cleanNote.slice(0, 120);
      target.updatedAt = Date.now();
      let masterNotified = false;
      if (callerNode && callerNode.role === 'verifier' && masterNode) {
        await postBoard({
          projectId: proj.id,
          fromNodeId: callerNode.id,
          text: `${mentionTokenOf(masterNode)} [验收通过] 节点「${target.alias || target.id}」已通过 ${callerNode.alias || callerNode.id} 复核结单${cleanNote ? '：' + cleanNote : ''}。`,
        });
        masterNotified = true;
      }
      save();
      return {
        ok: true,
        projectId: proj.id,
        action: 'approve',
        masterNotified,
        node: { id: target.id, alias: target.alias, reviewStatus: target.reviewStatus, archived: !!target.archived },
        msg: `已批准节点「${target.alias || target.id}」结单${masterNotified ? '并通知主控' : ''}`,
      };
    }

    if (act === 'archive') {
      if (closeTerminal === true) {
        const blocked = archiveGate(target, liveSessionOf(target.machine, target.sessionId), forceClose);
        if (blocked) return blocked;
      }
      target.reviewStatus = 'done';
      target.archived = true;
      target.autoResumeClosed = false;
      target.watchdogAlert = null;
      let terminalClosed = false;
      let closeMsg = '';
      const manualHint = '（终端未能自动关闭，请手动关闭窗口）';
      if (closeTerminal === true) {
        if (target.role === 'master') {
          closeMsg = '（安全保护：禁止关闭主控会话终端）';
          target.terminalCloseFailed = false;
        } else {
          let exitClosed = false;
          let nodeKilled = false;
          if (target.sessionId && target.machine) {
            const live = liveSessionOf(target.machine, target.sessionId);
            if (live && live.online && live.state !== 'history' && live.state !== 'ended') {
              const exitRes = await sendToAgent(target.machine, { t: 'send', id: target.sessionId, text: '/exit' });
              exitClosed = Boolean(exitRes && exitRes.ok);
            }
          }
          if (target.machine && typeof closeNodeForMachine === 'function') {
            const killRes = await closeNodeForMachine(target.machine, target.id, target.role);
            nodeKilled = Boolean(killRes && killRes.closed);
          }
          terminalClosed = exitClosed || nodeKilled;
          target.terminalCloseFailed = !terminalClosed;
          if (terminalClosed) {
            closeMsg = exitClosed && nodeKilled
              ? '，已发送 /exit 并清理节点终端进程'
              : (nodeKilled ? '，已按节点标识关闭终端进程' : '，已发送 /exit 优雅退出会话');
          } else {
            closeMsg = manualHint;
          }
        }
      } else {
        target.terminalCloseFailed = false;
      }
      if (closeTerminal === true && target.role !== 'master' && !terminalClosed) {
        target.lastAct = cleanNote
          ? `已归档退役：${cleanNote.slice(0, 120)}${manualHint}`
          : `已归档退役（保留拓扑痕迹）${manualHint}`;
      } else {
        target.lastAct = cleanNote
          ? `已归档退役：${cleanNote.slice(0, 120)}${terminalClosed ? '（已退出会话）' : ''}`
          : `已归档退役（保留拓扑痕迹${terminalClosed ? '，已退出会话' : ''}）`;
      }
      target.updatedAt = Date.now();
      save();
      const allNonMasterArchived = (proj.nodes || []).every((n) => !n || n.role === 'master' || n.archived);
      if (typeof ctx.onProjectArchived === 'function' && proj.status !== 'completed' && allNonMasterArchived) {
        try {
          const entries = (board && typeof board.read === 'function' ? board.read(proj.id, { since: 0, limit: 200 }).entries : null) || [];
          Promise.resolve(ctx.onProjectArchived(proj, entries)).catch(() => {});
        } catch {}
      }
      return {
        ok: true,
        projectId: proj.id,
        action: 'archive',
        terminalClosed,
        node: {
          id: target.id,
          alias: target.alias,
          reviewStatus: target.reviewStatus,
          archived: true,
          terminalCloseFailed: Boolean(target.terminalCloseFailed),
        },
        msg: `节点「${target.alias || target.id}」已归档退役${closeMsg}`,
      };
    }

    if (act === 'reject') {
      target.rejectCount = (target.rejectCount || 0) + 1;
      proj.totalRejects = (proj.totalRejects || 0) + 1;
      const maxRejects = Number.isFinite(Number(target.maxRejects)) && Number(target.maxRejects) > 0 ? Number(target.maxRejects) : 3;
      const fromId = callerNode ? callerNode.id : (masterNode ? masterNode.id : null);

      if (target.rejectCount > maxRejects) {
        target.reviewStatus = 'blocked';
        target.watchdogAlert = null;
        target.lastAct = `迭代打回已达上限 (${target.rejectCount}/${maxRejects})，等待主控介入`;
        target.updatedAt = Date.now();
        recordEvent(proj, {
          source: 'watchdog',
          kind: 'ITERATIVE_CIRCUIT_BREAK',
          machine: target.machine,
          nodeId: target.id,
          summary: `节点「${target.alias || target.id}」连续返工第 ${target.rejectCount} 次（上限 ${maxRejects} 次），已触发迭代熔断`,
          payload: { rejectCount: target.rejectCount, maxRejects, note: cleanNote.slice(0, 200) },
        });
        const masterMention = masterNode ? `${mentionTokenOf(masterNode)} ` : '@master ';
        const postRes = await postBoard({
          projectId: proj.id,
          fromNodeId: fromId,
          text: `${masterMention}[迭代熔断] 节点「${target.alias || target.id}」已连续返工 ${target.rejectCount} 次（上限 ${maxRejects} 次），已暂停自动打回并置为 blocked，请主控介入拍板${cleanNote ? '：' + cleanNote : ''}。`,
        });
        if (typeof notify === 'function') {
          Promise.resolve(notify({
            title: `迭代熔断 · ${proj.name}`,
            body: `节点 ${target.alias || target.id} 已连续返工 ${target.rejectCount} 次（上限 ${maxRejects}），需要主控介入`,
            tag: `iter-break-${target.id}`,
            url: `/#proj=${proj.id}`,
          })).catch(() => {});
        }
        save();
        return {
          ok: true,
          projectId: proj.id,
          action: 'reject',
          circuitBroken: true,
          rejectCount: target.rejectCount,
          maxRejects,
          node: { id: target.id, alias: target.alias, reviewStatus: target.reviewStatus, archived: !!target.archived, rejectCount: target.rejectCount },
          ...(postRes && postRes.entry ? { boardSeq: postRes.entry.seq, deliveries: postRes.deliveries } : {}),
          msg: `节点「${target.alias || target.id}」返工次数已超上限 (${target.rejectCount}/${maxRejects})，已触发迭代熔断并通知主控`,
        };
      }

      target.reviewStatus = 'running';
      target.archived = false;
      target.terminalCloseFailed = false;
      target.watchdogAlert = null;
      target.updatedAt = Date.now();
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'ITERATIVE_REJECT',
        machine: target.machine,
        nodeId: target.id,
        summary: `打回节点「${target.alias || target.id}」返工 (${target.rejectCount}/${maxRejects})${cleanNote ? '：' + cleanNote.slice(0, 80) : ''}`,
        payload: { rejectCount: target.rejectCount, maxRejects },
      });
      let postRes = null;
      if (cleanNote) {
        postRes = await postBoard({
          projectId: proj.id,
          fromNodeId: fromId,
          text: `${mentionTokenOf(target)} [打回返工 ${target.rejectCount}/${maxRejects}] ${cleanNote}`,
        });
      }
      save();
      return {
        ok: true,
        projectId: proj.id,
        action: 'reject',
        circuitBroken: false,
        rejectCount: target.rejectCount,
        maxRejects,
        node: { id: target.id, alias: target.alias, reviewStatus: target.reviewStatus, archived: false, rejectCount: target.rejectCount },
        ...(postRes && postRes.entry ? { boardSeq: postRes.entry.seq, deliveries: postRes.deliveries } : {}),
        msg: `已打回节点「${target.alias || target.id}」返工（第 ${target.rejectCount}/${maxRejects} 轮）`,
      };
    }

    return { ok: false, msg: '无效的 review action（仅支持 approve / reject / archive）' };
  }

  async function sendMessage({
    projectId,
    fromNodeId,
    fromMachine,
    fromSessionId,
    callerCwd,
    toNodeId,
    toMachine,
    toSessionId,
    text,
    goal,
    stopCondition,
    type,
    forceWake = false,
    _origin,
  }) {
    const cleanText = cleanStr(text, 6000);
    if (!cleanText) return { ok: false, msg: '消息内容不能为空' };

    const callerResolved = resolveCaller({
      projectId,
      nodeId: fromNodeId,
      machine: fromMachine,
      sessionId: fromSessionId,
      callerCwd,
    });
    let proj = callerResolved.project;
    let fromNode = callerResolved.node;
    if (!proj && toMachine && toSessionId) {
      const f = findBySession(toMachine, toSessionId);
      if (f) proj = f.project;
    }
    if (!proj && toNodeId) {
      const f = resolveCaller({ nodeId: toNodeId });
      if (f.project) proj = f.project;
    }
    if (!proj) return { ok: false, msg: '找不到对应的协同项目拓扑' };

    const proxyTarget = boardProxies(proj).find((n) => n.id === toNodeId || (n.alias && n.alias === toNodeId));
    if (proxyTarget) {
      if (callerResolved.isCrossProject && !parentAccess(callerResolved)) return { ok: false, crossProject: true, msg: '无权向该项目发送消息' };
      if (!callerResolved.node && !parentAccess(callerResolved) && _origin !== 'ui') {
        return { ok: false, unregistered: true, msg: '未登记会话无权向子局派活' };
      }
      return postBoard({ projectId: proj.id, fromNodeId, fromMachine, fromSessionId, callerCwd,
        text: `@${proxyTarget.id} ${cleanText}`, mentions: [proxyTarget.id], skipTextMentionParse: true, _origin },
      { targetOnlyId: proxyTarget.id, forceWake, targetContract: { goal, stopCondition } });
    }
    if (callerResolved.isCrossProject) {
      const src = callerResolved.sourceProject;
      const sender = callerResolved.sourceNode;
      if (!src || !sender || sender.role !== 'master' || proj.parentId !== src.id || toNodeId !== 'master') {
        return { ok: false, crossProject: true, msg: '无权向该项目发送消息' };
      }
      const target = (proj.nodes || []).find((n) => !n.archived && n.role === 'master');
      if (!target) return { ok: false, msg: '目标子局无主控节点' };
      if (typeof goal === 'string' && goal.trim()) target.goal = cleanStr(goal, 1000);
      if (typeof stopCondition === 'string' && stopCondition.trim()) target.stopCondition = cleanStr(stopCondition, 1000);
      target.reviewStatus = 'running';
      const envelope = formatEnvelope({ project: proj, fromNode: sender, toNode: target, type: 'command',
        text: `[跨局来源：${src.name} (${src.id}) / ${sender.alias || sender.id}] ${cleanText}` });
      return deliverToNode(proj, target, envelope, { forceWake });
    }

    if (!fromNode && fromNodeId) fromNode = proj.nodes.find((n) => n.id === fromNodeId || n.alias === fromNodeId) || null;
    let toNode = toNodeId ? proj.nodes.find((n) => n.id === toNodeId || n.alias === toNodeId) : null;
    if (!toNode && toMachine && toSessionId) {
      toNode = proj.nodes.find((n) => n.machine === toMachine && n.sessionId === toSessionId) || null;
    }
    if (!toNode) return { ok: false, msg: '在当前项目拓扑中找不到目标会话节点' };

    if (typeof goal === 'string' && goal.trim()) toNode.goal = cleanStr(goal, 1000);
    if (typeof stopCondition === 'string' && stopCondition.trim()) toNode.stopCondition = cleanStr(stopCondition, 1000);
    toNode.reviewStatus = 'running';

    const edge = fromNode && proj.edges.find((e) =>
      (e.from === fromNode.id && e.to === toNode.id) || (e.from === toNode.id && e.to === fromNode.id)
    );
    const msgType = type || (edge && edge.type === 'cowork' ? 'cowork' : toNode.role === 'peer' ? 'cowork' : 'command');
    const envelope = formatEnvelope({ project: proj, fromNode, toNode, type: msgType, text: cleanText, goal, stopCondition });

    const toTag = toNode.alias || toNode.id;
    const entry = board.append(proj.id, {
      channel: 'main',
      kind: 'post',
      agent: fromNode ? (fromNode.alias || fromNode.id) : '项目管理中心',
      nodeId: fromNode ? fromNode.id : null,
      text: `@${toTag} ${cleanText}`,
      mentions: [toTag],
    });
    if (fromNode) {
      fromNode.lastPostSeq = entry.seq;
      fromNode.lastReadSeq = Math.max(fromNode.lastReadSeq || 0, entry.seq);
    }
    toNode.lastMentionedSeq = entry.seq;
    toNode.lastMentionedAt = entry.ts;

    const wakeText = envelope.length >= 500 ? formatWakePrompt({ project: proj, entry, targetNode: toNode }) : envelope;
    return deliverToNode(proj, toNode, wakeText, { forceWake, seq: entry.seq });
  }

  async function reportResult({
    projectId,
    fromNodeId,
    nodeId,
    fromMachine,
    machine,
    fromSessionId,
    sessionId,
    callerCwd,
    cwd,
    summary,
    reviewStatus = 'waiting_review',
    artifacts = [],
    doneWhenStatus = null,
    checksOutput = '',
    gitAudit = null,
    boundaries = null,
    toParent = false,
  } = {}) {
    const { project: proj, node: workerNode } = resolveCaller({
      projectId,
      nodeId: fromNodeId || nodeId,
      machine: fromMachine || machine,
      sessionId: fromSessionId || sessionId,
      callerCwd: callerCwd || cwd,
    });
    if (!proj || !workerNode) return { ok: false, msg: '找不到汇报节点所属的项目拓扑' };

    workerNode.reviewStatus = ['waiting_review', 'done', 'blocked', 'approved'].includes(reviewStatus) ? reviewStatus : 'waiting_review';
    let reportText = cleanStr(summary, 4000);
    if (Array.isArray(doneWhenStatus) && doneWhenStatus.length) {
      const statusText = doneWhenStatus
        .map((x) => (typeof x === 'string' ? cleanStr(x, 200) : `${cleanStr(x.item || x.title || '', 200)}:${x.ok ? '通过' : '未通过'}`))
        .filter(Boolean)
        .join('；');
      if (statusText) reportText += `\n验收自检：${statusText}`;
    }
    if (typeof checksOutput === 'string' && checksOutput.trim()) {
      reportText += `\n验证输出：${cleanStr(checksOutput, 1000)}`;
    }
    const auditRes = evaluateGitAudit(workerNode, gitAudit, boundaries, collectPeerBoundaries(proj, workerNode));
    const warnings = formatAuditWarnings(auditRes);
    if (warnings.length) {
      reportText += `\n${warnings.join('\n')}`;
    }
    workerNode.lastReport = reportText;
    if (Array.isArray(artifacts)) {
      workerNode.artifacts = artifacts.map((a) => cleanStr(a, 400)).filter(Boolean).slice(0, 20);
    }
    workerNode.updatedAt = Date.now();
    if (ctx.watchdog) {
      ctx.watchdog.onNodeReport(proj.id, workerNode.id, workerNode.reviewStatus);
    }

    const epTracks = enrichProject(proj).tracks || [];
    const subLeadEdge = (proj.edges || []).find((e) => {
      if (e.to !== workerNode.id || (e.type !== 'master-worker' && e.type !== 'handoff')) return false;
      return epTracks.some((tr) => tr.id !== 'main' && tr.leadNodeId && tr.leadNodeId === e.from && tr.leadNodeId !== workerNode.id);
    });
    const subTrackForWorker = subLeadEdge
      ? epTracks.find((tr) => tr.id !== 'main' && tr.leadNodeId === subLeadEdge.from)
      : null;

    const inEdge = subLeadEdge || proj.edges.find((e) => e.to === workerNode.id && e.type === 'master-worker');
    const fallbackMaster = (inEdge && proj.nodes.find((n) => n.id === inEdge.from)) ||
      proj.nodes.find((n) => n.role === 'master' && n.id !== workerNode.id);

    // Iterative Loop: when a worker submits waiting_review (not blocked) and has an assigned active verifier
    // (explicit verifierNodeId or outgoing handoff edge to a verifier), route directly to the verifier without disturbing Master.
    let verifierTarget = null;
    if (workerNode.reviewStatus === 'waiting_review' && workerNode.role !== 'master' && workerNode.role !== 'verifier') {
      if (workerNode.verifierNodeId) {
        verifierTarget = (proj.nodes || []).find((n) => !n.archived && n.id !== workerNode.id && (n.id === workerNode.verifierNodeId || n.alias === workerNode.verifierNodeId)) || null;
      }
      if (!verifierTarget) {
        const handoffEdge = (proj.edges || []).find((e) => e.from === workerNode.id && e.type === 'handoff');
        if (handoffEdge) {
          const cand = (proj.nodes || []).find((n) => !n.archived && n.id === handoffEdge.to && n.role === 'verifier');
          if (cand) verifierTarget = cand;
        }
      }
    }

    const masterNode = verifierTarget || fallbackMaster;
    const reportChannel = subTrackForWorker ? (subTrackForWorker.channel || subTrackForWorker.id) : 'main';

    const masterTag = masterNode ? (masterNode.alias || masterNode.id) : '';
    const statusTag = workerNode.reviewStatus === 'blocked' ? '[blocked]' : '[done]';
    const entry = board.append(proj.id, {
      channel: reportChannel,
      kind: 'report',
      agent: workerNode.alias || workerNode.id,
      nodeId: workerNode.id,
      text: `${masterTag ? '@' + masterTag + ' ' : ''}${statusTag} ${workerNode.lastReport}`,
      mentions: masterTag ? [masterTag] : [],
      artifacts: workerNode.artifacts || [],
      done: workerNode.reviewStatus === 'done' || workerNode.reviewStatus === 'waiting_review',
      audit: auditRes,
    });
    workerNode.lastPostSeq = entry.seq;
    workerNode.lastReadSeq = Math.max(workerNode.lastReadSeq || 0, entry.seq);
    if (masterNode) {
      masterNode.lastMentionedSeq = entry.seq;
      masterNode.lastMentionedAt = entry.ts;
    }

    save();
    if (toParent === true && workerNode.role === 'master' && proj.parentId) {
      const parent = data.projects.find((p) => p.id === proj.parentId);
      if (parent && (parent.nodes || []).some((n) => n.role === 'master' && !n.archived && n.sessionId)) {
        const parentPost = await postBoard({ projectId: parent.id, fromNodeId: workerNode.id,
          fromMachine: workerNode.machine, fromSessionId: workerNode.sessionId,
          text: `@master 阶段汇报：${cleanStr(summary, 1000)}`, artifacts: workerNode.artifacts || [] });
        if (parentPost.ok) { proj.lastParentReport = { seq: parentPost.entry.seq, at: parentPost.entry.ts }; save(); }
      }
    }
    if (!masterNode) {
      return { ok: true, msg: '已记录节点汇报（当前拓扑未配置主控节点）', entry, audit: auditRes, project: enrichProject(proj) };
    }

    const envelope = formatEnvelope({
      project: proj,
      fromNode: workerNode,
      toNode: masterNode,
      type: 'report',
      text: workerNode.lastReport,
      artifacts: workerNode.artifacts,
    });
    const deliv = await deliverToNode(proj, masterNode, envelope, { seq: entry.seq });
    return { ok: true, masterDelivery: deliv, entry, audit: auditRes, project: enrichProject(proj) };
  }

  function bindPendingSpawn(machineName, sessionId, rawCwd, now = Date.now()) {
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
    let pickIdx = waiting.findIndex((w) => {
      const p = data.projects.find((x) => x.id === w.projectId);
      const nd = p && (p.nodes || []).find((n) => n.id === w.nodeId);
      return nd && !nd.sessionId && (!nd.tool || nd.tool === sTool);
    });
    if (pickIdx < 0) pickIdx = 0;
    const [match] = waiting.splice(pickIdx, 1);
    if (!waiting.length) pendingSpawns.delete(spKey);
    const proj = data.projects.find((p) => p.id === match.projectId);
    const node = proj && (proj.nodes || []).find((n) => n.id === match.nodeId);
    if (node && !node.sessionId) {
      node.sessionId = sessionId;
      node.updatedAt = now;
      syncMarksGroup(proj);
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
      if (sCwd && bindPendingSpawn(machineName, s.id, sCwd, now)) {
        dirty = true;
      }

      const isIdle = s.state === 'idle' || s.state === 'done';
      const hasPerms = Array.isArray(s.perms) && s.perms.length > 0;
      const canInject = !s.via || s.via !== 'off';
      if (isIdle && !hasPerms && canInject) {
        const found = findBySession(machineName, s.id);
        if (found) {
          const node = found.node;
          resumingNodes.delete(node.id);
          const parts = [];
          let autoMsgs = [];
          if (Array.isArray(node.inbox) && node.inbox.length > 0) {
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
            sendToAgent(machineName, { t: 'send', id: s.id, text: combined }).then((r) => {
              if (!r || !r.ok) {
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
    if (dirty) save();
    syncAgentTriggers(machineName);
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
  async function emitEvent(d) {
    if (!d || typeof d !== 'object') return { ok: false, msg: '无效事件' };
    const nowTs = Date.now();
    const dedupeKey = `${d.projectId || ''}|${d.triggerId || ''}|${d.source || ''}|${d.machine || ''}|${d.sessionId || ''}|${d.nodeId || ''}|${d.kind || ''}|${d.label || ''}|${(d.files || []).join(',')}`;
    const lastSeen = recentEventDebounce.get(dedupeKey) || 0;
    if (nowTs - lastSeen < 5000) {
      return { ok: true, deduped: true };
    }
    recentEventDebounce.set(dedupeKey, nowTs);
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
      targetNode = (proj.nodes || []).find((n) => n.id === d.nodeId);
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
      payload: { ...d },
    };
    recordEvent(proj, evt);

    // 外部事件（目录触发 / 后台计算完成回调）到达时，自动恢复已暂停（非已结项）的看门狗
    if (proj.status !== 'completed' && proj.watchdogPaused && ctx.watchdog && typeof ctx.watchdog.setProjectPaused === 'function') {
      ctx.watchdog.setProjectPaused(proj.id, false, {
        auto: true,
        reason: summary,
        by: d.source || 'event',
      });
    }

    let envelopeText = '';
    const machLabel = d.machine || (targetNode ? targetNode.machine : '');
    if (d.source === 'run') {
      envelopeText = `[AmeMesh 计算进程结束事件 | 项目：${proj.name} | 机器：${machLabel}]\n作业名称：${d.label || '后台作业'}\n退出码：${d.exitCode}（耗时 ${Math.round((d.durationMs || 0) / 1000)}s）\n${d.tail ? '日志末尾：\n' + d.tail + '\n' : ''}请检查计算结果并继续后续处理或调用 mesh_report 汇报。`;
    } else if (d.source === 'folder') {
      envelopeText = `[AmeMesh 目录文件就绪事件 | 项目：${proj.name} | 机器：${machLabel}]\n监听目录：${d.path}\n新增/变更文件：${(d.files || []).join(', ')}\n请读取上述文件继续任务。`;
    } else {
      envelopeText = `[AmeMesh 外部事件 | 项目：${proj.name}]\n${summary}`;
    }

    if (targetNode) {
      if (targetNode.reviewStatus === 'blocked') {
        targetNode.reviewStatus = 'running';
      }
      await deliverToNode(proj, targetNode, envelopeText);
    }

    if (d.source === 'run' && typeof notify === 'function') {
      if (d.exitCode !== 0) {
        notify({
          title: `后台作业异常退出 (${d.exitCode}) · ${d.label || '后台作业'}`,
          body: `${proj.name} (${machLabel})`,
          tag: `run-${evt.id}`,
          url: `/#proj=${proj.id}`,
        });
      } else if (!targetNode || !targetNode.sessionId) {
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

  async function flushInbox(projectId, nodeId) {
    const proj = data.projects.find((x) => x.id === projectId);
    const node = proj && proj.nodes.find((n) => n.id === nodeId);
    if (!proj || !node) return { ok: false, msg: '找不到该节点' };
    if (!node.inbox || !node.inbox.length) return { ok: true, msg: '收件箱为空' };
    const combined = node.inbox.map((m) => m.text).join('\n\n---\n\n');
    node.inbox = [];
    save();
    return deliverToNode(proj, node, combined, { forceWake: true });
  }

  // On-demand resume of a specific node's interactive terminal (e.g. one-click Master restore from Projects UI).
  async function resumeNodeTerminal(projectId, nodeId) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    const node = nodeId
      ? (proj.nodes || []).find((n) => n.id === nodeId || n.alias === nodeId)
      : (proj.nodes || []).find((n) => !n.archived && n.role === 'master');
    if (!node) return { ok: false, msg: '找不到目标节点（请先绑定 Master 会话）' };
    if (node.archived) return { ok: false, msg: '该节点已归档退役，无法拉起' };
    if (!node.sessionId) return { ok: false, msg: '该节点尚未绑定 sessionId，无法恢复原对话' };

    const live = liveSessionOf(node.machine, node.sessionId);
    const state = live ? live.state : 'history';
    if (live && state !== 'history' && state !== 'ended') {
      return { ok: true, alreadyOnline: true, nodeId: node.id, sessionId: node.sessionId, msg: '该会话当前在线，无需重复拉起' };
    }
    const now = Date.now();
    const prev = resumingNodes.get(node.id) || 0;
    if (now - prev < 30e3) {
      return { ok: true, resuming: true, nodeId: node.id, sessionId: node.sessionId, msg: '正在拉起该终端窗口，请稍候…' };
    }
    const r = await sendToAgent(node.machine, {
      t: 'resume',
      id: node.sessionId,
      ...(node.cwd ? { cwd: node.cwd } : {}),
      meshEnv: { AME_PROJECT_ID: proj.id, AME_NODE_ID: node.id },
    });
    if (!r || !r.ok) {
      return { ok: false, msg: (r && r.msg) || '在目标电脑拉起原会话终端失败' };
    }
    resumingNodes.set(node.id, now);
    node.updatedAt = now;
    save();
    return { ok: true, resumed: true, nodeId: node.id, sessionId: node.sessionId, msg: r.msg || '已在目标电脑拉起交互终端恢复原对话' };
  }

  return {
    deliverToNode,
    handleQuotaExhausted,
    handleL3Idle,
    postBoard,
    readBoard,
    manageChannel,
    manageTrack,
    manageTask,
    manageDecision,
    spawnWorker,
    checkNodeWorktree,
    removeNodeWorktree,
    reviewNode,
    sendMessage,
    reportResult,
    flushInbox,
    resumeNodeTerminal,
    onMachineState,
    onSessionMeta,
    syncAgentTriggers,
    upsertTrigger,
    removeTrigger,
    emitEvent,
  };
}

module.exports = { createMeshSwarm };
