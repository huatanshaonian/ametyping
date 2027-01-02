// Resolve a stored attachment without writing to Zotero or its WebDAV directory.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 200 * 1024 * 1024;
const hash = (buf) => crypto.createHash('md5').update(buf).digest('hex');
const pdf = (buf) => buf.subarray(0, 1024).includes('%PDF-');
const stored = (a) => ['imported_file', 'imported_url'].includes(a.linkMode);

// A PDF named the way Zotero's zh-CN autoRenameFiles template names them:
//   1 author:  "Sun - 2018 - Title.pdf"
//   2 authors: "Bowman和Weston - 1966 - Title.pdf"
//   3+ authors:"Bécache 等 - 2018 - Title.pdf"
function pdfName(it, fallback = 'paper.pdf') {
  if (!it || !it.title) return fallback;
  const cs = (it.creators || []).map((c) => String(c || '').split(',')[0].trim()).filter(Boolean);
  const who = !cs.length ? '' : cs.length === 1 ? cs[0] : cs.length === 2 ? `${cs[0]}和${cs[1]}` : `${cs[0]} 等`;
  const t = it.title.length > 100 ? it.title.slice(0, 100).trim() : it.title;
  return [who, it.year || '', t].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() + '.pdf';
}

function createPdfFiles({ mirror, storageDir, webdav, now = Date.now }) {
  const recent = new Map(), checks = new Map();
  let cachedBytes = 0;
  function forget(k) {
    const f = recent.get(k);
    if (f) { cachedBytes -= f.buf.length; recent.delete(k); }
  }
  function remember(k, buf) {
    forget(k);
    recent.set(k, { buf, md5: hash(buf), at: now() });
    cachedBytes += buf.length;
    for (const [id, f] of recent) {
      if (cachedBytes <= MAX_BYTES && now() - f.at < 3600e3) break;
      forget(id);
    }
  }

  // A filename comes from bibliographic data. Never follow an absolute path,
  // a directory component, a symlink or a Windows alternate data stream.
  function local(a, read) {
    if (!storageDir || !a.filename || /[\\/:]/.test(a.filename) || /^\.{1,2}$/.test(a.filename)) return;
    const folder = path.join(storageDir, a.key), file = path.join(folder, a.filename);
    if (!fs.lstatSync(folder).isDirectory()) return;
    const s = fs.lstatSync(file);
    if (!s.isFile() || !s.size || s.size > MAX_BYTES) return;
    const sig = [file, s.size, s.mtimeMs, s.ctimeMs].join('|');
    if (!read && checks.get(a.key) === sig) return true;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const header = Buffer.alloc(1024);
      fs.readSync(fd, header, 0, header.length, 0);
      if (!pdf(header)) return;
      checks.set(a.key, sig);
      if (!read) return true;
      const buf = fs.readFileSync(fd);
      if (buf.length === s.size && pdf(buf)) return { buf, md5: hash(buf) };
    } finally { fs.closeSync(fd); }
  }

  function attachments(key) {
    if (!key) return [];
    return mirror.childrenOf(key).att.filter(a => a.contentType === 'application/pdf' || /\.pdf$/i.test(a.filename));
  }
  function resolve(key, read = false) {
    const all = attachments(key);
    const candidates = all.filter(a => stored(a) && /^[A-Z0-9]{8}$/.test(a.key));
    let error;
    for (const a of candidates) {
      try {
        const f = local(a, read);
        if (f) return { attachment: a, source: 'storage', ...f };
      } catch (e) { if (e.code !== 'ENOENT') error = e; }
      try {
        if (webdav.has(a.key)) {
          if (!read && !webdav.probe) return { attachment: a, source: 'webdav' };
          const f = !read ? webdav.probe(a.key, a.filename) : webdav.read(a.key, a.filename);
          if (f && (!read || pdf(f.buf))) return { attachment: a, source: 'webdav', ...f };
        }
      } catch (e) { error = e; }
    }
    for (const a of candidates) {
      const f = recent.get(a.key);
      if (!f) continue;
      if (now() - f.at >= 3600e3) { forget(a.key); continue; }
      if (pdf(f.buf)) return { attachment: a, source: 'memory', ...(read ? f : {}) };
    }
    return { missing: !all.length ? 'nopdf' : !candidates.length ? 'linked' : error ? 'error' : 'nofile',
      attachment: candidates[0] || all[0], error: error && '附件读取失败，请检查存储路径、权限和文件完整性' };
  }
  function state(key, verify = false) {
    const f = resolve(key, verify), a = f.attachment;
    return { pdf: !!f.source, attachment: a?.key || '', source: f.source || '', missing: f.missing || '',
      webdav: a && webdav.configured() && stored(a) ? webdav.has(a.key) : null };
  }
  function pdfBytes(key) {
    const f = resolve(key, true);
    return f.buf ? { name: f.attachment.filename || 'paper.pdf', buf: f.buf } : null;
  }
  function webdavMissing(a) {
    return stored(a) && (webdav.enabled?.() ?? webdav.configured()) && !webdav.has(a.key);
  }
  function blocked(key, doi = mirror.item(key)?.doi) {
    const keys = new Set([key, ...mirror.sameDoi(doi).map(x => x.key)]);
    for (const k of keys) {
      if (resolve(k).source) return k === key ? '已有可读 PDF' : '同 DOI 的另一条记录已有可读 PDF';
      if (attachments(k).some(stored)) return '已有 PDF 附件记录，请检查文件同步后再补';
    }
    return '';
  }
  return { blocked, webdavMissing, remember, state, attachments, fileOf: key => resolve(key, true), pdfBytes,
    hasPdf: key => !!resolve(key).source, preferred: key => { const f = resolve(key); return f.source ? f.attachment : null; } };
}

// All ingestion paths share one writer. A manual upload or another worker
// may have completed while the network request was in progress.
function createPdfWriter({ api, mirror, fulltext }) {
  const writing = new Set();
  return async function attachPdf(key, buf, opts) {
    const busyKey = mirror.item(key)?.doi || key;
    if (writing.has(busyKey)) throw new Error('同一篇论文正在写入附件，请稍后检查');
    writing.add(busyKey);
    try {
      await mirror.refresh();
      const it = mirror.item(key);
      if (!it) throw new Error('条目尚未同步到文献库，请刷新后重试');
      const reason = fulltext.blocked(key);
      if (reason) throw new Error(reason);
      const filename = opts?.keepFilename && opts?.filename ? opts.filename : pdfName(it, opts?.filename || 'paper.pdf');
      const id = await api.attachPdf(key, buf, { ...opts, filename });
      fulltext.remember(id, buf);
      // Once Zotero acknowledged the write, a temporary read failure must not cause another upload.
      await mirror.refresh(true).catch(() => {});
      return id;
    } finally { writing.delete(busyKey); }
  };
}

module.exports = { createPdfFiles, createPdfWriter, pdfName };
