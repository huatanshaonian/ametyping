// Permission mode read from a terminal's status line under the input box (Shift+Tab cycles it):
//   Claude Code: ⏵⏵ auto mode on · ⏸ manual mode on · ⏵⏵ accept edits on · ⏸ plan mode on · ⏵⏵ bypass permissions on
//   Antigravity: mode: accept-edits · accept edits (shift+tab) · plan mode · auto mode · manual mode
// Only the bottom lines are looked at, so words inside the conversation above never count. null when unreadable.
'use strict';

const MODES = {
  'auto mode': 'auto',
  'auto': 'auto',
  'manual mode': 'manual',
  'manual': 'manual',
  'default': 'manual',
  'accept edits': 'acceptEdits',
  'accept-edits': 'acceptEdits',
  'plan mode': 'plan',
  'plan': 'plan',
  'bypass permissions': 'bypassPermissions',
  'bypass-permissions': 'bypassPermissions',
};
const LINE = /^\s*(?:⏵⏵|⏵|⏸)\s*(auto mode|manual mode|accept edits|accept-edits|plan mode|bypass permissions)(?: on)?\b/i;
const AGY_LINE = /(?:^|[·|•]\s*)(?:mode\s*[:=]\s*(auto|manual|default|accept[- ]edits|plan|bypass[- ]permissions)\b|(auto mode|manual mode|accept[- ]edits|plan mode|bypass[- ]permissions)(?:\s+on)?(?=\s*(?:·|\(|$|\|)))/i;
const AGY_SHIFT_TAB = /\b(auto|manual|accept[- ]edits|plan)\b(?=[^|\n]{0,36}shift\+tab)/i;

function modeFromScreen(text) {
  const lines = String(text || '').split('\n').filter((l) => l.trim()).slice(-6).reverse();
  for (const l of lines) {
    const m = LINE.exec(l);
    if (m) return MODES[m[1].toLowerCase()] || null;
  }
  for (const l of lines) {
    const m = AGY_LINE.exec(l) || AGY_SHIFT_TAB.exec(l);
    const key = m && (m[1] || m[2]);
    if (key) return MODES[key.toLowerCase()] || null;
  }
  return null;
}

module.exports = { modeFromScreen, MODES: [...new Set(Object.values(MODES))] };
