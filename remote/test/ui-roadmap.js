// UI visual verification for Swimlane Roadmap (推进泳道图):
// Throwaway server + real /api/mesh/* calls + headless Chrome over CDP across Windose / Night / Win98 themes.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const cp = require('child_process');

const R = path.resolve(__dirname, '..');
const WebSocket = require(R + '/node_modules/ws');
const auth = require(R + '/server/auth');

const OUT = path.join(__dirname, 'out', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-ui-rm-'));
const CFG = path.join(T, 'srv', 'config.json');
fs.mkdirSync(path.dirname(CFG), { recursive: true });

const PORT = 18799;
const CDP = 9337;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
const nodeExec = (args, extra = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...extra } }).toString();

nodeExec([R + '/server/setup.js', 'init'], { AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' });
const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
cfg.web.port = PORT;
fs.writeFileSync(CFG, JSON.stringify(cfg));

const kids = [];
const spawnProc = (args, extra = {}) => {
  const p = cp.spawn(process.execPath, args, { env: { ...env, ...extra }, stdio: 'ignore' });
  kids.push(p);
  return p;
};

function apiPost(p, bodyObj, cookieStr = '') {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObj || {});
    const req = http.request({
      host: '127.0.0.1',
      port: PORT,
      path: p,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${PORT}`,
        'Content-Length': Buffer.byteLength(body),
        ...(cookieStr ? { Cookie: cookieStr } : {}),
      },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(b || '{}') });
        } catch (e) {
          resolve({ status: res.statusCode, headers: res.headers, data: { raw: b } });
        }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const getJSON = (url, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request(url, { method }, (res) => {
    let b = '';
    res.on('data', (c) => { b += c; });
    res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  });
  r.on('error', reject);
  r.end();
});

(async () => {
  const errors = [];
  let chrome = null;
  try {
    spawnProc([R + '/server/server.js'], { AME_FLUSH_MS: '300' });
    await sleep(3000);

    // Login
    const code = auth.totpAt(JSON.parse(fs.readFileSync(CFG, 'utf8')).totpSecret, Math.floor(Date.now() / 30000));
    const loginRes = await apiPost('/api/login', { user: 'u', password: 'pw-123456789012', code });
    const rawCookie = String(loginRes.headers['set-cookie'] || '').split(';')[0];
    const [cname, cval] = rawCookie.split('=');
    const cookie = `${cname}=${cval}`;

    // Seed realistic multi-track project via real HTTP endpoints
    const proj = (await apiPost('/api/mesh/project', { name: '隐身飞行器气动/电磁耦合优化' }, cookie)).data.project;
    const pid = proj.id;
    const nMaster = (await apiPost('/api/mesh/node', { projectId: pid, machine: 'huatanshaonian', sessionId: 'agy:m1', role: 'master', alias: '总控架构师' }, cookie)).data.node;
    const nMeshLead = (await apiPost('/api/mesh/node', { projectId: pid, machine: 'dell97', sessionId: 'cl:s1', role: 'worker', alias: '网格小队长' }, cookie)).data.node;
    const nGpuLead = (await apiPost('/api/mesh/node', { projectId: pid, machine: 'dell97', sessionId: 'cl:s2', role: 'worker', alias: '求解小队长' }, cookie)).data.node;
    const nVer = (await apiPost('/api/mesh/node', { projectId: pid, machine: 'dell211', sessionId: 'agy:v1', role: 'verifier', alias: '独立验收' }, cookie)).data.node;

    await apiPost('/api/mesh/track', { action: 'upsert', projectId: pid, trackId: 'sub-mesh', name: '网格前处理子项目', leadNodeId: nMeshLead.id, desc: '自适应加密与质量检验' }, cookie);
    await apiPost('/api/mesh/track', { action: 'upsert', projectId: pid, trackId: 'sub-solver', name: 'GPU 求解器子项目', leadNodeId: nGpuLead.id, desc: 'CuPy 向量化加速与残差校准' }, cookie);

    const tasksToAdd = [
      { taskId: 'M1', title: '定稿几何接口与 RCS 基准口径', track: 'main', phase: 'Phase 1 · 接口基准', status: 'done', ownerNodeId: nMaster.id, milestone: true },
      { taskId: 'M2', title: '搭建气动/电磁主控调度框架', track: 'main', phase: 'Phase 2 · 并行开发', status: 'in_progress', ownerNodeId: nMaster.id, blockedBy: ['M1'] },
      { taskId: 'M3', title: '全机气动/电磁多场耦合联调', track: 'main', phase: 'Phase 3 · 耦合联调', status: 'pending', ownerNodeId: nMaster.id, blockedBy: ['M2', 'S2', 'G2'], milestone: true },
      { taskId: 'M4', title: '与 FEKO 参考解对比验收并出图', track: 'main', phase: 'Phase 4 · 终验归档', status: 'pending', ownerNodeId: nVer.id, blockedBy: ['M3'] },

      { taskId: 'S1', title: '参数化曲面导出与贴体网格生成', track: 'sub-mesh', phase: 'Phase 1 · 接口基准', status: 'done', ownerNodeId: nMeshLead.id, blockedBy: ['M1'] },
      { taskId: 'S2', title: '边缘加密网格质量达标 (.npz 落盘)', track: 'sub-mesh', phase: 'Phase 2 · 并行开发', status: 'done', ownerNodeId: nMeshLead.id, blockedBy: ['S1'], milestone: true },

      { taskId: 'G1', title: 'PO/Ribbon 核心积分核 CuPy 向量化', track: 'sub-solver', phase: 'Phase 2 · 并行开发', status: 'review', ownerNodeId: nGpuLead.id, blockedBy: ['M1'] },
      { taskId: 'G2', title: '双 4090 显存峰值与收敛残差校准', track: 'sub-solver', phase: 'Phase 2 · 并行开发', status: 'blocked', ownerNodeId: nGpuLead.id, blockedBy: ['G1'], milestone: true },
    ];
    for (const t of tasksToAdd) {
      await apiPost('/api/mesh/task', { action: 'add', projectId: pid, ...t }, cookie);
    }

    chrome = cp.spawn(process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
      '--headless=new',
      '--disable-gpu',
      `--remote-debugging-port=${CDP}`,
      `--user-data-dir=${path.join(T, 'chrome')}`,
      '--no-first-run',
      '--no-proxy-server',
      'about:blank',
    ], { stdio: 'ignore' });
    await sleep(2200);

    const tab = await getJSON(`http://127.0.0.1:${CDP}/json/new?about:blank`, 'PUT');
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((r) => ws.on('open', r));

    let msgId = 0;
    const pending = new Map();
    ws.on('message', (m) => {
      const o = JSON.parse(m);
      if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); }
      if (o.method === 'Runtime.exceptionThrown') {
        errors.push('exception: ' + JSON.stringify(o.params.exceptionDetails.exception && o.params.exceptionDetails.exception.description || o.params.exceptionDetails.text).slice(0, 300));
      }
      if (o.method === 'Runtime.consoleAPICalled' && o.params.type === 'error') {
        errors.push('console: ' + o.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
      }
    });

    const call = (method, params = {}) => new Promise((r) => {
      const i = ++msgId;
      pending.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const evalJs = async (expr) => {
      const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      return r && r.result && r.result.result ? r.result.result.value : undefined;
    };
    const shot = async (name) => {
      const r = await call('Page.captureScreenshot', { format: 'png' });
      const outPath = path.join(OUT, name);
      fs.writeFileSync(outPath, Buffer.from(r.result.data, 'base64'));
      console.log('SHOT:', outPath);
    };

    await call('Runtime.enable');
    await call('Log.enable');
    await call('Page.enable');
    await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1360, height: 840, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3000);

    // Open Projects window directly to roadmap tab & maximize it via its maximize button
    await evalJs(`(async () => {
      const p = await import('/js/apps/projects.js');
      p.open(${JSON.stringify(pid)}, { tab: 'roadmap' });
      await new Promise((r) => setTimeout(r, 400));
      const maxBtn = document.querySelector('#w-projects .tb-max, .win[data-id="projects"] .tb-max, .win.top .winbtns button:nth-child(2)');
      if (maxBtn) maxBtn.click();
      await new Promise((r) => setTimeout(r, 300));
      window.dispatchEvent(new Event('resize'));
    })()`);
    await sleep(900);

    const stats = await evalJs(`(() => {
      const cards = document.querySelectorAll('.pm-rm-card').length;
      const edges = [...document.querySelectorAll('.pm-rm-edge')].map((p) => ({ cls: p.getAttribute('class'), d: p.getAttribute('d') }));
      const crossEdges = document.querySelectorAll('.pm-rm-edge.is-cross').length;
      const lanes = document.querySelectorAll('.pm-rm-lane-hd').length;
      const svg = document.querySelector('.pm-rm-svg');
      const sr = svg ? svg.getBoundingClientRect() : null;
      return { cards, edgesCount: edges.length, crossEdges, lanes, svgW: svg && svg.getAttribute('width'), svgH: svg && svg.getAttribute('height'), svgRectW: sr && Math.round(sr.width), edges };
    })()`);
    console.log('DOM_STATS:', JSON.stringify(stats));

    // 1. Default Windose theme
    await shot('roadmap-01-windose.png');

    // 2. Click a cross-track milestone card (M3) to inspect edit dialog
    await evalJs(`(() => {
      const el = document.querySelector('.pm-rm-card[data-task-id="M3"]');
      if (el) el.click();
    })()`);
    await sleep(450);
    await shot('roadmap-02-dialog.png');
    await evalJs(`(() => { const x = document.querySelector('.dlgx'); if (x) x.click(); })()`);
    await sleep(300);

    // 3. Windose Night shade (check dark contrast & zero white islands)
    await evalJs(`(() => {
      document.documentElement.removeAttribute('data-theme');
      document.documentElement.setAttribute('data-shade', 'night');
    })()`);
    await sleep(400);
    await shot('roadmap-03-night.png');

    // 4. Classic Win98 theme
    await evalJs(`(() => {
      document.documentElement.removeAttribute('data-shade');
      document.documentElement.setAttribute('data-theme', 'win98');
    })()`);
    await sleep(400);
    await shot('roadmap-04-win98.png');

    console.log('ERRORS:', errors.length ? errors.join('\n') : 'NONE');
    ws.close();
  } finally {
    if (chrome) try { chrome.kill(); } catch {}
    for (const p of kids) try { p.kill(); } catch {}
    await sleep(400);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
  }
})();
