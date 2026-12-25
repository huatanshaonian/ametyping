(function () {
  'use strict';

  const MAIN = 'main';
  const VIEWS = [
    { id: ':all', name: '全部计划', mark: '◆', has: () => true },
    { id: ':star', name: '星标', mark: '★', has: (t) => !!t.star },
    { id: ':due', name: '已排期', mark: '◷', has: (t) => !!t.due },
  ];

  const $ = (id) => document.getElementById(id);
  const sideEl = $('side');
  const viewTitleEl = $('view-title');
  const viewSubEl = $('view-sub');
  const listEl = $('list');
  const bannerEl = $('banner');
  const bannerMsgEl = $('banner-msg');
  const statusEl = $('status');
  const addForm = $('add-form');
  const inText = $('in-text');
  const inDue = $('in-due');

  let items = [];
  let lists = [{ id: MAIN, name: '重要计划' }];
  let current = ':all';
  let showDone = false;
  let addingList = false;
  let busy = false;
  const openIds = new Set();
  // Per-plan note state cache: planId -> { loaded, loading, noteId, updated, body, dirty, status, err, timer }
  const noteState = new Map();

  function getNS(planId) {
    let ns = noteState.get(planId);
    if (!ns) {
      ns = { loaded: false, loading: false, noteId: '', updated: 0, body: '', dirty: false, status: '', err: false, timer: null };
      noteState.set(planId, ns);
    }
    return ns;
  }

  async function ensureNoteLoaded(t) {
    const ns = getNS(t.id);
    if (ns.loading) return;
    if (!t.noteId) {
      ns.loaded = true;
      return;
    }
    if (ns.loaded && ns.noteId === t.noteId && ns.dirty) return;
    ns.loading = true;
    const r = await api('note-get', { id: t.id }, { quiet: true, skipRender: true });
    ns.loading = false;
    if (r && r.ok) {
      ns.loaded = true;
      if (r.note) {
        if (!ns.dirty) {
          ns.body = r.note.body || '';
          ns.updated = r.note.updated || 0;
          ns.noteId = r.note.id || '';
        }
      } else if (!ns.dirty) {
        ns.body = '';
        ns.noteId = '';
        ns.updated = 0;
      }
      render();
    }
  }

  async function flushPlanNote(planId, { rerender = true } = {}) {
    const ns = noteState.get(planId);
    if (!ns) return null;
    if (ns.timer) { clearTimeout(ns.timer); ns.timer = null; }
    if (!ns.dirty) return { ok: true, note: ns.noteId ? { id: ns.noteId, updated: ns.updated, body: ns.body } : null };
    const bodySnap = ns.body;
    ns.dirty = false;
    ns.status = '保存中…';
    ns.err = false;
    updateNoteStatusDom(planId, ns);
    const r = await api('note-save', { id: planId, body: bodySnap, base: ns.updated || undefined }, { quiet: true, skipRender: true });
    if (!r || !r.ok) {
      ns.dirty = true;
      ns.status = (r && r.msg) || '保存失败';
      ns.err = true;
      updateNoteStatusDom(planId, ns);
      return r;
    }
    if (r.note) {
      ns.noteId = r.note.id || ns.noteId;
      ns.updated = r.note.updated || ns.updated;
      ns.status = r.conflict ? '已另存冲突副本' : '已同步记事本';
      ns.err = !!r.conflict;
    } else {
      ns.status = '';
      ns.err = false;
    }
    updateNoteStatusDom(planId, ns);
    if (rerender && !document.activeElement?.classList?.contains('note-ta')) render();
    return r;
  }

  function updateNoteStatusDom(planId, ns) {
    const stEl = listEl.querySelector(`.note-st[data-pid="${planId}"]`);
    if (stEl) {
      stEl.textContent = ns.status || '';
      stEl.classList.toggle('err', !!ns.err);
    }
    const openBtn = listEl.querySelector(`.note-open[data-pid="${planId}"]`);
    if (openBtn && ns.noteId) openBtn.hidden = false;
  }

  function todayStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function md(iso) {
    if (!iso || typeof iso !== 'string') return '';
    const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(iso);
    return m ? `${+m[1]}/${+m[2]}` : iso;
  }

  function listOf(t) {
    return (t && t.list && lists.some((l) => l.id === t.list)) ? t.list : MAIN;
  }

  function listName(id) {
    const found = lists.find((l) => l.id === id);
    return found ? found.name : '重要计划';
  }

  function setStatus(msg, isErr = false) {
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('err', !!isErr);
  }

  function setBanner(msg) {
    bannerMsgEl.textContent = msg || '';
    bannerEl.classList.toggle('show', !!msg);
  }

  function applyPayload(res) {
    if (res && Array.isArray(res.items)) items = res.items;
    if (res && Array.isArray(res.lists) && res.lists.length) lists = res.lists;
    if (!VIEWS.some((v) => v.id === current) && !lists.some((l) => l.id === current)) {
      current = ':all';
    }
  }

  async function api(op, data = {}, { quiet = false, skipRender = false } = {}) {
    if (!window.todoApi || !window.todoApi.call) return { ok: false, msg: 'IPC 未就绪' };
    busy = true;
    if (!quiet) setStatus('同步中…');
    try {
      const res = await window.todoApi.call(op, data);
      busy = false;
      if (!res || !res.ok) {
        const msg = (res && res.msg) || '无法连接 NAS 重要计划服务';
        setStatus('同步失败', true);
        setBanner(msg);
        return res || { ok: false, msg };
      }
      applyPayload(res);
      setBanner('');
      setStatus('');
      if (!skipRender) render();
      return res;
    } catch (e) {
      busy = false;
      const msg = (e && e.message) || '请求异常';
      setStatus('同步失败', true);
      setBanner(msg);
      return { ok: false, msg };
    }
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const ch of children) {
      if (ch === null || ch === undefined || ch === false) continue;
      node.append(typeof ch === 'string' ? document.createTextNode(ch) : ch);
    }
    return node;
  }

  function renderSidebar() {
    const openAll = items.filter((t) => !t.done);
    const today = todayStr();
    const urgentCount = openAll.filter((t) => t.due && t.due <= today).length;
    const nodes = [];

    for (const v of VIEWS) {
      const cnt = openAll.filter(v.has).length;
      const isDueWarn = v.id === ':due' && urgentCount > 0;
      nodes.push(el('button', {
        type: 'button',
        class: 'nav' + (current === v.id ? ' on' : ''),
        onclick: () => { current = v.id; render(); },
      },
        el('span', { class: 'mk', text: v.mark }),
        el('span', { class: 'nm', text: v.name }),
        cnt ? el('span', { class: 'c' + (isDueWarn ? ' warn' : ''), text: String(cnt) }) : null
      ));
    }

    nodes.push(el('div', { class: 'sep' }));
    nodes.push(el('div', { class: 'side-lbl', text: '分类列表' }));

    for (const l of lists) {
      const cnt = openAll.filter((t) => listOf(t) === l.id).length;
      nodes.push(el('button', {
        type: 'button',
        class: 'nav' + (current === l.id ? ' on' : ''),
        title: l.name,
        onclick: () => { current = l.id; render(); },
      },
        el('span', { class: 'mk', text: '☰' }),
        el('span', { class: 'nm', text: l.name }),
        cnt ? el('span', { class: 'c', text: String(cnt) }) : null
      ));
    }

    if (addingList) {
      const inp = el('input', { class: 'new-list-in', maxlength: 40, placeholder: '分类名，回车建' });
      const form = el('form', {
        class: 'new-list-form',
        onsubmit: async (e) => {
          e.preventDefault();
          const name = inp.value.trim();
          addingList = false;
          if (!name) { render(); return; }
          const r = await api('list-change', { op: 'add', name });
          if (r && r.ok && r.list && r.list.id) { current = r.list.id; render(); }
        },
      }, inp);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Escape') { addingList = false; render(); } });
      inp.addEventListener('blur', () => { setTimeout(() => { if (addingList) { addingList = false; render(); } }, 120); });
      nodes.push(form);
      sideEl.replaceChildren(...nodes);
      inp.focus();
      return;
    }

    nodes.push(el('button', {
      type: 'button',
      class: 'new-list-btn',
      text: '＋ 新建分类',
      onclick: () => { addingList = true; renderSidebar(); },
    }));
    sideEl.replaceChildren(...nodes);
  }

  function renderPlanCard(t, showListTag, today) {
    const isExpanded = openIds.has(t.id);
    const isLate = !t.done && t.due && t.due < today;
    const isSoon = !t.done && t.due && t.due === today;
    const cls = ['item', t.done ? 'done-item' : '', isLate ? 'late' : isSoon ? 'soon' : '', isExpanded ? 'open' : ''].filter(Boolean).join(' ');

    const chkBtn = el('button', {
      type: 'button',
      class: 'chk' + (t.done ? ' done' : ''),
      title: t.done ? '标回未完成' : '勾选完成',
      text: t.done ? '✓' : '',
      onclick: async (e) => {
        e.stopPropagation();
        const nextDone = !t.done;
        const r = await api('update', { id: t.id, done: nextDone });
        if (r && r.ok && nextDone && window.todoApi && window.todoApi.notifyDone) {
          window.todoApi.notifyDone(t.text);
        }
      },
    });

    const txtEl = el('div', {
      class: 'txt',
      text: t.text,
      title: '点击展开/收起步骤，双击编辑标题',
      onclick: () => {
        if (openIds.has(t.id)) { flushPlanNote(t.id, { rerender: false }); openIds.delete(t.id); }
        else { openIds.add(t.id); ensureNoteLoaded(t); }
        render();
      },
      ondblclick: (e) => {
        if (t.done) return;
        e.stopPropagation();
        const ed = el('input', { class: 'ed-in', value: t.text, maxlength: 300 });
        let settled = false;
        const finish = async (saveChange) => {
          if (settled) return;
          settled = true;
          const next = ed.value.trim();
          if (saveChange && next && next !== t.text) await api('update', { id: t.id, text: next });
          else render();
        };
        ed.addEventListener('keydown', (ke) => {
          if (ke.key === 'Enter' && !ke.isComposing) finish(true);
          else if (ke.key === 'Escape') finish(false);
        });
        ed.addEventListener('blur', () => finish(true));
        txtEl.replaceWith(ed);
        ed.focus();
        ed.select();
      },
    });

    const metaBits = [];
    if (t.due) {
      const dueLabel = isLate ? `${md(t.due)} 截止 · 逾期` : isSoon ? '今日截止' : `${md(t.due)} 截止`;
      metaBits.push(el('span', { class: 'chip' + (isLate ? ' late' : isSoon ? ' soon' : ''), text: dueLabel }));
    }
    if (t.project) {
      metaBits.push(el('span', { class: 'chip proj', text: t.project }));
    }
    const steps = Array.isArray(t.steps) ? t.steps : [];
    if (steps.length) {
      const doneN = steps.filter((s) => s.done).length;
      metaBits.push(el('span', {
        class: 'chip prog',
        text: `☰ ${doneN}/${steps.length}`,
        title: '展开/收起具体步骤',
        onclick: (e) => {
          e.stopPropagation();
          if (openIds.has(t.id)) { flushPlanNote(t.id, { rerender: false }); openIds.delete(t.id); }
          else { openIds.add(t.id); ensureNoteLoaded(t); }
          render();
        },
      }));
    }
    if (t.noteId) {
      metaBits.push(el('span', {
        class: 'chip note-tag',
        text: '✎ 笔记',
        title: '展开编辑关联笔记',
        onclick: (e) => {
          e.stopPropagation();
          openIds.add(t.id);
          ensureNoteLoaded(t);
          render();
        },
      }));
    }
    if (showListTag && listOf(t) !== MAIN) {
      metaBits.push(el('span', { text: listName(listOf(t)) }));
    }
    if (t.lit && t.lit.key) {
      metaBits.push(el('span', {
        class: 'chip lit',
        text: '文献' + (t.lit.page ? ` p.${t.lit.page}` : ''),
        title: '在网页深读中打开这篇文献',
        onclick: (e) => {
          e.stopPropagation();
          const hash = `#lit?tab=reader&citekey=${encodeURIComponent(t.lit.key)}${t.lit.page ? `&page=${t.lit.page}` : ''}`;
          if (window.todoApi && window.todoApi.openWeb) window.todoApi.openWeb(hash);
        },
      }));
    }

    const starBtn = el('button', {
      type: 'button',
      class: 'ibtn star' + (t.star ? ' on' : ''),
      text: t.star ? '★' : '☆',
      title: t.star ? '取消星标' : '标为星标重要',
      onclick: (e) => { e.stopPropagation(); api('update', { id: t.id, star: !t.star }); },
    });

    const delBtn = el('button', {
      type: 'button',
      class: 'ibtn del',
      text: '×',
      title: '删除此计划',
      onclick: (e) => {
        e.stopPropagation();
        if (confirm(`删除「${t.text}」${steps.length ? `及 ${steps.length} 条步骤` : ''}？`)) {
          api('delete', { id: t.id });
        }
      },
    });

    const mainCol = el('div', { class: 'main' },
      txtEl,
      metaBits.length ? el('div', { class: 'meta' }, ...metaBits) : null
    );
    const cardChildren = [el('div', { class: 'row' }, chkBtn, mainCol, el('div', { class: 'acts' }, starBtn, delBtn))];

    if (isExpanded) {
      const stepNodes = steps.map((st) => el('div', { class: 'st' + (st.done ? ' done' : '') },
        el('button', {
          type: 'button',
          class: 'chk' + (st.done ? ' done' : ''),
          text: st.done ? '✓' : '',
          onclick: () => api('step', { id: t.id, op: 'update', sid: st.id, done: !st.done }),
        }),
        el('span', { text: st.text }),
        el('button', {
          type: 'button',
          class: 'st-del',
          text: '×',
          title: '删除步骤',
          onclick: () => api('step', { id: t.id, op: 'delete', sid: st.id }),
        })
      ));

      if (!t.done) {
        const stIn = el('input', { class: 'st-in', maxlength: 200, placeholder: '＋ 添加具体步骤，回车保存…' });
        const stForm = el('form', {
          class: 'st-form',
          onsubmit: async (e) => {
            e.preventDefault();
            const val = stIn.value.trim();
            if (!val) return;
            stIn.value = '';
            await api('step', { id: t.id, op: 'add', text: val });
          },
        }, stIn);
        stepNodes.push(stForm);
      }

      cardChildren.push(el('div', { class: 'steps' }, ...stepNodes));

      // Linked compact notepad section under steps
      const ns = getNS(t.id);
      if (t.noteId && !ns.loaded && !ns.loading) ensureNoteLoaded(t);
      const stSpan = el('span', { class: 'note-st' + (ns.err ? ' err' : ''), 'data-pid': t.id, text: ns.loading ? '读取中…' : (ns.status || '') });
      const openNoteBtn = el('button', {
        type: 'button',
        class: 'note-open',
        'data-pid': t.id,
        text: '↗ 记事本',
        title: '在网页记事本中打开这篇笔记',
        hidden: !(t.noteId || ns.noteId),
        onclick: async (e) => {
          e.stopPropagation();
          const r = await flushPlanNote(t.id, { rerender: false });
          const nid = (r && r.note && r.note.id) || ns.noteId || t.noteId;
          if (nid && window.todoApi && window.todoApi.openWeb) {
            window.todoApi.openWeb('#notepad=' + encodeURIComponent(nid));
          }
        },
      });
      const ta = el('textarea', {
        class: 'note-ta',
        rows: 3,
        placeholder: '随手记几行笔记，自动同步到记事本…',
      });
      ta.value = ns.body || '';
      const autoGrow = () => {
        ta.style.height = 'auto';
        ta.style.height = Math.max(54, Math.min(112, ta.scrollHeight + 2)) + 'px';
      };
      requestAnimationFrame(autoGrow);
      ta.addEventListener('input', () => {
        ns.body = ta.value;
        ns.dirty = true;
        ns.status = '未保存…';
        ns.err = false;
        stSpan.textContent = ns.status;
        stSpan.classList.remove('err');
        autoGrow();
        if (ns.timer) clearTimeout(ns.timer);
        ns.timer = setTimeout(() => flushPlanNote(t.id, { rerender: false }), 800);
      });
      ta.addEventListener('blur', () => { flushPlanNote(t.id, { rerender: false }); });
      cardChildren.push(el('div', { class: 'note-box' },
        el('div', { class: 'note-hdr' }, el('b', { text: '✎ 笔记' }), stSpan, openNoteBtn),
        ta
      ));
    }

    return el('div', { class: cls }, ...cardChildren);
  }

  function render() {
    renderSidebar();
    const today = todayStr();
    const view = VIEWS.find((v) => v.id === current);
    const mine = items.filter((t) => (view ? view.has(t) : listOf(t) === current));
    const openP = mine
      .filter((t) => !t.done)
      .sort((a, b) => (b.star ? 1 : 0) - (a.star ? 1 : 0) || (a.due || '9999').localeCompare(b.due || '9999') || (a.created || 0) - (b.created || 0));
    const doneP = mine
      .filter((t) => t.done)
      .sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
    const dueUrgent = openP.filter((t) => t.due && t.due <= today).length;

    viewTitleEl.textContent = view ? view.name : listName(current);
    const subBits = [`${openP.length} 个未完成`];
    if (dueUrgent) subBits.push(`${dueUrgent} 个今日/逾期`);
    viewSubEl.textContent = subBits.join(' · ');

    const rows = [];
    if (openP.length) {
      for (const t of openP) rows.push(renderPlanCard(t, !!view, today));
    } else {
      rows.push(el('div', {
        class: 'empty',
        text: view && view.id === ':star'
          ? '当前没有标星的重要计划，点右侧 ☆ 即可加星。'
          : view && view.id === ':due'
            ? '当前没有设置截止日期的计划。'
            : '这个分类下暂无未完成计划，在下方直接输入回车添加。',
      }));
    }

    if (doneP.length) {
      rows.push(el('button', {
        type: 'button',
        class: 'done-toggle',
        text: `${showDone ? '▾' : '▸'} 已完成（${doneP.length}）`,
        onclick: () => { showDone = !showDone; render(); },
      }));
      if (showDone) {
        for (const t of doneP.slice(0, 30)) rows.push(renderPlanCard(t, !!view, today));
      }
    }

    listEl.replaceChildren(...rows);
  }

  addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = inText.value.trim();
    if (!text || busy) return;
    const data = { text, due: inDue.value || '' };
    if (current === ':star') data.star = true;
    else if (!VIEWS.some((v) => v.id === current)) data.list = current;
    const r = await api('add', data);
    if (r && r.ok) {
      inText.value = '';
      inDue.value = '';
      if (r.item && r.item.id) openIds.add(r.item.id);
      render();
      inText.focus();
    }
  });

  $('btn-refresh').addEventListener('click', () => api('list'));
  $('btn-retry').addEventListener('click', () => api('list'));
  $('btn-web').addEventListener('click', () => window.todoApi && window.todoApi.openWeb('#todo'));
  $('btn-close').addEventListener('click', async () => {
    for (const pid of openIds) await flushPlanNote(pid, { rerender: false });
    if (window.todoApi && window.todoApi.close) window.todoApi.close();
  });

  window.addEventListener('keydown', async (e) => {
    const tag = document.activeElement && document.activeElement.tagName;
    if (e.key === 'Escape' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
      for (const pid of openIds) await flushPlanNote(pid, { rerender: false });
      if (window.todoApi && window.todoApi.close) window.todoApi.close();
    }
  });

  // Titlebar drag
  const titleEl = $('title');
  let dragging = false;
  titleEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    dragging = true;
    try { titleEl.setPointerCapture(e.pointerId); } catch {}
    if (window.todoApi && window.todoApi.dragStart) window.todoApi.dragStart();
  });
  titleEl.addEventListener('pointermove', () => {
    if (dragging && window.todoApi && window.todoApi.dragMove) window.todoApi.dragMove();
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    if (window.todoApi && window.todoApi.dragEnd) window.todoApi.dragEnd();
  };
  titleEl.addEventListener('pointerup', endDrag);
  titleEl.addEventListener('pointercancel', endDrag);

  if (window.todoApi && window.todoApi.onShown) {
    window.todoApi.onShown(async () => {
      for (const ns of noteState.values()) if (!ns.dirty) ns.loaded = false;
      await api('list', {}, { quiet: false });
      for (const pid of openIds) {
        const t = items.find((x) => x.id === pid);
        if (t && t.noteId) ensureNoteLoaded(t);
      }
    });
  }

  // Initial load + QA debug hook (read-only preview helper for automated screenshots)
  window.__todoDebug = {
    setMockData: (mockItems, mockLists, expandId, mockNotes = {}) => {
      items = Array.isArray(mockItems) ? mockItems : [];
      lists = Array.isArray(mockLists) && mockLists.length ? mockLists : [{ id: MAIN, name: '重要计划' }];
      openIds.clear();
      noteState.clear();
      for (const [pid, body] of Object.entries(mockNotes || {})) {
        const it = items.find((x) => x.id === pid);
        noteState.set(pid, { loaded: true, loading: false, noteId: (it && it.noteId) || 'a1b2c3d4e5f6', updated: Date.now(), body, dirty: false, status: '已同步记事本', err: false, timer: null });
      }
      if (expandId) openIds.add(expandId);
      setBanner('');
      setStatus('');
      render();
    },
  };

  render();
  api('list', {}, { quiet: true });
})();
