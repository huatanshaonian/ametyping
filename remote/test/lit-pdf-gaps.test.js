'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPdfFiles, createPdfWriter, pdfName } = require('../server/literature/pdf-files');
const { createMirror } = require('../server/literature/zotero/mirror');
const { createWebdav } = require('../server/literature/zotero/webdav');
const { createPdfGaps, explain } = require('../server/literature/pdf-gaps');
const { createDownloads } = require('../server/literature/downloads');
const { toZotero } = require('../server/literature/sources/normalize');
const { toWebdav } = require('./fake-zotero');

const pdf = Buffer.from('%PDF-1.7\nexample\n%%EOF');
const id = 'PAPER001', doi = '10.1234/test';
const paper = (key, DOI) => ({ key, DOI, title: 'A paper ' + key, itemType: 'journalArticle' });
const att = (key, parentItem = id, filename = 'file.pdf') =>
  ({ key, parentItem, linkMode: 'imported_file', contentType: 'application/pdf', itemType: 'attachment', filename });

async function setup(t, extra = [], initial = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-pdf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storageDir = path.join(dir, 'storage');
  const rows = [paper(id, doi), ...extra], writes = [];
  let clock = Date.now(), version = 1;
  const now = () => clock;
  const api = {
    canWrite: () => true, version: async () => version, serverId: () => 'test',
    get: async p => ({ data: p.startsWith('items') ? rows : [], version }),
    attachPdf: async key => {
      writes.push(key);
      const k = 'PDF0000' + writes.length;
      rows.push(att(k, key)); version++; return k;
    },
  };
  const mirror = createMirror({ api, dir });
  await mirror.refresh();
  const webdav = createWebdav({ dir });
  const files = () => createPdfFiles({ mirror, storageDir, webdav, now });
  const fulltext = files();
  function store(k, buf = pdf) {
    fs.mkdirSync(path.join(storageDir, k), { recursive: true });
    fs.writeFileSync(path.join(storageDir, k, 'file.pdf'), buf);
  }
  const q = new Map();
  const pdfq = { info: k => q.get(k), drop: k => q.delete(k), got() {}, note: () => '', status: () => ({ enabled: true }),
    add: (k, p) => { q.set(k, { ...p, state: 'waiting' }); return true; } };
  const writer = createPdfWriter({ api, mirror, fulltext });
  const jobs = initial.map(x => ({ id: 'dl1', key: id, doi, at: now(), created: now(), ...x }));
  fs.writeFileSync(path.join(dir, 'downloads.json'), JSON.stringify({ jobs: Object.fromEntries(jobs.map(j => [j.id,j])) }));
  const downloads = createDownloads({ dir, api: { ...api, attachPdf: writer }, mirror, fulltext, pdfq, now,
    fetchPdf: async p => p.doi === doi ? { buf: pdf } : null });
  const audit = () => createPdfGaps({ dir, mirror, fulltext, downloads, pdfq, now,
    projects: { namesOf: () => ['RCS'] }, search: async title => [{ title, doi: '10.1234/other', authors: ['Smith'] }] });
  const gaps = audit();
  t.after(() => gaps.stop());
  return { gaps, audit, mirror, fulltext, dir, store, files, downloads, writer, writes, q, now, advance: n => clock += n };
}

test('a second local file survives restart and wins over a missing or corrupt first attachment', async t => {
  const w = await setup(t, [att('ATT00001'), att('ATT00002')]);
  fs.writeFileSync(path.join(w.dir, 'ATT00001.zip'), 'not a zip');
  w.store('ATT00001', Buffer.from('<html>login'));
  w.store('ATT00002');
  const f = w.files();
  assert.equal(f.preferred(id).key, 'ATT00002');
  assert.equal(f.state(id).source, 'storage');
  assert.deepEqual(f.pdfBytes(id).buf, pdf);
  assert.equal(f.fileOf(id).attachment.key, 'ATT00002');
  toWebdav(w.dir, 'ATT00001', 'file.pdf', pdf);
  assert.equal(f.state(id).source, 'webdav');
});

