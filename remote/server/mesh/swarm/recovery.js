// AmeMesh Swarm recovery: standardized node handoff, quota-exhaustion failover, and L3 idle auto-judge.
'use strict';
const { judgeL3Stall } = require('../../mesh-auto-judge');
const { buildHandoffBrief } = require('../../mesh-handoff-brief');
const { EFFORT_LEVELS, normalizeEffort, isValidEffortInput } = require('../../../../app/cli-effort');
const { archiveGate } = require('../federation');
const { holdPinnedQuota } = require('../pin-quota');
const {
  TOOLS, cleanStr, normFolderPath, mentionTokenOf, deliverPromptFor, pausedBy,
  uncWorkspaceOf, codexCandidateKeys, launchStageNote, classifyLaunchFailure,
  handoffRoutePlan, meshNodeProtocolLines,
} = require('../helpers');

const PROMPT_LIMIT = 7800;
const oneLine = (s, n) => cleanStr(String(s || '').replace(/\s+/g, ' '), n);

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

function createSwarmRecovery(ctx, { postBoard, projectModelCounts, getConcurrencyCaps, activeModelCounts, machineHarnesses, closeNodeWindow }) {
  const {
    data,
    dataDir,
    machines,
    getMagpie,
    getEgress,
    getVault,
    vaultRush,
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
    const r = await closeNodeWindow(target);
    const msg = r.closed ? '，已关闭前任终端' : `（前任终端未能自动关闭：${r.detail || '原因不明'}，请手动关闭窗口）`;
    return { closed: r.closed, msg, detail: r.detail };
  }

  function masterContextBlock(proj, target) {
    const workers = (proj.nodes || []).filter((n) => n && !n.archived && n.role !== 'master' && n.id !== target.id);
    const openTasks = (proj.tasks || []).filter((t) => t && t.status !== 'done');
    const openDecisions = (proj.decisions || []).filter((d) => d && d.status === 'open');
    const workerLine = (n) => `  - ${n.alias || n.id} [${n.id}] ${n.tool || 'claude'}${n.model ? ':' + n.model : ''} · ${n.reviewStatus || 'running'}`
      + `${n.goal ? ' · 目标：' + oneLine(n.goal, 80) : ''}${n.lastReport ? ' · 最近汇报：' + oneLine(n.lastReport, 100) : ''}`;
    return [
      '- [主控交接] 你接替的是本项目的 Master：负责编排、派活、验收和向用户汇报，按 ame-team skill 的规程工作，不亲自改业务代码。',
      proj.desc ? `- 项目说明：${oneLine(proj.desc, 300)}` : null,
      `- 交付门禁：${proj.deliveryGate || 'L1'}`,
      workers.length ? `- 在岗节点（${workers.length}）：\n${workers.slice(0, 12).map(workerLine).join('\n')}` : '- 在岗节点：无',
      openTasks.length ? `- 未完成任务（${openTasks.length}）：\n${openTasks.slice(0, 12).map((t) => `  - [${t.id}] (${t.status}) ${oneLine(t.title, 80)}${t.ownerNodeId ? ' → ' + t.ownerNodeId : ''}`).join('\n')}` : null,
      openDecisions.length ? `- 等待用户拍板的决策：\n${openDecisions.slice(0, 8).map((d) => `  - [${d.id}] ${oneLine(d.title || d.question, 100)}`).join('\n')}` : null,
    ].filter(Boolean).join('\n');
  }

  // Mandatory lines first, the first-step directive always last; optional context is packed by priority so the
  // 7800-char launch budget never cuts off the directive.
  function buildHandoffPrompt({ proj, target, newNode, fbTool, fbModel, fbQuirks, effectivePool, roleDef, relayCwd, reasonText, noteText, myTasks, recentLines, pinnedEntries, pinnedRefs, recentBoard, sinceSeq, brief }) {
    const isMaster = target.role === 'master';
    const prevKey = `${target.tool || 'claude'}${target.model ? ':' + target.model : ''}`;
    const nextKey = `${fbTool}${fbModel ? ':' + fbModel : ''}`;
    const hasBrief = Boolean(brief && brief.summary);
    const head = [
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
      ...(!isMaster ? meshNodeProtocolLines(Boolean(roleDef && roleDef.readOnly)) : []),
    ].filter(Boolean);
    const optional = [
      isMaster ? masterContextBlock(proj, target) : null,
      hasBrief ? brief.summary : null,
      brief && brief.pointer ? brief.pointer : null,
      myTasks.length ? `- 已过户到你名下的未完成任务：\n${myTasks.map((t) => `  - [${t.id}] (${t.status}) ${t.title}`).join('\n')}` : null,
      target.lastReport ? `- 前任上次阶段汇报：${target.lastReport.slice(0, 800)}` : null,
      pinnedEntries.length ? `- 交接必读黑板楼层（#${pinnedRefs.join(', #')}）：\n${pinnedEntries.map(formatBoardLine).join('\n')}` : null,
      !hasBrief && recentLines.length ? `- 前任会话最后进展：\n${recentLines.join('\n')}` : null,
      recentBoard.length ? `- 最近黑板记录：\n${recentBoard.map(formatBoardLine).join('\n')}` : null,
    ];
    const boardStep = pinnedRefs.length
      ? `调用 mesh_board_read(seqList=[${pinnedRefs.join(', ')}]) 读取上述指定楼层全文`
      : `按需调用 mesh_board_read(since=${sinceSeq}) 核对上下文`;
    const firstStep = isMaster
      ? `- [必做第一步] 先调用 mesh_tree / mesh_status 盘点拓扑与各节点状态，再${boardStep}，然后在黑板发一条「新主控已接手」并继续编排剩余工作。`
      : (pinnedRefs.length
        ? `- [必做第一步] 先${boardStep}，再运行 git status / git diff 盘点工作区已有改动（避免重复劳动或覆盖前任成果），然后继续完成剩余任务。`
        : `- [必做第一步] 先运行 git status / git diff 盘点工作区已有改动，并${boardStep}，然后继续完成剩余任务。`);
    let text = head.join('\n');
    for (const part of optional) {
      if (part && text.length + part.length + firstStep.length + 2 <= PROMPT_LIMIT) text += '\n' + part;
    }
    return `${text.slice(0, Math.max(0, PROMPT_LIMIT - firstStep.length - 1))}\n${firstStep}`;
  }

  async function handoffNode({
    proj, target, pool = '', tool = '', model = '', effort = '', pinModel, machine = '', alias = '', boardRefs = null, note = '', reason = '',
    exclude = [], closeTerminal = true, forceClose = false, auto = false, callerNode = null, allowMaster = false,
    summarize = true, userAction = false,
  } = {}) {
    if (!proj || !target) return { ok: false, msg: '找不到项目或交接源节点' };
    const holder = userAction ? null : pausedBy(proj, data.projects);
    if (holder) return { ok: false, paused: true, skipped: auto, msg: `项目「${holder.name || holder.id}」已被用户暂停，暂不交接；恢复项目后再操作` };
    const isMaster = target.role === 'master';
    // Master handoff is a manual, UI-only operation; agents (including the Master itself) and the watchdog never trigger it.
    if (isMaster && (auto || allowMaster !== true)) return { ok: false, msg: '安全保护：主控节点只能由用户在项目管理界面手动交接' };
    if (auto && target.archived) return { ok: false, skipped: true, msg: '节点已归档，跳过自动交接' };
    if (handoffsInFlight.has(target.id)) return { ok: false, inFlight: true, msg: '该节点正在交接中，请勿重复触发' };

    // The predecessor Master's terminal is never closed, so the running-session gate only applies to workers.
    if (closeTerminal === true && !auto && !isMaster) {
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
      if (!isValidEffortInput(effort)) return { ok: false, msg: `不支持的 effort 值「${String(effort)}」（仅支持 ${EFFORT_LEVELS.join(' / ')}）` };
      const effectiveEffort = normalizeEffort(effort) || ((auto || (!cleanModel && !explicitPool)) ? normalizeEffort(target.effort || '') : '');

      const plan = handoffRoutePlan({ tool: cleanTool, model: cleanModel, pool: explicitPool, pools: modelRouter.getPools(),
        fallbackPool: target.pool || (roleDef && roleDef.defaultPool) || (isMaster ? 'flagship' : 'fast-coder') });
      if (plan.error) return { ok: false, needsPoolOrModel: true, msg: plan.error };
      const { direct, toolInPool, pool: effectivePool } = plan;

      const ownedTasks = (proj.tasks || []).filter((t) => t.status !== 'done' && t.ownerNodeId === target.id);
      // A new Master sees every open task in its context block, so only a worker inherits the unowned backlog here.
      const myTasks = ownedTasks.length || isMaster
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
      // Codex's Windows sandbox cannot read SMB shares: a successor working with one is never Codex.
      const uncPath = uncWorkspaceOf(proj, targetMachine, relayCwd);
      if (uncPath) {
        if (cleanTool === 'codex') return { ok: false, msg: `该节点涉及局域网共享路径 ${uncPath}，Codex 的 Windows 沙箱会拒绝访问 SMB 共享；请改用其他 Harness 交接` };
        for (const k of codexCandidateKeys(modelRouter.getPools(), effectivePool)) if (!excludeList.includes(k)) excludeList.push(k);
      }
      // The predecessor's exact tool|model is skipped whichever pool is chosen (it is usually the exhausted one),
      // unless the caller pinned a tool/model explicitly.
      if (!cleanTool && !cleanModel && !excludeList.includes(prevKey)) {
        excludeList.push(prevKey);
      }

      const adjProjectCounts = subtractNodeCounts(projectModelCounts(proj), target);
      const nextAlias = nextHandoffAlias(proj, target, alias);
      const sinceSeq = Math.max(0, target.lastReadSeq || 0);
      const maxAttempts = direct ? 1 : 10;
      let lastErr = '';
      let aborted = false;
      let brief;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let fb;
        if (direct) {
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
          const avail = availHarnesses.length ? availHarnesses : null;
          const pick = modelRouter.selectCandidate(effectivePool, {
            exclude: excludeList,
            activeCounts: activeModelCounts(),
            // (an empty list would mean "no restriction": a machine without the harness matches nothing instead)
            availableHarnesses: toolInPool ? (avail ? (avail.includes(cleanTool) ? [cleanTool] : ['(未安装)']) : [cleanTool]) : avail,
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

        // Built once, only after a candidate is in hand, so an exhausted pool never pays for a summary call.
        if (brief === undefined) {
          brief = summarize === false ? null : await buildHandoffBrief({
            vault: typeof getVault === 'function' ? getVault() : null,
            node: target,
            relayMachine: targetMachine,
            dataDir,
            magpie: typeof getMagpie === 'function' ? getMagpie() : null,
            egress: typeof getEgress === 'function' ? getEgress() : null,
            rush: typeof vaultRush === 'function' ? vaultRush : null,
          });
          if (target.archived && auto) return { ok: false, skipped: true, msg: '节点已在生成交接摘要期间归档，跳过自动交接' };
        }

        const nr = upsertNode(proj.id, {
          machine: targetMachine,
          sessionId: '',
          alias: nextAlias,
          role: target.role,
          tool: fbTool,
          pool: effectivePool,
          model: fbModel, ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          pinModel: typeof pinModel === 'boolean' ? pinModel : Boolean(!auto && direct && cleanModel && !explicitPool),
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
          // upsertNode would type an edge from a Master as master-worker; the Master→Master handoff edge is added after launch.
          ...(isMaster ? {} : { fromNodeId: target.id, edgeType: 'handoff' }),
        });
        if (!nr || !nr.ok || !nr.node) {
          return { ok: false, msg: (nr && nr.msg) || '创建继任节点失败' };
        }
        const newNode = nr.node;
        newNode.handoffFrom = target.id;
        newNode.handoffRefs = mergedRefs;
        if (!isMaster && targetMachine === target.machine && target.gitBaseline && typeof target.gitBaseline === 'object') {
          newNode.gitBaseline = {
            ...target.gitBaseline,
            ...(Array.isArray(target.gitBaseline.files) ? { files: [...target.gitBaseline.files] } : {}),
            ...(target.gitBaseline.fingerprints ? { fingerprints: { ...target.gitBaseline.fingerprints } } : {}),
          };
        }
        if (!isMaster || target.memoryMode) newNode.memoryMode = target.memoryMode || 'summary';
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
          reasonText: reason || (auto ? '前任额度耗尽/限流自动回落' : (isMaster ? '用户发起主控交接' : '主控发起标准化交接')),
          noteText: cleanStr(note, 2000),
          myTasks,
          recentLines,
          pinnedEntries,
          pinnedRefs: mergedRefs,
          recentBoard,
          sinceSeq,
          brief,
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
          ...(fbModel ? { model: fbModel } : {}), ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          ...(newNode.gitBaseline && newNode.gitBaseline.headSha ? { baselineHeadSha: newNode.gitBaseline.headSha } : {}),
          env: isMaster
            ? (newNode.memoryMode ? { AME_MEMORY_MODE: newNode.memoryMode } : {})
            : { AME_MEMORY_MODE: newNode.memoryMode, AME_MESH_WORKER: '1' },
          meshEnv: { AME_PROJECT_ID: proj.id, AME_NODE_ID: newNode.id, ...(newNode.role ? { AME_NODE_ROLE: newNode.role } : {}), ...(!isMaster && ctx.computeQueue && ctx.computeQueue.defaultCpusFor(targetMachine) > 0 ? { AME_CPUS: String(ctx.computeQueue.defaultCpusFor(targetMachine)) } : {}) },
        });

        if (launchRes && launchRes.ok) {
          newNode.launchAt = Date.now();
          if (Number.isInteger(launchRes.launchPid) && launchRes.launchPid > 0) newNode.launchPid = launchRes.launchPid;
          if (typeof addEdge === 'function') {
            addEdge(proj.id, { from: target.id, to: newNode.id, type: 'handoff' });
            if (masterNode && masterNode.id !== newNode.id) {
              addEdge(proj.id, { from: masterNode.id, to: newNode.id, type: newNode.role === 'peer' ? 'cowork' : 'master-worker' });
            } else if (proj.mode === 'cowork') {
              for (const e of [...(proj.edges || [])]) {
                const peerId = e && e.type !== 'handoff' ? (e.from === target.id ? e.to : e.to === target.id ? e.from : '') : '';
                if (peerId && peerId !== newNode.id && (proj.nodes || []).some((n) => n.id === peerId && !n.archived)) addEdge(proj.id, { from: peerId, to: newNode.id, type: 'cowork' });
              }
            }
            if (isMaster) {
              for (const e of [...(proj.edges || [])]) {
                if (!e || e.from !== target.id || e.type === 'handoff' || e.to === newNode.id) continue;
                if ((proj.nodes || []).some((n) => n.id === e.to && !n.archived)) addEdge(proj.id, { from: newNode.id, to: e.to, type: e.type });
              }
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
          if (isMaster) {
            closeMsg = '（前任主控会话保留未关闭，确认新主控接手后请手动关闭）';
            target.terminalCloseFailed = false;
            if (ctx.federation && typeof ctx.federation.syncMasterGuard === 'function' && target.machine) {
              try { ctx.federation.syncMasterGuard(target.machine); } catch {}
            }
          } else if (closeTerminal === true) {
            const cr = await closePredecessorTerminal(target);
            terminalClosed = cr.closed;
            closeMsg = cr.msg;
            target.terminalCloseFailed = !terminalClosed;
            if (!terminalClosed && typeof notify === 'function') {   // a window left on the desktop: tell the user
              notify({ title: '前任终端未能自动关闭', body: `${proj.name} / ${target.alias || target.id}：${cr.detail || '原因不明'}，请手动关闭窗口`, tag: `close-fail-${target.id}`, url: `/#proj=${proj.id}` });
            }
          } else {
            target.terminalCloseFailed = false;
          }
          target.lastAct = `已交接给 ${newNode.alias || newNode.id} (${fbTool}${fbModel ? ':' + fbModel : ''})${closeMsg}`;
          target.updatedAt = Date.now();

          const refSummary = mergedRefs.length ? `｜指定必读楼层：${mergedRefs.map((s) => '#' + s).join(' ')}` : '';
          const taskSummary = transferredTasks.length ? `｜过户任务：${transferredTasks.join(', ')}` : '';
          const briefVia = brief && brief.via === 'llm' ? `${brief.provider}·${brief.model} 摘要` : (brief && brief.via === 'rule' ? '规则摘录' : '无');
          const briefSummary = `｜前任会话：${briefVia}`;
          const postRes = await postBoard({
            projectId: proj.id,
            ...(auto ? { agent: '模型路由', kind: 'watchdog' } : { fromNodeId: callerNode ? callerNode.id : (masterNode ? masterNode.id : undefined) }),
            text: `[${isMaster ? '主控交接' : '标准化交接'}] 节点 ${target.alias || target.id} (${target.tool || 'claude'}${target.model ? ':' + target.model : ''}) → 继任 ${newNode.alias || newNode.id} (${fbTool}${fbModel ? ':' + fbModel : ''})${effectivePool ? `（模型池 ${effectivePool}）` : ''}｜原因：${cleanStr(reason || note, 120) || '接力续做'}${taskSummary}${refSummary}${briefSummary}${target.terminalCloseFailed ? closeMsg : ''}`,
            skipWake: true,
          });
          recordEvent(proj, {
            source: auto ? 'watchdog' : 'mesh',
            kind: 'HANDOFF',
            machine: targetMachine,
            nodeId: newNode.id,
            summary: `节点交接：${target.alias || target.id} → ${newNode.alias || newNode.id} (${fbTool}${fbModel ? ':' + fbModel : ''})`,
            payload: { fromNodeId: target.id, toNodeId: newNode.id, prevKey, nextKey: fbKey, transferredTasks, boardRefs: mergedRefs, auto, master: isMaster, brief: brief ? brief.via : 'none' },
          });
          save();
          return {
            ok: true,
            projectId: proj.id,
            action: 'handoff',
            master: isMaster,
            brief: brief ? { via: brief.via, provider: brief.provider, model: brief.model, source: brief.source || null, sync: brief.sync || null, msg: brief.msg || '' } : { via: 'none' },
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
        const failureKind = classifyLaunchFailure(lastErr);
        if (failureKind === 'abort') {
          aborted = true;
          break;
        }
        if (failureKind === 'quota') modelRouter.markCooldown(fb.harness, fbModel, lastErr);
        excludeList.push(fbKey);
      }

      if (aborted || (cleanTool && !explicitPool)) {
        return { ok: false, exhausted: false, msg: lastErr || '启动继任节点失败' };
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

  // A node spawned with an explicit tool/model has no pool; its group is the pool that lists that tool|model
  // (role default pool first), else a pool that lists the tool at all. '' when no pool contains the tool.
  function inferPool(node) {
    let pools = {};
    try { pools = (modelRouter && typeof modelRouter.getPools === 'function' && modelRouter.getPools()) || {}; } catch {}
    const h = String(node.tool || 'claude').toLowerCase();
    const m = String(node.model || '').toLowerCase();
    const roleDef = roleStore ? roleStore.get(node.role) : null;
    const pref = (roleDef && roleDef.defaultPool) || '';
    const names = Object.keys(pools).filter((p) => p !== 'image-gen' && Array.isArray(pools[p]));
    const order = [...(names.includes(pref) ? [pref] : []), ...names.filter((p) => p !== pref)];
    const has = (p, exact) => pools[p].some((c) => c && String(c.harness || '').toLowerCase() === h
      && (!exact || String(c.model || '').toLowerCase() === m));
    return (m && order.find((p) => has(p, true))) || order.find((p) => has(p, false)) || '';
  }

  // A launched worker whose window never bound a session within the timeout: close the empty window and, when the
  // node has a pool, hand it once to the next candidate of that pool (a successor that times out again is not retried).
  async function handleSpawnTimeout(proj, node, ageMs = 0) {
    if (!proj || !node || node.archived || node.sessionId || node.role === 'master' || pausedBy(proj, data.projects)) return null;
    if (pendingSpawns) {
      for (const [spKey, arr] of [...pendingSpawns.entries()]) {
        const rest = arr.filter((w) => w.nodeId !== node.id);
        if (rest.length !== arr.length) {
          if (rest.length) pendingSpawns.set(spKey, rest);
          else pendingSpawns.delete(spKey);
        }
      }
    }
    const label = `${node.tool || 'claude'}${node.model ? ':' + node.model : ''}`;
    const st = launchStageNote(node);
    const reason = `拉起超时（${Math.round(ageMs / 1000)} 秒内未回绑会话；${st.text}）`;
    const masterNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master' && n.id !== node.id);
    const masterMention = `${mentionTokenOf(masterNode)} `;
    // The contract reached a live window: a slow start, not a dead one. Tell the Master once and give it another
    // round before handing the work on (12-21: such a window was replaced while it still held the task).
    if (st.stage === 'sent' && !node.spawnStallWarned) {
      node.spawnStallWarned = Date.now();
      node.launchAt = Date.now();
      recordEvent(proj, { source: 'watchdog', kind: 'SPAWN_STALL', machine: node.machine, nodeId: node.id, summary: `节点 ${node.alias || node.id} (${label}) ${reason}`, payload: { ageMs } });
      await postBoard({ projectId: proj.id, agent: '看门狗', kind: 'watchdog',
        text: `${masterMention}[拉起未开工] 节点 ${node.alias || node.id} (${label}) ${reason}。窗口还在，可能是网络慢或 CLI 卡住；再等一轮仍不开工就按模型池换人。要现在就换，调用 mesh_review(action="handoff", nodeId="${node.id}", pool="...")。` });
      if (typeof notify === 'function') notify({ title: '看门狗 · 节点拉起未开工', body: `${proj.name} / ${node.alias || node.id} (${label})：${st.text}`, tag: `spawn-stall-${node.id}`, url: `/#proj=${proj.id}` });
      save();
      return { ok: true, stalled: true };
    }
    recordEvent(proj, {
      source: 'watchdog',
      kind: 'SPAWN_TIMEOUT',
      machine: node.machine,
      nodeId: node.id,
      summary: `节点 ${node.alias || node.id} (${label}) ${reason}`,
      payload: { ageMs, pool: node.pool || '', retryOf: node.spawnRetryOf || '', stage: st.stage },
    });

    if (node.pool && !node.spawnRetryOf) {
      const hr = await handoffNode({
        proj,
        target: node,
        pool: node.pool,
        exclude: [`${node.tool || 'claude'}|${node.model || ''}`],
        reason,
        closeTerminal: true,
        auto: true,
        summarize: false,
      });
      if (hr && hr.ok && hr.toNode) {
        const succ = (proj.nodes || []).find((n) => n.id === hr.toNode.id);
        if (succ) succ.spawnRetryOf = node.id;
        save();
        return hr;
      }
      if (hr && (hr.skipped || hr.inFlight)) return hr;
    }

    const cr = await closePredecessorTerminal(node);
    node.reviewStatus = 'blocked';
    node.terminalCloseFailed = !cr.closed;
    node.lastAct = `${reason}${cr.closed ? '，已关闭空终端' : cr.msg}`;
    node.watchdogAlert = { code: 'SPAWN_TIMEOUT', label: '拉起超时', at: Date.now() };
    node.updatedAt = Date.now();
    await postBoard({
      projectId: proj.id,
      agent: '看门狗',
      kind: 'watchdog',
      text: `${masterMention}[拉起超时] 节点 ${node.alias || node.id} (${label}) ${reason}${node.spawnRetryOf ? '，已是换人后的重拉，不再自动重试' : (node.pool ? '，模型池内没有可换的候选' : '，节点未指定模型池，无法自动换人')}${cr.closed ? '；空终端已关闭' : '；' + cr.msg}。可调用 mesh_review(action="handoff", nodeId="${node.id}", pool="...") 重新派活。`,
    });
    if (typeof notify === 'function') {
      notify({
        title: '看门狗 · 节点拉起超时',
        body: `${proj.name} / ${node.alias || node.id} (${label}) ${reason}`,
        tag: `spawn-timeout-${node.id}`,
        url: `/#proj=${proj.id}`,
      });
    }
    save();
    return { ok: false, closed: cr.closed };
  }

  async function handleQuotaExhausted(proj, node, reason = 'quota') {
    if (!proj || !node || node.archived || pausedBy(proj, data.projects)) return;
    const prevKey = `${node.tool || 'claude'}|${node.model || ''}`;
    modelRouter.markCooldown(node.tool || 'claude', node.model || '', reason);
    if (node.pinModel === true) {
      await holdPinnedQuota({ proj, node, reason, modelRouter, postBoard, recordEvent, notify, save });
      return;
    }
    const masterNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master' && n.id !== node.id);
    const masterMention = `${mentionTokenOf(masterNode)} `;
    const group = node.pool || inferPool(node);

    if (group) {
      const exclude = [prevKey];
      if (!node.model) {
        // Unknown model on an exhausted harness: the whole account is the likely limit, so skip every model of it.
        let list = [];
        try { list = (modelRouter.getPools() || {})[group] || []; } catch {}
        const h = String(node.tool || 'claude').toLowerCase();
        for (const c of list) if (c && String(c.harness || '').toLowerCase() === h) exclude.push(`${c.harness}|${c.model || ''}`);
      }
      const hr = await handoffNode({
        proj,
        target: node,
        pool: group,
        exclude,
        reason: `额度/限流熔断（${cleanStr(reason, 80)}）${node.pool ? '' : `，同组「${group}」内自动换模型`}`,
        closeTerminal: true,
        auto: true,
      });
      if (hr && (hr.ok || hr.skipped || hr.inFlight)) return;
      if (hr && hr.exhausted === false) {
        const failMsg = cleanStr(hr.msg || '启动继任节点失败', 120);
        node.watchdogAlert = { code: 'HANDOFF_LAUNCH_FAILED', label: '自动交接启动失败', at: Date.now() };
        recordEvent(proj, { source: 'watchdog', kind: 'HANDOFF_LAUNCH_FAILED', machine: node.machine, nodeId: node.id, summary: `自动交接启动失败：${failMsg}`, payload: { pool: group, reason: failMsg } });
        await postBoard({ projectId: proj.id, agent: '模型路由', kind: 'watchdog', text: `${masterMention}[自动交接启动失败] 节点 ${node.alias || node.id} 触发额度回落后，拉起继任节点失败（原因：${failMsg}）；未将其余候选标记冷却。` });
        save();
        return;
      }

      node.watchdogAlert = { code: 'POOL_EXHAUSTED', label: '模型池全部耗尽', at: Date.now() };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'POOL_EXHAUSTED',
        machine: node.machine,
        nodeId: node.id,
        summary: `模型池「${group}」内所有候选均已冷却或耗尽`,
        payload: { pool: group, inferred: !node.pool, reason: cleanStr(reason, 120) },
      });
      await postBoard({
        projectId: proj.id,
        agent: '模型路由',
        kind: 'watchdog',
        text: `${masterMention}[模型池耗尽] 节点 ${node.alias || node.id} ${node.pool ? '所属' : '所在同组'}模型池「${group}」内所有候选模型均已冷却或耗尽（原因：${cleanStr(reason, 120)}）。可调用 mesh_review(action="handoff", nodeId="${node.id}", pool="...", boardRefs=[...]) 切换其他模型池接力，或等待额度重置。`,
      });
      if (typeof notify === 'function') {
        notify({
          title: '看门狗 · 模型池全部耗尽',
          body: `${proj.name} / 模型池「${group}」内所有候选均不可用`,
          tag: `pool-exhausted-${proj.id}-${group}`,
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
      text: `${masterMention}[额度耗尽] 节点 ${node.alias || node.id} (${prevKey}) 触发额度/限流熔断（所用工具不在任何模型池中，无法同组自动换）。请调用 mesh_review(action="handoff", nodeId="${node.id}", pool="fast-coder", boardRefs=[...]) 标准化交接给余量充足的新节点继续工作。`,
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
    if (!proj || !masterNode || proj.deliveryGate !== 'L3' || proj.autoJudgeDone === true || pausedBy(proj, data.projects)) return null;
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
        deferIfBusy: true,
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

  return { handoffNode, handleQuotaExhausted, handleSpawnTimeout, handleL3Idle };
}

module.exports = { createSwarmRecovery };
