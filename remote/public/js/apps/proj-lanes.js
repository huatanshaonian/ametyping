// Visual-only branch lanes on the roadmap (推进泳道图): tree order, derived state and the doc / node / origin chips.
// Mirrors remote/server/mesh/swarm/lanes.js: a lane has no channel and no lead; the project's Master still runs it.
import { h } from '../util.js';

export const LANE_STATE_LABEL = { idea: '构想', active: '推进中', quiet: '已沉寂' };
export const LANE_FILTERS = [['all', '全部泳道'], ['idea', '只看构想'], ['active', '只看推进中']];

// A node's lane; a handoff successor inherits its predecessor's lane (same rule as the server).
export function nodeLane(proj, node) {
  let cur = node;
  for (let i = 0; cur && i < 6; i++) {
    if (cur.lane) return cur.lane;
    const edge = (proj.edges || []).find((e) => e && e.type === 'handoff' && e.to === cur.id);
    cur = edge ? (proj.nodes || []).find((n) => n && n.id === edge.from) : null;
  }
  return '';
}

export function laneNodes(proj, track) {
  return (proj.nodes || []).filter((n) => n && nodeLane(proj, n) === track.id);
}

export function laneState(proj, track) {
  const nodes = laneNodes(proj, track);
  const tasks = (proj.tasks || []).filter((t) => t && (t.track || 'main') === track.id);
  if (!nodes.length && !tasks.length) return 'idea';
  if (nodes.some((n) => !n.archived) || tasks.some((t) => t.status !== 'done')) return 'active';
  return 'quiet';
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

function nodeChip(n) {
  const alias = n.alias || n.label || n.id;
  return h('span', { class: `pm-ln-chip node${n.archived ? ' off' : ''}`, title: `${n.machine || ''} · ${n.role || 'worker'}${n.goal ? '\n' + n.goal : ''}`, text: `@${alias}` });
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
  else kids.push(...nodes.map(nodeChip));
  return kids.length ? h('div', { class: 'pm-ln-chips' }, ...kids) : null;
}

// The single row-wide cell of a lane that has no tasks yet: its docs, nodes and artifacts on one strip.
export function laneStripCell(proj, track) {
  const state = laneState(proj, track);
  const arts = [...new Set(laneNodes(proj, track).flatMap((n) => n.artifacts || []))].slice(0, 6);
  return h('div', { class: `pm-rm-cell pm-ln-strip st-${state}`, style: 'grid-column: 2 / -1' },
    laneChips(proj, track) || h('span', { class: 'pm-ln-empty', text: state === 'idea' ? '构想：还没有派人，也没有任务' : '（无任务）' }),
    arts.length ? h('div', { class: 'pm-ln-chips' }, ...arts.map((a) => h('code', { class: 'pm-ln-chip art', title: a, text: String(a).split(/[\\/]/).pop() }))) : null
  );
}
