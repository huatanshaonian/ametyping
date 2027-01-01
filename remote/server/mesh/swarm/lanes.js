// AmeMesh Swarm lanes: visual-only branch lanes on the roadmap. A lane records where a line of work grew from
// (parent lane, board #seq / task), the docs it carries and the nodes dispatched on it. It has no channel, no lead
// and no wake rules -- the project's own Master keeps running the work; the lane only draws and indexes it.
//
// Names are the only handle callers use. The id is an opaque random `ln-xxxxxxxx` fixed at creation (renaming keeps
// every reference); legacy readable ids still resolve. A name matches after NFKC / case / whitespace normalization.
//
// State is derived on read: idea (no plan, no node, no task), todo (planned or only pending tasks, not yet started),
// done (every node signed off -- approved or archived -- and every task done), active (otherwise, with activity in
// the last STALE_DAYS), stalled (otherwise, quiet for longer).
//
// A new name close to an existing lane is not created: the caller gets `similar` and confirms. The new lane's own
// ancestors are never compared, and each pair drops its shared leading words (cut at a separator) before the
// embedding cosine (>= SIMILAR) or, when the embedding service is unreachable, the text containment check.
'use strict';
const crypto = require('crypto');
const { cleanStr } = require('../helpers');

const MAX_LANES = 200;        // visual lanes per project (sub-project tracks keep their own cap of 24)
const FIND_LIMIT = 30;
const HANDOFF_DEPTH = 6;
const SUMMARY_MAX = 160;
const DESC_MAX = 4000;
// Qwen3-Embedding-4B, first 1024 dims, on names with the shared prefix removed. 2027-01-02, 23 hand-labelled name
// pairs from the VVD project: 9/10 same-direction pairs >= 0.70 (the miss: EFIE 预条件 / 积分方程预条件 0.633) and
// 1/13 different-direction pairs >= 0.70 (ACA 预条件调研 / ACA 预条件实现 0.761). Without prefix removal 7/13 asked.
const SIMILAR = 0.70;
const EMBED_DIMS = 1024;
const EMBED_TIMEOUT_MS = 2000;
const STALE_DAYS = 3;
const BUSY_STATES = new Set(['thinking', 'working', 'reading', 'message']);
const SEP_RE = /[\s:：/\\\-_·、，,（(）)[\]【】|]/;

const normName = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const MAIN_NAMES = new Set(['main', '主线']); // the main track is synthesized on read and may be missing from proj.tracks
const TODO_PREFIX_RE = /^\s*待办[:：]/;
const isLanePlanned = (track) => (typeof track.planned === 'boolean' ? track.planned : TODO_PREFIX_RE.test(String(track.name || '')));

// The two names without their shared leading words: "待办：FDTD 步进核微调" / "待办：FDTD 共形几何" -> "步进核微调" / "共形几何".
// Cut only at a separator so a Chinese word is never split ("FEKO 参照" / "FEKO 参考解" -> "参照" / "参考解").
function dropSharedPrefix(a, b) {
  const x = String(a || '').normalize('NFKC');
  const y = String(b || '').normalize('NFKC');
  let i = 0;
  while (i < x.length && i < y.length && x[i].toLowerCase() === y[i].toLowerCase()) i++;
  let cut = 0;
  for (let j = 0; j < i; j++) if (SEP_RE.test(x[j])) cut = j + 1;
  if (i === x.length || i === y.length) cut = i; // the shorter name is all prefix ("降阶模型" / "降阶模型调研"): containment
  const tail = (s) => s.slice(cut).replace(/^[\s:：/\\\-_·、，,]+/, '').trim();
  return [tail(x), tail(y)];
}

