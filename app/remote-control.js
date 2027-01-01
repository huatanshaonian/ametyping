// Replying to a session from the panel or the dashboard: type text into its terminal, press a navigation key
// there (the terminal's own menus -- /model, /resume, prompts), or, when its process is gone, continue it in the
// background with `claude -p --resume`. Also starts Claude Code in a folder, in a new console window.
// A Codex CLI session the same way; what differs for it is in codex-cli.js.
// Windows only (console input via bridge.js).
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { modeFromScreen } = require('./permission-mode');
const { tidyScreen, plainScreen } = require('./screen-text');
const { createDraftGuard, inspectTerminalScreen } = require('./terminal-input-guard');
const { sleep, cleanMeshEnv } = require('./cli-common');
const { cleanModelId, normalizeEffort, opencodeModelWithEffort, cliModelEffortArgs } = require('./cli-effort');
const codexCli = require('./codex-cli');
const daemon = require('./codex-daemon');
const menu = require('./codex-menu');
const { prepareCodexTrust } = require('./codex-trust');
const { ensureClaudeTrust } = require('./claude-trust');
const codexSessions = require('./codex-sessions');
const codexRecords = require('./codex-records');
const agyCli = require('./agy-cli');
const agySessions = require('./agy-sessions');
const agyRecords = require('./agy-records');
const kiroCli = require('./kiro-cli');
const kiroSessions = require('./kiro-sessions');
const kiroRecords = require('./kiro-records');
const opencode = require('./opencode');
const meshLaunch = require('./mesh-launch');
// an agent that (re)started the pet may have left NO_COLOR / TERM=dumb in its environment: keep them out of the windows
meshLaunch.cleanTermEnv(process.env);
const btwPanel = require('./btw-panel');
const claudeApi = require('./claude-api');
// this computer's proxy for Codex (remote/agent/harness.js; a copy of the pet without remote/ has none)
let harnessProxy = () => '', harnessNoProxy = 'localhost,127.0.0.1,::1';
try { ({ proxyFor: harnessProxy, NO_PROXY: harnessNoProxy } = require('../remote/agent/harness')); } catch {}
const { createProfiles } = claudeApi;

