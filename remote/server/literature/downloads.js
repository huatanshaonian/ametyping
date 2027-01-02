// 下载: papers asked for by DOI -- typed into 文献 › 文献库's box, or sent by an agent through the MCP (mcp.js, over
// the module's own socket: agent-socket.js). Each DOI becomes a job; one worker takes the jobs one at a time (so two
// requests for the same paper never make two Zotero items):
//   the paper already in the library -> its item; else its record from OpenAlex / Crossref (a DOI neither knows is
//   refused, nothing is made) -> a Zotero item in 文献下载 (settings "downloadCollection"), tagged "Windose下载";
//   a PDF already there -> done; else an open-access copy (intake.fetchPdf) -> done; else into the queue of the
//   library access (pdfqueue.js), which is shared with everything else and paced as it always is.
// Asking again for a DOI gives back its job; a failed one is tried again only after an hour (from the window: at once).
// A request may name a research project (项目管理): the paper then also goes into Zotero's 项目文献/<项目名> (projects.js,
// which makes its card), as soon as its item is there -- asked again for another project, into that one too. It may also
// bring labels (tags.js: Zotero tags "#..."), put on the item the same way.
//   <dataDir>/literature/downloads.json  { jobs: { <id>: { id, doi, by, state, msg, key, title, source, created, at,
//                                                         projects: [names asked for], filed: [names it is in],
//                                                         tags: [labels asked for], tagged: [labels it has] } } }
// state as stored: queued | working | library (handed to the queue) | done | failed; what is shown of a job in the
// queue comes from the queue itself (waiting / downloading / blocked / paused).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normDoi } = require('./zotero/mirror');
const { toZotero } = require('./sources/normalize');
const { pdfName } = require('./pdf-files');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');

