// One plan in the 计划 app (todo-app.js): tick, ☆ (重要), its text (click to edit), a line of what else it has (list,
// due date, steps done, where it came from), and when opened its numbered steps -- each ticked, edited, moved up or
// down, deleted -- with a box to add the next, and the plan's due date, list and 删除.
//   ctx: { open: Set of opened plan ids, showList, rerender, editing(on), focusKey, setFocus(key) }
import { h } from '../util.js';
import { confirmBox } from '../dialog.js';
import * as todos from '../todos.js';
import * as net from '../net.js';
import * as mesh from '../mesh.js';
import { openDispatchTaskDialog } from './cite-link.js';

export const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const md = (d) => `${+d.slice(5, 7)}/${+d.slice(8)}`;

// In-memory cache of plan linked notes so opening/re-rendering a plan does not lose in-flight typing
const noteCache = new Map(); // planId -> { loaded, loading, noteId, updated, body, dirty, status, err, timer }
net.on('notes', () => { for (const ns of noteCache.values()) if (!ns.dirty) ns.loaded = false; });
function noteStateOf(id) {
  let s = noteCache.get(id);
  if (!s) {
    s = { loaded: false, loading: false, noteId: '', updated: 0, body: '', dirty: false, status: '', err: false, timer: null };
    noteCache.set(id, s);
  }
  return s;
}

function noteSection(t, ctx) {
  const ns = noteStateOf(t.id);
  const stEl = h('span', { class: 'tda-nst' + (ns.err ? ' bad' : ''), text: ns.loading ? '读取中…' : (ns.status || '') });
  const openBtn = h('button', {
    type: 'button',
    class: 'tda-nopen',
    text: '↗ 在记事本打开',
    title: '在 Windose 记事本中打开这篇笔记',
    hidden: !(t.noteId || ns.noteId),
    onclick: async () => {
      await flush();
      const nid = ns.noteId || t.noteId;
      if (nid) import('./notepad.js').then((m) => m.open(nid));
    },
  });
  const ta = h('textarea', {
    class: 'field tda-nt',
    rows: 3,
    placeholder: '随手记几行笔记，自动同步到记事本…',
    dataset: { noteFor: t.id },
  });
  ta.value = ns.body || '';

  const say = (msg, bad = false) => {
    ns.status = msg || '';
    ns.err = !!bad;
    stEl.textContent = ns.status;
    stEl.classList.toggle('bad', !!bad);
  };
  const autoGrow = () => {
    ta.style.height = 'auto';
    ta.style.height = Math.max(58, Math.min(140, ta.scrollHeight + 2)) + 'px';
  };
  requestAnimationFrame(autoGrow);

  async function loadIfNeeded() {
    if (ns.loading) return;
    if (!t.noteId) { ns.loaded = true; return; }
    if (ns.loaded && ns.noteId === t.noteId && ns.dirty) return;
    ns.loading = true;
    say('读取中…');
    const r = await todos.getNote(t.id);
    ns.loading = false;
    if (r && r.ok) {
      ns.loaded = true;
      if (r.note) {
        if (!ns.dirty) {
          ns.body = r.note.body || '';
          ns.updated = r.note.updated || 0;
          ns.noteId = r.note.id || '';
          ta.value = ns.body;
          autoGrow();
        }
        openBtn.hidden = false;
      } else if (!ns.dirty) {
        ns.body = '';
        ns.noteId = '';
        ns.updated = 0;
        ta.value = '';
      }
      say('');
    } else {
      say((r && r.msg) || '读取失败', true);
    }
  }

  async function flush() {
    if (ns.timer) { clearTimeout(ns.timer); ns.timer = null; }
    if (!ns.dirty) return;
    const snap = ns.body;
    ns.dirty = false;
    say('保存中…');
    const r = await todos.saveNote(t.id, snap, ns.updated || undefined);
    if (!r || !r.ok) {
      ns.dirty = true;
      say((r && r.msg) || '保存失败', true);
      return;
    }
    if (r.note) {
      ns.noteId = r.note.id || ns.noteId;
      ns.updated = r.note.updated || ns.updated;
      openBtn.hidden = false;
      say(r.conflict ? '已另存冲突副本' : '已同步记事本', !!r.conflict);
    } else {
      say('');
    }
  }

  ta.addEventListener('focus', () => ctx.editing(true));
  ta.addEventListener('blur', async () => {
    await flush();
    ctx.editing(false);
  });
  ta.addEventListener('input', () => {
    ns.body = ta.value;
    ns.dirty = true;
    say('未保存…');
    autoGrow();
    if (ns.timer) clearTimeout(ns.timer);
    ns.timer = setTimeout(() => { flush(); }, 800);
  });
  ta.addEventListener('click', (e) => e.stopPropagation());

  if (t.noteId && (!ns.loaded || ns.noteId !== t.noteId)) loadIfNeeded();

  return h('div', { class: 'tda-note' },
    h('div', { class: 'tda-nh' }, h('b', { text: '✎ 笔记' }), stEl, openBtn),
    ta);
}

