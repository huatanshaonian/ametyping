#!/usr/bin/env node
// AmeTyping headless service for Linux: the pet's local API without the pet. Claude Code hooks
// (../hook-relay.js, ../permission-hook.js) post to it on 127.0.0.1:3940 exactly as they would to the pet,
// and the dashboard agent (../remote/agent/agent.js) drives it through the same /control/* endpoints.
//   POST /event/<type>   session progress (hook-relay.js)
//   POST /permission     a permission prompt, held open until answered from the dashboard (permission-hook.js)
//   /control/state|send|key|decide|launch   for the agent; token in ~/.ametyping/control-token-<port>, requests with Origin refused
// Replies are typed into the session's tmux pane; a session whose process is gone is resumed with `claude -p --resume`.
// Codex CLI sessions (../codex-hook.js) the same way: their pane, or `codex exec resume`.
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const { createPermissions } = require('../app/permissions');
const { normalizeSession } = require('../app/session-source');
const { createSessions } = require('./sessions');
const proc = require('./proc-linux');
const tmux = require('./tmux');
const { modeFromScreen } = require('../app/permission-mode');
const { tidyScreen, plainScreen } = require('../app/screen-text');
const { createDraftGuard, inspectTerminalScreen } = require('../app/terminal-input-guard');
const { listRunning, transcriptOf, projectOf } = require('../app/running-sessions');
const codexSessions = require('../app/codex-sessions');
const codexRecords = require('../app/codex-records');
const codexDaemon = require('../app/codex-daemon');
const agySessions = require('../app/agy-sessions');
const agyRecords = require('../app/agy-records');
const kiroSessions = require('../app/kiro-sessions');
const kiroRecords = require('../app/kiro-records');
const opencode = require('../app/opencode');
const opencodeRecords = require('../app/opencode-records');
const { aiOf } = require('../app/ai-providers');
const { resume } = require('./resume');
const claudeApi = require('../app/claude-api');
const { launch } = require('./launch');
const { createLinuxAdopter } = require('./adopt-linux');
const btwPanel = require('../app/btw-panel');
const { PERM_END, createControlGuard, createCliUpdateTracker } = require('../app/control-guard');

const PORT = +process.env.AME_PORT || 3940;
const sessions = createSessions();
const permissions = createPermissions((sid, end) => {
  const s = sessions.map.get(sid), say = end && PERM_END[end.why];
  if (!s || permissions.list(sid).length) return;
  s.asking = false;
  if (end && end.why === 'decided') {
    const isAllow = end.choice === 'allow' || end.choice === 'always' || end.choice === 'answer' || end.choice === 'chat';
    if (s.state === 'waiting') sessions.event(isAllow ? 'thinking' : 'idle', { session: sid, asking: false, forceIdle: !isAllow, text: `${say(end)}：${end.tool}` });
  } else if (end && (end.why === 'closed' || end.why === 'defer' || end.why === 'timeout')) {
    if (s.state === 'waiting') {
      const label = say ? `${say(end)}：${end.tool}` : (end.why === 'defer' ? `已交回终端处理：${end.tool}` : `确认已超时：${end.tool}`);
      sessions.event('idle', { session: sid, asking: false, forceIdle: true, text: label });
    }
  } else if (say && s.state === 'waiting') {
    sessions.event('thinking', { session: sid, asking: false, text: `${say(end)}：${end.tool}` });
  }
});
const draftGuard = createDraftGuard();
const adopter = createLinuxAdopter({
  sessions,
  proc,
  providers: {
    codex: { registry: codexSessions, records: codexRecords },
    agy: { registry: agySessions, records: agyRecords },
    kiro: { registry: kiroSessions, records: kiroRecords },
  },
});
// /btw answers read off the pane (app/btw-panel.js); the agent takes them with /control/state
const btw = btwPanel.createBtw();
const paneIo = (s) => ({ screen: () => tmux.screen(s.target), key: (k) => tmux.key(s.target, k === 'f' ? 'c:f' : k) });