test('path traversal, linked files and non-PDF ZIP data are never served; memory expires without a new write', async t => {
  const w = await setup(t, [att('ATT00001', id, '../ATT00002/file.pdf'), { ...att('ATT00002'), linkMode: 'linked_file' }]);
  w.store('ATT00001'); w.store('ATT00002');
  toWebdav(w.dir, 'ATT00001', 'file.pdf', Buffer.from('not PDF'));
  assert.equal(w.fulltext.pdfBytes(id), null);
  assert.equal(w.fulltext.hasPdf(id), false);
  w.fulltext.remember('ATT00001', pdf);
  assert.equal(w.fulltext.state(id).source, 'memory');
  w.advance(3600e3);
  assert.equal(w.fulltext.pdfBytes(id), null);
  assert.equal(w.fulltext.hasPdf(id), false);
});

test('availability is checked independently of past outcomes, including save_pdf', async t => {
  const w = await setup(t, [att('ATT00001')], [{ state: 'done' }, { id: 'dl2', state: 'failed', msg: 'timeout' }]);
  const view = () => w.downloads.list({ ids: ['dl1','dl2'] });
  assert.equal(view()[0].state, 'unavailable');
  assert.equal(view()[0].pdf, false);
  assert.equal(w.downloads.pdf('dl1').buf, undefined);
  w.store('ATT00001');
  assert.equal(view()[1].state, 'done');
  assert.equal(view()[1].outcome, 'failed');
  assert.equal(view()[1].previousMsg, 'timeout');
  assert.deepEqual(w.downloads.pdf('dl2').buf, pdf);
  assert.equal(w.downloads.submit([doi], { force: true }).results[0].again, undefined);
});

test('gap scan: failure survives expiry, ignore persists, recovery counted once, stale WebDAV warning clears', async t => {
  const w = await setup(t, [att('ATT00001'), { ...paper('BOOK0001'), itemType: 'book' }]);
  w.q.set(id, { at: w.now(), state: 'failed', why: '没有 PDF 入口（多半是没有订购这篇）' });
  w.gaps.scan();
  assert.equal(w.gaps.list().items[0].code, 'storage');
  assert.equal(w.gaps.list().items[0].canRetry, false);
  assert.equal(w.gaps.list().total, 1);
  await w.gaps.act({ action: 'skip', keys: [id] });
  w.q.clear();
  const g = w.audit();
  assert.equal(g.list().items[0].ignored, true);
  assert.equal(g.list().items[0].last, '没有 PDF 入口');
  w.advance(31 * 60000);
  w.store('ATT00001'); g.scan(); g.scan();
  assert.deepEqual(g.daily(0, w.now()+1), { failed: 1, recovered: 1, manual: 0, alert: 1 });
  toWebdav(w.dir, 'ATT00001', 'file.pdf', pdf); g.scan();
  assert.equal(g.summary().alert, 0);
  assert.equal(g.list().items.length, 0);
  assert.equal(explain('', '').code, 'unknown');
});

test('older reports match DOI URL and new reports keep DOI alongside DTIC', async t => {
  const report = toZotero({ type: 'report', doi, title: 'DTIC', dtic: 'AD0011434' });
  assert.match(report.extra, /DTIC: AD0011434\nDOI: 10\.1234\/test/);
  const w = await setup(t, [{ ...report, key: 'OLDREP01', extra: '', url: 'https://doi.org/10.1234/TEST' }, att('ATT00001')]);
  w.store('ATT00001');
  assert.equal(w.mirror.sameDoi(doi).length, 2);
  const x = w.gaps.list().items[0];
  assert.equal(x.peer, id); assert.equal(x.canRetry, false);
  assert.equal((await w.gaps.act({ action: 'retry', keys: [x.key] })).ok, false);
});

