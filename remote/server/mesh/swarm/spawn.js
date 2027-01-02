// AmeMesh Swarm spawning: concurrency/capacity counters, worker spawn and node worktree lifecycle.
'use strict';
const path = require('path');
const { normalizeRoleAlias } = require('../../mesh-repair');
const { resolveConcurrencyCaps, projectCapHit, capLabel } = require('../../mesh-model-router');
const { recordHistoricalBoundaries, refreshNodeBaseline } = require('../git-baseline-sync');
const { EFFORT_LEVELS, normalizeEffort, isValidEffortInput } = require('../../../../app/cli-effort');
const {
  TOOLS,
  SPAWN_ALLOWED_KEYS,
  uncWorkspaceOf,
  codexCandidateKeys,
  classifyLaunchFailure,
  isClientInstalled,
  hasMachineHarnessInventory,
  MODEL_REQUIRED_TOOLS,
  toolModelsByPool,
  toolPoolHint,
  cleanStr,
  normalizeStrArray,
  idGen,
  normFolderPath,
  isSubPath,
  mentionTokenOf,
  deliverPromptFor,
  shortSidLabel,
  pausedBy,
  isCoworkProject,
  isAutoArchiveOnExit,
  meshNodeProtocolLines,
  inferToolFromSessionId,
  sessionIdsMatch,
  sessionModelString,
} = require('../helpers');
const SWARM_SPAWN_ALLOWED_KEYS = new Set([...SPAWN_ALLOWED_KEYS, 'memoryMode', '_origin', '_allowedHarnesses']);