// ---- where does a session live: its Claude process and tmux pane (looked up from the hook's parent pid) ----
function locate(s, pid) {
  if (!s || !pid || s.fromPid === pid) return;
  if (s.provider === 'opencode') return;               // its pid is OpenCode's server: no terminal, the plugin is the channel
  const c = s.provider === 'codex' ? proc.findCodex(pid) : s.provider === 'agy' ? proc.findAgy(pid) : s.provider === 'kiro' ? proc.findKiro(pid) : proc.findClaude(pid);
  if (!c) return;
  s.fromPid = pid;
  s.claudePid = c.pid; s.claudeComm = c.comm;
  s.processIdentity = proc.identity(c.pid);
  s.headless = c.parent === process.pid;                             // a `claude -p --resume` / `codex exec resume` we started ourselves
  s.codexDaemon = s.provider === 'codex' && !s.headless && codexDaemon.isDaemon(c.pid);
  s.target = (s.headless || s.codexDaemon) ? null : proc.tmuxPaneOf(c.pid);
  // the environment the session was started with (proxy, API settings...): a background resume reuses it
  if (!s.headless) {
    const env = proc.environ(c.pid);
    delete env.TMUX; delete env.TMUX_PANE;
    if (env.PATH) s.env = env;
  }
  codexSessions.remember(s);
  agySessions.remember(s);
  kiroSessions.remember(s);
}

// ---- reply to a session ----
// a permission prompt is open in the terminal: pasted text would land in it and pick options.
// ("waiting" alone is not enough: Claude also notifies "waiting for your input" when it is simply idle)
function asking(s) {
  if (permissions.list(s.id).length) return true;
  if (typeof s.asking === 'boolean') return s.asking;
  const last = [...s.lines].reverse()[0];
  return s.state === 'waiting' && !!last && /确认/.test(last.text);
}
async function readPaneForGuard(target) {
  if (typeof tmux.screenMeta === 'function') {
    const m = await tmux.screenMeta(target).catch(() => null);
    if (m != null) return m;
  }
  return tmux.screen(target).catch(() => null);
}

async function interruptTmuxTurn(s, { maxWaitMs = 4500, pollMs = 300 } = {}) {
  const provider = s.provider || 'claude';
  const workingState = ['working', 'thinking', 'reading', 'message'].includes(s.state);
  const scr = await readPaneForGuard(s.target);
  if (scr != null) {
    const info = inspectTerminalScreen(scr, provider);
    if (info.reason === 'menu') {
      return { ok: false, busy: true, msg: '终端正打开交互菜单或确认框，为防误选未执行中断插话' };
    }
    if (!info.isBusy && !workingState) return { ok: true, interrupted: false };
  } else if (!workingState) {
    return { ok: true, interrupted: false };
  }
  const r = await tmux.key(s.target, 'esc');
  if (!r || !r.ok) return { ok: false, msg: '发送中断键 Esc 失败：' + ((r && r.err) || '未知错误') };
  const deadline = Date.now() + maxWaitMs;
  let retried = false;
  const retryAt = Date.now() + Math.floor(maxWaitMs * 0.48);
  while (Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, pollMs));
    const next = await readPaneForGuard(s.target);
    if (next == null) break;
    const ni = inspectTerminalScreen(next, provider);
    if (ni.reason === 'menu') {
      return { ok: false, busy: true, msg: '中断后终端处于交互菜单，暂缓注入紧急消息' };
    }
    if (!ni.isBusy) return { ok: true, interrupted: true };
    if (!retried && Date.now() >= retryAt) {
      retried = true;
      await tmux.key(s.target, 'esc').catch(() => {});
    }
  }
  return { ok: true, interrupted: true };
}

