// UI check (通知中心, js/notices.js): the tray bell's count, the panel (当前 / 历史), a click expanding a notice (text selectable)
// and its 「打开」 button opening what it is about, ×
// and 全部清除, a live approval popping a balloon and leaving by itself once answered, an old #app=ai link, a phone tap
// with no page of its own, a phone-sized screen and the gothic theme. Screenshots in test/out/shots (n*.png).
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), cp = require('child_process');
const R = path.resolve(__dirname, '..');
const WebSocket = require(R + '/node_modules/ws');
const auth = require(R + '/server/auth');
const OUT = path.join(__dirname, 'out', 'shots'); fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-uinotices-'));
const HOME = path.join(T, 'home'), PROJ = path.join(HOME, '.claude', 'projects', '-demo');
fs.mkdirSync(PROJ, { recursive: true }); fs.mkdirSync(path.join(HOME, '.ametyping'));
const CFG = path.join(T, 'srv', 'config.json'); fs.mkdirSync(path.dirname(CFG));
const PORT = 18858, PET = 18859, CDP = 9356, SID = 'eeeeeeee-1111-2222-3333-444444444444', SID2 = 'ffffffff-1111-2222-3333-444444444444';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = Date.now();
const J = (o) => JSON.stringify(o) + '\n';
fs.writeFileSync(path.join(PROJ, SID + '.jsonl'), J({ type: 'permission-mode', permissionMode: 'plan', sessionId: SID }) +
  J({ type: 'user', uuid: 'u1', cwd: '/demo', timestamp: new Date(now - 60e3).toISOString(), message: { role: 'user', content: '先想想怎么改' } }) +
  J({ type: 'assistant', uuid: 'a1', cwd: '/demo', timestamp: new Date(now - 50e3).toISOString(), message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '计划如下……' }] } }));
fs.writeFileSync(path.join(PROJ, SID2 + '.jsonl'), J({ type: 'user', uuid: 'v1', cwd: '/demo', timestamp: new Date(now - 40e3).toISOString(), message: { role: 'user', content: '另一个会话的问题' } }) +
  J({ type: 'assistant', uuid: 'v2', cwd: '/demo', timestamp: new Date(now - 30e3).toISOString(), message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '另一个会话的回答' }] } }));
const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
const node = (args, extra = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...extra } }).toString();
node([R + '/server/setup.js', 'init'], { AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' });
const cfg = JSON.parse(fs.readFileSync(CFG)); cfg.web.port = PORT; fs.writeFileSync(CFG, JSON.stringify(cfg));
const tok = node([R + '/server/setup.js', 'add-agent', 'box']).split('\n').map((s) => s.trim()).find((s) => /^[A-Za-z0-9_-]{30,}$/.test(s));
const ACFG = path.join(T, 'agent.json');
fs.writeFileSync(ACFG, JSON.stringify({ server: `ws://127.0.0.1:${PORT}/agent`, token: tok, name: 'box', control: true, petPort: PET, scanMs: 400 }));
const petToken = 'z'.repeat(64);
fs.writeFileSync(path.join(HOME, '.ametyping', `control-token-${PET}`), petToken);
const CYCLE = ['auto', 'manual', 'acceptEdits', 'plan'];
let mode = 'plan', perms = [];
const keys = [], decisions = [];
http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c); req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.headers['x-ame-control'] !== petToken) { res.statusCode = 403; return res.end('{}'); }
    const d = b ? JSON.parse(b) : {};
    if (req.url === '/control/state') return res.end(JSON.stringify({ control: true, sessions: [{ id: SID, label: 'demo 会话', project: 'demo', state: perms.length ? 'waiting' : 'idle', via: 'terminal', t0: now, last: now, lines: [], perms },
      { id: SID2, label: '第二个会话', project: 'demo', state: 'idle', via: 'terminal', t0: now, last: now - 1000, lines: [], perms: [] }] }));
    if (req.url === '/control/key') {
      keys.push(d.key);
      if (d.key === 'btab') { mode = CYCLE[(CYCLE.indexOf(mode) + 1) % CYCLE.length]; return res.end(JSON.stringify({ ok: true, mode })); }
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.url === '/control/decide') { decisions.push(d); perms = perms.filter((p) => p.id !== d.id); return res.end(JSON.stringify({ ok: true })); }
    res.statusCode = 404; res.end('{}');
  });
}).listen(PET, '127.0.0.1');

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


