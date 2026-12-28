// UI check: 设备与算力 (4-Tab Hub), Docker compose upgrade & rollback pill, and quick jump to 算力画像 / Fleet.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), cp = require('child_process');
const R = path.resolve(__dirname, '..');
const WebSocket = require(R + '/node_modules/ws');
const auth = require(R + '/server/auth');
const OUT = path.join(__dirname, 'out', 'shots'); fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-uiinfra-'));
const CFG = path.join(T, 'srv', 'config.json'); fs.mkdirSync(path.dirname(CFG));
const PORT = 18851, CDP = 9351;
const guiMerged = fs.existsSync(path.join(R, 'public', 'css', 'tokens.css'));
const pendingIconRe = /\/icons\/(catalog|network_three_pcs|network_drive_world|world|key_world|search_file_2|help_book_computer|script_file_teal|tools_gear|magnifying_glass|users|clock)(-16)?\.png(\?|$)/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'} ${n}${c ? '' : ' ' + (typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 700)}`); };
const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
const node = (args, extra = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...extra } }).toString();
node([R + '/server/setup.js', 'init'], { AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' });
const cfg = JSON.parse(fs.readFileSync(CFG)); cfg.web.port = PORT; fs.writeFileSync(CFG, JSON.stringify(cfg));
const tok = node([R + '/server/setup.js', 'add-agent', 'box1']).split('\n').map((s) => s.trim()).find((s) => /^[A-Za-z0-9_-]{30,}$/.test(s));
const kids = [];
// queue history the 算力与作业 tab shows: local jobs on two machines, Colab and 曙光 jobs (one each failed)
const NOW = Date.now();
const QJ = (id, o) => ({ id, resource: 'gpu', gpus: 1, numa: 0, priority: 'normal', mode: 'remote', providerType: 'local-agent', cwd: '', assignedGpus: [], assignedNuma: [],
  label: id, projectId: '', nodeId: '', notifyMode: 'each', command: 'python solve.py', status: 'done', waitReason: '', exitCode: 0, durationMs: 60e3, tail: '',
  createdAt: NOW - 3600e3, startedAt: NOW - 3500e3, heartbeatAt: NOW, endedAt: NOW - 3000e3, ...o });
const DATA = path.join(path.dirname(CFG), cfg.dataDir || 'data'); fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'mesh-compute-queue.json'), JSON.stringify({ slots: {}, gpuBaseline: {}, jobs: [
  QJ('qjob_local01', { machine: 'gpu-box', label: 'MoM 扫频 10GHz', endedAt: NOW - 2000e3 }),
  QJ('qjob_local02', { machine: 'gpu-box', label: 'FDTD 球体 ka3', status: 'failed', exitCode: 137, reason: 'exit 137', tail: 'Traceback...\nMemoryError: CUDA out of memory', endedAt: NOW - 1000e3 }),
  QJ('qjob_local03', { machine: 'box1', label: 'box1 上的作业', endedAt: NOW - 1500e3 }),
  QJ('qjob_colab01', { providerType: 'colab', machine: 'box1', colabGpu: 'T4', label: 'Colab VVD_BARE', status: 'failed', exitCode: 1,
    reason: '托管进程意外退出', tail: 'colab: runtime disconnected\nExit 1', outputDir: '/mnt/nas/colab-out/vvd', endedAt: NOW - 500e3 }),
  QJ('qjob_sugon01', { providerType: 'sugon', machine: 'box1', sugonProfile: 'hf-huatan', partition: 'hfacnormal04', slurmJobId: '29317793', label: '曙光 MLFMM 批次', endedAt: NOW - 800e3 }),
] }));
const post = (p, body, headers = {}) => new Promise((resolve) => {
  const b = JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b), ...headers } },
    (res) => { let s = ''; res.on('data', (c) => s += c); res.on('end', () => resolve({ status: res.statusCode, h: res.headers, body: s })); });
  r.on('error', () => resolve({ status: 0 })); r.end(b);
});
const getJSON = (url, method = 'GET') => new Promise((resolve, reject) => { const r = http.request(url, { method }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }); r.on('error', reject); r.end(); });

