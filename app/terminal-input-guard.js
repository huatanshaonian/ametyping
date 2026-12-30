'use strict';
// Inspects a live AI CLI terminal screen before automated (deferIfBusy) delivery:
// 1. Detects active working status bars ("esc to interrupt" / "esc to cancel" / spinner) and open menus/prompts.
// 2. Extracts any unsent user draft inside the bottom input box across Claude Code, Codex, AGY, and Kiro.
// 3. Uses console cell attributes (dim/dark-gray) + cursor position (plus placeholder regex fallback) so
//    Claude Code ghost suggestions and AGY mode-cycle hints are never mistaken for real user drafts.
// 4. Tracks how long a visible draft has stayed unchanged: while the user is actively typing (< idleMs),
//    defers delivery; once unchanged for >= idleMs and safe to stash, allows "stash -> clear -> send -> restore".

const { plainScreen } = require('./screen-text');

const DEFAULT_DRAFT_IDLE_MS = 10_000;
const MAX_STASH_LINES = 7;

const RULE_RE = /^\s*[─━═\-]{10,}\s*$/;
const PROMPT_RE = /^\s*[❯>](?:\s+(.*))?$/;
const PROMPT_PREFIX_RE = /^(\s*[❯>›]\s*)/;
const CODEX_PROMPT_RE = /^\s*›(?:\s+(.*))?$/;
const NUMBERED_MENU_RE = /^\s*[❯›>]\s*1\.\s+\S/;

const MENU_TEXT_RE = /\b(?:Press enter to confirm|Esc to cancel\b(?=.*(?:Enter to select|confirm))|Do you trust|Yes, I trust this folder|Hooks need review|Do you want to proceed\?|Enter to select|Trust this folder\?|Trust and continue)\b/i;
const ESC_INTERRUPT_RE = /\besc to (?:interrupt|cancel)\b/i;
const SPINNER_BUSY_RE = /^\s*[•◦\u2800-\u28FF✢✻✶✳✽*]\s+(?:Working|Thinking|Running(?:\s+command)?)\b|\b(?:Working|Thinking|Running)\s*\(\d+[smh]/i;

const PLACEHOLDER_RE = new RegExp([
  '^Try\\s+"[^"]*"$',
  '^Ask anything\\.{0,3}$',
  '^Type your message.*$',
  '^Ask Codex to do anything.*$',
  '^Send a message.*$',
  '^(?:Accept[- ]edits|Plan|Auto|Manual|Default|Bypass[- ]permissions)\\s+mode\\s*:.*$',
  '^.*\\((?:shift\\+tab|shift\\+ctrl|ctrl\\+shift)[^)]*(?:cycle|mode|switch)[^)]*\\)$',
  '^(?:shift\\+tab|shift\\+ctrl|ctrl\\+shift)\\b.*(?:mode|cycle|switch).*$',
].join('|'), 'i');

const UNSAFE_DRAFT_RE = /\[(?:Pasted text|Image|Attached)[^\]]*\]/i;
const STATUS_FOOTER_RE = /^\s*(?:⏵⏵|⏵|⏸|\?\s*for shortcuts|esc to (?:interrupt|cancel)|context left|\d+%\s+context|mode:|accept[- ]edits|auto mode|manual mode|plan mode|bypass permissions|shift\+tab|shift\+ctrl|ctrl\+shift)/i;

function unpackScreenInput(screenInput) {
  if (screenInput && typeof screenInput === 'object' && typeof screenInput.text === 'string') {
    return {
      text: screenInput.text,
      cursor: screenInput.cursor && Number.isInteger(screenInput.cursor.x) && Number.isInteger(screenInput.cursor.y)
        ? screenInput.cursor
        : null,
      dimRows: Array.isArray(screenInput.dimRows) ? screenInput.dimRows : null,
    };
  }
  return {
    text: typeof screenInput === 'string' ? screenInput : '',
    cursor: null,
    dimRows: null,
  };
}

