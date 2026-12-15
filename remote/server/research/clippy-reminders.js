// Persistent NAS-side scheduled reminder engine shared by web Clippy and desktop Femme pet.
// Stores reminders atomically in <dataDir>/clippy-reminders.json so restarts never drop or duplicate alerts.
'use strict';
const crypto = require('crypto');
const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');

const MAX_REMINDERS = 200;
const MIN_DELAY_SEC = 5;
const MAX_DELAY_SEC = 7 * 24 * 3600; // 7 days

function cleanStr(v, max = 300) {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function createClippyReminders({
  dataDir,
  onFire = () => {},
  now = () => Date.now(),
  pollMs = 5000,
  autoStart = true,
} = {}) {
  const file = dataDir ? path.join(dataDir, 'clippy-reminders.json') : '';
  let items = [];

  if (file) {
    const saved = readJsonSafe(file);
    if (saved && Array.isArray(saved.items)) {
      items = saved.items.filter((x) => x && typeof x.id === 'string' && typeof x.text === 'string');
    }
  }

  function persist() {
    if (!file) return;
    if (items.length > MAX_REMINDERS) {
      const pending = items.filter((x) => x.status === 'pending');
      const archived = items.filter((x) => x.status !== 'pending').slice(-(MAX_REMINDERS - pending.length));
      items = [...archived, ...pending];
    }
    writeJsonAtomic(file, { version: 1, items }, { indent: 2 });
  }

  function add({ text, jaSpeak = '', delaySec = 0, dueAt = 0, machine = '', source = 'voice' } = {}) {
    const cleanText = cleanStr(text, 240);
    if (!cleanText) throw new Error('提醒内容不能为空');
    const ts = now();
    let targetDue = 0;
    if (Number.isFinite(Number(dueAt)) && Number(dueAt) > ts) {
      targetDue = Math.trunc(Number(dueAt));
    } else if (Number.isFinite(Number(delaySec)) && Number(delaySec) > 0) {
      const clamped = Math.max(MIN_DELAY_SEC, Math.min(MAX_DELAY_SEC, Math.round(Number(delaySec))));
      targetDue = ts + clamped * 1000;
    } else {
      throw new Error('缺少有效的提醒时间（delaySec 或 dueAt）');
    }
    if (targetDue - ts > MAX_DELAY_SEC * 1000) {
      targetDue = ts + MAX_DELAY_SEC * 1000;
    }
    const item = {
      id: 'rem_' + crypto.randomBytes(6).toString('hex'),
      text: cleanText,
      jaSpeak: cleanStr(jaSpeak, 240),
      dueAt: targetDue,
      createdAt: ts,
      machine: cleanStr(machine, 60),
      source: cleanStr(source, 24) || 'voice',
      status: 'pending',
      firedAt: 0,
    };
    items.push(item);
    persist();
    return { ...item };
  }

  function list({ includeDone = false, limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
    const filtered = includeDone ? items : items.filter((x) => x.status === 'pending');
    return filtered
      .slice()
      .sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0))
      .slice(0, lim)
      .map((x) => ({ ...x }));
  }

  function cancel(id) {
    const target = items.find((x) => x.id === String(id || '').trim());
    if (!target) return { ok: false, msg: '找不到这条提醒' };
    if (target.status !== 'pending') return { ok: true, item: { ...target }, alreadyDone: true };
    target.status = 'cancelled';
    persist();
    return { ok: true, item: { ...target } };
  }

  function tick() {
    const ts = now();
    const due = [];
    for (const item of items) {
      if (item.status === 'pending' && item.dueAt <= ts) {
        item.status = 'fired';
        item.firedAt = ts;
        due.push({ ...item });
      }
    }
    if (due.length) {
      persist();
      for (const rem of due) {
        try { onFire(rem); } catch {}
      }
    }
    return due;
  }

  let timer = null;
  if (autoStart && pollMs > 0) {
    timer = setInterval(() => {
      try { tick(); } catch {}
    }, pollMs);
    if (timer.unref) timer.unref();
  }

  function close() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { add, list, cancel, tick, close };
}

module.exports = { createClippyReminders };
