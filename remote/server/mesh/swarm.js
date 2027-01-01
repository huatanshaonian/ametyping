// AmeMesh Swarm coordination facade: assembles the swarm/* sub-modules (strict DAG, explicit deps)
// and exposes the original createMeshSwarm(ctx) API.
'use strict';
const { createSwarmDelivery } = require('./swarm/delivery');
const { createSwarmBoard } = require('./swarm/board');
const { createSwarmSpawn } = require('./swarm/spawn');
const { createSwarmRecovery } = require('./swarm/recovery');
const { createSwarmTasks } = require('./swarm/tasks');
const { createSwarmDecisions } = require('./swarm/decisions');
const { createSwarmReview } = require('./swarm/review');
const { createSwarmEvents } = require('./swarm/events');
const { createSwarmCloseWindow } = require('./swarm/close-window');
const { createSwarmWorktree } = require('./swarm/worktree');
const { createSwarmLanes } = require('./swarm/lanes');

function createMeshSwarm(ctx) {
  const { closeNodeWindow } = createSwarmCloseWindow(ctx);
  const { checkNodeWorktree, removeNodeWorktree } = createSwarmWorktree(ctx);
  const { manageLane, attachLane, laneOfEntry } = createSwarmLanes(ctx);
  const { resumingNodes, inFlightDeliveries, deliverToNode, flushInbox, resumeNodeTerminal } = createSwarmDelivery(ctx);
  const { boardProxies, parentAccess, collectPeerBoundaries, postBoard, readBoard, manageChannel } = createSwarmBoard(ctx, { deliverToNode, laneOfEntry });
  const { projectModelCounts, getConcurrencyCaps, activeModelCounts, machineHarnesses, spawnWorker: spawnRaw } = createSwarmSpawn(ctx, { postBoard });
  const spawnWorker = async (params = {}) => attachLane(params, await spawnRaw(params));
  const { handoffNode, handleQuotaExhausted, handleSpawnTimeout, handleL3Idle } = createSwarmRecovery(ctx, { postBoard, projectModelCounts, getConcurrencyCaps, activeModelCounts, machineHarnesses, closeNodeWindow });
  const { manageTrack, manageTask: manageTaskRaw } = createSwarmTasks(ctx, { boardProxies, postBoard });
  const manageTask = async (d = {}) => (/^lane_/.test(String(d.action || '')) ? manageLane(d) : manageTaskRaw(d));
  const { manageDecision } = createSwarmDecisions(ctx, { postBoard });
  const { reviewNode, sendMessage, reportResult } = createSwarmReview(ctx, { deliverToNode, resumeNodeTerminal, boardProxies, parentAccess, collectPeerBoundaries, postBoard, handoffNode, closeNodeWindow });
  const { onMachineState, onSessionMeta, syncAgentTriggers, upsertTrigger, removeTrigger, emitEvent } = createSwarmEvents(ctx, { resumingNodes, inFlightDeliveries, deliverToNode });

  return {
    deliverToNode,
    handleQuotaExhausted,
    handleSpawnTimeout,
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
