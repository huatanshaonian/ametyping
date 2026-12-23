// What differs when the session in the terminal is Codex CLI and not Claude Code (remote-control.js, main.js).
'use strict';
const { spawn } = require('child_process');
const { sleep, findCliInChain, sendMultiline, waitCliStarted, findWinCommand } = require('./cli-common');
const { ownHooksOnly } = require('./codex-trust');

const CODEX_EXE = /^codex\.exe$/i;
const SHIM = /^node\.exe$/i;

function findCodex(chain, ownPid) {
  return findCliInChain(chain, ownPid, {
    exeMatch: CODEX_EXE,
    exactMatch: (name) => name === 'codex.exe',
    shimRe: SHIM,
    extraBoundary: (name) => name === 'Codex.exe',
  });
}

const CODEX_BUSY_RE = /esc to interrupt|\b(?:Working|Thinking|Running)\b|\b(?:Allow|Approve)\b|Do you trust|Press enter to confirm|Esc to cancel/i;

// Only the bottom of the screen shows the current state; older transcript lines may still mention "Running" or "Allow".
function screenTail(screen, lines = 8) {
  return String(screen || '').split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join('\n');
}

async function send(bridge, pid, text, opts = {}) {
  const str = String(text || '');
  if (opts.checkBusy !== false && typeof bridge.screen === 'function') {
    const screen = await Promise.resolve(bridge.screen(pid)).catch(() => null);
    if (typeof screen === 'string' && CODEX_BUSY_RE.test(screenTail(screen))) {
      return { ok: false, busy: true, msg: 'Codex 正在忙碌或等待确认，延迟至空闲自动投递' };
    }
  }
  if (opts.clearBeforeSend) {
    const clear = await bridge.key(pid, 'clear');
    if (!clear || !clear.ok) return clear;
    await sleep(150);
  }
  const settleMs = Number.isFinite(Number(opts.settleMs))
    ? Number(opts.settleMs)
    : Math.min(2000, 450 + Math.floor(str.length / 2));
  const r = await sendMultiline(bridge, pid, str, { settleMs });
  if (!r || !r.ok) return r;

  // Verify submission on Codex TUI: long pasted contracts or an open popup can swallow the first Enter.
  // If the terminal screen still shows an unsubmitted input box (and not a running state), send one retry Enter.
  if (typeof bridge.screen === 'function' && opts.verifySubmit !== false) {
    const verifyDelayMs = Number.isFinite(Number(opts.verifyDelayMs)) ? Number(opts.verifyDelayMs) : 700;
    if (verifyDelayMs > 0) await sleep(verifyDelayMs);
    const scr = await bridge.screen(pid).catch(() => null);
    if (typeof scr === 'string' && scr.trim()) {
      const isRunning = /esc to interrupt|Working\b|Thinking\b|Running\b/i.test(scr);
      const isEmptyIdlePrompt = /›\s+Ask Codex to do anything/i.test(scr);
      const hasDraftInPrompt = /›\s+\S/.test(scr) && !isEmptyIdlePrompt;
      if (!isRunning && hasDraftInPrompt) {
        await bridge.key(pid, 'enter');
      }
    }
  }
  return r;
}

// the first line of the paragraph right above a question's "1." option, for a launch report
function questionTitle(text) {
  const lines = String(text || '').split(/\r?\n/);
  const opt = lines.findIndex((s) => /^\s*[›>❯]?\s*1\.\s/.test(s));
  if (opt < 0) return '';
  let j = opt - 1;
  while (j >= 0 && !lines[j].trim()) j--;     // blank lines between the paragraph and its options
  while (j > 0 && lines[j - 1].trim()) j--;   // up to the paragraph's first line
  return j >= 0 ? lines[j].trim().slice(0, 80) : '';
}

function isCodexTrustPrompt(text) {
  const s = String(text || '');
  return /Do you trust the contents of this directory/i.test(s)
    || /Trust this folder\?/i.test(s)
    || (/Trust and continue/i.test(s) && /Open restricted|Folder access|trust/i.test(s));
}

function codexTrustNeedsUp(text) {
  const s = String(text || '');
  return /[›>❯]\s*(?:2\.\s*No|(?:\d+\.\s*)?(?:Open restricted|Open existing task|Quit|Back to Agent Command Center))/i.test(s);
}

// -> 'sent' | 'ready' (nothing to type) | 'stopped' (a screen it does not know) | 'gone' | 'timeout'; waits up to
// waitMs: Codex may take long to come up (MCP servers starting, a slow network).
// "Hooks need review" (a hook new or changed): -> null when it is not that screen; else { stop } (left for a person,
// with why) or { trust: n } (the option number of "Trust all and continue", every hook being AmeTyping's own).
function hooksReview(text, cwd, tried) {
  if (!/Hooks need review/i.test(text)) return null;
  const m = /(\d)\.\s*Trust all and continue/i.exec(text);
  const own = ownHooksOnly({ cwd });
  if (!m || !own.ok || tried) return { stop: `Hooks need review（${!m ? '没有「信任全部」选项' : tried ? '选了信任全部后仍在' : '不全是 AmeTyping 的 hooks：' + own.why}）` };
  return { trust: Number(m[1]) };
}

