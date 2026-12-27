// AmeMesh Swarm node worktree inspection and cleanup helpers.
'use strict';

function createSwarmWorktree(ctx) {
  const { sendToAgent, findProjectNode } = ctx;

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

  return { checkNodeWorktree, removeNodeWorktree };
}

module.exports = { createSwarmWorktree };
