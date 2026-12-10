'use strict';

const { cleanStr } = require('./helpers');
const { resolveSubMasterHarnesses } = require('../mesh-model-router');

function activeFederationNodes(projects, parent) {
  return projects.filter((p) => p.parentId === parent.id && p.status !== 'completed')
    .flatMap((p) => (p.nodes || []).filter((n) => n && !n.archived));
}

function archiveGate(node, live, forceClose) {
  if (forceClose !== true && live && live.online && ['thinking', 'working', 'reading', 'message'].includes(live.state)) {
    return { ok: false, activeSession: true, liveState: live.state, lastAct: live.lastAct || '', msg: '节点仍在运行，未关闭终端' };
  }
  return null;
}

function createFederation(ctx) {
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
      const access = ctx.checkWorkspaceAccess(parent, w.machine, w.path, w.mode !== 'ro');
      if (!access.ok) return access;
    }
    const access = ctx.checkWorkspaceAccess(parent, raw.machine, raw.cwd, true);
    if (!access.ok) return access;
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
    const prompt = `${raw.prompt || ''}\n默认归属本子局；访问父黑板须显式 projectId="parent"，阶段上报用 mesh_report(toParent=true)。共享仓库使用分支或 worktree，父层串行合入。`;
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
      const status = parent.autoAcceptMission === true ? 'done' : 'review';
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

  function onAdopted(child, { prevParentId = '' } = {}) {
    const parent = child && child.parentId && ctx.data.projects.find((p) => p.id === child.parentId);
    if (!parent) return { linkedTaskId: '', taskCreated: false, notifiedMaster: false };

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
    const subMaster = (child.nodes || []).find((n) => n && !n.archived && n.role === 'master') || null;
    let notifiedMaster = false;
    if (subMaster && typeof ctx.postBoard === 'function') {
      const taskHint = linkedTaskId ? `（已自动关联父任务 ${linkedTaskId}）` : '';
      const switchHint = prevParentId && prevParentId !== parent.id ? '（原父课题归属已变更）' : '';
      const notice = [
        `[系统通知 · 已纳入父课题统一管理] 本项目「${child.name}」(${child.id}) 已挂靠为父课题「${parent.name}」(${parent.id}) 的子协作局${taskHint}${switchHint}。`,
        '你现在同时作为本子局的 Sub-Master：',
        '- 默认仍归属本子局推进既有工作；',
        '- 访问或发帖到父课题黑板须显式传 projectId="parent"；',
        '- 阶段进展或结项汇总请用 mesh_report(toParent=true) 上报父课题；',
        '- 共享仓库请使用分支或 worktree，由父层串行合入。',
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

    return { linkedTaskId, taskCreated, notifiedMaster };
  }

  return { spawnMission, onCompleted, onTaskUpdate, onAdopted };
}

module.exports = { createFederation, activeFederationNodes, archiveGate };
