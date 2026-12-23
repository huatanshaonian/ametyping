// What OpenCode needs on the machine: the bridge the plugin leaves behind (how to reply into a session), the
// executable and arguments to start or continue one, and the mirror file with its conversation. There is no
// terminal to type into and no screen to read: the plugin answers through OpenCode's own session API, and the
// conversation it mirrors is what the panel and the dashboard show.
'use strict';
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { spawn } = cp;

const ROOT = process.env.OPENCODE_AME_HOME || path.join(os.homedir(), '.ametyping', 'opencode');
const SESSIONS = path.join(ROOT, 'sessions');
const PREFIX = 'opencode:';
const rawId = (id) => String(id || '').replace(/^opencode:/, '');
const nsId = (id) => (id ? PREFIX + rawId(id) : id);
const isId = (id) => /^(opencode:)?ses_[A-Za-z0-9]{6,80}$/.test(String(id || ''));

const sessionsDir = (home) => (process.env.OPENCODE_AME_HOME
  ? path.join(process.env.OPENCODE_AME_HOME, 'sessions')
  : path.join(home || os.homedir(), '.ametyping', 'opencode', 'sessions'));

// the plugin writes <session>.json next to <session>.jsonl: where its control endpoint is, and which process hosts it
function metaOf(id, home) {
  const raw = rawId(id);
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  let o;
  try { o = JSON.parse(fs.readFileSync(path.join(sessionsDir(home), `${raw}.json`), 'utf8')); } catch { return null; }
  if (!o || o.v !== 1 || o.id !== raw || !Number.isInteger(o.port) || o.port <= 0 || typeof o.token !== 'string' || !/^[a-f0-9]{64}$/.test(o.token)) return null;
  if (!Number.isInteger(o.pid) || !alive(o.pid)) return null;
  return o;
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function listLive(home, { maxAgeMs = 0, now = Date.now() } = {}) {
  let ents = [];
  try { ents = fs.readdirSync(sessionsDir(home), { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    const raw = e.name.slice(0, -5);
    const m = metaOf(raw, home);
    if (!m) continue;
    // OpenCode v2 shares one background serve PID across sessions; skip stale registrations on startup adopt.
    if (maxAgeMs > 0 && Number.isFinite(m.updated) && now - m.updated > maxAgeMs) continue;
    out.push(m);
  }
  return out;
}
function transcriptOf(id) {
  const raw = rawId(id);
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const file = path.join(SESSIONS, `${raw}.jsonl`);
  return fs.existsSync(file) ? file : null;
}

// one call to the plugin's loopback endpoint (token from its session file; no Origin, like Ame's own control API)
function call(meta, url, body, timeout = 15000) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : '';
    let req;
    try {
      req = http.request({ host: '127.0.0.1', port: meta.port, method: 'POST', path: url, timeout,
        headers: { 'X-Ame-Bridge': meta.token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
        let b = ''; res.setEncoding('utf8');
        res.on('data', (c) => { b += c; if (b.length > 4e6) req.destroy(); });
        res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(b) : null); } catch { resolve(null); } });
      });
    } catch { return resolve(null); }
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end(data);
  });
}
async function prompt(id, text) {
  const m = metaOf(id);
  if (!m) return { ok: false, msg: 'OpenCode 没在运行（插件没有登记这个会话），只能等它重新打开后从终端回复' };
  const r = await call(m, '/prompt', { sessionID: m.id, text });
  return r && r.ok ? { ok: true } : { ok: false, msg: (r && r.msg) || '发送失败：OpenCode 没回应' };
}
async function interrupt(id) {
  const m = metaOf(id);
  if (!m) return { ok: false, msg: 'OpenCode 没在运行' };
  const r = await call(m, '/interrupt', { sessionID: m.id }, 8000);
  return r && r.ok ? { ok: true } : { ok: false, msg: (r && r.msg) || '中断失败' };
}
async function screen(id) {
  const m = metaOf(id);
  if (!m) return { ok: false, msg: 'OpenCode 没在运行，没有画面' };
  const r = await call(m, '/screen', { sessionID: m.id }, 8000);
  return r && r.ok ? { ok: true, screen: String(r.screen || '') } : { ok: false, msg: (r && r.msg) || '读不到画面' };
}
async function title(id, name) {
  const m = metaOf(id);
  if (!m) return { ok: false, msg: 'OpenCode 没在运行' };
  const r = await call(m, '/title', { sessionID: m.id, title: name }, 8000);
  return r && r.ok ? { ok: true } : { ok: false, msg: (r && r.msg) || '改名失败' };
}

