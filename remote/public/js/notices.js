// 通知中心: the single tray entry for all Windose notifications and AI mail triage alerts (server/push/notices.js).
//   - the tray bell's badge counts all still-showing items (general notices + mail alerts)
//   - 当前 / 历史 tabs + lightweight category filter pills (全部 / 邮件 / 蜂群·设备 / 完成)
//   - 全部清除 clears general notices only; mail alerts stay until dismissed individually (知道了 / × / 加入重要计划 / 邮件已读)
//   - mail items render rich triage cards (要办 / 通知 / 推荐, deadline countdown, picks, quick actions)
import { $, h, icon, ago, mdhm } from './util.js';
import * as net from './net.js';
import * as router from './router.js';
import { alertBox } from './dialog.js';
import { kindOf as mailKindOf, due as mailDue } from './apps/mail-alerts.js';

const KIND = { approval: '待确认', done: '完成', ctx: '上下文', mail: '邮件', mesh: '蜂群', infra: '设备与算力', memory: '记忆' };
const ALARM = new Set(['approval', 'mesh', 'infra']);
const isAlarm = (n) => ALARM.has(n.kind) && n.tag !== 'infra-recovered';
const CLEARED = { user: '已清除', auto: '已自动解除', replaced: '已被新通知替换' };
const FILTERS = [
  ['all', '全部'],
  ['mail', '邮件'],
  ['alert', '蜂群/设备'],
  ['memory', '记忆'],
  ['done', '完成'],
];
const BALLOON_MS = 7000;

const pad = (n) => String(n).padStart(2, '0');
const todayYmd = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

const tray = $('#tray');
const badge = h('span', { class: 'nb-count', hidden: true });
const btn = h('button', { id: 'noticebtn', type: 'button', title: '通知中心' }, h('img', { src: icon('msg_information', true), alt: '通知' }), badge);
tray.prepend(btn);

const tabNow = h('button', { class: 'nc-tab on', type: 'button', text: '当前' });
const tabAll = h('button', { class: 'nc-tab', type: 'button', text: '历史' });
const clearAll = h('button', { class: 'btn', type: 'button', text: '全部清除', title: '仅清除普通通知，邮件提醒需单独清除' });
const filterBar = h('div', { class: 'nc-filters' });
const list = h('div', { class: 'nc-list' });
const pop = h('div', { id: 'noticepop', hidden: true },
  h('div', { class: 'nc-head' }, h('b', { text: '通知中心' }), h('span', { class: 'nc-tabs' }, tabNow, tabAll), clearAll),
  filterBar,
  list);
const balloon = h('div', { id: 'noticeballoon', hidden: true });
document.body.append(pop, balloon);

let showAll = false, filter = 'all', active = 0, newest = null, balloonTimer = null, loading = 0;
let lastItems = [];
const expanded = new Set();   // notices shown in full (a click toggles)

function matchFilter(n, f = filter) {
  if (f === 'all') return true;
  if (f === 'mail') return n.kind === 'mail';
  if (f === 'memory') return n.kind === 'memory';
  if (f === 'alert') return n.kind === 'approval' || n.kind === 'mesh' || n.kind === 'infra';
  if (f === 'done') return n.kind === 'done' || n.kind === 'ctx';
  return true;
}

function setBadge(n) {
  active = Math.max(0, n | 0);
  badge.hidden = !active;
  badge.textContent = active > 99 ? '99+' : String(active);
  btn.title = active ? `通知中心：${active} 条待处理` : '通知中心';
}

function open(n) {
  const hash = (() => { try { return new URL(n.url || '/', location.origin).hash; } catch { return ''; } })();
  pop.hidden = true; balloon.hidden = true;
  if (hash) router.navigate(hash);
}