test('batch uses original parent and shared worker, no duplicate write, unresolved DOI requires confirmation', async t => {
  const w = await setup(t, [paper('PAPER002')], [{ state: 'failed', key: '', msg: '127.0.0.1 没有回应' }]);
  assert.equal(w.gaps.list().items.find(x => x.key === id).code, 'timeout');
  const retry = (keys, doi) => w.gaps.act({ keys, doi, action: 'retry' });
  assert.equal((await retry(Array(21).fill(id))).ok, false);
  assert.equal((await retry([id,id])).results.length, 1);
  await w.downloads.kick();
  assert.deepEqual(w.writes, [id]);
  assert.equal(w.downloads.list()[0].id, 'dl1');
  assert.equal(w.fulltext.hasPdf(id), true);
  assert.equal((await retry([id])).ok, false);
  const k = 'PAPER002';
  assert.equal((await retry([k], '10.1234/other')).ok, false);
  const { matches } = await w.gaps.lookup(k);
  assert.equal((await retry([k], matches[0].doi)).ok, true);
  await w.downloads.kick();
  assert.equal(w.q.get(k).doi, '10.1234/other');
  assert.equal((await retry([k], matches[0].doi)).ok, false);
});

test('concurrent writers cannot double-attach', async t => {
  const w = await setup(t);
  const result = await Promise.allSettled([w.writer(id, pdf), w.writer(id, pdf)]);
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual(w.writes, [id]);
  await assert.rejects(w.writer(id, pdf), /已有可读/);
});

test('an orphan attachment never satisfies an unbound job, while a merged item resolves by DOI', async t => {
  const w = await setup(t, [att('ATT00001', ''), att('ATT00002')], [
    { state: 'failed', key: '', doi: '10.1234/missing', msg: 'missing' },
    { state: 'failed', key: 'DELETED1', id: 'dl2' },
  ]);
  w.store('ATT00001'); w.store('ATT00002');
  assert.equal(w.fulltext.hasPdf(''), false);
  assert.equal(w.downloads.list({ ids: ['dl1'] })[0].pdf, false);
  assert.equal(w.downloads.list({ ids: ['dl2'] })[0].key, id);
  assert.deepEqual(w.downloads.pdf('dl2').buf, pdf);
  w.gaps.scan(); w.gaps.scan();
  assert.equal(w.gaps.list().unmatched.length, 1);
  assert.equal(w.gaps.daily(0, w.now()+1).failed, 1);
});

test('a completed library job without bytes has bounded sync grace and releases its slot without polling', async t => {
  const w = await setup(t, [], [{ state: 'library' }]);
  w.q.set(id, { state: 'done', at: w.now() });
  assert.equal(w.downloads.list()[0].state, 'waiting');
  assert.equal(w.gaps.list().items[0].canRetry, false);
  w.advance(11 * 60000);
  w.downloads.reconcile();
  assert.equal(w.downloads.jobs()[0].state, 'done');
  assert.equal(w.downloads.list()[0].state, 'unavailable');
  assert.equal(w.gaps.list().items[0].canRetry, true);
});

test('the collection queue skips ignored items, storage gaps and ambiguous DOI groups', async t => {
  const w = await setup(t, [paper('PAPER002', doi), paper('PAPER003','10.1234/skip'), paper('PAPER004','10.1234/read'),
    att('ATT00001','PAPER004'), paper('PAPER005','10.1234/keep')]);
  const { createPdfQueue } = require('../server/literature/pdfqueue');
  const q = createPdfQueue({ dir: w.dir, mirror: { ...w.mirror, inCollection: w.mirror.items },
    fulltext: w.fulltext, library: { enabled: () => true } });
  await w.gaps.act({ action: 'skip', keys: ['PAPER003'] });
  assert.equal(q.fill(['C'], it => w.gaps.ignored(it.key)), 1);
  assert.equal(q.status().items[0].key, 'PAPER005');
  assert.equal(q.add('PAPER004', { doi: '10.1234/read' }), null);
  w.store('ATT00001');
  assert.equal(q.add('PAPER004', { doi: '10.1234/read' }), null);
});