// Call OpenCode's running background server via its official CLI `opencode api <METHOD> <PATH>`.
function apiCall(method, apiPath, body = null, { env = null, timeout = 15000, run = null } = {}) {
  return new Promise((resolve) => {
    const c = command(env);
    if (!c) return resolve({ ok: false, msg: '找不到 opencode' });
    const args = [...c.args, 'api', String(method || 'GET').toUpperCase(), String(apiPath || '')];
    if (body !== null && body !== undefined) args.push('-d', JSON.stringify(body));
    const opts = { env: env || process.env, timeout, windowsHide: true, maxBuffer: 4 << 20 };
    try {
      (run || cp.execFile)(c.exe, args, opts, (err, stdout, stderr) => {
        if (err) return resolve({ ok: false, msg: String(stderr || err.message || 'OpenCode API 请求失败').trim().slice(0, 200) });
        const raw = String(stdout || '').trim();
        if (!raw) return resolve({ ok: true, data: null });
        try {
          const j = JSON.parse(raw);
          resolve({ ok: true, data: j && Object.prototype.hasOwnProperty.call(j, 'data') ? j.data : j, raw: j });
        } catch {
          resolve({ ok: true, data: raw });
        }
      });
    } catch (e) { resolve({ ok: false, msg: e.message }); }
  });
}

const OPENCODE_TUI_ONLY = new Set(['themes', 'theme', 'editor', 'connect', 'share', 'unshare', 'export', 'new', 'sessions', 'help']);

async function background(id, opts = {}) {
  const raw = rawId(id);
  if (!isId(raw)) return { ok: false, msg: '无效会话 ID' };
  const m = metaOf(raw);
  if (m) {
    const r = await call(m, '/background', { sessionID: raw }, 8000);
    if (r && r.ok) return { ok: true, msg: '已将当前阻塞工具转入后台' };
  }
  const api = await apiCall('POST', `/api/session/${raw}/background`, null, opts);
  return api.ok ? { ok: true, msg: '已将当前阻塞工具转入后台' } : { ok: false, msg: api.msg || '转后台失败' };
}

