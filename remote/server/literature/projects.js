// 项目文献: the papers a research project collected, as Zotero folders -- 项目文献/<项目名> (settings "projectCollection",
// default "项目文献") -- one per project of 项目管理 (mesh). A paper is added to the folder, never moved: it stays in
// 文献下载 / 每日文献 / wherever it was (a Zotero item may sit in several folders; it is still one item, one PDF).
// Which project is never guessed: the agent names it (MCP submit_downloads / add_to_project "project"), or the user
// picks it in 文献库's download box. A name is checked against 项目管理's projects (by id or name) when the server
// knows them, so a typo does not make a stray folder.
// Every paper in a project folder gets its card: the deep one (深读卡, the full text) once there is a PDF; without one,
// after its download had a while to bring it, the quick one from the abstract (made deep when the PDF comes). The card
// lands in the knowledge base (papers/<citekey>.md, its front matter "projects": [...]) and as the paper's Zotero note
// (cards.js). Settings "projectCards": false turns the cards off (the folders stay).
'use strict';

const AGAIN_MS = 10 * 60e3, MAX_TRIES = 4;
const nameKey = (s) => String(s || '').toLowerCase().replace(/[\s_\-·.]+/g, '');
const clean = (s) => String(s || '').replace(/[\\/\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const same = (a, b) => [...(a || [])].sort().join('\n') === [...(b || [])].sort().join('\n');

// known(): [{ id, name }] of 项目管理 (null: not known here -- any clean name is taken);
// pending(key): a download of the paper may still bring its PDF (no quick card yet)
function createProjects({ cfg = () => ({}), api, mirror, fulltext, cards = null, kb = null, known = null, pending = () => false, log = () => {}, onChange = () => {}, now = () => Date.now() }) {
  const C = () => (typeof cfg === 'function' ? cfg() : cfg) || {};
  const topName = () => clean(C().projectCollection) || '项目文献';
  const topNow = () => mirror.collections().find((c) => c.name === topName() && !c.parent) || null;
  const subsOf = (top) => (top ? mirror.collections().filter((c) => c.parent === top.key) : []);

  // the project's name as its folder has it -> { ok, name } | { ok: false, msg }
  function resolve(input) {
    const want = clean(input);
    if (!want) return { ok: false, msg: '项目名是空的' };
    let list = null;
    try { list = known ? known() : null; } catch { list = null; }
    if (!Array.isArray(list) || !list.length) return { ok: true, name: want };
    const hit = list.find((p) => p && (p.id === String(input).trim() || nameKey(p.name) === nameKey(want)));
    if (hit && clean(hit.name)) return { ok: true, name: clean(hit.name) };
    const names = list.map((p) => clean(p && p.name)).filter(Boolean);
    return { ok: false, msg: `项目管理里没有「${want}」这个项目。现有项目：${names.slice(0, 30).join('、')}${names.length > 30 ? ' 等' : ''}` };
  }

  // one write to Zotero's folders at a time (two at once could make the same folder twice)
  let serial = Promise.resolve();
  const one = (f) => { const p = serial.then(f, f); serial = p.catch(() => {}); return p; };
  async function folder(name, parent = null) {
    const find = () => mirror.collections().find((c) => c.name === name && (parent ? c.parent === parent.key : !c.parent)) || null;
    let c = find();
    if (!c) {
      await api.write('POST', 'collections', [parent ? { name, parentCollection: parent.key } : { name }]);
      await mirror.refresh(true);
      c = find();
      if (c) log(`文献：在 Zotero 建了「${parent ? parent.name + '/' : ''}${name}」`);
    }
    if (!c) throw new Error(`Zotero 里建不了「${name}」`);
    return c;
  }

  // the paper into the project's folder (added: its other folders kept) -> { ok, already }
  function file(key, name) {
    return one(async () => {
      const top = await folder(topName());
      const sub = await folder(name, top);
      let it = mirror.item(key);
      if (!it) { await mirror.refresh(true).catch(() => {}); it = mirror.item(key); }
      if (!it) throw new Error('Zotero 里找不到这篇（' + key + '）');
      if (it.collections.includes(sub.key)) return { ok: true, already: true };
      const add = async () => { const x = mirror.item(key); await api.patchItem(key, x.version, { collections: [...new Set([...x.collections, sub.key])] }); };
      try { await add(); } catch (e) { if (e.status !== 412) throw e; await mirror.refresh(true); await add(); }     // (the copy here was behind Zotero's)
      await mirror.refresh(true).catch(() => {});
      log(`文献：「${String(it.title || key).slice(0, 40)}」归入 ${top.name}/${name}`);
      onChange();
      setImmediate(() => tick().catch((e) => log('文献：项目文献的卡片出错：' + e.message)));
      return { ok: true, already: false };
    });
  }

  // papers of the library -> a project (agents: add_to_project; each checked on its own)
  async function add(keys, project) {
    const r = resolve(project);
    if (!r.ok) return r;
    if (!api.canWrite()) return { ok: false, need: 'authorize', msg: '要先授权写入 Zotero（文献窗口上方）' };
    const results = [];
    for (const key of [...new Set(keys)]) {
      const it = mirror.item(key);
      if (!it) { results.push({ key, ok: false, msg: '库里没有这篇' }); continue; }
      try { const x = await file(key, r.name); results.push({ key, ok: true, title: it.title || '', already: x.already, pdf: fulltext.hasPdf(key) }); }
      catch (e) { results.push({ key, ok: false, msg: e.message }); }
    }
    return { ok: results.some((x) => x.ok), project: r.name, folder: `${topName()}/${r.name}`, results };
  }

  // the projects a paper is in (by its folders here)
  function namesOf(key) {
    const top = topNow(), it = top && mirror.item(key);
    if (!it) return [];
    const subs = new Map(subsOf(top).map((c) => [c.key, c.name]));
    return [...new Set(it.collections.map((k) => subs.get(k)).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh'));
  }
  const cardOf = (key) => { const c = cards && cards.find(key); return c && c.meta.status && c.meta.status !== 'none' ? c.meta.status : ''; };
  // a project's papers: [{ key, title, year, doi, pdf, card }] (null: no such folder yet)
  function papers(name) {
    const sub = subsOf(topNow()).find((c) => c.name === name);
    if (!sub) return null;
    return mirror.inCollection(sub.key, true).map((it) => ({ key: it.key, title: it.title || '', year: it.year || '', doi: it.doi || '', pdf: fulltext.hasPdf(it.key), card: cardOf(it.key) }));
  }
  // every project folder with its counts; known: the names of 项目管理 (for the window's picker)
  function list() {
    const items = subsOf(topNow()).map((c) => {
      const ps = mirror.inCollection(c.key, true);
      const cs = ps.map((it) => cardOf(it.key));
      return { name: c.name, key: c.key, n: ps.length, pdf: ps.filter((it) => fulltext.hasPdf(it.key)).length, deep: cs.filter((s) => s === 'deep' || s === 'reviewed').length, quick: cs.filter((s) => s === 'quick').length };
    }).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    let names = [];
    try { names = known ? (known() || []).map((p) => clean(p && p.name)).filter(Boolean) : []; } catch {}
    return { folder: topName(), items, known: [...new Set(names)] };
  }
  // the keys of a project's papers (search_library's scope)
  function keysOf(name) { const ps = papers(name); return ps ? new Set(ps.map((p) => p.key)) : null; }

  // ---- the cards ----
  const tries = new Map();                                    // key + kind -> { n, at }
  const blocked = (id) => { const t = tries.get(id); return !!t && (t.n >= MAX_TRIES || now() - t.at < AGAIN_MS); };
  let busy = false;
  async function tick({ relabel = false } = {}) {
    if (busy || !cards) return;
    busy = true;
    try {
      const top = topNow();
      const inside = new Set();
      let relabeled = false;
      const label = (key, names) => { cards.setMeta(key, { projects: names }); relabeled = true; };
      for (const it of top ? mirror.inCollection(top.key, true) : []) {
        inside.add(it.key);
        const names = namesOf(it.key), cur = cards.find(it.key), st = cur && cur.meta.status;
        if (cur && st && st !== 'none' && !same(cur.meta.projects, names)) label(it.key, names);
        if (C().projectCards === false) continue;
        const has = fulltext.hasPdf(it.key), deep = st === 'deep' || st === 'reviewed', none = !st || st === 'none';
        let kind = null;
        if (has && !deep && !blocked(it.key + ':deep')) kind = 'deep';
        else if (none && (!has || blocked(it.key + ':deep')) && !pending(it.key) && !blocked(it.key + ':quick')) kind = 'quick';
        if (!kind || (cards.state(it.key) || {}).running) continue;
        const r = cards.run(it.key, kind);
        if (!r.ok) continue;
        await r.wait;
        const done = cards.state(it.key) || {};
        const id = it.key + ':' + kind;
        if (done.error) { const t = tries.get(id); tries.set(id, { n: (t ? t.n : 0) + 1, at: now() }); }
        else { tries.delete(id); log(`文献：项目文献「${String(it.title || '').slice(0, 40)}」的${kind === 'deep' ? '深读卡' : '速读卡'}做好了`); onChange(); }
      }
      // (taken out of every project folder: the card says so too -- only when the library changed)
      if (relabel && cards.all) for (const c of cards.all()) if (!inside.has(c.key) && (c.projects || []).length) label(c.key, []);
      if (relabeled && kb) kb.rebuildIndex();
    } finally { busy = false; }
  }
  const onLibrary = () => tick({ relabel: true });
  let timer = null;
  function start(everyMs = 60e3) { if (!timer) { timer = setInterval(() => tick().catch((e) => log('文献：项目文献的卡片出错：' + e.message)), everyMs); if (timer.unref) timer.unref(); } }
  const stop = () => { clearInterval(timer); timer = null; };

  return { resolve, file, add, namesOf, papers, list, keysOf, tick, onLibrary, start, stop, topName };
}

// The project of the conversation an MCP call comes from, as ame-team (项目管理) has it bound -- only what is exact:
//   projectId / nodeId  the environment ame-team gives the conversations it starts (AME_PROJECT_ID, AME_NODE_ID)
//   sessionId           the conversation's own id (CODEX_THREAD_ID, or what the agent says, "agy:<Conversation ID>"),
//                       a node of this machine bound to it
// Never the working folder: a conversation in the same folder as a project's master is not therefore in its project.
// list: 项目管理's projects (mesh listProjects); machine: the computer the call came through.
// -> { project: { id, name } | null, how: 'env' | 'session' | '', msg } (msg: why none, or what did not match)
function projectOfCaller(list, { machine = '', projectId = '', nodeId = '', sessionId = '', said = false } = {}) {
  const ps = Array.isArray(list) ? list : [];
  const out = (p, how) => ({ project: { id: p.id, name: clean(p.name) }, how, msg: '' });
  if (projectId) {
    const p = ps.find((x) => x.id === projectId);
    if (!p) return { project: null, how: '', msg: `环境变量里的项目 ${projectId} 在项目管理里找不到了` };
    if (nodeId && !(p.nodes || []).some((n) => n.id === nodeId)) return { project: null, how: '', msg: `环境变量里的节点 ${nodeId} 不在项目「${p.name}」里` };
    return out(p, 'env');
  }
  if (nodeId) {
    const p = ps.find((x) => (x.nodes || []).some((n) => n.id === nodeId));
    if (p) return out(p, 'env');
  }
  if (sessionId && machine) {
    const hits = ps.filter((p) => (p.nodes || []).some((n) => n.machine === machine && n.sessionId === sessionId));
    if (hits.length === 1) return out(hits[0], 'session');
    if (hits.length > 1) return { project: null, how: '', msg: `会话 ${sessionId} 同时绑定在 ${hits.map((p) => '「' + p.name + '」').join('')}，无法确定归哪个` };
    return { project: null, how: '', msg: said ? `会话 ${sessionId} 在 ${machine} 上没有绑定到 ame-team 项目` : '' };
  }
  return { project: null, how: '', msg: '' };
}

module.exports = { createProjects, projectOfCaller, nameKey };
