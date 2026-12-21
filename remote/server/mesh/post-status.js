// AmeMesh post status tags. A node tells its state in the first words of a board post instead of a separate
// report call:  [blocked] / [阻塞]  needs Master;  [waiting 至 14:30] / [待命] / [waiting 30m]  only informs (no
// Master wake) until the given time;  [done] / [完成]  is not a hand-in -- that is mesh_report with doneWhenStatus.
// Only a tag at the very start counts (after any @mentions), never a "[done]" quoted inside the text.
'use strict';

const DEFAULT_WAIT_MIN = 60;
const MAX_WAIT_MIN = 24 * 60;
const TAG_RE = /^\s*(?:@\S+\s+)*\[\s*(blocked|阻塞|受阻|waiting|wait|待命|等待|done|完成|已完成)\s*([^\]]*)\]/i;

// "至 14:30" / "until 14:30" / "14:30" -> the next such clock time; "30m" / "30分钟" / "2h" / "2小时" -> from now
function parseUntil(arg, now) {
  const s = String(arg || '').trim();
  if (!s) return 0;
  const clock = /(\d{1,2})[:：](\d{2})/.exec(s);
  if (clock) {
    const d = new Date(now);
    d.setHours(Math.min(23, +clock[1]), Math.min(59, +clock[2]), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const dur = /(\d+(?:\.\d+)?)\s*(m|min|分钟|分|h|hr|小时|时)/i.exec(s);
  if (dur) return now + Math.round(Number(dur[1]) * (/^(h|hr|小时|时)$/i.test(dur[2]) ? 3600e3 : 60e3));
  return 0;
}

// -> null | { kind: 'blocked' | 'waiting' | 'done', until?: ms }
function parseStatusTag(text, now = Date.now()) {
  const m = TAG_RE.exec(String(text || ''));
  if (!m) return null;
  const word = m[1].toLowerCase();
  if (/^(blocked|阻塞|受阻)$/.test(word)) return { kind: 'blocked' };
  if (/^(done|完成|已完成)$/.test(word)) return { kind: 'done' };
  const parsed = parseUntil(m[2], now);
  const cap = now + MAX_WAIT_MIN * 60e3;
  return { kind: 'waiting', until: Math.min(parsed || now + DEFAULT_WAIT_MIN * 60e3, cap), explicit: Boolean(parsed) };
}

const HANDIN_HINT = '这一帖已发出，但不算交卷：交卷请调用 mesh_report，并用 doneWhenStatus 逐条回填每一项验收条件的结果与依据。';

module.exports = { parseStatusTag, parseUntil, HANDIN_HINT, DEFAULT_WAIT_MIN };
