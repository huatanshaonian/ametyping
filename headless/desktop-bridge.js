'use strict';
// Cross-session console bridge for Windows headless mode:
// Session 0 (S4U boot task) runs ame-headless-win.js on 127.0.0.1:3940; when a user signs into an interactive desktop
// (Session 1+, physical monitor / RustDesk / RDP), an AtLogOn task runs `ame-headless-win.js --desktop-helper` in that
// desktop session on an ephemeral 127.0.0.1 port and registers with :3940 using ~/.ametyping/control-token-3940.
// Console calls that fail AttachConsole in Session 0 (`attach 5`) transparently route to the active desktop helper.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch { return false; }
}

function postLoopbackJson(port, urlPath, headers, payload, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const raw = JSON.stringify(payload || {});
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw), ...headers },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (buf.length < 2e6) buf += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ ok: false, httpStatus: res.statusCode });
        try { resolve({ ok: true, data: JSON.parse(buf || '{}') }); } catch { resolve({ ok: false }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, timeout: true }); });
    req.on('error', () => resolve({ ok: false }));
    req.end(raw);
  });
}

function createDesktopBridgeRegistry({ ttlMs = 20000, now = () => Date.now(), onRegister = () => {} } = {}) {
  const helpers = new Map(); // pid -> { pid, port, token, at }

  function prune() {
    const cutoff = now() - ttlMs;
    for (const [pid, h] of helpers) {
      if (h.at < cutoff) helpers.delete(pid);
    }
  }

  function register(d) {
    const pid = Number(d && d.pid) | 0;
    const port = Number(d && d.port) | 0;
    const token = typeof (d && d.token) === 'string' ? d.token.trim() : '';
    if (pid <= 0 || port <= 0 || port > 65535 || token.length < 32) return { ok: false, msg: 'invalid helper registration' };
    prune();
    const isNew = !helpers.has(pid);
    helpers.set(pid, { pid, port, token, at: now() });
    if (isNew) { try { onRegister({ pid, port }); } catch {} }
    return { ok: true };
  }

  function drop(pid) {
    helpers.delete(pid);
  }

  // Newest heartbeat first so the active interactive session takes precedence
  function list() {
    prune();
    return [...helpers.values()].sort((a, b) => b.at - a.at);
  }

  return { register, drop, list };
}

function createRoutedBridge(baseBridge, registry, callHelper = null) {
  async function defaultCallHelper(h, action, args, timeoutMs) {
    const r = await postLoopbackJson(h.port, '/bridge', { 'x-helper-token': h.token }, { action, ...args }, timeoutMs);
    if (!r.ok) {
      if (!r.httpStatus && !r.timeout) registry.drop(h.pid);
      return null;
    }
    return r.data;
  }

  const invoke = callHelper || defaultCallHelper;
  const isCrossSessionErr = (r) => !!(r && !r.ok && /^attach\b/i.test(String(r.err || '')));

  return {
    start: () => baseBridge.start(),
    stop: () => baseBridge.stop(),
    ancestors: (pid) => baseBridge.ancestors(pid),
    descendants: (pid) => baseBridge.descendants(pid),
    alive: (pid) => baseBridge.alive(pid),
    identity: (pid) => baseBridge.identity(pid),

    screen: async (pid, hl) => {
      const local = await baseBridge.screen(pid, hl);
      if (local !== null) return local;
      for (const h of registry.list()) {
        const d = await invoke(h, 'screen', { pid: pid | 0, hl: !!hl }, 6000);
        if (d && typeof d.screen === 'string') return d.screen;
      }
      return null;
    },

    screenMeta: async (pid) => {
      if (typeof baseBridge.screenMeta === 'function') {
        const local = await baseBridge.screenMeta(pid);
        if (local !== null) return local;
      }
      for (const h of registry.list()) {
        const d = await invoke(h, 'screenMeta', { pid: pid | 0 }, 6000);
        if (d && d.meta && typeof d.meta.text === 'string') return d.meta;
      }
      return null;
    },

    send: async (pid, text) => {
      const local = await baseBridge.send(pid, text);
      if (!isCrossSessionErr(local)) return local;
      for (const h of registry.list()) {
        const d = await invoke(h, 'send', { pid: pid | 0, text: String(text) }, 16000);
        if (d && d.res && (d.res.ok || !isCrossSessionErr(d.res))) return d.res;
      }
      return local;
    },

    type: async (pid, text) => {
      const local = await baseBridge.type(pid, text);
      if (!isCrossSessionErr(local)) return local;
      for (const h of registry.list()) {
        const d = await invoke(h, 'type', { pid: pid | 0, text: String(text) }, 16000);
        if (d && d.res && (d.res.ok || !isCrossSessionErr(d.res))) return d.res;
      }
      return local;
    },

    key: async (pid, name) => {
      const local = await baseBridge.key(pid, name);
      if (!isCrossSessionErr(local)) return local;
      for (const h of registry.list()) {
        const d = await invoke(h, 'key', { pid: pid | 0, name: String(name) }, 6000);
        if (d && d.res && (d.res.ok || !isCrossSessionErr(d.res))) return d.res;
      }
      return local;
    },

    launch: async (exe, args, cwd) => {
      for (const h of registry.list()) {
        const d = await invoke(h, 'launch', { exe, args, cwd }, 12000);
        if (d && Number(d.pid) > 0) return Number(d.pid);
      }
      return baseBridge.launch(exe, args, cwd);
    },

    watchExit: (pid) => (typeof baseBridge.watchExit === 'function' ? baseBridge.watchExit(pid) : Promise.resolve(false)),
    unwatchExit: (pid) => (typeof baseBridge.unwatchExit === 'function' ? baseBridge.unwatchExit(pid) : Promise.resolve(false)),
    onExit: (fn) => (typeof baseBridge.onExit === 'function' ? baseBridge.onExit(fn) : () => {}),
  };
}

