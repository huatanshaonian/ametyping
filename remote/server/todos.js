// 重要计划 / 待办: the things worth keeping track of. They come from a daily report's loose ends you starred
// ("设为重要") or are typed in on the desktop widget; each morning's report checks the open ones against the day's
// conversations and ticks off what got done (summary/generate.js). Loose ends you did not star stay in their day's
// report only.
//   <dataDir>/todos.json   [{ id, text, project, due, created, from: { date } | null, lit: { key, page } | undefined, done, doneAt, doneBy, evidence }]
//                          + list?, star?, steps?: [{ id, text, done }]
// (lit: put in from a note on a paper in 文献 › 深读 -- the paper's Zotero key and the page, to open it there again)
// Plans are sorted into lists (todo-lists.js; no "list" = the first one, so plans from before lists and those put in
// from elsewhere need no change), may be starred (重要), and may have numbered steps (todo-steps.js).
'use strict';
const path = require('path');
const crypto = require('crypto');
const { createTodoLists, MAIN } = require('./todo-lists');
const steps = require('./todo-steps');
const { readJsonSafe, writeJsonAtomic } = require('./lib/json-store');

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const NOTE_ID = /^[0-9a-f]{12}$/;
const MAX = 500;

// Split a linked notepad file into its title first-line and plain-text body shown under the plan.
// If the user edited the note in 记事本 down to a single body line, fall back safely without dropping text.
function splitPlanNote(rawText, planTitle = '') {
  const norm = String(rawText || '').replace(/\r\n/g, '\n');
  if (!norm) return { header: String(planTitle || '').trim(), body: '' };
  const nl = norm.indexOf('\n');
  if (nl < 0) {
    const t = String(planTitle || '').trim();
    if (t && norm.trim() === t) return { header: norm, body: '' };
    return { header: '', body: norm };
  }
  const header = norm.slice(0, nl);
  let rest = norm.slice(nl + 1);
  if (rest.startsWith('\n')) rest = rest.slice(1);
  return { header, body: rest };
}

function joinPlanNote(header, body, planTitle = '') {
  const h = String(header || planTitle || '无标题').replace(/\r?\n/g, ' ').trim().slice(0, 120) || '无标题';
  const b = String(body || '').replace(/\r\n/g, '\n');
  return b ? `${h}\n\n${b}` : `${h}\n`;
}

