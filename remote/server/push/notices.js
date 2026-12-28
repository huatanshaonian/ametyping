// The notification history behind the page's 通知中心 (tray bell): every notification Windose decides to send is kept
// here, whether or not a phone got it (no device subscribed, or the page was on screen so the phone was skipped).
//   <dataDir>/notices.json  { items: [{ id, at, kind, title, body, tag, url, sent, of, skipped, cleared }] }
//     sent / of: phones it reached / phones it was for; skipped: phones left out because Windose was on their screen
//     cleared: null (still in the 通知中心) | { at, by } -- by 'user' (× / 全部清除), 'auto' (what it warned about is
//              over: an approval answered, a GPU back, a decision made), 'replaced' (a newer one with the same tag)
// A cleared notice stays in the history (the 历史 view); the newest MAX are kept, none older than KEEP_MS.
'use strict';
const crypto = require('crypto');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');

const MAX = 500;
const KEEP_MS = 30 * 86400e3;
const SAVE_MS = 500;
const clip = (s, n) => String(s == null ? '' : s).slice(0, n);

function cleanMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  for (const [k, n] of [
    ['alertId', 64], ['mailKey', 200], ['mailKind', 24], ['from', 200],
    ['subject', 240], ['summary', 240], ['todo', 240], ['deadline', 24], ['deadlineText', 240],
  ]) {
    if (typeof raw[k] === 'string' && raw[k]) out[k] = raw[k].slice(0, n);
  }
  if (Array.isArray(raw.picks) && raw.picks.length) {
    out.picks = raw.picks.slice(0, 5).map((p) => {
      if (!p || typeof p !== 'object') return null;
      const title = clip(p.title, 200).trim();
      if (!title) return null;
      const url = typeof p.url === 'string' && /^https?:\/\//.test(p.url) ? p.url.slice(0, 500) : '';
      return { title, ...(url ? { url } : {}), ...(p.why ? { why: clip(p.why, 140) } : {}), ...(p.fun ? { fun: true } : {}) };
    }).filter(Boolean);
    if (!out.picks.length) delete out.picks;
  }
  return Object.keys(out).length ? out : undefined;
}

function createNotices({ file, onChange = () => {}, onClear = null }) {
  let items = [];                                   // oldest first
  const d = readJsonSafe(file);
  if (d && Array.isArray(d.items)) items = d.items.filter((x) => x && x.id);
  // memory notices were filed under 'infra' (设备与算力) before the 'memory' kind existed
  for (const x of items) if (x.kind === 'infra' && /^(memory-disc:|knowledge-review$)/.test(String(x.tag || ''))) x.kind = 'memory';
  let timer = null;
  const flush = () => { if (timer) { clearTimeout(timer); timer = null; } try { writeJsonAtomic(file, { items }, { mode: 0o600 }); } catch {} };
  const changed = () => {
    if (!timer) { timer = setTimeout(flush, SAVE_MS); if (timer.unref) timer.unref(); }
    try { onChange({ active: active(), badge: badge() }); } catch {}
  };
  const prune = () => { const old = Date.now() - KEEP_MS; items = items.filter((x) => x.at >= old).slice(-MAX); };
  const active = () => items.reduce((n, x) => n + (x.cleared ? 0 : 1), 0);
  const badge = () => items.reduce((n, x) => n + (!x.cleared && x.kind !== 'done' ? 1 : 0), 0);
  const clearWhere = (pred, by) => {
    const at = Date.now(); const removed = [];
    for (const x of items) if (!x.cleared && pred(x)) { x.cleared = { at, by }; removed.push(x); }
    return removed;
  };

  // a notification being sent: kept, and an older one still showing with the same tag gives way to it.
  // resolve: this one says the trouble is over (e.g. 显卡已恢复) -- the older one is cleared as 'auto', and this one
  // goes straight to the history instead of waiting to be cleared by hand.
  function add(kind, msg = {}) {
    const tag = clip(msg.tag, 160);
    if (tag) clearWhere((x) => x.tag === tag, msg.resolve ? 'auto' : 'replaced');
    const at = Number.isFinite(+msg.at) && +msg.at > 0 ? +msg.at : Date.now();
    const meta = cleanMeta(msg.meta);
    const n = { id: crypto.randomBytes(6).toString('hex'), at, kind: clip(kind, 20), title: clip(msg.title, 200), body: clip(msg.body, 1000),
      tag, url: clip(msg.url || '/', 500), ...(meta ? { meta } : {}), sent: 0, of: 0, skipped: 0, cleared: msg.resolve ? { at, by: 'auto' } : null };
    items.push(n);
    prune();
    changed();
    return n;
  }
  // silently backfill or enrich an active mail alert on startup (no phone push)
  function syncMail(msg = {}) {
    const tag = clip(msg.tag, 160);
    if (!tag) return null;
    const meta = cleanMeta(msg.meta);
    const existing = items.find((x) => !x.cleared && x.tag === tag);
    if (existing) {
      let dirty = false;
      if (meta && !existing.meta) { existing.meta = meta; dirty = true; }
      if (msg.title && existing.title !== clip(msg.title, 200)) { existing.title = clip(msg.title, 200); dirty = true; }
      if (msg.body && existing.body !== clip(msg.body, 1000)) { existing.body = clip(msg.body, 1000); dirty = true; }
      if (dirty) changed();
      return existing;
    }
    return add('mail', msg);
  }
  // how the sending went (after the push services answered)
  function delivered(id, { sent = 0, of = 0, skipped = 0 } = {}) {
    const n = items.find((x) => x.id === id);
    if (!n) return;
    Object.assign(n, { sent, of, skipped });
    changed();
  }
  // what a tag warned about is over: cleared without a new notification
  function resolve(tag) {
    if (!tag) return 0;
    const removed = clearWhere((x) => x.tag === String(tag), 'auto');
    if (removed.length) changed();
    return removed.length;
  }
  function hasActive(tag) {
    if (!tag) return false;
    const t = String(tag);
    return items.some((x) => !x.cleared && x.tag === t);
  }
  // by hand: one (id), or all non-mail notices (mail alerts must be dismissed individually)
  function clear({ id = null, all = false, includeMail = false } = {}) {
    const removed = clearWhere((x) => (all ? (includeMail || x.kind !== 'mail') : x.id === id), 'user');
    if (removed.length) {
      changed();
      if (typeof onClear === 'function') {
        try { onClear(removed); } catch {}
      }
    }
    return removed.length;
  }
  // newest first; only the ones still showing unless all
  function list({ all = false, limit = MAX } = {}) {
    const out = [];
    for (let i = items.length - 1; i >= 0 && out.length < limit; i--) if (all || !items[i].cleared) out.push(items[i]);
    return out;
  }

  return { add, syncMail, delivered, resolve, hasActive, clear, list, active, badge, flush };
}

module.exports = { createNotices, MAX, KEEP_MS };
