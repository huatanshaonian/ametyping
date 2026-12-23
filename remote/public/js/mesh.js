// AmeMesh client store: collaborative projects, session topology nodes & edges, workspace grants, and file transfer handoffs.
// Subscribes to the server's `mesh` websocket broadcast and provides step-up TOTP retry for remote actions.
import * as net from './net.js';
import * as sound from './sound.js';
import { askCode } from './gate.js';

let projects = [], loaded = false;
const listeners = new Set();

function notify() {
  for (const fn of listeners) {
    try { fn(projects); } catch (e) { console.error(e); }
  }
}

export async function load() {
  try {
    const r = await fetch('/api/mesh/projects');
    if (r.ok) {
      const d = await r.json();
      projects = Array.isArray(d.projects) ? d.projects : [];
      loaded = true;
      notify();
    }
  } catch {}
  return projects;
}

export const list = () => projects;
export const get = (id) => projects.find((p) => p.id === id) || null;
export const byGroup = (groupId) => projects.find((p) => p.groupId === groupId) || null;

// Find if a session key ("machine|sessionId") is part of any project topology
export function nodeOfKey(key) {
  for (const p of projects) {
    for (const n of p.nodes || []) {
      if (n.key === key) return { project: p, node: n };
    }
  }
  return null;
}

export function subscribe(fn) {
  listeners.add(fn);
  fn(projects);
  if (!loaded) load();
  return () => listeners.delete(fn);
}

net.on('mesh', load);
net.on('sessions', load);
net.on('open', load);

async function post(path, body) {
  let r = await net.post('/api/mesh/' + path, body);
  if (!r.ok && r.need === 'totp') {
    if (!(await askCode())) return { ok: false, msg: '已取消' };
    r = await net.post('/api/mesh/' + path, body);
  }
  if (r.ok) await load();
  return r;
}

export const saveProject = (d) => post('project', d);
export const deleteProject = (id) => post('project', { op: 'delete', id });
export const upsertNode = (projectId, d) => post('node', { projectId, ...d });
export const removeNode = (projectId, nodeId) => post('node', { op: 'delete', projectId, nodeId });
export const addEdge = (projectId, from, to, type = 'cowork') => post('edge', { projectId, from, to, type });
export const removeEdge = (projectId, from, to) => post('edge', { op: 'delete', projectId, from, to });
export const spawnWorker = (d) => { sound.play('ringout'); return post('spawn', d); };
export const sendMessage = (d) => post('send', d);
export const reportResult = (d) => post('report', d);
export const reviewNode = (projectId, nodeId, action = 'approve', note = '', closeTerminal = false) => post('review', { projectId, nodeId, action, note, ...(closeTerminal ? { closeTerminal: true } : {}) });
export const unarchiveNode = (projectId, nodeId, { note = '', openTerminal = true } = {}) => post('review', { projectId, nodeId, action: 'unarchive', ...(note ? { note } : {}), openTerminal });
// Standardized handoff to a fresh session (worker, or a Master — the server only accepts a Master handoff from the UI).
export const handoffNode = (projectId, nodeId, d = {}) => post('review', { projectId, nodeId, action: 'handoff', ...d });
export const flushInbox = (projectId, nodeId) => post('flush', { projectId, nodeId });
export const cancelTimer = (projectId, timerId) => post('timer', { projectId, op: 'cancel', timerId });
export const resumeNode = (projectId, nodeId = '') => post('resume', { projectId, nodeId });
export const requestTransfer = (d) => post('transfer', d);
export const confirmTransfer = (projectId, transferId, opts = {}) => post('transfer-confirm', { projectId, transferId, ...opts });
export const trigger = (d) => post(d && (d.op === 'remove' || d.op === 'delete') ? 'trigger-remove' : 'trigger-upsert', d);
export const dismissWatchdog = (projectId, nodeId) => post('watchdog-dismiss', { projectId, nodeId });
export const setWatchdogPaused = (projectId, paused, reason = '') => post('watchdog-pause', { projectId, paused: !!paused, ...(reason ? { reason } : {}) });
export const setProjectStatus = (projectId, status, opts = {}) => post('project-status', { projectId, status, ...opts });
export async function getConfig() {
  try {
    const r = await fetch('/api/mesh/config');
    if (r.ok) return await r.json();
  } catch {}
  return { ok: false };
}
export const saveConfig = (d) => post('config', d);

export async function getBoard(projectId, opts = {}) {
  const qs = new URLSearchParams({ projectId: String(projectId || '') });
  if (opts.since != null) qs.set('since', String(opts.since));
  if (opts.limit != null) qs.set('limit', String(opts.limit));
  if (opts.channel) qs.set('channel', String(opts.channel));
  try {
    const r = await fetch('/api/mesh/board?' + qs.toString());
    if (r.ok) return await r.json();
  } catch {}
  return { ok: false, entries: [], latestSeq: 0 };
}
export const postBoard = (d) => post('board/post', d);
export const task = (d) => post('task', d);
export const decision = (d) => post('decision', d);
export const track = (d) => post('track', d);
export const checkWorktree = (projectId, nodeId) => post('worktree-check', { projectId, nodeId });
export const removeWorktree = (projectId, nodeId, force = false) => post('worktree-remove', { projectId, nodeId, force });
export const channel = (d) => post('channel', d);

export async function getRoles() {
  try {
    const r = await fetch('/api/mesh/roles');
    if (r.ok) return await r.json();
  } catch {}
  return { ok: false, roles: [] };
}
export const saveRole = (name, raw) => post('roles', { name, raw });
export const resetRole = (name) => post('roles', { op: 'reset', name });

export async function getPools() {
  try {
    const r = await fetch('/api/mesh/pools');
    if (r.ok) return await r.json();
  } catch {}
  return { ok: false, pools: {} };
}
export const savePools = (pools) => post('pools', { pools });
export const resetPoolCooldown = (harness, model) => post('pools', { op: 'reset-cooldown', harness, model });
export const probePool = (harness) => post('pools', { op: 'probe', harness });
export const resolveCatalog = (harness, series, pool = '', model = '') => post('pools', { op: 'catalog-resolve', harness, series, pool, model });
