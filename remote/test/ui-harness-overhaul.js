// UI check & visual verification for Phase 3 multi-harness dashboard overhaul:
// Covers Claude Code, Codex daemon (codex-api), OpenCode (plugin API + form card), and Antigravity (agy),
// verifying capability-driven controls, stop button, protocol model/agent pickers, command output cards,
// slash channel badges, harness/status filters, pending-approval jump bar, and narrow mobile layout.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), cp = require('child_process');
const R = path.resolve(__dirname, '..');
const WebSocket = require(R + '/node_modules/ws');
const auth = require(R + '/server/auth');
const OUT = process.env.AME_HO_OUT || path.join(__dirname, 'out', 'shots-ho');
fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-uiho-'));
const HOME = path.join(T, 'home');
const PROJ = path.join(HOME, '.claude', 'projects', '-demo');
fs.mkdirSync(PROJ, { recursive: true });
fs.mkdirSync(path.join(HOME, '.ametyping'));
const CFG = path.join(T, 'srv', 'config.json');
fs.mkdirSync(path.dirname(CFG));
const PORT = 18852, PET = 18853, CDP = 9356;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = Date.now();
const J = (o) => JSON.stringify(o) + '\n';

const SID_CLA = '11111111-1111-4111-8111-111111111111';
const SID_CDX = 'codex:22222222-2222-4222-8222-222222222222';
const SID_OC = 'opencode:ses_ocdemo0001';
const SID_AGY = 'agy:33333333-3333-4333-8333-333333333333';

fs.writeFileSync(path.join(PROJ, SID_CLA + '.jsonl'),
  J({ type: 'permission-mode', permissionMode: 'acceptEdits', sessionId: SID_CLA }) +
  J({ type: 'user', uuid: 'u1', cwd: '/demo', timestamp: new Date(now - 60e3).toISOString(), message: { role: 'user', content: '帮我检查构建脚本' } }) +
  J({ type: 'assistant', uuid: 'a1', cwd: '/demo', timestamp: new Date(now - 40e3).toISOString(), message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '正在检查构建脚本。' }] } }));