async function chatSend(id, text, opts = {}) {
  const deferIfBusy = !!(opts && opts.deferIfBusy === true);
  const allowQueueWhileBusy = !!(opts && opts.allowQueueWhileBusy === true);
  const interrupt = !!(opts && opts.interrupt === true);
  const noHeadless = !!(opts && opts.noHeadless === true);
  // OpenCode: no terminal and no tmux pane; the plugin answers through OpenCode's own session API
  if (String(id).startsWith('opencode:')) {
    const oc = sessions.map.get(id);
    if (oc && oc.state === 'ended') {
      if (noHeadless) return { ok: false, gone: true, msg: '目标会话进程已退出，需重新拉起交互终端' };
      const cwd = oc.cwd && fs.existsSync(oc.cwd) ? oc.cwd : process.cwd();
      const p = opencode.resume(id, cwd, text, oc.env || process.env);
      if (!p) return { ok: false, msg: '找不到 opencode，没法在后台续聊' };
      p.once('close', () => Object.assign(oc, { headless: false, claudePid: null, fromPid: null, state: 'ended', last: Date.now() }));
      Object.assign(oc, { headless: true, state: 'message', last: Date.now() });
      return { ok: true, msg: '这个会话已经关了，在后台用 opencode run 续上（按 OpenCode 的权限规则自动允许未被明确拒绝的操作）' };
    }
    if (oc && asking(oc)) return { ok: false, msg: '它在等你确认，先处理确认（卡片或终端里）' };
    if (interrupt) {
      await opencode.interrupt(id).catch(() => {});
      await new Promise((res) => setTimeout(res, 350));
    }
    return opencode.control(id, text, { env: (oc && oc.env) || process.env });
  }
  let s = sessions.map.get(id);
  if ((!s || !s.claudePid || !proc.alive(s.claudePid, s.claudeComm)) && !(s && s.headless)) {
    const recovered = adopter.findOrAdoptRunning(id);
    if (recovered) s = recovered.s;
  }
  if (!s) return { ok: false, ...(noHeadless ? { gone: true } : {}), msg: '这个会话已经不在列表里了' };
  if (s.headless) return { ok: false, msg: '后台续聊还在跑，等它这一轮完成再发' };
  if (s.codexDaemon && s.state !== 'ended') {
    if (asking(s)) return { ok: false, busy: true, msg: '请先处理当前确认' };
    if (id !== 'codex:' + s.rawSession) return { ok: false, msg: 'Codex 会话 ID 不匹配' };
    if (interrupt) {
      await codexDaemon.control(s.rawSession, '/interrupt').catch(() => {});
      await new Promise((res) => setTimeout(res, 350));
    }
    const result = await codexDaemon.control(s.rawSession, text);
    if (result.menu) {
      return { ok: false, msg: `此命令需要原生 TUI 界面；请在终端运行 codex --remote unix:// resume ${s.rawSession}` };
    }
    if (result.ok) s.last = Date.now();
    return result;
  }
  if (s.claudePid && proc.alive(s.claudePid, s.claudeComm)) {
    if (!s.target) return { ok: false, msg: `这个会话不在 tmux 里，没法从这里回复（用 tmux 启动 ${s.provider === 'codex' ? 'codex' : s.provider === 'agy' ? 'agy' : s.provider === 'kiro' ? 'kiro-cli' : 'claude'} 就可以）` };
    if (asking(s)) return { ok: false, ...(deferIfBusy ? { busy: true } : {}), msg: '它在等你确认，先处理确认（卡片或终端里）' };
    const claude = s.provider !== 'codex' && s.provider !== 'agy' && s.provider !== 'kiro';
    let stashedDraft = '';
    let interrupted = false;
    if (interrupt) {
      draftGuard.clear(s.id);
      const ir = await interruptTmuxTurn(s);
      if (!ir.ok) return ir;
      interrupted = Boolean(ir.interrupted);
    } else if (deferIfBusy) {
      const scr = await readPaneForGuard(s.target);
      const verdict = draftGuard.evaluate(s.id, scr, s.provider || 'claude', { allowQueueWhileBusy });
      if (verdict.action === 'defer') {
        return { ok: false, busy: true, ...(verdict.userTyping ? { userTyping: true } : {}), msg: verdict.msg };
      }
      if (verdict.action === 'stash_send') stashedDraft = verdict.draft;
    } else {
      draftGuard.clear(s.id);
    }
    if (claude) await btw.beforeSend(s, paneIo(s));                  // (an open /btw overlay would swallow the message)
    const r = await tmux.send(s.target, text);
    if (r.ok && stashedDraft) {
      await new Promise((res) => setTimeout(res, 400));
      await tmux.type(s.target, stashedDraft).catch(() => {});
      draftGuard.afterRestore(s.id, stashedDraft);
    } else if (r.ok) {
      draftGuard.clear(s.id);
    }
    if (r.ok && claude && btwPanel.isBtw(text)) btw.sent(s, paneIo(s), btwPanel.questionOf(text));
    return r.ok ? { ok: true, ...(stashedDraft ? { draftRestored: true } : {}), ...(interrupted ? { interrupted: true } : {}) } : { ok: false, msg: '发送失败：' + r.err };
  }
  if (s.state !== 'ended' && !s.claudePid) return { ok: false, msg: '还不知道这个会话在哪个终端里（等它下一次有动静）' };
  if (noHeadless) return { ok: false, gone: true, msg: '目标会话进程已退出，需重新拉起交互终端' };
  const codex = s.provider === 'codex';
  const agy = s.provider === 'agy';
  const kiro = s.provider === 'kiro';
  const sModelRaw = s.model && typeof s.model === 'object' ? s.model.id : (typeof s.model === 'string' ? s.model : '');
  const sModel = agy ? (agyRecords.resumeModelOf(s.transcript || s.rawSession) || agyRecords.agyDisplayToSlug(sModelRaw))
    : codex ? (codexRecords.resumeModelOf(s.transcript || s.rawSession) || sModelRaw)
    : kiro ? (kiroRecords.resumeModelOf(s.transcript || s.rawSession) || sModelRaw)
    : '';
  const plan = (codex || agy || kiro) ? { ok: true, env: s.env || process.env, cleanup() {} } :
    claudeApi.resumePlan(s.api, s.env || process.env, { cwd: s.cwd, args: ['-p', '--resume', s.rawSession || s.id] });
  if (!plan.ok) return plan;
  const r = resume(s.rawSession || s.id, s.cwd, plan.env, text, () => {
    Object.assign(s, { headless: false, claudePid: null, claudeComm: null, fromPid: null, target: null, state: 'ended', last: Date.now() });
    plan.cleanup();
  }, agy ? 'agy' : kiro ? 'kiro' : codex, '', plan.command, sModel);
  if (!r.ok) { plan.cleanup(); return r; }
  Object.assign(s, { headless: true, state: 'message', last: Date.now() });
  return { ok: true, msg: s.provider === 'codex' ? '这个会话已经关了，在后台用 codex exec resume 续上（不会再问你确认：按 Codex 自己的沙箱设置来）'
    : s.provider === 'agy' ? '这个会话已经关了，在后台用 agy --conversation -p 续上（按 Antigravity 权限设置自动执行）'
    : s.provider === 'kiro' ? '这个会话已经关了，在后台用 kiro-cli chat --resume-id 续上（--trust-all-tools 自动允许权限操作）'
    : '这个会话已经关了，在后台用 claude -p --resume 续上（需要确认权限的操作会被跳过）' };
}