const KEYS = new Set(['up', 'down', 'left', 'right', 'enter', 'esc', 'tab', 'btab', 'bksp', 'ctrlxs']);
const CTRL = /^ctrl[abe-y]$/;
const ps = (x) => "'" + String(x).replace(/'/g, "''") + "'";

function meshPsPrefix(mEnv) {
  return meshLaunch.PS_CLEAN_TERM + (mEnv ? Object.entries(mEnv).map(([k, v]) => `$env:${k} = ${ps(v)}; `).join('') : '');
}

// deps: { sessions, permissions, bridge, procAlive, pushBubble, home, onBtw, onWindowLaunched }
function createRemoteControl({ sessions, codexControl = daemon.control, permissions, bridge, procAlive, pushBubble, home, onBtw = () => {}, onCliUpdate = null, onWindowLaunched = null, draftIdleMs, restoreDelayMs = 400, now }) {
  // /btw answers read off the console (btw-panel.js): kept on the session for the agent (/control/state), and
  // onBtw(s, item) for the panel's own conversation
  const btw = btwPanel.createBtw({ onChange: onBtw });
  const draftGuard = createDraftGuard({ ...(Number.isFinite(draftIdleMs) ? { idleMs: draftIdleMs } : {}), ...(typeof now === 'function' ? { now } : {}) });
  const consoleIo = (pid) => ({ screen: async () => plainScreen(await bridge.screen(pid)), key: (k) => (k === 'f' ? bridge.type(pid, 'f') : bridge.key(pid, k)) });

  async function restoreDraft(pid, provider, draft) {
    if (!draft || typeof bridge.type !== 'function') return;
    if (restoreDelayMs > 0) await sleep(restoreDelayMs);
    if (provider === 'codex' && draft.includes('\n')) {
      const lines = draft.replace(/\r\n/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) await bridge.type(pid, lines[i]);
        if (i < lines.length - 1) await bridge.key(pid, 'ctrlj');
      }
      return;
    }
    await bridge.type(pid, draft);
  }
  function claudeExe() {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      const f = path.join(dir, 'claude.exe'); if (dir && fs.existsSync(f)) return f;
    }
    const f = path.join(home(), '.local', 'bin', 'claude.exe');
    return fs.existsSync(f) ? f : null;
  }
  // the session's process is gone: continue it in the background; its hooks report back like any other
  // session, and the transcript it appends to is the same file the panel shows
  function resumeHeadless(s, text) {
    if (s.provider === 'opencode') {
      const cwd = s.cwd && fs.existsSync(s.cwd) ? s.cwd : home();
      const p = opencode.resume(s.id, cwd, text);
      if (!p) return { ok: false, msg: '找不到 opencode，没法在后台续聊' };
      p.once('close', () => { s.headless = false; s.claudePid = null; s.fromPid = null; s.state = 'ended'; s.last = Date.now(); pushBubble(null); });
      s.headless = true; s.state = 'message'; s.last = Date.now();
      pushBubble(null);
      return { ok: true, msg: '这个会话已经关了，在后台用 opencode run 续上（按 OpenCode 的权限规则自动允许未被明确拒绝的操作）' };
    }
    const codex = s.provider === 'codex';
    const agy = s.provider === 'agy';
    const kiro = s.provider === 'kiro';
    const cwd = s.cwd && fs.existsSync(s.cwd) ? s.cwd : home();
    const sModelRaw = s.model && typeof s.model === 'object' ? s.model.id : (typeof s.model === 'string' ? s.model : '');
    let p;
    if (codex) {
      const m = codexRecords.resumeModelOf(s.transcript || s.rawSession) || sModelRaw;
      p = codexCli.resume(s.rawSession, cwd, text, m);
      if (!p) return { ok: false, msg: '找不到 codex，没法在后台续聊' };
    } else if (agy) {
      const m = agyRecords.resumeModelOf(s.transcript || s.rawSession, home()) || agyRecords.agyDisplayToSlug(sModelRaw);
      p = agyCli.resume(s.rawSession, cwd, text, m);
      if (!p) return { ok: false, msg: '找不到 agy，没法在后台续聊' };
    } else if (kiro) {
      const m = kiroRecords.resumeModelOf(s.transcript || s.rawSession) || sModelRaw;
      p = kiroCli.resume(s.rawSession, cwd, text, m);
      if (!p) return { ok: false, msg: '找不到 kiro-cli，没法在后台续聊' };
    } else {
      const exe = claudeExe();
      if (!exe) return { ok: false, msg: '找不到 claude.exe，没法在后台续聊' };
      const plan = claudeApi.resumePlan(s.api, process.env, { cwd, args: ['-p', '--resume', s.id] });
      if (!plan.ok) return plan;
      p = spawn(plan.command ? plan.command.exe : exe, plan.command ? plan.command.args : ['-p', '--resume', s.id],
        { cwd, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env: plan.env });
      p.on('error', plan.cleanup);
      p.stdin.on('error', () => {});
      p.stdin.end(text);                                           // prompt on stdin: never parsed as an option
      p.on('close', plan.cleanup);
    }
    p.once('close', () => { s.headless = false; s.claudePid = null; s.fromPid = null; s.state = 'ended'; s.last = Date.now(); pushBubble(null); });
    s.headless = true; s.state = 'message'; s.last = Date.now();
    pushBubble(null);
    return { ok: true, msg: codex ? '这个会话已经关了，在后台用 codex exec resume 续上（不会再问你确认：按 Codex 自己的沙箱设置来）'
      : agy ? '这个会话已经关了，在后台用 agy --conversation -p 续上（自动允许权限操作）'
      : kiro ? '这个会话已经关了，在后台用 kiro-cli chat --resume-id 续上（--trust-all-tools 自动允许权限操作）'
      : '这个会话已经关了，在后台用 claude -p --resume 续上（需要确认权限的操作会被跳过）' };
  }

  // a permission prompt is open in the terminal: typed text would land in it and pick options.
  // ("waiting" alone is not enough: Claude also notifies "waiting for your input" when it is simply idle)
  function asking(s) {
    if (permissions.list(s.id).length) return true;
    if (typeof s.asking === 'boolean') return s.asking;
    const last = [...(s.lines || [])].reverse().find((l) => !l.sep);
    return s.state === 'waiting' && !!last && /确认/.test(last.text);
  }

  // the live terminal of a session, or why there is none
  async function terminalOf(s) {
    if (!s) return { msg: '这个会话已经不在列表里了' };
    if (s.headless) return { msg: '后台续聊还在跑，等它这一轮完成再发' };
    if (s.codexDaemon && s.state !== 'ended') {
      const pid = await menu.target(bridge, s);
      return pid ? { pid } : { msg: '请先发送 / 指令打开 Codex 菜单' };
    }
    if (!s.claudePid || !(await procAlive(s.claudePid))) return { gone: true };
    if (!s.terminal) return { msg: '这个会话不在终端里（IDE 插件 / 桌面 App），没法从这里操作' };
    return { pid: s.claudePid };
  }

  async function readScreenForGuard(pid) {
    if (typeof bridge.screenMeta === 'function') {
      const m = await Promise.resolve(bridge.screenMeta(pid)).catch(() => null);
      if (m != null) return m;
    }
    if (typeof bridge.screen === 'function') {
      return await Promise.resolve(bridge.screen(pid)).catch(() => null);
    }
    return null;
  }

  // Safely interrupt a running terminal turn via Esc and wait until the input prompt settles.
  // Refuses when an interactive menu/trust dialog is open so Esc never dismisses/picks options blindly.
  async function interruptTerminalTurn(pid, s, { maxWaitMs = 4500, pollMs = 300 } = {}) {
    const provider = s.provider || 'claude';
    const workingState = ['working', 'thinking', 'reading', 'message'].includes(s.state);
    const scr = await readScreenForGuard(pid);
    if (scr != null) {
      const info = inspectTerminalScreen(scr, provider);
      if (info.reason === 'menu') {
        return { ok: false, busy: true, msg: '终端正打开交互菜单或确认框，为防误选未执行中断插话' };
      }
      if (!info.isBusy && !workingState) return { ok: true, interrupted: false };
    } else if (!workingState) {
      return { ok: true, interrupted: false };
    }
    const r = await bridge.key(pid, 'esc');
    if (!r || !r.ok) return { ok: false, msg: '发送中断键 Esc 失败：' + ((r && r.err) || '未知错误') };
    const deadline = Date.now() + maxWaitMs;
    let retried = false;
    const retryAt = Date.now() + Math.floor(maxWaitMs * 0.48);
    while (Date.now() < deadline) {
      await sleep(pollMs);
      const next = await readScreenForGuard(pid);
      if (next == null) break;
      const ni = inspectTerminalScreen(next, provider);
      if (ni.reason === 'menu') {
        return { ok: false, busy: true, msg: '中断后终端处于交互菜单，暂缓注入紧急消息' };
      }
      if (!ni.isBusy) return { ok: true, interrupted: true };
      if (!retried && Date.now() >= retryAt) {
        retried = true;
        await bridge.key(pid, 'esc').catch(() => {});
      }
    }
    return { ok: true, interrupted: true };
  }

  async function chatSend(id, text, opts = {}) {
    const deferIfBusy = !!(opts && opts.deferIfBusy === true);
    const allowQueueWhileBusy = !!(opts && opts.allowQueueWhileBusy === true);
    const interrupt = !!(opts && opts.interrupt === true);
    const noHeadless = !!(opts && opts.noHeadless === true);
    // OpenCode: there is no terminal; the plugin answers through OpenCode's own session API (and it knows the
    // session even when the panel has not seen it yet -- a session reopened from the dashboard's history)
    if (String(id).startsWith('opencode:')) {
      const s = sessions.get(id);
      if (s && s.state === 'ended') {
        if (noHeadless) return { ok: false, gone: true, msg: '目标会话进程已退出，需重新拉起交互终端' };
        return resumeHeadless(s, text);
      }
      if (s && asking(s)) return { ok: false, msg: '它在等你确认，先处理确认（面板卡片或终端里）' };
      if (interrupt) {
        await opencode.interrupt(id).catch(() => {});
        await sleep(350);
      }
      const r = await opencode.control(id, text);
      if (r.ok && s) { s.last = Date.now(); }
      return r;
    }
    let s = sessions.get(id);
    if (String(id).startsWith('agy:') && (!s || !s.claudePid || !(await procAlive(s.claudePid)))) {
      const rawId = String(id).slice(4);
      const livePid = typeof agyCli.findRunningByConversation === 'function'
        ? await agyCli.findRunningByConversation(rawId)
        : 0;
      if (livePid > 0) {
        const tNow = Date.now();
        if (!s) {
          s = { id, provider: 'agy', rawSession: rawId, project: '', cwd: '', lines: [], steps: 0, t0: tNow, last: tNow, born: tNow };
          sessions.set(id, s);
        }
        Object.assign(s, { state: 'idle', last: tNow, dormant: false, claudePid: livePid, fromPid: null, headless: false, terminal: true });
        s.processIdentity = bridge.identity ? await bridge.identity(livePid) : null;
        try { require('./agy-sessions').remember(s, home()); } catch {}
        pushBubble(null);
      } else if (!s && /^[0-9a-f-]{36}$/i.test(rawId)) {
        const tNow = Date.now();
        s = { id, provider: 'agy', rawSession: rawId, project: '', cwd: home(), lines: [], steps: 0, t0: tNow, last: tNow, born: tNow, state: 'ended' };
        sessions.set(id, s);
      }
    }
    if (s?.codexDaemon && s.state !== 'ended') {
      if (s.headless || asking(s)) return { ok: false, busy: true, msg: '请先处理当前确认' };
      if (id !== 'codex:' + s.rawSession) return { ok: false, msg: 'Codex 会话 ID 不匹配' };
      if (interrupt) {
        await codexControl(s.rawSession, '/interrupt').catch(() => {});
        await sleep(350);
      }
      const result = await codexControl(s.rawSession, text);
      if (result.menu) {
        const shown = await menu.open(bridge, s, text.trim());
        if (shown.ok) shown.screen = tidyScreen(shown.screen);
        return shown;
      }
      if (result.ok) s.last = Date.now();
      return result;
    }
    const t = await terminalOf(s);
    if (t.msg) return { ok: false, ...(noHeadless && !s ? { gone: true } : {}), msg: t.msg };
    if (t.pid) {
      if (asking(s)) return { ok: false, ...(s.provider === 'codex' || deferIfBusy ? { busy: true } : {}), msg: '它在等你确认，先处理确认（面板卡片或终端里）' };
      const claude = s.provider !== 'codex' && s.provider !== 'agy' && s.provider !== 'kiro';
      let stashedDraft = '';
      let interrupted = false;
      if (interrupt) {
        draftGuard.clear(s.id);
        const ir = await interruptTerminalTurn(t.pid, s);
        if (!ir.ok) return ir;
        interrupted = Boolean(ir.interrupted);
      } else if (deferIfBusy && (typeof bridge.screenMeta === 'function' || typeof bridge.screen === 'function')) {
        const scr = await readScreenForGuard(t.pid);
        const verdict = draftGuard.evaluate(s.id, scr, s.provider || 'claude', { allowQueueWhileBusy });
        if (verdict.action === 'defer') {
          return { ok: false, busy: true, ...(verdict.userTyping ? { userTyping: true } : {}), msg: verdict.msg };
        }
        if (verdict.action === 'stash_send') stashedDraft = verdict.draft;
      } else {
        draftGuard.clear(s.id);
      }
      if (claude) await btw.beforeSend(s, consoleIo(t.pid));       // (an open /btw overlay would swallow the message)
      // whatever was typed in the terminal's own input box first: out of the way (Ctrl+Y there brings it back), so the
      // reply goes as it is and not glued to half a sentence
      if (s.provider !== 'codex') {
        await bridge.key(t.pid, 'clear');
        await new Promise((res) => setTimeout(res, 150));
      }
      const r = claude ? await bridge.send(t.pid, text) : s.provider === 'agy' ? await agyCli.send(bridge, t.pid, text) : s.provider === 'kiro' ? await kiroCli.send(bridge, t.pid, text) : await codexCli.send(bridge, t.pid, text, { clearBeforeSend: true, checkBusy: false });
      if (r.ok && stashedDraft) {
        await restoreDraft(t.pid, s.provider || 'claude', stashedDraft).catch(() => {});
        draftGuard.afterRestore(s.id, stashedDraft);
      } else if (r.ok) {
        draftGuard.clear(s.id);
      }
      if (r.ok && claude && btwPanel.isBtw(text)) btw.sent(s, consoleIo(t.pid), btwPanel.questionOf(text));
      return r.ok ? { ok: true, ...(stashedDraft ? { draftRestored: true } : {}), ...(interrupted ? { interrupted: true } : {}) } : { ok: false, ...(r.busy ? { busy: true } : {}), msg: r.msg || ('发送失败：' + r.err) };
    }
    if (s.state !== 'ended' && !s.claudePid) return { ok: false, msg: '还不知道这个会话在哪个终端里（等它下一次有动静）' };
    if (noHeadless) return { ok: false, gone: true, msg: '目标会话进程已退出，需重新拉起交互终端' };
    return resumeHeadless(s, text);
  }

  // one navigation key into the session's terminal (only a live terminal session; menus and prompts are its use)
  // wantScreen: the screen as it is a moment after the key comes with the answer (the dashboard's 终端画面 is open)
  // "c:text": typed as it is, without Enter -- the letter a menu takes ("s to use this session only", "2" for the
  // second), what goes into a menu's search box, a path
  async function chatKey(id, key, wantScreen = false, hl = false) {
    // OpenCode's menus live in its terminal, not in the session API; only "interrupt" maps onto a key here
    if (String(id).startsWith('opencode:')) {
      if (key === 'ctrlb') return opencode.background(id);
      if (key !== 'esc' && key !== 'btwfork') return { ok: false, msg: 'OpenCode 没有终端按键；直接发消息即可，Esc 用来中断，Ctrl+B 可转后台' };
      if (key === 'btwfork') return { ok: false, msg: '不支持' };
      const r = await opencode.interrupt(id);
      if (!r.ok) return r;
      if (!wantScreen) return { ok: true };
      const sc = await opencode.screen(id);
      return { ok: true, screen: sc.ok ? sc.screen : undefined };
    }
    const s = sessions.get(id);
    if (s?.codexDaemon && s.state !== 'ended' && key === 'esc' && !(await menu.target(bridge, s))) {
      return codexControl(s.rawSession, '/interrupt');
    }
    const ch = /^c:([^\x00-\x1f\x7f]{1,200})$/.exec(key);
    if (!KEYS.has(key) && !CTRL.test(key) && !ch && key !== 'btwfork') return { ok: false, msg: '不支持的按键' };
    const t = await terminalOf(sessions.get(id));
    if (t.msg) return { ok: false, msg: t.msg };
    if (!t.pid) return { ok: false, msg: '这个会话已经不在终端里运行，按键没有对象' };
    if (key === 'btwfork') return btw.fork(sessions.get(id), consoleIo(t.pid));   // "f" in the /btw overlay, while it is open
    const r = ch ? await bridge.type(t.pid, ch[1]) : await bridge.key(t.pid, key);
    if (!r.ok) return { ok: false, msg: '按键失败：' + r.err };
    if (key !== 'btab' && !wantScreen) return { ok: true };
    // Shift+Tab: the mode it switched to, read once from the redrawn status line (the transcript only records the
    // mode with the next message). (Text typed into a menu's search box: the list under it takes a little longer.)
    await sleep(ch && ch[1].length > 1 ? 700 : 350);
    const text = await bridge.screen(t.pid, hl);
    return { ok: true, mode: key === 'btab' && sessions.get(id).provider !== 'codex' && sessions.get(id).provider !== 'kiro' ? modeFromScreen(plainScreen(text)) : undefined, screen: wantScreen ? tidyScreen(text) || '' : undefined };
  }

  // what the session's terminal shows right now (asked for by you in the dashboard, never polled): Claude Code's own
  // menus and prompts are only there
  async function chatScreen(id, hl = false) {
    // OpenCode: the conversation the plugin mirrors, rendered as text (its TUI's own menus are not readable here)
    if (String(id).startsWith('opencode:')) return opencode.screen(id);
    const t = await terminalOf(sessions.get(id));
    if (t.msg) return { ok: false, msg: t.msg };
    if (!t.pid) return { ok: false, msg: '这个会话已经不在终端里运行，没有画面' };
    const text = await bridge.screen(t.pid, hl);
    return text == null ? { ok: false, msg: '读不到终端画面' } : { ok: true, screen: tidyScreen(text) };
  }

  // a new Claude Code session in a folder (checked by the agent), in its own console window; its hooks make it
  // appear on the panel and the dashboard like any session you started yourself. A folder Claude Code has not seen
  // asks whether to trust it before any hook runs (so the dashboard could not see it): starting it from the dashboard
  // is that choice, so the prompt is answered here by reading the window's screen for a little while.
  function answerTrust(pid) {
    let n = 0;
    const tick = async () => {
      if (++n > 35) return;
      const text = await bridge.screen(pid);
      if (text == null) return;                                    // the window is gone
      if (/Yes, I trust this folder/.test(text)) {
        if (/❯\s*(\d\.\s*)?No, exit/.test(text)) await bridge.key(pid, 'down');
        await bridge.key(pid, 'enter');
        return;
      }
      setTimeout(tick, 700);
    };
    setTimeout(tick, 1000);
  }
  // A Codex thread opened again in a window of ours. Codex runs no hook until the first message of the new window
  // (Claude Code's SessionStart comes at once), so nothing would say the thread is open: it stayed "历史" on the
  // dashboard, where a message can only be sent to an open session -- never to become one. It is put on the list here,
  // by the process we started.
  async function adoptCliWindow(provider, cliMod, regMod, id, pid, cwd) {
    const cpid = await cliMod.started(bridge, pid);
    if (!cpid) return;
    const t = Date.now();
    let s = sessions.get(id);
    if (s && s.claudePid && s.state !== 'ended') return;
    const rawSession = id.slice(provider.length + 1);
    if (!s) {
      s = { id, provider, rawSession, project: path.basename(cwd), cwd, lines: [], steps: 0, t0: t, born: t };
      sessions.set(id, s);
    }
    Object.assign(s, { codexDaemon: false, state: 'idle', last: t, dormant: false, claudePid: cpid, fromPid: null, headless: false, terminal: true });
    s.processIdentity = bridge.identity ? await bridge.identity(cpid) : null;
    regMod.remember(s, home());
    pushBubble(null);
  }

  async function adoptOpenCode(id, cwd) {
    for (let n = 0; n < 20; n++) {
      const m = opencode.metaOf(id);
      if (m) {
        const t = Date.now();
        let s = sessions.get(id);
        if (!s) { s = { id, provider: 'opencode', rawSession: opencode.rawId(id), project: path.basename(cwd), cwd, lines: [], steps: 0, t0: t, born: t }; sessions.set(id, s); }
        Object.assign(s, { state: 'idle', last: t, dormant: false, claudePid: m.pid, fromPid: null, headless: false, terminal: true, transcript: m.transcript, title: s.title || m.title });
        pushBubble(null);
        return;
      }
      await sleep(500);
    }
  }

  // resume: a past conversation's id -- `claude --resume <id>` there instead of a new session (its folder, from its
  // own transcript, is what the agent passes as cwd); a Codex thread's ("codex:<id>") -- `codex resume <id>`
  // tool: 'codex' | 'agy' -- a new Codex or Antigravity session instead of Claude Code's
  async function launch(cwd, prompt, resume = '', tool = 'claude', apiArg = null, meshEnv = null, modelArg = null, effortArg = null) {
    const mEnv = cleanMeshEnv(meshEnv);
    const thread = /^codex:/.test(resume) ? resume.slice(6) : '';
    const agyThread = /^agy:/.test(resume) ? resume.slice(4) : '';
    const kiroThread = /^kiro:/.test(resume) ? resume.slice(5) : '';
    const ocThread = /^opencode:/.test(resume) ? opencode.rawId(resume) : '';
    const isAgyTarget = !!agyThread || (!resume && tool === 'agy');
    const isKiroTarget = !!kiroThread || (!resume && tool === 'kiro');
    const rawMod = typeof modelArg === 'string' ? modelArg.trim() : '';
    const normMod = isAgyTarget ? agyRecords.agyDisplayToSlug(rawMod)
      : (isKiroTarget && rawMod.toLowerCase() === 'auto') ? ''
      : rawMod;
    const model = cleanModelId(normMod);
    const effort = normalizeEffort(effortArg);
    const openMode = !!ocThread || (!resume && tool === 'opencode');
    if (resume && !openMode && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(thread || agyThread || kiroThread || resume)) return { ok: false, msg: '无效请求' };
    if (resume && openMode && !opencode.isId(ocThread)) return { ok: false, msg: '无效请求' };
    if (resume) {
      const s = sessions.get(resume);
      if (s && s.claudePid && await procAlive(s.claudePid)) return { ok: false, alreadyRunning: true, pid: s.claudePid, msg: '这个会话还开着' };
      if (agyThread && typeof agyCli.findRunningByConversation === 'function') {
        const livePid = await agyCli.findRunningByConversation(agyThread);
        if (livePid > 0) {
          const tNow = Date.now();
          let cur = sessions.get(resume);
          if (!cur) {
            cur = { id: resume, provider: 'agy', rawSession: agyThread, project: path.basename(cwd), cwd, lines: [], steps: 0, t0: tNow, last: tNow, born: tNow };
            sessions.set(resume, cur);
          }
          Object.assign(cur, { state: 'idle', last: tNow, dormant: false, claudePid: livePid, fromPid: null, headless: false, terminal: true });
          cur.processIdentity = bridge.identity ? await bridge.identity(livePid) : null;
          try { agySessions.remember(cur, home()); } catch {}
          pushBubble(null);
          return { ok: false, alreadyRunning: true, pid: livePid, msg: '这个会话还开着' };
        }
      }
    }
    let st; try { st = fs.statSync(cwd); } catch { return { ok: false, msg: resume ? '这个会话原来的文件夹已经不在了：' + cwd : '找不到这个文件夹' }; }
    if (!st.isDirectory()) return { ok: false, msg: '这不是文件夹' };
    if (openMode) {
      // OpenCode's TUI in a new console window: -s <session> continues one, --prompt <text> starts with a message
      // The TUI has no --model flag (passing -m makes it print its usage and exit: the window flashes and is gone). A
      // chosen model goes in by creating the session first, with that model, through the background service, then
      // opening it with -s (opencode.createSession). If that fails the TUI starts with its default model instead.
      let presetSid = '';
      let modelNote = '';
      const ocModel = opencodeModelWithEffort(model, effort);
      if (!ocThread && ocModel && ocModel.includes('/')) {
        const made = await opencode.createSession({ cwd, model: ocModel, env: process.env });
        if (made.ok) presetSid = made.id; else modelNote = `（没能预设模型 ${ocModel}：${made.msg}，用的是默认模型）`;
      }
      const spec = opencode.launchSpec({ resume: ocThread, session: presetSid, prompt });
      if (!spec) return { ok: false, msg: '找不到 opencode' };
      let pid;
      if (mEnv) {
        const cmd = `${meshPsPrefix(mEnv)}& ${ps(spec.exe)}${spec.args.length ? ' ' + spec.args.map(ps).join(' ') : ''}`;
        pid = await bridge.launch('powershell.exe', ['-NoLogo', '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')], cwd);
      } else pid = await bridge.launch(spec.exe, spec.args, cwd);
      if (!pid) return { ok: false, msg: '启动失败' };
      if (mEnv && typeof onWindowLaunched === 'function') {
        Promise.resolve(onWindowLaunched({ pid, meshEnv: mEnv, cwd, resume: resume || '', tool: 'opencode' })).catch(() => {});
      }
      if (ocThread) adoptOpenCode(resume, cwd).catch(() => {});
      else if (presetSid) adoptOpenCode(opencode.nsId(presetSid), cwd).catch(() => {});
      return { ok: true, pid, msg: resume ? '已在这台电脑上打开一个新的命令行窗口，接着这个 OpenCode 会话（第一次有动静后出现在列表里）' : '已在这台电脑上打开一个新的命令行窗口启动 OpenCode' + modelNote };
    }
    const codex = !!thread || (!resume && tool === 'codex');
    const agy = !!agyThread || (!resume && tool === 'agy');
    const kiro = !!kiroThread || (!resume && tool === 'kiro');
    const cx = codex ? codexCli.command() : agy ? agyCli.command() : kiro ? kiroCli.command() : null;
    const exe = (codex || agy || kiro) ? cx && cx.exe : claudeExe();
    if (!exe) return { ok: false, msg: codex ? '找不到 codex' : agy ? '找不到 agy' : kiro ? '找不到 kiro-cli' : '找不到 claude.exe' };
    const api = (codex || agy || kiro) ? null : claudeApi.localApi(apiArg);
    if (!codex && !agy && !kiro && apiArg && !api) return { ok: false, msg: '这台电脑的本地启动入口不可用，请检查 cc-environments 配置' };
    const first = String(prompt || '').trim();
    const targetTool = codex ? 'codex' : agy ? 'agy' : kiro ? 'kiro' : 'claude';
    const modelArgs = cliModelEffortArgs(targetTool, model, effort);
    // (Codex/agy/kiro first message is typed into it once it is up, not passed along: it may be started through
    // cmd.exe, where a sentence with quotes or an & in it does not survive as an argument)
    const viaCmdShim = Boolean(codex && cx && /cmd\.exe$/i.test(cx.exe));
    const codexTrust = codex ? prepareCodexTrust(cwd, { home: home(), cmdSafe: viaCmdShim }) : null;
    const codexFlags = ['-c', 'check_for_update_on_startup=false', ...(codexTrust ? codexTrust.cliArgs : [])];
    // A mesh worker's folder was checked against the project's workspaces by the server: trust it up front
    // (answerTrust below stays as the fallback for dashboard launches).
    if (!codex && !agy && !kiro && !resume && mEnv) { try { ensureClaudeTrust(cwd, { home: home() }); } catch {} }
    const args = thread ? [...cx.args, ...codexFlags, ...modelArgs, 'resume', thread] : codex ? [...cx.args, ...codexFlags, ...modelArgs]
      : agyThread ? [...cx.args, ...modelArgs, '--conversation', agyThread] : agy ? [...cx.args, ...modelArgs]
      : kiroThread ? [...cx.args, 'chat', '--resume-id', kiroThread, ...modelArgs] : kiro ? [...cx.args, 'chat', ...modelArgs]
      : [...(resume ? [...modelArgs, '--resume', resume] : [...modelArgs, ...(first ? [first] : [])])];
    // ~/.ametyping/launch.ps1, when it is there, runs first in the new window (e.g. `proxy`, a function of your PowerShell
    // profile: the pet's own environment has no proxy set) -- Claude Code is then started from that PowerShell, as you
    // would by hand. (The Linux service has ~/.ametyping/launch.sh for the same.) The command goes in encoded: no quoting.
    const pre = path.join(home(), '.ametyping', 'launch.ps1');
    // Codex goes abroad through this computer's proxy (set here or found by the agent: remote/agent/harness.js), set
    // after launch.ps1 so that it holds; Claude Code / OpenCode reach Magpie on the LAN
    const cxProxy = codex ? harnessProxy('codex') : '';
    const proxyCmd = cxProxy ? ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].map((k) => `$env:${k} = ${ps(cxProxy)}; `).join('')
      + `$env:NO_PROXY = ${ps(harnessNoProxy)}; ` : '';
    let pid;
    if (fs.existsSync(pre) || api || mEnv || cxProxy) {
      const preCmd = fs.existsSync(pre) && !api ? `. ${ps(pre)}; ` : '';
      const baseCmd = api ? createProfiles().windowCommand(api.id, cwd, args) : `${preCmd}${proxyCmd}& ${ps(exe)} ${args.map(ps).join(' ')}`;
      const cmd = `${meshPsPrefix(mEnv)}${baseCmd}`;
      pid = await bridge.launch('powershell.exe', ['-NoLogo', ...(api ? ['-NoProfile', '-ExecutionPolicy', 'Bypass'] : []), ...(mEnv ? [] : ['-NoExit']), '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')], cwd);
    } else pid = await bridge.launch(exe, args, cwd);
    if (!pid) return { ok: false, msg: '启动失败' };
    if (mEnv && typeof onWindowLaunched === 'function') {
      Promise.resolve(onWindowLaunched({ pid, meshEnv: mEnv, cwd, resume: resume || '', tool: targetTool })).catch(() => {});
    }
    if (resume && api) { const s = sessions.get(resume); if (s) s.api = api.id; }
    const greeting = codex ? codexCli.greet(bridge, pid, thread ? '' : first, onCliUpdate, { cwd })
      : agy ? agyCli.greet(bridge, pid, agyThread ? '' : first) : null;
    if (greeting) greeting.catch(() => {});
    // a mesh worker: report how far the window got and claim its session by the contract (mesh-launch.js)
    if (greeting && mEnv && !resume && first) meshLaunch.followMeshLaunch({ tool: codex ? 'codex' : 'agy', cwd, meshEnv: mEnv, greet: greeting, home: home() }).catch(() => {});
    if (kiro) kiroCli.greet(bridge, pid, kiroThread ? '' : first).catch(() => {});
    else if (!greeting) answerTrust(pid);
    if (thread) adoptCliWindow('codex', codexCli, codexSessions, resume, pid, cwd).catch(() => {});
    if (agyThread) adoptCliWindow('agy', agyCli, agySessions, resume, pid, cwd).catch(() => {});
    if (kiroThread) adoptCliWindow('kiro', kiroCli, kiroSessions, resume, pid, cwd).catch(() => {});
    return { ok: true, pid, msg: resume ? '已在这台电脑上打开一个新的命令行窗口，接着这个对话' : '已在这台电脑上打开一个新的命令行窗口启动（新文件夹会自动确认信任）' };
  }

  return { chatSend, chatKey, chatScreen, launch, KEYS, btwList: (s) => (s && s.btw && s.btw.length ? btw.list(s) : undefined) };
}

module.exports = { createRemoteControl, cleanMeshEnv };
