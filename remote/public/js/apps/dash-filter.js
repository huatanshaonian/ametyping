// The top of 糖糖看板's session list: 活动 / 全部, and a search box.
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
const PROV_LABELS = { claude: 'Claude', codex: 'Codex', opencode: 'OC', agy: 'agy' };
const PROV_TITLES = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', agy: 'Antigravity (agy)' };
const WORKING_STATES = new Set(['message', 'thinking', 'reading', 'error']);

function provOfId(id) {
  const s = String(id || '');
  if (s.startsWith('codex:')) return 'codex';
  if (s.startsWith('opencode:')) return 'opencode';
  if (s.startsWith('agy:')) return 'agy';
  if (s.startsWith('kiro:')) return 'kiro';
  return 'claude';
}

export function createFilter({ onChange }) {
  let view = prefs.get('dash.view', 'active') === 'all' ? 'all' : 'active';
  const savedRoles = prefs.get('dash.roles', []);
  const activeRoles = new Set(Array.isArray(savedRoles) ? savedRoles.filter((r) => ROLE_KEYS.includes(r)) : []);
  const savedProvs = prefs.get('dash.provs', []);
  const activeProvs = new Set(Array.isArray(savedProvs) ? savedProvs.filter((p) => PROV_KEYS.includes(p)) : []);
  let onlyPerms = !!prefs.get('dash.onlyPerms', false);
  let onlyWorking = !!prefs.get('dash.onlyWorking', false);
  let q = '', hits = new Map(), pending = false, seq = 0, timer = null;

  const seg = (v, text) => h('button', { class: 'seg', type: 'button', dataset: { v }, text });
  const segs = h('span', { class: 'segs' }, seg('active', '活动'), seg('all', '全部'));
  const input = h('input', { class: 'lsearch', type: 'search', placeholder: '搜索对话', maxlength: 100, spellcheck: 'false' });

  const roleAllBtn = h('button', { class: 'rchip', type: 'button', dataset: { r: 'all' }, text: '全部' });
  const roleBtns = ROLE_KEYS.map((rk) => h('button', { class: 'rchip', type: 'button', dataset: { r: rk }, text: ROLE_LABELS[rk] }));
  const roleBar = h('div', { class: 'lroles', title: '可多选组合筛选角色（未选或全选=全部）' }, roleAllBtn, ...roleBtns);

  const provBtns = PROV_KEYS.map((pk) => h('button', { class: 'rchip pchip', type: 'button', dataset: { p: pk }, text: PROV_LABELS[pk], title: PROV_TITLES[pk] }));
  const permBtn = h('button', { class: 'rchip schip', type: 'button', dataset: { st: 'perms' }, text: '待确认', title: '只看有待确认卡片或提问的会话' });
  const workBtn = h('button', { class: 'rchip schip', type: 'button', dataset: { st: 'working' }, text: '运行中', title: '只看正在执行的会话' });
  const provBar = h('div', { class: 'lroles lprovs', title: '按工具或状态筛选（可多选组合）' }, ...provBtns, h('span', { class: 'lsep' }), permBtn, workBtn);

  const syncRoleBtns = () => {
    const isAll = activeRoles.size === 0 || activeRoles.size === ROLE_KEYS.length;
    roleAllBtn.classList.toggle('on', isAll);
    for (const b of roleBtns) b.classList.toggle('on', activeRoles.has(b.dataset.r));
  };
  const syncProvBtns = () => {
    for (const b of provBtns) b.classList.toggle('on', activeProvs.has(b.dataset.p));
    permBtn.classList.toggle('on', onlyPerms);
    workBtn.classList.toggle('on', onlyWorking);
  };
  roleBar.addEventListener('click', (e) => {
    const b = e.target.closest('.rchip'); if (!b) return;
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
    syncRoleBtns();
    onChange();
  });
  provBar.addEventListener('click', (e) => {
    const b = e.target.closest('.rchip'); if (!b) return;
    if (b.dataset.p) {
      const p = b.dataset.p;
      if (activeProvs.has(p)) activeProvs.delete(p);
      else {
        activeProvs.add(p);
        if (activeProvs.size === PROV_KEYS.length) activeProvs.clear();
      }
      prefs.set('dash.provs', [...activeProvs]);
    } else if (b.dataset.st === 'perms') {
      onlyPerms = !onlyPerms;
      prefs.set('dash.onlyPerms', onlyPerms);
    } else if (b.dataset.st === 'working') {
      onlyWorking = !onlyWorking;
      prefs.set('dash.onlyWorking', onlyWorking);
    }
    syncProvBtns();
    onChange();
  });
  syncRoleBtns();
  syncProvBtns();

  const el = h('div', { class: 'ltool-wrap' }, h('div', { class: 'ltool' }, segs, input), roleBar, provBar);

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
  mark();

  const terms = () => q.toLowerCase().split(/\s+/).filter(Boolean);
  return {
    el,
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
    roles: () => [...activeRoles],
    hit: (key) => (q ? hits.get(key) : undefined),     // the passage the server found, while searching
    searching: () => !!q,
    pending: () => pending,
    query: () => q,
    view: () => view,
    setView,
  };
}
