// AmeMesh transfer notices: who hears that a mesh_transfer finished or failed, and in how many words.
// The node that asked for the transfer is told (it decides whether it can hand in), not whoever happens to sit on
// the target machine (usually the Master). Transfers finishing together reach a node as one short notice listing
// the files, grouped by source machine and target folder.
'use strict';
const path = require('path');
const { MACHINE_PATH_RE } = require('./helpers');

const BATCH_MS = 3000;     // notices arriving within this of each other go out together
const BATCH_MAX_MS = 15000;
const MAX_NAMES = 30;

// a transfer's node to tell: explicit notifyNodeId, then the requester, then a node on the target machine, then Master
function noticeTarget(proj, item) {
  const nodes = (proj && proj.nodes) || [];
  const live = (n) => n && !n.archived;
  return (item.notifyNodeId && nodes.find((n) => live(n) && n.id === item.notifyNodeId))
    || (item.requesterNodeId && nodes.find((n) => live(n) && n.id === item.requesterNodeId))
    || nodes.find((n) => live(n) && n.machine === item.toMachine)
    || nodes.find((n) => live(n) && n.role === 'master')
    || null;
}

const pathMod = (p) => (/^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p) ? path.win32 : path.posix);

// notices: [{ ok, fromMachine, fromPath, toMachine, toPath, error }] -> one envelope
function formatNotices(projectName, notices) {
  const done = notices.filter((n) => n.ok);
  const failed = notices.filter((n) => !n.ok);
  const lines = [];
  const head = failed.length
    ? `[AmeMesh 文件传输 | 项目：${projectName}] 就位 ${done.length} 个，失败 ${failed.length} 个`
    : `[AmeMesh 文件就位 ×${done.length} | 项目：${projectName}]`;
  lines.push(head);
  const groups = new Map();
  for (const n of done) {
    const pm = pathMod(n.toPath);
    const sep = n.toPath.includes('\\') ? '\\' : '/';
    const key = `${n.fromMachine} → ${n.toMachine}:${pm.dirname(n.toPath)}${sep}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(pm.basename(n.toPath));
  }
  for (const [key, names] of groups) {
    lines.push(key);
    lines.push('  ' + names.slice(0, MAX_NAMES).join('、') + (names.length > MAX_NAMES ? ` 等 ${names.length} 个` : ''));
  }
  for (const n of failed) lines.push(`✗ ${n.fromMachine}:${n.fromPath} → ${n.toMachine}:${n.toPath}：${n.error || '传输失败'}`);
  return lines.join('\n');
}

// deliver(proj, node, text): ctx.deliverToNode; now(): clock (tests)
function createTransferNotifier({ deliver, timers = { setTimeout, clearTimeout } } = {}) {
  const pending = new Map(); // projectId|nodeId -> { proj, node, items, timer, first }

  function flush(key) {
    const p = pending.get(key);
    if (!p) return;
    pending.delete(key);
    timers.clearTimeout(p.timer);
    Promise.resolve(deliver(p.proj, p.node, formatNotices(p.proj.name, p.items))).catch(() => {});
  }

  function notify(proj, item, { ok, finalPath = '', error = '' } = {}) {
    const node = noticeTarget(proj, item);
    if (!node) return null;
    const key = `${proj.id}|${node.id}`;
    let p = pending.get(key);
    if (!p) { p = { proj, node, items: [], timer: null, first: Date.now() }; pending.set(key, p); }
    p.items.push({ ok: Boolean(ok), fromMachine: item.fromMachine, fromPath: item.fromPath, toMachine: item.toMachine, toPath: finalPath || item.toPath, error });
    timers.clearTimeout(p.timer);
    const wait = Math.max(0, Math.min(BATCH_MS, p.first + BATCH_MAX_MS - Date.now()));
    p.timer = timers.setTimeout(() => flush(key), wait);
    if (p.timer && p.timer.unref) p.timer.unref();
    return node;
  }

  return { notify, flushAll: () => [...pending.keys()].forEach(flush) };
}

// A hand-in's artifacts written as "machine:path" on another computer must have arrived there: each one is matched
// against the project's transfers. -> lines for the ones that did not ([] when all arrived or none are remote).
const normP = (p) => {
  const s = String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s;
};
function checkSentArtifacts(proj, node, artifacts) {
  const out = [];
  for (const a of Array.isArray(artifacts) ? artifacts : []) {
    const m = MACHINE_PATH_RE.exec(String(a || '').trim());
    if (!m || (node && m[1] === node.machine)) continue;
    const want = normP(m[2]);
    const xs = ((proj && proj.transfers) || []).filter((x) => x && x.toMachine === m[1] && (normP(x.finalPath) === want || normP(x.toPath) === want));
    if (xs.some((x) => x.status === 'completed')) continue;
    const failed = xs.find((x) => x.error);
    out.push(failed ? `${a}（传输未完成：${failed.error}）` : `${a}（没有对应的传输完成记录）`);
  }
  return out;
}

module.exports = { createTransferNotifier, formatNotices, noticeTarget, checkSentArtifacts };