// text that turns into an input on click; save(text) when changed
function editable(cls, text, save, ctx, { max = 300, title = '点击修改', fk } = {}) {
  const el = h('span', { class: cls, text, title });
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    const ed = h('input', { class: 'field tda-ed', value: text, maxlength: max });
    let over = false;
    const end = (keep) => {
      if (over) return; over = true; ctx.editing(false);
      const v = ed.value.trim();
      if (keep && v && v !== text) save(v); else ctx.rerender();
    };
    ed.addEventListener('keydown', (k) => { if (k.key === 'Enter' && !k.isComposing) end(true); if (k.key === 'Escape') end(false); });
    ed.addEventListener('blur', () => end(true));
    ed.addEventListener('click', (k) => k.stopPropagation());
    ctx.editing(true);
    el.replaceWith(ed); ed.focus(); ed.select();
  });
  if (fk) el.dataset.fk = fk;
  return el;
}

function stepRow(t, s, i, n, ctx) {
  const move = (to) => todos.step(t.id, 'move', { sid: s.id, to });
  return h('li', { class: 'tda-s' + (s.done ? ' done' : '') },
    h('input', { type: 'checkbox', checked: s.done, title: s.done ? '标回未完成' : '完成这一条', onchange: (e) => todos.step(t.id, 'update', { sid: s.id, done: e.target.checked }) }),
    h('span', { class: 'tda-sn', text: `${i + 1}.` }),
    editable('tda-st', s.text, (v) => todos.step(t.id, 'update', { sid: s.id, text: v }), ctx, { max: 200 }),
    h('span', { class: 'tda-sb' },
      h('button', { type: 'button', class: 'tda-ib', text: '↑', title: '上移', disabled: i === 0, onclick: () => move(i - 1) }),
      h('button', { type: 'button', class: 'tda-ib', text: '↓', title: '下移', disabled: i === n - 1, onclick: () => move(i + 1) }),
      h('button', { type: 'button', class: 'tda-ib tda-x', text: '×', title: '删除这一条', onclick: () => todos.step(t.id, 'delete', { sid: s.id }) })));
}

// the opened part: steps, add a step, due date, list, delete
function details(t, ctx) {
  const steps = t.steps || [];
  const fk = 'step:' + t.id;
  const input = h('input', { class: 'field tda-sin', placeholder: `添加第 ${steps.length + 1} 条…`, maxlength: 200, dataset: { fk } });
  const add = h('form', { class: 'tda-sadd', autocomplete: 'off' }, h('span', { class: 'tda-sn', text: '＋' }), input);
  add.addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (!v) return;
    ctx.setFocus(fk);
    input.value = '';
    await todos.step(t.id, 'add', { text: v });
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); add.requestSubmit(); } });
  const due = h('input', { class: 'field tda-due', type: 'date', value: t.due || '', title: '截止日期' });
  due.addEventListener('change', () => todos.update(t.id, { due: due.value || '' }));
  const lists = todos.allLists();
  const sel = h('select', { class: 'field tda-mv', title: '移到别的分类' }, ...lists.map((l) => h('option', { value: l.id, text: l.name, selected: l.id === todos.listOf(t) })));
  sel.addEventListener('change', () => todos.update(t.id, { list: sel.value }));
  return h('div', { class: 'tda-d' },
    h('ol', { class: 'tda-steps' }, ...steps.map((s, i) => stepRow(t, s, i, steps.length, ctx))),
    t.done ? null : add,
    noteSection(t, ctx),
    h('div', { class: 'tda-dl' },
      h('label', { text: '截止 ' }, due),
      h('label', { text: '分类 ' }, sel),
      h('button', {
        type: 'button',
        class: 'btn',
        text: '🤖 转为项目共享任务',
        title: '把该计划及其子步骤派发为协同项目共享任务（mesh_task）',
        onclick: () => {
          const stepLines = steps.map((s, i) => `${i + 1}. [${s.done ? 'x' : ' '}] ${s.text}`).join('\n');
          const desc = [t.project ? `关联项目：${t.project}` : '', t.due ? `截止日期：${t.due}` : '', stepLines ? `子步骤：\n${stepLines}` : ''].filter(Boolean).join('\n');
          openDispatchTaskDialog({ title: t.text, desc, preferredProject: t.project || '' });
        },
      }),
      h('button', { type: 'button', class: 'btn tda-del', text: '删除计划', onclick: async () => {
        if (await confirmBox(`删除「${t.text}」${steps.length ? `和它的 ${steps.length} 条具体条目` : ''}？`, { title: '删除计划', ok: '删除', danger: true })) todos.remove(t.id);
      } })));
}