async function control(id, text, opts = {}) {
  const raw = rawId(id);
  const cmd = String(text || '').trim();
  if (!isId(raw) || !cmd) return { ok: false, msg: '缺少会话或指令' };
  // File paths like /tmp/foo or normal sentences go straight to prompt()
  if (!/^\/[^/\s]*(?:\s|$)/u.test(cmd)) {
    return (opts.promptFn || prompt)(id, text);
  }
  const [op] = cmd.split(/\s+/, 1);
  const low = op.toLowerCase();
  const arg = cmd.slice(op.length).trim();
  const api = opts.apiCall || ((m, p, b) => apiCall(m, p, b, opts));

  if (low === '/interrupt') return (opts.interruptFn || interrupt)(id);
  if (low === '/bg' || low === '/background') return background(id, opts);
  if (low === '/rename') {
    if (!arg) return { ok: false, msg: '用法：/rename 新会话名' };
    const m = metaOf(raw);
    if (m) {
      const r = await (opts.titleFn || title)(id, arg);
      if (r.ok) return { ok: true, msg: `会话已重命名为「${arg}」` };
    }
    const r = await api('PATCH', `/api/session/${raw}`, { title: arg.slice(0, 80) });
    return r.ok ? { ok: true, msg: `会话已重命名为「${arg}」` } : r;
  }
  if (low === '/compact') {
    const m = metaOf(raw);
    if (m && !opts.apiCall) {
      const r = await call(m, '/compact', { sessionID: raw }, 12000);
      if (r && r.ok) return { ok: true, msg: '已请求压缩上下文' };
    }
    const r = await api('POST', `/api/session/${raw}/compact`, {});
    return r.ok ? { ok: true, msg: '已请求压缩上下文' } : r;
  }
  if (low === '/model' || low === '/models') {
    if (!arg) {
      const [mRes, sRes] = await Promise.all([api('GET', '/api/model'), api('GET', `/api/session/${raw}`)]);
      if (!mRes.ok) return mRes;
      const list = Array.isArray(mRes.data) ? mRes.data : [];
      const curMod = sRes.ok && sRes.data && sRes.data.model ? `${sRes.data.model.providerID}/${sRes.data.model.id}` : '';
      const items = list.slice(0, 80).map((x) => {
        const pid = String(x.providerID || '');
        const mid = String(x.modelID || x.id || '');
        const full = pid && mid ? `${pid}/${mid}` : mid;
        const efforts = Array.isArray(x.variants) ? x.variants.map((v) => String(v && (v.id || v))).filter(Boolean) : [];
        return { id: full, name: String(x.name || full), providerID: pid, efforts };
      }).filter((x) => x.id);
      const lines = [
        `当前模型：${curMod || '默认'}`,
        '',
        ...items.slice(0, 40).map((x) => `${x.id === curMod ? '● ' : '  '}${x.id}${x.name !== x.id ? ' (' + x.name + ')' : ''}`),
        ...(items.length > 40 ? [`… 其余 ${items.length - 40} 个模型可在选择器中查看`] : []),
        '',
        '切换用法：/model provider/model[#variant]',
      ];
      return {
        ok: true,
        msg: `共 ${items.length} 个可用模型，当前：${curMod || '默认'}`,
        output: lines.join('\n'),
        picker: { kind: 'model', title: '切换 OpenCode 模型', current: curMod, cmdPrefix: '/model', items },
      };
    }
    const ref = parseModel(arg);
    if (!ref) return { ok: false, msg: '模型格式应为 provider/model[#variant]' };
    const r = await api('POST', `/api/session/${raw}/model`, { model: ref });
    return r.ok ? { ok: true, msg: `已切换模型：${arg}` } : r;
  }
  if (low === '/agent' || low === '/mode') {
    if (!arg) {
      const [aRes, sRes] = await Promise.all([api('GET', '/api/agent'), api('GET', `/api/session/${raw}`)]);
      if (!aRes.ok) return aRes;
      const list = Array.isArray(aRes.data) ? aRes.data : [];
      const curAgent = (sRes.ok && sRes.data && (sRes.data.agentID || sRes.data.agent)) || '';
      const items = list.filter((a) => a && !a.hidden).slice(0, 40).map((a) => ({
        id: String(a.id || a.name || ''),
        name: String(a.name || a.id || ''),
        desc: String(a.description || '').slice(0, 120),
      })).filter((x) => x.id);
      const lines = [
        `当前 Agent：${curAgent || '默认'}`,
        ...(items.length ? ['', ...items.map((a) => `${a.id === curAgent ? '● ' : '  '}${a.id}${a.desc ? ' — ' + a.desc : ''}`)] : ['（服务端未列出额外 Agent）']),
      ];
      return {
        ok: true,
        msg: `OpenCode Agent：${curAgent || '默认'}（共 ${items.length} 个）`,
        output: lines.join('\n'),
        picker: { kind: 'agent', title: '切换 OpenCode Agent', current: curAgent, cmdPrefix: '/agent', items },
      };
    }
    const r = await api('POST', `/api/session/${raw}/agent`, { agent: arg });
    return r.ok ? { ok: true, msg: `已切换 Agent：${arg}`, mode: arg } : r;
  }
  if (low === '/fork') {
    const r = await api('POST', `/api/session/${raw}/fork`, {});
    if (!r.ok) return r;
    const newId = r.data && r.data.id ? r.data.id : '';
    return { ok: true, msg: newId ? `已分支新会话：${newId}` : '已分支新会话', output: newId ? `新会话 ID：${newId}\n继续命令：opencode -s ${newId}` : undefined };
  }
  if (low === '/undo') {
    const ctxRes = await api('GET', `/api/session/${raw}/context`);
    const msgs = Array.isArray(ctxRes.data) ? ctxRes.data : [];
    const lastUser = [...msgs].reverse().find((m) => m && m.type === 'user' && m.id);
    if (!lastUser) return { ok: false, msg: '没有可撤销的对话轮次' };
    const stg = await api('POST', `/api/session/${raw}/revert/stage`, { messageID: lastUser.id });
    if (!stg.ok) return stg;
    const cmt = await api('POST', `/api/session/${raw}/revert/commit`);
    return cmt.ok ? { ok: true, msg: '已撤销上一轮对话及对应改动' } : cmt;
  }
  if (low === '/redo') {
    const r = await api('DELETE', `/api/session/${raw}/revert`);
    return r.ok ? { ok: true, msg: '已清除待回退状态 / 重做' } : r;
  }
  if (low === '/diff') {
    const r = await api('GET', `/api/session/${raw}/diff`);
    if (!r.ok) return r;
    const textOut = typeof r.data === 'string' ? r.data
      : Array.isArray(r.data) ? r.data.map((f) => `${f.status || 'M'} ${f.path || f.file || ''}${f.patch ? '\n' + f.patch : ''}`).join('\n')
      : JSON.stringify(r.data, null, 2);
    return { ok: true, msg: '已读取会话代码改动', output: textOut || '当前会话没有文件改动。' };
  }
  if (low === '/status') {
    const [sRes, uRes] = await Promise.all([
      api('GET', `/api/session/${raw}`),
      api('GET', `/api/experimental/session/${raw}/context/usage`),
    ]);
    if (!sRes.ok) return sRes;
    const info = sRes.data || {};
    const mod = info.model ? `${info.model.providerID}/${info.model.id}` : '默认';
    const cwd = (info.location && info.location.directory) || '';
    const lines = [
      `会话 ID：${raw}`,
      info.title ? `标题：${info.title}` : null,
      `模型：${mod}`,
      info.agentID || info.agent ? `Agent：${info.agentID || info.agent}` : null,
      cwd ? `目录：${cwd}` : null,
      uRes.ok && uRes.data ? `上下文占用：${JSON.stringify(uRes.data)}` : null,
    ].filter(Boolean);
    return { ok: true, msg: `OpenCode · ${mod}`, output: lines.join('\n') };
  }
  if (low === '/mcp') {
    const r = await api('GET', '/api/mcp');
    if (!r.ok) return r;
    const list = Array.isArray(r.data) ? r.data : (r.data && typeof r.data === 'object' ? Object.entries(r.data).map(([k, v]) => ({ name: k, ...(typeof v === 'object' ? v : { status: v }) })) : []);
    const lines = list.map((m) => `- ${m.name || m.id} · ${m.status || m.state || 'configured'}`);
    return { ok: true, msg: `MCP 服务器共 ${list.length} 个`, output: lines.length ? lines.join('\n') : '未配置 MCP 服务器。' };
  }
  if (low === '/usage') {
    const r = await api('GET', '/api/experimental/usage/limits');
    if (!r.ok) return r;
    return { ok: true, msg: '已读取 OpenCode 用量限额', output: typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 2) };
  }
  if (low === '/reload') {
    const r = await api('POST', '/api/location/reload');
    return r.ok ? { ok: true, msg: '已重载 OpenCode 配置与插件' } : r;
  }
  if (low === '/inbox') {
    const r = await api('GET', `/api/session/${raw}/inbox`);
    if (!r.ok) return r;
    const items = Array.isArray(r.data) ? r.data : [];
    if (arg === 'clear') {
      for (const it of items) if (it && it.id) await api('DELETE', `/api/session/${raw}/inbox/${it.id}`);
      return { ok: true, msg: `已清空 ${items.length} 条排队消息` };
    }
    const lines = items.length
      ? items.map((it, i) => `${i + 1}. [${it.id || ''}] ${String(it.text || it.content || '').slice(0, 120)}`)
      : ['当前没有排队消息。'];
    return { ok: true, msg: `排队消息共 ${items.length} 条`, output: lines.join('\n') };
  }
  if (low === '/!' || low === '/shell') {
    if (!arg) return { ok: false, msg: '用法：/! <shell 命令>' };
    const r = await api('POST', `/api/session/${raw}/shell`, { command: arg });
    if (!r.ok) return r;
    const out = typeof r.data === 'string' ? r.data : (r.data && (r.data.output || r.data.stdout)) || '';
    return { ok: true, msg: '已在 OpenCode 会话执行 Shell 命令', ...(out ? { output: String(out) } : {}) };
  }
  const bare = low.slice(1);
  if (OPENCODE_TUI_ONLY.has(bare)) {
    return { ok: false, msg: `/${bare} 属于本地 OpenCode TUI 界面命令，无法从远端打开菜单` };
  }
  // Forward any other slash command (/init, /review, /goal, custom commands & skills) to OpenCode's command endpoint
  const m = metaOf(raw);
  if (m && !opts.apiCall) {
    const r = await call(m, '/command', { sessionID: raw, name: bare, text: arg }, 15000);
    if (r && r.ok) return { ok: true, msg: `已执行命令 /${bare}` };
  }
  const r = await api('POST', `/api/session/${raw}/command`, { name: bare, text: arg });
  return r.ok ? { ok: true, msg: `已执行命令 /${bare}` } : r;
}

