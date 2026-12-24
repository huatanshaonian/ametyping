// 通知中心: the tray bell, like a phone's / Windows' notification shade. Everything Windose notifies about (the same
// messages the phones get, server/push/notices.js) is listed here, whether a phone got it or not.
//   - the bell's badge: how many are still showing; a new one also pops a balloon over the tray for a few seconds
//   - 当前: still showing -- × clears one, 全部清除 all; what is over by itself (an approval answered, a GPU back,
//     a decision made, a context with room again) leaves on its own
//   - 历史: the last 30 days (at most 500), cleared ones too, with how each was cleared and which phones got it
//   - a tap on one opens what it is about (the same #link as the phone notification: router.js)
import { $, h, icon, ago, mdhm } from './util.js';
import * as net from './net.js';
import * as router from './router.js';

const KIND = { approval: '待确认', done: '完成', ctx: '上下文', mail: '邮件', mesh: '蜂群', infra: '设备与算力' };
const ALARM = new Set(['approval', 'mesh', 'infra']);
const isAlarm = (n) => ALARM.has(n.kind) && n.tag !== 'infra-recovered';
const CLEARED = { user: '已清除', auto: '已自动解除', replaced: '已被新通知替换' };
const BALLOON_MS = 7000;

const tray = $('#tray');
const badge = h('span', { class: 'nb-count', hidden: true });
const btn = h('button', { id: 'noticebtn', type: 'button', title: '通知中心' }, h('img', { src: icon('msg_information', true), alt: '通知' }), badge);
tray.prepend(btn);

const tabNow = h('button', { class: 'nc-tab on', type: 'button', text: '当前' });
const tabAll = h('button', { class: 'nc-tab', type: 'button', text: '历史' });
const clearAll = h('button', { class: 'btn', type: 'button', text: '全部清除' });
const list = h('div', { class: 'nc-list' });
const pop = h('div', { id: 'noticepop', hidden: true },
  h('div', { class: 'nc-head' }, h('b', { text: '通知中心' }), h('span', { class: 'nc-tabs' }, tabNow, tabAll), clearAll),
  list);
const balloon = h('div', { id: 'noticeballoon', hidden: true });
document.body.append(pop, balloon);

let showAll = false, active = 0, newest = null, balloonTimer = null, loading = 0;

function setBadge(n) {
  active = Math.max(0, n | 0);
  badge.hidden = !active;
  badge.textContent = active > 99 ? '99+' : String(active);
  btn.title = active ? `通知中心：${active} 条未清除` : '通知中心';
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

// how it went to the phones
function delivery(n) {
  if (n.of) return n.sent === n.of ? `已推送到 ${n.sent} 台设备` : `推送 ${n.sent}/${n.of} 台成功`;
  if (n.skipped) return '页面在屏幕上，未推送到手机';
  return '没有开启通知的设备';
}

function row(n) {
  const kind = KIND[n.kind] || n.kind || '通知';
  const meta = [h('span', { class: 'nc-kind' + (isAlarm(n) ? ' alarm' : ''), text: kind }),
    h('span', { class: 'nc-time', text: ago(n.at), title: mdhm(n.at) }),
    h('span', { class: 'nc-dev', text: delivery(n) })];
  if (n.cleared) meta.push(h('span', { class: 'nc-cleared', text: `${CLEARED[n.cleared.by] || '已清除'} · ${ago(n.cleared.at)}`, title: mdhm(n.cleared.at) }));
  const x = n.cleared ? null : h('button', { class: 'nc-x', type: 'button', title: '清除这一条', text: '×',
    onclick: (e) => { e.stopPropagation(); clear({ id: n.id }); } });
  return h('div', { class: 'nc-item' + (n.cleared ? ' done' : ''), title: n.url && n.url !== '/' ? '点击打开' : '', onclick: () => open(n) },
    h('div', { class: 'nc-top' }, h('b', { class: 'nc-title', text: n.title || kind }), x),
    n.body ? h('div', { class: 'nc-body', text: n.body }) : null,
    h('div', { class: 'nc-meta' }, ...meta));
}

function render(items) {
  list.replaceChildren(...(items.length ? items.map(row)
    : [h('div', { class: 'nc-empty', text: showAll ? '最近 30 天没有通知。' : '没有未清除的通知。' })]));
  clearAll.hidden = showAll || !items.some((n) => !n.cleared);
  tabNow.textContent = active ? `当前 (${active})` : '当前';
}

async function load() {
  const seq = ++loading;
  let d = null;
  try { const r = await fetch('/api/push/notices' + (showAll ? '?all=1' : '')); d = r.ok ? await r.json() : null; } catch {}
  if (!d || seq !== loading) return null;
  setBadge(d.active);
  if (!pop.hidden) render(d.items || []);
  return d;
}

// a new one: a balloon over the tray, as Windows does
function showBalloon(n) {
  balloon.replaceChildren(
    h('div', { class: 'nb-top' }, h('img', { src: icon(isAlarm(n) ? 'msg_warning' : 'msg_information', true), alt: '' }),
      h('b', { text: n.title || KIND[n.kind] || '通知' }),
      h('button', { class: 'nc-x', type: 'button', text: '×', title: '关闭', onclick: (e) => { e.stopPropagation(); balloon.hidden = true; } })),
    n.body ? h('div', { class: 'nc-body', text: n.body }) : null);
  balloon.onclick = () => open(n);
  balloon.hidden = false;
  clearTimeout(balloonTimer);
  balloonTimer = setTimeout(() => { balloon.hidden = true; }, BALLOON_MS);
}

// the newest still-showing one decides the balloon: new since the last look, and just now (not one met on reconnect)
async function refresh(fresh) {
  let d = null;
  try { const r = await fetch('/api/push/notices'); d = r.ok ? await r.json() : null; } catch {}
  if (d) {
    setBadge(d.active);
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

function show() { pop.hidden = false; balloon.hidden = true; setTab(false); }
btn.addEventListener('click', (e) => { e.stopPropagation(); if (pop.hidden) show(); else pop.hidden = true; });
addEventListener('ame-notices-open', show);             // a tapped phone notification with no page of its own (js/push.js)
document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) pop.hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { pop.hidden = true; balloon.hidden = true; } });

// the server says the list changed (a new one, or one cleared here, on another device, or by itself)
net.on('notices', () => refresh(true));
net.on('open', () => refresh(false));                    // (re)connected: catch up, no balloon for what came meanwhile
