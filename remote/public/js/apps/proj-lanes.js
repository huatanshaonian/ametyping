// Visual-only branch lanes on the roadmap (推进泳道图): tree order, derived state and the doc / node / origin chips.
// Mirrors remote/server/mesh/swarm/lanes.js: a lane has no channel and no lead; the project's Master still runs it.
import { h } from '../util.js';

export const LANE_STATE_LABEL = { idea: '构想', active: '推进中', stalled: '停滞', done: '已收口' };
export const LANE_FILTERS = [['all', '全部泳道'], ['idea', '只看构想'], ['active', '只看推进中'], ['stalled', '只看停滞'], ['done', '只看已收口']];
const STALE_DAYS = 3;
const BUSY = new Set(['thinking', 'working', 'reading', 'message']);

// The node a lane comes from: itself, or the predecessor a handoff successor inherits it from (same rule as the server).
function laneSource(proj, node) {
  let cur = node;
  for (let i = 0; cur && i < 6; i++) {
    if (cur.lane) return cur;
    const edge = (proj.edges || []).find((e) => e && e.type === 'handoff' && e.to === cur.id);
    cur = edge ? (proj.nodes || []).find((n) => n && n.id === edge.from) : null;
  }
  return null;
}
export const nodeLane = (proj, node) => ((laneSource(proj, node) || {}).lane || '');

export function laneNodes(proj, track) {
  return (proj.nodes || []).filter((n) => n && nodeLane(proj, n) === track.id);
}

export function laneState(proj, track) {
  const nodes = laneNodes(proj, track);
  const tasks = (proj.tasks || []).filter((t) => t && (t.track || 'main') === track.id);
  if (!nodes.length && !tasks.length) return 'idea';
  const open = nodes.filter((n) => !n.archived && n.reviewStatus !== 'done');
  if (!open.length && tasks.every((t) => t.status === 'done')) return 'done';
  const now = Date.now();
  let last = Math.max(Number(track.createdAt) || 0, Number(track.origin && track.origin.at) || 0);
  for (const n of open) {
    if (BUSY.has(n.liveState) || (n.reviewStatus === 'waiting' && Number(n.waitingUntil) > now)) return 'active';
    last = Math.max(last, Number(n.lastPostAt) || 0, Number(n.updatedAt) || 0, Number(n.last) || 0);
  }
  for (const t of tasks) last = Math.max(last, Number(t.updatedAt) || 0);
  return now - last > STALE_DAYS * 86400e3 ? 'stalled' : 'active';
}

// [{ track, depth }]: main first, then every lane right after its parent (lanes without a known parent hang on main;
// sub-project tracks without a parent stay at depth 0 as before).
export function orderTracks(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  const ids = new Set(list.map((t) => t.id));
  const parentOf = (t) => (t.visual ? (ids.has(t.parentTrackId) && t.parentTrackId !== t.id ? t.parentTrackId : 'main') : '');
  const kids = new Map();
  for (const t of list) {
    const p = parentOf(t);
    if (p) kids.set(p, [...(kids.get(p) || []), t]);
  }
  const out = [];
  const seen = new Set();
  const walk = (t, depth) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    out.push({ track: t, depth });
    for (const k of kids.get(t.id) || []) walk(k, Math.min(depth + 1, 4));
  };
  for (const t of list) if (!parentOf(t)) walk(t, 0);
  for (const t of list) walk(t, 1); // a parent cycle: still show every lane once
  return out;
}

export function laneVisible(proj, track, filter) {
  if (filter === 'all' || track.id === 'main' || !track.visual) return true;
  return laneState(proj, track) === filter;
}

function docChip(doc) {
  const full = `${doc.machine ? doc.machine + ':' : ''}${doc.path}`;
  const short = String(doc.path).split(/[\\/]/).pop() || doc.path;
  return h('code', { class: 'pm-ln-chip doc', title: `${full}${doc.note ? '\n' + doc.note : ''}`, text: short });
}

function nodeChip(proj, n) {
  const alias = n.alias || n.label || n.id;
  const src = laneSource(proj, n);
  const via = src && src.id !== n.id ? `\n交接自 ${src.alias || src.id}，继承其分支` : '';
  const off = n.archived || n.reviewStatus === 'done';
  return h('span', { class: `pm-ln-chip node${off ? ' off' : ''}${via ? ' via' : ''}`, title: `${n.machine || ''} · ${n.role || 'worker'}${off ? ' · 已结单' : ''}${n.goal ? '\n' + n.goal : ''}${via}`, text: `@${alias}${via ? ' ⇠' : ''}` });
}

// Origin (#seq / task), docs and nodes of a lane. `compact` keeps the header short (counts instead of every node).
export function laneChips(proj, track, { compact = false } = {}) {
  const origin = track.origin || {};
  const nodes = laneNodes(proj, track);
  const docs = Array.isArray(track.docs) ? track.docs : [];
  const kids = [];
  if (origin.seq || origin.taskId) {
    const when = origin.at ? new Date(origin.at).toLocaleDateString() : '';
    kids.push(h('span', {
      class: 'pm-ln-chip origin',
      title: `从${origin.seq ? ` 黑板 #${origin.seq}` : ''}${origin.taskId ? ` 任务 ${origin.taskId}` : ''} 长出来${when ? '（' + when + '）' : ''}${origin.by ? '，' + origin.by + ' 建' : ''}`,
      text: `↳ ${origin.seq ? '#' + origin.seq : origin.taskId}`,
    }));
  }
  kids.push(...docs.map(docChip));
  if (compact && nodes.length > 2) kids.push(h('span', { class: 'pm-ln-chip node', title: nodes.map((n) => n.alias || n.id).join('、'), text: `节点 ${nodes.length}` }));
  else kids.push(...nodes.map((n) => nodeChip(proj, n)));
  return kids.length ? h('div', { class: 'pm-ln-chips' }, ...kids) : null;
}

// The single row-wide cell of a lane that has no tasks yet: its docs, nodes and artifacts on one strip.
export function laneStripCell(proj, track) {
  const state = laneState(proj, track);
  const seen = new Set();
  const arts = laneNodes(proj, track).flatMap((n) => (n.artifacts || []).map((a) => [a, n.alias || n.id]))
    .filter(([a]) => !seen.has(a) && seen.add(a)).slice(0, 6);
  return h('div', { class: `pm-rm-cell pm-ln-strip st-${state}`, style: 'grid-column: 2 / -1' },
    laneChips(proj, track) || h('span', { class: 'pm-ln-empty', text: state === 'idea' ? '构想：还没有派人，也没有任务' : '（无任务）' }),
    arts.length ? h('div', { class: 'pm-ln-chips' }, ...arts.map(([a, from]) => h('code', { class: 'pm-ln-chip art', title: `${a}\n来自 @${from}`, text: String(a).split(/[\\/]/).pop() }))) : null
  );
}