// what the 通知中心 already holds when the server starts (as server/push/notices.js keeps it)
const DATA = path.join(path.dirname(CFG), JSON.parse(fs.readFileSync(CFG)).dataDir || 'data');
fs.mkdirSync(DATA, { recursive: true });
const mins = (m) => now - m * 60e3;
const N = (id, m, kind, title, body, tag, url, extra = {}) => ({ id, at: mins(m), kind, title, body, tag, url, sent: 0, of: 0, skipped: 0, cleared: null, ...extra });
fs.writeFileSync(path.join(DATA, 'notices.json'), JSON.stringify({ items: [
  N('n1', 300, 'mesh', '看门狗 · 蜂群全组停滞', 'neural_em 有 3 个未完成任务，40 分钟没有节点在推进', 'wd-w8-p1', '/#proj=p1', { cleared: { at: mins(200), by: 'user' } }),
  N('n2', 240, 'infra', '⚠ dell97 显卡异常，已暂停派发新的 GPU 作业', 'GPU 1 掉卡（Xid 79）\n正在运行的作业不受影响。', 'gpu-health-dell97', '/#infra?tab=compute', { sent: 1, of: 1, cleared: { at: mins(90), by: 'auto' } }),
  N('n3', 90, 'infra', 'dell97 显卡已恢复', '应有 2 张卡均已在线，恢复派发 GPU 作业。', 'gpu-health-dell97', '/#infra?tab=compute', { sent: 1, of: 1, cleared: { at: mins(90), by: 'auto' } }),
  N('n4', 50, 'infra', '曙光超算 SSH 密钥即将到期', '合肥 huatan：2027-01-02（剩 9 天）\n请在「算力与作业」中点「更新密钥」直接上传新文件。', 'sugon-key-expiry', '/#infra?tab=compute', { sent: 1, of: 1 }),
  N('n5', 30, 'mesh', '模型池已自动换上新版本', 'fast-coder：claude-sonnet-5-5 → claude-sonnet-5-6', 'model-upgrade', '/#ai?tab=models&sec=pools', { skipped: 1 }),
  N('n6', 12, 'done', '完成 · demo 会话', 'box：计划如下……', 'done-box|' + SID, '/#s=' + encodeURIComponent('box|' + SID), { sent: 1, of: 1 }),
  N('n7', 3, 'mesh', '待我决策 · neural_em', 'S8 盲测集要不要加上 30° 斜入射？（已挂起 T12，其他独立支路继续推进）', 'decision-p1-d1', '/#proj=p1&tab=board&decision=d1'),
] }));

