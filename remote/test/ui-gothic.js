// UI check (万魔殿哥特主题 + 哥特像素图标包/Win98切换 + 哥特壁纸 + 三种色调):
// throwaway server + agent with fake sessions, headless Chrome over CDP, screenshots + assertions.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), cp = require('child_process');
const R = path.resolve(__dirname, '..');
const MAIN_NM = path.resolve(R, '..', '..', '..', 'remote', 'node_modules');
const NM = fs.existsSync(path.join(R, 'node_modules', 'ws')) ? path.join(R, 'node_modules') : MAIN_NM;
const WebSocket = require(path.join(NM, 'ws'));
const auth = require(R + '/server/auth');
const OUT = path.join(__dirname, 'out', 'shots'); fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-gothic-'));
const HOME = path.join(T, 'home'), PROJ = path.join(HOME, '.claude', 'projects', '-proj-demo');
fs.mkdirSync(PROJ, { recursive: true });
const CFG = path.join(T, 'srv', 'config.json'); fs.mkdirSync(path.dirname(CFG));
const PORT = 18899, CDP = 9363;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, AME_REMOTE_CONFIG: CFG, NODE_PATH: NM };
const node = (args, extra = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...extra } }).toString();
let n = 0;
const L = (o, t) => JSON.stringify({ uuid: 'u' + (++n), cwd: '/home/dell/demo', timestamp: new Date(t).toISOString(), ...o }) + '\n';
const now = Date.now();
node([R + '/server/setup.js', 'init'], { AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' });
const cfg = JSON.parse(fs.readFileSync(CFG)); cfg.web.port = PORT; cfg.summary = { enabled: false }; fs.writeFileSync(CFG, JSON.stringify(cfg));
const tok = node([R + '/server/setup.js', 'add-agent', 'dell97']).split('\n').map((s) => s.trim()).find((s) => /^[A-Za-z0-9_-]{30,}$/.test(s));
const ACFG = path.join(T, 'agent.json');
fs.writeFileSync(ACFG, JSON.stringify({ server: `ws://127.0.0.1:${PORT}/agent`, token: tok, name: 'dell97', control: false, scanMs: 500 }));
fs.writeFileSync(path.join(PROJ, 'aaaaaaaa-1111-2222-3333-444444444444.jsonl'),
  L({ type: 'ai-title', aiTitle: 'FDTD 网格加密' }, now - 900e3) +
  L({ type: 'user', message: { role: 'user', content: '帮我把 FDTD 的网格在界面附近加密' } }, now - 800e3) +
  L({ type: 'assistant', message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '好的，先看一下现在的网格生成：\n\n```python\ndx = 1e-3\n```\n我会在 **界面两侧** 各加密 5 层。' }] } }, now - 790e3) +
  L({ type: 'assistant', message: { id: 'a2', role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/home/dell/demo/mesh.py' } }] } }, now - 780e3) +
  L({ type: 'assistant', message: { id: 'a3', role: 'assistant', content: [{ type: 'text', text: '改好了，网格数从 400 增加到 460。' }] } }, now - 60e3));
fs.writeFileSync(path.join(PROJ, 'bbbbbbbb-1111-2222-3333-444444444444.jsonl'),
  L({ type: 'user', message: { role: 'user', content: '跑一下全波验证算例' } }, now - 5e3));

const kids = [];
const spawn = (args, e) => { const p = cp.spawn(process.execPath, args, { env: { ...env, ...e }, stdio: 'ignore' }); kids.push(p); return p; };
function login() {
  return new Promise((resolve) => {
    const body = JSON.stringify({ user: 'u', password: 'pw-123456789012', code: auth.totpAt(JSON.parse(fs.readFileSync(CFG)).totpSecret, Math.floor(Date.now() / 30000)) });
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/login', method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${PORT}`, 'Content-Length': Buffer.byteLength(body) } },
    (res) => { res.resume(); resolve(String(res.headers['set-cookie'] || '').split(';')[0].split('=')); });
    req.end(body);
  });
}
const getJSON = (url, method = 'GET') => new Promise((resolve, reject) => { const r = http.request(url, { method }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }); r.on('error', reject); r.end(); });

