'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createControlGuard } = require('../../app/control-guard');
const { createDesktopBridgeRegistry, createRoutedBridge, startDesktopHelper } = require('../../headless/desktop-bridge');

test('routed bridge handles Session 0 locally and transparently routes Session 1 attach errors to desktop helper', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-dbridge-'));
  let mainSrv = null;
  let helper = null;

  try {
    // Mock Session 0 bridge: owns pid 100, gets `attach 5` (ERROR_ACCESS_DENIED) on Session 1 pid 200
    const s0Calls = [];
    const s0Bridge = {
      start: () => {},
      stop: () => {},
      ancestors: async (pid) => [{ pid, name: 'claude.exe' }],
      descendants: async () => [],
      alive: async () => true,
      identity: async (pid) => 'id-' + pid,
      screen: async (pid) => (pid === 100 ? 'session-0-screen' : null),
      send: async (pid, text) => {
        s0Calls.push(['send', pid, text]);
        return pid === 100 ? { ok: true } : { ok: false, err: 'attach 5' };
      },
      type: async (pid, text) => (pid === 100 ? { ok: true } : { ok: false, err: 'attach 5' }),
      key: async (pid, name) => (pid === 100 ? { ok: true } : { ok: false, err: 'attach 5' }),
      launch: async () => 101,
    };

    // Mock Session 1 desktop bridge: owns pid 200
    const s1Calls = [];
    const s1Bridge = {
      start: () => s1Calls.push(['start']),
      stop: () => s1Calls.push(['stop']),
      screen: async (pid, hl) => (pid === 200 ? `session-1-screen(hl=${hl})` : null),
      send: async (pid, text) => {
        s1Calls.push(['send', pid, text]);
        return pid === 200 ? { ok: true } : { ok: false, err: 'attach 87' };
      },
      type: async (pid, text) => {
        s1Calls.push(['type', pid, text]);
        return pid === 200 ? { ok: true } : { ok: false, err: 'attach 87' };
      },
      key: async (pid, name) => {
        s1Calls.push(['key', pid, name]);
        return pid === 200 ? { ok: true } : { ok: false, err: 'attach 87' };
      },
      launch: async (exe, args, cwd) => {
        s1Calls.push(['launch', exe, args, cwd]);
        return 202;
      },
    };

    let registeredCount = 0;
    const registry = createDesktopBridgeRegistry({ onRegister: () => { registeredCount++; } });
    const routed = createRoutedBridge(s0Bridge, registry);

    // Spin up ephemeral mock main server representing Session 0 :3940
    let guard = null;
    mainSrv = http.createServer((req, res) => {
      if (!guard.controlOk(req)) { res.writeHead(403); res.end('{}'); return; }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/control/desktop-bridge') {
          const out = registry.register(JSON.parse(body));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404); res.end('{}');
      });
    });

    await new Promise((r) => mainSrv.listen(0, '127.0.0.1', r));
    const mainPort = mainSrv.address().port;
    guard = createControlGuard(mainPort, () => home);
    guard.writeToken();

    // Before Session 1 helper connects: Session 0 session works, launch falls back to Session 0
    assert.equal(await routed.screen(100, false), 'session-0-screen');
    assert.equal(await routed.screen(200, false), null);
    assert.deepEqual(await routed.send(100, 'hello-s0'), { ok: true });
    assert.equal(await routed.launch('claude.exe', ['-p'], 'D:\\work'), 101);

    // Start Session 1 helper and wait for initial registration
    helper = await startDesktopHelper({ mainPort, home, baseBridge: s1Bridge, heartbeatMs: 200 });
    for (let i = 0; i < 20 && registeredCount === 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(registeredCount, 1);

    // Unauthenticated call directly to helper port must be rejected with 403
    const unauth = await new Promise((resolve) => {
      const req = http.request({ hostname: '127.0.0.1', port: helper.port, path: '/bridge', method: 'POST' }, (res) => resolve(res.statusCode));
      req.end('{}');
    });
    assert.equal(unauth, 403);

    // Now BOTH Session 0 (pid 100) and Session 1 (pid 200) work simultaneously!
    assert.equal(await routed.screen(100, false), 'session-0-screen');
    assert.equal(await routed.screen(200, true), 'session-1-screen(hl=true)');
    assert.deepEqual(await routed.send(100, 'still-s0'), { ok: true });
    assert.deepEqual(await routed.send(200, 'hello-s1'), { ok: true });
    assert.deepEqual(await routed.type(200, 'partial'), { ok: true });
    assert.deepEqual(await routed.key(200, 'esc'), { ok: true });

    // Launch prefers active Session 1 desktop when signed in
    assert.equal(await routed.launch('powershell.exe', ['-NoLogo'], 'D:\\proj'), 202);

    // Simulate Session 0 restart with rotated control token -> helper re-registers automatically
    guard = createControlGuard(mainPort, () => home);
    guard.writeToken();
    await helper.heartbeat();
    assert.equal(registry.list().length, 1);

    // Stop Session 1 helper -> seamlessly falls back to Session 0 without throwing
    await helper.stop();
    helper = null;
    assert.equal(await routed.screen(200, false), null);
    assert.equal(await routed.launch('claude.exe', [], 'D:\\work'), 101);
  } finally {
    if (helper) await helper.stop();
    if (mainSrv) await new Promise((r) => mainSrv.close(r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
