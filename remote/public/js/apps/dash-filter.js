// 糖糖看板's top toolbar (search + 活动 / 全部 + 运行中 / 待确认 + 角色 dropdown) and left provider icon rail.
//   活动: sessions still running (any state but history / ended), active in the last 24 hours, or pinned -- not the terminal
//         a background session was moved from (its old history is under 全部)
//   全部: everything stored
//   search: over everything -- names, projects, machines and the last line at once, then the conversations' full text
//   on the server (/api/search?scope=sessions); a session found by its text shows the matching passage
import { h, prefs } from '../util.js';

const RECENT = 24 * 3600e3;
const DEBOUNCE = 300;

const ROLE_KEYS = ['master', 'worker', 'verifier', 'solo'];
const ROLE_LABELS = { master: 'Master', worker: 'Worker', verifier: 'Verifier', solo: '独立' };
const PROV_KEYS = ['claude', 'codex', 'opencode', 'agy'];
const PROV_META = {
  claude: { cls: 'cla', label: 'Claude Code' },
  codex: { cls: 'cdx', label: 'Codex' },
  opencode: { cls: 'opn', label: 'OpenCode' },
  agy: { cls: 'agy', label: 'Antigravity (agy)' },
};
const WORKING_STATES = new Set(['message', 'thinking', 'reading', 'error']);

function provOfId(id) {
  const s = String(id || '');
  if (s.startsWith('codex:')) return 'codex';
  if (s.startsWith('opencode:')) return 'opencode';
  if (s.startsWith('agy:')) return 'agy';
  if (s.startsWith('kiro:')) return 'kiro';
  return 'claude';
}

