// UI visual verification for the two-level federation (Phase 3):
// Throwaway server + two mock agents (dell97 / dell211) that carry real Sub-Master sessions and post to the parent
// board over the agent RPC path (so crossProject entries and the sibling ping-pong breaker come from the real server),
// then headless Chrome over CDP captures the parent topology / roadmap / board views.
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
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-ui-fed-'));
const CFG = path.join(T, 'srv', 'config.json');
fs.mkdirSync(path.dirname(CFG), { recursive: true });

const PORT = 18809;
const CDP = 9345;
const PASS = 'ui-federation-test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, AME_REMOTE_CONFIG: CFG };
const nodeExec = (args, extra = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...extra } }).toString();
const lastLine = (s) => s.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || '';

nodeExec([R + '/server/setup.js', 'init'], { AME_USER: 'u', AME_PASSWORD: PASS });
const tok97 = lastLine(nodeExec([R + '/server/setup.js', 'add-agent', 'dell97']));
const tok211 = lastLine(nodeExec([R + '/server/setup.js', 'add-agent', 'dell211']));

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
      host: '127.0.0.1', port: PORT, path: p, method: 'POST',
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
        try { resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(b || '{}') }); }
        catch { resolve({ status: res.statusCode, headers: res.headers, data: { raw: b } }); }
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

