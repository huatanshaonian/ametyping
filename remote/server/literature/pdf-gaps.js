// Missing full text is a property of an existing paper, independent of whether
// a download job is still retained. Keep this ledger out of Zotero and the KB.
'use strict';
const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');
const { validDoi } = require('./downloads');
const { normDoi } = require('./zotero/mirror');

const TYPES = new Set(['journalArticle', 'conferencePaper', 'report', 'preprint', 'thesis']);
const DAY = 86400e3;
const classify = (code, reason, action) => ({ code, reason, action });
function explain(why, doi) {
  const msg = String(why || '').replace(/（[^）]*多半[^）]*）/g, '').replace(/https?:\/\/[^\s]+/gi, '来源页面').slice(0, 240);
  if (/授权|登录|人机验证/.test(msg)) return classify('auth', msg, '检查登录或授权后再继续');
  if (/没有回应|超时|timeout|ECONN/i.test(msg)) return classify('timeout', msg, '先确认 Zotero 在线，再重试原条目');
  if (/semanticscholar/i.test(msg)) return classify('metadata', msg, '从题名查原出版页面并核对 DOI');
  if (/没有 PDF 入口/.test(msg)) return classify('entry', msg, '核对跳转页面或补传已有全文');
  if (/没有给出 PDF/.test(msg)) return classify('response', msg, '核对机构访问状态和公开版本');
  if (/没有这篇了/.test(msg)) return classify('unknown', '队列已无记录，原失败原因未知', '核对后重试');
  if (msg) return classify('failed', msg, doi ? '检查来源后重试' : '查找 DOI 或上传 PDF');
  return classify('unknown', '没有可追溯的失败记录', doi ? '按需补齐' : '查找 DOI 或上传 PDF');
}