function splitLines(screenText) {
  const plain = plainScreen(screenText);
  if (plain == null) return [];
  const ls = String(plain).replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (ls.length && !ls[ls.length - 1]) ls.pop();
  return ls;
}

// Find the horizontal rule pair that encloses the bottom input box.
// Handles AGY's extra bottom task-status bar (3 horizontal rules near the bottom)
// by scanning rule positions from bottom upward and preferring the lowest pair containing a prompt line.
function findBottomRules(lines) {
  const minScan = Math.max(0, lines.length - 22);
  const rules = [];
  for (let i = lines.length - 1; i >= minScan; i--) {
    if (RULE_RE.test(lines[i])) rules.push(i);
  }
  if (rules.length < 2) {
    return { top: -1, bottom: rules.length === 1 ? rules[0] : -1, lowestRule: rules.length === 1 ? rules[0] : -1 };
  }
  const lowestRule = rules[0];
  for (let r = 0; r < rules.length - 1; r++) {
    const bottom = rules[r];
    const top = rules[r + 1];
    if (bottom - top > 16 || bottom - top < 2) continue;
    const inside = lines.slice(top + 1, bottom);
    const firstNonEmpty = inside.find((l) => l.trim().length > 0);
    if (firstNonEmpty && PROMPT_RE.test(firstNonEmpty)) {
      return { top, bottom, lowestRule };
    }
  }
  // Fallback to lowest pair within 16 lines
  const bottom = rules[0];
  const top = rules[1] >= bottom - 16 ? rules[1] : -1;
  return { top, bottom, lowestRule };
}

function isGhostOrDimPrompt(lines, promptRow, lineCount, meta) {
  if (promptRow < 0 || promptRow >= lines.length || !meta) return false;
  // 1. All non-whitespace characters after the prompt glyph are rendered dim / dark-gray
  //    (AGY mode-cycle placeholder, Linux tmux ANSI dim Claude Code / Codex ghost suggestions)
  if (meta.dimRows && meta.dimRows[promptRow] === true) {
    if (lineCount <= 1) return true;
    // Multi-line dim text: check if every subsequent draft line is also dim
    let allDim = true;
    for (let k = 1; k < lineCount; k++) {
      if (!meta.dimRows[promptRow + k]) { allDim = false; break; }
    }
    if (allDim) return true;
  }
  // 2. Single-line text with hardware cursor parked right at the start of input (col 0 after "> " / "❯ " / "› "):
  //    Claude Code ghost suggestions on Windows ConPTY lose ANSI SGR 2 in 16-color attributes,
  //    but the cursor stays at the prompt content start column while the real buffer is empty.
  if (lineCount === 1 && meta.cursor && meta.cursor.y === promptRow) {
    const line = lines[promptRow] || '';
    const pm = PROMPT_PREFIX_RE.exec(line);
    if (pm) {
      const glyphEnd = line.search(/[❯>›]/) + 1;
      const contentCol = pm[1].length;
      if (meta.cursor.x >= glyphEnd && meta.cursor.x <= contentCol) {
        return true;
      }
    }
  }
  return false;
}

function normalizeDraftLines(rawLines, { lines = [], promptRow = -1, meta = null } = {}) {
  const cleaned = [...rawLines];
  while (cleaned.length && !cleaned[0].trim()) cleaned.shift();
  while (cleaned.length && !cleaned[cleaned.length - 1].trim()) cleaned.pop();
  if (!cleaned.length) return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
  if (isGhostOrDimPrompt(lines, promptRow, cleaned.length, meta)) {
    return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
  }
  if (cleaned.length === 1 && PLACEHOLDER_RE.test(cleaned[0].trim())) {
    return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
  }
  const draft = cleaned.join('\n').trim();
  if (!draft) return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
  if (UNSAFE_DRAFT_RE.test(draft)) {
    return { hasDraft: true, draft, lineCount: cleaned.length, safeToStash: false, unsafeReason: 'pasted_placeholder' };
  }
  if (cleaned.length > MAX_STASH_LINES) {
    return { hasDraft: true, draft, lineCount: cleaned.length, safeToStash: false, unsafeReason: 'multiline_overflow' };
  }
  return { hasDraft: true, draft, lineCount: cleaned.length, safeToStash: true };
}