// how to start it here: a native opencode.exe on PATH, or the npm shim's real executable (opencode.cmd is a thin
// wrapper; going through cmd.exe would re-parse a reply containing & or | as another command, so the target .exe is
// used directly). On Linux/macOS the opencode program itself.
function exeFromShim(file) {
  const dir = path.dirname(file);
  let s;
  try { s = fs.readFileSync(file, 'utf8'); } catch { return null; }
  for (const m of s.matchAll(/"([^"]+\.exe)"/gi)) {
    let p = m[1].trim().replace(/^%~dp0%?\\?/i, '').replace(/^%dp0%\\?/i, '');
    if (!p || /%/.test(p)) continue;                 // another variable: not a path we can resolve
    if (!path.isAbsolute(p)) p = path.join(dir, p);
    if (fs.existsSync(p)) return p;
  }
  return null;
}
function command(env) {
  const dirs = ((env && env.PATH) || process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    for (const d of dirs) { const f = path.join(d, 'opencode.exe'); if (fs.existsSync(f)) return { exe: f, args: [] }; }
    for (const d of dirs) { const f = path.join(d, 'opencode.cmd'); if (fs.existsSync(f)) { const exe = exeFromShim(f); if (exe) return { exe, args: [] }; } }
    const npm = ((env && env.APPDATA) || process.env.APPDATA) && path.join((env && env.APPDATA) || process.env.APPDATA, 'npm');
    if (npm) {
      const f = path.join(npm, 'opencode.exe'); if (fs.existsSync(f)) return { exe: f, args: [] };
      const c = path.join(npm, 'opencode.cmd'); const exe = fs.existsSync(c) && exeFromShim(c); if (exe) return { exe, args: [] };
    }
    return null;
  }
  for (const d of dirs) { const f = path.join(d, 'opencode'); if (fs.existsSync(f)) return { exe: f, args: [] }; }
  for (const f of [path.join(os.homedir(), '.local', 'bin', 'opencode'), path.join(os.homedir(), '.bun', 'bin', 'opencode')]) if (fs.existsSync(f)) return { exe: f, args: [] };
  return null;
}

