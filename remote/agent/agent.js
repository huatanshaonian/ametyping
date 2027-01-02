#!/usr/bin/env node
// Ame dashboard agent -- runs on each machine next to Claude Code / Codex / OpenCode / Antigravity / Kiro.
// Orchestrates session scanning, pet control forwarding, fleet updates, compute dispatch, and the local AmeMesh bridge.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const commands = require('./commands');
const { createFiles } = require('./files');
const { createProfiles } = require('./claude-profiles');
const { createFsServe } = require('./fs-serve');
const { decodeFsFrame, listLocalLanIps } = require('./fs-wire');
const { createLanP2P } = require('./lan-p2p');
const { createNativeArchive } = require('./native-archive');
const { createModelCatalog } = require('./model-catalog');
const { createMemorySync } = require('./memory-sync');
const { createAgentMemoryVerifier } = require('./memory-verify');
const { createOpenCodeExport } = require('./opencode-export');
const { createArtifacts } = require('./artifacts');
const { createFleet } = require('./fleet');
const { createAgentConfig, KEYED } = require('./agent-config');
const { createHarness } = require('./harness');
const { createCollector, stateSignature } = require('./infra-probe');
const { createQuotaNotices } = require('./quota-notices');
const { createSessionScanner } = require('./session-scanner');
const { createPetClient } = require('./pet-client');
const { createComputeDispatcher } = require('./compute-dispatcher');
const { createMeshBridge } = require('./mesh-bridge');
const { writeMasterGuardRules } = require('./master-guard');
const { closeNodeTerminal, collectGitAudit } = require('./worktree');
const { createGitBaselines } = require('./git-baselines');