test('daily report includes failures and recoveries in its half-open time window', async t => {
  const w = await setup(t);
  const { createGenerator } = require('../server/summary/generate');
  const from = w.now();
  w.q.set(id, { at: from, state: 'failed', why: 'timeout' });
  w.gaps.scan(); w.advance(500);
  await w.writer(id, pdf); w.gaps.scan();
  const gen = createGenerator({ store: { sessions: () => ({}) }, reports: { save() {} }, pdfDigest: w.gaps.daily });
  const job = { from, to: w.now() + 1, date: new Date(from).toISOString().slice(0,10) };
  const report = await gen.generate(job);
  assert.deepEqual(report.pdf, { failed: 1, recovered: 1, manual: 0, alert: 0 });
  const beforeRecovery = await gen.generate({ ...job, to: w.now() });
  assert.deepEqual(beforeRecovery.pdf, { failed: 1, recovered: 0, manual: 0, alert: 0 });
});

test('one click revalidates DOI, peer, queue, cooling and permanent exclusions on the server', async t => {
  const w = await setup(t, [paper('PAPER002','10.1234/peer'), paper('PAPER003','10.1234/peer'),
    paper('PAPER004','10.1234/busy'), paper('PAPER005','10.1234/skip'), paper('PAPER006','10.1234/failed'),
    paper('PAPER007','10.1234/stale'), paper('PAPER008','bad')]);
  w.q.set('PAPER004', { state: 'waiting', at: w.now() });
  w.q.set('PAPER006', { state: 'failed', at: w.now(), why: 'timeout' });
  assert.equal((await w.gaps.act({ action: 'skip', keys: ['PAPER004'] })).ok, false);
  await w.gaps.act({ action: 'skip', keys: ['PAPER005'], doi: '10.1234/skip', reason: '专著' });
  const g = w.audit(); t.after(() => g.stop());
  assert.equal(g.ignored('PAPER005'), true);
  assert.equal(g.list().items.find(x => x.key === 'PAPER005').skipReason, '专著');
  const expected = Object.fromEntries(g.list().items.map(x => [x.key, x.doi]));
  expected.PAPER007 = '10.1234/changed';
  const r = await g.act({ action: 'batch', keys: Object.keys(expected), expected });
  assert.deepEqual(r.results.filter(x => x.ok).map(x => x.key), [id]);
  await w.downloads.kick();
  assert.deepEqual(w.writes, [id]);
  w.advance(3600e3);
  assert.equal(g.list().items.find(x => x.key === 'PAPER006').batchable, true);
  await g.act({ action: 'restore', keys: ['PAPER005'] });
  assert.equal(g.ignored('PAPER005'), false);
});

test('the legacy collection fill and retry exclude non-papers and permanent skips after restart', async t => {
  const w = await setup(t, [{ ...paper('BOOK0001','10.1234/monograph'), itemType: 'book' },
    { ...paper('WEBPAGE1','10.1234/article'), itemType: 'webpage' }, paper('PAPER002','10.1234/song')]);
  const { createPdfQueue } = require('../server/literature/pdfqueue');
  const mirror = { ...w.mirror, inCollection: w.mirror.items };
  await w.gaps.act({ action: 'skip', keys: ['PAPER002'] });
  const g = w.audit();
  const q = createPdfQueue({ dir: w.dir, mirror, fulltext: w.fulltext, ignored: g.ignored, library: { enabled: () => true } });
  assert.equal(q.fill(['C']), 1);
  assert.equal(q.status().items[0].key, id);
  assert.equal(q.add('BOOK0001', { doi: '10.1234/monograph' }), null);
  assert.equal(q.add('PAPER002', { doi: '10.1234/song' }), null);
  assert.equal(w.mirror.items().length, 4);
});

test('local maintenance socket uses the same validated batches and exclusions as the dashboard', async t => {
  const { createAgentSocket, defaultSocket } = require('../server/literature/agent-socket');
  const http = require('http');
  const w = await setup(t, [paper('PAPER002','10.1234/book')]);
  const socket = defaultSocket(w.dir);
  const srv = createAgentSocket({ socket, downloads: w.downloads, gaps: w.gaps });
  srv.start(); t.after(() => srv.stop());
  const call = body => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: '/v1/pdf-gaps', method: body ? 'POST' : 'GET' }, res => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', part => { s += part; });
      res.on('end', () => resolve(JSON.parse(s)));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  assert.equal((await call()).items.filter(x => x.batchable).length, 2);
  assert.equal((await call({ action: 'skip', keys: ['PAPER002'], doi: '10.1234/book', reason: '专著' })).ok, true);
  const req = { action: 'batch', keys: [id, 'PAPER002'], expected: { [id]: doi, PAPER002: '10.1234/book' } };
  const result = await call(req);
  assert.deepEqual(result.results.map(x => x.ok), [true,false]);
  await w.downloads.kick();
  assert.deepEqual(w.writes, [id]);
  assert.equal((await call(req)).ok, false);
});