// one navigation key into the session's tmux pane (menus and prompts are what it is for)
async function chatKey(id, key, wantScreen = false, hl = false) {
  if (String(id).startsWith('opencode:')) {
    const oc = sessions.map.get(id);
    if (key === 'ctrlb') return opencode.background(id, { env: (oc && oc.env) || process.env });
    if (key !== 'esc') return { ok: false, msg: 'OpenCode 没有终端按键；直接发消息即可，Esc 用来中断，Ctrl+B 可转后台' };
    const r = await opencode.interrupt(id);
    if (!r.ok) return r;
    if (!wantScreen) return { ok: true };
    const sc = await opencode.screen(id);
    return { ok: true, screen: sc.ok ? sc.screen : undefined };
  }
  if (!tmux.KEYS[key] && !tmux.CHAR.test(key) && key !== 'btwfork') return { ok: false, msg: '不支持的按键' };
  let s = sessions.map.get(id);
  if (!s || !s.claudePid || !proc.alive(s.claudePid, s.claudeComm)) {
    const recovered = adopter.findOrAdoptRunning(id);
    if (recovered) s = recovered.s;
  }
  if (!s) return { ok: false, msg: '这个会话已经不在列表里了' };
  if (s.codexDaemon && s.state !== 'ended') {
    if (key === 'esc') return codexDaemon.control(s.rawSession, '/interrupt');
    return { ok: false, msg: 'Codex 后台会话不需要终端按键；Esc 可中断当前任务' };
  }
  if (!s.claudePid || !proc.alive(s.claudePid, s.claudeComm)) return { ok: false, msg: '这个会话已经不在终端里运行，按键没有对象' };
  if (!s.target) return { ok: false, msg: '这个会话不在 tmux 里，没法从这里操作' };
  if (key === 'btwfork') return btw.fork(s, paneIo(s));            // "f" in the /btw overlay, only while it is open
  const r = await tmux.key(s.target, key);
  if (!r.ok) return { ok: false, msg: '按键失败：' + r.err };
  if (key !== 'btab' && !wantScreen) return { ok: true };
  // Shift+Tab: the mode it switched to, read once from the redrawn status line (the transcript only records the
  // mode with the next message); wantScreen: the screen after the key too (the dashboard's 终端画面 is open)
  await new Promise((res) => setTimeout(res, 350));
  const text = await tmux.screen(s.target, hl);
  return { ok: true, mode: key === 'btab' && s.provider !== 'codex' ? modeFromScreen(plainScreen(text)) : undefined, screen: wantScreen ? tidyScreen(text) || '' : undefined };
}

