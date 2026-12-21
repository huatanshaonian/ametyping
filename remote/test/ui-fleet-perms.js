'use strict';
// UI check & screenshots: 设备与算力 › Agent 与 Harness (Fleet) › 统一权限策略 (Permission Mode).
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const cp = require('child_process');

const R = path.resolve(__dirname, '..');
const WebSocket = require(path.join(R, 'node_modules', 'ws'));
const auth = require(path.join(R, 'server', 'auth'));
const { applyPermissionsPolicy, readLocalCodexExtraPolicy, inspectLocalPermissions, buildTemplateFromLocal } = require(path.join(R, 'agent', 'permissions-sync'));

const OUT = path.join(__dirname, 'out', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-uifleetperm-'));
const CFG = path.join(T, 'srv', 'config.json');
fs.mkdirSync(path.dirname(CFG), { recursive: true });
const AGENT_HOME = path.join(T, 'remote3080-home');
fs.mkdirSync(path.join(AGENT_HOME, '.claude'), { recursive: true });
fs.mkdirSync(path.join(AGENT_HOME, '.codex'), { recursive: true });
fs.mkdirSync(path.join(AGENT_HOME, '.gemini', 'antigravity-cli'), { recursive: true });
fs.mkdirSync(path.join(AGENT_HOME, '.kiro', 'settings'), { recursive: true });
fs.writeFileSync(path.join(AGENT_HOME, '.claude', 'settings.json'), JSON.stringify({
  env: { ANTHROPIC_BASE_URL: 'https://magapi.example' },
  permissions: { allow: ['Read(//d/feko/**)'] },
}, null, 2));
fs.writeFileSync(path.join(AGENT_HOME, '.codex', 'config.toml'), [
  'model = "gpt-5"',
  'approval_policy = "untrusted"',
  '[auto_review]',
  `extra_policy = ${JSON.stringify('## Codex integration and precedence\nGeneral rule\n\n## Environment and task scope\nC:/Users/huatan/private\n\n## Source allow exceptions\nAllow git diff')}`,
  '',
].join('\n'));
fs.writeFileSync(path.join(AGENT_HOME, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({
  agentMode: 'default',
  trustedWorkspaces: ['C:\\Users\\huatan'],
}, null, 2));
fs.writeFileSync(path.join(AGENT_HOME, '.kiro', 'settings', 'permissions.yaml'), 'rules:\n  - capability: fs_read\n    match:\n      - "D:/feko/**"\n    effect: allow\n');

const PORT = 18859;
const CDP = 9359;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => {
  c ? pass++ : fail++;
  console.log(`${c ? 'PASS' : 'FAIL'} ${n}${c ? '' : ' ' + (typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 500)}`);
};

const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
const node = (args, extra = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...extra } }).toString();
node([path.join(R, 'server', 'setup.js'), 'init'], { AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' });
const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
cfg.web.port = PORT;
cfg.control = true;
fs.writeFileSync(CFG, JSON.stringify(cfg));
const tok = node([path.join(R, 'server', 'setup.js'), 'add-agent', 'remote3080'])
  .split('\n').map((s) => s.trim()).find((s) => /^[A-Za-z0-9_-]{30,}$/.test(s));

const post = (p, body, headers = {}) => new Promise((resolve) => {
  const b = JSON.stringify(body);
  const r = http.request({
    host: '127.0.0.1', port: PORT, path: p, method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b), ...headers },
  }, (res) => {
    let s = ''; res.on('data', (c) => s += c); res.on('end', () => resolve({ status: res.statusCode, h: res.headers, body: s }));
  });
  r.on('error', () => resolve({ status: 0 }));
  r.end(b);
});
const getJSON = (url, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request(url, { method }, (res) => {
    let b = ''; res.on('data', (c) => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  });
  r.on('error', reject); r.end();
});

