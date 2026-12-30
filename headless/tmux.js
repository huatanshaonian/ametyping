// Types a reply into a Claude Code session running in a tmux pane: the input box emptied first (what was typed there by
// hand would otherwise be sent along -- Ctrl+E Ctrl+U, then Backspace Ctrl+U for the lines above; Ctrl+Y there brings
// it back), the text as one bracketed paste (so newlines stay part of the message instead of submitting it early),
// then Enter submits it.
'use strict';
const { execFile } = require('child_process');
const crypto = require('crypto');
const { marksFromAnsi } = require('../app/screen-text');

function tmux(socket, args, input) {
  return new Promise((resolve) => {
    const p = execFile('tmux', ['-S', socket, ...args], { timeout: 5000 }, (err, out, stderr) =>
      resolve(err ? { ok: false, err: String(stderr || err.message).trim().slice(0, 200) } : { ok: true, out: String(out || '') }));
    if (input != null) { p.stdin.on('error', () => {}); p.stdin.end(input); }
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CLEAR = ['C-e', 'C-u', ...Array.from({ length: 20 }, () => ['BSpace', 'C-u']).flat()];
async function pasteText(target, text) {
  const buf = 'ame-' + crypto.randomBytes(6).toString('hex');
  let r = await tmux(target.socket, ['load-buffer', '-b', buf, '-'], text);
  if (!r.ok) return r;
  r = await tmux(target.socket, ['paste-buffer', '-p', '-d', '-b', buf, '-t', target.pane]);
  if (!r.ok) { await tmux(target.socket, ['delete-buffer', '-b', buf]); return r; }
  return { ok: true };
}

async function send(target, text) {
  let r = await tmux(target.socket, ['send-keys', '-t', target.pane, ...CLEAR]);
  if (!r.ok) return r;
  await sleep(100);
  r = await pasteText(target, text);
  if (!r.ok) return r;
  await sleep(150);                                                // let the TUI take in the paste before submitting
  return tmux(target.socket, ['send-keys', '-t', target.pane, 'Enter']);
}

async function type(target, text) {
  if (!text) return { ok: true };
  return pasteText(target, text);
}

// one navigation key (the terminal's own menus: /model, /resume, prompts); btab = Shift+Tab (permission mode);
// Claude Code's Ctrl combinations: the running command to the background, stash the draft, send what is queued now
// (send-keys goes to the pane itself: tmux's own C-b prefix is not in the way)
const KEYS = { up: 'Up', down: 'Down', left: 'Left', right: 'Right', enter: 'Enter', esc: 'Escape', tab: 'Tab', btab: 'BTab',
  bksp: 'BSpace', ctrlxs: ['C-x', 'C-s'] };
// the other Ctrl combinations Claude Code's menus name (Ctrl+A in /resume ...): never C, D or Z (interrupt / end)
for (const c of 'abefghijklmnopqrstuvwxy') KEYS['ctrl' + c] = 'C-' + c;
// "c:text": typed as it is, without Enter (the letter a menu takes, what goes into its search box, a path)
const CHAR = /^c:([^\x00-\x1f\x7f]{1,200})$/;
function key(target, name) {
  const ch = CHAR.exec(name);
  if (ch) return tmux(target.socket, ['send-keys', '-t', target.pane, '-l', '--', ch[1]]);
  if (!KEYS[name]) return Promise.resolve({ ok: false, err: 'unknown key' });
  return tmux(target.socket, ['send-keys', '-t', target.pane, ...[].concat(KEYS[name])]);
}

// Parse ANSI-coloured capture-pane output into plain text plus per-row dim/gray flags
// (used by terminal-input-guard to ignore Claude/AGY/Codex placeholder text & ghost suggestions).
function parseAnsiMeta(ansiText) {
  const rawLines = String(ansiText || '').replace(/\r/g, '').split('\n');
  const plainLines = [];
  const dimRows = [];
  const ansiRe = /\u001b\[([0-9;:]*)m|\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][A-Za-z0-9]/g;
  for (const line of rawLines) {
    let dim = false, gray = false, last = 0;
    const chars = [];
    const flags = [];
    ansiRe.lastIndex = 0;
    let m;
    while ((m = ansiRe.exec(line))) {
      if (m.index > last) {
        const seg = line.slice(last, m.index);
        for (const ch of seg) { chars.push(ch); flags.push(dim || gray); }
      }
      last = ansiRe.lastIndex;
      if (m[1] === undefined) continue;
      const ps = m[1] === '' ? [0] : m[1].split(/[;:]/).map((x) => +x || 0);
      for (let i = 0; i < ps.length; i++) {
        const p = ps[i];
        if (p === 0) { dim = false; gray = false; }
        else if (p === 2) dim = true;
        else if (p === 22) dim = false;
        else if (p === 39) gray = false;
        else if (p === 90) gray = true;
        else if ((p >= 30 && p <= 37) || (p >= 91 && p <= 97)) gray = false;
        else if (p === 38) {
          if (ps[i + 1] === 5 && i + 2 < ps.length) {
            const idx = ps[i + 2];
            gray = idx === 8 || (idx >= 236 && idx <= 249);
            i += 2;
          } else if (ps[i + 1] === 2 && i + 4 < ps.length) {
            const r = ps[i + 2], g = ps[i + 3], b = ps[i + 4];
            gray = Math.max(r, g, b) - Math.min(r, g, b) <= 24 && Math.max(r, g, b) <= 175;
            i += 4;
          }
        } else if (p === 48) {
          i += ps[i + 1] === 5 ? 2 : ps[i + 1] === 2 ? 4 : 0;
        }
      }
    }
    if (last < line.length) {
      const seg = line.slice(last);
      for (const ch of seg) { chars.push(ch); flags.push(dim || gray); }
    }
    const text = chars.join('').replace(/\s+$/, '');
    plainLines.push(text);
    let start = 0;
    while (start < chars.length && /\s/.test(chars[start])) start++;
    if (start < chars.length && (chars[start] === '>' || chars[start] === '❯' || chars[start] === '›')) start++;
    let seen = 0, dimCnt = 0;
    for (let i = start; i < text.length; i++) {
      if (!/\s/.test(chars[i])) {
        seen++;
        if (flags[i]) dimCnt++;
      }
    }
    dimRows.push(seen > 0 && dimCnt === seen);
  }
  return { text: plainLines.join('\n'), dimRows };
}

// the visible text of the pane (null when it cannot be read)
// hl: captured with its colours, and what is highlighted (a menu's current tab) left marked in the text
// (app/screen-text.js)
async function screen(target, hl = false) {
  const r = await tmux(target.socket, ['capture-pane', '-p', ...(hl ? ['-e'] : []), '-t', target.pane]);
  return !r.ok ? null : hl ? marksFromAnsi(r.out) : r.out;
}

async function screenMeta(target) {
  const [cap, cur] = await Promise.all([
    tmux(target.socket, ['capture-pane', '-p', '-e', '-t', target.pane]),
    tmux(target.socket, ['display-message', '-p', '-t', target.pane, '#{cursor_x} #{cursor_y}']),
  ]);
  if (!cap.ok) return null;
  const parsed = parseAnsiMeta(cap.out);
  let cursor = null;
  if (cur.ok) {
    const m = /^\s*(-?\d+)\s+(-?\d+)\s*$/.exec(cur.out);
    if (m) cursor = { x: Number(m[1]), y: Number(m[2]) };
  }
  return { text: parsed.text, cursor, dimRows: parsed.dimRows };
}

module.exports = { send, type, key, screen, screenMeta, parseAnsiMeta, KEYS, CHAR };
