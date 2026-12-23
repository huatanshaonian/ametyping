// 糖糖看板's session list: your groups first (sessions from any machine), then each computer's other sessions
// (the current computer on top). Pinned sessions lead their section, starred ones carry a ★, hidden ones are left out
// until you ask to see them. Right click (long press on a phone) a session, a group or the list for the menu.
// Marks and groups live on the server (js/marks.js) so every device shows the same list. Above it: 活动 / 全部 and
// the search box (dash-filter.js); the list element itself is `el`, the bar is returned as `tool`.
import { $, h, esc, ago, stateName, prefs, ctxLeft, CTX_LOW, plain, aiMark } from '../util.js';
import * as net from '../net.js';
import * as marks from '../marks.js';
import * as mesh from '../mesh.js';
import * as projects from './projects.js';
import * as ctx from '../ctxmenu.js';
import { askText, confirmBox } from '../dialog.js';
import { createFilter } from './dash-filter.js';
import { agentTag } from './dash-agents.js';

const PAGE = 50;

export function createList({ el, current, selected, onSelect, onNote }) {
  const cards = new Map(), heads = new Map(), shown = new Map();
  const collapsed = new Set(prefs.get('dash.collapsed', []));
  let showHidden = false, showQuietGroups = false, onlyStarred = prefs.get('dash.onlyStarred', false);

  const lastLine = (s) => { for (let i = (s.lines || []).length - 1; i >= 0; i--) if (s.lines[i].text) return plain(s.lines[i].text); return s.state === 'history' ? '（历史会话）' : '…'; };
  const head = (k) => { let x = heads.get(k); if (!x) { x = h('div'); heads.set(k, x); } return x; };
  const filter = createFilter({ onChange: () => { render(); el.scrollTop = 0; } });
  const permBanner = h('button', { class: 'perm-jump', type: 'button', hidden: true });
  let firstPermKey = '';
  permBanner.addEventListener('click', () => { if (firstPermKey) onSelect(firstPermKey); });
  filter.el.append(permBanner);

  function render() {
    const machines = [...net.state.sessions].sort((a, b) => (b.machine === current) - (a.machine === current));
    // Aggregate pending approvals / questions across all online sessions for one-click jump
    let totalPerms = 0, firstPerm = null;
    for (const m of machines) {
      if (!m.online) continue;
      for (const s of m.sessions) {
        const pn = (s.perms || []).length;
        if (pn > 0) {
          totalPerms += pn;
          if (!firstPerm) firstPerm = { key: m.machine + '|' + s.id, label: s.label, machine: m.machine };
        }
      }
    }
    firstPermKey = firstPerm ? firstPerm.key : '';
    permBanner.hidden = totalPerms === 0;
    if (totalPerms > 0) {
      permBanner.textContent = `⚠ 待确认 ${totalPerms} 项 · 点击直达「${firstPerm.label}」`;
      permBanner.title = `${firstPerm.machine} · ${firstPerm.label}`;
    }
    const groups = marks.groups(), gids = new Set(groups.map((g) => g.id));
    if (!groups.length && !machines.some((m) => m.sessions.length)) {
      el.replaceChildren(h('div', { class: 'empty', text: '还没有会话。开着 agent 的电脑一有 Claude 活动就会出现在这里。' })); cards.clear(); heads.clear(); return;
    }
    // every session once: in its group when it has one, else under its machine
    const inGroup = new Map(groups.map((g) => [g.id, []])), byMachine = new Map();
    let hiddenN = 0;
    for (const m of machines) {
      byMachine.set(m.machine, []);
      for (const s of m.sessions) {
        const key = m.machine + '|' + s.id, mk = marks.of(key);
        const mn = mesh.nodeOfKey(key);
        const item = { s, m, key, mk, mn };
        if (!filter.keep(item, lastLine(s), mn)) continue;
        // hidden ones stay out unless asked for -- a search finds them anyway
        if (mk.hidden && !filter.searching()) { hiddenN++; if (!showHidden) continue; }
        if (onlyStarred && !mk.starred) continue;
        (mk.group && gids.has(mk.group) ? inGroup.get(mk.group) : byMachine.get(m.machine)).push(item);
      }
    }
    const order = [], wanted = new Set();
    const unit = filter.searching() ? '个结果' : filter.view() === 'active' ? '个活动' : '个会话';
    const allView = !filter.searching() && filter.view() === 'all';
    // pinned first; otherwise the server's order (newest first) -- a group across machines is merged by last activity
    const pinnedFirst = (a, b) => !!b.mk.pinned - !!a.mk.pinned;
    const byLast = (a, b) => (b.s.last || 0) - (a.s.last || 0);
    const section = (sk, hd, items, showMachine) => {
      order.push(hd);
      if (collapsed.has(sk)) return;
      const limit = shown.get(sk) || PAGE;
      for (const it of items.slice(0, limit)) { wanted.add(it.key); order.push(card(it, showMachine)); }
      if (items.length > limit) {
        const mo = head('more|' + sk);
        mo.className = 'more'; mo.dataset.sec = sk;
        mo.textContent = `显示更多（还有 ${items.length - limit} 个）`;
        order.push(mo);
      }
    };
    const roleRank = (it) => {
      const n = it.mn && it.mn.node;
      if (!n) return 4;
      if (n.archived) return 5;
      if (n.role === 'master') return 0;
      if (n.role === 'verifier' || n.role === 'peer' || n.role === 'discuss') return 1;
      return 2;
    };
    let quietGrpN = 0;
    for (const g of groups) {
      const sk = 'g:' + g.id, proj = mesh.byGroup(g.id), hd = head(sk);
      const rawItems = inGroup.get(g.id);
      const items = proj ? rawItems.sort((a, b) => (!!b.mk.pinned - !!a.mk.pinned) || (roleRank(a) - roleRank(b)) || byLast(a, b)) : rawItems.sort(byLast).sort(pinnedFirst);
      const isCompleted = !!(proj && proj.status === 'completed');
      const hasLive = items.some((it) => it.s && it.s.state !== 'history');
      const isQuiet = !items.length || (isCompleted && !hasLive);
      if (isQuiet && !filter.searching() && !showQuietGroups) {
        if (allView || (isCompleted && items.length)) quietGrpN++;
        continue;
      }
      const archN = proj ? (proj.nodes || []).filter((n) => n.archived).length : 0;
      const doneTag = isCompleted ? ' · 已完结' : '';
      const extra = archN > 0 ? ` · 含${archN}归档` : '';
      hd.className = 'mc grp' + (collapsed.has(sk) ? ' fold' : ''); hd.dataset.sec = sk; hd.dataset.group = g.id;
      setText(hd, `${g.name} · ${items.length} ${unit}${doneTag}${extra}`, 'gi', proj);
      section(sk, hd, items, true);
    }
    for (const m of machines) {
      const items = byMachine.get(m.machine);
      if (!items.length) continue;
      const sk = 'm:' + m.machine, hd = head(sk);
      hd.className = 'mc' + (m.online ? ' on' : '') + (m.machine === current ? ' cur' : '') + (collapsed.has(sk) ? ' fold' : ''); hd.dataset.sec = sk;
      setText(hd, `${m.machine} · ${items.length} ${unit}${m.online ? '' : '（离线）'}${m.online && !m.control ? ' · 只读' : ''}`, 'dot');
      section(sk, hd, items.sort(pinnedFirst), false);
    }
    if (quietGrpN || showQuietGroups) {
      const q = head('quiet-groups');
      q.className = 'more qgrp';
      q.textContent = showQuietGroups ? '收起空分组 / 已完结项目' : `显示 ${quietGrpN} 个空分组 / 已完结项目`;
      order.push(q);
    }
    if (hiddenN) {
      const t = head('hidden');
      t.className = 'more hid'; t.textContent = showHidden ? '收起已隐藏的会话' : `显示已隐藏的 ${hiddenN} 个会话`;
      order.push(t);
    }
    if (!wanted.size) {
      const e = head('none'); e.className = 'pick';
      e.textContent = filter.searching() ? (filter.pending() ? '搜索中…' : `没有找到「${filter.query()}」。`)
        : onlyStarred ? '没有星标的会话（右键会话可以加星标）。'
        : filter.view() === 'active' ? '没有活动中的会话。点上面的「全部」看历史会话。' : '';
      if (e.textContent) order.push(e);
    }
    for (const [k, c] of cards) if (!wanted.has(k)) { c.remove(); cards.delete(k); }
    for (const [k, x] of heads) if (!order.includes(x)) { x.remove(); heads.delete(k); }
    const empty = $('.empty', el); if (empty) empty.remove();
    order.forEach((x, i) => { if (el.children[i] !== x) el.insertBefore(x, el.children[i] || null); });
    while (el.children.length > order.length) el.lastElementChild.remove();
  }
  function setText(hd, text, mark, proj) {
    const key = text + '|' + (proj ? proj.id : '');
    if (hd.dataset.t === key) return;
    hd.dataset.t = key;
    hd.replaceChildren(...[
      h('span', { class: 'fd', text: '' }),
      h('span', { class: mark }),
      h('span', { class: 'mct', text }),
      proj ? h('button', { class: 'pm-jump', type: 'button', dataset: { proj: proj.id }, title: `在「项目管理」中查看 ${proj.name} 拓扑`, text: '🌐 拓扑' }) : null
    ].filter(Boolean));
  }
  // running subagents of the session (dash-agents.js)
  const agentHtml = (s) => { const t = agentTag(s); return t ? `<span class="agb" title="${esc(t.title)}">${esc(t.text)}</span>` : ''; };
  function card({ s, m, key, mk }, showMachine) {
    let c = cards.get(key);
    if (!c) {
      c = h('div', { class: 'card', dataset: { key } }, h('div', { class: 'nm' }), h('div', { class: 'sm' }), h('div', { class: 'st' }),
        h('button', { class: 'cm', type: 'button', title: '更多操作', 'aria-label': '更多操作', text: '⋯' }));   // (shown on touch screens)
      cards.set(key, c);
    }
    const [cls, name] = stateName(s), n = (s.perms || []).length;
    c.className = 'card' + (selected() === key ? ' sel' : '') + (mk.hidden ? ' hid' : '');
    const left = s.state !== 'history' ? ctxLeft(s) : null;            // context running low: a tag on the card
    // (whose session it is: Codex's or Claude Code's mark, or OpenCode's / Antigravity's followed by the AI provider's)
    const isOc = String(s.id).startsWith('opencode:'), isAgy = String(s.id).startsWith('agy:'), isKiro = String(s.id).startsWith('kiro:');
    const ai = (isOc || isAgy || isKiro) ? aiMark(s) : null;
    const badge = isOc
      ? `<span class="provs" title="OpenCode${ai ? ' · ' + esc(ai.name) : ''}"><span class="prov opn"></span>${ai ? `<span class="prov ai ai-${ai.slug}" title="${esc(ai.name)}"></span>` : ''}</span>`
      : isAgy
      ? `<span class="provs" title="Antigravity${ai ? ' · ' + esc(ai.name) : ''}"><span class="prov agy"></span>${ai ? `<span class="prov ai ai-${ai.slug}" title="${esc(ai.name)}"></span>` : ''}</span>`
      : isKiro
      ? `<span class="provs" title="Kiro${ai ? ' · ' + esc(ai.name) : ''}"><span class="prov kiro"></span>${ai ? `<span class="prov ai ai-${ai.slug}" title="${esc(ai.name)}"></span>` : ''}</span>`
      : String(s.id).startsWith('codex:') ? '<span class="prov cdx" title="Codex 的会话"></span>' : '<span class="prov cla" title="Claude Code 的会话"></span>';
    const mn = mesh.nodeOfKey(key);
    const shortModel = (raw) => String(raw || '').replace(/^magpie\/(?:devin\/)?/, '').replace(/-(?:medium|high|low)$/, (m) => (m === '-high' ? '(H)' : ''));
    const modelStr = (mn && mn.node && mn.node.model) || s.model || '';
    const modelBadge = modelStr ? `<span class="mrole mdl" title="模型：${esc(modelStr)}">${esc(shortModel(modelStr))}</span>` : '';
    const wdBadge = mn && mn.node.watchdogAlert ? `<span class="mrole wd-alert" title="看门狗告警：${esc(mn.node.watchdogAlert.label)}">告警:${esc(mn.node.watchdogAlert.label)}</span>` : '';
    const roleLbl = mn ? (mn.node.role === 'master' ? 'Master' : mn.node.role === 'discuss' ? 'Discuss' : mn.node.role === 'verifier' ? 'Verifier' : mn.node.role === 'peer' || mn.node.role === 'cowork' ? 'Peer' : 'Worker') : '';
    const meshBadge = mn
      ? `<span class="mrole ${esc(mn.node.role)}" title="所属项目：${esc(mn.project.name)}">${roleLbl}</span>` +
        modelBadge +
        (mn.node.archived ? '<span class="mrole arch" title="已归档退役，保留拓扑痕迹">已归档</span>' : '') +
        (!mn.node.archived && mn.node.reviewStatus === 'waiting_review' ? '<span class="mrole rev" title="已达成阶段目标，等待检视">待检视</span>' : '') +
        wdBadge
      : modelBadge;
    const viaTag = !m.online || s.state === 'history' ? ''
      : (s.via === 'codex-api' || (isOc && s.via === 'terminal')) ? '<span class="vtag proto" title="原生协议直连：支持发消息、中断与协议命令">直连</span>'
      : s.via === 'resume' ? '<span class="vtag res" title="会话已关闭，发送将在后台续聊">续聊</span>'
      : '';
    const nmHtml = (mk.starred ? '<span class="star">★</span>' : '') + badge + esc(s.label) + viaTag + meshBadge + (s.bg ? '<span class="bgb" title="Claude Code 的后台会话：不依赖终端窗口，关掉窗口也继续运行">后台</span>' : '') + (mk.pinned ? '<span class="pin">置顶</span>' : '') + agentHtml(s) +
      (left != null && left <= CTX_LOW ? `<span class="cxb">上下文 ${left}%</span>` : '') + (n ? `<span class="pb">待确认 ${n}</span>` : '');
    if ($('.nm', c).innerHTML !== nmHtml) $('.nm', c).innerHTML = nmHtml;
    // while searching, the passage found in its conversation
    const hit = filter.hit(key), sm = $('.sm', c), line = hit || lastLine(s);
    if (sm.textContent !== line) sm.textContent = line;
    sm.classList.toggle('hit', !!hit);
    const st = $('.st', c); st.className = 'st ' + cls;
    st.textContent = `${name}${showMachine ? ' · ' + m.machine + (m.online ? '' : '（离线）') : ''}${s.project ? ' · ' + s.project : ''} · ${ago(s.last)}`;
    return c;
  }

  // ---- clicks: a session, "more", a section head (fold), the hidden ones ----
  el.addEventListener('click', (e) => {
    const pm = e.target.closest('.pm-jump');
    if (pm) { e.stopPropagation(); projects.open(pm.dataset.proj); return; }
    const cm = e.target.closest('.cm');
    if (cm) {                                                         // ⋯: the session's menu, under the button
      const r = cm.getBoundingClientRect();
      ctx.show(r.right, r.bottom, sessionMenu(cm.closest('.card').dataset.key), { touch: true });
      return;
    }
    const t = e.target.closest('.more, .mc, .card');
    if (!t) return;
    if (t.classList.contains('hid') && t.classList.contains('more')) { showHidden = !showHidden; render(); return; }
    if (t.classList.contains('qgrp') && t.classList.contains('more')) { showQuietGroups = !showQuietGroups; render(); return; }
    if (t.classList.contains('more')) { const sk = t.dataset.sec; shown.set(sk, (shown.get(sk) || PAGE) + PAGE); render(); return; }
    if (t.classList.contains('mc')) { fold(t.dataset.sec); return; }
    onSelect(t.dataset.key);
  });
  function fold(sk) {
    if (collapsed.has(sk)) collapsed.delete(sk); else collapsed.add(sk);
    prefs.set('dash.collapsed', [...collapsed]);
    render();
  }

  // ---- right-click menus ----
  const done = (r) => { if (r && !r.ok) onNote(r.msg || '操作失败', true); };
  async function newGroup(thenKey) {
    const name = await askText({ title: '新建群组', label: '群组名（可以放进不同电脑上的会话）' });
    if (!name) return;
    const r = await marks.addGroup(name);
    if (!r.ok) return done(r);
    if (thenKey) done(await marks.set(thenKey, { group: r.group.id }));
  }
  function sessionMenu(key) {
    const mk = marks.of(key), groups = marks.groups();
    const sub = groups.map((g) => ({ label: g.name, check: mk.group === g.id, onClick: () => marks.set(key, { group: mk.group === g.id ? '' : g.id }).then(done) }));
    if (sub.length) sub.push('-');
    sub.push({ label: '新建群组…', onClick: () => newGroup(key) });
    if (mk.group) sub.push({ label: '移出群组', onClick: () => marks.set(key, { group: '' }).then(done) });
    const mn = mesh.nodeOfKey(key);
    const wdBadge = mn && mn.node.watchdogAlert ? `<span class="mrole wd-alert" title="看门狗告警：${esc(mn.node.watchdogAlert.label)}">⚠️ ${esc(mn.node.watchdogAlert.label)}</span>` : '';
    return [
      { label: '打开', onClick: () => onSelect(key) },
      ...(mn ? [{ label: `打开所属项目拓扑（${mn.project.name}）`, onClick: () => projects.open(mn.project.id) }] : []),
      '-',
      { label: mk.pinned ? '取消置顶' : '置顶', onClick: () => marks.set(key, { pinned: !mk.pinned }).then(done) },
      { label: mk.starred ? '取消星标' : '星标', onClick: () => marks.set(key, { starred: !mk.starred }).then(done) },
      { label: mk.hidden ? '取消隐藏' : '隐藏', onClick: () => marks.set(key, { hidden: !mk.hidden }).then(done) },
      '-',
      { label: '移到群组', sub },
      { label: '导出', sub: [{ label: 'Markdown（.md）', onClick: () => download(key, 'md') }, { label: '纯文本（.txt）', onClick: () => download(key, 'txt') }] },
    ];
  }
  // the whole conversation as a file (server/session-export.js), downloaded by the browser
  function download(key, fmt) {
    const [machine, id] = key.split('|');
    const a = h('a', { href: `/api/session/export?machine=${encodeURIComponent(machine)}&id=${encodeURIComponent(id)}&fmt=${fmt}`, download: '' });
    document.body.append(a); a.click(); a.remove();
  }
  function groupMenu(id, sk) {
    const g = marks.groups().find((x) => x.id === id);
    if (!g) return null;
    const proj = mesh.byGroup(id);
    return [
      { label: collapsed.has(sk) ? '展开' : '折叠', onClick: () => fold(sk) },
      ...(proj ? [{ label: `在「项目管理」中打开拓扑（${proj.name}）`, onClick: () => projects.open(proj.id) }] : []),
      '-',
      { label: '重命名…', onClick: async () => { const n = await askText({ title: '重命名群组', value: g.name }); if (n && n !== g.name) done(await marks.renameGroup(id, n)); } },
      { label: '删除群组（会话回到各自电脑下）', onClick: () => marks.removeGroup(id).then(done) },
    ];
  }
  async function pruneEmptyGroups() {
    const empty = marks.groups().filter((g) => marks.countInGroup(g.id) === 0);
    if (!empty.length) { onNote('目前没有 0 会话的空分组', false); return; }
    const names = empty.map((g) => `· ${g.name}`).join('\n');
    const ok = await confirmBox(`移除以下 ${empty.length} 个 0 会话空分组？\n（仅移除看板分组壳，不会删除会话记录或项目管理档案）\n\n${names}`, { title: '清理空分组', ok: '清理', danger: true });
    if (!ok) return;
    for (const g of empty) {
      const r = await marks.removeGroup(g.id);
      if (r && !r.ok) { done(r); return; }
    }
    onNote(`已清理 ${empty.length} 个空分组`, false);
  }
  const listMenu = () => {
    const emptyN = marks.groups().filter((g) => marks.countInGroup(g.id) === 0).length;
    return [
      { label: '新建群组…', onClick: () => newGroup() },
      '-',
      { label: '只看星标', check: onlyStarred, onClick: () => { onlyStarred = !onlyStarred; prefs.set('dash.onlyStarred', onlyStarred); render(); } },
      { label: '显示已隐藏的会话', check: showHidden, onClick: () => { showHidden = !showHidden; render(); } },
      { label: '显示空分组与已完结项目', check: showQuietGroups, onClick: () => { showQuietGroups = !showQuietGroups; render(); } },
      ...(emptyN > 0 ? ['-', { label: `清理 ${emptyN} 个空分组…`, onClick: pruneEmptyGroups }] : []),
    ];
  };
  ctx.attach(el, (e) => {
    const c = e.target.closest && e.target.closest('.card');
    if (c) return sessionMenu(c.dataset.key);
    const hd = e.target.closest && e.target.closest('.mc');
    if (hd && hd.dataset.group) return groupMenu(hd.dataset.group, hd.dataset.sec);
    if (hd) return [{ label: collapsed.has(hd.dataset.sec) ? '展开' : '折叠', onClick: () => fold(hd.dataset.sec) }, '-', ...listMenu()];
    return listMenu();
  });

  const offMarks = marks.subscribe(render);
  const offMesh = mesh.subscribe(render);
  return {
    tool: filter.el,
    render,
    setCurrent(c) { current = c; render(); el.scrollTop = 0; },
    destroy() { offMarks(); offMesh(); },
  };
}