const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
const node = (args, extra = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...extra } }).toString();
node([R + '/server/setup.js', 'init'], { AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' });
const cfg = JSON.parse(fs.readFileSync(CFG)); cfg.web.port = PORT; fs.writeFileSync(CFG, JSON.stringify(cfg));
const tok = node([R + '/server/setup.js', 'add-agent', 'ws1']).split('\n').map((s) => s.trim()).find((s) => /^[A-Za-z0-9_-]{30,}$/.test(s));
const ACFG = path.join(T, 'agent.json');
fs.writeFileSync(ACFG, JSON.stringify({ server: `ws://127.0.0.1:${PORT}/agent`, token: tok, name: 'ws1', control: true, petPort: PET, scanMs: 400 }));
const petToken = 'x'.repeat(64);
fs.writeFileSync(path.join(HOME, '.ametyping', `control-token-${PET}`), petToken);

const sent = [], keys = [];
let ocPerms = [{
  id: 'perm_oc_form_1',
  provider: 'opencode',
  tool: 'AskUserQuestion',
  ask: true,
  cwd: 'D:/ametyping',
  input: JSON.stringify({
    formID: 'frm_1',
    title: '部署目标',
    questions: [{
      header: '部署确认',
      question: '选择要执行的测试范围',
      multiSelect: false,
      options: [
        { label: '核心单测', description: '约 15 秒' },
        { label: '全量回归', description: '约 2 分钟' },
      ],
    }],
  }),
}];

http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c); req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.headers['x-ame-control'] !== petToken) { res.statusCode = 403; return res.end('{}'); }
    const d = b ? JSON.parse(b) : {};
    if (req.url === '/control/state') {
      return res.end(JSON.stringify({
        control: true,
        sessions: [
          {
            id: SID_CDX, label: 'Codex 后台重构', project: 'ametyping', provider: 'codex',
            state: 'thinking', via: 'codex-api', model: 'gpt-6-codex-high', t0: now - 90e3, last: now,
            lines: [{ text: '正在分析 RPC 协议 schema…', t: now, type: 'thinking' }], perms: [],
          },
          {
            id: SID_OC, label: 'OpenCode 插件联调', project: 'ametyping', provider: 'opencode',
            state: 'thinking', via: 'terminal', model: { providerID: 'magpie', id: 'opus-main' }, t0: now - 60e3, last: now - 500,
            lines: [{ text: '等待你回答表单问题', t: now - 500, type: 'waiting' }], perms: ocPerms,
          },
          {
            id: SID_CLA, label: 'Claude 构建排查', project: 'demo', provider: 'claude',
            state: 'waiting', via: 'terminal', model: 'claude-opus-5-5', t0: now - 120e3, last: now - 1000,
            lines: [{ text: '需要确认：Bash', t: now - 1000, type: 'waiting' }],
            perms: [{ id: 'perm_cla_1', provider: 'claude', tool: 'Bash', cwd: '/demo', input: JSON.stringify({ command: 'npm test' }) }],
          },
          {
            id: SID_AGY, label: 'Antigravity 架构调研', project: 'ametyping', provider: 'agy',
            state: 'idle', via: 'terminal', model: 'gemini-4-neon-high', t0: now - 180e3, last: now - 2000,
            lines: [{ text: '调研完成', t: now - 2000, type: 'idle' }], perms: [],
          },
        ],
      }));
    }
    if (req.url === '/control/send') {
      sent.push({ id: d.id, text: d.text });
      if (d.text === '/model') {
        return res.end(JSON.stringify({
          ok: true,
          msg: '共 3 个可用模型，当前：gpt-6-codex high',
          output: '当前模型：gpt-6-codex high',
          picker: {
            kind: 'model',
            title: '切换 Codex 模型',
            current: 'gpt-6-codex',
            effort: 'high',
            cmdPrefix: '/model',
            items: [
              { id: 'gpt-6-codex', name: 'GPT-6 Codex', desc: '主力编程模型', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
              { id: 'gpt-6-mini', name: 'GPT-6 Mini', desc: '快速轻量模型', efforts: ['low', 'medium', 'high'] },
              { id: 'o4-pro', name: 'O4 Pro', desc: '深度推理模型', efforts: ['medium', 'high'] },
            ],
          },
        }));
      }
      if (d.text === '/usage') {
        return res.end(JSON.stringify({
          ok: true,
          msg: '已读取 Codex 用量与额度',
          output: '【额度窗口】\n- codex：主窗口 · 已用 28% · 重置 2026/12/24 05:00:00 | 长窗口 · 已用 14%\n\n【当前会话用量】\ntotalTokens: 34820 · cachedInputTokens: 21400',
        }));
      }
      return res.end(JSON.stringify({ ok: true, msg: '已执行：' + d.text }));
    }
    if (req.url === '/control/key') {
      keys.push({ id: d.id, key: d.key });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.url === '/control/decide') {
      ocPerms = ocPerms.filter((p) => p.id !== d.id);
      return res.end(JSON.stringify({ ok: true }));
    }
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

(async () => {
  const errors = [], res = [];
  const chk = (n, c, x) => res.push((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' ' + JSON.stringify(x)));
  let chrome;
  try {
    spawn([R + '/server/server.js'], { AME_FLUSH_MS: '300' }); await sleep(2800);
    spawn([R + '/agent/agent.js'], { USERPROFILE: HOME, HOME, AME_AGENT_CONFIG: ACFG }); await sleep(2800);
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
      if (o.method === 'Runtime.exceptionThrown') errors.push('exception: ' + JSON.stringify(o.params.exceptionDetails).slice(0, 400));
      if (o.method === 'Log.entryAdded' && o.params.entry.level === 'error') errors.push('log: ' + o.params.entry.text.slice(0, 300));
    });
    const call = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expr) => (await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
    const shot = async (name) => { const r = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64')); };

    await call('Runtime.enable'); await call('Log.enable'); await call('Page.enable'); await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3200);

    // 1. Check harness filter chips & pending-approval jump bar
    const initUi = await evalJs(`(() => ({
      cards: document.querySelectorAll('.dash .card').length,
      permJump: document.querySelector('.dash .perm-jump:not([hidden])')?.textContent || '',
      provChips: [...document.querySelectorAll('.dash .lprovs .rchip')].map(b => b.textContent),
      protoTags: [...document.querySelectorAll('.dash .vtag.proto')].length
    }))()`);
    chk('4 sessions listed with pending jump banner, harness chips, and proto badges',
      initUi.cards === 4 && initUi.permJump.includes('待确认 2 项') && initUi.provChips.includes('Codex') && initUi.protoTags === 2, initUi);

    // 2. Select Codex daemon session -> check capability-driven controls & open /model picker
    await evalJs(`(() => { const c = [...document.querySelectorAll('.dash .card')].find(x => x.textContent.includes('Codex 后台重构')); c && c.click(); })()`);
    await sleep(600);
    const cdxControls = await evalJs(`(() => ({
      stopShown: !document.querySelector('.dash .stopbtn').hidden,
      modelShown: !document.querySelector('.dash .compose .pbtn').hidden,
      kbdHidden: document.querySelector('.dash .compose .kbd').hidden,
      viaChip: document.querySelector('.dash .vchip.proto')?.textContent || ''
    }))()`);
    chk('Codex daemon hides unused keyboard toggle, shows Stop + Model buttons + 协议直连 chip',
      cdxControls.stopShown && cdxControls.modelShown && cdxControls.kbdHidden && cdxControls.viaChip === '协议直连', cdxControls);

    await evalJs(`document.querySelector('.dash .compose .pbtn').click()`);
    await sleep(900);
    const pickerState = await evalJs(`(() => ({
      open: !document.querySelector('.dash .proto-picker').hidden,
      rows: document.querySelectorAll('.dash .proto-picker .pp-row').length,
      efforts: document.querySelectorAll('.dash .proto-picker .pp-efforts .rchip').length
    }))()`);
    chk('Codex /model opens protocol picker with effort pills', pickerState.open && pickerState.rows === 3 && pickerState.efforts >= 7, pickerState);
    await shot('ho1-codex-picker.png');

    // Click an effort pill to switch model via protocol
    await evalJs(`document.querySelector('.dash .proto-picker .pp-efforts .rchip').click()`);
    await sleep(800);
    chk('Clicking model effort pill sends /model <id> <effort> and closes picker',
      sent.some((x) => x.text === '/model gpt-6-codex low') && await evalJs(`document.querySelector('.dash .proto-picker').hidden`), sent);

    // 3. Test /usage structured command output card + Codex slash badges
    await evalJs(`(() => { const s = document.querySelector('.dash .say'); s.value = '/usage'; s.dispatchEvent(new Event('input')); document.querySelector('.dash .compose').requestSubmit(); })()`);
    await sleep(900);
    await shot('ho2a-codex-cmdout.png');
    await evalJs(`(() => { const s = document.querySelector('.dash .say'); s.focus(); s.value = '/m'; s.dispatchEvent(new Event('input')); })()`);
    await sleep(400);
    const cmdOutState = await evalJs(`(() => ({
      cmdOpen: !document.querySelector('.dash .cmdout').hidden,
      cmdText: document.querySelector('.dash .cmdout .co-body')?.textContent || '',
      slashBadges: [...document.querySelectorAll('.dash .slash:not([hidden]) .sl i')].map(i => i.textContent)
    }))()`);
    chk('Codex /usage renders structured cmdout card and slash suggestions show 直连/菜单 tags',
      cmdOutState.cmdOpen && cmdOutState.cmdText.includes('已用 28%') && cmdOutState.slashBadges.includes('直连'), cmdOutState);
    await shot('ho2b-codex-slash.png');

    // 4. Click Stop button on Codex daemon -> sends /interrupt
    await evalJs(`document.querySelector('.dash .stopbtn').click()`);
    await sleep(600);
    chk('Stop button on Codex daemon sends /interrupt', sent.some((x) => x.text === '/interrupt'), sent);

    // 5. Select OpenCode session -> check OpenCode AskUserQuestion form card + protocol controls
    await evalJs(`(() => { const c = [...document.querySelectorAll('.dash .card')].find(x => x.textContent.includes('OpenCode 插件联调')); c && c.click(); })()`);
    await sleep(700);
    const ocUi = await evalJs(`(() => ({
      askTitle: document.querySelector('.dash .perm.ask .pt')?.textContent || '',
      modeTxt: document.querySelector('.dash .compose .mode')?.textContent || '',
      stopShown: !document.querySelector('.dash .stopbtn').hidden,
      kbdHidden: document.querySelector('.dash .compose .kbd').hidden,
      btns: [...document.querySelectorAll('.dash .compose .pbtn:not([hidden])')].map(b => b.textContent)
    }))()`);
    chk('OpenCode renders form Ask card, Agent button, Model/View/Bg/Stop buttons, no ⌨',
      ocUi.askTitle.includes('OpenCode 在问你') && ocUi.modeTxt === 'Agent' && ocUi.stopShown && ocUi.kbdHidden && ocUi.btns.includes('视图') && ocUi.btns.includes('转后台'), ocUi);
    await shot('ho3-opencode-form.png');

    // 6. Test Harness filter (click Codex chip)
    await evalJs(`(() => { const b = [...document.querySelectorAll('.dash .lprovs .rchip')].find(x => x.textContent === 'Codex'); b && b.click(); })()`);
    await sleep(300);
    const filtCount = await evalJs(`document.querySelectorAll('.dash .card').length`);
    chk('Harness filter chip filters list to Codex only', filtCount === 1, filtCount);
    await evalJs(`(() => { const b = [...document.querySelectorAll('.dash .lprovs .rchip')].find(x => x.textContent === 'Codex'); b && b.click(); })()`);
    await sleep(300);

    // 7. Narrow mobile layout check (390x844)
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(500);
    await shot('ho4-mobile-narrow.png');
  } catch (e) { errors.push('script: ' + e.stack); }
  finally {
    console.log(res.join('\n'));
    try { chrome && chrome.kill(); } catch {}
    for (const k of kids) try { k.kill(); } catch {}
    await sleep(800);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
    console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'no page errors');
    process.exit(errors.length || res.some((l) => l.startsWith('FAIL ')) ? 1 : 0);
  }
})();
