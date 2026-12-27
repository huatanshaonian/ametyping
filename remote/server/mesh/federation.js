'use strict';

const { cleanStr } = require('./helpers');
const { resolveSubMasterHarnesses } = require('../mesh-model-router');

function activeFederationNodes(projects, parent) {
  if (!parent || parent.independentMissions) return [];
  return projects.filter((p) => p.parentId === parent.id && p.status !== 'completed')
    .flatMap((p) => (p.nodes || []).filter((n) => n && !n.archived));
}

function archiveGate(node, live, forceClose) {
  if (forceClose !== true && live && live.online && ['thinking', 'working', 'reading', 'message'].includes(live.state)) {
    return { ok: false, activeSession: true, liveState: live.state, lastAct: live.lastAct || '', msg: '节点仍在运行，未关闭终端' };
  }
  return null;
}

const STRICT_MASTER_HINT = '本局已开启「主控禁动手」物理围栏：仅允许读写 .md 文档、任意 git 操作、只读查看、ame-mesh 调度与 hpc 只读查询；修改非 .md 文件、执行测试/脚本命令、调用 hpc_submit/cancel/prioritize 会被 Hook 硬拦截，请通过 mesh_spawn 派给专职 Worker。';

function isStrictMasterEnabled(proj) {
  if (!proj) return false;
  if (typeof proj.strictMaster === 'boolean') return proj.strictMaster;
  return Boolean(proj.parentId);
}