function createSwarmSpawn(ctx, { postBoard }) {
  const {
    data,
    machines,
    fsCatalog,
    pendingSpawns,
    save,
    roleStore,
    knownRoles,
    board,
    modelRouter,
    sendToAgent,
    enrichProject,
    findProjectNode,
    ensureMasterSessionBind,
    unboundMasterWarning,
    resolveCaller,
    saveProject,
    checkWorkspaceAccess,
    upsertNode,
  } = ctx;

  // Unfinished (not done, not archived) nodes of the whole root project tree (root + active child missions),
  // grouped by harness and by harness|model.
  function projectModelCounts(proj) {
    const byHarness = {};
    const byCandidate = {};
    if (!proj) return { byHarness, byCandidate };
    const rootId = proj.parentId || proj.id;
    const scopeProjects = Array.isArray(data && data.projects)
      ? data.projects.filter((p) => p && (p.id === rootId || (p.parentId === rootId && p.status !== 'completed')))
      : [proj];
    const list = scopeProjects.length ? scopeProjects : [proj];
    for (const p of list) {
      for (const n of p.nodes || []) {
        if (!n || n.archived || n.reviewStatus === 'done') continue;
        const h = String(n.tool || '').trim();
        if (!h) continue;
        byHarness[h] = (byHarness[h] || 0) + 1;
        const ck = `${h}|${String(n.model || '').trim()}`;
        byCandidate[ck] = (byCandidate[ck] || 0) + 1;
      }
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
      if (!p || p.status === 'completed') continue;            // a finished project's Master still says "running"
      for (const n of p.nodes || []) {
        if (!n || n.archived || (n.reviewStatus !== 'running' && n.reviewStatus !== 'waiting')) continue; // waiting still holds a session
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
    return clients.filter((c) => isClientInstalled(c)).map((c) => c.id);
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
      mode = '',
      fromNodeId,
      fromMachine,
      fromSessionId,
      callerCwd,
      machine,
      cwd,
      role = '',
      pool = '',
      tool = '',
      model = '',
      effort = '',
      api = '',
      pinModel,
      alias = '',
      goal = '',
      stopCondition = '',
      prompt = '',
      boundaries = [],
      doneWhen = [],
      checks = [],
      workspaceMode = '',
      branch = '',
      baseRef = '',
      excludeTools = [],
      resumeSessionId = '',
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
    const cleanMode = mode === 'cowork' ? 'cowork' : (mode === 'team' ? 'team' : '');
    const rawRoleStr = cleanStr(role, 60);
    let proj = resolved.project;
    const cleanProjName = cleanStr(projectName, 60);
    if (!projectId && cleanProjName && proj && cleanStr(proj.name, 60) !== cleanProjName) {
      return {
        ok: false,
        projectConflict: true,
        existingProjectId: proj.id,
        existingProjectName: proj.name,
        msg: `当前会话已绑定在活跃项目「${proj.name}」（${proj.id}），已拦截新建不同名项目「${cleanProjName}」（防止两件无关事项混入同一黑板）；若要并入现有项目请显式传 projectId="${proj.id}"，若要新开项目请先结项当前项目或另开会话窗口。`,
      };
    }
    if (!proj) {
      let inferredParentId = typeof rawParams.parentId === 'string' ? rawParams.parentId : '';
      if (rawParams.parentId === undefined && typeof ctx.inferParentProject === 'function') {
        const inferred = ctx.inferParentProject(fromMachine || machine, callerCwd || cwd);
        if (inferred && inferred.parent) inferredParentId = inferred.parent.id;
      }
      const autoMode = cleanMode || (rawRoleStr.toLowerCase() === 'peer' ? 'cowork' : 'team');
      const defName = `${autoMode === 'cowork' ? '轻量协同' : '协同项目'} ${new Date().toISOString().slice(5, 10)}`;
      const r = saveProject({ name: projectName || defName, parentId: inferredParentId, mode: autoMode });
      if (!r.ok) return r;
      proj = data.projects.find((x) => x.id === r.project.id);
    }

    const isUiOrigin = Boolean(rawParams && rawParams._origin === 'ui');
    const holder = isUiOrigin ? null : pausedBy(proj, data.projects);
    if (holder) {
      return { ok: false, paused: true, msg: `项目「${holder.name || holder.id}」已被用户暂停，暂不派发新节点；请等待用户在项目管理中恢复项目。` };
    }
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
    if (masterNode && masterNode.role !== 'master' && proj.mode !== 'cowork' && !fromNodeId && !fromSessionId) {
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
          msg: `未登记会话（${sid}）无法向项目 ${proj.id} 派活：${reason}；请先用 mesh_status(projectId="${proj.id}", sessionId="<当前会话UUID>", bindMaster=true) 补绑，或改用项目自身 Master / UI 派活。`,
        };
      }
    }

    const access = checkWorkspaceAccess(proj, machine, cwd, true);
    if (!access.ok) return access;
    if (!access.inherited && !proj.workspaces.some((w) => w.machine === machine && isSubPath(w.path, cwd))) {
      proj.workspaces.push({ machine: cleanStr(machine, 60), path: cleanStr(cwd, 500), mode: 'rw', tag: 'worker' });
    }

    const isCowork = isCoworkProject(proj);
    const roleAlias = normalizeRoleAlias({ role: rawRoleStr || (isCowork ? 'peer' : 'worker'), alias: cleanStr(alias, 60), knownRoles: knownRoles() });
    const cleanRole = cleanStr(roleAlias.role, 32) || (isCowork ? 'peer' : 'worker');
    const cleanAlias = roleAlias.alias;
    const defaultAlias = `${machine}:${path.win32.basename(String(cwd || '')) || cwd}`;
    const roleDef = roleStore.get(cleanRole);
    const autoWorktree = isCowork && !workspaceMode && cleanRole !== 'discuss';
    const effectiveWorkspaceMode = (workspaceMode === 'worktree' || workspaceMode === 'inherit')
      ? workspaceMode
      : ((autoWorktree || (roleDef && roleDef.workspaceMode === 'worktree')) ? 'worktree' : 'inherit');
    const cleanBranch = cleanStr(branch, 120);
    const cleanBaseRef = cleanStr(baseRef, 120);
    const rawExcludeTools = Array.isArray(excludeTools)
      ? excludeTools
      : (typeof excludeTools === 'string' ? excludeTools.split(/[,，\s]+/) : []);
    const cleanExcludeTools = [...new Set(rawExcludeTools.map((x) => cleanStr(x, 40).toLowerCase()).filter((x) => TOOLS.includes(x)))];
    const cleanTool = cleanStr(tool, 40);
    if (cleanTool && cleanExcludeTools.includes(cleanTool.toLowerCase())) {
      return { ok: false, msg: `tool="${cleanTool}" 与 excludeTools=[${cleanExcludeTools.join(', ')}] 冲突，请去掉其中一项` };
    }
    if (cleanTool && !TOOLS.includes(cleanTool)) {
      return {
        ok: false,
        msg: `不支持的 tool 值「${cleanTool}」（仅支持 ${TOOLS.join(' / ')}）；常规派活推荐不传 tool，直接传 pool（如 fast-coder / flagship / heavy-reasoner）。`,
      };
    }
    if (!isValidEffortInput(effort)) {
      return { ok: false, msg: `不支持的 effort 值「${String(effort)}」（仅支持 ${EFFORT_LEVELS.join(' / ')}）。` };
    }
    const cleanEffort = normalizeEffort(effort);
    const uncPath = uncWorkspaceOf(proj, machine, cwd);
    if (cleanTool === 'codex' && uncPath) {
      return {
        ok: false,
        msg: `该任务涉及局域网共享路径 ${uncPath}，Codex 的 Windows 沙箱会拒绝访问 SMB 共享；请只传 pool，由系统在组里自动避开 Codex（要指定其他 Agent 时用 tool + pool）。`,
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
    // Resume / adopt an existing conversation on `machine` (either an archived node in this project or a standalone
    // local session ID such as `agy:<uuid>` / `<uuid>`) and pop up its original terminal window instead of a blank session.
    const rawResumeSid = cleanStr(resumeSessionId, 120);
    if (rawResumeSid) {
      let normResumeSid = typeof ctx.normSidFor === 'function' ? ctx.normSidFor(rawResumeSid, machine) : rawResumeSid;
      if (normResumeSid && !normResumeSid.includes(':') && ['agy', 'codex', 'kiro', 'opencode'].includes(cleanTool)) {
        normResumeSid = `${cleanTool}:${normResumeSid}`;
      }
      if (!normResumeSid) {
        return { ok: false, msg: `resumeSessionId 格式无效：「${rawResumeSid}」` };
      }
      const crossOwner = data.projects.find((p) => p && p.id !== proj.id && p.status !== 'completed'
        && (p.nodes || []).some((n) => n && !n.archived && (!machine || !n.machine || n.machine === machine) && sessionIdsMatch(n.sessionId, normResumeSid)));
      if (crossOwner) {
        return { ok: false, conflictProjectId: crossOwner.id, msg: `该会话已绑定在其他活跃项目「${crossOwner.name || crossOwner.id}」，不能跨项目抢占恢复。` };
      }
      const existingSame = (proj.nodes || []).find((n) => n && (!machine || !n.machine || n.machine === machine) && sessionIdsMatch(n.sessionId, normResumeSid)) || null;
      const resumeTool = cleanTool || (existingSame && existingSame.tool) || inferToolFromSessionId(normResumeSid);
      const liveInfo = typeof ctx.liveSessionOf === 'function' ? ctx.liveSessionOf(machine, normResumeSid) : null;
      const resolvedModel = cleanModel || (existingSame && existingSame.model) || (liveInfo && liveInfo.model) || '';
      const normBoundariesR = normalizeStrArray(boundaries, 40, 300);
      const normDoneWhenR = normalizeStrArray(doneWhen, 30, 400);
      const normChecksR = normalizeStrArray(checks, 20, 300);

      let targetNode = existingSame;
      if (targetNode) {
        targetNode.archived = false;
        targetNode.autoResumeClosed = !isAutoArchiveOnExit(proj, targetNode);
        targetNode.discussSeenAlive = false;
        targetNode.terminalCloseFailed = false;
        targetNode.watchdogAlert = null;
        if (cleanAlias) targetNode.alias = cleanAlias;
        if (cwd) targetNode.cwd = cleanStr(cwd, 500);
        if (goal) targetNode.goal = cleanStr(goal, 1000);
        if (stopCondition) targetNode.stopCondition = cleanStr(stopCondition, 1000);
        if (resolvedModel) targetNode.model = sessionModelString(resolvedModel, normResumeSid) || resolvedModel;
        if (cleanEffort) targetNode.effort = cleanEffort;
        if (typeof pinModel === 'boolean') targetNode.pinModel = pinModel;
        if (normBoundariesR.length) {
          recordHistoricalBoundaries(targetNode, normBoundariesR);
          targetNode.boundaries = normBoundariesR;
        }
        if (normDoneWhenR.length) targetNode.doneWhen = normDoneWhenR;
        if (normChecksR.length) targetNode.checks = normChecksR;
        if (verifierNodeId) targetNode.verifierNodeId = cleanStr(verifierNodeId, 60);
        targetNode.reviewStatus = 'running';
        targetNode.updatedAt = Date.now();
      } else {
        const up = upsertNode(proj.id, {
          machine,
          sessionId: normResumeSid,
          alias: cleanAlias || (liveInfo && liveInfo.label) || defaultAlias,
          role: cleanRole,
          tool: resumeTool,
          pool: cleanPool || (roleDef && roleDef.defaultPool) || 'fast-coder',
          model: sessionModelString(resolvedModel, normResumeSid) || resolvedModel,
          ...(cleanEffort ? { effort: cleanEffort } : {}),
          pinModel: typeof pinModel === 'boolean' ? pinModel : Boolean(hasExplicitTool && cleanModel && !cleanPool),
          ...(api ? { api } : {}),
          cwd,
          goal,
          stopCondition,
          boundaries: normBoundariesR,
          doneWhen: normDoneWhenR,
          checks: normChecksR,
          verifierNodeId: cleanStr(verifierNodeId, 60),
          maxRejects,
          fromNodeId: masterNode ? masterNode.id : undefined,
          edgeType: (isCowork || cleanRole === 'peer' || cleanRole === 'discuss') ? 'cowork' : 'master-worker',
        });
        if (!up.ok) return up;
        targetNode = up.node;
      }

      const resumePromptLines = [
        `[${isCowork ? 'AmeMesh 轻量协同续聊' : 'AmeMesh 恢复原会话续做契约'} | 项目：${proj.name}]`,
        `- 节点身份标识：projectId="${proj.id}", nodeId="${targetNode.id}", role="${targetNode.role}"`,
        goal ? `- 本阶段目标（Goal）：${goal}` : null,
        stopCondition ? `- ${isCowork ? '协作与收尾约定' : '停机与检视边界（Stop & Review Gate）'}：${stopCondition}` : null,
        normBoundariesR.length ? `- 允许修改边界（Boundaries）：${normBoundariesR.join(', ')}` : null,
        normDoneWhenR.length ? `- 验收条件（Done When）：\n${normDoneWhenR.map((item, idx) => `  ${idx + 1}. ${String(item).replace(/^\s*\d+[\.\)、]\s*/, '')}`).join('\n')}` : null,
        normChecksR.length ? `- 必跑验证命令（Checks）：${normChecksR.join(' ; ')}` : null,
        ...meshNodeProtocolLines(Boolean(roleDef && roleDef.readOnly), targetNode.role === 'discuss', isCowork),
        prompt ? `\n具体执行指令：\n${prompt}` : null,
      ].filter(Boolean).join('\n').slice(0, 7800);

      const briefEntry = board.append(proj.id, {
        channel: 'main',
        kind: 'brief',
        agent: masterNode ? (masterNode.alias || masterNode.id) : '主控会话',
        nodeId: masterNode ? masterNode.id : null,
        text: `@${targetNode.alias || targetNode.id} [恢复原对话续做] 契约已下发\n${resumePromptLines}`,
        mentions: [targetNode.alias || targetNode.id],
        skipTextMentionParse: true,
      });
      targetNode.lastMentionedSeq = briefEntry.seq;
      targetNode.lastMentionedAt = briefEntry.ts;

      const targetClosed = !liveInfo || liveInfo.state === 'history' || liveInfo.state === 'ended';
      await refreshNodeBaseline({ sendToAgent, save, node: targetNode });
      const deliv = typeof ctx.deliverToNode === 'function'
        ? await ctx.deliverToNode(proj, targetNode, resumePromptLines, { forceWake: targetClosed, seq: briefEntry.seq, userAction: isUiOrigin })
        : { ok: false, msg: '投递通道未就绪' };
      save();
      const warning = unboundMasterWarning(proj)
        || (!isUiOrigin && fromMachine && !masterNode && !fromSessionId
          ? '未识别到发起会话 ID，本会话未能自动绑入项目；请确认本机桌宠/agent 正常运行，或显式传入 sessionId。'
          : '');
      return {
        ok: Boolean(deliv && deliv.ok !== false),
        resumedExisting: true,
        unarchived: Boolean(existingSame),
        node: targetNode,
        delivery: deliv,
        project: enrichProject(proj),
        ...(warning ? { warning } : {}),
        msg: (deliv && deliv.msg) || `已在 ${machine} 恢复既有会话 ${normResumeSid} 并下发续做契约`,
      };
    }

    // OpenCode / agy started with no model open on whatever model they used last, not a configured default, and no
    // quota check can see which: an explicit one needs a model, or a pool to pick its model from. The Master chooses
    // the tier (tasks differ), the system does not guess it.
    if (hasExplicitTool && MODEL_REQUIRED_TOOLS.includes(cleanTool) && !cleanModel && !cleanPool) {
      return {
        ok: false,
        exhausted: false,
        needsPoolOrModel: true,
        msg: `tool=${cleanTool} 没有指定模型：${cleanTool} 不带模型启动时会沿用它上次用的模型。请再调用一次，补上 pool（在该组里只挑 ${cleanTool} 的模型）或直接写 model。各组里 ${cleanTool} 的候选：\n${toolPoolHint(modelRouter.getPools(), cleanTool)}`,
      };
    }
    // tool + pool: that harness's candidates of the pool only (quota, cooldown and fallback apply among them)
    const toolInPool = hasExplicitTool && Boolean(cleanPool) && !cleanModel;
    if (toolInPool && !(toolModelsByPool(modelRouter.getPools(), cleanTool)[cleanPool] || []).length) {
      return {
        ok: false,
        exhausted: false,
        needsPoolOrModel: true,
        msg: `模型池「${cleanPool}」里没有 ${cleanTool} 的候选。各组里 ${cleanTool} 的候选：\n${toolPoolHint(modelRouter.getPools(), cleanTool)}\n请换一个组，或直接写 model，或只传 pool 不传 tool。`,
      };
    }
    // tool + model: exactly that (a pool passed too is only recorded); otherwise the pool picks
    const effectivePool = hasExplicitTool && cleanModel ? '' : (cleanPool || (!hasExplicitTool ? ((roleDef && roleDef.defaultPool) || 'fast-coder') : ''));

    const workerNodeId = idGen('node');

    const normBoundaries = normalizeStrArray(boundaries, 40, 300);
    const normDoneWhen = normalizeStrArray(doneWhen, 30, 400);
    const normChecks = normalizeStrArray(checks, 20, 300);

    const defaultAmeCpus = ctx.computeQueue && typeof ctx.computeQueue.defaultCpusFor === 'function'
      ? ctx.computeQueue.defaultCpusFor(machine)
      : 0;
    const workerMeshEnv = {
      AME_PROJECT_ID: proj.id,
      AME_NODE_ID: workerNodeId,
      ...(cleanRole ? { AME_NODE_ROLE: cleanRole } : {}),
      ...(defaultAmeCpus > 0 ? { AME_CPUS: String(defaultAmeCpus) } : {}),
    };

    const cat = fsCatalog ? fsCatalog.get(machine, cwd) : null;
    const isReadOnlyRole = Boolean(roleDef && roleDef.readOnly);
    const isDiscussRole = cleanRole === 'discuss';
    const baseContextLines = [
      `[${isDiscussRole ? 'AmeMesh 人机讨论会话背景' : (isCowork ? 'AmeMesh 轻量协同会话 (Cowork)' : 'AmeMesh 协同任务契约')} | 项目：${proj.name}]`,
      masterNode ? `- ${isCowork ? '发起搭档' : '主控节点'}：${masterNode.alias || masterNode.id} (${masterNode.machine})` : null,
      `- 节点身份标识（调用 mesh_board_post / mesh_send / mesh_run 时务必携带）：projectId="${proj.id}", nodeId="${workerNodeId}", role="${cleanRole}"`,
      `- 工作目录：${cwd}`,
      roleDef && roleDef.body ? `- 角色规范（${roleDef.name}）：\n${roleDef.body}` : null,
      isReadOnlyRole ? '- [只读验收硬约束] 当前角色 readOnly=true：严禁修改、新建或删除任何业务代码与配置文件，仅可读取源码、审阅黑板并运行验证命令。' : null,
      cat && cat.tag ? `- 目录角色标签：${fsCatalog.TAG_LABELS[cat.tag] || cat.tag}` : null,
      cat && cat.userNote ? `- 用户目录备注（请严格遵守）：${cat.userNote}` : null,
      cat && cat.aiNote ? `- AI 历史备注：${cat.aiNote}` : null,
      goal ? `- ${isDiscussRole ? '讨论主题（Topic）' : (isCowork ? '协作目标（Goal）' : '本阶段目标（Goal）')}：${goal}` : null,
      stopCondition ? `- 协作与收尾约定：${stopCondition}` : (isDiscussRole
        ? '- 协作与收尾约定：与用户自由讨论推敲；仅在用户明确要求转达时用 mesh_board_post 发帖 @master，无需调 mesh_report 交卷；讨论结束由用户关窗或输入 /exit 自动归档'
        : (isCowork
          ? '- 协作与收尾约定：平级搭档协作，进展与结论用 mesh_send 或黑板 @ 对方同步（停下未发帖时系统会自动把最后回复单向转交给最后对话的搭档），无需 mesh_report 交卷；被拉起的搭档不要擅自结项，项目是否结束由发起人统一决定'
          : '- 停机与检视边界：完成指定目标时用 mesh_report 交卷，遇到阻塞时发帖说明，然后停下等待主控会话 Review')),
      normBoundaries.length ? `- 允许修改边界（Boundaries，严禁越界修改其他文件）：${normBoundaries.join(', ')}` : null,
      normDoneWhen.length ? `- 验收条件（Done When；交卷时用 mesh_report 的 doneWhenStatus 按顺序逐条写「通过/未通过 + 依据」，少一条会被拒收）：\n${normDoneWhen.map((item, idx) => `  ${idx + 1}. ${String(item).replace(/^\s*\d+[\.\)、]\s*/, '')}`).join('\n')}` : null,
      normChecks.length ? `- 必跑验证命令（Checks）：${normChecks.join(' ; ')}` : null,
      ...meshNodeProtocolLines(isReadOnlyRole, isDiscussRole, isCowork),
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
          ...(cleanBaseRef ? { worktreeBaseRef: cleanBaseRef } : {}),
          worktreeAlias: cleanAlias || workerNodeId,
          ...(autoWorktree ? { worktreeFallback: true } : {}),
        }
      : {};

    const finalizeLaunchedWorker = (nr, launchRes, launchPromptText) => {
      nr.node.launchAt = Date.now();
      nr.node.spawned = true;
      if (masterNode) nr.node.lastSpokeByNodeId = masterNode.id;
      if (launchRes && Number.isInteger(launchRes.launchPid) && launchRes.launchPid > 0) nr.node.launchPid = launchRes.launchPid;
      if (effectiveWorkspaceMode === 'worktree' && launchRes.worktreeFallback) {
        nr.node.workspaceMode = 'inherit';
        nr.node.worktreeBranch = '';
        nr.node.updatedAt = Date.now();
      } else if (effectiveWorkspaceMode === 'worktree' && launchRes.worktreePath) {
        nr.node.cwd = cleanStr(launchRes.worktreePath, 500);
        nr.node.worktreePath = cleanStr(launchRes.worktreePath, 500);
        nr.node.worktreeBranch = cleanStr(launchRes.worktreeBranch || cleanBranch, 120);
        nr.node.worktreeParentRepo = cleanStr(launchRes.worktreeParentRepo || cwd, 500);
        if (launchRes.worktreeBaseBranch) nr.node.worktreeBaseBranch = cleanStr(launchRes.worktreeBaseBranch, 120);
        if (launchRes.worktreeBaseSha) nr.node.worktreeBaseSha = cleanStr(launchRes.worktreeBaseSha, 64);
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
        agent: masterNode ? (masterNode.alias || masterNode.id) : (isCowork ? '发起会话' : '主控会话'),
        nodeId: masterNode ? masterNode.id : null,
        text: `@${nr.node.alias || nr.node.id} ${isCowork ? '协同搭档已就位' : '派活契约已下发'}\n${launchPromptText}`,
        mentions: [nr.node.alias || nr.node.id],
        skipTextMentionParse: true,
      });
      nr.node.lastReadSeq = briefEntry.seq;
      if (masterNode) {
        masterNode.lastPostSeq = briefEntry.seq;
        masterNode.lastReadSeq = Math.max(masterNode.lastReadSeq || 0, briefEntry.seq);
      }
      save();
      const warning = unboundMasterWarning(proj)
        || (!isUiOrigin && fromMachine && !masterNode && !fromSessionId
          ? '未识别到发起会话 ID，本会话未能自动绑入项目；请确认本机桌宠/agent 正常运行，或显式传入 sessionId。'
          : '');
      const wtBaseHint = (nr.node.worktreeBaseBranch || nr.node.worktreeBaseSha)
        ? `（工作树基于 ${nr.node.worktreeBaseBranch || 'HEAD'}${nr.node.worktreeBaseSha ? ' @ ' + nr.node.worktreeBaseSha.slice(0, 7) : ''} 创建）`
        : '';
      return {
        ok: true,
        node: nr.node,
        project: enrichProject(proj),
        ...(warning ? { warning } : {}),
        ...(launchRes.worktreeFallback ? { worktreeFallback: true } : {}),
        ...(nr.node.worktreeBaseBranch ? { worktreeBaseBranch: nr.node.worktreeBaseBranch } : {}),
        ...(nr.node.worktreeBaseSha ? { worktreeBaseSha: nr.node.worktreeBaseSha } : {}),
        msg: (launchRes.msg || '已在目标电脑启动协同会话')
          + (launchRes.worktreeFallback ? '（目标目录非 Git 仓库，已回落共用目录）' : wtBaseHint),
      };
    };

    const targetMach = machines && machines.get(machine);
    if (hasMachineHarnessInventory(targetMach) && !machineHarnesses(machine).length) {
      return { ok: false, msg: `目标电脑「${machine}」未安装任何可用的编码 Agent（Harness），不支持在此机器拉起协同节点（算力/网关机请改用 mesh_run 或 hpc_submit）。` };
    }

    if (effectivePool) {
      // Codex cannot reach an SMB share from its Windows sandbox: skip every Codex candidate of the pool.
      const exclude = [
        ...(uncPath ? codexCandidateKeys(modelRouter.getPools(), effectivePool) : []),
        ...cleanExcludeTools,
      ];
      const failReasons = [];
      let nr = null, lastErr = '', launchPrompt = '', launched = false, aborted = false;

      const allowedOverride = toolInPool ? [cleanTool]
        : Array.isArray(rawParams && rawParams._allowedHarnesses) && rawParams._allowedHarnesses.length
          ? rawParams._allowedHarnesses.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
          : null;

      for (let attempt = 0; attempt < 15; attempt++) {
        const availHarnesses = machineHarnesses(machine);
        let effectiveAvail = availHarnesses.length ? availHarnesses : null;
        if (allowedOverride) {
          if (effectiveAvail) {
            const allowSet = new Set(allowedOverride);
            effectiveAvail = effectiveAvail.filter((h) => allowSet.has(String(h || '').toLowerCase()));
            if (!effectiveAvail.length) {
              lastErr = `目标电脑「${machine}」未安装允许的 Harness（${allowedOverride.join(' / ')}）`;
              aborted = true;
              break;
            }
          } else {
            effectiveAvail = allowedOverride;
          }
        }
        const pick = modelRouter.selectCandidate(effectivePool, {
          exclude,
          activeCounts: activeModelCounts(),
          availableHarnesses: effectiveAvail,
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
            ...(cleanEffort ? { effort: cleanEffort } : {}),
            pinModel: pinModel === true,
            ...(api ? { api } : {}),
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
            edgeType: (isCowork || cleanRole === 'peer' || cleanRole === 'discuss') ? 'cowork' : 'master-worker',
          });
          if (!nr.ok) return nr;
        } else {
          nr.node.tool = attemptTool;
          nr.node.model = attemptModel;
          nr.node.pool = effectivePool;
          nr.node.updatedAt = Date.now();
        }
        nr.node.route = { by: 'pool', pool: effectivePool, ...(toolInPool ? { toolOnly: cleanTool } : {}), ...(cleanExcludeTools.length ? { excludeTools: cleanExcludeTools } : {}),
          picked: `${cand.harness}|${cand.model || ''}`, ranked: pick.ranked || [], skipped: (pick.skipped || []).slice(0, 12), at: Date.now() };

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
          ...(cleanEffort ? { effort: cleanEffort } : {}),
          api: api ? { id: api, local: true } : undefined,
          env: { AME_MEMORY_MODE: cleanMemoryMode, AME_MESH_WORKER: '1' },
          meshEnv: workerMeshEnv,
          ...worktreeLaunchFields,
        });
        if (launchRes && launchRes.ok) {
          launched = true;
          return finalizeLaunchedWorker(nr, launchRes, launchPrompt);
        }

        lastErr = (launchRes && launchRes.msg) || '启动失败';
        failReasons.push(`${cand.harness}|${attemptModel || '默认'}: ${cleanStr(lastErr, 80)}`);
        const failureKind = classifyLaunchFailure(lastErr);
        if (failureKind === 'abort') { aborted = true; break; }
        if (failureKind === 'quota') modelRouter.markCooldown(cand.harness, cand.model || '', lastErr);
        exclude.push(`${cand.harness}|${cand.model || ''}`);
      }

      if (!launched) {
        const rem = (pendingSpawns.get(spKey) || []).filter((x) => x.nodeId !== workerNodeId);
        if (rem.length) pendingSpawns.set(spKey, rem); else pendingSpawns.delete(spKey);
        const detailErr = !aborted && failReasons.length ? `${lastErr}（逐候选失败：${failReasons.slice(0, 6).join('；')}）` : lastErr;
        if (nr && nr.node) { nr.node.reviewStatus = 'blocked'; nr.node.lastAct = '启动失败：' + detailErr; }
        if (aborted) {
          save();
          return { ok: false, exhausted: false, msg: lastErr || '在目标机器启动会话失败', ...(nr && nr.node ? { node: nr.node } : {}), project: enrichProject(proj) };
        }
        await postBoard({
          projectId: proj.id, agent: '模型路由', kind: 'watchdog',
          text: `${masterMention}[模型池耗尽] 为节点 ${cleanAlias || workerNodeId} 选型失败，模型池「${effectivePool}」所有候选均不可用（${cleanStr(detailErr, 220)}）。`,
        });
        save();
        return { ok: false, exhausted: true, msg: detailErr || `模型池「${effectivePool}」内所有候选均不可用`, ...(nr && nr.node ? { node: nr.node } : {}), project: enrichProject(proj) };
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
      // An explicit tool still records a pool (the one passed, else the role's default), so a later quota hit can
      // hand off within it; node.route says the model was the Master's choice, not the pool's
      pool: cleanPool || (roleDef && roleDef.defaultPool) || (cleanRole === 'master' ? 'flagship' : 'fast-coder'),
      model: cleanModel,
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      pinModel: typeof pinModel === 'boolean' ? pinModel : Boolean(hasExplicitTool && cleanModel && !cleanPool),
      ...(api ? { api } : {}),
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
      edgeType: (isCowork || cleanRole === 'peer' || cleanRole === 'discuss') ? 'cowork' : 'master-worker',
    });
    if (!nr.ok) return nr;
    nr.node.route = { by: 'explicit', at: Date.now() };

    const list = pendingSpawns.get(spKey) || [];
    list.push({ projectId: proj.id, nodeId: nr.node.id, t0: Date.now() });
    pendingSpawns.set(spKey, list);

    const launchRes = await sendToAgent(machine, {
      t: 'launch',
      cwd,
      prompt: deliverPromptFor(explicitTool, fullPrompt),
      tool: explicitTool,
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      api: api ? { id: api, local: true } : undefined,
      env: { AME_MEMORY_MODE: cleanMemoryMode, AME_MESH_WORKER: '1' },
      meshEnv: workerMeshEnv,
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

  return { projectModelCounts, getConcurrencyCaps, activeModelCounts, machineHarnesses, spawnWorker };
}

module.exports = { createSwarmSpawn };