// what the session's tmux pane shows right now (asked for in the dashboard, never polled): Claude Code's own menus
async function chatScreen(id, hl = false) {
  if (String(id).startsWith('opencode:')) return opencode.screen(id);
  let s = sessions.map.get(id);
  if (!s || !s.claudePid || !proc.alive(s.claudePid, s.claudeComm)) {
    const recovered = adopter.findOrAdoptRunning(id);
    if (recovered) s = recovered.s;
  }
  if (!s) return { ok: false, msg: '这个会话已经不在列表里了' };
  if (!s.claudePid || !proc.alive(s.claudePid, s.claudeComm)) return { ok: false, msg: '这个会话已经不在终端里运行，没有画面' };
  if (!s.target) return { ok: false, msg: '这个会话不在 tmux 里，没法从这里看' };
  const text = await tmux.screen(s.target, hl);
  return text == null ? { ok: false, msg: '读不到终端画面' } : { ok: true, screen: tidyScreen(text) };
}

// ---- control API for the agent ----
const { tokenFileOf, writeToken, removeToken, controlOk } = createControlGuard(PORT, () => os.homedir());
const cliUpdates = createCliUpdateTracker();
const recordCliUpdate = cliUpdates.record;

function controlState() {
  return sessions.list().map((s) => ({
    id: s.id, label: sessions.label(s), project: s.project, provider: s.provider, state: s.state, asking: Boolean(s.asking || permissions.list(s.id).length > 0), ...(s.replyWaiting && !s.asking && !permissions.list(s.id).length ? { replyWaiting: true } : {}), ...(s.bgWaiting ? { bgWaiting: true } : {}), steps: s.steps || 0, via: sessions.via(s),
    pid: s.claudePid || undefined, cwd: s.cwd || undefined,
    t0: s.t0, last: s.last, lines: s.lines.slice(-8), btw: s.btw && s.btw.length ? btw.list(s) : undefined, api: s.api || undefined,
    ai: s.ai || undefined, model: s.model || undefined,
    perms: permissions.list(s.id).map((p) => ({ id: p.id, provider: p.provider, tool: p.tool, cwd: p.cwd, subagent: p.subagent, always: p.always, ask: p.ask || undefined,
      input: JSON.stringify(p.input || {}, null, 2).slice(0, 8000) })),
  }));
}
async function onControl(req, res, body) {
  const out = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (!controlOk(req)) return out(403, { ok: false });
  if (req.method === 'GET' && req.url === '/control/state') return out(200, { sessions: controlState(), cliUpdates: cliUpdates.values() });
  let d = {}; try { d = JSON.parse(body || '{}'); } catch {}
  if (req.method === 'POST' && req.url === '/control/send') {
    const text = typeof d.text === 'string' ? d.text : '';
    if (typeof d.id !== 'string' || !text.trim() || text.length > 8000) return out(400, { ok: false, msg: '内容为空或太长' });
    return out(200, await chatSend(d.id, text, {
      deferIfBusy: d.deferIfBusy === true,
      allowQueueWhileBusy: d.allowQueueWhileBusy === true,
      interrupt: d.interrupt === true,
      noHeadless: d.noHeadless === true,
    }));
  }
  if (req.method === 'POST' && req.url === '/control/key') {
    if (typeof d.id !== 'string' || typeof d.key !== 'string') return out(400, { ok: false, msg: '无效请求' });
    return out(200, await chatKey(d.id, d.key, d.screen === true, d.hl === true));
  }
  if (req.method === 'POST' && req.url === '/control/screen') {
    if (typeof d.id !== 'string') return out(400, { ok: false, msg: '无效请求' });
    return out(200, await chatScreen(d.id, d.hl === true));
  }
  if (req.method === 'POST' && req.url === '/control/launch') {
    if (typeof d.cwd !== 'string' || !d.cwd || (d.prompt != null && typeof d.prompt !== 'string')) return out(400, { ok: false, msg: '无效请求' });
    // the environment of the most recently active session you started yourself (proxy, API settings)
    const withEnv = sessions.list().filter((x) => x.env).sort((a, b) => b.last - a.last)[0];
    const resume = typeof d.resume === 'string' ? d.resume : '';
    if (resume) {
      const s = sessions.map.get(resume);
      if (s && s.claudePid && proc.alive(s.claudePid, s.claudeComm)) {
        return out(200, { ok: false, alreadyRunning: true, pid: s.claudePid, msg: '这个会话还开着' });
      }
      const recovered = adopter.findOrAdoptRunning(resume, { cwd: d.cwd });
      if (recovered && recovered.s) {
        return out(200, { ok: false, alreadyRunning: true, pid: recovered.s.claudePid, msg: '这个会话还开着' });
      }
    }
    const launched = await launch({ cwd: d.cwd, prompt: d.prompt || '', resume, tool: ['codex', 'opencode', 'agy', 'kiro'].includes(d.tool) ? d.tool : 'claude', env: withEnv ? withEnv.env : process.env, api: d.api, meshEnv: d.meshEnv, model: d.model, effort: d.effort, onCliUpdate: recordCliUpdate });
    if (launched && launched.ok && resume && !resume.startsWith('opencode:')) {
      if (Number.isInteger(launched.pid) && launched.pid > 0) {
        adopter.adoptProcess(resume, { pid: launched.pid, comm: proc.comm(launched.pid), target: launched.target || null }, { cwd: d.cwd });
      } else {
        adopter.findOrAdoptRunning(resume, { cwd: d.cwd });
      }
    }
    return out(200, launched);
  }
  if (req.method === 'POST' && req.url === '/control/decide') {
    if (typeof d.session !== 'string' || !permissions.list(d.session).some((p) => p.id === d.id)) return out(200, { ok: false, msg: '这个确认已经结束了' });
    return out(200, permissions.decide(d.id, d.choice, { answers: d.answers }) ? { ok: true } : { ok: false, msg: '请求已结束' });
  }
  return out(404, { ok: false });
}