// moves from the highlighted option (› n.) to option `to`: positive = down
function optionMoves(text, to) {
  const cur = /[›>❯]\s*(\d)\./.exec(text);
  return to - (cur ? Number(cur[1]) : 1);
}

// The empty input box is drawn a moment before a question (Hooks need review came ~3 s after it on dell97): the
// first message is typed only once the box has stayed for READY_POLLS polls in a row.
const READY_POLLS = 5;

async function greet(bridge, pid, prompt, onUpdate = null, { waitMs = 150e3, cwd = '' } = {}) {
  let updateNotified = false;
  let hooksTried = false;
  let readySeen = 0;
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    await sleep(700);
    const text = await bridge.screen(pid);
    if (text == null) return 'gone';
    const hr = hooksReview(text, cwd, hooksTried);
    if (!/›\s+Ask Codex to do anything/.test(text) || hr) readySeen = 0;
    if (hr) {
      if (hr.stop) return 'stopped:' + hr.stop;
      hooksTried = true;
      const d = optionMoves(text, hr.trust);
      for (let k = 0; k < Math.abs(d); k++) { await bridge.key(pid, d > 0 ? 'down' : 'up'); await sleep(120); }
      await sleep(180);
      await bridge.key(pid, 'enter');
    } else if (isCodexTrustPrompt(text)) {
      if (codexTrustNeedsUp(text)) await bridge.key(pid, 'up');
      await bridge.key(pid, 'enter');
    } else if (/Update available|New version available/i.test(text) && /(\d)\.\s*(?:Skip|Not now|Ignore|Dismiss|Later|Continue without)/i.test(text)) {
      if (!updateNotified && typeof onUpdate === 'function') {
        updateNotified = true;
        const verLine = String(text).split(/\r?\n/).find((l) => /Update available|New version available/i.test(l)) || 'Update available';
        try { onUpdate({ tool: 'codex', detail: verLine.trim().slice(0, 160), at: Date.now() }); } catch {}
      }
      const skipM = /(\d)\.\s*(?:Skip|Not now|Ignore|Dismiss|Later|Continue without)/i.exec(text);
      const curM = /[›>❯]\s*(\d)\./.exec(text);
      const diff = (skipM ? Number(skipM[1]) : 2) - (curM ? Number(curM[1]) : 1);
      for (let k = 0; k < Math.abs(diff); k++) {
        await bridge.key(pid, diff > 0 ? 'down' : 'up');
        await sleep(120);
      }
      await sleep(180);
      await bridge.key(pid, 'enter');
    } else if (/enter confirm|Press enter to continue/i.test(text) && !/Update available|New version available/i.test(text)) {
      return 'stopped:' + questionTitle(text);   // e.g. "Hooks need review": left for a person, and said
    } else if (/›\s+Ask Codex to do anything/.test(text)) {
      if (!prompt) return 'ready';
      if (++readySeen < READY_POLLS) continue;
      await send(bridge, pid, prompt);
      return 'sent';
    }
  }
  return 'timeout';
}

function started(bridge, pid, tries = 40) {
  return waitCliStarted(bridge, pid, { primaryMatch: (n) => n === 'codex.exe', fallbackRe: CODEX_EXE }, tries);
}

function command(env) {
  return findWinCommand('codex', env || process.env);
}

function codexModelArgs(model) {
  const m = typeof model === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(model.trim()) ? model.trim() : '';
  if (!m) return [];
  const ef = /^(.+)-(low|medium|high|xhigh|max|ultra)$/i.exec(m);
  return ef ? ['--model', ef[1], '-c', `model_reasoning_effort="${ef[2].toLowerCase()}"`] : ['--model', m];
}

function resume(id, cwd, text, model = '') {
  const c = command();
  if (!c || !/^[0-9a-f-]{36}$/.test(String(id))) return null;
  const p = spawn(c.exe, [...c.args, 'exec', 'resume', '--skip-git-repo-check', ...codexModelArgs(model), id, '-'], {
    cwd,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  p.on('error', () => {});
  p.stdin.on('error', () => {});
  p.stdin.end(text);
  return p;
}

module.exports = { CODEX_EXE, findCodex, send, screenTail, greet, started, command, resume, isCodexTrustPrompt, codexTrustNeedsUp, questionTitle, hooksReview, optionMoves };