async function clear(body) {
  try {
    await fetch('/api/push/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {}
  load();
}

async function addMailTodo(alertId, btnEl) {
  if (!alertId) return;
  if (btnEl) btnEl.disabled = true;
  const r = await net.post('/api/mail/alerts/todo', { id: alertId });
  if (!r.ok) {
    if (btnEl) btnEl.disabled = false;
    if (r.msg) alertBox(r.msg, { title: '邮件提醒', bad: true });
  }
  load();
}

// how it went to the phones
function delivery(n) {
  if (n.of) return n.sent === n.of ? `已推送到 ${n.sent} 台设备` : `推送 ${n.sent}/${n.of} 台成功`;
  if (n.skipped) return '页面在屏幕上，未推送到手机';
  return '没有开启通知的设备';
}

function mailRow(n) {
  const m = n.meta || {};
  const mk = mailKindOf(m.mailKind) || ['邮件', ''];
  const late = m.deadline && m.deadline < todayYmd();
  const x = n.cleared ? null : h('button', {
    class: 'nc-x', type: 'button', title: '单独清除这条邮件提醒', text: '×',
    onclick: (e) => { e.stopPropagation(); clear({ id: n.id }); },
  });
  const metaNodes = [
    h('span', { class: 'nc-kind', text: KIND.mail }),
    h('span', { class: 'nc-time', text: ago(n.at), title: mdhm(n.at) }),
    h('span', { class: 'nc-dev', text: delivery(n) }),
  ];
  if (n.cleared) {
    metaNodes.push(h('span', { class: 'nc-cleared', text: `${CLEARED[n.cleared.by] || '已清除'} · ${ago(n.cleared.at)}`, title: mdhm(n.cleared.at) }));
  } else {
    metaNodes.push(h('span', { class: 'nc-mail-lock', text: '需单独清除' }));
  }
  const acts = n.cleared ? null : h('div', { class: 'nc-mail-acts' },
    m.mailKey ? h('button', { class: 'btn', type: 'button', text: '打开邮件', onclick: (e) => { e.stopPropagation(); open({ url: '/#mail=' + encodeURIComponent(m.mailKey) }); } }) : null,
    m.alertId && m.mailKind !== 'reading' ? h('button', {
      class: 'btn go', type: 'button',
      text: m.deadline ? `加入重要计划（${m.deadline.slice(5)} 截止）` : '加入重要计划',
      onclick: (e) => { e.stopPropagation(); addMailTodo(m.alertId, e.currentTarget); },
    }) : null,
    h('button', { class: 'btn', type: 'button', text: '知道了', onclick: (e) => { e.stopPropagation(); clear({ id: n.id }); } }),
  );
  const picks = Array.isArray(m.picks) && m.picks.length ? h('ul', { class: 'nc-mail-picks' }, ...m.picks.map((p) => h('li', {},
    p.url ? h('a', { href: p.url, target: '_blank', rel: 'noopener noreferrer', text: p.title, onclick: (e) => e.stopPropagation() }) : h('span', { text: p.title }),
    p.fun ? h('i', { class: 'tag fun', text: '有趣' }) : null,
    p.why ? h('small', { text: ' ' + p.why }) : null,
  ))) : null;
  const heading = m.summary || m.subject || n.title || '邮件提醒';
  return h('div', { class: `nc-item is-mail ${mk[1]}${n.cleared ? ' done' : ''}`, dataset: { kind: 'mail', id: n.id } },
    h('div', { class: 'nc-top' },
      h('i', { class: 'tag ' + mk[1], text: mk[0] }),
      h('b', { class: 'nc-title', text: heading }),
      x),
    (m.from || m.subject) ? h('div', { class: 'nc-mail-sub', text: [m.from, m.subject].filter(Boolean).join(' · ') }) : null,
    m.todo ? h('div', { class: 'nc-mail-todo' }, h('b', { text: '要做：' }), m.todo) : null,
    m.deadline ? h('div', { class: 'nc-mail-due' + (late ? ' late' : '') }, h('span', { text: '截止：' }), mailDue(m.deadline), m.deadlineText ? h('q', { text: m.deadlineText }) : null) : null,
    picks,
    acts,
    h('div', { class: 'nc-meta' }, ...metaNodes));
}

function row(n) {
  if (n.kind === 'mail' && n.meta) return mailRow(n);
  const kind = KIND[n.kind] || n.kind || '通知';
  const meta = [h('span', { class: 'nc-kind' + (isAlarm(n) ? ' alarm' : ''), text: kind }),
    h('span', { class: 'nc-time', text: ago(n.at), title: mdhm(n.at) }),
    h('span', { class: 'nc-dev', text: delivery(n) })];
  if (n.cleared) meta.push(h('span', { class: 'nc-cleared', text: `${CLEARED[n.cleared.by] || '已清除'} · ${ago(n.cleared.at)}`, title: mdhm(n.cleared.at) }));
  const x = n.cleared ? null : h('button', { class: 'nc-x', type: 'button', title: '清除这一条', text: '×',
    onclick: (e) => { e.stopPropagation(); clear({ id: n.id }); } });
  // a click selects / expands (the text can be selected and copied); only 「打开」 goes to what it is about
  const canOpen = n.url && n.url !== '/';
  const go = canOpen ? h('button', { class: 'btn nc-open', type: 'button', text: openLabel(n.url), title: '打开这条通知指向的页面',
    onclick: (e) => { e.stopPropagation(); open(n); } }) : null;
  const el = h('div', { class: 'nc-item' + (n.cleared ? ' done' : '') + (expanded.has(n.id) ? ' open' : ''), dataset: { kind: n.kind || '', id: n.id },
    title: '点击展开 / 收起全文',
    onclick: (e) => {
      if (e.target.closest('button, a')) return;
      if (String(getSelection())) return;              // finishing a text selection is not a click
      if (expanded.has(n.id)) expanded.delete(n.id); else expanded.add(n.id);
      el.classList.toggle('open', expanded.has(n.id));
    } },
    h('div', { class: 'nc-top' }, h('b', { class: 'nc-title', text: n.title || kind }), x),
    n.body ? h('div', { class: 'nc-body', text: n.body }) : null,
    h('div', { class: 'nc-meta' }, ...meta, go));
  return el;
}

// what 「打开」 leads to, from the link
function openLabel(url) {
  const hash = String(url || '').replace(/^[^#]*#/, '');
  if (/^infra\?.*\bjob=/.test(hash)) return '查看作业记录';
  if (/^infra/.test(hash)) return '打开设备与算力';
  if (/^proj/.test(hash)) return '打开项目';
  if (/^s=/.test(hash)) return '打开会话';
  if (/^mail/.test(hash)) return '打开邮件';
  if (/^knowledge/.test(hash)) return '打开记忆审阅';
  return '打开';
}

function renderFilters(items) {
  filterBar.replaceChildren(...FILTERS.map(([id, label]) => {
    const cnt = items.filter((n) => matchFilter(n, id)).length;
    return h('button', {
      class: 'nc-f' + (filter === id ? ' on' : ''),
      type: 'button',
      dataset: { f: id },
      onclick: () => { filter = id; render(lastItems); },
    }, label, cnt ? h('span', { class: 'cnt', text: String(cnt) }) : null);
  }));
}

function render(items) {
  lastItems = items || [];
  renderFilters(lastItems);
  const shown = lastItems.filter((n) => matchFilter(n));
  const emptyText = showAll
    ? (filter === 'all' ? '最近 30 天没有通知。' : '该分类下最近 30 天没有记录。')
    : (filter === 'mail' ? '没有待处理的邮件提醒。' : filter === 'all' ? '没有未清除的通知。' : '当前分类下没有未清除项。');
  list.replaceChildren(...(shown.length ? shown.map(row) : [h('div', { class: 'nc-empty', text: emptyText })]));
  const hasClearable = lastItems.some((n) => !n.cleared && n.kind !== 'mail');
  clearAll.hidden = showAll || !hasClearable;
  tabNow.textContent = active ? `当前 (${active})` : '当前';
}

async function load() {
  const seq = ++loading;
  let d = null;
  try { const r = await fetch('/api/push/notices' + (showAll ? '?all=1' : '')); d = r.ok ? await r.json() : null; } catch {}
  if (!d || seq !== loading) return null;
  setBadge(d.badge != null ? d.badge : d.active);
  if (!pop.hidden) render(d.items || []);
  return d;
}

// a new one: a balloon over the tray, as Windows does
function showBalloon(n) {
  balloon.replaceChildren(
    h('div', { class: 'nb-top' }, h('img', { src: icon(isAlarm(n) ? 'msg_warning' : 'msg_information', true), alt: '' }),
      h('b', { text: n.title || KIND[n.kind] || '通知' }),
      h('button', { class: 'nc-x', type: 'button', text: '×', title: '关闭', onclick: (e) => { e.stopPropagation(); balloon.hidden = true; } })),
    n.body ? h('div', { class: 'nc-body', text: n.body }) : null,
    h('div', { class: 'nb-acts' },
      n.url && n.url !== '/' ? h('button', { class: 'btn', type: 'button', text: openLabel(n.url), onclick: (e) => { e.stopPropagation(); open(n); } }) : null,
      h('button', { class: 'btn', type: 'button', text: '在通知中心查看', onclick: (e) => { e.stopPropagation(); expanded.add(n.id); show(); } })));
  // the balloon itself only stops its countdown (so it can be read / selected); the buttons do the rest
  balloon.onclick = () => { clearTimeout(balloonTimer); };
  balloon.hidden = false;
  clearTimeout(balloonTimer);
  balloonTimer = setTimeout(() => { balloon.hidden = true; }, BALLOON_MS);
}

// the newest still-showing one decides the balloon: new since the last look, and just now (not one met on reconnect)
async function refresh(fresh) {
  let d = null;
  try { const r = await fetch('/api/push/notices'); d = r.ok ? await r.json() : null; } catch {}
  if (d) {
    setBadge(d.badge != null ? d.badge : d.active);
    const top = d.items && d.items[0];
    if (fresh && top && top.id !== newest && Date.now() - top.at < 30e3 && pop.hidden) showBalloon(top);
    newest = top ? top.id : null;
  }
  if (!pop.hidden) load();
}

function setTab(all) {
  showAll = all;
  tabNow.classList.toggle('on', !all); tabAll.classList.toggle('on', all);
  list.replaceChildren(h('div', { class: 'nc-empty', text: '读取中…' }));
  load();
}
tabNow.addEventListener('click', () => setTab(false));
tabAll.addEventListener('click', () => setTab(true));
clearAll.addEventListener('click', () => clear({ all: true }));

function show(opts = {}) {
  const f = opts && typeof opts.filter === 'string' && FILTERS.some(([id]) => id === opts.filter) ? opts.filter : 'all';
  filter = f;
  pop.hidden = false; balloon.hidden = true;
  setTab(false);
}
btn.addEventListener('click', (e) => { e.stopPropagation(); if (pop.hidden) show(); else pop.hidden = true; });
addEventListener('ame-notices-open', (e) => show((e && e.detail) || {}));
document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) pop.hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { pop.hidden = true; balloon.hidden = true; } });

// the server says the list changed (a new one, or one cleared here, on another device, or by itself)
net.on('notices', () => refresh(true));
net.on('open', () => refresh(false));                    // (re)connected: catch up, no balloon for what came meanwhile