(async () => {
  const errors = [], res = [];
  const chk = (n, c, x) => res.push((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' ' + JSON.stringify(x)));
  let chrome;
  try {
    spawn([R + '/server/server.js'], { AME_FLUSH_MS: '300', AME_PERM_GRACE_MS: '0' }); await sleep(3000);
    spawn([R + '/agent/agent.js'], { USERPROFILE: HOME, HOME, AME_AGENT_CONFIG: ACFG }); await sleep(3000);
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
      if (o.method === 'Log.entryAdded' && o.params.entry.level === 'error') errors.push('log: ' + o.params.entry.text.slice(0, 300));
    });
    const call = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expr) => (await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
    const shot = async (name) => { const r = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64')); };
    const click = (sel) => evalJs(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`);
    const badge = () => evalJs("(() => { const b = document.querySelector('#noticebtn .nb-count'); return b && !b.hidden ? b.textContent : ''; })()");
    const items = () => evalJs("[...document.querySelectorAll('#noticepop .nc-item')].map(e => e.querySelector('.nc-title').textContent)");
    const popOpen = () => evalJs("!document.querySelector('#noticepop').hidden");
    const wins = () => evalJs("[...document.querySelectorAll('.win')].filter(w => w.offsetParent !== null).map(w => (w.querySelector('.title, .tt, header') || w).textContent.trim().slice(0, 30))");

    await call('Runtime.enable'); await call('Log.enable'); await call('Page.enable'); await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3500);
    await evalJs("document.querySelectorAll('.win .close, .win [data-act=close]').forEach(b => b.click())"); await sleep(300);

    chk('tray bell: excludes done from badge count (3)', (await badge()) === '3', await badge());
    await click('#noticebtn'); await sleep(800);
    const now1 = await items();
    chk('当前: the 4 still showing, newest first', now1.length === 4 && now1[0].startsWith('待我决策') && now1[3].startsWith('曙光超算'), now1);
    const meta = await evalJs("[...document.querySelectorAll('#noticepop .nc-item .nc-dev')].map(e => e.textContent)");
    chk('each says what happened on the phones', meta.includes('已推送到 1 台设备') && meta.includes('页面在屏幕上，未推送到手机') && meta.includes('没有开启通知的设备'), meta);
    await shot('n1-center-now.png');
    await click('#noticepop .nc-tab:nth-child(2)'); await sleep(800);
    const all1 = await items();
    const how = await evalJs("[...document.querySelectorAll('#noticepop .nc-cleared')].map(e => e.textContent.split(' · ')[0])");
    chk('历史: all 7, with how each was cleared', all1.length === 7 && how.filter((x) => x === '已自动解除').length === 2 && how.includes('已清除'), [all1, how]);
    await shot('n2-center-history.png');
    await click('#noticepop .nc-tab:nth-child(1)'); await sleep(700);

    // a click only expands it (text can be selected and copied); 「打开会话」 opens what it is about
    const itemSel = "[...document.querySelectorAll('#noticepop .nc-item')].find(e => e.textContent.includes('完成 · demo'))";
    await evalJs(`${itemSel}.click()`); await sleep(600);
    const stay = await evalJs(`(() => { const e = ${itemSel}; return { open: e.classList.contains('open'), sel: getComputedStyle(e).userSelect, pop: !document.querySelector('#noticepop').hidden, dash: [...document.querySelectorAll('.win')].some(x => x.textContent.includes('糖糖看板')) }; })()`);
    chk('a click expands the notice, stays in the panel, text selectable', stay.open && stay.pop && !stay.dash && stay.sel === 'text', stay);
    await shot('n1b-center-expanded.png');
    await evalJs(`${itemSel}.querySelector('.nc-open').click()`); await sleep(1500);
    const opened = await evalJs("(() => { const w = [...document.querySelectorAll('.win')].find(x => x.textContent.includes('糖糖看板')); return w ? (w.querySelector('.dash .head b') || {}).textContent : null; })()");
    chk('「打开会话」 opens that session, the panel closes', opened === 'demo 会话' && !(await popOpen()), [opened, await popOpen()]);

    // × clears one, it stays in 历史
    await click('#noticebtn'); await sleep(800);
    await evalJs("[...document.querySelectorAll('#noticepop .nc-item')].find(e => e.textContent.includes('模型池')).querySelector('.nc-x').click()"); await sleep(900);
    chk('× clears one (count 2), not listed in 当前', (await badge()) === '2' && !(await items()).some((t) => t.includes('模型池')), [await badge(), await items()]);

    // a live approval: a balloon over the tray; answered on the machine, it leaves by itself
    await evalJs("document.querySelector('#noticepop').hidden = true");
    perms = [{ id: 'pp1', provider: 'claude', tool: 'Bash', input: JSON.stringify({ command: 'npm run build' }) }];
    let bal = '';
    for (let i = 0; i < 20 && !bal; i++) { await sleep(400); bal = await evalJs("(() => { const b = document.querySelector('#noticeballoon'); return b && !b.hidden ? b.textContent : ''; })()"); }
    chk('a new approval pops a balloon and counts (3)', /需要确认/.test(bal) && /npm run build/.test(bal) && (await badge()) === '3', [bal, await badge()]);
    await shot('n3-balloon.png');
    perms = [];
    let b2 = '';
    for (let i = 0; i < 20; i++) { await sleep(400); b2 = await badge(); if (b2 === '2') break; }
    chk('answered on the machine: it leaves the 通知中心 by itself (count 2)', b2 === '2', b2);
    const auto = await evalJs("fetch('/api/push/notices?all=1').then(r => r.json()).then(d => (d.items.find(x => x.tag === 'perm-pp1') || {}).cleared)");
    chk('… recorded as 已自动解除 in 历史', auto && auto.by === 'auto', auto);

    // 全部清除
    await click('#noticebtn'); await sleep(800);
    await evalJs("[...document.querySelectorAll('#noticepop .nc-head .btn')].find(b => b.textContent === '全部清除').click()"); await sleep(900);
    chk('全部清除: nothing left, the bell has no count', (await badge()) === '' && (await evalJs("document.querySelector('#noticepop .nc-empty').textContent")).includes('没有未清除'), await badge());
    await shot('n4-center-empty.png');
    await evalJs("document.querySelector('#noticepop').hidden = true");

    // the old #app=ai link of notifications already on phones
    await evalJs("location.hash = '#app=ai'"); await sleep(1500);
    chk('#app=ai (older link) opens AI 与额度', (await evalJs("[...document.querySelectorAll('.win')].some(w => w.textContent.includes('额度'))")) && (await evalJs('location.hash')) === '', await wins());
    // a phone tap whose link this page cannot open: the 通知中心 (js/push.js sends this)
    await evalJs("dispatchEvent(new CustomEvent('ame-notices-open'))"); await sleep(800);
    chk('a tap with no page of its own opens the 通知中心', await popOpen(), 0);
    await click('#noticepop .nc-tab:nth-child(2)'); await sleep(800);

    // a phone-sized screen, and the gothic theme
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(800);
    const fits = await evalJs("(() => { const r = document.querySelector('#noticepop').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0; })()");
    chk('phone: the panel fits the screen', fits, 0);
    await shot('n5-phone.png');
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await evalJs("localStorage.setItem('ame.theme', JSON.stringify('gothic'))");
    await call('Page.reload'); await sleep(3500);
    await evalJs("document.querySelectorAll('.win .close, .win [data-act=close]').forEach(b => b.click())"); await sleep(300);
    await click('#noticebtn'); await sleep(500);
    await click('#noticepop .nc-tab:nth-child(2)'); await sleep(900);
    await shot('n6-gothic-history.png');
    chk('gothic: the panel opens with the history', (await items()).length >= 8, await items());
    // cold start: Windose not open when the phone notification is tapped (sw.js openWindow with the link)
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/#s=` + encodeURIComponent('box|' + SID2) }); await sleep(4000);
    const cold = await evalJs("(() => { const w = [...document.querySelectorAll('.win')].find(x => x.querySelector('.dash')); return w ? (w.querySelector('.dash .head b') || {}).textContent : null; })()");
    chk('cold start: a notification link opens that session', cold === '第二个会话', cold);
    await shot('n7-cold-start.png');
  } catch (e) { errors.push('script: ' + e.stack); }
  finally {
    console.log(res.join('\n'));
    try { chrome && chrome.kill(); } catch {}
    for (const k of kids) try { k.kill(); } catch {}
    await sleep(800);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
    console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'no page errors');
    process.exit(0);
  }
})();