function extractCodexDraft(lines, meta) {
  const start = Math.max(0, lines.length - 12);
  let promptIdx = -1;
  for (let i = lines.length - 1; i >= start; i--) {
    if (NUMBERED_MENU_RE.test(lines[i])) continue;
    if (CODEX_PROMPT_RE.test(lines[i])) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx < 0) return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
  const m = CODEX_PROMPT_RE.exec(lines[promptIdx]);
  const first = (m && m[1] ? m[1] : '').trimEnd();
  const body = [first];
  for (let i = promptIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || RULE_RE.test(l) || STATUS_FOOTER_RE.test(l) || ESC_INTERRUPT_RE.test(l)) break;
    if (/\bcontext left\b|shift\+tab|shift\+ctrl|ctrl\+shift/i.test(l)) break;
    body.push(l.replace(/^\s{1,2}/, ''));
  }
  return normalizeDraftLines(body, { lines, promptRow: promptIdx, meta });
}

function extractBoxedDraft(lines, top, bottom, meta) {
  if (top >= 0 && bottom > top + 1) {
    const inside = lines.slice(top + 1, bottom);
    const firstNonEmpty = inside.findIndex((l) => l.trim().length > 0);
    if (firstNonEmpty < 0) return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
    const promptRow = top + 1 + firstNonEmpty;
    const slice = inside.slice(firstNonEmpty);
    const m = PROMPT_RE.exec(slice[0]);
    if (!m) {
      // Box exists but does not hold a standard prompt line (e.g. a modal/banner)
      return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
    }
    const body = [(m[1] || '').trimEnd(), ...slice.slice(1).map((l) => l.replace(/^\s{1,2}/, ''))];
    return normalizeDraftLines(body, { lines, promptRow, meta });
  }
  // Fallback when no closing horizontal box rules are visible: look for a bottom prompt line
  const start = Math.max(0, lines.length - 10);
  for (let i = lines.length - 1; i >= start; i--) {
    if (NUMBERED_MENU_RE.test(lines[i])) continue;
    const m = PROMPT_RE.exec(lines[i]);
    if (!m) continue;
    const body = [(m[1] || '').trimEnd()];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || RULE_RE.test(l) || STATUS_FOOTER_RE.test(l) || ESC_INTERRUPT_RE.test(l)) break;
      body.push(l.replace(/^\s{1,2}/, ''));
    }
    return normalizeDraftLines(body, { lines, promptRow: i, meta });
  }
  return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
}

