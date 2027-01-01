// AmeMesh Swarm lanes: visual-only branch lanes on the roadmap. A lane records where a line of work grew from
// (parent lane, board #seq / task), the docs it carries and the nodes dispatched on it. It has no channel, no lead
// and no wake rules -- the project's own Master keeps running the work; the lane only draws and indexes it.
// State is derived on read: idea (no node, no task), active (a live node or an open task), quiet (everything else).
'use strict';
const { cleanStr } = require('../helpers');

const MAX_LANES = 200;        // visual lanes per project (sub-project tracks keep their own cap of 24)
const FIND_LIMIT = 30;
const HANDOFF_DEPTH = 6;

function createSwarmLanes(ctx) {
  const { data, save, enrichProject, resolveCaller } = ctx;

  function sanitizeLaneId(raw) {
    return cleanStr(raw, 32).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  }

  const posInt = (v) => {
    const n = parseInt(v, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  };

  function normalizeDocs(raw, defaultMachine = '') {
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const out = [];
    for (const it of list.slice(0, 20)) {
      const obj = typeof it === 'string' ? { path: it } : (it && typeof it === 'object' ? it : null);
      const p = obj ? cleanStr(obj.path, 400) : '';
      if (!p) continue;
      out.push({ machine: cleanStr(obj.machine, 60) || defaultMachine, path: p, ...(cleanStr(obj.note, 200) ? { note: cleanStr(obj.note, 200) } : {}) });
    }
    return out;
  }

  function mergeDocs(track, docs) {
    track.docs = Array.isArray(track.docs) ? track.docs : [];
    for (const doc of docs) { // an entry without a machine matches the same path on any machine
      const same = track.docs.find((x) => x.path === doc.path && (!x.machine || !doc.machine || x.machine === doc.machine));
      if (same) {
        if (doc.note) same.note = doc.note;
        if (!same.machine && doc.machine) same.machine = doc.machine;
      } else if (track.docs.length < 20) track.docs.push(doc);
    }
  }

  function findTrack(proj, ref) {
    const tracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    const raw = cleanStr(ref, 48);
    if (!raw) return null;
    const id = sanitizeLaneId(raw);
    const low = raw.toLowerCase();
    return tracks.find((t) => t && (t.id === raw || (id && t.id === id)))
      || tracks.find((t) => t && String(t.name || '').toLowerCase() === low) || null;
  }

  // spec: a lane name / id string, or { name, id, parent, seq, taskId, desc, docs }
  function ensureLane(proj, spec, by = '', machine = '') {
    const s = typeof spec === 'string' ? { name: spec } : (spec && typeof spec === 'object' ? spec : {});
    const name = cleanStr(s.name, 48) || cleanStr(s.id, 32);
    if (!name) return { ok: false, msg: '泳道名称不能为空' };
    proj.tracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    let track = findTrack(proj, s.id) || findTrack(proj, name);
    let created = false;
    if (!track && proj.tracks.filter((t) => t && t.visual).length >= MAX_LANES) {
      return { ok: false, msg: `项目分支泳道已达上限（${MAX_LANES}）` };
    }
    if (!track) {
      let id = sanitizeLaneId(s.id) || sanitizeLaneId(name) || `lane-${Date.now().toString(36).slice(-5)}`;
      while (id === 'main' || proj.tracks.some((t) => t && t.id === id)) id = `${id.slice(0, 26)}-${Math.random().toString(36).slice(2, 6)}`;
      const parent = findTrack(proj, s.parent || s.parentTrackId);
      track = {
        id,
        name,
        visual: true,
        parentTrackId: parent ? parent.id : 'main',
        channel: 'main',
        leadNodeId: '',
        desc: cleanStr(s.desc, 200),
        order: proj.tracks.length + 1,
        createdAt: Date.now(),
        origin: {
          ...(posInt(s.seq) ? { seq: posInt(s.seq) } : {}),
          ...(cleanStr(s.taskId, 40) ? { taskId: cleanStr(s.taskId, 40) } : {}),
          at: Date.now(),
          ...(cleanStr(by, 60) ? { by: cleanStr(by, 60) } : {}),
        },
        docs: [],
      };
      proj.tracks.push(track);
      created = true;
    } else if (!created && typeof s.desc === 'string' && s.desc.trim() && track.visual) {
      track.desc = cleanStr(s.desc, 200);
    }
    mergeDocs(track, normalizeDocs(s.docs, machine));
    return { ok: true, track, created };
  }

  // A node's lane; a handoff successor (`<alias>-r2`) inherits its predecessor's lane.
  function laneOfNode(proj, node) {
    let cur = node;
    for (let i = 0; cur && i < HANDOFF_DEPTH; i++) {
      if (cur.lane) return cur.lane;
      const edge = (proj.edges || []).find((e) => e && e.type === 'handoff' && e.to === cur.id);
      cur = edge ? (proj.nodes || []).find((n) => n && n.id === edge.from) : null;
    }
    return '';
  }

  // A post belongs to its author's lane; a Master post addressed to nodes of exactly one lane belongs to that lane.
  function laneOfEntry(proj, entry) {
    if (!proj || !entry) return '';
    const nodes = proj.nodes || [];
    const author = entry.nodeId ? nodes.find((n) => n && n.id === entry.nodeId) : null;
    const own = author ? laneOfNode(proj, author) : '';
    if (own) return own;
    const lanes = new Set();
    for (const id of Array.isArray(entry.targets) ? entry.targets : []) {
      const n = nodes.find((x) => x && x.id === id);
      const l = n ? laneOfNode(proj, n) : '';
      if (l) lanes.add(l);
    }
    return lanes.size === 1 ? [...lanes][0] : '';
  }

  function laneState(proj, track) {
    const nodes = (proj.nodes || []).filter((n) => n && laneOfNode(proj, n) === track.id);
    const tasks = (proj.tasks || []).filter((t) => t && (t.track || 'main') === track.id);
    if (!nodes.length && !tasks.length) return 'idea';
    if (nodes.some((n) => !n.archived) || tasks.some((t) => t.status !== 'done')) return 'active';
    return 'quiet';
  }

  function summarize(proj, track, reportSeqs) {
    const nodes = (proj.nodes || []).filter((n) => n && laneOfNode(proj, n) === track.id);
    const tasks = (proj.tasks || []).filter((t) => t && (t.track || 'main') === track.id);
    const artifacts = [...new Set([...tasks.flatMap((t) => t.artifacts || []), ...nodes.flatMap((n) => n.artifacts || [])])].slice(0, 20);
    return {
      projectId: proj.id,
      projectName: proj.name || proj.id,
      id: track.id,
      name: track.name || track.id,
      kind: track.visual ? 'branch' : 'sub',
      state: laneState(proj, track),
      parent: track.parentTrackId || 'main',
      ...(track.desc ? { desc: track.desc } : {}),
      origin: track.origin || null,
      docs: track.docs || [],
      nodes: nodes.map((n) => ({ alias: n.alias || n.id, role: n.role || 'worker', archived: Boolean(n.archived), goal: cleanStr(n.goal, 80) })),
      tasks: { done: tasks.filter((t) => t.status === 'done').length, total: tasks.length },
      artifacts,
      ...(reportSeqs && reportSeqs.length ? { reportSeqs } : {}),
    };
  }

  function laneAdd(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    if (resolved.isCrossProject) return { ok: false, crossProject: true, msg: '不能在其他项目里建泳道分支；请核对 projectId。' };
    const by = resolved.node ? (resolved.node.alias || resolved.node.id) : (d._origin === 'ui' ? '管理员' : '');
    const r = ensureLane(proj, {
      name: d.name, id: d.trackId, parent: d.parent || d.parentTrackId, seq: d.seq, taskId: d.taskId, desc: d.desc, docs: d.docs,
    }, by, (resolved.node && resolved.node.machine) || cleanStr(d.fromMachine || d.machine, 60));
    if (!r.ok) return r;
    save();
    return { ok: true, created: r.created, lane: summarize(proj, r.track), project: enrichProject(proj) };
  }

  function familyOf(proj) {
    const all = Array.isArray(data && data.projects) ? data.projects : [];
    const rootId = proj.parentId || proj.id;
    return all.filter((p) => p && (p.id === rootId || p.parentId === rootId));
  }

  function laneFind(d = {}) {
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
      readOnly: true,
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    const scope = cleanStr(d.scope, 10) === 'family' ? 'family' : 'project';
    const state = ['idea', 'active', 'quiet'].includes(d.state) ? d.state : 'all';
    const words = cleanStr(d.query, 200).toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (const p of scope === 'family' ? familyOf(proj) : [proj]) {
      for (const tr of Array.isArray(p.tracks) ? p.tracks : []) {
        if (!tr || tr.id === 'main') continue;
        if (state !== 'all' && laneState(p, tr) !== state) continue;
        if (words.length) {
          const nodes = (p.nodes || []).filter((n) => n && laneOfNode(p, n) === tr.id);
          const hay = [tr.id, tr.name, tr.desc, ...(tr.docs || []).flatMap((x) => [x.path, x.note]),
            ...nodes.flatMap((n) => [n.alias, n.goal])].filter(Boolean).join(' ').toLowerCase();
          if (!words.every((w) => hay.includes(w))) continue;
        }
        out.push({ p, tr });
      }
    }
    out.sort((a, b) => (b.tr.createdAt || 0) - (a.tr.createdAt || 0));
    const lanes = out.slice(0, FIND_LIMIT).map(({ p, tr }) => {
      const page = ctx.board.read(p.id, { limit: 200, lane: tr.id, laneOf: (e) => laneOfEntry(p, e) }).entries || [];
      return summarize(p, tr, page.filter((e) => e.kind === 'report').map((e) => e.seq).slice(-10));
    });
    return { ok: true, scope, state, total: out.length, lanes };
  }

  // After a successful mesh_spawn(lane=...): hang the new node on the lane (creating the lane when needed).
  function attachLane(params, result) {
    const spec = params && params.lane;
    if (!spec || !result || !result.ok || !result.node) return result;
    const projId = (result.project && result.project.id) || params.projectId;
    const proj = (data.projects || []).find((p) => p && p.id === projId);
    const node = proj && (proj.nodes || []).find((n) => n && n.id === result.node.id);
    if (!node) return result;
    const master = (proj.nodes || []).find((n) => n && n.role === 'master' && !n.archived);
    const r = ensureLane(proj, spec, master ? (master.alias || master.id) : '', node.machine || '');
    if (!r.ok) return { ...result, laneWarning: r.msg };
    node.lane = r.track.id;
    node.updatedAt = Date.now();
    save();
    return { ...result, node: { ...result.node, lane: r.track.id }, lane: summarize(proj, r.track), project: enrichProject(proj) };
  }

  function manageLane(d = {}) {
    const action = cleanStr(d.action, 20);
    if (action === 'lane_add') return laneAdd(d);
    if (action === 'lane_find') return laneFind(d);
    return { ok: false, msg: '未知的 lane 操作：' + action };
  }

  return { manageLane, attachLane, laneOfEntry, laneOfNode, laneState };
}

module.exports = { createSwarmLanes };