// ---- hook endpoints ----
const server = http.createServer((req, res) => {
  const m = req.method === 'POST' && /^\/event\/([a-z]+)$/.exec(req.url);
  const permission = req.method === 'POST' && req.url === '/permission';
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { body += c; if (body.length > (permission ? 2e6 : 20000)) req.destroy(); });
  req.on('end', () => {
    if (req.url.startsWith('/control/')) return onControl(req, res, body).catch(() => { try { res.writeHead(500); res.end('{}'); } catch {} });
    let d = {}; try { d = JSON.parse(body || '{}'); } catch {}
    if (!d || typeof d !== 'object' || Array.isArray(d)) d = {};
    d = normalizeSession(d);
    if (permission) {
      if (typeof d.session !== 'string' || !d.session || typeof d.tool !== 'string' || !d.tool) { res.writeHead(400); res.end('{}'); return; }
      permissions.add(d, res);                                      // held open until decided / timed out / hook gone
      sessions.event('waiting', { ...d, asking: true, text: `需要确认：${d.tool}` });
      if (d.pid) locate(sessions.map.get(d.session), d.pid);
      return;
    }
    if (!m) { res.writeHead(404); res.end(); return; }
    permissions.advance(d);
    // look the process up before answering: the hook's parent is guaranteed alive while it waits for us
    sessions.event(m[1], d);
    if (d.pid && m[1] !== 'quit') locate(sessions.map.get(d.session || 'unknown'), d.pid);
    res.writeHead(200); res.end();
  });
});