function inspectTerminalScreen(screenInput, provider = 'claude', opts = {}) {
  const allowQueueWhileBusy = Boolean(opts && opts.allowQueueWhileBusy === true);
  const meta = unpackScreenInput(screenInput);
  const lines = splitLines(meta.text);
  if (!lines.length) {
    return { blocked: false, isBusy: false, hasDraft: false, draft: '', safeToStash: true };
  }

  const tail12 = lines.slice(-12);
  if (tail12.some((l) => MENU_TEXT_RE.test(l) || NUMBERED_MENU_RE.test(l))) {
    return { blocked: true, reason: 'menu', isBusy: false, hasDraft: false, draft: '', safeToStash: false };
  }

  const { top, bottom, lowestRule } = findBottomRules(lines);
  // Check bottom status footer (below the lowest rule, or last 4 lines) for "esc to interrupt" / "esc to cancel"
  const footerStart = lowestRule >= 0 ? lowestRule + 1 : Math.max(0, lines.length - 4);
  const footerLines = lines.slice(footerStart);
  let isBusy = footerLines.some((l) => ESC_INTERRUPT_RE.test(l));

  if (provider === 'codex') {
    const codexStatus = lines.slice(-6);
    if (codexStatus.some((l) => ESC_INTERRUPT_RE.test(l) || SPINNER_BUSY_RE.test(l))) {
      isBusy = true;
    }
    if (isBusy && !allowQueueWhileBusy) {
      return { blocked: true, reason: 'busy', isBusy: true, hasDraft: false, draft: '', safeToStash: false };
    }
    const draftInfo = extractCodexDraft(lines, meta);
    return { blocked: false, isBusy, ...draftInfo };
  }

  // Claude / AGY / Kiro: also check the 3 lines right above the input box for an active spinner status line
  if (!isBusy && top > 0) {
    const above = lines.slice(Math.max(0, top - 3), top);
    if (above.some((l) => ESC_INTERRUPT_RE.test(l) || SPINNER_BUSY_RE.test(l))) {
      isBusy = true;
    }
  }
  if (isBusy && !allowQueueWhileBusy) {
    return { blocked: true, reason: 'busy', isBusy: true, hasDraft: false, draft: '', safeToStash: false };
  }

  const draftInfo = extractBoxedDraft(lines, top, bottom, meta);
  return { blocked: false, isBusy, ...draftInfo };
}

function createDraftGuard({ idleMs = DEFAULT_DRAFT_IDLE_MS, now = () => Date.now() } = {}) {
  const tracked = new Map(); // sessionId -> { draft, since, lastSeenAt }

  function evaluate(sessionId, screenInput, provider = 'claude', opts = {}) {
    const text = screenInput && typeof screenInput === 'object' ? screenInput.text : screenInput;
    if (typeof text !== 'string' || !text.trim()) {
      return { action: 'send', draft: '', isBusy: false };
    }
    const info = inspectTerminalScreen(screenInput, provider, opts);
    if (info.blocked) {
      tracked.delete(sessionId);
      const msg = info.reason === 'menu'
        ? '终端正打开交互菜单或确认框，暂缓自动投递'
        : '终端正在执行中，延迟至空闲自动投递';
      return { action: 'defer', reason: info.reason, isBusy: info.isBusy, msg };
    }
    if (!info.hasDraft) {
      tracked.delete(sessionId);
      return { action: 'send', draft: '', isBusy: info.isBusy };
    }
    if (!info.safeToStash) {
      return {
        action: 'defer',
        reason: info.unsafeReason || 'unsafe_draft',
        userTyping: true,
        msg: '输入框含粘贴或超长草稿，暂缓自动投递以防丢失',
      };
    }
    const ts = now();
    const prev = tracked.get(sessionId);
    if (!prev || prev.draft !== info.draft) {
      tracked.set(sessionId, { draft: info.draft, since: ts, lastSeenAt: ts });
      return {
        action: 'defer',
        reason: 'typing',
        userTyping: true,
        msg: `检测到输入框有内容，等待停止输入 ${Math.round(idleMs / 1000)} 秒后再自动投递`,
      };
    }
    prev.lastSeenAt = ts;
    const elapsed = ts - prev.since;
    if (elapsed < idleMs) {
      return {
        action: 'defer',
        reason: 'typing',
        userTyping: true,
        msg: `检测到输入框有草稿（已静止 ${Math.floor(elapsed / 1000)}s / ${Math.round(idleMs / 1000)}s），暂缓自动投递`,
      };
    }
    return { action: 'stash_send', draft: info.draft };
  }

  function afterRestore(sessionId, draft) {
    if (draft) {
      const ts = now();
      tracked.set(sessionId, { draft, since: ts, lastSeenAt: ts });
    } else {
      tracked.delete(sessionId);
    }
  }

  function clear(sessionId) {
    tracked.delete(sessionId);
  }

  return { evaluate, afterRestore, clear };
}

module.exports = {
  inspectTerminalScreen,
  createDraftGuard,
  DEFAULT_DRAFT_IDLE_MS,
  MAX_STASH_LINES,
};
