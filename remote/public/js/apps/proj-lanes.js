// Visual branch lanes helpers (项目画布 / Canvas): 5-state derivation (idea / todo / active / stalled / done),
// tree building, title/summary normalization, crisp monochrome icons and legacy compatibility exports.
// Mirrors remote/server/mesh/swarm/lanes.js.
import { h } from '../util.js';

export const LANE_STATE_LABEL = {
  idea: '构想',
  todo: '待办',
  active: '推进中',
  stalled: '停滞',
  done: '已收口',
};

export const LANE_FILTERS = [
  ['all', '全部分支'],
  ['active', '推进中'],
  ['todo', '待办'],
  ['idea', '构想'],
  ['stalled', '停滞'],
  ['done', '已收口'],
];

const STALE_DAYS = 3;
const BUSY = new Set(['thinking', 'working', 'reading', 'message']);
const TODO_PREFIX_RE = /^\s*待办[:：]/;
const SVG_NS = 'http://www.w3.org/2000/svg';

export function isLanePlanned(track) {
  if (!track) return false;
  if (typeof track.planned === 'boolean') return track.planned;
  return TODO_PREFIX_RE.test(String(track.name || ''));
}

// The node a lane comes from: itself, or the predecessor a handoff successor inherits it from (same rule as server).
export function laneSource(proj, node) {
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

// Tasks on this lane; when `absorbMainOwned` is true, main-track tasks owned by a node on this lane are also attached.
export function laneTasks(proj, track, { absorbMainOwned = false } = {}) {
  const ownNodeIds = absorbMainOwned ? new Set(laneNodes(proj, track).map((n) => n.id)) : null;
  return (proj.tasks || []).filter((t) => {
    if (!t) return false;
    if ((t.track || 'main') === track.id) return true;
    if (absorbMainOwned && (t.track || 'main') === 'main' && t.ownerNodeId && ownNodeIds.has(t.ownerNodeId)) return true;
    return false;
  });
}

export function laneState(proj, track) {
  if (track && track.manualDone === true) return 'done';
  const nodes = laneNodes(proj, track);
  const tasks = laneTasks(proj, track);
  if (!nodes.length && !tasks.length) return isLanePlanned(track) ? 'todo' : 'idea';
  const open = nodes.filter((n) => !n.archived && n.reviewStatus !== 'done');
  if (!open.length && tasks.every((t) => t.status === 'done')) return 'done';
  if (!open.length && tasks.length && tasks.every((t) => t.status === 'pending' || t.status === 'done')) return 'todo';
  const now = Date.now();
  let last = Math.max(Number(track.createdAt) || 0, Number(track.origin && track.origin.at) || 0);
  for (const n of open) {
    if (BUSY.has(n.liveState) || (n.reviewStatus === 'waiting' && Number(n.waitingUntil) > now)) return 'active';
    last = Math.max(last, Number(n.lastPostAt) || 0, Number(n.updatedAt) || 0, Number(n.last) || 0);
  }
  for (const t of tasks) last = Math.max(last, Number(t.updatedAt) || 0);
  return now - last > STALE_DAYS * 86400e3 ? 'stalled' : 'active';
}

export function laneStateBadgeText(st) {
  if (st === 'done') return '✓ 已收口';
  if (st === 'todo') return '☐ 待办';
  if (st === 'idea') return '◌ 构想';
  if (st === 'active') return '● 推进中';
  if (st === 'stalled') return '⚠ 停滞';
  return LANE_STATE_LABEL[st] || st;
}

// Extract trailing date/version/size tag into a crisp header badge and strip redundant "待办：" prefix on forks.
export function parseLaneTitle(rawName, isFork = false) {
  let title = String(rawName || '').trim();
  if (isFork) title = title.replace(TODO_PREFIX_RE, '').trim();
  let badge = '';
  const m = title.match(/[（(]([^）)]+)[）)]$/);
  if (m) {
    const inside = m[1].trim();
    if (!isFork && (/\d{2}-\d{2}/.test(inside) || /PPT|v\d+\.\d+/i.test(inside))) {
      const dm = inside.match(/\d{2}-\d{2}(?:~\d{2}(?:-\d{2})?)?/);
      badge = dm ? dm[0] : inside.replace(/\s*登记$/, '');
      title = title.slice(0, m.index).trim();
    } else if (isFork && (/24\s*GB|101\s*s|v\d+\.\d+/i.test(inside))) {
      badge = inside;
      title = title.slice(0, m.index).trim();
    }
  }
  return { title: title || rawName || '', badge };
}

export function cleanLaneDesc(raw) {
  return String(raw || '')
    .replace(/^(已完成|未开工|未实现|未做|未处理|估算，未测)[。：:,，\s]*/u, '')
    .trim();
}

export function miniIcon(kind) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('class', 'pm-rm-ico');
  s.setAttribute('viewBox', '0 0 12 12');
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.3');
  const add = (tag, attrs) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    s.appendChild(el);
  };
  if (kind === 'doc') {
    add('path', { d: 'M2.5 1.5 H7.5 L9.5 3.5 V10.5 H2.5 Z' });
    add('path', { d: 'M4 6 H8 M4 8.2 H7' });
  } else if (kind === 'art') {
    add('path', { d: 'M2 3.5 L6 1.5 L10 3.5 V8.5 L6 10.5 L2 8.5 Z' });
    add('path', { d: 'M2 3.5 L6 5.5 L10 3.5 M6 5.5 V10.5' });
  } else if (kind === 'fork') {
    add('circle', { cx: '3', cy: '2.5', r: '1.3' });
    add('circle', { cx: '3', cy: '9.5', r: '1.3' });
    add('circle', { cx: '9', cy: '6', r: '1.3' });
    add('path', { d: 'M3 3.8 V8.2 M3 6 H7.7' });
  }
  return s;
}

// Build parent -> children map for all non-main tracks.
export function buildTrackTree(tracks) {
  const list = (Array.isArray(tracks) ? tracks : []).filter((t) => t && t.id !== 'main');
  const byId = new Map(list.map((t) => [t.id, t]));
  const spine = [];
  const childrenMap = new Map();
  const seen = new Set();
  for (const t of list) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const rawParent = t.visual ? t.parentTrackId : '';
    const pid = rawParent && rawParent !== t.id && byId.has(rawParent) ? rawParent : 'main';
    if (pid === 'main') {
      spine.push(t);
    } else {
      if (!childrenMap.has(pid)) childrenMap.set(pid, []);
      childrenMap.get(pid).push(t);
    }
  }
  return { spine, childrenMap, byId };
}

// [{ track, depth }]: main first, then every lane right after its parent.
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
  for (const t of list) walk(t, 1);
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
