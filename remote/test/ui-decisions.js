// UI visual verification for Human Decision Queue & Context Deep-Link Navigation:
// Throwaway server + mock agent with real multi-turn conversation + real /api/mesh/* calls
// + headless Chrome over CDP across Windose / Night / Win98 themes + live session locate + resolve flow.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const cp = require('child_process');

const R = path.resolve(__dirname, '..');
const WebSocket = require('ws');
const auth = require(R + '/server/auth');

const OUT = path.join(__dirname, 'out', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-ui-dec-'));
const CFG = path.join(T, 'srv', 'config.json');
fs.mkdirSync(path.dirname(CFG), { recursive: true });

const PORT = 18805;
const CDP = 9341;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
const nodeExec = (args, extra = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...extra } }).toString();

nodeExec([R + '/server/setup.js', 'init'], { AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' });
const agentOut = nodeExec([R + '/server/setup.js', 'add-agent', 'dell97']);
const agentTok = agentOut.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || '';
console.log('AGENT_TOKEN_LEN:', agentTok.length);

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
        } catch {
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
  let agentWs = null;
  try {
    spawnProc([R + '/server/server.js'], { AME_FLUSH_MS: '300' });
    await sleep(3000);

    // Connect mock dell97 agent with a realistic multi-turn session so 糖糖看板 context locate works end-to-end
    if (agentTok) {
      agentWs = new WebSocket(`ws://127.0.0.1:${PORT}/agent`, { headers: { Authorization: `Bearer ${agentTok}` } });
      await new Promise((r) => agentWs.on('open', r));
      agentWs.send(JSON.stringify({ t: 'hello', machine: 'dell97', control: true, files: false }));
      const now = Date.now();
      agentWs.send(JSON.stringify({
        t: 'state',
        control: true,
        sessions: [{
          id: 'cl:solver1',
          label: '求解小队长 (GPU 插值)',
          project: 'CEM_PO',
          cwd: '/work/cem_po',
          state: 'idle',
          t0: now - 600000,
          last: now - 5000,
          via: 'terminal',
        }],
      }));
      agentWs.send(JSON.stringify({
        t: 'conv',
        id: 'cl:solver1',
        msgs: [
          { role: 'user', text: '请先调研近场插值基函数并对比双 4090 显存占用。', t: now - 500000 },
          { role: 'assistant', text: '已读取 `solver/interp.py` 与 `mesh/quad.py`，正在构建双三次样条与线性插值基准。', t: now - 420000 },
          { role: 'tool', items: ['Read solver/interp.py', 'Run benchmark_interp.py'], t: now - 350000 },
          { role: 'assistant', text: '实测对比完成：双三次样条在边缘阴影区误差仅 0.08 dB，但 4090 显存峰值多占 15%（约 +2.8 GB）；线性插值速度快 1.9x 但边缘阴影区偏大 0.65 dB。此处涉及精度与显存权衡，已汇报总控等待拍板。', t: now - 120000 },
          { role: 'user', text: '收到，这个分支先挂起等管理员决策，你先去做不依赖插值的网格质量检验。', t: now - 60000 },
          { role: 'assistant', text: '明白，已转去执行独立任务 T3（网格质量检验与 npz 归档）。', t: now - 10000 },
        ],
      }));
      await sleep(300);
    }

    // Login
    const code = auth.totpAt(JSON.parse(fs.readFileSync(CFG, 'utf8')).totpSecret, Math.floor(Date.now() / 30000));
    const loginRes = await apiPost('/api/login', { user: 'u', password: 'pw-123456789012', code });
    const rawCookie = String(loginRes.headers['set-cookie'] || '').split(';')[0];
    const [cname, cval] = rawCookie.split('=');
    const cookie = `${cname}=${cval}`;

    // Seed Project 1 (with 2 pending decisions + independent runnable task + suspended task + board posts)
    const p1 = (await apiPost('/api/mesh/project', { name: '隐身飞行器气动/电磁耦合优化' }, cookie)).data.project;
    const pid1 = p1.id;
    const nMaster = (await apiPost('/api/mesh/node', { projectId: pid1, machine: 'huatanshaonian', sessionId: 'agy:master1', role: 'master', alias: '总控架构师' }, cookie)).data.node;
    const nSolver = (await apiPost('/api/mesh/node', { projectId: pid1, machine: 'dell97', sessionId: 'cl:solver1', role: 'worker', alias: '求解小队长' }, cookie)).data.node;

    await apiPost('/api/mesh/task', { action: 'add', projectId: pid1, taskId: 'T1', title: '近场插值核实现与精度校准', status: 'in_progress', ownerNodeId: nSolver.id }, cookie);
    await apiPost('/api/mesh/task', { action: 'add', projectId: pid1, taskId: 'T2', title: '全机双站 RCS 耦合联调', status: 'pending', blockedBy: ['T1'], ownerNodeId: nMaster.id }, cookie);
    await apiPost('/api/mesh/task', { action: 'add', projectId: pid1, taskId: 'T3', title: '无依赖独立支路：网格质量检验与 npz 基准归档', status: 'in_progress', ownerNodeId: nSolver.id }, cookie);

    const pPost = (await apiPost('/api/mesh/board/post', {
      projectId: pid1,
      fromNodeId: nSolver.id,
      text: '已测完两种插值核：双三次样条误差 0.08 dB（+15% 显存），线性插值快 1.9x 但边缘偏差 0.65 dB。',
    }, cookie)).data;
    const refSeq = pPost.entry.seq;

    const d1 = (await apiPost('/api/mesh/decision', {
      action: 'ask',
      projectId: pid1,
      fromNodeId: nMaster.id,
      sourceNodeId: nSolver.id,
      title: '近场插值基函数选型（精度 vs 显存）',
      question: `参考 #${refSeq} 实测数据，请拍板近场插值基函数方案。本分支 T1 已挂起，无依赖支路 T3（网格质量检验）仍在后台并行推进。`,
      options: [
        { id: 'bicubic', label: 'A. 双三次样条（4090 显存 +15%）', detail: '边缘阴影区误差仅 0.08 dB，满足论文高精度口径', recommended: true },
        { id: 'linear', label: 'B. 线性插值（速度 1.9x）', detail: '适合快速粗扫，但边缘误差偏大 0.65 dB' },
      ],
      taskIds: ['T1'],
      files: ['solver/interp.py:42-88'],
      quote: '双三次样条在边缘阴影区误差仅 0.08 dB',
    }, cookie)).data.decision;

    // Seed Project 2 (with 1 pending decision to verify cross-project sidebar inbox)
    const p2 = (await apiPost('/api/mesh/project', { name: 'AmeTyping 多机调度重构' }, cookie)).data.project;
    await apiPost('/api/mesh/decision', {
      action: 'ask',
      projectId: p2.id,
      title: '是否保留旧版 SSE 兼容层',
      question: '所有在线节点已升级 WebSocket，是否直接清理旧 SSE 代码以减少维护面？',
      options: [
        { id: 'drop', label: '直接移除旧 SSE', detail: '减少 400 行冗余代码', recommended: true },
        { id: 'keep', label: '再保留一个版本', detail: '稳妥但需双路径单测' },
      ],
    }, cookie);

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
    await call('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3000);

    // Open Projects directly to Board tab for pid1 & maximize
    await evalJs(`(async () => {
      const p = await import('/js/apps/projects.js');
      p.open(${JSON.stringify(pid1)}, { tab: 'board', decision: ${JSON.stringify(d1.id)} });
      await new Promise((r) => setTimeout(r, 500));
      const btns = document.querySelectorAll('.win.top .titlebar button, .win.top .wbtns button');
      if (btns.length >= 2) btns[btns.length - 2].click();
      await new Promise((r) => setTimeout(r, 350));
      window.dispatchEvent(new Event('resize'));
    })()`);
    await sleep(900);

    const openStats = await evalJs(`(() => ({
      sideInboxItems: document.querySelectorAll('.pm-side-dec-item').length,
      openCards: document.querySelectorAll('.pm-dec-card.is-open').length,
      ctxChips: [...document.querySelectorAll('.pm-ctx-chip')].map((x) => x.textContent),
      humanWaitPills: document.querySelectorAll('.pm-human-wait-pill').length,
      optCount: document.querySelectorAll('.pm-dec-opt').length,
    }))()`);
    console.log('OPEN_STATS:', JSON.stringify(openStats));

    // 1. Default Windose theme (open decision queue + cross-project sidebar + task strip + board feed)
    await shot('decisions-01-windose-open.png');

    // 2. Click 💬 定位会话 chip -> verify 糖糖看板 opens & highlights exact quote bubble!
    await evalJs(`(() => {
      const btn = document.querySelector('.pm-ctx-chip.type-session');
      if (btn) btn.click();
    })()`);
    await sleep(1000);
    const locateStats = await evalJs(`(() => {
      const fl = document.querySelector('.dash .m.flash-locate');
      const allM = document.querySelectorAll('.dash .m').length;
      return { allM, hasFlashLocate: Boolean(fl), locatedText: fl ? fl.textContent.slice(0, 60) : '' };
    })()`);
    console.log('LOCATE_STATS:', JSON.stringify(locateStats));
    await shot('decisions-02-session-locate.png');

    // Close dashboard window via wm.close so Projects is back on top
    await evalJs(`(async () => {
      const wm = await import('/js/wm.js');
      if (typeof wm.close === 'function') wm.close('dashboard');
      wm.open({ id: 'projects' });
    })()`);
    await sleep(450);

    // 3. Dark mode (Windose Night shade)
    await evalJs(`(() => {
      document.documentElement.removeAttribute('data-theme');
      document.documentElement.setAttribute('data-shade', 'night');
    })()`);
    await sleep(400);
    await shot('decisions-03-night.png');

    // 4. Win98 theme
    await evalJs(`(() => {
      document.documentElement.removeAttribute('data-shade');
      document.documentElement.setAttribute('data-theme', 'win98');
    })()`);
    await sleep(400);
    await shot('decisions-04-win98.png');

    // 5. Switch back to default Windose, type reply and click Submit Decision -> verify resolved state & unlocked task!
    await evalJs(`(() => {
      document.documentElement.removeAttribute('data-theme');
      document.documentElement.removeAttribute('data-shade');
      const ta = document.querySelector('.pm-dec-reply');
      if (ta) { ta.value = '确认选 A（双三次样条），顺便把显存峰值写入 npz 指标'; ta.dispatchEvent(new Event('input')); }
      const sub = document.querySelector('.pm-dec-act-btns .btn.go');
      if (sub) sub.click();
    })()`);
    await sleep(1100);
    // Open history toggle so we see the resolved decision card cleanly
    await evalJs(`(() => {
      const hb = document.querySelector('.pm-dec-hist-btn');
      if (hb) hb.click();
    })()`);
    await sleep(400);
    const resolvedStats = await evalJs(`(() => ({
      openCardsAfter: document.querySelectorAll('.pm-dec-card.is-open').length,
      resolvedCards: document.querySelectorAll('.pm-dec-card.is-resolved').length,
      humanWaitPillsAfter: document.querySelectorAll('.pm-human-wait-pill').length,
      sideInboxAfter: document.querySelectorAll('.pm-side-dec-item').length,
      t1Status: document.querySelector('#task-card-T1 .pm-task-status')?.value || '',
    }))()`);
    console.log('RESOLVED_STATS:', JSON.stringify(resolvedStats));
    await shot('decisions-05-resolved.png');

    console.log('ERRORS:', errors.length ? errors.join('\n') : 'NONE');
    ws.close();
  } finally {
    if (agentWs) try { agentWs.close(); } catch {}
    if (chrome) try { chrome.kill(); } catch {}
    for (const p of kids) try { p.kill(); } catch {}
    await sleep(400);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
  }
})();
