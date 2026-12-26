// UI check (文献): a throwaway server with the literature module on the fakes of e2e-literature.js (Zotero, the paper
// sources, the model), the profile drafted and confirmed and the day's push run through the API; then headless Chrome
// over CDP (login cookie injected): the 文献 window's tabs (今日 with 收下, 文献库 with a card, 知识库, 画像, 产出),
// the 深读 window (the PDF drawn, 理解 -> the model's comparison, a question -> the answer with a page link), the phone
// layout; page errors collected. Shots in test/out/shots/8x-lit-*.png.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), cp = require('child_process');
const R = path.resolve(__dirname, '..');
const WebSocket = require(R + '/node_modules/ws');
const auth = require(R + '/server/auth');
const { createFakeZotero, toWebdav } = require('./fake-zotero');
const { createFakeSources } = require('./fake-lit-sources');
const { makePdf } = require('./make-pdf');
const OUT = path.join(__dirname, 'out', 'shots'); fs.mkdirSync(OUT, { recursive: true });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-uilit-'));
const PORT = 18873, CDP = 9353;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CFG = path.join(T, 'srv', 'config.json'); fs.mkdirSync(path.dirname(CFG));
const WD = path.join(T, 'webdav'); fs.mkdirSync(WD);

const zot = createFakeZotero({ webdavDir: WD,
  collections: [{ key: 'QPUW2W6R', name: '气动隐身' }, { key: '4WQG3HZQ', name: '等离子体RCS', parent: 'QPUW2W6R' }, { key: 'JDF645IP', name: '每日文献' }],
  items: [
    { key: 'AAAAAAA1', itemType: 'journalArticle', title: 'Backward scattering of a reentry vehicle in plasma sheath', creators: [{ creatorType: 'author', lastName: 'Sun', firstName: 'Wei' }],
      publicationTitle: 'IEEE Transactions on Antennas and Propagation', ISSN: '0018-926X', DOI: '10.1109/tap.2018.1', date: '2018', abstractNote: 'plasma sheath electron density and backscattering', collections: ['QPUW2W6R'], citationKey: 'sun2018backward' },
    { key: 'ATTAAAA1', itemType: 'attachment', parentItem: 'AAAAAAA1', linkMode: 'imported_file', contentType: 'application/pdf', filename: 'sun2018.pdf' },
    { key: 'ANNAAAA1', itemType: 'annotation', parentItem: 'ATTAAAA1', annotationType: 'highlight', annotationText: 'electron density', annotationComment: '关键', annotationPageLabel: '1', annotationSortIndex: '00001' },
    { key: 'AAAAAAA2', itemType: 'journalArticle', title: 'Radar cross section of cones', creators: [{ creatorType: 'author', lastName: 'Ross', firstName: 'R.' }], date: '1990', collections: ['4WQG3HZQ'] },
  ] });
toWebdav(WD, 'ATTAAAA1', 'sun2018.pdf', makePdf(['plasma sheath electron density profile page one', 'collision frequency model page two, see Fig. 1']));
const src = createFakeSources();

