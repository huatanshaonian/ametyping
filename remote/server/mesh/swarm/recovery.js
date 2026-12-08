// AmeMesh Swarm recovery: standardized node handoff, quota-exhaustion failover, and L3 idle auto-judge.
'use strict';
const { judgeL3Stall } = require('../../mesh-auto-judge');
const { archiveGate } = require('../federation');
const {
  TOOLS,
  cleanStr,
  normFolderPath,
  mentionTokenOf,
  deliverPromptFor,
} = require('../helpers');

function normalizeSeqList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const x of list) {
    const n = parseInt(x, 10);
    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out.sort((a, b) => a - b).slice(0, 20);
}

function nextHandoffAlias(proj, target, explicitAlias) {
  const clean = cleanStr(explicitAlias, 60);
  if (clean) return clean;
  const raw = cleanStr(target.alias || target.id, 48) || 'worker';
  const base = raw.replace(/-r\d+$/i, '') || raw;
  const used = new Set((proj.nodes || []).map((n) => String(n.alias || '').trim().toLowerCase()));
  for (let i = 2; i < 100; i++) {
    const cand = `${base}-r${i}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
  return `${base}-r${Date.now() % 1000}`;
}

function subtractNodeCounts(counts, node) {
  if (!counts || !node || !node.tool) return counts;
  const byHarness = { ...(counts.byHarness || {}) };
  const byCandidate = { ...(counts.byCandidate || {}) };
  const h = String(node.tool).toLowerCase();
  const k = `${h}|${String(node.model || '').toLowerCase()}`;
  if (byHarness[h] > 0) byHarness[h] -= 1;
  if (byCandidate[k] > 0) byCandidate[k] -= 1;
  return { byHarness, byCandidate };
}

function formatBoardLine(e) {
  return `  - #${e.seq} [${e.agent}]: ${String(e.text || '').replace(/\s+/g, ' ').slice(0, 200)}`;
}

function createSwarmRecovery(ctx, { postBoard, projectModelCounts, getConcurrencyCaps, activeModelCounts, machineHarnesses }) {
  const {
    dataDir,
    machines,
    getMagpie,
    getEgress,
    notify,
    pendingSpawns,
    save,
    recordEvent,
    roleStore,
    board,
    modelRouter,
    sendToAgent,
    closeNodeForMachine,
    liveSessionOf,
    upsertNode,
    removeNode,
    addEdge,
  } = ctx;

  const handoffsInFlight = new Set();

  async function closePredecessorTerminal(target) {
    if (!target || target.role === 'master') {
      return { closed: false, msg: '（安全保护：禁止关闭主控会话终端）' };
    }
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
    const closed = exitClosed || nodeKilled;
    const msg = closed
      ? (exitClosed && nodeKilled ? '，已发送 /exit 并清理前任终端进程' : (nodeKilled ? '，已关闭前任终端进程' : '，已发送 /exit 优雅退出前任会话'))
      : '（前任终端未能自动关闭，请手动关闭窗口）';
    return { closed, msg };
  }

  function buildHandoffPrompt({ proj, target, newNode, fbTool, fbModel, fbQuirks, effectivePool, roleDef, relayCwd, reasonText, noteText, myTasks, recentLines, pinnedEntries, pinnedRefs, recentBoard, sinceSeq }) {
    const prevKey = `${target.tool || 'claude'}${target.model ? ':' + target.model : ''}`;
    const nextKey = `${fbTool}${fbModel ? ':' + fbModel : ''}`;
    const lines = [
      `[AmeMesh 标准化交接接力 | 项目：${proj.name}]`,
      `- 你的节点身份：${newNode.alias || newNode.id} (projectId="${proj.id}", nodeId="${newNode.id}", role="${newNode.role}")`,
      `- 交接来源：接替前任节点「${target.alias || target.id}」(${prevKey}) → 当前 ${nextKey}${effectivePool ? `（模型池 ${effectivePool}）` : ''}`,
      `- 交接原因：${cleanStr(reasonText, 240) || '前任节点交接续做'}`,
      noteText ? `- 主控交接补充指令：${noteText}` : null,
      roleDef && roleDef.body ? `- 角色规范（${roleDef.name}）：\n${roleDef.body}` : null,
      roleDef && roleDef.readOnly ? '- [只读角色硬约束] 你是只读验收角色，严禁修改任何业务代码或产出文件。' : null,
      fbQuirks ? `- 模型微调提示：${fbQuirks}` : null,
      target.goal ? `- 继承目标：${target.goal}` : null,
      target.stopCondition ? `- 停机条件：${target.stopCondition}` : null,
      target.worktreeBranch ? `- 继承工作树分支：${target.worktreeBranch}（cwd: ${relayCwd}）` : `- 继承工作目录：${relayCwd}`,
      Array.isArray(target.boundaries) && target.boundaries.length ? `- 允许修改边界（Boundaries）：${target.boundaries.join(', ')}` : null,
      Array.isArray(target.doneWhen) && target.doneWhen.length ? `- 验收条件（Done When）：\n${target.doneWhen.map((x, i) => `  ${i + 1}. ${String(x).replace(/^\s*\d+[\.\)、]\s*/, '')}`).join('\n')}` : null,
      Array.isArray(target.checks) && target.checks.length ? `- 必跑验证命令：${target.checks.join(' ; ')}` : null,
      myTasks.length ? `- 已过户到你名下的未完成任务：\n${myTasks.map((t) => `  - [${t.id}] (${t.status}) ${t.title}`).join('\n')}` : null,
      target.lastReport ? `- 前任上次阶段汇报：${target.lastReport.slice(0, 400)}` : null,
      recentLines.length ? `- 前任会话最后进展：\n${recentLines.join('\n')}` : null,
      pinnedEntries.length ? `- 交接必读黑板楼层（#${pinnedRefs.join(', #')}）：\n${pinnedEntries.map(formatBoardLine).join('\n')}` : null,
      recentBoard.length ? `- 最近黑板记录：\n${recentBoard.map(formatBoardLine).join('\n')}` : null,
      pinnedRefs.length
        ? `- [必做第一步] 先调用 mesh_board_read(seqList=[${pinnedRefs.join(', ')}]) 读取上述指定楼层全文，再运行 git status / git diff 盘点工作区已有改动（避免重复劳动或覆盖前任成果），然后继续完成剩余任务。`
        : `- [必做第一步] 先运行 git status / git diff 盘点工作区已有改动，并按需调用 mesh_board_read(since=${sinceSeq}) 核对上下文，然后继续完成剩余任务。`,
    ].filter(Boolean);
    return lines.join('\n').slice(0, 7800);
  }

  async function handoffNode({
    proj,
    target,
    pool = '',
    tool = '',
    model = '',
    machine = '',
    alias = '',
    boardRefs = null,
    note = '',
    reason = '',
    exclude = [],
    closeTerminal = true,
    forceClose = false,
    auto = false,
    callerNode = null,
  } = {}) {
    if (!proj || !target) return { ok: false, msg: '找不到项目或交接源节点' };
    if (target.role === 'master') return { ok: false, msg: '安全保护：禁止对主控节点执行交接替换' };
    if (auto && target.archived) return { ok: false, skipped: true, msg: '节点已归档，跳过自动交接' };
    if (handoffsInFlight.has(target.id)) return { ok: false, inFlight: true, msg: '该节点正在交接中，请勿重复触发' };

    if (closeTerminal === true && !auto) {
      const blocked = archiveGate(target, liveSessionOf(target.machine, target.sessionId), forceClose);
      if (blocked) return blocked;
    }

    handoffsInFlight.add(target.id);
    try {
      const prevKey = `${target.tool || 'claude'}|${target.model || ''}`;
      const targetMachine = cleanStr(machine, 60) || target.machine;
      const wsOnMachine = ((proj.workspaces || []).find((w) => w.machine === targetMachine) || {}).path || '';
      const relayCwd = (targetMachine === target.machine ? (target.cwd || wsOnMachine) : (wsOnMachine || target.cwd)) || '';
      const cleanTool = cleanStr(tool, 40).toLowerCase();
      const cleanModel = cleanStr(model, 120);
      const explicitPool = cleanStr(pool, 60);
      const roleDef = roleStore ? roleStore.get(target.role) : null;
      const masterNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master' && n.id !== target.id) || null;
      const availHarnesses = machineHarnesses(targetMachine);

      if (cleanTool && !TOOLS.includes(cleanTool)) {
        return { ok: false, msg: `不支持的工具：${cleanTool}（支持 ${TOOLS.join(', ')}）` };
      }

      const effectivePool = cleanTool && !explicitPool
        ? ''
        : (explicitPool || target.pool || (roleDef && roleDef.defaultPool) || 'fast-coder');

      const ownedTasks = (proj.tasks || []).filter((t) => t.status !== 'done' && t.ownerNodeId === target.id);
      const myTasks = ownedTasks.length
        ? ownedTasks
        : (proj.tasks || []).filter((t) => t.status !== 'done' && !t.ownerNodeId);
      const taskRefs = ownedTasks.flatMap((t) => (Array.isArray(t.boardRefs) ? t.boardRefs : []));
      const mergedRefs = normalizeSeqList([
        ...(Array.isArray(boardRefs) ? boardRefs : []),
        ...taskRefs,
        ...(target.lastPostSeq > 0 ? [target.lastPostSeq] : []),
      ]);
      const pinnedEntries = mergedRefs.length
        ? (board.read(proj.id, { seqList: mergedRefs, limit: 20 }).entries || [])
        : [];
      const pinnedSet = new Set(pinnedEntries.map((e) => e.seq));
      const recentBoard = (board.read(proj.id, { since: 0, limit: 6 }).entries || []).filter((e) => !pinnedSet.has(e.seq));

      const liveM = machines && machines.get(target.machine);
      const liveSess = liveM && liveM.sessions && target.sessionId ? liveM.sessions.get(target.sessionId) : null;
      const recentLines = liveSess && Array.isArray(liveSess.lines)
        ? liveSess.lines.filter((l) => l && l.text).slice(-10).map((l) => `  - ${String(l.text).slice(0, 180)}`)
        : [];

      const excludeList = [...(Array.isArray(exclude) ? exclude : [])];
      if (!cleanTool && !cleanModel && (!explicitPool || explicitPool === target.pool) && !excludeList.includes(prevKey)) {
        excludeList.push(prevKey);
      }

      const adjProjectCounts = subtractNodeCounts(projectModelCounts(proj), target);
      const nextAlias = nextHandoffAlias(proj, target, alias);
      const sinceSeq = Math.max(0, target.lastReadSeq || 0);
      const maxAttempts = cleanTool && !explicitPool ? 1 : 10;
      let lastErr = '';

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let fb;
        if (cleanTool && !explicitPool) {
          const ev = modelRouter.evaluateToolQuota(cleanTool, cleanModel);
          if (!ev.healthy) {
            return {
              ok: false,
              exhausted: true,
              msg: `指定工具 ${cleanTool}${cleanModel ? ':' + cleanModel : ''} 当前不可用（${ev.reason || ev.status}），请改用模型池或更换模型。`,
            };
          }
          fb = { harness: cleanTool, model: cleanModel, quirks: '' };
        } else {
          const pick = modelRouter.selectCandidate(effectivePool, {
            exclude: excludeList,
            activeCounts: activeModelCounts(),
            availableHarnesses: availHarnesses.length ? availHarnesses : null,
            projectCounts: adjProjectCounts,
            concurrencyCaps: getConcurrencyCaps(),
          });
          if (!pick.ok || !pick.candidate) {
            lastErr = (pick && pick.msg) || lastErr;
            break;
          }
          fb = pick.candidate;
        }

        const fbTool = TOOLS.includes(fb.harness) ? fb.harness : 'claude';
        const fbModel = fb.model || '';
        const fbKey = `${fb.harness}|${fbModel}`;

        if (!relayCwd) {
          if (!auto) return { ok: false, msg: '缺少交接工作目录 cwd，请先为项目配置工作区' };
          target.tool = fbTool;
          target.model = fbModel;
          target.updatedAt = Date.now();
          save();
          return { ok: true, projectId: proj.id, action: 'handoff', inPlace: true, toNode: target };
        }

        const nr = upsertNode(proj.id, {
          machine: targetMachine,
          sessionId: '',
          alias: nextAlias,
          role: target.role,
          tool: fbTool,
          pool: effectivePool,
          model: fbModel,
          cwd: relayCwd,
          goal: target.goal,
          stopCondition: target.stopCondition,
          workspaceMode: target.workspaceMode,
          worktreeBranch: target.worktreeBranch,
          worktreeParentRepo: target.worktreeParentRepo,
          worktreePath: target.worktreePath,
          boundaries: target.boundaries,
          doneWhen: target.doneWhen,
          checks: target.checks,
          verifierNodeId: target.verifierNodeId,
          maxRejects: target.maxRejects,
          fromNodeId: target.id,
          edgeType: 'handoff',
        });
        if (!nr || !nr.ok || !nr.node) {
          return { ok: false, msg: (nr && nr.msg) || '创建继任节点失败' };
        }
        const newNode = nr.node;
        newNode.handoffFrom = target.id;
        newNode.handoffRefs = mergedRefs;
        newNode.memoryMode = target.memoryMode || 'summary';
        newNode.lastReadSeq = board.latestSeq(proj.id);

        const relayPrompt = buildHandoffPrompt({
          proj,
          target,
          newNode,
          fbTool,
          fbModel,
          fbQuirks: fb.quirks || '',
          effectivePool,
          roleDef,
          relayCwd,
          reasonText: reason || (auto ? '前任额度耗尽/限流自动回落' : '主控发起标准化交接'),
          noteText: cleanStr(note, 2000),
          myTasks,
          recentLines,
          pinnedEntries,
          pinnedRefs: mergedRefs,
          recentBoard,
          sinceSeq,
        });

        const spKey = `${targetMachine}|${normFolderPath(relayCwd)}`;
        const spList = pendingSpawns.get(spKey) || [];
        spList.push({ projectId: proj.id, nodeId: newNode.id, t0: Date.now() });
        pendingSpawns.set(spKey, spList);

        const launchRes = await sendToAgent(targetMachine, {
          t: 'launch',
          cwd: relayCwd,
          prompt: deliverPromptFor(fbTool, relayPrompt),
          tool: fbTool,
          ...(fbModel ? { model: fbModel } : {}),
          env: { AME_MEMORY_MODE: newNode.memoryMode, AME_MESH_WORKER: '1' },
          meshEnv: { AME_PROJECT_ID: proj.id, AME_NODE_ID: newNode.id },
        });

        if (launchRes && launchRes.ok) {
          // Ensure explicit handoff edge (including peer role) and master-worker edge
          if (typeof addEdge === 'function') {
            addEdge(proj.id, { from: target.id, to: newNode.id, type: 'handoff' });
            if (masterNode && masterNode.id !== newNode.id) {
              addEdge(proj.id, { from: masterNode.id, to: newNode.id, type: newNode.role === 'peer' ? 'cowork' : 'master-worker' });
            }
          }

          // Transfer unfinished tasks, verifier references, and track leadership
          const transferredTasks = [];
          for (const t of proj.tasks || []) {
            if (t.status !== 'done' && t.ownerNodeId === target.id) {
              t.ownerNodeId = newNode.id;
              t.updatedAt = Date.now();
              transferredTasks.push(t.id);
            }
          }
          const transferredVerifiers = [];
          for (const n of proj.nodes || []) {
            if (n && !n.archived && n.id !== newNode.id && n.verifierNodeId === target.id) {
              n.verifierNodeId = newNode.id;
              transferredVerifiers.push(n.id);
            }
          }
          for (const tr of proj.tracks || []) {
            if (tr && tr.leadNodeId === target.id) tr.leadNodeId = newNode.id;
          }

          // Retire & archive predecessor node
          target.archived = true;
          target.reviewStatus = 'done';
          target.autoResumeClosed = false;
          target.watchdogAlert = null;
          target.handoffTo = newNode.id;
          target.handoffReason = cleanStr(reason || note, 200);
          let terminalClosed = false;
          let closeMsg = '';
          if (closeTerminal === true) {
            const cr = await closePredecessorTerminal(target);
            terminalClosed = cr.closed;
            closeMsg = cr.msg;
            target.terminalCloseFailed = !terminalClosed;
          } else {
            target.terminalCloseFailed = false;
          }
          target.lastAct = `已交接给 ${newNode.alias || newNode.id} (${fbTool}${fbModel ? ':' + fbModel : ''})${closeMsg}`;
          target.updatedAt = Date.now();

          const refSummary = mergedRefs.length ? `｜指定必读楼层：${mergedRefs.map((s) => '#' + s).join(' ')}` : '';
          const taskSummary = transferredTasks.length ? `｜过户任务：${transferredTasks.join(', ')}` : '';
          const postRes = await postBoard({
            projectId: proj.id,
            ...(auto ? { agent: '模型路由', kind: 'watchdog' } : { fromNodeId: callerNode ? callerNode.id : (masterNode ? masterNode.id : undefined) }),
            text: `[标准化交接] 节点 ${target.alias || target.id} (${target.tool || 'claude'}${target.model ? ':' + target.model : ''}) → 继任 ${newNode.alias || newNode.id} (${fbTool}${fbModel ? ':' + fbModel : ''})${effectivePool ? `（模型池 ${effectivePool}）` : ''}｜原因：${cleanStr(reason || note, 120) || '接力续做'}${taskSummary}${refSummary}`,
            skipWake: true,
          });
          recordEvent(proj, {
            source: auto ? 'watchdog' : 'mesh',
            kind: 'HANDOFF',
            machine: targetMachine,
            nodeId: newNode.id,
            summary: `节点交接：${target.alias || target.id} → ${newNode.alias || newNode.id} (${fbTool}${fbModel ? ':' + fbModel : ''})`,
            payload: { fromNodeId: target.id, toNodeId: newNode.id, prevKey, nextKey: fbKey, transferredTasks, boardRefs: mergedRefs, auto },
          });
          save();
          return {
            ok: true,
            projectId: proj.id,
            action: 'handoff',
            fromNode: { id: target.id, alias: target.alias, archived: true, handoffTo: newNode.id, terminalCloseFailed: Boolean(target.terminalCloseFailed) },
            toNode: { id: newNode.id, alias: newNode.alias, machine: newNode.machine, tool: newNode.tool, model: newNode.model, pool: newNode.pool, handoffFrom: target.id },
            transferredTasks,
            transferredVerifiers,
            boardRefs: mergedRefs,
            terminalClosed,
            ...(postRes && postRes.entry ? { boardSeq: postRes.entry.seq } : {}),
            msg: `已将节点「${target.alias || target.id}」标准化交接至「${newNode.alias || newNode.id}」(${fbTool}${fbModel ? ':' + fbModel : ''})${closeMsg}`,
          };
        }

        const rem = (pendingSpawns.get(spKey) || []).filter((x) => x.nodeId !== newNode.id);
        if (rem.length) pendingSpawns.set(spKey, rem);
        else pendingSpawns.delete(spKey);
        if (typeof removeNode === 'function') removeNode(proj.id, newNode.id);
        lastErr = (launchRes && launchRes.msg) || 'relay_launch_failed';
        modelRouter.markCooldown(fb.harness, fbModel, lastErr);
        excludeList.push(fbKey);
      }

      return {
        ok: false,
        exhausted: true,
        msg: lastErr || `模型池「${effectivePool}」内所有可用候选均已冷却或耗尽，交接未能启动`,
      };
    } finally {
      handoffsInFlight.delete(target.id);
    }
  }

  async function handleQuotaExhausted(proj, node, reason = 'quota') {
    if (!proj || !node || node.archived) return;
    const prevKey = `${node.tool || 'claude'}|${node.model || ''}`;
    modelRouter.markCooldown(node.tool || 'claude', node.model || '', reason);
    const masterNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master' && n.id !== node.id);
    const masterMention = `${mentionTokenOf(masterNode)} `;

    if (node.pool) {
      const hr = await handoffNode({
        proj,
        target: node,
        pool: node.pool,
        exclude: [prevKey],
        reason: `额度/限流熔断（${cleanStr(reason, 80)}）`,
        closeTerminal: true,
        auto: true,
      });
      if (hr && (hr.ok || hr.skipped || hr.inFlight)) return;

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
        text: `${masterMention}[模型池耗尽] 节点 ${node.alias || node.id} 所属模型池「${node.pool}」内所有候选模型均已冷却或耗尽（原因：${cleanStr(reason, 120)}）。可调用 mesh_review(action="handoff", nodeId="${node.id}", pool="...", boardRefs=[...]) 切换其他模型池接力，或等待额度重置。`,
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
      text: `${masterMention}[额度耗尽] 节点 ${node.alias || node.id} (${prevKey}) 触发额度/限流熔断（未绑定模型池）。请调用 mesh_review(action="handoff", nodeId="${node.id}", pool="fast-coder", boardRefs=[...]) 标准化交接给余量充足的新节点继续工作。`,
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

  return { handoffNode, handleQuotaExhausted, handleL3Idle };
}

module.exports = { createSwarmRecovery };