setInterval(() => sessions.expire(), 5000).unref();
server.on('error', (e) => { console.error(`监听 127.0.0.1:${PORT} 失败：${e.message}`); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  const tokenFile = writeToken();
  console.log(`Ame 无头服务监听 127.0.0.1:${PORT}；控制令牌 ${tokenFile}`);
  adoptRunning();
});

const HEADLESS_PROVIDERS = [
  { provider: 'codex', registry: codexSessions, find: proc.findCodex, records: codexRecords },
  { provider: 'agy', registry: agySessions, find: proc.findAgy, records: agyRecords },
  { provider: 'kiro', registry: kiroSessions, find: proc.findKiro, records: kiroRecords },
];

function adoptRunning() {
  let n = 0;
  for (const r of listRunning(os.homedir())) {
    if (sessions.map.has(r.sessionId)) continue;
    const c = proc.findClaude(r.pid);
    if (!c || c.pid !== r.pid) continue;
    const s = sessions.ensure(r.sessionId, {});
    Object.assign(s, { project: projectOf(r.cwd), cwd: r.cwd, transcript: transcriptOf(os.homedir(), r.cwd, r.sessionId) || undefined });
    if (r.name) s.title = r.name;
    locate(s, r.pid);
    n++;
  }
  for (const spec of HEADLESS_PROVIDERS) {
    for (const r of spec.registry.list()) {
      const id = `${spec.provider}:${r.id}`;
      if (sessions.map.has(id)) continue;
      const c = spec.find(r.pid);
      if (!c || c.pid !== r.pid || proc.identity(c.pid) !== r.identity) { spec.registry.forget(r.id); continue; }
      const s = sessions.ensure(id, { provider: spec.provider, rawSession: r.id });
      Object.assign(s, {
        project: projectOf(r.cwd),
        cwd: r.cwd,
        title: spec.records.titleOf(r.id) || r.title || undefined,
        transcript: r.transcript || spec.records.fileOf(r.id) || undefined,
      });
      locate(s, r.pid);
      n++;
    }
  }
  for (const m of opencode.listLive()) {
    const id = 'opencode:' + m.id;
    if (sessions.map.has(id)) continue;
    const cwd = m.cwd || m.directory || '';
    const model = m.modelProvider ? { providerID: m.modelProvider, id: m.modelID || '' } : undefined;
    const s = sessions.ensure(id, { provider: 'opencode', rawSession: m.id });
    Object.assign(s, {
      project: projectOf(cwd), cwd, title: opencodeRecords.titleOf(m.id) || m.title || undefined,
      transcript: m.transcript || opencodeRecords.fileOf(m.id) || undefined,
      model, ai: model ? aiOf(model) : undefined,
      claudePid: m.pid, claudeComm: null, fromPid: null, target: null, headless: false, terminal: true,
      last: m.updated || Date.now(),
    });
    n++;
  }
  if (n) console.log(`接回了 ${n} 个已在运行的 Claude / Codex / OpenCode / Antigravity / Kiro 会话`);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { permissions.clear(); removeToken(); process.exit(0); });