const getJSON = (url, method = 'GET') => new Promise((resolve, reject) => { const r = http.request(url, { method }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }); r.on('error', reject); r.end(); });
let cookie = '';
const api = (method, p, body) => new Promise((resolve) => {
  const data = body ? JSON.stringify(body) : '';
  const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${PORT}`, 'Content-Length': Buffer.byteLength(data), Cookie: cookie } },
    (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: res.statusCode, j, h: res.headers }); }); });
  r.on('error', () => resolve({ status: 0 })); r.end(data);
});
async function until(fn, ms = 20000, step = 250) { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(step); } return v; }

(async () => {
  const zp = await zot.listen(), sp = await src.listen();
  const env = { ...process.env, AME_REMOTE_CONFIG: CFG, AME_SUMMARY_TICK_MS: '600000' };
  cp.execFileSync(process.execPath, [R + '/server/setup.js', 'init'], { env: { ...env, AME_USER: 'u', AME_PASSWORD: 'pw-123456789012' } });
  const cfg = JSON.parse(fs.readFileSync(CFG)); cfg.web.port = PORT;
  cfg.summary = { proxies: [], codex: [process.execPath, path.join(__dirname, 'fake-codex-lit.js')] };
  const base = `http://127.0.0.1:${sp}`;
  cfg.literature = { zotero: `http://127.0.0.1:${zp}`, webdavDir: WD, kbDir: path.join(T, 'kb'), refreshMs: 400, pdfWaitMs: 1500, pollMs: 250, at: '23:59', daily: 5,
    endpoints: { openalex: base + '/oa', crossref: base + '/cr', arxiv: base + '/arxiv', aiaa: base + '/aiaa', ntrs: base + '/ntrs', cn: false } };
  fs.writeFileSync(CFG, JSON.stringify(cfg));
  const errors = [], res = [];
  const chk = (n, c, x) => res.push((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' ' + JSON.stringify(x).slice(0, 600)));
  const srv = cp.spawn(process.execPath, [R + '/server/server.js'], { env, stdio: 'ignore' });
  let chrome;
  try {
    await until(async () => (await api('GET', '/login')).status === 200, 15000);
    const lg = await api('POST', '/api/login', { user: 'u', password: 'pw-123456789012', code: auth.totpAt(JSON.parse(fs.readFileSync(CFG)).totpSecret, Math.floor(Date.now() / 30000)) });
    cookie = String(lg.h['set-cookie'] || '').split(';')[0];
    const [cname, cval] = cookie.split('=');
    // the state the window shows: library mirrored, profile confirmed, write access, the day's push, one paper kept.
    // Each step is waited for generously (a busy machine takes its time) and says so when it never comes -- the
    // checks below would otherwise fail one after another for a reason that is not theirs.
    const step = async (name, fn, ms = 120000) => { const t = Date.now(); const v = await until(fn, ms); if (!v) throw new Error(`setup: ${name} did not happen within ${ms / 1000} s`); if (process.env.TEST_TIMES) console.log(`  (${name}: ${Date.now() - t} ms)`); return v; };
    await step('the library mirrored', async () => ((await api('GET', '/api/lit')).j || { zotero: {} }).zotero.items === 2);
    await api('POST', '/api/lit/profile/save', { story: '再入飞行器气动隐身：我在算等离子体鞘套对 RCS 的影响，卡在电子密度剖面怎么取，也缺验证数据。' });
    await api('POST', '/api/lit/profile/organize');
    await step('the profile organized', async () => { const r = (await api('GET', '/api/lit/profile')).j; return r.profile && r.profile.organizedAt && !r.state.running; });
    await api('POST', '/api/lit/profile/fill');
    const prof = await step('the profile filled', async () => { const r = (await api('GET', '/api/lit/profile')).j; return r.profile && r.profile.filledAt && !r.state.running && r.profile; });
    await api('POST', '/api/lit/profile/save', { questions: prof.questions, confirm: true });
    await api('POST', '/api/lit/zotero/authorize');
    await step('write access to Zotero', async () => (await api('GET', '/api/lit')).j.zotero.canWrite);
    await api('POST', '/api/lit/feed/run');
    await step('the day\'s push', async () => { const f = (await api('GET', '/api/lit/feed')).j; return !f.status.running && f.status.runs.length && f.items.length && f; });

    chrome = cp.spawn(process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', `--remote-debugging-port=${CDP}`,
      `--user-data-dir=${path.join(T, 'chrome')}`, '--no-first-run', '--no-proxy-server', '--disable-popup-blocking', 'about:blank'], { stdio: 'ignore' });
    await sleep(2000);
    const tab = await getJSON(`http://127.0.0.1:${CDP}/json/new?about:blank`, 'PUT');
    const ws = new WebSocket(tab.webSocketDebuggerUrl); await new Promise((r) => ws.on('open', r));
    let id = 0; const pending = new Map();
    ws.on('message', (m) => {
      const o = JSON.parse(m);
      if (o.id && pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); }
      if (o.method === 'Runtime.exceptionThrown') errors.push('exception: ' + JSON.stringify(o.params.exceptionDetails.exception && o.params.exceptionDetails.exception.description || o.params.exceptionDetails.text).slice(0, 300));
      if (o.method === 'Runtime.consoleAPICalled' && o.params.type === 'error') errors.push('console: ' + o.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
      if (o.method === 'Log.entryAdded' && o.params.entry.level === 'error' && !/favicon/.test(o.params.entry.url || '')) errors.push('log: ' + o.params.entry.text.slice(0, 300) + ' ' + (o.params.entry.url || ''));
    });
    const call = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expr) => (await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
    const shot = async (name) => { const r = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64')); };
    const waitFor = async (expr, ms = 15000) => { for (let i = 0; i < ms / 300; i++) { if (await evalJs(expr)) return true; await sleep(300); } return false; };
    await call('Runtime.enable'); await call('Log.enable'); await call('Page.enable'); await call('Network.enable');
    await call('Network.setCookie', { name: cname, value: cval, url: `http://127.0.0.1:${PORT}/` });
    await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3000);
    await evalJs("document.querySelectorAll('.win .tbtn.close').forEach(b => b.click())");

    // 今日
    chk('the desktop has a 文献 icon', await evalJs("[...document.querySelectorAll('.dicon')].some(b => b.textContent.includes('文献'))"), 0);
    await evalJs("[...document.querySelectorAll('.dicon')].find(b => b.textContent.includes('文献')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
    // (how many new papers are good enough varies by a paper with how the fake sources answer in time; what is left
    // of the day's five is filled with reviews -- so: at least one review with its two recall questions, not a count)
    chk('今日 in two parts; 今日入库: the new papers with why and question, to keep or pass', await waitFor("document.querySelectorAll('.lf-i').length >= 1 && document.querySelectorAll('.lf-seg').length === 2") &&
      /Q1：鞘套电子密度剖面/.test(await evalJs("document.querySelector('.lf-list').textContent")) &&
      await evalJs("(() => { const s = [...document.querySelectorAll('.lf-seg')]; const i = [...document.querySelectorAll('.lf-i')]; return s[0].classList.contains('on') && /^今日入库（\\d+）$/.test(s[0].textContent) && /^今日卡片（\\d+）$/.test(s[1].textContent) && i.some(e => e.textContent.startsWith('新文献')) && i.every(e => !e.textContent.startsWith('复习') && e.querySelector('.btn.go').textContent === '收下'); })()"),
      await evalJs("({ segs: [...document.querySelectorAll('.lf-seg')].map(b => b.textContent), kinds: [...document.querySelectorAll('.lf-i')].map(e => e.textContent.slice(0, 12)) })"));
    await evalJs("document.querySelector('.lf-seg[data-view=cards]').click()");
    chk('今日卡片: the reviews with their recall questions (nothing kept yet: no card to read)', await waitFor("[...document.querySelectorAll('.lf-i')].some(e => e.textContent.startsWith('复习'))") &&
      await evalJs("(() => { const r = [...document.querySelectorAll('.lf-i')].find(e => e.textContent.startsWith('复习')); return r.querySelectorAll('.lf-ans').length === 2 && !document.querySelector('.lf-c') && ![...document.querySelectorAll('.lf-i')].some(e => e.textContent.startsWith('新文献')); })()"),
      await evalJs("[...document.querySelectorAll('.lf-i')].map(e => e.textContent.slice(0, 12))"));
    await evalJs("document.querySelector('.lf-seg[data-view=inbox]').click()");
    chk('no stray "null" text in the list', !(await evalJs("/null/.test(document.querySelector('.lf-list').textContent)")), 0);
    await shot('80-lit-feed.png');
    // 摘要对照, and the 候选 tab (here the day has room for every good paper: nothing waits)
    chk('摘要对照: a pick\'s abstract opens as sentences beside their Chinese', await waitFor("document.querySelectorAll('.lf-abs .lit-tr span.zh').length >= 1", 25000) &&
      await evalJs("(() => { const d = document.querySelector('.lf-abs .lit-tr').closest('details'); d.open = true; d.scrollIntoView(); const r = d.querySelector('.lit-tr > div'); return /对照/.test(d.querySelector('summary').textContent) && r.children.length === 2 && /^译：/.test(r.children[1].textContent); })()"),
      await evalJs("document.querySelector('.lf-list').textContent.slice(0, 300)"));
    await shot('80b-lit-abstract.png');
    await evalJs("document.querySelector('.lit-tab[data-tab=pool]').click()");
    chk('候选: its own tab, with search and order; empty here, and says what it is for', await waitFor("[...document.querySelectorAll('.lit-pane')].some(p => !p.hidden && p.querySelector('.lp-bar input[type=search]') && p.querySelector('.lp-bar select') && /没有候选/.test(p.textContent))", 10000), await evalJs("[...document.querySelectorAll('.lit-pane')].map(p => p.textContent.slice(0, 80))"));
    await evalJs("document.querySelector('.lit-tab[data-tab=feed]').click()");
    await evalJs("[...document.querySelectorAll('.lf-i')].find(i => i.textContent.includes('RAM C-II')).querySelector('.btn.go').click()");
    chk('收下 -> the paper waits under 正在准备卡片 with its stage', await waitFor("[...document.querySelectorAll('.lf-sec')].some(s => /正在准备卡片/.test(s.querySelector('h3').textContent) && s.textContent.includes('RAM C-II')) || !!document.querySelector('.lf-pool .btn')", 15000), await evalJs("document.querySelector('.lf-list').textContent.slice(0, 400)"));
    chk('the deep card made by itself: 今日入库 says a card is ready, 今日卡片 counts it', await waitFor("[...document.querySelectorAll('.lf-pool')].some(p => /1 张卡片做好了/.test(p.textContent))", 60000), await evalJs("document.querySelector('.lf-list').textContent.slice(0, 400)"));
    await evalJs("[...document.querySelectorAll('.lf-pool')].find(p => /卡片做好了/.test(p.textContent)).querySelector('.btn').click()");
    chk('今日卡片: the kept paper as a card to read -- a deep card, its first figure as the cover, its one line', await waitFor("(() => { const c = document.querySelector('.lf-c'); const i = c && c.querySelector('.lf-cover img'); return !!i && i.complete && i.naturalWidth > 100; })()", 15000) &&
      await evalJs("(() => { const c = document.querySelector('.lf-c'); return document.querySelector('.lf-seg[data-view=cards]').classList.contains('on') && c.textContent.startsWith('深读卡') && /RAM C-II/.test(c.textContent) && /张图/.test(c.textContent) && /深读：鞘套剖面与 RCS/.test(c.querySelector('.lf-one').textContent) && c.querySelector('.lf-full').hidden; })()"),
      await evalJs("(document.querySelector('.lf-c')||{}).textContent"));
    await shot('81-lit-kept.png');
    await evalJs("[...document.querySelectorAll('.lf-c .btn')].find(b => b.textContent === '展开卡片').click()");
    chk('展开卡片: the whole card in place -- sections, the figures with their readings, page links', await waitFor("(() => { const f = document.querySelector('.lf-c .lf-full'); const i = f && f.querySelector('img.md-fig'); return !!f && !f.hidden && !!i && i.complete && i.naturalWidth > 100 && !!f.querySelector('.plink') && !f.querySelector('h1'); })()", 15000) &&
      /与我的关系/.test(await evalJs("document.querySelector('.lf-c .lf-full').textContent")) && /峰值在 60 km 附近/.test(await evalJs("document.querySelector('.lf-c .lf-full').textContent")),
      await evalJs("(document.querySelector('.lf-c .lf-full')||{}).textContent"));
    chk('展开卡片: 科学问题, and 方法 drawn as a flowchart (Mermaid, under the page\'s own rules: no eval, no outside scripts)', await waitFor("(() => { const f = document.querySelector('.lf-c .lf-full .md-flow svg'); return !!f && /分层计算反射系数/.test(f.textContent) && /不收敛/.test(f.textContent) && f.querySelectorAll('.node').length === 4; })()", 20000) &&
      /科学问题[\s\S]*问：\s*碰撞频率随高度变化时/.test(await evalJs("document.querySelector('.lf-c .lf-full').textContent")) && !(await evalJs("!!document.querySelector('.lf-c .lf-full pre code.language-mermaid')")),
      await evalJs("(document.querySelector('.lf-c .lf-full .md-flow, .lf-c .lf-full pre')||{}).outerHTML"));
    await evalJs("document.querySelector('.lf-c .lf-full .md-flow').scrollIntoView()");
    await shot('81c-lit-card-flow.png');
    await evalJs("document.querySelector('.lf-c .lf-full img.md-fig').scrollIntoView()");
    await shot('81b-lit-card-open.png');
    await evalJs("[...document.querySelectorAll('.lf-c .btn')].find(b => b.textContent === '读完了').click()");
    chk('读完了: the card leaves 待读 and is under 读过的, from where it can be put back', await waitFor("!document.querySelector('.lf-sec .lf-c') && [...document.querySelectorAll('.lf-more')].some(d => /读过的（1）/.test(d.querySelector('summary').textContent) && [...d.querySelectorAll('.btn')].some(b => b.textContent === '放回待读'))", 10000), await evalJs("document.querySelector('.lf-list').textContent.slice(0, 300)"));

    // 文献库: a paper's card
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '文献库').click()");
    await waitFor("document.querySelectorAll('.lb-i').length >= 3");
    await evalJs("[...document.querySelectorAll('.lb-i')].find(i => i.textContent.includes('RAM C-II')).click()");
    chk('文献库: the card rendered (sections, question, page links)', await waitFor("!!document.querySelector('.lb-card h2')") && /与我的关系/.test(await evalJs("document.querySelector('.lb-card').textContent")) &&
      await evalJs("!!document.querySelector('.lb-card .plink')"), await evalJs("(document.querySelector('.lb-view')||{}).textContent"));
    chk('no stray "null" text in the paper', !(await evalJs("/null/.test(document.querySelector('.lb-view').textContent)")), 0);
    chk('文献库: 读图 says the short paper was read as images (the deep card made on keeping it did that)', await waitFor("/读图：已看原图转写 全部 2 页/.test((document.querySelector('.lb-view .lv') || {}).textContent || '')"), await evalJs("(document.querySelector('.lb-view .lv')||{}).textContent"));
    await shot('82-lit-library.png');
    // 按 DOI 下载: the box above the library; a DOI pasted with words around it, the job shown until its PDF is there
    chk('按 DOI 下载: the box and the queue\'s limits above the library', await waitFor("!!document.querySelector('.ldl .ldl-in') && /一次最多 20 个 DOI/.test(document.querySelector('.ldl').textContent)"), await evalJs("(document.querySelector('.ldl')||{}).textContent"));
    await evalJs("(() => { const i = document.querySelector('.ldl-in'); i.value = '这篇 https://doi.org/10.1000/survey1。'; document.querySelector('.ldl-f .btn').click(); })()");
    chk('按 DOI 下载: submitted, then 拿到 with its title (an open copy)', await waitFor("/提交了 1 篇/.test(document.querySelector('.ldl-msg').textContent) && [...document.querySelectorAll('.ldl-i.s-done')].some(r => /Hypersonic wake/.test(r.textContent))", 30000),
      await evalJs("document.querySelector('.ldl').textContent"));
    await evalJs("document.querySelector('.ldl-done').open = true");
    await shot('82b-lit-download.png');

    // 深读卡 with its figures, and 卡片库 (before the card is changed by hand below: a card the user changed is not overwritten)
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '文献库').click()");
    await evalJs("[...document.querySelectorAll('.lb-i')].find(i => i.textContent.includes('Backward scattering')).click()"); await sleep(800);
    await evalJs("[...document.querySelectorAll('.lb-acts .btn')].find(b => /深读卡/.test(b.textContent)).click()");
    chk('深读卡: the paper\'s figure cut out of its page and shown in the card with its reading and its caption', await waitFor("(() => { const i = document.querySelector('.lb-card img.md-fig'); return !!i && i.complete && i.naturalWidth > 100; })()", 60000) &&
      /Fig\. 2 · 电子密度剖面/.test(await evalJs("document.querySelector('.lb-card').textContent")) && /峰值在 60 km 附近/.test(await evalJs("document.querySelector('.lb-card').textContent")) && /图题：Fig\. 2/.test(await evalJs("document.querySelector('.lb-card').textContent")),
      await evalJs("(document.querySelector('.lb-card')||{}).innerHTML").then((x) => String(x).slice(0, 1500)));
    await evalJs("document.querySelector('.lb-card img.md-fig').scrollIntoView()");
    await shot('86-lit-card-figure.png');
    await evalJs("document.querySelector('.lit-tab[data-tab=cards]').click()");
    chk('卡片库: every card as a tile -- the deep card with its figure as the cover, the quick card without; kinds can be told apart and filtered', await waitFor("document.querySelectorAll('.lc-i').length >= 2 && (() => { const i = document.querySelector('.lc-i .lc-cover img'); return !!i && i.complete && i.naturalWidth > 100; })()", 15000) &&
      await evalJs("(() => { const t = [...document.querySelectorAll('.lc-i')]; const d = t.find(x => x.textContent.includes('Backward scattering')), q = t.find(x => x.textContent.includes('RAM C-II')); return !!d && !!q && !!d.querySelector('.lc-cover img') && /深读卡/.test(d.textContent) && /1 张图/.test(d.textContent) && !!q.querySelector('.lc-cover img') && /深读卡/.test(q.textContent); })()") &&
      await evalJs("(() => { const s = document.querySelector('.lit-pane:not([hidden]) select'); s.value = 'quick'; s.dispatchEvent(new Event('change')); const n = document.querySelectorAll('.lc-i').length; s.value = 'figs'; s.dispatchEvent(new Event('change')); return n === 0 && document.querySelectorAll('.lc-i').length === 2; })()"),
      await evalJs("[...document.querySelectorAll('.lc-i')].map(x => x.textContent.slice(0, 80))"));
    await shot('87-lit-cards.png');
    await evalJs("[...document.querySelectorAll('.lc-i')].find(x => x.textContent.includes('Backward scattering')).click()");
    chk('a tile opens the card in 文献库', await waitFor("document.querySelector('.lit-tab.on').textContent.startsWith('文献库') && /Backward scattering/.test((document.querySelector('.lb-head h3') || {}).textContent || '')"), await evalJs("document.querySelector('.lit-tab.on').textContent"));

    // 深读
    await evalJs("[...document.querySelectorAll('.lb-i')].find(i => i.textContent.includes('Backward scattering')).click()"); await sleep(800);
    await evalJs("[...document.querySelectorAll('.lb-acts .btn')].find(b => b.textContent === '深读').click()");
    chk('深读: the PDF drawn on the left, 理解 first on the right', await waitFor("!!document.querySelector('.lr-pdf .pdf-page canvas') && !!document.querySelector('.lr-pane textarea')", 20000) &&
      await evalJs("document.querySelector('.lr-side .lit-tab.on').textContent === '理解'"), await evalJs("(document.querySelector('.lr')||{}).textContent"));
    await evalJs("(() => { const t = document.querySelector('.lr-pane textarea'); t.value = '它测了鞘套电子密度'; t.dispatchEvent(new Event('input')); })()");
    await evalJs("[...document.querySelectorAll('.lr-pane .btn.go')].find(b => b.textContent.includes('对照原文')).click()");
    chk('理解 -> the comparison with the paper and what was missed, no question back', await waitFor("!!document.querySelector('.lr-fb') && document.querySelector('.lr-fb').textContent.includes('你可能漏了') && !document.querySelector('.lr-fb').textContent.includes('反问')", 25000), await evalJs("document.querySelector('.lr-pane').textContent"));
    chk('深读: the first question had the paper read as images; the box shows it done', await waitFor("/已看原图转写 全部 2 页/.test((document.querySelector('.lr-side .lv') || {}).textContent || '')", 40000), await evalJs("(document.querySelector('.lr-side .lv')||{}).textContent"));
    await evalJs("[...document.querySelectorAll('.lr-side .lv .btn')].find(b => b.textContent === '看这一页的转写').click()");
    chk('深读: the transcription of the page shown, with its equation drawn', await waitFor("/第 1 页的转写/.test((document.querySelector('.lr-side .lv-md') || {}).textContent || '') && !!document.querySelector('.lr-side .lv-md .katex')"), await evalJs("(document.querySelector('.lr-side .lv-md')||{}).innerHTML"));
    await shot('83-lit-understand.png');
    await evalJs("[...document.querySelectorAll('.lr-side .lit-tab')].find(b => b.textContent === '对话').click()"); await sleep(300);
    await evalJs("(() => { const t = document.querySelector('.lr-q'); t.value = 'collision frequency 怎么取？'; t.dispatchEvent(new Event('input')); })()");
    await evalJs("[...document.querySelectorAll('.lr-box .btn.go')].find(b => b.textContent === '问').click()");
    chk('对话: the answer with a clickable page reference', await waitFor("!!document.querySelector('.lr-ai .plink')", 25000), await evalJs("document.querySelector('.lr-pane').textContent"));
    await evalJs("document.querySelector('.lr-ai .plink').click()"); await sleep(600);
    chk('the page link moves the PDF', (await evalJs("document.querySelector('.pdf-no').value")) === '1', await evalJs("document.querySelector('.pdf-no').value"));
    await shot('84-lit-reader.png');
    // the bar between the PDF and the side: dragged, the side gets wider; the width is kept
    const sideW = () => evalJs("document.querySelector('.lr-side').offsetWidth");
    const zoom = await evalJs("(() => { const s = document.querySelector('.lr-side'); return s.getBoundingClientRect().width / s.offsetWidth; })()");
    const w0 = await sideW();
    await evalJs("(() => { const s = document.querySelector('.lr-split'), r = s.getBoundingClientRect(), ev = (t, x) => s.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerId: 7, clientX: x, clientY: r.top + 40 })); ev('pointerdown', r.left + 3); ev('pointermove', r.left - 77); ev('pointerup', r.left + 3 - 120 * " + zoom + "); })()");
    const w1 = await sideW();
    chk('深读: the bar between the two columns is dragged -- the side gets as much wider, and the width is remembered', w0 === 440 && w1 === w0 + 120 && (await evalJs("localStorage.getItem('lit.reader.side')")) === String(w1), [w0, w1]);
    await evalJs("document.querySelector('.lr-split').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
    chk('a double click puts it back', (await sideW()) === 440 && (await evalJs("localStorage.getItem('lit.reader.side')")) === null, await sideW());

    chk('深读: 下载 shown once the PDF is there, pointing at the PDF as a file', await evalJs("(() => { const b = document.querySelector('.lr-dl'); return !!b && !b.hidden && b.offsetWidth > 0; })()"));

    // 笔记: the third column -- a typed note with the passage selected in the PDF, one written by hand, 认字, into 重要计划
    const pdfW0 = await evalJs("document.querySelector('.lr-pdf').offsetWidth");
    await evalJs("document.querySelector('.lr-nb').click()");
    await sleep(200);
    chk('笔记: the button opens a third column beside the side, remembered; the PDF keeps room to be read (the window grows)', await waitFor("!!document.querySelector('.lr.notes .lr-notes .ln') && document.querySelector('.lr-notes').offsetWidth > 250") &&
      (await evalJs("document.querySelector('.lr-pdf').offsetWidth")) >= Math.min(400, pdfW0) - 2 && !/null/.test(await evalJs("document.querySelector('.ln-new').textContent")) &&
      (await evalJs("localStorage.getItem('lit.reader.notes')")) === '1' && /读的时候随手记/.test(await evalJs("document.querySelector('.ln-list').textContent")), await evalJs("({ pdf: document.querySelector('.lr-pdf').offsetWidth, side: document.querySelector('.lr-side').offsetWidth, notes: document.querySelector('.lr-notes').offsetWidth, win: document.querySelector('.lr').closest('.win').offsetWidth, desk: document.querySelector('.lr').closest('.win').parentElement.clientWidth })"), pdfW0);
    await evalJs("(() => { const t = [...document.querySelectorAll('.lr-pdf .textLayer span')].find(s => /\\w{4}/.test(s.textContent)); const r = document.createRange(); r.selectNodeContents(t); const s = document.getSelection(); s.removeAllRanges(); s.addRange(r); })()");
    await sleep(300);
    chk('the passage selected in the PDF is shown as going with the note', /会带上选中的/.test(await evalJs("document.querySelector('.ln-sel').textContent")), await evalJs("document.querySelector('.ln-sel').textContent"));
    await evalJs("(() => { const t = document.querySelector('.ln-ta'); t.value = '这里的碰撞频率 $\\\\nu$ 要和我的仿真对比'; t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })); })()");
    chk('Ctrl+Enter: the note is kept with its page and the passage, its formula drawn', await waitFor("(() => { const i = document.querySelector('.ln-i'); return !!i && /p\\.\\d/.test(i.querySelector('.ln-pg').textContent) && !!i.querySelector('.ln-q') && !!i.querySelector('.katex') && /仿真对比/.test(i.textContent); })()", 10000) &&
      (await evalJs("document.querySelector('.ln-ta').value")) === '', await evalJs("document.querySelector('.ln-list').textContent"));
    await evalJs("document.getSelection().removeAllRanges(); [...document.querySelectorAll('.ln-head .lit-tab')].find(b => b.textContent === '手写').click()");
    chk('手写: a pad to write on, with its tools', await waitFor("(() => { const p = document.querySelector('.ln-pad'); return !p.hidden && p.querySelector('.bd-surface').offsetHeight > 100 && p.querySelectorAll('.bd-sw').length === 4; })()"), await evalJs("document.querySelector('.ln-new').outerHTML.slice(0, 300)"));
    await evalJs(`(() => { const el = document.querySelector('.ln-pad .bd-surface'), r = el.getBoundingClientRect();
      const ev = (type, x, y, buttons) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 31, pointerType: 'mouse', button: type === 'pointermove' ? -1 : 0, buttons, clientX: r.left + x, clientY: r.top + y, pressure: buttons ? 0.5 : 0 }));
      ev('pointerdown', 30, 40, 1); for (let x = 35; x <= 200; x += 5) ev('pointermove', x, 40 + Math.sin(x / 15) * 20, 1); ev('pointerup', 200, 40, 0); })()`);
    await sleep(200);
    await evalJs("[...document.querySelectorAll('.ln-new .btn')].find(b => b.textContent === '记下').click()");
    chk('the note by hand is kept as its picture', await waitFor("(() => { const i = document.querySelectorAll('.ln-i')[1]; const g = i && i.querySelector('img.ln-img'); return !!g && g.complete && g.naturalWidth > 50; })()", 10000), await evalJs("document.querySelector('.ln-list').innerHTML.slice(0, 600)"));
    await shot('84b-lit-notes.png');
    await evalJs("[...document.querySelectorAll('.ln-i')[1].querySelectorAll('.btn')].find(b => b.textContent === '列入待办').click()");
    chk('列入待办: read into type first, then in 重要计划 -- the note says so, the todo opens the paper again', await waitFor("(() => { const i = document.querySelectorAll('.ln-i')[1]; return /已在重要计划/.test(i.textContent) && /认字：/.test(i.textContent) && /鞘套厚度/.test(i.textContent); })()", 20000) &&
      await waitFor("[...document.querySelectorAll('#todowidget .td-i')].some(t => /鞘套厚度/.test(t.textContent) && /打开文献/.test(t.textContent))", 5000), await evalJs("document.querySelectorAll('.ln-i')[1].textContent"));
    await evalJs("[...document.querySelectorAll('.ln-i')[0].querySelectorAll('.btn')].find(b => b.textContent === '改').click()");
    chk('改: the note back in the box', /仿真对比/.test(await evalJs("document.querySelector('.ln-ta').value")) && (await evalJs("[...document.querySelectorAll('.ln-new .btn')].map(b => b.textContent).join()")).includes('改好了'), await evalJs("document.querySelector('.ln-ta').value"));
    await evalJs("[...document.querySelectorAll('.ln-new .btn')].find(b => b.textContent === '不改了').click()");
    await evalJs("document.querySelector('.lr-nb').click()");
    chk('the button closes the column again', await waitFor("!document.querySelector('.lr.notes') && document.querySelector('.lr-notes').offsetWidth === 0") && (await evalJs("localStorage.getItem('lit.reader.notes')")) === '0');
    // 批注: select -> the bar -> a highlight in Zotero; a click on it -> comment, underline, delete; 便签; Ctrl + wheel zooms the PDF
    await evalJs("(() => { const i = document.querySelector('.lr-pdf .pdf-no'); i.value = 1; i.dispatchEvent(new Event('change')); })()");
    await waitFor("!!document.querySelector('.lr-pdf .pdf-page[data-n=\"1\"] .textLayer span')");
    await evalJs(`(() => { const s = document.querySelector('.lr-pdf .pdf-page[data-n="1"] .textLayer span'); const r = document.createRange(); r.selectNodeContents(s); getSelection().removeAllRanges(); getSelection().addRange(r);
      const b = s.getBoundingClientRect(); s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: b.right, clientY: b.bottom })); })()`);
    chk('批注: text selected in the PDF -> a bar with Zotero\'s colours, 下划线, 加评论', await waitFor("document.querySelectorAll('.pa-bar .pa-dot').length === 5 && /下划线/.test(document.querySelector('.pa-bar').textContent)"),
      await evalJs("(document.querySelector('.pa-bar') || {}).outerHTML"));
    await evalJs("document.querySelector('.pa-bar .pa-dot[title=\"绿色高亮\"]').click()");
    const hl = await until(async () => [...zot.objs.values()].find((o) => o.itemType === 'annotation' && o.annotationType === 'highlight' && o.annotationColor === '#5fb236'), 8000);
    chk('...a green highlight: in Zotero under the PDF with the text and its place, drawn on the page', !!hl && hl.parentItem === 'ATTAAAA1' && /plasma sheath/.test(hl.annotationText) && JSON.parse(hl.annotationPosition).rects.length >= 1 &&
      await waitFor("!!document.querySelector('.lr-pdf .pdf-page[data-n=\"1\"] .pa-hl') && !document.querySelector('.pa-bar')"), hl);
    await evalJs("getSelection().removeAllRanges()");
    await evalJs("(() => { const e = document.querySelector('.lr-pdf .pa-hl'), b = e.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2; const p = document.querySelector('.lr-pdf .pdf-pages'); let t = document.elementFromPoint(x, y); if (!t || !p.contains(t)) t = e.closest('.pdf-page'); t.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: x, clientY: y })); })()");
    chk('...a click on it: its box with the text', await waitFor("!!document.querySelector('.pa-pop .pa-q') && /plasma sheath/.test(document.querySelector('.pa-pop .pa-q').textContent)"));
    await evalJs("(() => { const t = document.querySelector('.pa-pop textarea'); t.value = '对比我的仿真'; [...document.querySelectorAll('.pa-pop .btn')].find(b => b.textContent === '保存评论').click(); })()");
    chk('...its comment kept in Zotero, marked on the page', !!(await until(async () => zot.objs.get(hl.key).annotationComment === '对比我的仿真', 5000)) && await waitFor("!!document.querySelector('.lr-pdf .pa-cm')"));
    await evalJs("[...document.querySelectorAll('.pa-pop .btn')].find(b => b.textContent === '改成下划线').click()");
    chk('...turned into an underline', !!(await until(async () => zot.objs.get(hl.key).annotationType === 'underline', 5000)) && await waitFor("!!document.querySelector('.lr-pdf .pa-ul') && !document.querySelector('.lr-pdf .pa-hl')"));
    await evalJs("document.querySelector('.pa-pop .pa-x').click()");
    await evalJs("[...document.querySelectorAll('.lr-pdf .pdf-bar .btn')].find(b => b.textContent === '便签').click()");
    await evalJs(`(() => { const p = document.querySelector('.lr-pdf .pdf-page[data-n="1"]'), b = p.getBoundingClientRect(); p.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: b.left + b.width * 0.75, clientY: b.top + 40 })); })()`);
    chk('便签: a click on the page asks for what to write', await waitFor("/新便签/.test((document.querySelector('.pa-pop') || {}).textContent || '')"));
    await evalJs("(() => { const t = document.querySelector('.pa-pop textarea'); t.value = '这里和 RAM C 对比'; [...document.querySelectorAll('.pa-pop .btn')].find(b => b.textContent === '放上便签').click(); })()");
    const nt = await until(async () => [...zot.objs.values()].find((o) => o.itemType === 'annotation' && o.annotationType === 'note'), 5000);
    chk('...the note in Zotero (a 22-point square where it was clicked), shown on the page', !!nt && nt.annotationComment === '这里和 RAM C 对比' && (() => { const r = JSON.parse(nt.annotationPosition).rects[0]; return Math.round(r[2] - r[0]) === 22; })() &&
      await waitFor("!!document.querySelector('.lr-pdf .pa-note') && !document.querySelector('.pa-pop')"), nt);
    await shot('84e-lit-annots.png');
    const pw0 = await evalJs("document.querySelector('.lr-pdf .pdf-page').offsetWidth");
    const wheelHeld = await evalJs("(() => { const p = document.querySelector('.lr-pdf .pdf-pages'), b = p.getBoundingClientRect(); return !p.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -300, clientX: b.left + 120, clientY: b.top + 120 })); })()");
    await sleep(700);
    const pw1 = await evalJs("document.querySelector('.lr-pdf .pdf-page').offsetWidth");
    chk('Ctrl + wheel over the PDF zooms the PDF, not the page (the annotations drawn again at that size)', wheelHeld && pw1 > pw0 * 1.5 && await waitFor("!!document.querySelector('.lr-pdf .pa-note') && !!document.querySelector('.lr-pdf .pa-ul')"), [wheelHeld, pw0, pw1]);
    await evalJs("[...document.querySelectorAll('.lr-pdf .pdf-bar .btn')].find(b => b.textContent === '适合宽度').click()");
    await waitFor("!!document.querySelector('.lr-pdf .pa-ul')");
    await evalJs("(() => { const e = document.querySelector('.lr-pdf .pa-ul'), b = e.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2; const p = document.querySelector('.lr-pdf .pdf-pages'); let t = document.elementFromPoint(x, y); if (!t || !p.contains(t)) t = e.closest('.pdf-page'); t.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: x, clientY: y })); })()");
    await waitFor("!!document.querySelector('.pa-pop .pa-del')");
    await evalJs("document.querySelector('.pa-pop .pa-del').click()"); await evalJs("document.querySelector('.pa-pop .pa-del').click()");
    chk('删除 (asked once more): gone from Zotero and the page', !!(await until(async () => !zot.objs.has(hl.key), 5000)) && await waitFor("!document.querySelector('.lr-pdf .pa-ul') && !document.querySelector('.pa-pop')"));
    if (nt) await api('POST', '/api/lit/annots/delete', { key: 'AAAAAAA1', id: nt.key });

    // 拆分: the PDF in a browser window of its own -- the page, the selection and the jumps go between the two
    await evalJs("document.querySelector('.lr-sb').click()");
    const pop = await until(async () => (await getJSON(`http://127.0.0.1:${CDP}/json/list`)).find((t) => t.type === 'page' && /\/lit-pdf\?key=AAAAAAA1/.test(t.url)), 10000);
    chk('拆分: the PDF opens in a browser window of its own', !!pop);
    if (pop) {
      const pws = new WebSocket(pop.webSocketDebuggerUrl); await new Promise((r) => pws.on('open', r));
      let pid = 0; const pend = new Map();
      pws.on('message', (m) => { const o = JSON.parse(m); if (o.id && pend.has(o.id)) { pend.get(o.id)(o); pend.delete(o.id); } if (o.method === 'Runtime.exceptionThrown') errors.push('PDF window: ' + JSON.stringify(o.params.exceptionDetails.exception && o.params.exceptionDetails.exception.description || o.params.exceptionDetails.text).slice(0, 300)); });
      const pcall = (method, params = {}) => new Promise((r) => { const i = ++pid; pend.set(i, r); pws.send(JSON.stringify({ id: i, method, params })); });
      const pEval = async (expr) => ((await pcall('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result || {}).value;
      const pWait = async (expr, ms = 15000) => { for (let i = 0; i < ms / 300; i++) { if (await pEval(expr)) return true; await sleep(300); } return false; };
      await pcall('Runtime.enable');
      chk('拆分: the PDF drawn there (titled with the paper), here only the side -- as wide as the window', await pWait("!!document.querySelector('.pdf-page canvas') && /Backward scattering/.test(document.title)") &&
        await waitFor("!!document.querySelector('.lr.split') && document.querySelector('.lr-pdf').offsetWidth === 0 && document.querySelector('.lr-sb').textContent === '收回 PDF' && document.querySelector('.lr-side').offsetWidth > 700"),
        await evalJs("[document.querySelector('.lr').className, document.querySelector('.lr-side').offsetWidth]"));
      await pWait("!!document.querySelector('.pdf-page[data-n=\"1\"] .textLayer span')");
      await pEval("(() => { const s = document.querySelector('.pdf-page[data-n=\"1\"] .textLayer span'); const r = document.createRange(); r.selectNodeContents(s); getSelection().removeAllRanges(); getSelection().addRange(r); })()");
      chk('拆分: text selected in the PDF window is what a question here goes with', await waitFor("/会带上选中的：plasma sheath/.test(document.querySelector('.lr-sel').textContent)"), await evalJs("document.querySelector('.lr-sel').textContent"));
      await pEval("(() => { getSelection().removeAllRanges(); const i = document.querySelector('.pdf-no'); i.value = 2; i.dispatchEvent(new Event('change')); })()");
      chk('拆分: the page turned there is the page here', await waitFor("/当前第 2 页/.test(document.querySelector('.lr-sel').textContent)"), await evalJs("document.querySelector('.lr-sel').textContent"));
      chk('拆分: the PDF window keeps the pages to its width', await pWait("(() => { const p = document.querySelector('.pdf-pages'), g = document.querySelector('.pdf-page'); return g.offsetWidth <= p.clientWidth && g.offsetWidth > p.clientWidth * 0.8; })()", 5000),
        await pEval("[document.querySelector('.pdf-page').offsetWidth, document.querySelector('.pdf-pages').clientWidth]"));
      await shot('84c-lit-split.png');
      const ps = await pcall('Page.captureScreenshot', { format: 'png' }); if (ps.result) fs.writeFileSync(path.join(OUT, '84d-lit-split-pdf.png'), Buffer.from(ps.result.data, 'base64'));
      await evalJs("document.querySelector('.lr-ai .plink').click()");
      chk('拆分: a page link here turns the page there', await pWait("document.querySelector('.pdf-no').value === '1'"), await pEval("document.querySelector('.pdf-no').value"));
      await evalJs("document.querySelector('.lr-sb').click()");
      chk('收回 PDF: that window closes, the PDF is back on the left', !!(await until(async () => !(await getJSON(`http://127.0.0.1:${CDP}/json/list`)).some((t) => /\/lit-pdf/.test(t.url)), 8000)) &&
        await waitFor("!document.querySelector('.lr.split') && document.querySelector('.lr-pdf').offsetWidth > 300 && document.querySelector('.lr-sb').textContent === '拆分'"));
      try { pws.close(); } catch {}
    }
    await evalJs("[...document.querySelectorAll('.lr-box .btn')].find(b => b.textContent === '沉淀到卡片').click()");
    await sleep(2500);

    // 知识库: the proposals from 沉淀
    await evalJs("[...document.querySelectorAll('.win')].forEach(w => { const t = w.querySelector('.title'); if (t && t.textContent.startsWith('深读')) w.querySelector('.tbtn.close').click(); })");
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent.startsWith('知识库')).click()");
    chk('知识库: the proposals listed; one opened shows the change line by line', await waitFor("[...document.querySelectorAll('.lk-left .lb-i')].some(i => i.textContent.includes('沉淀'))") &&
      (await evalJs("[...document.querySelectorAll('.lk-left .lb-i')].find(i => i.textContent.includes('沉淀')).click(), true")) && await waitFor("!!document.querySelector('.lk-diff .d.add')"), await evalJs("document.querySelector('.lk-left').textContent"));
    await shot('85-lit-kb.png');
    await evalJs("[...document.querySelectorAll('.lk-view .btn.go')].find(b => b.textContent === '接受').click()");
    chk('接受 -> written', await waitFor("document.querySelector('.lk-view').textContent.includes('已写入')"), await evalJs("document.querySelector('.lk-view').textContent"));

    // 画像 and 产出
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '画像').click()");
    chk('画像: the yield of each way of finding is shown (not on 今日 any more)', await waitFor("!!document.querySelector('.lp .lf-yield, .lf-yield') && !document.querySelector('.lf-yield').hidden && /期刊/.test(document.querySelector('.lf-yield').textContent) && /够格 1/.test(document.querySelector('.lf-yield').textContent)"),
      await evalJs("(document.querySelector('.lf-yield')||{}).textContent"));
    chk('画像: the main line, the branches with coverage and their papers by title, a suggestion to take or drop', await waitFor("!!document.querySelector('.lp-t')") &&
      /再入飞行器气动隐身/.test(await evalJs("document.querySelector('.lp textarea').value")) && /总目标/.test(await evalJs("document.querySelectorAll('.lp textarea')[1].value")) && await evalJs("!!document.querySelector('.lp-unclear li')") && await evalJs("[...document.querySelectorAll('.lp-papers a')].some(a => a.textContent.startsWith('Backward scattering'))") &&
      await evalJs("!!document.querySelector('.tag.cov.thin')") && await evalJs("document.querySelectorAll('.lp-sug').length === 1") && !(await evalJs("/[A-Z0-9]{8}/.test(document.querySelector('.lp-ts').textContent)")),
      await evalJs("(document.querySelector('.lp')||{}).textContent"));
    chk('画像: each question with its dimension, where the field stands, and its papers (the library\x27s open in 文献库, new ones by link)',
      await evalJs("[...document.querySelectorAll('.lp-dim')].map(x => x.value).join() === '贴合工作,领域前沿,方法与验证'") && /领域现状/.test(await evalJs("document.querySelector('.lp-qd').textContent")) &&
      await evalJs("!!document.querySelector('.lp-qd a[href^=\"http\"]') && [...document.querySelectorAll('.lp-qd a')].some(a => a.textContent.startsWith('Backward scattering'))"),
      await evalJs("(document.querySelector('.lp-qs')||{}).textContent"));
    chk('no stray "null" text on the profile page', !(await evalJs("/null/.test(document.querySelector('.lp').textContent)")), 0);
    chk('画像: the questions editable, the follow lists', await waitFor("document.querySelectorAll('.lp-q').length === 3") && /0018-926X/.test(await evalJs("[...document.querySelectorAll('.lp textarea')].map(t => t.value).join(' ')")), await evalJs("document.querySelector('.lp').textContent"));
    await shot('86-lit-profile.png');
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '产出').click()");
    // 回顾
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent.startsWith('回顾')).click()");
    chk('回顾: the history of the questions as a tree before any review', await waitFor("document.querySelectorAll('.lrv-tree > .lrv-n').length >= 3"), await evalJs("(document.querySelector('.lrv')||{}).textContent"));
    await evalJs("[...document.querySelectorAll('.lit-pane:not([hidden]) .lit-sub .btn')].find(b => b.textContent === '月度回顾').click()");
    chk('回顾: a monthly review to approve -- progress, the changes with their reasons, the tab counts it', await waitFor("document.querySelectorAll('.lrv-c').length === 4 && document.querySelectorAll('.lrv-p').length >= 3", 30000) &&
      await waitFor("[...document.querySelectorAll('.lit-tab')].some(b => b.textContent === '回顾（1）')") && /理由：已经有两种来源了/.test(await evalJs("document.querySelector('.lrv-r').textContent")), await evalJs("(document.querySelector('.lrv')||{}).textContent"));
    await evalJs("(() => { const c = document.querySelectorAll('.lrv-c')[0]; const t = c.querySelector('textarea'); t.value = '界面里改写的问题'; t.dispatchEvent(new Event('input')); [...c.querySelectorAll('.btn')].find(b => b.textContent === '接受').click(); })()");
    await waitFor("document.querySelectorAll('.lrv-c.accepted').length === 1");
    await evalJs("[...document.querySelectorAll('.lrv-c')[1].querySelectorAll('.btn')].find(b => b.textContent === '接受').click()");
    await waitFor("document.querySelectorAll('.lrv-c.accepted').length === 2");
    await shot('87-lit-review.png');
    await evalJs("[...document.querySelectorAll('.lrv-end .btn')].find(b => b.textContent.startsWith('应用接受的 2 条')).click()");
    chk('回顾: applied -- the reworded question and the two split from another are in the tree, the review is filed', await waitFor("/界面里改写的问题/.test(document.querySelector('.lrv-tree').textContent) && document.querySelectorAll('.lrv-tree ul .lrv-n').length === 2 && /采纳了 2.4 条/.test(document.querySelector('.lrv').textContent)", 20000),
      await evalJs("(document.querySelector('.lrv')||{}).textContent"));
    chk('no stray "null" text on the review page', !(await evalJs("/null|undefined/.test(document.querySelector('.lrv').textContent)")), 0);
    await shot('88-lit-review-done.png');
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '产出').click()");
    chk('产出: the verdict and the counts', await waitFor("!!document.querySelector('.ls-v')") && /写下自己的理解/.test(await evalJs("document.querySelectorAll('.lp')[1].textContent")), await evalJs("document.body.textContent.slice(-400)"));
    await shot('87-lit-stats.png');

    // 项目文献: a project of 项目管理 picked in the download box -> the papers also in Zotero's 项目文献/<项目名>, each
    // with its card (deep: the PDF there; quick: none to be had); 卡片库 filtered by the project
    chk('项目管理: a project made', (await api('POST', '/api/mesh/project', { name: 'CEM-PO 物理光学' })).j.ok, 0);
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '文献库').click()");
    chk('按 DOI 下载: the project picker lists 项目管理\'s projects', await waitFor("(() => { const s = document.querySelector('.ldl-p'); return !!s && !s.hidden && [...s.options].some(o => o.value === 'CEM-PO 物理光学'); })()"),
      await evalJs("(document.querySelector('.ldl-p')||{}).outerHTML"));
    await evalJs("(() => { const s = document.querySelector('.ldl-p'); s.value = 'CEM-PO 物理光学'; const i = document.querySelector('.ldl-in'); i.value = '10.1000/survey1 10.1000/stocks'; document.querySelector('.ldl-f .btn').click(); })()");
    chk('按 DOI 下载 with a project: said so, the jobs tagged with it', await waitFor("/归入项目「CEM-PO 物理光学」/.test(document.querySelector('.ldl-msg').textContent) && document.querySelectorAll('.ldl-i .ldl-proj').length >= 1", 30000),
      await evalJs("document.querySelector('.ldl').textContent"));
    const proj = await until(async () => { const r = await api('GET', '/api/lit/projects'); const p = r.j && (r.j.items || []).find((x) => x.name === 'CEM-PO 物理光学'); return p && p.n === 2 && p.deep >= 1 && p.quick >= 1 ? p : null; }, 90000, 1000);
    chk('项目文献: both papers in 项目文献/CEM-PO 物理光学, the one with a PDF with its deep card, the other with its quick card', !!proj, await api('GET', '/api/lit/projects').then((r) => r.j));
    chk('Zotero: the folder under 项目文献, the papers kept in 文献下载 too', await (async () => { const cols = (await api('GET', '/api/lit/collections')).j.items; const top = cols.find((c) => c.name === '项目文献'), sub = cols.find((c) => c.name === 'CEM-PO 物理光学');
      const lib = (await api('GET', '/api/lit/library?col=' + (sub ? sub.key : ''))).j.items; return !!top && !!sub && sub.parent === top.key && lib.length === 2 && lib.every((it) => it.collections.length >= 2); })(), 0);
    await evalJs("document.querySelector('.ldl-done') && (document.querySelector('.ldl-done').open = true)"); await sleep(400);
    await evalJs("document.querySelector('.ldl').scrollIntoView()");
    await shot('82c-lit-download-project.png');
    await evalJs("document.querySelector('.lit-tab[data-tab=cards]').click()");
    chk('卡片库: the project picker; picked, only its cards, each tagged with it', await waitFor("(() => { const s = [...document.querySelectorAll('.lit-pane:not([hidden]) select')].find(x => [...x.options].some(o => o.value === 'CEM-PO 物理光学')); if (!s || s.hidden) return false; const k = document.querySelector('.lit-pane:not([hidden]) select'); k.value = ''; s.value = 'CEM-PO 物理光学'; s.dispatchEvent(new Event('change')); const t = [...document.querySelectorAll('.lc-i')]; return t.length === 2 && t.every(x => !!x.querySelector('.tag.proj')); })()", 20000),
      await evalJs("[...document.querySelectorAll('.lc-i')].map(x => x.textContent.slice(0, 100))"));
    await shot('87b-lit-cards-project.png');

    // 标签: labels on papers (Zotero tags "#..."): on the job, in the library's list, and its filter
    const tg = await api('POST', '/api/lit/download', { text: '10.1000/stocks', tags: ['物理光学', '算例'] });
    chk('标签: taken with the download, "#" added', tg.j && tg.j.ok && (tg.j.tags || []).join() === '#物理光学,#算例', tg.j);
    chk('标签: on the paper in Zotero, listed with their counts', !!(await until(async () => { const r = await api('GET', '/api/lit/tags'); return r.j && (r.j.items || []).some((x) => x.tag === '#物理光学' && x.n === 1); }, 30000, 500)), (await api('GET', '/api/lit/tags')).j);
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '文献库').click()");
    chk('文献库: the label filter; picked, only the labelled paper, its labels shown', await waitFor("(() => { const s = document.querySelector('.lb-lab'); if (!s || s.hidden || ![...s.options].some(o => o.value === '#物理光学')) return false; document.querySelector('.lb-col').value = ''; s.value = '#物理光学'; s.dispatchEvent(new Event('change')); const t = [...document.querySelectorAll('.lit-pane:not([hidden]) .lb-list .lb-i')]; return t.length === 1 && t[0].querySelectorAll('.tag.lab').length === 2; })()", 20000),
      await evalJs("[...document.querySelectorAll('.lit-pane:not([hidden]) .lb-list .lb-i')].map(x => x.textContent.slice(0, 120))"));
    chk('按 DOI 下载: the job shows its labels', await waitFor("[...document.querySelectorAll('.ldl-i .ldl-lab')].some(x => x.textContent === '#物理光学')", 15000), await evalJs("document.querySelector('.ldl').textContent"));
    await evalJs("document.querySelector('.ldl-done') && (document.querySelector('.ldl-done').open = true)"); await sleep(300);
    await shot('82d-lit-labels.png');

    // 控制面板 › 文献, from the 文献 window's 设置
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '设置').click()");
    chk('设置 opens 控制面板 › 文献: the keys (not shown whole), the contact address, the push numbers', await waitFor("!!document.querySelector('.lset input[type=password]')") &&
      /Semantic Scholar/.test(await evalJs("document.querySelector('.lset').textContent")) && /每天最多/.test(await evalJs("document.querySelector('.lset').textContent")) &&
      await evalJs("document.querySelectorAll('.lset input[type=password]').length === 2 && [...document.querySelectorAll('.lset input[type=password]')].every(i => i.value === '')"), await evalJs("(document.querySelector('.lset')||{}).textContent"));
    await evalJs("(() => { const b = document.querySelectorAll('.lset input[type=password]')[0]; b.value = 'S2UIKEY99999'; })()");
    await evalJs("[...document.querySelectorAll('.lset .btn.go')].find(b => b.textContent === '保存').click()");
    chk('a key saved from the page shows as set, its end only', await waitFor("/已填写（末 4 位 9999/.test(document.querySelectorAll('.lset input[type=password]')[0].placeholder)"), await evalJs("document.querySelectorAll('.lset input[type=password]')[0].placeholder"));
    await shot('89-lit-settings.png');
    await evalJs("[...document.querySelectorAll('.win')].forEach(w => { const t = w.querySelector('.title'); if (t && t.textContent.startsWith('控制面板')) w.querySelector('.tbtn.close').click(); })");
    // Include a mix of missing DOI, a duplicate and two actionable papers.
    for (const [key, title, DOI, date] of [
      ['GAPTEST1', 'Non-equilibrium plasma distribution in the wake of a slender blunted-nose cone in hypersonic flight and its effect on the radar cross section', '10.1016/j.ast.2024.109699', '2024'],
      ['GAPTEST2', 'New expressions for equivalent edge currents', '10.1109/isape.2000.894790', '2000'],
      ['GAPTEST3', 'New expressions for equivalent edge currents', '10.1109/isape.2000.894790', '2000'],
      ['GAPTEST4', '基于拉氏变换原理的三维磁化等离子体电磁散射 FDTD 分析', '', '2013'],
      ['GAPTEST5', 'Compact 0.5–18 GHz double-ridged guide horn antenna', '10.1049/mia2.12058', '2021'],
    ]) zot.objs.set(key, { key, title, DOI, date, version: 1, itemType: 'journalArticle', collections: ['QPUW2W6R'], dateAdded: '2026-12-25T03:00:00Z' });
    zot.addPdf('GAPTEST3', 'edges.pdf', makePdf(['edge currents']));
    await api('POST', '/api/lit/zotero/refresh');
    await evalJs("document.querySelector('[data-tab=gaps]').click()");
    const gap = key => ".lg-row[data-key=" + key + "]";
    chk('待补全文: duplicates and papers without DOI cannot be bulk queued', await waitFor("!!document.querySelector('.lg-row[data-key=GAPTEST2] input:disabled') && !!document.querySelector('.lg-row[data-key=GAPTEST4] input:disabled')"), 0);
    await evalJs("(() => {const c=document.querySelector('.lg-filters select[aria-label=分类]');c.value='QPUW2W6R';c.dispatchEvent(new Event('change'))})()");
    chk('待补全文: one click shows only eligible papers in the filter', await evalJs("document.querySelector('.lg-actions button').textContent === '一键补齐（2）'"), 0);
    await shot('82d-lit-gaps.png');
    await evalJs("document.querySelector('.lg-row[data-key=GAPTEST1] input').click()");
    chk('待补全文: bulk chooses only resolvable DOIs', await evalJs("!!document.querySelector('.lg-row[data-key=GAPTEST1] input:checked')"), 0);
    chk('待补全文: explicit selection narrows the scope', await evalJs("document.querySelector('.lg-actions button').textContent === '补齐所选（1）'"), 0);
    const skip = "document.querySelector('" + gap('GAPTEST4') + " .lg-ops button:last-child').click()";
    await evalJs(skip);
    chk('待补全文: ignore hides the record', await waitFor("!document.querySelector('.lg-row[data-key=GAPTEST4]')"), 0);
    const scope = v => evalJs("(() => {const s=document.querySelector('.lg-filters select');s.value='" + v + "';s.dispatchEvent(new Event('change'))})()");
    await scope('ignored');
    await evalJs(skip);
    chk('待补全文: restore clears ignored list', await waitFor("!document.querySelector('.lg-row[data-key=GAPTEST4]')"), 0);
    await scope('');
    // phone
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 2, mobile: true });
    await sleep(800);
    await shot('82e-lit-gaps-phone.png');
    chk('待补全文: phone rows fit the viewport', await evalJs("document.querySelector('.lg-list').scrollWidth <= document.querySelector('.lg-list').clientWidth"), 0);
    await evalJs("document.querySelector('.lg-actions button').click()");
    chk('待补全文: one click queues the two reviewed papers only', await waitFor("document.querySelector('.lg-message').textContent.includes('已排队 2 / 2')"), 0);
    await evalJs("[...document.querySelectorAll('.lit-tab')].find(b => b.textContent === '文献库').click()"); await sleep(600);
    chk('phone: the list first, a paper replaces it with a way back', await evalJs("document.querySelector('.lit').classList.contains('narrow')") &&
      (await evalJs("[...document.querySelectorAll('.lb-i')][0].click(), true")) && await waitFor("getComputedStyle(document.querySelector('.lit-pane:not([hidden]) .lb-back')).display !== 'none'"), 0);
    await shot('88-lit-phone.png');
    ws.close();
  } catch (e) { errors.push('test: ' + e.stack); }
  finally { try { chrome && chrome.kill(); } catch {} srv.kill(); zot.close(); src.close(); }
  for (const r of res) console.log(r);
  console.log(errors.length ? 'page errors:\n' + errors.join('\n') : 'no page errors');
  await sleep(800);
  try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
  const failed = res.filter((r) => r.startsWith('FAIL')).length + (errors.length ? 1 : 0);
  console.log(`\n${res.length - res.filter((r) => r.startsWith('FAIL')).length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