function createSwarmLanes(ctx) {
  const { data, save, enrichProject, resolveCaller } = ctx;
  const vecCache = new Map(); // sha1(normalized text) -> Float32Array (EMBED_DIMS, L2-normalized); rebuilt after restart

  const posInt = (v) => {
    const n = parseInt(v, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  };

  function newLaneId(proj) {
    let id;
    do id = `ln-${crypto.randomBytes(4).toString('hex')}`; while ((proj.tracks || []).some((t) => t && t.id === id));
    return id;
  }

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

  // ref: a lane name (normalized exact match), or an existing id (legacy / internal). Never fuzzy.
  function findTrack(proj, ref) {
    const tracks = (Array.isArray(proj.tracks) ? proj.tracks : []).filter(Boolean);
    const raw = cleanStr(ref, 48);
    if (!raw) return null;
    const want = normName(raw);
    return tracks.find((t) => normName(t.name) === want) || tracks.find((t) => t.id === raw.toLowerCase()) || null;
  }

  const nameOf = (proj, id) => ((proj.tracks || []).find((t) => t && t.id === id) || {}).name || (id === 'main' ? '主线' : id);

  // The lane ids a new lane under `parentId` must not be compared with: the parent and its ancestors.
  function ancestorIds(proj, parentId) {
    const out = new Set();
    let cur = parentId;
    while (cur && !out.has(cur)) {
      out.add(cur);
      const t = (proj.tracks || []).find((x) => x && x.id === cur);
      cur = t && t.visual ? t.parentTrackId : '';
    }
    return out;
  }

  async function vectorsFor(texts) {
    const client = typeof ctx.getEmbed === 'function' ? (ctx.getEmbed() || {}).client : null;
    if (!client || typeof client.embed !== 'function') return null;
    const key = (n) => crypto.createHash('sha1').update(normName(n)).digest('hex');
    const missing = [...new Set(texts.filter((n) => !vecCache.has(key(n))))];
    if (missing.length) {
      const { vectors } = await client.embed(missing, { timeoutMs: EMBED_TIMEOUT_MS });
      missing.forEach((n, i) => {
        const v = vectors[i];
        const len = Math.min(v.length, EMBED_DIMS);
        let s = 0;
        for (let j = 0; j < len; j++) s += v[j] * v[j];
        const inv = s > 0 ? 1 / Math.sqrt(s) : 0;
        const out = new Float32Array(len);
        for (let j = 0; j < len; j++) out[j] = v[j] * inv;
        vecCache.set(key(n), out);
      });
    }
    return new Map(texts.map((n) => [n, vecCache.get(key(n))]));
  }

  // Existing lanes whose name is close to `name`: [{ name, score }] (score null = one name contains the other).
  async function similarLanes(proj, name, skip) {
    const pairs = (proj.tracks || []).filter((t) => t && t.id !== 'main' && t.name && !skip.has(t.id))
      .map((t) => ({ t, parts: dropSharedPrefix(name, t.name) }));
    if (!pairs.length) return [];
    const out = [];
    const rest = [];
    for (const p of pairs) { // one name is the other plus more words ("FDTD" / "FDTD 其余开销"): ask
      if (!p.parts[0] || !p.parts[1]) out.push({ name: p.t.name, score: null });
      else rest.push(p);
    }
    let scored = false;
    if (rest.length) {
      try {
        const vecs = await vectorsFor(rest.flatMap((p) => p.parts));
        if (vecs) {
          scored = true;
          for (const p of rest) {
            const a = vecs.get(p.parts[0]);
            const b = vecs.get(p.parts[1]);
            let s = 0;
            for (let j = 0; j < Math.min(a.length, b.length); j++) s += a[j] * b[j];
            if (s >= SIMILAR) out.push({ name: p.t.name, score: Math.round(s * 1000) / 1000 });
          }
        }
      } catch {} // service down / timeout: fall through to text containment, never block
      if (!scored) {
        for (const p of rest) {
          const [x, y] = p.parts.map(normName);
          if (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x))) out.push({ name: p.t.name, score: null });
        }
      }
    }
    return out.sort((a, b) => (b.score ?? 1) - (a.score ?? 1)).slice(0, 3);
  }

  function clipWarn(raw, max, label) {
    const src = typeof raw === 'string' ? raw.trim() : '';
    const value = cleanStr(src, max);
    const warning = src.length > max ? `${label}超过 ${max} 字（原 ${src.length} 字），已在第 ${max} 字处截断` : '';
    return { value, warning };
  }

  // spec: a lane name, or { name, parent, seq, taskId, summary, desc, docs, planned, done }.
  // Returns { ok, track, created, warning? } or { ok: true, pending: true, similar } when a close lane exists and !confirmNew.
  async function ensureLane(proj, spec, by = '', machine = '', { confirmNew = false, fromUi = false } = {}) {
    const s = typeof spec === 'string' ? { name: spec } : (spec && typeof spec === 'object' ? spec : {});
    const name = cleanStr(s.name, 48);
    if (!name) return { ok: false, msg: '泳道名称不能为空' };
    proj.tracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    let track = findTrack(proj, name);
    if ((track && track.id === 'main') || MAIN_NAMES.has(normName(name))) return { ok: false, msg: '主线不是分支：不挂分支就不传 lane' };
    const sumClip = clipWarn(s.summary, SUMMARY_MAX, '一句话总结(summary)');
    const descClip = clipWarn(s.desc, DESC_MAX, '展开说明(desc)');
    const warnings = [sumClip.warning, descClip.warning].filter(Boolean);
    let created = false;
    if (!track) {
      if (proj.tracks.filter((t) => t && t.visual).length >= MAX_LANES) return { ok: false, msg: `项目分支泳道已达上限（${MAX_LANES}）` };
      const parent = findTrack(proj, s.parent || s.parentTrackId);
      const parentId = parent ? parent.id : 'main';
      if (!confirmNew) {
        const similar = await similarLanes(proj, name, ancestorIds(proj, parentId));
        if (similar.length) return { ok: true, pending: true, asked: name, similar };
      }
      track = {
        id: newLaneId(proj),
        name,
        visual: true,
        parentTrackId: parentId,
        ...(typeof s.planned === 'boolean' ? { planned: s.planned } : {}),
        ...(typeof s.done === 'boolean' ? { manualDone: s.done } : {}),
        ...(fromUi ? { createdByUser: true } : {}),
        channel: 'main',
        leadNodeId: '',
        ...(sumClip.value ? { summary: sumClip.value } : {}),
        desc: descClip.value,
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
    } else if (track.visual) {
      const incomingDocs = normalizeDocs(s.docs, machine);
      if (track.createdByUser && !fromUi) {
        const wantsSum = typeof s.summary === 'string' && s.summary.trim() && sumClip.value !== (track.summary || '');
        const wantsDesc = typeof s.desc === 'string' && s.desc.trim() && descClip.value !== (track.desc || '');
        if (wantsSum || wantsDesc || incomingDocs.length) {
          return { ok: false, userOwned: true, msg: '这条泳道分支由用户创建，Master/Agent 不能修改其名称、总结、说明、归属或文档；仅可调整状态（planned=true/false 或 done=true/false）或挂接节点推进。' };
        }
        if (typeof s.planned === 'boolean') track.planned = s.planned;
        if (typeof s.done === 'boolean') track.manualDone = s.done;
        return { ok: true, track, created: false };
      }
      if (typeof s.summary === 'string') {
        if (sumClip.value) track.summary = sumClip.value;
        else delete track.summary;
      }
      if (typeof s.desc === 'string' && s.desc.trim()) track.desc = descClip.value;
      if (typeof s.planned === 'boolean') track.planned = s.planned;
      if (typeof s.done === 'boolean') track.manualDone = s.done;
    }
    mergeDocs(track, normalizeDocs(s.docs, machine));
    return { ok: true, track, created, ...(warnings.length ? { warning: warnings.join('；') } : {}) };
  }

  const askMsg = (asked, similar, how) => `已有相近的泳道分支：${similar.map((x) => `「${x.name}」${x.score != null ? `（相似度 ${x.score}）` : '（名字互相包含）'}`).join('、')}，`
    + `「${asked}」暂未建立。${how}`;

  // The node a lane was inherited from along handoff edges (<alias>-r2 keeps its predecessor's lane), or null.
  function laneSource(proj, node) {
    let cur = node;
    for (let i = 0; cur && i < HANDOFF_DEPTH; i++) {
      if (cur.lane) return cur;
      const edge = (proj.edges || []).find((e) => e && e.type === 'handoff' && e.to === cur.id);
      cur = edge ? (proj.nodes || []).find((n) => n && n.id === edge.from) : null;
    }
    return null;
  }
  const laneOfNode = (proj, node) => ((laneSource(proj, node) || {}).lane || '');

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

  const laneNodes = (proj, track) => (proj.nodes || []).filter((n) => n && laneOfNode(proj, n) === track.id);
  const laneTasks = (proj, track) => (proj.tasks || []).filter((t) => t && (t.track || 'main') === track.id);
  const signedOff = (n) => Boolean(n.archived || n.reviewStatus === 'done');

  function laneState(proj, track, now = Date.now()) {
    if (track && track.manualDone === true) return 'done';
    const nodes = laneNodes(proj, track);
    const tasks = laneTasks(proj, track);
    if (!nodes.length && !tasks.length) return isLanePlanned(track) ? 'todo' : 'idea';
    const open = nodes.filter((n) => !signedOff(n));
    if (!open.length && tasks.every((t) => t.status === 'done')) return 'done';
    if (!open.length && tasks.length && tasks.every((t) => t.status === 'pending' || t.status === 'done')) return 'todo';
    let last = Math.max(Number(track.createdAt) || 0, Number(track.origin && track.origin.at) || 0);
    for (const n of open) {
      const live = typeof ctx.liveSessionOf === 'function' ? ctx.liveSessionOf(n.machine, n.sessionId) : null;
      if (live && BUSY_STATES.has(live.state)) return 'active';
      if (n.reviewStatus === 'waiting' && Number(n.waitingUntil) > now) return 'active';
      last = Math.max(last, Number(n.lastPostAt) || 0, Number(n.updatedAt) || 0, Number(live && live.last) || 0);
    }
    for (const t of tasks) last = Math.max(last, Number(t.updatedAt) || 0);
    return now - last > STALE_DAYS * 86400e3 ? 'stalled' : 'active';
  }

  function summarize(proj, track, reportSeqs) {
    const nodes = laneNodes(proj, track);
    const tasks = laneTasks(proj, track);
    const seen = new Set();
    const artifacts = [];
    const addArt = (p, from) => { if (p && !seen.has(p) && artifacts.length < 20) { seen.add(p); artifacts.push({ path: p, from }); } };
    for (const t of tasks) for (const a of t.artifacts || []) addArt(a, `任务 ${t.id}`);
    for (const n of nodes) for (const a of n.artifacts || []) addArt(a, n.alias || n.id);
    return {
      projectId: proj.id,
      projectName: proj.name || proj.id,
      id: track.id,
      name: track.name || track.id,
      kind: track.visual ? 'branch' : 'sub',
      state: laneState(proj, track),
      planned: isLanePlanned(track),
      ...(track.createdByUser ? { createdByUser: true } : {}),
      ...(track.manualDone === true ? { manualDone: true } : {}),
      parent: nameOf(proj, track.parentTrackId || 'main'),
      ...(track.summary ? { summary: track.summary } : {}),
      ...(track.desc ? { desc: track.desc } : {}),
      origin: track.origin || null,
      docs: track.docs || [],
      nodes: nodes.map((n) => {
        const src = laneSource(proj, n);
        return { alias: n.alias || n.id, role: n.role || 'worker', signedOff: signedOff(n), archived: Boolean(n.archived),
          goal: cleanStr(n.goal, 80), ...(src && src.id !== n.id ? { via: `交接自 ${src.alias || src.id}，继承其分支` } : {}) };
      }),
      tasks: { done: tasks.filter((t) => t.status === 'done').length, total: tasks.length },
      artifacts,
      ...(reportSeqs && reportSeqs.length ? { reportSeqs } : {}),
    };
  }

  function callerOf(d, readOnly = false) {
    return resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
      ...(readOnly ? { readOnly: true } : {}),
    });
  }

  async function laneAdd(d = {}) {
    const resolved = callerOf(d);
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    if (resolved.isCrossProject) return { ok: false, crossProject: true, msg: '不能在其他项目里建泳道分支；请核对 projectId。' };
    const fromUi = d._origin === 'ui';
    const by = fromUi ? '用户' : (resolved.node ? (resolved.node.alias || resolved.node.id) : '');
    const r = await ensureLane(proj, {
      name: d.name, parent: d.parent || d.parentTrackId, seq: d.seq, taskId: d.taskId, summary: d.summary, desc: d.desc, docs: d.docs,
      ...(typeof d.planned === 'boolean' ? { planned: d.planned } : {}),
      ...(typeof d.done === 'boolean' ? { done: d.done } : {}),
    }, by, (resolved.node && resolved.node.machine) || cleanStr(d.fromMachine || d.machine, 60), { confirmNew: d.confirmNew === true, fromUi });
    if (!r.ok) return r;
    if (r.pending) {
      return { ok: true, created: false, needsConfirm: true, asked: r.asked, similar: r.similar,
        msg: askMsg(r.asked, r.similar, '是同一方向就用 lane_add(name=<已有分支名>, docs=...) 补挂文档；确实是新方向就加 confirmNew=true 再调一次。') };
    }
    save();
    return { ok: true, created: r.created, ...(r.warning ? { warning: r.warning } : {}), lane: summarize(proj, r.track), project: enrichProject(proj) };
  }

  // Hang existing nodes on a lane (after a similar-name ask, a spawn without lane, or a backfill); lane="" detaches.
  async function laneAttach(d = {}) {
    const resolved = callerOf(d);
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    if (resolved.isCrossProject) return { ok: false, crossProject: true, msg: '不能改其他项目的泳道分支；请核对 projectId。' };
    const refs = [...new Set([...(Array.isArray(d.targetNodeIds) ? d.targetNodeIds : []), d.targetNodeId]
      .map((x) => cleanStr(x, 60)).filter(Boolean))].slice(0, 50);
    if (!refs.length) return { ok: false, msg: '没说要挂哪个节点（targetNodeId 或 targetNodeIds）' };
    const nodes = refs.map((ref) => (proj.nodes || []).find((n) => n && (n.id === ref || n.alias === ref)));
    const missing = refs.filter((_, i) => !nodes[i]);
    if (missing.length) return { ok: false, msg: `找不到节点：${missing.join('、')}（没有改动）` };
    const who = nodes.map((n) => n.alias || n.id).join('、');
    const laneRef = typeof d.lane === 'string' ? d.lane : cleanStr(d.name, 48);
    if (!cleanStr(laneRef, 48)) {
      for (const n of nodes) { delete n.lane; n.updatedAt = Date.now(); }
      save();
      return { ok: true, msg: `已把 ${who} 从泳道分支上取下`, project: enrichProject(proj) };
    }
    const by = resolved.node ? (resolved.node.alias || resolved.node.id) : '';
    const r = await ensureLane(proj, { name: laneRef, parent: d.parent, seq: d.seq, docs: d.docs }, by, nodes[0].machine || '', { confirmNew: d.confirmNew === true });
    if (!r.ok) return r;
    if (r.pending) {
      return { ok: true, needsConfirm: true, asked: r.asked, similar: r.similar,
        msg: askMsg(r.asked, r.similar, '是同一方向就把 lane 换成已有分支名再调一次；确实是新方向就加 confirmNew=true。') };
    }
    for (const n of nodes) { n.lane = r.track.id; n.updatedAt = Date.now(); }
    save();
    return { ok: true, created: r.created, msg: `已把 ${who} 挂到「${r.track.name}」`, lane: summarize(proj, r.track), project: enrichProject(proj) };
  }

  function familyOf(proj) {
    const all = Array.isArray(data && data.projects) ? data.projects : [];
    const rootId = proj.parentId || proj.id;
    return all.filter((p) => p && (p.id === rootId || p.parentId === rootId));
  }

  function laneFind(d = {}) {
    const proj = callerOf(d, true).project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    const scope = cleanStr(d.scope, 10) === 'family' ? 'family' : 'project';
    const state = ['idea', 'todo', 'active', 'stalled', 'done'].includes(d.state) ? d.state : 'all';
    const words = cleanStr(d.query, 200).toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (const p of scope === 'family' ? familyOf(proj) : [proj]) {
      for (const tr of Array.isArray(p.tracks) ? p.tracks : []) {
        if (!tr || tr.id === 'main') continue;
        if (state !== 'all' && laneState(p, tr) !== state) continue;
        if (words.length) {
          const hay = [tr.name, tr.summary, tr.desc, ...(tr.docs || []).flatMap((x) => [x.path, x.note]),
            ...laneNodes(p, tr).flatMap((n) => [n.alias, n.goal])].filter(Boolean).join(' ').toLowerCase();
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

  // After a successful mesh_spawn(lane=...): hang the new node on the lane. A similar-but-different name never blocks
  // the spawn: the node runs unhung and the result carries laneConfirm for a follow-up lane_attach.
  async function attachLane(params, result) {
    const spec = params && params.lane;
    if (!spec || !result || !result.ok || !result.node) return result;
    const projId = (result.project && result.project.id) || params.projectId;
    const proj = (data.projects || []).find((p) => p && p.id === projId);
    const node = proj && (proj.nodes || []).find((n) => n && n.id === result.node.id);
    if (!node) return result;
    const master = (proj.nodes || []).find((n) => n && n.role === 'master' && !n.archived);
    const r = await ensureLane(proj, spec, master ? (master.alias || master.id) : '', node.machine || '');
    if (!r.ok) return { ...result, laneWarning: r.msg };
    if (r.pending) {
      const alias = node.alias || node.id;
      return { ...result, laneConfirm: { nodeId: node.id, asked: r.asked, similar: r.similar,
        msg: `节点已启动，但暂未挂上分支。${askMsg(r.asked, r.similar, `是同一方向就 mesh_task(action="lane_attach", targetNodeId="${alias}", lane=<已有分支名>)；确实是新方向就加 confirmNew=true。`)}` } };
    }
    node.lane = r.track.id;
    node.updatedAt = Date.now();
    save();
    return { ...result, node: { ...result.node, lane: r.track.id }, lane: summarize(proj, r.track), project: enrichProject(proj) };
  }

  async function manageLane(d = {}) {
    const action = cleanStr(d.action, 20);
    if (action === 'lane_add') return laneAdd(d);
    if (action === 'lane_attach') return laneAttach(d);
    if (action === 'lane_find') return laneFind(d);
    return { ok: false, msg: '未知的 lane 操作：' + action };
  }

  return { manageLane, attachLane, laneOfEntry, laneOfNode, laneState, findTrack };
}

module.exports = { createSwarmLanes, dropSharedPrefix };