(async () => {
  const errors = [];
  const kids = [];
  let chrome = null;
  let agentWs = null;
  try {
    kids.push(cp.spawn(process.execPath, [path.join(R, 'server', 'server.js')], { env, stdio: 'ignore' }));
    for (let i = 0; i < 60; i++) {
      await sleep(400);
      if (await new Promise((r) => http.get(`http://127.0.0.1:${PORT}/`, (res) => { res.resume(); r(true); }).on('error', () => r(false)))) break;
    }

    // Connect a simulated remote3080 agent executing the real applyPermissionsPolicy against AGENT_HOME
    agentWs = new WebSocket(`ws://127.0.0.1:${PORT}/agent`, { headers: { Authorization: 'Bearer ' + tok } });
    await new Promise((resolve, reject) => { agentWs.once('open', resolve); agentWs.once('error', reject); });
    agentWs.on('message', (raw) => {
      let d; try { d = JSON.parse(raw); } catch { return; }
      if (d.t === 'fleet-sync-permissions') {
        const res = applyPermissionsPolicy({ policy: d.policy, home: AGENT_HOME, env: {}, platform: 'win32', dryRun: d.dryRun === true, targets: d.targets, machineNotes: d.machineNotes, trustedDirs: d.trustedDirs });
        agentWs.send(JSON.stringify({ t: 'fleet-sync-permissions-result', rid: d.rid, ...res }));
      } else if (d.t === 'fleet-export-review-policy') {
        const res = readLocalCodexExtraPolicy({ home: AGENT_HOME, env: {} });
        agentWs.send(JSON.stringify({ t: 'fleet-export-review-policy-result', rid: d.rid, ...res }));
      } else if (d.t === 'fleet-inspect-permissions') {
        const res = inspectLocalPermissions({ policy: d.policy, home: AGENT_HOME, env: {}, platform: 'win32', machineNotes: d.machineNotes, trustedDirs: d.trustedDirs });
        agentWs.send(JSON.stringify({ t: 'fleet-inspect-permissions-result', rid: d.rid, ...res }));
      } else if (d.t === 'fleet-import-template') {
        const res = buildTemplateFromLocal({ home: AGENT_HOME, env: {}, platform: 'win32' });
        agentWs.send(JSON.stringify({ t: 'fleet-import-template-result', rid: d.rid, ...res }));
      } else if (d.t === 'fleet-sync-hooks') {
        agentWs.send(JSON.stringify({ t: 'fleet-sync-hooks-result', rid: d.rid, ok: true, hooks: [] }));
      }
    });
    agentWs.send(JSON.stringify({
      t: 'hello', name: 'remote3080', control: true, files: true,
    }));
    agentWs.send(JSON.stringify({
      t: 'fleet-version',
      mode: 'git',
      commit: 'a'.repeat(40),
      branch: 'main',
      auto: true,
      control: true,
      platform: 'win32',
      harnesses: [
        { id: 'claude', label: 'Claude Code', installed: true, version: '2.1.0', method: 'npm' },
        { id: 'codex', label: 'Codex', installed: true, version: '0.177.1', method: 'npm' },
        { id: 'agy', label: 'Antigravity', installed: true, version: '1.5.26', method: 'self' },
      ],
      hooks: [
        { id: 'claude', label: 'Claude Code', present: true, installed: true },
        { id: 'codex', label: 'Codex', present: true, installed: true },
      ],
    }));
    await sleep(500);

    const login = await post('/api/login', {
      user: 'u',
      password: 'pw-123456789012',
      code: auth.totpAt(JSON.parse(fs.readFileSync(CFG, 'utf8')).totpSecret, Math.floor(Date.now() / 30000)),
    }, { Origin: `http://127.0.0.1:${PORT}` });
    const [cname, cval] = String(login.h['set-cookie'] || '').split(';')[0].split('=');
    ok('login succeeds', login.status === 200 && !!cval, login.status);

    chrome = cp.spawn(process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
      '--headless=new', '--disable-gpu', `--remote-debugging-port=${CDP}`,
      `--user-data-dir=${path.join(T, 'chrome')}`, '--no-first-run', '--no-proxy-server', 'about:blank',
    ], { stdio: 'ignore' });
    await sleep(2000);
    const tab = await getJSON(`http://127.0.0.1:${CDP}/json/new?about:blank`, 'PUT');
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((r) => ws.on('open', r));
    let id = 0;
    const pending = new Map();
    ws.on('message', (m) => {
      const o = JSON.parse(m);
      if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); }
      if (o.method === 'Runtime.exceptionThrown') errors.push('exception: ' + String(o.params.exceptionDetails.text).slice(0, 300));
      if (o.method === 'Runtime.consoleAPICalled' && o.params.type === 'error') errors.push('console: ' + o.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
      if (o.method === 'Log.entryAdded' && o.params.entry.level === 'error') errors.push('log: ' + o.params.entry.text.slice(0, 300));
    });
    const call = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expr) => (await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
    const shot = async (name) => {
      const r = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64'));
    };

    await call('Runtime.enable');
    await call('Log.enable');
    await call('Page.enable');
    await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3000);

    await evalJs("document.querySelector('.dicon[data-id=infra]').dispatchEvent(new MouseEvent('dblclick', {bubbles:true}))");
    await sleep(1200);
    await evalJs("document.querySelector('.infra-hub .skp-tab[data-tab=fleet]').click()");
    await sleep(1200);

    const cardOk = await evalJs("!!document.querySelector('.fleet-perm') && document.body.innerText.includes('权限中心模板（Permission Mode）') && document.body.innerText.includes('所有电脑：同步权限策略') && document.body.innerText.includes('导入为中心模板')");
    ok('permission policy card and bulk sync button rendered', cardOk);
    await shot('fleet-perms-00-table.png');

    // Open read-only plaintext permission inspector from table row button
    await evalJs("[...document.querySelectorAll('tr[data-machine=remote3080] button')].find(b => b.textContent === '查看权限').click()");
    await sleep(1000);
    const inspMeta = await evalJs("(() => { const m = document.querySelector('.fleet-perm-modal'); const rb = m ? [...m.querySelectorAll('.fleet-pinsp-ctrl button')].find(b => b.textContent === '刷新') : null; const mr = m && m.getBoundingClientRect(); const rr = rb && rb.getBoundingClientRect(); return { w: mr ? Math.round(mr.width) : 0, btnFits: !!(mr && rr && rr.right <= mr.right && rr.width >= 40), txt: m ? m.innerText : '' }; })()");
    ok('inspector modal is wide, toolbar fits, and shows sanitized plaintext without env/keys',
      inspMeta.w >= 700 && inspMeta.btnFits && inspMeta.txt.includes('只读脱敏视图') && inspMeta.txt.includes('Read(//d/feko/**)') && inspMeta.txt.includes('approval_policy = "untrusted"') && !inspMeta.txt.includes('magapi.example'),
      inspMeta);
    await shot('fleet-perms-06-inspector.png');
    await evalJs("(() => { const b = document.querySelector('.fleet-pinsp-body'); if (b) b.scrollTop = b.scrollHeight; })()");
    await sleep(250);
    await shot('fleet-perms-07-inspector-bottom.png');
    // Import central template draft directly from the inspector modal button (read-only, unsaved)
    await evalJs("[...document.querySelectorAll('.fleet-perm-modal .dlga button')].find(b => b.textContent === '以此机导入为中心模板').click()");
    await sleep(900);
    const impOk = await evalJs("(() => { const box = document.querySelector('.fleet-perm-import'); return !!box && !box.hidden && box.innerText.includes('已从 remote3080') && box.innerText.includes('已剥离本机路径') && document.body.innerText.includes('未保存草稿（来自 remote3080）'); })()");
    ok('import from inspector populates unsaved draft report without touching disk', impOk);
    await evalJs("document.querySelector('.fleet-perm').scrollIntoView({block:'start'})");
    await sleep(300);
    await shot('fleet-perms-08-imported.png');

    // Open per-machine config section and verify trustedDirs + notes + clean button rendered
    await evalJs("(() => { const d = document.querySelector('.fleet-perm-mn'); d.open = true; const tas = d.querySelectorAll('textarea'); tas[0].value = 'D:/\\nC:/Users/huatan'; tas[1].value = 'D: is the workspace drive'; d.scrollIntoView({block:'center'}); })()");
    await sleep(250);
    const mnUiOk = await evalJs("document.body.innerText.includes('去除特异性文字') && document.body.innerText.includes('保存该机专属配置') && document.body.innerText.includes('跳过 Kiro')");
    ok('per-machine trustedDirs/notes editor and clean specifics button rendered', mnUiOk);
    await shot('fleet-perms-09-machine-notes.png');
    await evalJs("document.querySelector('.fleet-perm-mn').open = false");

    // Verify switching imported draft mode back to auto propagates through preview & sync
    await evalJs("(() => { const s = [...document.querySelectorAll('.fleet-perm-top select')][0]; s.value = 'auto'; s.dispatchEvent(new Event('change')); })()");
    await sleep(200);
    await sleep(300);
    await shot('fleet-perms-01-collapsed.png');

    // Expand 5 harness rules editor & test 提取去路径规则
    await evalJs("document.querySelector('.fleet-perm-details').open = true; document.querySelector('.fleet-perm').scrollIntoView({block:'start'})");
    await sleep(350);
    await evalJs("[...document.querySelectorAll('.fleet-perm button')].find(b => b.textContent === '提取去路径规则').click()");
    await sleep(800);
    const extractedOk = await evalJs("(() => { const v = document.querySelector('.fleet-perm-details textarea[placeholder*=\"extra_policy\"]')?.value || ''; return v.includes('Allow git diff') && !v.includes('C:/Users/huatan/private'); })()");
    ok('extract button strips local env section into extra_policy box', extractedOk);
    await shot('fleet-perms-02-expanded.png');

    // Click 预览所有电脑改动 -> shows would-change for remote3080 without touching disk
    await evalJs("[...document.querySelectorAll('.fleet-perm-acts button')].find(b => b.textContent === '预览所有电脑改动').click()");
    await sleep(1000);
    const previewTxt = await evalJs("document.querySelector('.fleet-perm-res')?.innerText || ''");
    ok('preview displays would-change diff', /将改动/.test(previewTxt) && /remote3080/.test(previewTxt), previewTxt);
    ok('preview leaves AGENT_HOME codex untouched', fs.readFileSync(path.join(AGENT_HOME, '.codex', 'config.toml'), 'utf8').includes('approval_policy = "untrusted"'));
    await evalJs("document.querySelector('.fleet-perm-res').scrollIntoView({block:'end'})");
    await sleep(300);
    await shot('fleet-perms-03-preview.png');

    // Click 立即同步到所有电脑 -> confirm -> executes real applyPermissionsPolicy on AGENT_HOME
    await evalJs("document.querySelector('.fleet-perm-details').open = false; [...document.querySelectorAll('.fleet-perm-acts button')].find(b => b.textContent === '立即同步到所有电脑').click()");
    await sleep(500);
    const dlgBtn = await evalJs("(() => { const d = [...document.querySelectorAll('.dlgbox')].reverse().find(x => x.textContent.includes('同步权限策略')); return !!d; })()");
    ok('confirm dialog shown before syncing all', dlgBtn);
    await evalJs("(() => { const d = [...document.querySelectorAll('.dlgbox')].reverse().find(x => x.textContent.includes('同步权限策略')); const b = [...d.querySelectorAll('.dlga button')].find(x => x.textContent === '同步'); b && b.click(); })()");
    await sleep(1200);
    const syncedTxt = await evalJs("document.querySelector('.fleet-perm-res')?.innerText || ''");
    ok('sync writes AGENT_HOME and renders updated badges', /已更新/.test(syncedTxt) && fs.readFileSync(path.join(AGENT_HOME, '.codex', 'config.toml'), 'utf8').includes('approval_policy = "on-request"'), syncedTxt);
    await evalJs("document.querySelector('.fleet-perm').scrollIntoView({block:'start'})");
    await sleep(300);
    await shot('fleet-perms-04-synced.png');

    ok('table row shows last permission sync status', await evalJs("/权限：已同步/.test(document.querySelector('tr[data-machine=remote3080]')?.innerText || '')"));
    await evalJs("document.querySelector('.fleet').scrollTop = 0; document.querySelector('.fleet').parentElement.scrollTop = 0");
    await sleep(300);
    await shot('fleet-perms-05-table-synced.png');
    ok('zero JS/console/network errors', errors.length === 0, errors);
    ws.close();
  } finally {
    try { agentWs && agentWs.close(); } catch {}
    try { chrome && chrome.kill(); } catch {}
    for (const k of kids) { try { k.kill(); } catch {} }
    await sleep(500);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
    console.log(`\nDONE: pass=${pass} fail=${fail}`);
    process.exit(fail ? 1 : 0);
  }
})();