test('pdfName matches Zotero zh-CN template and local-api serializes multi-step attachPdf with delaySync', async t => {
  assert.equal(pdfName({ title: 'Backward scattering', year: 2018, creators: ['Sun, Wei'] }), 'Sun - 2018 - Backward scattering.pdf');
  assert.equal(pdfName({ title: 'The effect of curvature', year: 1966, creators: ['Bowman, J.', 'Weston, V.'] }), 'Bowman和Weston - 1966 - The effect of curvature.pdf');
  assert.equal(pdfName({
    title: 'On the analysis of perfectly matched layers for a class of dispersive media and application to negative index metamaterials',
    year: 2018,
    creators: ['Bécache, Éliane', 'Joly, Patrick', 'Vinoles, Valentin'],
  }), 'Bécache 等 - 2018 - On the analysis of perfectly matched layers for a class of dispersive media and application to negat.pdf');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-zotlock-'));
  const wd = path.join(dir, 'wd');
  fs.mkdirSync(wd, { recursive: true });
  const { createFakeZotero } = require('./fake-zotero');
  const { createLocalApi } = require('../server/literature/zotero/local-api');
  const { createHttp } = require('../server/literature/http');
  const zot = createFakeZotero({
    webdavDir: wd,
    items: [
      { key: 'PARENTA1', itemType: 'journalArticle', title: 'Paper One', creators: [{ creatorType: 'author', lastName: 'Alpha', firstName: 'A.' }, { creatorType: 'author', lastName: 'Beta', firstName: 'B.' }], date: '2024' },
      { key: 'PARENTB2', itemType: 'journalArticle', title: 'Paper Two', creators: [{ creatorType: 'author', lastName: 'Gamma', firstName: 'G.' }], date: '2025' },
    ],
  });
  const port = await zot.listen();
  t.after(() => { zot.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const localApi = createLocalApi({ base: `http://127.0.0.1:${port}`, http: createHttp(), dir });
  const auth = await localApi.authorize();
  assert.equal(auth.ok, true);
  const mirror = createMirror({ api: localApi, dir });
  await mirror.refresh(true);
  const fulltext = createPdfFiles({ mirror, storageDir: '', webdav: createWebdav({ dir: wd }) });
  const writer = createPdfWriter({ api: localApi, mirror, fulltext });

  // Fire two attachPdf calls concurrently (as downloads.js and pdfqueue.js can do):
  // their POST /items and POST /items/:key/file steps must NOT interleave, and filenames must follow Zotero's template.
  const [attA, attB] = await Promise.all([
    writer('PARENTA1', pdf, { filename: '10.1000_rawA.pdf', url: 'https://example.com/a.pdf' }),
    writer('PARENTB2', pdf, { filename: '10.1000_rawB.pdf', url: 'https://example.com/b.pdf' }),
  ]);
  assert.ok(attA && attB);
  assert.ok(zot.delaySyncs() >= 2, 'delaySync called before multi-step PDF attachment writes');
  // writes order must be [items A, file A, items B, file B] (or B then A), never [items A, items B, file A, file B]
  assert.equal(zot.writes.length, 4);
  assert.equal(zot.writes[0].kind, 'items');
  assert.equal(zot.writes[1].kind, 'file');
  assert.equal(zot.writes[1].key, zot.writes[0].key);
  assert.equal(zot.writes[2].kind, 'items');
  assert.equal(zot.writes[3].kind, 'file');
  assert.equal(zot.writes[3].key, zot.writes[2].key);
  assert.equal(zot.objs.get(attA).filename, 'Alpha和Beta - 2024 - Paper One.pdf');
  assert.equal(zot.objs.get(attB).filename, 'Gamma - 2025 - Paper Two.pdf');
});
