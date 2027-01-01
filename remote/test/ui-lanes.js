// UI visual verification for visual branch lanes (推进泳道图 分支) and the board lane filter / correction pointers.
// Seeds a throwaway data dir in-process with createMesh (same code paths as mesh_spawn(lane) / lane_add / board posts),
// then starts a throwaway server and drives headless Chrome over CDP.  Run: node remote/test/ui-lanes.js
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const cp = require('child_process');

const R = path.resolve(__dirname, '..');
const WebSocket = require(R + '/node_modules/ws');
const auth = require(R + '/server/auth');
const { createMesh } = require(R + '/server/mesh');

const OUT = path.join(__dirname, 'out', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-ui-lanes-'));
const CFG = path.join(T, 'srv', 'config.json');
fs.mkdirSync(path.dirname(CFG), { recursive: true });

const PORT = 18801;
const CDP = 9339;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
cp.execFileSync(process.execPath, [R + '/server/setup.js', 'init'], { env: { ...env, AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' } });
const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
cfg.web.port = PORT;
fs.writeFileSync(CFG, JSON.stringify(cfg));
const DATA = path.resolve(path.dirname(CFG), cfg.dataDir || 'data');

async function seed() {
  const machines = new Map([['huatanshaonian', {
    name: 'huatanshaonian', online: true, control: true, files: true,
    mcpStatus: { clients: [{ id: 'agy', present: true }, { id: 'claude', present: true }] },
    sessions: new Map([['claude-master', { id: 'claude-master', state: 'idle', lines: [], perms: [], online: true }]]),
  }]]);
  const mesh = createMesh({ dataDir: DATA, machines, dispatchControl: async () => ({ ok: true }) });
  mesh.modelRouter.savePools({ 'fast-coder': [{ harness: 'agy', model: 'gemini-3-pro' }] });
  const ws = [{ machine: 'huatanshaonian', path: 'G:\\CEM\\cem_fdtd_fieldmon', mode: 'rw' }];
  const pid = mesh.saveProject({ name: 'VVD 交叉验证收尾（演示）', workspaces: ws }).project.id;
  mesh.upsertNode(pid, { machine: 'huatanshaonian', sessionId: 'claude-master', role: 'master', alias: '主控会话' });
  const who = { projectId: pid, fromMachine: 'huatanshaonian', fromSessionId: 'claude-master' };
  const spawn = async (alias, lane, goal) => {
    const r = await mesh.spawnWorker({ ...who, machine: 'huatanshaonian', cwd: 'G:\\CEM\\cem_fdtd_fieldmon', pool: 'fast-coder', alias, goal, stopCondition: '交卷', prompt: '见契约', ...(lane ? { lane } : {}) });
    if (!r.ok) throw new Error(`spawn ${alias}: ${r.msg}`);
    return r;
  };
  const task = (t) => mesh.manageTask({ action: 'add', projectId: pid, ...t });
  const post = (text, extra = {}) => mesh.postBoard({ ...who, text, ...extra });

  await task({ taskId: 'M1', title: '定稿 VVD 网格与端口口径', phase: 'Phase 1 · 口径', status: 'done' });
  await task({ taskId: 'M2', title: '三求解器 45 点对拍出图', phase: 'Phase 2 · 对拍', status: 'in_progress', blockedBy: ['M1'] });
  const fdtd = await spawn('fdtd-w', 'FDTD 门限与提速', '修 run_full_gates 的 ka=3 参数并在 Colab 重跑 G2');
  await spawn('fdtd-review', 'FDTD 门限与提速', '复审 gate suite 独立目录与点集对应');
  const mom = await spawn('mom-diag', 'MoM 电尺寸网格', '按电尺寸重做 VVD MoM 网格');
  await task({ taskId: 'L-MOM1', title: '网格① 7–10.5 GHz 重算', track: mom.lane.id, phase: 'Phase 2 · 对拍', status: 'in_progress', ownerNodeId: mom.node.id, blockedBy: ['M1'] });
  const aca = await mesh.manageTask({ action: 'lane_add', ...who, name: 'ACA 预条件调研', parent: mom.lane.id, seq: 3, docs: [{ path: 'docs/review/aca_precond_study.md' }] });
  await spawn('aca-precond-study', aca.lane.id, '调查 EFIE+ACA+GMRES 在薄金属闭腔上的收敛方案');
  await spawn('feko-w', 'FEKO 参照', '用收敛网格在 8.3–10.5 GHz 密扫裸 VVD');
  await mesh.manageTask({ action: 'lane_add', ...who, name: 'GPU 降阶模型（后面再说）', parent: mom.lane.id, seq: 5, docs: [{ path: 'docs/ideas/rom_vvd.md', note: '用户：写进文档，后面再说' }] });

  await post('@fdtd-w 用户批准：T8 收口后接着做 T11 提速试验，只改驱动不改 solvers/');
  await mesh.postBoard({ projectId: pid, fromNodeId: fdtd.node.id, text: '[waiting 至 16:15] G2 ka3 λ/30 在 Colab 跑，预计 40 分钟' });
  const old = await post('@mom-diag 网格① 频点从 >6 GHz 起算，2–6 GHz 用旧网格');
  await post(`@mom-diag 用户裁定（修正 #${old.entry.seq}）：7/8/9 GHz 交网格①重算，2/4/6 GHz 直接采用`);
  await post('@fdtd-w @feko-w 两边对一下 9.50 GHz 谷值');
  try { mesh.watchdog.stop(); } catch {}
  return pid;
}

function apiPost(p, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObj || {});
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${PORT}`, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: (() => { try { return JSON.parse(b || '{}'); } catch { return { raw: b }; } })() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const getJSON = (url, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request(url, { method }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); });
  r.on('error', reject);
  r.end();
});

(async () => {
  const errors = [];
  const kids = [];
  let chrome = null;
  try {
    const pid = await seed();
    kids.push(cp.spawn(process.execPath, [R + '/server/server.js'], { env: { ...env, AME_FLUSH_MS: '300' }, stdio: 'ignore', windowsHide: true }));
    await sleep(3000);
    const code = auth.totpAt(JSON.parse(fs.readFileSync(CFG, 'utf8')).totpSecret, Math.floor(Date.now() / 30000));
    const loginRes = await apiPost('/api/login', { user: 'u', password: 'pw-123456789012', code });
    const [cname, cval] = String(loginRes.headers['set-cookie'] || '').split(';')[0].split('=');

    chrome = cp.spawn(process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
      '--headless=new', '--disable-gpu', `--remote-debugging-port=${CDP}`, `--user-data-dir=${path.join(T, 'chrome')}`,
      '--no-first-run', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
    await sleep(2200);
    const tab = await getJSON(`http://127.0.0.1:${CDP}/json/new?about:blank`, 'PUT');
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((r) => ws.on('open', r));
    let msgId = 0;
    const pending = new Map();
    ws.on('message', (m) => {
      const o = JSON.parse(m);
      if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); }
      if (o.method === 'Runtime.exceptionThrown') errors.push('exception: ' + String((o.params.exceptionDetails.exception && o.params.exceptionDetails.exception.description) || o.params.exceptionDetails.text).slice(0, 300));
      if (o.method === 'Runtime.consoleAPICalled' && o.params.type === 'error') errors.push('console: ' + o.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
    });
    const call = (method, params = {}) => new Promise((r) => { const i = ++msgId; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expr) => { const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r && r.result && r.result.result ? r.result.result.value : undefined; };
    const shot = async (name) => { const r = await call('Page.captureScreenshot', { format: 'png' }); const p = path.join(OUT, name); fs.writeFileSync(p, Buffer.from(r.result.data, 'base64')); console.log('SHOT:', p); };

    await call('Runtime.enable');
    await call('Page.enable');
    await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3000);
    const openTab = (t) => evalJs(`(async () => {
      const p = await import('/js/apps/projects.js');
      p.open(${JSON.stringify(pid)}, { tab: '${t}' });
      await new Promise((r) => setTimeout(r, 400));
      const wm = await import('/js/wm.js');
      if (!window.__lanesMax) { wm.toggleMax('projects'); window.__lanesMax = true; }
      await new Promise((r) => setTimeout(r, 300));
      window.dispatchEvent(new Event('resize'));
    })()`);

    await openTab('roadmap');
    await sleep(900);
    console.log('ROADMAP:', JSON.stringify(await evalJs(`(() => ({
      lanes: [...document.querySelectorAll('.pm-rm-lane-hd')].map((e) => e.innerText.replace(/\\s+/g, ' ').slice(0, 60)),
      strips: document.querySelectorAll('.pm-ln-strip').length,
      chips: document.querySelectorAll('.pm-ln-chip').length,
      cards: document.querySelectorAll('.pm-rm-card').length,
    }))()`)));
    await shot('lanes-01-roadmap.png');
    await evalJs(`(() => { const s = [...document.querySelectorAll('select.pm-rm-filter')].find((x) => [...x.options].some((o) => o.value === 'idea')); s.value = 'idea'; s.dispatchEvent(new Event('change')); })()`);
    await sleep(500);
    await shot('lanes-02-roadmap-ideas.png');

    await openTab('board');
    await sleep(1500);
    console.log('BOARD:', JSON.stringify(await evalJs(`(() => ({
      lanePills: [...document.querySelectorAll('.pm-post-lane')].map((e) => e.textContent),
      superseded: [...document.querySelectorAll('.pm-ref-pill.is-superseded')].map((e) => e.textContent),
    }))()`)));
    await shot('lanes-03-board.png');
    console.log('ERRORS:', errors.length ? errors.join('\n') : 'NONE');
    ws.close();
  } finally {
    if (chrome) try { chrome.kill(); } catch {}
    for (const p of kids) try { p.kill(); } catch {}
    await sleep(400);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