function createFederation(ctx) {
  function syncMasterGuard(targetMachine = '') {
    if (!ctx.machines || typeof ctx.machines.entries !== 'function') return;
    const targets = targetMachine
      ? [[targetMachine, ctx.machines.get(targetMachine)]]
      : [...ctx.machines.entries()];
    for (const [mName, m] of targets) {
      if (!m || !m.ws || m.ws.readyState !== 1) continue;
      const rules = [];
      for (const p of (ctx.data && ctx.data.projects) || []) {
        if (!p || p.status === 'completed' || !isStrictMasterEnabled(p)) continue;
        for (const n of p.nodes || []) {
          if (!n || n.archived || n.role !== 'master' || !n.sessionId || n.machine !== mName) continue;
          rules.push({
            sessionId: n.sessionId,
            projectId: p.id,
            projectName: p.name || p.id,
            nodeId: n.id,
            strictMaster: true,
          });
        }
      }
      try { m.ws.send(JSON.stringify({ t: 'mesh-master-guard', rules })); } catch {}
    }
  }

  async function spawnMission(raw, resolved) {
    const parent = resolved.project;
    if (!parent || parent.parentId || resolved.isCrossProject || !resolved.node || resolved.node.role !== 'master') {
      return { ok: false, msg: '仅顶层父课题 Master 可创建子局' };
    }
    const task = raw.parentTaskId ? (parent.tasks || []).find((t) => t.id === raw.parentTaskId) : null;
    if (raw.parentTaskId && !task) return { ok: false, msg: '找不到父课题任务' };
    if (!cleanStr(raw.missionName, 60)) return { ok: false, msg: '子局名称不能为空' };
    const workspaces = Array.isArray(raw.missionWorkspaces) ? raw.missionWorkspaces : [];
    for (const w of workspaces) {
      if (!w || !w.machine || !w.path) return { ok: false, msg: '子局工作区不完整' };
    }
    if (workspaces.length) {
      // Child mission configured its own independent fence: validate Sub-Master cwd against child's own fence.
      const access = ctx.checkWorkspaceAccess({ name: cleanStr(raw.missionName, 60), mode: 'team', workspaces }, raw.machine, raw.cwd, true);
      if (!access.ok) return access;
    } else {
      // No missionWorkspaces provided: child inherits parent's fence.
      const access = ctx.checkWorkspaceAccess(parent, raw.machine, raw.cwd, true);
      if (!access.ok) return access;
    }
    const allowedSubMasters = resolveSubMasterHarnesses(ctx.watchdog ? ctx.watchdog.getConfig() : {});
    const reqTool = cleanStr(raw.tool, 40).toLowerCase();
    if (allowedSubMasters.length > 0 && reqTool && !allowedSubMasters.includes(reqTool)) {
      return {
        ok: false,
        msg: `当前配置限定 Sub-Master 仅允许使用 ${allowedSubMasters.join(' / ')}（可在「AI 与额度 › 模型路由与能力池」调整），不允许指定 tool="${reqTool}"`,
      };
    }
    const created = ctx.saveProject({ name: raw.missionName, parentId: parent.id, mentionAlias: raw.mentionAlias,
      ...(workspaces.length ? { workspaces } : {}) });
    if (!created.ok) return created;
    const child = ctx.data.projects.find((p) => p.id === created.project.id);
    const { asMission, missionName, mentionAlias, missionWorkspaces, parentTaskId, fromNodeId, fromMachine, fromSessionId,
      sessionId, nodeId, callerCwd, projectName, ...rest } = raw;
    const guardLine = isStrictMasterEnabled(child) ? `\n${STRICT_MASTER_HINT}` : '';
    const prompt = (parent.independentMissions
      ? `${raw.prompt || ''}\n本子局归属大课题「${parent.name}」（当前为独立模式，主项目 Master 仅作讨论）：所有会话请在本子局内部闭环运行，看门狗仅向你（本局 Sub-Master）汇报，无需上报父课题。`
      : `${raw.prompt || ''}\n默认归属本子局；访问父黑板须显式 projectId="parent"，阶段上报用 mesh_report(toParent=true)。共享仓库使用分支或 worktree，父层串行合入。`) + guardLine;
    let launched;
    try {
      launched = await ctx.spawnWorker({
        ...rest,
        projectId: child.id,
        role: 'master',
        prompt,
        ...(allowedSubMasters.length ? { _allowedHarnesses: allowedSubMasters } : {}),
      });
    } catch (e) {
      launched = { ok: false, msg: `拉起 Sub-Master 失败：${(e && e.message) || e}` };
    }
    if (!launched || !launched.ok) {
      // Roll back the empty mission shell. The parent task is bound only after a successful launch, so it keeps its state.
      ctx.deleteProject(child.id);
      return { ...(launched || {}), ok: false, missionId: '', rolledBack: true };
    }
    if (task) {
      task.missionId = child.id;
      task.status = 'in_progress';
      task.updatedAt = Date.now();
      ctx.save();
    }
    return { ...launched, missionId: child.id, parentTaskId: task ? task.id : '' };
  }

  function onCompleted(child, summary) {
    const parent = child.parentId && ctx.data.projects.find((p) => p.id === child.parentId);
    if (!parent) return;
    const artifacts = (child.nodes || []).flatMap((n) => n.artifacts || []).slice(0, 20);
    for (const task of parent.tasks || []) {
      if (task.missionId !== child.id) continue;
      task.completedSummary = summary;
      task.artifacts = artifacts;
      const status = (parent.autoAcceptMission === true || parent.independentMissions === true) ? 'done' : 'review';
      Promise.resolve(ctx.manageTask({ projectId: parent.id, action: 'update', taskId: task.id, status, artifacts })).catch(() => {});
    }
  }

  function onTaskUpdate(parent, task, prevStatus, d) {
    if (typeof d.missionId === 'string') task.missionId = cleanStr(d.missionId, 60);
    if (typeof d.rejectNote === 'string') task.rejectNote = cleanStr(d.rejectNote, 2000);
    if (prevStatus !== 'review' || task.status !== 'in_progress' || !task.missionId) return;
    const child = ctx.data.projects.find((p) => p.id === task.missionId && p.parentId === parent.id);
    if (!child) return;
    const reason = cleanStr(d.rejectNote || d.desc || '', 1000);
    task.rejectNote = reason;
    if (child.status === 'completed') ctx.setProjectStatus(child.id, 'active', { reason, by: 'master' });
    Promise.resolve(ctx.postBoard({ projectId: parent.id, kind: 'task', text: `@${child.id} 任务 [${task.id}] 已打回返工：${reason}` })).catch(() => {});
  }

  function onAdopted(child, { prevParentId = '', fromIndependentMode = false } = {}) {
    const parent = child && child.parentId && ctx.data.projects.find((p) => p.id === child.parentId);
    if (!parent) return { linkedTaskId: '', taskCreated: false, notifiedMaster: false, independentMode: false };

    const subMaster = (child.nodes || []).find((n) => n && !n.archived && n.role === 'master') || null;
    if (parent.independentMissions) {
      let notifiedMaster = false;
      if (subMaster && typeof ctx.postBoard === 'function') {
        const notice = [
          `[系统通知 · 已归入父课题（独立模式）] 本项目「${child.name}」(${child.id}) 已挂靠到大课题「${parent.name}」(${parent.id}) 下（共享记忆归口与继承围栏）。`,
          '父课题当前处于「独立模式」（主项目主控仅作讨论，不作统筹）：',
          '- 所有会话请继续在本子局内部闭环运行；',
          '- 看门狗仅向你（本子局 Sub-Master）汇报，不会上浮唤醒主项目主控；',
          '- 无需调用 mesh_report(toParent=true) 或写入父课题黑板。',
          ...(isStrictMasterEnabled(child) ? [`- ${STRICT_MASTER_HINT}`] : []),
        ].join('\n');
        Promise.resolve(ctx.postBoard({
          projectId: child.id,
          agent: '系统',
          kind: 'system',
          text: notice,
          mentions: [subMaster.id],
          skipTextMentionParse: true,
          skipWake: child.status === 'completed',
        }, { targetOnlyId: subMaster.id })).catch(() => {});
        notifiedMaster = true;
      }
      if (typeof ctx.postBoard === 'function') {
        Promise.resolve(ctx.postBoard({
          projectId: parent.id,
          agent: '系统',
          kind: 'system',
          text: `已按「独立模式」归入子协作局「${child.name}」(${child.id})：子局会话内部独立运行，看门狗仅向该局 Sub-Master 汇报。`,
          skipTextMentionParse: true,
          skipWake: true,
        })).catch(() => {});
      }
      return { linkedTaskId: '', taskCreated: false, notifiedMaster, independentMode: true };
    }

    // 1. Ensure a linked parent task exists (idempotent on re-adopt).
    let linkedTask = (parent.tasks || []).find((t) => t && t.missionId === child.id) || null;
    let taskCreated = false;
    if (!linkedTask && typeof ctx.manageTask === 'function') {
      const isDone = child.status === 'completed';
      const status = isDone ? (parent.autoAcceptMission === true ? 'done' : 'review') : 'in_progress';
      const artifacts = isDone ? (child.nodes || []).flatMap((n) => n.artifacts || []).slice(0, 20) : [];
      const desc = child.desc
        ? `由已启动项目「${child.name}」(${child.id}) 挂靠纳入统一管理：${child.desc}`
        : `由已启动项目「${child.name}」(${child.id}) 挂靠纳入统一管理`;
      Promise.resolve(ctx.manageTask({
        projectId: parent.id,
        action: 'add',
        title: child.name || child.id,
        desc,
        status,
        missionId: child.id,
        artifacts,
      })).catch(() => {});
      linkedTask = (parent.tasks || []).find((t) => t && t.missionId === child.id) || null;
      taskCreated = Boolean(linkedTask);
    }
    const linkedTaskId = linkedTask ? linkedTask.id : '';

    // 2. Notify the existing Sub-Master in the child project about its new parent & federation rules.
    let notifiedMaster = false;
    if (subMaster && typeof ctx.postBoard === 'function') {
      const taskHint = linkedTaskId ? `（已自动关联父任务 ${linkedTaskId}）` : '';
      const switchHint = fromIndependentMode
        ? '（父课题已退出独立模式、转入统一统筹）'
        : (prevParentId && prevParentId !== parent.id ? '（原父课题归属已变更）' : '');
      const notice = [
        `[系统通知 · 已纳入父课题统一管理] 本项目「${child.name}」(${child.id}) 已挂靠为父课题「${parent.name}」(${parent.id}) 的子协作局${taskHint}${switchHint}。`,
        '你现在同时作为本子局的 Sub-Master：',
        '- 默认仍归属本子局推进既有工作；',
        '- 访问或发帖到父课题黑板须显式传 projectId="parent"；',
        '- 阶段进展或结项汇总请用 mesh_report(toParent=true) 上报父课题；',
        '- 共享仓库请使用分支或 worktree，由父层串行合入。',
        ...(isStrictMasterEnabled(child) ? [`- ${STRICT_MASTER_HINT}`] : []),
      ].join('\n');
      Promise.resolve(ctx.postBoard({
        projectId: child.id,
        agent: '系统',
        kind: 'system',
        text: notice,
        mentions: [subMaster.id],
        skipTextMentionParse: true,
        skipWake: child.status === 'completed',
      }, { targetOnlyId: subMaster.id })).catch(() => {});
      notifiedMaster = true;
    }

    // 3. Leave a non-intrusive audit note on the parent board so the parent Master sees the adoption.
    if (typeof ctx.postBoard === 'function') {
      const parentNote = `已纳管已有项目「${child.name}」(${child.id}) 为子协作局${linkedTaskId ? `，自动关联任务 ${linkedTaskId}` : ''}${subMaster ? `，已通知其主控 ${subMaster.alias || subMaster.id}` : ''}。`;
      Promise.resolve(ctx.postBoard({
        projectId: parent.id,
        agent: '系统',
        kind: 'system',
        text: parentNote,
        skipTextMentionParse: true,
        skipWake: true,
      })).catch(() => {});
    }

    return { linkedTaskId, taskCreated, notifiedMaster, independentMode: false };
  }

  function onIndependentModeChanged(parent, { independent } = {}) {
    if (!parent || parent.parentId) return;
    const children = ctx.data.projects.filter((p) => p && p.parentId === parent.id);
    if (!independent) {
      // Transition from discussion/independent mode -> unified federation: link tasks & notify Sub-Masters.
      for (const child of children) {
        onAdopted(child, { fromIndependentMode: true });
      }
      return;
    }
    // Transition into independent mode: leave a quiet note on each active child board without interrupting turns.
    if (typeof ctx.postBoard === 'function') {
      for (const child of children) {
        if (child.status === 'completed') continue;
        Promise.resolve(ctx.postBoard({
          projectId: child.id,
          agent: '系统',
          kind: 'system',
          text: `[系统通知 · 独立模式已开启] 父课题「${parent.name}」已切换为独立模式（主项目主控仅作讨论）：本子局所有会话请保持在内部闭环运行，看门狗仅向本局 Sub-Master 汇报，无需上报父课题。`,
          skipTextMentionParse: true,
          skipWake: true,
        })).catch(() => {});
      }
    }
  }

  return { spawnMission, onCompleted, onTaskUpdate, onAdopted, onIndependentModeChanged, syncMasterGuard };
}

module.exports = { createFederation, activeFederationNodes, archiveGate };