(async () => {
  const errors = [];
  let chrome;
  try {
    kids.push(cp.spawn(process.execPath, [R + '/server/server.js'], { env, stdio: 'ignore' }));
    for (let i = 0; i < 60; i++) { await sleep(500); if (await new Promise((r) => http.get(`http://127.0.0.1:${PORT}/`, (res) => { res.resume(); r(true); }).on('error', () => r(false)))) break; }
    const rep = await post('/api/infra/report', { role: 'workstation', report: { uptimeSec: 100, containers: [
      { name: 'jupyter', state: 'running', status: 'Up 2 days', ports: '8888', compose: 'jupyter', upgrade: { state: 'rolledback', msg: '新版本启动失败，已回退到旧版本', from: 'aaa', to: 'bbb', at: Date.now() } },
      { name: 'scratch', state: 'stopped', status: 'Exited (0)' },
    ] } }, { Authorization: 'Bearer ' + tok });
    ok('probe report accepted', rep.status === 200, rep);
    const login = await post('/api/login', { user: 'u', password: 'pw-123456789012', code: auth.totpAt(JSON.parse(fs.readFileSync(CFG)).totpSecret, Math.floor(Date.now() / 30000)) }, { Origin: `http://127.0.0.1:${PORT}` });
    const [cname, cval] = String(login.h['set-cookie'] || '').split(';')[0].split('=');
    // a machine known only by its profile still gets a card in 算力与作业 (used by the 不用于 HPC check below)
    await post('/api/mesh/machine-profiles', { machine: 'gpu-box', role: '测试算力机' }, { Cookie: `${cname}=${cval}`, Origin: `http://127.0.0.1:${PORT}` });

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
      if (o.method === 'Runtime.exceptionThrown') errors.push('exception: ' + JSON.stringify(o.params.exceptionDetails.exception && o.params.exceptionDetails.exception.description || o.params.exceptionDetails.text).slice(0, 400));
      if (o.method === 'Runtime.consoleAPICalled' && o.params.type === 'error') errors.push('console: ' + o.params.args.map((a) => a.value || a.description).join(' ').slice(0, 400));
      if (o.method === 'Log.entryAdded' && o.params.entry.level === 'error') {
        const u = o.params.entry.url || '';
        if (!guiMerged && pendingIconRe.test(u)) return;
        errors.push('log: ' + o.params.entry.text.slice(0, 300) + ' ' + u);
      }
    });
    const call = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expr) => (await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
    const shot = async (name) => { const r = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64')); };
    await call('Runtime.enable'); await call('Log.enable'); await call('Page.enable'); await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3500);

    await evalJs("document.querySelector('.dicon[data-id=infra]').dispatchEvent(new MouseEvent('dblclick', {bubbles:true}))"); await sleep(1500);
    const tabsTxt = await evalJs("[...document.querySelectorAll('.infra-hub .skp-tabs .skp-tab')].map(b => b.textContent).join('|')");
    ok('设备与算力 window opens with 4 unified tabs', tabsTxt === '拓扑与服务|算力与作业 (Mini-Slurm)|Agent 与 Harness (Fleet)|设备接入与令牌', tabsTxt);

    await evalJs("(() => { const n = [...document.querySelectorAll('.inf-node')].find((x) => x.textContent.includes('box1')); n && n.click(); })()"); await sleep(800);
    const rowOf = (name) => `[...document.querySelectorAll('.inf-row')].find((r) => r.textContent.includes('🐳 ${name}'))`;
    const btns = (name) => evalJs(`(() => { const r = ${rowOf(name)}; return r ? [...r.querySelectorAll('button')].map((b) => b.textContent).join(',') : null; })()`);
    const j = await btns('jupyter'), s = await btns('scratch');
    ok('both containers listed', j !== null && s !== null, [j, s, await evalJs("document.querySelector('.inf-det, .win') ? document.body.innerText.slice(0, 800) : ''")]);
    ok('compose container has 升级', /升级/.test(j || ''), j);
    ok('docker run container has no 升级', s !== null && !/升级/.test(s), s);
    ok('the rolled-back upgrade is shown red on its row', await evalJs(`(() => { const r = ${rowOf('jupyter')}; const p = r && [...r.querySelectorAll('.inf-pill')].find((x) => x.textContent.includes('升级失败·已回退')); return !!(p && p.classList.contains('err') && /新版本启动失败/.test(p.title)); })()`));
    await shot('31-infra-upgrade.png');

    // 升级: asks first; confirmed, the dashboard sends kind docker / op upgrade
    await evalJs(`(() => { window.__sent = []; const f = window.fetch; window.fetch = (u, o) => { if (String(u).includes('/api/infra/control')) window.__sent.push(o && o.body); return f(u, o); }; })()`);
    await evalJs(`(() => { const r = ${rowOf('jupyter')}; [...r.querySelectorAll('button')].find((b) => b.textContent === '升级').click(); })()`); await sleep(600);
    const dlg = await evalJs("(() => { const d = [...document.querySelectorAll('.dlgbox')].reverse().find((x) => /升级容器 jupyter/.test(x.textContent)); return d ? d.textContent.slice(0, 200) : null; })()");
    ok('asks before upgrading', !!dlg, dlg);
    ok('nothing sent before confirming', (await evalJs('window.__sent.length')) === 0);
    await evalJs("(() => { const d = [...document.querySelectorAll('.dlgbox')].reverse().find((x) => /升级容器 jupyter/.test(x.textContent)); const b = d && [...d.querySelectorAll('.dlga button')].find((x) => x.textContent === '确定'); b && b.click(); })()"); await sleep(1200);
    const sent = await evalJs('window.__sent');
    ok('confirmed: sends the docker upgrade', sent.length === 1 && /"kind":"docker"/.test(sent[0]) && /"op":"upgrade"/.test(sent[0]) && /"target":"jupyter"/.test(sent[0]), sent);
    // Close any step-up gate if opened
    await evalJs("(() => { const g = document.querySelector('#gate [data-act=cancel]'); g && g.click(); })()");

    // Node detail quick-jump to 算力画像 (Mini-Slurm)
    await evalJs("(() => { const b = [...document.querySelectorAll('.inf-det-head .btn')].find(x => x.textContent.includes('算力画像')); b && b.click(); })()");
    await sleep(900);
    ok('node detail quick-jump switches to 算力与作业 tab with unified machine profile',
      await evalJs("document.querySelector('.infra-hub .skp-tab.sel')?.dataset.tab === 'compute' && !!document.querySelector('.infra-hub .inf-comp')"));
    await shot('32-infra-compute.png');

    // 画像 dialog: the "不用于 HPC" switch is sent, the card then shows the tag and drops 投作业
    const card = await evalJs("(() => { const c = document.querySelector('.infra-hub .inf-comp-card'); return c ? c.dataset.machine : ''; })()");
    ok('a machine card is listed in 算力与作业', !!card, card);
    await evalJs(`(() => { const c = document.querySelector('.infra-hub .inf-comp-card[data-machine="${card}"]'); [...c.querySelectorAll('.btn')].find(b => b.textContent === '画像').click(); })()`);
    await sleep(400);
    ok('profile dialog has the 不用于 HPC switch, unchecked',
      await evalJs("(() => { const l = [...document.querySelectorAll('.xnote-dlg label')].find(x => x.textContent.includes('不用于 HPC')); return !!l && l.querySelector('input[type=checkbox]').checked === false; })()"));
    await evalJs("(() => { const l = [...document.querySelectorAll('.xnote-dlg label')].find(x => x.textContent.includes('不用于 HPC')); l.querySelector('input').click(); document.querySelector('.xnote-dlg [type=submit]').click(); })()");
    await sleep(1500);
    const prof = await (async () => { const r = await new Promise((res) => http.get({ host: '127.0.0.1', port: PORT, path: '/api/mesh/machine-profiles', headers: { Cookie: `${cname}=${cval}` } }, (s) => { let b = ''; s.on('data', (d) => b += d); s.on('end', () => res(b)); })); try { return JSON.parse(r); } catch { return {}; } })();
    ok('saved profile carries hpcExcluded', (prof.machines || []).some((m) => m.machine === card && m.hpcExcluded === true), prof);
    ok('card shows 不用于 HPC and no 投作业 button',
      await evalJs(`(() => { const c = document.querySelector('.infra-hub .inf-comp-card[data-machine="${card}"]'); return !!c && !!c.querySelector('.inf-comp-tag.excl') && ![...c.querySelectorAll('.btn')].some(b => b.textContent === '投作业'); })()`));
    await shot('33-infra-compute-hpc-excluded.png');

    // 本地 / 云端 split, a machine card filtering the jobs, the history table and a job link from a failure notice
    const histRows = () => evalJs("[...document.querySelectorAll('.infra-hub .inf-comp-hist tbody tr:not(.detail)')].map(r => r.dataset.job)");
    // (the quick-jump from box1's node detail above left box1 picked: show all machines first)
    await evalJs("(() => { const b = document.querySelector('.infra-hub .inf-comp-filter .btn'); b && b.click(); })()"); await sleep(400);
    ok('local side by default: only local jobs in the history table', JSON.stringify((await histRows()).slice().sort()) === JSON.stringify(['qjob_local01', 'qjob_local02', 'qjob_local03']), await histRows());
    await evalJs("[...document.querySelectorAll('.infra-hub .inf-comp-card')].find(c => c.dataset.machine === 'gpu-box').querySelector('.inf-comp-card-hd b').click()"); await sleep(500);
    ok('a machine card shows only its jobs', JSON.stringify((await histRows()).slice().sort()) === JSON.stringify(['qjob_local01', 'qjob_local02'])
      && (await evalJs("document.querySelector('.infra-hub .inf-comp-filter b').textContent")) === 'gpu-box 的作业', await histRows());
    await evalJs("document.querySelector('.infra-hub .inf-comp-hist tr[data-job=qjob_local02]').click()"); await sleep(400);
    ok('a history row expands into the full record (exit code, tail)', await evalJs("(() => { const d = document.querySelector('.infra-hub .inf-comp-hist tr.detail'); return !!d && /CUDA out of memory/.test(d.textContent) && /退出码 137/.test(d.textContent); })()"));
    await shot('34-infra-compute-local-machine.png');
    await evalJs("document.querySelector('.infra-hub .inf-comp-scope [data-scope=cloud]').click()"); await sleep(500);
    ok('cloud side: Colab and 曙光 jobs, provider cards on the left', JSON.stringify((await histRows()).slice().sort()) === JSON.stringify(['qjob_colab01', 'qjob_sugon01'])
      && !(await evalJs("!!document.querySelector('.infra-hub .inf-comp-left .inf-comp-card')")), await histRows());
    await evalJs("document.querySelector('.infra-hub .inf-comp-hf[data-hf=failed]').click()"); await sleep(300);
    ok('history filter 失败', JSON.stringify(await histRows()) === JSON.stringify(['qjob_colab01']), await histRows());
    await shot('35-infra-compute-cloud.png');

    // 曙光 并发上限: a gateway agent reports three centers; the dialog shows own / default / effective caps and saves to the gateway
    const gw = new WebSocket(`ws://127.0.0.1:${PORT}/agent`, { headers: { Authorization: 'Bearer ' + tok } });
    await new Promise((r, j) => { gw.once('open', r); gw.once('error', j); });
    const gwQueries = [];
    gw.on('message', (raw) => { const m = JSON.parse(raw); if (m.t === 'sugon-query') { gwQueries.push(m); gw.send(JSON.stringify({ t: 'sugon-query-res', rid: m.rid, ok: true, msg: '已更新并发上限：测试' })); } });
    gw.send(JSON.stringify({ t: 'hello', control: true }));
    await sleep(300);
    gw.send(JSON.stringify({ t: 'sugon-status', status: { available: true, mode: 'ssh', defaultProfile: 'hf-huatan', maxConcurrent: 10, onlineCount: 3, totalCount: 3, profiles: [
      { id: 'hf-huatan', label: '合肥 · huatan', available: true }, { id: 'ks-acc', label: '昆山 · acc', available: true, maxConcurrent: 4 }, { id: 'xa-acc', label: '西安 · acc', available: true },
    ] } }));
    await sleep(800);
    await evalJs("document.querySelector('.infra-hub .inf-comp-hf[data-hf=all]').click()"); await sleep(600);
    await evalJs("[...document.querySelectorAll('.infra-hub .inf-comp-provider .btn')].find(b => b.textContent === '并发上限').click()"); await sleep(500);
    const capTxt = await evalJs("(() => { const d = [...document.querySelectorAll('.dlgbox')].reverse().find(x => /并发上限/.test(x.textContent)); return d ? d.innerText : null; })()");
    ok('并发上限 dialog: default 10, ks own 4, effective caps per center', !!capTxt && /生效 10/.test(capTxt) && /生效 4/.test(capTxt) && /昆山/.test(capTxt), capTxt);
    await shot('37-infra-compute-sugon-concurrency.png');
    await evalJs("(() => { const d = [...document.querySelectorAll('.dlgbox')].reverse().find(x => /并发上限/.test(x.textContent)); const ins = d.querySelectorAll('input[type=number]'); ins[0].value = '8'; ins[1].value = '12'; ins[2].value = ''; ins[0].dispatchEvent(new Event('input')); d.querySelector('[type=submit]').click(); })()");
    await sleep(1200);
    const q0 = gwQueries.find((m) => m.op === 'update-concurrency');
    ok('save sends default 8, hf 12, ks cleared, xa follows default', !!q0 && q0.args.defaultMax === 8 && q0.args.perProfile['hf-huatan'] === 12 && q0.args.perProfile['ks-acc'] === null && q0.args.perProfile['xa-acc'] === null, q0);
    gw.close();
    // a failure notice link: back to the local side, that job opened
    await evalJs("document.querySelector('.infra-hub .inf-comp-hf[data-hf=all]').click()");
    await evalJs("location.hash = '#infra?tab=compute&job=qjob_colab01'"); await sleep(1500);
    ok('#infra?tab=compute&job= opens that job (cloud side, Colab, record expanded)', await evalJs("(() => { const d = document.querySelector('.infra-hub .inf-comp-hist tr.detail'); return document.querySelector('.infra-hub .inf-comp-scope [data-scope=cloud]').classList.contains('go') && !!document.querySelector('.infra-hub .inf-comp-provider.sel[data-provider=colab]') && !!d && /托管进程意外退出/.test(d.textContent) && d.textContent.includes('/mnt/nas/colab-out'); })()"));
    await shot('36-infra-compute-job-link.png');
    await evalJs("location.hash = '#infra?tab=compute&job=qjob_gone99'"); await sleep(1500);
    ok('a job no longer kept says so', await evalJs("/qjob_gone99/.test((document.querySelector('.infra-hub .inf-comp-missing') || {}).textContent || '')"));
    await evalJs("location.hash = '#infra?tab=compute&job=qjob_local02'"); await sleep(1500);
    ok('a local job link switches back to the local side and its machine', await evalJs("document.querySelector('.infra-hub .inf-comp-scope [data-scope=local]').classList.contains('go') && document.querySelector('.infra-hub .inf-comp-card.sel')?.dataset.machine === 'gpu-box' && !!document.querySelector('.infra-hub .inf-comp-hist tr.sel[data-job=qjob_local02]')"));
    ws.close();
  } catch (e) { errors.push('script: ' + e.stack); }
  finally {
    try { chrome && chrome.kill(); } catch {}
    for (const k of kids) try { k.kill(); } catch {}
    await sleep(800);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
    console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'no page errors');
    console.log(`== ${pass} passed, ${fail} failed; shots in ${OUT}`);
    process.exit(fail || errors.length ? 1 : 0);
  }
})();