const TAG = 'Windose下载';
const DOI = /^10\.\d{4,9}\/[^\s"<>]{1,250}$/;
const MAX_PER_CALL = 20, MAX_ACTIVE = 100, KEEP_MS = 30 * 86400e3, AGAIN_MS = 3600e3;
const FINAL = new Set(['done', 'failed']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a DOI as typed or pasted: "https://doi.org/10.x/y", "doi:10.x/y", with a full stop or a bracket after it
const cleanDoi = (s) => normDoi(String(s || '').trim()).replace(/[.,;:)\]}>'"]+$/, '');
// every DOI in a piece of text (the window's box takes several, one per line or space)
// (a DOI ends at a space, a comma, or the first character beyond ASCII: "10.1016/x，谢谢")
const doisIn = (text) => [...new Set((String(text || '').match(/10\.\d{4,9}\/[^\s"<>,;\u0080-\uffff]+/g) || []).map(cleanDoi).filter((d) => DOI.test(d)))];

// lookups: [(doi) -> paper | null] (OpenAlex, then Crossref); fetchPdf: intake.fetchPdf
// projects: projects.js (none: a request naming a project is refused); tagger: tags.js (none: labels refused)
function createDownloads({ dir, cfg = () => ({}), api, mirror, fulltext, pdfq, fetchPdf, ignored = () => false, lookups = [], projects = null, tagger = null, log = () => {}, onChange = () => {}, now = () => Date.now(), tickMs = 30e3, itemGapMs = null }) {
  const file = path.join(dir, 'downloads.json');
  const loaded = readJsonSafe(file);
  let st = { jobs: {}, ...(loaded && typeof loaded === 'object' ? loaded : {}) };
  for (const j of Object.values(st.jobs)) if (j.state === 'working') j.state = 'queued';          // (stopped half-way)
  const save = () => {
    for (const [k, j] of Object.entries(st.jobs)) if (FINAL.has(j.state) && now() - j.at > KEEP_MS) delete st.jobs[k];
    writeJsonAtomic(file, st, { indent: 1, mode: 0o600 });
  };
  const changed = () => { save(); onChange(); };
  const C = () => cfg() || {};
  const jobs = () => Object.values(st.jobs);
  const byDoi = (doi) => jobs().find((j) => j.doi === doi) || null;
  const active = () => jobs().filter((j) => !FINAL.has(j.state)).length;

  function limits() {
    const c = C(), q = pdfq.status();
    return { serial: true, maxPerCall: MAX_PER_CALL, maxActive: MAX_ACTIVE, active: active(), gapSec: +c.pdfGapSec || 90, perDay: c.pdfPerDay != null ? +c.pdfPerDay : 30,
      today: q.today, libraryEnabled: !!q.enabled, retryFailedAfterMin: AGAIN_MS / 60e3 };
  }

  // what a job is now (one in the queue: as the queue has it). A job whose queue entry ended is stored as ended.
  let dirty = false;
  function view(j) {
    let state = j.state, msg = j.msg || '', needsUser = false;
    let key = j.key || '';
    if (!key || !fulltext.hasPdf(key)) {
      const found = mirror.sameDoi?.(j.doi).find(p => fulltext.hasPdf(p.key));
      if (found || !key || !mirror.item?.(key)) key = found?.key || mirror.findDoi?.(j.doi)?.key || key;
    }
    const file = key ? (fulltext.state ? fulltext.state(key) : { pdf: fulltext.hasPdf(key) }) : { pdf: false };
    if (j.state === 'library') {
      const q = pdfq.info(j.key);
      if (file.pdf) { Object.assign(j, { state: 'done', msg: '', at: now() }); dirty = true; state = 'done'; msg = ''; }
      else if (!q) { Object.assign(j, { state: 'failed', msg: '图书馆通道里没有这篇了（被拿掉了）', at: now() }); dirty = true; state = 'failed'; msg = j.msg; }
      else if (q.state === 'failed') { Object.assign(j, { state: 'failed', msg: '图书馆通道没拿到：' + q.why, at: q.at || now() }); dirty = true; state = 'failed'; msg = j.msg; }
      else if (q.state === 'done') {
        if (now() - (q.at || j.at) < PDF_WAIT_MS) { state = 'waiting'; msg = 'PDF 已交给 Zotero，等同步过来'; }
        else { Object.assign(j, { state: 'done', at: q.at || j.at }); dirty = true; state = 'done'; }
      }
      else if (q.state === 'running') { state = 'downloading'; msg = '正在通过图书馆通道下载'; }
      else if (q.block) { state = 'blocked'; needsUser = true; msg = `${q.block.name}：${q.block.msg}`; }
      else if (q.paused) { state = 'paused'; needsUser = true; msg = '图书馆通道暂停：' + q.paused; }
      else if (q.limit) { state = 'waiting'; msg = '今天的下载额度用完了，明天继续'; }
      else { state = 'waiting'; msg = q.ahead ? `图书馆通道排队，前面还有 ${q.ahead} 篇` : '图书馆通道排队，下一篇就是它'; }
    }
    if (state === 'queued' && j.needAuth) needsUser = true;
    // Retain the job outcome for diagnosis, but never promise bytes solely
    // because the task once completed, or hide a later manual recovery.
    const outcome = state;
    if (file.pdf && state === 'failed') { state = 'done'; msg = '已补齐 PDF'; }
    if (!file.pdf && state === 'done') {
      state = 'unavailable';
      msg = file.attachment ? '附件已登记，文件暂不可读' : '原任务完成，现未找到 PDF 附件';
    }
    return { id: j.id, doi: j.doi, state, msg, needsUser, key, title: j.title || '', by: j.by || '', source: j.source || '', created: j.created, updated: j.at, pdf: file.pdf, file, outcome, ...(outcome !== state ? { previousMsg: j.msg || '' } : {}),
      projects: j.projects || [], ...(j.fileErr ? { projectMsg: j.fileErr } : {}), tags: j.tags || [] };
  }
  const flush = () => { if (dirty) { dirty = false; save(); } };

  // submit(['10.x/y', ...], { by, force, project, tags }) -> { ok, results: [view + { duplicate }], limits, project, tags } | { ok: false, msg }
  function submit(list, { by = 'windose', force = false, project = '', tags = null } = {}) {
    if (!Array.isArray(list) || !list.length) return { ok: false, msg: '没有 DOI' };
    if (list.length > MAX_PER_CALL) return { ok: false, msg: `一次最多 ${MAX_PER_CALL} 个 DOI` };
    let pname = '';
    if (project) {
      const r = projects ? projects.resolve(project) : { ok: false, msg: '看板服务器没有项目文献功能' };
      if (!r.ok) return { ok: false, msg: r.msg };
      pname = r.name;
    }
    let labels = [];
    if (tags != null && (!Array.isArray(tags) || tags.length)) {
      const r = tagger ? tagger.norm(tags) : { ok: false, msg: '看板服务器没有文献标签功能' };
      if (!r.ok) return { ok: false, msg: r.msg };
      labels = r.tags;
    }
    const results = [], seen = new Set();
    let added = 0, more = false;
    for (const raw of list) {
      const doi = cleanDoi(raw);
      if (!DOI.test(doi)) { results.push({ input: String(raw).slice(0, 300), ok: false, msg: '不是 DOI（要像 10.1109/TAP.2020.1234567 这样）' }); continue; }
      if (seen.has(doi)) continue;
      seen.add(doi);
      const old = byDoi(doi);
      let grew = false;
      if (old && pname && !(old.projects || []).includes(pname)) {                // (asked again, for another project)
        old.projects = [...(old.projects || []), pname]; grew = true;
      }
      const newTags = old ? labels.filter((t) => !(old.tags || []).includes(t)) : [];
      if (newTags.length) { old.tags = [...(old.tags || []), ...newTags]; grew = true; }         // (or with other labels)
      if (grew) { more = true; if (old.key) setImmediate(() => fileJob(old)); }
      if (old) {
        const current = view(old);
        if (old.state === 'failed' && !current.pdf && (force || now() - old.at >= AGAIN_MS)) {
          if (active() >= MAX_ACTIVE) { results.push({ doi, ok: false, msg: '队列已满' }); continue; }
          old.lastFailure = { msg: old.msg, at: old.at };
          Object.assign(old, { state: 'queued', msg: '', at: now(), by: String(by).slice(0, 80), needAuth: false }); added++;
          results.push({ ok: true, ...view(old), duplicate: true, again: true });
        } else results.push({ ok: true, ...current, duplicate: true, ...(old.state === 'failed' && !current.pdf ? { note: `刚失败过，${AGAIN_MS / 60e3} 分钟内不再重试` } : {}) });
        continue;
      }
      if (active() >= MAX_ACTIVE) { results.push({ doi, ok: false, msg: `排队的任务已经有 ${MAX_ACTIVE} 个，等前面的完成再提交` }); continue; }
      const j = { id: 'dl' + crypto.randomBytes(5).toString('hex'), doi, by: String(by).slice(0, 80), state: 'queued', msg: '', key: '', title: '', source: '', created: now(), at: now(),
        projects: pname ? [pname] : [], filed: [], tags: labels, tagged: [] };
      st.jobs[j.id] = j; added++;
      results.push({ ok: true, ...view(j), duplicate: false });
    }
    if (added) { changed(); kick(); } else if (more) changed();
    flush();
    return { ok: results.some((r) => r.ok), results, limits: limits(), ...(pname ? { project: pname } : {}), ...(labels.length ? { tags: labels } : {}) };
  }

  // list({ ids }) -> the jobs asked for (unknown ids: not found), else the latest 30
  function list({ ids = null, n = 30 } = {}) {
    const out = ids ? ids.map((id) => (st.jobs[id] ? view(st.jobs[id]) : { id: String(id).slice(0, 40), state: 'unknown', msg: '没有这个任务' }))
      : jobs().sort((a, b) => b.created - a.created).slice(0, n).map(view);
    flush();
    return out;
  }
  // the PDF of a finished job -> { buf, name, job } | { msg }
  function pdf(id) {
    const j = st.jobs[id];
    if (!j) return { msg: '没有这个任务' };
    const v = view(j); flush();
    if (!v.pdf) return { msg: '还没下好（' + (v.msg || v.state) + '）' };
    const f = fulltext.pdfBytes(v.key);
    if (!f) return { msg: '附件暂不可读，请检查 Zotero 存储和 WebDAV' };
    return { buf: f.buf, name: pdfName(mirror.item(v.key), f.name), job: v };
  }

  // ---- the worker ----
  async function collection() {
    const name = C().downloadCollection || '文献下载';
    let c = mirror.collectionByName(name);
    if (!c) { await api.write('POST', 'collections', [{ name }]); await mirror.refresh(true); c = mirror.collectionByName(name); }
    if (!c) throw new Error(`Zotero 里建不了「${name}」分类`);
    return c;
  }
  async function meta(doi) {
    let err = null;
    for (const f of lookups) {
      try { const p = await f(doi); if (p && p.title) return { ...p, doi: p.doi || doi }; } catch (e) { err = e; }
    }
    if (err) throw new Error('查文献信息失败：' + err.message);
    return null;
  }
  // the paper into the folders of the projects it was asked for, its labels onto it (a failure is said on the job, tried
  // again on the next tick)
  const unfiled = (j) => (projects ? (j.projects || []).filter((n) => !(j.filed || []).includes(n)) : []);
  const untagged = (j) => (tagger ? (j.tags || []).filter((t) => !(j.tagged || []).includes(t)) : []);
  async function fileJob(j) {
    const want = unfiled(j), labels = untagged(j);
    if ((!want.length && !labels.length) || !j.key) return;
    for (const name of want) {
      try { await projects.file(j.key, name); j.filed = [...new Set([...(j.filed || []), name])]; delete j.fileErr; }
      catch (e) { if (j.fileErr !== e.message) log(`文献：${j.doi} 归入项目「${name}」失败：${e.message}`); j.fileErr = e.message; }
    }
    if (labels.length) {
      try { await tagger.add(j.key, labels); j.tagged = [...new Set([...(j.tagged || []), ...labels])]; delete j.tagErr; }
      catch (e) { if (j.tagErr !== e.message) log(`文献：${j.doi} 加标签失败：${e.message}`); j.tagErr = e.message; }
    }
    changed();
  }
  let refiling = false;
  async function refile() {
    if (refiling || (!projects && !tagger) || !api.canWrite()) return;
    refiling = true;
    try { for (const j of jobs()) if (j.key && (unfiled(j).length || untagged(j).length)) await fileJob(j); }
    finally { refiling = false; }
  }
  // a download of the paper may still bring its PDF: just asked for, or in the library access for less than PDF_WAIT_MS
  const PDF_WAIT_MS = 10 * 60e3;
  const pending = (key) => jobs().some((j) => j.key === key && (j.state === 'queued' || j.state === 'working' || (j.state === 'library' && now() - j.at < PDF_WAIT_MS)));

  const end = (j, state, msg = '') => { Object.assign(j, { state, msg, at: now() }); changed(); if (state === 'failed') log(`文献：下载 ${j.doi} 没成：${msg}`); };

  async function one(j) {
    // (no write access: the job waits, said once -- not written again every half minute)
    if (!api.canWrite()) { if (!j.needAuth) { Object.assign(j, { msg: '等 Zotero 写入授权（文献窗口上方「授权写入 Zotero」）', needAuth: true, at: now() }); changed(); } return false; }
    Object.assign(j, { state: 'working', msg: '查找文献信息…', needAuth: false, at: now() }); changed();
    try {
      let it = j.targetKey ? mirror.item(j.targetKey) : mirror.findDoi(j.doi);
      if (j.targetKey && (!it || (it.doi && it.doi !== j.doi))) throw new Error('原条目已变更，请刷新待补全文');
      const matched = mirror.sameDoi?.(j.doi).find(p => fulltext.hasPdf(p.key));
      if (matched) it = matched;
      if (!it) { await mirror.refresh(true).catch(() => {}); it = mirror.findDoi(j.doi); }
      let p = null;
      if (!it) {
        p = await meta(j.doi);
        if (!p) { end(j, 'failed', '查不到这个 DOI（OpenAlex、Crossref 都没有记录）'); return true; }
        const col = await collection();
        const initTags = [...new Set([TAG, ...untagged(j)])];
        let key = null;
        try {
          [key] = await api.createItems([toZotero(p, { collections: [col.key], tags: initTags })]);
        } catch (err) {
          // Zotero's HTTP/1.0 local API can commit the item in SQLite even when the response times out.
          if (/没有回应/.test(String((err && err.message) || ''))) {
            await mirror.refresh(true).catch(() => {});
            const recovered = mirror.findDoi(j.doi);
            if (recovered && recovered.key) {
              key = recovered.key;
              log(`文献：Zotero 写入回应超时但条目已落库，恢复继续下载 ${j.doi} → ${key}`);
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
        if (!key) throw new Error('Zotero 没有收下这个条目');
        j.wroteZotero = true;
        j.key = key; j.title = p.title;
        log(`文献：按 DOI 收下「${p.title.slice(0, 60)}」→ Zotero ${key}（${j.by}）`);
        await mirror.refresh(true).catch(() => {});
      } else { j.key = it.key; j.title = it.title; }
      await fileJob(j);
      if (ignored(j.key) && !fulltext.hasPdf(j.key)) { end(j, 'failed', '已永久跳过，未下载全文'); return true; }
      if (fulltext.hasPdf(j.key)) { end(j, 'done', it ? '库里本来就有 PDF' : ''); return true; }
      const blocked = fulltext.blocked?.(j.key, j.doi);
      if (blocked) { end(j, 'failed', blocked); return true; }
      j.msg = '找开放获取的 PDF…'; changed();
      if (!p) p = await meta(j.doi).catch(() => null);                    // (for an item of the library: its open link)
      const got = await fetchPdf({ ...(p || {}), doi: j.doi, title: j.title });
      if (got) {
        j.wroteZotero = true;
        await api.attachPdf(j.key, got.buf, { filename: pdfName(mirror.item(j.key), j.doi.replace(/[^\w.-]+/g, '_').slice(0, 80) + '.pdf'), url: got.url });
        pdfq.got(j.key, '开放获取');
        j.source = 'open';
        end(j, 'done');
        return true;
      }
      if (fulltext.hasPdf(j.key)) { end(j, 'done'); return true; }
      const q = pdfq.add(j.key, { doi: j.doi, title: j.title });
      if (!q) { end(j, 'failed', pdfq.status().enabled ? '没能排进图书馆通道' : '没有开放获取的版本，图书馆通道也没有开启（控制面板 › 文献）'); return true; }
      j.source = 'library';
      end(j, 'library');
      return true;
    } catch (e) {
      if (e.need === 'authorize') { Object.assign(j, { state: 'queued', msg: 'Zotero 的写入授权失效了，等重新授权', needAuth: true, at: now() }); changed(); return false; }
      end(j, 'failed', e.message);
      return true;
    }
  }
  let working = null, timer = null, stopped = false;
  // Leave a sync settling window between consecutive Zotero writes in production batches
  // (default 15 s > Zotero's 10 s delaySync) so each item+PDF syncs cleanly before the next starts.
  const gapBetweenItemsMs = () => {
    const c = C();
    if (c.downloadGapMs != null) return Math.max(0, +c.downloadGapMs || 0);
    if (itemGapMs != null) return Math.max(0, +itemGapMs || 0);
    return tickMs >= 5000 && tickMs < 1e8 ? 15e3 : 0;
  };
  function kick() {
    if (working) return working;
    working = (async () => {
      for (;;) {
        if (stopped) break;
        const j = jobs().filter((x) => x.state === 'queued').sort((a, b) => a.created - b.created)[0];
        if (!j) break;
        const ok = await one(j);
        const wrote = !!j.wroteZotero;
        delete j.wroteZotero;
        if (!ok || stopped) break;
        const waitMs = wrote ? gapBetweenItemsMs() : 0;
        if (waitMs > 0 && jobs().some((x) => x.state === 'queued')) await sleep(waitMs);
      }
    })().catch((e) => log('文献：下载任务出错：' + e.message)).finally(() => { working = null; });
    return working;
  }
  // Free completed queue slots even when nobody polls the job list.
  function reconcile() {
    for (const j of jobs()) if (j.state === 'library') view(j);
    if (dirty) { flush(); onChange(); }
  }
  const tick = () => { reconcile(); kick(); refile().catch((e) => log('文献：项目归类出错：' + e.message)); };
  const start = () => { stopped = false; if (!timer) { timer = setInterval(tick, tickMs); if (timer.unref) timer.unref(); tick(); } };
  const stop = () => { stopped = true; clearInterval(timer); timer = null; };

  // Explicit repair never creates a new Zotero parent. It uses the same
  // serial worker, metadata lookups, quota and library queue as DOI jobs.
  function repair(key, doi) {
    const it = mirror.item(key);
    if (ignored(key)) return { ok: false, msg: '已永久跳过' };
    if (!it || !DOI.test(doi) || (it.doi && it.doi !== doi)) return { ok: false, msg: '请先核对 DOI' };
    const prev = byDoi(doi);
    if (prev) view(prev);
    if ((prev && !FINAL.has(prev.state)) || pdfq.info(key)?.state === 'running' || pdfq.info(key)?.state === 'waiting') return { ok: false, msg: '已在队列中' };
    if (active() >= MAX_ACTIVE) return { ok: false, msg: '队列已满' };
    const blocked = fulltext.blocked(key, doi);
    if (blocked) return { ok: false, msg: blocked };
    if (prev?.key && prev.key !== key && mirror.item(prev.key)) return { ok: false, msg: '同 DOI 的任务已关联其他条目，请先核对' };
    const j = prev || { id: 'dl' + crypto.randomBytes(5).toString('hex'), created: now(), doi };
    if (prev?.state === 'failed' && prev.msg) j.lastFailure = { msg: prev.msg, at: prev.at };
    pdfq.drop(key);
    Object.assign(j, { state: 'queued', key, targetKey: key, title: it.title, needAuth: false,
      source: '', msg: '', at: now(), by: 'windose' });
    st.jobs[j.id] = j;
    changed(); kick();
    return { ok: true, id: j.id };
  }
  return { submit, repair, reconcile, jobs, list, pdf, limits, start, stop, kick, refile, pending, idle: () => !working, TAG };
}

module.exports = { createDownloads, doisIn, pdfName, validDoi: doi => DOI.test(doi) };
