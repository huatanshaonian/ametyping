// AmeMesh: Cross-machine, cross-agent session communication bus, topology registry, contract gates,
// scoped workspace grants, and 2.5GbE full-size streaming file transfer.
// Persisted in <dataDir>/mesh-projects.json and automatically synchronized with 糖糖看板's session groups (session-marks.js).
'use strict';
const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('./lib/json-store');
const { createWatchdog, loadMeshConfig } = require('./mesh-watchdog');
const { createBoard } = require('./mesh-board');
const { createFederation } = require('./mesh/federation');
const { repairProject } = require('./mesh-repair');
const { createRoleStore } = require('./mesh-roles');
const { createModelRouter } = require('./mesh-model-router');
const { createModelCatalog, classifyNewModels } = require('./mesh-model-catalog');
const { createMeshTimers } = require('./mesh-timers');
const { idGen, isSubPath, formatEnvelope } = require('./mesh/helpers');
const { createMeshStores } = require('./mesh/stores');
const { createMeshHpc } = require('./mesh/hpc');
const { createHpcAlerts } = require('./mesh/hpc-alerts');
const { createHpcIdleWatch } = require('./mesh/hpc-idle');
const { createHpcQueueStallWatch } = require('./mesh/hpc-queue-stall');
const { createBgRuns } = require('./mesh/bg-runs');
const { createMeshTopology } = require('./mesh/topology');
const { createMeshTransfer } = require('./mesh/transfer');
const { createMeshSwarm } = require('./mesh/swarm');
const { createMeshRoutes } = require('./mesh/routes');
const { createLastReply } = require('./mesh/last-reply');
const { createSwarmCloseWindow } = require('./mesh/swarm/close-window');
const { releaseHeldForProjects } = require('./mesh/held-events');