function startDesktopHelper({ mainPort = 3940, home, baseBridge, heartbeatMs = 5000, log = () => {} }) {
  const helperToken = crypto.randomBytes(24).toString('hex');
  const tokenFile = path.join(home, '.ametyping', `control-token-${mainPort}`);
  let boundPort = 0;
  let timer = null;

  const srv = http.createServer((req, res) => {
    const out = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.method !== 'POST' || req.url !== '/bridge') return out(404, { ok: false });
    if (!safeEqualHex(String(req.headers['x-helper-token'] || ''), helperToken)) return out(403, { ok: false });
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 200000) req.destroy(); });
    req.on('end', async () => {
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch { return out(400, { ok: false }); }
      try {
        if (d.action === 'screen') return out(200, { screen: await baseBridge.screen(d.pid | 0, !!d.hl) });
        if (d.action === 'screenMeta') return out(200, { meta: typeof baseBridge.screenMeta === 'function' ? await baseBridge.screenMeta(d.pid | 0) : null });
        if (d.action === 'send') return out(200, { res: await baseBridge.send(d.pid | 0, String(d.text || '')) });
        if (d.action === 'type') return out(200, { res: await baseBridge.type(d.pid | 0, String(d.text || '')) });
        if (d.action === 'key') return out(200, { res: await baseBridge.key(d.pid | 0, String(d.name || '')) });
        if (d.action === 'launch') {
          if (typeof d.exe !== 'string' || !Array.isArray(d.args) || typeof d.cwd !== 'string') return out(400, { ok: false });
          return out(200, { pid: await baseBridge.launch(d.exe, d.args, d.cwd) });
        }
        return out(400, { ok: false });
      } catch (e) {
        return out(500, { ok: false, err: e.message });
      }
    });
  });

  async function heartbeat() {
    if (!boundPort) return;
    let mainToken = '';
    try { mainToken = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { return; }
    if (!mainToken) return;
    await postLoopbackJson(mainPort, '/control/desktop-bridge', { 'x-ame-control': mainToken }, {
      pid: process.pid,
      port: boundPort,
      token: helperToken,
    }, 3000);
  }

  return new Promise((resolve, reject) => {
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      boundPort = srv.address().port;
      baseBridge.start();
      log(`桌面桥接助手已启动（pid ${process.pid}, 127.0.0.1:${boundPort} -> :${mainPort}）`);
      heartbeat();
      timer = setInterval(heartbeat, heartbeatMs);
      timer.unref();
      resolve({
        port: boundPort,
        heartbeat,
        stop: () => new Promise((r) => {
          if (timer) clearInterval(timer);
          baseBridge.stop();
          srv.close(() => r());
        }),
      });
    });
  });
}

module.exports = { createDesktopBridgeRegistry, createRoutedBridge, startDesktopHelper };
