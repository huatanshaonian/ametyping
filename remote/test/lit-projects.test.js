'use strict';
// 项目文献 (server/literature/projects.js): papers collected for a research project go into Zotero's 项目文献/<项目名>
// (added, their other folders kept) -- the project is the one ame-team bound the conversation to (projectOfCaller: its
// variables, or a session id bound on that machine; never the folder), or the one picked in the window -- and get their
// cards (deep with a PDF, quick without once no download is pending). Conversations of no project label papers instead
// (tags.js: Zotero tags "#..."). Also: the MCP through the server (mcp-hub.js) answers the library's tools by the same
// routes as the local socket.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createProjects, projectOfCaller } = require('../server/literature/projects');
const { createTags } = require('../server/literature/tags');
const { createDownloads } = require('../server/literature/downloads');
const { createAgentRoutes } = require('../server/literature/agent-socket');
const { createMcp } = require('../server/literature/mcp');
const { createMcpHub } = require('../server/mcp-hub');

// a Zotero in memory: the mirror's view and the local API's writes on the same items / collections
function fakeZotero() {
  const items = new Map(), cols = new Map();
  let n = 0, conflictOnce = false;
  const nk = () => 'K' + String(++n).padStart(7, '0');
  const item = (key) => items.get(key) || null;
  const subtree = (k) => { const s = new Set([k]); for (let g = true; g;) { g = false; for (const c of cols.values()) if (s.has(c.parent) && !s.has(c.key)) { s.add(c.key); g = true; } } return s; };
  const mirror = {
    refresh: async () => {}, item, items: () => [...items.values()],
    collections: () => [...cols.values()],
    collectionByName: (name) => [...cols.values()].find((c) => c.name === name) || null,
    inCollection: (k, deep = true) => { const s = deep ? subtree(k) : new Set([k]); return [...items.values()].filter((it) => it.collections.some((c) => s.has(c))); },
    findDoi: (doi) => [...items.values()].find((it) => it.doi === doi) || null,
  };
  const writes = [];
  const api = {
    canWrite: () => true,
    write: async (m, p, body) => { writes.push([m, p]); if (p === 'collections') for (const c of body) { const key = nk(); cols.set(key, { key, name: c.name, parent: c.parentCollection || '' }); } },
    createItems: async (list) => list.map((x) => { const key = nk(); items.set(key, { key, version: 1, title: x.title, doi: x.DOI || '', year: '', collections: x.collections || [], creators: [], tags: [] }); return key; }),
    patchItem: async (key, version, fields) => {
      writes.push(['PATCH', key]);
      const it = items.get(key);
      if (conflictOnce) { conflictOnce = false; it.version++; throw Object.assign(new Error('412'), { status: 412 }); }
      if (version !== it.version) throw Object.assign(new Error('412'), { status: 412 });
      const { tags, ...rest } = fields;
      if (tags) { it.tagObjs = tags; it.tags = tags.map((t) => t.tag); }
      Object.assign(it, rest, { version: it.version + 1 });
    },
    // (an item as the API gives it: its tags with their kind)
    get: async (p) => { const it = items.get(p.replace(/^items\//, '')); return { data: { key: it.key, version: it.version, data: { version: it.version, tags: it.tagObjs || (it.tags || []).map((tag) => ({ tag })) } }, version: it.version }; },
  };
  const add = (title, { doi = '', collections = [] } = {}) => { const key = nk(); items.set(key, { key, version: 1, title, doi, year: 2025, collections, creators: [], tags: [] }); return key; };
  const col = (name, parent = '') => { const key = nk(); cols.set(key, { key, name, parent }); return key; };
  return { mirror, api, add, col, cols, items, writes, conflict: () => { conflictOnce = true; } };
}

// cards in memory: run(key, kind) makes one (deep without a PDF fails: NOPDF)
function fakeCards(fulltext, projectsOf = () => []) {
  const made = new Map(), jobs = new Map(), runs = [];
  return {
    runs, made,
    find: (key) => (made.has(key) ? { meta: made.get(key) } : null),
    state: (key) => jobs.get(key) || null,
    run: (key, kind) => {
      runs.push([key, kind]);
      const job = { kind, running: false, error: '' };
      if (kind === 'deep' && (!fulltext.hasPdf(key) || (fulltext.unreadable || new Set()).has(key))) Object.assign(job, { error: '没有可读的 PDF 正文', code: 'NOPDF' });
      else made.set(key, { status: kind, zotero: key, projects: projectsOf(key).length ? projectsOf(key) : undefined });
      jobs.set(key, job);
      return { ok: true, wait: Promise.resolve() };
    },
    setMeta: (key, patch) => { const m = made.get(key); if (m && Array.isArray(patch.projects)) m.projects = patch.projects.length ? patch.projects : undefined; return { ok: true }; },
    all: () => [...made.entries()].map(([key, m]) => ({ key, projects: m.projects || [] })),
  };
}

const KNOWN = [{ id: 'proj_aaaa', name: 'CEM-PO' }, { id: 'proj_bbbb', name: '等离子体 RCS' }];

function world({ known = KNOWN, pdfs = new Set(), pending = () => false } = {}) {
  const z = fakeZotero();
  const fulltext = { hasPdf: (k) => pdfs.has(k) };
  let lib = null;
  const cards = fakeCards(fulltext, (k) => (lib ? lib.namesOf(k) : []));
  const logs = [];
  let t = 1e12;
  lib = createProjects({ api: z.api, mirror: z.mirror, fulltext, cards, known: known ? () => known : null, pending, log: (m) => logs.push(m), now: () => t });
  return { z, fulltext, cards, lib, logs, pdfs, tick: (ms) => { t += ms; } };
}

test('resolve: by id or by name (case and spaces aside); an unknown name lists the projects; nothing known: any clean name', () => {
  const { lib } = world();
  assert.deepEqual(lib.resolve('proj_bbbb'), { ok: true, name: '等离子体 RCS' });
  assert.deepEqual(lib.resolve('cem po'), { ok: true, name: 'CEM-PO' });
  assert.deepEqual(lib.resolve(' 等离子体rcs '), { ok: true, name: '等离子体 RCS' });
  const bad = lib.resolve('CEM_PX');
  assert.equal(bad.ok, false);
  assert.match(bad.msg, /没有「CEM_PX」.*CEM-PO、等离子体 RCS/);
  assert.equal(lib.resolve('  ').ok, false);
  const free = world({ known: null }).lib;
  assert.deepEqual(free.resolve('a/b\\c'), { ok: true, name: 'a b c' });
});

test('file: 项目文献/<项目名> made once, the paper added (its other folders kept), a stale version retried', async () => {
  const { z, lib } = world();
  const inbox = z.col('文献下载');
  const k = z.add('Paper A', { collections: [inbox] });
  assert.deepEqual(await lib.file(k, 'CEM-PO'), { ok: true, already: false });
  const top = z.mirror.collections().find((c) => c.name === '项目文献');
  const sub = z.mirror.collections().find((c) => c.name === 'CEM-PO');
  assert.ok(top && !top.parent && sub && sub.parent === top.key);
  assert.deepEqual(z.items.get(k).collections, [inbox, sub.key]);
  assert.deepEqual(await lib.file(k, 'CEM-PO'), { ok: true, already: true });
  // two at once into a new project: one folder, both papers in it
  const k2 = z.add('Paper B'), k3 = z.add('Paper C');
  z.conflict();
  await Promise.all([lib.file(k2, '等离子体 RCS'), lib.file(k3, '等离子体 RCS')]);
  assert.equal(z.mirror.collections().filter((c) => c.name === '等离子体 RCS').length, 1);
  assert.equal(z.mirror.collections().filter((c) => c.name === '项目文献').length, 1);
  assert.deepEqual(lib.namesOf(k2), ['等离子体 RCS']);
  assert.deepEqual(lib.papers('等离子体 RCS').map((p) => p.key).sort(), [k2, k3].sort());
  const l = lib.list();
  assert.equal(l.folder, '项目文献');
  assert.deepEqual(l.items.map((x) => [x.name, x.n]), [['等离子体 RCS', 2], ['CEM-PO', 1]]);          // (sorted the Chinese way)
  assert.deepEqual(l.known, ['CEM-PO', '等离子体 RCS']);
});

test('add: unknown project refused before any write; a key not in the library said per key', async () => {
  const { z, lib } = world();
  const k = z.add('Paper A');
  const before = z.writes.length;
  assert.equal((await lib.add([k], 'nope')).ok, false);
  assert.equal(z.writes.length, before);
  const r = await lib.add([k, 'ZZZZZZZZ'], 'proj_aaaa');
  assert.equal(r.ok, true);
  assert.equal(r.folder, '项目文献/CEM-PO');
  assert.deepEqual(r.results.map((x) => x.ok), [true, false]);
  assert.match(r.results[1].msg, /库里没有/);
});

test('cards: a PDF -> deep; none and a download pending -> wait; none and none pending -> quick, deep once the PDF comes; projects kept on the card', async () => {
  let wait = true;
  const w = world({ pending: () => wait });
  const { z, lib, cards, pdfs } = w;
  const a = z.add('With PDF'), b = z.add('Without PDF');
  pdfs.add(a);
  await lib.file(a, 'CEM-PO'); await lib.file(b, 'CEM-PO');
  await lib.tick();
  assert.equal(cards.made.get(a).status, 'deep');
  assert.deepEqual(cards.made.get(a).projects, ['CEM-PO']);
  assert.equal(cards.made.has(b), false, 'a download still on its way: no quick card yet');
  wait = false;
  await lib.tick();
  assert.equal(cards.made.get(b).status, 'quick');
  pdfs.add(b);
  await lib.tick();
  assert.equal(cards.made.get(b).status, 'deep');
  // in a second project: the card says both; out of all of them: none (on a library change)
  await lib.file(a, '等离子体 RCS');
  await lib.tick();
  assert.deepEqual(cards.made.get(a).projects, ['等离子体 RCS', 'CEM-PO']);
  const sub = z.mirror.collections().filter((c) => c.parent).map((c) => c.key);
  z.items.get(a).collections = z.items.get(a).collections.filter((c) => !sub.includes(c));
  await lib.onLibrary();
  assert.equal(cards.made.get(a).projects, undefined);
  const n = cards.runs.length;
  await lib.tick();
  assert.equal(cards.runs.length, n, 'nothing made again');
});

test('cards: a failing deep card is tried again after a while, a few times, then the quick one', async () => {
  const w = world();
  const { z, lib, cards, pdfs } = w;
  const a = z.add('PDF not on the NAS yet');
  pdfs.add(a);
  w.fulltext.unreadable = new Set([a]);            // (Zotero has a PDF, its file cannot be read yet: NOPDF)
  await lib.file(a, 'CEM-PO');
  await lib.tick();
  await lib.tick();
  assert.equal(cards.runs.filter((r) => r[1] === 'deep').length, 1, 'not again at once');
  for (let i = 0; i < 5; i++) { w.tick(11 * 60e3); await lib.tick(); }
  assert.equal(cards.runs.filter((r) => r[1] === 'deep').length, 4, 'four tries in all');
  assert.equal(cards.made.get(a).status, 'quick', 'then the quick card');
});

test('downloads with a project: checked, the item filed when made, a second project added to the same job', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-lit-proj-'));
  try {
    const w = world();
    const { z, lib } = w;
    const pdfq = { status: () => ({ today: 0, enabled: false }), info: () => null, add: () => null, got: () => {} };
    const d = createDownloads({ dir, api: z.api, mirror: z.mirror, fulltext: { ...w.fulltext, remember: () => {} }, pdfq, fetchPdf: async () => null, projects: lib,
      lookups: [async (doi) => ({ title: 'Paper ' + doi, doi })], tickMs: 1e9 });
    const bad = d.submit(['10.1000/a'], { project: 'nope' });
    assert.equal(bad.ok, false);
    assert.match(bad.msg, /没有「nope」/);
    const r = d.submit(['10.1000/a'], { by: 'mcp:x', project: 'cem-po' });
    assert.equal(r.ok, true);
    assert.equal(r.project, 'CEM-PO');
    assert.deepEqual(r.results[0].projects, ['CEM-PO']);
    await d.kick();
    const job = d.list()[0];
    assert.ok(job.key);
    assert.deepEqual(lib.namesOf(job.key), ['CEM-PO']);
    assert.equal(z.items.get(job.key).collections.length, 2, '文献下载 and the project');
    assert.equal(d.pending(job.key), false, 'failed (no PDF anywhere): nothing pending');
    // the same DOI for another project: the same job, filed there too
    const again = d.submit(['10.1000/a'], { project: 'proj_bbbb' });
    assert.equal(again.results[0].duplicate, true);
    assert.deepEqual(again.results[0].projects, ['CEM-PO', '等离子体 RCS']);
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(lib.namesOf(job.key), ['等离子体 RCS', 'CEM-PO']);
    // a paper already in the library: its own item, filed
    const old = z.add('Old one', { doi: '10.1000/old' });
    d.submit(['10.1000/old'], { project: 'CEM-PO' });
    await d.kick();
    assert.deepEqual(lib.namesOf(old), ['CEM-PO']);
    // no project module: a project is refused, a plain request still taken
    const plain = createDownloads({ dir: fs.mkdtempSync(path.join(dir, 'x')), api: z.api, mirror: z.mirror, fulltext: w.fulltext, pdfq, fetchPdf: async () => null, tickMs: 1e9 });
    assert.equal(plain.submit(['10.1000/b'], { project: 'CEM-PO' }).ok, false);
    assert.equal(plain.submit(['10.1000/b']).ok, true);
    d.stop(); plain.stop();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('projectOfCaller: only what is exact -- ame-team\'s variables, or a session bound on this machine; never the folder', () => {
  const list = [
    { id: 'proj_aaaa', name: 'CEM-PO', nodes: [{ id: 'node_m', machine: 'pc', sessionId: 'agy:111', role: 'master', cwd: 'D:\\ametyping' }, { id: 'node_w', machine: 'dell97', sessionId: '', role: 'worker' }] },
    { id: 'proj_bbbb', name: '等离子体 RCS', nodes: [{ id: 'node_x', machine: 'pc', sessionId: 'codex:222', role: 'master' }] },
  ];
  assert.deepEqual(projectOfCaller(list, { machine: 'dell97', projectId: 'proj_aaaa', nodeId: 'node_w' }), { project: { id: 'proj_aaaa', name: 'CEM-PO' }, how: 'env', msg: '' });
  assert.equal(projectOfCaller(list, { machine: 'dell97', nodeId: 'node_w' }).project.name, 'CEM-PO');
  assert.match(projectOfCaller(list, { projectId: 'proj_gone' }).msg, /找不到/);
  assert.match(projectOfCaller(list, { projectId: 'proj_aaaa', nodeId: 'node_x' }).msg, /不在项目「CEM-PO」里/);
  assert.equal(projectOfCaller(list, { machine: 'pc', sessionId: 'agy:111' }).project.name, 'CEM-PO');
  assert.equal(projectOfCaller(list, { machine: 'pc', sessionId: 'codex:222' }).project.name, '等离子体 RCS');
  // the same session id on another machine is another conversation
  assert.equal(projectOfCaller(list, { machine: 'dell97', sessionId: 'agy:111' }).project, null);
  // a conversation in the master's folder, without a session id: no project (the folder is not asked at all)
  assert.deepEqual(projectOfCaller(list, { machine: 'pc', callerCwd: 'D:\\ametyping' }), { project: null, how: '', msg: '' });
  // a session id said by the agent and bound nowhere: said so
  assert.match(projectOfCaller(list, { machine: 'pc', sessionId: 'agy:999', said: true }).msg, /没有绑定/);
  const twice = [...list, { id: 'proj_cccc', name: 'X', nodes: [{ id: 'n', machine: 'pc', sessionId: 'agy:111' }] }];
  assert.match(projectOfCaller(twice, { machine: 'pc', sessionId: 'agy:111' }).msg, /同时绑定/);
});

test('tags: "#" added, a label differing only by case or spaces written as the one there is, at most 3 of 30 characters, the paper\'s other tags (and their kind) kept', async () => {
  const z = fakeZotero();
  const tg = createTags({ api: z.api, mirror: z.mirror });
  const old = z.add('Has labels already');
  z.items.get(old).tagObjs = [{ tag: '#Physical Optics' }, { tag: 'Radar cross section', type: 1 }];
  z.items.get(old).tags = ['#Physical Optics', 'Radar cross section'];
  assert.deepEqual(tg.norm([' physical  optics ', '#网格, 生成', '网格 生成']), { ok: true, tags: ['#Physical Optics', '#网格 生成'] });
  assert.equal(tg.norm(['a', 'b', 'c', 'd']).ok, false);
  assert.equal(tg.norm(['x'.repeat(31)]).ok, false);
  assert.equal(tg.norm(['  #  ']).ok, false);
  assert.deepEqual(tg.list(), [{ tag: '#Physical Optics', n: 1 }]);
  const k = z.add('New one');
  z.items.get(k).tagObjs = [{ tag: 'Journal keyword', type: 1 }];
  const r = await tg.tagPapers([k, 'ZZZZZZZZ'], ['physical optics', '算例']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.results.map((x) => x.ok), [true, false]);
  assert.deepEqual(z.items.get(k).tagObjs, [{ tag: 'Journal keyword', type: 1 }, { tag: '#Physical Optics' }, { tag: '#算例' }]);
  assert.deepEqual((await tg.add(k, ['#算例'])).added, [], 'there already: nothing written');
});

test('downloads with labels: put on the item when it is there; the same DOI with more labels adds them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-lit-tag-'));
  try {
    const w = world();
    const tagger = createTags({ api: w.z.api, mirror: w.z.mirror });
    const pdfq = { status: () => ({ today: 0, enabled: false }), info: () => null, add: () => null, got: () => {} };
    const d = createDownloads({ dir, api: w.z.api, mirror: w.z.mirror, fulltext: { ...w.fulltext, remember: () => {} }, pdfq, fetchPdf: async () => null, tagger,
      lookups: [async (doi) => ({ title: 'Paper ' + doi, doi })], tickMs: 1e9 });
    assert.equal(d.submit(['10.1000/a'], { tags: ['a', 'b', 'c', 'd'] }).ok, false);
    const r = d.submit(['10.1000/a'], { tags: ['物理光学'] });
    assert.deepEqual(r.tags, ['#物理光学']);
    await d.kick();
    const job = d.list()[0];
    assert.deepEqual(w.z.items.get(job.key).tags, ['#物理光学']);
    assert.deepEqual(job.tags, ['#物理光学']);
    d.submit(['10.1000/a'], { tags: ['算例'] });
    await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(w.z.items.get(job.key).tags, ['#物理光学', '#算例']);
    d.stop();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('routes + MCP: the project is the caller\'s, never an argument; none: said, with the way to labels', async () => {
  const w = world();
  const { z, lib, pdfs } = w;
  const a = z.add('Physical optics for plasma', { doi: '10.1/a' }), b = z.add('Physical optics elsewhere', { doi: '10.1/b' });
  pdfs.add(a);
  const tagger = createTags({ api: z.api, mirror: z.mirror });
  const routes = createAgentRoutes({ downloads: { limits: () => ({}) }, projects: lib, tagger,
    kb: { mirror: { ...z.mirror, items: () => [...z.items.values()].map((it) => ({ ...it, abstract: '' })) }, fulltext: w.fulltext } });
  const as = (caller) => createMcp((m, p, body) => routes.route(m, p, body, { caller }));
  const mine = as({ project: 'CEM-PO', msg: '' }), none = as(null);
  await assert.rejects(mine.run('add_to_project', { keys: [a], project: 'CEM-PO' }), /未知参数 project/);
  const added = await mine.run('add_to_project', { keys: [a] });
  assert.deepEqual(added.results.map((x) => [x.key, x.ok, x.pdf]), [[a, true, true]]);
  assert.equal(added.folder, '项目文献/CEM-PO');
  assert.deepEqual((await mine.run('project_papers', {})).items.map((x) => x.key), [a]);
  assert.equal((await mine.run('search_library', { query: 'physical optics' })).items.length, 2);
  const scoped = await mine.run('search_library', { query: 'physical optics', project_only: true });
  assert.deepEqual(scoped.items.map((x) => x.key), [a]);
  assert.equal(scoped.project, 'CEM-PO');
  await assert.rejects(none.run('add_to_project', { keys: [b] }), /没有绑定 ame-team 项目.*tags/);
  await assert.rejects(none.run('project_papers', {}), /没有绑定/);
  await assert.rejects(none.run('search_library', { query: 'x', project_only: true }), /没有绑定/);
  const t = await none.run('tag_papers', { keys: [b], tags: ['物理光学'] });
  assert.deepEqual(t.tags, ['#物理光学']);
  assert.deepEqual((await none.run('list_tags', {})).items, [{ tag: '#物理光学', n: 1 }]);
  await assert.rejects(none.run('tag_papers', { keys: [b], tags: [] }), /1～3 个标签/);
});

test('through the server (mcp-hub): the library tools answered; the project from ame-team\'s binding (variables, or the session id said), refused when said and bound nowhere', async () => {
  const w = world();
  const { z, lib } = w;
  const a = z.add('Physical optics for plasma');
  const submitted = [];
  const downloads = { limits: () => ({}), list: () => [], submit: (dois, o) => { submitted.push([dois, o]); return { ok: true, results: [], ...(o.project ? { project: o.project } : {}) }; } };
  const agentRoutes = createAgentRoutes({ downloads, projects: lib, tagger: createTags({ api: z.api, mirror: z.mirror }),
    kb: { mirror: { ...z.mirror, items: () => [...z.items.values()].map((it) => ({ ...it, abstract: '' })) }, fulltext: w.fulltext } });
  const mesh = { listProjects: () => [
    { id: 'proj_aaaa', name: 'CEM-PO', nodes: [{ id: 'node_m', machine: 'dell97', sessionId: 'agy:111', role: 'master', cwd: '/home/dell/ametyping' }, { id: 'node_w', machine: 'dell97', sessionId: '' }] }] };
  const hub = createMcpHub({ machines: new Map(), lit: { downloads, agentRoutes }, mesh });
  const sent = [];
  const ws = { send: (s) => sent.push(JSON.parse(s)) };
  const m = { name: 'dell97' };
  const ask = async (name, args, caller) => {
    hub.fromAgent(m, { t: 'mcp-req', rid: 'r' + sent.length, service: 'literature', op: 'call', client: 'claude-code', args: { name, arguments: args, ...(caller ? { caller } : {}) } }, ws);
    for (let i = 0; i < 50 && !sent.some((x) => x.t === 'mcp-res'); i++) await new Promise((r) => setTimeout(r, 5));
    return sent.splice(0).find((x) => x.t === 'mcp-res');
  };
  const s = await ask('search_library', { query: 'physical optics', k: 2 });
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.deepEqual(s.result.items.map((x) => x.key), [a]);
  // a Worker ame-team started: its variables
  assert.equal((await ask('submit_downloads', { dois: ['10.1/x'] }, { projectId: 'proj_aaaa', nodeId: 'node_w' })).ok, true);
  assert.deepEqual(submitted.pop(), [['10.1/x'], { by: 'mcp:dell97/claude-code', project: 'CEM-PO', tags: null }]);
  // Antigravity's master: the session id it says
  assert.equal((await ask('submit_downloads', { dois: ['10.1/y'], sessionId: 'agy:111' })).ok, true);
  assert.equal(submitted.pop()[1].project, 'CEM-PO');
  const wrong = await ask('submit_downloads', { dois: ['10.1/z'], sessionId: 'agy:999' });
  assert.equal(wrong.ok, false);
  assert.match(wrong.msg, /没有绑定/);
  assert.equal(submitted.length, 0, 'refused before anything was asked');
  // nothing to go by: no project, said so; labels taken
  const plain = await ask('submit_downloads', { dois: ['10.1/w'], tags: ['物理光学'] });
  assert.equal(plain.ok, true);
  assert.deepEqual(submitted.pop()[1], { by: 'mcp:dell97/claude-code', project: '', tags: ['物理光学'] });
  const bare = await ask('submit_downloads', { dois: ['10.1/v'] });
  assert.match(bare.result.projectNote, /没有绑定 ame-team 项目/);
  submitted.pop();
  const p = await ask('add_to_project', { keys: [a] }, { projectId: 'proj_aaaa' });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual(lib.namesOf(a), ['CEM-PO']);
});
