// AmeMesh topology facade: assembles the topology/* layers (T0 relay -> T1 projects -> T2 identity -> T3 views,
// strict DAG, explicit deps) and exposes the original createMeshTopology(ctx) API.
'use strict';
const { createTopologyRelay } = require('./topology/relay');
const { createTopologyProjects } = require('./topology/projects');
const { createTopologyIdentity } = require('./topology/identity');
const { createTopologyViews } = require('./topology/views');

function createMeshTopology(ctx) {
  const { closeNodeForMachine, sendToAgent, fromAgentResult, syncMarksGroup, liveSessionOf } = createTopologyRelay(ctx);
  const { parentOf, getMissionProxies, inferParentProject, enrichProject, listProjects, getProject, normSidFor, saveProject, setProjectStatus, deleteProject, checkWorkspaceAccess, upsertNode, removeNode, addEdge, removeEdge } = createTopologyProjects(ctx, { syncMarksGroup, liveSessionOf });
  const { unboundMasterWarning, findBySession, findProjectNode, bindConflictMessage, ensureMasterSessionBind, resolveCaller } = createTopologyIdentity(ctx, { syncMarksGroup, parentOf, normSidFor, upsertNode });
  const { collectAvailableFolders, scopedViewFor, configureWorkspaces } = createTopologyViews(ctx, { liveSessionOf, parentOf, inferParentProject, enrichProject, saveProject, unboundMasterWarning, bindConflictMessage, ensureMasterSessionBind, resolveCaller });

  return {
    sendToAgent,
    closeNodeForMachine,
    fromAgentResult,
    syncMarksGroup,
    liveSessionOf,
    enrichProject,
    listProjects,
    getProject,
    findBySession,
    findProjectNode,
    ensureMasterSessionBind,
    unboundMasterWarning,
    resolveCaller,
    getMissionProxies,
    collectAvailableFolders,
    scopedViewFor,
    saveProject,
    setProjectStatus,
    inferParentProject,
    deleteProject,
    configureWorkspaces,
    checkWorkspaceAccess,
    upsertNode,
    removeNode,
    addEdge,
    removeEdge,
  };
}

module.exports = { createMeshTopology };