// a new session (with an optional first message) or an existing one, opened in its folder with the normal TUI.
// session: a session created beforehand with its model already set (createSession): opened with -s, and the first
// message still goes along as --prompt (resume ignores the message: the conversation already has its own)
function launchSpec({ resume = '', session = '', prompt = '' } = {}) {
  const c = command();
  if (!c) return null;
  const first = String(prompt || '').trim();
  if (resume) return { ...c, args: [...c.args, '-s', rawId(resume)] };
  if (session) return { ...c, args: [...c.args, '-s', rawId(session), ...(first ? ['--prompt', first] : [])] };
  return { ...c, args: [...c.args, ...(first ? ['--prompt', first] : [])] };
}

// "provider/model[#variant]" -> the {providerID, id, variant?} the server's Model.Ref wants. The provider is what is
// before the first "/" (model ids may contain "/" themselves, e.g. magpie/antigravity/gemini-4-hydrogen).
function parseModel(model) {
  const s = String(model || '').trim();
  const hash = s.indexOf('#');
  const ref = hash < 0 ? s : s.slice(0, hash);
  const variant = hash < 0 ? '' : s.slice(hash + 1);
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return null;
  const out = { providerID: ref.slice(0, slash), id: ref.slice(slash + 1) };
  if (variant) out.variant = variant;
  return out;
}