function createPdfGaps({ dir, mirror, fulltext, downloads, pdfq, projects, search, log = () => {}, onChange = () => {}, now = Date.now }) {
  const file = path.join(dir, 'pdf-gaps.json');
  const data = { ignored: {}, history: {}, pending: {}, events: [], ...readJsonSafe(file, {}) };
  // Manual exclusions stay in the service ledger. A bibliographic exclusion also
  // follows the DOI across a Zotero merge. Older ledgers stored a timestamp.
  function exclusion(it) {
    if (!it) return null;
    if (data.ignored[it.key]) return it.key;
    if (it.doi) return Object.keys(data.ignored).find(k => data.ignored[k]?.doi === it.doi);
  }
  function ignored(key) {
    const it = mirror.item(key);
    return !!(it && (!TYPES.has(it.type) || exclusion(it)));
  }
  const save = () => writeJsonAtomic(file, data, { mode: 0o600 });
  let summary = { missing: 0, alert: 0 }, timer, scanTimer;
  function list() {
    const items = [], backlog = [], collections = mirror.collections();
    const byKey = new Map(), byDoi = new Map();
    for (const j of downloads.jobs()) {
      if (j.key) byKey.set(j.key, j);
      if (j.doi) byDoi.set(j.doi, j);
    }
    const papers = mirror.items().filter(x => TYPES.has(x.type));
    const files = new Map(papers.map(it => [it.key, fulltext.state(it.key)]));
    const seen = new Set();
    for (const it of papers) {
      const { key, title, year, added, doi } = it;
      const f = files.get(key);
      // This only measures the presence of a WebDAV copy. It cannot
      // establish that another computer has finished syncing.
      for (const a of fulltext.attachments(key)) {
        if (fulltext.webdavMissing(a)) backlog.push({ key, title, attachment: a.key, since: data.pending[a.key] || now() });
      }
      if (f.pdf) continue;
      const job = byKey.get(key) || byDoi.get(doi);
      const q = pdfq.info(key);
      const syncing = q?.state === 'done' && now() - q.at < 10 * 60000;
      const active = syncing || (q && ['running', 'waiting'].includes(q.state));
      const working = job && ['queued', 'working'].includes(job.state);
      const at = Math.max(q?.at || 0, job?.at || 0, data.history[key]?.at || 0);
      const last = [
        q?.state === 'failed' && { at: q.at, msg: q.why },
        job?.state === 'failed' && { at: job.at, msg: job.msg },
        job?.lastFailure, data.history[key]?.failure,
      ].filter(Boolean).sort((a,b) => b.at - a.at)[0];
      const siblings = doi ? mirror.sameDoi(doi).filter(x => x.key !== key) : [];
      const existing = siblings.find(x => files.get(x.key)?.pdf || fulltext.hasPdf(x.key));
      const peer = existing || siblings[0];
      const busyPeer = siblings.some(x => downloads.pending(x.key) || ['running','waiting'].includes(pdfq.info(x.key)?.state));
      let info = explain(last?.msg, doi);
      if (existing) info = classify('duplicate', '同 DOI 条目已有 PDF', '核对另一条记录，保留笔记和分类');
      else if (syncing) info = classify('queued', '已交给 Zotero，等待同步', '稍后刷新');
      else if (f.missing === 'nofile' || f.missing === 'error' || siblings.some(x => ['nofile','error'].includes(files.get(x.key)?.missing))) info = classify('storage', '附件已登记，文件不可读', '检查 Zotero 存储与 WebDAV');
      else if (active || working || busyPeer) {
        const why = q?.block?.msg || q?.paused || (job?.needAuth && job.msg);
        info = why ? classify('auth', why, '去文献库处理授权或登录') :
          classify('queued', busyPeer ? '同 DOI 正在处理' : pdfq.note(key) || job?.msg || '已排队', '等待处理');
      } else if (peer) info = classify('duplicate', '同 DOI 有多个条目', '核对后仅为保留的条目补件');
      else if (f.missing === 'linked' && !last) info = classify('link', '只有外部链接', '查找可保存的全文');
      const skipKey = exclusion(it);
      const ignored = !!skipKey;
      const skipReason = data.ignored[skipKey]?.reason || '';
      const busy = !!(active || working || busyPeer);
      const canRetry = !ignored && !existing && !active && !working && !busyPeer && info.code !== 'storage';
      const cooling = !!last?.at && now() - last.at < 3600e3;
      const batchable = canRetry && !peer && validDoi(doi) && !cooling;
      items.push({ key, title, added, year, doi, type: it.type, batchable, busy, cooling, skipReason, authors: it.creators.slice(0, 3), collections: it.collections,
        projects: projects.namesOf(key), ignored, at, canRetry, peer: peer?.key, ...info,
        last: last && explain(last.msg, doi).reason, lastAt: last?.at || 0 });
      seen.add(job?.id);
    }
    const unmatched = downloads.jobs().filter(j => j.state === 'failed' && !seen.has(j.id) &&
      !mirror.item(j.key) && !mirror.findDoi(j.doi)).map(j => ({ id: j.id, at: j.at, doi: j.doi, reason: explain(j.msg, j.doi).reason }));
    return { items: items.sort((a,b) => b.added - a.added), total: papers.length, collections, unmatched,
      backlog, error: mirror.status().error, at: now() };
  }

  // Sample after changes and on a clock (a file can arrive without a Zotero version change).
  function scan() {
    if (!mirror.status().at || mirror.status().error) return;
    const result = list(), t = now();
    const before = JSON.stringify(data);
    const open = new Set();
    for (const x of result.items) {
      open.add(x.key);
      const h = data.history[x.key] ||= {};
      h.at = x.at;
      if (x.lastAt && x.lastAt > (h.failure?.at || 0)) {
        h.failure = { at: x.lastAt, msg: x.last };
        if (x.lastAt >= t - 35 * DAY) data.events.push({ key: x.key, at: x.lastAt, kind: 'failed' });
      }
      h.open = true;
    }
    for (const job of result.unmatched) {
      const key = 'job:' + job.id;
      if (job.at >= t - 35 * DAY && !data.events.some(e => e.key === key && e.at === job.at)) {
        data.events.push({ key, at: job.at, kind: 'failed' });
      }
    }
    for (const [key, h] of Object.entries(data.history)) {
      if (h.open && !open.has(key) && mirror.item(key) && fulltext.hasPdf(key)) {
        h.open = false;
        data.events.push({ key, at: t, kind: 'recovered' });
      }
    }
    data.pending = Object.fromEntries(result.backlog.map(a => [a.attachment, a.since]));
    data.events = data.events.filter(e => e.at > t - 35 * DAY);
    const alert = result.backlog.filter(a => t - a.since >= 30 * 60000).length;
    const visible = result.items.filter(x => !x.ignored);
    const manual = result.unmatched.length + visible.filter(x => !x.doi || ['auth','storage','duplicate'].includes(x.code)).length;
    const next = { alert, missing: visible.length, manual, backlog: result.backlog.length };
    if (alert && !summary.alert) log('文献：有 ' + alert + ' 个 PDF 超过 30 分钟未见 WebDAV 副本');
    const update = JSON.stringify(summary) !== JSON.stringify(next);
    summary = next;
    if (before !== JSON.stringify(data)) save();
    if (update) onChange();
  }
  function daily(from, to) {
    const count = kind => new Set(data.events.filter(e => e.kind === kind && e.at >= from && e.at < to).map(e => e.key)).size;
    const failed = count('failed'), recovered = count('recovered');
    return failed || recovered || summary.manual || summary.alert ?
      { failed, recovered, manual: summary.manual || 0, alert: summary.alert } : null;
  }
  function safeScan() { try { scan(); } catch (e) { log('文献：核对附件失败：' + e.message); } }
  function schedule() {
    if (!scanTimer) { scanTimer = setTimeout(() => { scanTimer = null; safeScan(); }, 500); scanTimer.unref(); }
  }
  const candidates = new Map();
  async function lookup(key) {
    const it = mirror.item(key);
    if (!it?.title || it.doi || !search) return { ok: false, msg: '没有可检索的题名或检索服务未配置' };
    const matches = (await search(it.title)).filter(x => x.doi).slice(0, 5)
      .map(x => ({ title: x.title, year: x.year, doi: normDoi(x.doi), authors: (x.authors || []).slice(0, 3) }));
    candidates.set(key, { at: now(), title: it.title, matches });
    return { ok: true, matches };
  }
  async function act({ action, keys, doi, reason, expected }) {
    if (!Array.isArray(keys) || !keys.length || keys.length > 20 || keys.some(k => typeof k !== 'string' || !/^[A-Z0-9]{8}$/.test(k))) return { ok: false, msg: '每次选择 1–20 篇' };
    if (!['skip','restore','retry','batch'].includes(action)) return { ok: false, msg: '操作无效' };
    const enqueue = action === 'retry' || action === 'batch';
    if (enqueue) {
      try { await mirror.refresh(); } catch { return { ok: false, msg: 'Zotero 不在线，未提交下载' }; }
    }
    const gaps = new Map(list().items.map(x => [x.key, x]));
    const results = [], seen = new Set();
    for (const key of new Set(keys)) {
      const x = gaps.get(key);
      if (!x) { results.push({ key, ok: false, msg: '条目已变化，请刷新' }); continue; }
      if (action === 'batch' && (!x.batchable || !x.doi || expected?.[key] !== x.doi)) {
        results.push({ key, ok: false, msg: '条目有变化、需核对或仍在重试冷却期' }); continue;
      }
      if (!enqueue) {
        if (action === 'skip') {
          if (x.busy || x.ignored || (doi && doi !== x.doi)) {
            results.push({ key, ok: false, msg: '条目已变化或正处理，未更改' }); continue;
          }
          const label = typeof reason === 'string' ? reason.trim().slice(0, 120) : '';
          data.ignored[key] = { at: now(), reason: label || '手动永久跳过', doi: doi && label ? x.doi : '' };
        } else {
          const skipKey = exclusion(mirror.item(key));
          if (skipKey) delete data.ignored[skipKey];
        }
        results.push({ key, ok: true }); continue;
      }
      const guess = candidates.get(key);
      const selected = keys.length === 1 && guess?.title === x.title && now() - guess.at < 600000 &&
        guess.matches.find(m => m.doi === doi);
      const id = x.doi || selected?.doi;
      if (!id || !x.canRetry || seen.has(id) || (!x.doi && mirror.findDoi(id))) {
        results.push({ key, ok: false, msg: '请核对 DOI、重复条目和排队状态' }); continue;
      }
      const r = downloads.repair(key, id);
      if (r.ok) seen.add(id);
      results.push({ key, ...r });
    }
    if (!enqueue) save();
    schedule(); onChange();
    return { ok: results.some(x => x.ok), results };
  }
  return { list, lookup, act, scan, schedule, daily, ignored, summary: () => summary,
    start() { schedule(); timer = setInterval(safeScan, 60000); timer.unref(); },
    stop() { clearInterval(timer); clearTimeout(scanTimer); } };
}
module.exports = { createPdfGaps, explain };