const CFG = process.env.AME_AGENT_CONFIG || path.join(__dirname, 'agent.json');
let cfg;
try { cfg = JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch {
  console.error(`读不到 ${CFG}。示例见 agent.example.json：{ "server": "wss://你的域名/agent", "token": "xxx", "name": "本机名", "control": false }`);
  process.exit(1);
}

const NAME = cfg.name || os.hostname();
const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const SCAN_MS = cfg.scanMs || 2000;
const IDLE_DROP_MS = cfg.keepMs || 30 * 60e3;
const CONTROL = cfg.control === true;
const PET_PORT = +cfg.petPort || 3940;
const PET_TOKEN_FILE = path.join(os.homedir(), '.ametyping', `control-token-${PET_PORT}`);
const MESH_PORT = +process.env.AME_MESH_BRIDGE_PORT || +cfg.meshPort || 3941;
const MESH_TOKEN_FILE = path.join(os.homedir(), '.ametyping', `mesh-token-${MESH_PORT}`);
const LAN_ENDPOINT_FILE = path.join(os.homedir(), '.ametyping', 'lan-endpoint.json');
const LAN_PROBE_MS = 1200;

let ws = null;
let wsIsLan = false;
let retry = 2000;
const isOnline = () => Boolean(ws && ws.readyState === 1);
function sendJSON(o) {
  try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); } catch {}
}
function sendBinary(buf) {
  try { if (ws && ws.readyState === 1) ws.send(buf, { binary: true }); } catch {}
}
function readCachedLanEndpoint() {
  try {
    const raw = JSON.parse(fs.readFileSync(LAN_ENDPOINT_FILE, 'utf8'));
    const list = Array.isArray(raw && raw.endpoints) ? raw.endpoints : [];
    return list.find((u) => typeof u === 'string' && /^wss?:\/\//.test(u)) || '';
  } catch { return ''; }
}
function saveLanEndpoints(list) {
  const clean = (Array.isArray(list) ? list : []).filter((u) => typeof u === 'string' && /^wss?:\/\//.test(u)).slice(0, 8);
  if (!clean.length) return;
  try {
    fs.mkdirSync(path.dirname(LAN_ENDPOINT_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(LAN_ENDPOINT_FILE, JSON.stringify({ endpoints: clean, updatedAt: Date.now() }), { mode: 0o600 });
  } catch {}
}

const claudeProfiles = createProfiles();
if (CONTROL) {
  try { claudeProfiles.install(); } catch (e) { console.error('启动入口检查失败：' + e.message); }
}
const profileView = () => (CONTROL ? claudeProfiles.list() : { profiles: [], aliases: [] });

const browse = createFiles(cfg.files);
const nativeArchive = createNativeArchive({ send: sendJSON, enabled: cfg.fullArchive !== false, log: console.error });
const openCodeExport = createOpenCodeExport({ log: console.error });
const memorySync = createMemorySync({
  name: NAME,
  send: sendJSON,
  folder: (p) => browse.writableFolder(p),
  canWrite: () => CONTROL && cfg.memory !== false,
  confirmedDir: (cfg.memory && cfg.memory.confirmedDir) || '',
  enabled: cfg.memory !== false,
  autoApply: !(cfg.memory && cfg.memory.autoApply === false),
});

let sessionScanner;
const gitBaselines = createGitBaselines();
const petClient = createPetClient({
  controlEnabled: CONTROL,
  petPort: PET_PORT,
  petTokenFile: PET_TOKEN_FILE,
  browse,
  sessionFile: (id) => sessionScanner.sessionFile(id),
  sendJSON,
  isOnline,
  onPollDone: () => computeDispatcher.maybeReportComputeProbe(),
  onAfterControl: () => setTimeout(() => tick(true), 300),
  gitBaselines,
});

sessionScanner = createSessionScanner({
  projectsDir: PROJECTS,
  idleDropMs: IDLE_DROP_MS,
  archiveDays: cfg.archiveDays != null ? +cfg.archiveDays : 30,
  petMap: petClient.pet,
  isPetUp: petClient.isPetUp,
  sendJSON,
  getBufferedAmount: () => (ws ? ws.bufferedAmount : 0),
  isOnline,
});

const computeDispatcher = createComputeDispatcher({
  controlOn: petClient.controlOn,
  sendJSON,
  isOnline,
  // late-bound: `harness` is created below; only read once the agent is connected
  getHarness: () => harness,
  probeOptions: cfg.computeProbe && typeof cfg.computeProbe === 'object' ? cfg.computeProbe : null,
});

const meshBridge = createMeshBridge({
  name: NAME,
  controlEnabled: CONTROL,
  mcpEnabled: cfg.mcp !== false,
  meshPort: MESH_PORT,
  meshTokenFile: MESH_TOKEN_FILE,
  stateList: () => sessionScanner.stateList(),
  petMap: petClient.pet,
  refreshPet: () => petClient.pollPet(),
  getHarness: () => harness,
  sendJSON,
  isOnline,
  gitBaselines,
});

const fsServe = createFsServe(browse, sendJSON, {
  sessionFile: (id) => sessionScanner.sessionFile(id),
  sendBinary,
  isLan: () => wsIsLan,
});
const lanP2P = createLanP2P({ browse, sendJSON });
const artifacts = createArtifacts({ sessionFile: (id) => sessionScanner.sessionFile(id), send: sendJSON });
const quotaNotices = createQuotaNotices({ deliver: (n) => petClient.petCall('POST', '/control/quota', n) });
const fleet = createFleet({ cfg, log: console.error });
const agentConfig = createAgentConfig();
const clientWatch = CONTROL ? agentConfig.watch(() => sendJSON({ t: 'fleet-client-changed' })) : null;
const harness = createHarness();
const installedClients = () => KEYED.filter((id) => harness.find(id));
let clientTargets = [], stopInstallWatch;
function detectClients() {
  clientTargets = installedClients();
  clientWatch?.retain(clientTargets);
}
const modelCatalog = createModelCatalog({ send: sendJSON, harness, log: console.error });
const memoryVerifier = createAgentMemoryVerifier({ harness, control: CONTROL });

// ---- Infrastructure collector ----
const infraCollector = createCollector({ isNas: false });
let infraIntervalMs = 60000, infraWatched = [], infraTargets = [], lastInfraAt = 0, lastInfraSig = '', infraBusy = false;
async function pushInfra(force = false) {
  if (infraBusy || !isOnline()) return;
  infraBusy = true;
  try {
    const rep = await infraCollector.collect({ watched: infraWatched, probeTargets: infraTargets });
    const sig = stateSignature(rep);
    const now = Date.now();
    if (force || sig !== lastInfraSig || now - lastInfraAt >= infraIntervalMs) {
      lastInfraSig = sig;
      lastInfraAt = now;
      sendJSON({ t: 'infra', report: rep });
    }
  } catch {} finally { infraBusy = false; }
}
setInterval(() => pushInfra(false), 10000).unref();

// ---- Fleet & Harness management ----
let harnessList = null, harnessTimer = null, netFound = null, netBusy = null;
const netView = (n) => n && {
  at: n.at,
  needProxy: n.needProxy,
  recommended: n.recommended,
  recommendedSource: n.recommendedSource,
  direct: { reach: n.direct.reach },
  routes: n.routes.map(({ url, source, reach, ms }) => ({ url, source, reach, ms })),
};

function lookForWayOut() {
  if (process.env.AME_NO_NET_PROBE) return Promise.resolve(null);
  if (!netBusy) {
    netBusy = harness.detectNet()
      .then((n) => { netFound = n; return n; }, (e) => { console.error('网络检测失败：' + e.message); return null; })
      .finally(() => { netBusy = null; });
  }
  return netBusy;
}

function sendFleetVersion({ pull = false } = {}) {
  fleet.version()
    .then((v) => {
      sendJSON({
        t: 'fleet-version',
        ...v,
        control: CONTROL,
        magpieKey: agentConfig.keyInfo() || undefined,
        clientReconcile: true,
        skillPackages: true,
        clientTemplateVersion: 1,
        clientTargets,
        harnesses: harnessList || undefined,
        hooks: fleet.hookStatus(),
        proxy: agentConfig.net().proxy || undefined,
        net: netView(netFound) || undefined,
      });
      if (pull && CONTROL) sendJSON({ t: 'fleet-sync-pull' });
    })
    .catch((e) => console.error('版本信息读取失败：' + e.message));
  if (!harnessList && !harnessTimer) {
    harnessTimer = setTimeout(() => harness.inventory().then((l) => { harnessList = l; sendFleetVersion(); }, () => {})
      .then(() => CONTROL && lookForWayOut().then((n) => n && sendFleetVersion())), +process.env.AME_HARNESS_DELAY_MS || 20e3);
    harnessTimer.unref();
    if (CONTROL) setInterval(() => lookForWayOut().then((n) => n && sendFleetVersion()), 12 * 3600e3).unref();
  }
}

function refreshHarnesses() {
  detectClients();
  harness.inventory({ fresh: true }).then((l) => { harnessList = l; }, () => {}).finally(sendFleetVersion);
}

function onFleetMessage(d) {
  const reply = (t, o) => sendJSON({ t, rid: d.rid, ...o });
  const failType = d.t === 'agent-config' ? 'agent-config-result'
    : d.t === 'harness-run' ? 'harness-result'
    : d.t === 'harness-net-probe' ? 'harness-net-result'
    : d.t === 'fleet-sync-hooks' ? 'fleet-sync-hooks-result'
    : d.t === 'fleet-sync-skills' ? 'fleet-sync-skills-result'
    : d.t === 'fleet-sync-permissions' ? 'fleet-sync-permissions-result'
    : d.t === 'fleet-export-review-policy' ? 'fleet-export-review-policy-result'
    : d.t === 'fleet-inspect-permissions' ? 'fleet-inspect-permissions-result'
    : d.t === 'fleet-client-read' ? 'fleet-client-read-result'
    : d.t === 'fleet-import-template' ? 'fleet-import-template-result'
    : 'fleet-result';
  if (!CONTROL) return reply(failType, { ok: false, msg: '这台电脑没开远程控制（agent.json "control": true）' });
  if (d.t === 'fleet-sync-hooks') {
    fleet.syncHooksAndMcp()
      .then((r) => reply('fleet-sync-hooks-result', r), (e) => reply('fleet-sync-hooks-result', { ok: false, msg: '同步出错：' + e.message }))
      .finally(() => { sendFleetVersion(); meshBridge.sendMcpStatus(); });
    return;
  }
  if (d.t === 'fleet-sync-skills') {
    let r;
    try { r = fleet.syncSkills(d.skills); } catch (e) { r = { ok: false, msg: '下发出错：' + e.message }; }
    reply('fleet-sync-skills-result', r);
    if (r.ok && (Array.isArray(d.skills) || ['finish', 'retire'].includes(d.skills?.phase))) sendCommands(true);
    return;
  }
  if (d.t === 'fleet-sync-permissions') {
    let r;
    try { r = fleet.syncPermissions(d.policy, { dryRun: d.dryRun === true, targets: d.targets, machineNotes: d.machineNotes, trustedDirs: d.trustedDirs }); }
    catch (e) { r = { ok: false, msg: '同步权限出错：' + e.message, results: [] }; }
    reply('fleet-sync-permissions-result', r);
    return;
  }
  if (d.t === 'fleet-export-review-policy') {
    let r;
    try { r = fleet.exportReviewPolicy(); }
    catch (e) { r = { ok: false, msg: '提取审查规则出错：' + e.message }; }
    reply('fleet-export-review-policy-result', r);
    return;
  }
  if (d.t === 'fleet-inspect-permissions') {
    let r;
    try { r = fleet.inspectPermissions(d.policy, { machineNotes: d.machineNotes, trustedDirs: d.trustedDirs }); }
    catch (e) { r = { ok: false, msg: '读取权限配置出错：' + e.message, items: [] }; }
    reply('fleet-inspect-permissions-result', r);
    return;
  }
  if (d.t === 'fleet-client-read') {
    try {
      reply('fleet-client-read-result', { ok: true, template: agentConfig.readTemplate(d.targets) });
    } catch {
      clientWatch.update({}, { results: clientTargets.map((target) => ({ target, ok: false })) });
      reply('fleet-client-read-result', { ok: false, msg: '无法读取范本，请检查模型映射和 JSON 格式。未覆盖原文件。' });
    }
    return;
  }
  if (d.t === 'fleet-import-template') {
    let r;
    try { r = fleet.importTemplate(); }
    catch (e) { r = { ok: false, msg: '生成中心模板草稿出错：' + e.message }; }
    reply('fleet-import-template-result', r);
    return;
  }
  if (d.t === 'harness-run') {
    const s = (v) => (typeof v === 'string' ? v : '');
    harness.run(String(d.id || ''), String(d.action || ''), { proxy: s(d.proxy), fallback: s(d.fallback), target: s(d.target) })
      .then((r) => reply('harness-result', r), (e) => reply('harness-result', { ok: false, msg: '出错：' + e.message }))
      .finally(refreshHarnesses);
    return;
  }
  if (d.t === 'harness-net-probe') {
    lookForWayOut().then((n) => { reply('harness-net-result', n ? { ok: true, net: netView(n) } : { ok: false, msg: '检测失败' }); sendFleetVersion(); });
    return;
  }
  if (d.t === 'fleet-check') return reply('fleet-have', { have: fleet.have(d.files) });
  if (d.t === 'fleet-files') {
    try { reply('fleet-ack', { n: fleet.stage(d.run || d.rid, d.items) }); } catch (e) { reply('fleet-result', { ok: false, msg: e.message }); }
    return;
  }
  if (d.t === 'fleet-apply') {
    fleet.apply(d).then((r) => reply('fleet-result', r), (e) => reply('fleet-result', { ok: false, msg: '更新出错：' + e.message }))
      .finally(sendFleetVersion);
    return;
  }
  if (d.t === 'agent-config') {
    let r;
    try { r = agentConfig.apply(d); } catch (e) { r = { ok: false, msg: e.message }; }
    clientWatch?.update(d, r);
    reply('agent-config-result', r);
    if (!d.reconcile || d.key) sendFleetVersion();
  }
}

// ---- Slash commands & skills inventory ----
let cmdsSig = '';
function activeProjectDirs() {
  const dirs = [];
  for (const s of petClient.pet.values()) {
    if (s && typeof s.cwd === 'string' && s.cwd.trim()) dirs.push(s.cwd.trim());
  }
  return dirs;
}

function sendCommands(force) {
  let list = [], codexList = [], agyList = [], kiroList = [], opencodeList = [];
  try {
    const home = os.homedir();
    const projDirs = activeProjectDirs();
    list = commands.scan(home, projDirs);
    codexList = commands.scanCodex(home, projDirs);
    agyList = commands.scanAgy(home, projDirs);
    kiroList = commands.scanKiro(home, projDirs);
    opencodeList = commands.scanOpenCode(home, projDirs);
  } catch {}
  const sig = JSON.stringify([list, codexList, agyList, kiroList, opencodeList]);
  if (!force && sig === cmdsSig) return;
  cmdsSig = sig;
  sendJSON({ t: 'cmds', list });
  sendJSON({ t: 'cmds', provider: 'codex', list: codexList });
  sendJSON({ t: 'cmds', provider: 'agy', list: agyList });
  sendJSON({ t: 'cmds', provider: 'kiro', list: kiroList });
  sendJSON({ t: 'cmds', provider: 'opencode', list: opencodeList });
}
setInterval(() => sendCommands(false), 10 * 60e3).unref();

// ---- Main scan & state push loop ----
let ticking = false;
async function tick(force) {
  if (ticking) return;
  ticking = true;
  try {
    await petClient.pollPet();
    sessionScanner.forwardBtw();
    sessionScanner.scan();
    sessionScanner.pushStateIfChanged(force, {
      controlOn: petClient.controlOn(),
      browse,
      profiles: profileView(),
    });
    sessionScanner.pushRecords();
  } finally {
    ticking = false;
  }
}
setInterval(tick, SCAN_MS);
setInterval(() => {
  nativeArchive.tick();
  if (cfg.fullArchive !== false) openCodeExport.tick();
  memorySync.tick().catch((e) => console.error('记忆采集失败：' + e.message));
}, 500).unref();
// model lists (Codex cache, `agy models`) for the server's pool auto-upgrade; sent only when they change
setInterval(() => { if (ws) modelCatalog.report().catch(() => {}); }, 10 * 60e3).unref();

// ---- Server WebSocket connection ----
const FLEET_MSG_TYPES = new Set([
  'fleet-check', 'fleet-files', 'fleet-apply', 'agent-config', 'fleet-client-read',
  'harness-run', 'harness-net-probe', 'fleet-sync-hooks', 'fleet-sync-skills',
  'fleet-sync-permissions', 'fleet-export-review-policy', 'fleet-inspect-permissions', 'fleet-import-template',
]);
const CONTROL_MSG_TYPES = new Set([
  'send', 'key', 'screen', 'decide', 'launch', 'resume', 'worktree-check', 'worktree-remove', 'check-run',
]);

function handleServerMessage(socket, raw, isBinary) {
  if (socket !== ws) return;
  if (isBinary) {
    const frame = decodeFsFrame(raw);
    if (frame) fsServe.handleBinary(frame);
    return;
  }
  let d;
  try { d = JSON.parse(raw); } catch { return; }
  if (nativeArchive.handle(d)) return;
  if (d.t === 'memory-bundle') { memorySync.handle(d).catch((e) => console.error('记忆同步失败：' + e.message)); return; }
  if (d.t === 'memory-apply' && typeof d.target === 'string') { memorySync.applyTarget(d.target, { forceReset: d.forceReset === true }).catch((e) => console.error('单项目记忆刷新失败：' + e.message)); return; }
  if (d.t === 'memory-verify' && typeof d.rid === 'string') {
    memoryVerifier.verify(d)
      .then((r) => sendJSON({ t: 'memory-verify-result', rid: d.rid, ...r }))
      .catch((e) => sendJSON({ t: 'memory-verify-result', rid: d.rid, ok: false, code: 'error', msg: String((e && e.message) || e).slice(0, 400) }));
    return;
  }
  if (d.t === 'want-conv' && typeof d.id === 'string') return sessionScanner.sendConv(d.id);
  if (FLEET_MSG_TYPES.has(d.t) && typeof d.rid === 'string') return onFleetMessage(d);
  if (d.t === 'sync' && d.offsets && typeof d.offsets === 'object') {
    fleet.markHealthy();
    if (Array.isArray(d.lanEndpoints)) saveLanEndpoints(d.lanEndpoints);
    return sessionScanner.onSync(d.offsets);
  }
  if (d.t === 'p2p-listen' || d.t === 'p2p-connect' || d.t === 'p2p-cancel') return lanP2P.handle(d);
  if (typeof d.t === 'string' && d.t.startsWith('fs')) return fsServe.handle(d);
  if (d.t === 'report-note' && typeof d.date === 'string') return void petClient.petCall('POST', '/control/report', d);
  if (d.t === 'quota-alert') return quotaNotices.add(d.notice);
  if (d.t === 'mail-alert' && d.alert && typeof d.alert.id === 'string') return void petClient.petCall('POST', '/control/mail', d.alert);
  if (d.t === 'pet-reminder' && d.reminder && typeof d.reminder.id === 'string') return void petClient.petCall('POST', '/control/reminder', d.reminder);
  if (d.t === 'title' && d.machine === NAME && typeof d.id === 'string' && typeof d.title === 'string') {
    return void petClient.petCall('POST', '/control/title', { id: d.id, title: d.title });
  }
  if (d.t === 'claude-profiles-request' && typeof d.rid === 'string') {
    let r = { ok: false, msg: '这台电脑没开放配置管理' };
    if (CONTROL) {
      try {
        r = d.action === 'list' ? { ok: true } : d.action === 'save'
          ? claudeProfiles.save(d.profile || {}) : { ok: false, msg: '不支持的配置操作' };
        if (r.ok) r.view = profileView();
      } catch { r = { ok: false, msg: '读取本地启动入口失败，请检查 cc-environments 文件' }; }
    }
    try { socket.send(JSON.stringify({ t: 'claude-profiles-result', rid: d.rid, ...r })); } catch {}
    return;
  }
  if (d.t === 'art-check' && typeof d.rid === 'string') {
    if (cfg.artifacts === false) sendJSON({ t: 'art-res', rid: d.rid, items: [], off: true });
    else artifacts.handle(d).catch(() => sendJSON({ t: 'art-res', rid: d.rid, items: [], error: true }));
    return;
  }
  if (d.t === 'mesh-res' && typeof d.rid === 'string') return meshBridge.onMeshRes(d);
  if (d.t === 'clippy-voice-res' && typeof d.rid === 'string') return meshBridge.onClippyVoiceRes(d);
  if (d.t === 'pet-todos-res' && typeof d.rid === 'string') return meshBridge.onPetTodosRes(d);
  if ((d.t === 'mcp-res' || d.t === 'mcp-chunk') && typeof d.rid === 'string') return meshBridge.mcpFromServer(d);
  if (d.t === 'mesh-triggers' && Array.isArray(d.triggers)) return meshBridge.updateMeshFolderTriggers(d.triggers);
  if (d.t === 'mesh-master-guard' && Array.isArray(d.rules)) return writeMasterGuardRules(d.rules);
  if (d.t === 'infra-cfg') {
    if (Number.isFinite(+d.intervalSec) && +d.intervalSec >= 5) infraIntervalMs = +d.intervalSec * 1000;
    if (Array.isArray(d.watched)) infraWatched = d.watched;
    if (Array.isArray(d.probeTargets)) infraTargets = d.probeTargets;
    if (d.collectNow) pushInfra(true);
    return;
  }
  if (d.t === 'infra-ctl' && typeof d.rid === 'string') {
    if (!petClient.controlOn()) sendJSON({ t: 'infra-ctl-res', rid: d.rid, ok: false, msg: '这台电脑没开远程控制' });
    else infraCollector.executeControl(d).then(async (r) => {
      const rep = await infraCollector.collect({ watched: infraWatched, probeTargets: infraTargets }).catch(() => null);
      sendJSON({ t: 'infra-ctl-res', rid: d.rid, ...r, report: rep || undefined });
    });
    return;
  }
  if (d.t === 'compute-exec' && typeof d.jobId === 'string') {
    if (shuttingDown) { sendJSON({ t: 'compute-rejected', jobId: d.jobId, reason: 'agent-restarting' }); return; }
    return computeDispatcher.runRemoteCompute(d);
  }
  if (d.t === 'compute-kill' && typeof d.jobId === 'string') return computeDispatcher.killRemoteCompute(d.jobId);
  if (d.t === 'colab-exec' && typeof d.jobId === 'string') {
    if (shuttingDown) { sendJSON({ t: 'compute-rejected', jobId: d.jobId, reason: 'agent-restarting' }); return; }
    return computeDispatcher.runRemoteColab(d);
  }
  if (d.t === 'colab-kill' && typeof d.jobId === 'string') return computeDispatcher.killRemoteColab(d.jobId, d.reason);
  if (d.t === 'colab-hold') return computeDispatcher.updateColabHold(d);
  if (d.t === 'colab-stop-session' && typeof d.sessionId === 'string') return computeDispatcher.stopIdleColabSession(d.sessionId, d.jobId);
  if (d.t === 'sugon-exec' && typeof d.jobId === 'string') {
    if (shuttingDown) { sendJSON({ t: 'compute-rejected', jobId: d.jobId, reason: 'agent-restarting' }); return; }
    return computeDispatcher.runRemoteSugon(d);
  }
  if (d.t === 'sugon-kill' && typeof d.jobId === 'string') return computeDispatcher.killRemoteSugon(d.jobId);
  if (d.t === 'sugon-query' && typeof d.rid === 'string') return computeDispatcher.handleSugonQuery(d);
  if (d.t === 'mesh-close-node' && typeof d.id === 'string') {
    if (!CONTROL) {
      sendJSON({ t: 'mesh-close-node-res', id: d.id, closed: false, count: 0, detail: '这台电脑没开远程控制' });
      return;
    }
    const sid = typeof d.sessionId === 'string' ? d.sessionId.trim() : '';
    (async () => {
      if (sid && !petClient.pet.has(sid) && petClient.isPetUp()) {
        try { await petClient.pollPet(); } catch {}
      }
      const petEntry = sid ? petClient.pet.get(sid) : null;
      const sessionPid = petEntry && Number.isInteger(petEntry.pid) && petEntry.pid > 0 ? petEntry.pid : 0;
      const sessionLiveInPet = Boolean(petEntry && petEntry.state !== 'ended');
      const r = await closeNodeTerminal({
        nodeId: d.nodeId,
        role: d.role,
        launchPid: d.launchPid,
        sessionId: sid,
        sessionPid,
        petUp: petClient.isPetUp(),
        sessionLiveInPet,
      });
      sendJSON({
        t: 'mesh-close-node-res',
        id: d.id,
        closed: !!r.closed,
        count: +r.count || 0,
        gone: !!r.closed || r.gone === true,
        detail: String(r.detail || '').slice(0, 200),
      });
    })().catch((e) => sendJSON({
      t: 'mesh-close-node-res',
      id: d.id,
      closed: false,
      count: 0,
      gone: false,
      detail: String((e && e.message) || '关闭节点终端出错').slice(0, 200),
    }));
    return;
  }
  if (d.t === 'mesh-git-baseline' && typeof d.rid === 'string') {
    const rawCwd = typeof d.cwd === 'string' ? d.cwd.trim() : '';
    const snap = rawCwd ? collectGitAudit(rawCwd) : null;
    if (snap && snap.isGit && snap.headSha && gitBaselines && typeof d.nodeId === 'string' && d.nodeId) {
      gitBaselines.record(d.nodeId, snap.headSha);
    }
    sendJSON({
      t: 'result',
      rid: d.rid,
      ok: Boolean(snap && snap.isGit),
      ...(snap && snap.isGit ? { gitBaseline: snap } : { msg: '无法读取目录 Git 状态' }),
    });
    return;
  }
  if (CONTROL_MSG_TYPES.has(d.t) && typeof d.rid === 'string') {
    petClient.control(d).then((r) => sendJSON({ t: 'result', rid: d.rid, ...r }));
  }
}

function onSocketOpen(socket) {
  if (socket !== ws) return;
  retry = 2000;
  console.log(`已连接看板服务器${wsIsLan ? '（LAN 直连）' : ''}，机器名「${NAME}」`);
  socket.send(JSON.stringify({
    t: 'hello',
    machine: NAME,
    control: petClient.controlOn(),
    claudeProfilesVersion: 1,
    vaultVersion: cfg.fullArchive === false ? 0 : 1,
    memoryVersion: 1,
    memoryAllowed: CONTROL && cfg.memory !== false,
    claudeProfilesAllowed: CONTROL,
    claudeProfiles: profileView(),
    files: browse.enabled,
    upload: browse.canUpload,
    binFs: 1,
    p2pFs: 1,
    isLan: wsIsLan,
    platform: process.platform,
    lanIps: listLocalLanIps(),
  }));
  sendCommands(true);
  detectClients();
  if (CONTROL) stopInstallWatch = harness.watchClients(refreshHarnesses);
  sendFleetVersion({ pull: true });
  sessionScanner.resetConnection();
  computeDispatcher.resetConnection();
  nativeArchive.ready();
  modelCatalog.report(true).catch(() => {});
  memorySync.reset();
  tick(true);
  pushInfra(true);
  meshBridge.flushPendingMeshEvents();
  meshBridge.sendMcpStatus();
}

function attachSocket(socket) {
  stopInstallWatch?.();
  clientWatch?.close();
  ws = socket;
  socket.on('message', (raw, isBinary) => handleServerMessage(socket, raw, isBinary));
  socket.on('close', () => {
    if (socket !== ws) return;
    stopInstallWatch?.();
    clientWatch?.close();
    ws = null;
    wsIsLan = false;
    meshBridge.onDisconnect();
    fleet.syncSkills.reset();
    nativeArchive.reset();
    memorySync.reset();
    fsServe.stopAll();
    lanP2P.stopAll();
    setTimeout(connect, retry);
    retry = Math.min(30000, retry * 1.5);
  });
  socket.on('error', () => { try { socket.close(); } catch {} });
}

function connectUrl(url, isLan) {
  wsIsLan = isLan;
  const socket = new WebSocket(url, { headers: { Authorization: 'Bearer ' + cfg.token } });
  attachSocket(socket);
  socket.on('open', () => onSocketOpen(socket));
}

function connect() {
  const lanUrl = (typeof cfg.lanServer === 'string' && cfg.lanServer) || readCachedLanEndpoint();
  if (lanUrl && lanUrl !== cfg.server) {
    let settled = false;
    const probe = new WebSocket(lanUrl, { headers: { Authorization: 'Bearer ' + cfg.token } });
    const fallback = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.removeAllListeners();
      probe.on('error', () => {});
      try { probe.terminate(); } catch { try { probe.close(); } catch {} }
      connectUrl(cfg.server, false);
    };
    const timer = setTimeout(fallback, LAN_PROBE_MS);
    if (timer.unref) timer.unref();
    probe.once('open', () => {
      if (settled) { try { probe.close(); } catch {} return; }
      settled = true;
      clearTimeout(timer);
      probe.removeAllListeners();
      wsIsLan = true;
      attachSocket(probe);
      onSocketOpen(probe);
    });
    probe.once('error', fallback);
    probe.once('close', fallback);
    return;
  }
  connectUrl(cfg.server, false);
}

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopInstallWatch?.();
    clientWatch?.close();
    sendJSON({ t: 'agent-draining', signal: sig });
    Promise.resolve(computeDispatcher.shutdownColabJobs(15000))
      .catch(() => {})
      .finally(() => process.exit(0));
  });
}

meshBridge.startMeshBridge();
connect();
console.log(`Ame 看板 agent 启动，扫描 ${PROJECTS}；文件浏览：${browse.enabled ? '开' : '关'}；远程控制：${CONTROL ? `开（经本机糖糖 127.0.0.1:${PET_PORT}，糖糖菜单里还要勾「允许远程控制」）` : '关'}`);