function createTodos({ dataDir, notes = null, onChange = () => {}, audit = () => {} }) {
  const file = path.join(dataDir, 'todos.json');
  const raw = readJsonSafe(file, []);
  let items = Array.isArray(raw) ? raw : [];
  const lists = createTodoLists({ dataDir, onChange });
  const save = () => { writeJsonAtomic(file, items, { mode: 0o600 }); onChange(); };
  const str = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');

  const list = () => items;
  const open = () => items.filter((t) => !t.done);

  function add(d) {
    const text = str(d.text, 300);
    if (!text) return { ok: false, msg: '内容是空的' };
    const from = d.from && DAY.test(d.from.date) ? { date: d.from.date } : null;
    // the same loose end starred twice is one item
    if (from && items.some((t) => t.from && t.from.date === from.date && t.text === text)) return { ok: true, dup: true };
    if (items.length >= MAX) items = items.filter((t) => !t.done || Date.now() - (t.doneAt || 0) < 90 * 86400e3);
    const t = { id: crypto.randomBytes(6).toString('hex'), text, project: str(d.project, 60), due: DAY.test(d.due) ? d.due : '', created: Date.now(), from, done: false };
    if (typeof d.list === 'string' && d.list !== MAIN && lists.has(d.list)) t.list = d.list;
    if (d.star === true) t.star = true;
    const st = steps.initial(d.steps); if (st.length) t.steps = st;
    if (d.lit && /^[A-Z0-9]{8}$/.test(d.lit.key)) t.lit = { key: d.lit.key, page: Math.max(0, Math.min(100000, Math.round(+d.lit.page || 0))) };
    items.push(t); save();
    return { ok: true, item: t };
  }
  function update(d) {
    const t = items.find((x) => x.id === d.id);
    if (!t) return { ok: false, msg: '找不到这一条' };
    if (typeof d.text === 'string' && str(d.text, 300)) t.text = str(d.text, 300);
    if (typeof d.due === 'string') t.due = DAY.test(d.due) ? d.due : '';
    if (typeof d.list === 'string' && (d.list === MAIN || lists.has(d.list))) { if (d.list === MAIN) delete t.list; else t.list = d.list; }
    if (typeof d.star === 'boolean') { if (d.star) t.star = true; else delete t.star; }
    if (typeof d.noteId === 'string') { if (NOTE_ID.test(d.noteId)) t.noteId = d.noteId; else if (d.noteId === '') delete t.noteId; }
    if (typeof d.done === 'boolean' && d.done !== t.done) Object.assign(t, d.done ? { done: true, doneAt: Date.now(), doneBy: 'user' } : { done: false, doneAt: 0, doneBy: '', evidence: '' });
    save();
    return { ok: true, item: t };
  }
  function remove(id) { const n = items.length; items = items.filter((t) => t.id !== id); if (items.length !== n) save(); return { ok: items.length !== n }; }
  // a step under a plan: { id, op, sid, text, done, to, at }
  function step(d) {
    const t = items.find((x) => x.id === d.id);
    if (!t) return { ok: false, msg: '找不到这个计划' };
    const r = steps.change(t, d);
    if (r.ok) save();
    return r;
  }
  // the lists; deleting one deletes its plans
  function changeList(d) {
    return lists.change(d, (id) => { const n = items.length; items = items.filter((t) => t.list !== id); if (items.length !== n) save(); return n - items.length; });
  }
  // the morning report found it done
  function complete(id, date, evidence) {
    const t = items.find((x) => x.id === id && !x.done);
    if (!t) return false;
    Object.assign(t, { done: true, doneAt: Date.now(), doneBy: 'report:' + date, evidence: str(evidence, 200) });
    save();
    return true;
  }

  // Linked 记事本 note for a plan: lazy-created on first non-empty write, deleted plan keeps its note intact.
  function getNote(planId) {
    const t = items.find((x) => x.id === planId);
    if (!t) return { ok: false, msg: '找不到这个计划' };
    if (!notes) return { ok: false, msg: '记事本服务未就绪' };
    if (!t.noteId) return { ok: true, note: null };
    const n = notes.get(t.noteId);
    if (!n) return { ok: true, note: null, missing: true };
    const { header, body } = splitPlanNote(n.text, t.text);
    return { ok: true, note: { id: n.id, title: n.title, updated: n.updated, header, body } };
  }

  function saveNote(d) {
    const t = items.find((x) => x.id === d.id);
    if (!t) return { ok: false, msg: '找不到这个计划' };
    if (!notes) return { ok: false, msg: '记事本服务未就绪' };
    const body = typeof d.body === 'string' ? d.body.replace(/\r\n/g, '\n') : '';
    const existing = t.noteId ? notes.get(t.noteId) : null;

    if (!existing) {
      if (!body.trim()) return { ok: true, note: null };
      const text = joinPlanNote(t.text, body, t.text);
      const r = notes.save({ text });
      if (!r || !r.ok) return r || { ok: false, msg: '保存笔记失败' };
      t.noteId = r.id;
      save();
      return { ok: true, note: { id: r.id, title: t.text, updated: r.updated, header: t.text, body }, item: t };
    }

    const { header } = splitPlanNote(existing.text, t.text);
    const keepHeader = header || t.text;
    const text = joinPlanNote(keepHeader, body, t.text);
    const base = Number.isFinite(+d.base) && +d.base > 0 ? +d.base : undefined;
    const r = notes.save({ id: existing.id, text, base });
    if (!r || !r.ok) return r || { ok: false, msg: '保存笔记失败' };
    if (r.conflict) {
      return {
        ok: true,
        conflict: true,
        conflictId: r.id,
        note: { id: existing.id, title: existing.title, updated: existing.updated, header: keepHeader, body },
        item: t,
      };
    }
    return { ok: true, note: { id: r.id, title: keepHeader, updated: r.updated, header: keepHeader, body }, item: t };
  }

  // the web API (same-origin POSTs are checked by server.js); true when handled
  async function handle(req, res, p, ip, json, readBody, url) {
    if (req.method === 'GET' && p === '/api/todos') { json(res, 200, { items, lists: lists.all() }); return true; }
    if (req.method === 'GET' && p === '/api/todos/note') {
      const id = String((url && url.searchParams && url.searchParams.get('id')) || '');
      json(res, 200, getNote(id));
      return true;
    }
    if (req.method === 'POST' && p === '/api/todos/note') {
      let d = {}; try { d = JSON.parse(await readBody(req, 1.5e6)); } catch {}
      if (!d || typeof d !== 'object') d = {};
      const r = saveNote(d);
      if (r.ok && r.note) audit('todo-note', ip, r.note.id);
      json(res, 200, r);
      return true;
    }
    const m = /^\/api\/todos\/(add|update|delete|step|list)$/.exec(p);
    if (req.method !== 'POST' || !m) return false;
    let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
    if (!d || typeof d !== 'object') d = {};
    const r = m[1] === 'add' ? add(d) : m[1] === 'update' ? update(d) : m[1] === 'step' ? step(d) : m[1] === 'list' ? changeList(d) : remove(String(d.id || ''));
    if (r.ok) audit('todo-' + p.split('/').pop(), ip);
    json(res, 200, r);
    return true;
  }
  return { list, open, add, update, remove, complete, step, lists: () => lists.all(), changeList, getNote, saveNote, handle };
}

module.exports = { createTodos, splitPlanNote, joinPlanNote };
