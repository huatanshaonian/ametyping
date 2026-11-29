// UI check (Memory V2: L0/L1/L2 tiers, 64KB budget bar, suspect warning, and MCP windose-memory mapping)
// Headless Chrome over CDP against the real server, with CDP Fetch interception for /api/knowledge and /api/mcp.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), cp = require('child_process');
const R = path.resolve(__dirname, '..');
const WebSocket = require(R + '/node_modules/ws');
const auth = require(R + '/server/auth');
const OUT = path.join(__dirname, 'out', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-uimemv2-'));
const CFG = path.join(T, 'srv', 'config.json');
fs.mkdirSync(path.join(T, 'srv', 'data'), { recursive: true });
const PORT = 18869, CDP = 9374;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
cp.execFileSync(process.execPath, [R + '/server/setup.js', 'init'], { env: { ...env, AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' } });
const cfg = JSON.parse(fs.readFileSync(CFG));
cfg.web.port = PORT;
fs.writeFileSync(CFG, JSON.stringify(cfg));

function login() {
  return new Promise((resolve) => {
    const body = JSON.stringify({ user: 'u', password: 'pw-123456789012', code: auth.totpAt(JSON.parse(fs.readFileSync(CFG)).totpSecret, Math.floor(Date.now() / 30000)) });
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/api/login', method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${PORT}`, 'Content-Length': Buffer.byteLength(body) }
    }, (res) => { res.resume(); resolve(String(res.headers['set-cookie'] || '').split(';')[0].split('=')); });
    req.end(body);
  });
}
const getJSON = (url, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request(url, { method }, (res) => {
    let b = ''; res.on('data', (c) => b += c);
    res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  });
  r.on('error', reject); r.end();
});
const portUp = () => new Promise((r) => http.get(`http://127.0.0.1:${PORT}/login`, (res) => { res.resume(); r(true); }).on('error', () => r(false)));

// Build ~40 KB of L0 memories so the 64KB budget bar enters the >36KB orange warning zone
const padLine = '电磁求解器与 Windose 协同规范：所有算例结果存为 npz，严禁遍历按需同步目录。';
const makeSizeBody = (prefix, targetBytes) => {
  let s = prefix + '\n';
  while (Buffer.byteLength(s, 'utf8') < targetBytes) s += padLine + '\n';
  return s;
};

const mockState = {
  memories: [
    {
      id: 'mem-l0-global-1', scope: 'global', owner: '', tier: 'rule',
      name: '共享全局 · 核心研发铁律',
      body: makeSizeBody('1. 科研代码改动先征得同意；2. 算例数据全量保存为 npz；3. 视觉改动必须真实渲染截图审阅。', 24 * 1024),
      enabled: 1, revision: 4, source: 'manual', suspect: 0, suspect_reason: '', suspect_at: 0
    },
    {
      id: 'mem-l0-project-1', scope: 'project', owner: 'cem-po', tier: 'rule',
      name: 'CEM_PO · 物理光学积分器规范',
      body: makeSizeBody('AnalyticRibbonIntegrator 仅适用于双三次多项式曲面，非多项式曲面（如球体）回退到 Gauss-Ribbon。', 15 * 1024),
      enabled: 1, revision: 2, source: 'memory-review:rev-01', suspect: 1,
      suspect_reason: '检测到近期提交修改了 AnalyticRibbonIntegrator 阴影边界判定，建议核查本条描述是否仍准确',
      suspect_at: Date.now() - 3600 * 1000
    },
    {
      id: 'mem-l1-brief-1', scope: 'machine', owner: 'dell97', tier: 'brief',
      name: 'dell97 · 当前算力与队列态势',
      body: 'dell97 当前通过 systemd 运行完整 agent，GPU 空闲可用于 CuPy MoM 算例验证。',
      enabled: 1, revision: 1, source: 'manual', suspect: 0, suspect_reason: '', suspect_at: 0
    },
    {
      id: 'mem-l2-wiki-1', scope: 'global', owner: '', tier: 'wiki',
      name: '历史迁移备忘 · 2026-10 网关切换记录',
      body: 'DeepSeek 与 Kiro 独立入口已归档至 backups/，现统一经由中枢反向代理接入。此条为长记忆百科，按需检索不占 64KB 静态预算。',
      enabled: 1, revision: 3, source: 'manual', suspect: 0, suspect_reason: '', suspect_at: 0
    }
  ],
  projects: [{ id: 'cem-po', name: 'CEM_PO 物理光学', mesh: 'proj_cem', paths: [] }],
  machines: [{ name: 'huatanshaonian', online: true, archive: true, memory: true }, { name: 'dell97', online: true, archive: true, memory: true }],
  deployments: [{ machine: 'huatanshaonian', target: 'global', status: 'applied', detail: '' }],
  observed: [],
  pendingReviews: 0,
  pendingSources: 0,
  stats: { versions: 12, bytes: 18 * 1048576 }
};

const mockMcp = {
  servers: [
    { name: 'ame-mesh', title: 'AmeMesh 协同', enabled: true, what: '跨机任务协同与黑板通信', limits: '仅限在线节点', tools: ['mesh_status', 'mesh_board_post'] },
    { name: 'windose-literature', title: '文献检索', enabled: true, what: '本地学术文献检索与原文阅读', limits: '只读索引', tools: ['search_library'] },
    { name: 'windose-research', title: '档案检索', enabled: true, what: '项目工作项与实验证据检索', limits: '仅限已授权项目', tools: ['list_projects'] },
    { name: 'windose-hpc', title: '超算调度', enabled: true, what: 'Mini-Slurm 作业提交与状态查询', limits: '需网关在线', tools: ['hpc_status', 'hpc_submit'] },
    { name: 'windose-memory', title: '统一记忆服务', enabled: true, what: 'L0/L1/L2 分层记忆检索与 suspect 标记', limits: 'L0 静态预算 64KB', tools: ['memory_search', 'memory_get', 'memory_flag'] }
  ],
  machines: [
    {
      name: 'huatanshaonian', online: true,
      status: {
        forward: true, auto: true, at: Date.now() - 5000,
        clients: [
          { label: 'Claude Code', present: true, servers: ['ame-mesh', 'windose-literature', 'windose-research', 'windose-hpc', 'windose-memory'] },
          { label: 'Antigravity', present: true, servers: ['ame-mesh', 'windose-memory'] }
        ]
      }
    }
  ]
};

(async () => {
  const errors = [], res = [];
  const chk = (n, c, x = '') => res.push((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' ' + JSON.stringify(x)));
  let chrome, srv;
  try {
    srv = cp.spawn(process.execPath, [R + '/server/server.js'], { env, stdio: 'ignore' });
    for (let i = 0; i < 75 && !(await portUp()); i++) await sleep(200);
    const [cname, cval] = await login();
    chrome = cp.spawn(process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
      '--headless=new', '--disable-gpu', `--remote-debugging-port=${CDP}`,
      `--user-data-dir=${path.join(T, 'chrome')}`, '--no-first-run', '--no-proxy-server', 'about:blank'
    ], { stdio: 'ignore' });
    await sleep(2000);
    const tab = await getJSON(`http://127.0.0.1:${CDP}/json/new?about:blank`, 'PUT');
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((r) => ws.on('open', r));
    let id = 0; const pending = new Map();
    const call = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const fulfillJson = (requestId, obj) => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
      return call('Fetch.fulfillRequest', {
        requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }],
        body
      });
    };

    ws.on('message', async (m) => {
      const o = JSON.parse(m);
      if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); return; }
      if (o.method === 'Runtime.exceptionThrown') errors.push('exception: ' + JSON.stringify(o.params.exceptionDetails.exception?.description || o.params.exceptionDetails.text).slice(0, 300));
      if (o.method === 'Log.entryAdded' && o.params.entry.level === 'error') errors.push('log: ' + o.params.entry.text.slice(0, 300));
      if (o.method === 'Fetch.requestPaused') {
        const { requestId, request } = o.params;
        const u = new URL(request.url);
        const p = u.pathname;
        let body = {};
        if (request.postData) { try { body = JSON.parse(request.postData); } catch {} }
        if (p === '/api/knowledge') return fulfillJson(requestId, mockState);
        if (p === '/api/knowledge/unflag') {
          const item = mockState.memories.find((x) => x.id === body.id);
          if (item) { item.suspect = 0; item.suspect_reason = ''; item.suspect_at = 0; }
          return fulfillJson(requestId, { ok: true });
        }
        if (p === '/api/knowledge/tier') {
          const item = mockState.memories.find((x) => x.id === body.id);
          if (item && ['rule', 'brief', 'wiki'].includes(body.tier)) item.tier = body.tier;
          return fulfillJson(requestId, { ok: true });
        }
        if (p === '/api/knowledge/save') {
          const item = mockState.memories.find((x) => x.id === body.id);
          if (item) Object.assign(item, body, { revision: (item.revision || 1) + 1 });
          return fulfillJson(requestId, { ok: true });
        }
        if (p === '/api/mcp') return fulfillJson(requestId, mockMcp);
        return call('Fetch.continueRequest', { requestId });
      }
    });

    const evalJs = async (expr) => {
      const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      return r?.result?.result?.value;
    };
    const shot = async (name) => {
      const r = await call('Page.captureScreenshot', { format: 'png' });
      const fp = path.join(OUT, name);
      fs.writeFileSync(fp, Buffer.from(r.result.data, 'base64'));
      return fp;
    };
    const until = async (expr, ms = 5000) => {
      let v;
      for (let t = 0; t < ms; t += 100) { v = await evalJs(expr); if (v) return v; await sleep(100); }
      return v;
    };

    await call('Runtime.enable'); await call('Log.enable'); await call('Page.enable'); await call('Network.enable');
    await call('Fetch.enable', { patterns: [{ urlPattern: '*/api/knowledge*' }, { urlPattern: '*/api/mcp*' }] });
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3000);
    await evalJs("document.querySelectorAll('.win .tbtn.close').forEach(b => b.click())");
    await sleep(300);

    // 1. Open 记忆与存档 -> 统一记忆
    await evalJs("(async () => { const k = await import('/js/apps/knowledge.js'); k.open('memory'); })()");
    chk('knowledge window opens with budget bar & suspect banner', await until("!!document.querySelector('.knowledge-budget-bar') && !!document.querySelector('.knowledge-suspect-banner')"), 0);
    await sleep(300);

    // Maximize window slightly or ensure tall enough for clean screenshot
    await evalJs("(() => { const w = document.querySelector('.win[data-id=knowledge]'); if (w) { w.style.left = '20px'; w.style.top = '12px'; w.style.width = '1120px'; w.style.height = '820px'; } })()");
    await sleep(300);
    const shot1 = await shot('memory-v2-overview.png');

    // Verify 64KB budget bar state (>36KB warn)
    const budgetText = await evalJs("document.querySelector('.knowledge-budget-bar')?.textContent");
    const isWarn = await evalJs("document.querySelector('.knowledge-budget-bar')?.classList.contains('is-warn')");
    chk('budget bar shows >36KB warn state & global/project split', isWarn && budgetText.includes('39.') && budgetText.includes('全局') && budgetText.includes('项目'), budgetText);

    // Verify tier filter tabs & suspect filter
    await evalJs("document.querySelector('.knowledge-tier-tabs button[data-tier=suspect]').click()");
    await sleep(200);
    chk('suspect filter shows only 1 suspect card', await evalJs("document.querySelectorAll('.knowledge-fact').length === 1 && !!document.querySelector('.knowledge-fact.is-suspect')"), 0);

    // Verify tier badges & suspect actions
    chk('suspect card has 编辑修订 and 解除标记', await evalJs("(() => { const t = document.querySelector('.knowledge-fact.is-suspect')?.textContent || ''; return t.includes('编辑修订') && t.includes('解除标记') && t.includes('疑似过时'); })()"), 0);
    const shotSuspect = await shot('memory-v2-suspect.png');

    // Open editor from suspect card to verify tier dropdown
    await evalJs("[...document.querySelectorAll('.knowledge-fact.is-suspect button')].find(b => b.textContent === '编辑修订').click()");
    chk('editor shows tier select with L0/L1/L2 options', await until("(() => { const ed = document.querySelector('.knowledge-editor'); return ed && ed.textContent.includes('记忆层级') && ed.textContent.includes('L0 铁律') && ed.textContent.includes('L2 长记忆百科'); })()"), 0);
    await sleep(200);
    const shot2 = await shot('memory-v2-editor.png');

    // Cancel editor and test unflag
    await evalJs("[...document.querySelectorAll('.knowledge-editor button')].find(b => b.textContent === '取消').click()");
    await sleep(200);
    await evalJs("document.querySelector('.knowledge-tier-tabs button[data-tier=all]').click()");
    await sleep(200);
    await evalJs("document.querySelector('.knowledge-unflag-btn').click()");
    chk('unflag removes suspect banner', await until("!document.querySelector('.knowledge-suspect-banner')"), 0);

    // 2. Open 控制面板 -> MCP and check windose-memory mapping
    await evalJs("document.querySelectorAll('.win .tbtn.close').forEach(b => b.click())");
    await sleep(200);
    await evalJs("(async () => { const ctrl = await import('/js/apps/control.js'); ctrl.open('mcp'); })()");
    chk('control panel MCP opens with windose-memory mapped as 记忆', await until("(() => { const el = document.querySelector('.mcp'); return el && el.textContent.includes('windose-memory') && el.textContent.includes('✓记忆'); })()"), 0);
    await evalJs("(() => { const w = document.querySelector('.win[data-id=control]'); if (w) { w.style.left = '40px'; w.style.top = '20px'; w.style.width = '1060px'; w.style.height = '760px'; const wb = w.querySelector('.wbody'); if (wb) wb.scrollTop = 420; } })()");
    await sleep(300);
    const shot3 = await shot('mcp-panel-memory.png');

    console.log('SHOTS:', JSON.stringify([shot1, shotSuspect, shot2, shot3]));
    console.log(res.join('\n'));
    if (errors.length) console.log('ERRORS:\n' + errors.join('\n'));
    process.exitCode = (res.every((l) => l.startsWith('PASS')) && !errors.length) ? 0 : 1;
  } finally {
    try { chrome && chrome.kill(); } catch {}
    try { srv && srv.kill(); } catch {}
    await sleep(500);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
  }
})();
