'use strict';
// Inspects a live AI CLI terminal screen before automated (deferIfBusy) delivery:
// 1. Detects active working status bars ("esc to interrupt" / Codex spinner) and open menus/prompts.
// 2. Extracts any unsent user draft inside the bottom input box across Claude Code, Codex, AGY, and Kiro.
// 3. Tracks how long a visible draft has stayed unchanged: while the user is actively typing (< idleMs),
//    defers delivery; once unchanged for >= idleMs and safe to stash, allows "stash -> clear -> send -> restore".

const { plainScreen } = require('./screen-text');

const DEFAULT_DRAFT_IDLE_MS = 10_000;
const MAX_STASH_LINES = 7;

const RULE_RE = /^\s*[─━═\-]{10,}\s*$/;
const PROMPT_RE = /^\s*[❯>](?:\s+(.*))?$/;
const CODEX_PROMPT_RE = /^\s*›(?:\s+(.*))?$/;
const NUMBERED_MENU_RE = /^\s*[❯›>]\s*1\.\s+\S/;

const MENU_TEXT_RE = /\b(?:Press enter to confirm|Esc to cancel|Do you trust|Yes, I trust this folder|Hooks need review|Do you want to proceed\?|Enter to select|Trust this folder\?|Trust and continue)\b/i;
const ESC_INTERRUPT_RE = /\besc to interrupt\b/i;
const SPINNER_BUSY_RE = /^\s*[•◦⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢✻✶✳✽*]\s+(?:Working|Thinking|Running)\b|\b(?:Working|Thinking|Running)\s*\(\d+[smh]/i;

const PLACEHOLDER_RE = /^(?:Try\s+"[^"]*"|Ask anything\.{0,3}|Type your message.*|Ask Codex to do anything.*|Send a message.*)$/i;
const UNSAFE_DRAFT_RE = /\[(?:Pasted text|Image|Attached)[^\]]*\]/i;
const STATUS_FOOTER_RE = /^\s*(?:⏵⏵|⏵|⏸|\?\s*for shortcuts|context left|\d+%\s+context|mode:|accept[- ]edits|auto mode|manual mode|plan mode|bypass permissions)/i;

function splitLines(screenText) {
  const plain = plainScreen(screenText);
  if (plain == null) return [];
  const ls = String(plain).replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (ls.length && !ls[ls.length - 1]) ls.pop();
  return ls;
}

function findBottomRules(lines) {
  let bottom = -1;
  let top = -1;
  const minBottom = Math.max(0, lines.length - 7);
  for (let i = lines.length - 1; i >= minBottom; i--) {
    if (RULE_RE.test(lines[i])) {
      bottom = i;
      break;
    }
  }
  if (bottom > 0) {
    const minTop = Math.max(0, bottom - 16);
    for (let i = bottom - 1; i >= minTop; i--) {
      if (RULE_RE.test(lines[i])) {
        top = i;
        break;
      }
    }
  }
  return { top, bottom };
}

function normalizeDraftLines(rawLines) {
  const cleaned = [...rawLines];
  while (cleaned.length && !cleaned[0].trim()) cleaned.shift();
  while (cleaned.length && !cleaned[cleaned.length - 1].trim()) cleaned.pop();
  if (!cleaned.length) return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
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

function extractCodexDraft(lines) {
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
    if (/\bcontext left\b|shift\+tab/i.test(l)) break;
    body.push(l.replace(/^\s{1,2}/, ''));
  }
  return normalizeDraftLines(body);
}

function extractBoxedDraft(lines, top, bottom) {
  if (top >= 0 && bottom > top + 1) {
    const inside = lines.slice(top + 1, bottom);
    const firstNonEmpty = inside.findIndex((l) => l.trim().length > 0);
    if (firstNonEmpty < 0) return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
    const slice = inside.slice(firstNonEmpty);
    const m = PROMPT_RE.exec(slice[0]);
    if (!m) {
      // Box exists but does not hold a standard prompt line (e.g. a modal/banner)
      return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
    }
    const body = [(m[1] || '').trimEnd(), ...slice.slice(1).map((l) => l.replace(/^\s{1,2}/, ''))];
    return normalizeDraftLines(body);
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
    return normalizeDraftLines(body);
  }
  return { hasDraft: false, draft: '', lineCount: 0, safeToStash: true };
}

function inspectTerminalScreen(screenText, provider = 'claude') {
  const lines = splitLines(screenText);
  if (!lines.length) {
    return { blocked: false, hasDraft: false, draft: '', safeToStash: true };
  }

  const tail12 = lines.slice(-12);
  if (tail12.some((l) => MENU_TEXT_RE.test(l) || NUMBERED_MENU_RE.test(l))) {
    return { blocked: true, reason: 'menu', hasDraft: false, draft: '', safeToStash: false };
  }

  const { top, bottom } = findBottomRules(lines);
  // Check bottom status footer (below bottom rule, or last 4 lines) for "esc to interrupt"
  const footerLines = bottom >= 0 ? lines.slice(bottom + 1) : lines.slice(-4);
  if (footerLines.some((l) => ESC_INTERRUPT_RE.test(l))) {
    return { blocked: true, reason: 'busy', hasDraft: false, draft: '', safeToStash: false };
  }

  if (provider === 'codex') {
    const codexStatus = lines.slice(-6);
    if (codexStatus.some((l) => ESC_INTERRUPT_RE.test(l) || SPINNER_BUSY_RE.test(l))) {
      return { blocked: true, reason: 'busy', hasDraft: false, draft: '', safeToStash: false };
    }
    const draftInfo = extractCodexDraft(lines);
    return { blocked: false, ...draftInfo };
  }

  // Claude / AGY / Kiro: also check the 2 lines right above the input box for an active spinner status line
  if (top > 0) {
    const above = lines.slice(Math.max(0, top - 3), top);
    if (above.some((l) => ESC_INTERRUPT_RE.test(l) || SPINNER_BUSY_RE.test(l))) {
      return { blocked: true, reason: 'busy', hasDraft: false, draft: '', safeToStash: false };
    }
  }

  const draftInfo = extractBoxedDraft(lines, top, bottom);
  return { blocked: false, ...draftInfo };
}

function createDraftGuard({ idleMs = DEFAULT_DRAFT_IDLE_MS, now = () => Date.now() } = {}) {
  const tracked = new Map(); // sessionId -> { draft, since, lastSeenAt }

  function evaluate(sessionId, screenText, provider = 'claude') {
    if (typeof screenText !== 'string' || !screenText.trim()) {
      return { action: 'send', draft: '' };
    }
    const info = inspectTerminalScreen(screenText, provider);
    if (info.blocked) {
      tracked.delete(sessionId);
      const msg = info.reason === 'menu'
        ? '终端正打开交互菜单或确认框，暂缓自动投递'
        : '终端正在执行中，延迟至空闲自动投递';
      return { action: 'defer', reason: info.reason, msg };
    }
    if (!info.hasDraft) {
      tracked.delete(sessionId);
      return { action: 'send', draft: '' };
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