export function planRow(t, ctx) {
  const opened = ctx.open.has(t.id);
  const cls = t.done ? ' done' : t.due && t.due < today() ? ' late' : t.due === today() ? ' soon' : '';
  const prog = todos.progress(t);
  const matchProj = t.project ? mesh.list().find((p) => p.id === t.project || String(p.name || '').toLowerCase() === String(t.project).toLowerCase()) : null;
  const meta = [
    ctx.showList ? todos.listName(todos.listOf(t)) : '',
    matchProj ? '' : t.project,
    t.due ? md(t.due) + ' 截止' : '',
    t.done && t.doneBy && t.doneBy.startsWith('report:') ? `日报 ${md(t.doneBy.slice(7))} 判定完成` : '',
  ].filter(Boolean);
  const toggle = () => { if (opened) ctx.open.delete(t.id); else ctx.open.add(t.id); ctx.rerender(); };
  const head = h('div', { class: 'tda-ph' },
    h('button', { type: 'button', class: 'tda-ar', text: opened ? '▾' : '▸', title: opened ? '收起' : '展开具体条目', onclick: toggle }),
    h('input', { type: 'checkbox', checked: t.done, title: t.done ? '标回未完成' : '完成', onchange: (e) => todos.update(t.id, { done: e.target.checked }) }),
    h('div', { class: 'tda-pc' },
      t.done ? h('span', { class: 'tda-pt', text: t.text }) : editable('tda-pt', t.text, (v) => todos.update(t.id, { text: v }), ctx),
      meta.length || prog || matchProj || t.noteId ? h('small', { class: 'tda-pm' },
        prog ? h('b', { class: 'tda-prog', text: `☰ ${prog}`, title: '具体条目完成了几条' }) : null,
        t.noteId ? h('b', { class: 'tda-ntag', text: '✎ 笔记', title: '已关联记事本笔记，点击展开编辑' }) : null,
        matchProj ? h('button', {
          class: 'rs-link',
          type: 'button',
          style: 'margin-right:6px',
          title: `在「项目管理」中打开 ${matchProj.name}`,
          text: `↗ ${matchProj.name}`,
          onclick: (e) => {
            e.stopPropagation();
            try { location.hash = '#proj=' + encodeURIComponent(matchProj.id) + '&tab=research'; } catch {}
            import('./projects.js').then((m) => m.open(matchProj.id, { tab: 'research' })).catch(() => {});
          },
        }) : null,
        meta.join(' · ')) : null,
      t.done && t.evidence ? h('small', { class: 'tda-ev', text: t.evidence }) : null,
      t.lit ? h('button', { class: 'td-lit', type: 'button', text: '打开文献' + (t.lit.page ? ` p.${t.lit.page}` : ''),
        onclick: () => import('./lit-reader.js').then((m) => m.openReader(t.lit.key, t.lit.page || undefined)) }) : null),
    h('button', { type: 'button', class: 'tda-star' + (t.star ? ' on' : ''), text: t.star ? '★' : '☆', title: t.star ? '取消重要' : '标为重要',
      onclick: () => todos.update(t.id, { star: !t.star }) }));
  // a click on the row's empty space opens / closes it
  head.addEventListener('click', (e) => { if (e.target === head || e.target.classList.contains('tda-pc') || e.target.classList.contains('tda-pm')) toggle(); });
  return h('li', { class: 'tda-p' + cls + (opened ? ' open' : ''), dataset: { id: t.id } }, head, opened ? details(t, ctx) : null);
}