(async () => {
  const errors = [];
  let chrome;
  try {
    spawn([R + '/server/server.js'], { AME_FLUSH_MS: '300' }); await sleep(3000);
    spawn([R + '/agent/agent.js'], { USERPROFILE: HOME, HOME, AME_AGENT_CONFIG: ACFG }); await sleep(2500);
    const [cname, cval] = await login();
    chrome = cp.spawn(process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', `--remote-debugging-port=${CDP}`,
      `--user-data-dir=${path.join(T, 'chrome')}`, '--no-first-run', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
    await sleep(2000);
    const tab = await getJSON(`http://127.0.0.1:${CDP}/json/new?about:blank`, 'PUT');
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((r) => ws.on('open', r));
    let id = 0; const pending = new Map();
    ws.on('message', (m) => {
      const o = JSON.parse(m);
      if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); }
      if (o.method === 'Runtime.exceptionThrown') errors.push('exception: ' + JSON.stringify(o.params.exceptionDetails.exception && o.params.exceptionDetails.exception.description || o.params.exceptionDetails.text).slice(0, 300));
      if (o.method === 'Runtime.consoleAPICalled' && o.params.type === 'error') errors.push('console: ' + o.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
      if (o.method === 'Log.entryAdded' && o.params.entry.level === 'error') errors.push('log: ' + o.params.entry.text.slice(0, 300) + ' ' + (o.params.entry.url || ''));
    });
    const call = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expr) => (await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
    const shot = async (name) => { const r = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64')); };
    await call('Runtime.enable'); await call('Log.enable'); await call('Page.enable'); await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3200);

    const res = [];
    const chk = (label, cond, detail) => res.push((cond ? 'PASS ' : 'FAIL ') + label + (cond ? '' : ' ' + JSON.stringify(detail)));

    // 1. Open Control Panel -> 显示属性, switch theme to gothic
    await evalJs("(async () => { const c = await import('/js/apps/control.js'); c.open('display'); })()"); await sleep(800);
    await evalJs("(() => { const s = document.querySelector('select[title=\"配色方案\"]'); s.value = 'gothic'; s.dispatchEvent(new Event('change')); })()"); await sleep(800);
    chk('gothic theme active', await evalJs("document.documentElement.dataset.theme === 'gothic'"), 0);
    chk('default gothic wall applied', await evalJs("JSON.parse(localStorage.getItem('ame.wall')) === 'gothic-bar'"), await evalJs("localStorage.getItem('ame.wall')"));
    chk('gothic pixel icons loaded on desktop', await evalJs("[...document.querySelectorAll('#icons .dicon img')].every(i => i.getAttribute('src').startsWith('/icons-gothic/') && i.complete && i.naturalWidth >= 32)"),
      await evalJs("[...document.querySelectorAll('#icons .dicon img')].map(i => [i.getAttribute('src'), i.naturalWidth])"));
    chk('dashboard renamed to 梵梵看板 in gothic theme', await evalJs("document.querySelector('#icons .dicon[data-id=\"dashboard\"] span').textContent === '梵梵看板' && document.querySelector('.win .title').textContent.includes('梵梵看板')"),
      await evalJs("[document.querySelector('#icons .dicon[data-id=\"dashboard\"] span').textContent, document.querySelector('.win .title').textContent]"));
    await shot('gothic-01-settings.png');

    // 2. Reload -> verify pre-paint persistence + clean desktop + Dashboard
    await call('Page.reload'); await sleep(3200);
    chk('gothic kept after reload', await evalJs("document.documentElement.dataset.theme === 'gothic' && document.documentElement.dataset.iconPack === 'gothic' && document.documentElement.dataset.deskIcon === 'dark'"), 0);
    await evalJs("(async () => { const wm = await import('/js/wm.js'); wm.minimize('dashboard'); })()"); await sleep(400);
    chk('clippy becomes gothic bunny in gothic theme', await evalJs("getComputedStyle(document.querySelector('.clippy-sprite')).content.includes('gothic_bunny.webp')"),
      await evalJs("getComputedStyle(document.querySelector('.clippy-sprite')).content"));
    await shot('gothic-00-clean-desktop.png');
    // Open the gothic bunny chat balloon to inspect its gothic styling too
    await evalJs("document.querySelector('.clippy-char').click()"); await sleep(500);
    await shot('gothic-09-bunny-balloon.png');
    await evalJs("document.querySelector('.clippy-char').click()"); await sleep(200);
    // Test bunny zoom via wheel (scale up 1.0 -> 1.6) & capture scaled screenshot
    await evalJs("(() => { const ch = document.querySelector('.clippy-char'); for (let i = 0; i < 6; i++) ch.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true })); })()"); await sleep(300);
    chk('gothic bunny wheel zoom scales sprite and persists', await evalJs("parseFloat(localStorage.getItem('ame.clippy.scale')) >= 1.55 && document.querySelector('.clippy-sprite').getBoundingClientRect().width > 125"),
      await evalJs("[localStorage.getItem('ame.clippy.scale'), document.querySelector('.clippy-sprite').getBoundingClientRect().width]"));
    await shot('gothic-10-bunny-scaled.png');
    await evalJs("document.querySelector('.clippy-resize').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))"); await sleep(200);
    await evalJs("(async () => { const wm = await import('/js/wm.js'); wm.restore('dashboard'); })()"); await sleep(400);
    await evalJs("(() => { const c = [...document.querySelectorAll('.dash .card')].find(x => x.textContent.includes('FDTD')); c && c.click(); })()"); await sleep(800);
    await shot('gothic-02-desktop-dash.png');

    // 3. Start menu (PANDEMONIUM band + gothic icons)
    await evalJs("document.getElementById('startbtn').click()"); await sleep(400);
    chk('start menu band says PANDEMONIUM', await evalJs("document.querySelector('#startmenu .band span').textContent === 'PANDEMONIUM'"), 0);
    await shot('gothic-03-startmenu.png');
    await evalJs("document.getElementById('startbtn').click()"); await sleep(200);

    // 4. Switch Icon Pack to Win98 Classic while keeping Gothic Theme
    await evalJs("(async () => { const t = await import('/js/theme.js'); t.setIconPack('win98'); })()"); await sleep(500);
    chk('win98 icon pack override works under gothic theme', await evalJs("document.documentElement.dataset.theme === 'gothic' && [...document.querySelectorAll('#icons .dicon img')].every(i => i.getAttribute('src').startsWith('/icons/') || i.getAttribute('src') === '/asset/icon256.png')"),
      await evalJs("[...document.querySelectorAll('#icons .dicon img')].map(i => i.getAttribute('src'))"));
    await shot('gothic-04-win98-icons.png');

    // 5. Switch back to gothic icons + Berry (dark) shade with 2 windows open to inspect active/inactive taskbar tabs
    await evalJs("(async () => { const t = await import('/js/theme.js'); const s = await import('/js/shade.js'); const w = await import('/js/wallpaper.js'); const u = await import('/js/util.js'); const c = await import('/js/apps/control.js'); t.setIconPack('auto'); s.set({ day: 'berry' }); u.prefs.set('wall', 'gothic-bar'); w.apply(); c.open('display'); })()"); await sleep(800);
    await evalJs("(() => { const ws = [...document.querySelectorAll('.win')]; if (ws[0]) { ws[0].style.left='170px'; ws[0].style.top='24px'; ws[0].style.width='680px'; ws[0].style.height='520px'; } if (ws[1]) { ws[1].style.left='340px'; ws[1].style.top='110px'; ws[1].style.width='620px'; ws[1].style.height='470px'; } })()"); await sleep(350);
    chk('berry shade applied', await evalJs("document.documentElement.dataset.shade === 'berry'"), 0);
    await shot('gothic-05-berry-dark.png');

    // 6. Rose day shade + Velvet dark shade
    await evalJs("(async () => { const s = await import('/js/shade.js'); s.set({ day: 'rose' }); })()"); await sleep(500);
    chk('rose shade applied', await evalJs("document.documentElement.dataset.shade === 'rose'"), 0);
    await shot('gothic-06-rose-light.png');

    await evalJs("(async () => { const s = await import('/js/shade.js'); s.set({ day: 'velvet' }); })()"); await sleep(500);
    chk('velvet shade applied', await evalJs("document.documentElement.dataset.shade === 'velvet'"), 0);
    await shot('gothic-07-velvet-dark.png');

    // 7. Phone viewport in default light B shade
    await evalJs("(async () => { const s = await import('/js/shade.js'); const w = await import('/js/wallpaper.js'); const u = await import('/js/util.js'); s.set({ day: '' }); u.prefs.set('wall', 'gothic-bar'); w.apply(); })()"); await sleep(300);
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await call('Page.reload'); await sleep(3000);
    await shot('gothic-08-phone.png');

    console.log(res.join('\n'));
    ws.close();
  } catch (e) { errors.push('script: ' + e.stack); }
  finally {
    try { chrome && chrome.kill(); } catch {}
    for (const k of kids) try { k.kill(); } catch {}
    await sleep(800);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
    console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'no page errors');
    console.log('shots in', OUT);
    process.exit(errors.length ? 1 : 0);
  }
})();