// Mock agent: reports its live sessions, answers server control actions, and issues mesh RPCs as its sessions do.
async function mockAgent(machine, token, sessions) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/agent`, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  const waiting = new Map();
  ws.on('message', (raw) => {
    let d;
    try { d = JSON.parse(raw); } catch { return; }
    if (d && d.t === 'mesh-res' && waiting.has(d.rid)) { waiting.get(d.rid)(d); waiting.delete(d.rid); return; }
    // Wake-up keystrokes etc. from the server: acknowledge so deliveries do not wait for the 20 s timeout.
    if (d && typeof d.rid === 'string' && d.rid.startsWith('mesh-')) ws.send(JSON.stringify({ t: 'result', rid: d.rid, ok: true }));
  });
  ws.send(JSON.stringify({ t: 'hello', machine, control: true, files: false }));
  const now = Date.now();
  ws.send(JSON.stringify({ t: 'state', control: true, sessions: sessions.map((s) => ({ t0: now - 900000, last: now - 4000, via: 'terminal', ...s })) }));
  let n = 0;
  const rpc = (op, d) => new Promise((resolve) => {
    const rid = `${machine}-${++n}`;
    const timer = setTimeout(() => { waiting.delete(rid); resolve({ ok: false, msg: 'rpc timeout' }); }, 15000);
    waiting.set(rid, (res) => { clearTimeout(timer); resolve(res); });
    ws.send(JSON.stringify({ ...d, t: 'mesh-req', rid, op }));
  });
  return { ws, rpc };
}

(async () => {
  const errors = [];
  const fails = [];
  let chrome = null;
  const agents = [];
  try {
    spawnProc([R + '/server/server.js'], { AME_FLUSH_MS: '300' });
    await sleep(3000);

    const code = auth.totpAt(JSON.parse(fs.readFileSync(CFG, 'utf8')).totpSecret, Math.floor(Date.now() / 30000));
    const loginRes = await apiPost('/api/login', { user: 'u', password: PASS, code });
    const [cname, cval] = String(loginRes.headers['set-cookie'] || '').split(';')[0].split('=');
    const cookie = `${cname}=${cval}`;
    const api = async (p, body) => {
      const r = (await apiPost(p, body, cookie)).data;
      if (!r || r.ok === false) fails.push(`${p} ${JSON.stringify(body).slice(0, 80)} -> ${JSON.stringify(r).slice(0, 160)}`);
      return r;
    };

    const a97 = await mockAgent('dell97', tok97, [
      { id: 'cl:mesh-sm', label: '网格小队长', project: 'aero_mesh', cwd: 'D:/work/aero_mesh', state: 'working', lastAct: 'Edit mesh/refine.py' },
      { id: 'cl:mesh-w1', label: '网格执行', project: 'aero_mesh', cwd: 'D:/work/aero_mesh', state: 'working', lastAct: 'Run gmsh batch' },
    ]);
    const a211 = await mockAgent('dell211', tok211, [
      { id: 'cl:solve-sm', label: '求解小队长', project: 'cem_rcs', cwd: 'D:/work/cem_rcs', state: 'idle' },
      { id: 'cl:solve-w1', label: '求解执行', project: 'cem_rcs', cwd: 'D:/work/cem_rcs', state: 'idle' },
    ]);
    agents.push(a97, a211);
    await sleep(400);

    // Parent project: 总 Master only (pure federation), federation settings, tasks bound to missions with blockedBy.
    const parent = (await api('/api/mesh/project', { name: '隐身飞行器气动/电磁耦合总课题', autoAcceptMission: false, maxSiblingRounds: 6 })).project;
    const pid = parent.id;
    await api('/api/mesh/node', { projectId: pid, machine: 'huatanshaonian', sessionId: 'agy:root-master', role: 'master', alias: '总控架构师' });

    const mA = (await api('/api/mesh/project', { name: '气动外形网格生成', parentId: pid, mentionAlias: '网格' })).project;
    const mB = (await api('/api/mesh/project', { name: '全波 RCS 基准求解', parentId: pid, mentionAlias: '求解' })).project;
    const smA = (await api('/api/mesh/node', { projectId: mA.id, machine: 'dell97', sessionId: 'cl:mesh-sm', role: 'master', alias: '网格小队长' })).node;
    await api('/api/mesh/node', { projectId: mA.id, machine: 'dell97', sessionId: 'cl:mesh-w1', role: 'worker', alias: '网格执行' });
    const smB = (await api('/api/mesh/node', { projectId: mB.id, machine: 'dell211', sessionId: 'cl:solve-sm', role: 'master', alias: '求解小队长' })).node;
    await api('/api/mesh/node', { projectId: mB.id, machine: 'dell211', sessionId: 'cl:solve-w1', role: 'worker', alias: '求解执行' });

    for (const [tid, title, status] of [['M1', '外形参数化与 CAD 清理', 'done'], ['M2', '面网格生成与质量检验', 'in_progress'], ['M3', '体网格边界层加密', 'pending']]) {
      await api('/api/mesh/task', { action: 'add', projectId: mA.id, taskId: tid, title, status });
    }
    for (const [tid, title] of [['S1', 'FEKO MLFMM 基准算例'], ['S2', '本库求解器对标与残差 npz 归档']]) {
      await api('/api/mesh/task', { action: 'add', projectId: mB.id, taskId: tid, title, status: 'done' });
    }

    await api('/api/mesh/task', { action: 'add', projectId: pid, taskId: 'T1', title: '全波 RCS 基准求解（FEKO 对标）', phase: 'Phase 1 · 基准', missionId: mB.id, status: 'in_progress' });
    await api('/api/mesh/task', { action: 'add', projectId: pid, taskId: 'T2', title: '外形参数化网格 v1', phase: 'Phase 1 · 基准', missionId: mA.id, status: 'in_progress' });
    await api('/api/mesh/task', { action: 'add', projectId: pid, taskId: 'T3', title: 'RCS 热点驱动的网格自适应加密', phase: 'Phase 2 · 迭代', missionId: mA.id, blockedBy: ['T1', 'T2'] });
    await api('/api/mesh/task', { action: 'add', projectId: pid, taskId: 'T4', title: '气动/电磁耦合优化联调', phase: 'Phase 3 · 联调', milestone: true, blockedBy: ['T3'] });

    // Sub-Master B: stage report to the parent (toParent) over the agent RPC path.
    const rep = await a211.rpc('report', { projectId: mB.id, fromNodeId: smB.id, sessionId: 'cl:solve-sm', toParent: true,
      summary: 'FEKO MLFMM 基准 3 个频点已出，本库求解器 HH 极化残差 0.21 dB，结果见 data/rcs_bench_v1.npz', artifacts: ['data/rcs_bench_v1.npz'] });
    if (!rep || !rep.ok) fails.push('report toParent -> ' + JSON.stringify(rep).slice(0, 200));

    // Sibling Sub-Masters align the mesh/solver interface on the parent board: 6 alternations trip the breaker.
    const talk = [
      [a97, smA, mA, 'cl:mesh-sm', '@求解 体网格将导出为 .msh v4.1，单位 mm，表面标签 wall/inlet/outlet，你那边读取器能否直接吃？'],
      [a211, smB, mB, 'cl:solve-sm', '@网格 求解器只认三角面片 + 单位 m，请导出 .nas 或给出 mm→m 换算位置。'],
      [a97, smA, mA, 'cl:mesh-sm', '@求解 .nas 会丢边界标签，建议仍用 .msh，在你的读取器里做单位换算。'],
      [a211, smB, mB, 'cl:solve-sm', '@网格 读取器改动不在我方 boundaries 内，需要你方导出时换算。'],
      [a97, smA, mA, 'cl:mesh-sm', '@求解 导出脚本改单位会影响气动侧网格，坚持由读取器换算。'],
      [a211, smB, mB, 'cl:solve-sm', '@网格 那这个接口我们定不下来，需要总控拍板。'],
    ];
    let lastPost = null;
    for (const [agent, sm, m, sid, text] of talk) {
      lastPost = await agent.rpc('board_post', { projectId: pid, fromNodeId: sm.id, sessionId: sid, text });
      if (!lastPost || !lastPost.ok) fails.push(`board_post ${m.name} -> ${JSON.stringify(lastPost).slice(0, 200)}`);
    }
    await sleep(300);

    // Mission B finishes: T1 goes to review (autoAcceptMission off) and a short completion brief lands on the parent board.
    await api('/api/mesh/project-status', { projectId: mB.id, status: 'completed', summary: 'FEKO 对标完成，3 频点 HH/VV 残差均 < 0.3 dB。基准数据已归档。' });
    await sleep(500);

    const projects = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: PORT, path: '/api/mesh/projects', headers: { Cookie: cookie } }, (res) => {
        let b = '';
        res.on('data', (c) => { b += c; });
        res.on('end', () => { try { resolve(JSON.parse(b).projects || []); } catch { resolve([]); } });
      });
    });
    const P = projects.find((p) => p.id === pid) || {};
    const seed = {
      T1: (P.tasks || []).find((t) => t.id === 'T1')?.status,
      siblingRoundState: P.siblingRoundState,
      missionB: (projects.find((p) => p.id === mB.id) || {}).status,
      lastParentReport: (projects.find((p) => p.id === mB.id) || {}).lastParentReport,
    };
    console.log('SEED:', JSON.stringify(seed));

    chrome = cp.spawn(process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
      '--headless=new', '--disable-gpu', `--remote-debugging-port=${CDP}`, `--user-data-dir=${path.join(T, 'chrome')}`,
      '--no-first-run', '--no-proxy-server', 'about:blank',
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
    // Overlap / clipping audit for a set of selectors inside the projects window
    const layoutAudit = (sel, textSel) => evalJs(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.offsetParent);
      const rs = els.map((e) => e.getBoundingClientRect());
      const overlaps = [];
      for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
        const a = rs[i], b = rs[j];
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps.push([els[i].textContent.slice(0, 20), els[j].textContent.slice(0, 20)]);
      }
      const clipped = [...document.querySelectorAll(${JSON.stringify(textSel)})].filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent.slice(0, 30));
      return { count: els.length, overlaps, clipped };
    })()`);

    await call('Runtime.enable');
    await call('Page.enable');
    await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3000);

    const openTab = async (tabName) => {
      await evalJs(`(async () => {
        const p = await import('/js/apps/projects.js');
        p.open(${JSON.stringify(pid)}, { tab: ${JSON.stringify(tabName)} });
        await new Promise((r) => setTimeout(r, 500));
      })()`);
      await sleep(900);
    };

    // 1. Topology: maximize the window once, then select the completed mission to show its summary lane.
    await openTab('topo');
    await evalJs(`(async () => {
      const wm = await import('/js/wm.js');
      if (wm.has('dashboard')) wm.close('dashboard');
      const w = wm.get('projects');
      if (w && !w.maxed) wm.toggleMax('projects');
      wm.focus('projects');
      await new Promise((r) => setTimeout(r, 400));
      window.dispatchEvent(new Event('resize'));
    })()`);
    await sleep(900);
    await evalJs(`(() => { const b = document.querySelector('.pm-mbox[data-mission-id=${JSON.stringify(mB.id)}]'); if (b) b.click(); })()`);
    await sleep(500);
    await evalJs(`(() => { const s = document.querySelector('.pm-stage-pane'); if (s) s.scrollIntoView({ block: 'start' }); })()`);
    await sleep(300);
    const topoStats = await evalJs(`(() => ({
      header: document.querySelector('.pm-title-row b')?.textContent,
      fedCfg: Boolean(document.querySelector('.pm-fed-cfg')),
      autoAccept: document.querySelector('.pm-fed-cfg input[type=checkbox]')?.checked,
      rounds: document.querySelector('.pm-fed-rounds')?.value,
      boxes: [...document.querySelectorAll('.pm-mbox')].map((b) => b.querySelector('.pm-mbox-name').textContent + ' | ' + b.querySelector('.pm-mbox-st').textContent + ' | ' + b.querySelector('.pm-mbox-cnt').textContent + ' | ' + (b.querySelector('.pm-mbox-live')?.textContent || '')),
      fedEdges: document.querySelectorAll('.pm-fedge').length,
      xdeps: [...document.querySelectorAll('.pm-xdep-txt')].map((t) => t.textContent),
      summary: Boolean(document.querySelector('.pm-mission-sum')),
    }))()`);
    console.log('TOPO_STATS:', JSON.stringify(topoStats));
    console.log('TOPO_LAYOUT:', JSON.stringify(await layoutAudit('.pm-mbox, .pm-gnode', '.pm-mbox-name, .pm-mbox-sm-name, .pm-mbox-st, .pm-gnode-name')));
    await shot('federation-topo-narrow.png');
    // Wide stage: fold the board feed so mission boxes sit side by side and the cross-mission arc runs under them
    await evalJs(`(() => { const b = document.querySelector('.pm-feed-fold'); if (b) b.click(); })()`);
    await sleep(600);
    await evalJs(`(() => { const s = document.querySelector('.pm-stage-pane'); if (s) s.scrollIntoView({ block: 'start' }); })()`);
    await sleep(300);
    console.log('TOPO_WIDE_LAYOUT:', JSON.stringify(await layoutAudit('.pm-mbox, .pm-gnode', '.pm-mbox-name, .pm-mbox-sm-name, .pm-mbox-st, .pm-gnode-name')));
    await shot('federation-topo.png');

    // 2. Roadmap: mission-bound cards with the review (待验收) state
    await openTab('roadmap');
    const rmStats = await evalJs(`(() => ({
      missionTags: [...document.querySelectorAll('.pm-rm-mission')].map((b) => b.textContent),
      acceptCards: [...document.querySelectorAll('.pm-rm-card.is-accept')].map((c) => c.dataset.taskId),
      acceptBadge: document.querySelector('.pm-rm-card.is-accept .pm-rm-st-badge')?.textContent,
      stat: document.querySelector('.pm-rm-stat.is-mission')?.textContent,
    }))()`);
    console.log('ROADMAP_STATS:', JSON.stringify(rmStats));
    console.log('ROADMAP_LAYOUT:', JSON.stringify(await layoutAudit('.pm-rm-card', '.pm-rm-mission-name, .pm-rm-card-title')));
    await shot('federation-roadmap.png');

    // 3. Board: Sub-Master source badges, completion brief, ping-pong breaker card + banner
    // The board tab stacks banner + task strip + feed; give this shot a taller viewport so they fit in one frame
    await call('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1400, deviceScaleFactor: 1, mobile: false });
    await evalJs(`window.dispatchEvent(new Event('resize'))`);
    await sleep(500);
    await openTab('board');
    // Scroll the feed to its end: Sub-Master interface thread, breaker card and the completion brief in one frame
    await evalJs(`(() => {
      const f = document.querySelector('.pm-board-feed');
      if (!f) return;
      f.scrollTop = f.scrollHeight;
    })()`);
    await sleep(400);
    const bdStats = await evalJs(`(() => ({
      srcPills: [...document.querySelectorAll('.pm-src-pill')].map((b) => b.textContent),
      breakerCards: document.querySelectorAll('.pm-post-card.is-breaker').length,
      breakerBar: (() => { const b = document.querySelector('.pm-breaker-bar'); return b && !b.hidden ? b.textContent : ''; })(),
      doneBriefs: document.querySelectorAll('.pm-post-card.is-mission-done').length,
      missionMentions: [...document.querySelectorAll('.pm-mention-btn.is-mission')].map((b) => b.textContent),
    }))()`);
    console.log('BOARD_STATS:', JSON.stringify(bdStats));
    console.log('BOARD_LAYOUT:', JSON.stringify(await layoutAudit('.pm-post-card', '.pm-src-pill')));
    await shot('federation-board.png');
    await call('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false });

    // Navigation: clicking a source badge enters the child mission; double-clicking a mission box does the same.
    const nav1 = await evalJs(`(async () => {
      const b = document.querySelector('.pm-src-pill'); if (!b) return '';
      b.click(); await new Promise((r) => setTimeout(r, 400));
      return document.querySelector('.pm-title-row b')?.textContent || '';
    })()`);
    await openTab('topo');
    const nav2 = await evalJs(`(async () => {
      const b = document.querySelector('.pm-mbox[data-mission-id=${JSON.stringify(mA.id)}]'); if (!b) return '';
      b.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); await new Promise((r) => setTimeout(r, 400));
      return document.querySelector('.pm-title-row b')?.textContent || '';
    })()`);
    console.log('NAV:', JSON.stringify({ sourceBadge: nav1, dblclickBox: nav2 }));

    console.log('SETUP_FAILS:', fails.length ? fails.join('\n') : 'NONE');
    console.log('ERRORS:', errors.length ? errors.join('\n') : 'NONE');
    ws.close();
    const ok = !fails.length && !errors.length && topoStats.boxes.length === 2 && topoStats.fedEdges === 2 && topoStats.xdeps.length === 1
      && rmStats.acceptCards.includes('T1') && bdStats.breakerCards >= 1 && bdStats.srcPills.length >= 6 && nav2 === mA.name;
    console.log(ok ? 'UI_FEDERATION: PASS' : 'UI_FEDERATION: FAIL');
    process.exitCode = ok ? 0 : 1;
  } finally {
    for (const a of agents) try { a.ws.close(); } catch {}
    if (chrome) try { chrome.kill(); } catch {}
    for (const p of kids) try { p.kill(); } catch {}
    await sleep(400);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
  }
})();