function createMesh({
  dataDir,
  machines,
  store,
  marks,
  fsCatalog,
  getMagpie = () => null,
  getEgress = () => null,
  getVault = () => null, // NAS knowledge vault (handoff briefs read the predecessor's native transcript)
  vaultRush = null, // async (machine, sessions) => [{key,session,size}] | null: agent rescans now and uploads those first
  getTodos = () => [],
  getEmbed = () => null, // managed embedding service (embed/index.js openManaged); lanes use .client for similar-name checks
  dispatchControl = null, // async (machineName, payload) => { ok, msg }
  onChange = () => {},
  audit = () => {},
  notify = null,
  onProjectArchived = null,
}) {
  const file = path.join(dataDir, 'mesh-projects.json');
  const roleStore = createRoleStore({ dataDir });
  const knownRoles = () => {
    try {
      return roleStore.list().map((r) => r.name);
    } catch {
      return [];
    }
  };

  let data = { projects: [] };
  const raw = readJsonSafe(file);
  if (raw && Array.isArray(raw.projects)) data = raw;
  // Idempotent load-time repair (role/alias swaps, non-master 'master-worker' edges); persist only when changed
  {
    let repaired = false;
    const roles = knownRoles();
    for (const proj of data.projects) {
      try {
        if (repairProject(proj, { knownRoles: roles }).changed) repaired = true;
      } catch {}
    }
    if (repaired) {
      try {
        writeJsonAtomic(file, data, { mode: 0o600, mkdirMode: 0o700 });
      } catch {}
    }
  }

  const pendingSpawns = new Map(); // "machine|cwd" -> [{ projectId, nodeId, t0 }]

  function save() {
    try {
      writeJsonAtomic(file, data, { mode: 0o600, mkdirMode: 0o700 });
    } catch {}
    onChange();
  }

  function recordEvent(proj, evt) {
    if (!proj) return null;
    proj.events = proj.events || [];
    const fullEvt = {
      id: evt.id || idGen('evt'),
      projectId: proj.id,
      ts: evt.ts || Date.now(),
      source: evt.source || 'watchdog',
      kind: evt.kind || '',
      machine: evt.machine || '',
      nodeId: evt.nodeId || null,
      summary: evt.summary || '',
      payload: evt.payload || {},
    };
    proj.events.push(fullEvt);
    if (proj.events.length > 200) {
      proj.events = proj.events.slice(-200);
    }
    save();
    return fullEvt;
  }

  const ctx = {
    dataDir,
    file,
    data,
    machines,
    store,
    marks,
    fsCatalog,
    getMagpie,
    getEgress,
    getVault,
    vaultRush,
    getTodos,
    getEmbed,
    dispatchControl,
    onChange,
    audit,
    notify,
    onProjectArchived,
    pendingSpawns,
    watchdog: null,
    save,
    recordEvent,
    roleStore,
    knownRoles,
    board: null,
    modelRouter: null,
  };

  // Board resolves @mentions to node ids (`targets`) against the project's current nodes (alias / live label / id / role)
  ctx.board = createBoard({
    dataDir,
    getNodes: (projectId) => {
      const proj = ctx.data.projects.find((x) => x.id === projectId);
      if (!proj) return [];
      const nodes = (proj.nodes || []).map((n) => {
        const live = ctx.liveSessionOf(n.machine, n.sessionId);
        return { id: n.id, alias: n.alias || '', role: n.role || '', label: (live && live.label) || '' };
      });
      const used = new Set(nodes.flatMap((n) => [n.id, n.alias, n.label, n.role]).filter(Boolean).map((s) => s.toLowerCase()));
      const proxies = ctx.getMissionProxies ? ctx.getMissionProxies(proj) : [];
      const proxyIds = new Set(proxies.map((p) => p.id.toLowerCase()));
      for (const node of nodes) {
        for (const key of ['alias', 'label', 'role']) {
          if (node[key] && proxyIds.has(node[key].toLowerCase())) node[key] = '';
        }
      }
      used.add('master');
      for (const p of proxies) used.add(p.id.toLowerCase());
      for (const p of proxies) {
        const alias = p.alias && !used.has(p.alias.toLowerCase()) ? p.alias : '';
        nodes.push({ id: p.id, alias, role: p.role });
        used.add(p.id.toLowerCase());
        if (alias) used.add(alias.toLowerCase());
      }
      return nodes;
    },
  });

  Object.assign(ctx, createMeshStores(ctx));

  ctx.modelRouter = createModelRouter({
    dataDir,
    getMagpie,
    getLocalQuotas: () => ctx.listLocalQuotas(),
    getExpiringHarnesses: () => {
      const cfg = ctx.watchdog ? ctx.watchdog.getConfig() : {};
      return Array.isArray(cfg.expiringFirstHarnesses) ? cfg.expiringFirstHarnesses : ['codex', 'agy', 'claude'];
    },
    onResetCardNeeded: ({ harness, count, hoursLeft, reason }) => {
      const leftLabel = hoursLeft >= 24 ? `${(hoursLeft / 24).toFixed(1)} 天` : `${Math.max(1, Math.round(hoursLeft))} 小时`;
      if (typeof notify === 'function') {
        notify({
          title: `重置卡提醒 · ${harness} 额度告急`,
          body: `${harness} 触发 ${reason}，你还有 ${count} 张重置卡将在 ${leftLabel}后过期，可立刻在 ${harness} 终端输入 /usage 兑卡，兑完后点「已兑卡」立即恢复优先调度。`,
          tag: `reset-card-${harness}`,
          url: '/#ai?tab=quota',
        });
      }
    },
  });

  ctx.hpcAlerts = createHpcAlerts(ctx);
  ctx.hpcIdle = createHpcIdleWatch(ctx);
  ctx.hpcQueueStall = createHpcQueueStallWatch(ctx);
  ctx.bgRuns = createBgRuns(ctx);
  Object.assign(ctx, createMeshHpc(ctx));
  Object.assign(ctx, createMeshTopology(ctx));
  ctx.federation = createFederation(ctx);
  Object.assign(ctx, createMeshTransfer(ctx));
  Object.assign(ctx, createMeshSwarm(ctx));
  const lastReply = createLastReply(ctx);
  const { closeNodeWindow } = createSwarmCloseWindow(ctx);

  ctx.watchdog = createWatchdog({
    dataDir,
    getProjects: () => ctx.data.projects,
    getMachines: () => (machines || new Map()),
    liveSessionOf: ctx.liveSessionOf,
    hasPendingJobs: (proj, node) => {
      if (ctx.bgRuns && ctx.bgRuns.hasPending(proj, node)) return true;
      const q = ctx.computeQueue;
      if (!q || typeof q.list !== 'function') return false;
      const jobs = (q.list({}).jobs || []);
      // node null: any job of the project (W8)
      return jobs.some((j) => j && j.projectId === proj.id && (!node || j.nodeId === node.id) && (j.status === 'running' || j.status === 'queued'));
    },
    deliverToNode: ctx.deliverToNode,
    sendToAgent: ctx.sendToAgent,
    recordEvent: (p, e) => ctx.recordEvent(p, e),
    notify: typeof notify === 'function' ? notify : async () => ({ sent: 0 }),
    save: ctx.save,
    postBoard: (d) => ctx.postBoard(d),
    checkQuota: (node) => (ctx.modelRouter && typeof ctx.modelRouter.evaluateToolQuota === 'function'
      ? ctx.modelRouter.evaluateToolQuota(node.tool || 'claude', node.model || '')
      : null),
    onQuotaExhausted: (proj, node, reason) => ctx.handleQuotaExhausted(proj, node, reason),
    onSpawnTimeout: (proj, node, ageMs) => ctx.handleSpawnTimeout(proj, node, ageMs),
    onResumeNode: (proj, node) => ctx.resumeNodeTerminal(proj.id, node.id),
    onCloseNodeWindow: (node) => closeNodeWindow(node),
    onIdleReply: (proj, node, opts) => lastReply.forwardLastReply(proj, node, opts),
    onL3Idle: (proj, masterNode) => ctx.handleL3Idle(proj, masterNode),
    onProjectResumed: () => releaseHeldForProjects(ctx),
    getBgRunInfo: (proj, node) => (ctx.bgRuns && typeof ctx.bgRuns.latestForNode === 'function' ? ctx.bgRuns.latestForNode(proj, node) : null),
  });
  ctx.watchdog.start(15000);

  // Pools follow new releases of the series they use; unseen series are asked about (mesh-model-catalog.js).
  ctx.modelCatalog = createModelCatalog({ dataDir, getModelRouter: () => ctx.modelRouter, getMagpie, getWatchdog: () => ctx.watchdog,
    notify: typeof notify === 'function' ? (msg) => notify(msg) : null, log: console.log,
    classify: (items, pools) => { // null (ask without a suggestion) when Magpie is not configured
      const mp = typeof getMagpie === 'function' ? getMagpie() : null;
      return mp && typeof mp.run === 'function' ? classifyNewModels(items, pools, (o) => mp.run(o)) : null;
    } });
  const catalogTick = () => { try { ctx.modelCatalog.reconcile(); } catch (e) { console.error('模型池自动升级失败：' + e.message); } };
  const catalogTimer = setInterval(catalogTick, 30 * 60e3);
  if (catalogTimer.unref) catalogTimer.unref();

  // Sanctioned "wake me in N minutes" (mesh_trigger action=timer, or a pure sleep converted by the wake-guard hook).
  ctx.meshTimers = createMeshTimers(ctx);
  const timerTimer = setInterval(() => { ctx.meshTimers.tick().catch((e) => console.error('定时唤醒失败：' + e.message)); }, 15000);
  if (timerTimer.unref) timerTimer.unref();
  const alertTimer = setInterval(() => {
    ctx.hpcAlerts.tick().catch((e) => console.error('HPC 告警检查失败：' + e.message));
    ctx.hpcIdle.tick().catch((e) => console.error('HPC 空跑检查失败：' + e.message));
    ctx.hpcQueueStall.tick().catch((e) => console.error('HPC 排队阻塞检查失败：' + e.message));
  }, 30000);
  alertTimer.unref();

  Object.assign(ctx, createMeshRoutes(ctx));

  return {
    listProjects: ctx.listProjects,
    getProject: ctx.getProject,
    findBySession: ctx.findBySession,
    scopedViewFor: ctx.scopedViewFor,
    saveProject: ctx.saveProject,
    setProjectStatus: ctx.setProjectStatus,
    deleteProject: ctx.deleteProject,
    upsertNode: ctx.upsertNode,
    removeNode: ctx.removeNode,
    addEdge: ctx.addEdge,
    removeEdge: ctx.removeEdge,
    spawnWorker: ctx.spawnWorker,
    reviewNode: ctx.reviewNode,
    sendMessage: ctx.sendMessage,
    reportResult: ctx.reportResult,
    postBoard: ctx.postBoard,
    readBoard: ctx.readBoard,
    manageTask: ctx.manageTask,
    manageDecision: ctx.manageDecision,
    manageTrack: ctx.manageTrack,
    manageChannel: ctx.manageChannel,
    checkNodeWorktree: ctx.checkNodeWorktree,
    removeNodeWorktree: ctx.removeNodeWorktree,
    board: ctx.board,
    requestTransfer: ctx.requestTransfer,
    confirmTransfer: ctx.confirmTransfer,
    flushInbox: ctx.flushInbox,
    resumeNodeTerminal: ctx.resumeNodeTerminal,
    configureWorkspaces: ctx.configureWorkspaces,
    checkWorkspaceAccess: ctx.checkWorkspaceAccess,
    onMachineState: ctx.onMachineState,
    onSessionMeta: ctx.onSessionMeta,
    onCliUpdate: ctx.onCliUpdate,
    listCliUpdates: ctx.listCliUpdates,
    clearCliUpdate: ctx.clearCliUpdate,
    onLocalQuota: ctx.onLocalQuota,
    onModelCatalog: (machine, d) => ctx.modelCatalog.onAgentCatalog(machine, d),
    modelCatalog: ctx.modelCatalog,
    meshTimers: ctx.meshTimers,
    listLocalQuotas: ctx.listLocalQuotas,
    onColabStatus: ctx.onColabStatus,
    onSugonStatus: ctx.onSugonStatus,
    onSugonAlert: ctx.onSugonAlert,
    onSugonQueryRes: ctx.onSugonQueryRes,
    querySugon: ctx.querySugon,
    machinesSummary: ctx.machinesSummary,
    onComputeDone: ctx.onComputeDone,
    fromAgentResult: ctx.fromAgentResult,
    fromAgentRpc: ctx.fromAgentRpc,
    fromAgentFs: ctx.fromAgentFs,
    fromAgentBinary: ctx.fromAgentBinary,
    fromAgentP2P: ctx.fromAgentP2P,
    handle: ctx.handle,
    upsertTrigger: ctx.upsertTrigger,
    removeTrigger: ctx.removeTrigger,
    syncAgentTriggers: ctx.syncAgentTriggers,
    emitEvent: ctx.emitEvent,
    recordEvent: ctx.recordEvent,
    watchdog: ctx.watchdog,
    roleStore: ctx.roleStore,
    modelRouter: ctx.modelRouter,
    computeQueue: ctx.computeQueue,
    colabHolds: ctx.colabHolds,
    hpcIdle: ctx.hpcIdle,
    keepAliveJob: (jobId, by) => ctx.hpcIdle.keepAlive(jobId, by),
    listSkills: ctx.listSkills,
    skillPackages: ctx.skillPackages,
  };
}

module.exports = { createMesh, isSubPath, formatEnvelope, createWatchdog, loadMeshConfig };
