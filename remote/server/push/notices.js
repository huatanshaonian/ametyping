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

function createNotices({ file, onChange = () => {} }) {
  let items = [];                                   // oldest first
  const d = readJsonSafe(file);
  if (d && Array.isArray(d.items)) items = d.items.filter((x) => x && x.id);
  let timer = null;
  const flush = () => { if (timer) { clearTimeout(timer); timer = null; } try { writeJsonAtomic(file, { items }, { mode: 0o600 }); } catch {} };
  const changed = () => {
    if (!timer) { timer = setTimeout(flush, SAVE_MS); if (timer.unref) timer.unref(); }
    try { onChange({ active: active() }); } catch {}
  };
  const prune = () => { const old = Date.now() - KEEP_MS; items = items.filter((x) => x.at >= old).slice(-MAX); };
  const active = () => items.reduce((n, x) => n + (x.cleared ? 0 : 1), 0);
  const clearWhere = (pred, by) => {
    const at = Date.now(); let n = 0;
    for (const x of items) if (!x.cleared && pred(x)) { x.cleared = { at, by }; n++; }
    return n;
  };

  // a notification being sent: kept, and an older one still showing with the same tag gives way to it.
  // resolve: this one says the trouble is over (e.g. 显卡已恢复) -- the older one is cleared as 'auto', and this one
  // goes straight to the history instead of waiting to be cleared by hand.
  function add(kind, msg = {}) {
    const tag = clip(msg.tag, 160);
    if (tag) clearWhere((x) => x.tag === tag, msg.resolve ? 'auto' : 'replaced');
    const at = Date.now();
    const n = { id: crypto.randomBytes(6).toString('hex'), at, kind: clip(kind, 20), title: clip(msg.title, 200), body: clip(msg.body, 1000),
      tag, url: clip(msg.url || '/', 500), sent: 0, of: 0, skipped: 0, cleared: msg.resolve ? { at, by: 'auto' } : null };
    items.push(n);
    prune();
    changed();
    return n;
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
    const n = clearWhere((x) => x.tag === String(tag), 'auto');
    if (n) changed();
    return n;
  }
  function hasActive(tag) {
    if (!tag) return false;
    const t = String(tag);
    return items.some((x) => !x.cleared && x.tag === t);
  }
  // by hand: one (id) or all of them
  function clear({ id = null, all = false } = {}) {
    const n = clearWhere((x) => all || x.id === id, 'user');
    if (n) changed();
    return n;
  }
  // newest first; only the ones still showing unless all
  function list({ all = false, limit = MAX } = {}) {
    const out = [];
    for (let i = items.length - 1; i >= 0 && out.length < limit; i--) if (all || !items[i].cleared) out.push(items[i]);
    return out;
  }

  return { add, delivered, resolve, hasActive, clear, list, active, flush };
}

module.exports = { createNotices, MAX, KEEP_MS };