export function createFilter({ onChange, onPermJump, onToggleStarred }) {
  let view = prefs.get('dash.view', 'active') === 'all' ? 'all' : 'active';
  const savedRoles = prefs.get('dash.roles', []);
  const activeRoles = new Set(Array.isArray(savedRoles) ? savedRoles.filter((r) => ROLE_KEYS.includes(r)) : []);
  const savedProvs = prefs.get('dash.provs', []);
  const activeProvs = new Set(Array.isArray(savedProvs) ? savedProvs.filter((p) => PROV_KEYS.includes(p)) : []);
  let onlyPerms = !!prefs.get('dash.onlyPerms', false);
  let onlyWorking = !!prefs.get('dash.onlyWorking', false);
  let roleOpen = false;
  let permCount = 0;
  let firstPermInfo = null;
  let q = '', hits = new Map(), pending = false, seq = 0, timer = null;

  // ---- Top full-width toolbar (Plan A) ----
  const input = h('input', { class: 'lsearch', type: 'search', placeholder: '搜索对话 / 项目 / 机器', maxlength: 100, spellcheck: 'false' });
  const seg = (v, text) => h('button', { class: 'seg', type: 'button', dataset: { v }, text });
  const segs = h('span', { class: 'segs' }, seg('active', '活动'), seg('all', '全部'));

  const workBtn = h('button', { class: 'dbar-btn', type: 'button', dataset: { st: 'working' }, text: '运行中', title: '只看正在执行的会话' });
  const permCntEl = h('span', { class: 'cnt', hidden: true });
  const permLblEl = h('span', { text: '待确认' });
  const permBtn = h('button', { class: 'dbar-btn', type: 'button', dataset: { st: 'perms' }, title: '只看有待确认卡片或提问的会话' }, permLblEl, permCntEl);

  const roleBtn = h('button', { class: 'dbar-btn role-btn', type: 'button', title: '按协作角色筛选（可多选）' });
  const roleAllBtn = h('button', { class: 'role-opt', type: 'button', dataset: { r: 'all' } },
    h('span', { class: 'rk' }), h('span', { text: '全部角色' }));
  const roleOptBtns = ROLE_KEYS.map((rk) => h('button', { class: 'role-opt', type: 'button', dataset: { r: rk } },
    h('span', { class: 'rk' }), h('span', { text: ROLE_LABELS[rk] })));
  const rolePop = h('div', { class: 'role-pop', hidden: true },
    roleAllBtn,
    h('div', { class: 'role-sep' }),
    ...roleOptBtns);
  const roleWrap = h('div', { class: 'role-wrap' }, roleBtn, rolePop);

  const tbRight = h('div', { class: 'tb-right' }, workBtn, permBtn, roleWrap);
  const topbar = h('div', { class: 'dash-topbar' }, input, h('span', { class: 'tb-sep-v' }), segs, tbRight);

  // ---- Left vertical provider rail (Plan C, without 活动/全部 which live in topbar) ----
  const provAllBtn = h('button', { class: 'rail-btn', type: 'button', dataset: { p: 'all' }, title: '全部客户端工具', text: '全' });
  const provBtns = PROV_KEYS.map((pk) => {
    const meta = PROV_META[pk];
    return h('button', { class: 'rail-btn', type: 'button', dataset: { p: pk }, title: `仅看 ${meta.label}（可多选）` },
      h('span', { class: 'prov ' + meta.cls }));
  });
  const starBtn = h('button', { class: 'rail-btn star-btn', type: 'button', title: '只看 ★ 星标会话', text: '★' });
  const rail = h('aside', { class: 'dash-rail', 'aria-label': '客户端工具筛选' },
    provAllBtn,
    h('span', { class: 'rail-sep' }),
    ...provBtns,
    h('span', { class: 'rail-spacer' }),
    h('span', { class: 'rail-sep' }),
    starBtn);

  // ---- Sync helpers ----
  const syncRoleUi = () => {
    const isAll = activeRoles.size === 0 || activeRoles.size === ROLE_KEYS.length;
    roleAllBtn.classList.toggle('on', isAll);
    for (const b of roleOptBtns) b.classList.toggle('on', activeRoles.has(b.dataset.r));
    roleBtn.classList.toggle('on', !isAll || roleOpen);
    if (isAll) {
      roleBtn.textContent = '角色 ▾';
    } else if (activeRoles.size === 1) {
      const only = [...activeRoles][0];
      roleBtn.textContent = `角色:${ROLE_LABELS[only]} ▾`;
    } else {
      roleBtn.textContent = `角色(${activeRoles.size}) ▾`;
    }
  };

  const syncProvUi = () => {
    const isAll = activeProvs.size === 0 || activeProvs.size === PROV_KEYS.length;
    provAllBtn.classList.toggle('on', isAll);
    for (const b of provBtns) b.classList.toggle('on', activeProvs.has(b.dataset.p));
  };

  const syncStatusUi = () => {
    workBtn.classList.toggle('on', onlyWorking);
    permBtn.classList.toggle('on', onlyPerms);
    permBtn.classList.toggle('warn-hit', permCount > 0);
    permLblEl.textContent = permCount > 0 ? '⚠ 待确认' : '待确认';
    permCntEl.hidden = permCount === 0;
    permCntEl.textContent = String(permCount);
    permBtn.title = permCount > 0 && firstPermInfo
      ? `待确认 ${permCount} 项（${firstPermInfo.machine} · ${firstPermInfo.label}）；点击筛选并直达`
      : '只看有待确认卡片或提问的会话';
  };

  const closeRolePop = () => {
    if (!roleOpen) return;
    roleOpen = false;
    rolePop.hidden = true;
    syncRoleUi();
  };

  // ---- Events ----
  roleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    roleOpen = !roleOpen;
    rolePop.hidden = !roleOpen;
    syncRoleUi();
  });
  rolePop.addEventListener('click', (e) => {
    const b = e.target.closest('.role-opt'); if (!b) return;
    const r = b.dataset.r;
    if (r === 'all') {
      activeRoles.clear();
    } else if (activeRoles.has(r)) {
      activeRoles.delete(r);
    } else {
      activeRoles.add(r);
      if (activeRoles.size === ROLE_KEYS.length) activeRoles.clear();
    }
    prefs.set('dash.roles', [...activeRoles]);
    syncRoleUi();
    onChange();
  });

  const onDocClick = (e) => {
    if (roleOpen && !roleWrap.contains(e.target)) closeRolePop();
  };
  const onDocKey = (e) => {
    if (roleOpen && e.key === 'Escape') { e.stopPropagation(); closeRolePop(); }
  };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKey);

  workBtn.addEventListener('click', () => {
    onlyWorking = !onlyWorking;
    prefs.set('dash.onlyWorking', onlyWorking);
    syncStatusUi();
    onChange();
  });

  permBtn.addEventListener('click', () => {
    const turningOn = !onlyPerms;
    onlyPerms = turningOn;
    prefs.set('dash.onlyPerms', onlyPerms);
    syncStatusUi();
    onChange();
    if (turningOn && permCount > 0 && firstPermInfo && typeof onPermJump === 'function') {
      onPermJump(firstPermInfo.key);
    }
  });

  rail.addEventListener('click', (e) => {
    const b = e.target.closest('.rail-btn'); if (!b) return;
    if (b === starBtn) {
      if (typeof onToggleStarred === 'function') onToggleStarred();
      return;
    }
    const p = b.dataset.p;
    if (!p) return;
    if (p === 'all') {
      activeProvs.clear();
    } else if (activeProvs.has(p)) {
      activeProvs.delete(p);
    } else {
      activeProvs.add(p);
      if (activeProvs.size === PROV_KEYS.length) activeProvs.clear();
    }
    prefs.set('dash.provs', [...activeProvs]);
    syncProvUi();
    onChange();
  });

  const mark = () => { for (const b of segs.children) b.classList.toggle('on', b.dataset.v === view && !q); };
  segs.addEventListener('click', (e) => {
    const b = e.target.closest('.seg'); if (!b) return;
    setView(b.dataset.v);
  });
  function setView(v) {
    view = v; prefs.set('dash.view', v);
    if (q) { input.value = ''; query(''); return; }                   // a view button also ends a search
    mark(); onChange();
  }
  function query(text) {
    q = text.trim().slice(0, 100);
    hits = new Map(); clearTimeout(timer);
    const my = ++seq;
    pending = !!q;
    mark(); onChange();
    if (!q) return;
    timer = setTimeout(async () => {
      let found = [];
      try { const r = await fetch('/api/search?scope=sessions&q=' + encodeURIComponent(q)); if (r.ok) found = (await r.json()).sessions || []; } catch {}
      if (my !== seq) return;                                          // typed on meanwhile
      for (const s of found) hits.set(s.machine + '|' + s.id, (s.hits[0] && s.hits[0].snippet) || '');
      pending = false;
      onChange();
    }, DEBOUNCE);
  }
  input.addEventListener('input', () => query(input.value));
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; query(''); } });

  syncRoleUi();
  syncProvUi();
  syncStatusUi();
  mark();

  const terms = () => q.toLowerCase().split(/\s+/).filter(Boolean);
  return {
    el: topbar,
    topbar,
    rail,
    // does this session belong in the list now? (text: what its card shows besides the name; mn: mesh node info if any)
    keep({ s, m, key, mk }, text, mn = null) {
      if (activeRoles.size > 0 && activeRoles.size < ROLE_KEYS.length) {
        const nr = mn && mn.node ? String(mn.node.role || 'worker') : '';
        const cat = !nr ? 'solo' : nr === 'master' ? 'master' : nr === 'verifier' ? 'verifier' : 'worker';
        if (!activeRoles.has(cat)) return false;
      }
      if (activeProvs.size > 0 && activeProvs.size < PROV_KEYS.length) {
        if (!activeProvs.has(provOfId(s.id))) return false;
      }
      if (onlyPerms && !(m.online && (s.perms || []).length > 0)) return false;
      if (onlyWorking && !WORKING_STATES.has(s.state)) return false;
      if (q) {
        const all = `${s.label} ${s.project || ''} ${m.machine} ${s.model || ''} ${text}`.toLowerCase();
        return terms().every((t) => all.includes(t)) || hits.has(key);
      }
      // (parked: the window of a background session -- its history is under 全部, it is not something going on)
      // (ended: closed, but its machine still lists it for a while so that it can be replied to)
      return view === 'all' || !!mk.pinned || (s.state !== 'history' && s.state !== 'ended') || (!s.parked && Date.now() - (s.last || 0) < RECENT);
    },
    setPermCount(n, firstInfo = null) {
      permCount = Math.max(0, Number(n) || 0);
      firstPermInfo = firstInfo;
      syncStatusUi();
    },
    setStarred(on) {
      starBtn.classList.toggle('on', !!on);
    },
    roles: () => [...activeRoles],
    hit: (key) => (q ? hits.get(key) : undefined),     // the passage the server found, while searching
    searching: () => !!q,
    pending: () => pending,
    query: () => q,
    view: () => view,
    setView,
    destroy() {
      clearTimeout(timer);
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKey);
    },
  };
}