// The interactive TUI has no --model flag (only `opencode run` does: passing -m to the TUI prints the usage and exits
// at once, so the window flashes and is gone). What does work, measured against OpenCode v2.5.1: create the session
// first through the background service (`opencode api POST /api/session`, which takes model + location), then open
// it with `opencode -s <id>`; the session keeps that model, it does not fall back to the default one. Resolves
// { ok:true, id } or { ok:false, msg } -- the caller then starts the TUI without a preset model.
function createSession({ cwd, model, title = '', env = null, timeout = 20000, run = null } = {}) {
  return new Promise((resolve) => {
    const ref = parseModel(model);
    if (!ref) return resolve({ ok: false, msg: '模型要写成 provider/model' });
    const c = command(env);
    if (!c) return resolve({ ok: false, msg: '找不到 opencode' });
    const body = { model: ref, location: { directory: cwd } };
    if (title) body.title = String(title);
    const opts = { env: env || process.env, timeout, windowsHide: true, maxBuffer: 1 << 20 };
    try {
      (run || cp.execFile)(c.exe, [...c.args, 'api', 'POST', '/api/session', '-d', JSON.stringify(body)], opts, (err, stdout, stderr) => {
        if (err) return resolve({ ok: false, msg: '预建会话失败：' + String(stderr || err.message).trim().slice(0, 150) });
        let d = null;
        try { d = JSON.parse(String(stdout)).data; } catch {}
        if (!d || !isId(d.id)) return resolve({ ok: false, msg: '预建会话失败：服务没有返回会话 id' });
        // trust what the server stored, not what was asked for
        const got = d.model || {};
        if (got.providerID !== ref.providerID || got.id !== ref.id) return resolve({ ok: false, msg: `预建会话的模型不是 ${ref.providerID}/${ref.id}` });
        resolve({ ok: true, id: d.id });
      });
    } catch (e) { resolve({ ok: false, msg: '预建会话失败：' + e.message }); }
  });
}

// a session whose process is gone: continue it without a terminal (`opencode run --auto --session <id>`); the server
// loads our plugin again, so its events and mirror keep coming. --auto matters here: a non-interactive run cannot ask
// for permission and would reject every request it has to make.
function resume(id, cwd, text, env) {
  const c = command(env);
  const raw = rawId(id);
  if (!c || !isId(raw)) return null;
  const p = spawn(c.exe, [...c.args, 'run', '--auto', '-s', raw, '--format', 'json', String(text)], {
    cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(), env: env || process.env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'],
  });
  p.on('error', () => {});
  return p;
}

module.exports = { ROOT, SESSIONS, PREFIX, rawId, nsId, isId, metaOf, alive, listLive, transcriptOf, prompt, interrupt, screen, title, background, apiCall, control, command, launchSpec, parseModel, createSession, resume };
